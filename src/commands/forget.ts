import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import { loadConfig, resolvePlaybookStoragePath } from "../config.js";
import { withLock } from "../lock.js";
import { icon } from "../output.js";
import { assertPlaybookWriteAllowed, PendingReflectionCommitError } from "../reflection-commit.js";
import { createRuleRedactor, snapshotRuleSourceProvenance, type RuleSourceProvenance } from "../rule-privacy.js";
import {
  addBullet,
  appendValidationHistory,
  createRuleBlockFilter,
  reserveForgetBlock,
  deprecateBullet,
  feedbackDefinitionHash,
  forgottenAntiPatternContent,
  loadBlockedLog,
  loadPlaybook,
  loadRuleBlockDecisions,
  resolveRepoPlaybookPath,
  ruleBlockDecisionKey,
  savePlaybook,
  snapshotRuleDefinition,
  type BlockedEntry,
  type RuleBlockDecision,
} from "../playbook.js";
import { validateRule } from "../rule-validation.js";
import { ErrorCode, type Config, type ErrorCodeType, type Playbook, type PlaybookBullet, type RuleValidationRecord } from "../types.js";
import {
  ensureDurableDirectory,
  expandPath,
  fileExists,
  generateBulletId,
  now,
  printJsonResult,
  reportError,
  resolveGlobalDir,
  withoutRawDiagnostics,
} from "../utils.js";
import { normalizeWorkspacePath, sameRuleInterpretation, sameRuleScope, withFreshWorkspaceCache } from "../workspace.js";

export const FORGET_RULE_LIMITS = Object.freeze({
  maxIdChars: 256,
  maxReasonChars: 4096,
  maxWorkspaceChars: 4096,
});

export interface ForgetRuleOptions {
  reason: string;
  workspace?: string;
  invert?: boolean;
  dryRun?: boolean;
}

export interface ForgetRuleResult {
  bulletId: string;
  action: "forgotten";
  inverted: boolean;
  antiPatternId?: string;
  target: "repo" | "global";
  dryRun: boolean;
  /** True only when this invocation published a new block or playbook change. */
  changed: boolean;
  /** A preview never writes; this describes the changes it would make. */
  wouldChange?: boolean;
}

export const REVISE_RULE_LIMITS = Object.freeze({ ...FORGET_RULE_LIMITS, maxContentChars: 20_000 });

export interface ReviseRuleOptions {
  expectedContent: string;
  content: string;
  reason: string;
  workspace?: string;
  dryRun?: boolean;
}

export interface ReviseRuleResult {
  bulletId: string;
  action: "revised";
  successorId: string;
  target: "repo" | "global";
  dryRun: boolean;
  changed: boolean;
  wouldChange?: boolean;
}

export class ForgetRuleError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCodeType = ErrorCode.INTERNAL_ERROR,
    readonly persistence: "unchanged" | "unknown" = "unchanged",
  ) {
    super(message);
    this.name = "ForgetRuleError";
  }
}

export const RETIRE_RULE_LIMITS = FORGET_RULE_LIMITS;

export interface RetireRuleOptions {
  reason: string;
  workspace?: string;
  dryRun?: boolean;
}

export interface RetireRuleResult {
  bulletId: string;
  action: "retired";
  target: "repo" | "global";
  dryRun: boolean;
  changed: boolean;
  /** A preview never writes; this describes the change it would make. */
  wouldChange?: boolean;
}

export class RetireRuleError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCodeType = ErrorCode.INTERNAL_ERROR,
    readonly persistence: "unchanged" | "unknown" = "unchanged",
  ) {
    super(message);
    this.name = "RetireRuleError";
  }
}

interface ForgetOwner {
  config: Config;
  savePath: string;
  blockedLogPath: string;
  repoRoot: string | null;
  target: "repo" | "global";
  playbook: Playbook;
  bullet: PlaybookBullet;
  repoBulletIds: Set<string>;
}

function boundedText(value: unknown, max: number): value is string {
  return typeof value === "string" && Boolean(value.trim()) && value.length <= max && !value.includes("\0");
}

function checkOptions(bulletId: string, options: ForgetRuleOptions, operation: "forget" | "retire" = "forget"): void {
  if (!boundedText(bulletId, FORGET_RULE_LIMITS.maxIdChars)) {
    throw new ForgetRuleError("bulletId must be a non-empty string of at most 256 characters", ErrorCode.INVALID_INPUT);
  }
  const allowedKeys = operation === "forget" ? ["reason", "workspace", "invert", "dryRun"] : ["reason", "workspace", "dryRun"];
  if (!options || typeof options !== "object" || Array.isArray(options)
    || Object.keys(options).some(key => !allowedKeys.includes(key))) {
    throw new ForgetRuleError("Invalid " + operation + " options", ErrorCode.INVALID_INPUT);
  }
  if (options.reason === undefined) {
    throw new ForgetRuleError("Reason required for " + operation, ErrorCode.MISSING_REQUIRED);
  }
  if (!boundedText(options.reason, FORGET_RULE_LIMITS.maxReasonChars)) {
    throw new ForgetRuleError("reason must be a non-empty string of at most 4096 characters", ErrorCode.INVALID_INPUT);
  }
  if (options.workspace !== undefined && (!boundedText(options.workspace, FORGET_RULE_LIMITS.maxWorkspaceChars)
    || (/^[a-z][a-z\d+.-]*:/i.test(options.workspace.trim())
      && !(process.platform === "win32" && /^[a-z]:[\\/]/i.test(options.workspace.trim()))))) {
    throw new ForgetRuleError("workspace must name a local directory using at most 4096 characters", ErrorCode.INVALID_INPUT);
  }
  if ((options.invert !== undefined && typeof options.invert !== "boolean")
    || (options.dryRun !== undefined && typeof options.dryRun !== "boolean")) {
    throw new ForgetRuleError(operation === "forget" ? "invert and dryRun must be booleans" : "dryRun must be a boolean", ErrorCode.INVALID_INPUT);
  }
}

function selectUnique(playbook: Playbook, bulletId: string, operation: "forget" | "retire" = "forget"): PlaybookBullet | undefined {
  const matches = playbook.bullets.filter(bullet => bullet.id === bulletId);
  if (matches.length > 1) {
    throw new ForgetRuleError(operation === "forget" ? "Ambiguous bullet ID; resolve duplicate IDs in the selected playbook before forgetting a rule" : "Ambiguous bullet ID; resolve duplicate IDs in the selected playbook before retiring a rule", ErrorCode.INVALID_INPUT);
  }
  return matches[0];
}

async function readOwner(workspace: string, bulletId: string, operation: "forget" | "retire" = "forget"): Promise<ForgetOwner> {
  return withFreshWorkspaceCache(async () => {
    const config = await loadConfig({}, { cwd: workspace });
    const globalPath = await resolvePlaybookStoragePath(config.playbookPath);
    const requestedRepoPath = await resolveRepoPlaybookPath({ cwd: workspace });
    if (requestedRepoPath === null) {
      // Failed Git discovery is not proof that a global shadow owns this rule.
      let unverifiedOwner = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]
        .some(key => process.env[key] !== undefined);
      for (let directory = await fs.realpath(workspace); !unverifiedOwner;) {
        if (await fileExists(path.join(directory, ".git"))) {
          unverifiedOwner = true;
          break;
        }
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
      if (unverifiedOwner) {
        throw new ForgetRuleError("Repository ownership could not be verified; restore Git access and retry", ErrorCode.CONFIG_INVALID);
      }
    }
    const repoPath = requestedRepoPath ? await resolvePlaybookStoragePath(requestedRepoPath) : null;
    // Storage aliases change the lock destination, not the repository owner.
    const repoRoot = requestedRepoPath ? path.dirname(path.dirname(requestedRepoPath)) : null;
    if (repoPath === globalPath) {
      throw new ForgetRuleError("Global and repository playbooks must have distinct owners", ErrorCode.CONFIG_INVALID);
    }
    const read = async (filePath: string) => {
      try { return await loadPlaybook(filePath); }
      catch { throw new ForgetRuleError(operation === "forget" ? "The selected playbook could not be read safely; restore it before forgetting a rule" : "The selected playbook could not be read safely; restore it before retiring a rule", ErrorCode.PLAYBOOK_CORRUPT); }
    };
    const repoBulletIds = new Set<string>();
    if (repoPath && await fileExists(repoPath)) {
      const playbook = await read(repoPath);
      for (const bullet of playbook.bullets) repoBulletIds.add(bullet.id);
      const bullet = selectUnique(playbook, bulletId, operation);
      if (bullet) return {
        config, playbook, bullet, repoBulletIds, savePath: repoPath, target: "repo",
        repoRoot, blockedLogPath: path.join(path.dirname(repoPath), "blocked.log"),
      };
    }
    if (await fileExists(globalPath)) {
      const playbook = await read(globalPath);
      const bullet = selectUnique(playbook, bulletId, operation);
      if (bullet) return {
        config, playbook, bullet, repoBulletIds, savePath: globalPath, target: "global",
        repoRoot,
        blockedLogPath: path.join(resolveGlobalDir(), "blocked.log"),
      };
    }
    throw new ForgetRuleError("Bullet not found in the selected workspace or global playbook", ErrorCode.BULLET_NOT_FOUND);
  });
}

/** Provenance without copied excerpts, feedback, or claims of historical validation. */
function policyRecords(
  bullet: PlaybookBullet, provenance: RuleSourceProvenance, purpose: "forget" | "revise" = "forget",
): RuleValidationRecord[] {
  const base = {
    validatedAt: bullet.createdAt, sourceDiaryId: "", rule: snapshotRuleDefinition(bullet),
    method: "skipped" as const, suggestedState: "draft" as const,
    reason: purpose === "forget" ? "Explicit forget inversion; historical validation was not requested"
      : "Explicit manual revision; historical validation was not requested", evidence: [],
  };
  return [
    ...provenance.workspaces.map(sourceWorkspace => ({ ...base, sourceSession: `${purpose}-command`, sourceWorkspace })),
    ...provenance.sessions.filter(source => !bullet.sourceSessions.includes(source))
      .map(sourceSession => ({ ...base, sourceSession })),
  ];
}

function receiptSources(entries: BlockedEntry[]): RuleSourceProvenance {
  const workspaces = new Set<string>();
  const sessions = new Set<string>();
  for (const entry of entries) {
    const source = entry.sourceProvenance;
    if (source === undefined) continue;
    if (!source || source.version !== 1 || !Array.isArray(source.workspaces) || !Array.isArray(source.sessions)
      || ![...source.workspaces, ...source.sessions].every(value => boundedText(value, FORGET_RULE_LIMITS.maxWorkspaceChars))) {
      throw new ForgetRuleError("The existing forget receipt has invalid source provenance", ErrorCode.VALIDATION_FAILED);
    }
    source.workspaces.forEach(value => workspaces.add(value));
    source.sessions.forEach(value => sessions.add(value));
  }
  return { version: 1, workspaces: [...workspaces], sessions: [...sessions] };
}

function checkPrivacy(redact: (text: string) => string, values: readonly string[]): void {
  if (values.some(value => redact(value) !== value || redact(value.trim()) !== value.trim())) {
    throw new ForgetRuleError("A rule identifier, workspace, or reason is protected by source privacy; use an unprotected exact value", ErrorCode.SANITIZATION_FAILED);
  }
}

async function syncExistingFile(filePath: string): Promise<void> {
  const file = await fs.open(filePath, "r+");
  try { await file.sync(); } finally { await file.close(); }
  await ensureDurableDirectory(path.dirname(filePath));
}

function checkReviseOptions(bulletId: string, options: ReviseRuleOptions): void {
  if (!boundedText(bulletId, REVISE_RULE_LIMITS.maxIdChars)) {
    throw new ForgetRuleError("bulletId must be a non-empty string of at most 256 characters", ErrorCode.INVALID_INPUT);
  }
  if (!options || typeof options !== "object" || Array.isArray(options)
    || Object.keys(options).some(key => !["expectedContent", "content", "reason", "workspace", "dryRun"].includes(key))) {
    throw new ForgetRuleError("Invalid revision options", ErrorCode.INVALID_INPUT);
  }
  for (const key of ["expectedContent", "content", "reason"] as const) {
    if (options[key] === undefined) {
      throw new ForgetRuleError("expectedContent, content and reason are required for revision", ErrorCode.MISSING_REQUIRED);
    }
    const limit = key === "reason" ? REVISE_RULE_LIMITS.maxReasonChars : REVISE_RULE_LIMITS.maxContentChars;
    if (!boundedText(options[key], limit)) {
      throw new ForgetRuleError(`${key} must be a non-empty string of at most ${limit} characters`, ErrorCode.INVALID_INPUT);
    }
  }
  if (options.workspace !== undefined && (!boundedText(options.workspace, REVISE_RULE_LIMITS.maxWorkspaceChars)
    || (/^[a-z][a-z\d+.-]*:/i.test(options.workspace.trim())
      && !(process.platform === "win32" && /^[a-z]:[\\/]/i.test(options.workspace.trim()))))) {
    throw new ForgetRuleError("workspace must name a local directory using at most 4096 characters", ErrorCode.INVALID_INPUT);
  }
  if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
    throw new ForgetRuleError("dryRun must be a boolean", ErrorCode.INVALID_INPUT);
  }
}

function revisionId(owner: ForgetOwner, options: ReviseRuleOptions): string {
  const digest = createHash("sha256").update(JSON.stringify([
    "manual-revision-v1", owner.savePath, owner.target === "repo" ? owner.repoRoot : null,
    feedbackDefinitionHash(owner.bullet), owner.bullet.tags, owner.bullet.confidenceDecayHalfLifeDays ?? null,
    options.content, options.reason,
  ])).digest("hex");
  // Keep every digest bit without presenting one contiguous credential-like token.
  return `b-revise-${digest.slice(0, 32)}-${digest.slice(32)}`;
}

async function revisionBlocks(owner: ForgetOwner): Promise<RuleBlockDecision[]> {
  const repoDir = owner.repoRoot ? path.join(owner.repoRoot, ".cass") : null;
  const decisions = await loadRuleBlockDecisions(repoDir);
  const physicalDir = path.dirname(owner.savePath);
  if (owner.target === "repo" && physicalDir !== repoDir) {
    // A final playbook-file alias can put an earlier forget receipt beside
    // physical storage while the checkout still owns its own block decisions.
    const entries = await Promise.all([
      loadBlockedLog(path.join(physicalDir, "blocked.log")),
      loadBlockedLog(path.join(physicalDir, "toxic.log")),
    ]);
    decisions.push(...entries.flat().map(entry => ({ entry, repo: true })));
  }
  return decisions;
}

async function revisionPrivacy(owner: ForgetOwner, workspace: string, successorId: string, proposed?: PlaybookBullet) {
  const probe = structuredClone(owner.bullet);
  probe.sourceSessions = [...new Set([...probe.sourceSessions, "revise-command"])];
  const successors = owner.playbook.bullets.filter(bullet => bullet.id === successorId).map(bullet => structuredClone(bullet));
  if (proposed && successors.length === 0) successors.push(structuredClone(proposed));
  const rules = [probe, ...successors];
  const policyWorkspaces = new Map<string, string>();
  const redact = await createRuleRedactor(rules, owner.config, { workspace, repoRoot: owner.repoRoot, policyWorkspaces });
  const sources = await snapshotRuleSourceProvenance(rules, owner.config);
  sources.workspaces = [...new Set([
    ...sources.workspaces, ...sources.workspaces.map(normalizeWorkspacePath), workspace,
    ...(owner.repoRoot ? [owner.repoRoot] : []), ...policyWorkspaces.values(),
  ])];
  return { redact, sources };
}

function sourceIdentity(sources: RuleSourceProvenance): string {
  return JSON.stringify([[...sources.workspaces].sort(), [...sources.sessions].sort()]);
}

/** Retain old evidence and publish one unproven manual successor in the same atomic write. */
export async function reviseRule(bulletId: string, options: ReviseRuleOptions): Promise<ReviseRuleResult> {
  checkReviseOptions(bulletId, options);
  let publicationAttempted = false;
  return withoutRawDiagnostics(async () => {
    try {
      const rawWorkspace = options.workspace ?? process.cwd();
      const workspace = normalizeWorkspacePath(rawWorkspace);
      if (!(await fs.stat(workspace)).isDirectory()) {
        throw new ForgetRuleError("workspace must name an existing local directory", ErrorCode.INVALID_INPUT);
      }
      const initial = await readOwner(workspace, bulletId);
      if (initial.bullet.content !== options.expectedContent) {
        throw new ForgetRuleError("The stored instruction does not match expectedContent; retrieve it again before revising", ErrorCode.VALIDATION_FAILED);
      }
      const definition = feedbackDefinitionHash(initial.bullet);
      const successorId = revisionId(initial, options);
      const selectors = [bulletId, successorId, rawWorkspace, path.resolve(expandPath(rawWorkspace.trim())), workspace, options.reason];
      const privacyInputs = [...selectors, options.expectedContent, options.content,
        initial.bullet.category, ...initial.bullet.tags,
        ...(initial.bullet.scopeKey !== undefined ? [initial.bullet.scopeKey] : []),
        ...(initial.bullet.workspace !== undefined ? [initial.bullet.workspace] : []),
      ];
      const initialPrivacy = await revisionPrivacy(initial, workspace, successorId);
      checkPrivacy(initialPrivacy.redact, selectors);
      const sanitizeContent = (redact: (text: string) => string) => redact(redact(options.content).trim());
      const checkOwner = (owner: ForgetOwner) => {
        if (normalizeWorkspacePath(rawWorkspace) !== workspace || owner.savePath !== initial.savePath
          || owner.target !== initial.target || owner.repoRoot !== initial.repoRoot
          || owner.blockedLogPath !== initial.blockedLogPath || feedbackDefinitionHash(owner.bullet) !== definition
          || revisionId(owner, options) !== successorId) {
          throw new ForgetRuleError("The selected instruction or its owner changed; retrieve it again before revising", ErrorCode.VALIDATION_FAILED);
        }
        if (owner.target === "global" && owner.repoBulletIds.has(successorId)) {
          throw new ForgetRuleError("The successor identifier is shadowed in the selected repository; resolve its ownership before revising", ErrorCode.VALIDATION_FAILED);
        }
      };
      const checkPolicies = (privacy: Awaited<ReturnType<typeof revisionPrivacy>>) => {
        checkPrivacy(privacy.redact, selectors);
        if (sourceIdentity(privacy.sources) !== sourceIdentity(initialPrivacy.sources)
          || privacyInputs.some(value => privacy.redact(value) !== initialPrivacy.redact(value)
            || privacy.redact(initialPrivacy.redact(value).trim()) !== initialPrivacy.redact(initialPrivacy.redact(value).trim()))) {
          throw new ForgetRuleError("Source privacy or its owners changed while preparing this revision; retry before saving", ErrorCode.SANITIZATION_FAILED);
        }
      };

      const execute = async (): Promise<ReviseRuleResult> => {
        const owner = options.dryRun ? initial : await readOwner(workspace, bulletId);
        checkOwner(owner);
        const { bullet, playbook } = owner;
        const originalState = JSON.stringify(playbook);
        const matches = playbook.bullets.filter(candidate => candidate.id === successorId);
        const retired = (rule: PlaybookBullet) => rule.deprecated || rule.state === "retired" || rule.maturity === "deprecated";
        let successor = matches.length === 1 ? matches[0] : undefined;
        const completed = bullet.deprecated && bullet.state === "retired" && bullet.maturity === "deprecated"
          && bullet.replacedBy === successorId && bullet.deprecationReason === options.reason;
        if (matches.length > 1 || (matches.length && !completed) || (retired(bullet) && !completed)
          || (!completed && bullet.replacedBy !== undefined)) {
          throw new ForgetRuleError("This rule has an existing retirement, replacement or conflicting successor; review it before revising", ErrorCode.VALIDATION_FAILED);
        }
        if (completed) {
          const receipts = successor?.validationHistory?.filter(record => record.sourceSession === "revise-command"
            && record.replacedRules?.some(source => source.id === bulletId)) ?? [];
          const receipt = receipts.length === 1 ? receipts[0] : undefined;
          if (!successor || retired(successor) || successor.source !== "manual" || !successor.sourceSessions.includes("revise-command")
            || successor.category !== bullet.category || JSON.stringify(successor.tags) !== JSON.stringify(bullet.tags)
            || successor.scope !== bullet.scope || successor.scopeKey !== bullet.scopeKey || successor.workspace !== bullet.workspace
            || !sameRuleInterpretation(successor, bullet)
            || successor.confidenceDecayHalfLifeDays !== bullet.confidenceDecayHalfLifeDays
            || !receipt || receipt.method !== "skipped" || receipt.suggestedState !== "draft"
            || receipt.reason !== options.reason || receipt.evidence.length !== 0 || receipt.verdict !== undefined
            || receipt.confidence !== undefined || receipt.validatedAt !== successor.createdAt
            || JSON.stringify(receipt.rule) !== JSON.stringify(snapshotRuleDefinition(successor))
            || JSON.stringify(receipt.replacedRules) !== JSON.stringify([{ id: bulletId, rule: snapshotRuleDefinition(bullet) }])) {
            throw new ForgetRuleError("The recorded successor is missing, retired or changed; review the existing revision instead of replaying it", ErrorCode.VALIDATION_FAILED);
          }
        }

        const privacy = await revisionPrivacy(owner, workspace, successorId);
        checkPolicies(privacy);
        const content = sanitizeContent(privacy.redact);
        if (!boundedText(content, REVISE_RULE_LIMITS.maxContentChars) || content === bullet.content) {
          throw new ForgetRuleError("Replacement content must remain non-empty, bounded and different from the original instruction after privacy filtering", ErrorCode.VALIDATION_FAILED);
        }
        if (completed && successor?.content !== content) {
          throw new ForgetRuleError("The recorded successor no longer matches the privacy-filtered request; review it before replaying this revision", ErrorCode.VALIDATION_FAILED);
        }
        const decisions = await revisionBlocks(owner);
        const blocked = createRuleBlockFilter(decisions);
        const candidate = { ...snapshotRuleDefinition(bullet), id: successorId, content };
        if (decisions.some(decision => decision.repo === (owner.target === "repo") && decision.entry.id === bulletId)
          || blocked(bullet, owner.target === "repo")
          || blocked({ ...candidate, content: options.content }, owner.target === "repo")
          || blocked(candidate, owner.target === "repo") || (successor && blocked(successor, owner.target === "repo"))) {
          throw new ForgetRuleError("The original or replacement instruction is blocked by an explicit forget decision", ErrorCode.VALIDATION_FAILED);
        }
        if (!completed) {
          const scopeOf = (rule: PlaybookBullet | typeof candidate) => rule.scope === "workspace" && owner.target === "repo"
            ? { ...rule, workspace: rule.workspace?.trim() || owner.repoRoot! } : rule;
          if (playbook.bullets.some(existing => existing !== bullet && sameRuleInterpretation(existing, candidate)
            && sameRuleScope(scopeOf(existing), scopeOf(candidate))
            && (existing.content === content || existing.content === options.content.trim()))) {
            throw new ForgetRuleError("A matching instruction already exists; review it instead of creating or reviving another successor", ErrorCode.VALIDATION_FAILED);
          }
          const validation = await validateRule(content, bullet.category, playbook, { skipSimilarity: true });
          if (!validation.valid) throw new ForgetRuleError("Replacement content failed rule validation", ErrorCode.VALIDATION_FAILED);
          successor = addBullet(playbook, { ...snapshotRuleDefinition(bullet), id: successorId, content,
            category: bullet.category, tags: [...bullet.tags], source: "manual",
          }, "revise-command", owner.config.scoring.decayHalfLifeDays, "manual");
          successor.confidenceDecayHalfLifeDays = bullet.confidenceDecayHalfLifeDays;
          successor.validationHistory = [{
            validatedAt: successor.createdAt, sourceSession: "revise-command", sourceDiaryId: "", sourceWorkspace: workspace,
            rule: snapshotRuleDefinition(successor), replacedRules: [{ id: bulletId, rule: snapshotRuleDefinition(bullet) }],
            method: "skipped", suggestedState: "draft", reason: options.reason, evidence: [],
          }, ...policyRecords(successor, privacy.sources, "revise")];
          deprecateBullet(playbook, bulletId, options.reason, successorId);
        }

        if (!options.dryRun) await assertPlaybookWriteAllowed(owner.savePath, playbook);
        const latest = await readOwner(workspace, bulletId);
        checkOwner(latest);
        if (JSON.stringify(latest.playbook) !== originalState) {
          throw new ForgetRuleError("The owning playbook changed before publication; retrieve the current instruction and retry", ErrorCode.VALIDATION_FAILED);
        }
        checkPolicies(await revisionPrivacy(latest, workspace, successorId, successor));
        if (ruleBlockDecisionKey(decisions) !== ruleBlockDecisionKey(await revisionBlocks(latest))) {
          throw new ForgetRuleError("Forget decisions changed while preparing this revision; retry before saving", ErrorCode.VALIDATION_FAILED);
        }
        if (normalizeWorkspacePath(rawWorkspace) !== workspace) {
          throw new ForgetRuleError("The workspace selector changed its physical owner; retry after reviewing the directory", ErrorCode.VALIDATION_FAILED);
        }
        if (options.dryRun) return {
          bulletId, action: "revised", successorId, target: owner.target, dryRun: true, changed: false, wouldChange: !completed,
        };
        publicationAttempted = true;
        if (completed) await syncExistingFile(owner.savePath);
        else await savePlaybook(playbook, owner.savePath);
        return { bulletId, action: "revised", successorId, target: owner.target, dryRun: false, changed: !completed };
      };
      return options.dryRun ? await execute() : await withLock(initial.savePath, execute);
    } catch (error) {
      if (error instanceof ForgetRuleError && !publicationAttempted) throw error;
      if (error instanceof PendingReflectionCommitError) {
        throw new ForgetRuleError(
          "A pending reflection commit requires recovery. Run cm reflect with the original global playbook, then retry the same revision.",
          ErrorCode.VALIDATION_FAILED, publicationAttempted ? "unknown" : "unchanged",
        );
      }
      throw new ForgetRuleError(publicationAttempted
        ? "Revision could not confirm durable completion; retry the same rule, expectedContent, content, reason and workspace to confirm its successor"
        : "Revision could not verify storage or source privacy; no revision was published",
      error instanceof ForgetRuleError ? error.code : ErrorCode.INTERNAL_ERROR, publicationAttempted ? "unknown" : "unchanged");
    }
  });
}

/**
 * Withdraw advice without judging it harmful or preventing a new scoped lesson.
 * Existing retirements, their evidence, replacement links and forget receipts
 * remain intact. Replays never replace the original retirement reason or date.
 */
export async function retireRule(bulletId: string, options: RetireRuleOptions): Promise<RetireRuleResult> {
  let publicationAttempted = false;
  return withoutRawDiagnostics(async () => {
    try {
      checkOptions(bulletId, options, "retire");
      const rawWorkspace = options.workspace ?? process.cwd();
      const workspace = normalizeWorkspacePath(rawWorkspace);
      try {
        if (!(await fs.stat(workspace)).isDirectory()) throw new Error("not a directory");
      } catch {
        throw new RetireRuleError("workspace must name an existing local directory", ErrorCode.INVALID_INPUT);
      }
      const selectors = [bulletId, rawWorkspace, path.resolve(expandPath(rawWorkspace.trim())), workspace, options.reason];
      const initial = await readOwner(workspace, bulletId, "retire");
      const originalDefinition = feedbackDefinitionHash(initial.bullet);
      const sameSelection = (owner: ForgetOwner) => owner.savePath === initial.savePath
        && owner.target === initial.target && owner.repoRoot === initial.repoRoot
        && feedbackDefinitionHash(owner.bullet) === originalDefinition;
      const checkWorkspaceIdentity = () => {
        if (normalizeWorkspacePath(rawWorkspace) !== workspace) {
          throw new RetireRuleError("The workspace selector changed its physical owner; retry after reviewing the current directory", ErrorCode.VALIDATION_FAILED);
        }
      };
      const checkSourcePrivacy = async (owner: ForgetOwner) => {
        const redact = await createRuleRedactor([owner.bullet], owner.config, { workspace, repoRoot: owner.repoRoot });
        checkPrivacy(redact, selectors);
      };
      await checkSourcePrivacy(initial);

      const execute = async (): Promise<RetireRuleResult> => {
        checkWorkspaceIdentity();
        const owner = options.dryRun ? initial : await readOwner(workspace, bulletId, "retire");
        if (!sameSelection(owner)) {
          throw new RetireRuleError("The selected rule or its owner changed; retry after reviewing the current workspace", ErrorCode.VALIDATION_FAILED);
        }
        await checkSourcePrivacy(owner);
        const { bullet, playbook } = owner;
        const originalState = JSON.stringify(playbook);
        const changed = !(bullet.deprecated || bullet.state === "retired" || bullet.maturity === "deprecated");
        if (options.dryRun) return {
          bulletId, action: "retired", target: owner.target, dryRun: true, changed: false, wouldChange: changed,
        };
        if (changed) deprecateBullet(playbook, bulletId, options.reason, bullet.replacedBy);
        await assertPlaybookWriteAllowed(owner.savePath, playbook);

        // A queued operation must still select the same instruction and owner.
        // Recheck source policy after lock acquisition and before publication.
        checkWorkspaceIdentity();
        const latest = await readOwner(workspace, bulletId, "retire");
        if (!sameSelection(latest) || JSON.stringify(latest.playbook) !== originalState) {
          throw new RetireRuleError("The selected rule or its owner changed before publication; retry after reviewing it", ErrorCode.VALIDATION_FAILED);
        }
        await checkSourcePrivacy(latest);
        checkWorkspaceIdentity();
        publicationAttempted = true;
        if (changed) await savePlaybook(playbook, owner.savePath);
        // A retry after a failed directory flush confirms durable completion
        // without rewriting the rule, its evidence or its original timestamps.
        else await syncExistingFile(owner.savePath);
        return { bulletId, action: "retired", target: owner.target, dryRun: false, changed };
      };
      return options.dryRun ? await execute() : await withLock(initial.savePath, execute);
    } catch (error) {
      if (error instanceof RetireRuleError && !publicationAttempted) throw error;
      if (error instanceof ForgetRuleError && !publicationAttempted) {
        throw new RetireRuleError(error.message, error.code, error.persistence);
      }
      if (error instanceof PendingReflectionCommitError) {
        throw new RetireRuleError(
          "A pending reflection commit requires recovery. Run cm reflect with the original global playbook, then retry the same retirement request.",
          ErrorCode.VALIDATION_FAILED,
          publicationAttempted ? "unknown" : "unchanged",
        );
      }
      throw new RetireRuleError(
        publicationAttempted
          ? "Retirement could not confirm durable completion; retry the same rule, reason, and workspace to finish safely"
          : "Retirement could not verify storage or source privacy; no retirement was published",
        error instanceof RetireRuleError || error instanceof ForgetRuleError ? error.code : ErrorCode.INTERNAL_ERROR,
        publicationAttempted ? "unknown" : "unchanged",
      );
    }
  });
}

/**
 * Retire one exact owner-selected rule and durably block its relearning.
 * The existing block receipt reserves one inversion ID before playbook publication,
 * so retrying an interrupted request completes the same warning without new votes.
 */
export async function forgetRule(bulletId: string, options: ForgetRuleOptions): Promise<ForgetRuleResult> {
  checkOptions(bulletId, options);
  let publicationAttempted = false;
  return withoutRawDiagnostics(async () => {
    try {
      const rawWorkspace = options.workspace ?? process.cwd();
      const workspace = normalizeWorkspacePath(rawWorkspace);
      if (!(await fs.stat(workspace)).isDirectory()) {
        throw new ForgetRuleError("workspace must name an existing local directory", ErrorCode.INVALID_INPUT);
      }
      const selectors = [bulletId, rawWorkspace, path.resolve(expandPath(rawWorkspace.trim())), workspace, options.reason];
      const initial = await readOwner(workspace, bulletId);
      const originalDefinition = feedbackDefinitionHash(initial.bullet);
      const initialRedact = await createRuleRedactor([initial.bullet], initial.config, { workspace, repoRoot: initial.repoRoot });
      checkPrivacy(initialRedact, selectors);

      const checkWorkspaceIdentity = () => {
        if (normalizeWorkspacePath(rawWorkspace) !== workspace) {
          throw new ForgetRuleError("The workspace selector changed its physical owner; retry after reviewing the current directory", ErrorCode.VALIDATION_FAILED);
        }
      };

      const execute = async (): Promise<ForgetRuleResult> => {
        checkWorkspaceIdentity();
        const owner = options.dryRun ? initial : await readOwner(workspace, bulletId);
        if (owner.savePath !== initial.savePath || owner.target !== initial.target
          || owner.blockedLogPath !== initial.blockedLogPath || feedbackDefinitionHash(owner.bullet) !== originalDefinition) {
          throw new ForgetRuleError("The selected rule or its owner changed; retry after reviewing the current workspace", ErrorCode.VALIDATION_FAILED);
        }
        const { bullet, playbook } = owner;
        const originalState = JSON.stringify(playbook);
        const inverseContent = forgottenAntiPatternContent(bullet.content, options.reason);
        const linked = bullet.replacedBy ? playbook.bullets.filter(candidate => candidate.id === bullet.replacedBy) : [];
        const previous = linked.length === 1 && linked[0].type === "anti-pattern"
          && linked[0].isNegative && linked[0].tags.includes("inverted")
          && linked[0].content === inverseContent ? linked[0] : undefined;
        const repairLegacy = previous?.kind === "workflow_rule"
          && previous.sourceSessions.length === 1 && previous.sourceSessions[0] === "forget-command";
        if (options.invert && bullet.replacedBy && !previous) {
          throw new ForgetRuleError("The rule already has a different replacement; retry cannot change its inversion", ErrorCode.VALIDATION_FAILED);
        }
        if (previous && !repairLegacy && (previous.scope !== bullet.scope
          || previous.scopeKey !== bullet.scopeKey || previous.workspace !== bullet.workspace)) {
          throw new ForgetRuleError("The existing inversion has a different scope; review it before retrying", ErrorCode.VALIDATION_FAILED);
        }
        const entries = (await loadBlockedLog(owner.blockedLogPath))
          .filter(entry => entry.id === bullet.id && entry.reason === options.reason);
        if (entries.some(entry => entry.content !== bullet.content)) {
          throw new ForgetRuleError("The existing forget receipt belongs to an earlier instruction; review the changed rule and use a new reason for a new decision", ErrorCode.VALIDATION_FAILED);
        }
        const priorIds = new Set<string>();
        for (const entry of entries) {
          if (entry.replacementId === undefined) continue;
          if (!boundedText(entry.replacementId, FORGET_RULE_LIMITS.maxIdChars) || entry.replacementId !== entry.replacementId.trim()) {
            throw new ForgetRuleError("The existing inversion receipt has an invalid identifier", ErrorCode.VALIDATION_FAILED);
          }
          priorIds.add(entry.replacementId);
        }
        if (priorIds.size > 1 || (previous && priorIds.size && !priorIds.has(previous.id))) {
          throw new ForgetRuleError("Conflicting inversion receipts; review the existing forget decision", ErrorCode.VALIDATION_FAILED);
        }
        const reservedId = [...priorIds][0];
        if (reservedId && !previous && !options.invert) {
          throw new ForgetRuleError("An unfinished inversion exists; retry with invert enabled to complete its reserved warning", ErrorCode.VALIDATION_FAILED);
        }
        const replacementId = previous?.id ?? reservedId ?? (options.invert ? generateBulletId() : undefined);
        if (!previous && replacementId && playbook.bullets.some(candidate => candidate.id === replacementId)) {
          throw new ForgetRuleError("The reserved inversion identifier belongs to another rule", ErrorCode.VALIDATION_FAILED);
        }
        const oldSources = receiptSources(entries);
        const probe = { ...bullet, sourceSessions: [...new Set([...bullet.sourceSessions, ...oldSources.sessions])],
          validationHistory: [...(bullet.validationHistory ?? []), ...policyRecords(bullet, oldSources)] };
        const policyWorkspaces = new Map<string, string>();
        const privacyRules = previous ? [probe, structuredClone(previous)] : [probe];
        let redact = await createRuleRedactor(privacyRules, owner.config, { workspace, repoRoot: owner.repoRoot, policyWorkspaces });
        checkPrivacy(redact, [...selectors, ...(replacementId ? [replacementId] : [])]);
        const sourceProvenance = await snapshotRuleSourceProvenance(privacyRules, owner.config);
        sourceProvenance.workspaces = [...new Set([
          ...sourceProvenance.workspaces, workspace, ...(owner.repoRoot ? [owner.repoRoot] : []), ...policyWorkspaces.values(),
        ])];

        let antiPattern = previous;
        let changed = false;
        if (options.invert && !antiPattern) {
          antiPattern = addBullet(playbook, {
            id: replacementId, content: inverseContent, category: bullet.category,
            kind: "anti_pattern", type: "anti-pattern", isNegative: true,
            tags: [...new Set([...bullet.tags, "inverted"])],
          }, "forget-command", bullet.confidenceDecayHalfLifeDays);
          changed = true;
        }
        if (antiPattern && (changed || repairLegacy)) {
          antiPattern.kind = "anti_pattern";
          antiPattern.scope = bullet.scope;
          antiPattern.scopeKey = bullet.scopeKey;
          antiPattern.workspace = bullet.workspace;
          antiPattern.source = bullet.source;
          antiPattern.searchPointer = bullet.searchPointer;
          antiPattern.confidenceDecayHalfLifeDays = bullet.confidenceDecayHalfLifeDays;
          antiPattern.sourceSessions = [...bullet.sourceSessions];
          antiPattern.sourceAgents = [...bullet.sourceAgents];
          appendValidationHistory(antiPattern, policyRecords(antiPattern, sourceProvenance));
          changed = true;
        }
        const replacement = antiPattern?.id ?? bullet.replacedBy;
        if (!bullet.deprecated || bullet.state !== "retired" || bullet.maturity !== "deprecated"
          || bullet.deprecationReason !== options.reason || bullet.replacedBy !== replacement) {
          deprecateBullet(playbook, bulletId, options.reason, replacement);
          changed = true;
        }
        const blockChanged = entries.length === 0 || (replacementId !== undefined && priorIds.size === 0);
        if (options.dryRun) return {
          bulletId, action: "forgotten", inverted: Boolean(antiPattern),
          ...(previous || reservedId ? { antiPatternId: replacementId } : {}),
          target: owner.target, dryRun: true, changed: false, wouldChange: changed || blockChanged,
        };
        await assertPlaybookWriteAllowed(owner.savePath, playbook);

        // Config, worktree ownership, and source policies may change while waiting
        // for the writer lock. Re-resolve them before publishing the first receipt.
        checkWorkspaceIdentity();
        const latest = await readOwner(workspace, bulletId);
        if (latest.savePath !== owner.savePath || latest.blockedLogPath !== owner.blockedLogPath
          || feedbackDefinitionHash(latest.bullet) !== originalDefinition
          || JSON.stringify(latest.playbook) !== originalState) {
          throw new ForgetRuleError("The selected rule or its owner changed before publication; retry after reviewing it", ErrorCode.VALIDATION_FAILED);
        }
        const finalPolicies = new Map<string, string>();
        redact = await createRuleRedactor(privacyRules, latest.config, { workspace, repoRoot: latest.repoRoot, policyWorkspaces: finalPolicies });
        checkPrivacy(redact, [...selectors, ...(replacementId ? [replacementId] : [])]);
        const finalProvenance = await snapshotRuleSourceProvenance(privacyRules, latest.config);
        finalProvenance.workspaces = [...new Set([
          ...finalProvenance.workspaces, workspace, ...(latest.repoRoot ? [latest.repoRoot] : []), ...finalPolicies.values(),
        ])];
        const sourceIdentity = (sources: RuleSourceProvenance) => JSON.stringify([
          [...sources.workspaces].sort(), [...sources.sessions].sort(),
        ]);
        if (sourceIdentity(finalProvenance) !== sourceIdentity(sourceProvenance)) {
          throw new ForgetRuleError("The rule's source policy owners changed; retry after reviewing its current provenance", ErrorCode.VALIDATION_FAILED);
        }
        checkWorkspaceIdentity();
        publicationAttempted = true;
        const receipt = await reserveForgetBlock({
          id: bullet.id, content: bullet.content, reason: options.reason, forgottenAt: now(), replacementId,
          sourceProvenance, interpretation: { kind: bullet.kind, type: bullet.type, isNegative: bullet.isNegative },
        }, owner.blockedLogPath);
        if (receipt.replacementId !== replacementId) {
          throw new ForgetRuleError("The inversion reservation changed; retry the same request to finish it", ErrorCode.VALIDATION_FAILED, "unknown");
        }
        // An earlier rename may be visible despite a failed flush. Confirm the
        // existing receipt and no-op playbook on retry without changing their bytes.
        await syncExistingFile(owner.blockedLogPath);
        if (changed) await savePlaybook(playbook, owner.savePath);
        else await syncExistingFile(owner.savePath);
        return {
          bulletId, action: "forgotten", inverted: Boolean(antiPattern), antiPatternId: antiPattern?.id,
          target: owner.target, dryRun: false, changed: changed || blockChanged,
        };
      };
      return options.dryRun ? await execute() : await withLock(initial.savePath, execute);
    } catch (error) {
      if (error instanceof ForgetRuleError && !publicationAttempted) throw error;
      if (error instanceof PendingReflectionCommitError) {
        throw new ForgetRuleError(
          "A pending reflection commit requires recovery. Run cm reflect with the original global playbook, then retry the same forget request.",
          ErrorCode.VALIDATION_FAILED,
          publicationAttempted ? "unknown" : "unchanged",
        );
      }
      throw new ForgetRuleError(
        publicationAttempted
          ? "Forgetting could not confirm durable completion; retry the same rule, reason, workspace, and invert setting to finish safely"
          : "Forgetting could not verify storage or source privacy; no forget decision was published",
        error instanceof ForgetRuleError ? error.code : ErrorCode.INTERNAL_ERROR,
        publicationAttempted ? "unknown" : "unchanged",
      );
    }
  });
}

export async function forgetCommand(
  bulletId: string,
  flags: { reason?: string; invert?: boolean; workspace?: string; dryRun?: boolean; json?: boolean },
): Promise<void> {
  const startedAtMs = Date.now();
  const command = "forget";
  try {
    const result = await forgetRule(bulletId, {
      reason: flags.reason!, invert: flags.invert, workspace: flags.workspace, dryRun: flags.dryRun,
    });
    if (flags.json) printJsonResult(command, result, { startedAtMs });
    else {
      console.log(chalk.green(`${icon("success")} ${result.dryRun ? "Would forget" : "Forgot"} bullet ${result.bulletId}`));
      if (result.inverted) {
        console.log(chalk.blue(result.dryRun
          ? `  Would retain or create an anti-pattern${result.antiPatternId ? `: ${result.antiPatternId}` : ""}`
          : `  Inverted to anti-pattern: ${result.antiPatternId}`));
      }
    }
  } catch (error) {
    const failure = error instanceof ForgetRuleError ? error
      : new ForgetRuleError("Forgetting could not complete safely", ErrorCode.INTERNAL_ERROR, "unknown");
    reportError(failure.message, {
      code: failure.code, details: { persistence: failure.persistence }, json: flags.json, command, startedAtMs,
    });
  }
}

export async function reviseCommand(
  bulletId: string,
  content: string,
  flags: { expectedContent?: string; reason?: string; workspace?: string; dryRun?: boolean; json?: boolean },
): Promise<void> {
  const startedAtMs = Date.now();
  const command = "revise";
  try {
    const result = await reviseRule(bulletId, {
      expectedContent: flags.expectedContent!, content, reason: flags.reason!, workspace: flags.workspace, dryRun: flags.dryRun,
    });
    if (flags.json) printJsonResult(command, result, { startedAtMs });
    else console.log(chalk.green(`${icon("success")} ${result.dryRun ? "Would revise" : "Revised"} bullet ${result.bulletId}; successor: ${result.successorId}`));
  } catch (error) {
    const failure = error instanceof ForgetRuleError ? error
      : new ForgetRuleError("Revision could not complete safely", ErrorCode.INTERNAL_ERROR, "unknown");
    reportError(failure.message, {
      code: failure.code, details: { persistence: failure.persistence }, json: flags.json, command, startedAtMs,
    });
  }
}
