/**
 * E2E Tests for CLI undo command - Revert bad curation decisions
 *
 * Tests the `cm undo` command which:
 * - Un-deprecates a deprecated bullet (default action)
 * - Undoes the last feedback event on a bullet (--feedback)
 * - Hard deletes a bullet permanently (--hard)
 * - Supports dry-run mode (--dry-run)
 */
import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { undoCommand } from "../src/commands/undo.js";
import { findBullet, loadPlaybook, savePlaybook } from "../src/playbook.js";
import type { FeedbackEvent } from "../src/types.js";
import { createE2ELogger } from "./helpers/e2e-logger.js";
import { createTestBullet, createTestPlaybook } from "./helpers/factories.js";
import { withTempGitRepo } from "./helpers/git.js";
import { withTempCassHome } from "./helpers/temp.js";

// Helper to capture console output
function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };

  return {
    logs,
    errors,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

describe("E2E: CLI undo command", () => {
  async function withRequestOwner(fn: (fixture: {
    home: string; workspace: string; globalPath: string; repoPath: string;
    receiptPath: string; requestId: string; run: (...args: string[]) => any;
  }) => Promise<void>): Promise<void> {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "request-owner");
      expect(Bun.spawnSync(["git", "init", workspace]).exitCode).toBe(0);
      const rule = createTestBullet({ id: "b-owned-review", content: "Preserve the original instruction" });
      await savePlaybook(createTestPlaybook([rule]), env.playbookPath);
      const run = (...args: string[]) => JSON.parse(Bun.spawnSync([process.execPath,
        path.join(import.meta.dir, "../src/cm.ts"), ...args, "--workspace", workspace, "--json"],
        { cwd: env.home }).stdout.toString());
      const requestId = "review-before-shadow";
      expect(run("mark", rule.id, "--harmful", "--request-id", requestId).success).toBe(true);
      const directory = path.join(env.cassMemoryDir, "feedback", "requests");
      const receipts = (await fs.readdir(directory)).filter(name => name.endsWith(".json"));
      expect(receipts).toHaveLength(1);
      await fn({ home: env.home, workspace, globalPath: env.playbookPath,
        repoPath: path.join(workspace, ".cass", "playbook.yaml"),
        receiptPath: path.join(directory, receipts[0]), requestId, run });
    });
  }

  it.each([false, true])("request undo follows its original owner after a repository shadow appears (copy: %s)", async copy => {
    await withRequestOwner(async ({ globalPath, repoPath, requestId, run }) => {
      expect(run("mark", "b-owned-review", "--helpful", "--request-id", "later-review").success).toBe(true);
      const original = await loadPlaybook(globalPath);
      const shadow = copy ? original : createTestPlaybook([
        createTestBullet({ id: "b-owned-review", content: "A separate repository instruction" }),
      ]);
      await savePlaybook(shadow, repoPath);
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const originalBytes = await fs.readFile(globalPath, "utf8");
      const args = ["undo", "b-owned-review", "--feedback", "--request-id", requestId];
      const preview = run(...args, "--dry-run");
      expect(preview.success).toBe(true);
      expect(preview.data.plan.path).toBe(globalPath);
      expect(await fs.readFile(globalPath, "utf8")).toBe(originalBytes);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
      expect(run(...args).success).toBe(true);
      const corrected = (await loadPlaybook(globalPath)).bullets[0];
      expect(corrected).toMatchObject({ harmfulCount: 0, helpfulCount: 1 });
      expect(corrected.feedbackEvents).toEqual([original.bullets[0].feedbackEvents[1]]);
      expect(corrected.retractedFeedbackKeys).toHaveLength(1);
      const correctedBytes = await fs.readFile(globalPath, "utf8");
      expect(run(...args).data.alreadyRetracted).toBe(true);
      expect(run("mark", "b-owned-review", "--harmful", "--request-id", requestId).success).toBe(true);
      expect(await fs.readFile(globalPath, "utf8")).toBe(correctedBytes);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
    });
  });

  it.each(["missing", "changed"])("request undo does not redirect when its original owner is %s", async state => {
    await withRequestOwner(async ({ globalPath, repoPath, requestId, run }) => {
      const original = await loadPlaybook(globalPath);
      await savePlaybook(original, repoPath);
      if (state === "missing") await fs.rename(globalPath, `${globalPath}.archived`);
      else {
        original.bullets[0].content = "A different instruction reused the original ID";
        await savePlaybook(original, globalPath);
      }
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const originalBytes = state === "changed" ? await fs.readFile(globalPath, "utf8") : undefined;
      for (const extra of [["--dry-run"], []]) {
        const result = run("undo", "b-owned-review", "--feedback", "--request-id", requestId, ...extra);
        expect(result.success).toBe(false);
        expect(result.error.message).toContain("original feedback");
      }
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
      if (originalBytes !== undefined) expect(await fs.readFile(globalPath, "utf8")).toBe(originalBytes);
      else expect(await Bun.file(globalPath).exists()).toBe(false);
    });
  });

  it.each(["corrupt", "outside owner", "different global", "different workspace"])("request undo rejects a %s receipt without changing feedback", async change => {
    await withRequestOwner(async ({ home, globalPath, receiptPath, requestId, run }) => {
      const originalBytes = await fs.readFile(globalPath, "utf8");
      const outside = path.join(home, "unrelated-playbook.yaml");
      await fs.writeFile(outside, originalBytes);
      const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
      if (change === "outside owner") receipt.playbookPath = outside;
      if (change === "different global") receipt.globalPlaybookPath = outside;
      if (change === "different workspace") receipt.workspace = home;
      await fs.writeFile(receiptPath, change === "corrupt" ? "{ incomplete receipt" : JSON.stringify(receipt));
      expect(run("undo", "b-owned-review", "--feedback", "--request-id", requestId).success).toBe(false);
      expect(await fs.readFile(globalPath, "utf8")).toBe(originalBytes);
      expect(await fs.readFile(outside, "utf8")).toBe(originalBytes);
    });
  });

  it("request undo without a local receipt locates one exact owner and its later retraction", async () => {
    await withRequestOwner(async ({ globalPath, repoPath, receiptPath, requestId, run }) => {
      await fs.rename(receiptPath, `${receiptPath}.archived`);
      await savePlaybook(createTestPlaybook([
        createTestBullet({ id: "b-owned-review", content: "Unrelated repository rule" }),
      ]), repoPath);
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const args = ["undo", "b-owned-review", "--feedback", "--request-id", requestId];
      expect(run(...args, "--dry-run").data.plan.path).toBe(globalPath);
      expect(run(...args).success).toBe(true);
      expect((await loadPlaybook(globalPath)).bullets[0].harmfulCount).toBe(0);
      const correctedBytes = await fs.readFile(globalPath, "utf8");
      expect(run(...args).data.alreadyRetracted).toBe(true);
      expect(await fs.readFile(globalPath, "utf8")).toBe(correctedBytes);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
    });
  });

  it("request undo without a local receipt rejects ambiguous copied feedback", async () => {
    await withRequestOwner(async ({ globalPath, repoPath, receiptPath, requestId, run }) => {
      await fs.rename(receiptPath, `${receiptPath}.archived`);
      await savePlaybook(await loadPlaybook(globalPath), repoPath);
      const globalBytes = await fs.readFile(globalPath, "utf8");
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const result = run("undo", "b-owned-review", "--feedback", "--request-id", requestId);
      expect(result.success).toBe(false);
      expect(result.error.message).toContain("ambiguous");
      expect(await fs.readFile(globalPath, "utf8")).toBe(globalBytes);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
    });
  });

  it("request undo retains the shared main-worktree owner after a linked checkout gains a playbook", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async repo => {
        const linked = path.join(env.home, "linked-review");
        expect(Bun.spawnSync(["git", "-C", repo, "worktree", "add", "--detach", "--quiet", linked]).exitCode).toBe(0);
        const mainPath = path.join(repo, ".cass", "playbook.yaml");
        const localPath = path.join(linked, ".cass", "playbook.yaml");
        await savePlaybook(createTestPlaybook([
          createTestBullet({ id: "b-worktree-review", content: "Validate changes before merging" }),
        ]), mainPath);
        const run = (...args: string[]) => JSON.parse(Bun.spawnSync([process.execPath,
          path.join(import.meta.dir, "../src/cm.ts"), ...args, "--workspace", linked, "--json"],
          { cwd: env.home }).stdout.toString());
        expect(run("mark", "b-worktree-review", "--harmful", "--request-id", "linked-review").success).toBe(true);
        await savePlaybook(await loadPlaybook(mainPath), localPath);
        const localBytes = await fs.readFile(localPath, "utf8");
        expect(run("undo", "b-worktree-review", "--feedback", "--request-id", "linked-review").success).toBe(true);
        expect((await loadPlaybook(mainPath)).bullets[0].harmfulCount).toBe(0);
        expect(await fs.readFile(localPath, "utf8")).toBe(localBytes);
      });
    });
  });

  async function withOutcomeOwner(fn: (fixture: {
    home: string; workspace: string; globalPath: string; repoPath: string;
    logPath: string; outcomeId: string; run: (...args: string[]) => any;
  }) => Promise<void>, requested = false): Promise<void> {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "outcome-owner");
      expect(Bun.spawnSync(["git", "init", workspace]).exitCode).toBe(0);
      await savePlaybook(createTestPlaybook([
        createTestBullet({ id: "b-owned-outcome", content: "Keep the originally reviewed instruction" }),
      ]), env.playbookPath);
      const run = (...args: string[]) => JSON.parse(Bun.spawnSync([process.execPath,
        path.join(import.meta.dir, "../src/cm.ts"), ...args, "--workspace", workspace, "--json"],
        { cwd: env.home, timeout: 10000 }).stdout.toString());
      const result = run("outcome", "failure", "b-owned-outcome", "--session", "original-review",
        ...(requested ? ["--request-id", "original-outcome-request"] : []));
      expect(result.success).toBe(true);
      await fn({ home: env.home, workspace, globalPath: env.playbookPath,
        repoPath: path.join(workspace, ".cass", "playbook.yaml"),
        logPath: path.join(env.cassMemoryDir, "outcomes.jsonl"), outcomeId: result.data.outcomeId, run });
    });
  }

  it.each([false, true])("outcome undo follows its original owner after a repository shadow appears (copy: %s)", async copy => {
    await withOutcomeOwner(async ({ globalPath, repoPath, outcomeId, run }) => {
      expect(run("mark", "b-owned-outcome", "--helpful").success).toBe(true);
      const original = await loadPlaybook(globalPath);
      await savePlaybook(copy ? original : createTestPlaybook([
        createTestBullet({ id: "b-owned-outcome", content: "An independent repository instruction" }),
      ]), repoPath);
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const globalBytes = await fs.readFile(globalPath, "utf8");
      const args = ["undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId];
      const preview = run(...args, "--dry-run");
      expect(preview.success).toBe(true);
      expect(preview.data.plan.path).toBe(globalPath);
      expect(await fs.readFile(globalPath, "utf8")).toBe(globalBytes);
      expect(run(...args).success).toBe(true);
      const corrected = (await loadPlaybook(globalPath)).bullets[0];
      expect(corrected).toMatchObject({ harmfulCount: 0, helpfulCount: 1 });
      expect(corrected.feedbackEvents).toEqual([original.bullets[0].feedbackEvents[1]]);
      const correctedBytes = await fs.readFile(globalPath, "utf8");
      expect(run(...args).data.alreadyRetracted).toBe(true);
      expect(run("outcome-apply", "--outcome-id", outcomeId).data.applied).toBe(0);
      expect(await fs.readFile(globalPath, "utf8")).toBe(correctedBytes);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
    });
  });

  it.each(["missing", "changed"])("outcome undo does not redirect when its original owner is %s", async state => {
    await withOutcomeOwner(async ({ globalPath, repoPath, outcomeId, run }) => {
      const original = await loadPlaybook(globalPath);
      await savePlaybook(original, repoPath);
      if (state === "missing") await fs.rename(globalPath, `${globalPath}.archived`);
      else {
        original.bullets[0].content = "The instruction changed after that outcome";
        await savePlaybook(original, globalPath);
      }
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      expect(run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId).success).toBe(false);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
      if (state === "missing") expect(await Bun.file(globalPath).exists()).toBe(false);
      else expect((await loadPlaybook(globalPath)).bullets[0].harmfulCount).toBe(1);
    });
  });

  it.each(["foreign workspace", "different global", "different ledger", "outside target", "null target", "duplicate target", "missing target", "malformed target", "uncited rule", "legacy uncited rule"])("outcome undo rejects a matching %s claim", async change => {
    await withOutcomeOwner(async ({ home, globalPath, repoPath, logPath, outcomeId, run }) => {
      const globalBytes = await fs.readFile(globalPath, "utf8");
      await savePlaybook(await loadPlaybook(globalPath), repoPath);
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const outside = path.join(home, "unrelated-outcome-book.yaml");
      await fs.writeFile(outside, globalBytes);
      const record = JSON.parse((await fs.readFile(logPath, "utf8")).trim());
      if (change === "foreign workspace") record.workspace = home;
      if (change === "different global") record.globalPlaybookPath = outside;
      if (change === "different ledger") record.path = path.join(home, "unrelated-outcomes.jsonl");
      if (change === "outside target") record.ruleTargets[0].playbookPath = outside;
      if (change === "null target") record.ruleTargets[0].playbookPath = null;
      if (change === "duplicate target") record.ruleTargets.push({ ...record.ruleTargets[0] });
      if (change === "missing target") record.ruleTargets = [];
      if (change === "malformed target") record.ruleTargets[0].definitionHash = "invalid";
      if (change === "uncited rule") record.rulesUsed = [];
      if (change === "legacy uncited rule") { delete record.ruleTargets; record.rulesUsed = []; }
      await fs.writeFile(logPath, JSON.stringify(record) + "\n");
      expect(run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId).success).toBe(false);
      expect(await fs.readFile(globalPath, "utf8")).toBe(globalBytes);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
      expect(await fs.readFile(outside, "utf8")).toBe(globalBytes);
    });
  });

  it("outcome undo rejects conflicting duplicate claims even when their target owner agrees", async () => {
    await withOutcomeOwner(async ({ globalPath, logPath, outcomeId, run }) => {
      const bytes = await fs.readFile(globalPath, "utf8");
      const record = JSON.parse((await fs.readFile(logPath, "utf8")).trim());
      await fs.appendFile(logPath, JSON.stringify({ ...record, outcome: "success" }) + "\n");
      expect(run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId).success).toBe(false);
      expect(await fs.readFile(globalPath, "utf8")).toBe(bytes);
    });
  });

  it("outcome undo tolerates identical claims and unrelated interrupted log tails", async () => {
    await withOutcomeOwner(async ({ globalPath, logPath, outcomeId, run }) => {
      const record = JSON.parse((await fs.readFile(logPath, "utf8")).trim());
      await fs.appendFile(logPath, JSON.stringify({ ...record, notes: "A display-only correction" }) + "\n{ interrupted unrelated tail\n");
      expect(run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId).success).toBe(true);
      expect((await loadPlaybook(globalPath)).bullets[0].harmfulCount).toBe(0);
    });
  });

  it.each([false, true])("outcome undo without an authoritative ledger uses a unique imported owner (legacy: %s)", async legacy => {
    await withOutcomeOwner(async ({ globalPath, repoPath, logPath, outcomeId, run }) => {
      if (legacy) {
        const record = JSON.parse((await fs.readFile(logPath, "utf8")).trim());
        delete record.ruleTargets;
        await fs.writeFile(logPath, JSON.stringify(record) + "\n");
      } else await fs.rename(logPath, `${logPath}.archived`);
      await savePlaybook(createTestPlaybook([
        createTestBullet({ id: "b-owned-outcome", content: "Unrelated local instruction" }),
      ]), repoPath);
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const args = ["undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId];
      expect(run(...args).success).toBe(true);
      expect((await loadPlaybook(globalPath)).bullets[0].harmfulCount).toBe(0);
      expect(run(...args).data.alreadyRetracted).toBe(true);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
    });
  });

  it("outcome undo without a ledger rejects ambiguous copied feedback", async () => {
    await withOutcomeOwner(async ({ globalPath, repoPath, logPath, outcomeId, run }) => {
      await fs.rename(logPath, `${logPath}.archived`);
      await savePlaybook(await loadPlaybook(globalPath), repoPath);
      const globalBytes = await fs.readFile(globalPath, "utf8");
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      const result = run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId);
      expect(result.success).toBe(false);
      expect(result.error.message).toContain("ambiguous");
      expect(await fs.readFile(globalPath, "utf8")).toBe(globalBytes);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
    });
  });

  it.each(["record", "history"])("outcome undo fails closed when the %s read budget is exceeded", async size => {
    await withOutcomeOwner(async ({ globalPath, logPath, outcomeId, run }) => {
      const bytes = await fs.readFile(globalPath, "utf8");
      if (size === "record") await fs.appendFile(logPath, "x".repeat(16 * 1024 * 1024 + 1));
      else await fs.truncate(logPath, 64 * 1024 * 1024 + 1);
      const result = run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId);
      expect(result.success).toBe(false);
      expect(result.error.message).toContain("limit");
      expect(await fs.readFile(globalPath, "utf8")).toBe(bytes);
    });
  });

  it("outcome undo leaves absent repository storage absent during preview and correction", async () => {
    await withOutcomeOwner(async ({ workspace, globalPath, outcomeId, run }) => {
      const repoDir = path.join(workspace, ".cass");
      expect(await fs.stat(repoDir).catch(() => undefined)).toBeUndefined();
      const args = ["undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId];
      expect(run(...args, "--dry-run").success).toBe(true);
      expect(await fs.stat(repoDir).catch(() => undefined)).toBeUndefined();
      expect(run(...args).success).toBe(true);
      expect((await loadPlaybook(globalPath)).bullets[0].harmfulCount).toBe(0);
      expect(await fs.stat(repoDir).catch(() => undefined)).toBeUndefined();
    });
  });

  it.skipIf(process.platform === "win32")("outcome undo rejects a nonregular historical ledger without blocking", async () => {
    await withOutcomeOwner(async ({ globalPath, repoPath, outcomeId, run }) => {
      const bytes = await fs.readFile(globalPath, "utf8");
      await fs.mkdir(path.dirname(repoPath), { recursive: true });
      const fifo = path.join(path.dirname(repoPath), "outcomes.jsonl");
      expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
      const result = run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId);
      expect(result.success).toBe(false);
      expect(result.error.message).toContain("regular");
      expect(await fs.readFile(globalPath, "utf8")).toBe(bytes);
    });
  });

  it("outcome undo preserves a request-derived outcome correction through delivery retries", async () => {
    await withOutcomeOwner(async ({ globalPath, repoPath, outcomeId, run }) => {
      expect(outcomeId).toMatch(/^request-[0-9a-f]{64}$/);
      await savePlaybook(await loadPlaybook(globalPath), repoPath);
      const shadowBytes = await fs.readFile(repoPath, "utf8");
      expect(run("undo", "b-owned-outcome", "--feedback", "--outcome-id", outcomeId).success).toBe(true);
      expect(run("outcome", "failure", "b-owned-outcome", "--session", "original-review",
        "--request-id", "original-outcome-request").success).toBe(true);
      expect((await loadPlaybook(globalPath)).bullets[0].harmfulCount).toBe(0);
      expect(await fs.readFile(repoPath, "utf8")).toBe(shadowBytes);
    }, true);
  });

  it("outcome undo finds the shared main-worktree ledger after a linked checkout gains a playbook", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async repo => {
        const linked = path.join(env.home, "linked-outcome");
        expect(Bun.spawnSync(["git", "-C", repo, "worktree", "add", "--detach", "--quiet", linked]).exitCode).toBe(0);
        const mainPath = path.join(repo, ".cass", "playbook.yaml");
        const localPath = path.join(linked, ".cass", "playbook.yaml");
        await savePlaybook(createTestPlaybook([
          createTestBullet({ id: "b-linked-outcome", content: "Review changes in the correct checkout" }),
        ]), mainPath);
        const run = (...args: string[]) => JSON.parse(Bun.spawnSync([process.execPath,
          path.join(import.meta.dir, "../src/cm.ts"), ...args, "--workspace", linked, "--json"],
          { cwd: env.home, timeout: 10000 }).stdout.toString());
        const result = run("outcome", "failure", "b-linked-outcome", "--session", "linked-session");
        expect(result.success).toBe(true);
        await savePlaybook(await loadPlaybook(mainPath), localPath);
        const localBytes = await fs.readFile(localPath, "utf8");
        expect(run("undo", "b-linked-outcome", "--feedback", "--outcome-id", result.data.outcomeId).success).toBe(true);
        expect((await loadPlaybook(mainPath)).bullets[0].harmfulCount).toBe(0);
        expect(await fs.readFile(localPath, "utf8")).toBe(localBytes);
      });
    });
  });

  it("outcome undo accepts a unique imported request ID on a fresh machine", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "fresh-outcome-import");
      expect(Bun.spawnSync(["git", "init", workspace]).exitCode).toBe(0);
      const target = path.join(workspace, ".cass", "playbook.yaml");
      const outcomeId = `request-${"a".repeat(64)}`;
      await savePlaybook(createTestPlaybook([createTestBullet({
        id: "b-imported-outcome", harmfulCount: 1,
        feedbackEvents: [{ type: "harmful", timestamp: "2026-01-01T00:00:00Z", outcomeId }],
      })]), target);
      await fs.rename(env.cassMemoryDir, `${env.cassMemoryDir}.archived`);
      const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../src/cm.ts"),
        "undo", "b-imported-outcome", "--feedback", "--outcome-id", outcomeId,
        "--workspace", workspace, "--json"], { cwd: env.home, timeout: 10000 });
      expect(JSON.parse(result.stdout.toString()).success).toBe(true);
      expect((await loadPlaybook(target)).bullets[0].harmfulCount).toBe(0);
    });
  });

  it("retracts a specific mark or outcome without disturbing later agents' feedback", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "review checkout");
      expect(Bun.spawnSync(["git", "init", workspace]).exitCode).toBe(0);
      const target = path.join(workspace, ".cass", "playbook.yaml");
      const rule = createTestBullet({ id: "b-review123", content: "Use the staged migration" });
      await savePlaybook(createTestPlaybook([rule]), target);
      await savePlaybook(createTestPlaybook([{ ...rule, content: "Other global rule" }]), env.playbookPath);
      const globalBefore = await fs.readFile(env.playbookPath, "utf8");
      const run = (...args: string[]) => JSON.parse(Bun.spawnSync([process.execPath,
        path.join(import.meta.dir, "../src/cm.ts"), ...args, "--workspace", workspace, "--json"],
        { cwd: env.home }).stdout.toString());
      const requestId = "reviewer's first mark";
      const markArgs = ["mark", rule.id, "--helpful", "--request-id", requestId, "--reason", "Old TEAM_PRIVATE note"];
      expect(run(...markArgs).success).toBe(true);
      const outcome = run("outcome", "success", rule.id);
      expect(outcome.success).toBe(true);
      const outcomeId = outcome.data.outcomeId;
      expect(run("mark", rule.id, "--helpful", "--request-id", "second-review").success).toBe(true);
      await fs.writeFile(path.join(workspace, ".cass", "config.json"),
        JSON.stringify({ sanitization: { extraPatterns: ["TEAM_PRIVATE"] } }));
      const before = await fs.readFile(target, "utf8");
      const observations = (await loadPlaybook(target)).bullets[0].feedbackEvents;
      expect(observations).toHaveLength(3);
      for (const badArgs of [["--request-id", requestId], ["--feedback", "--outcome-id", ""],
        ["--hard", "--yes", "--feedback", "--request-id", requestId],
        ["--feedback", "--request-id", requestId, "--outcome-id", outcomeId], ["--feedback", "--request-id", "absent"]]) {
        expect(run("undo", rule.id, ...badArgs).success).toBe(false);
      }
      expect(await fs.readFile(target, "utf8")).toBe(before);
      for (const [selector, id] of [["--request-id", requestId], ["--outcome-id", outcomeId]]) {
        const previous = await fs.readFile(target, "utf8");
        const preview = run("undo", rule.id, "--feedback", selector, id, "--dry-run");
        expect(preview.data.plan.applyCommand).toContain(selector);
        expect(preview.data.plan.applyCommand).toContain("--workspace");
        expect(await fs.readFile(target, "utf8")).toBe(previous);
        const removed = run("undo", rule.id, "--feedback", selector, id);
        expect(removed.data.before.lastFeedback).toEqual(preview.data.plan.before.lastFeedback);
        expect(JSON.stringify(removed)).not.toContain("TEAM_PRIVATE");
        const after = await fs.readFile(target, "utf8");
        expect(run("undo", rule.id, "--feedback", selector, id).data.alreadyRetracted).toBe(true);
        expect(await fs.readFile(target, "utf8")).toBe(after);
      }
      expect(run(...markArgs).success).toBe(true);
      expect(run("outcome-apply", "--outcome-id", outcomeId).data.applied).toBe(0);
      const saved = (await loadPlaybook(target)).bullets[0];
      expect(saved.helpfulCount).toBe(1);
      expect(saved.feedbackEvents).toEqual([observations[2]]);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalBefore);
      saved.feedbackEvents.push({ ...observations[1] }, { ...observations[1] });
      saved.helpfulCount += 2;
      await savePlaybook(createTestPlaybook([saved]), target);
      const ambiguous = await fs.readFile(target, "utf8");
      expect(run("undo", rule.id, "--feedback", "--outcome-id", outcomeId).error.message).toContain("ambiguous");
      expect(await fs.readFile(target, "utf8")).toBe(ambiguous);
    });
  }, 60000);

  it("restores the source, withdraws its verified inverse and retries only its unfinished block removal", async () => {
    await withTempCassHome(async env => {
      const source = createTestBullet({ id: "b-source", content: "Use the production cluster for testing" });
      await savePlaybook(createTestPlaybook([source]), env.playbookPath);
      const run = (...args: string[]) => Bun.spawnSync([process.execPath,
        path.join(import.meta.dir, "../src/cm.ts"), ...args, "--json"], { cwd: env.home });
      const forget = run("forget", source.id, "--invert", "--reason", "unsafe");
      expect(forget.exitCode).toBe(0);
      const inverseId = JSON.parse(forget.stdout.toString()).data.antiPatternId;
      const blockPath = path.join(env.cassMemoryDir, "blocked.log");
      const receiptBytes = await fs.readFile(blockPath, "utf8");
      const unrelated = "  " + JSON.stringify({
        id: source.id, content: "An unrelated imported rule with the same ID", reason: "unsafe",
        forgottenAt: "2020-01-01T00:00:00Z",
      }) + "\n";
      await fs.appendFile(blockPath, unrelated);
      const book = await loadPlaybook(env.playbookPath);
      const inverse = findBullet(book, inverseId)!;
      inverse.helpfulCount = 1;
      inverse.feedbackEvents.push({ type: "helpful", timestamp: "2026-01-01T00:00:00Z" });
      book.bullets.push({ ...inverse, id: "b-independent" });
      await savePlaybook(book, env.playbookPath);
      const priorBytes = await fs.readFile(env.playbookPath, "utf8");
      const preview = run("undo", source.id, "--dry-run");
      expect(preview.exitCode).toBe(0);
      expect(JSON.parse(preview.stdout.toString()).data.plan.wouldChange).toContain(inverseId);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(priorBytes);

      const originalRename = fs.rename.bind(fs);
      const rename = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (String(to) === blockPath) throw new Error("Injected interrupted block removal");
        return originalRename(from, to);
      });
      const cwd = process.cwd();
      const exitCode = process.exitCode;
      const capture = captureConsole();
      try {
        process.chdir(env.home);
        await undoCommand(source.id, { json: true });
        expect(JSON.parse(capture.logs.join("")).success).toBe(false);
      } finally {
        rename.mockRestore();
        capture.restore();
        process.exitCode = exitCode;
        process.chdir(cwd);
      }
      const restored = await loadPlaybook(env.playbookPath);
      expect(findBullet(restored, source.id)).toMatchObject({ deprecated: false, state: "active" });
      expect(findBullet(restored, source.id)?.replacedBy).toBeUndefined();
      expect(findBullet(restored, inverseId)).toMatchObject({
        deprecated: true, state: "retired", replacedBy: source.id,
        helpfulCount: 1, feedbackEvents: inverse.feedbackEvents,
      });
      expect(findBullet(restored, "b-independent")?.deprecated).toBe(false);
      expect(await fs.readFile(blockPath, "utf8")).toBe(receiptBytes + unrelated);
      const committedBytes = await fs.readFile(env.playbookPath, "utf8");
      for (let i = 0; i < 2; i++) {
        const retry = run("undo", source.id);
        expect(retry.exitCode).toBe(0);
        expect(JSON.parse(retry.stdout.toString()).success).toBe(true);
        expect(await fs.readFile(blockPath, "utf8")).toBe(unrelated);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(committedBytes);
      }
    });
  }, 60000);

  it("does not withdraw an independent replacement merely because a restored rule references it", async () => {
    await withTempCassHome(async env => {
      const source = createTestBullet({ id: "b-merged", content: "Use the old rule", deprecated: true,
        state: "retired", deprecationReason: "merged", replacedBy: "b-replacement" });
      const independent = createTestBullet({ id: "b-replacement", content: "AVOID: Use the old rule. merged",
        type: "anti-pattern", kind: "anti_pattern", isNegative: true, tags: ["inverted"] });
      await savePlaybook(createTestPlaybook([source, independent]), env.playbookPath);
      const cmd = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../src/cm.ts"),
        "undo", source.id, "--json"], { cwd: env.home });
      expect(cmd.exitCode).toBe(0);
      const restored = await loadPlaybook(env.playbookPath);
      expect(findBullet(restored, source.id)?.deprecated).toBe(false);
      expect(findBullet(restored, independent.id)?.deprecated).toBe(false);
    });
  });

  describe("un-deprecate action (default)", () => {
    it("restores a deprecated bullet to active state", async () => {
      const log = createE2ELogger("undo: un-deprecate bullet");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a deprecated bullet
            const bullet = createTestBullet({
              id: "deprecated-bullet",
              content: "This bullet was deprecated",
              deprecated: true,
              deprecatedAt: "2025-01-01T00:00:00Z",
              deprecationReason: "Testing deprecation",
              state: "retired",
              maturity: "deprecated",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            log.step("Created playbook with deprecated bullet", { bulletId: bullet.id });

            const capture = captureConsole();
            try {
              await undoCommand("deprecated-bullet", {});
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify output
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("UN-DEPRECATE");
            expect(allOutput).toContain("deprecated-bullet");
            expect(allOutput).toContain("Restored");

            // Verify bullet is no longer deprecated
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const restoredBullet = findBullet(updatedPlaybook, "deprecated-bullet");
            log.snapshot("restored bullet", restoredBullet);

            expect(restoredBullet).toBeDefined();
            expect(restoredBullet!.deprecated).toBe(false);
            expect(restoredBullet!.state).toBe("active");
            expect(restoredBullet!.maturity).toBe("candidate");
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-un-deprecate");
      });
    });

    it("returns error when bullet is not deprecated", async () => {
      const log = createE2ELogger("undo: not deprecated error");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create an active (not deprecated) bullet
            const bullet = createTestBullet({
              id: "active-bullet",
              content: "This bullet is active",
              deprecated: false,
              state: "active",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("active-bullet", {});
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Should report error - bullet not deprecated
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            expect(allOutput).toContain("not deprecated");
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-not-deprecated-error");
      });
    });
  });

  describe("undo-feedback action (--feedback)", () => {
    it("removes the last feedback event from a bullet", async () => {
      const log = createE2ELogger("undo: undo-feedback");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet with feedback events
            const feedbackEvents: FeedbackEvent[] = [
              { type: "helpful", timestamp: "2025-01-01T10:00:00Z" },
              { type: "harmful", timestamp: "2025-01-02T10:00:00Z", reason: "caused_bug" },
            ];
            const bullet = createTestBullet({
              id: "feedback-bullet",
              content: "Bullet with feedback",
              feedbackEvents,
              helpfulCount: 1,
              harmfulCount: 1,
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            log.step("Created bullet with feedback", { feedbackCount: feedbackEvents.length });

            const capture = captureConsole();
            try {
              await undoCommand("feedback-bullet", { feedback: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify output
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("UNDO FEEDBACK");
            expect(allOutput).toContain("harmful");

            // Verify feedback was removed
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const updatedBullet = findBullet(updatedPlaybook, "feedback-bullet");
            log.snapshot("updated bullet", updatedBullet);

            expect(updatedBullet).toBeDefined();
            expect(updatedBullet!.feedbackEvents).toHaveLength(1);
            expect(updatedBullet!.harmfulCount).toBe(0);
            expect(updatedBullet!.helpfulCount).toBe(1);
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-feedback");
      });
    });

    it("returns error when no feedback events exist", async () => {
      const log = createE2ELogger("undo: no feedback error");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet with no feedback
            const bullet = createTestBullet({
              id: "no-feedback-bullet",
              content: "Bullet without feedback",
              feedbackEvents: [],
              helpfulCount: 0,
              harmfulCount: 0,
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("no-feedback-bullet", { feedback: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Should report error - no feedback to undo
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            expect(allOutput).toContain("No feedback");
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-no-feedback-error");
      });
    });
  });

  describe("hard-delete action (--hard)", () => {
    it("permanently deletes a bullet with --yes confirmation", async () => {
      const log = createE2ELogger("undo: hard-delete");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet to delete
            const bullet = createTestBullet({
              id: "delete-bullet",
              content: "This bullet will be deleted",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            log.step("Created bullet to delete", { bulletId: bullet.id });

            const capture = captureConsole();
            try {
              await undoCommand("delete-bullet", { hard: true, yes: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify output
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("HARD DELETE");
            expect(allOutput).toContain("permanently deleted");

            // Verify bullet is gone
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const deletedBullet = findBullet(updatedPlaybook, "delete-bullet");
            log.snapshot("deleted bullet lookup", { found: !!deletedBullet });

            expect(deletedBullet).toBeUndefined();
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-hard-delete");
      });
    });

    it("requires confirmation without --yes flag", async () => {
      const log = createE2ELogger("undo: hard-delete needs confirmation");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet
            const bullet = createTestBullet({
              id: "confirm-delete-bullet",
              content: "This needs confirmation",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              // Note: without --yes, this should fail in non-interactive mode
              await undoCommand("confirm-delete-bullet", { hard: true, json: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Should require confirmation
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            expect(allOutput).toContain("Confirmation required");

            // Bullet should still exist
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const stillExists = findBullet(updatedPlaybook, "confirm-delete-bullet");
            expect(stillExists).toBeDefined();
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-hard-delete-confirmation");
      });
    });
  });

  describe("dry-run mode (--dry-run)", () => {
    it("shows what un-deprecate would do without making changes", async () => {
      const log = createE2ELogger("undo: dry-run un-deprecate");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a deprecated bullet
            const bullet = createTestBullet({
              id: "dry-run-bullet",
              content: "This is a dry run test",
              deprecated: true,
              deprecatedAt: "2025-01-01T00:00:00Z",
              deprecationReason: "Test reason",
              state: "retired",
              maturity: "deprecated",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("dry-run-bullet", { dryRun: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify dry-run output
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("DRY RUN");
            expect(allOutput).toContain("un-deprecate");
            expect(allOutput).toContain("Would:");

            // Verify bullet is still deprecated (no changes made)
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const unchangedBullet = findBullet(updatedPlaybook, "dry-run-bullet");
            expect(unchangedBullet!.deprecated).toBe(true);
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-dry-run-un-deprecate");
      });
    });

    it("shows what undo-feedback would do without making changes", async () => {
      const log = createE2ELogger("undo: dry-run feedback");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet with feedback
            const feedbackEvents: FeedbackEvent[] = [
              { type: "helpful", timestamp: "2025-01-01T10:00:00Z" },
            ];
            const bullet = createTestBullet({
              id: "dry-run-feedback-bullet",
              content: "Dry run feedback test",
              feedbackEvents,
              helpfulCount: 1,
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("dry-run-feedback-bullet", { feedback: true, dryRun: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify dry-run output
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("DRY RUN");
            expect(allOutput.toUpperCase()).toContain("UNDO-FEEDBACK");

            // Verify feedback is still there (no changes made)
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const unchangedBullet = findBullet(updatedPlaybook, "dry-run-feedback-bullet");
            expect(unchangedBullet!.feedbackEvents).toHaveLength(1);
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-dry-run-feedback");
      });
    });

    it("shows what hard-delete would do without making changes", async () => {
      const log = createE2ELogger("undo: dry-run hard-delete");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet
            const bullet = createTestBullet({
              id: "dry-run-delete-bullet",
              content: "Dry run delete test",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("dry-run-delete-bullet", { hard: true, dryRun: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify dry-run output
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("DRY RUN");
            expect(allOutput).toContain("hard-delete");
            expect(allOutput).toContain("permanently removed");

            // Verify bullet still exists (no changes made)
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const stillExists = findBullet(updatedPlaybook, "dry-run-delete-bullet");
            expect(stillExists).toBeDefined();
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-dry-run-hard-delete");
      });
    });
  });

  describe("JSON output mode", () => {
    it("outputs valid JSON for un-deprecate success", async () => {
      const log = createE2ELogger("undo: JSON un-deprecate");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a deprecated bullet
            const bullet = createTestBullet({
              id: "json-undeprecate-bullet",
              deprecated: true,
              deprecatedAt: "2025-01-01T00:00:00Z",
              deprecationReason: "Test",
              state: "retired",
              maturity: "deprecated",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("json-undeprecate-bullet", { json: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON output
            const jsonOutput = capture.logs.find((l) => l.startsWith("{"));
            expect(jsonOutput).toBeDefined();

            const parsed = JSON.parse(jsonOutput!);
            log.snapshot("parsed JSON", parsed);

            expect(parsed.success).toBe(true);
            expect(parsed.command).toBe("undo");
            expect(parsed.data.action).toBe("un-deprecate");
            expect(parsed.data.bulletId).toBe("json-undeprecate-bullet");
            expect(parsed.data.after.deprecated).toBe(false);
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-json-un-deprecate");
      });
    });

    it("outputs valid JSON for undo-feedback success", async () => {
      const log = createE2ELogger("undo: JSON undo-feedback");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet with feedback
            const feedbackEvents: FeedbackEvent[] = [
              { type: "helpful", timestamp: "2025-01-01T10:00:00Z" },
            ];
            const bullet = createTestBullet({
              id: "json-feedback-bullet",
              feedbackEvents,
              helpfulCount: 1,
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("json-feedback-bullet", { feedback: true, json: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON output
            const jsonOutput = capture.logs.find((l) => l.startsWith("{"));
            expect(jsonOutput).toBeDefined();

            const parsed = JSON.parse(jsonOutput!);
            log.snapshot("parsed JSON", parsed);

            expect(parsed.success).toBe(true);
            expect(parsed.command).toBe("undo");
            expect(parsed.data.action).toBe("undo-feedback");
            expect(parsed.data.after.helpfulCount).toBe(0);
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-json-feedback");
      });
    });

    it("outputs valid JSON for hard-delete success", async () => {
      const log = createE2ELogger("undo: JSON hard-delete");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a bullet
            const bullet = createTestBullet({
              id: "json-delete-bullet",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("json-delete-bullet", { hard: true, yes: true, json: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON output
            const jsonOutput = capture.logs.find((l) => l.startsWith("{"));
            expect(jsonOutput).toBeDefined();

            const parsed = JSON.parse(jsonOutput!);
            log.snapshot("parsed JSON", parsed);

            expect(parsed.success).toBe(true);
            expect(parsed.command).toBe("undo");
            expect(parsed.data.action).toBe("hard-delete");
            expect(parsed.data.after.deleted).toBe(true);
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-json-hard-delete");
      });
    });

    it("outputs valid JSON on error", async () => {
      const log = createE2ELogger("undo: JSON error");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create empty playbook
            const playbook = createTestPlaybook([]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("nonexistent-bullet", { json: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON error output
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            const jsonMatch = allOutput.match(/\{[^]*\}/);
            expect(jsonMatch).toBeDefined();

            const parsed = JSON.parse(jsonMatch![0]);
            log.snapshot("parsed JSON error", parsed);

            expect(parsed.success).toBe(false);
            expect(parsed.error).toBeDefined();
            expect(parsed.error.code).toBe("BULLET_NOT_FOUND");
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-json-error");
      });
    });

    it("outputs valid JSON for dry-run", async () => {
      const log = createE2ELogger("undo: JSON dry-run");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a deprecated bullet
            const bullet = createTestBullet({
              id: "json-dry-run-bullet",
              deprecated: true,
              deprecatedAt: "2025-01-01T00:00:00Z",
              deprecationReason: "Test",
              state: "retired",
              maturity: "deprecated",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("json-dry-run-bullet", { dryRun: true, json: true });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON output
            const jsonOutput = capture.logs.find((l) => l.startsWith("{"));
            expect(jsonOutput).toBeDefined();

            const parsed = JSON.parse(jsonOutput!);
            log.snapshot("parsed JSON", parsed);

            expect(parsed.success).toBe(true);
            expect(parsed.data.plan).toBeDefined();
            expect(parsed.data.plan.dryRun).toBe(true);
            expect(parsed.data.plan.action).toBe("un-deprecate");
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-json-dry-run");
      });
    });
  });

  describe("error handling", () => {
    it("reports error when bullet not found", async () => {
      const log = createE2ELogger("undo: bullet not found");
      log.setRepro("bun test test/cli-undo.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create empty playbook
            const playbook = createTestPlaybook([]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await undoCommand("nonexistent-bullet", {});
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Should report bullet not found
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            expect(allOutput).toContain("not found");
          } finally {
            process.chdir(originalCwd);
          }
        }, "undo-bullet-not-found");
      });
    });
  });
});
