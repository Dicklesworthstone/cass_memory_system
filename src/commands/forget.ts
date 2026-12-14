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
  reserveForgetBlock,
  deprecateBullet,
  feedbackDefinitionHash,
  forgottenAntiPatternContent,
  loadBlockedLog,
  loadPlaybook,
  resolveRepoPlaybookPath,
  savePlaybook,
  snapshotRuleDefinition,
  type BlockedEntry,
} from "../playbook.js";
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
import { normalizeWorkspacePath, withFreshWorkspaceCache } from "../workspace.js";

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
    if (repoPath && await fileExists(repoPath)) {
      const playbook = await read(repoPath);
      const bullet = selectUnique(playbook, bulletId, operation);
      if (bullet) return {
        config, playbook, bullet, savePath: repoPath, target: "repo",
        repoRoot, blockedLogPath: path.join(path.dirname(repoPath), "blocked.log"),
      };
    }
    if (await fileExists(globalPath)) {
      const playbook = await read(globalPath);
      const bullet = selectUnique(playbook, bulletId, operation);
      if (bullet) return {
        config, playbook, bullet, savePath: globalPath, target: "global",
        repoRoot,
        blockedLogPath: path.join(resolveGlobalDir(), "blocked.log"),
      };
    }
    throw new ForgetRuleError("Bullet not found in the selected workspace or global playbook", ErrorCode.BULLET_NOT_FOUND);
  });
}

/** Provenance without copied excerpts, feedback, or claims of historical validation. */
function policyRecords(bullet: PlaybookBullet, provenance: RuleSourceProvenance): RuleValidationRecord[] {
  const base = {
    validatedAt: bullet.createdAt, sourceDiaryId: "", rule: snapshotRuleDefinition(bullet),
    method: "skipped" as const, suggestedState: "draft" as const,
    reason: "Explicit forget inversion; historical validation was not requested", evidence: [],
  };
  return [
    ...provenance.workspaces.map(sourceWorkspace => ({ ...base, sourceSession: "forget-command", sourceWorkspace })),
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
