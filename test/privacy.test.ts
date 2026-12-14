import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import type { CassRunner } from "../src/cass.js";
import { learnRules, playbookCommand } from "../src/commands/playbook.js";
import { privacyCommand } from "../src/commands/privacy.js";
import { __test as serveTest } from "../src/commands/serve.js";
import { staleCommand } from "../src/commands/stale.js";
import { statsCommand } from "../src/commands/stats.js";
import { topCommand } from "../src/commands/top.js";
import { getDefaultConfig, loadConfig } from "../src/config.js";
import { recordDiary } from "../src/diary.js";
import { loadPlaybook } from "../src/playbook.js";
import { snapshotRuleSourceProvenance } from "../src/rule-privacy.js";
import { type Config, DEFAULT_ANTHROPIC_MODEL } from "../src/types.js";
import { DEFAULT_CROSS_AGENT_ALLOWLIST } from "../src/utils.js";
import { createTestBullet, createTestPlaybook, createTestValidationRecord } from "./helpers/factories.js";
import { type TestEnv, withTempCassHome } from "./helpers/temp.js";
import { withTempGitRepo } from "./helpers/git.js";

function createCassRunnerForTimeline(stdout: string): CassRunner {
  return {
    execFile: async (_file, args) => {
      const cmd = args[0] ?? "";
      if (cmd !== "timeline") throw new Error(`Unexpected cass execFile command: ${cmd}`);
      return { stdout, stderr: "" };
    },
    spawnSync: (_file, args) => {
      const cmd = args[0] ?? "";
      if (cmd === "--version") return { status: 0, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    spawn: (() => {
      throw new Error("spawn not implemented in cass runner stub");
    }) as any,
  };
}

async function seedGlobalConfig(env: TestEnv, overrides: Partial<Config>): Promise<void> {
  const base = getDefaultConfig();
  const next: Config = {
    ...base,
    ...overrides,
    crossAgent: {
      ...base.crossAgent,
      ...(overrides.crossAgent || {}),
    },
    remoteCass: {
      ...base.remoteCass,
      ...(overrides.remoteCass || {}),
    },
    sanitization: {
      ...base.sanitization,
      ...(overrides.sanitization || {}),
    },
    scoring: {
      ...base.scoring,
      ...(overrides.scoring || {}),
    },
    budget: {
      ...base.budget,
      ...(overrides.budget || {}),
    },
  };

  await writeFile(env.configPath, JSON.stringify(next, null, 2));
}

async function captureConsoleOutput<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args: any[]) => {
    stdoutLines.push(args.map(String).join(" "));
  };
  console.error = (...args: any[]) => {
    stderrLines.push(args.map(String).join(" "));
  };

  try {
    const result = await fn();
    return { result, stdout: stdoutLines.join("\n").trim(), stderr: stderrLines.join("\n").trim() };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe("agent-authored diary policy provenance", () => {
  test("protects a learned lesson with the original author's current policy after an unsanitized handoff", async () => {
    await withTempCassHome(async env => {
      await seedGlobalConfig(env, { diaryDir: env.diaryDir, playbookPath: env.playbookPath,
        semanticSearchEnabled: false, sanitization: { ...getDefaultConfig().sanitization, enabled: false, extraPatterns: [] } });
      await withTempGitRepo(async workspace => {
        await withTempGitRepo(async author => {
          const content = "Before deployment, verify the PRIVATE_HANDOFF_SOURCE migration checkpoint.";
          const cwd = process.cwd();
          let diaryId: string;
          try {
            process.chdir(author);
            diaryId = (await recordDiary({ keyLearnings: [content] }, { workspace, session: "missing.jsonl" })).diaryId;
          } finally {
            process.chdir(cwd);
          }
          await mkdir(path.join(author, ".cass"));
          await writeFile(path.join(author, ".cass", "config.json"), JSON.stringify({
            sanitization: { extraPatterns: ["PRIVATE_HANDOFF_SOURCE"] },
          }));
          await seedGlobalConfig(env, { diaryDir: env.diaryDir, playbookPath: env.playbookPath,
            semanticSearchEnabled: false, sanitization: { ...getDefaultConfig().sanitization, enabled: true, extraPatterns: [] } });
          const learned = await learnRules([{ content, category: "testing" }], {
            workspace, session: path.join(env.diaryDir, `${diaryId!}.json`),
          });
          expect(learned.success).toBe(true);
          expect(learned.added).toHaveLength(1);
          expect(learned.added[0].content).not.toContain("PRIVATE_HANDOFF_SOURCE");
          const saved = await loadPlaybook(path.join(workspace, ".cass", "playbook.yaml"));
          expect(saved.bullets[0].content).not.toContain("PRIVATE_HANDOFF_SOURCE");
          const config = await loadConfig({}, { cwd: workspace });
          const provenance = await snapshotRuleSourceProvenance(saved.bullets, config);
          expect(provenance.workspaces).toContain(author);
        });
      });
    });
  });
});

describe("stored rule inspection privacy", () => {
  async function withInspectionPlaybook(
    fn: (env: TestEnv, sourceConfigPath: string, stored: string) => Promise<void>,
  ): Promise<void> {
    await withTempCassHome(async env => {
      const source = path.join(env.home, "source-project");
      const sourceConfigPath = path.join(source, ".cass", "config.json");
      await mkdir(path.join(source, ".git"), { recursive: true });
      await mkdir(path.dirname(sourceConfigPath), { recursive: true });
      await writeFile(sourceConfigPath, JSON.stringify({ sanitization: { extraPatterns: [] } }));
      await writeFile(env.configPath, JSON.stringify({
        semanticSearchEnabled: false,
        sanitization: { extraPatterns: [] },
      }));
      const rule = createTestBullet({
        id: "b-inspected",
        content: "Always deploy private-widget when private-env",
        category: "private-widget",
        state: "active",
        createdAt: "2025-01-01T00:00:00.000Z",
        helpfulCount: 1,
        reasoning: "private-reason",
        tags: ["private-widget"],
        embedding: [1, 0],
        feedbackEvents: [{
          type: "helpful", timestamp: "2025-01-01T00:00:00.000Z", context: "private-widget",
        }],
        validationHistory: [createTestValidationRecord({ sourceWorkspace: source, reason: "private-evidence" })],
      });
      const opposing = createTestBullet({
        id: "b-opposing",
        content: "Never deploy private-widget when private-env",
        category: "private-widget",
        state: "active",
        createdAt: "2025-01-01T00:00:00.000Z",
      });
      const stored = yaml.stringify(createTestPlaybook([rule, opposing]));
      await writeFile(env.playbookPath, stored);
      const originalCwd = process.cwd();
      process.chdir(env.home);
      try {
        await fn(env, sourceConfigPath, stored);
      } finally {
        process.chdir(originalCwd);
      }
    }, "inspection-privacy");
  }

  const readCommand = async (fn: () => Promise<unknown>): Promise<string> => {
    // Keep output emitted before a failure so a rejected read cannot leak first.
    const { stdout, stderr, result } = await captureConsoleOutput(async () => {
      try {
        await fn();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    return [stdout, stderr, result].filter(Boolean).join("\n");
  };
  const readers: Array<{ name: string; read: () => Promise<string> }> = [];
  for (const json of [false, true]) {
    const format = json ? "JSON" : "human";
    readers.push(
      { name: `playbook get ${format}`, read: () => readCommand(() => playbookCommand("get", ["b-inspected"], { json })) },
      { name: `playbook list ${format}`, read: () => readCommand(() => playbookCommand("list", [], { json })) },
      { name: `playbook conflicts ${format}`, read: () => readCommand(() => playbookCommand("conflicts", [], { json })) },
      { name: `top ${format}`, read: () => readCommand(() => topCommand(10, { json, category: "private-widget" })) },
      { name: `stale ${format}`, read: () => readCommand(() => staleCommand({ json, days: 0 })) },
      { name: `stats ${format}`, read: () => readCommand(() => statsCommand({ json })) },
    );
  }
  readers.push(
    { name: "playbook list TOON", read: () => readCommand(() => playbookCommand("list", [], { format: "toon" })) },
    { name: "stats TOON", read: () => readCommand(() => statsCommand({ format: "toon" })) },
    { name: "MCP conflicts", read: async () => JSON.stringify(await serveTest.routeRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cm_conflicts", arguments: {} },
    })) },
    ...["cm://stats", "memory://stats"].map(uri => ({
      name: `MCP ${uri}`, read: async () => JSON.stringify(await serveTest.routeRequest({
        jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri },
      })),
    })),
  );

  for (const reader of readers) {
    test(`${reader.name} refreshes source policy without changing the stored rules`, async () => {
      await withInspectionPlaybook(async (env, sourceConfigPath, stored) => {
        expect(await reader.read()).toContain("private-widget");
        await writeFile(sourceConfigPath, JSON.stringify({ sanitization: {
          extraPatterns: ["private-widget", "private-env", "^private-reason$", "^b-inspected$"],
        } }));
        const protectedOutput = await reader.read();
        for (const secret of ["private-widget", "private-env", "private-reason", "private-evidence"]) {
          expect(protectedOutput).not.toContain(secret);
        }
        expect(protectedOutput).toContain("[REDACTED]");
        expect(protectedOutput).toContain("b-inspected");
        expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
      });
    });

    test(`${reader.name} refuses an unverifiable source policy before emitting memory`, async () => {
      await withInspectionPlaybook(async (env, sourceConfigPath, stored) => {
        await writeFile(sourceConfigPath, "{ private-policy-error");
        const rejectedOutput = await reader.read();
        expect(rejectedOutput).toContain("source sanitization policy could not be verified");
        expect(rejectedOutput).not.toContain("private-widget");
        expect(rejectedOutput).not.toContain("private-policy-error");
        expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
      });
    });
  }

  test("inspection redaction preserves scores, feedback identities, conflict counts and clause evidence", async () => {
    await withInspectionPlaybook(async (env, sourceConfigPath, stored) => {
      await writeFile(sourceConfigPath, JSON.stringify({ sanitization: {
        extraPatterns: ["private-widget", "private-env", "^private-reason$"],
      } }));
      const { stdout } = await captureConsoleOutput(() => playbookCommand("get", ["b-inspected"], { json: true }));
      const result = JSON.parse(stdout);
      expect(result.success).toBe(true);
      expect(result.data.bullet).toMatchObject({
        id: "b-inspected", helpfulCount: 1, harmfulCount: 0, state: "active", reasoning: "[REDACTED]",
        feedbackEvents: [{ type: "helpful", timestamp: "2025-01-01T00:00:00.000Z", context: "[REDACTED]" }],
      });
      expect(result.data.bullet.effectiveScore).toBeGreaterThan(0);
      expect(result.data.bullet.embedding).toBeUndefined();
      expect(result.data.bullet.validationHistory).toBeUndefined();

      const conflictOutput = await captureConsoleOutput(() => playbookCommand("conflicts", [], { json: true }));
      const conflicts = JSON.parse(conflictOutput.stdout).data;
      expect(conflicts.count).toBe(1);
      expect(conflicts.bulletsChecked).toBe(2);
      expect(conflicts.conflicts[0].a).toMatchObject({
        id: "b-inspected", content: "Always deploy [REDACTED] when [REDACTED]", helpfulCount: 1,
      });
      expect(conflicts.conflicts[0].a.effectiveScore).toBeGreaterThan(0);
      expect(conflicts.conflicts[0].b).toMatchObject({
        id: "b-opposing", content: "Never deploy [REDACTED] when [REDACTED]",
      });
      expect(conflicts.conflicts[0].evidence).toEqual({
        kind: "opposite-directives", aClause: "[REDACTED]", bClause: "[REDACTED]",
        action: "[REDACTED]", condition: "[REDACTED]",
      });

      const topOutput = await captureConsoleOutput(() => topCommand(1, { json: true }));
      const top = JSON.parse(topOutput.stdout).data;
      expect(top.count).toBe(1);
      expect(top.bullets[0].id).toBe("b-inspected");
      expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
    });
  });
});

describe("privacy command (unit)", () => {
  for (const model of [undefined, "haiku", DEFAULT_ANTHROPIC_MODEL]) {
    test(`preserves CLI model ${JSON.stringify(model)} when saving privacy settings (#102)`, async () => {
      await withTempCassHome(async (env) => {
        await writeFile(env.configPath, JSON.stringify({ provider: "cli", model }));
        await captureConsoleOutput(() => privacyCommand("disable", [], { json: true }));

        const persisted = JSON.parse(await readFile(env.configPath, "utf8"));
        expect(persisted.provider).toBe("cli");
        expect(persisted.model).toBe(model ?? "default");
        expect((await loadConfig()).model).toBe(model ?? "default");
      });
    });
  }

  test("status --json reports cass unavailable without depending on cass binary", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, { cassPath: "/__missing__/cass" });

      const { stdout } = await captureConsoleOutput(() =>
        privacyCommand("status", [], { json: true, days: 30 }),
      );
      const parsed = JSON.parse(stdout) as any;

      expect(parsed.success).toBeTrue();
      expect(parsed.data.crossAgent.enabled).toBeFalse();
      expect(parsed.data.cass.available).toBeFalse();
      expect(parsed.data.cass.timelineDays).toBe(30);
      expect(parsed.data.cass.sessionCountsByAgent).toBeNull();
      expect(parsed.data.notes.enable).toContain("privacy enable");
    }, "privacy-status");
  });

  test("enable --json uses default allowlist when cass is unavailable", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, { cassPath: "/__missing__/cass" });

      const { stdout } = await captureConsoleOutput(() =>
        privacyCommand("enable", [], { json: true, days: 7 }),
      );
      const parsed = JSON.parse(stdout) as any;

      expect(parsed.success).toBeTrue();
      expect(parsed.data.crossAgent.enabled).toBeTrue();
      expect(parsed.data.crossAgent.consentGiven).toBeTrue();
      expect(typeof parsed.data.crossAgent.consentDate).toBe("string");
      expect(parsed.data.crossAgent.agents).toEqual([
        "claude",
        "cursor",
        "codex",
        "aider",
        "pi_agent",
        "codebuff",
        "freebuff",
      ]);

      const persisted = JSON.parse(await readFile(env.configPath, "utf-8"));
      expect(persisted.crossAgent.enabled).toBeTrue();
      expect(persisted.crossAgent.agents).toEqual([
        "claude",
        "cursor",
        "codex",
        "aider",
        "pi_agent",
        "codebuff",
        "freebuff",
      ]);
    }, "privacy-enable-default");
  });

  test("enable --json normalizes, dedupes, and sorts requested agents", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, { cassPath: "/__missing__/cass" });

      const { stdout } = await captureConsoleOutput(() =>
        privacyCommand("enable", [" Cursor ", "claude", "CODEX", "claude"], { json: true }),
      );
      const parsed = JSON.parse(stdout) as any;

      expect(parsed.data.crossAgent.agents).toEqual(["claude", "codex", "cursor"]);
    }, "privacy-enable-requested");
  });

  test("allow and deny mutate allowlist deterministically", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, {
        cassPath: "/__missing__/cass",
        crossAgent: {
          enabled: true,
          consentGiven: true,
          agents: ["Codex", "claude"],
          auditLog: true,
        },
      });

      const allowOut = await captureConsoleOutput(() =>
        privacyCommand("allow", [" Cursor "], { json: true }),
      );
      const allowed = JSON.parse(allowOut.stdout) as any;
      expect(allowed.data.crossAgent.agents).toEqual(["claude", "codex", "cursor"]);

      const denyOut = await captureConsoleOutput(() =>
        privacyCommand("deny", ["codex"], { json: true }),
      );
      const denied = JSON.parse(denyOut.stdout) as any;
      expect(denied.data.crossAgent.agents).toEqual(["claude", "cursor"]);

      const persisted = JSON.parse(await readFile(env.configPath, "utf-8"));
      expect(persisted.crossAgent.agents).toEqual(["claude", "cursor"]);
      expect(persisted.crossAgent.deniedAgents).toEqual(["codex"]);
    }, "privacy-allow-deny");
  });

  test("denying the final allowed agent disables enrichment and aliases can restore access explicitly", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, {
        cassPath: "/__missing__/cass",
        crossAgent: {
          enabled: true, consentGiven: true, consentDate: "2026-01-01T00:00:00.000Z",
          agents: ["Claude_Code"], deniedAgents: ["cursor"], auditLog: true,
        },
      });
      for (const alias of ["claude-code", " CLAUDE "]) {
        const output = await captureConsoleOutput(() => privacyCommand("deny", [alias], { json: true }));
        expect(JSON.parse(output.stdout).data.crossAgent).toMatchObject({
          enabled: false, consentGiven: true, consentDate: "2026-01-01T00:00:00.000Z",
          agents: [], deniedAgents: ["claude", "cursor"],
        });
      }
      await captureConsoleOutput(() => privacyCommand("allow", ["Claude_Code"], { json: true }));
      const allowed = JSON.parse(await readFile(env.configPath, "utf8")).crossAgent;
      expect(allowed).toMatchObject({ enabled: false, agents: ["claude"], deniedAgents: ["cursor"] });
      const enabled = await captureConsoleOutput(() => privacyCommand("enable", ["claude-code"], { json: true }));
      expect(JSON.parse(enabled.stdout).data.crossAgent).toMatchObject({
        enabled: true, agents: ["claude"], deniedAgents: ["cursor"],
      });
    }, "privacy-deny-final");
  });

  test("unrestricted denials persist without broadening an unrelated explicit allowlist", async () => {
    await withTempCassHome(async (env) => {
      for (const agents of [[], ["codex"]]) {
        await seedGlobalConfig(env, {
          cassPath: "/__missing__/cass",
          crossAgent: { enabled: true, consentGiven: true, agents, auditLog: true },
        });
        await captureConsoleOutput(() => privacyCommand("deny", ["Claude_Code"], { json: true }));
        const persisted = JSON.parse(await readFile(env.configPath, "utf8")).crossAgent;
        expect(persisted).toMatchObject({ enabled: true, agents, deniedAgents: ["claude"] });
        const status = await captureConsoleOutput(() => privacyCommand("status", [], {}));
        expect(status.stdout).toContain("Denied agents: claude");
      }
    }, "privacy-deny-unrestricted");
  });

  test("bare enable preserves denials and cannot reopen a fully denied default inventory", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, {
        cassPath: "/__missing__/cass",
        crossAgent: {
          enabled: false, consentGiven: true, agents: [], auditLog: true,
          deniedAgents: [...DEFAULT_CROSS_AGENT_ALLOWLIST],
        },
      });
      const output = await captureConsoleOutput(() => privacyCommand("enable", [], { json: true }));
      expect(JSON.parse(output.stdout).data.crossAgent).toMatchObject({
        enabled: false, agents: [], deniedAgents: [...DEFAULT_CROSS_AGENT_ALLOWLIST].sort(),
      });
      const granted = await captureConsoleOutput(() => privacyCommand("enable", ["Claude_Code"], { json: true }));
      expect(JSON.parse(granted.stdout).data.crossAgent).toMatchObject({
        enabled: true, agents: ["claude"],
        deniedAgents: DEFAULT_CROSS_AGENT_ALLOWLIST.filter((agent) => agent !== "claude").sort(),
      });
    }, "privacy-enable-denied-defaults");
  });

  test("bare enable keeps a denied agent out of the discovered inventory", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, {
        crossAgent: {
          enabled: false, consentGiven: true, agents: [], deniedAgents: ["Claude_Code"], auditLog: true,
        },
      });
      const runner = createCassRunnerForTimeline(JSON.stringify({ groups: [{ date: "2026-01-01", sessions: [
        { path: "/sessions/claude.jsonl", agent: "claude_code" },
        { path: "/sessions/cursor.jsonl", agent: "cursor" },
      ] }] }));
      const output = await captureConsoleOutput(() => privacyCommand("enable", [], { json: true }, { cassRunner: runner }));
      expect(JSON.parse(output.stdout).data.crossAgent).toMatchObject({
        enabled: true, agents: ["cursor"], deniedAgents: ["claude"],
      });
    }, "privacy-enable-denied-inventory");
  });

  test("blank agent selectors cannot turn enable into implicit unrestricted consent", async () => {
    await withTempCassHome(async (env) => {
      await seedGlobalConfig(env, { cassPath: "/__missing__/cass" });
      const original = await readFile(env.configPath, "utf8");
      for (const action of ["enable", "allow", "deny"] as const) {
        const output = await captureConsoleOutput(() => privacyCommand(action, ["   "], { json: true }));
        expect(JSON.parse(output.stdout).success).toBe(false);
        expect(await readFile(env.configPath, "utf8")).toBe(original);
      }
    }, "privacy-blank-agent");
  });

  test("status --json returns per-agent session counts when cass is available", async () => {
    await withTempCassHome(async (env) => {
      const timeline = JSON.stringify({
        groups: [
          {
            date: "2025-01-01",
            sessions: [
              { path: "/sessions/s1.jsonl", agent: "Claude" },
              { path: "/sessions/s2.jsonl", agent: "Cursor" },
              { path: "/sessions/s3.jsonl", agent: "Cursor" },
            ],
          },
        ],
      });

      const runner = createCassRunnerForTimeline(timeline);
      await seedGlobalConfig(env, { cassPath: "cass" });

      const { stdout } = await captureConsoleOutput(() =>
        privacyCommand("status", [], { json: true, days: 14 }, { cassRunner: runner }),
      );
      const parsed = JSON.parse(stdout) as any;

      expect(parsed.data.cass.available).toBeTrue();
      expect(parsed.data.cass.sessionCountsByAgent).toEqual({ claude: 1, cursor: 2 });
    }, "privacy-status-cass");
  });
});
