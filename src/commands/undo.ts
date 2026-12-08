/**
 * undo command - Revert bad curation decisions
 *
 * Supports:
 * - Un-deprecate a bullet that was accidentally forgotten/deprecated
 * - Undo the most recent feedback event on a bullet
 * - Remove a bullet entirely (hard delete)
 */

import path from "node:path";
import fs from "node:fs/promises";
import chalk from "chalk";
import { loadConfig, resolvePlaybookStoragePath } from "../config.js";
import { assertFeedbackRequestOwner, feedbackRequestOwners, feedbackRequestPath, loadFeedbackRequest } from "../feedback-requests.js";
import { withLock } from "../lock.js";
import { withOutcomeFeedbackTarget, type OutcomeFeedbackTarget } from "../outcome.js";
import { icon } from "../output.js";
import {
  type BlockedEntry, deprecateBullet, feedbackDefinitionHash, feedbackRequestKey, findFeedbackInversion, forgottenAntiPatternContent, loadBlockedLog,
  loadPlaybook, reconcileFeedbackInversions, removeFromBlockedLog, resolveRepoPlaybookPath, retractFeedbackEvent, savePlaybook, wasFeedbackSubmissionRetracted,
} from "../playbook.js";
import { assertPlaybookWriteAllowed } from "../reflection-commit.js";
import { createRuleRedactor, redactPlaybookForDisplay } from "../rule-privacy.js";
import { updateFeedbackMaturity } from "../scoring.js";
import { type Config, ErrorCode, type ErrorCodeType, type FeedbackEvent, type PlaybookBullet } from "../types.js";
import {
  confirmDangerousAction,
  ensureDurableDirectory,
  expandPath,
  fileExists,
  getCliName,
  now,
  printJsonResult,
  reportError,
  resolveGlobalDir,
  shellEscapeForUserCommand,
  truncate,
  validateNonEmptyString,
} from "../utils.js";
import { normalizeWorkspacePath } from "../workspace.js";

export interface UndoFlags {
  feedback?: boolean;
  requestId?: string;
  outcomeId?: string;
  workspace?: string;
  hard?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

interface UndoResult {
  bulletId: string;
  action: "un-deprecate" | "undo-feedback" | "hard-delete";
  path?: string;
  preview?: string;
  before: {
    deprecated?: boolean;
    deprecatedAt?: string;
    deprecationReason?: string;
    state?: string;
    maturity?: string;
    helpfulCount?: number;
    harmfulCount?: number;
    lastFeedback?: FeedbackEvent | null;
  };
  after: {
    deprecated?: boolean;
    state?: string;
    maturity?: string;
    helpfulCount?: number;
    harmfulCount?: number;
    feedbackEventsCount?: number;
    deleted?: boolean;
    withdrawnInverseId?: string;
  };
  message: string;
}

interface UndoPlan {
  dryRun: true;
  action: UndoResult["action"];
  bulletId: string;
  path: string;
  location: "global" | "repo";
  preview: string;
  category: string;
  before: UndoResult["before"];
  wouldChange: string;
  applyCommand: string;
}

type UndoOutcome =
  | { kind: "changed"; result: UndoResult; displayed: PlaybookBullet }
  | { kind: "preview"; plan: UndoPlan }
  | { kind: "already-retracted"; bulletId: string };

class UndoError extends Error {
  constructor(message: string, readonly code: ErrorCodeType = ErrorCode.INVALID_INPUT,
    readonly hint?: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

export interface FeedbackRetractionOptions {
  requestId?: string;
  outcomeId?: string;
  workspace?: string;
  dryRun?: boolean;
}

/** Retract one durable observation without exposing generic rule restoration or deletion. */
export async function retractFeedbackSubmission(bulletId: string, options: FeedbackRetractionOptions) {
  if ((options.requestId === undefined) === (options.outcomeId === undefined)) {
    throw new UndoError("Specify exactly one of requestId or outcomeId to retract a feedback submission");
  }
  if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
    throw new UndoError("dryRun must be a boolean");
  }
  const outcome = await performUndo(bulletId, {
    feedback: true, requestId: options.requestId, outcomeId: options.outcomeId,
    workspace: options.workspace, dryRun: options.dryRun,
  });
  if (outcome.kind === "already-retracted") {
    return { bulletId, action: "undo-feedback" as const, effect: false, alreadyRetracted: true };
  }
  if (outcome.kind === "preview") {
    return { bulletId, action: "undo-feedback" as const, effect: false, alreadyRetracted: false,
      plan: outcome.plan };
  }
  return { ...outcome.result, effect: true, alreadyRetracted: false };
}

interface BulletLocation {
  path: string;
  location: "global" | "repo";
  definitionHash?: string;
  originalOwner?: boolean;
}

/**
 * Un-deprecate a bullet - restore it to active state
 */
function undeprecateBullet(bullet: PlaybookBullet, displayed: PlaybookBullet): UndoResult["before"] {
  const before = {
    deprecated: bullet.deprecated,
    deprecatedAt: bullet.deprecatedAt,
    deprecationReason: displayed.deprecationReason,
    state: bullet.state,
    maturity: bullet.maturity,
  };

  // Restore to active state
  bullet.deprecated = false;
  bullet.deprecatedAt = undefined;
  bullet.deprecationReason = undefined;
  bullet.state = "active";
  // Restore to candidate if it was deprecated, otherwise keep current
  if (bullet.maturity === "deprecated") {
    bullet.maturity = "candidate";
  }
  bullet.updatedAt = now();

  return before;
}

const UNDONE_INVERSION_REASON = "Original rule restored by undo of forget inversion";

function planDeprecationUndo(source: PlaybookBullet, bullets: PlaybookBullet[], entries: BlockedEntry[]): {
  decisions: BlockedEntry[];
  inverse: PlaybookBullet | undefined;
  alreadyRestored: boolean;
  feedbackInverse?: boolean;
} {
  const related = entries.filter(entry => entry.id === source.id && entry.content === source.content);
  const feedbackInverse = findFeedbackInversion({ bullets }, source);
  if (feedbackInverse) {
    if (feedbackInverse.pinned || feedbackInverse.feedbackEvents.length || feedbackInverse.helpfulCount || feedbackInverse.harmfulCount) {
      throw new Error(`Feedback warning ${feedbackInverse.id} has independent feedback or is pinned; review it before restoring ${source.id}.`);
    }
    return { decisions: [], inverse: feedbackInverse, alreadyRestored: false, feedbackInverse: true };
  }
  if (source.replacedBy && source.deprecationReason === `Inverted to anti-pattern: ${source.replacedBy}`) {
    throw new Error(`Feedback inversion receipt does not uniquely match replacement ${source.replacedBy} for ${source.id}.`);
  }
  const matchesInverse = (entry: BlockedEntry, inverse: PlaybookBullet) =>
    entry.replacementId === inverse.id && inverse.type === "anti-pattern" && inverse.isNegative
    && inverse.kind === "anti_pattern" && inverse.tags.includes("inverted")
    && inverse.content === forgottenAntiPatternContent(source.content, entry.reason);

  if (!source.deprecated) {
    // Once the source and inverse are saved, a retry may still have to finish
    // removing this specific block. An ordinary active bullet has no such undo.
    const withdrawn = bullets.filter(candidate => candidate.deprecated && candidate.replacedBy === source.id
      && candidate.deprecationReason === UNDONE_INVERSION_REASON && candidate.type === "anti-pattern"
      && candidate.isNegative);
    const decisions = related.filter(entry => withdrawn.some(inverse => matchesInverse(entry, inverse)));
    return { decisions, inverse: undefined, alreadyRestored: withdrawn.length > 0 };
  }

  const eligible = related.filter(entry =>
    source.deprecationReason === undefined || entry.reason === source.deprecationReason);
  if (source.deprecationReason === undefined && new Set(eligible.map(entry => entry.reason)).size > 1) {
    throw new Error(`Ambiguous block decisions for ${source.id}; cannot identify the deprecation to undo.`);
  }
  const linked = source.replacedBy
    ? eligible.filter(entry => entry.replacementId === source.replacedBy)
    : [];
  if (linked.length === 0) {
    // A curation replacement has its own lifecycle. A plain or legacy block
    // can restore this rule, but cannot authorize retiring another rule.
    return { decisions: eligible.filter(entry => !entry.replacementId), inverse: undefined, alreadyRestored: false };
  }
  const candidates = bullets.filter(candidate => candidate.id === source.replacedBy);
  if (candidates.length > 1 || (candidates.length === 1 && !linked.every(entry => matchesInverse(entry, candidates[0])))) {
    throw new Error(`Inversion receipt does not uniquely match replacement ${source.replacedBy} for ${source.id}.`);
  }
  return { decisions: linked, inverse: candidates[0], alreadyRestored: false };
}

/**
 * Get the playbook path where the bullet lives (global or repo)
 */
async function findBulletLocation(
  bulletId: string,
  config: Config,
  repoPath: string | null,
): Promise<BulletLocation | null> {
  if (repoPath) {
    const repoPlaybook = await loadPlaybook(repoPath, { untrusted: true });
    if (repoPlaybook.bullets.some((bullet) => bullet.id === bulletId)) {
      return { path: repoPath, location: "repo" };
    }
  }

  const globalPath = expandPath(config.playbookPath);
  const globalPlaybook = await loadPlaybook(globalPath);
  if (globalPlaybook.bullets.some((bullet) => bullet.id === bulletId)) {
    return { path: globalPath, location: "global" };
  }

  return null;
}

/** Resolve an exact request before applying today's repository ID shadowing. */
async function findRequestLocation(
  bulletId: string,
  requestId: string,
  workspace: string,
  config: Config,
): Promise<BulletLocation> {
  const globalPath = await resolvePlaybookStoragePath(config.playbookPath);
  const key = feedbackRequestKey(workspace, requestId);
  const receipt = await loadFeedbackRequest(feedbackRequestPath(workspace, requestId));
  if (receipt) {
    if (receipt.key !== key || receipt.workspace !== workspace || receipt.bulletId !== bulletId) {
      throw new Error("requestId already belongs to a different feedback request");
    }
    await assertFeedbackRequestOwner(receipt, workspace, globalPath);
    return {
      path: await resolvePlaybookStoragePath(receipt.playbookPath),
      location: receipt.playbookPath === globalPath ? "global" : "repo",
      definitionHash: receipt.definitionHash,
      originalOwner: true,
    };
  }

  return findSubmissionLocation(bulletId, { feedbackRequestId: key }, workspace, config);
}

async function findSubmissionLocation(
  bulletId: string,
  submission: { feedbackRequestId?: string; outcomeId?: string },
  workspace: string,
  config: Config,
): Promise<BulletLocation> {
  const globalPath = await resolvePlaybookStoragePath(config.playbookPath);
  // Shared playbooks can carry submissions without this machine's receipt.
  // Only one exact event or tombstone among authorized owners can identify it;
  // copied events must not silently transfer ownership to a repository shadow.
  let selected: BulletLocation | undefined;
  for (const owner of await feedbackRequestOwners(workspace, globalPath)) {
    if (!(await fileExists(owner))) continue;
    const playbook = await loadPlaybook(owner, { untrusted: owner !== globalPath });
    const rules = playbook.bullets.filter(bullet => bullet.id === bulletId);
    const matches = rules.filter(bullet =>
      bullet.feedbackEvents.some(event => submission.feedbackRequestId !== undefined
        ? event.feedbackRequestId === submission.feedbackRequestId
        : !event.feedbackRequestId && event.outcomeId === submission.outcomeId) ||
      wasFeedbackSubmissionRetracted(bullet, submission));
    if (!matches.length) continue;
    if (selected || rules.length !== 1) {
      throw new Error(`Feedback submission ownership is ambiguous for bullet ${bulletId}; restore its original receipt before retrying`);
    }
    selected = {
      path: owner,
      location: owner === globalPath ? "global" : "repo",
      definitionHash: feedbackDefinitionHash(matches[0]),
      originalOwner: true,
    };
  }
  if (!selected) throw new Error(`No matching feedback submission on bullet ${bulletId} in an authorized playbook`);
  return selected;
}

export async function undoCommand(bulletId: string, flags: UndoFlags = {}): Promise<void> {
  const startedAtMs = Date.now();
  const command = "undo";
  try {
    const outcome = await performUndo(bulletId, flags);
    if (outcome.kind === "already-retracted") {
      const reason = "This feedback submission was already retracted";
      if (flags.json) printJsonResult(command, { bulletId, action: "undo-feedback", alreadyRetracted: true }, { effect: false, reason, startedAtMs });
      else console.log(reason);
    } else if (outcome.kind === "preview") {
      if (flags.json) printJsonResult(command, { plan: outcome.plan }, { startedAtMs });
      else printUndoPlan(outcome.plan);
    } else if (flags.json) {
      printJsonResult(command, outcome.result, { startedAtMs });
    } else {
      printUndoResult(outcome.result, outcome.displayed);
    }
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      code: err instanceof UndoError ? err.code : ErrorCode.INTERNAL_ERROR,
      hint: err instanceof UndoError ? err.hint : undefined,
      details: { bulletId, ...(err instanceof UndoError ? err.details : {}) },
      json: flags.json, command, startedAtMs,
    });
  }
}

async function performUndo(bulletId: string, flags: UndoFlags): Promise<UndoOutcome> {
  const idCheck = validateNonEmptyString(bulletId, "bulletId", { trim: false });
  if (!idCheck.ok) throw new UndoError(idCheck.message);
  const workspaceCheck = validateNonEmptyString(flags.workspace, "workspace", { allowUndefined: true });
  if (!workspaceCheck.ok) throw new UndoError(workspaceCheck.message);
  const workspace = normalizeWorkspacePath(workspaceCheck.value ?? process.cwd());
  const targeted = flags.requestId !== undefined || flags.outcomeId !== undefined;
  if (targeted && (!flags.feedback || flags.hard || (flags.requestId !== undefined && flags.outcomeId !== undefined))) {
    throw new UndoError("Use --feedback with exactly one of --request-id or --outcome-id to retract a submission.");
  }
  if (flags.requestId !== undefined && (typeof flags.requestId !== "string" || !flags.requestId.trim() || flags.requestId.length > 256)) {
    throw new UndoError("requestId must be a non-empty string of at most 256 characters");
  }
  if (flags.outcomeId !== undefined && (typeof flags.outcomeId !== "string" || !flags.outcomeId.trim())) {
    throw new UndoError("outcomeId must be a non-empty string");
  }
  const config = await loadConfig({}, { cwd: workspace });
  const undo = (target?: OutcomeFeedbackTarget) => undoInWorkspace(bulletId, flags, workspace, config, target);
  // Match the writer's lock order so a pending mark cannot be redirected or
  // published concurrently with a correction of that same request.
  if (flags.requestId !== undefined) return withLock(feedbackRequestPath(workspace, flags.requestId), () => undo());
  if (flags.outcomeId !== undefined) {
    return withOutcomeFeedbackTarget(config, workspace, flags.outcomeId, bulletId, undo);
  }
  return undo();
}

async function undoInWorkspace(
  bulletId: string,
  flags: UndoFlags,
  workspace: string,
  config: Config,
  outcomeTarget?: OutcomeFeedbackTarget,
): Promise<UndoOutcome> {
  const targeted = flags.requestId !== undefined || flags.outcomeId !== undefined;
  const submission = flags.requestId !== undefined ? { feedbackRequestId: feedbackRequestKey(workspace, flags.requestId) }
    : flags.outcomeId !== undefined ? { outcomeId: flags.outcomeId } : undefined;
  const cli = getCliName();
  const repoPath = await resolveRepoPlaybookPath({ cwd: workspace });

  // Find which playbook contains this bullet
  let location: Awaited<ReturnType<typeof findBulletLocation>>;
  try {
    if (flags.requestId !== undefined) {
      location = await findRequestLocation(bulletId, flags.requestId, workspace, config);
    } else if (flags.outcomeId !== undefined) {
      location = outcomeTarget ? {
        path: outcomeTarget.playbookPath,
        location: outcomeTarget.playbookPath === await resolvePlaybookStoragePath(config.playbookPath) ? "global" : "repo",
        definitionHash: outcomeTarget.definitionHash,
        originalOwner: true,
      } : await findSubmissionLocation(bulletId, { outcomeId: flags.outcomeId }, workspace, config);
    } else {
      location = await findBulletLocation(bulletId, config, repoPath);
    }
  } catch (err: any) {
    const message = err?.message || String(err);
    throw new UndoError(message,
      flags.requestId !== undefined ? ErrorCode.VALIDATION_FAILED : ErrorCode.PLAYBOOK_CORRUPT,
      flags.requestId !== undefined ? "Check the original feedback receipt and its recorded playbook owner." : repoPath
        ? `Check the repository playbook at ${repoPath} and the global playbook at ${config.playbookPath}.`
        : "Fix your playbook file and re-run.",
      { bulletId });
  }

  if (!location) {
    throw new UndoError(`Bullet not found: ${bulletId}`, ErrorCode.BULLET_NOT_FOUND, undefined, { bulletId });
  }

  const { path: playbookPath, location: loc } = location;

  // Use withLock for consistent concurrent access safety
  try {
    return await withLock<UndoOutcome>(playbookPath, async () => {
      // Reload inside lock to prevent race conditions
      if (location.originalOwner && !(await fileExists(playbookPath))) {
        throw new Error("The original feedback playbook is unavailable; restore it before retracting this submission");
      }
      const currentPlaybook = await loadPlaybook(playbookPath, { untrusted: loc === "repo" });
      const matches = currentPlaybook.bullets.filter((candidate) => candidate.id === bulletId);
      if (matches.length > 1) {
        throw new UndoError(`Ambiguous bullet ID ${bulletId}: ${matches.length} rules in ${playbookPath}.`,
          ErrorCode.VALIDATION_FAILED, "Resolve duplicate IDs before undoing a rule.",
          { bulletId, path: playbookPath });
      }
      const bullet = matches[0];

      if (!bullet) {
        // Throw to release lock and propagate error to outer try/catch
        if (location.originalOwner) throw new Error("The original feedback rule is unavailable; this submission cannot be redirected");
        throw new Error(`Bullet ${bulletId} not found in ${playbookPath} during write lock.`);
      }
      if (location.definitionHash && location.definitionHash !== feedbackDefinitionHash(bullet)) {
        throw new Error("The original feedback rule changed; this submission cannot retract feedback from a different instruction");
      }

      const events = bullet.feedbackEvents;
      let eventIndex = events.length - 1;
      if (submission) {
        const matching = (event: FeedbackEvent) => submission.feedbackRequestId !== undefined
          ? event.feedbackRequestId === submission.feedbackRequestId : !event.feedbackRequestId && event.outcomeId === submission.outcomeId;
        eventIndex = events.findIndex(matching);
        if (eventIndex < 0) {
          if (!wasFeedbackSubmissionRetracted(bullet, submission)) {
            throw new UndoError(`No matching feedback submission on bullet ${bulletId} in the selected playbook`);
          }
          // An earlier save may have stopped after rename but before its
          // directory flush. Finish durability before acknowledging a retry.
          if (!flags.dryRun) {
            const handle = await fs.open(playbookPath, "r+");
            try { await handle.sync(); } finally { await handle.close(); }
            await ensureDurableDirectory(path.dirname(playbookPath));
          }
          return { kind: "already-retracted", bulletId };
        }
        if (events.findLastIndex(matching) !== eventIndex) {
          throw new UndoError(`Multiple feedback events match this submission on bullet ${bulletId}; the correction is ambiguous`);
        }
      }
      const eventLabel = targeted ? "selected" : "last";
      // Resolve source policies before removing the observation whose session
      // establishes provenance. The stored event still supplies its exact identity.
      const redact = await createRuleRedactor([bullet], config, {
        workspace, repoRoot: repoPath && path.dirname(path.dirname(repoPath)),
      });
      const displayed = redactPlaybookForDisplay({ ...currentPlaybook, bullets: [bullet] }, redact).bullets[0];
      const preview = truncate(displayed.content.trim().replace(/\s+/g, " "), 100);

      const blockedDir = loc === "repo" ? path.dirname(playbookPath) : resolveGlobalDir();
      const blockPath = path.join(blockedDir, "blocked.log");
      const restore = flags.hard || flags.feedback ? undefined
        : planDeprecationUndo(bullet, currentPlaybook.bullets, await loadBlockedLog(blockPath));

      // Handle --dry-run: show what would happen without making changes
      if (flags.dryRun) {
        const lastEvent = displayed.feedbackEvents[eventIndex];

        let actionType: UndoResult["action"];
        let wouldChange: string;
        let applyCommand: string;

        if (flags.hard) {
          actionType = "hard-delete";
          wouldChange = "Bullet would be permanently removed from playbook";
          applyCommand = `${cli} undo ${bulletId} --hard --yes`;
        } else if (flags.feedback) {
          if (!lastEvent) {
            throw new UndoError(`No feedback events to undo for bullet ${bulletId}`, ErrorCode.INVALID_INPUT,
              undefined, { bulletId, action: "undo-feedback" });
          }
          actionType = "undo-feedback";
          wouldChange = `Would remove ${eventLabel} ${lastEvent.type} feedback from ${lastEvent.timestamp?.slice(0, 10) || "unknown"}`;
          applyCommand = `${cli} undo ${shellEscapeForUserCommand(bulletId)} --feedback`;
          if (flags.requestId !== undefined) applyCommand += ` --request-id ${shellEscapeForUserCommand(flags.requestId)}`;
          if (flags.outcomeId !== undefined) applyCommand += ` --outcome-id ${shellEscapeForUserCommand(flags.outcomeId)}`;
        } else {
          if (!bullet.deprecated && !restore?.alreadyRestored) {
            throw new UndoError(`Bullet ${bulletId} is not deprecated`, ErrorCode.INVALID_INPUT,
              "Use --feedback to undo the last feedback event, or --hard to delete",
              { bulletId, action: "un-deprecate" });
          }
          actionType = "un-deprecate";
          wouldChange =
            "Bullet would be restored to active state (deprecated → active, maturity reset to candidate if needed)";
          if (restore?.inverse && !restore.inverse.deprecated) {
            wouldChange += `; its ${restore.feedbackInverse ? "feedback" : "forget"} inverse ${restore.inverse.id} would be retired`;
          } else if (restore?.alreadyRestored) {
            wouldChange = "The original is already restored; finish any pending removal of its block";
          }
          applyCommand = `${cli} undo ${bulletId}`;
        }

        if (flags.workspace !== undefined) applyCommand += ` --workspace ${shellEscapeForUserCommand(workspace)}`;
        const plan: UndoPlan = {
          dryRun: true,
          action: actionType,
          bulletId,
          path: playbookPath,
          location: loc,
          preview,
          category: displayed.category,
          before: {
            deprecated: bullet.deprecated,
            state: bullet.state,
            maturity: bullet.maturity,
            helpfulCount: bullet.helpfulCount,
            harmfulCount: bullet.harmfulCount,
            ...(flags.feedback && lastEvent ? { lastFeedback: lastEvent } : {}),
          },
          wouldChange,
          applyCommand,
        };

        return { kind: "preview", plan };
      }

      let result: UndoResult;

      if (flags.hard) {
        const confirmed = await confirmDangerousAction({
          action: `Permanently delete bullet ${bulletId} (${loc} playbook)`,
          details: [
            `File: ${playbookPath}`,
            `Preview: "${preview}"`,
            `Tip: Use --yes to confirm in non-interactive mode`,
          ],
          confirmPhrase: "DELETE",
          yes: flags.yes,
          json: flags.json,
        });

        if (!confirmed) {
          throw new UndoError("Confirmation required for --hard deletion", ErrorCode.MISSING_REQUIRED,
            "Re-run with --yes in non-interactive mode", { confirmPhrase: "DELETE" });
        }

        // Hard delete - remove the bullet entirely
        const before = {
          deprecated: bullet.deprecated,
          state: bullet.state,
          maturity: bullet.maturity,
          helpfulCount: bullet.helpfulCount,
          harmfulCount: bullet.harmfulCount,
        };

        currentPlaybook.bullets.splice(currentPlaybook.bullets.indexOf(bullet), 1);
        await savePlaybook(currentPlaybook, playbookPath);

        result = {
          bulletId,
          action: "hard-delete",
          path: playbookPath,
          preview,
          before,
          after: { deleted: true },
          message: `Permanently deleted bullet ${bulletId} from ${loc} playbook`,
        };
      } else if (flags.feedback) {
        const removedEvent = events[eventIndex];
        if (!removedEvent) {
          throw new UndoError(`No feedback events to undo for bullet ${bulletId}`, ErrorCode.INVALID_INPUT,
            undefined, { bulletId, action: "undo-feedback" });
        }

        const before = {
          helpfulCount: bullet.helpfulCount, harmfulCount: bullet.harmfulCount,
          lastFeedback: displayed.feedbackEvents[eventIndex],
        };
        events.splice(eventIndex, 1);
        if (removedEvent.type === "helpful") bullet.helpfulCount = Math.max(0, bullet.helpfulCount - 1);
        else bullet.harmfulCount = Math.max(0, bullet.harmfulCount - 1);
        bullet.updatedAt = now();
        retractFeedbackEvent(bullet, removedEvent);
        const withdrawn = reconcileFeedbackInversions(currentPlaybook, config, { changedBulletIds: new Set([bullet.id]) });
        updateFeedbackMaturity(bullet, config, true);

        await savePlaybook(currentPlaybook, playbookPath);

        result = {
          bulletId,
          action: "undo-feedback",
          before,
          after: {
            helpfulCount: bullet.helpfulCount,
            harmfulCount: bullet.harmfulCount,
            feedbackEventsCount: (bullet.feedbackEvents || []).length,
            deprecated: bullet.deprecated,
            state: bullet.state,
            maturity: bullet.maturity,
            ...(withdrawn.length ? { withdrawnInverseId: withdrawn[0] } : {}),
          },
          message: `Removed ${eventLabel} ${removedEvent.type} feedback from ${bulletId}`,
        };
      } else {
        // Default: un-deprecate
        if (!bullet.deprecated && !restore?.alreadyRestored) {
          throw new UndoError(`Bullet ${bulletId} is not deprecated`, ErrorCode.INVALID_INPUT,
            "Use --feedback to undo the last feedback event, or --hard to delete",
            { bulletId, action: "un-deprecate" });
        }

        if (!restore) throw new Error("Missing deprecation undo plan");
        await assertPlaybookWriteAllowed(playbookPath, currentPlaybook);
        const inverse = restore.inverse;
        const withdraw = inverse !== undefined && !inverse.deprecated;
        const before = restore.alreadyRestored
          ? { deprecated: bullet.deprecated, state: bullet.state, maturity: bullet.maturity }
          : undeprecateBullet(bullet, displayed);

        if (restore.alreadyRestored) {
          await removeFromBlockedLog(bulletId, blockPath, restore.decisions);
        } else {
          if (restore.feedbackInverse || restore.decisions.some(entry => entry.replacementId && entry.replacementId === bullet.replacedBy)) {
            bullet.replacedBy = undefined;
          }
          if (withdraw) {
            // One playbook write switches both directions. Keep the block in
            // force until the switch is durable; a retry recognizes the reverse
            // link if removing the block fails after that write.
            deprecateBullet(currentPlaybook, inverse.id,
              restore.feedbackInverse ? "Original rule explicitly restored by undo of feedback inversion" : UNDONE_INVERSION_REASON,
              bulletId);
            await savePlaybook(currentPlaybook, playbookPath);
            await removeFromBlockedLog(bulletId, blockPath, restore.decisions);
          } else {
            // With no live inverse to withdraw, a failed save leaves the
            // source retired and retryable through the ordinary restore path.
            await removeFromBlockedLog(bulletId, blockPath, restore.decisions);
            await savePlaybook(currentPlaybook, playbookPath);
          }
        }

        result = {
          bulletId,
          action: "un-deprecate",
          before,
          after: {
            deprecated: bullet.deprecated,
            state: bullet.state,
            maturity: bullet.maturity,
            ...(withdraw ? { withdrawnInverseId: inverse.id } : {}),
          },
          message: restore.alreadyRestored ? `Bullet ${bulletId} is already restored`
            : `Restored bullet ${bulletId} from deprecated state${withdraw ? ` and retired its ${restore.feedbackInverse ? "feedback" : "forget"} inverse ${inverse.id}` : ""}`,
        };
      }

      return { kind: "changed", result, displayed };
    });
  } catch (err: any) {
    if (err instanceof UndoError) throw err;
    const message = err?.message || String(err);
    const code = message.includes("not found")
      ? ErrorCode.BULLET_NOT_FOUND
      : ErrorCode.INTERNAL_ERROR;
    throw new UndoError(message, code, undefined, { bulletId });
  }
}

function printUndoPlan(plan: UndoPlan): void {
  console.log(chalk.bold.yellow("DRY RUN - No changes will be made"));
  console.log(chalk.gray("─".repeat(50)));
  console.log();
  console.log(`Action: ${chalk.bold(plan.action.toUpperCase())}`);
  console.log(`Bullet ID: ${chalk.cyan(plan.bulletId)}`);
  console.log(`File: ${chalk.gray(plan.path)} (${plan.location})`);
  console.log(`Preview: ${chalk.cyan(`"${plan.preview}"`)}`);
  console.log(`Category: ${chalk.cyan(plan.category)}`);
  console.log(`Feedback: ${plan.before.helpfulCount || 0}+ / ${plan.before.harmfulCount || 0}-`);
  console.log(`State: ${plan.before.state}, Maturity: ${plan.before.maturity}, Deprecated: ${plan.before.deprecated}`);
  const lastEvent = plan.before.lastFeedback;
  if (lastEvent) {
    console.log(`Feedback: ${chalk.yellow(lastEvent.type)} at ${lastEvent.timestamp?.slice(0, 10) || "unknown"}`);
  }
  console.log();
  console.log(chalk.yellow(`Would: ${plan.wouldChange}`));
  console.log();
  console.log(chalk.gray(`To apply: ${plan.applyCommand}`));
}

function printUndoResult(result: UndoResult, bullet?: PlaybookBullet): void {
  console.log();

  if (result.action === "hard-delete") {
    console.log(chalk.red.bold("HARD DELETE"));
    console.log(chalk.gray("─".repeat(40)));
    console.log(`Bullet ${chalk.bold(result.bulletId)} has been permanently deleted.`);
    if (result.path) {
      console.log(`File: ${chalk.gray(result.path)}`);
    }
    if (result.preview) {
      console.log(`Preview: ${chalk.cyan(`"${result.preview}"`)}`);
    }
    console.log(chalk.yellow("This action cannot be undone."));
  } else if (result.action === "undo-feedback") {
    console.log(chalk.blue.bold("UNDO FEEDBACK"));
    console.log(chalk.gray("─".repeat(40)));
    console.log(`Bullet: ${chalk.bold(result.bulletId)}`);
    if (bullet) {
      console.log(
        `Content: ${chalk.cyan(`"${bullet.content.slice(0, 60)}${bullet.content.length > 60 ? "..." : ""}"`)}`,
      );
    }
    console.log();
    console.log(
      `Removed: ${result.before.lastFeedback?.type} feedback from ${result.before.lastFeedback?.timestamp?.slice(0, 10) || "unknown"}`,
    );
    console.log(
      `Counts: ${result.before.helpfulCount}+ / ${result.before.harmfulCount}- → ${result.after.helpfulCount}+ / ${result.after.harmfulCount}-`,
    );
  } else {
    console.log(chalk.green.bold("UN-DEPRECATE"));
    console.log(chalk.gray("─".repeat(40)));
    console.log(`Bullet: ${chalk.bold(result.bulletId)}`);
    if (bullet) {
      console.log(
        `Content: ${chalk.cyan(`"${bullet.content.slice(0, 60)}${bullet.content.length > 60 ? "..." : ""}"`)}`,
      );
    }
    console.log();
    console.log(
      `State: ${chalk.red(result.before.state || "retired")} → ${chalk.green(result.after.state)}`,
    );
    console.log(
      `Maturity: ${chalk.red(result.before.maturity || "deprecated")} → ${chalk.green(result.after.maturity)}`,
    );
    if (result.before.deprecationReason) {
      console.log(`Original reason: ${chalk.gray(result.before.deprecationReason)}`);
    }
  }

  console.log();
  console.log(chalk.green(`${icon("success")} ${result.message}`));
  console.log();
}
