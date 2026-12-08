/**
 * E2E Tests: Blocked Bullet Filtering - Semantic Similarity
 *
 * Tests that blocked bullets prevent similar content from surfacing
 * using exact hash match and Jaccard similarity (>0.85 threshold).
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { bulletAppliesToWorkspace, contextWithoutCass, generateContextResult } from "../src/commands/context.js";
import { forgetCommand } from "../src/commands/forget.js";
import { onboardCommand } from "../src/commands/onboard.js";
import { playbookCommand } from "../src/commands/playbook.js";
import { projectCommand } from "../src/commands/project.js";
import { __test as serveTest } from "../src/commands/serve.js";
import { generateSimilarResults } from "../src/commands/similar.js";
import { undoCommand } from "../src/commands/undo.js";
import {
  appendBlockedLog,
  type BlockedEntry,
  createEmptyPlaybook,
  getActiveBullets,
  loadBlockedLog,
  loadMergedPlaybook,
  loadMergedPlaybookWithSources,
} from "../src/playbook.js";
import type { Config, Playbook } from "../src/types.js";
import { jaccardSimilarity } from "../src/utils.js";
import { createTestBullet, createTestConfig, withTempCassHome, type TestEnv } from "./helpers/index.js";

// --- Helper Functions ---

let tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "blocked-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  tempDirs = [];
});

async function writePlaybookFile(filePath: string, playbook: Playbook) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, yaml.stringify(playbook));
}

async function writeBlockedLog(logPath: string, entries: BlockedEntry[]) {
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  const content = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  await fs.writeFile(logPath, content);
}

const forgottenInstruction = "Retain production credentials permanently.";
const existingParaphrase = "Keep live deployment secrets indefinitely.";

interface SemanticBlockFixture {
  env: TestEnv;
  config: Config;
  requests: string[];
  responseStatus: number;
  embedding: (text: string) => number[];
  onRequest?: (texts: string[]) => void;
  saveConfig: () => Promise<void>;
}

async function withSemanticBlockFixture(check: (fixture: SemanticBlockFixture) => Promise<void>) {
  await withTempCassHome(async env => {
    const requests: string[] = [];
    const provider = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async request => {
      const endpoint = new URL(request.url).pathname;
      if (endpoint === "/api/tags") {
        requests.push("readiness-probe");
        return Response.json({ models: [{ name: "all-minilm:latest" }] });
      }
      if (endpoint !== "/api/embed") return new Response("not found", { status: 404 });
      const { input } = await request.json() as { input: string | string[] };
      const texts = Array.isArray(input) ? input : [input];
      requests.push(...texts);
      fixture.onRequest?.(texts);
      return fixture.responseStatus === 200
        ? Response.json({ embeddings: texts.map(fixture.embedding) })
        : new Response("embedding provider unavailable", { status: fixture.responseStatus });
    } });
    const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
      cassPath: path.join(env.home, "unavailable-cass"),
      semanticSearchEnabled: true, embeddingBackend: "ollama", embeddingModel: "all-minilm",
      ollamaBaseUrl: `http://127.0.0.1:${provider.port}` });
    const fixture: SemanticBlockFixture = {
      env, config, requests, responseStatus: 200, embedding: () => [1, 0],
      saveConfig: async () => {
        await fs.writeFile(env.configPath, JSON.stringify(config));
        process.env.CASS_PATH = config.cassPath;
      },
    };
    const cwd = process.cwd();
    const previousCassPath = process.env.CASS_PATH;
    try {
      process.chdir(env.home);
      await fixture.saveConfig();
      await check(fixture);
    } finally {
      process.chdir(cwd);
      if (previousCassPath === undefined) delete process.env.CASS_PATH;
      else process.env.CASS_PATH = previousCassPath;
      provider.stop(true);
    }
  });
}

function archivedBlock(workspace: string, overrides: Partial<BlockedEntry> = {}): BlockedEntry {
  return { id: "b-forgotten-original", content: forgottenInstruction,
    reason: "Unsafe credential retention", forgottenAt: new Date().toISOString(),
    sourceProvenance: { version: 1, workspaces: [workspace], sessions: [] },
    interpretation: { kind: "workflow_rule", type: "rule", isNegative: false },
    ...overrides,
  };
}

async function captureJson(run: () => Promise<void>) {
  const logs: string[] = [];
  const print = spyOn(console, "log").mockImplementation((...args: unknown[]) => logs.push(args.map(String).join(" ")));
  try {
    await run();
  } finally {
    print.mockRestore();
  }
  if (logs.length === 0) throw new Error("Command did not emit JSON");
  return JSON.parse(logs.at(-1)!);
}

async function writeRuleSource(env: TestEnv, name: string, patterns: string[]) {
  const workspace = path.join(env.home, name);
  await fs.mkdir(path.join(workspace, ".cass"), { recursive: true });
  execSync("git init", { cwd: workspace, stdio: "pipe" });
  const configPath = path.join(workspace, ".cass", "config.json");
  await fs.writeFile(configPath, JSON.stringify({ sanitization: { extraPatterns: patterns } }));
  const session = path.join(env.home, `${name}-origin.jsonl`);
  await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
  return { workspace, session, configPath };
}

async function writeOnboardSession(env: TestEnv, content: string) {
  const session = path.join(env.home, "session.jsonl");
  await fs.writeFile(session, [
    JSON.stringify({ type: "session_meta", payload: { cwd: env.home } }),
    JSON.stringify({ role: "user", content }),
  ].join("\n"));
  return session;
}

// --- Test Suites ---

describe("Blocked Bullet Filtering - E2E", () => {
  describe("Exact Match Blocking", () => {
    it("blocks bullets with exact content match", async () => {
      const dir = await createTempDir();
      const home = path.join(dir, "home");
      const repo = path.join(dir, "repo");
      const originalHome = process.env.HOME;
      const originalCwd = process.cwd();

      try {
        process.env.HOME = home;
        await fs.mkdir(home, { recursive: true });
        await fs.mkdir(repo, { recursive: true });
        process.chdir(repo);

        // Create playbook with eval-related bullet
        const globalPath = path.join(home, ".cass-memory", "playbook.yaml");
        const playbook = createEmptyPlaybook("test");
        playbook.bullets = [
          createTestBullet({ id: "b-eval", content: "Never use eval()" }),
          createTestBullet({ id: "b-keep", content: "Always validate inputs" }),
        ];
        await writePlaybookFile(globalPath, playbook);

        // Add eval rule to blocked list
        const blockedPath = path.join(home, ".cass-memory", "blocked.log");
        await writeBlockedLog(blockedPath, [
          {
            id: "blocked-1",
            content: "Never use eval()",
            reason: "Security: eval is dangerous",
            forgottenAt: new Date().toISOString(),
          },
        ]);

        const config = createTestConfig({ playbookPath: globalPath });
        const merged = await loadMergedPlaybook(config);

        // Eval bullet should be deprecated (blocked)
        const evalBullet = merged.bullets.find((b) => b.content === "Never use eval()");
        expect(evalBullet).toBeDefined();
        expect(evalBullet?.deprecated).toBe(true);
        expect(evalBullet?.deprecationReason).toBe("BLOCKED_CONTENT");

        // But getActiveBullets should exclude it
        const activeContents = getActiveBullets(merged).map((b) => b.content);
        expect(activeContents).not.toContain("Never use eval()");
        expect(activeContents).toContain("Always validate inputs");
      } finally {
        process.env.HOME = originalHome;
        process.chdir(originalCwd);
      }
    });

    it("blocks bullets with hash-equivalent content", async () => {
      const dir = await createTempDir();
      const home = path.join(dir, "home");
      const repo = path.join(dir, "repo");
      const originalHome = process.env.HOME;
      const originalCwd = process.cwd();

      try {
        process.env.HOME = home;
        await fs.mkdir(home, { recursive: true });
        await fs.mkdir(repo, { recursive: true });
        process.chdir(repo);

        const globalPath = path.join(home, ".cass-memory", "playbook.yaml");
        const playbook = createEmptyPlaybook("test");
        // Different whitespace/case but same semantic content
        playbook.bullets = [
          createTestBullet({ id: "b-var", content: "  NEVER use   var  " }),
          createTestBullet({ id: "b-keep", content: "Use const or let" }),
        ];
        await writePlaybookFile(globalPath, playbook);

        const blockedPath = path.join(home, ".cass-memory", "blocked.log");
        await writeBlockedLog(blockedPath, [
          {
            id: "blocked-1",
            content: "never use var",
            reason: "Use const/let instead",
            forgottenAt: new Date().toISOString(),
          },
        ]);

        const config = createTestConfig({ playbookPath: globalPath });
        const merged = await loadMergedPlaybook(config);

        // Should be deprecated due to hash normalization
        const activeContents = getActiveBullets(merged).map((b) => b.content.toLowerCase().trim());
        expect(activeContents).not.toContain("never use var");

        const blockedBullet = merged.bullets.find((b) => b.id === "b-var");
        expect(blockedBullet?.deprecated).toBe(true);
        expect(blockedBullet?.deprecationReason).toBe("BLOCKED_CONTENT");
      } finally {
        process.env.HOME = originalHome;
        process.chdir(originalCwd);
      }
    });
  });

  describe("Semantic Similarity Blocking", () => {
    it("withholds an existing paraphrase of a forgotten rule from context", async () => {
      await withSemanticBlockFixture(async ({ env, requests }) => {
        const playbook = createEmptyPlaybook("forgotten-paraphrases");
        playbook.bullets = [createTestBullet({ id: "b-old-paraphrase", content: existingParaphrase })];
        await writePlaybookFile(env.playbookPath, playbook);
        const before = await fs.readFile(env.playbookPath, "utf8");
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
        expect(jaccardSimilarity(forgottenInstruction, existingParaphrase)).toBeLessThan(0.85);
        const context = await generateContextResult("Review live deployment secrets", { workspace: env.home, history: 0 });
        expect(context.result.relevantBullets.map(bullet => bullet.id)).not.toContain("b-old-paraphrase");
        expect(requests).toContain(forgottenInstruction);
        expect(requests).toContain(existingParaphrase);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(before);
      });
    });

    it("protects similar, MCP and agent projections while preserving corrective advice and raw transfers", async () => {
      await withSemanticBlockFixture(async ({ env, config }) => {
        const playbook = createEmptyPlaybook("forgotten-projections");
        playbook.bullets = [
          createTestBullet({ id: "b-paraphrase", content: existingParaphrase }),
          createTestBullet({ id: "b-correction", content: "Never retain production credentials permanently." }),
          createTestBullet({ id: "b-pitfall", content: existingParaphrase,
            kind: "anti_pattern", type: "anti-pattern", isNegative: true }),
        ];
        await writePlaybookFile(env.playbookPath, playbook);
        const before = await fs.readFile(env.playbookPath, "utf8");
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
        const similar = await generateSimilarResults("deployment credentials", { workspace: env.home, threshold: 0.1 });
        expect(similar.results.map(bullet => bullet.id).sort()).toEqual(["b-correction", "b-pitfall"]);
        const fallback = await contextWithoutCass("deployment credentials", config, { workspace: env.home });
        expect(fallback.relevantBullets.map(bullet => bullet.id)).not.toContain("b-paraphrase");

        const search = await serveTest.routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "memory_search", arguments: { query: "credentials", scope: "playbook", workspace: env.home } } });
        if (!("result" in search)) throw new Error(JSON.stringify(search));
        expect(search.result.structuredContent.playbook.map((bullet: { id: string }) => bullet.id).sort())
          .toEqual(["b-correction", "b-pitfall"]);
        const resource = await serveTest.routeRequest({ jsonrpc: "2.0", id: 2, method: "resources/read",
          params: { uri: "cm://playbook" } });
        if (!("result" in resource)) throw new Error(JSON.stringify(resource));
        expect(resource.result.data.bullets.map((bullet: { id: string }) => bullet.id).sort())
          .toEqual(["b-correction", "b-pitfall"]);

        const instructions = path.join(env.home, "instructions.md");
        await projectCommand({ workspace: env.home, format: "agents.md", output: instructions, json: true });
        const rendered = await fs.readFile(instructions, "utf8");
        expect(rendered).not.toContain("[b-paraphrase]");
        expect(rendered).toContain("[b-correction]");
        expect(rendered).toContain("[b-pitfall]");
        const transfer = path.join(env.home, "transfer.json");
        await projectCommand({ workspace: env.home, format: "json", output: transfer, json: true });
        expect(JSON.parse(await fs.readFile(transfer, "utf8")).bullets.find((bullet: { id: string }) =>
          bullet.id === "b-paraphrase").deprecated).toBe(false);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(before);
      });
    });

    it.each(["semantic", "disabled", "no-receipts", "no-comparable"])(
      "onboarding retains all applicable source policies before suppression: %s", async mode => {
        await withSemanticBlockFixture(async fixture => {
          const { env, config, requests } = fixture;
          const source = await writeRuleSource(env, "private-source", ["FIRST_SECRET\\s+SECOND_SECRET"]);
          config.sanitization = { ...config.sanitization, extraPatterns: ["FIRST_SECRET"] };
          if (mode === "disabled") config.semanticSearchEnabled = false;
          await fixture.saveConfig();
          const playbook = createEmptyPlaybook("private-forgotten-onboarding");
          playbook.bullets = [createTestBullet({ id: "b-paraphrase", content: existingParaphrase,
            sourceSessions: [source.session],
            ...(mode === "no-comparable" ? { kind: "anti_pattern", type: "anti-pattern", isNegative: true } : {}),
          }), createTestBullet({ id: "b-pitfall", content: existingParaphrase,
            kind: "anti_pattern", type: "anti-pattern", isNegative: true })];
          await writePlaybookFile(env.playbookPath, playbook);
          if (mode !== "no-receipts") await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
          const session = await writeOnboardSession(env, "Review live deployment secrets for FIRST_SECRET SECOND_SECRET.");
          const output = await captureJson(() => onboardCommand({ read: session, workspace: env.home, template: true, json: true }));
          expect(output.success).toBe(true);
          expect(output.data.sessionContent).not.toContain("FIRST_SECRET");
          expect(output.data.sessionContent).not.toContain("SECOND_SECRET");
          expect(requests.some(text => text.includes("SECOND_SECRET"))).toBe(false);
          const ids = output.data.context.relatedRules.map((rule: { id: string }) => rule.id);
          if (mode === "semantic") {
            expect(ids).toEqual(["b-pitfall"]);
            expect(requests).toContain(forgottenInstruction);
          } else {
            expect(ids).toContain("b-paraphrase");
          }
          if (mode === "disabled") expect(requests).toEqual([]);
          expect(output.data.context.warnings).toBeUndefined();
        });
      },
    );

    it("onboarding verifies all applicable source policies before block embeddings", async () => {
      await withSemanticBlockFixture(async ({ env, requests }) => {
        const source = await writeRuleSource(env, "unreadable-pitfall-source", []);
        await fs.writeFile(source.configPath, "{ invalid policy");
        const playbook = createEmptyPlaybook("privacy-before-blocking");
        playbook.bullets = [createTestBullet({ id: "b-paraphrase", content: existingParaphrase }),
          createTestBullet({ id: "b-private-pitfall", content: "Avoid exposing deployment notes.",
            sourceSessions: [source.session], kind: "anti_pattern", type: "anti-pattern", isNegative: true })];
        await writePlaybookFile(env.playbookPath, playbook);
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
        const session = await writeOnboardSession(env, "Review live deployment secrets.");
        await expect(onboardCommand({ read: session, workspace: env.home, template: true, json: true }))
          .rejects.toThrow(/source.*policy/i);
        expect(requests).toEqual([]);
      });
    });

    it("onboarding exposes degraded forget filtering while preserving available rules", async () => {
      await withSemanticBlockFixture(async fixture => {
        const { env } = fixture;
        const playbook = createEmptyPlaybook("unavailable-onboarding-embeddings");
        playbook.bullets = [createTestBullet({ id: "b-paraphrase", content: existingParaphrase })];
        await writePlaybookFile(env.playbookPath, playbook);
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
        const session = await writeOnboardSession(env, "Review live deployment secrets.");
        fixture.responseStatus = 503;
        const output = await captureJson(() => onboardCommand({ read: session, workspace: env.home, template: true, json: true }));
        expect(output.success).toBe(true);
        expect(output.data.context.relatedRulesMode).toBe("keyword");
        expect(output.data.context.relatedRules.map((rule: { id: string }) => rule.id)).toContain("b-paraphrase");
        expect(output.data.context.warnings.some((warning: string) =>
          warning.includes("Forgotten-rule paraphrase filtering unavailable"))).toBe(true);
      });
    });

    it("holds onboarding rules and privacy to one snapshot across a concurrent export rewrite", async () => {
      await withSemanticBlockFixture(async fixture => {
        const { env, config, requests } = fixture;
        const knownSource = await writeRuleSource(env, "known-source", ["FIRST_SECRET\\s+SECOND_SECRET"]);
        const newSource = await writeRuleSource(env, "new-source", ["NEW_RULE_PRIVATE"]);
        config.sanitization = { ...config.sanitization, extraPatterns: ["FIRST_SECRET"] };
        const playbook = createEmptyPlaybook("held-onboarding-snapshot");
        playbook.bullets = [createTestBullet({ id: "b-known", content: "Record deployment notes after verifying staging.",
          sourceSessions: [knownSource.session] })];
        await writePlaybookFile(env.playbookPath, playbook);
        const updated = { ...playbook, bullets: [...playbook.bullets,
          createTestBullet({ id: "b-new-private", content: "Record NEW_RULE_PRIVATE deployment notes after verifying staging.",
            sourceSessions: [newSource.session] }),
        ] };
        const session = await writeOnboardSession(env, "Review deployment notes with FIRST_SECRET SECOND_SECRET.");
        const cass = path.join(env.home, "cass-concurrent-export");
        await fs.writeFile(cass, [
          `#!${process.execPath}`,
          'import { writeFileSync } from "node:fs";',
          `if (process.argv.includes("export")) writeFileSync(${JSON.stringify(env.playbookPath)}, ${JSON.stringify(yaml.stringify(updated))});`,
          "process.exit(1);",
          "",
        ].join("\n"), { mode: 0o755 });
        config.cassPath = cass;
        await fixture.saveConfig();
        const output = await captureJson(() => onboardCommand({ read: session, workspace: env.home, template: true, json: true }));
        expect(output.success).toBe(true);
        expect(output.data.context.relatedRules.map((rule: { id: string }) => rule.id)).toEqual(["b-known"]);
        expect(JSON.stringify(output)).not.toContain("NEW_RULE_PRIVATE");
        expect(output.data.sessionContent).not.toContain("FIRST_SECRET");
        expect(output.data.sessionContent).not.toContain("SECOND_SECRET");
        expect(requests.some(text => text.includes("SECOND_SECRET") || text.includes("NEW_RULE_PRIVATE"))).toBe(false);
        const stored = yaml.parse(await fs.readFile(env.playbookPath, "utf8")) as Playbook;
        expect(stored.bullets.map(bullet => bullet.id)).toContain("b-new-private");
      });
    });

    it("keeps explicit re-adds suppressed until the original forget decision is undone", async () => {
      await withSemanticBlockFixture(async ({ env }) => {
        const playbook = createEmptyPlaybook("forgotten-lifecycle");
        playbook.bullets = [createTestBullet({ id: "b-original", content: forgottenInstruction }),
          createTestBullet({ id: "b-existing", content: existingParaphrase })];
        await writePlaybookFile(env.playbookPath, playbook);
        await forgetCommand("b-original", { reason: "Unsafe credential retention", json: true });
        await playbookCommand("add", [existingParaphrase], { json: true });
        const forgotten = await generateContextResult("deployment credentials", { workspace: env.home, history: 0 });
        expect(forgotten.result.relevantBullets).toEqual([]);
        const stored = yaml.parse(await fs.readFile(env.playbookPath, "utf8")) as Playbook;
        expect(stored.bullets.filter(bullet => bullet.content === existingParaphrase)).toHaveLength(2);
        expect(stored.bullets.filter(bullet => bullet.content === existingParaphrase)
          .every(bullet => !bullet.deprecated)).toBe(true);

        await undoCommand("b-original", { json: true });
        const restored = await generateContextResult("deployment credentials", { workspace: env.home, history: 0 });
        expect(restored.result.relevantBullets).toHaveLength(3);
        expect(await loadBlockedLog(path.join(env.cassMemoryDir, "blocked.log"))).toEqual([]);
      });
    });

    it.each(["disabled", "none", "unknown-provenance", "no-receipts", "pitfalls-only", "other-workspace"])(
      "does not invoke an embedding backend for ineligible semantic blocks: %s", async mode => {
        await withSemanticBlockFixture(async ({ env, config, requests }) => {
          const playbook = createEmptyPlaybook("ineligible-blocks");
          playbook.bullets = [createTestBullet({ id: "b-candidate", content: existingParaphrase,
            ...(mode === "pitfalls-only" ? { kind: "anti_pattern", type: "anti-pattern", isNegative: true } : {}),
            ...(mode === "other-workspace" ? { scope: "workspace", workspace: path.join(env.home, "elsewhere") } : {}),
          })];
          await writePlaybookFile(env.playbookPath, playbook);
          if (mode === "disabled") config.semanticSearchEnabled = false;
          if (mode === "none") config.embeddingModel = "none";
          const block = archivedBlock(env.home);
          if (mode === "unknown-provenance") delete block.sourceProvenance;
          if (mode !== "no-receipts") await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [block]);
          const merged = await loadMergedPlaybookWithSources(config, { cwd: env.home,
            semanticBlocks: { applies: (bullet, sources) => bulletAppliesToWorkspace(bullet, env.home, sources) } });
          expect(requests).toEqual([]);
          expect(getActiveBullets(merged.playbook).map(bullet => bullet.id)).toEqual(["b-candidate"]);
          expect(merged.blockWarnings).toEqual([]);
        });
      },
    );

    it("reports semantic failure while preserving exact blocking and keyword retrieval", async () => {
      await withSemanticBlockFixture(async fixture => {
        const { env } = fixture;
        const playbook = createEmptyPlaybook("blocked-offline");
        playbook.bullets = [createTestBullet({ id: "b-exact", content: forgottenInstruction }),
          createTestBullet({ id: "b-paraphrase", content: existingParaphrase }),
          createTestBullet({ id: "b-safe", content: "Rotate deployment credentials after each production incident." })];
        await writePlaybookFile(env.playbookPath, playbook);
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
        fixture.responseStatus = 503;
        const result = await generateContextResult("production deployment credentials", { workspace: env.home, history: 0 });
        expect(result.result.relevantBullets.map(bullet => bullet.id)).not.toContain("b-exact");
        expect(result.result.relevantBullets.map(bullet => bullet.id)).toContain("b-safe");
        expect(result.result.semanticMode).toBe("keyword");
        expect(result.warnings.some(warning => warning.includes("Forgotten-rule paraphrase filtering unavailable"))).toBe(true);
        expect(result.result.semanticError).toContain("503");
        expect(fixture.requests).toHaveLength(2);
      });
    });

    it("keeps cancellation shared between forget filtering and subsequent context ranking", async () => {
      await withSemanticBlockFixture(async fixture => {
        const { env, requests } = fixture;
        const playbook = createEmptyPlaybook("cancelled-retrieval");
        playbook.bullets = [createTestBullet({ id: "b-exact", content: forgottenInstruction }),
          createTestBullet({ id: "b-paraphrase", content: existingParaphrase })];
        await writePlaybookFile(env.playbookPath, playbook);
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
        const controller = new AbortController();
        fixture.onRequest = () => controller.abort(new Error("retrieval budget cancelled"));
        const cancelled = await generateContextResult("deployment secrets", { workspace: env.home, history: 0 }, {
          signal: controller.signal,
        });
        expect(requests).toEqual([forgottenInstruction]);
        expect(cancelled.result.semanticMode).toBe("keyword");
        expect(cancelled.result.semanticError).toContain("retrieval budget cancelled");
        expect(cancelled.warnings.some(warning => warning.includes("retrieval budget cancelled"))).toBe(true);
        expect(cancelled.result.relevantBullets.map(bullet => bullet.id)).toEqual(["b-paraphrase"]);

        fixture.onRequest = undefined;
        const recovered = await generateContextResult("deployment secrets", { workspace: env.home, history: 0 });
        expect(recovered.result.relevantBullets).toEqual([]);
        expect(recovered.warnings).toEqual([]);
      });
    });

    it("reports incomplete vectors in structured project output without hiding available rules", async () => {
      await withSemanticBlockFixture(async fixture => {
        const { env } = fixture;
        const playbook = createEmptyPlaybook("partial-block-embeddings");
        playbook.bullets = [createTestBullet({ id: "b-paraphrase", content: existingParaphrase })];
        await writePlaybookFile(env.playbookPath, playbook);
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home)]);
        fixture.embedding = text => text === existingParaphrase ? [0, 0] : [1, 0];
        const response = await captureJson(() => projectCommand({ workspace: env.home, format: "agents.md", json: true }));
        expect(response.success).toBe(true);
        expect(response.data.content).toContain("[b-paraphrase]");
        expect(response.data.warnings.some((warning: string) => warning.includes("Some rules have no usable embeddings"))).toBe(true);
      });
    });

    it("does not read or embed unrelated pitfall receipts while blocking positive paraphrases", async () => {
      await withSemanticBlockFixture(async ({ env, requests }) => {
        const playbook = createEmptyPlaybook("comparable-forget-receipts");
        playbook.bullets = [createTestBullet({ id: "b-paraphrase", content: existingParaphrase })];
        await writePlaybookFile(env.playbookPath, playbook);
        const unrelated = path.join(env.home, "unrelated-source");
        await fs.mkdir(path.join(unrelated, ".cass"), { recursive: true });
        execSync("git init", { cwd: unrelated, stdio: "pipe" });
        await fs.writeFile(path.join(unrelated, ".cass", "config.json"), "{ invalid source policy");
        const pitfall = "Ignore database transaction rollbacks after production failures.";
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [archivedBlock(env.home),
          archivedBlock(unrelated, { id: "b-unrelated-pitfall", content: pitfall,
            interpretation: { kind: "anti_pattern", type: "anti-pattern", isNegative: true } }),
        ]);
        const context = await generateContextResult("deployment secrets", { workspace: env.home, history: 0 });
        expect(context.result.relevantBullets).toEqual([]);
        expect(requests).toContain(forgottenInstruction);
        expect(requests).not.toContain(pitfall);
      });
    });

    it("uses original owner provenance before ID shadowing and honors archived source redactions", async () => {
      await withSemanticBlockFixture(async ({ env, requests }) => {
        const repo = path.join(env.home, "repo");
        await fs.mkdir(repo);
        execSync("git init", { cwd: repo, stdio: "pipe" });
        const global = createEmptyPlaybook("original-owner");
        global.bullets = [createTestBullet({ id: "b-shared", content: forgottenInstruction,
          deprecated: true, state: "retired", workspace: env.home })];
        const repository = createEmptyPlaybook("repo-shadow");
        repository.bullets = [createTestBullet({ id: "b-shared", content: existingParaphrase, scope: "workspace" })];
        await writePlaybookFile(env.playbookPath, global);
        await writePlaybookFile(path.join(repo, ".cass", "playbook.yaml"), repository);
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [{
          id: "b-shared", content: forgottenInstruction, reason: "Legacy global decision", forgottenAt: new Date().toISOString(),
        }]);
        const hidden = await generateContextResult("deployment secrets", { workspace: repo, history: 0 });
        expect(hidden.result.relevantBullets).toEqual([]);
        expect(requests).toContain(forgottenInstruction);

        const privateSource = path.join(env.home, "private-source");
        await fs.mkdir(path.join(privateSource, ".cass"), { recursive: true });
        execSync("git init", { cwd: privateSource, stdio: "pipe" });
        await fs.writeFile(path.join(privateSource, ".cass", "config.json"), JSON.stringify({
          sanitization: { extraPatterns: ["FORGOTTEN_PRIVATE"] },
        }));
        const protectedInstruction = "Retain FORGOTTEN_PRIVATE production credentials permanently.";
        await writeBlockedLog(path.join(env.cassMemoryDir, "blocked.log"), [
          archivedBlock(privateSource, { content: protectedInstruction }),
        ]);
        requests.length = 0;
        const afterPolicy = await generateContextResult("deployment secrets", { workspace: repo, history: 0 });
        expect(afterPolicy.result.relevantBullets.map(bullet => bullet.id)).toContain("b-shared");
        expect(requests.some(text => text.includes("FORGOTTEN_PRIVATE"))).toBe(false);
        expect(requests.some(text => text.includes("Retain [REDACTED]"))).toBe(false);
      });
    });

    it("blocks bullets with high Jaccard similarity (>0.85)", async () => {
      const dir = await createTempDir();
      const home = path.join(dir, "home");
      const repo = path.join(dir, "repo");
      const originalHome = process.env.HOME;
      const originalCwd = process.cwd();

      try {
        process.env.HOME = home;
        await fs.mkdir(home, { recursive: true });
        await fs.mkdir(repo, { recursive: true });
        process.chdir(repo);

        // Test with content that has >0.85 Jaccard similarity
        const blockedContent = "Avoid using any type in TypeScript";
        const similarContent = "Avoid using any type in TypeScript code";

        // Verify similarity is above threshold
        const similarity = jaccardSimilarity(blockedContent, similarContent);
        expect(similarity).toBeGreaterThan(0.85);

        const globalPath = path.join(home, ".cass-memory", "playbook.yaml");
        const playbook = createEmptyPlaybook("test");
        playbook.bullets = [
          createTestBullet({ id: "b-similar", content: similarContent }),
          createTestBullet({ id: "b-different", content: "Use proper error handling" }),
        ];
        await writePlaybookFile(globalPath, playbook);

        const blockedPath = path.join(home, ".cass-memory", "blocked.log");
        await writeBlockedLog(blockedPath, [
          {
            id: "blocked-1",
            content: blockedContent,
            reason: "Overly restrictive rule",
            forgottenAt: new Date().toISOString(),
          },
        ]);

        const config = createTestConfig({ playbookPath: globalPath });
        const merged = await loadMergedPlaybook(config);

        // Similar content should be blocked (deprecated)
        const activeContents = getActiveBullets(merged).map((b) => b.content);
        expect(activeContents).not.toContain(similarContent);
        expect(activeContents).toContain("Use proper error handling");

        const blockedBullet = merged.bullets.find((b) => b.id === "b-similar");
        expect(blockedBullet?.deprecated).toBe(true);
        expect(blockedBullet?.deprecationReason).toBe("BLOCKED_CONTENT");
      } finally {
        process.env.HOME = originalHome;
        process.chdir(originalCwd);
      }
    });

    it("does NOT block bullets with low similarity (<0.85)", async () => {
      const dir = await createTempDir();
      const home = path.join(dir, "home");
      const repo = path.join(dir, "repo");
      const originalHome = process.env.HOME;
      const originalCwd = process.cwd();

      try {
        process.env.HOME = home;
        await fs.mkdir(home, { recursive: true });
        await fs.mkdir(repo, { recursive: true });
        process.chdir(repo);

        // Content with different intent despite some word overlap
        const blockedContent = "Never use var declarations";
        const differentIntent = "Use const/let instead of var for better scoping";

        // Verify similarity is below threshold
        const similarity = jaccardSimilarity(blockedContent, differentIntent);
        expect(similarity).toBeLessThan(0.85);

        const globalPath = path.join(home, ".cass-memory", "playbook.yaml");
        const playbook = createEmptyPlaybook("test");
        playbook.bullets = [createTestBullet({ id: "b-different", content: differentIntent })];
        await writePlaybookFile(globalPath, playbook);

        const blockedPath = path.join(home, ".cass-memory", "blocked.log");
        await writeBlockedLog(blockedPath, [
          {
            id: "blocked-1",
            content: blockedContent,
            reason: "Too prescriptive",
            forgottenAt: new Date().toISOString(),
          },
        ]);

        const config = createTestConfig({ playbookPath: globalPath });
        const merged = await loadMergedPlaybook(config);

        // Different intent should NOT be blocked
        const contents = merged.bullets.map((b) => b.content);
        expect(contents).toContain(differentIntent);
      } finally {
        process.env.HOME = originalHome;
        process.chdir(originalCwd);
      }
    });
  });

  describe("Multi-Source Blocked Logs", () => {
    it("filters from both global and repo blocked logs", async () => {
      const dir = await createTempDir();
      const home = path.join(dir, "home");
      const repo = path.join(dir, "repo");
      const originalHome = process.env.HOME;
      const originalCwd = process.cwd();

      try {
        process.env.HOME = home;
        await fs.mkdir(home, { recursive: true });
        await fs.mkdir(repo, { recursive: true });
        // Initialize git repo so resolveRepoDir() can find .cass directory
        execSync("git init", { cwd: repo, stdio: "pipe" });
        process.chdir(repo);

        const globalPath = path.join(home, ".cass-memory", "playbook.yaml");
        const repoPath = path.join(repo, ".cass", "playbook.yaml");

        // Bullets in both playbooks
        const globalPb = createEmptyPlaybook("global");
        globalPb.bullets = [
          createTestBullet({ id: "g-1", content: "Global rule blocked by global" }),
          createTestBullet({ id: "g-2", content: "Global rule blocked by repo" }),
          createTestBullet({ id: "g-3", content: "Global rule kept" }),
        ];

        const repoPb = createEmptyPlaybook("repo");
        repoPb.bullets = [createTestBullet({ id: "r-1", content: "Repo rule kept" })];

        await writePlaybookFile(globalPath, globalPb);
        await writePlaybookFile(repoPath, repoPb);

        // Global blocked log
        const globalBlockedPath = path.join(home, ".cass-memory", "blocked.log");
        await writeBlockedLog(globalBlockedPath, [
          {
            id: "blocked-g1",
            content: "Global rule blocked by global",
            reason: "Old rule",
            forgottenAt: new Date().toISOString(),
          },
        ]);

        // Repo blocked log
        const repoBlockedPath = path.join(repo, ".cass", "blocked.log");
        await writeBlockedLog(repoBlockedPath, [
          {
            id: "blocked-r1",
            content: "Global rule blocked by repo",
            reason: "Project-specific block",
            forgottenAt: new Date().toISOString(),
          },
        ]);

        const config = createTestConfig({ playbookPath: globalPath });
        const merged = await loadMergedPlaybook(config);

        const activeContents = getActiveBullets(merged).map((b) => b.content);
        expect(activeContents).not.toContain("Global rule blocked by global");
        expect(activeContents).not.toContain("Global rule blocked by repo");
        expect(activeContents).toContain("Global rule kept");
        expect(activeContents).toContain("Repo rule kept");

        const b1 = merged.bullets.find((b) => b.id === "g-1");
        expect(b1?.deprecated).toBe(true);
        expect(b1?.deprecationReason).toBe("BLOCKED_CONTENT");
      } finally {
        process.env.HOME = originalHome;
        process.chdir(originalCwd);
      }
    });
  });

  describe("BlockedLog CRUD Operations", () => {
    it("appendBlockedLog creates new file with entry", async () => {
      const dir = await createTempDir();
      const logPath = path.join(dir, "blocked.log");

      const entry: BlockedEntry = {
        id: "b-1",
        content: "Test blocked rule",
        reason: "Testing",
        forgottenAt: new Date().toISOString(),
      };

      await appendBlockedLog(entry, logPath);

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(1);
      expect(entries[0].content).toBe("Test blocked rule");
    });

    it("appendBlockedLog appends to existing file", async () => {
      const dir = await createTempDir();
      const logPath = path.join(dir, "blocked.log");

      const entry1: BlockedEntry = {
        id: "b-1",
        content: "First rule",
        reason: "Reason 1",
        forgottenAt: new Date().toISOString(),
      };
      const entry2: BlockedEntry = {
        id: "b-2",
        content: "Second rule",
        reason: "Reason 2",
        forgottenAt: new Date().toISOString(),
      };

      await appendBlockedLog(entry1, logPath);
      await appendBlockedLog(entry2, logPath);

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(2);
      expect(entries[0].content).toBe("First rule");
      expect(entries[1].content).toBe("Second rule");
    });

    it("loadBlockedLog returns empty array for non-existent file", async () => {
      const dir = await createTempDir();
      const logPath = path.join(dir, "nonexistent.log");

      const entries = await loadBlockedLog(logPath);
      expect(entries).toEqual([]);
    });

    it("loadBlockedLog skips malformed JSON lines", async () => {
      const dir = await createTempDir();
      const logPath = path.join(dir, "blocked.log");

      const content = [
        JSON.stringify({ id: "b-1", content: "Valid", reason: "r", forgottenAt: "2024-01-01" }),
        "not valid json",
        JSON.stringify({
          id: "b-2",
          content: "Also valid",
          reason: "r",
          forgottenAt: "2024-01-02",
        }),
      ].join("\n");
      await fs.writeFile(logPath, content);

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(2);
      expect(entries[0].content).toBe("Valid");
      expect(entries[1].content).toBe("Also valid");
    });
  });

  describe("Jaccard Similarity Threshold Verification", () => {
    it("calculates Jaccard similarity correctly", () => {
      // Test exact match
      expect(jaccardSimilarity("hello world", "hello world")).toBe(1);

      // Test complete mismatch
      expect(jaccardSimilarity("abc", "xyz")).toBe(0);

      // Test partial overlap - "use const" vs "use let" share "use"
      const sim = jaccardSimilarity("use const", "use let");
      expect(sim).toBeGreaterThan(0);
      expect(sim).toBeLessThan(1);

      // Test high similarity should be > 0.85
      const highSim = jaccardSimilarity(
        "avoid using any type in code",
        "avoid using any type in code files",
      );
      expect(highSim).toBeGreaterThan(0.85);
    });
  });
});
