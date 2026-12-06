import chalk from "chalk";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getSanitizeConfig, loadConfig, resolvePlaybookStoragePath } from "../config.js";
import { CONFIG_INPUT_LIMITS, parseJsonInput, readBoundedFile } from "../input-limits.js";
import { withLock } from "../lock.js";
import { icon } from "../output.js";
import { applyFeedbackInversion, createFeedbackAppender, feedbackRequestKey, loadPlaybook, resolveRepoPlaybookPath, savePlaybook } from "../playbook.js";
import { sanitize } from "../sanitize.js";
import { getEffectiveScore, updateFeedbackMaturity } from "../scoring.js";
import { BulletMaturityEnum, ErrorCode, type FeedbackEvent, type HarmfulReason, HarmfulReasonEnum, type PlaybookBullet } from "../types.js";
import {
  atomicWrite,
  canonicalStoragePath,
  ensureDurableDirectory,
  fileExists,
  now,
  printJsonResult,
  reportError,
  resolveGlobalDir,
  resolveRepoDir,
  validateNonEmptyString,
} from "../utils.js";
import { normalizeWorkspacePath, resolveProjectRoot } from "../workspace.js";

type MarkFlags = {
  helpful?: boolean;
  harmful?: boolean;
  reason?: string;
  session?: string;
  workspace?: string;
  requestId?: string;
  json?: boolean;
};

const FeedbackResultSchema = z.object({
  type: z.enum(["helpful", "harmful"]),
  score: z.number().finite(),
  state: BulletMaturityEnum,
});
type FeedbackResult = z.infer<typeof FeedbackResultSchema>;

const FeedbackRequestSchema = z.object({
  version: z.literal(1),
  key: z.string().regex(/^fr1:[0-9a-f]{64}$/),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  workspace: z.string().min(1),
  globalPlaybookPath: z.string().min(1),
  playbookPath: z.string().min(1),
  bulletId: z.string().min(1),
  definitionHash: z.string().regex(/^[0-9a-f]{64}$/),
  timestamp: z.string().datetime(),
  result: FeedbackResultSchema,
  complete: z.boolean(),
}).strict();
type FeedbackRequest = z.infer<typeof FeedbackRequestSchema>;

function feedbackHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** A pending observation belongs to this instruction, even if its ID is reused. */
function feedbackDefinition(bullet: PlaybookBullet): string {
  return feedbackHash([
    bullet.id, bullet.createdAt, bullet.content, bullet.category, bullet.scope,
    bullet.scopeKey ?? null, bullet.workspace ?? null, bullet.kind, bullet.type, bullet.isNegative,
  ]);
}

/**
 * API-friendly feedback recorder (no console output, throws on error).
 * requestId identifies one submission in the canonical workspace. Its durable
 * receipt freezes the owner, observation and response before changing a rule.
 */
export async function recordFeedback(
  bulletId: string,
  flags: MarkFlags,
): Promise<FeedbackResult> {
  const helpful = Boolean(flags.helpful);
  const harmful = Boolean(flags.harmful);
  if (helpful === harmful) {
    throw new Error("Must specify exactly one of --helpful or --harmful");
  }
  if (flags.requestId !== undefined &&
      (typeof flags.requestId !== "string" || !flags.requestId.trim() || flags.requestId.length > 256)) {
    throw new Error("requestId must be a non-empty string of at most 256 characters");
  }

  const workspaceCheck = validateNonEmptyString(flags.workspace, "workspace", { allowUndefined: true });
  if (!workspaceCheck.ok) throw new Error(workspaceCheck.message);
  const workspace = normalizeWorkspacePath(workspaceCheck.value ?? process.cwd());
  const config = await loadConfig({}, { cwd: workspace });

  const globalPath = await resolvePlaybookStoragePath(config.playbookPath);

  const selectedRepoPath = await resolveRepoPlaybookPath({ cwd: workspace });
  const repoPath = selectedRepoPath ? await resolvePlaybookStoragePath(selectedRepoPath) : null;
  const repoPlaybookExists = repoPath ? await fileExists(repoPath) : false;

  const type: "helpful" | "harmful" = helpful ? "helpful" : "harmful";
  let reason: HarmfulReason | undefined;
  let context: string | undefined;
  const rawReason = typeof flags.reason === "string" ? flags.reason.trim() : "";
  if (type === "harmful") {
    const parsed = HarmfulReasonEnum.safeParse(rawReason.toLowerCase());
    reason = parsed.success ? parsed.data : "other";
    if (rawReason && !parsed.success) context = rawReason;
  } else if (rawReason) {
    context = rawReason;
  }
  // Only the playbook stores this text; request receipts retain its digest.
  if (flags.requestId !== undefined && context) context = sanitize(context, getSanitizeConfig(config));
  const fields = { type, sessionPath: flags.session, reason, ...(context ? { context } : {}) };

  const request = flags.requestId === undefined ? undefined : {
    key: feedbackRequestKey(workspace, flags.requestId),
    // Hash the request rather than storing its ID or potentially sensitive note.
    digest: feedbackHash([bulletId, type, flags.session ?? null, reason ?? null, rawReason]),
    path: path.join(resolveGlobalDir(), "feedback", "requests", `${feedbackHash([workspace, flags.requestId])}.json`),
  };

  const tryRecordInPlaybook = async (
    saveTarget: string,
    prior?: FeedbackRequest,
  ): Promise<FeedbackResult | undefined> => {
    return await withLock(saveTarget, async () => {
      if (prior && !(await fileExists(saveTarget))) {
        throw new Error("The original feedback playbook is unavailable; restore it before retrying this requestId");
      }
      const targetPlaybook = await loadPlaybook(saveTarget);

      const matches = targetPlaybook.bullets.filter(bullet => bullet.id === bulletId);
      if (matches.length > 1) {
        throw new Error(
          `Ambiguous bullet ID ${bulletId}: ${matches.length} rules in ${saveTarget}. `
          + "Resolve duplicate IDs before recording feedback.",
        );
      }
      const targetBullet = matches[0];
      if (!targetBullet) {
        if (prior) throw new Error("The original feedback rule is unavailable; this requestId cannot be redirected");
        return undefined;
      }
      const definitionHash = feedbackDefinition(targetBullet);
      if (prior && prior.definitionHash !== definitionHash) {
        throw new Error("The original feedback rule changed; this requestId cannot grade a different instruction");
      }

      const event: FeedbackEvent = {
        ...fields,
        timestamp: prior?.timestamp ?? now(),
        ...(request ? { feedbackRequestId: request.key } : {}),
      };

      targetBullet.feedbackEvents = targetBullet.feedbackEvents || [];
      const appended = request
        ? createFeedbackAppender(targetBullet.feedbackEvents, targetBullet.retractedFeedbackKeys)(event)
        : (targetBullet.feedbackEvents.push(event), true);

      if (appended) {
        // Independent calls without requestId retain their existing semantics.
        if (type === "helpful") targetBullet.helpfulCount = (targetBullet.helpfulCount || 0) + 1;
        else targetBullet.harmfulCount = (targetBullet.harmfulCount || 0) + 1;
        targetBullet.updatedAt = now();
        if (type === "harmful") {
          applyFeedbackInversion(targetPlaybook, targetBullet, config, { newHarmfulEvidence: true });
        }
        updateFeedbackMaturity(targetBullet, config);
      }

      const result = prior?.result ?? { type, score: getEffectiveScore(targetBullet, config), state: targetBullet.maturity };
      let receipt = prior;
      if (request && !receipt) {
        receipt = FeedbackRequestSchema.parse({
          version: 1, key: request.key, digest: request.digest, workspace,
          globalPlaybookPath: globalPath, playbookPath: saveTarget, bulletId,
          definitionHash, timestamp: event.timestamp, result, complete: false,
        });
      }
      if (request && receipt) {
        // Reserve identity/ownership before every publication, including a
        // retry after the receipt's own directory flush failed. A visible
        // pending file alone is not proof that this reservation is durable.
        await atomicWrite(request.path, JSON.stringify(receipt));
      }
      if (appended) {
        await savePlaybook(targetPlaybook, saveTarget);
      } else {
        // A failed prior directory flush may have left the event visible but
        // not durable. Flush the current image without overwriting newer marks.
        const handle = await fs.open(saveTarget, "r+");
        try { await handle.sync(); } finally { await handle.close(); }
        await ensureDurableDirectory(path.dirname(saveTarget));
      }
      if (request && receipt) {
        await atomicWrite(request.path, JSON.stringify({ ...receipt, complete: true }));
      }
      return result;
    });
  };

  const record = async (): Promise<FeedbackResult> => {
    if (request) {
      let prior: FeedbackRequest | undefined;
      try {
        const text = await readBoundedFile(request.path, CONFIG_INPUT_LIMITS.maxBytes, { privateFile: true });
        prior = FeedbackRequestSchema.parse(parseJsonInput(text, CONFIG_INPUT_LIMITS, request.path));
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (prior) {
        if (prior.key !== request.key || prior.digest !== request.digest || prior.workspace !== workspace ||
            prior.bulletId !== bulletId || prior.result.type !== type) {
          throw new Error("requestId already belongs to a different feedback request");
        }
        if (prior.globalPlaybookPath !== globalPath) {
          throw new Error("Feedback request was recorded with a different global playbook; retry with its original owner");
        }
        // Completed submissions are historical acknowledgements. Retraction,
        // archival or later feedback must not cause them to be applied again.
        if (prior.complete) {
          await atomicWrite(request.path, JSON.stringify(prior));
          return prior.result;
        }
        const repoDir = await resolveRepoDir(workspace);
        const owners = new Set([globalPath, ...(repoDir ? [
          path.join(repoDir, "playbook.yaml"),
          path.join(resolveProjectRoot(path.dirname(repoDir)), ".cass", "playbook.yaml"),
        ].map(canonicalStoragePath) : [])]);
        if (!owners.has(prior.playbookPath) || prior.playbookPath !== canonicalStoragePath(prior.playbookPath)) {
          throw new Error("Feedback request target does not belong to its recorded workspace and global playbook");
        }
        const replayed = await tryRecordInPlaybook(await resolvePlaybookStoragePath(prior.playbookPath), prior);
        if (replayed) return replayed;
      }
    }

    if (repoPath && repoPlaybookExists) {
      const repoResult = await tryRecordInPlaybook(repoPath);
      if (repoResult) return repoResult;
    }
    const globalResult = await tryRecordInPlaybook(globalPath);
    if (globalResult) return globalResult;

    const locations = repoPath && repoPlaybookExists ? `${repoPath} or ${globalPath}` : globalPath;
    throw new Error(`Bullet ${bulletId} not found in ${locations}.`);
  };
  return request ? withLock(request.path, record) : record();
}

export async function markCommand(bulletId: string, flags: MarkFlags): Promise<void> {
  const startedAtMs = Date.now();
  const command = "mark";
  try {
    const result = await recordFeedback(bulletId, flags);

    if (flags.json) {
      printJsonResult(
        command,
        {
          bulletId,
          type: result.type,
          newState: result.state,
          effectiveScore: result.score,
        },
        { startedAtMs },
      );
    } else {
      console.log(chalk.green(`${icon("success")} Marked bullet ${bulletId} as ${result.type}`));
      console.log(`  New State: ${result.state}`);
      console.log(`  Effective Score: ${result.score.toFixed(2)}`);
    }
  } catch (err: any) {
    const message = err?.message || String(err);
    const code = message.includes("not found")
      ? ErrorCode.BULLET_NOT_FOUND
      : message.includes("Must specify")
        ? ErrorCode.MISSING_REQUIRED
        : ErrorCode.VALIDATION_FAILED;
    reportError(err instanceof Error ? err : message, {
      code,
      details: { bulletId },
      json: flags.json,
      command,
      startedAtMs,
    });
  }
}
