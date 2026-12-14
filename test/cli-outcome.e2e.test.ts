/**
 * E2E Tests for CLI outcome/outcome-apply commands.
 *
 * Covers:
 * - JSON success for outcome recording
 * - JSON error for invalid input
 * - outcome-apply soft success when session not found
 * - outcome-apply applying a logged outcome
 */
import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs/promises";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateContextResult } from "../src/commands/context.js";
import { applyOutcomeLogCommand, outcomeCommand } from "../src/commands/outcome.js";
import { __test as serveTest } from "../src/commands/serve.js";
import { loadConfig } from "../src/config.js";
import { applyOutcomeFeedback, type OutcomeRecord } from "../src/outcome.js";
import { findBullet, loadPlaybook, savePlaybook } from "../src/playbook.js";
import { createE2ELogger } from "./helpers/e2e-logger.js";
import { createTestBullet, createTestConfig, createTestPlaybook } from "./helpers/factories.js";
import { withTempCassHome } from "./helpers/temp.js";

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

async function withCwd<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  process.chdir(cwd);
  try {
    return await fn();
  } finally {
    process.chdir(originalCwd);
  }
}

const SHARED_OUTCOME_RULE = "b-shared-outcome";

function runGit(...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

async function withOutcomeWorkspaces(run: (env: {
  home: string;
  launch: string;
  requested: string;
  launchPlaybook: string;
  requestedPlaybook: string;
  globalPlaybook: string;
}) => Promise<void>): Promise<void> {
  await withTempCassHome(async (env) => {
    const previousMemoryHome = process.env.CASS_MEMORY_HOME;
    const previousExitCode = process.exitCode;
    process.env.CASS_MEMORY_HOME = env.cassMemoryDir;
    try {
      const launch = path.join(env.home, "launch-project");
      const requested = path.join(env.home, "requested project");
      runGit("init", "--quiet", launch);
      runGit("init", "--quiet", requested);
      const launchPlaybook = path.join(launch, ".cass", "playbook.yaml");
      const requestedPlaybook = path.join(requested, ".cass", "playbook.yaml");
      await savePlaybook(createTestPlaybook([createTestBullet({
        id: SHARED_OUTCOME_RULE, content: "Run shared global migration checks",
      })]), env.playbookPath);
      for (const [target, content] of [
        [launchPlaybook, "Run alpha migration checks"],
        [requestedPlaybook, "Run beta migration checks"],
      ]) {
        await savePlaybook(createTestPlaybook([createTestBullet({
          id: SHARED_OUTCOME_RULE, content, scope: "workspace",
        })]), target);
      }
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        semanticSearchEnabled: false,
      })));
      await withCwd(launch, () => run({
        home: env.home, launch, requested, launchPlaybook, requestedPlaybook,
        globalPlaybook: env.playbookPath,
      }));
    } finally {
      process.exitCode = previousExitCode;
      if (previousMemoryHome === undefined) delete process.env.CASS_MEMORY_HOME;
      else process.env.CASS_MEMORY_HOME = previousMemoryHome;
    }
  }, "outcome-workspaces");
}

async function callOutcomeTool(args: Record<string, unknown>): Promise<OutcomeRecord & {
  feedback: { status: string; applied?: number; missing?: string[] };
}> {
  const response = await serveTest.routeRequest({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cm_outcome", arguments: args },
  });
  expect("error" in response).toBe(false);
  if ("error" in response) throw new Error(response.error.message);
  expect(response.result.isError).not.toBe(true);
  return JSON.parse((response.result as any).content[0].text);
}

async function replayOutcomeTool(args: Record<string, unknown>, expectError = false): Promise<any> {
  const response = await serveTest.routeRequest({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cm_outcome_apply", arguments: args },
  });
  expect("error" in response).toBe(false);
  if ("error" in response) throw new Error(response.error.message);
  expect(response.result.isError === true).toBe(expectError);
  const payload = JSON.parse(response.result.content[0].text);
  expect(response.result.structuredContent).toEqual(payload);
  return payload;
}

async function withChangedGlobalOutcome(run: (fixture: {
  home: string; launch: string; workspace: string; globalPlaybook: string;
  replacement: string; record: OutcomeRecord;
}) => Promise<void>): Promise<void> {
  await withOutcomeWorkspaces(async ({ home, launch, globalPlaybook }) => {
    const workspace = path.join(home, "plain-owner-workspace");
    await mkdir(workspace);
    const record = await callOutcomeTool({
      sessionId: "recorded-global-owner", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], workspace, apply: false,
    });
    expect(record.globalPlaybookPath).toBe(globalPlaybook);
    const replacement = path.join(home, "other global playbook.yaml");
    await savePlaybook(createTestPlaybook([createTestBullet({
      id: SHARED_OUTCOME_RULE, content: "Use an unrelated profile's migration procedure",
    })]), replacement);
    await writeFile(path.join(path.dirname(globalPlaybook), "config.json"), JSON.stringify(createTestConfig({
      playbookPath: replacement, cassPath: "/__missing__/cass", semanticSearchEnabled: false,
    })));
    await run({ home, launch, workspace, globalPlaybook, replacement, record });
  });
}

function runOutcomeCli(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync([
    process.execPath, path.join(import.meta.dir, "..", "src", "cm.ts"), ...args, "--json",
  ], { cwd, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  return { result, payload: JSON.parse(result.stdout.toString()) };
}

async function feedbackCount(playbookPath: string): Promise<number> {
  return (await loadPlaybook(playbookPath)).bullets[0].helpfulCount;
}

describe("E2E: CLI outcome commands", () => {
  it("records outcome and updates playbook (json)", async () => {
    const log = createE2ELogger("outcome: json success");
    log.setRepro("bun test test/cli-outcome.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        await withCwd(env.home, async () => {
          const bullet = createTestBullet({ id: "b-outcome-1" });
          const playbook = createTestPlaybook([bullet]);
          await savePlaybook(playbook, env.playbookPath);

          const capture = captureConsole();
          try {
            await outcomeCommand({
              status: "success",
              rules: "b-outcome-1",
              duration: 120,
              errors: 0,
              text: "Thanks, that worked",
              json: true,
            });
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          const payload = JSON.parse(output);
          log.snapshot("json-output", payload);

          expect(payload.success).toBe(true);
          expect(payload.command).toBe("outcome");
          expect(payload.data.applied).toBe(1);
          expect(payload.data.type).toBe("helpful");
          expect(payload.data.sentiment).toBe("positive");

          const updated = await loadPlaybook(env.playbookPath);
          const updatedBullet = findBullet(updated, "b-outcome-1");
          expect(updatedBullet).toBeDefined();
          expect(updatedBullet!.helpfulCount).toBe(1);
          expect(updatedBullet!.feedbackEvents?.length).toBe(1);
        });
      }, "outcome-json-success");
    });
  });

  it("returns JSON error when rules are missing", async () => {
    const log = createE2ELogger("outcome: json error");
    log.setRepro("bun test test/cli-outcome.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        await withCwd(env.home, async () => {
          const originalExitCode = process.exitCode;
          process.exitCode = 0;

          const capture = captureConsole();
          try {
            await outcomeCommand({
              status: "success",
              rules: "  ",
              json: true,
            });
          } finally {
            capture.restore();
            process.exitCode = originalExitCode;
          }

          const allOutput = [...capture.logs, ...capture.errors].join("\n");
          const jsonMatch = allOutput.match(/\{[^]*\}/);
          expect(jsonMatch).toBeDefined();

          const payload = JSON.parse(jsonMatch![0]);
          log.snapshot("json-error", payload);

          expect(payload.success).toBe(false);
          expect(payload.command).toBe("outcome");
          expect(payload.error?.code).toBe("MISSING_REQUIRED");
        });
      }, "outcome-json-error");
    });
  });

  it("outcome-apply reports no outcomes for session (json)", async () => {
    const log = createE2ELogger("outcome-apply: no session outcomes");
    log.setRepro("bun test test/cli-outcome.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        await withCwd(env.home, async () => {
          const capture = captureConsole();
          try {
            await applyOutcomeLogCommand({ session: "missing-session", json: true });
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          const payload = JSON.parse(output);
          log.snapshot("json-output", payload);

          expect(payload.success).toBe(true);
          expect(payload.command).toBe("outcome-apply");
          expect(payload.effect).toBe(false);
          expect(String(payload.reason)).toContain("No outcomes found for session missing-session");
        });
      }, "outcome-apply-missing-session");
    });
  });

  it("outcome-apply applies logged outcomes to playbook (json)", async () => {
    const log = createE2ELogger("outcome-apply: json success");
    log.setRepro("bun test test/cli-outcome.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        await withCwd(env.home, async () => {
          const bullet = createTestBullet({ id: "b-outcome-apply" });
          const playbook = createTestPlaybook([bullet]);
          await savePlaybook(playbook, env.playbookPath);

          const logPath = path.join(env.cassMemoryDir, "outcomes.jsonl");
          const record = {
            sessionId: "session-apply-1",
            outcome: "success",
            rulesUsed: ["b-outcome-apply"],
            recordedAt: "2026-01-01T00:00:00.000Z",
            path: logPath,
          };
          const unrelated = { ...record, sessionId: "other-session", outcome: "failure" };
          await writeFile(logPath, [record, unrelated].map(value => JSON.stringify(value)).join("\n") + "\n", "utf-8");

          const capture = captureConsole();
          try {
            await applyOutcomeLogCommand({ session: "session-apply-1", limit: 1, json: true });
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          const payload = JSON.parse(output);
          log.snapshot("json-output", payload);

          expect(payload.success).toBe(true);
          expect(payload.command).toBe("outcome-apply");
          expect(payload.data.applied).toBe(1);
          expect(payload.data.missing).toEqual([]);

          const updated = await loadPlaybook(env.playbookPath);
          const updatedBullet = findBullet(updated, "b-outcome-apply");
          expect(updatedBullet).toBeDefined();
          expect(updatedBullet!.helpfulCount).toBe(1);
          expect(updatedBullet!.feedbackEvents?.length).toBe(1);
        });
      }, "outcome-apply-json-success");
    });
  });
});

describe("E2E: outcome workspace ownership", () => {
  it("MCP learns in the requested workspace immediately, and CLI replay does not count it twice", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      await writeFile(path.join(requested, ".cass", "config.json"), JSON.stringify({
        scoring: { minFeedbackForActive: 1, minHelpfulForProven: 1 },
        sanitization: { extraPatterns: ["WORKSPACE_B_SECRET"] },
      }));
      const context = await generateContextResult("Run beta migration checks", { workspace: requested, history: 0 });
      expect(context.result.relevantBullets.map(b => b.content)).toEqual(["Run beta migration checks"]);
      const record = await callOutcomeTool({
        sessionId: "requested-session", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE],
        workspace: path.relative(launch, requested), notes: "WORKSPACE_B_SECRET",
      });
      expect(record.workspace).toBe(requested);
      expect(record.path).toBe(path.join(requested, ".cass", "outcomes.jsonl"));
      expect(record.notes).not.toContain("WORKSPACE_B_SECRET");
      expect(await Bun.file(path.join(launch, ".cass", "outcomes.jsonl")).exists()).toBe(false);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(record.feedback).toMatchObject({ status: "applied", applied: 1, missing: [] });

      const { result, payload } = runOutcomeCli(launch, "outcome-apply", "--workspace", requested, "--session", "requested-session");
      expect(result.exitCode).toBe(0);
      expect(payload.data.applied).toBe(0);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      const learned = (await loadPlaybook(requestedPlaybook)).bullets[0];
      expect(learned.helpfulCount).toBe(1);
      expect(learned.maturity).toBe("proven");
      const replay = await applyOutcomeFeedback(record, await loadConfig());
      expect(replay.applied).toBe(0);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
    });
  });

  it("the CLI records and applies a relative --workspace path containing spaces", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      const { result, payload } = runOutcomeCli(launch, "outcome", "success", SHARED_OUTCOME_RULE,
        "--workspace", path.relative(launch, requested), "--session", "cli-workspace");
      expect(result.exitCode).toBe(0);
      expect(payload.success).toBe(true);
      expect(payload.data.applied).toBe(1);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      const log = await readFile(path.join(requested, ".cass", "outcomes.jsonl"), "utf8");
      expect(JSON.parse(log).workspace).toBe(requested);
      const replay = runOutcomeCli(launch, "outcome-apply", "--workspace", requested);
      expect(replay.result.exitCode).toBe(0);
      expect(replay.payload.data.applied).toBe(0);
    });
  });

  it("the CLI grades a session's logged briefing without a manual list of rule IDs", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, launchPlaybook, requestedPlaybook }) => {
      const sessionArgs = ["--workspace", requested, "--session", "logged-cli-session"];
      const briefing = runOutcomeCli(launch, "context", "Run beta migration checks", "--no-history",
        "--log-context", ...sessionArgs);
      expect(briefing.result.exitCode).toBe(0);
      const { result, payload } = runOutcomeCli(launch, "outcome", "success", ...sessionArgs);
      expect(result.exitCode).toBe(0);
      expect(payload.data).toMatchObject({ applied: 1, type: "helpful", missing: [] });
      const record = JSON.parse(await readFile(path.join(requested, ".cass", "outcomes.jsonl"), "utf8"));
      expect(record).toMatchObject({ autoGraded: true, rulesUsed: [SHARED_OUTCOME_RULE],
        ruleTargets: [{ ruleId: SHARED_OUTCOME_RULE, playbookPath: requestedPlaybook }] });
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      const replay = runOutcomeCli(launch, "outcome-apply", ...sessionArgs);
      expect(replay.payload.data.applied).toBe(0);
    });
  });

  it("session-only CLI grading abstains for absent briefings and broad inferred harm", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, requestedPlaybook }) => {
      const grade = (session: string) => runOutcomeCli(launch, "outcome", "failure",
        "--session", session, "--workspace", requested);
      const absent = grade("unseen-session");
      expect(absent.result.exitCode).toBe(0);
      expect(absent.payload).toMatchObject({ effect: false, data: { feedbackRecorded: false, rulesProvided: [] } });
      const ruleIds = [SHARED_OUTCOME_RULE, ...Array.from({ length: 9 }, (_, i) => `b-other-${i}`)];
      await writeFile(path.join(requested, ".cass", "context-log.jsonl"), JSON.stringify({
        session: "broad-briefing", timestamp: new Date().toISOString(), workspace: requested, ruleIds,
      }) + "\n");
      const broad = grade("broad-briefing");
      expect(broad.result.exitCode).toBe(0);
      expect(broad.payload).toMatchObject({ effect: false, data: { feedbackRecorded: false, rulesProvided: ruleIds } });
      expect((await loadPlaybook(requestedPlaybook)).bullets[0].feedbackEvents).toHaveLength(0);
      expect(await Bun.file(path.join(requested, ".cass", "outcomes.jsonl")).exists()).toBe(false);
    });
  });

  it("legacy outcome logs use the requested workspace as their ownership fallback", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      const logPath = path.join(requested, ".cass", "outcomes.jsonl");
      await writeFile(logPath, JSON.stringify({
        sessionId: "legacy-workspace", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE],
        recordedAt: new Date().toISOString(), path: logPath,
      }) + "\n");
      const { result, payload } = runOutcomeCli(launch, "outcome-apply", "--workspace", requested);
      expect(result.exitCode).toBe(0);
      expect(payload.data.applied).toBe(1);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      const replay = runOutcomeCli(requested, "outcome-apply");
      expect(replay.result.exitCode).toBe(0);
      expect(replay.payload.data.applied).toBe(0);
    });
  });

  it("links an opted-in MCP briefing to the requested workspace's outcome and replays it once", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      const sessionId = "shared-session";
      await writeFile(path.join(requested, ".cass", "config.json"), JSON.stringify({
        sanitization: { extraPatterns: ["WORKSPACE_B_SECRET"] },
      }));
      for (const [workspace, task, expectedRule] of [
        [launch, "Run alpha migration checks", "Run alpha migration checks"],
        [requested, "Run beta migration checks WORKSPACE_B_SECRET", "Run beta migration checks"],
      ]) {
        const response = await serveTest.routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "cm_context", arguments: { task, workspace, logContext: true, sessionId, history: 0 } },
        });
        if ("error" in response) throw new Error(response.error.message);
        const briefing = JSON.parse(response.result.content[0].text);
        expect(briefing.relevantBullets.map((b: { content: string }) => b.content)).toEqual([expectedRule]);
        const log = JSON.parse(await readFile(path.join(workspace, ".cass", "context-log.jsonl"), "utf8"));
        expect(log.session).toBe(sessionId);
        expect(log.workspace).toBe(workspace);
        expect(log.ruleIds).toEqual([SHARED_OUTCOME_RULE]);
        expect(log.task).not.toContain("WORKSPACE_B_SECRET");
      }
      const outcome = await callOutcomeTool({ sessionId, outcome: "success", workspace: requested });
      expect(outcome.rulesUsed).toEqual([SHARED_OUTCOME_RULE]);
      expect(outcome.autoGraded).toBe(true);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      const { result, payload } = runOutcomeCli(launch, "outcome-apply", "--workspace", requested);
      expect(result.exitCode).toBe(0);
      expect(payload.data.applied).toBe(0);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      expect(runOutcomeCli(launch, "outcome-apply", "--workspace", requested).payload.data.applied).toBe(0);
    });
  });

  it("linked worktrees store with the retrieved owner and a later local collision cannot redirect replay", async () => {
    await withOutcomeWorkspaces(async ({ home, launch, requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      runGit("-C", requested, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "--allow-empty", "--quiet", "-m", "fixture");
      const linked = path.join(home, "linked-worktree");
      runGit("-C", requested, "worktree", "add", "--detach", "--quiet", linked);
      const record = await callOutcomeTool({
        sessionId: "linked-session", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], workspace: linked, apply: false,
      });
      expect(record.path).toBe(path.join(requested, ".cass", "outcomes.jsonl"));
      // Same session ID, but this record belongs only to the main checkout.
      await callOutcomeTool({
        sessionId: "linked-session", outcome: "failure", rulesUsed: [SHARED_OUTCOME_RULE], workspace: requested, apply: false,
      });
      const linkedPlaybook = path.join(linked, ".cass", "playbook.yaml");
      await savePlaybook(createTestPlaybook([createTestBullet({
        id: SHARED_OUTCOME_RULE, content: "Run independent linked checkout checks", scope: "workspace",
      })]), linkedPlaybook);
      const { result, payload } = runOutcomeCli(launch, "outcome-apply", "--workspace", linked);
      expect(result.exitCode).toBe(0);
      expect(payload.data).toMatchObject({ applied: 1, totalOutcomes: 1 });
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(runOutcomeCli(launch, "outcome-apply", "--workspace", linked).payload.data.applied).toBe(0);
      expect(await feedbackCount(linkedPlaybook)).toBe(0);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
    });
  });

  it("isolates checkout replay before applying a limit to the shared global outcome log", async () => {
    await withOutcomeWorkspaces(async ({ home, launch, globalPlaybook }) => {
      const first = path.join(home, "first-checkout");
      const second = path.join(home, "second-checkout");
      runGit("init", "--quiet", first);
      runGit("init", "--quiet", second);
      const subdir = path.join(first, "src");
      await mkdir(subdir);
      const args = { sessionId: "build", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], apply: false };
      const local = await callOutcomeTool({ ...args, workspace: subdir });
      const other = await callOutcomeTool({ ...args, workspace: second });
      expect(local.path).toBe(path.join(path.dirname(globalPlaybook), "outcomes.jsonl"));
      expect(other.path).toBe(local.path);
      const credited = async () => (await loadPlaybook(globalPlaybook)).bullets[0].feedbackEvents.map(event => event.outcomeId);

      // A newer event for an unrelated checkout must neither consume the
      // limit nor take credit for the selected checkout's session.
      const bounded = runOutcomeCli(launch, "outcome-apply", "--workspace", first, "--session", args.sessionId, "--limit", "1");
      expect(bounded.result.exitCode).toBe(0);
      expect(bounded.payload.data).toMatchObject({ applied: 1, outcomesSelected: 1 });
      expect(await credited()).toEqual([local.id]);
      const foreign = await replayOutcomeTool({ workspace: first, outcomeId: other.id }, true);
      expect(foreign).toMatchObject({ success: false, totalOutcomes: 0, applied: 0 });
      expect(await replayOutcomeTool({ workspace: first })).toMatchObject({ totalOutcomes: 1, applied: 0 });
      expect(await credited()).toEqual([local.id]);

      expect(await replayOutcomeTool({ workspace: second })).toMatchObject({ totalOutcomes: 1, applied: 1 });
      expect((await replayOutcomeTool({ workspace: second, outcomeId: other.id })).applied).toBe(0);
      expect(await credited()).toEqual([local.id, other.id]);

      // A legacy event without a recorded checkout still belongs to the
      // active log, unlike an unscoped row in a historical fallback log.
      await appendFile(local.path, JSON.stringify({
        id: "legacy-global", sessionId: "legacy", outcome: "success", rulesUsed: args.rulesUsed,
        path: local.path, recordedAt: new Date().toISOString(),
      }) + "\n");
      expect((await replayOutcomeTool({ workspace: first, outcomeId: "legacy-global" })).applied).toBe(1);
      expect(await credited()).toEqual([local.id, other.id, "legacy-global"]);
    });
  });

  it("replays a pre-initialization global event after a project adds a colliding rule", async () => {
    await withOutcomeWorkspaces(async ({ home, launch, globalPlaybook }) => {
      const project = path.join(home, "new-project");
      runGit("init", "--quiet", project);
      const unrelated = path.join(home, "unrelated");
      await mkdir(unrelated);
      const sessionId = "bootstrap-session";
      const rulesUsed = [SHARED_OUTCOME_RULE];
      const earlier = await callOutcomeTool({ sessionId, outcome: "success", workspace: project, rulesUsed, apply: false });
      await callOutcomeTool({ sessionId, outcome: "failure", workspace: unrelated, rulesUsed, apply: false });
      // Unscoped historical rows have no evidence of which checkout owns them.
      await appendFile(earlier.path, JSON.stringify({ ...earlier, id: "unscoped", workspace: undefined }) + "\n");
      const local = path.join(project, ".cass", "playbook.yaml");
      await savePlaybook(createTestPlaybook([createTestBullet({ id: SHARED_OUTCOME_RULE })]), local);
      await callOutcomeTool({ sessionId, outcome: "success", workspace: project, rulesUsed, apply: false });

      const args = ["--workspace", project, "--session", sessionId];
      const bounded = runOutcomeCli(launch, "outcome-apply", ...args, "--limit", "1");
      expect(bounded.result.exitCode).toBe(0);
      expect(bounded.payload.data).toMatchObject({ applied: 1, outcomesSelected: 1 });
      expect(await feedbackCount(local)).toBe(1);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      const replay = runOutcomeCli(launch, "outcome-apply", ...args);
      expect(replay.result.exitCode).toBe(0);
      expect(replay.payload.data).toMatchObject({ applied: 1, outcomesSelected: 2 });
      const learned = (await loadPlaybook(globalPlaybook)).bullets[0];
      expect(learned.helpfulCount).toBe(1);
      expect(learned.harmfulCount).toBe(0);
      expect(runOutcomeCli(launch, "outcome-apply", ...args).payload.data.applied).toBe(0);
    });
  });

  it("a requested directory outside Git retains global ownership when replayed from a repository", async () => {
    await withOutcomeWorkspaces(async ({ home, launch, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      const plainWorkspace = path.join(home, "plain-workspace");
      await mkdir(plainWorkspace);
      const record = await callOutcomeTool({
        sessionId: "global-session", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], workspace: plainWorkspace, apply: false,
      });
      expect(record.workspace).toBe(plainWorkspace);
      const { result, payload } = runOutcomeCli(launch, "outcome-apply", "--workspace", plainWorkspace);
      expect(result.exitCode).toBe(0);
      expect(payload.data.applied).toBe(1);
      expect(await feedbackCount(globalPlaybook)).toBe(1);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(requestedPlaybook)).toBe(0);
      expect((await applyOutcomeFeedback(record, await loadConfig())).applied).toBe(0);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
    });
  });

  it("manual replay recovers a former global owner only after explicit playbook selection", async () => {
    await withChangedGlobalOutcome(async ({ launch, workspace, globalPlaybook, replacement, record }) => {
      const refused = runOutcomeCli(launch, "outcome-apply", "--workspace", workspace,
        "--session", "recorded-global-owner");
      expect(refused.result.exitCode).not.toBe(0);
      expect(refused.payload.success).toBe(false);
      expect(refused.payload.error.code).toBe("VALIDATION_FAILED");
      expect(refused.payload.error.recovery.join(" ")).toContain("--playbook");
      expect(refused.payload.data.applied).toBe(0);
      expect(refused.payload.data.skippedOwners).toEqual([{
        playbookPath: globalPlaybook, outcomes: 1,
        outcomeIds: [record.id], sessions: [record.sessionId],
      }]);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      expect(await feedbackCount(replacement)).toBe(0);
      const { result, payload } = runOutcomeCli(launch, "outcome-apply", "--workspace", workspace,
        "--session", "recorded-global-owner", "--playbook", path.relative(launch, globalPlaybook));
      expect(payload.error).toBeUndefined();
      expect(result.exitCode).toBe(0);
      expect(payload.success).toBe(true);
      expect(payload.data.applied).toBe(1);
      expect(await feedbackCount(globalPlaybook)).toBe(1);
      expect(await feedbackCount(replacement)).toBe(0);
      const replay = runOutcomeCli(launch, "outcome-apply", "--workspace", workspace,
        "--session", "recorded-global-owner", "--playbook", globalPlaybook);
      expect(replay.result.exitCode).toBe(0);
      expect(replay.payload.data.applied).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(1);
    });
  });

  it("mixed-owner replay preserves useful work and reports default partial failure", async () => {
    await withChangedGlobalOutcome(async ({ home, launch, workspace, globalPlaybook, replacement }) => {
      const second = await callOutcomeTool({
        sessionId: "replacement-owner", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], workspace, apply: false,
      });
      expect(second.globalPlaybookPath).toBe(replacement);
      const partial = runOutcomeCli(launch, "outcome-apply", "--workspace", workspace);
      expect(partial.result.exitCode).not.toBe(0);
      expect(partial.payload.success).toBe(false);
      expect(partial.payload.data).toMatchObject({
        applied: 1, totalOutcomes: 2, outcomesSelected: 1, outcomesSkipped: 1,
      });
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      expect(await feedbackCount(replacement)).toBe(1);

      const selected = runOutcomeCli(launch, "outcome-apply", "--workspace", workspace,
        "--playbook", globalPlaybook);
      expect(selected.result.exitCode).toBe(0);
      expect(selected.payload.success).toBe(true);
      expect(selected.payload.data).toMatchObject({ applied: 1, outcomesSelected: 1, outcomesSkipped: 1 });
      expect(selected.payload.data.skippedOwners[0].playbookPath).toBe(replacement);
      expect(selected.payload.warnings.join(" ")).toContain(replacement);
      expect(await feedbackCount(globalPlaybook)).toBe(1);
      expect(await feedbackCount(replacement)).toBe(1);

      const noMatches = runOutcomeCli(launch, "outcome-apply", "--workspace", workspace,
        "--playbook", path.join(home, "unused-playbook.yaml"));
      expect(noMatches.result.exitCode).not.toBe(0);
      expect(noMatches.payload.success).toBe(false);
      expect(noMatches.payload.data).toMatchObject({ applied: 0, outcomesSelected: 0, outcomesSkipped: 2 });
      expect(noMatches.payload.error.recovery.join(" ")).toContain("--playbook");
    });
  });

  it("a repository outcome's forged global owner cannot authorize writes to another playbook", async () => {
    await withOutcomeWorkspaces(async ({ home, launch, requested, requestedPlaybook, globalPlaybook }) => {
      const legitimate = await callOutcomeTool({
        sessionId: "legitimate-repo-outcome", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], workspace: requested, apply: false,
      });
      const foreign = path.join(home, "unselected-playbook.yaml");
      await savePlaybook(createTestPlaybook([createTestBullet({ id: SHARED_OUTCOME_RULE })]), foreign);
      const before = await readFile(foreign);
      await appendFile(legitimate.path, `${JSON.stringify({
        ...legitimate, id: "forged-global-owner", globalPlaybookPath: foreign,
        ruleTargets: [{ ruleId: SHARED_OUTCOME_RULE, playbookPath: foreign }],
      })}\n`);

      const replay = runOutcomeCli(launch, "outcome-apply", "--workspace", requested);
      expect(replay.result.exitCode).not.toBe(0);
      expect(replay.payload.success).toBe(false);
      expect(replay.payload.data).toMatchObject({ applied: 1, outcomesSelected: 1, outcomesSkipped: 1 });
      expect(replay.payload.data.skippedOwners[0].playbookPath).toBe(foreign);
      expect(await readFile(foreign)).toEqual(before);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(await feedbackCount(globalPlaybook)).toBe(0);

      const explicit = runOutcomeCli(launch, "outcome-apply", "--workspace", requested,
        "--playbook", globalPlaybook);
      expect(explicit.result.exitCode).toBe(0);
      expect(explicit.payload.data).toMatchObject({ applied: 0, outcomesSelected: 1, outcomesSkipped: 1 });
      expect(await readFile(foreign)).toEqual(before);
    });
  });

  it("rejects a repository log containing another project's event before applying any feedback", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      const own = await callOutcomeTool({
        sessionId: "local-work", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], workspace: requested, apply: false,
      });
      const other = await callOutcomeTool({
        sessionId: "other-work", outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], workspace: launch, apply: false,
      });
      await appendFile(own.path, JSON.stringify(other) + "\n");
      const replay = runOutcomeCli(launch, "outcome-apply", "--workspace", requested);
      expect(replay.result.exitCode).not.toBe(0);
      expect(replay.payload.success).toBe(false);
      expect(replay.payload.error.message).toContain("repository log");
      expect(await feedbackCount(requestedPlaybook)).toBe(0);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
    });
  });

  for (const unavailable of ["missing", "corrupt"] as const) {
    it(`explicit replay never redirects feedback when the original playbook is ${unavailable}`, async () => {
      await withChangedGlobalOutcome(async ({ launch, workspace, globalPlaybook, replacement, record }) => {
        const replacementBefore = await readFile(replacement);
        const logBefore = await readFile(record.path);
        if (unavailable === "missing") await rename(globalPlaybook, `${globalPlaybook}.preserved`);
        else await writeFile(globalPlaybook, "bullets: [invalid YAML\n");
        const replay = runOutcomeCli(launch, "outcome-apply", "--workspace", workspace,
          "--playbook", globalPlaybook);
        expect(replay.result.exitCode).not.toBe(0);
        expect(replay.payload.success).toBe(false);
        expect(await readFile(replacement)).toEqual(replacementBefore);
        expect(await readFile(record.path)).toEqual(logBefore);
        if (unavailable === "missing") {
          expect(await Bun.file(globalPlaybook).exists()).toBe(false);
        } else {
          expect(await readFile(globalPlaybook, "utf8")).toBe("bullets: [invalid YAML\n");
        }
      });
    });
  }

  it("legacy replay honors explicit playbook selection and workspace policy over repo path overrides", async () => {
    await withOutcomeWorkspaces(async ({ home, launch, requested, globalPlaybook }) => {
      const id = "b-legacy-global-rule";
      const book = createTestPlaybook([createTestBullet({ id })]);
      await savePlaybook(book, globalPlaybook);
      const configured = path.join(home, "configured-book.yaml");
      const repoOverride = path.join(home, "repo-supplied-book.yaml");
      await savePlaybook(createTestPlaybook([createTestBullet({ id })]), configured);
      await savePlaybook(createTestPlaybook([createTestBullet({ id })]), repoOverride);
      await writeFile(path.join(path.dirname(globalPlaybook), "config.json"), JSON.stringify(createTestConfig({
        playbookPath: configured, cassPath: "/__missing__/cass", semanticSearchEnabled: false,
      })));
      await writeFile(path.join(requested, ".cass", "config.json"), JSON.stringify({
        playbookPath: repoOverride, scoring: { minFeedbackForActive: 1 },
      }));
      const logPath = path.join(requested, ".cass", "outcomes.jsonl");
      await writeFile(logPath, `${JSON.stringify({
        sessionId: "legacy-selected-owner", outcome: "success", rulesUsed: [id],
        recordedAt: new Date().toISOString(), path: logPath,
      })}\n`);

      const replay = runOutcomeCli(launch, "outcome-apply", "--workspace", requested,
        "--playbook", globalPlaybook);
      expect(replay.result.exitCode).toBe(0);
      expect(replay.payload.success).toBe(true);
      expect(replay.payload.data).toMatchObject({ applied: 1, outcomesSelected: 1, outcomesSkipped: 0 });
      const updated = (await loadPlaybook(globalPlaybook)).bullets[0];
      expect(updated.helpfulCount).toBe(1);
      expect(updated.maturity).toBe("established");
      expect(await feedbackCount(configured)).toBe(0);
      expect(await feedbackCount(repoOverride)).toBe(0);
    });
  });

  it("rejects invalid workspace values before writing logs or feedback", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, launchPlaybook, requestedPlaybook }) => {
      for (const workspace of ["", "   ", null, 42]) {
        const response = await serveTest.routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: {
            name: "cm_outcome", arguments: { sessionId: "invalid", outcome: "success", workspace },
          },
        });
        expect("error" in response).toBe(true);
        const capture = captureConsole();
        try {
          await outcomeCommand({ status: "success", rules: SHARED_OUTCOME_RULE, workspace: workspace as any, json: true });
          await applyOutcomeLogCommand({ workspace: workspace as any, json: true });
        } finally {
          capture.restore();
        }
        expect(capture.logs).toHaveLength(2);
        for (const output of capture.logs) {
          const payload = JSON.parse(output);
          expect(payload.success).toBe(false);
          expect(payload.error.code).toBe("INVALID_INPUT");
          expect(payload.error.message).toContain("workspace");
        }
      }
      expect(await Bun.file(path.join(launch, ".cass", "outcomes.jsonl")).exists()).toBe(false);
      expect(await Bun.file(path.join(requested, ".cass", "outcomes.jsonl")).exists()).toBe(false);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(requestedPlaybook)).toBe(0);
    });
  });

  it("bulk replay applies each recorded workspace's scoring policy from a shared worktree log", async () => {
    await withOutcomeWorkspaces(async ({ home, launch, requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      runGit("-C", requested, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "commit", "--allow-empty", "--quiet", "-m", "fixture");
      const linked = path.join(home, "policy-worktree");
      runGit("-C", requested, "worktree", "add", "--detach", "--quiet", linked);
      await savePlaybook(createTestPlaybook([
        createTestBullet({ id: "b-main-policy", content: "Use main checkout checks", scope: "workspace" }),
        createTestBullet({ id: "b-linked-policy", content: "Use linked checkout checks", scope: "workspace" }),
      ]), requestedPlaybook);
      await writeFile(path.join(requested, ".cass", "config.json"), JSON.stringify({
        scoring: { minFeedbackForActive: 3, minHelpfulForProven: 10 },
      }));
      await mkdir(path.join(linked, ".cass"));
      await writeFile(path.join(linked, ".cass", "config.json"), JSON.stringify({
        scoring: { minFeedbackForActive: 1, minHelpfulForProven: 1 },
      }));
      const mainRecord = await callOutcomeTool({
        sessionId: "shared-policy-session", outcome: "success", rulesUsed: ["b-main-policy"], workspace: requested, apply: false,
      });
      const linkedRecord = await callOutcomeTool({
        sessionId: "shared-policy-session", outcome: "success", rulesUsed: ["b-linked-policy"], workspace: linked, apply: false,
      });
      expect(linkedRecord.path).toBe(mainRecord.path);
      const { result, payload } = runOutcomeCli(launch, "outcome-apply", "--workspace", requested,
        "--session", "shared-policy-session");
      expect(result.exitCode).toBe(0);
      expect(payload.data.applied).toBe(2);
      const learned = await loadPlaybook(requestedPlaybook);
      expect(findBullet(learned, "b-main-policy")?.maturity).toBe("candidate");
      expect(findBullet(learned, "b-linked-policy")?.maturity).toBe("proven");
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      const replay = runOutcomeCli(launch, "outcome-apply", "--workspace", requested);
      expect(replay.result.exitCode).toBe(0);
      expect(replay.payload.data.applied).toBe(0);
    });
  });

  it("returns exact CLI recovery arguments for an accepted outcome blocked before application", async () => {
    await withOutcomeWorkspaces(async ({ launch, requested, requestedPlaybook, globalPlaybook }) => {
      const original = await loadPlaybook(requestedPlaybook);
      const sessionId = "retry-one-of-two";
      const requestId = "accepted-before-concurrent-import";
      const accepted = await callOutcomeTool({ workspace: requested, sessionId, requestId,
        outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE], apply: false });
      const conflictingRule = { ...original.bullets[0], content: "Use a distinct migration procedure" };
      await savePlaybook({ ...original, bullets: [...original.bullets, conflictingRule] }, requestedPlaybook);
      const failed = runOutcomeCli(launch, "outcome", "success", SHARED_OUTCOME_RULE,
        "--workspace", requested, "--session", sessionId, "--request-id", requestId);
      expect(failed.result.exitCode).not.toBe(0);
      expect(failed.payload.error.cause).toContain("Ambiguous bullet ID");
      const logPath = path.join(requested, ".cass", "outcomes.jsonl");
      const event = JSON.parse((await readFile(logPath, "utf8")).trim());
      expect(event.id).toBe(accepted.id);
      const args = ["outcome-apply", "--workspace", requested, "--outcome-id", event.id, "--playbook", globalPlaybook];
      expect(failed.payload.error.details).toMatchObject({
        recorded: true, outcomeId: event.id, path: logPath, feedback: { status: "pending" }, argv: args,
      });
      expect((await loadPlaybook(requestedPlaybook)).bullets.map(b => b.helpfulCount)).toEqual([0, 0]);

      await savePlaybook(original, requestedPlaybook);
      const other = await callOutcomeTool({ workspace: requested, sessionId, outcome: "success",
        rulesUsed: [SHARED_OUTCOME_RULE], apply: false });
      expect(other.id).not.toBe(event.id);
      const logBefore = await readFile(logPath, "utf8");
      for (const selectors of [["--outcome-id", event.id, "--session", "different-session"], ["--outcome-id", "missing-event"]]) {
        const missing = runOutcomeCli(launch, "outcome-apply", "--workspace", requested, ...selectors);
        expect(missing.result.exitCode).not.toBe(0);
        expect(missing.payload.error.message).toContain("requested outcome was not found");
      }
      expect(await feedbackCount(requestedPlaybook)).toBe(0);
      const retry = runOutcomeCli(launch, ...failed.payload.error.details.argv, "--limit", "1");
      expect(retry.result.exitCode).toBe(0);
      expect(retry.payload.data).toMatchObject({ applied: 1, outcomesSelected: 1, outcomeId: event.id });
      expect(runOutcomeCli(launch, ...args).payload.data.applied).toBe(0);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      expect(await readFile(logPath, "utf8")).toBe(logBefore);
      expect((await replayOutcomeTool({ workspace: requested, outcomeId: other.id })).applied).toBe(1);
    });
  });

  it("a failed outcome log append produces a JSON error and never applies transient feedback", async () => {
    await withOutcomeWorkspaces(async ({ requested, launchPlaybook, requestedPlaybook, globalPlaybook }) => {
      await mkdir(path.join(requested, ".cass", "outcomes.jsonl"));
      const before = await Promise.all([launchPlaybook, requestedPlaybook, globalPlaybook].map(p => readFile(p, "utf8")));
      const { result, payload } = runOutcomeCli(requested, "outcome", "success", SHARED_OUTCOME_RULE);
      expect(result.exitCode).toBe(4); // FILE_WRITE_FAILED uses the filesystem exit category.
      expect(payload.success).toBe(false);
      expect(payload.error.code).toBe("FILE_WRITE_FAILED");
      const after = await Promise.all([launchPlaybook, requestedPlaybook, globalPlaybook].map(p => readFile(p, "utf8")));
      expect(after).toEqual(before);
    });
  });

  it("advertises the outcome workspace in the MCP tool schema", async () => {
    const response = await serveTest.routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect("error" in response).toBe(false);
    if ("error" in response) throw new Error(response.error.message);
    const tool = (response.result as any).tools.find((entry: any) => entry.name === "cm_outcome");
    expect(tool.inputSchema.properties.workspace.type).toBe("string");
  });
});

describe("E2E: MCP outcome learning and recovery", () => {
  it("deduplicates concurrent submissions and a CLI retry with the same request ID after a storage transition", async () => {
    await withOutcomeWorkspaces(async ({ home, globalPlaybook }) => {
      const workspace = path.join(home, "new-keyed-project");
      runGit("init", "--quiet", workspace);
      const args = { workspace, sessionId: "lost-response", requestId: "client event 1",
        outcome: "success", rulesUsed: [SHARED_OUTCOME_RULE] };
      const [first, concurrent] = await Promise.all([callOutcomeTool(args), callOutcomeTool(args)]);
      expect(first.id).toBe(concurrent.id);
      expect(first.recordedAt).toBe(concurrent.recordedAt);
      expect([first.feedback.applied, concurrent.feedback.applied].sort()).toEqual([0, 1]);

      const local = path.join(workspace, ".cass", "playbook.yaml");
      await savePlaybook(createTestPlaybook([createTestBullet({ id: SHARED_OUTCOME_RULE,
        content: "New local rule must not inherit earlier feedback", scope: "workspace" })]), local);
      const { result, payload } = runOutcomeCli(workspace, "outcome", "success", SHARED_OUTCOME_RULE,
        "--session", args.sessionId, "--request-id", args.requestId);
      expect(result.exitCode).toBe(0);
      expect(payload.data).toMatchObject({ applied: 0, outcomeId: first.id });
      expect(await feedbackCount(globalPlaybook)).toBe(1);
      expect(await feedbackCount(local)).toBe(0);
      expect((await readFile(first.path, "utf8")).trim().split("\n")).toHaveLength(1);
      expect(await Bun.file(path.join(workspace, ".cass", "outcomes.jsonl")).exists()).toBe(false);

      const conflict = await serveTest.routeRequest({ jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "cm_outcome", arguments: { ...args, outcome: "failure" } } });
      expect("error" in conflict).toBe(true);
      if ("error" in conflict) expect(conflict.error.message).toContain("different outcome request");
      const separate = await callOutcomeTool({ ...args, requestId: "client event 2" });
      expect(separate.id).not.toBe(first.id);
      expect(await feedbackCount(local)).toBe(1);
    });
  });

  it("freezes an empty briefing for a retry and rejects malformed request IDs and rule lists", async () => {
    await withOutcomeWorkspaces(async ({ requested, requestedPlaybook }) => {
      const args = { workspace: requested, sessionId: "before-briefing", requestId: "empty-briefing", outcome: "success" };
      for (const overrides of [{ requestId: "" }, { requestId: 4 }, { rulesUsed: "not an array" }, { rulesUsed: [42] }]) {
        const response = await serveTest.routeRequest({ jsonrpc: "2.0", id: 2, method: "tools/call",
          params: { name: "cm_outcome", arguments: { ...args, ...overrides } } });
        expect("error" in response).toBe(true);
      }
      const first = await callOutcomeTool(args);
      expect(first.feedback.status).toBe("not_applicable");
      await writeFile(path.join(requested, ".cass", "context-log.jsonl"), JSON.stringify({
        workspace: requested, session: args.sessionId, ruleIds: [SHARED_OUTCOME_RULE],
        timestamp: new Date().toISOString(),
      }) + "\n");
      const retry = await callOutcomeTool(args);
      expect(retry.id).toBe(first.id);
      expect(retry.rulesUsed).toEqual([]);
      expect(await feedbackCount(requestedPlaybook)).toBe(0);
      expect((await readFile(first.path, "utf8")).trim().split("\n")).toHaveLength(1);
    });
  });

  it("recovers an exact event from the earlier global ledger after the checkout acquires a colliding local rule", async () => {
    await withOutcomeWorkspaces(async ({ home, globalPlaybook }) => {
      const workspace = path.join(home, "new-mcp-project");
      runGit("init", "--quiet", workspace);
      const original = await callOutcomeTool({ sessionId: "before-project-init", outcome: "success",
        rulesUsed: [SHARED_OUTCOME_RULE], workspace, apply: false });
      const local = path.join(workspace, ".cass", "playbook.yaml");
      await savePlaybook(createTestPlaybook([createTestBullet({ id: SHARED_OUTCOME_RULE,
        content: "Apply this checkout's distinct migration procedure", scope: "workspace" })]), local);
      await callOutcomeTool({ sessionId: original.sessionId, outcome: "failure",
        rulesUsed: [SHARED_OUTCOME_RULE], workspace, apply: false });
      const recovered = await replayOutcomeTool({ workspace, outcomeId: original.id, limit: 1 });
      expect(recovered).toMatchObject({ success: true, applied: 1, totalOutcomes: 1 });
      expect(await feedbackCount(globalPlaybook)).toBe(1);
      expect((await loadPlaybook(local)).bullets[0].feedbackEvents).toHaveLength(0);
      expect((await replayOutcomeTool({ workspace, outcomeId: original.id, limit: 1 })).applied).toBe(0);
    });
  });

  it("defers explicitly and replays an exact older event without counting another event from the same session", async () => {
    await withOutcomeWorkspaces(async ({ requested, requestedPlaybook, launchPlaybook, globalPlaybook }) => {
      const argumentsFor = { sessionId: "two-independent-events", outcome: "success",
        rulesUsed: [SHARED_OUTCOME_RULE], workspace: requested, apply: false };
      const first = await callOutcomeTool(argumentsFor);
      const second = await callOutcomeTool(argumentsFor);
      expect(first.feedback.status).toBe("deferred");
      expect(first.id).not.toBe(second.id);
      expect(await feedbackCount(requestedPlaybook)).toBe(0);

      const replay = await replayOutcomeTool({ workspace: requested, outcomeId: first.id, limit: 1 });
      expect(replay).toMatchObject({ success: true, totalOutcomes: 1, outcomesSelected: 1, applied: 1, missing: [] });
      expect((await replayOutcomeTool({ workspace: requested, outcomeId: first.id })).applied).toBe(0);
      let learned = (await loadPlaybook(requestedPlaybook)).bullets[0];
      expect(learned.feedbackEvents.map(event => event.outcomeId)).toEqual([first.id!]);
      expect((await replayOutcomeTool({ workspace: requested, outcomeId: second.id })).applied).toBe(1);
      learned = (await loadPlaybook(requestedPlaybook)).bullets[0];
      expect(learned.helpfulCount).toBe(2);
      expect(learned.feedbackEvents.map(event => event.outcomeId)).toEqual([first.id!, second.id!]);
      expect((await replayOutcomeTool({ workspace: requested, sessionId: first.sessionId })).applied).toBe(0);
      expect((await readFile(first.path, "utf8")).trim().split("\n")).toHaveLength(2);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
    });
  });

  it("keeps a partially applied event recoverable and does not duplicate its already saved global feedback", async () => {
    await withOutcomeWorkspaces(async ({ requested, requestedPlaybook, globalPlaybook, launchPlaybook }) => {
      const globalId = "b-global-outcome-recovery";
      const global = await loadPlaybook(globalPlaybook);
      global.bullets.push(createTestBullet({ id: globalId, content: "Check shared dependencies before migrating" }));
      await savePlaybook(global, globalPlaybook);
      const originalRename = fs.rename.bind(fs);
      const interrupted = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
        if (String(destination) === requestedPlaybook) throw new Error("injected repository outcome save interruption");
        await originalRename(source, destination);
      });
      let response: Awaited<ReturnType<typeof serveTest.routeRequest>>;
      try {
        response = await serveTest.routeRequest({
          jsonrpc: "2.0", id: 7, method: "tools/call", params: {
            name: "cm_outcome", arguments: { sessionId: "interrupted-learning", outcome: "success",
              rulesUsed: [globalId, SHARED_OUTCOME_RULE], workspace: requested },
          },
        });
      } finally {
        interrupted.mockRestore();
      }
      expect("error" in response).toBe(false);
      if ("error" in response) throw new Error(response.error.message);
      expect(response.result.isError).toBe(true);
      const failed = JSON.parse(response.result.content[0].text);
      expect(response.result.structuredContent).toEqual(failed);
      expect(failed).toMatchObject({ success: false, recorded: true, feedback: { status: "pending" } });
      expect(failed.feedback.applied).toBeUndefined();
      expect(failed.error.message).toContain("injected repository outcome save interruption");
      expect(failed.recovery).toEqual({ tool: "cm_outcome_apply",
        arguments: { workspace: requested, outcomeId: failed.id, playbook: globalPlaybook } });
      const logBefore = await readFile(failed.path, "utf8");
      const stored = JSON.parse(logBefore.trim());
      expect(stored.id).toBe(failed.id);
      expect(stored.ruleTargets).toEqual([
        { ruleId: globalId, playbookPath: globalPlaybook, definitionHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
        { ruleId: SHARED_OUTCOME_RULE, playbookPath: requestedPlaybook, definitionHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      ]);
      expect(findBullet(await loadPlaybook(globalPlaybook), globalId)?.helpfulCount).toBe(1);
      expect(await feedbackCount(requestedPlaybook)).toBe(0);

      const recovered = await replayOutcomeTool(failed.recovery.arguments);
      expect(recovered).toMatchObject({ success: true, applied: 1, missing: [], totalOutcomes: 1 });
      expect((await replayOutcomeTool(failed.recovery.arguments)).applied).toBe(0);
      expect(findBullet(await loadPlaybook(globalPlaybook), globalId)?.helpfulCount).toBe(1);
      expect(await feedbackCount(requestedPlaybook)).toBe(1);
      expect(await feedbackCount(launchPlaybook)).toBe(0);
      expect(await readFile(failed.path, "utf8")).toBe(logBefore);
    });
  });

  it("reports partial owner replay and requires explicit selection before recovering a former global playbook", async () => {
    await withChangedGlobalOutcome(async ({ workspace, globalPlaybook, replacement, record }) => {
      const current = await callOutcomeTool({ sessionId: "current-owner", outcome: "success",
        rulesUsed: [SHARED_OUTCOME_RULE], workspace, apply: false });
      const partial = await replayOutcomeTool({ workspace }, true);
      expect(partial).toMatchObject({ success: false, applied: 1, outcomesSelected: 1, outcomesSkipped: 1 });
      expect(partial.skippedOwners).toEqual([{ playbookPath: globalPlaybook, outcomes: 1,
        outcomeIds: [record.id], sessions: [record.sessionId] }]);
      expect(await feedbackCount(globalPlaybook)).toBe(0);
      expect(await feedbackCount(replacement)).toBe(1);
      const refused = await replayOutcomeTool({ workspace, outcomeId: record.id }, true);
      expect(refused).toMatchObject({ applied: 0, outcomesSelected: 0, outcomesSkipped: 1 });
      const recovered = await replayOutcomeTool({ workspace, outcomeId: record.id, playbook: globalPlaybook });
      expect(recovered).toMatchObject({ success: true, applied: 1, outcomesSelected: 1, outcomesSkipped: 0 });
      expect((await replayOutcomeTool({ workspace, outcomeId: record.id, playbook: globalPlaybook })).applied).toBe(0);
      expect((await replayOutcomeTool({ workspace, outcomeId: current.id })).applied).toBe(0);
      expect(await feedbackCount(globalPlaybook)).toBe(1);
      expect(await feedbackCount(replacement)).toBe(1);
    });
  });

  it("records outcomes without inventing feedback for absent briefings or broad inferred harm", async () => {
    await withOutcomeWorkspaces(async ({ requested, requestedPlaybook }) => {
      const absent = await callOutcomeTool({ sessionId: "missing-briefing", outcome: "success", workspace: requested });
      expect(absent.feedback).toMatchObject({ status: "not_applicable", applied: 0, missing: [] });
      const ruleIds = [SHARED_OUTCOME_RULE, ...Array.from({ length: 9 }, (_, index) => `b-shown-only-${index}`)];
      await writeFile(path.join(requested, ".cass", "context-log.jsonl"), JSON.stringify({
        session: "broad-briefing", timestamp: new Date().toISOString(), workspace: requested, ruleIds,
      }) + "\n");
      const broad = await callOutcomeTool({ sessionId: "broad-briefing", outcome: "failure", workspace: requested });
      expect(broad.autoGraded).toBe(true);
      expect(broad.feedback).toMatchObject({ status: "not_applicable", applied: 0, missing: [] });
      expect((await replayOutcomeTool({ workspace: requested })).applied).toBe(0);
      expect((await loadPlaybook(requestedPlaybook)).bullets[0].feedbackEvents).toHaveLength(0);
    });
  });

  it("applies an explicit harmful outcome once and reports missing rule IDs separately", async () => {
    await withOutcomeWorkspaces(async ({ requested, requestedPlaybook }) => {
      const record = await callOutcomeTool({ sessionId: "rule-contributed-to-failure", outcome: "failure",
        rulesUsed: [SHARED_OUTCOME_RULE, "b-missing-rule"], workspace: requested });
      expect(record.feedback).toMatchObject({ status: "partial", applied: 1, missing: ["b-missing-rule"] });
      const learned = (await loadPlaybook(requestedPlaybook)).bullets[0];
      expect(learned.helpfulCount).toBe(0);
      expect(learned.harmfulCount).toBe(1);
      expect(learned.feedbackEvents[0]).toMatchObject({ type: "harmful", outcomeId: record.id });
      const replayed = await replayOutcomeTool({ workspace: requested, outcomeId: record.id });
      expect(replayed).toMatchObject({ applied: 0, missing: ["b-missing-rule"] });
      expect((await loadPlaybook(requestedPlaybook)).bullets[0].harmfulCount).toBe(1);
    });
  });

  it("fails an exact replay when the requested event is absent instead of acknowledging unrelated outcomes", async () => {
    await withOutcomeWorkspaces(async ({ requested, requestedPlaybook }) => {
      const record = await callOutcomeTool({ sessionId: "existing", outcome: "success",
        rulesUsed: [SHARED_OUTCOME_RULE], workspace: requested, apply: false });
      const missing = await replayOutcomeTool({ workspace: requested, outcomeId: "absent-event" }, true);
      expect(missing).toMatchObject({ success: false, totalOutcomes: 0, applied: 0 });
      expect(missing.error.message).toContain("not found");
      const otherSession = await replayOutcomeTool({ workspace: requested, outcomeId: record.id,
        sessionId: "another-session" }, true);
      expect(otherSession.totalOutcomes).toBe(0);
      expect(await feedbackCount(requestedPlaybook)).toBe(0);
    });
  });
});
