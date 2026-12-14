/**
 * E2E Tests for CLI mark command - Feedback recording
 *
 * Tests the `cm mark` command for recording user feedback on playbook bullets.
 * Uses isolated temp directories to avoid affecting the real system.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { execSync } from "node:child_process";
import fs, { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";

import { generateContextResult } from "../src/commands/context.js";
import { markCommand, recordFeedback } from "../src/commands/mark.js";
import { __test as serveTest } from "../src/commands/serve.js";
import { createEmptyPlaybook, findBullet, loadPlaybook, mergeImportedBullet, savePlaybook, scrubFeedbackFromSessions } from "../src/playbook.js";
import { projectPlaybookForExport, snapshotRuleSourceProvenance } from "../src/rule-privacy.js";
import { Playbook } from "../src/types.js";
import { createTestBullet, createTestConfig } from "./helpers/index.js";

// --- Helper Functions ---

let tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dirPath = path.join(
    os.tmpdir(),
    `mark-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(dirPath, { recursive: true });
  tempDirs.push(dirPath);
  return dirPath;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  tempDirs = [];
});

// Helper to capture console output
function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args: any[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: any[]) => {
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

async function setupTestEnvironment() {
  const dir = await createTempDir();
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  const cassMemoryDir = path.join(home, ".cass-memory");
  const repoCassDir = path.join(repo, ".cass");

  await mkdir(cassMemoryDir, { recursive: true });
  await mkdir(path.join(cassMemoryDir, "diary"), { recursive: true });
  await mkdir(repoCassDir, { recursive: true });

  // Initialize git repo so resolveRepoDir() can find .cass directory
  execSync("git init", { cwd: repo, stdio: "pipe" });

  // Create config
  const config = { schema_version: 1 };
  await writeFile(path.join(cassMemoryDir, "config.json"), JSON.stringify(config));

  return { dir, home, repo, cassMemoryDir, repoCassDir };
}

async function withFeedbackWorkspace(
  run: (env: Awaited<ReturnType<typeof setupTestEnvironment>>) => Promise<void>,
): Promise<void> {
  const env = await setupTestEnvironment();
  const previousCwd = process.cwd();
  const previousMemoryHome = process.env.CASS_MEMORY_HOME;
  try {
    process.env.CASS_MEMORY_HOME = env.cassMemoryDir;
    process.chdir(env.repo);
    const config = createTestConfig({
      playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
      diaryDir: path.join(env.cassMemoryDir, "diary"),
      cassPath: "/__missing__/cass",
      semanticSearchEnabled: false,
    });
    await writeFile(path.join(env.cassMemoryDir, "config.json"), JSON.stringify(config));
    await savePlaybook(createEmptyPlaybook(), config.playbookPath);
    await run(env);
  } finally {
    process.chdir(previousCwd);
    if (previousMemoryHome === undefined) delete process.env.CASS_MEMORY_HOME;
    else process.env.CASS_MEMORY_HOME = previousMemoryHome;
  }
}

function runGit(...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

describe("harmful feedback learning", () => {
  it("turns repeated marks into one persisted warning in the rule's owning playbook", async () => {
    await withFeedbackWorkspace(async env => {
      const globalPath = path.join(env.cassMemoryDir, "playbook.yaml");
      const repoPath = path.join(env.repoCassDir, "playbook.yaml");
      const id = "b-warning-marks";
      const global = createEmptyPlaybook();
      global.bullets = [createTestBullet({ id, content: "Keep an unrelated global instruction" })];
      await savePlaybook(global, globalPath);
      const repo = createEmptyPlaybook();
      repo.bullets = [createTestBullet({ id, content: "Use shared mutable request data", scope: "workspace" })];
      await savePlaybook(repo, repoPath);

      for (let index = 0; index < 3; index++) {
        await recordFeedback(id, { harmful: true, session: `/sessions/mark-${index}`, workspace: env.repo });
      }
      const saved = await loadPlaybook(repoPath);
      const original = saved.bullets.find(bullet => bullet.id === id)!;
      const warning = saved.bullets.find(bullet => bullet.id === original.replacedBy);
      expect(original).toMatchObject({ harmfulCount: 3, state: "retired", deprecated: true });
      expect(warning).toMatchObject({ type: "anti-pattern", isNegative: true, scope: "workspace", deprecated: false });
      expect(warning?.workspace).toBeUndefined();
      expect(saved.bullets).toHaveLength(2);
      expect((await loadPlaybook(globalPath)).bullets[0].harmfulCount).toBe(0);
      await recordFeedback(id, { harmful: true, session: "/sessions/mark-later", workspace: env.repo });
      expect((await loadPlaybook(repoPath)).bullets).toHaveLength(2);
    });
  });
});

async function writeRule(playbookPath: string, content: string, id = "shared-rule"): Promise<void> {
  const playbook = createEmptyPlaybook();
  playbook.bullets = [createTestBullet({ id, content, scope: "workspace" })];
  await savePlaybook(playbook, playbookPath);
}

async function callMcpTool(name: string, args: Record<string, unknown>): Promise<any> {
  const response = await serveTest.routeRequest({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  });
  expect("error" in response).toBe(false);
  if ("error" in response) throw new Error(response.error.message);
  return JSON.parse((response.result as any).content[0].text);
}

// --- Test Suites ---

describe("E2E: CLI mark command", () => {
  describe("Mark Positive Feedback", () => {
    it("records helpful feedback on a bullet", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        // Create playbook with a test bullet
        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "test-bullet-1",
          content: "Always validate user input",
          helpfulCount: 0,
          harmfulCount: 0,
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        // Record helpful feedback
        const result = await recordFeedback("test-bullet-1", { helpful: true });

        expect(result.type).toBe("helpful");
        expect(typeof result.score).toBe("number");
        expect(typeof result.state).toBe("string");

        // Verify bullet was updated
        const updatedPlaybook = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updatedPlaybook, "test-bullet-1");

        expect(updatedBullet).toBeDefined();
        expect(updatedBullet?.helpfulCount).toBe(1);
        expect(updatedBullet?.feedbackEvents?.length).toBe(1);
        expect(updatedBullet?.feedbackEvents?.[0].type).toBe("helpful");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("increases helpful count with each positive mark", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "multi-helpful",
          content: "Use descriptive variable names",
          helpfulCount: 2,
          harmfulCount: 0,
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        // Record another helpful feedback
        await recordFeedback("multi-helpful", { helpful: true });

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "multi-helpful");

        expect(updatedBullet?.helpfulCount).toBe(3);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Mark Negative Feedback", () => {
    it("records harmful feedback on a bullet", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "harmful-test",
          content: "Always use any type for flexibility",
          helpfulCount: 0,
          harmfulCount: 0,
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        const result = await recordFeedback("harmful-test", { harmful: true });

        expect(result.type).toBe("harmful");

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "harmful-test");

        expect(updatedBullet?.harmfulCount).toBe(1);
        expect(updatedBullet?.feedbackEvents?.[0].type).toBe("harmful");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("records harmful feedback with reason", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "reason-test",
          content: "Use deprecated API for compatibility",
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        await recordFeedback("reason-test", {
          harmful: true,
          reason: "outdated",
        });

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "reason-test");

        expect(updatedBullet?.feedbackEvents?.[0].reason).toBe("outdated");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("defaults harmful reason to 'other' for unknown reasons", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "unknown-reason",
          content: "Test bullet",
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        await recordFeedback("unknown-reason", {
          harmful: true,
          reason: "some-invalid-reason",
        });

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "unknown-reason");

        expect(updatedBullet?.feedbackEvents?.[0].reason).toBe("other");
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Mark with Session Context", () => {
    it("records session path in feedback event", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "session-test",
          content: "Test session tracking",
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        const sessionPath = "/path/to/session/123.jsonl";
        await recordFeedback("session-test", {
          helpful: true,
          session: sessionPath,
        });

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "session-test");

        expect(updatedBullet?.feedbackEvents?.[0].sessionPath).toBe(sessionPath);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Mark Non-existent Bullet", () => {
    it("throws error for non-existent bullet", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        // Create empty playbook
        const playbook = createEmptyPlaybook("test");
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        // Try to mark non-existent bullet
        await expect(recordFeedback("non-existent-bullet", { helpful: true })).rejects.toThrow();
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("error message includes bullet ID", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        try {
          await recordFeedback("missing-bullet-xyz", { helpful: true });
          expect(true).toBe(false); // Should not reach here
        } catch (err: any) {
          expect(err.message).toContain("missing-bullet-xyz");
        }
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Validation", () => {
    it("requires either helpful or harmful flag", async () => {
      await expect(recordFeedback("any-bullet", {})).rejects.toThrow(
        "Must specify exactly one of --helpful or --harmful",
      );
    });

    it("rejects when both helpful and harmful are set", async () => {
      // When both flags are set, the command throws an error
      await expect(recordFeedback("any-bullet", { helpful: true, harmful: true })).rejects.toThrow(
        "Must specify exactly one of --helpful or --harmful",
      );
    });
  });

  describe("CLI Output", () => {
    it("outputs JSON when --json flag is used", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;
      const originalExit = process.exit;

      try {
        process.env.HOME = home;
        process.exit = (() => {}) as any; // Prevent exit

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({ id: "json-output" });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        const capture = captureConsole();
        try {
          await markCommand("json-output", { helpful: true, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(() => JSON.parse(output)).not.toThrow();

        const payload = JSON.parse(output);
        const result = payload.data;
        expect(payload.success).toBe(true);
        expect(result.bulletId).toBe("json-output");
        expect(result.type).toBe("helpful");
        expect(result).toHaveProperty("newState");
        expect(result).toHaveProperty("effectiveScore");
      } finally {
        process.env.HOME = originalHome;
        process.exit = originalExit;
      }
    });

    it("outputs human-readable message without --json", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;
      const originalExit = process.exit;

      try {
        process.env.HOME = home;
        process.exit = (() => {}) as any;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({ id: "human-output" });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        const capture = captureConsole();
        try {
          await markCommand("human-output", { helpful: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("human-output");
        expect(output).toContain("helpful");
        expect(output.toLowerCase()).toContain("state");
        expect(output.toLowerCase()).toContain("score");
      } finally {
        process.env.HOME = originalHome;
        process.exit = originalExit;
      }
    });
  });

  describe("Repo vs Global Playbook", () => {
    it("updates repo playbook when bullet exists there", async () => {
      const { home, repo, cassMemoryDir, repoCassDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;
      const originalCwd = process.cwd();

      try {
        process.env.HOME = home;
        process.chdir(repo);

        // Create empty global playbook
        const globalPlaybook = createEmptyPlaybook("global");
        await savePlaybook(globalPlaybook, path.join(cassMemoryDir, "playbook.yaml"));

        // Create repo playbook with a bullet
        const repoPlaybook = createEmptyPlaybook("repo");
        const bullet = createTestBullet({
          id: "repo-bullet",
          content: "Repo-specific rule",
        });
        repoPlaybook.bullets = [bullet];
        await savePlaybook(repoPlaybook, path.join(repoCassDir, "playbook.yaml"));

        // Mark the bullet
        await recordFeedback("repo-bullet", { helpful: true });

        // Verify repo playbook was updated
        const updatedRepo = await loadPlaybook(path.join(repoCassDir, "playbook.yaml"));
        const updatedBullet = findBullet(updatedRepo, "repo-bullet");
        expect(updatedBullet?.helpfulCount).toBe(1);

        // Verify global playbook unchanged
        const updatedGlobal = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        expect(updatedGlobal.bullets.length).toBe(0);
      } finally {
        process.env.HOME = originalHome;
        process.chdir(originalCwd);
      }
    });

    it("updates global playbook when bullet only exists there", async () => {
      const { home, repo, cassMemoryDir, repoCassDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;
      const originalCwd = process.cwd();

      try {
        process.env.HOME = home;
        process.chdir(repo);

        // Create global playbook with a bullet
        const globalPlaybook = createEmptyPlaybook("global");
        const bullet = createTestBullet({
          id: "global-bullet",
          content: "Global rule",
        });
        globalPlaybook.bullets = [bullet];
        await savePlaybook(globalPlaybook, path.join(cassMemoryDir, "playbook.yaml"));

        // Create empty repo playbook
        const repoPlaybook = createEmptyPlaybook("repo");
        await savePlaybook(repoPlaybook, path.join(repoCassDir, "playbook.yaml"));

        // Mark the bullet
        await recordFeedback("global-bullet", { helpful: true });

        // Verify global playbook was updated
        const updatedGlobal = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updatedGlobal, "global-bullet");
        expect(updatedBullet?.helpfulCount).toBe(1);
      } finally {
        process.env.HOME = originalHome;
        process.chdir(originalCwd);
      }
    });
  });

  describe("Feedback Persistence", () => {
    it("feedback survives playbook reload", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        // Create playbook
        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "persist-test",
          content: "Test persistence",
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        // Record feedback
        await recordFeedback("persist-test", { helpful: true });

        // Reload from disk
        const reloaded = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const reloadedBullet = findBullet(reloaded, "persist-test");

        expect(reloadedBullet?.helpfulCount).toBe(1);
        expect(reloadedBullet?.feedbackEvents?.length).toBe(1);
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("multiple feedback events are preserved", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "multi-feedback",
          content: "Multiple feedback test",
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        // Record multiple feedbacks
        await recordFeedback("multi-feedback", { helpful: true });
        await recordFeedback("multi-feedback", { helpful: true, session: "/session/1" });
        await recordFeedback("multi-feedback", { harmful: true, reason: "outdated" });

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "multi-feedback");

        expect(updatedBullet?.feedbackEvents?.length).toBe(3);
        expect(updatedBullet?.helpfulCount).toBe(2);
        expect(updatedBullet?.harmfulCount).toBe(1);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Maturity State Updates", () => {
    it("updates maturity state after feedback", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "maturity-test",
          content: "Test maturity updates",
          maturity: "candidate",
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        const result = await recordFeedback("maturity-test", { helpful: true });

        // Should return the new state
        expect(typeof result.state).toBe("string");

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "maturity-test");

        // Maturity should be updated based on feedback
        expect(updatedBullet?.maturity).toBeDefined();
        expect(updatedBullet?.updatedAt).toBeDefined();
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Timestamp Recording", () => {
    it("records timestamp in feedback event", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({ id: "timestamp-test" });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        const beforeMark = new Date().toISOString();
        await recordFeedback("timestamp-test", { helpful: true });
        const afterMark = new Date().toISOString();

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "timestamp-test");

        const eventTimestamp = updatedBullet?.feedbackEvents?.[0].timestamp;
        expect(eventTimestamp).toBeDefined();

        // Timestamp should be between before and after
        expect(eventTimestamp! >= beforeMark).toBe(true);
        expect(eventTimestamp! <= afterMark).toBe(true);
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("updates bullet updatedAt timestamp", async () => {
      const { home, cassMemoryDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const playbook = createEmptyPlaybook("test");
        const bullet = createTestBullet({
          id: "updated-at-test",
          updatedAt: "2020-01-01T00:00:00Z",
        });
        playbook.bullets = [bullet];
        await savePlaybook(playbook, path.join(cassMemoryDir, "playbook.yaml"));

        await recordFeedback("updated-at-test", { helpful: true });

        const updated = await loadPlaybook(path.join(cassMemoryDir, "playbook.yaml"));
        const updatedBullet = findBullet(updated, "updated-at-test");

        // updatedAt should be newer than original
        expect(updatedBullet?.updatedAt! > "2020-01-01T00:00:00Z").toBe(true);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });
});

describe("explicit feedback request identity", () => {
  async function receiptFile(cassMemoryDir: string): Promise<string> {
    const directory = path.join(cassMemoryDir, "feedback", "requests");
    const receipts = (await readdir(directory)).filter(name => name.endsWith(".json"));
    expect(receipts).toHaveLength(1);
    return path.join(directory, receipts[0]);
  }

  async function interruptMark(target: string, write: () => Promise<unknown>, afterRename = false): Promise<void> {
    const rename = fs.rename;
    const failure = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (String(destination) !== target) return rename(source, destination);
      if (afterRename) await rename(source, destination);
      throw new Error("injected feedback publication interruption");
    });
    try {
      await expect(write()).rejects.toThrow("injected feedback publication interruption");
    } finally {
      failure.mockRestore();
    }
  }

  it("concurrent retries cannot turn one harmful observation into retirement or an inverse", async () => {
    await withFeedbackWorkspace(async ({ repo, repoCassDir, cassMemoryDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "Keep mutable request state globally");
      const flags = { harmful: true, workspace: repo, session: "/sessions/observed-once", requestId: "delivery-1" };
      const replies = await Promise.all(Array.from({ length: 6 }, () => recordFeedback("shared-rule", flags)));
      expect(replies.every(reply => JSON.stringify(reply) === JSON.stringify(replies[0]))).toBe(true);
      const saved = await loadPlaybook(target);
      expect(saved.bullets).toHaveLength(1);
      expect(saved.bullets[0]).toMatchObject({ harmfulCount: 1, helpfulCount: 0, deprecated: false, maturity: "candidate" });
      expect(saved.bullets[0].feedbackEvents).toHaveLength(1);
      expect(saved.bullets[0].feedbackEvents[0].feedbackRequestId).toMatch(/^fr1:[0-9a-f]{64}$/);
      const receipt = JSON.parse(await readFile(await receiptFile(cassMemoryDir), "utf8"));
      expect(receipt.complete).toBe(true);
      expect(JSON.stringify(receipt)).not.toContain(flags.session);
      expect(JSON.stringify(receipt)).not.toContain(flags.requestId);
    });
  });

  it("different IDs and calls without IDs remain independent even in the same session", async () => {
    await withFeedbackWorkspace(async ({ repoCassDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "Validate request boundaries");
      for (const requestId of ["first", "second", "third", undefined, undefined]) {
        await recordFeedback("shared-rule", { helpful: true, session: "/sessions/shared", requestId });
      }
      const saved = (await loadPlaybook(target)).bullets[0];
      expect(saved.helpfulCount).toBe(5);
      expect(saved.feedbackEvents).toHaveLength(5);
      expect(new Set(saved.feedbackEvents.flatMap(event => event.feedbackRequestId ?? [])).size).toBe(3);
    });
  });

  it("rejects conflicting use of one request ID without changing either rule", async () => {
    await withFeedbackWorkspace(async ({ repoCassDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      const playbook = createEmptyPlaybook();
      playbook.bullets = [createTestBullet({ id: "first-rule" }), createTestBullet({ id: "second-rule" })];
      await savePlaybook(playbook, target);
      const flags = { helpful: true, session: "/sessions/first", reason: "Saved a retry", requestId: "single-observation" };
      await recordFeedback("first-rule", flags);
      const before = await readFile(target);
      for (const [id, changed] of [
        ["second-rule", flags],
        ["first-rule", { ...flags, helpful: false, harmful: true }],
        ["first-rule", { ...flags, session: "/sessions/other" }],
        ["first-rule", { ...flags, reason: "A different observation" }],
      ] as const) {
        await expect(recordFeedback(id, changed)).rejects.toThrow("different feedback request");
      }
      expect(await readFile(target)).toEqual(before);
    });
  });

  it("CLI retries after a process restart return the original result without new feedback", async () => {
    await withFeedbackWorkspace(async ({ repo, repoCassDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "Test schema migrations before deployment");
      const run = () => Bun.spawnSync([
        process.execPath, path.join(import.meta.dir, "..", "src", "cm.ts"),
        "mark", "shared-rule", "--helpful", "--request-id", "cli-delivery", "--workspace", repo, "--json",
      ], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      const first = run();
      const second = run();
      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
      expect(JSON.parse(second.stdout.toString()).data).toEqual(JSON.parse(first.stdout.toString()).data);
      expect((await loadPlaybook(target)).bullets[0].helpfulCount).toBe(1);
    });
  });

  it("MCP advertises request IDs and applies repeat tool calls once", async () => {
    await withFeedbackWorkspace(async ({ repo, repoCassDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "Check the actual failing request");
      const args = { bulletId: "shared-rule", helpful: true, workspace: repo, requestId: "mcp-delivery" };
      const first = await callMcpTool("cm_feedback", args);
      expect(await callMcpTool("cm_feedback", args)).toEqual(first);
      expect((await loadPlaybook(target)).bullets[0].feedbackEvents).toHaveLength(1);
      const listed = await serveTest.routeRequest({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      if ("error" in listed) throw new Error(listed.error.message);
      const feedback = (listed.result as any).tools.find((tool: any) => tool.name === "cm_feedback");
      expect(feedback.inputSchema.properties.requestId).toMatchObject({ type: "string", minLength: 1, maxLength: 256 });
    });
  });

  for (const afterRename of [false, true]) {
    it(`recovers an interruption ${afterRename ? "after" : "before"} playbook replacement without losing newer feedback`, async () => {
      await withFeedbackWorkspace(async ({ repoCassDir, cassMemoryDir }) => {
        const target = path.join(repoCassDir, "playbook.yaml");
        await writeRule(target, "Wait for asynchronous persistence");
        const flags = { harmful: true, requestId: "interrupted-delivery" };
        await interruptMark(target, () => recordFeedback("shared-rule", flags), afterRename);
        const pending = JSON.parse(await readFile(await receiptFile(cassMemoryDir), "utf8"));
        expect(pending.complete).toBe(false);
        expect((await loadPlaybook(target)).bullets[0].harmfulCount).toBe(afterRename ? 1 : 0);
        await recordFeedback("shared-rule", { helpful: true, session: "/sessions/newer-observation" });
        const response = await recordFeedback("shared-rule", flags);
        expect(response).toEqual(pending.result);
        expect(await recordFeedback("shared-rule", flags)).toEqual(response);
        const saved = (await loadPlaybook(target)).bullets[0];
        expect(saved).toMatchObject({ helpfulCount: 1, harmfulCount: 1 });
        expect(saved.feedbackEvents).toHaveLength(2);
        expect(saved.feedbackEvents.find(event => event.feedbackRequestId)?.timestamp).toBe(pending.timestamp);
      });
    });
  }

  it("re-establishes a pending receipt's durability before every attempted mark", async () => {
    await withFeedbackWorkspace(async ({ repoCassDir, cassMemoryDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      const receipts = path.join(cassMemoryDir, "feedback", "requests");
      await writeRule(target, "Keep identity durable before publishing feedback");
      const flags = { helpful: true, requestId: "uncertain-receipt" };
      const rename = fs.rename;
      const interruption = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
        await rename(source, destination);
        if (path.dirname(String(destination)) === receipts && String(destination).endsWith(".json")) {
          // The rename is visible, but its directory flush has not run.
          throw new Error("injected receipt durability failure");
        }
      });
      try {
        for (let retry = 0; retry < 2; retry++) {
          await expect(recordFeedback("shared-rule", flags)).rejects.toThrow("receipt durability failure");
          const saved = (await loadPlaybook(target)).bullets[0];
          expect(saved.helpfulCount).toBe(0);
          expect(saved.feedbackEvents).toHaveLength(0);
        }
      } finally {
        interruption.mockRestore();
      }
      const pending = JSON.parse(await readFile(await receiptFile(cassMemoryDir), "utf8"));
      expect(pending.complete).toBe(false);
      expect(await recordFeedback("shared-rule", flags)).toEqual(pending.result);
      expect((await loadPlaybook(target)).bullets[0].helpfulCount).toBe(1);
    });
  });

  it("pending requests stay with the original global owner when a new repository override appears", async () => {
    await withFeedbackWorkspace(async ({ repoCassDir, cassMemoryDir }) => {
      const globalPath = path.join(cassMemoryDir, "playbook.yaml");
      const repoPath = path.join(repoCassDir, "playbook.yaml");
      await writeRule(globalPath, "Preserve the original global instruction");
      const flags = { helpful: true, requestId: "owner-before-shadow" };
      await interruptMark(globalPath, () => recordFeedback("shared-rule", flags));
      await writeRule(repoPath, "Do not attribute the older observation to this new instruction");
      await recordFeedback("shared-rule", flags);
      expect((await loadPlaybook(globalPath)).bullets[0].helpfulCount).toBe(1);
      expect((await loadPlaybook(repoPath)).bullets[0].helpfulCount).toBe(0);
    });
  });

  it("does not replay a pending mark onto a changed instruction or an unauthorized path", async () => {
    await withFeedbackWorkspace(async ({ dir, repoCassDir, cassMemoryDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "The original instruction");
      const flags = { helpful: true, requestId: "frozen-definition" };
      await interruptMark(target, () => recordFeedback("shared-rule", flags));
      const receiptPath = await receiptFile(cassMemoryDir);
      const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
      const replacement = await loadPlaybook(target);
      replacement.bullets[0].content = "An incompatible replacement instruction";
      await savePlaybook(replacement, target);
      await expect(recordFeedback("shared-rule", flags)).rejects.toThrow("different instruction");
      expect((await loadPlaybook(target)).bullets[0].helpfulCount).toBe(0);

      const outside = path.join(dir, "unrelated-playbook.yaml");
      await writeRule(outside, "An unrelated owner's instruction");
      const before = await readFile(outside);
      await writeFile(receiptPath, JSON.stringify({ ...receipt, playbookPath: outside }));
      await expect(recordFeedback("shared-rule", flags)).rejects.toThrow("does not belong");
      expect(await readFile(outside)).toEqual(before);
    });
  });

  it("scrubbed marks remain retracted during pending replay and later import", async () => {
    await withFeedbackWorkspace(async ({ repoCassDir, cassMemoryDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "Prefer evidence over repeated delivery");
      const flags = { helpful: true, session: "/sessions/remove-this-observation", requestId: "retracted-delivery" };
      await interruptMark(target, () => recordFeedback("shared-rule", flags), true);
      const receipt = JSON.parse(await readFile(await receiptFile(cassMemoryDir), "utf8"));
      const original = (await loadPlaybook(target)).bullets[0];
      const scrubbed = await loadPlaybook(target);
      const config = createTestConfig();
      scrubFeedbackFromSessions(scrubbed, session => session === flags.session, config);
      await savePlaybook(scrubbed, target);
      expect(await recordFeedback("shared-rule", flags)).toEqual(receipt.result);
      const replayed = await loadPlaybook(target);
      expect(replayed.bullets[0].feedbackEvents).toHaveLength(0);
      expect(replayed.bullets[0].helpfulCount).toBe(0);
      // Import/re-serialization may alter delivery metadata; request identity
      // and the user's correction must still survive that transformation.
      original.feedbackEvents[0].timestamp = new Date().toISOString();
      expect(mergeImportedBullet(replayed.bullets[0], original, config)).toBe(0);
      expect(replayed.bullets[0].feedbackEvents).toHaveLength(0);
    });
  });

  it("invalid request IDs and corrupt receipts fail without adding feedback", async () => {
    await withFeedbackWorkspace(async ({ repoCassDir, cassMemoryDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "Validate the observation's identity");
      for (const requestId of ["", " \t ", "x".repeat(257), 42, null]) {
        await expect(recordFeedback("shared-rule", { helpful: true, requestId: requestId as any })).rejects.toThrow("requestId");
        const response = await serveTest.routeRequest({
          jsonrpc: "2.0", id: 4, method: "tools/call",
          params: { name: "cm_feedback", arguments: { bulletId: "shared-rule", helpful: true, requestId } },
        });
        expect("error" in response).toBe(true);
      }
      expect((await loadPlaybook(target)).bullets[0].helpfulCount).toBe(0);
      const flags = { helpful: true, requestId: "durable-delivery" };
      await recordFeedback("shared-rule", flags);
      await writeFile(await receiptFile(cassMemoryDir), "{unfinished receipt");
      const before = await readFile(target);
      await expect(recordFeedback("shared-rule", flags)).rejects.toThrow();
      expect(await readFile(target)).toEqual(before);
    });
  });
});

describe("feedback follows the workspace used for retrieval", () => {
  it("protects CLI and MCP notes on a global rule even without a session or request ID", async () => {
    await withFeedbackWorkspace(async ({ dir, repo, cassMemoryDir }) => {
      const source = path.join(dir, "review-project");
      runGit("init", "--quiet", source);
      await mkdir(path.join(source, ".cass"));
      const policy = path.join(source, ".cass", "config.json");
      const setPolicy = (extraPatterns: string[]) =>
        writeFile(policy, JSON.stringify({ sanitization: { extraPatterns } }));
      await setPolicy(["REVIEW_PRIVATE"]);
      const target = path.join(cassMemoryDir, "playbook.yaml");
      const bulletId = "b-shared-note";
      const memory = createEmptyPlaybook();
      memory.bullets = [createTestBullet({ id: bulletId, content: "Verify release manifests" })];
      await savePlaybook(memory, target);
      const cli = Bun.spawnSync([
        process.execPath, path.join(import.meta.dir, "..", "src", "cm.ts"),
        "mark", bulletId, "--helpful", "--reason", "Caught REVIEW_PRIVATE before rollout",
        "--workspace", source, "--json",
      ], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      expect(cli.exitCode).toBe(0);
      const harmful = await callMcpTool("cm_feedback", {
        bulletId, workspace: source, harmful: true, reason: "Missed REVIEW_PRIVATE and LATER_PRIVATE",
      });
      expect(harmful.success).toBe(true);
      const stored = await readFile(target, "utf8");
      expect(stored).not.toContain("REVIEW_PRIVATE");
      const saved = await loadPlaybook(target);
      const sourceWorkspace = await fs.realpath(source);
      expect(saved.bullets[0]).toMatchObject({ helpfulCount: 1, harmfulCount: 1, feedbackEvents: [
        { type: "helpful", context: "Caught [REDACTED] before rollout", sourceWorkspace },
        { type: "harmful", reason: "other", context: "Missed [REDACTED] and LATER_PRIVATE", sourceWorkspace },
      ] });
      const config = createTestConfig({ playbookPath: target, diaryDir: path.join(cassMemoryDir, "diary") });
      const sources = await snapshotRuleSourceProvenance(saved.bullets, config);
      expect(sources.workspaces).toContain(sourceWorkspace);
      const portable = await projectPlaybookForExport(saved, config, { portable: true });
      expect(JSON.stringify(portable)).not.toContain(sourceWorkspace);
      expect(portable.bullets[0].feedbackEvents[1].context).toContain("LATER_PRIVATE");

      // A different checkout sees the updated policy without a transcript
      // to recover the note's source or a rewrite of the persisted event.
      await setPolicy(["LATER_PRIVATE"]);
      const why = await callMcpTool("cm_why", { bulletId, workspace: repo, history: false });
      expect(JSON.stringify(why)).not.toContain("LATER_PRIVATE");
      expect(why.feedbackHistory).toContainEqual(expect.objectContaining({ context: "Missed [REDACTED] and [REDACTED]" }));
      await expect(projectPlaybookForExport(saved, config, { portable: true })).rejects.toThrow("feedback identity");
      expect(await readFile(target, "utf8")).toBe(stored);
    });
  });

  it("checks the feedback session's policy before writing and preserves completed request identity", async () => {
    await withFeedbackWorkspace(async ({ dir, repo, repoCassDir }) => {
      const target = path.join(repoCassDir, "playbook.yaml");
      await writeRule(target, "Check the release manifest");
      const source = path.join(dir, "session-project");
      runGit("init", "--quiet", source);
      await mkdir(path.join(source, ".cass"));
      const policy = path.join(source, ".cass", "config.json");
      const session = path.join(dir, "feedback.jsonl");
      await writeFile(session, JSON.stringify({ cwd: source, role: "user", content: "Review the manifest" }) + "\n");
      const flags = { workspace: repo, session, helpful: true, reason: "Checked PRIVATE_SESSION", requestId: "note" };
      await writeFile(policy, JSON.stringify({ sanitization: { extraPatterns: ["PRIVATE_SESSION"] } }));
      const response = await recordFeedback("shared-rule", flags);
      expect((await loadPlaybook(target)).bullets[0].feedbackEvents[0].context).toBe("Checked [REDACTED]");
      const stored = await readFile(target, "utf8");
      await writeFile(policy, "{ invalid source policy");
      expect(await recordFeedback("shared-rule", flags)).toEqual(response);
      await expect(recordFeedback("shared-rule", { ...flags, requestId: undefined })).rejects.toThrow("source sanitization policy");
      expect(await readFile(target, "utf8")).toBe(stored);
    });
  });

  it("MCP feedback updates the requested repository and its scoring config, even with colliding IDs", async () => {
    await withFeedbackWorkspace(async ({ dir, repo, repoCassDir, cassMemoryDir }) => {
      const requested = path.join(dir, "requested-project");
      runGit("init", "--quiet", requested);
      const requestedCass = path.join(requested, ".cass");
      const requestedPlaybook = path.join(requestedCass, "playbook.yaml");
      const launchPlaybook = path.join(repoCassDir, "playbook.yaml");
      const globalPlaybook = path.join(cassMemoryDir, "playbook.yaml");
      await writeRule(launchPlaybook, "Run migration checks with alpha scripts");
      await writeRule(requestedPlaybook, "Run migration checks with beta scripts");
      await writeRule(globalPlaybook, "Run migration checks with unrelated global scripts");
      await writeFile(path.join(requestedCass, "config.json"), JSON.stringify({
        schema_version: 1,
        scoring: { minFeedbackForActive: 1, minHelpfulForProven: 1 },
      }));

      const context = await callMcpTool("cm_context", {
        task: "Run migration checks with beta scripts", workspace: requested,
      });
      expect(context.relevantBullets.map((b: any) => b.content)).toEqual([
        "Run migration checks with beta scripts",
      ]);
      const feedback = await callMcpTool("cm_feedback", {
        bulletId: context.relevantBullets[0].id, helpful: true, workspace: requested,
        session: "/sessions/beta.jsonl",
      });
      expect(feedback.success).toBe(true);
      expect(feedback.state).toBe("proven");
      const target = (await loadPlaybook(requestedPlaybook)).bullets[0];
      expect(target.helpfulCount).toBe(1);
      expect(target.feedbackEvents[0].sessionPath).toBe("/sessions/beta.jsonl");
      expect((await loadPlaybook(launchPlaybook)).bullets[0].helpfulCount).toBe(0);
      expect((await loadPlaybook(globalPlaybook)).bullets[0].helpfulCount).toBe(0);
      expect(process.cwd()).toBe(repo);
    });
  });

  it("the CLI accepts a relative --workspace path and updates that repository only", async () => {
    await withFeedbackWorkspace(async ({ dir, repo, repoCassDir }) => {
      const requested = path.join(dir, "requested project");
      runGit("init", "--quiet", requested);
      const launchPlaybook = path.join(repoCassDir, "playbook.yaml");
      const requestedPlaybook = path.join(requested, ".cass", "playbook.yaml");
      await writeRule(launchPlaybook, "Run alpha migration checks");
      await writeRule(requestedPlaybook, "Run beta migration checks");

      const result = Bun.spawnSync([
        process.execPath, path.join(import.meta.dir, "..", "src", "cm.ts"),
        "mark", "shared-rule", "--helpful", "--workspace", path.relative(repo, requested), "--json",
      ], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.toString());
      expect(output.success).toBe(true);
      expect(output.data.bulletId).toBe("shared-rule");
      expect((await loadPlaybook(requestedPlaybook)).bullets[0].helpfulCount).toBe(1);
      expect((await loadPlaybook(launchPlaybook)).bullets[0].helpfulCount).toBe(0);
    });
  });

  it("does not fall back to the launch repository when a requested workspace lacks the rule", async () => {
    await withFeedbackWorkspace(async ({ dir, repoCassDir }) => {
      const requested = path.join(dir, "empty-project");
      runGit("init", "--quiet", requested);
      const launchPlaybook = path.join(repoCassDir, "playbook.yaml");
      await writeRule(launchPlaybook, "Run alpha migration checks", "only-in-launch-repo");
      await expect(recordFeedback("only-in-launch-repo", { helpful: true, workspace: requested }))
        .rejects.toThrow("not found");
      expect((await loadPlaybook(launchPlaybook)).bullets[0].helpfulCount).toBe(0);
      expect(await exists(path.join(requested, ".cass", "playbook.yaml"))).toBe(false);
    });
  });

  for (const localPlaybook of [false, true]) {
    it(`linked-worktree feedback updates the ${localPlaybook ? "local" : "main"} playbook that supplied context`, async () => {
      await withFeedbackWorkspace(async ({ dir, repo, repoCassDir, cassMemoryDir }) => {
        runGit("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
          "commit", "--allow-empty", "--quiet", "-m", "fixture");
        const linked = path.join(dir, "linked-worktree");
        runGit("-C", repo, "worktree", "add", "--detach", "--quiet", linked);
        const mainPlaybook = path.join(repoCassDir, "playbook.yaml");
        const linkedPlaybook = path.join(linked, ".cass", "playbook.yaml");
        const globalPlaybook = path.join(cassMemoryDir, "playbook.yaml");
        await writeRule(mainPlaybook, "Run migration checks with main checkout scripts");
        await writeRule(globalPlaybook, "Run migration checks with unrelated global scripts");
        if (localPlaybook) await writeRule(linkedPlaybook, "Run migration checks with linked checkout scripts");
        process.chdir(linked);

        const expectedContent = localPlaybook
          ? "Run migration checks with linked checkout scripts"
          : "Run migration checks with main checkout scripts";
        const context = await generateContextResult("Run migration checks", { history: 0 });
        expect(context.result.relevantBullets.map(b => b.content)).toEqual([expectedContent]);
        await recordFeedback(context.result.relevantBullets[0].id, { helpful: true });
        expect((await loadPlaybook(localPlaybook ? linkedPlaybook : mainPlaybook)).bullets[0].helpfulCount).toBe(1);
        expect((await loadPlaybook(globalPlaybook)).bullets[0].helpfulCount).toBe(0);
        if (localPlaybook) {
          expect((await loadPlaybook(mainPlaybook)).bullets[0].helpfulCount).toBe(0);
        } else {
          expect(await exists(linkedPlaybook)).toBe(false);
        }
      });
    });
  }

  it("validates workspace before recording feedback through either API", async () => {
    for (const workspace of ["", " \t ", 42, null]) {
      await expect(recordFeedback("shared-rule", { helpful: true, workspace: workspace as any }))
        .rejects.toThrow("workspace");
      const response = await serveTest.routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "cm_feedback", arguments: { bulletId: "shared-rule", helpful: true, workspace } },
      });
      expect("error" in response).toBe(true);
      if ("error" in response) expect(response.error.message).toContain("workspace");
    }
  });

  it("advertises the feedback workspace argument to MCP clients", async () => {
    const response = await serveTest.routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect("result" in response).toBe(true);
    if ("result" in response) {
      const feedback = (response.result as any).tools.find((tool: any) => tool.name === "cm_feedback");
      expect(feedback.inputSchema.properties.workspace.type).toBe("string");
    }
  });
});

describe("feedback preserves ambiguous legacy rules", () => {
  for (const owner of ["global", "repository"] as const) {
    it(`rejects a duplicate ID in the ${owner} playbook without changing either rule or falling back`, async () => {
      await withFeedbackWorkspace(async ({ repo, repoCassDir, cassMemoryDir }) => {
        const globalPath = path.join(cassMemoryDir, "playbook.yaml");
        const repoPath = path.join(repoCassDir, "playbook.yaml");
        const target = owner === "global" ? globalPath : repoPath;
        const duplicateId = "b-ambiguous-legacy";
        const playbook = createEmptyPlaybook();
        playbook.bullets = [
          createTestBullet({
            id: duplicateId, content: "Preserve the first distinct learned instruction.",
            helpfulCount: 1, sourceSessions: ["earlier-session"],
            feedbackEvents: [{ type: "helpful", timestamp: "2026-10-28T12:00:00Z", sessionPath: "earlier-session" }],
          }),
          createTestBullet({ id: duplicateId, content: "Preserve the second distinct learned instruction." }),
        ];
        await savePlaybook(playbook, target);
        if (owner === "repository") await writeRule(globalPath, "Do not redirect repository feedback here.", duplicateId);
        else await savePlaybook(createEmptyPlaybook(), repoPath);
        const blockedPath = path.join(path.dirname(target), "blocked.log");
        const blocked = JSON.stringify({ id: "b-blocked", content: "Retain blocked state.", reason: "unsafe", forgottenAt: "2026-10-28T12:00:00Z" }) + "\n";
        await writeFile(blockedPath, blocked);
        const before = await Promise.all([globalPath, repoPath, blockedPath].map(file => readFile(file)));

        await expect(recordFeedback(duplicateId, { helpful: true, workspace: repo }))
          .rejects.toThrow(/ambiguous.*id/i);
        const result = Bun.spawnSync([
          process.execPath, path.join(import.meta.dir, "..", "src", "cm.ts"),
          "mark", duplicateId, "--harmful", "--workspace", repo, "--json",
        ], { cwd: repo, stdout: "pipe", stderr: "pipe" });
        expect(result.exitCode).not.toBe(0);
        const payload = JSON.parse(result.stdout.toString());
        expect(payload.success).toBe(false);
        expect(payload.error.message).toMatch(/ambiguous.*id/i);
        expect(payload.error.message).toContain(target);
        expect(await Promise.all([globalPath, repoPath, blockedPath].map(file => readFile(file)))).toEqual(before);
      });
    });
  }

  it("a unique repository override remains writable when the shadowed global ID is duplicated", async () => {
    await withFeedbackWorkspace(async ({ repo, repoCassDir, cassMemoryDir }) => {
      const globalPath = path.join(cassMemoryDir, "playbook.yaml");
      const repoPath = path.join(repoCassDir, "playbook.yaml");
      const global = createEmptyPlaybook();
      global.bullets = [
        createTestBullet({ id: "b-shadowed", content: "First preserved global instruction." }),
        createTestBullet({ id: "b-shadowed", content: "Second preserved global instruction." }),
      ];
      await savePlaybook(global, globalPath);
      await writeRule(repoPath, "Use this repository's explicit override.", "b-shadowed");
      const originalGlobal = await readFile(globalPath);
      await recordFeedback("b-shadowed", { helpful: true, workspace: repo });
      expect((await loadPlaybook(repoPath)).bullets[0].helpfulCount).toBe(1);
      expect(await readFile(globalPath)).toEqual(originalGlobal);
    });
  });

  it("unrelated duplicate IDs do not prevent feedback on a unique learned rule", async () => {
    await withFeedbackWorkspace(async ({ repo, repoCassDir }) => {
      const repoPath = path.join(repoCassDir, "playbook.yaml");
      const playbook = createEmptyPlaybook();
      playbook.bullets = [
        createTestBullet({ id: "b-duplicate", content: "First unrelated preserved instruction." }),
        createTestBullet({ id: "b-duplicate", content: "Second unrelated preserved instruction." }),
        createTestBullet({ id: "b-unique", content: "This uniquely addressed rule received feedback." }),
      ];
      await savePlaybook(playbook, repoPath);
      const original = await loadPlaybook(repoPath);
      await recordFeedback("b-unique", { helpful: true, workspace: repo });
      const updated = await loadPlaybook(repoPath);
      expect(updated.bullets.slice(0, 2)).toEqual(original.bullets.slice(0, 2));
      expect(updated.bullets[2].helpfulCount).toBe(1);
    });
  });
});
