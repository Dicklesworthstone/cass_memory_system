import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { formatSessionEntry, formatSessionRecordParts, formatSessionRecords, isCmSubprocessSession, readSessionWorkspace } from "./cass.js";
import { getSanitizeConfig, loadConfig, loadSourceRedactions, resolvePlaybookStoragePath } from "./config.js";
import { assertInputLimits, InputLimitError, PLAYBOOK_INPUT_LIMITS } from "./input-limits.js";
import { withLock } from "./lock.js";
import { applyFeedbackInversion, createFeedbackAppender, feedbackDefinitionHash, loadPlaybook, loadRuleBlockFilter, resolveRepoPlaybookPath, savePlaybook } from "./playbook.js";
import { compileExtraPatterns, sanitize, sanitizeWithBoundaries } from "./sanitize.js";
import { updateFeedbackMaturity } from "./scoring.js";
import { containsCmSubprocessPayload } from "./subprocess-tag.js";
import { OutcomeInputSchema, OutcomeRecordSchema, type Config, type DiaryEntry, type FeedbackEvent, type Playbook, type PlaybookBullet, type TranscriptRuleEvidence } from "./types.js";
import { normalizeWorkspacePath, resolveCheckoutRoot, resolveProjectRoot, workspaceMatches } from "./workspace.js";
import {
  canonicalStoragePath,
  ensureDir,
  ensureDurableDirectory,
  expandPath,
  fileExists,
  formatRemoteSessionReference,
  type InlineFeedback,
  now,
  parseInlineFeedback,
  parseRemoteSessionReference,
  resolveGlobalDir,
  resolveRepoDir,
  syncDirectory,
  validateNonEmptyString,
} from "./utils.js";

// --- Types ---

export type OutcomeStatus = "success" | "failure" | "partial" | "mixed"; // added mixed to match CLI
export type Sentiment = "positive" | "negative" | "neutral";

// --- Sentiment Detection ---

const POSITIVE_PATTERNS = [
  /that worked/i,
  /perfect/i,
  /thanks/i,
  /great/i,
  /exactly what i needed/i,
  /solved it/i,
  /\blgtm\b/i,
  /looks good/i,
  /nice work/i,
  /well done/i,
  /ship it/i,
];

const NEGATIVE_PATTERNS = [
  /that('s| is) wrong/i,
  /doesn't work/i,
  /broke/i,
  /not what i wanted/i,
  /try again/i,
  /undo/i,
  /\brevert\b/i,
  /don't do that/i,
  /that's not right/i,
  /start over/i,
  /roll\s*back/i,
];

export function detectSentiment(text?: string): Sentiment {
  if (!text) return "neutral";
  const positiveCount = POSITIVE_PATTERNS.filter((p) => p.test(text)).length;
  const negativeCount = NEGATIVE_PATTERNS.filter((p) => p.test(text)).length;
  if (positiveCount > negativeCount) return "positive";
  if (negativeCount > positiveCount) return "negative";
  return "neutral";
}

export interface OutcomeInput {
  sessionId: string;
  outcome: OutcomeStatus;
  rulesUsed?: string[];
  /** Workspace where the rules were retrieved; persisted for later replay. */
  workspace?: string;
  notes?: string;
  durationSec?: number;
  task?: string;
  errorCount?: number;
  hadRetries?: boolean;
  sentiment?: Sentiment;
  /**
   * True when `rulesUsed` was harvested automatically — i.e. it is the set of
   * rules that `cm context` *injected/showed* in the transcript (or was
   * back-filled from the context log), NOT a list the agent deliberately cited.
   * A shown rule cannot be assumed to have *caused* anything, so auto-graded
   * outcomes are held to a stricter attribution policy in
   * `scoreImplicitFeedback` (see #56). Manual `cm outcome` / MCP `cm_outcome`
   * calls leave this unset, so explicit user-provided rule lists are graded
   * normally.
   */
  autoGraded?: boolean;
  /**
   * Original transcript records supporting each automatically extracted rule.
   * Presence opts into source-evidence deduplication; an empty list abstains.
   * Omitted on manual outcomes and legacy records whose evidence is unknown.
   */
  transcriptEvidence?: TranscriptRuleEvidence[];
}

export interface OutcomeRecord extends OutcomeInput {
  id?: string;
  requestDigest?: string;
  recordedAt: string;
  path: string;
  globalPlaybookPath?: string;
  ruleTargets?: Array<{ ruleId: string; playbookPath: string | null; definitionHash?: string | null }>;
}

export interface ContextLogEntry {
  task: string;
  ruleIds: string[];
  ruleTargets?: OutcomeRecord["ruleTargets"];
  antiPatternIds: string[];
  workspace?: string;
  session?: string;
  timestamp: string;
  source?: string;
}

// --- Constants & Scoring Logic ---

const FAST_THRESHOLD_SECONDS = 600; // 10 minutes
const SLOW_THRESHOLD_SECONDS = 3600; // 1 hour
// Match reflection's maximum simultaneous playbook destinations.
const MAX_OUTCOME_FEEDBACK_TARGETS = 64;

/**
 * #56 — Harm-attribution guards.
 *
 * The auto-outcome grader applies a single session-level verdict to *every*
 * rule ID that appears in a transcript. Because `cm context` injects the
 * playbook, that set is the whole shown context, not deliberate citations.
 * Two guards keep a non-success session from condemning rules it merely
 * displayed:
 *
 * 1. HARM_OVERRIDE_MARGIN — on any outcome that is NOT an explicit `failure`
 *    (i.e. `success` / `mixed` / `partial`), incidental negative signals must
 *    not be allowed to *manufacture* harm. Harm is only warranted when the
 *    negative evidence dominates the positive evidence by at least a full
 *    clear-signal's worth (1.0). This still lets an overwhelming pile-up of
 *    negative signals flip a session (the historical "success can become
 *    harmful" behaviour), but a single error (+0.3) in an ambiguous `mixed`
 *    session can no longer flip dozens of rules to harmful — it abstains
 *    instead (neutral / no-op grading).
 *
 * 2. AUTO_GRADE_BLAST_RADIUS — when an *auto-graded* outcome attributes to more
 *    rules than any agent could plausibly have deliberately cited in one
 *    session, the set is the injected context, not citations. We never
 *    manufacture harm across such a set (we cannot tell which shown rule, if
 *    any, contributed). Genuine small-N citations still grade normally.
 */
const HARM_OVERRIDE_MARGIN = 1.0;
const AUTO_GRADE_BLAST_RADIUS = 8;

export function scoreImplicitFeedback(signals: OutcomeInput): {
  type: "helpful" | "harmful";
  decayedValue: number;
  context: string;
} | null {
  let helpfulScore = 0;
  let harmfulScore = 0;
  const reasons: string[] = [];

  if (signals.outcome === "success") {
    helpfulScore += 1;
    reasons.push("success");
  } else if (signals.outcome === "failure") {
    harmfulScore += 1;
    reasons.push("failure");
  } else {
    // mixed/partial
    helpfulScore += 0.1;
    harmfulScore += 0.1;
    reasons.push(signals.outcome);
  }

  if (typeof signals.durationSec === "number") {
    if (
      signals.durationSec > 0 &&
      signals.durationSec < FAST_THRESHOLD_SECONDS &&
      signals.outcome !== "failure"
    ) {
      helpfulScore += 0.5;
      reasons.push("fast");
    } else if (signals.durationSec > SLOW_THRESHOLD_SECONDS) {
      harmfulScore += 0.3;
      reasons.push("slow");
    }
  }

  if (typeof signals.errorCount === "number") {
    if (signals.errorCount >= 2) {
      harmfulScore += 0.7;
      reasons.push("errors>=2");
    } else if (signals.errorCount === 1) {
      harmfulScore += 0.3;
      reasons.push("error");
    }
  }

  if (signals.hadRetries) {
    harmfulScore += 0.5;
    reasons.push("retries");
  }

  if (signals.sentiment === "positive") {
    helpfulScore += 0.3;
    reasons.push("sentiment+");
  } else if (signals.sentiment === "negative") {
    harmfulScore += 0.5;
    reasons.push("sentiment-");
  }

  const helpfulFinal = Math.max(0, helpfulScore);
  const harmfulFinal = Math.max(0, harmfulScore);

  if (helpfulFinal === 0 && harmfulFinal === 0) return null;

  // --- Harm-attribution policy (#56) ---
  //
  // An auto-graded outcome whose rule set is the injected context (too large to
  // be deliberate citations) must never produce harm: we cannot attribute a
  // failure to any specific *shown* rule, so blanket-blaming them is pure noise.
  const isBroadAutoGraded =
    signals.autoGraded === true && (signals.rulesUsed?.length ?? 0) > AUTO_GRADE_BLAST_RADIUS;

  // Harm is only warranted when EITHER the primary outcome is an explicit
  // `failure`, OR the negative evidence dominates the positive evidence by a
  // full clear-signal's margin. A `mixed`/`partial`/`success` session with only
  // weak, incidental negatives (a single error, one retry, one terse phrase)
  // must not condemn the rules it merely displayed. The `- 1e-9` tolerance
  // keeps the margin robust against floating-point accumulation.
  const harmJustified =
    !isBroadAutoGraded &&
    (signals.outcome === "failure"
      ? harmfulFinal >= helpfulFinal
      : harmfulFinal - helpfulFinal >= HARM_OVERRIDE_MARGIN - 1e-9);

  if (harmJustified) {
    return {
      type: "harmful",
      decayedValue: Math.min(2, Math.max(0.1, harmfulFinal)),
      context: reasons.join(", "),
    };
  }

  // Not harmful. Credit `helpful` when there is a net-positive (or tied) lean;
  // otherwise abstain (return null) rather than fabricate a signal on
  // inconclusive evidence — this is the neutral / no-op grading that prevents
  // the corpus-wide false-negative flood.
  if (helpfulFinal >= harmfulFinal) {
    return {
      type: "helpful",
      decayedValue: Math.min(2, Math.max(0.1, helpfulFinal)),
      context: reasons.join(", "),
    };
  }

  return null;
}

// --- Persistence ---

function outcomeWorkspace(workspace?: string): string {
  const checked = validateNonEmptyString(workspace, "workspace", { allowUndefined: true });
  if (!checked.ok) throw new Error(checked.message);
  return normalizeWorkspacePath(checked.value ?? process.cwd());
}

export async function resolveOutcomeLogPath(workspace?: string): Promise<string> {
  const repoPath = await resolveRepoPlaybookPath({ cwd: outcomeWorkspace(workspace) });
  const repoDir = repoPath ? path.dirname(repoPath) : null;
  const useRepoLog = repoDir ? await fileExists(repoDir) : false;
  if (useRepoLog) return path.join(repoDir!, "outcomes.jsonl");

  return path.join(resolveGlobalDir(), "outcomes.jsonl");
}

/** Locations a recorded workspace may own, including either worktree playbook. */
async function outcomeLocations(workspace: string, config: Config) {
  const repoDir = await resolveRepoDir(workspace);
  const repoDirs = repoDir
    ? [repoDir, path.join(resolveProjectRoot(path.dirname(repoDir)), ".cass")]
    : [];
  const logDirs = [resolveGlobalDir(), ...repoDirs];
  return {
    playbooks: [config.playbookPath, ...repoDirs.map(dir => path.join(dir, "playbook.yaml"))],
    logDirs,
  };
}

async function targetLookup(workspace: string, config: Config): Promise<Map<string, string>> {
  const targets = new Map<string, string>();
  const globalPath = path.resolve(expandPath(config.playbookPath));
  const repoPath = await resolveRepoPlaybookPath({ cwd: workspace });
  // Read each playbook once, then let repository IDs shadow global IDs.
  // Corrupt files abort attribution instead of redirecting feedback.
  for (const candidate of [globalPath, repoPath]) {
    if (!candidate || !(await fileExists(candidate))) continue;
    // Freeze the configured address, not the final file's symlink target:
    // savePlaybook atomically replaces that address during normal curation.
    // Ownership checks canonicalize paths separately.
    const resolved = path.resolve(expandPath(candidate));
    for (const bullet of (await loadPlaybook(resolved, { untrusted: candidate === repoPath })).bullets) {
      targets.set(bullet.id, resolved);
    }
  }
  return targets;
}

function sanitizeOutcome(record: OutcomeRecord, config: Config): OutcomeRecord {
  const sanitizeConfig = getSanitizeConfig(config);
  return {
    ...record,
    notes: record.notes ? sanitize(record.notes, sanitizeConfig) : record.notes,
    task: record.task ? sanitize(record.task, sanitizeConfig) : record.task,
  };
}

/** Reapply current and original-project policies without changing replay identity. */
async function sanitizeOutcomeHistory(
  records: OutcomeRecord[], config: Config, workspace: string,
): Promise<OutcomeRecord[]> {
  const policy = getSanitizeConfig(config);
  if (!policy.enabled || records.length === 0) return records;

  const policyError = "Outcome history unavailable: source sanitization policy could not be verified";
  const isRemoteReference = (source: string) => /^cass-remote:/i.test(source.trim());
  const compilePatterns = (raw: Array<string | RegExp>): RegExp[] => {
    const patterns = [...new Set(raw.map(pattern => typeof pattern === "string" ? pattern.trim() : pattern))]
      .filter(pattern => typeof pattern !== "string" || pattern.length > 0);
    const compiled = compileExtraPatterns(patterns);
    if (compiled.length !== patterns.length) throw new Error(policyError);
    return compiled;
  };
  // Cache within this read only: stored outcomes outlive their source policies.
  const sourcePolicies = new Map<string, RegExp[]>();
  const sourcePatterns = async (sourceWorkspace: string): Promise<RegExp[]> => {
    const cached = sourcePolicies.get(sourceWorkspace);
    if (cached) return cached;
    try {
      const patterns = compilePatterns(await loadSourceRedactions(sourceWorkspace));
      sourcePolicies.set(sourceWorkspace, patterns);
      return patterns;
    } catch {
      throw new Error(policyError);
    }
  };
  // Normal config loading may fall back past a malformed project policy.
  const currentPatterns = compilePatterns(policy.extraPatterns ?? []);
  for (const selected of new Set([process.cwd(), workspace])) {
    currentPatterns.push(...await sourcePatterns(selected));
  }
  const sessionWorkspaces = new Map<string, string | undefined>();
  const sanitized: OutcomeRecord[] = [];
  for (const record of records) {
    const sources = new Set([record.workspace]);
    // Legacy records may lack workspace provenance. Consult only local,
    // absolute transcript paths; a remote identity never authorizes local I/O.
    if (!isRemoteReference(record.sessionId)) {
      const sessionPath = expandPath(record.sessionId);
      if (path.isAbsolute(sessionPath)) {
        if (!sessionWorkspaces.has(sessionPath)) {
          sessionWorkspaces.set(sessionPath, readSessionWorkspace(sessionPath));
        }
        sources.add(sessionWorkspaces.get(sessionPath));
      }
    }
    const extraPatterns = [...currentPatterns];
    for (const source of sources) {
      if (source && !isRemoteReference(source)) extraPatterns.push(...await sourcePatterns(source));
    }
    const combined = { ...policy, extraPatterns };
    // Keep IDs, ownership, grading signals and request digests exact. Replay
    // uses those fields; notes/task are display text and are not event identity.
    sanitized.push({
      ...record,
      notes: record.notes ? sanitize(record.notes, combined) : record.notes,
      task: record.task ? sanitize(record.task, combined) : record.task,
    });
  }
  return sanitized;
}

/**
 * Prepare an immutable retry record without mutating the log or playbooks.
 * Callers resolve workspace policy; the supplied Config remains authoritative.
 */
export async function prepareOutcome(input: OutcomeInput, config: Config): Promise<OutcomeRecord> {
  const parsed = OutcomeInputSchema.parse(input);
  const workspace = outcomeWorkspace(parsed.workspace);
  const record: OutcomeRecord = {
    ...parsed,
    workspace,
    globalPlaybookPath: canonicalStoragePath(config.playbookPath),
    id: randomUUID(),
    rulesUsed: [...new Set(parsed.rulesUsed ?? [])],
    recordedAt: new Date().toISOString(),
    path: await resolveOutcomeLogPath(workspace),
  };
  await backfillOutcomeRules([record], workspace, config);
  if (!record.ruleTargets) {
    const targets = await targetLookup(workspace, config);
    record.ruleTargets = [...new Set(record.rulesUsed ?? [])].map(ruleId => ({
      ruleId,
      playbookPath: targets.get(ruleId) ?? null,
    }));
  }
  // Keep briefing-time definitions when available. Older briefings knew only
  // the owner, so new outcomes bind that owner's current instruction at
  // acceptance instead of pretending to reconstruct the earlier wording.
  // Already-persisted legacy outcomes remain unchanged during replay.
  const definitions = new Map<string, Map<string, PlaybookBullet | null>>();
  for (const target of record.ruleTargets) {
    if (target.definitionHash !== undefined) continue;
    if (!target.playbookPath) {
      target.definitionHash = null;
      continue;
    }
    let byId = definitions.get(target.playbookPath);
    if (!byId) {
      const playbook = await loadPlaybook(target.playbookPath, {
        untrusted: path.resolve(expandPath(target.playbookPath)) !== path.resolve(expandPath(config.playbookPath)),
      });
      byId = new Map();
      for (const bullet of playbook.bullets) byId.set(bullet.id, byId.has(bullet.id) ? null : bullet);
      definitions.set(target.playbookPath, byId);
    }
    const bullet = byId.get(target.ruleId);
    if (bullet === null) {
      throw new Error(`Ambiguous bullet ID ${target.ruleId}; resolve duplicate IDs before recording an outcome`);
    }
    target.definitionHash = bullet ? feedbackDefinitionHash(bullet) : null;
  }
  return sanitizeOutcome(record, config);
}

function outcomeIdentity(record: OutcomeRecord): string {
  // Sanitization may become stricter between retries; free text is not the
  // identity of a feedback event. All grading and ownership fields are.
  // Global owner provenance was added later. Its explicit conflicts are
  // checked separately so already-persisted legacy events remain replayable.
  return JSON.stringify({ ...OutcomeRecordSchema.parse(record), notes: undefined,
    task: undefined, globalPlaybookPath: undefined });
}

/** Persist the same prepared event at most once, even after an uncertain write. */
export async function persistOutcomeRecord(record: OutcomeRecord, config: Config): Promise<OutcomeRecord> {
  const parsed = OutcomeRecordSchema.parse(record);
  if (!parsed.id || !parsed.workspace || !parsed.ruleTargets) {
    throw new Error("Outcome persistence requires a prepared record with identity and ownership");
  }
  const cleaned = sanitizeOutcome(parsed, config);
  const locations = await outcomeLocations(parsed.workspace, config);
  const logPath = normalizeWorkspacePath(parsed.path);
  if (!locations.logDirs.some(dir => normalizeWorkspacePath(path.join(dir, "outcomes.jsonl")) === logPath)) {
    throw new Error("Outcome log does not belong to its recorded workspace");
  }
  await ensureDurableDirectory(path.dirname(parsed.path));
  await withLock(parsed.path, async () => {
    let alreadyRecorded = false;
    for await (const line of recentLogLines(parsed.path)) {
      let existing: unknown;
      try { existing = JSON.parse(line); } catch { continue; }
      if (existing && typeof existing === "object" && "id" in existing && existing.id === parsed.id) {
        const prior = OutcomeRecordSchema.parse(existing);
        if (prior.globalPlaybookPath && cleaned.globalPlaybookPath
          && canonicalStoragePath(prior.globalPlaybookPath) !== canonicalStoragePath(cleaned.globalPlaybookPath)) {
          throw new Error("Outcome ID already belongs to a different global playbook owner");
        }
        if (outcomeIdentity(prior) !== outcomeIdentity(cleaned)) {
          throw new Error("Outcome ID already belongs to a different event");
        }
        alreadyRecorded = true;
        break;
      }
    }
    // A complete line may be visible after an earlier fsync failed. Reflush
    // that exact record before the caller can acknowledge its durable queue.
    const handle = await fs.open(parsed.path, alreadyRecorded ? "r+" : "a+");
    try {
      if (!alreadyRecorded) {
        // Preserve an interrupted tail, but keep it from consuming the next
        // valid JSONL record. Never truncate or silently rewrite the log.
        const { size } = await handle.stat();
        let separator = "";
        if (size > 0) {
          const lastByte = Buffer.alloc(1);
          const { bytesRead } = await handle.read(lastByte, 0, 1, size - 1);
          if (bytesRead !== 1) throw new Error("Outcome log was truncated during append");
          if (lastByte[0] !== 10) separator = "\n";
        }
        await handle.writeFile(separator + JSON.stringify(cleaned) + "\n", "utf8");
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(path.dirname(parsed.path));
  });
  return cleaned;
}

export async function recordOutcome(input: OutcomeInput, config: Config, requestId?: string): Promise<OutcomeRecord> {
  if (requestId === undefined) return persistOutcomeRecord(await prepareOutcome(input, config), config);
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 256) {
    throw new Error("requestId must be a non-empty string of at most 256 characters");
  }

  const parsed = OutcomeInputSchema.parse(input);
  const workspace = outcomeWorkspace(parsed.workspace);
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const id = `request-${hash([workspace, requestId])}`;
  const privacy = getSanitizeConfig(config);
  const digest = hash({
    sessionId: parsed.sessionId, outcome: parsed.outcome, workspace,
    rulesUsed: [...new Set(parsed.rulesUsed ?? [])].sort(),
    notes: parsed.notes ? sanitize(parsed.notes, privacy) : parsed.notes,
    task: parsed.task ? sanitize(parsed.task, privacy) : parsed.task,
    sentiment: parsed.sentiment ?? "neutral",
    hadRetries: parsed.hadRetries ?? false,
    durationSec: parsed.durationSec, errorCount: parsed.errorCount ?? 0,
    autoGraded: parsed.autoGraded ?? false, transcriptEvidence: parsed.transcriptEvidence,
  });
  // A checkout can acquire a local playbook between submissions. Serialize
  // by request across all of its ledgers and reuse the original briefing,
  // timestamp and owners even if the client's first response was lost.
  return withLock(path.join(resolveGlobalDir(), id), async () => {
    const [prior] = await loadOutcomes(config, 1, workspace, undefined, id);
    if (prior) {
      if (prior.workspace !== workspace || prior.requestDigest !== digest) {
        throw new Error("requestId already belongs to a different outcome request");
      }
      if (prior.globalPlaybookPath !== canonicalStoragePath(config.playbookPath)) {
        throw new Error("Outcome request was recorded with a different global playbook; replay using its original owner");
      }
      // Reflush an uncertain prior append before acknowledging success.
      return persistOutcomeRecord(prior, config);
    }
    const prepared = await prepareOutcome(parsed, config);
    return persistOutcomeRecord({ ...prepared, id, requestDigest: digest }, config);
  });
}

// Scan from the append end, retaining at most one unfinished record plus a
// block. Split bytes at LF before decoding so UTF-8 may span block boundaries.
async function* recentLogLines(
  filePath: string,
  limits?: { maxRecordBytes: number; budget: { remainingBytes: number } },
): AsyncGenerator<string> {
  let handle;
  try {
    handle = await fs.open(filePath, limits ? constants.O_RDONLY | constants.O_NONBLOCK : "r");
  } catch (error: any) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (limits && !stat.isFile()) throw new InputLimitError(filePath, "expected a regular outcome log file");
    let end = stat.size;
    if (limits) {
      if (end > limits.budget.remainingBytes) throw new InputLimitError(filePath, "outcome history read limit exceeded");
      limits.budget.remainingBytes -= end;
    }
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;
    while (end > 0) {
      const start = Math.max(0, end - 64 * 1024);
      const block = Buffer.allocUnsafe(end - start);
      let filled = 0;
      while (filled < block.length) {
        const { bytesRead } = await handle.read(block, filled, block.length - filled, start + filled);
        if (bytesRead === 0) throw new Error("Outcome log was truncated during replay");
        filled += bytesRead;
      }
      let right = block.length;
      while (right > 0) {
        const lf = block.lastIndexOf(10, right - 1);
        const prefix = block.subarray(lf + 1, right);
        if (limits && fragmentBytes + prefix.length > limits.maxRecordBytes) {
          throw new InputLimitError(filePath, "outcome record byte limit exceeded");
        }
        if (lf < 0) {
          fragments.push(prefix);
          fragmentBytes += prefix.length;
          break;
        }
        if (fragments.length) {
          fragments.push(prefix);
          yield Buffer.concat(fragments.reverse()).toString("utf8");
          fragments = [];
          fragmentBytes = 0;
        } else if (prefix.length) {
          yield prefix.toString("utf8");
        }
        right = lf;
      }
      end = start;
    }
    if (fragments.length) yield Buffer.concat(fragments.reverse()).toString("utf8");
  } finally {
    await handle.close();
  }
}

export interface OutcomeFeedbackTarget {
  playbookPath: string;
  definitionHash?: string;
}

/**
 * Resolve one correction's frozen owner without display sanitization or the
 * lenient/limited history reader. Hold ledger locks until its owner is updated:
 * outcome writers take request lock → ledger lock, release it, then playbook
 * locks. Corrections follow request → sorted ledgers → selected playbook.
 */
export async function withOutcomeFeedbackTarget<T>(
  config: Config,
  workspace: string,
  outcomeId: string,
  bulletId: string,
  operation: (target: OutcomeFeedbackTarget | undefined) => Promise<T>,
): Promise<T> {
  const owner = outcomeWorkspace(workspace);
  const root = resolveCheckoutRoot(owner);
  const globalPath = await resolvePlaybookStoragePath(config.playbookPath);
  const locations = await outcomeLocations(owner, config);
  const allowed = new Set(locations.playbooks.map(canonicalStoragePath));
  const logs = [...new Set(locations.logDirs.map(dir => canonicalStoragePath(path.join(dir, "outcomes.jsonl"))))].sort();
  // Locking an absent repository ledger would create .cass and change later
  // outcome routing. Keep those locations absent through this correction.
  const lockable: string[] = [];
  const absentDirectories: string[] = [];
  const verifyLocations = async () => {
    for (const directory of absentDirectories) {
      if (await fileExists(directory)) throw new Error("Outcome ledger locations changed during lookup; retry the correction");
    }
  };
  const resolve = async (): Promise<T> => {
    await verifyLocations();
    const budget = { remainingBytes: 64 * 1024 * 1024 };
    let identity: string | undefined;
    let selected: OutcomeFeedbackTarget | undefined;
    for (const logPath of logs) {
      for await (const line of recentLogLines(logPath, { maxRecordBytes: PLAYBOOK_INPUT_LIMITS.maxBytes, budget })) {
        let value: unknown;
        try { value = JSON.parse(line); } catch { continue; }
        if (!value || typeof value !== "object" || !("id" in value) || value.id !== outcomeId) continue;
        assertInputLimits(value, PLAYBOOK_INPUT_LIMITS, logPath);
        const parsed = OutcomeRecordSchema.safeParse(value);
        if (!parsed.success) throw new Error("The matching outcome claim is invalid; restore its original ledger before undoing feedback");
        const record = parsed.data;
        if (record.workspace && resolveCheckoutRoot(record.workspace) !== root) {
          throw new Error("The matching outcome does not belong to the selected workspace");
        }
        if (record.globalPlaybookPath && canonicalStoragePath(record.globalPlaybookPath) !== globalPath) {
          throw new Error("The matching outcome belongs to a different global playbook; select its original owner");
        }
        if (canonicalStoragePath(record.path) !== logPath) {
          throw new Error("The matching outcome claim does not belong to this ledger");
        }
        const currentIdentity = outcomeIdentity(record);
        if (identity !== undefined && identity !== currentIdentity) {
          throw new Error("Conflicting outcome claims use this outcomeId; restore the original ledger before undoing feedback");
        }
        identity = currentIdentity;
        if (record.rulesUsed !== undefined && !record.rulesUsed.includes(bulletId)) {
          throw new Error("The matching outcome did not cite this rule; this outcomeId cannot be redirected");
        }
        // Legacy outcomes did not freeze targets. Their exact stored event
        // must still identify one authorized owner before it can be retracted.
        if (record.ruleTargets === undefined) continue;
        const ids = new Set<string>();
        for (const target of record.ruleTargets) {
          if (ids.has(target.ruleId)) throw new Error("The matching outcome has ambiguous duplicate rule targets");
          ids.add(target.ruleId);
          if (target.playbookPath && !allowed.has(canonicalStoragePath(target.playbookPath))) {
            throw new Error("Outcome feedback target does not belong to its recorded workspace");
          }
        }
        const target = record.ruleTargets.find(candidate => candidate.ruleId === bulletId);
        if (!record.rulesUsed?.includes(bulletId) || !target?.playbookPath || target.definitionHash === null) {
          throw new Error("The matching outcome did not record this rule and its owner; this outcomeId cannot be redirected");
        }
        selected = {
          playbookPath: await resolvePlaybookStoragePath(target.playbookPath),
          ...(target.definitionHash !== undefined ? { definitionHash: target.definitionHash } : {}),
        };
      }
    }
    await verifyLocations();
    return operation(selected);
  };
  const lock = (index: number): Promise<T> => index === lockable.length
    ? resolve() : withLock(lockable[index], () => lock(index + 1));
  const run = async (): Promise<T> => {
    // The request lock can create the global directory on a fresh import.
    // Snapshot ledger locations only after that admission step completes.
    for (const log of logs) {
      if (await fileExists(path.dirname(log))) lockable.push(log);
      else absentDirectories.push(path.dirname(log));
    }
    return lock(0);
  };
  // Other imported outcome IDs are lookup strings, never filesystem paths.
  return /^request-[0-9a-f]{64}$/.test(outcomeId)
    ? withLock(path.join(resolveGlobalDir(), outcomeId), run)
    : run();
}

export async function loadOutcomes(
  config: Config, limit = 100, workspace?: string, sessionId?: string, outcomeId?: string,
  purpose: "history" | "replay" = "history",
): Promise<OutcomeRecord[]> {
  const owner = outcomeWorkspace(workspace);
  const root = resolveCheckoutRoot(owner);
  const activeLogPath = await resolveOutcomeLogPath(owner);
  const preferredLog = normalizeWorkspacePath(activeLogPath);
  const activeIsGlobal = path.resolve(activeLogPath) === path.resolve(resolveGlobalDir(), "outcomes.jsonl");
  const activeIsMainWorktree = path.resolve(activeLogPath) === path.join(resolveProjectRoot(owner), ".cass", "outcomes.jsonl");
  let registeredCheckouts: Set<string> | undefined;
  const { logDirs } = await outcomeLocations(owner, config);
  // If a checkout gains its own playbook, its existing events stay in the
  // shared worktree or global log. Prefer the active ledger for bounded reads,
  // then walk the earlier storage tiers (main worktree before global).
  const paths = new Set([preferredLog, ...logDirs.slice().reverse().map(dir =>
    normalizeWorkspacePath(path.join(dir, "outcomes.jsonl")))]);
  const matches: OutcomeRecord[] = [];
  for (const logPath of paths) {
    for await (const line of recentLogLines(logPath)) {
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      if (sessionId !== undefined && value?.sessionId !== sessionId) continue;
      if (outcomeId !== undefined && value?.id !== outcomeId) continue;
      const parsed = OutcomeRecordSchema.safeParse(value);
      if (!parsed.success) continue;
      // Only the active ledger can supply legacy rows without workspace
      // provenance. Historical ledgers can also contain other checkouts,
      // even under the same session ID.
      if (logPath !== preferredLog &&
        (!parsed.data.workspace || resolveCheckoutRoot(parsed.data.workspace) !== root)) continue;
      // The global history spans unrelated projects until each has a local
      // ledger. Replay only this checkout's work, even for exact ID lookups.
      // Filter before counting toward the limit or consulting source policies.
      // Legacy rows without a workspace remain eligible in the active log.
      if (purpose === "replay" && activeIsGlobal && logPath === preferredLog &&
          parsed.data.workspace && resolveCheckoutRoot(parsed.data.workspace) !== root) continue;
      if (parsed.data.requestDigest && normalizeWorkspacePath(parsed.data.path) !== logPath) {
        throw new Error("Stored outcome request does not belong to this ledger");
      }
      // A repository ledger can carry work for its own checkout. Only the
      // main worktree's shared ledger can also carry events from registered
      // linked checkouts. Verify those against the selected repository before
      // replay loads configuration or resolves write targets in the other tree.
      if (logPath === preferredLog && !activeIsGlobal && parsed.data.workspace) {
        const recordedRoot = resolveCheckoutRoot(parsed.data.workspace);
        if (recordedRoot !== root) {
          if (activeIsMainWorktree && !registeredCheckouts) {
            const { stdout } = await promisify(execFile)("git", ["-C", root, "worktree", "list", "--porcelain", "-z"]);
            registeredCheckouts = new Set(stdout.split("\0")
              .filter(field => field.startsWith("worktree "))
              .map(field => normalizeWorkspacePath(field.slice("worktree ".length))));
          }
          if (!registeredCheckouts?.has(recordedRoot)) {
            throw new Error("Recorded outcome workspace does not belong to the checkout(s) served by this repository log");
          }
        }
      }
      matches.push(parsed.data);
      if (limit > 0 && matches.length >= limit) return sanitizeOutcomeHistory(matches.reverse(), config, owner);
    }
  }
  return sanitizeOutcomeHistory(matches.reverse(), config, owner);
}

/**
 * Replay a workspace's durable outcomes using only the caller-selected global
 * playbook authority. The CLI and MCP share this path so changing transports
 * cannot redirect feedback or silently apply a different workspace's policy.
 */
export async function replayOutcomeLog(
  config: Config,
  options: { workspace?: string; sessionId?: string; outcomeId?: string; limit?: number } = {},
): Promise<{
  applied: number;
  missing: string[];
  totalOutcomes: number;
  playbookPath: string;
  outcomesSelected: number;
  outcomesSkipped: number;
  skippedOwners: Array<{ playbookPath: string; outcomes: number; outcomeIds: string[]; sessions: string[] }>;
}> {
  const workspace = outcomeWorkspace(options.workspace);
  const playbookPath = canonicalStoragePath(config.playbookPath);
  const candidates = await loadOutcomes(config, options.limit ?? 50, workspace, options.sessionId, options.outcomeId, "replay");
  const groups = new Map<string, OutcomeRecord[]>();
  const skipped = new Map<string, {
    playbookPath: string; outcomes: number; outcomeIds: string[]; sessions: string[];
  }>();
  let outcomesSelected = 0;
  for (const outcome of candidates) {
    if (outcome.globalPlaybookPath
      && canonicalStoragePath(outcome.globalPlaybookPath) !== playbookPath) {
      let group = skipped.get(outcome.globalPlaybookPath);
      if (!group) {
        group = { playbookPath: outcome.globalPlaybookPath, outcomes: 0, outcomeIds: [], sessions: [] };
        skipped.set(outcome.globalPlaybookPath, group);
      }
      group.outcomes++;
      if (outcome.id) group.outcomeIds.push(outcome.id);
      if (!group.sessions.includes(outcome.sessionId)) group.sessions.push(outcome.sessionId);
      continue;
    }
    // Legacy records retain target validation and the selected workspace
    // fallback. Recorded provenance only narrows write authority.
    outcomesSelected++;
    const owner = outcomeWorkspace(outcome.workspace ?? workspace);
    const group = groups.get(owner);
    if (group) group.push(outcome);
    else groups.set(owner, [outcome]);
  }

  const result = { applied: 0, missing: [] as string[] };
  for (const [owner, records] of groups) {
    // Shared worktree logs can contain multiple policies. Only the trusted
    // caller can choose the global playbook; a recorded owner cannot do so.
    const scopedConfig = await loadConfig({ playbookPath }, { cwd: owner });
    const applied = await applyOutcomeFeedback(records, scopedConfig, owner);
    result.applied += applied.applied;
    result.missing.push(...applied.missing);
  }
  return {
    ...result,
    totalOutcomes: candidates.length,
    playbookPath,
    outcomesSelected,
    outcomesSkipped: candidates.length - outcomesSelected,
    skippedOwners: [...skipped.values()],
  };
}

// --- Feedback Application (Safe) ---

/** Fill only unknown citations on these caller-owned records. Keep one best
 * match per outcome; unrelated archive history never accumulates in memory. */
async function backfillOutcomeRules(records: OutcomeRecord[], fallbackWorkspace: string, config: Config): Promise<void> {
  type Request = { record: OutcomeRecord; cutoff: number; bestTime: number; targets?: unknown };
  const workspaces = new Map<string, Map<string, Request[]>>();
  for (const record of records) {
    // A frozen empty target list and a transcript's explicit abstention are
    // both authoritative, as are rules supplied directly by the caller.
    if (record.ruleTargets || record.transcriptEvidence || record.rulesUsed?.length) continue;
    const cutoff = Date.parse(record.recordedAt);
    if (!Number.isFinite(cutoff)) continue;
    const owner = outcomeWorkspace(record.workspace ?? fallbackWorkspace);
    let requests = workspaces.get(owner);
    if (!requests) {
      requests = new Map();
      workspaces.set(owner, requests);
    }
    const request = { record, cutoff, bestTime: -Infinity };
    const group = requests.get(record.sessionId);
    if (group) group.push(request);
    else requests.set(record.sessionId, [request]);
  }

  for (const [owner, requests] of workspaces) {
    const root = resolveCheckoutRoot(owner);
    const locations = await outcomeLocations(owner, config);
    const briefingOwners = new Set(locations.playbooks.map(canonicalStoragePath));
    const preferredDir = path.dirname(await resolveOutcomeLogPath(owner));
    const preferredLog = canonicalStoragePath(path.join(preferredDir, "context-log.jsonl"));
    // A global-only briefing can predate project initialization. A linked
    // worktree can acquire its own playbook after using the main checkout.
    const logPaths = new Set([preferredLog, ...locations.logDirs.map(dir =>
      canonicalStoragePath(path.join(dir, "context-log.jsonl")))]);
    for (const logPath of logPaths) {
      for await (const line of recentLogLines(logPath)) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const group = requests.get(entry?.session);
        if (!group || typeof entry.timestamp !== "string" || !Array.isArray(entry.ruleIds)
          || !entry.ruleIds.every((id: unknown) => typeof id === "string" && id.trim().length > 0)) continue;
        const time = Date.parse(entry.timestamp);
        if (!Number.isFinite(time)) continue;
        if (entry.workspace === undefined) {
          // Unscoped legacy snapshots belong only to the original lookup path.
          if (logPath !== preferredLog) continue;
        } else if (typeof entry.workspace !== "string" || !entry.workspace.trim()
          || resolveCheckoutRoot(entry.workspace) !== root) continue;

        const ruleIds = [...new Set<string>(entry.ruleIds)];
        for (const request of group) {
          // The reverse scan breaks equal-time ties within the same log. The
          // current log wins a tie between logs with different destinations.
          if (time > request.cutoff || time <= request.bestTime) continue;
          request.bestTime = time;
          request.record.rulesUsed = ruleIds;
          request.targets = entry.ruleTargets;
          // Logged rules were shown rather than explicitly cited (#56). An
          // empty snapshot also wins, so earlier rules cannot inherit credit.
          request.record.autoGraded = true;
        }
      }
    }
    for (const group of requests.values()) {
      for (const request of group) {
        if (request.targets === undefined) continue; // Older snapshots recorded only IDs.
        const targets = OutcomeRecordSchema.shape.ruleTargets.unwrap().parse(request.targets);
        const ids = new Set(request.record.rulesUsed);
        if (targets.length !== ids.size || targets.some(target => !ids.delete(target.ruleId))) {
          throw new Error("Context briefing ownership does not match its displayed rule IDs");
        }
        for (const target of targets) {
          if (!target.playbookPath || !briefingOwners.has(canonicalStoragePath(target.playbookPath))) {
            throw new Error("Context briefing target does not belong to the selected workspace and global playbook");
          }
        }
        request.record.ruleTargets = targets;
      }
    }
  }
}

export async function applyOutcomeFeedback(
  outcomes: OutcomeRecord | OutcomeRecord[],
  config: Config,
  workspace?: string,
): Promise<{ applied: number; missing: string[] }> {
  const list = (Array.isArray(outcomes) ? outcomes : [outcomes]).map(raw => OutcomeRecordSchema.parse(raw));
  const fallbackWorkspace = outcomeWorkspace(workspace);
  await backfillOutcomeRules(list, fallbackWorkspace, config);

  let applied = 0;
  const missing: string[] = [];

  // An event may credit a global rule shared with projects that have different forget decisions.
  const updates = new Map<string, Array<{
    workspace: string;
    projectDir: string | null;
    bulletId: string;
    definitionHash?: string;
    feedback: FeedbackEvent;
  }>>();
  const projectDirs = new Map<string, string | null>();
  const targets = new Map<string, Map<string, string>>();

  for (const enriched of list) {
    const owner = outcomeWorkspace(enriched.workspace ?? fallbackWorkspace);
    if (!enriched.rulesUsed || enriched.rulesUsed.length === 0) continue;

    const scored = scoreImplicitFeedback(enriched);
    if (!scored) continue;
    const transcriptEvidence = enriched.transcriptEvidence === undefined
      ? undefined
      : new Map(enriched.transcriptEvidence.map(entry => [entry.ruleId, entry.recordKeys]));

    let lookup: Map<string, string | null>;
    if (enriched.ruleTargets) {
      // savePlaybook replaces the final path component. The address that
      // owns the rule and a file it currently links to are distinct writers.
      const allowed = new Set((await outcomeLocations(owner, config)).playbooks.map(canonicalStoragePath));
      lookup = new Map(enriched.ruleTargets.map(target => {
        if (target.playbookPath && !allowed.has(canonicalStoragePath(target.playbookPath))) {
          throw new Error("Outcome feedback target does not belong to its recorded workspace");
        }
        return [target.ruleId, target.playbookPath];
      }));
    } else {
      let resolved = targets.get(owner);
      if (!resolved) {
        resolved = await targetLookup(owner, config);
        targets.set(owner, resolved);
      }
      lookup = resolved;
    }

    const definitions = new Map(enriched.ruleTargets?.map(target => [target.ruleId, target.definitionHash]));
    for (const ruleId of new Set(enriched.rulesUsed)) {
      const recordKeys = transcriptEvidence?.get(ruleId);
      // A transcript-backed outcome cannot attribute a rule to evidence it
      // did not observe. Missing evidence is not the legacy/manual fallback.
      if (transcriptEvidence !== undefined && !recordKeys?.length) continue;
      const targetPath = lookup.get(ruleId);
      const definitionHash = definitions.get(ruleId);

      if (!targetPath || definitionHash === null) {
        missing.push(ruleId);
        continue;
      }

      if (!projectDirs.has(owner)) {
        const repoPath = await resolveRepoPlaybookPath({ cwd: owner });
        projectDirs.set(owner, repoPath ? path.dirname(canonicalStoragePath(repoPath)) : null);
      }
      const updateItem = {
        workspace: owner,
        projectDir: projectDirs.get(owner) ?? null,
        bulletId: ruleId,
        ...(definitionHash !== undefined ? { definitionHash } : {}),
        feedback: {
          type: scored.type,
          ...(enriched.id ? { outcomeId: enriched.id } : {}),
          ...(recordKeys ? { transcriptEvidenceKeys: recordKeys } : {}),
          // Use the outcome's recordedAt for stable idempotency across replays of the outcome log.
          timestamp: enriched.recordedAt,
          sessionPath: enriched.sessionId,
          context: scored.context,
          decayedValue: scored.decayedValue,
          // Map harmful reason if applicable
          reason: scored.type === "harmful" ? ("other" as const) : undefined,
        },
      };

      // Directory aliases share a lock and replacement destination. Preserve
      // the final component: atomic saves replace a final symlink itself.
      const destination = await resolvePlaybookStoragePath(targetPath);
      const bucket = updates.get(destination);
      if (bucket) bucket.push(updateItem);
      else updates.set(destination, [updateItem]);
    }
  }

  if (updates.size === 0) return { applied, missing };
  if (updates.size > MAX_OUTCOME_FEEDBACK_TARGETS) {
    throw new Error(
      `Outcome feedback exceeds ${MAX_OUTCOME_FEEDBACK_TARGETS} playbook destinations. `
      + "Reduce the outcome batch or outcome-apply --limit and retry; no feedback was changed.",
    );
  }

  // Match reflection's global-first, then sorted repository lock order. Hold
  // every requested destination through preflight and application so a later
  // ambiguous ID cannot leave earlier feedback applied or race another writer.
  // No caller holds a playbook lock while entering outcome delivery.
  const globalPath = canonicalStoragePath(config.playbookPath);
  const destinations = [...updates.keys()].filter(target => target !== globalPath).sort();
  if (updates.has(globalPath)) destinations.unshift(globalPath);
  const applyLocked = async (index: number): Promise<void> => {
    if (index < destinations.length) {
      return withLock(destinations[index], () => applyLocked(index + 1));
    }
    // Read every applicable block file before writing any destination. Frozen
    // worktree targets can differ from today's effective repository playbook.
    const blockDirs = new Set(projectDirs.values());
    for (const target of destinations) {
      if (target !== globalPath) blockDirs.add(path.dirname(target));
    }
    const blockFilters = new Map<string | null, Awaited<ReturnType<typeof loadRuleBlockFilter>>>();
    for (const dir of blockDirs) blockFilters.set(dir, await loadRuleBlockFilter(dir));
    const snapshots = new Map<string, { playbook: Playbook; bullets: Map<string, PlaybookBullet> }>();
    for (const targetPath of destinations) {
      if (!(await fileExists(targetPath))) {
        throw new Error(`Outcome playbook is unavailable: ${targetPath}`);
      }
      const playbook = await loadPlaybook(targetPath);
      const requested = new Set(updates.get(targetPath)!.map(item => item.bulletId));
      const bullets = new Map<string, PlaybookBullet>();
      for (const bullet of playbook.bullets) {
        if (!requested.has(bullet.id)) continue;
        if (bullets.has(bullet.id)) {
          throw new Error(
            `Ambiguous bullet ID ${bullet.id}: multiple rules in ${targetPath}. `
            + "Resolve duplicate IDs before applying outcome feedback.",
          );
        }
        bullets.set(bullet.id, bullet);
      }
      snapshots.set(targetPath, { playbook, bullets });
    }

    // Verify every instruction before publishing any destination. Importing
    // a different rule under the same ID must not redirect an older outcome.
    // Events already consumed or explicitly retracted remain no-op retries:
    // an edit cannot resurrect them, and their existing image is re-flushed
    // below before the durable recovery queue acknowledges success.
    for (const [targetPath, items] of updates) {
      const { bullets } = snapshots.get(targetPath)!;
      for (const item of items) {
        const bullet = bullets.get(item.bulletId);
        if (!bullet || !item.definitionHash || item.definitionHash === feedbackDefinitionHash(bullet)) continue;
        const wouldAppend = createFeedbackAppender(bullet, { preview: true })(item.feedback);
        if (wouldAppend) {
          throw new Error(`Outcome feedback rule ${item.bulletId} changed since it was recorded; restore the original instruction before retrying this outcome`);
        }
      }
    }

    for (const [targetPath, items] of updates.entries()) {
      const { playbook, bullets } = snapshots.get(targetPath)!;
      const repoDir = targetPath === globalPath ? null : path.dirname(targetPath);
      const appenders = new Map<string, ReturnType<typeof createFeedbackAppender>>();
      let modified = false;
      let reusedFeedback = false;

      for (const item of items) {
        const bullet = bullets.get(item.bulletId);
        if (!bullet) {
          // Could happen if deleted between check and lock
          missing.push(item.bulletId);
          continue;
        }

        const wrongWorkspace = bullet.scope === "workspace" &&
          (bullet.workspace?.trim() ? !workspaceMatches(bullet.workspace, item.workspace) : !repoDir);
        const retired = bullet.deprecated || bullet.maturity === "deprecated" || bullet.state === "retired";
        // Original transcript evidence for a retained historical rule survives
        // retirement and archive recovery, without changing its lifecycle.
        if ((retired && !item.feedback.transcriptEvidenceKeys?.length) || wrongWorkspace
          || blockFilters.get(item.projectDir)!(bullet, repoDir !== null && repoDir === item.projectDir)
          || (repoDir !== null && repoDir !== item.projectDir && blockFilters.get(repoDir)!(bullet, true))) {
          // Abstain without reporting a present rule as missing or redirecting
          // to a shadowed rule. A previous write may have retired this rule
          // before its final directory flush, so preserve retry durability.
          if (bullet.feedbackEvents.length) reusedFeedback = true;
          continue;
        }

        let append = appenders.get(bullet.id);
        if (!append) {
          append = createFeedbackAppender(bullet);
          appenders.set(bullet.id, append);
        }
        if (!append(item.feedback)) {
          reusedFeedback = true;
          continue;
        }

        // Update counters
        if (item.feedback.type === "helpful") {
          bullet.helpfulCount = (bullet.helpfulCount || 0) + 1;
        } else {
          bullet.harmfulCount = (bullet.harmfulCount || 0) + 1;
        }

        bullet.updatedAt = now();
        if (item.feedback.type === "harmful") {
          applyFeedbackInversion(playbook, bullet, config, { newHarmfulEvidence: true });
        }
        if (!retired) updateFeedbackMaturity(bullet, config);
        modified = true;
        applied++;
      }

      if (modified) {
        await savePlaybook(playbook, targetPath);
      } else if (reusedFeedback) {
        // A prior atomic replacement may be visible before its directory
        // flush completed. Preserve any newer marks while establishing the
        // durability of the current image before acknowledging an outcome.
        const handle = await fs.open(targetPath, "r+");
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        await ensureDurableDirectory(path.dirname(targetPath));
      }
    }
  };
  await applyLocked(0);

  return { applied, missing };
}

// --- Auto-Outcome: Rule ID Extraction & Session Classification ---

/**
 * Regex to match playbook rule IDs in session transcripts.
 * Requires at least 6 alphanumeric chars after "b-" to avoid short false
 * positives (b-tree, b-tag). A post-filter additionally requires at least
 * one digit, since generated IDs (from Date.now().toString(36)) always
 * contain digits while English words (b-spline, b-factor) do not.
 *
 * The leading negative lookbehind `(?<![0-9a-f])` rejects matches preceded
 * by a hex digit, which prevents false positives inside UUIDs. For example,
 * a session path containing `00b8018e-2cd7-4e0b-9695-acef9cb0bbdc` would
 * otherwise yield a spurious `b-9695-acef9cb0bbdc` extraction because `\b`
 * matches at the boundary between `0` and `b`. The lookbehind blocks that
 * match while still permitting real IDs preceded by whitespace, `:`, `[`,
 * line start, etc. V8/Bun support look-behind so this is safe.
 */
const RULE_ID_PATTERN = /(?<![0-9a-f])b-[a-z0-9]{6,}(?:-[a-z0-9]+)*\b/gi;

/**
 * Extract playbook rule IDs (b-xxx format) from session transcript content.
 *
 * Scans for IDs as they appear in cm context output, inline feedback
 * comments, and general references in conversation. Results are
 * deduplicated and lowercased for consistent matching.
 *
 * Filters out pure-alpha matches (no digits) to exclude common words
 * like "b-spline" or "b-factor" that would otherwise match the pattern.
 */
export function extractRuleIdsFromTranscript(content: string): string[] {
  if (!content) return [];
  const matches = content.match(RULE_ID_PATTERN);
  if (!matches) return [];
  // Real bullet IDs always contain digits (from base36-encoded timestamps).
  // Pure-alpha matches are common English words, not IDs.
  return [...new Set(matches.filter((m) => /\d/.test(m)).map((m) => m.toLowerCase()))];
}

function transcriptEvidenceWindow(records: readonly unknown[], startRecord: number, endRecord = records.length): number {
  if (!Number.isSafeInteger(startRecord) || startRecord < 0 || startRecord > records.length) {
    throw new Error("Transcript evidence start must be within the full record stream");
  }
  if (!Number.isSafeInteger(endRecord) || endRecord < startRecord || endRecord > records.length) {
    throw new Error("Transcript evidence end must follow its start within the full record stream");
  }
  return endRecord;
}

function transcriptRecordKeys(sessionPath: string, records: readonly unknown[], endRecord: number): string[] {
  const remote = parseRemoteSessionReference(sessionPath.trim());
  const session = remote
    ? formatRemoteSessionReference(remote.host, remote.sessionPath) : normalizeWorkspacePath(sessionPath);
  const occurrences = new Map<string, number>();
  return records.slice(0, endRecord).map(record => {
    const serialized = JSON.stringify(record, (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
    if (serialized === undefined) throw new Error("Transcript evidence requires JSON source records");
    const fingerprint = createHash("sha256").update(serialized).digest("hex");
    const occurrence = occurrences.get(fingerprint) ?? 0;
    occurrences.set(fingerprint, occurrence + 1);
    return `te1:${createHash("sha256").update(JSON.stringify([session, fingerprint, occurrence])).digest("hex")}`;
  });
}

/**
 * Bind verified model quotations to original conversational records, including
 * demonstrated rule use that never spells out a rule ID. A quotation must have
 * one exact occurrence in the provider part that supplied it, including tool
 * text when checking ambiguity. The same privacy passes preserve original
 * record boundaries; a differently rendered transcript cannot lend authority
 * to a quotation. Quotes crossing conversational records consume each record.
 */
export function createTranscriptQuoteResolver(
  sessionPath: string,
  records: readonly unknown[],
  config: Config,
  options: {
    startRecord: number;
    endRecord?: number;
    providerSource?: {
      startRecord: number;
      prefix: string;
      /** Exact source parts before the provider's final privacy pass. */
      chunks: readonly string[];
      sanitization: Config["sanitization"];
      mode: "single" | "chunked";
    };
  },
): (quotes: readonly string[], sourcePart?: number, minimumRecord?: number) => string[] {
  const endRecord = transcriptEvidenceWindow(records, options.startRecord, options.endRecord);
  const remote = parseRemoteSessionReference(sessionPath.trim());
  if (isCmSubprocessSession(records, remote?.sessionPath ?? sessionPath, config.cliSubprocessCwd)) return () => [];
  const keys = transcriptRecordKeys(sessionPath, records, endRecord);
  type Span = { start: number; end: number; record?: number; eligible: boolean };
  type Source = { text: string; spans: Span[] };
  const transform = (source: Source, policy: ReturnType<typeof getSanitizeConfig>, mode: "display" | "learning"): Source => {
    const offsets = new Set<number>([0, source.text.length]);
    for (const span of source.spans) {
      for (const boundary of [span.start, span.end]) {
        offsets.add(boundary);
        if (boundary < source.text.length) offsets.add(boundary + 1);
      }
    }
    const boundaries = [...offsets].sort((a, b) => a - b);
    const result = sanitizeWithBoundaries(source.text, boundaries, policy, mode);
    const mapped = new Map(boundaries.map((boundary, index) => [boundary, result.boundaries[index]!]));
    // A boundary inside a redaction follows its entire replacement. Abstain
    // around that collapse instead of crediting a tool's replacement marker
    // to the preceding conversational record. Ordinary shifts retain b+1.
    const collapsed = (boundary: number) => boundary > 0 && boundary < source.text.length &&
      mapped.get(boundary) === mapped.get(boundary + 1);
    return { text: result.text, spans: source.spans.map(span => ({
      ...span, start: mapped.get(span.start)!, end: mapped.get(span.end)!,
      eligible: span.eligible && !collapsed(span.start) && !collapsed(span.end),
    })) };
  };
  const slice = (source: Source, start: number, end: number): Source => ({
    text: source.text.slice(start, end),
    spans: source.spans.filter(span => span.start < end && span.end > start).map(span => ({
      ...span, start: Math.max(span.start, start) - start, end: Math.min(span.end, end) - start,
    })),
  });

  // Match formatSessionRecordParts exactly, including its first full-stream
  // privacy pass before any source window is selected. Mixed text/tool records
  // remain useful extraction evidence, but cannot establish a model vote.
  const rendered: string[] = [];
  const raw: Source = { text: "", spans: [] };
  let length = 0;
  let hasContent = false;
  for (const [record, value] of records.entries()) {
    const full = formatSessionEntry(value, { includeToolEvidence: true });
    const conversation = formatSessionEntry(value, {});
    const part = full ? (hasContent ? "\n" : "") + full : "";
    rendered.push(part);
    raw.spans.push({ start: length, end: length + part.length, record,
      eligible: !!full && full === conversation && record >= options.startRecord && record < endRecord });
    length += part.length;
    if (full) hasContent = true;
  }
  raw.text = rendered.join("");
  const learningSource = transform(raw, getSanitizeConfig(config), "learning");
  const provider = options.providerSource;
  const sourceStart = provider?.startRecord ?? options.startRecord;
  transcriptEvidenceWindow(records, sourceStart, endRecord);
  const start = learningSource.spans[sourceStart]?.start ?? learningSource.text.length;
  const end = endRecord > 0 ? learningSource.spans[endRecord - 1]!.end : 0;
  let selected = slice(learningSource, start, end);
  let parts: Source[];
  if (provider) {
    if (provider.chunks.length === 0) return () => [];
    if (provider.prefix) selected = {
      text: provider.prefix + selected.text,
      spans: [{ start: 0, end: provider.prefix.length, eligible: false }, ...selected.spans.map(span => ({
        ...span, start: span.start + provider.prefix.length, end: span.end + provider.prefix.length,
      }))],
    };
    const policy = getSanitizeConfig({ ...config, sanitization: provider.sanitization });
    if (provider.mode === "chunked") selected = transform(selected, policy, "display");
    // Missing or differently rendered source cannot be repaired by finding
    // the same words elsewhere in the transcript.
    if (selected.text !== provider.chunks.join("")) return () => [];
    let offset = 0;
    parts = provider.chunks.map(chunk => {
      const part = slice(selected, offset, offset + chunk.length);
      offset += chunk.length;
      return transform(part, policy, "display");
    });
  } else parts = [selected];

  return (quotes, sourcePart = 0, minimumRecord = options.startRecord) => {
    if (!Number.isSafeInteger(sourcePart) || sourcePart < 0 || sourcePart >= parts.length) return [];
    const source = parts[sourcePart]!;
    if (quotes.length === 0) return [];
    const matched = new Set<string>();
    for (const quote of quotes) {
      if (typeof quote !== "string" || !quote.trim()) return [];
      const quoteStart = source.text.indexOf(quote);
      if (quoteStart < 0 || source.text.indexOf(quote, quoteStart + 1) !== -1) return [];
      const quoteEnd = quoteStart + quote.length;
      let covered = 0;
      for (const span of source.spans) {
        if (span.end <= span.start || span.start >= quoteEnd || span.end <= quoteStart) continue;
        if (!span.eligible || span.record === undefined || span.record < minimumRecord) return [];
        covered += Math.min(span.end, quoteEnd) - Math.max(span.start, quoteStart);
        matched.add(keys[span.record]!);
      }
      if (covered !== quote.length) return [];
    }
    return [...matched];
  };
}

/**
 * Identify original source records independently of reflection batching.
 *
 * Pass the FULL exported record stream even when grading only a suffix. The
 * occurrence number distinguishes genuinely repeated identical records, and
 * must be counted across the earlier prefix too. Moving an unchanged record
 * or changing JSON object-key order does not create new evidence. Original
 * record hashes stay stable across sanitization policies; only sanitized
 * text can attribute a rule to one of those records. As in orchestration, a
 * cm payload marker anywhere excludes the full stream, including payloads
 * whose opening and closing markers are in different records.
 *
 * These keys cannot reconstruct provenance for legacy feedback without them,
 * or equate different export representations of the same original record.
 */
export function buildTranscriptRecordEvidence(
  sessionPath: string,
  records: readonly unknown[],
  config: Config,
  options: { startRecord: number; endRecord?: number; ruleIds: readonly string[] },
): Array<{ recordKey: string; ruleIds: string[]; inlineFeedback: InlineFeedback[] }> {
  const endRecord = transcriptEvidenceWindow(records, options.startRecord, options.endRecord);
  // Remote evidence belongs to its configured SSH host and literal source
  // path. Resolving that reference against a local cwd would count the same
  // record again when a continuation runs from another checkout.
  const remote = parseRemoteSessionReference(sessionPath.trim());
  // The marker can live outside the selected window or span record boundaries.
  if (isCmSubprocessSession(records, remote?.sessionPath ?? sessionPath, config.cliSubprocessCwd)) return [];
  const requested = new Set(options.ruleIds);
  const evidence: Array<{ recordKey: string; ruleIds: string[]; inlineFeedback: InlineFeedback[] }> = [];
  const keys = transcriptRecordKeys(sessionPath, records, endRecord);
  const rendered = formatSessionRecordParts(records, config);
  for (let index = options.startRecord; index < endRecord; index++) {
    const content = rendered[index]!;
    // Explicit feedback can cite legitimate short/custom IDs that the loose
    // transcript scanner excludes to avoid words such as "b-tree". It is
    // still restricted to the caller's known rule set.
    const inlineFeedback = parseInlineFeedback(content);
    const ruleIds = [...new Set([
      ...extractRuleIdsFromTranscript(content),
      ...inlineFeedback.map(feedback => feedback.bulletId),
    ])].filter(id => requested.has(id));
    if (ruleIds.length === 0 && inlineFeedback.length === 0) continue;
    evidence.push({ recordKey: keys[index]!, ruleIds, inlineFeedback });
  }
  return evidence;
}

/** Aggregate original record identities for one inferred verdict per rule. */
export function buildTranscriptEvidence(
  sessionPath: string,
  records: readonly unknown[],
  config: Config,
  options: { startRecord: number; endRecord?: number; ruleIds: readonly string[] },
): TranscriptRuleEvidence[] {
  const evidence = new Map<string, string[]>();
  for (const { recordKey, ruleIds } of buildTranscriptRecordEvidence(sessionPath, records, config, options)) {
    for (const ruleId of ruleIds) {
      const keys = evidence.get(ruleId);
      if (keys) keys.push(recordKey);
      else evidence.set(ruleId, [recordKey]);
    }
  }
  return [...new Set(options.ruleIds)].flatMap(ruleId => {
    const recordKeys = evidence.get(ruleId);
    return recordKeys ? [{ ruleId, recordKeys }] : [];
  });
}

/**
 * Heuristic patterns for counting error-like signals in transcripts.
 * Each pattern must appear at least twice to count as a signal
 * (single mentions could be discussion rather than actual errors).
 */
const ERROR_SIGNAL_PATTERNS = [
  /\berror\b/gi,
  /\bfailed\b/gi,
  /\bexception\b/gi,
  /\btraceback\b/gi,
  /\bpanic\b/gi,
];

const RETRY_SIGNAL_PATTERNS = [/try again/i, /retrying/i, /let me try/i, /attempt.*again/i];

const REJECTION_SIGNAL_PATTERNS = [
  /user denied/i,
  /permission denied/i,
  /tool.*rejected/i,
  /user.*rejected/i,
];

/**
 * Classify a session outcome from transcript content and diary entry.
 *
 * Uses lightweight heuristics:
 * - diary.status as primary outcome signal
 * - Sentiment detection on the tail of the transcript (more recent = more relevant)
 * - Error pattern frequency
 * - Retry and tool-rejection signals
 *
 * Abstains when no rule IDs or session outcome were observed.
 */
export function classifySessionOutcome(
  content: string,
  diary: Pick<DiaryEntry, "sessionPath" | "status" | "accomplishments" | "keyLearnings" | "duration">,
  ruleIds: string[],
): OutcomeInput | null {
  if (ruleIds.length === 0 || diary.status === "unknown") return null;

  // Focus sentiment on the last portion of content (more recent = more relevant)
  const tailLength = Math.max(2000, Math.floor(content.length * 0.2));
  const tail = content.slice(-tailLength);
  const sentiment = detectSentiment(tail);

  // Count error-like patterns (require >=2 matches to count as a signal)
  let errorCount = 0;
  for (const p of ERROR_SIGNAL_PATTERNS) {
    p.lastIndex = 0;
    const matches = content.match(p);
    if (matches && matches.length >= 2) errorCount++;
  }

  // Tool rejection signals add to error count
  const rejectionCount = REJECTION_SIGNAL_PATTERNS.filter((p) => p.test(content)).length;
  errorCount += rejectionCount;

  // Retry signals
  const hadRetries = RETRY_SIGNAL_PATTERNS.some((p) => p.test(content));

  // Use first accomplishment or key learning as task context
  const task = diary.accomplishments?.[0] || diary.keyLearnings?.[0];

  return {
    sessionId: diary.sessionPath,
    outcome: diary.status,
    rulesUsed: ruleIds,
    sentiment,
    errorCount,
    hadRetries,
    task,
    durationSec: diary.duration ?? undefined,
    // These IDs were scraped from the transcript (largely the rules `cm context`
    // injected), not deliberately cited, so they get the stricter #56 harm
    // policy / blast-radius guard.
    autoGraded: true,
  };
}
