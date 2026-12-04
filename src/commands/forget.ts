import path from "node:path";
import chalk from "chalk";
import { loadConfig } from "../config.js";
import { withLock } from "../lock.js";
import { icon } from "../output.js";
import { assertPlaybookWriteAllowed } from "../reflection-commit.js";
import { snapshotRuleSourceProvenance } from "../rule-privacy.js";
import {
  addBullet,
  reserveForgetBlock,
  deprecateBullet,
  forgottenAntiPatternContent,
  loadPlaybook,
  resolveRepoPlaybookPath,
  savePlaybook,
} from "../playbook.js";
import { ErrorCode } from "../types.js";
import {
  expandPath,
  fileExists,
  generateBulletId,
  now,
  printJsonResult,
  reportError,
  resolveGlobalDir,
} from "../utils.js";

export async function forgetCommand(
  bulletId: string,
  flags: { reason?: string; invert?: boolean; json?: boolean },
) {
  const startedAtMs = Date.now();
  const command = "forget";
  if (!flags.reason) {
    reportError("Reason required for forget", {
      code: ErrorCode.MISSING_REQUIRED,
      details: { missing: "reason", usage: "cm forget <bulletId> --reason <reason>" },
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const config = await loadConfig();

  // Resolve save path safely
  const globalPath = expandPath(config.playbookPath);
  // Use the same owner as retrieval, including the main-worktree fallback.
  const repoPath = await resolveRepoPlaybookPath();

  let savePath = globalPath;

  // Check if bullet exists in repo first (pre-check, repeated inside lock)
  if (repoPath && (await fileExists(repoPath))) {
    try {
      const repoPlaybook = await loadPlaybook(repoPath);
      if (repoPlaybook.bullets.some((bullet) => bullet.id === bulletId)) {
        savePath = repoPath;
      }
    } catch (err: any) {
      const message = err?.message || String(err);
      reportError(err instanceof Error ? err : message, {
        code: ErrorCode.PLAYBOOK_CORRUPT,
        details: { path: repoPath },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }
  }

  try {
    await withLock(savePath, async () => {
      const playbook = await loadPlaybook(savePath);
      // Repair preserves distinct legacy rules sharing an ID. An ID alone
      // cannot authorize choosing one of them, especially before blocklisting
      // its content. Recheck under the write lock, not just during discovery.
      const matches = playbook.bullets.filter((bullet) => bullet.id === bulletId);
      if (matches.length > 1) {
        throw new Error(
          `Ambiguous bullet ID ${bulletId}: ${matches.length} rules in ${savePath}. `
          + "Resolve duplicate IDs before forgetting a rule.",
        );
      }
      const bullet = matches[0];

      if (!bullet) {
        // Throwing error allows lock to be released
        throw new Error(`Bullet ${bulletId} not found`);
      }

      // Reject a pending replacement before changing the separate blocklist.
      await assertPlaybookWriteAllowed(savePath, playbook);

      // 1. Add to blocked log
      const blockedLogPath =
        savePath === repoPath
          ? path.join(path.dirname(repoPath!), "blocked.log")
          : path.join(resolveGlobalDir(), "blocked.log");

      const reason = flags.reason!;
      const inverseContent = forgottenAntiPatternContent(bullet.content, reason);
      const linked = bullet.replacedBy
        ? playbook.bullets.filter(candidate => candidate.id === bullet.replacedBy)
        : [];
      const previous = linked.length === 1 && linked[0].type === "anti-pattern"
        && linked[0].isNegative && linked[0].tags.includes("inverted")
        && linked[0].content === inverseContent ? linked[0] : undefined;
      if (flags.invert && bullet.replacedBy && !previous) {
        throw new Error(`Bullet ${bulletId} already has replacement ${bullet.replacedBy}; its inversion cannot be changed by retrying forget.`);
      }

      // Publish the block first and remember its one replacement ID. A retry
      // after a failed playbook write must complete that same replacement.
      const sourceProvenance = await snapshotRuleSourceProvenance([bullet], config);
      if (savePath === repoPath) {
        sourceProvenance.workspaces = [...new Set([
          ...sourceProvenance.workspaces, path.dirname(path.dirname(repoPath!)),
        ])];
      }
      const receipt = await reserveForgetBlock(
        {
          id: bullet.id,
          content: bullet.content,
          reason,
          forgottenAt: now(),
          replacementId: previous?.id ?? (flags.invert ? generateBulletId() : undefined),
          sourceProvenance,
          interpretation: { kind: bullet.kind, type: bullet.type, isNegative: bullet.isNegative },
        },
        blockedLogPath,
      );

      if (previous && receipt.replacementId !== previous.id) {
        throw new Error(`Conflicting inversion receipts for ${bulletId}`);
      }

      let antiPattern = previous;
      let changed = false;
      if (flags.invert && !antiPattern) {
        antiPattern = addBullet(playbook, {
          id: receipt.replacementId, content: inverseContent, category: bullet.category,
          kind: "anti_pattern", type: "anti-pattern", isNegative: true,
          tags: [...new Set([...bullet.tags, "inverted"])],
        }, "forget-command", bullet.confidenceDecayHalfLifeDays);
        changed = true;
      }
      if (antiPattern && (changed || (antiPattern.kind === "workflow_rule"
        && antiPattern.sourceSessions.length === 1 && antiPattern.sourceSessions[0] === "forget-command"))) {
        // Older forget inversions were stored as unrestricted workflow rules
        // with a synthetic source. Repair that specific shape on retry.
        antiPattern.kind = "anti_pattern";
        antiPattern.scope = bullet.scope;
        antiPattern.scopeKey = bullet.scopeKey;
        antiPattern.workspace = bullet.workspace;
        antiPattern.source = bullet.source;
        antiPattern.searchPointer = bullet.searchPointer;
        antiPattern.confidenceDecayHalfLifeDays = bullet.confidenceDecayHalfLifeDays;
        antiPattern.sourceSessions = [...bullet.sourceSessions];
        antiPattern.sourceAgents = [...bullet.sourceAgents];
        changed = true;
      }
      const antiPatternId = antiPattern?.id;
      const replacement = antiPatternId ?? bullet.replacedBy;
      if (!bullet.deprecated || bullet.deprecationReason !== reason || bullet.replacedBy !== replacement) {
        deprecateBullet(playbook, bulletId, reason, replacement);
        changed = true;
      }
      if (changed) await savePlaybook(playbook, savePath);

      if (flags.json) {
        printJsonResult(
          command,
          {
            bulletId,
            action: "forgotten",
            inverted: !!antiPatternId,
            antiPatternId,
          },
          { startedAtMs },
        );
      } else {
        console.log(chalk.green(`${icon("success")} Forgot bullet ${bulletId}`));
        if (antiPatternId) {
          console.log(chalk.blue(`  Inverted to anti-pattern: ${antiPatternId}`));
        }
      }
    });
  } catch (err: any) {
    const message = err?.message || String(err);
    const code = message.includes("not found")
      ? ErrorCode.BULLET_NOT_FOUND
      : ErrorCode.INTERNAL_ERROR;
    reportError(err instanceof Error ? err : message, {
      code,
      details: { bulletId },
      json: flags.json,
      command,
      startedAtMs,
    });
  }
}
