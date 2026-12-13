import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  cassExport,
  cassExportRecordSnapshot,
  type DiscoveredSession,
  findUnprocessedSessions,
  findUnprocessedRemoteSessions,
  formatSessionRecordParts,
  isCmSubprocessSession,
  readSessionMetadata,
  resolveRemoteLearningDestination,
  sessionExportWorkspaces,
} from "./cass.js";
import { HOOK_ACTIVE_ENV } from "./commands/hook.js";
import { getSanitizeConfig, loadConfig } from "./config.js";
import { ambiguousRuleIds, curatePlaybook, disputedSuccessorIds, establishValidatedSuccessor, validateMergeSources, wouldAppendFeedback } from "./curate.js";
import { generateDiaryFromContent, inferOutcome } from "./diary.js";
import { InputLimitError } from "./input-limits.js";
import type { LLMIO } from "./llm.js";
import { withLock } from "./lock.js";
import {
  applyOutcomeFeedback,
  buildTranscriptRecordEvidence,
  classifySessionOutcome,
  createTranscriptQuoteResolver,
  extractRuleIdsFromTranscript,
  type OutcomeInput,
  prepareOutcome,
  persistOutcomeRecord,
} from "./outcome.js";
import {
  feedbackDefinitionHash,
  deprecateBullet,
  findBullet,
  getActiveBullets,
  isFeedbackRetired,
  loadMergedPlaybookWithSources,
  loadPlaybook,
  createRuleBlockFilter,
  loadRuleBlockDecisions,
  mergePlaybooks,
  recordReflectionRun,
  resolveRepoPlaybookPath,
  snapshotRuleDefinition,
  ruleBlockDecisionKey,
  type BlockCandidate,
} from "./playbook.js";
import { isReflectionDisabled, reflectOnSession } from "./reflect.js";
import { resolveRuleSanitization } from "./rule-privacy.js";
import {
  discoverPendingOutcomeLogs, PENDING_OUTCOME_LIMITS, PendingOutcomeTargetError, prunePendingOutcomeLog,
  ReflectionCommit, recoverReflectionCommit, reflectionCommitPendingPath, registerPendingOutcomeLog,
} from "./reflection-commit.js";
import { compileExtraPatterns, sanitize } from "./sanitize.js";
import { buildSemanticDedupIndex, semanticRuleBlockMatcher, semanticRuleBlockSources, type SemanticDedupIndex } from "./semantic.js";
import { containsCmSubprocessPayload, stripCmSubprocessPayloads } from "./subprocess-tag.js";
import {
  classifySessionForReflection,
  getProcessedLogPath,
  getRemoteProcessedLogPath,
  pendingOutcomeIdentity,
  ProcessedLog,
  type ProcessedLogReadBudget,
  type SessionRetryPolicy,
} from "./tracking.js";
import {
  type Config,
  type CurationResult,
  type Playbook,
  type PlaybookBullet,
  type PlaybookDelta,
  type ProcessedEntry,
  type RuleValidationRecord,
} from "./types.js";
import {
  canonicalAgentName,
  canonicalStoragePath,
  ensureDir,
  expandPath,
  fileExists,
  formatRemoteSessionReference,
  hashContent,
  log,
  now,
  inlineFeedbackToDeltas,
  parseInlineFeedback,
  parseRemoteSessionReference,
  warn,
} from "./utils.js";
import { validateDelta } from "./validate.js";
import { canonicalWorkspacePath, normalizeWorkspacePath, resolveCheckoutRoot, resolveProjectRoot, workspaceMatches } from "./workspace.js";

/** Hook-mode wait for the reflection lock: up to 30 minutes, polled every second. */
export const HOOK_REFLECTION_LOCK_WAIT = { retries: 1800, delay: 1000 };

function sameLocalSourceProject(left: string, right: string): boolean {
  const first = resolveProjectRoot(left);
  const second = resolveProjectRoot(right);
  return first === second || workspaceMatches(first, second) || workspaceMatches(second, first);
}

/** One snapshot may visit subdirectories, but cannot borrow another project's rules. */
function localSessionWorkspace(workspaces: readonly string[]): { workspace?: string; conflict: boolean } {
  let workspace = workspaces[0];
  for (const marker of workspaces.slice(1)) {
    if (!workspace || !sameLocalSourceProject(workspace, marker)) return { workspace, conflict: true };
    if (canonicalWorkspacePath(workspace) === canonicalWorkspacePath(marker)) continue;
    // Select an owner that covers every contributing directory. Choosing the
    // first subdirectory would expose narrower rules to unrelated later turns.
    if (workspaceMatches(marker, workspace)) workspace = marker;
    else if (!workspaceMatches(workspace, marker)) workspace = resolveProjectRoot(workspace);
  }
  return { workspace, conflict: false };
}

type ReflectionSession = DiscoveredSession & { destinationWorkspace?: string };
interface ReflectionSelection {
  remote: boolean;
  sessions: ReflectionSession[];
}

function reflectionSessionPath(address: string, cwd = process.cwd()): string {
  const remote = parseRemoteSessionReference(address.trim());
  return remote ? formatRemoteSessionReference(remote.host, remote.sessionPath)
    : normalizeWorkspacePath(path.resolve(cwd, expandPath(address.trim())));
}

function classifyDiscoveredSession(
  entry: ProcessedEntry | undefined, session: DiscoveredSession,
  policy: SessionRetryPolicy, remote: boolean, nowMs = Date.now(), reflectionDisabled = false,
) {
  const cursor = reflectionDisabled && entry?.deferredReflection
    ? entry.deferredReflection.feedbackRecordCount : entry?.recordCount;
  const eligibility = classifySessionForReflection(entry, {
    messageCount: session.messageCount, endedAt: session.endedAt,
    sizeBytes: !remote && entry && (cursor !== undefined || entry.deferredReflection) && entry.status !== "failed"
      ? statSizeSync(reflectionSessionPath(session.path)) : undefined,
  }, policy, nowMs, reflectionDisabled);
  // Explicit reflection has no timeline counters. Observe the first timeline
  // baseline through a verified export, which may already contain new turns.
  if (eligibility === "skip" && remote && entry && entry.status !== "failed" && cursor !== undefined &&
      ((session.messageCount !== undefined && entry.messageCount === undefined) ||
       (session.endedAt !== undefined && entry.endedAt === undefined))) return "grown";
  // Older timelines omit all growth signals. Discovery performs a bounded
  // complete-export probe, then reclassifies using its distinct record count.
  if (eligibility === "skip" && remote && entry && entry.status !== "failed" && cursor !== undefined &&
      session.messageCount === undefined && session.endedAt === undefined &&
      (session.recordCount === undefined || session.recordCount !== cursor)) return "grown";
  return eligibility;
}

async function discoverReflectionSessions(
  config: Config, options: ReflectionOptions, processedLog: ProcessedLog,
  entryFor: (sessionPath: string) => ProcessedEntry | undefined, remote: boolean,
): Promise<{ sessions: ReflectionSession[]; errors: string[] }> {
  const retryPolicy: SessionRetryPolicy = {
    maxFailures: config.sessionRetryMaxFailures ?? 3,
    cooldownMs: (config.sessionRetryCooldownHours ?? 24) * 60 * 60 * 1000,
  };
  const pendingSessions = [...processedLog.getSessionPaths()].flatMap(address => {
    const entry = processedLog.get(address)!;
    if (!!parseRemoteSessionReference(address) !== remote) return [];
    const reflectionDisabled = isReflectionDisabled(options.io);
    const cursor = reflectionDisabled && entry.deferredReflection ? entry.deferredReflection.feedbackRecordCount : entry.recordCount;
    const hasBacklog = cursor !== undefined && (entry.totalRecordCount ?? cursor) > cursor;
    const deferred = entry.deferredReflection && !reflectionDisabled;
    if (!hasBacklog && !deferred && !(remote && entry.status === "failed" && entry.remoteReflection)) return [];
    const sessionPath = reflectionSessionPath(address);
    const metadata = remote ? {} : readSessionMetadata(sessionPath);
    return [{
      path: sessionPath, agent: metadata.agent ?? entry.sourceAgent ?? "unknown",
      workspace: remote ? entry.remoteReflection?.sourceWorkspace : metadata.workspace ?? entry.sourceWorkspace,
      ...(entry.remoteReflection ? { destinationWorkspace: entry.remoteReflection.destinationWorkspace } : {}),
      messageCount: entry.messageCount, endedAt: entry.endedAt,
    }];
  });
  const nowMs = Date.now();
  const discoveryOptions = {
    days: options.days || config.sessionLookbackDays, maxSessions: options.maxSessions || 5,
    agent: options.agent, workspace: options.workspace,
    excludePatterns: config.sessionExcludePatterns, includeAll: config.sessionIncludeAll,
    cliSubprocessCwd: config.cliSubprocessCwd, timelineTimeoutSeconds: config.cassTimelineTimeoutSeconds,
    pendingSessions,
    classify: (session: DiscoveredSession) => {
      const sessionPath = reflectionSessionPath(session.path);
      return classifyDiscoveredSession(entryFor(sessionPath), session, retryPolicy, remote, nowMs, isReflectionDisabled(options.io));
    },
  };
  if (remote) {
    const result = await findUnprocessedRemoteSessions(processedLog.getProcessedPaths(), discoveryOptions, config);
    return { sessions: result.sessions, errors: result.errors.map(error => `Remote discovery (${error.host}): ${error.message}`) };
  }
  try {
    return { sessions: await findUnprocessedSessions(processedLog.getProcessedPaths(), discoveryOptions, config.cassPath), errors: [] };
  } catch (error) {
    return { sessions: [], errors: [`Session discovery failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

function processedSessionLookup(log: ProcessedLog): (sessionPath: string) => ProcessedEntry | undefined {
  const aliases = new Map<string, string[]>();
  for (const address of log.getSessionPaths()) {
    const identity = reflectionSessionPath(address);
    const known = aliases.get(identity) ?? [];
    known.push(address);
    aliases.set(identity, known);
  }
  return sessionPath => {
    const exact = log.get(sessionPath);
    if (exact) return exact;
    const known = aliases.get(sessionPath) ?? [];
    if (known.length > 1) throw new Error(`Multiple historical session aliases refer to ${sessionPath}; reconcile their processed-log records before reflecting`);
    return known.length ? log.get(known[0]!) : undefined;
  };
}

export interface ReflectionOptions {
  days?: number;
  maxSessions?: number;
  agent?: string;
  workspace?: string;
  /** Explicit local owner for learning from a canonical remote session. */
  destinationWorkspace?: string;
  session?: string; // Specific session path
  /**
   * With `session`: reflect the whole transcript again even if it was
   * processed before (and ignore any retry cooldown). Only rule changes are
   * taken from the already-reflected part; helpful/harmful feedback and
   * outcome grading still come only from turns added since the last pass, so
   * nothing is counted twice (#85).
   */
  force?: boolean;
  dryRun?: boolean;
  onProgress?: (event: ReflectionProgressEvent) => void;
  /** Optional LLMIO for testing - bypasses env-based stubs when provided */
  io?: LLMIO;
}

export interface ReflectionOutcome {
  sessionsProcessed: number;
  deltasGenerated: number;
  globalResult?: CurationResult;
  repoResult?: CurationResult;
  /** Per-repository details; repoResult aggregates all repository updates. */
  projectResults?: Array<{ playbookPath: string; result: CurationResult }>;
  dryRunDeltas?: PlaybookDelta[];
  errors: string[];
  /** Model judgments withheld without preventing other completed learning. */
  feedbackAbstentions?: Array<{ sessionPath: string; bulletId: string; reason: string }>;
  /** Durable source backlogs; rerunning reflection continues at processedRecords. */
  pendingSessions?: Array<{
    sessionPath: string;
    processedRecords: number;
    totalRecords: number;
    pendingRecords: number;
  }>;
  /** Feedback was consumed while extraction was disabled; this source still needs a model. */
  deferredSessions?: Array<{
    sessionPath: string;
    reason: "llm-disabled";
    /** True while this invocation cannot perform extraction. */
    blocked: boolean;
    reflectedRecords?: number;
    feedbackRecords?: number;
  }>;
  /** Uncommitted reflector proposals retained for review after a session failed. */
  failedSessions?: Array<{
    sessionPath: string;
    error: string;
    proposedDeltas: PlaybookDelta[];
  }>;
  /** Interrupted commits completed without repeating session processing. */
  recoveredCommits?: Array<{ id: string; sessionsProcessed: number }>;
  /** Auto-recorded rule outcomes from processed sessions */
  autoOutcome?: {
    outcomesRecorded: number;
    feedbackApplied: number;
    missingRules: string[];
    inlineFeedbackDeltas: number;
  };
}

export type ReflectionProgressEvent =
  | { phase: "discovery"; totalSessions: number }
  | { phase: "session_start"; index: number; totalSessions: number; sessionPath: string }
  | {
      phase: "session_skip";
      index: number;
      totalSessions: number;
      sessionPath: string;
      reason: string;
    }
  | {
      phase: "session_done";
      index: number;
      totalSessions: number;
      sessionPath: string;
      deltasGenerated: number;
    }
  | {
      phase: "session_error";
      index: number;
      totalSessions: number;
      sessionPath: string;
      error: string;
    };

function statSizeSync(sessionPath: string): number | undefined {
  try {
    return fs.statSync(expandPath(sessionPath)).size;
  } catch {
    return undefined;
  }
}

function hashRecord(record: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(record) ?? String(record);
  } catch {
    serialized = String(record);
  }
  return hashContent(serialized);
}

function watermarkFor(
  records: unknown[],
  endRecord = records.length,
): Pick<ProcessedEntry, "recordCount" | "totalRecordCount" | "lastRecordHash" | "recordPrefixHash"> {
  return {
    recordCount: endRecord,
    totalRecordCount: records.length,
    recordPrefixHash: recordPrefixHash(records, endRecord),
    ...(endRecord > 0 ? { lastRecordHash: hashRecord(records[endRecord - 1]) } : {}),
  };
}

/** Bind consumed source exactly, while ignoring JSON object-key presentation. */
function recordPrefixHash(records: readonly unknown[], count: number): string {
  const hash = createHash("sha256");
  for (let index = 0; index < count; index++) {
    const serialized = JSON.stringify(records[index], (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
    if (serialized === undefined) throw new Error("Reflection progress requires JSON source records");
    hash.update(serialized).update("\n");
  }
  return hash.digest("hex");
}

function feedbackPrefixHash(records: readonly unknown[], count: number): string {
  const hash = createHash("sha256");
  for (let index = 0; index < count; index++) hash.update(JSON.stringify(records[index]) ?? "undefined").update("\n");
  return hash.digest("hex");
}

function feedbackTextHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Keep complete records and always admit one nonempty record to make progress. */
function boundedRecordEnd(parts: readonly string[], start: number, maxChars: number): number {
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) {
    throw new Error("reflectSessionMaxChars must be a positive integer");
  }
  let chars = 0;
  let end = start;
  while (end < parts.length) {
    const size = parts[end]!.length;
    if (size > 0 && chars > 0 && chars + size > maxChars) break;
    chars += size;
    end++;
  }
  return end;
}

/** Repo playbook that project rules for `projectRoot` go to in "repo" mode, if the repo opted in. */
function repoPlaybookTargetFor(projectRoot: string): string | null {
  const cassDir = path.join(projectRoot, ".cass");
  try {
    if (!fs.statSync(cassDir).isDirectory()) return null;
    fs.accessSync(cassDir, fs.constants.W_OK);
  } catch {
    return null;
  }
  return path.join(cassDir, "playbook.yaml");
}

function samePlaybookPath(a: string, b: string): boolean {
  return normalizeWorkspacePath(a) === normalizeWorkspacePath(b);
}

/** Trusted provenance captured from discovery/transcript metadata, never model output. */
interface ReflectionContext {
  workspace?: string;
  projectRoot?: string;
  config: Config;
  repoPath: string | null;
  repoExists: boolean;
  snapshot: Playbook;
  ruleOwners: Map<string, string>;
  /** Includes retained historical rules with original transcript evidence. */
  outcomeOwners: Map<string, string>;
  /** Definitions captured before any model call or concurrent rule edit. */
  outcomeDefinitions: Map<string, string>;
}

class ReflectionFeedbackDefinitionError extends Error {
  constructor(ruleId: string, ownerPath: string) {
    super(`Rule ${ruleId} changed instruction in ${ownerPath} while reflection was running`);
    this.name = "ReflectionFeedbackDefinitionError";
  }
}

class ReflectionBlockDecisionError extends Error {
  constructor() {
    super("Forget decisions changed while reflection was preparing its commit");
    this.name = "ReflectionBlockDecisionError";
  }
}

function acceptsRepositoryAdds(context: ReflectionContext): boolean {
  return !!context.repoPath && context.config.projectRuleRouting === "repo"
    && (context.repoExists || !!repoPlaybookTargetFor(path.dirname(path.dirname(context.repoPath))));
}

function appliesInContext(bullet: PlaybookBullet, workspace: string | undefined, repository: boolean): boolean {
  if (bullet.scope !== "workspace") return true;
  if (bullet.workspace?.trim()) return !!workspace && workspaceMatches(bullet.workspace, workspace);
  return repository;
}

/** Keep hidden rules out of lifecycle and duplicate processing. Retain the
 * original objects when saving, including legacy occurrences with equal IDs. */
function curationLayer(stored: Playbook, context: ReflectionContext, repository: boolean,
  isBlocked: (bullet: PlaybookBullet, repository: boolean) => boolean) {
  const excluded = new Set(stored.bullets.filter(b =>
    !appliesInContext(b, context.workspace, repository) || isBlocked(b, repository)));
  const playbook = { ...stored, bullets: stored.bullets.filter(b => !excluded.has(b)) };
  return {
    playbook,
    excluded,
    ambiguousIds: ambiguousRuleIds(stored),
    restore(): Playbook {
      const retained = new Set(playbook.bullets);
      const originals = new Set(stored.bullets);
      return {
        ...playbook,
        bullets: [
          ...stored.bullets.filter(b => excluded.has(b) || retained.has(b)),
          ...playbook.bullets.filter(b => !originals.has(b)),
        ],
      };
    },
  };
}

function isActiveBullet(bullet: PlaybookBullet): boolean {
  return !bullet.deprecated && bullet.maturity !== "deprecated" && bullet.state !== "retired";
}

/** Feedback may advance while the model runs; destructive edits require the same rule definition. */
function destructiveRuleDefinition(bullet: PlaybookBullet): string {
  return JSON.stringify([
    bullet.content, bullet.category, bullet.kind, bullet.type, bullet.isNegative,
    bullet.scope, bullet.scopeKey, bullet.workspace, bullet.source, bullet.createdAt,
    bullet.state, bullet.deprecated, bullet.maturity === "deprecated",
    bullet.replacedBy, bullet.deprecationReason, bullet.pinned, bullet.pinnedReason,
  ]);
}

function accumulateCurationResult(
  previous: CurationResult | undefined,
  next: CurationResult,
): CurationResult {
  if (!previous) return next;
  return {
    playbook: next.playbook,
    applied: previous.applied + next.applied,
    skipped: previous.skipped + next.skipped,
    conflicts: [...previous.conflicts, ...next.conflicts],
    promotions: [...previous.promotions, ...next.promotions],
    inversions: [...previous.inversions, ...next.inversions],
    pruned: previous.pruned + next.pruned,
    decisionLog: [...(previous.decisionLog ?? []), ...(next.decisionLog ?? [])],
  };
}

function combineReflectionOutcomes(results: ReflectionOutcome[], errors: string[]): ReflectionOutcome {
  const combined: ReflectionOutcome = { sessionsProcessed: 0, deltasGenerated: 0, errors: [...errors] };
  const projects = new Map<string, CurationResult>();
  for (const result of results) {
    combined.sessionsProcessed += result.sessionsProcessed;
    combined.deltasGenerated += result.deltasGenerated;
    combined.errors.push(...result.errors);
    if (result.pendingSessions) (combined.pendingSessions ??= []).push(...result.pendingSessions);
    if (result.deferredSessions) (combined.deferredSessions ??= []).push(...result.deferredSessions);
    if (result.failedSessions) (combined.failedSessions ??= []).push(...result.failedSessions);
    if (result.feedbackAbstentions) (combined.feedbackAbstentions ??= []).push(...result.feedbackAbstentions);
    if (result.recoveredCommits) (combined.recoveredCommits ??= []).push(...result.recoveredCommits);
    if (result.dryRunDeltas) (combined.dryRunDeltas ??= []).push(...result.dryRunDeltas);
    for (const project of result.projectResults ?? []) {
      projects.set(project.playbookPath, accumulateCurationResult(projects.get(project.playbookPath), project.result));
    }
    for (const key of ["globalResult", "repoResult"] as const) {
      const next = result[key];
      if (next) combined[key] = accumulateCurationResult(combined[key], next);
    }
    if (result.autoOutcome) {
      const summary = combined.autoOutcome ??= { outcomesRecorded: 0, feedbackApplied: 0, missingRules: [], inlineFeedbackDeltas: 0 };
      summary.outcomesRecorded += result.autoOutcome.outcomesRecorded;
      summary.feedbackApplied += result.autoOutcome.feedbackApplied;
      summary.inlineFeedbackDeltas += result.autoOutcome.inlineFeedbackDeltas;
      summary.missingRules = [...new Set([...summary.missingRules, ...result.autoOutcome.missingRules])];
    }
  }
  if (projects.size) combined.projectResults = [...projects].map(([playbookPath, result]) => ({ playbookPath, result }));
  combined.errors = [...new Set(combined.errors)];
  return combined;
}

/**
 * Core logic for the reflection loop.
 * Handles session discovery, LLM reflection, delta validation, splitting, and persistence.
 * Implements fine-grained locking to maximize concurrency.
 */
export async function orchestrateReflection(
  config: Config,
  options: ReflectionOptions,
): Promise<ReflectionOutcome> {
  if (options.session || options.destinationWorkspace !== undefined ||
      !config.remoteCass.enabled || !config.remoteCass.hosts.some(host => host.learning?.enabled)) {
    return reflectBatch(config, options);
  }
  // Preserve recovery-before-discovery: no SSH request or ledger planning
  // may delay a frozen commit from the previous invocation.
  if (await fileExists(reflectionCommitPendingPath(canonicalStoragePath(config.playbookPath)))) {
    return reflectBatch(config, options, { remote: false, sessions: [] });
  }
  // Plan against separate durable ledgers, then share one session budget.
  // Each selected source is rechecked under its ledger lock before learning.
  const localLog = new ProcessedLog(expandPath(getProcessedLogPath(options.workspace)));
  const remoteLog = new ProcessedLog(getRemoteProcessedLogPath());
  const budget: ProcessedLogReadBudget = { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes };
  await localLog.load({ budget });
  await remoteLog.load({ budget });
  const localEntry = processedSessionLookup(localLog);
  const remoteEntry = processedSessionLookup(remoteLog);
  const [local, remote] = await Promise.all([
    discoverReflectionSessions(config, options, localLog, localEntry, false),
    discoverReflectionSessions(config, options, remoteLog, remoteEntry, true),
  ]);
  const lastAttempt = (ledger: ProcessedLog): number => {
    let latest = 0;
    for (const address of ledger.getSessionPaths()) {
      const entry = ledger.get(address)!;
      latest = Math.max(latest, Date.parse(entry.processedAt) || 0, Date.parse(entry.lastFailureAt ?? "") || 0);
    }
    return latest;
  };
  let remoteNext = lastAttempt(remoteLog) <= lastAttempt(localLog);
  const maximum = options.maxSessions || 5;
  const selected: Array<{ remote: boolean; session: ReflectionSession }> = [];
  // New/grown work precedes retries. Alternate sources within each class;
  // even a one-session budget serves the least recently attempted source.
  for (const retry of [false, true]) {
    const localQueue = local.sessions.filter(session => (localEntry(reflectionSessionPath(session.path))?.status === "failed") === retry);
    const remoteQueue = remote.sessions.filter(session => (remoteEntry(session.path)?.status === "failed") === retry);
    let localIndex = 0;
    let remoteIndex = 0;
    while (selected.length < maximum && (localIndex < localQueue.length || remoteIndex < remoteQueue.length)) {
      const useRemote = remoteIndex < remoteQueue.length && (remoteNext || localIndex >= localQueue.length);
      selected.push({ remote: useRemote, session: useRemote ? remoteQueue[remoteIndex++]! : localQueue[localIndex++]! });
      remoteNext = !useRemote;
    }
  }
  const results: ReflectionOutcome[] = [];
  const errors = [...local.errors, ...remote.errors];
  // Empty batches still recover durable commits/outcomes. A recovered commit
  // returns before any new model request, as in ordinary local reflection.
  for (const remote of [false, true]) {
    const result = await reflectBatch(config, options, {
      remote, sessions: selected.filter(item => item.remote === remote).map(item => item.session),
    });
    results.push(result);
    if (result.recoveredCommits?.length) break;
  }
  return combineReflectionOutcomes(results, errors);
}

async function reflectBatch(
  config: Config,
  options: ReflectionOptions,
  selection?: ReflectionSelection,
): Promise<ReflectionOutcome> {
  const explicitRemote = options.session ? parseRemoteSessionReference(options.session.trim()) : undefined;
  if (options.destinationWorkspace !== undefined && !explicitRemote) {
    throw new Error("--destination-workspace requires --session with a remote session reference");
  }
  if (explicitRemote) {
    if (!options.destinationWorkspace?.trim()) {
      throw new Error("Remote reflection requires --destination-workspace <local-project> to select the owner of learned rules");
    }
    if (options.workspace !== undefined) {
      throw new Error("Use --destination-workspace for a remote session; --workspace filters automatic discovery");
    }
    if (!config.remoteCass.enabled || !config.remoteCass.hosts.some(host => host.host.trim() === explicitRemote.host)) {
      throw new Error(`Remote session host '${explicitRemote.host}' is not enabled in config.remoteCass.hosts`);
    }
  }
  const runWorkspace = normalizeWorkspacePath(process.cwd());
  // Session addresses are provenance, not distinct evidence. Use the same
  // real-file identity as automatic outcome grading before exporting, looking
  // up watermarks, or creating diary/delta/inline-feedback provenance. Freeze
  // cwd here so relative addresses cannot change meaning during callbacks.
  // Historical provenance is retained as written; its original cwd may be unknown.
  const sessionPathFor = (address: string): string => reflectionSessionPath(address, runWorkspace);
  if (options.destinationWorkspace && parseRemoteSessionReference(options.destinationWorkspace.trim())) {
    throw new Error("Reflection destination must be a local directory");
  }
  const destinationWorkspace = options.destinationWorkspace
    ? normalizeWorkspacePath(options.destinationWorkspace) : undefined;
  if (destinationWorkspace && !fs.statSync(destinationWorkspace).isDirectory()) {
    throw new Error("Reflection destination must be an existing local directory");
  }
  const configWorkspace = normalizeWorkspacePath(options.workspace ?? runWorkspace);
  const logPath = expandPath(explicitRemote || selection?.remote ? getRemoteProcessedLogPath() : getProcessedLogPath(options.workspace));
  // Freeze the storage owner once. Directory aliases must share the same
  // journal and lock, while a final-component symlink remains its own atomic
  // replacement destination.
  const globalPath = canonicalStoragePath(config.playbookPath);
  config = { ...config, playbookPath: globalPath };
  const outcomeConfigs = new Map<string, Promise<Config>>();
  // A remote destination is an independent policy source even when its path
  // equals the caller/filter. Programmatic callers may supply only global
  // config. Keep the local shortcut outside the destination cache so a local
  // batch recovering a remote queue still loads the destination's redactions.
  const configForOutcomeWorkspace = (workspace?: string, remoteSource = false): Promise<Config> => {
    const owner = normalizeWorkspacePath(workspace ?? configWorkspace);
    if (!remoteSource && !explicitRemote && !selection?.remote && owner === configWorkspace) {
      return Promise.resolve(config);
    }
    let pending = outcomeConfigs.get(owner);
    if (!pending) {
      pending = loadConfig({
        playbookPath: globalPath, cassPath: config.cassPath,
        diaryDir: config.diaryDir, budget: config.budget,
      }, { cwd: owner }).then((targetConfig) => {
        const runSanitization = getSanitizeConfig(config);
        const targetSanitization = getSanitizeConfig(targetConfig);
        return {
          ...targetConfig,
          sanitization: {
            ...targetSanitization,
            enabled: runSanitization.enabled || targetSanitization.enabled,
            extraPatterns: [...new Set([...runSanitization.extraPatterns, ...targetSanitization.extraPatterns])],
          },
        };
      });
      outcomeConfigs.set(owner, pending);
    }
    return pending;
  };
  const contexts = new Map<string, Promise<ReflectionContext>>();
  const contextForSession = (workspace: string | undefined, projectKnown: boolean): Promise<ReflectionContext> => {
    const owner = workspace ? normalizeWorkspacePath(workspace) : undefined;
    const key = JSON.stringify([owner ?? null, projectKnown]);
    let pending = contexts.get(key);
    if (!pending) {
      pending = (async () => {
        const scopedConfig = owner ? await configForOutcomeWorkspace(owner) : config;
        const resolved = owner ? await resolveRepoPlaybookPath({ cwd: owner }) : null;
        // Keep the repository's logical file address. Atomic saves may replace
        // a final-component symlink while reflection is generating its deltas.
        const repoPath = resolved ? path.resolve(expandPath(resolved)) : null;
        const repoExists = !!repoPath && await fileExists(repoPath);
        const loaded = await loadMergedPlaybookWithSources(scopedConfig, { cwd: owner, globalOnly: !owner });
        const applicable = loaded.playbook.bullets.filter(bullet =>
          !loaded.blockedBulletIds.has(bullet.id) && appliesInContext(bullet, owner, loaded.repoBulletIds.has(bullet.id)));
        const snapshot = {
          ...loaded.playbook,
          bullets: getActiveBullets({ bullets: applicable }),
        };
        // Resolve current policies from stored provenance before the first
        // diary/model request. Keep the raw snapshot for ownership, exact
        // validation receipts and optimistic concurrency checks.
        const sanitization = await resolveRuleSanitization(snapshot.bullets, scopedConfig, {
          workspace: owner, repoRoot: repoPath ? path.dirname(path.dirname(repoPath)) : undefined,
        });
        const owners = (bullets: PlaybookBullet[]) => new Map(bullets.map(bullet => [
          bullet.id, repoPath && loaded.repoBulletIds.has(bullet.id) ? repoPath : globalPath,
        ] as const));
        return {
          workspace: owner,
          projectRoot: owner && (projectKnown || repoPath) ? resolveProjectRoot(owner) : undefined,
          config: { ...scopedConfig, sanitization }, repoPath, repoExists, snapshot,
          ruleOwners: owners(snapshot.bullets),
          outcomeOwners: owners(applicable),
          outcomeDefinitions: new Map(applicable.map(bullet => [bullet.id, feedbackDefinitionHash(bullet)])),
        };
      })();
      contexts.set(key, pending);
    }
    return pending;
  };

  // 1. Lock the Workspace Log to serialize reflection for this specific workspace
  // Use a specific lock suffix to allow ProcessedLog internal locking to work independently
  const reflectionLockPath = `${logPath}.orchestrator`;

  // Ensure reflections directory exists before lock acquisition (fixes #14)
  // Without this, the lock can fail on fresh installs where ~/.cass-memory/reflections/ doesn't exist
  await ensureDir(path.dirname(reflectionLockPath));

  // A hook-started reflect runs in the background when an agent session ends.
  // Sessions that end together must queue behind the reflect in progress
  // (minutes of LLM calls) instead of failing after the 2 s interactive wait.
  const lockWait = process.env[HOOK_ACTIVE_ENV] === "1" ? HOOK_REFLECTION_LOCK_WAIT : {};
  return withLock(reflectionLockPath, async () => {
    const recoveredCommits: NonNullable<ReflectionOutcome["recoveredCommits"]> = [];
    const recoveredLogs = new Set<string>();
    const rememberRecovery = (recovery: NonNullable<Awaited<ReturnType<typeof recoverReflectionCommit>>>) => {
      recoveredCommits.push({ id: recovery.id, sessionsProcessed: recovery.sessionsProcessed });
      recoveredLogs.add(recovery.logPath);
    };
    // Complete the frozen write set before discovery or any provider request.
    // A dry run reports a pending commit without touching its files or ledger.
    const recovered = await recoverReflectionCommit(globalPath, { dryRun: options.dryRun });
    if (recovered) rememberRecovery(recovered);
    let processedLog = new ProcessedLog(logPath);
    await processedLog.load({ budget: { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes } });
    let indexedLog: ProcessedLog | undefined;
    const recordedAliases = new Map<string, string[]>();
    const processedSession = (sessionPath: string): ProcessedEntry | undefined => {
      const canonical = processedLog.get(sessionPath);
      if (canonical) return canonical;
      // Older ledgers retain absolute addresses that may be symlinks. Index
      // those existing records, not just aliases supplied by this invocation:
      // discovery may report only the real path, or encounter it first. The
      // loaded ledger is byte-bounded; this read-only scan happens at most
      // once for each loaded log and leaves historical fields untouched.
      if (indexedLog !== processedLog) {
        recordedAliases.clear();
        for (const recordedPath of processedLog.getSessionPaths()) {
          const identity = sessionPathFor(recordedPath);
          if (identity === recordedPath) continue;
          const aliases = recordedAliases.get(identity) ?? [];
          aliases.push(recordedPath);
          recordedAliases.set(identity, aliases);
        }
        indexedLog = processedLog;
      }
      const aliases = recordedAliases.get(sessionPath) ?? [];
      if (aliases.length > 1) {
        // Different historical watermarks or retry records cannot be ordered
        // safely by path spelling. Do not choose one and replay/skip evidence.
        throw new Error(`Multiple historical session aliases refer to ${sessionPath}; reconcile their processed-log records before reflecting`);
      }
      return aliases.length ? processedLog.get(aliases[0]!) : undefined;
    };
    const deferredThisRun = new Set<string>();
    const backlogSummary = (updates: ProcessedEntry[] = []): Pick<ReflectionOutcome, "pendingSessions" | "deferredSessions"> => {
      const entries = new Map([...processedLog.getSessionPaths()].map(sessionPath => [
        sessionPathFor(sessionPath), processedLog.get(sessionPath)!,
      ] as const));
      for (const entry of updates) entries.set(sessionPathFor(entry.sessionPath), entry);
      const pendingSessions = [...entries].flatMap(([sessionPath, entry]) => {
        const processedRecords = entry.recordCount;
        const totalRecords = entry.totalRecordCount;
        return processedRecords !== undefined && totalRecords !== undefined && totalRecords > processedRecords
          ? [{ sessionPath, processedRecords, totalRecords, pendingRecords: totalRecords - processedRecords }]
          : [];
      });
      const deferredSessions = [...entries].flatMap(([sessionPath, entry]) => entry.deferredReflection ? [{
        sessionPath, reason: entry.deferredReflection.reason,
        blocked: isReflectionDisabled(options.io) || deferredThisRun.has(sessionPath),
        ...(entry.recordCount !== undefined ? { reflectedRecords: entry.recordCount } : {}),
        ...(entry.deferredReflection.feedbackRecordCount !== undefined
          ? { feedbackRecords: entry.deferredReflection.feedbackRecordCount } : {}),
      }] : []);
      return {
        ...(pendingSessions.length ? { pendingSessions } : {}),
        ...(deferredSessions.length ? { deferredSessions } : {}),
      };
    };
    const errors: string[] = [];
    const failedSessions: NonNullable<ReflectionOutcome["failedSessions"]> = [];
    const feedbackAbstentions: NonNullable<ReflectionOutcome["feedbackAbstentions"]> = [];
    const feedbackDiagnostics = () => feedbackAbstentions.length ? { feedbackAbstentions } : {};
    let autoOutcome: ReflectionOutcome["autoOutcome"] | undefined;
    const outcomeSummary = () => autoOutcome ??= {
      outcomesRecorded: 0,
      feedbackApplied: 0,
      missingRules: [],
      inlineFeedbackDeltas: 0,
    };
    // A failed recovery is retried on the next invocation, not repeatedly
    // during this run when newly reflected sessions are committed below.
    const attemptedOutcomes = new Set<string>();
    const drainPendingOutcomes = async (sourceLog: ProcessedLog, budget: ProcessedLogReadBudget) => {
      const acknowledgements: Array<{ sessionPath: string; outcomeIds: string[] }> = [];
      for (const entry of sourceLog.getPendingOutcomeEntries(globalPath)) {
        const completed = new Set<string>();
        for (const pending of entry.pendingOutcomes ?? []) {
          const id = pendingOutcomeIdentity(pending);
          if (attemptedOutcomes.has(id)) continue;
          attemptedOutcomes.add(id);
          const summary = outcomeSummary();
          try {
            const remoteSource = !!entry.remoteReflection || !!parseRemoteSessionReference(entry.sessionPath);
            const outcomeConfig = await configForOutcomeWorkspace(pending.workspace, remoteSource);
            const record = await persistOutcomeRecord(pending, outcomeConfig);
            summary.outcomesRecorded++;
            const feedback = await applyOutcomeFeedback(record, outcomeConfig);
            summary.feedbackApplied += feedback.applied;
            summary.missingRules = [...new Set([...summary.missingRules, ...feedback.missing])];
            completed.add(id);
          } catch (err: any) {
            errors.push(`Auto-outcome recovery failed for ${entry.sessionPath}: ${err?.message || String(err)}`);
          }
        }
        if (completed.size === 0) continue;
        acknowledgements.push({ sessionPath: entry.sessionPath, outcomeIds: [...completed] });
      }
      try {
        await sourceLog.acknowledgeOutcomes(acknowledgements, { budget, requireExists: true });
      } catch (err: any) {
        // The persisted queue still contains the exact same outcome IDs.
        // Replaying after an interrupted acknowledgement is idempotent.
        errors.push(`Auto-outcome acknowledgement failed: ${err?.message || String(err)}`);
      }
    };
    const drainRecoveredOutcomes = async () => {
      let registeredPaths: string[] = [];
      try {
        const discovered = await discoverPendingOutcomeLogs(globalPath);
        registeredPaths = discovered.logPaths;
        errors.push(...discovered.errors);
      } catch (err: any) {
        errors.push(`Pending-outcome discovery failed: ${err?.message || String(err)}`);
      }
      const currentLogPath = canonicalStoragePath(logPath);
      const registered = new Set(registeredPaths);
      const candidates = new Set([...registered, ...recoveredLogs, currentLogPath]);
      // Bound each pass across all ledgers, including locked ACK reloads and
      // empty-queue verification. Separate phase budgets let one bounded
      // ledger complete instead of consuming its own ACK budget while read.
      const readBudget = { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes };
      const acknowledgementBudget = { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes };
      const pruneBudget = { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes };
      for (const sourcePath of candidates) {
        try {
          const sourceLog = new ProcessedLog(sourcePath);
          await sourceLog.load({
            budget: readBudget,
            requireExists: registered.has(sourcePath) || recoveredLogs.has(sourcePath),
          });
          if (sourceLog.getPendingOutcomeEntries(globalPath).length && !registered.has(sourcePath)) {
            // Adopt an older current-ledger queue before attempting delivery,
            // so a later workspace can still discover an unsuccessful retry.
            await registerPendingOutcomeLog(globalPath, sourcePath);
            registered.add(sourcePath);
          }
          await drainPendingOutcomes(sourceLog, acknowledgementBudget);
          if (sourcePath === currentLogPath) processedLog = sourceLog;
        } catch (err: any) {
          errors.push(`Auto-outcome recovery failed for ledger ${sourcePath}: ${err?.message || String(err)}`);
          continue;
        }
        if (registered.has(sourcePath)) {
          try {
            // Pruning reloads under global→ledger locks and reflushes the
            // empty queue before removing its durable discovery pointer.
            await prunePendingOutcomeLog(globalPath, sourcePath, pruneBudget);
          } catch (err: any) {
            errors.push(`Auto-outcome queue acknowledgement failed for ${sourcePath}: ${err?.message || String(err)}`);
          }
        }
      }
    };
    // Recovery must run even when discovery finds no new sessions. A dry run
    // leaves both the pending queue and its outcome/feedback destinations alone.
    if (!options.dryRun) await drainRecoveredOutcomes();
    if (recoveredCommits.length > 0) {
      // Report recovery separately from newly reflected sessions. Returning
      // here also prevents a retry launched in another workspace from running
      // the frozen sessions again through that workspace's separate ledger.
      return { sessionsProcessed: 0, deltasGenerated: 0, errors, autoOutcome, recoveredCommits,
        ...feedbackDiagnostics(), ...backlogSummary() };
    }

    // 2. Discovery Phase. Each session gets its own applicable snapshot after
    // its workspace is known; the launch repository is not a batch-wide owner.
    let sessions: string[] = [];
    // The diary resolves agent identity once; curation keeps that attribution
    // even when an archived session path has no recognizable agent directory.
    const sourceAgentsBySession = new Map<string, string>();
    // Everything discovery learned per session (growth signals, workspace).
    const discoveryInfo = new Map<string, ReflectionSession>();

    const retryPolicy: SessionRetryPolicy = {
      maxFailures: config.sessionRetryMaxFailures ?? 3,
      cooldownMs: (config.sessionRetryCooldownHours ?? 24) * 60 * 60 * 1000,
    };

    if (options.session) {
      sessions = [sessionPathFor(options.session)];
    } else {
      const found = selection ? { sessions: selection.sessions, errors: [] }
        : await discoverReflectionSessions(config, options, processedLog, processedSession, false);
      errors.push(...found.errors);
      for (const session of found.sessions) {
        const sessionPath = sessionPathFor(session.path);
        if (discoveryInfo.has(sessionPath)) continue;
        if (selection) {
          // A different invocation may have committed since selection. Use
          // its current watermark and retry policy under the ledger lock.
          const eligibility = classifyDiscoveredSession(processedSession(sessionPath), session, retryPolicy, selection.remote,
            Date.now(), isReflectionDisabled(options.io));
          if (eligibility === "skip") continue;
        }
        sessions.push(sessionPath);
        discoveryInfo.set(sessionPath, session);
      }
    }

    // An explicitly named session that was processed before is re-examined
    // only when it can be resumed from a watermark (new turns), or with
    // --force. A failed one is retried regardless of any cooldown.
    const unprocessed = sessions.filter((s) => {
      if (!options.session) return true;
      const entry = processedSession(s);
      if (!entry || entry.status === "failed" || options.force) return true;
      return entry.recordCount !== undefined || entry.deferredReflection !== undefined;
    });
    if (unprocessed.length === 0) {
      return { sessionsProcessed: 0, deltasGenerated: 0, errors, autoOutcome, ...backlogSummary() };
    }

    options.onProgress?.({ phase: "discovery", totalSessions: unprocessed.length });

    // 4. Reflection Phase (LLM) - Done WITHOUT holding playbook locks
    let allDeltas: PlaybookDelta[] = [];
    let pendingProcessedEntries: ProcessedEntry[] = [];
    // Log updates that do not count as a reflected session: growth that added
    // no new records (refreshes the growth signals so discovery stops picking
    // the session), and failed attempts (bounded retry, #85).
    const pendingRefreshEntries: ProcessedEntry[] = [];
    const pendingFailureEntries: ProcessedEntry[] = [];
    const deltaProvenance = new Map<PlaybookDelta, { sessionPath: string; context: ReflectionContext }>();
    const validationRecords = new Map<PlaybookDelta, RuleValidationRecord>();
    const completedProposals = new Map<string, PlaybookDelta[]>();
    const sessionInlineFeedbackCounts = new Map<string, number>();
    const feedbackEvidence = new Map<string, Map<string, string[]>>();
    const feedbackByDelta = new Map<PlaybookDelta, string[]>();
    const creationByDelta = new Map<PlaybookDelta, string[]>();
    const judgedRulesBySession = new Map<string, Set<string>>();
    const feedbackAttribution = {
      bySession: feedbackEvidence, byDelta: feedbackByDelta, creationByDelta, judgedRules: judgedRulesBySession,
    };
    const pendingOutcomes = new Map<string, Array<{ input: OutcomeInput; context: ReflectionContext }>>();
    const sourceProvenance = new Map<string, Pick<ProcessedEntry, "sourceAgent" | "sourceWorkspace" | "remoteReflection">>();
    let sessionsProcessed = 0;
    let inlineFeedbackDeltaCount = 0;

    const recordSessionFailure = (sessionPath: string, message: string, proposedDeltas?: PlaybookDelta[]) => {
      errors.push(`Failed to process ${sessionPath}: ${message}`);
      if (proposedDeltas !== undefined) failedSessions.push({ sessionPath, error: message, proposedDeltas });
      const prior = processedSession(sessionPath);
      // Preserve the last successful boundary. A forced legacy session with
      // no watermark must retain its processed marker to prevent double grading.
      if (!prior || prior.status === "failed" || prior.recordCount !== undefined || prior.deferredReflection) pendingFailureEntries.push({
        ...(prior ?? {}),
        ...sourceProvenance.get(sessionPath),
        sessionPath,
        processedAt: prior?.processedAt ?? now(),
        deltasGenerated: prior?.deltasGenerated ?? 0,
        status: "failed",
        failures: (prior?.status === "failed" ? (prior.failures ?? 1) : 0) + 1,
        lastFailureAt: now(),
        lastError: message.slice(0, 500),
      });
      options.onProgress?.({
        phase: "session_error", index: unprocessed.indexOf(sessionPath) + 1,
        totalSessions: unprocessed.length, sessionPath, error: message,
      });
    };

    for (let i = 0; i < unprocessed.length; i++) {
      const sessionPath = unprocessed[i]!;
      options.onProgress?.({
        phase: "session_start",
        index: i + 1,
        totalSessions: unprocessed.length,
        sessionPath,
      });

      const prior = processedSession(sessionPath);
      const priorDone = prior !== undefined && prior.status !== "failed";
      const watermark = prior?.recordCount;
      const deferred = prior?.deferredReflection;
      const reflectionDisabled = isReflectionDisabled(options.io);
      // Extraction and feedback advance independently while the model is off.
      // Enabling it resumes the unreflected source, without grading it twice.
      const feedbackWatermark = deferred?.feedbackRecordCount ?? watermark;
      const processingWatermark = reflectionDisabled ? feedbackWatermark : watermark;
      // Turns before the watermark (or, without one, a processed session's
      // whole transcript) were graded by an earlier pass.
      const previouslyGraded = priorDone || watermark !== undefined || deferred !== undefined;
      const discovered = discoveryInfo.get(sessionPath);
      const forceFull = !!options.force && !!options.session;
      // Resume from the watermark: reflect only records added since (#85).
      const incremental = processingWatermark !== undefined && !forceFull;
      // Size is read BEFORE exporting: growth during the export then shows up
      // as growth next time instead of being hidden behind the stored size.
      const growthSignals: Pick<ProcessedEntry, "messageCount" | "endedAt" | "sizeBytes"> = {};
      const messageCount = discovered?.messageCount ?? prior?.messageCount;
      if (messageCount !== undefined) growthSignals.messageCount = messageCount;
      const endedAt = discovered?.endedAt ?? prior?.endedAt;
      if (endedAt) growthSignals.endedAt = endedAt;
      const remote = parseRemoteSessionReference(sessionPath);
      const sizeBytes = remote ? undefined : statSizeSync(sessionPath);
      if (sizeBytes !== undefined) growthSignals.sizeBytes = sizeBytes;
      let proposedDeltas: PlaybookDelta[] | undefined;

      try {
        const sessionDestination = remote
          ? destinationWorkspace ?? discovered?.destinationWorkspace : undefined;
        if (remote && (!sessionDestination || parseRemoteSessionReference(sessionDestination) ||
            !fs.statSync(sessionDestination).isDirectory())) {
          throw new Error("Remote reflection requires an existing local destination directory");
        }
        if (remote && prior?.remoteReflection) {
          if (prior.remoteReflection.destinationWorkspace !== sessionDestination ||
              prior.remoteReflection.globalPlaybookPath !== globalPath) {
            throw new Error("Remote reflection destination or global playbook changed; resume with the original destination and playbook");
          }
        } else if (remote && prior?.recordCount !== undefined) {
          throw new Error("Remote reflection watermark is missing its frozen ownership; repair the processed log before retrying");
        }
        let content = "";
        let sliceNote = "";
        const snapshot = await cassExportRecordSnapshot(
          sessionPath, config.cassPath, undefined, config.cassExportTimeoutSeconds, config,
        );
        const { records, malformedLines, metadata: snapshotMetadata } = snapshot;
        const fileMetadata = remote ? {} : readSessionMetadata(sessionPath);
        const fileWorkspace = fileMetadata.workspace;
        const exportedWorkspaces = sessionExportWorkspaces(snapshot);
        const exportedWorkspace = snapshotMetadata?.workspace ?? exportedWorkspaces[0];
        const localWorkspaces = remote ? [] : [...new Set([
          ...(fileWorkspace ? [fileWorkspace] : []), ...exportedWorkspaces,
        ].map(normalizeWorkspacePath))];
        const localSource = remote ? undefined : localSessionWorkspace(localWorkspaces);
        const sessionWorkspace = localSource?.workspace ?? exportedWorkspace ?? discovered?.workspace;
        // Discovery can be stale. Check again before refreshing an old
        // watermark, sending a diary to a provider, or attributing feedback.
        const outside = !remote && options.workspace && [fileWorkspace, exportedWorkspace, discovered?.workspace,
          ...(localSource && !localSource.conflict ? [localSource.workspace] : [])]
          .find(workspace => workspace && !workspaceMatches(configWorkspace, workspace));
        if (outside || (!remote && options.workspace && !sessionWorkspace && !options.session)) {
          const reason = outside
            ? `Session workspace ${outside} is outside the requested workspace ${configWorkspace}`
            : `Session no longer has workspace metadata for the requested workspace ${configWorkspace}`;
          if (options.session) errors.push(`${sessionPath}: ${reason}`);
          options.onProgress?.({ phase: "session_skip", index: i + 1, totalSessions: unprocessed.length, sessionPath, reason });
          continue;
        }
        if (fileWorkspace && exportedWorkspace && !sameLocalSourceProject(fileWorkspace, exportedWorkspace)) {
          throw new Error(`Original transcript workspace ${fileWorkspace} disagrees with exported workspace ${exportedWorkspace}`);
        }
        if (localSource?.conflict) {
          throw new Error("Transcript contains conflicting source project metadata; repair the source ownership before retrying reflection");
        }
        if (malformedLines > 0) {
          throw new Error(`Incomplete JSONL transcript: ${malformedLines} malformed record(s); retry after the transcript is repaired`);
        }
        const structuredTranscript = [".json", ".jsonl"].includes(path.extname(sessionPath).toLowerCase());
        if (records === null && (remote || watermark !== undefined || deferred?.feedbackRecordCount !== undefined || structuredTranscript)) {
          // Neither a partial first pass nor --force may replace resumable
          // progress with a legacy marker that hides later continuations.
          // Genuinely text-only archives can still use their ordinary export.
          throw new Error(`Failed to export session records: ${sessionPath}; structured evidence is required before advancing reflection progress`);
        }
        const sourceCheckouts = [...new Set(localWorkspaces.map(resolveCheckoutRoot))];
        if (sourceCheckouts.length > 1) {
          // Linked checkouts share project identity, but an override can own a
          // different instruction under the same ID. The global owner is
          // already frozen for this batch; compare effective repository owners.
          const repoOwners = await Promise.all(sourceCheckouts.map(async cwd => {
            const owner = await resolveRepoPlaybookPath({ cwd });
            return owner && await fileExists(owner) ? canonicalStoragePath(owner) : null;
          }));
          if (new Set(repoOwners).size > 1) {
            throw new Error("Transcript contains conflicting source project metadata; its recorded checkouts select different playbook owners");
          }
        }
        let sourcePolicies: ReturnType<typeof getSanitizeConfig>[];
        try {
          sourcePolicies = await Promise.all(localWorkspaces.map(async workspace =>
            getSanitizeConfig(await configForOutcomeWorkspace(workspace))));
        } catch {
          throw new Error("Cannot resolve privacy policy for every source workspace; repair its configuration before retrying reflection");
        }
        if (remote && exportedWorkspace) {
          // Remote paths belong to the source host. Do not infer their git
          // roots, aliases or nested repositories from the local filesystem.
          const source = path.posix.normalize(exportedWorkspace).replace(/\/$/, "") || "/";
          for (const marker of exportedWorkspaces) {
            const directory = path.posix.normalize(marker).replace(/\/$/, "") || "/";
            if (!path.posix.isAbsolute(marker) || marker.split("/").includes("..") || marker.includes("\0") || !(directory === source ||
                (source !== "/" && directory.startsWith(`${source}/`)) ||
                (directory !== "/" && source.startsWith(`${directory}/`)))) {
              throw new Error("Transcript contains conflicting source project metadata; repair the source ownership before retrying reflection");
            }
          }
        }

        // The source path is literal SSH provenance. Only the explicitly
        // chosen destination may supply local policy and rule ownership.
        if (remote && (!exportedWorkspace || !path.posix.isAbsolute(exportedWorkspace) ||
            exportedWorkspace.split("/").includes("..") || exportedWorkspace.includes("\0"))) {
          throw new Error("Remote reflection requires an absolute source workspace in the verified export");
        }
        if (remote && selection?.remote) {
          const mapped = resolveRemoteLearningDestination(sessionPath, exportedWorkspace!, config);
          if (!mapped || mapped !== sessionDestination) {
            throw new Error("Verified remote source no longer maps to the selected local destination");
          }
          if (exportedWorkspaces.some(marker => resolveRemoteLearningDestination(sessionPath, marker, config) !== mapped)) {
            throw new Error("Transcript contains conflicting source project metadata; its recorded directories do not share the selected learning destination");
          }
          const indexedWorkspace = discovered?.workspace ? parseRemoteSessionReference(discovered.workspace) : undefined;
          const normalizedSource = path.posix.normalize(exportedWorkspace!).replace(/\/$/, "") || "/";
          const normalizedIndexed = indexedWorkspace
            ? path.posix.normalize(indexedWorkspace.sessionPath).replace(/\/$/, "") || "/" : undefined;
          if (!indexedWorkspace || indexedWorkspace.host !== remote.host || normalizedIndexed !== normalizedSource) {
            throw new Error("Verified remote source workspace disagrees with discovery provenance");
          }
          const exportedAgent = canonicalAgentName(snapshotMetadata?.agent);
          const indexedAgent = canonicalAgentName(discovered?.agent);
          if (indexedAgent && indexedAgent !== "unknown" && exportedAgent && exportedAgent !== "unknown" && exportedAgent !== indexedAgent) {
            throw new Error("Verified remote source agent disagrees with discovery provenance");
          }
          const allowedAgents = new Set((options.agent ?? "").split(",").map(canonicalAgentName).filter(Boolean));
          if (allowedAgents.size && !allowedAgents.has(exportedAgent)) {
            throw new Error("Verified remote source does not match the requested agent filter");
          }
          if (options.workspace && !workspaceMatches(configWorkspace, mapped)) {
            throw new Error("Verified remote destination is outside the requested workspace");
          }
        }
        // Only an explicit single-session selection can supply missing source
        // ownership. A typo or file path must not invent a project whose rules
        // can never be retrieved; automatic workspace filters are not owners.
        if (!remote && !sessionWorkspace && options.session && options.workspace !== undefined) {
          let existingDirectory = false;
          try {
            existingDirectory = !parseRemoteSessionReference(options.workspace.trim()) &&
              fs.statSync(configWorkspace).isDirectory();
          } catch {
            // A missing, malformed or unreadable fallback has no trusted owner.
          }
          if (!existingDirectory) {
            throw new Error("An explicit workspace fallback must be an existing local directory; retry --session with --workspace <project>");
          }
        }
        const requestedWorkspace = remote ? sessionDestination
          : sessionWorkspace ?? (options.session ? options.workspace : undefined);
        const context = await contextForSession(
          requestedWorkspace ?? (options.session ? runWorkspace : undefined),
          requestedWorkspace !== undefined,
        );
        const policies = [getSanitizeConfig(context.config), ...sourcePolicies];
        // Do not mutate the cached context: another session in this batch may
        // have different source checkouts and privacy requirements.
        const sessionConfig = { ...context.config, sanitization: {
          ...context.config.sanitization,
          enabled: policies.some(policy => policy.enabled),
          extraPatterns: [...new Set(policies.flatMap(policy => policy.extraPatterns))],
        } };
        const projectRoot = context.projectRoot;
        const sourceWorkspace = remote
          ? formatRemoteSessionReference(remote.host, exportedWorkspace!) : context.workspace;
        const remoteReflection: ProcessedEntry["remoteReflection"] = remote ? {
          sourceWorkspace: sourceWorkspace!,
          destinationWorkspace: sessionDestination!,
          globalPlaybookPath: globalPath,
          repoPlaybookPath: context.repoPath ? canonicalStoragePath(context.repoPath) : null,
          projectRoot: projectRoot!,
          projectRuleRouting: sessionConfig.projectRuleRouting,
        } : undefined;
        if (remoteReflection && prior?.remoteReflection &&
            Object.keys(remoteReflection).some(key =>
              remoteReflection[key as keyof typeof remoteReflection] !== prior.remoteReflection![key as keyof typeof remoteReflection])) {
          throw new Error("Remote source provenance or destination ownership changed; restore the original mapping and policy before resuming");
        }
        sourceProvenance.set(sessionPath, {
          sourceAgent: snapshotMetadata?.agent ?? fileMetadata.agent ?? discovered?.agent,
          sourceWorkspace,
          ...(remoteReflection ? { remoteReflection } : {}),
        });
        // Extraction pins its entire consumed prefix. Deferred feedback has
        // its own prefix because grading can advance ahead of extraction;
        // neither boundary may turn rewritten evidence into fresh use.
        let deferredSourceChanged = false;
        if (deferred?.feedbackRecordCount !== undefined && records) {
          const count = deferred.feedbackRecordCount;
          deferredSourceChanged = count > records.length || count < (watermark ?? 0) ||
            feedbackPrefixHash(records, Math.min(count, records.length)) !== deferred.feedbackPrefixHash;
        } else if (deferred?.feedbackTextHash && records) deferredSourceChanged = true;
        if (deferredSourceChanged && !forceFull) {
          throw new Error("Deferred transcript was rewritten before extraction could resume; restore the original transcript or use --force to deliberately learn its current contents without regrading old feedback");
        }
        const extractionBoundaryIntact = !records || watermark === undefined ||
          (records.length >= watermark && (prior?.recordPrefixHash !== undefined
            ? recordPrefixHash(records, watermark) === prior.recordPrefixHash
            : watermark === 0 || prior?.lastRecordHash === undefined ||
              hashRecord(records[watermark - 1]) === prior.lastRecordHash));
        if (incremental) {
          if (records === null) {
            throw new Error(`Failed to export session: ${sessionPath}`);
          }
          const total = records.length;
          const cursor = processingWatermark!;
          const observedTotal = prior?.totalRecordCount ?? cursor;
          const hasBacklog = observedTotal > cursor;
          const rewritten =
            total < cursor ||
            (hasBacklog && total < observedTotal) ||
            !extractionBoundaryIntact;
          if (rewritten && (hasBacklog || deferred)) {
            throw new Error("Unfinished transcript was rewritten before its saved boundary could be resumed; restore the original transcript or use --force to deliberately reflect its current contents");
          }
          if (rewritten || total === cursor) {
            // Nothing to reflect. A rewritten transcript cannot be sliced
            // safely, so its current end becomes the new watermark rather than
            // re-reflecting (and re-counting) turns seen before.
            options.onProgress?.({
              phase: "session_skip",
              index: i + 1,
              totalSessions: unprocessed.length,
              sessionPath,
              reason: rewritten
                ? "Transcript was rewritten since it was last reflected; only turns added from now on will be reflected"
                : deferred && reflectionDisabled ? "No new feedback; extraction awaits an enabled LLM"
                  : "No new messages since the last reflection",
            });
            // Enrich a legacy boundary only under its existing canonical key.
            // An unchanged explicit replay of a historical alias stays a no-op.
            const upgradeLegacyPrefix = prior?.recordPrefixHash === undefined && prior?.sessionPath === sessionPath;
            if (!options.session || !priorDone || rewritten || upgradeLegacyPrefix) {
              pendingRefreshEntries.push({
                sessionPath,
                processedAt: prior?.processedAt ?? now(),
                ...(prior?.diaryId ? { diaryId: prior.diaryId } : {}),
                deltasGenerated: prior?.deltasGenerated ?? 0,
                pendingOutcomes: prior?.pendingOutcomes,
                ...sourceProvenance.get(sessionPath),
                ...watermarkFor(records, deferred ? (watermark ?? 0) : records.length),
                ...(deferred ? { deferredReflection: deferred } : {}),
                ...growthSignals,
              });
            }
            continue;
          }
        }

        // Before diary/reflector transmission,
        // render the original records with this project's additional privacy
        // patterns as well as the run's protections.
        const sourceParts = records
          ? formatSessionRecordParts(records, sessionConfig, { includeToolEvidence: true }) : [];
        const startRecord = incremental ? (processingWatermark ?? 0) : 0;
        const endRecord = records
          ? forceFull ? records.length : boundedRecordEnd(sourceParts, startRecord, sessionConfig.reflectSessionMaxChars ?? 200_000)
          : 0;
        const watermarkFields = records ? watermarkFor(records, endRecord) : {};
        const rendered = sourceParts.slice(startRecord, endRecord).join("");
        if (incremental) {
          sliceNote = reflectionDisabled
            ? `[Feedback continuation: records ${startRecord + 1}-${endRecord} only. Earlier feedback was already consumed; extraction is deferred.]\n\n`
            : `[Continuation of a session reflected earlier: records ${startRecord + 1}-${endRecord} only. Earlier turns were already reflected.]\n\n`;
        }
        if (records && endRecord < records.length) {
          sliceNote += `[Source backlog: this pass covers records ${startRecord + 1}-${endRecord} of ${records.length}. Later records will be reflected in a subsequent pass.]\n\n`;
        }
        // Older exporters and Markdown sessions may only have a text view.
        if (!rendered && !incremental && !remote) {
          const exported = await cassExport(sessionPath, "text", config.cassPath, sessionConfig, undefined, "learning");
          if (exported === null) throw new Error(`Failed to export session: ${sessionPath}`);
          content = exported;
        }
        const sanitization = getSanitizeConfig(sessionConfig);
        content = rendered || sanitize(content, {
          ...sanitization, extraPatterns: compileExtraPatterns(sanitization.extraPatterns),
        });
        if (deferred?.feedbackTextHash) {
          deferredSourceChanged ||= feedbackTextHash(content) !== deferred.feedbackTextHash;
          if (deferredSourceChanged && !forceFull) {
            throw new Error("Deferred transcript was rewritten before extraction could resume; restore the original transcript or use --force to deliberately learn its current contents without regrading old feedback");
          }
          if (reflectionDisabled && !forceFull && !deferredSourceChanged) {
            options.onProgress?.({ phase: "session_skip", index: i + 1, totalSessions: unprocessed.length,
              sessionPath, reason: "No new feedback; extraction awaits an enabled LLM" });
            continue;
          }
        }
        const progressFields = (extractionSkipped: boolean): Pick<ProcessedEntry,
          "recordCount" | "totalRecordCount" | "lastRecordHash" | "recordPrefixHash" | "deferredReflection"> => {
          if (extractionSkipped) {
            if (!records) return { deferredReflection: { reason: "llm-disabled", feedbackTextHash: feedbackTextHash(content) } };
            const retained = forceFull ? 0 : (watermark ?? 0);
            const consumed = deferredSourceChanged ? endRecord : Math.max(endRecord, deferred?.feedbackRecordCount ?? 0);
            return {
              ...watermarkFor(records, retained),
              deferredReflection: { reason: "llm-disabled", feedbackRecordCount: consumed,
                feedbackPrefixHash: feedbackPrefixHash(records, consumed) },
            };
          }
          return { ...watermarkFields,
            ...(!deferredSourceChanged && deferred?.feedbackRecordCount !== undefined && endRecord < deferred.feedbackRecordCount
              ? { deferredReflection: deferred } : {}),
          };
        };
        // Tool inputs/results explain what happened, but a tool listing rules
        // is not evidence that the agent followed or judged those rules.
        // Keep attribution on conversational records, including abstention
        // when a continuation contains only tool evidence.
        const gradingParts = records ? formatSessionRecordParts(records, sessionConfig) : [];
        let gradingStartRecord = records
          ? Math.max(startRecord, Math.min(endRecord, feedbackWatermark ?? startRecord)) : startRecord;
        let gradingSource = records ? gradingParts.slice(gradingStartRecord, endRecord).join("") : content;
        if (deferred?.feedbackTextHash) gradingSource = "";
        if (forceFull && previouslyGraded) {
          gradingSource = "";
          gradingStartRecord = endRecord;
          // Force may revisit the whole transcript for rule extraction, but
          // feedback still requires the same intact boundary as an ordinary
          // incremental pass. A longer rewritten transcript is not new use.
          if (records && feedbackWatermark !== undefined && records.length > feedbackWatermark &&
              extractionBoundaryIntact && !deferredSourceChanged) {
            gradingStartRecord = feedbackWatermark;
            gradingSource = gradingParts.slice(feedbackWatermark, endRecord).join("");
          }
        }

        // #76: a transcript carrying cm's private payload marker is a recording
        // of one of cm's OWN `claude -p` / codex / gemini calls, not a work
        // session. Reflecting on it feeds cm's reflector prompt back into the
        // playbook and auto-grades every bullet id that prompt embedded.
        //
        // Path exclusion in findUnprocessedSessions is the primary defence;
        // this catches the cases it cannot see — CLI tools that do not key
        // their transcript directory on the cwd (codex, gemini), an explicit
        // `--session <path>`, and transcripts written before the cwd tag
        // existed. Marked processed so it never consumes the discovery budget
        // again, exactly like the empty-session path below.
        //
        // This errs on the safe side on purpose: a genuine session that quotes
        // one of cm's prompts verbatim is skipped too. cm never writes this
        // marker to stdout, a log or a playbook, so that requires someone to
        // paste cm's internal prompt into their own transcript. Losing one
        // session's insights is much cheaper than re-opening the loop, and the
        // skip is reported with an explicit reason rather than silently.
        if (isCmSubprocessSession(records ?? [], sessionPath, sessionConfig.cliSubprocessCwd) ||
            containsCmSubprocessPayload(content)) {
          options.onProgress?.({
            phase: "session_skip",
            index: i + 1,
            totalSessions: unprocessed.length,
            sessionPath,
            reason: "Transcript of cm's own LLM subprocess call",
          });
          pendingProcessedEntries.push({
            sessionPath,
            processedAt: now(),
            deltasGenerated: 0,
            pendingOutcomes: prior?.pendingOutcomes,
            ...sourceProvenance.get(sessionPath),
            ...(records ? watermarkFor(records) : watermarkFields),
            ...growthSignals,
          });
          continue;
        }

        // Empty windows need no diary. Short conversational feedback for a
        // known rule is meaningful even when it is the entire session: do
        // not acknowledge it before its helpful/harmful event is committed.
        // Tool output and unknown IDs do not exempt a session from the noise
        // filter. Nonempty continuation windows can also contain corrections.
        const hasRecordWindow = records && (startRecord > 0 || endRecord < records.length);
        const hasExplicitFeedback = content.length < 50 && parseInlineFeedback(gradingSource)
          .some(feedback => context.outcomeOwners.has(feedback.bulletId));
        if (content.length === 0 || (content.length < 50 && !hasRecordWindow && !hasExplicitFeedback && !deferred)) {
          options.onProgress?.({
            phase: "session_skip",
            index: i + 1,
            totalSessions: unprocessed.length,
            sessionPath,
            reason: "Session content too short",
          });

          // Deliberately ignored noise needs no future model pass. If an
          // earlier meaningful window was deferred, retain that work while
          // acknowledging this empty feedback window independently.
          const keepDeferred = reflectionDisabled && deferred !== undefined;
          pendingProcessedEntries.push({
            sessionPath,
            processedAt: now(),
            deltasGenerated: 0,
            pendingOutcomes: prior?.pendingOutcomes,
            ...sourceProvenance.get(sessionPath),
            ...progressFields(keepDeferred),
            ...growthSignals,
          });
          if (keepDeferred) deferredThisRun.add(sessionPath);
          continue;
        }

        const indexedAgent = canonicalAgentName(discovered?.agent);
        const diary = await generateDiaryFromContent(sessionPath, sliceNote + content, sessionConfig, {
          agent: remote ? snapshotMetadata?.agent
            : indexedAgent && indexedAgent !== "unknown" ? indexedAgent : fileMetadata.agent,
          ...(sourceWorkspace ? { workspace: sourceWorkspace } : {}),
          persist: !options.dryRun,
        });

        sourceAgentsBySession.set(sessionPath, diary.agent);
        // Preserve original details that diary summarization can omit. The
        // reflector receives exactly this session's sanitized segment: a
        // continuation must never reintroduce previously reflected turns.
        const reflectResult = await reflectOnSession(
          diary, context.snapshot, sessionConfig, options.io, sliceNote + content,
        );
        proposedDeltas = reflectResult.deltas;
        if (reflectResult.failure !== undefined) {
          // A later pass can fail after earlier passes produced useful
          // proposals. Keep those for review, but do not apply or grade an
          // incomplete session: replay must not duplicate learned feedback or
          // advance the transcript watermark past work that never completed.
          throw new Error(`Reflector failed: ${reflectResult.failure}`);
        }

        // Keep ungradable model judgments until the evidence gate below so
        // their abstentions remain visible and reserve the affected rule IDs.
        const reflectedDeltas = reflectResult.deltas;

        // Validation
        const validatedDeltas: PlaybookDelta[] = [];
        for (const delta of reflectedDeltas) {
          // The model supplies the scope, not the project identity. Bind the
          // actual session project before looking for corroborating evidence.
          if (delta.type === "add" && delta.bullet.scope === "workspace") {
            if (!projectRoot) {
              // Making project-specific advice global changes its meaning.
              // Retain the complete session as retryable, including otherwise
              // valid proposals and feedback, instead of acknowledging partial
              // learning with an instruction whose applicability was lost.
              throw new Error("Cannot learn a workspace-scoped rule without a known source project; retry this session with --session <transcript> --workspace <project>");
            }
            delta.bullet.workspace = projectRoot;
          }
          let validationDelta: PlaybookDelta = delta;
          let replacedRules: RuleValidationRecord["replacedRules"];
          if (delta.type === "replace" || delta.type === "merge") {
            const ids = delta.type === "replace" ? [delta.bulletId] : delta.bulletIds;
            const sources = ids.map(id => {
              const original = context.snapshot.bullets.find(bullet => bullet.id === id);
              if (!original || !context.ruleOwners.has(id)) return undefined;
              // Resolve portable definitions using their actual captured owner,
              // never the model's choice of workspace or a colliding rule ID.
              return original.scope === "workspace" && !original.workspace?.trim() &&
                context.repoPath && context.ruleOwners.get(id) === context.repoPath
                ? { ...original, workspace: path.dirname(path.dirname(context.repoPath)) } : original;
            });
            const first = sources[0];
            if (first && sources.every((source): source is PlaybookBullet => source !== undefined)) {
              replacedRules = sources.map(source => ({ id: source.id, rule: snapshotRuleDefinition(source) }));
              validationDelta = {
                type: "add", sourceSession: sessionPath, reason: delta.reason ?? "Validate proposed successor",
                bullet: { ...snapshotRuleDefinition(first), category: first.category,
                  content: delta.type === "replace" ? delta.newContent : delta.mergedContent },
              };
            }
          }
          const evaluatedRule = validationDelta.type === "add" ? snapshotRuleDefinition(validationDelta.bullet) : undefined;
          const validation = await validateDelta(validationDelta, sessionConfig, undefined, options.io, replacedRules);
          if (validation.valid) {
            if (evaluatedRule) {
              const result = validation.result;
              validationRecords.set(delta, {
                  validatedAt: now(),
                  sourceSession: sessionPath,
                  sourceDiaryId: diary.id,
                  ...(diary.workspace ? { sourceWorkspace: diary.workspace } : {}),
                  rule: evaluatedRule,
                  ...(replacedRules ? { replacedRules } : {}),
                  method: validation.gate ? "history" : sessionConfig.validationEnabled ? "skipped" : "disabled",
                  ...(result ? { verdict: result.verdict, confidence: result.confidence } : {}),
                  suggestedState: validation.gate?.suggestedState === "active" ? "active" : "draft",
                  reason: result?.reason ?? validation.gate?.reason ??
                    validation.decisionLog?.at(-1)?.reason ?? "Validation was not performed",
                  evidence: [...(result?.supportingEvidence ?? []), ...(result?.contradictingEvidence ?? [])],
                  ...(validation.gate?.historyIssues?.length
                    ? { historyIssues: [...validation.gate.historyIssues] } : {}),
              });
            }
            if (delta.type === "add") {
              // The reflector schema excludes state. Only the independent
              // evidence gate can approve an active initial state.
              if (validation.gate?.suggestedState === "active") {
                delta.bullet.state = "active";
              } else {
                delete delta.bullet.state;
              }
              if (validation.result?.refinedRule) delta.bullet.content = validation.result.refinedRule;
            }
            validatedDeltas.push(delta);
          }
        }

        // Keep this session's entire change set local until every processing
        // step succeeds. Grading or progress reporting can still fail after
        // reflection; those failures must not leak proposals into curation.
        let sessionDeltas = [...validatedDeltas];
        let sessionInlineFeedbackCount = 0;
        let sessionEvidence: Map<string, string[]> | undefined;
        const sessionDeltaEvidence = new Map<PlaybookDelta, string[]>();
        const unverifiedFeedbackIds = new Set(reflectResult.unverifiedFeedbackIds ?? []);
        const sessionOutcomes: Array<{ input: OutcomeInput; context: ReflectionContext }> = [];
        // A catch-up or forced extraction can show the model an already
        // graded prefix. Resolve against the entire supplied part (including
        // ambiguity there), but credit only records past the verified cursor.
        // A rewritten force has no eligible suffix.
        const canGradeModelEvidence = gradingStartRecord < endRecord && gradingSource.trim().length > 0;
        const resolveModelQuotes = records && reflectResult.sourceEvidence?.size
          ? createTranscriptQuoteResolver(sessionPath, records, sessionConfig, {
            startRecord, endRecord,
            providerSource: {
              startRecord, prefix: sliceNote, chunks: reflectResult.sourceChunks ?? [],
              sanitization: reflectResult.sourceSanitization ?? sessionConfig.sanitization,
              mode: reflectResult.sourceMode ?? "chunked",
            },
          }) : () => [];
        for (const delta of validatedDeltas) {
          if (delta.type !== "add" && delta.type !== "helpful" && delta.type !== "harmful") continue;
          const witnesses = reflectResult.sourceEvidence?.get(delta) ?? [];
          const perQuoteKeys = canGradeModelEvidence
            ? witnesses.map(witness => resolveModelQuotes([witness.quote], witness.sourcePart, gradingStartRecord))
            : [];
          const keys = perQuoteKeys.length > 0 && perQuoteKeys.every(keys => keys.length > 0)
            ? [...new Set(perQuoteKeys.flat())] : [];
          // A new lesson can originate in a previously graded prefix. Keep
          // those records consumed for its future replays, without allowing
          // them to reinforce an existing rule during this pass.
          if (delta.type === "add" && witnesses.length && !keys.length) {
            const creation = witnesses.flatMap(witness => resolveModelQuotes([witness.quote], witness.sourcePart));
            if (creation.length) creationByDelta.set(delta, creation);
          }
          // Empty attribution is an abstention, never a fallback to inferred
          // session-level votes. This also covers text-only exporters, tool
          // output, ambiguous quotations, and already graded records.
          sessionDeltaEvidence.set(delta, keys);
          if (delta.type !== "add" && keys.length === 0) unverifiedFeedbackIds.add(delta.bulletId);
        }
        sessionDeltas = sessionDeltas.filter(delta =>
          (delta.type !== "helpful" && delta.type !== "harmful") ||
          (sessionDeltaEvidence.get(delta)?.length ?? 0) > 0);

        // 4b. Auto-outcome: extract rule IDs, inline feedback, and classify session
        //
        // Grading reads a payload-stripped copy (#76). A bullet id or inline
        // feedback comment that only ever appears inside a prompt cm itself
        // wrote was never used or judged by an agent, so it must not earn a
        // helpful/harmful event.
        //
        // Defence in depth: the skip above means no payload should reach this
        // point today. It stays because grading is the step that actually
        // corrupted playbooks in #76 — if the skip is ever narrowed, or a
        // future caller reaches the auto-outcome block another way, cm's own
        // prompts must still be unable to award themselves helpful counts.
        const gradableContent = stripCmSubprocessPayloads(gradingSource);
        if (gradableContent) {
          // All grading paths share original-record identities. A different
          // processed ledger or a changed model verdict must not turn the
          // same transcript into independent confidence evidence. The full
          // stream preserves occurrence numbers for genuinely appended use.
          // Parse inline feedback comments (// [cass: helpful b-xyz] - reason)
          const inlineDeltas: Array<Extract<PlaybookDelta, { type: "helpful" | "harmful" }>> = [];
          if (records) {
            sessionEvidence = new Map();
            for (const entry of buildTranscriptRecordEvidence(sessionPath, records, sessionConfig, {
              startRecord: gradingStartRecord, endRecord, ruleIds: [...context.outcomeOwners.keys()],
            })) {
              for (const ruleId of entry.ruleIds) {
                const keys = sessionEvidence.get(ruleId) ?? [];
                keys.push(entry.recordKey);
                sessionEvidence.set(ruleId, keys);
              }
              for (const delta of inlineFeedbackToDeltas(entry.inlineFeedback, sessionPath)) {
                // Distinct annotated records can carry different verdicts.
                // Each annotation owns only its actual source record.
                sessionDeltaEvidence.set(delta, [entry.recordKey]);
                inlineDeltas.push(delta);
              }
            }
            // A context response or file read may contain rule IDs and even
            // feedback examples. An explicit empty key set prevents those
            // tool-only citations from falling back to inferred session-level
            // feedback when the reflector repeats them. Other conversational
            // judgments keep their existing attribution policy.
            const cited = (source: string): Set<string> => new Set([
              ...extractRuleIdsFromTranscript(source),
              ...parseInlineFeedback(source).map(feedback => feedback.bulletId.toLowerCase()),
            ]);
            const conversationalIds = cited(gradableContent);
            const sourceIds = cited(content);
            for (const ruleId of context.outcomeOwners.keys()) {
              if (sourceIds.has(ruleId.toLowerCase()) && !conversationalIds.has(ruleId.toLowerCase())) {
                sessionEvidence.set(ruleId, []);
              }
            }
          } else inlineDeltas.push(...inlineFeedbackToDeltas(parseInlineFeedback(gradableContent), sessionPath));
          const inlineFeedbackIds = new Set(inlineDeltas.map(delta => delta.bulletId.toLowerCase()));
          if (inlineDeltas.length > 0) {
            // Direct judgements from the session outrank the reflector's
            // interpretation. Keeping both can turn one observation into
            // contradictory helpful and harmful events for the same rule.
            sessionDeltas = sessionDeltas.filter(delta =>
              (delta.type !== "helpful" && delta.type !== "harmful") ||
              !inlineFeedbackIds.has(delta.bulletId.toLowerCase()));
            sessionDeltas.push(...inlineDeltas);
            sessionInlineFeedbackCount = inlineDeltas.length;
          }

          // Extract rule IDs and classify session outcome for auto-recording.
          // Either inline or reflector feedback is already a rule-specific
          // judgement. The generic session verdict must not credit it again
          // or countermand it merely because the whole session succeeded.
          const judgedRuleIds = new Set([
            ...unverifiedFeedbackIds].map(id => id.toLowerCase()).concat(sessionDeltas.flatMap(delta =>
              delta.type === "helpful" || delta.type === "harmful" ? [delta.bulletId.toLowerCase()] : [])));
          const ruleIds = extractRuleIdsFromTranscript(gradableContent).filter(
            (id) => !judgedRuleIds.has(id) && context.outcomeOwners.has(id)
              && (context.ruleOwners.has(id) || !!sessionEvidence?.get(id)?.length),
          );
          if (ruleIds.length > 0) {
            // A forced replay reflects the full transcript. Its diary's task,
            // duration and verdict can all describe already-graded work.
            const gradingDiary = gradingStartRecord > startRecord
              ? { sessionPath, status: inferOutcome(gradableContent), accomplishments: [], keyLearnings: [] }
              : diary;
            const outcomeInput = classifySessionOutcome(gradableContent, gradingDiary, ruleIds);
            if (outcomeInput && context.workspace) {
              sessionOutcomes.push({
                context,
                input: {
                  ...outcomeInput,
                  workspace: context.workspace,
                  // Full original records give occurrence keys the same
                  // identity in global, workspace, and incremental passes.
                  // Without structured records, retain the outcome but
                  // abstain from inferring independent confidence evidence.
                  transcriptEvidence: ruleIds.flatMap(ruleId => {
                    const recordKeys = sessionEvidence?.get(ruleId);
                    return recordKeys ? [{ ruleId, recordKeys }] : [];
                  }),
                },
              });
            }
          }
        }

        const feedbackPrivacy = getSanitizeConfig({ ...sessionConfig,
          ...(reflectResult.sourceSanitization ? { sanitization: reflectResult.sourceSanitization } : {}),
        });
        const sessionFeedbackAbstentions = [...unverifiedFeedbackIds].map(bulletId => ({
          sessionPath: sanitize(sessionPath, feedbackPrivacy),
          bulletId: sanitize(bulletId, feedbackPrivacy),
          reason: "Model feedback lacked an eligible current rule definition or an exact, unambiguous quotation from current conversational source records.",
        }));

        // Defer marking as processed until merge succeeds to prevent data loss
        const processedEntry: ProcessedEntry = {
          sessionPath,
          processedAt: now(),
          diaryId: diary.id,
          ...sourceProvenance.get(sessionPath),
          sourceAgent: diary.agent,
          deltasGenerated: validatedDeltas.length,
          pendingOutcomes: prior?.pendingOutcomes,
          ...progressFields(reflectResult.skipped === "llm-disabled"),
          ...growthSignals,
        };

        options.onProgress?.({
          phase: "session_done",
          index: i + 1,
          totalSessions: unprocessed.length,
          sessionPath,
          deltasGenerated: validatedDeltas.length,
        });

        // Publish the completed session as one batch. No fallible processing
        // or caller callback follows publication inside this session's try.
        for (const delta of sessionDeltas) deltaProvenance.set(delta, { sessionPath, context });
        completedProposals.set(sessionPath, proposedDeltas);
        sessionInlineFeedbackCounts.set(sessionPath, sessionInlineFeedbackCount);
        if (sessionEvidence) feedbackEvidence.set(sessionPath, sessionEvidence);
        for (const [delta, keys] of sessionDeltaEvidence) feedbackByDelta.set(delta, keys);
        judgedRulesBySession.set(sessionPath, new Set([...unverifiedFeedbackIds, ...sessionDeltas.flatMap(delta =>
          delta.type === "helpful" || delta.type === "harmful" ? [delta.bulletId] : [])]));
        feedbackAbstentions.push(...sessionFeedbackAbstentions);
        allDeltas.push(...sessionDeltas);
        inlineFeedbackDeltaCount += sessionInlineFeedbackCount;
        if (sessionOutcomes.length > 0) pendingOutcomes.set(sessionPath, sessionOutcomes);
        pendingProcessedEntries.push(processedEntry);
        if (reflectResult.skipped === "llm-disabled") deferredThisRun.add(sessionPath);
        else sessionsProcessed++;
      } catch (err: any) {
        const message = err?.message || String(err);
        recordSessionFailure(sessionPath, message, proposedDeltas);
      }
    }

    if (options.dryRun) {
      return {
        sessionsProcessed,
        deltasGenerated: allDeltas.length,
        dryRunDeltas: allDeltas,
        errors,
        ...feedbackDiagnostics(),
        ...backlogSummary(pendingProcessedEntries),
        ...(failedSessions.length > 0 ? { failedSessions } : {}),
      };
    }

    if (inlineFeedbackDeltaCount > 0) outcomeSummary().inlineFeedbackDeltas = inlineFeedbackDeltaCount;

    // Freeze sanitized outcome identity and ownership before curation writes
    // anything. A preparation failure leaves the session eligible for retry
    // without having applied its rule changes or feedback.
    for (const entry of pendingProcessedEntries) {
      const inputs = pendingOutcomes.get(entry.sessionPath);
      if (!inputs?.length) continue;
      try {
        const prepared = [];
        for (const { input, context } of inputs) {
          const record = await prepareOutcome(input, context.config);
          // Automatic feedback belongs to the rules this session actually
          // saw. A new same-ID repository rule created during the LLM call
          // must not steal a global rule's feedback at preparation time.
          record.ruleTargets = (record.rulesUsed ?? []).map(ruleId => {
            const owner = context.outcomeOwners.get(ruleId);
            return { ruleId, playbookPath: owner ? path.resolve(expandPath(owner)) : null,
              definitionHash: context.outcomeDefinitions.get(ruleId) ?? null };
          });
          prepared.push(record);
        }
        entry.pendingOutcomes = [...(entry.pendingOutcomes ?? []), ...prepared];
      } catch (err: any) {
        errors.push(`Auto-outcome preparation failed for ${entry.sessionPath}: ${err?.message || String(err)}`);
        return {
          sessionsProcessed: 0, deltasGenerated: 0, errors, autoOutcome,
          ...feedbackDiagnostics(),
          ...backlogSummary(),
          ...(failedSessions.length > 0 ? { failedSessions } : {}),
        };
      }
    }

    if (allDeltas.length === 0 && pendingProcessedEntries.length === 0) {
      // Nothing reflected (every session failed or had nothing new): no
      // playbook change and nothing to count, but retry state and refreshed
      // growth signals are still recorded.
      await processedLog.appendBatch([...pendingRefreshEntries, ...pendingFailureEntries]);
      return {
        sessionsProcessed, deltasGenerated: 0, errors, autoOutcome,
        ...feedbackDiagnostics(),
        ...backlogSummary(),
        ...(failedSessions.length > 0 ? { failedSessions } : {}),
      };
    }

    // Sessions that will be committed to the processed log by this run. Even
    // when no deltas were generated (empty sessions, no insights) we still
    // mark them processed to avoid infinite loops, and the global playbook's
    // reflection counters advance by exactly this many (#72).
    let committedSessionCount = pendingProcessedEntries.filter(entry => !deferredThisRun.has(entry.sessionPath)).length;

    // 5. Merge Phase: Lock Playbooks, Reload, Curate, Save
    // We lock Global first, then Repo (if exists) to prevent deadlocks.
    let globalResult: CurationResult | undefined;
    let repoResult: CurationResult | undefined;
    const projectResults: Array<{ playbookPath: string; result: CurationResult }> = [];
    let transaction: ReflectionCommit;
    let draftRejected = false;

    const batches = new Map<ReflectionContext, PlaybookDelta[]>();
    for (const delta of allDeltas) {
      const provenance = deltaProvenance.get(delta);
      if (!provenance) throw new Error("Reflection delta is missing trusted session provenance");
      const batch = batches.get(provenance.context) ?? [];
      batch.push(delta);
      batches.set(provenance.context, batch);
    }
    // Embedding work stays outside storage locks and sees only this session
    // context's rules, never a different repository's colliding IDs.
    const semanticIndexes = new Map<ReflectionContext, SemanticDedupIndex | undefined>();
    const preparedBlocks = new Map<ReflectionContext, {
      decisionKey: string; match: ReturnType<typeof semanticRuleBlockMatcher>;
    }>();
    for (const [context, deltas] of batches) {
      const decisions = await loadRuleBlockDecisions(context.repoPath ? path.dirname(context.repoPath) : null);
      preparedBlocks.set(context, { decisionKey: ruleBlockDecisionKey(decisions), match: undefined });
      const deterministicBlock = createRuleBlockFilter(decisions);
      const incoming = deltas.flatMap(delta => delta.type === "add" ? [delta.bullet.content]
        : delta.type === "merge" ? [delta.mergedContent]
        : delta.type === "replace" ? [delta.newContent] : []).filter(content => !deterministicBlock({ content }));
      if (incoming.length > 0) {
        // Read original owner layers, before ID shadowing or retirement
        // projections. Ambiguous legacy receipts get no semantic authority.
        const retained: Array<{ bullet: PlaybookBullet; repo: boolean }> = [];
        if (decisions.some(({ entry }) => !entry.sourceProvenance || !entry.interpretation)) {
          retained.push(...(await loadPlaybook(globalPath)).bullets.map(bullet => ({ bullet, repo: false })));
          if (context.repoPath && await fileExists(context.repoPath)) {
            retained.push(...(await loadPlaybook(context.repoPath, { untrusted: true })).bullets
              .map(bullet => ({ bullet, repo: true })));
          }
        }
        const sources = semanticRuleBlockSources(decisions, retained);
        const index = await buildSemanticDedupIndex([...context.snapshot.bullets, ...sources.bullets], incoming, context.config, {
          workspace: context.workspace, repoRoot: context.projectRoot,
        });
        semanticIndexes.set(context, index);
        // Even an empty decision set matters: a concurrent first forget must
        // be evaluated on retry instead of bypassing semantic preparation.
        if (index) preparedBlocks.set(context, {
          decisionKey: ruleBlockDecisionKey(decisions), match: semanticRuleBlockMatcher(index, sources.interpretations),
        });
      }
    }

    const findDestructiveConflicts = async (): Promise<Map<string, string>> => {
      const conflicts = new Map<string, string>();
      const captured = new Map<string, Playbook>();
      // Sessions propose edits independently. Reserve each rule for the
      // earliest eligible session in discovery order, even across project
      // contexts that share a global playbook. A rejected session reserves
      // nothing, including any other rules mentioned by its merge.
      type EditTarget = { owner: string; original: PlaybookBullet; operation: "replace" | "deprecate" | "merge" };
      const edits = new Map<string, Map<string, EditTarget>>();
      for (const delta of allDeltas) {
        if (delta.type !== "replace" && delta.type !== "deprecate" && delta.type !== "merge") continue;
        const { sessionPath, context } = deltaProvenance.get(delta)!;
        const targets = edits.get(sessionPath) ?? new Map<string, EditTarget>();
        edits.set(sessionPath, targets);
        for (const id of delta.type === "merge" ? delta.bulletIds : [delta.bulletId]) {
          const owner = context.ruleOwners.get(id);
          const original = context.snapshot.bullets.find(bullet => bullet.id === id);
          // Unknown model IDs keep their ordinary curation rejection.
          if (!owner || !original) continue;
          const file = canonicalStoragePath(owner);
          targets.set(JSON.stringify([file, id]), { owner: file, original, operation: delta.type });
        }
      }
      const claimed = new Map<string, string>();
      for (const [sessionPath, targets] of edits) {
        for (const [key, { owner, original, operation }] of targets) {
          const priorSession = claimed.get(key);
          if (priorSession) {
            conflicts.set(sessionPath,
              `Rule ${original.id} in ${owner} is also being edited by session ${priorSession}; retry against the committed rules before applying ${operation}`);
            break;
          }
          let currentPlaybook = captured.get(owner);
          if (!currentPlaybook) {
            currentPlaybook = await transaction.loadPlaybook(owner);
            captured.set(owner, currentPlaybook);
          }
          const current = findBullet(currentPlaybook, original.id);
          if (!current || destructiveRuleDefinition(current) !== destructiveRuleDefinition(original)) {
            conflicts.set(sessionPath,
              `Rule ${original.id} ${current ? "changed" : "was removed"} in ${owner} while reflection was running; retry the session against the current rules before applying ${operation}`);
            break;
          }
        }
        if (!conflicts.has(sessionPath)) {
          for (const key of targets.keys()) claimed.set(key, sessionPath);
        }
      }
      return conflicts;
    };

    const performMerge = async (context: ReflectionContext, deltas: PlaybookDelta[]) => {
      const config = context.config;
      const repoPath = context.repoPath;
      const repoDir = repoPath ? path.dirname(repoPath) : null;
      const semanticIndex = semanticIndexes.get(context);
      const repoAcceptsAdds = acceptsRepositoryAdds(context);
      const storedGlobal = await transaction.loadPlaybook(globalPath);
      const storedRepo = repoPath && (context.repoExists || repoAcceptsAdds)
        ? await transaction.loadPlaybook(repoPath) : null;
      if (repoPath && !storedRepo && preparedBlocks.has(context)) {
        // A project ban also constrains global additions. Lock its owner at
        // publication even when that repository receives no playbook write.
        await transaction.loadPlaybook(repoPath);
      }
      // Recheck current decisions after the model returns. A project block may
      // hide a global rule here without changing that rule for other projects.
      const currentDecisions = await loadRuleBlockDecisions(repoDir);
      const prepared = preparedBlocks.get(context);
      if (prepared && prepared.decisionKey !== ruleBlockDecisionKey(currentDecisions)) {
        throw new ReflectionBlockDecisionError();
      }
      const isBlocked = createRuleBlockFilter(currentDecisions, prepared?.match);
      const globalLayer = curationLayer(storedGlobal, context, false, isBlocked);
      const repoLayer = storedRepo ? curationLayer(storedRepo, context, true, isBlocked) : null;
      const globalPlaybook = globalLayer.playbook;
      const repoPlaybook = repoLayer?.playbook ?? null;
      // Repository ownership is resolved before filtering rules by activity
      // or workspace. Even a hidden override shadows this ID during retrieval.
      const repoIds = new Set(storedRepo?.bullets.map(bullet => bullet.id));
      let localGlobalResult: CurationResult | undefined;
      let localRepoResult: CurationResult | undefined;
      const recordResult = (target: Playbook, result: CurationResult) => {
        if (target === repoPlaybook) localRepoResult = accumulateCurationResult(localRepoResult, result);
        else localGlobalResult = accumulateCurationResult(localGlobalResult, result);
      };
      const boundOwner = (id: string, allowFeedbackRetired = false,
        feedback?: Extract<PlaybookDelta, { type: "helpful" | "harmful" }>): Playbook | undefined => {
        const ownerPath = context.ruleOwners.get(id) ??
          (allowFeedbackRetired ? context.outcomeOwners.get(id) : undefined);
        if (!ownerPath) return undefined;
        const layer = ownerPath === repoPath ? repoLayer : globalLayer;
        if (layer?.ambiguousIds.has(id)) return undefined;
        const current = layer && findBullet(layer.playbook, id);
        if (!current) {
          if (layer && [...layer.excluded].some(b => b.id === id)) return undefined;
          throw new Error(`Rule ${id} is no longer available in its original playbook ${ownerPath}; reflection was not committed`);
        }
        if (feedback && context.outcomeDefinitions.get(id) !== feedbackDefinitionHash(current) &&
            wouldAppendFeedback(current, feedback, feedbackAttribution)) {
          // Feedback from an older instruction cannot follow an imported or
          // concurrently rewritten same-ID rule. Abort the unpublished draft
          // so its original session remains available for a fresh reflection.
          // Consumed or retracted evidence is still a no-op, allowing the
          // session's independent learning to commit through normal curation.
          throw new ReflectionFeedbackDefinitionError(id, ownerPath);
        }
        return layer && (isActiveBullet(current) || (allowFeedbackRetired && isFeedbackRetired(current)))
          ? layer.playbook : undefined;
      };
      const rejectBlockedText = (target: Playbook, operation: string, candidate: BlockCandidate): boolean => {
        if (!isBlocked(candidate, target === repoPlaybook)) return false;
        recordResult(target, {
          playbook: target, applied: 0, skipped: 1, conflicts: [], promotions: [], inversions: [], pruned: 0,
          decisionLog: [{ timestamp: now(), phase: "add", action: "rejected",
            reason: "Proposed instruction matches a forget decision", details: { operation } }],
        });
        return true;
      };

      // Keep the layer the session actually saw even if a concurrent writer
      // has since introduced a shadowing ID in the other file.
      const mergeContext = () => {
        const merged = mergePlaybooks(globalPlaybook, repoPlaybook);
        return {
          ...merged,
          bullets: merged.bullets.map(bullet => {
            const ownerPath = context.ruleOwners.get(bullet.id);
            if (!ownerPath) return bullet;
            const layer = ownerPath === repoPath ? repoPlaybook : globalPlaybook;
            return layer ? findBullet(layer, bullet.id) ?? bullet : bullet;
          }),
        };
      };
      const freshMerged = mergeContext();

      // Merges must inspect the current sources and successfully establish a
      // replacement before retiring anything. Decomposing all merges up front
      // used stale sources, lost scope, and could retire rules after an add was
      // rejected or deduplicated into an unrelated rule.
      const processedDeltas = deltas.filter((delta) => delta.type !== "merge");
      const mergeDeltas = deltas.filter(delta => delta.type === "merge").filter(delta => {
        const target = repoPlaybook && delta.bulletIds.every(id => context.ruleOwners.get(id) === repoPath)
          ? repoPlaybook : globalPlaybook;
        const first = context.snapshot.bullets.find(bullet => bullet.id === delta.bulletIds[0]);
        return !rejectBlockedText(target, "merge", { ...first, id: undefined, content: delta.mergedContent });
      });

      // Partition deltas (Routing Logic)
      const globalDeltas: PlaybookDelta[] = [];
      const repoDeltas: PlaybookDelta[] = [];

      for (const delta of processedDeltas) {
        if (delta.type === "add") {
          const target = delta.bullet.scope === "workspace" && repoAcceptsAdds && repoPlaybook
            ? repoPlaybook : globalPlaybook;
          if (rejectBlockedText(target, "add", {
            content: delta.bullet.content, kind: delta.bullet.kind ?? "workflow_rule",
            type: delta.bullet.type ?? "rule", isNegative: delta.bullet.isNegative ?? false,
          })) continue;
          if (target === repoPlaybook) {
            const { workspace: _workspace, ...bullet } = delta.bullet;
            const routed = { ...delta, bullet };
            const record = validationRecords.get(delta);
            if (record) validationRecords.set(routed, record);
            const evidence = feedbackByDelta.get(delta);
            if (evidence !== undefined) feedbackByDelta.set(routed, evidence);
            const creation = creationByDelta.get(delta);
            if (creation) creationByDelta.set(routed, creation);
            repoDeltas.push(routed);
          } else globalDeltas.push(delta);
          continue;
        }
        const target = boundOwner(delta.bulletId, delta.type === "harmful",
          delta.type === "helpful" || delta.type === "harmful" ? delta : undefined);
        if (target && delta.type === "replace" && rejectBlockedText(target, "replace", {
          ...findBullet(target, delta.bulletId), id: undefined, content: delta.newContent,
        })) continue;
        if (target === repoPlaybook && repoPlaybook) repoDeltas.push(delta);
        else if (target === globalPlaybook) globalDeltas.push(delta);
        else {
          recordResult(globalPlaybook, {
            playbook: globalPlaybook, applied: 0, skipped: 1, conflicts: [], promotions: [], inversions: [], pruned: 0,
            decisionLog: [{ timestamp: now(), phase: "feedback", action: "rejected", bulletId: delta.bulletId,
              reason: "Rule is missing, ambiguous, or outside the session's workspace; no other project's rule was changed" }],
          });
        }
      }

      // Apply Curation
      if (globalDeltas.length > 0) {
        recordResult(globalPlaybook, curatePlaybook(globalPlaybook, globalDeltas, config, freshMerged, {
          shadowedIds: repoIds,
          ambiguousIds: globalLayer.ambiguousIds,
          semanticIndex,
          feedbackAttribution,
          sourceAgentsBySession,
          useValidatedState: true,
          validationRecords,
        }));
      }

      if (repoDeltas.length > 0 && repoPlaybook && repoPath) {
        recordResult(repoPlaybook, curatePlaybook(repoPlaybook, repoDeltas, config, freshMerged, {
          ambiguousIds: repoLayer!.ambiguousIds,
          semanticIndex,
          feedbackAttribution,
          sourceAgentsBySession,
          useValidatedState: true,
          validationRecords,
          allowImplicitWorkspace: true,
          targetWorkspace: repoDir ? path.dirname(repoDir) : undefined,
        }));
      }

      if (mergeDeltas.length > 0) {
        // Resolve harmful-rule inversion and retirement before selecting any
        // replacement. Otherwise a rule can look active during selection and
        // be retired by curation immediately after every source points to it.
        recordResult(globalPlaybook, curatePlaybook(
          globalPlaybook, [], config, mergeContext(), { semanticIndex, feedbackAttribution, ambiguousIds: globalLayer.ambiguousIds },
        ));
        if (repoPlaybook) recordResult(repoPlaybook, curatePlaybook(
          repoPlaybook, [], config, mergeContext(),
          { semanticIndex, feedbackAttribution, allowImplicitWorkspace: true, ambiguousIds: repoLayer!.ambiguousIds },
        ));
      }

      // Disputes belong to the physical layer that received the proposal.
      // The same ID in another playbook may represent different guidance.
      const globalDisputes = disputedSuccessorIds(globalDeltas);
      const repoDisputes = disputedSuccessorIds(repoDeltas);
      for (const bullet of repoPlaybook?.bullets ?? []) repoIds.add(bullet.id);
      for (const delta of mergeDeltas) {
        const owner = (id: string): Playbook => {
          const ownerPath = context.ruleOwners.get(id);
          if (ownerPath) return repoPlaybook && ownerPath === repoPath
            ? repoPlaybook : globalPlaybook;
          return repoPlaybook && repoIds.has(id) ? repoPlaybook : globalPlaybook;
        };
        const sourceOwners = delta.bulletIds.map(id => boundOwner(id));
        const target = repoPlaybook && sourceOwners.length > 0 && sourceOwners.every(layer => layer === repoPlaybook)
          ? repoPlaybook : globalPlaybook;
        const rejectMerge = (reason: string) => {
          const message = `Cannot merge: ${reason}`;
          warn(`[orchestrator] ${message}`);
          recordResult(target, {
            playbook: target, applied: 0, skipped: 1, conflicts: [], promotions: [], inversions: [], pruned: 0,
            decisionLog: [{ timestamp: now(), phase: "add", action: "rejected", reason: message,
              details: { bulletIds: delta.bulletIds } }],
          });
        };
        const found = delta.bulletIds.map((id, index) => {
          const layer = sourceOwners[index];
          return layer ? findBullet(layer, id) : undefined;
        });
        if (found.some(bullet => !bullet)) {
          rejectMerge("one or more source rules are missing or outside the same applicability");
          continue;
        }
        const sources = found as PlaybookBullet[];
        // A pathless workspace rule in the repository has a known owner. Use
        // that path for comparisons, while keeping repository-only writes
        // portable across clones. A cross-layer replacement needs it stored.
        const effectiveScope = (bullet: PlaybookBullet): PlaybookBullet =>
          repoDir && owner(bullet.id) === repoPlaybook && bullet.scope === "workspace" && !bullet.workspace?.trim()
            ? { ...bullet, workspace: path.dirname(repoDir) } : bullet;
        const sameLayer = sources.every(bullet => owner(bullet.id) === target);
        const allowImplicitWorkspace = sameLayer && target === repoPlaybook;
        const scopedSources = sources.map(effectiveScope);
        const invalid = validateMergeSources(scopedSources, delta.mergedContent, { allowImplicitWorkspace });
        if (invalid) {
          rejectMerge(invalid);
          continue;
        }
        const first = sources[0];
        const firstScope = scopedSources[0];
        if (!first || !firstScope) continue; // validation requires at least two sources
        // Cross-layer successors stay global, preserving the transaction's
        // global-before-repository publication order. Repository-only rules
        // retain their portable, owner-bound definition on disk.
        const scope = target === repoPlaybook ? first : firstScope;
        const definition = { ...snapshotRuleDefinition(scope), content: delta.mergedContent,
          category: first.category, tags: [...new Set(sources.flatMap(bullet => bullet.tags))] };
        const record = validationRecords.get(delta);
        const replacement = establishValidatedSuccessor(target, definition, scopedSources, record, config, {
          shadowedIds: target === globalPlaybook ? repoIds : undefined,
          ambiguousIds: target === repoPlaybook ? repoLayer!.ambiguousIds : globalLayer.ambiguousIds,
          disputedSuccessors: target === repoPlaybook ? repoDisputes : globalDisputes,
          targetWorkspace: target === repoPlaybook && repoDir ? path.dirname(repoDir) : undefined,
          sourceAgentsBySession, reason: delta.reason || "Merged from existing rules",
        });
        if (!replacement) {
          rejectMerge("exact successor and every source instruction require independent validation; disputed, retired, ambiguous or shadowed successors cannot replace sources");
          continue;
        }
        if (target === repoPlaybook) repoIds.add(replacement.id);
        recordResult(target, {
          playbook: target, applied: 1, skipped: 0, conflicts: [], promotions: [], inversions: [], pruned: 0,
          decisionLog: [{ timestamp: now(), phase: "add", action: "accepted", bulletId: replacement.id,
            reason: "Established independently validated merge successor", details: { sourceIds: delta.bulletIds } }],
        });
        // These exact sources and their successor were independently
        // validated above. Retire them through the trusted internal path,
        // just as the curator's merge operation does. Feeding synthetic
        // deprecate proposals back to the curator would correctly reject
        // their replacedBy fields as untrusted model instructions.
        for (const [index, source] of sources.entries()) {
          if (source.id === replacement.id) continue;
          const layer = sourceOwners[index]!;
          const reason = `Merged into ${replacement.id}`;
          deprecateBullet(layer, source.id, reason, replacement.id);
          // Repository retirements must participate in the same durable
          // commit even when the successor belongs to the global layer.
          recordResult(layer, {
            playbook: layer, applied: 1, skipped: 0, conflicts: [], promotions: [], inversions: [], pruned: 0,
            decisionLog: [{ timestamp: now(), phase: "demotion", action: "accepted", bulletId: source.id,
              reason: "Original instruction retired after independently validated merge",
              details: { reason, replacedBy: replacement.id } }],
          });
        }
      }

      // Stage complete replacement images before changing any live file. The
      // durable commit keeps cross-layer replacements and their retirements
      // together, including their exact IDs if the process is interrupted.
      const globalToSave = globalLayer.restore();
      await transaction.savePlaybook(globalToSave, globalPath, { updateLastReflection: true });
      if (localGlobalResult) globalResult = accumulateCurationResult(globalResult,
        { ...localGlobalResult, playbook: globalToSave });
      if (localRepoResult && repoLayer && repoPath) {
        const repoToSave = repoLayer.restore();
        await transaction.savePlaybook(repoToSave, repoPath, { updateLastReflection: true });
        const saved = { ...localRepoResult, playbook: repoToSave };
        repoResult = accumulateCurationResult(repoResult, saved);
        const previous = projectResults.find(project => samePlaybookPath(project.playbookPath, repoPath));
        if (previous) previous.result = accumulateCurationResult(previous.result, saved);
        else projectResults.push({ playbookPath: repoPath, result: saved });
      }
    };

    // The global lock serializes preparation and commit recovery across
    // workspaces. Commit acquires repository locks in a stable order, checks
    // every original image, then publishes and applies its durable manifest.
    await withLock(globalPath, async () => {
      const pending = await recoverReflectionCommit(globalPath, { skipGlobalLock: true });
      if (pending) {
        // Another workspace may have been interrupted while this run was
        // generating proposals. Finish its commit first; leave our sessions
        // eligible for a later invocation against the recovered state.
        rememberRecovery(pending);
        return;
      }
      // The model ran without storage locks. Compare destructive proposals
      // with the exact originals captured for this draft, before any curation.
      // Each rejected draft removes every conflicted session, so rebuilding is
      // bounded by the selected sessions and never retries a stale proposal.
      while (true) {
        transaction = await ReflectionCommit.create(globalPath, logPath, [
          ...pendingProcessedEntries,
          ...pendingRefreshEntries,
          ...pendingFailureEntries,
        ], { sessionsProcessed: committedSessionCount });
        try {
          const conflicts = await findDestructiveConflicts();
          if (conflicts.size > 0) {
            await transaction.abort();
            const retained = pendingProcessedEntries.filter(entry => !conflicts.has(entry.sessionPath));
            if (pendingProcessedEntries.length - retained.length !== conflicts.size) {
              throw new Error("Conflicting reflection sessions could not be removed safely; no commit was published");
            }
            pendingProcessedEntries = retained;
            allDeltas = allDeltas.filter(delta => !conflicts.has(deltaProvenance.get(delta)!.sessionPath));
            for (const [context, deltas] of batches) {
              const retainedDeltas = deltas.filter(delta => !conflicts.has(deltaProvenance.get(delta)!.sessionPath));
              if (retainedDeltas.length) batches.set(context, retainedDeltas);
              else batches.delete(context);
            }
            sessionsProcessed -= [...conflicts.keys()].filter(sessionPath => !deferredThisRun.has(sessionPath)).length;
            committedSessionCount = pendingProcessedEntries.filter(entry => !deferredThisRun.has(entry.sessionPath)).length;
            for (const [sessionPath, message] of conflicts) {
              inlineFeedbackDeltaCount -= sessionInlineFeedbackCounts.get(sessionPath) ?? 0;
              recordSessionFailure(sessionPath, message, completedProposals.get(sessionPath));
            }
            if (autoOutcome) autoOutcome.inlineFeedbackDeltas = inlineFeedbackDeltaCount;
            if (pendingProcessedEntries.length === 0) {
              await processedLog.appendBatch([...pendingRefreshEntries, ...pendingFailureEntries]);
              return;
            }
            continue;
          }
          for (const [context, deltas] of batches) {
            if (context.repoPath && (context.repoExists || acceptsRepositoryAdds(context))) {
              if (samePlaybookPath(context.repoPath, globalPath)) {
                throw new Error("Global and repository playbook paths must differ for reflection");
              }
            }
            await performMerge(context, deltas);
          }
          // Counters and ledger entries are part of the same frozen commit.
          const globalToSave = await transaction.loadPlaybook(globalPath);
          recordReflectionRun(globalToSave, committedSessionCount);
          await transaction.savePlaybook(globalToSave, globalPath, { updateLastReflection: true });
          await transaction.commit({ beforePublish: async () => {
            for (const [context, prepared] of preparedBlocks) {
              if (!batches.has(context)) continue;
              const current = await loadRuleBlockDecisions(context.repoPath ? path.dirname(context.repoPath) : null);
              if (prepared.decisionKey !== ruleBlockDecisionKey(current)) throw new ReflectionBlockDecisionError();
            }
          } });
          if (globalResult) globalResult.playbook = globalToSave;
          break;
        } catch (error) {
          // Prepared-only staging is disposable. Once the manifest is durable,
          // abort leaves it intact so a later run can finish the exact commit.
          const abandoned = await transaction.abort();
          if (!(error instanceof InputLimitError || error instanceof PendingOutcomeTargetError
            || error instanceof ReflectionFeedbackDefinitionError || error instanceof ReflectionBlockDecisionError) || !abandoned) throw error;

          // Capacity or stale outcome ownership rejects this entire draft. Reporting
          // partially curated rules or advancing any successful watermark here
          // would discard unapplied learning. Keep proposals in the failure
          // response and preserve each session's last durable boundary so it
          // can be retried against the current state after operator review.
          const message = error instanceof ReflectionBlockDecisionError
            ? `${error.message}. No playbook changes or successful session watermarks were committed. `
              + "Retry these sessions against the current forget decisions; their unapplied proposals are retained in this failure response."
            : error instanceof PendingOutcomeTargetError || error instanceof ReflectionFeedbackDefinitionError
            ? `Reflection feedback targets changed before commit: ${error.message} `
              + "No playbook changes or successful session watermarks were committed. "
              + "Review the affected rule and any archive, then retry these sessions against the current playbook; "
              + "their unapplied proposals are retained in this failure response."
            : `Reflection growth could not fit the selected storage limits: ${error.message} `
              + "No playbook changes or successful session watermarks were committed. "
              + "Run cm doctor --json. For the explicitly trusted global playbook, preview "
              + "cm playbook archive --retired --dry-run or review local playbookLimits; "
              + "then retry the affected sessions.";
          for (const entry of pendingProcessedEntries) {
            recordSessionFailure(entry.sessionPath, message, completedProposals.get(entry.sessionPath) ?? []);
          }
          try {
            await processedLog.appendBatch([...pendingRefreshEntries, ...pendingFailureEntries]);
          } catch (retryError) {
            // A failed retry-ledger write must not hide the rejected proposals
            // behind a second exception. Nothing in this draft was published,
            // so no successful boundary or learned state needs rolling back.
            errors.push(`Could not persist reflection retry state: ${retryError instanceof Error ? retryError.message : String(retryError)}`);
          }
          draftRejected = true;
          sessionsProcessed = 0;
          committedSessionCount = 0;
          allDeltas = [];
          globalResult = undefined;
          repoResult = undefined;
          projectResults.length = 0;
          if (autoOutcome) autoOutcome.inlineFeedbackDeltas = 0;
          return;
        }
      }
    });

    if (draftRejected) {
      return {
        sessionsProcessed: 0, deltasGenerated: 0, errors, autoOutcome,
        ...feedbackDiagnostics(),
        ...backlogSummary(),
        ...(failedSessions.length > 0 ? { failedSessions } : {}),
      };
    }

    // The durable commit acknowledged the watermark and outcome queue. Reload
    // the ledger so outcome delivery sees precisely that committed state.
    processedLog = new ProcessedLog(logPath);
    await processedLog.load({ budget: { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes } });
    if (recoveredCommits.length > 0) {
      await drainRecoveredOutcomes();
      return { sessionsProcessed: 0, deltasGenerated: 0, errors, autoOutcome, recoveredCommits,
        ...feedbackDiagnostics(), ...backlogSummary() };
    }

    // 6. Persist and apply outcomes from their durable queue. Completion is
    // acknowledged only after both operations succeed; replays use their
    // original IDs, timestamps and rule owners without invoking the LLM.
    await drainRecoveredOutcomes();
    if (autoOutcome?.outcomesRecorded) {
      log(`Auto-recorded ${autoOutcome.outcomesRecorded} outcome(s): ${autoOutcome.feedbackApplied} feedback event(s) applied`);
    }

    return {
      sessionsProcessed,
      deltasGenerated: allDeltas.length,
      globalResult,
      repoResult,
      ...(projectResults.length > 0 ? { projectResults } : {}),
      errors,
      autoOutcome,
      ...feedbackDiagnostics(),
      ...backlogSummary(),
      ...(failedSessions.length > 0 ? { failedSessions } : {}),
    };
  }, lockWait);
}
