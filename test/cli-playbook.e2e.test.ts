/**
 * E2E Tests for CLI playbook command - Playbook management
 *
 * Tests the `cm playbook` command for listing, adding, removing,
 * getting, exporting, and importing playbook bullets.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { recordFeedback } from "../src/commands/mark.js";
import { playbookCommand } from "../src/commands/playbook.js";
import { __test as serve } from "../src/commands/serve.js";
import { onboardCommand } from "../src/commands/onboard.js";
import { undoCommand } from "../src/commands/undo.js";
import { loadConfig } from "../src/config.js";
import { withLock } from "../src/lock.js";
import { getOnboardProgress, getStatePath, markSessionProcessed } from "../src/onboard-state.js";
import { loadPlaybook } from "../src/playbook.js";
import { getFeedbackMultiplier } from "../src/scoring.js";
import { PLAYBOOK_INPUT_LIMITS } from "../src/input-limits.js";
import { withTempGitRepo } from "./helpers/git.js";
import { createE2ELogger } from "./helpers/e2e-logger.js";
import { TestEnv, withTempCassHome } from "./helpers/temp.js";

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

// Helper to create a valid test playbook
function createTestPlaybook(bullets: any[] = []) {
  const now = new Date().toISOString();
  return {
    schema_version: 2,
    name: "test-playbook",
    description: "Test playbook for E2E tests",
    metadata: {
      createdAt: now,
      totalReflections: 0,
      totalSessionsProcessed: 0,
    },
    bullets: bullets,
    deprecatedPatterns: [],
  };
}

// Helper to create a valid test bullet
function createTestBullet(
  overrides: Partial<{
    id: string;
    content: string;
    kind: string;
    category: string;
    scope: string;
    workspace?: string;
    tags: string[];
    maturity: string;
    isNegative?: boolean;
    effectiveScore?: number;
    helpfulCount?: number;
    harmfulCount?: number;
    deprecated?: boolean;
  }> = {},
) {
  const now = new Date().toISOString();
  return {
    id: overrides.id || `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    content: overrides.content || "Test bullet content",
    kind: overrides.kind || "stack_pattern",
    category: overrides.category || "testing",
    scope: overrides.scope || "global",
    workspace: overrides.workspace,
    tags: overrides.tags || [],
    maturity: overrides.maturity || "candidate",
    isNegative: overrides.isNegative || false,
    effectiveScore: overrides.effectiveScore ?? 0.8,
    state: "active",
    type: overrides.isNegative ? "anti-pattern" : "rule",
    helpfulCount: overrides.helpfulCount ?? 0,
    harmfulCount: overrides.harmfulCount ?? 0,
    deprecated: overrides.deprecated ?? false,
    createdAt: now,
    updatedAt: now,
  };
}

describe("Manual session extraction", () => {
  it("preserves pitfalls and distinguishes their session credits when retrying a mixed batch", async () => {
    await withTempCassHome(async (env) => {
      const session = path.join(env.home, "session.jsonl");
      const content = "Regenerate the fixture during the test";
      const file = path.join(env.home, "rules.json");
      await writeFile(file, JSON.stringify([{ content }, { content, antiPattern: false }]));
      const capture = captureConsole();
      try {
        await playbookCommand("add", [content], { session, antiPattern: true, json: true });
        for (let i = 0; i < 2; i++) {
          await playbookCommand("add", [], { session, file, antiPattern: true, json: true });
        }
        const bullets = yaml.parse(await readFile(env.playbookPath, "utf8")).bullets;
        expect(bullets).toHaveLength(2);
        expect(bullets[0]).toMatchObject({ content, kind: "anti_pattern", type: "anti-pattern", isNegative: true });
        expect(bullets[1]).toMatchObject({ content, kind: "workflow_rule", type: "rule", isNegative: false });
        expect(await getOnboardProgress()).toMatchObject({ sessionsProcessed: 1, rulesExtracted: 2 });
      } finally {
        capture.restore();
      }
    });
  });
});

describe("Batch named applicability", () => {
  async function searchRules(query: string, workspace: string, selectors: Record<string, string> = {}) {
    const response = await serve.routeRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "memory_search", arguments: { query, scope: "playbook", workspace, ...selectors } },
    });
    if ("error" in response) throw new Error(response.error.message);
    return JSON.parse(response.result.content[0].text).playbook as Array<{ id: string }>;
  }

  it("preserves named applicability through storage, session replay, and scoped retrieval", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      const content = "Use bounded retries for transient service failures.";
      const rules = [
        { content, scope: "language", scopeKey: " python " },
        { content, scope: "language", scopeKey: "rust" },
        { content, scope: "framework", scopeKey: "django" },
        { content, scope: "task", scopeKey: "deployment" },
      ];
      const file = path.join(env.home, "scoped-rules.json");
      const session = path.join(env.home, "session.jsonl");
      await writeFile(file, JSON.stringify(rules));
      const capture = captureConsole();
      try {
        await playbookCommand("add", [], { file, session, json: true });
        const added = JSON.parse(capture.logs.at(-1)!).data;
        expect(added.summary).toEqual({ total: 4, succeeded: 4, skipped: 0, failed: 0 });
        expect(added.added.map((rule: { scope: string; scopeKey: string }) => [rule.scope, rule.scopeKey]))
          .toEqual(rules.map(rule => [rule.scope, rule.scopeKey.trim()]));
        await playbookCommand("add", [], { file, session, json: true });
        expect(JSON.parse(capture.logs.at(-1)!).data.summary)
          .toEqual({ total: 4, succeeded: 0, skipped: 4, failed: 0 });
        const saved = await loadPlaybook(env.playbookPath);
        expect(saved.bullets.map(rule => [rule.scope, rule.scopeKey]))
          .toEqual(rules.map(rule => [rule.scope, rule.scopeKey.trim()]));
        expect(saved.bullets.every(rule => rule.sourceSessions.includes(session))).toBe(true);
        expect(await getOnboardProgress()).toMatchObject({ sessionsProcessed: 1, rulesExtracted: 4 });
        const matching = await searchRules(content, env.home,
          { language: "python", framework: "unrelated", taskType: "unrelated" });
        expect(matching.map(rule => rule.id)).toEqual([saved.bullets[0].id]);
        expect(await searchRules(content, env.home,
          { language: "javascript", framework: "unrelated", taskType: "unrelated" })).toEqual([]);

        // The old default remains a distinct global extraction, including on retry.
        await playbookCommand("add", [content], { session, json: true });
        const global = JSON.parse(capture.logs.at(-1)!).data.bullet;
        expect(global.scope).toBe("global");
        await playbookCommand("add", [content], { session, json: true });
        expect(JSON.parse(capture.logs.at(-1)!).data).toMatchObject({ alreadyAdded: true, bullet: { id: global.id } });
        expect(await getOnboardProgress()).toMatchObject({ sessionsProcessed: 1, rulesExtracted: 5 });
      } finally {
        capture.restore();
      }
    });
  });

  it("rejects invalid named applicability instead of broadening it into global advice", async () => {
    await withTempCassHome(async env => {
      const invalid = [
        { scope: "language" },
        { scope: "language", scopeKey: "  " },
        { scope: "language", scopeKey: "x".repeat(1001) },
        { scope: "framework", scopeKey: null },
        { scope: "unknown", scopeKey: "python" },
        { scopeKey: "python" },
        { scope: "global", scopeKey: "python" },
        { scope: "workspace" },
        { scope: "workspace", workspace: env.home },
      ];
      const file = path.join(env.home, "invalid-scopes.json");
      await writeFile(file, JSON.stringify([
        ...invalid.map((selectors, index) => ({ content: `Invalid scoped rule ${index}`, ...selectors })),
        { content: "Keep an explicit rollback plan before applying database schema changes." },
      ]));
      const capture = captureConsole();
      try {
        await playbookCommand("add", [], { file, json: true });
        const result = JSON.parse(capture.logs.at(-1)!).data;
        expect(result.success).toBe(false);
        expect(result.summary).toEqual({ total: 10, succeeded: 1, skipped: 0, failed: 9 });
        expect(result.failed).toHaveLength(9);
        const stored = await loadPlaybook(env.playbookPath);
        expect(stored.bullets).toHaveLength(1);
        expect(stored.bullets[0].scope).toBe("global");
        expect(stored.bullets[0].scopeKey).toBeUndefined();
      } finally {
        capture.restore();
      }
    });
  });

  it("keeps named applicability in the selected repo and preserves workspace defaults", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async repo => {
        const cwd = process.cwd();
        await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
        const content = "Use bounded retries for transient service failures.";
        const file = path.join(env.home, "repo-scopes.json");
        const session = path.join(env.home, "session.jsonl");
        await writeFile(file, JSON.stringify([
          { content, scope: "language", scopeKey: "python" },
          { content: "Review database migrations before publishing a deployment." },
        ]));
        const capture = captureConsole();
        try {
          process.chdir(repo);
          await playbookCommand("add", [], { file, session, repo: true, json: true });
          expect(JSON.parse(capture.logs.at(-1)!).data.summary.succeeded).toBe(2);
          const saved = await loadPlaybook(path.join(repo, ".cass", "playbook.yaml"));
          expect(saved.bullets.map(rule => [rule.scope, rule.scopeKey]))
            .toEqual([["language", "python"], ["workspace", undefined]]);
          expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(0);
          const local = await searchRules(content, repo, { language: "python" });
          expect(local.map(rule => rule.id)).toContain(saved.bullets[0].id);
          expect(await searchRules(content, env.home, { language: "python" })).toEqual([]);
          await playbookCommand("add", [], { file, session, repo: true, json: true });
          expect(JSON.parse(capture.logs.at(-1)!).data.summary.skipped).toBe(2);
          expect(await getOnboardProgress()).toMatchObject({ sessionsProcessed: 1, rulesExtracted: 2 });
        } finally {
          process.chdir(cwd);
          capture.restore();
        }
      });
    });
  });

  it("limits strict similarity checks to the same applicability and interpretation", async () => {
    await withTempCassHome(async env => {
      let embeddingRequests = 0;
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
        const { input } = await request.json() as { input: string | string[] };
        embeddingRequests++;
        return Response.json({ embeddings: (Array.isArray(input) ? input : [input]).map(() => [1, 0]) });
      } });
      const capture = captureConsole();
      try {
        await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: true,
          embeddingBackend: "ollama", embeddingModel: "batch-scope-fixture", ollamaBaseUrl: `http://127.0.0.1:${server.port}` }));
        const content = "When debugging asynchronous code, always check for unhandled promise rejections.";
        const rules = [
          { scope: "language", scopeKey: "python" },
          { scope: "language", scopeKey: "rust" },
          { scope: "language", scopeKey: "python", antiPattern: true },
          { scope: "framework", scopeKey: "django" },
          { scope: "task", scopeKey: "deployment" },
          { scope: "language", scopeKey: "python" },
        ];
        const file = path.join(env.home, "strict-scopes.json");
        await writeFile(file, JSON.stringify(rules.map(rule => ({ content, category: "debugging", ...rule }))));
        await playbookCommand("add", [], { file, check: true, strict: true, json: true });
        const result = JSON.parse(capture.logs.at(-1)!).data;
        expect(result.summary).toEqual({ total: 6, succeeded: 5, skipped: 1, failed: 0 });
        expect(result.skipped[0].validation.warnings).toContainEqual(expect.objectContaining({ type: "similarity" }));
        expect(embeddingRequests).toBeGreaterThan(0);
        expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(5);
      } finally {
        capture.restore();
        server.stop(true);
      }
    });
  });
});

describe("E2E: cm playbook repair", () => {
  const cliPath = path.resolve(import.meta.dir, "../src/cm.ts");

  async function runCli(env: TestEnv, args: string[]) {
    const proc = Bun.spawn([process.execPath, "run", cliPath, ...args], {
      cwd: env.home,
      env: { ...process.env, HOME: env.home, CASS_MEMORY_HOME: env.cassMemoryDir, NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  function repairFixture() {
    return createTestPlaybook([{
      ...createTestBullet({ id: "b-repair", content: "Preserve recovery evidence", helpfulCount: 3 }),
      embedding: [0.1, 0.2, 0.3],
      feedbackEvents: [{ type: "helpful", timestamp: "2026-10-28T00:00:00.000Z", context: "keep this" }],
      extraLearnedState: { observations: ["keep unknown fields too"] },
    }]);
  }

  it("requires an explicit repair operation and rejects ambiguous/nonlocal selectors", async () => {
    await withTempCassHome(async (env) => {
      const original = yaml.stringify(repairFixture());
      await writeFile(env.playbookPath, original);
      for (const args of [
        [],
        ["--strip-embeddings", "--file", env.playbookPath, "--repo"],
        ["--strip-embeddings", "--file", "-"],
        ["--strip-embeddings", "--file", "https://example.invalid/playbook.yaml"],
        ["--recover-limits", "--strip-embeddings"],
        ["--recover-limits", "--repo"],
      ]) {
        const result = await runCli(env, ["playbook", "repair", ...args, "--json"]);
        expect(result.exitCode).not.toBe(0);
        expect(JSON.parse(result.stdout).success).toBe(false);
      }
      expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      expect((await readdir(env.cassMemoryDir)).filter((name) => name.includes("backup"))).toEqual([]);
    });
  });

  it("previews and applies normal-sized repairs with useful output and a byte-exact backup", async () => {
    await withTempCassHome(async (env) => {
      const playbook = repairFixture();
      const original = yaml.stringify(playbook);
      await writeFile(env.playbookPath, original);
      const preview = await runCli(env, ["playbook", "repair", "--strip-embeddings", "--dry-run", "--json"]);
      expect(preview.exitCode).toBe(0);
      const previewJson = JSON.parse(preview.stdout);
      expect(previewJson.success).toBe(true);
      expect(previewJson.effect).toBe(false);
      expect(previewJson.data).toMatchObject({ dryRun: true, changed: false, wouldChange: true, bulletCount: 1, embeddingsRemoved: 1, backupPath: null, preservationVerified: true });
      expect(previewJson.data.sha256Before).toMatch(/^[0-9a-f]{64}$/);
      expect(previewJson.data.bytesSaved).toBeGreaterThan(0);
      expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      expect((await readdir(env.cassMemoryDir)).filter((name) => name.includes("backup"))).toEqual([]);

      const applied = await runCli(env, ["playbook", "repair", "--strip-embeddings", "--json"]);
      expect(applied.exitCode).toBe(0);
      const result = JSON.parse(applied.stdout);
      expect(result.success).toBe(true);
      expect(result.data.changed).toBe(true);
      expect(await readFile(result.data.backupPath, "utf8")).toBe(original);
      const { embedding, ...preserved } = playbook.bullets[0];
      expect(yaml.parse(await readFile(env.playbookPath, "utf8"))).toEqual({ ...playbook, bullets: [preserved] });

      const noOp = await runCli(env, ["playbook", "repair", "--strip-embeddings"]);
      expect(noOp.exitCode).toBe(0);
      expect(noOp.stdout).toContain("No inline embeddings found; no files changed.");
      const stats = await runCli(env, ["stats", "--json"]);
      expect(stats.exitCode).toBe(0);
      expect(JSON.parse(stats.stdout).success).toBe(true);
    });
  });

  it("can explicitly repair a local file even with broken configuration", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, "{invalid config");
      const alternate = path.join(env.home, "trusted-legacy.yaml");
      await writeFile(alternate, yaml.stringify(repairFixture()));
      const result = await runCli(env, ["playbook", "repair", "--strip-embeddings", "--file", alternate, "--dry-run", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).data.path).toBe(alternate);
      expect(await readFile(env.configPath, "utf8")).toBe("{invalid config");
    });
  });

  it("recovers trusted limits through the CLI and restores context without rewriting learned state", async () => {
    await withTempCassHome(async (env) => {
      const playbook = repairFixture();
      playbook.bullets[0].extraLearnedState.observations = Array.from({ length: 160 }, (_, i) => `Preserve observation ${i}`);
      const original = yaml.stringify(playbook, { aliasDuplicateObjects: false });
      const config = JSON.stringify({ embeddingModel: "none", semanticSearchEnabled: false,
        playbookLimits: { maxNodes: 100 }, minRelevanceScore: 0, minRelativeRelevance: 0 });
      await writeFile(env.configPath, config);
      await writeFile(env.playbookPath, original);
      const failedStats = await runCli(env, ["stats", "--json"]);
      expect(failedStats.exitCode).not.toBe(0);
      const failure = JSON.parse(failedStats.stdout);
      expect(failure.success).toBe(false);
      // The failure must lead to cm's own recovery, not to a bug report (#101).
      const steps: string[] = failure.error.recovery;
      expect(steps.some(step => step.includes("playbook repair --recover-limits --dry-run"))).toBe(true);
      expect(steps.some(step => step.includes("bug report"))).toBe(false);
      const failedContext = await runCli(env, ["context", "Preserve recovery evidence", "--history", "0"]);
      expect(failedContext.exitCode).not.toBe(0);
      expect(failedContext.stderr).toContain("playbook repair --recover-limits --dry-run");

      const preview = await runCli(env, ["playbook", "repair", "--recover-limits", "--dry-run", "--json"]);
      expect(preview.exitCode).toBe(0);
      expect(JSON.parse(preview.stdout).data).toMatchObject({ changed: false, wouldChange: true,
        preservationVerified: true, backupPath: null, bulletCount: 1 });
      expect(await readFile(env.configPath, "utf8")).toBe(config);
      expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      const recovered = await runCli(env, ["playbook", "repair", "--recover-limits", "--json"]);
      expect(recovered.exitCode).toBe(0);
      const data = JSON.parse(recovered.stdout).data;
      expect(data).toMatchObject({ changed: true, preservationVerified: true });
      expect(data.sha256Before).toBe(data.sha256After);
      expect(await readFile(data.backupPath, "utf8")).toBe(config);
      expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      const context = await runCli(env, ["context", "Preserve recovery evidence", "--history", "0", "--json"]);
      expect(context.exitCode).toBe(0);
      expect(JSON.parse(context.stdout).data.relevantBullets.map((bullet: any) => bullet.id)).toContain("b-repair");
      const noOp = await runCli(env, ["playbook", "repair", "--recover-limits"]);
      expect(noOp.exitCode).toBe(0);
      expect(noOp.stdout).toContain("Current trusted limits already fit this playbook; no files changed.");
    });
  });

  it("archives explicitly selected retired rules through the CLI while retaining a complete original snapshot", async () => {
    await withTempCassHome(async (env) => {
      const source = repairFixture().bullets[0];
      const playbook = createTestPlaybook([
        { ...source, id: "b-archive-retired", state: "retired", pinned: false },
        { ...source, id: "b-archive-pinned", state: "retired", pinned: true },
        { ...source, id: "b-archive-candidate", maturity: "candidate", feedbackEvents: [], helpfulCount: 0 },
      ]);
      const original = "# Exact original for archival\n" + yaml.stringify(playbook, { aliasDuplicateObjects: false });
      await writeFile(env.configPath, JSON.stringify({ embeddingModel: "none" }));
      await writeFile(env.playbookPath, original);
      const missingSelection = await runCli(env, ["playbook", "archive", "--json"]);
      expect(missingSelection.exitCode).not.toBe(0);
      expect(JSON.parse(missingSelection.stdout).success).toBe(false);
      const preview = await runCli(env, ["playbook", "archive", "--retired", "--file", env.playbookPath, "--dry-run", "--json"]);
      expect(preview.exitCode).toBe(0);
      expect(JSON.parse(preview.stdout)).toMatchObject({ success: true, effect: false,
        data: { changed: false, wouldChange: true, archivedBulletCount: 1, retainedBulletCount: 2,
          protectedRetiredBulletCount: 1, archivePath: null, preservationVerified: true } });
      expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      expect((await readdir(env.cassMemoryDir)).some(entry => entry.includes(".archive."))).toBe(false);
      const applied = await runCli(env, ["playbook", "archive", "--retired", "--json"]);
      expect(applied.exitCode).toBe(0);
      const data = JSON.parse(applied.stdout).data;
      expect(data.changed).toBe(true);
      expect(data.archivedBulletIds).toEqual(["b-archive-retired"]);
      expect(await readFile(data.archivePath, "utf8")).toBe(original);
      expect(yaml.parse(await readFile(env.playbookPath, "utf8")))
        .toEqual({ ...playbook, bullets: [playbook.bullets[1], playbook.bullets[2]] });
      const repeated = await runCli(env, ["playbook", "archive", "--retired"]);
      expect(repeated.exitCode).toBe(0);
      expect(repeated.stdout).toContain("No unpinned retired rules found; no files changed.");
      expect((await readdir(env.cassMemoryDir)).filter(entry => entry.includes(".archive.retired."))).toHaveLength(1);
    });
  });

  it("repairs only the selected repository playbook", async () => {
    await withTempCassHome(async (env) => {
      const initialized = Bun.spawnSync(["git", "init", "--initial-branch=main", env.home], { stdout: "ignore", stderr: "pipe" });
      expect(initialized.exitCode).toBe(0);
      const repoDir = path.join(env.home, ".cass");
      await mkdir(repoDir);
      const repoPath = path.join(repoDir, "playbook.yaml");
      const original = yaml.stringify(repairFixture());
      await writeFile(repoPath, original);
      await writeFile(env.playbookPath, original);
      const repaired = await runCli(env, ["playbook", "repair", "--strip-embeddings", "--repo", "--json"]);
      expect(repaired.exitCode).toBe(0);
      expect(JSON.parse(repaired.stdout).data.path).toBe(repoPath);
      expect(yaml.parse(await readFile(repoPath, "utf8")).bullets[0].embedding).toBeUndefined();
      expect(await readFile(env.playbookPath, "utf8")).toBe(original);
    });
  });

  it("recovers a legacy playbook over the ordinary byte limit through the real CLI", async () => {
    await withTempCassHome(async (env) => {
      const bullets = Array.from({ length: 1708 }, (_, index) => ({
        ...createTestBullet({ id: `b-legacy-${index}`, content: `Preserve lesson ${index}` }),
        ...(index < 1583 ? { embedding: Array(384).fill(0.12345678901234568) } : {}),
      }));
      const original = yaml.stringify(createTestPlaybook(bullets), { aliasDuplicateObjects: false });
      expect(Buffer.byteLength(original)).toBeGreaterThan(PLAYBOOK_INPUT_LIMITS.maxBytes);
      await writeFile(env.playbookPath, original);
      const failedStats = await runCli(env, ["stats", "--json"]);
      expect(failedStats.exitCode).not.toBe(0);
      expect(JSON.parse(failedStats.stdout).success).toBe(false);

      const repaired = await runCli(env, ["playbook", "repair", "--strip-embeddings", "--json"]);
      expect(repaired.exitCode).toBe(0);
      const result = JSON.parse(repaired.stdout);
      expect(result.data).toMatchObject({ bulletCount: 1708, embeddingsRemoved: 1583, changed: true, preservationVerified: true });
      expect(result.data.repairedBytes).toBeLessThan(PLAYBOOK_INPUT_LIMITS.maxBytes);
      expect(await readFile(result.data.backupPath, "utf8")).toBe(original);
      const stats = await runCli(env, ["stats", "--json"]);
      expect(stats.exitCode).toBe(0);
      expect(JSON.parse(stats.stdout).success).toBe(true);
      const saved = yaml.parse(await readFile(env.playbookPath, "utf8"));
      expect(saved.bullets.map((bullet: any) => bullet.id)).toEqual(bullets.map((bullet) => bullet.id));
      expect(saved.bullets.every((bullet: any) => !("embedding" in bullet))).toBe(true);
    });
  }, 60_000);
});

describe("E2E: CLI playbook command", () => {
  describe("list action", () => {
    it("lists empty playbook gracefully", async () => {
      const log = createE2ELogger("cli-playbook: list empty playbook");
      log.setRepro("bun test test/cli-playbook.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Write empty playbook", { playbookPath: env.playbookPath });
          const playbook = createTestPlaybook([]);
          await writeFile(env.playbookPath, yaml.stringify(playbook));

          const capture = captureConsole();
          try {
            log.startTimer("playbookCommand:list");
            await playbookCommand("list", [], {});
            log.endTimer("playbookCommand:list");
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          log.snapshot("stdout", output);
          log.snapshot("stderr", capture.errors.join("\n"));
          expect(output).toContain("PLAYBOOK RULES (0)");
        });
      });
    });

    it("lists all active bullets", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "bullet-1",
            content: "First rule content",
            category: "security",
          }),
          createTestBullet({
            id: "bullet-2",
            content: "Second rule content",
            category: "testing",
          }),
          createTestBullet({
            id: "bullet-3",
            content: "Third rule content",
            category: "security",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("list", [], {});
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("PLAYBOOK RULES (3)");
        expect(output).toContain("bullet-1");
        expect(output).toContain("bullet-2");
        expect(output).toContain("bullet-3");
        expect(output).toContain("First rule content");
        expect(output).toContain("Second rule content");
      });
    });

    it("prints JSON when --format json is set (even without --json)", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "bullet-1",
            content: "First rule content",
            category: "security",
          }),
          createTestBullet({
            id: "bullet-2",
            content: "Second rule content",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("list", [], { format: "json" });
        } finally {
          capture.restore();
        }

        expect(capture.errors.length).toBe(0);
        const payload = JSON.parse(capture.logs.join("\n")) as any;
        expect(payload.success).toBe(true);
        expect(Array.isArray(payload.data.bullets)).toBe(true);
        expect(payload.data.bullets.length).toBe(2);
        expect(payload.data.bullets.map((b: any) => b.id)).toEqual(["bullet-1", "bullet-2"]);
      });
    });

    it("filters by category", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "sec-1",
            content: "Security rule",
            category: "security",
          }),
          createTestBullet({
            id: "test-1",
            content: "Testing rule",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("list", [], { category: "security" });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("sec-1");
        expect(output).not.toContain("test-1");
      });
    });

    it("outputs JSON when --json flag is set", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "json-bullet",
            content: "Test for JSON output",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("list", [], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output);
        const parsed = payload.data;

        expect(payload.success).toBe(true);
        expect(Array.isArray(parsed.bullets)).toBe(true);
        expect(parsed.bullets.length).toBe(1);
        expect(parsed.bullets[0].id).toBe("json-bullet");
      });
    });

    it("excludes deprecated bullets from list", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "active-bullet",
            content: "Active rule",
            category: "testing",
          }),
          createTestBullet({
            id: "deprecated-bullet",
            content: "Deprecated rule",
            category: "testing",
            deprecated: true,
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("list", [], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output);
        const parsed = payload.data;

        expect(payload.success).toBe(true);
        expect(parsed.bullets.length).toBe(1);
        expect(parsed.bullets[0].id).toBe("active-bullet");
      });
    });
  });

  describe("add action", () => {
    it("adds a bullet with default category", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("add", ["Always use TypeScript strict mode"], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output);
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.bullet.content).toBe("Always use TypeScript strict mode");
        expect(result.bullet.category).toBe("general");

        // Verify bullet was saved to playbook
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(1);
        expect(savedPlaybook.bullets[0].content).toBe("Always use TypeScript strict mode");
      });
    });

    it("adds a bullet with custom category", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("add", ["Use bun for testing"], {
            category: "tooling",
            json: true,
          });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output);
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.bullet.category).toBe("tooling");
      });
    });

    it("adds multiple bullets sequentially", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        // Add first bullet
        let capture = captureConsole();
        try {
          await playbookCommand("add", ["First rule"], { json: true });
        } finally {
          capture.restore();
        }

        // Add second bullet
        capture = captureConsole();
        try {
          await playbookCommand("add", ["Second rule"], { json: true });
        } finally {
          capture.restore();
        }

        // Verify both bullets saved
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(2);
      });
    });

    it("outputs human-readable confirmation by default", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("add", ["New rule content"], {});
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("Added bullet");
      });
    });

    it("reports error when content is missing", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        process.exitCode = 0;
        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode as number | undefined).toBe(2);
        const output = capture.logs.join("\n");
        const result = JSON.parse(output) as any;
        expect(result.success).toBe(false);
        expect(result.error.code).toBe("MISSING_REQUIRED");
        process.exitCode = 0;
      });
    });
  });

  describe("add action with --file (batch add)", () => {
    it("does not double count a session-attributed rule from before individual IDs were tracked", async () => {
      await withTempCassHome(async (env) => {
        const session = path.join(env.home, "historical.jsonl");
        const old = {
          ...createTestBullet({ id: "b-legacy", kind: "workflow_rule" }),
          type: "rule", sourceSessions: [session],
        };
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([old])));
        await markSessionProcessed(session, 4);
        const capture = captureConsole();
        try {
          await playbookCommand("add", [old.content], { session, category: old.category, json: true });
          await playbookCommand("add", ["Use staging fixtures to verify a rolling deployment"], { session, json: true });
          expect(await getOnboardProgress()).toMatchObject({ sessionsProcessed: 1, rulesExtracted: 5 });
          expect(yaml.parse(await readFile(env.playbookPath, "utf8")).bullets).toHaveLength(2);
        } finally {
          capture.restore();
        }
      });
    });

    it("repairs interrupted progress on retry without writing another copy of the rule", async () => {
      await withTempCassHome(async (env) => {
        const statePath = getStatePath();
        await mkdir(statePath); // The playbook is writable; the state file cannot be replaced.
        const flags = { session: path.join(env.home, "session.jsonl"), json: true };
        const rule = ["Take a backup before upgrading the storage format"];
        const capture = captureConsole();
        try {
          await expect(playbookCommand("add", rule, flags)).rejects.toThrow();
          const persisted = await readFile(env.playbookPath, "utf8");
          expect(yaml.parse(persisted).bullets).toHaveLength(1);
          await rename(statePath, path.join(env.home, "former-obstruction"));
          await playbookCommand("add", rule, flags);
          expect(await readFile(env.playbookPath, "utf8")).toBe(persisted);
          expect(await getOnboardProgress()).toMatchObject({ sessionsProcessed: 1, rulesExtracted: 1 });
        } finally {
          capture.restore();
        }
      });
    });

    it("credits single and batch extractions to their session exactly once, including after mark-done", async () => {
      await withTempCassHome(async (env) => {
        const sessionPath = path.join(env.home, ".codex", "sessions", "example.jsonl");
        const batchPath = path.join(env.cassMemoryDir, "batch.json");
        const rules = [
          { content: "Run smoke tests after switching database adapters", category: "testing" },
          { content: "Save a rollback snapshot before migrating a live database", category: "database" },
        ];
        await writeFile(batchPath, JSON.stringify([...rules, { content: "" }]));
        const capture = captureConsole();
        try {
          await playbookCommand("add", [rules[0].content], {
            session: "~/.codex/sessions/example.jsonl", category: rules[0].category, json: true,
          });
          await playbookCommand("add", [], { session: sessionPath, file: batchPath, json: true });
          const batch = JSON.parse(capture.logs.at(-1)!).data;
          expect(batch.summary).toEqual({ total: 3, succeeded: 1, skipped: 1, failed: 1 });
          await playbookCommand("add", [], { session: sessionPath, file: batchPath, json: true });
          const retry = JSON.parse(capture.logs.at(-1)!).data;
          expect(retry.summary).toEqual({ total: 3, succeeded: 0, skipped: 2, failed: 1 });
          await playbookCommand("add", [rules[1].content], {
            session: sessionPath, category: rules[1].category, json: true,
          });
          expect(JSON.parse(capture.logs.at(-1)!).data.bullet.id).toBe(batch.added[0].id);
          await onboardCommand({ markDone: sessionPath, json: true });
          expect(JSON.parse(capture.logs.at(-1)!).data).toMatchObject({ rulesExtracted: 2, skipped: false });
          const saved = yaml.parse(await readFile(env.playbookPath, "utf8"));
          expect(saved.bullets).toHaveLength(2);
          for (const bullet of saved.bullets) expect(bullet.sourceSessions).toEqual([sessionPath]);
          expect(await getOnboardProgress()).toMatchObject({ sessionsProcessed: 1, rulesExtracted: 2 });
        } finally {
          capture.restore();
        }
      });
    });

    it("adds multiple rules from JSON file", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        // Create batch input file
        const batchRules = [
          { content: "Always use strict TypeScript" },
          { content: "Write tests for new features", category: "testing" },
          { content: "Document public APIs", category: "documentation" },
        ];
        const batchPath = path.join(env.cassMemoryDir, "batch.json");
        await writeFile(batchPath, JSON.stringify(batchRules));

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: batchPath, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.summary.total).toBe(3);
        expect(result.summary.succeeded).toBe(3);
        expect(result.added.length).toBe(3);

        // Verify rules were saved
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(3);
      });
    });

    it("uses --category flag as default for rules without category", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const batchRules = [
          { content: "Rule without category" },
          { content: "Rule with category", category: "specific" },
        ];
        const batchPath = path.join(env.cassMemoryDir, "batch.json");
        await writeFile(batchPath, JSON.stringify(batchRules));

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: batchPath, category: "security", json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        // First rule uses default category, second uses its own
        expect(result.added[0].category).toBe("security");
        expect(result.added[1].category).toBe("specific");
      });
    });

    it("handles invalid JSON gracefully", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const batchPath = path.join(env.cassMemoryDir, "invalid.json");
        await writeFile(batchPath, "{ invalid json }");

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: batchPath, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;

        // Outer success is true (command ran), but data.success is false (batch failed)
        expect(payload.success).toBe(true);
        expect(payload.data.success).toBe(false);
        expect(payload.data.summary.failed).toBe(1);
        expect(payload.data.failed[0].error).toContain("Invalid JSON");
      });
    });

    it("handles file not found gracefully", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: "/nonexistent/batch.json", json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;

        // Outer success is true (command ran), but data.success is false (batch failed)
        expect(payload.success).toBe(true);
        expect(payload.data.success).toBe(false);
        expect(payload.data.summary.failed).toBe(1);
        expect(payload.data.failed[0].error).toContain("Failed to read");
      });
    });

    it("validates rule schema and reports failures", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const batchRules = [
          { content: "Valid rule" },
          { content: "" }, // Empty content - invalid
          { notContent: "Missing content field" }, // Wrong field
          { content: "Another valid rule" },
        ];
        const batchPath = path.join(env.cassMemoryDir, "batch.json");
        await writeFile(batchPath, JSON.stringify(batchRules));

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: batchPath, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        // 2 valid, 2 failed (empty content and missing content)
        expect(result.summary.succeeded).toBe(2);
        expect(result.summary.failed).toBe(2);
        expect(result.failed.length).toBe(2);
      });
    });

    it("handles non-array JSON input", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const batchPath = path.join(env.cassMemoryDir, "batch.json");
        await writeFile(batchPath, JSON.stringify({ content: "Not an array" }));

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: batchPath, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;

        // Outer success is true (command ran), but data.success is false (batch failed)
        expect(payload.success).toBe(true);
        expect(payload.data.success).toBe(false);
        expect(payload.data.failed[0].error).toContain("must be a JSON array");
      });
    });

    it("handles empty array input gracefully", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const batchPath = path.join(env.cassMemoryDir, "batch.json");
        await writeFile(batchPath, JSON.stringify([]));

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: batchPath, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;

        expect(payload.success).toBe(true);
        expect(payload.data.summary.total).toBe(0);
      });
    });

    it("outputs human-readable batch results without --json", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const batchRules = [{ content: "First batch rule" }, { content: "Second batch rule" }];
        const batchPath = path.join(env.cassMemoryDir, "batch.json");
        await writeFile(batchPath, JSON.stringify(batchRules));

        const capture = captureConsole();
        try {
          await playbookCommand("add", [], { file: batchPath });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("BATCH ADD RESULTS");
        expect(output).toContain("Added 2 rules");
        expect(output).toContain("2 added");
      });
    });
  });

  describe("remove action", () => {
    it("deprecates a bullet by ID (soft delete)", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "to-remove",
            content: "This will be deprecated",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["to-remove"], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.action).toBe("deprecated");

        // Verify bullet is deprecated but still exists
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(1);
        expect(savedPlaybook.bullets[0].deprecated).toBe(true);
      });
    });

    it("hard deletes a bullet with --hard flag", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "to-delete",
            content: "This will be deleted",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["to-delete"], { hard: true, yes: true, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.action).toBe("deleted");

        // Verify bullet is completely removed
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(0);
      });
    });

    it("refuses hard delete without explicit confirmation (requires --yes in non-interactive/json)", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "to-delete",
            content: "This will NOT be deleted",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        // Reset exitCode before test
        process.exitCode = 0;

        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["to-delete"], { hard: true, json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode as number | undefined).toBe(2);
        process.exitCode = 0; // Clean up
        const output = capture.logs.join("\n");
        const result = JSON.parse(output);
        expect(result.success).toBe(false);

        // Verify bullet was NOT removed
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(1);
        expect(savedPlaybook.bullets[0].id).toBe("to-delete");
      });
    });

    it("removes with custom reason", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "obsolete-rule",
            content: "Old rule",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["obsolete-rule"], {
            reason: "No longer applicable",
            json: true,
          });
        } finally {
          capture.restore();
        }

        // Verify deprecation reason is saved
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets[0].deprecationReason).toBe("No longer applicable");
      });
    });

    it("fails gracefully when bullet ID not found", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "existing-bullet",
            content: "Existing rule",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        process.exitCode = 0;
        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["nonexistent-id"], {});
        } finally {
          capture.restore();
        }

        expect(process.exitCode as number | undefined).toBe(2);
        expect(capture.errors.some((e) => e.includes("not found"))).toBe(true);
        process.exitCode = 0;
      });
    });

    it("shows dry-run preview for deprecate without making changes", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "dry-run-test",
            content: "This bullet will not be deprecated",
            category: "testing",
            helpfulCount: 5,
            harmfulCount: 1,
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["dry-run-test"], { dryRun: true, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.plan).toBeDefined();
        expect(result.plan.dryRun).toBe(true);
        expect(result.plan.action).toBe("deprecate");
        expect(result.plan.bulletId).toBe("dry-run-test");
        expect(result.plan.preview).toContain("not be deprecated");
        expect(result.plan.wouldChange).toContain("deprecated");
        expect(result.plan.applyCommand).toContain("cm playbook remove dry-run-test");

        // Verify bullet was NOT deprecated
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets[0].deprecated).toBe(false);
      });
    });

    it("shows dry-run preview for --hard delete without making changes", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "dry-run-hard-test",
            content: "This bullet will not be deleted",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["dry-run-hard-test"], {
            dryRun: true,
            hard: true,
            json: true,
          });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.plan).toBeDefined();
        expect(result.plan.dryRun).toBe(true);
        expect(result.plan.action).toBe("delete");
        expect(result.plan.bulletId).toBe("dry-run-hard-test");
        expect(result.plan.wouldChange).toContain("permanently removed");
        expect(result.plan.applyCommand).toContain("--hard --yes");

        // Verify bullet was NOT deleted
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(1);
        expect(savedPlaybook.bullets[0].id).toBe("dry-run-hard-test");
      });
    });

    it("shows human-readable dry-run output without --json", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "human-dry-run",
            content: "Human readable dry run test",
            category: "security",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("remove", ["human-dry-run"], { dryRun: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("DRY RUN");
        expect(output).toContain("DEPRECATE");
        expect(output).toContain("human-dry-run");
        expect(output).toContain("Would:");
        expect(output).toContain("To apply:");

        // Verify bullet was NOT deprecated
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets[0].deprecated).toBe(false);
      });
    });
  });

  describe("get action", () => {
    it("retrieves bullet details by ID", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "detail-bullet",
            content: "Detailed rule content",
            category: "security",
            helpfulCount: 5,
            harmfulCount: 1,
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("get", ["detail-bullet"], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.bullet.id).toBe("detail-bullet");
        expect(result.bullet.content).toBe("Detailed rule content");
        expect(result.bullet.category).toBe("security");
        expect(result.bullet.helpfulCount).toBe(5);
        expect(result.bullet.harmfulCount).toBe(1);
        expect(typeof result.bullet.effectiveScore).toBe("number");
      });
    });

    it("shows human-readable details by default", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "human-bullet",
            content: "Human readable test",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("get", ["human-bullet"], {});
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("BULLET: human-bullet");
        expect(output).toContain("Content:");
        expect(output).toContain("Category:");
        expect(output).toContain("Scores:");
      });
    });

    it("suggests similar IDs when not found", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "auth-rule-1",
            content: "Auth rule",
            category: "security",
          }),
          createTestBullet({
            id: "auth-rule-2",
            content: "Another auth rule",
            category: "security",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        process.exitCode = 0;
        const capture = captureConsole();
        try {
          await playbookCommand("get", ["auth"], { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode as number | undefined).toBe(2);
        const output = capture.logs.join("\n");
        const result = JSON.parse(output) as any;

        expect(result.success).toBe(false);
        expect(result.error.details?.suggestions).toBeDefined();
        expect(result.error.details.suggestions.length).toBeGreaterThan(0);
        process.exitCode = 0;
      });
    });
  });

  describe("export action", () => {
    it("exports playbook as YAML by default", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "export-bullet",
            content: "Rule to export",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("export", [], {});
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const parsed = yaml.parse(output);

        expect(parsed.schema_version).toBe(2);
        expect(parsed.bullets.length).toBe(1);
        expect(parsed.bullets[0].id).toBe("export-bullet");
      });
    });

    it("exports playbook as JSON with --json flag", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "json-export",
            content: "JSON export test",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("export", [], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const parsed = payload.data;

        expect(parsed.schema_version).toBe(2);
        expect(parsed.bullets.length).toBe(1);
      });
    });

    it("excludes deprecated bullets by default", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "active-export",
            content: "Active rule",
            category: "testing",
          }),
          createTestBullet({
            id: "deprecated-export",
            content: "Deprecated rule",
            category: "testing",
            deprecated: true,
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("export", [], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const parsed = payload.data;

        expect(parsed.bullets.length).toBe(1);
        expect(parsed.bullets[0].id).toBe("active-export");
      });
    });

    it("includes deprecated bullets with --all flag", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "active-all",
            content: "Active rule",
            category: "testing",
          }),
          createTestBullet({
            id: "deprecated-all",
            content: "Deprecated rule",
            category: "testing",
            deprecated: true,
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const capture = captureConsole();
        try {
          await playbookCommand("export", [], { all: true, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const parsed = payload.data;

        expect(parsed.bullets.length).toBe(2);
      });
    });
  });

  describe("import action", () => {
    it("imports bullets from JSON file", async () => {
      await withTempCassHome(async (env) => {
        // Create initial empty playbook
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        // Create import file
        const importData = {
          bullets: [
            createTestBullet({
              id: "imported-1",
              content: "Imported rule 1",
              category: "imported",
            }),
            createTestBullet({
              id: "imported-2",
              content: "Imported rule 2",
              category: "imported",
            }),
          ],
        };
        const importPath = path.join(env.cassMemoryDir, "import.json");
        await writeFile(importPath, JSON.stringify(importData, null, 2));

        const capture = captureConsole();
        try {
          await playbookCommand("import", [importPath], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.added).toBe(2);

        // Verify bullets were added
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets.length).toBe(2);
      });
    });

    it("imports bullets from YAML file", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const importData = {
          bullets: [
            createTestBullet({
              id: "yaml-import",
              content: "YAML imported rule",
              category: "yaml",
            }),
          ],
        };
        const importPath = path.join(env.cassMemoryDir, "import.yaml");
        await writeFile(importPath, yaml.stringify(importData));

        const capture = captureConsole();
        try {
          await playbookCommand("import", [importPath], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.added).toBe(1);
      });
    });

    it("skips duplicate bullets by default", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "existing-bullet",
            content: "Existing rule",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const importData = {
          bullets: [
            createTestBullet({
              id: "existing-bullet",
              content: "Duplicate rule",
              category: "testing",
            }),
            createTestBullet({
              id: "new-bullet",
              content: "New rule",
              category: "testing",
            }),
          ],
        };
        const importPath = path.join(env.cassMemoryDir, "import.json");
        await writeFile(importPath, JSON.stringify(importData, null, 2));

        const capture = captureConsole();
        try {
          await playbookCommand("import", [importPath], { json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.added).toBe(1);
        expect(result.skipped).toBe(1);
      });
    });

    it("replaces duplicates with --replace flag", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([
          createTestBullet({
            id: "to-replace",
            content: "Original content",
            category: "testing",
          }),
        ]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        const importData = {
          bullets: [
            createTestBullet({
              id: "to-replace",
              content: "Updated content",
              category: "testing",
            }),
          ],
        };
        const importPath = path.join(env.cassMemoryDir, "import.json");
        await writeFile(importPath, JSON.stringify(importData, null, 2));

        const capture = captureConsole();
        try {
          await playbookCommand("import", [importPath], { replace: true, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output) as any;
        const result = payload.data;

        expect(payload.success).toBe(true);
        expect(result.updated).toBe(1);

        // Verify content was updated
        const savedContent = await readFile(env.playbookPath, "utf-8");
        const savedPlaybook = yaml.parse(savedContent);
        expect(savedPlaybook.bullets[0].content).toBe("Updated content");
      });
    });

    it("fails gracefully when file not found", async () => {
      await withTempCassHome(async (env) => {
        const playbook = createTestPlaybook([]);
        await writeFile(env.playbookPath, yaml.stringify(playbook));

        process.exitCode = 0;
        const capture = captureConsole();
        try {
          await playbookCommand("import", ["/nonexistent/file.json"], { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode as number | undefined).toBe(4);
        const output = capture.logs.join("\n");
        const result = JSON.parse(output) as any;
        expect(result.success).toBe(false);
        expect(result.error.message).toContain("not found");
        process.exitCode = 0;
      });
    });
  });
});

describe("E2E: cm playbook conflicts", () => {
  it("lists contradicting pairs with a resolution suggestion", async () => {
    await withTempCassHome(async (env) => {
      const playbook = createTestPlaybook([
        createTestBullet({ id: "b-yes", content: "Always commit generated lockfiles" }),
        { ...createTestBullet({ id: "b-no", content: "Never commit generated lockfiles" }), pinned: true },
        createTestBullet({ id: "b-x", content: "Prefer small pull requests" }),
      ]);
      await writeFile(env.playbookPath, yaml.stringify(playbook));
      const capture = captureConsole();
      try {
        await playbookCommand("conflicts", [], { json: true });
      } finally {
        capture.restore();
      }
      const payload = JSON.parse(capture.logs.join("\n"));
      expect(payload.data.bulletsChecked).toBeGreaterThanOrEqual(3);
      const pair = payload.data.conflicts.find(
        (c: any) => [c.a.id, c.b.id].sort().join() === "b-no,b-yes",
      );
      expect(pair).toBeDefined();
      expect(pair.suggestion).toContain("retire b-yes");
      expect(pair.suggestion).toContain("Review scope first");
      expect(pair.evidence).toEqual(expect.objectContaining({
        kind: "opposite-directives",
        aClause: expect.any(String),
        bClause: expect.any(String),
        action: expect.any(String),
        condition: null,
      }));
    });
  });

  it("does not report compatible exceptions or related testing instructions as conflicts", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-expiry", content: "Never cache tokens without expiry" }),
        createTestBullet({ id: "b-speed", content: "Must cache tokens to improve speed" }),
        createTestBullet({ id: "b-sanitize", content: "Always sanitize logs before storing" }),
        createTestBullet({ id: "b-local", content: "Sanitize logs except when running locally" }),
        createTestBullet({ id: "b-full", content: "When a required full-suite run times out, run the directly changed test file separately" }),
        createTestBullet({ id: "b-review", content: "When testing uncommitted changes through tools/review/pool.py, supply the edited files with --include" }),
      ])));
      const capture = captureConsole();
      try {
        await playbookCommand("conflicts", [], { json: true });
      } finally {
        capture.restore();
      }
      const payload = JSON.parse(capture.logs.join("\n"));
      expect(payload.data.count).toBe(0);
      expect(payload.data.conflicts).toEqual([]);
    });
  });
});

describe("E2E: cm playbook import merges teammates' rules by content", () => {
  const t1 = "2026-09-01T10:00:00.000Z";
  const t2 = "2026-09-02T10:00:00.000Z";

  async function importJson(env: TestEnv, data: unknown) {
    const importPath = path.join(env.cassMemoryDir, `import-${Math.random()}.json`);
    await writeFile(importPath, JSON.stringify(data, null, 2));
    const capture = captureConsole();
    try {
      await playbookCommand("import", [importPath], { json: true });
    } finally {
      capture.restore();
    }
    return JSON.parse(capture.logs.join("\n")).data;
  }

  it("folds a same-text rule under another id into ours, unioning feedback without double counting", async () => {
    await withTempCassHome(async (env) => {
      const ours = {
        ...createTestBullet({ id: "b-ours", content: "Run database migrations inside a transaction" }),
        feedbackEvents: [{ type: "helpful", timestamp: t1, sessionPath: "/a.jsonl" }],
        helpfulCount: 1,
        sourceSessions: ["/a.jsonl"],
      };
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([ours])));
      const theirs = {
        ...createTestBullet({ id: "b-theirs", content: "Run database migrations inside a transaction" }),
        feedbackEvents: [
          { type: "helpful", timestamp: t1, sessionPath: "/a.jsonl" },
          { type: "helpful", timestamp: t2, sessionPath: "/b.jsonl" },
        ],
        helpfulCount: 2,
        sourceSessions: ["/b.jsonl"],
      };
      const result = await importJson(env, { bullets: [theirs] });
      expect(result.added).toBe(0);
      expect(result.merged).toBe(1);
      expect(result.feedbackEventsMerged).toBe(1);
      expect(result.mergedInto).toEqual([{ importedId: "b-theirs", existingId: "b-ours", how: "exact" }]);

      const saved = yaml.parse(await readFile(env.playbookPath, "utf-8"));
      expect(saved.bullets).toHaveLength(1);
      expect(saved.bullets[0].helpfulCount).toBe(2);
      expect(saved.bullets[0].sourceSessions.sort()).toEqual(["/a.jsonl", "/b.jsonl"]);

      // Re-importing the same export is a no-op for feedback.
      const again = await importJson(env, { bullets: [theirs] });
      expect(again.feedbackEventsMerged).toBe(0);
    });
  });

  it("merges near-duplicate wording, adds distinct rules, and reports contradictions", async () => {
    await withTempCassHome(async (env) => {
      const ours = createTestBullet({
        id: "b-lock",
        content: "Always commit the generated lockfile with dependency changes",
      });
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([ours])));
      const result = await importJson(env, {
        bullets: [
          createTestBullet({
            id: "b-lock2",
            content: "Always commit the generated lockfile with any dependency changes",
          }),
          createTestBullet({ id: "b-never", content: "Never commit the generated lockfile" }),
          createTestBullet({ id: "b-new", content: "Prefer small focused pull requests always" }),
        ],
      });
      expect(result.mergedInto).toEqual([{ importedId: "b-lock2", existingId: "b-lock", how: "similar" }]);
      expect(result.added).toBe(2);
      expect(result.conflicts).toEqual([
        expect.objectContaining({
          importedId: "b-never",
          existingId: "b-lock",
          evidence: expect.objectContaining({
            kind: "opposite-directives",
            aClause: expect.stringMatching(/never commit/i),
            bClause: expect.stringMatching(/always commit/i),
          }),
        }),
      ]);
    });
  });

  it("keeps a complementary requirement separate without reporting an import conflict", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-cache", content: "Must cache tokens to improve speed" }),
      ])));
      const result = await importJson(env, {
        bullets: [createTestBullet({ id: "b-expiry", content: "Never cache tokens without expiry" })],
      });
      expect(result.added).toBe(1);
      expect(result.merged).toBe(0);
      expect(result.conflicts).toEqual([]);
      const saved = yaml.parse(await readFile(env.playbookPath, "utf-8"));
      expect(saved.bullets.map((b: any) => b.id)).toEqual(["b-cache", "b-expiry"]);
    });
  });
});

describe("E2E: cm playbook import never merges opposite rules", () => {
  it("adds 'Never X' instead of folding it into 'X'", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.playbookPath,
        yaml.stringify(
          createTestPlaybook([createTestBullet({ id: "b-mock", content: "Mock the database in unit tests" })]),
        ),
      );
      const importPath = path.join(env.cassMemoryDir, "opposite.json");
      await writeFile(
        importPath,
        JSON.stringify({
          bullets: [createTestBullet({ id: "b-never", content: "Never mock the database in unit tests" })],
        }),
      );
      const capture = captureConsole();
      try {
        await playbookCommand("import", [importPath], { json: true });
      } finally {
        capture.restore();
      }
      const data = JSON.parse(capture.logs.join("\n")).data;
      expect(data.merged).toBe(0);
      expect(data.added).toBe(1);
      expect(data.conflicts.length).toBe(1);
    });
  });
});

describe("E2E: linked worktree playbook writes", () => {
  it("writes to the repository playbook shown by get, preserves global collisions and honors local overrides", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (mainDir) => {
        const main = await realpath(mainDir);
        const linked = path.join(await realpath(env.home), "linked");
        execFileSync("git", ["worktree", "add", "--detach", linked], { cwd: main, stdio: "pipe" });
        const mainBook = path.join(main, ".cass", "playbook.yaml");
        const linkedBook = path.join(linked, ".cass", "playbook.yaml");
        const collision = createTestBullet({ id: "shared", content: "Global version" });
        const globalContents = yaml.stringify(createTestPlaybook([collision]));
        await writeFile(env.playbookPath, globalContents);
        await mkdir(path.dirname(mainBook));
        const mainRule = {
          ...createTestBullet({ id: "shared", content: "Always commit the generated lockfile", scope: "workspace" }),
          embedding: [0.1, 0.2],
          sourceSessions: ["polluted-session"],
        };
        await writeFile(mainBook, yaml.stringify(createTestPlaybook([mainRule])));
        const batch = path.join(env.home, "batch.json");
        const imported = path.join(env.home, "import.json");
        await writeFile(batch, JSON.stringify([{ content: "Instrument staging services" }]));
        await writeFile(imported, JSON.stringify({ bullets: [
          createTestBullet({ id: "imported", content: "Never commit the generated lockfile", scope: "workspace", workspace: linked }),
          createTestBullet({ id: "foreign", content: "Never commit the generated lockfile", scope: "workspace", workspace: env.home + "-unrelated" }),
        ] }));

        const run = async (
          action: Parameters<typeof playbookCommand>[0],
          args: string[],
          flags: Parameters<typeof playbookCommand>[2] = {},
        ) => {
          const capture = captureConsole();
          try {
            await playbookCommand(action, args, { ...flags, json: true });
            const response = JSON.parse(capture.logs.join("\n"));
            if (!response.success) throw new Error(JSON.stringify(response));
            return response.data;
          } finally {
            capture.restore();
          }
        };
        const prevCwd = process.cwd();
        process.chdir(linked);
        try {
          expect((await run("get", ["shared"])).bullet.content).toBe(mainRule.content);
          expect((await run("add", ["Check replication lag"], { repo: true })).targetPath).toBe(mainBook);
          expect((await run("add", [], { repo: true, file: batch })).targetPath).toBe(mainBook);
          const result = await run("import", [imported], { repo: true });
          expect(result.target).toBe(mainBook);
          expect(result.conflicts).toEqual([expect.objectContaining({ importedId: "imported", existingId: "shared" })]);
          expect((await run("scrub", [], { fromSessions: ["polluted-session"], dryRun: true })).playbooks)
            .toContainEqual(expect.objectContaining({ path: mainBook, scope: "repo" }));
          expect((await run("repair", [], { stripEmbeddings: true, repo: true })).path).toBe(mainBook);
          expect((await run("remove", ["shared"], { dryRun: true })).plan.path).toBe(mainBook);
          await run("remove", ["shared"]);
          const saved = yaml.parse(await readFile(mainBook, "utf8"));
          expect(saved.bullets.find((b: any) => b.id === "shared")).toMatchObject({ deprecated: true });
          expect(saved.bullets.find((b: any) => b.id === "shared").embedding).toBeUndefined();
          expect(saved.bullets.map((b: any) => b.content)).toContain("Instrument staging services");
          expect(await Bun.file(linkedBook).exists()).toBe(false);
          expect(await readFile(env.playbookPath, "utf8")).toBe(globalContents);

          // A deliberately initialized checkout-local book continues to take precedence.
          await mkdir(path.dirname(linkedBook), { recursive: true });
          await writeFile(linkedBook, yaml.stringify(createTestPlaybook([])));
          expect((await run("add", ["Limit this rule to the linked checkout"], { repo: true })).targetPath).toBe(linkedBook);
          expect(yaml.parse(await readFile(mainBook, "utf8"))).toEqual(saved);
        } finally {
          process.chdir(prevCwd);
        }
      });
    });
  });
});

describe("E2E: cm playbook decay", () => {
  async function runJson(
    action: Parameters<typeof playbookCommand>[0],
    args: string[],
    flags: Parameters<typeof playbookCommand>[2] = {},
  ) {
    const capture = captureConsole();
    try {
      await playbookCommand(action, args, { ...flags, json: true });
      return JSON.parse(capture.logs.join("\n"));
    } finally {
      capture.restore();
    }
  }

  it("persists custom and inherited policies, recomputes trust, and preserves evidence", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ scoring: { decayHalfLifeDays: 30 } }));
      const id = "b-decay123";
      const feedbackEvents = Array.from({ length: 12 }, (_, index) => ({
        type: "helpful" as const,
        timestamp: new Date(Date.now() - 30 * 86_400_000).toISOString(),
        context: `Independent success ${index}`,
      }));
      const extraLearnedState = { evidence: "preserve this" };
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([{
        ...createTestBullet({ id, helpfulCount: 12 }), feedbackEvents, extraLearnedState,
      }])));
      const config = await loadConfig();
      const before = (await loadPlaybook(env.playbookPath)).bullets[0];
      const beforeRetrievalWeight = getFeedbackMultiplier(before, config);

      const custom = await runJson("decay", [id, "180"]);
      expect(custom.success).toBe(true);
      expect(custom.data).toMatchObject({
        bulletId: id, target: "global", changed: true, maturity: "proven",
        previousDecay: { mode: "inherit", halfLifeDays: 30 },
        decay: { mode: "custom", halfLifeDays: 180 },
      });
      const customBytes = await readFile(env.playbookPath, "utf8");
      const saved = yaml.parse(customBytes).bullets[0];
      expect(saved).toMatchObject({ confidenceDecayHalfLifeDays: 180, helpfulCount: 12, feedbackEvents, extraLearnedState });
      expect(getFeedbackMultiplier((await loadPlaybook(env.playbookPath)).bullets[0], config))
        .toBeGreaterThan(beforeRetrievalWeight);

      const repeated = await runJson("decay", [id, "180"]);
      expect(repeated.data.changed).toBe(false);
      expect(await readFile(env.playbookPath, "utf8")).toBe(customBytes);
      expect((await runJson("get", [id])).data.bullet.decay).toEqual({ mode: "custom", halfLifeDays: 180 });

      const inherited = await runJson("decay", [id, "inherit"]);
      expect(inherited.data).toMatchObject({
        changed: true, maturity: "established", decay: { mode: "inherit", halfLifeDays: 30 },
      });
      const inheritedBytes = await readFile(env.playbookPath, "utf8");
      expect(yaml.parse(inheritedBytes).bullets[0].confidenceDecayHalfLifeDays).toBeUndefined();
      const reloaded = (await loadPlaybook(env.playbookPath)).bullets[0];
      expect(reloaded.confidenceDecayHalfLifeDays).toBeUndefined();
      expect(reloaded.feedbackEvents).toEqual(feedbackEvents);
      expect(getFeedbackMultiplier(reloaded, config)).toBeCloseTo(beforeRetrievalWeight, 5);
      expect((await runJson("decay", [id, "inherit"])).data.changed).toBe(false);
      expect(await readFile(env.playbookPath, "utf8")).toBe(inheritedBytes);

      await writeFile(env.configPath, JSON.stringify({ scoring: { decayHalfLifeDays: 45 } }));
      expect((await runJson("get", [id])).data.bullet.decay).toEqual({ mode: "inherit", halfLifeDays: 45 });
      expect(await readFile(env.playbookPath, "utf8")).toBe(inheritedBytes);
    });
  });

  it("retires newly significant harmful evidence without reviving retired rules or overriding pins", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ scoring: { decayHalfLifeDays: 30 } }));
      const id = "b-decay-harmful";
      const pinnedId = "b-decay-pinned";
      const feedbackEvents = Array.from({ length: 6 }, (_, index) => ({
        type: "harmful" as const,
        timestamp: new Date(Date.now() - 90 * 86_400_000).toISOString(),
        context: `Independent failure ${index}`,
      }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        { ...createTestBullet({ id, harmfulCount: 6 }), feedbackEvents },
        { ...createTestBullet({ id: pinnedId, harmfulCount: 6, maturity: "proven" }), pinned: true, feedbackEvents },
      ])));
      expect((await runJson("get", [id])).data.bullet.decayedHarmful).toBeLessThan(3);

      const result = await runJson("decay", [id, "180"]);
      expect(result.success).toBe(true);
      expect(result.data.maturity).toBe("deprecated");
      const retired = (await runJson("get", [id])).data.bullet;
      expect(retired.decayedHarmful).toBeGreaterThan(3);
      expect(retired).toMatchObject({
        deprecated: true, maturity: "deprecated", state: "retired",
        deprecationReason: "Automatically deprecated due to harmful feedback ratio",
      });
      expect(retired.deprecatedAt).toEqual(expect.any(String));
      expect(retired.replacedBy).toBeUndefined();
      expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(2);
      const retirement = {
        deprecated: retired.deprecated, maturity: retired.maturity, state: retired.state,
        deprecatedAt: retired.deprecatedAt, deprecationReason: retired.deprecationReason,
      };

      for (const value of ["7", "inherit"]) {
        expect((await runJson("decay", [id, value])).success).toBe(true);
        const saved = (await runJson("get", [id])).data.bullet;
        expect(saved).toMatchObject(retirement);
        expect(saved.feedbackEvents).toEqual(feedbackEvents);
        expect(saved.replacedBy).toBeUndefined();
        expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(2);
      }

      expect((await runJson("decay", [pinnedId, "180"])).success).toBe(true);
      const pinned = (await runJson("get", [pinnedId])).data.bullet;
      expect(pinned.decayedHarmful).toBeGreaterThan(3);
      expect(pinned).toMatchObject({ pinned: true, deprecated: false, maturity: "proven", state: "active" });
      expect(pinned.deprecatedAt).toBeUndefined();
      expect(pinned.feedbackEvents).toEqual(feedbackEvents);
    });
  });

  it("treats a generated warning's decay change as an independent edit during feedback corrections", async () => {
    await withTempCassHome(async (env) => {
      const id = "b-decay-inverted";
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id, content: "Always ignore failed validation" }),
      ])));
      for (let index = 0; index < 3; index++) {
        await recordFeedback(id, { harmful: true, session: `/sessions/failure-${index}.jsonl` });
      }
      const inverted = await loadPlaybook(env.playbookPath);
      const source = inverted.bullets.find(bullet => bullet.id === id)!;
      const warning = inverted.bullets.find(bullet => bullet.id === source.replacedBy)!;
      expect(warning.feedbackInversion).toBeDefined();
      expect((await runJson("decay", [warning.id, "180"])).success).toBe(true);

      const capture = captureConsole();
      const exitCode = process.exitCode;
      try {
        await undoCommand(id, { feedback: true, json: true });
        const corrected = JSON.parse(capture.logs.pop()!);
        expect(corrected.success).toBe(true);
        expect(corrected.data.after.feedbackEventsCount).toBe(2);
        expect(corrected.data.after.withdrawnInverseId).toBeUndefined();
        const saved = await loadPlaybook(env.playbookPath);
        expect(saved.bullets).toHaveLength(2);
        expect(saved.bullets.find(bullet => bullet.id === warning.id)).toMatchObject({
          deprecated: false, state: "active", confidenceDecayHalfLifeDays: 180,
          feedbackInversion: warning.feedbackInversion,
        });
        expect(saved.bullets.find(bullet => bullet.id === id)).toMatchObject({ deprecated: true, replacedBy: warning.id });

        const beforeRestore = await readFile(env.playbookPath, "utf8");
        await undoCommand(id, { json: true });
        const restore = JSON.parse(capture.logs.pop()!);
        expect(restore.success).toBe(false);
        expect(restore.error.message).toContain("Feedback inversion receipt does not uniquely match replacement");
        expect(await readFile(env.playbookPath, "utf8")).toBe(beforeRestore);
      } finally {
        capture.restore();
        process.exitCode = exitCode;
      }
    });
  });

  it("respects repository shadowing and explicit owner selection", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const id = "b-decay-shadow";
        const globalContents = yaml.stringify(createTestPlaybook([createTestBullet({ id, content: "Global rule" })]));
        const repoPath = path.join(repoDir, ".cass", "playbook.yaml");
        await writeFile(env.playbookPath, globalContents);
        await mkdir(path.dirname(repoPath), { recursive: true });
        await writeFile(repoPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id, content: "Repository rule", scope: "workspace", workspace: repoDir }),
        ])));
        const previousCwd = process.cwd();
        process.chdir(repoDir);
        try {
          expect((await runJson("decay", [id, "7.5"])).data).toMatchObject({ target: "repo", changed: true });
          const repoContents = await readFile(repoPath, "utf8");
          expect(yaml.parse(repoContents).bullets[0].confidenceDecayHalfLifeDays).toBe(7.5);
          expect(await readFile(env.playbookPath, "utf8")).toBe(globalContents);

          expect((await runJson("decay", [id, "180"], { global: true })).data.target).toBe("global");
          const updatedGlobal = await readFile(env.playbookPath, "utf8");
          expect(yaml.parse(updatedGlobal).bullets[0].confidenceDecayHalfLifeDays).toBe(180);
          expect(await readFile(repoPath, "utf8")).toBe(repoContents);

          expect((await runJson("decay", [id, "inherit"], { repo: true })).data.target).toBe("repo");
          expect(yaml.parse(await readFile(repoPath, "utf8")).bullets[0].confidenceDecayHalfLifeDays).toBeUndefined();
          expect(await readFile(env.playbookPath, "utf8")).toBe(updatedGlobal);
        } finally {
          process.chdir(previousCwd);
        }
      });
    });
  });

  it("rejects invalid policies, missing rules, and conflicting selectors without changing the playbook", async () => {
    await withTempCassHome(async (env) => {
      const id = "b-decay-validate";
      const original = yaml.stringify(createTestPlaybook([createTestBullet({ id })]));
      await writeFile(env.playbookPath, original);
      const exitCode = process.exitCode;
      try {
        for (const value of ["0", "-1", "NaN", "Infinity", "30days"]) {
          expect((await runJson("decay", [id, value])).error.code).toBe("INVALID_INPUT");
        }
        expect((await runJson("decay", [id])).error.code).toBe("MISSING_REQUIRED");
        expect((await runJson("decay", ["absent", "7"])).error.code).toBe("BULLET_NOT_FOUND");
        expect((await runJson("decay", [id, "7"], { global: true, repo: true })).error.code).toBe("INVALID_INPUT");
        expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      } finally {
        process.exitCode = exitCode;
      }
    });
  });

  it("reloads and checks duplicate IDs under its owner lock", async () => {
    await withTempCassHome(async (env) => {
      const first = createTestBullet({ id: "b-decay-duplicate", content: "Preserve the first rule" });
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([first])));
      const concurrent = yaml.stringify(createTestPlaybook([first, { ...first, content: "Preserve the second rule" }]));
      const capture = captureConsole();
      const exitCode = process.exitCode;
      try {
        let mutation!: Promise<void>;
        await withLock(env.playbookPath, async () => {
          let selected!: () => void;
          const selectingOwner = new Promise<void>(resolve => { selected = resolve; });
          mutation = playbookCommand("decay", [first.id, "7"], {
            json: true,
            get global() { selected(); return true; },
          });
          await Promise.race([selectingOwner, mutation.then(() => { throw new Error("Mutation ended before selecting its owner"); })]);
          await writeFile(env.playbookPath, concurrent);
        });
        await mutation;
        const result = JSON.parse(capture.logs.join("\n"));
        expect(result.success).toBe(false);
        expect(result.error.code).toBe("PLAYBOOK_CORRUPT");
        expect(await readFile(env.playbookPath, "utf8")).toBe(concurrent);
      } finally {
        capture.restore();
        process.exitCode = exitCode;
      }
    });
  });

  it("preserves retirement markers and carries policies through export and import", async () => {
    await withTempCassHome(async (env) => {
      const id = "b-decay-retired";
      const retirement = { deprecated: true, maturity: "deprecated", state: "retired", deprecationReason: "Superseded", replacedBy: "b-successor123" };
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([{
        ...createTestBullet({ id }), ...retirement,
      }])));
      expect((await runJson("decay", [id, "7"])).success).toBe(true);
      expect(yaml.parse(await readFile(env.playbookPath, "utf8")).bullets[0])
        .toMatchObject({ ...retirement, confidenceDecayHalfLifeDays: 7 });
      const exported = await runJson("export", [], { all: true });
      const exportPath = path.join(env.home, "decay-export.json");
      await writeFile(exportPath, JSON.stringify(exported.data));
      await withTempGitRepo(async (repoDir) => {
        const previousCwd = process.cwd();
        process.chdir(repoDir);
        try {
          expect((await runJson("import", [exportPath], { repo: true })).success).toBe(true);
          const imported = yaml.parse(await readFile(path.join(repoDir, ".cass", "playbook.yaml"), "utf8"));
          expect(imported.bullets[0]).toMatchObject({ ...retirement, confidenceDecayHalfLifeDays: 7 });
        } finally {
          process.chdir(previousCwd);
        }
      });
    });
  });

  it("wires custom and inherited policies through the actual CLI", async () => {
    await withTempCassHome(async (env) => {
      const id = "b-decay-cli";
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([createTestBullet({ id })])));
      const cliPath = path.resolve(import.meta.dir, "../src/cm.ts");
      for (const value of ["30", "inherit"]) {
        const proc = Bun.spawn([process.execPath, "run", cliPath, "playbook", "decay", id, value, "--global", "--json"], {
          cwd: env.home,
          env: { ...process.env, HOME: env.home, CASS_MEMORY_HOME: env.cassMemoryDir, NO_COLOR: "1" },
          stdout: "pipe", stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
        ]);
        expect(stderr).not.toContain("Unhandled");
        expect(exitCode).toBe(0);
        const result = JSON.parse(stdout);
        expect(result.success).toBe(true);
        expect(result.data).toMatchObject({ target: "global", changed: true });
        expect(result.data.decay.mode).toBe(value === "inherit" ? "inherit" : "custom");
      }
    });
  });
});

describe("E2E: ambiguous playbook mutations", () => {
  it("refuses a duplicate-ID removal or import and leaves every original rule intact", async () => {
    await withTempCassHome(async (env) => {
      const id = "duplicated";
      const first = createTestBullet({ id, content: "Always commit the generated lockfile" });
      const second = createTestBullet({ id, content: "Retain every migration record" });
      const original = yaml.stringify(createTestPlaybook([first, second]));
      await writeFile(env.playbookPath, original);
      const imported = path.join(env.home, "ambiguous.json");
      const newRule = createTestBullet({ id: "would-be-new", content: "Review production logs weekly" });
      const exitCode = process.exitCode;
      const rejects = async (
        action: Parameters<typeof playbookCommand>[0],
        args: string[],
        flags: Parameters<typeof playbookCommand>[2],
      ) => {
        const capture = captureConsole();
        try {
          await playbookCommand(action, args, { ...flags, json: true });
          const result = JSON.parse(capture.logs.join("\n"));
          expect(result.success).toBe(false);
          expect(result.error).toMatchObject({ code: "PLAYBOOK_CORRUPT", details: { bulletId: id } });
          expect(await readFile(env.playbookPath, "utf8")).toBe(original);
        } finally {
          capture.restore();
        }
      };
      try {
        for (const flags of [{}, { hard: true, dryRun: true }, { hard: true, yes: true }]) {
          await rejects("remove", [id], flags);
        }
        await writeFile(imported, JSON.stringify({ bullets: [newRule, { ...first, content: "Replacement rule" }] }));
        await rejects("import", [imported], { replace: true });
        await writeFile(imported, JSON.stringify({ bullets: [newRule, { ...first, id: "different-incoming-id" }] }));
        await rejects("import", [imported], {});
      } finally {
        process.exitCode = exitCode;
      }
    });
  });

  it.each([
    { change: "duplicate", code: "PLAYBOOK_CORRUPT" },
    { change: "replacement", code: "VALIDATION_FAILED" },
  ])("rejects a concurrent $change before confirmed hard removal obtains its lock", async ({ change, code }) => {
    await withTempCassHome(async (env) => {
      const first = createTestBullet({ id: "duplicate-after-preview", content: "Keep the first rule" });
      const original = yaml.stringify(createTestPlaybook([first]));
      const other = { ...first, content: "Keep the second rule" };
      const concurrent = yaml.stringify(createTestPlaybook(change === "duplicate" ? [first, other] : [other]));
      await writeFile(env.playbookPath, original);
      const capture = captureConsole();
      const exitCode = process.exitCode;
      try {
        let removal!: Promise<void>;
        await withLock(env.playbookPath, async () => {
          let notify!: () => void;
          const previewed = new Promise<void>(resolve => { notify = resolve; });
          removal = playbookCommand("remove", [first.id], {
            json: true, hard: true,
            // Confirm after preflight while this writer still owns the lock.
            get yes() { notify(); return true; },
          });
          await Promise.race([previewed, removal.then(() => { throw new Error("Remove ended before confirmation"); })]);
          await writeFile(env.playbookPath, concurrent);
        });
        await removal;
        const result = JSON.parse(capture.logs.join("\n"));
        expect(result.error.code).toBe(code);
        expect(await readFile(env.playbookPath, "utf8")).toBe(concurrent);
      } finally {
        capture.restore();
        process.exitCode = exitCode;
      }
    });
  });
});
