/**
 * Unit tests for playbook export and import commands.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { playbookCommand } from "../src/commands/playbook.js";
import { curatePlaybook } from "../src/curate.js";
import { PLAYBOOK_INPUT_LIMITS } from "../src/input-limits.js";
import { projectPlaybookForExport } from "../src/rule-privacy.js";
import { applyFeedbackInversion, findFeedbackInversion, loadPlaybook, retractFeedbackEvent } from "../src/playbook.js";
import { createTestBullet, createTestConfig, createTestPlaybook, createTestValidationRecord } from "./helpers/factories.js";
import { withTempCassHome, withTempDir } from "./helpers/temp.js";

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

// Helper to save playbook to path
async function savePlaybookToPath(playbook: any, playbookPath: string) {
  await writeFile(playbookPath, yaml.stringify(playbook));
}

describe("playbook export command", () => {
  let originalEnv: Record<string, string | undefined> = {};
  let originalHome: string | undefined;

  beforeEach(() => {
    originalEnv = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
    originalHome = process.env.HOME;
    process.env.ANTHROPIC_API_KEY = "sk-ant-api3-test-key";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (originalHome) process.env.HOME = originalHome;
  });

  it("checks current source policies before stripping provenance and preserves portable feedback identities", async () => {
    await withTempCassHome(async env => {
      const source = path.join(env.home, "source-project");
      await mkdir(path.join(source, ".git"), { recursive: true });
      await mkdir(path.join(source, ".cass"), { recursive: true });
      const policyPath = path.join(source, ".cass", "config.json");
      await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: ["PRIVATE_EXPORT"] } }));
      const feedback = {
        type: "harmful" as const, timestamp: "2026-11-30T12:00:00Z",
        sessionPath: "/sessions/failure.jsonl", context: "Retry crossed a transaction boundary",
      };
      const bullet = createTestBullet({
        id: "b-portable-receipt", content: "Check retry boundaries", category: "PRIVATE_EXPORT category",
        reasoning: "PRIVATE_EXPORT rationale", feedbackEvents: [feedback], harmfulCount: 1,
        sourceSessions: ["/sessions/proposing.jsonl"], sourceAgents: ["claude"], embedding: [1, 0],
        validationHistory: [createTestValidationRecord({ sourceWorkspace: source })],
      });
      const memory = { ...createTestPlaybook([bullet]), description: "PRIVATE_EXPORT description" };
      const stored = yaml.stringify(memory);
      await writeFile(env.playbookPath, stored);
      // The command's merged playbook supplies its own description. Verify
      // descriptive metadata on the shared publication boundary as well.
      const projected = await projectPlaybookForExport(memory, createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir,
      }), { portable: true });
      expect(projected.description).toBe("[REDACTED] description");
      const publish = async (json: boolean) => {
        const capture = captureConsole();
        try {
          await playbookCommand("export", [], { json });
          return capture.logs.join("\n");
        } finally { capture.restore(); }
      };
      for (const json of [false, true]) {
        const text = await publish(json);
        const exported = json ? JSON.parse(text).data : yaml.parse(text);
        expect(text).not.toContain("PRIVATE_EXPORT");
        expect(exported.bullets[0]).toMatchObject({ id: bullet.id, content: bullet.content,
          feedbackEvents: [feedback], harmfulCount: 1, category: "[REDACTED] category",
          reasoning: "[REDACTED] rationale" });
        for (const field of ["sourceSessions", "sourceAgents", "validationHistory", "embedding"]) {
          expect(exported.bullets[0]).not.toHaveProperty(field);
        }
      }
      await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: ["Retry crossed"] } }));
      const maskedReceipt = JSON.parse(await publish(true));
      expect(maskedReceipt.success).toBe(false);
      expect(maskedReceipt.error.code).toBe("VALIDATION_FAILED");
      expect(maskedReceipt).not.toHaveProperty("data");
      await writeFile(policyPath, "{ invalid private policy");
      const invalid = await publish(true);
      expect(JSON.parse(invalid).success).toBe(false);
      expect(invalid).not.toContain(source);
      expect(invalid).not.toContain(bullet.content);
      expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
    });
  });

  it("exports playbook as YAML by default", async () => {
    await withTempDir("playbook-export", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const bullets = [
        createTestBullet({ id: "b-1", content: "Test rule 1", category: "testing" }),
        createTestBullet({ id: "b-2", content: "Test rule 2", category: "best-practice" }),
      ];
      const playbook = createTestPlaybook(bullets);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      const capture = captureConsole();
      try {
        await playbookCommand("export", [], {});
      } finally {
        capture.restore();
      }

      const output = capture.logs.join("\n");
      // Should be valid YAML
      const parsed = yaml.parse(output);
      expect(parsed.schema_version).toBe(2);
      expect(parsed.bullets.length).toBe(2);
      expect(parsed.metadata.exportedAt).toBeDefined();
    });
  });

  it("exports playbook as JSON with --json flag", async () => {
    await withTempDir("playbook-export", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const bullets = [createTestBullet({ id: "b-json", content: "JSON test" })];
      const playbook = createTestPlaybook(bullets);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      const capture = captureConsole();
      try {
        await playbookCommand("export", [], { json: true });
      } finally {
        capture.restore();
      }

      const output = capture.logs.join("\n");
      const payload = JSON.parse(output) as any;
      expect(payload.success).toBe(true);
      const parsed = payload.data;
      expect(parsed.schema_version).toBe(2);
      expect(parsed.bullets.length).toBe(1);
    });
  });

  it("excludes deprecated bullets by default", async () => {
    await withTempDir("playbook-export", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const bullets = [
        createTestBullet({ id: "b-active", content: "Active rule", deprecated: false }),
        createTestBullet({ id: "b-deprecated", content: "Deprecated rule", deprecated: true }),
        createTestBullet({ id: "b-retired", state: "retired" }),
        createTestBullet({ id: "b-deprecated-maturity", maturity: "deprecated" }),
      ];
      const playbook = createTestPlaybook(bullets);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      const capture = captureConsole();
      try {
        await playbookCommand("export", [], { json: true });
      } finally {
        capture.restore();
      }

      const payload = JSON.parse(capture.logs.join("\n")) as any;
      expect(payload.success).toBe(true);
      const parsed = payload.data;
      expect(parsed.bullets.length).toBe(1);
      expect(parsed.bullets[0].id).toBe("b-active");
    });
  });

  it("includes deprecated bullets with --all flag", async () => {
    await withTempDir("playbook-export", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const bullets = [
        createTestBullet({ id: "b-active", deprecated: false }),
        createTestBullet({ id: "b-deprecated", deprecated: true }),
      ];
      const playbook = createTestPlaybook(bullets);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      const capture = captureConsole();
      try {
        await playbookCommand("export", [], { json: true, all: true });
      } finally {
        capture.restore();
      }

      const payload = JSON.parse(capture.logs.join("\n")) as any;
      expect(payload.success).toBe(true);
      const parsed = payload.data;
      expect(parsed.bullets.length).toBe(2);
    });
  });

  it("strips private source sessions and validation excerpts for portability", async () => {
    await withTempDir("playbook-export", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const bullets = [
        createTestBullet({
          id: "b-with-sessions",
          sourceSessions: ["/home/user/.claude/sessions/s1.jsonl", "/home/user/.cursor/s2.jsonl"],
          validationHistory: [createTestValidationRecord()],
        }),
      ];
      const playbook = createTestPlaybook(bullets);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      const capture = captureConsole();
      try {
        await playbookCommand("export", [], { json: true });
      } finally {
        capture.restore();
      }

      const payload = JSON.parse(capture.logs.join("\n")) as any;
      expect(payload.success).toBe(true);
      const parsed = payload.data;
      expect(parsed.bullets[0].sourceSessions).toBeUndefined();
      expect(parsed.bullets[0].validationHistory).toBeUndefined();
      expect(capture.logs.join("\n")).not.toContain("/sessions/independent.jsonl");
    });
  });
});

describe("playbook import command", () => {
  let originalEnv: Record<string, string | undefined> = {};
  let originalHome: string | undefined;

  beforeEach(() => {
    originalEnv = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
    originalHome = process.env.HOME;
    process.env.ANTHROPIC_API_KEY = "sk-ant-api3-test-key";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (originalHome) process.env.HOME = originalHome;
  });

  it("round-trips deprecation warnings in a pattern-only export and preserves local decisions", async () => {
    await withTempCassHome(async env => {
      const warning = { pattern: "legacy_api", reason: "API removed", replacement: "new_api", deprecatedAt: "2026-01-01" };
      const local = { ...warning, pattern: "shared", reason: "Local guidance" };
      const source = createTestPlaybook([]);
      source.deprecatedPatterns = [warning, { ...local, reason: "Incoming guidance" }];
      await savePlaybookToPath(source, env.playbookPath);
      const input = path.join(env.home, "export.json");
      const capture = captureConsole();
      const cwd = process.cwd();
      try {
        process.chdir(env.home);
        await playbookCommand("export", [], { json: true });
        await writeFile(input, capture.logs.join("\n"));
        await savePlaybookToPath({ ...source, deprecatedPatterns: [local] }, env.playbookPath);
        for (const added of [1, 0]) {
          capture.logs.length = 0;
          await playbookCommand("import", [input], { json: true });
          expect(JSON.parse(capture.logs.join("\n")).data.deprecatedPatternsAdded).toBe(added);
        }
        expect(yaml.parse(await readFile(env.playbookPath, "utf8")).deprecatedPatterns).toEqual([local, warning]);

        const before = await readFile(env.playbookPath, "utf8");
        await writeFile(input, JSON.stringify({ bullets: [createTestBullet()], deprecatedPatterns: [{ pattern: 17 }] }));
        capture.logs.length = 0;
        const exitCode = process.exitCode;
        try {
          await playbookCommand("import", [input], { json: true });
          expect(JSON.parse(capture.logs.join("\n")).success).toBe(false);
        } finally {
          process.exitCode = exitCode;
        }
        expect(await readFile(env.playbookPath, "utf8")).toBe(before);
      } finally {
        process.chdir(cwd);
        capture.restore();
      }
    });
  });

  it("imports bullets from YAML file", async () => {
    await withTempDir("playbook-import", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      // Start with empty playbook
      const playbook = createTestPlaybook([]);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      // Create import file
      const importFile = path.join(dir, "import.yaml");
      const importData = {
        schema_version: 2,
        bullets: [
          {
            id: "b-imported-1",
            content: "Imported rule 1",
            category: "testing",
            kind: "workflow_rule",
            maturity: "candidate",
            scope: "global",
          },
          {
            id: "b-imported-2",
            content: "Imported rule 2",
            category: "best-practice",
            kind: "workflow_rule",
            maturity: "established",
            scope: "global",
          },
        ],
      };
      await writeFile(importFile, yaml.stringify(importData));

      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
      } finally {
        capture.restore();
      }

      const payload = JSON.parse(capture.logs.join("\n")) as any;
      expect(payload.success).toBe(true);
      expect(payload.data.added).toBe(2);
      expect(payload.data.skipped).toBe(0);

      // Verify playbook was updated
      const updatedPlaybook = yaml.parse(await readFile(playbookPath, "utf-8"));
      expect(updatedPlaybook.bullets.length).toBe(2);
    });
  });

  it("imports bullets from JSON file", async () => {
    await withTempDir("playbook-import", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const playbook = createTestPlaybook([]);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      // Create JSON import file
      const importFile = path.join(dir, "import.json");
      const importData = {
        bullets: [
          {
            id: "b-json-import",
            content: "From JSON",
            category: "testing",
            kind: "workflow_rule",
            maturity: "candidate",
            scope: "global",
          },
        ],
      };
      await writeFile(importFile, JSON.stringify(importData));

      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
      } finally {
        capture.restore();
      }

      const payload = JSON.parse(capture.logs.join("\n")) as any;
      expect(payload.success).toBe(true);
      expect(payload.data.added).toBe(1);
    });
  });

  it("skips bullets that already exist", async () => {
    await withTempDir("playbook-import", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      // Start with one bullet
      const playbook = createTestPlaybook([
        createTestBullet({ id: "b-existing", content: "Existing rule" }),
      ]);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      // Try to import same ID plus new one
      const importFile = path.join(dir, "import.yaml");
      const importData = {
        bullets: [
          {
            id: "b-existing",
            content: "Duplicate",
            category: "test",
            kind: "workflow_rule",
            maturity: "candidate",
            scope: "global",
          },
          {
            id: "b-new",
            content: "New rule",
            category: "test",
            kind: "workflow_rule",
            maturity: "candidate",
            scope: "global",
          },
        ],
      };
      await writeFile(importFile, yaml.stringify(importData));

      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
      } finally {
        capture.restore();
      }

      const payload = JSON.parse(capture.logs.join("\n")) as any;
      expect(payload.success).toBe(true);
      expect(payload.data.added).toBe(1);
      expect(payload.data.skipped).toBe(1);

      // Original content should be preserved
      const updatedPlaybook = yaml.parse(await readFile(playbookPath, "utf-8"));
      const existing = updatedPlaybook.bullets.find((b: any) => b.id === "b-existing");
      expect(existing.content).toBe("Existing rule"); // Not replaced
    });
  });

  it("replaces existing bullets with --replace flag", async () => {
    await withTempDir("playbook-import", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const playbook = createTestPlaybook([
        createTestBullet({ id: "b-to-replace", content: "Original content" }),
      ]);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      const importFile = path.join(dir, "import.yaml");
      const importData = {
        bullets: [
          {
            id: "b-to-replace",
            content: "Updated content",
            category: "test",
            kind: "workflow_rule",
            maturity: "proven",
            scope: "global",
          },
        ],
      };
      await writeFile(importFile, yaml.stringify(importData));

      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true, replace: true });
      } finally {
        capture.restore();
      }

      const payload = JSON.parse(capture.logs.join("\n")) as any;
      expect(payload.success).toBe(true);
      expect(payload.data.updated).toBe(1);

      const updatedPlaybook = yaml.parse(await readFile(playbookPath, "utf-8"));
      const replaced = updatedPlaybook.bullets.find((b: any) => b.id === "b-to-replace");
      expect(replaced.content).toBe("Updated content");
      expect(replaced.maturity).toBe("proven");
    });
  });

  it("merges feedback only into the matching scope and preserves other scoped copies", async () => {
    await withTempDir("playbook-import-scopes", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const content = "Run the full test suite before pushing";
      const existing = [
        createTestBullet({ id: "project-a", content, scope: "workspace", workspace: "/projects/a" }),
        createTestBullet({ id: "project-b", content, scope: "workspace", workspace: "/projects/b" }),
        createTestBullet({ id: "global-anti", content, type: "anti-pattern", isNegative: true, kind: "anti_pattern" }),
      ];
      await savePlaybookToPath(createTestPlaybook(existing), playbookPath);
      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      await writeFile(path.join(dir, ".cass-memory", "config.json"), JSON.stringify(createTestConfig({ playbookPath })));
      process.env.HOME = dir;
      const feedback = [{ type: "helpful" as const, timestamp: new Date().toISOString(), sessionPath: "/session/import.jsonl" }];
      const importFile = path.join(dir, "import.yaml");
      await writeFile(importFile, yaml.stringify({ bullets: [
        createTestBullet({ id: "copy-a", content, scope: "workspace", workspace: "/projects/a/../a", feedbackEvents: feedback, helpfulCount: 1 }),
        createTestBullet({ id: "project-c", content, scope: "workspace", workspace: "/projects/c", feedbackEvents: feedback, helpfulCount: 1 }),
        createTestBullet({ id: "python", content: "Run full test suite before pushing", scope: "language", scopeKey: "python", feedbackEvents: feedback, helpfulCount: 1 }),
        createTestBullet({ id: "global-rule", content, feedbackEvents: feedback, helpfulCount: 1 }),
      ] }));
      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
      } finally {
        capture.restore();
      }
      const payload = JSON.parse(capture.logs.join("\n"));
      expect(payload.data.added).toBe(3);
      expect(payload.data.merged).toBe(1);
      const saved = yaml.parse(await readFile(playbookPath, "utf-8"));
      expect(saved.bullets).toHaveLength(6);
      expect(saved.bullets.find((b: any) => b.id === "project-a").helpfulCount).toBe(1);
      expect(saved.bullets.find((b: any) => b.id === "project-b").helpfulCount).toBe(0);
      expect(saved.bullets.find((b: any) => b.id === "python").scopeKey).toBe("python");
      expect(saved.bullets.find((b: any) => b.id === "global-anti").helpfulCount).toBe(0);
      expect(saved.bullets.find((b: any) => b.id === "global-rule").type).toBe("rule");
    });
  });

  it("keeps imported feedback on the rule with the matching flag and retry limit", async () => {
    await withTempCassHome(async env => {
      const content = "Use `-s` to retry failed release requests 3 times";
      const original = createTestBullet({ id: "local", content });
      await savePlaybookToPath(createTestPlaybook([original]), env.playbookPath);
      const vote = { type: "helpful" as const, timestamp: new Date().toISOString() };
      const incoming = (id: string, content: string) =>
        createTestBullet({ id, content, feedbackEvents: [vote], helpfulCount: 1 });
      const input = path.join(env.home, "rules.json");
      await writeFile(input, JSON.stringify({ bullets: [
        incoming("local", content.replace("-s", "-S")),
        incoming("different-flag", content.replace("-s", "-S")),
        incoming("different-limit", content.replace("3", "5")),
        incoming("copy", content.toUpperCase().replace("-S", "-s")),
      ] }));
      const capture = captureConsole();
      try {
        await playbookCommand("import", [input], { json: true });
        expect(JSON.parse(capture.logs.join("\n")).data).toMatchObject({ added: 2, skipped: 1, merged: 1 });
      } finally {
        capture.restore();
      }
      const saved = yaml.parse(await readFile(env.playbookPath, "utf8"));
      expect(saved.bullets.map((b: typeof original) => [b.id, b.helpfulCount])).toEqual([
        ["local", 1], ["different-flag", 1], ["different-limit", 1],
      ]);
    });
  });

  it("imports independent outcomes at the same time and counts shared transcript evidence once", async () => {
    await withTempCassHome(async (env) => {
      const timestamp = new Date().toISOString();
      const base = { type: "helpful" as const, sessionPath: "/sessions/task", timestamp };
      const keyA = "te1:" + "a".repeat(64);
      const keyB = "te1:" + "b".repeat(64);
      const first = { ...base, outcomeId: "origin", transcriptEvidenceKeys: [keyA] };
      const distinct = { ...base, outcomeId: "other-observation" };
      const partial = { ...base, outcomeId: "overlap", transcriptEvidenceKeys: [keyA, keyB, keyB] };
      const duplicateEvidence = { ...base, outcomeId: "regraded", transcriptEvidenceKeys: [keyA] };
      const local = createTestBullet({
        id: "b-local-evidence", content: "Verify dependency updates", helpfulCount: 5, feedbackEvents: [first],
      });
      await savePlaybookToPath(createTestPlaybook([local]), env.playbookPath);
      const copy = createTestBullet({
        id: "b-teammate-copy", content: local.content,
        helpfulCount: 5, feedbackEvents: [first, distinct, distinct, partial, duplicateEvidence],
      });
      const newRule = { ...copy, id: "b-another-rule", content: "Review pending database migrations" };
      const input = path.join(env.home, "incoming.json");
      await writeFile(input, JSON.stringify({ bullets: [copy, newRule] }));

      const run = async () => {
        const capture = captureConsole();
        try {
          await playbookCommand("import", [input], { json: true });
          const response = JSON.parse(capture.logs.join("\n"));
          expect(response.success).toBe(true);
          return response.data;
        } finally {
          capture.restore();
        }
      };
      expect((await run()).feedbackEventsMerged).toBe(2);
      expect((await run()).feedbackEventsMerged).toBe(0);
      const [merged, added] = (yaml.parse(await readFile(env.playbookPath, "utf8"))).bullets;
      for (const rule of [merged, added]) {
        expect(rule.feedbackEvents.map((e: typeof first) => e.outcomeId)).toEqual([
          "origin", "other-observation", "overlap",
        ]);
        expect(rule.feedbackEvents[2].transcriptEvidenceKeys).toEqual([keyB]);
      }
      expect(merged.helpfulCount).toBe(7); // Four legacy marks plus three independently sourced events.
      expect(added.helpfulCount).toBe(3);
    });
  });

  it("imports distinct transcript observations in the same millisecond without reviving retractions", async () => {
    await withTempCassHome(async env => {
      const key = (digit: string) => `te1:${digit.repeat(64)}`;
      const base = { type: "helpful" as const, sessionPath: "/sessions/task", timestamp: "2026-11-28T00:00:00.000Z" };
      const first = { ...base, transcriptEvidenceKeys: [key("1")] };
      const second = { ...base, transcriptEvidenceKeys: [key("2")] };
      const overlap = { ...base, transcriptEvidenceKeys: [key("1"), key("3")] };
      const removed = { ...base, transcriptEvidenceKeys: [key("4")] };
      const local = createTestBullet({
        id: "b-local-evidence", content: "Verify dependency updates", helpfulCount: 2,
        feedbackEvents: [first, base], retractedFeedbackKeys: [key("4")],
      });
      await savePlaybookToPath(createTestPlaybook([local]), env.playbookPath);
      const copy = createTestBullet({
        id: "b-teammate-copy", content: local.content, helpfulCount: 4,
        feedbackEvents: [first, second, overlap, removed], retractedFeedbackKeys: [key("4")],
      });
      const input = path.join(env.home, "incoming.json");
      await writeFile(input, JSON.stringify({ bullets: [copy,
        { ...copy, id: "b-new-rule", content: "Review pending database migrations" },
      ] }));
      for (const expectedMerged of [2, 0]) {
        const capture = captureConsole();
        try {
          await playbookCommand("import", [input], { json: true });
          const output = JSON.parse(capture.logs.join("\n"));
          expect(output.success).toBe(true);
          expect(output.data.feedbackEventsMerged).toBe(expectedMerged);
        } finally {
          capture.restore();
        }
      }
      const [merged, added] = yaml.parse(await readFile(env.playbookPath, "utf8")).bullets;
      expect(merged.helpfulCount).toBe(4);
      expect(added.helpfulCount).toBe(3);
      expect(merged.feedbackEvents).toHaveLength(4);
      expect(merged.feedbackEvents[1]).toEqual(base);
      for (const rule of [merged, added]) {
        expect(rule.feedbackEvents.flatMap((event: typeof first) => event.transcriptEvidenceKeys ?? []))
          .toEqual([key("1"), key("2"), key("3")]);
        expect(rule.retractedFeedbackKeys).toContain(key("4"));
      }
    });
  });

  it.each(["local", "incoming", "replace"] as const)(
    "merges %s creation evidence before counting votes even on repeated import", async mode => {
      await withTempCassHome(async env => {
        const original = "te1:" + "a".repeat(64);
        const later = "te1:" + "b".repeat(64);
        const timestamp = new Date().toISOString();
        const rule = createTestBullet({ id: "b-origin", content: "Check release signatures before extraction." });
        const creation = { ...rule, creationEvidenceKeys: [original] };
        const manual = { type: "helpful" as const, timestamp };
        const feedback = { ...rule, helpfulCount: 2, harmfulCount: 1, feedbackEvents: [
          { type: "harmful" as const, timestamp, transcriptEvidenceKeys: [original] },
          { type: "helpful" as const, timestamp, transcriptEvidenceKeys: [original, later] },
          manual,
        ] };
        const [local, incoming] = mode === "incoming" ? [feedback, creation] : [creation, feedback];
        await savePlaybookToPath(createTestPlaybook([local]), env.playbookPath);
        const input = path.join(env.home, "origin.json");
        await writeFile(input, JSON.stringify({ bullets: [incoming] }));
        for (let attempt = 0; attempt < 2; attempt++) {
          const capture = captureConsole();
          try {
            await playbookCommand("import", [input], { json: true, replace: mode === "replace" });
            expect(JSON.parse(capture.logs.join("\n")).success).toBe(true);
          } finally {
            capture.restore();
          }
          const [saved] = yaml.parse(await readFile(env.playbookPath, "utf8")).bullets;
          expect(saved.creationEvidenceKeys).toEqual([original]);
          expect(saved.feedbackEvents).toEqual([{ ...manual, transcriptEvidenceKeys: [later] }, manual]);
          expect(saved.helpfulCount).toBe(2);
          expect(saved.harmfulCount).toBe(0);
        }
      });
    },
  );

  it("keeps local and incoming withdrawals when repeatedly replacing a rule", async () => {
    await withTempCassHome(async env => {
      const key = (digit: string) => `te1:${digit.repeat(64)}`;
      const event = (digits: string[]) => ({
        type: "harmful" as const, timestamp: new Date().toISOString(),
        transcriptEvidenceKeys: digits.map(key),
      });
      const local = createTestBullet({ id: "corrected", retractedFeedbackKeys: [key("1")] });
      await savePlaybookToPath(createTestPlaybook([local]), env.playbookPath);
      const replacement = {
        ...local, content: "Revised guidance", state: "retired", deprecated: true,
        maturity: "deprecated", deprecationReason: "Automatically deprecated due to harmful feedback ratio",
        harmfulCount: 3, feedbackEvents: [event(["1"]), event(["2"]), event(["1", "3"])],
        retractedFeedbackKeys: [key("2")],
      };
      const input = path.join(env.home, "stale.json");
      await writeFile(input, JSON.stringify({ bullets: [replacement] }));
      for (let attempt = 0; attempt < 2; attempt++) {
        const capture = captureConsole();
        try {
          await playbookCommand("import", [input], { json: true, replace: true });
          expect(JSON.parse(capture.logs.join("\n")).data.updated).toBe(1);
        } finally {
          capture.restore();
        }
        const [saved] = yaml.parse(await readFile(env.playbookPath, "utf8")).bullets;
        expect(saved.content).toBe("Revised guidance");
        expect(saved.feedbackEvents).toEqual([{ ...replacement.feedbackEvents[2], transcriptEvidenceKeys: [key("3")] }]);
        expect(saved.harmfulCount).toBe(1);
        expect(saved.maturity).toBe("candidate");
        expect(saved.deprecated).toBe(false);
        expect(saved.retractedFeedbackKeys.sort()).toEqual([key("1"), key("2")]);
      }
    });
  });

  it.each([false, true])("restores score-retired rules through shared corrections and stale copies (replace: %s)", async replace => {
    await withTempCassHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const rule = createTestBullet({ id: "b-corrected-score", state: "active" });
      const original = createTestPlaybook([rule]);
      curatePlaybook(original, [
        { type: "harmful", bulletId: rule.id, sourceSession: "/sessions/first.jsonl", reason: "other" },
        { type: "harmful", bulletId: rule.id, sourceSession: "/sessions/second.jsonl", reason: "other" },
      ], config);
      expect(rule).toMatchObject({ deprecated: true, deprecationReason: "Auto-deprecated due to negative score" });
      await savePlaybookToPath(original, env.playbookPath);
      const staleFile = path.join(env.home, "stale-score.json");
      await writeFile(staleFile, JSON.stringify(original));
      const corrected = structuredClone(rule);
      retractFeedbackEvent(corrected, corrected.feedbackEvents.pop()!);
      corrected.harmfulCount = 1;
      corrected.deprecated = false;
      corrected.state = "active";
      corrected.maturity = "candidate";
      corrected.deprecatedAt = undefined;
      corrected.deprecationReason = undefined;
      const correctionFile = path.join(env.home, "score-correction.json");
      await writeFile(correctionFile, JSON.stringify({ bullets: [corrected] }));

      for (const input of [correctionFile, staleFile, staleFile]) {
        const capture = captureConsole();
        try {
          await playbookCommand("import", [input], { json: true, replace });
          expect(JSON.parse(capture.logs.join("\n")).success).toBe(true);
        } finally { capture.restore(); }
        const saved = await loadPlaybook(env.playbookPath);
        expect(saved.bullets).toHaveLength(1);
        expect(saved.bullets[0]).toMatchObject({
          id: rule.id, content: rule.content, harmfulCount: 1, state: "active", maturity: "candidate", deprecated: false,
        });
        expect(saved.bullets[0].feedbackEvents).toEqual(corrected.feedbackEvents);
        expect(saved.bullets[0].retractedFeedbackKeys).toEqual(corrected.retractedFeedbackKeys);
      }
    });
  });

  it.each([false, true])("withdraws unsupported feedback warnings when importing corrections and stale copies (replace: %s)", async replace => {
    await withTempCassHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const rule = createTestBullet({
        id: "b-exchanged-warning", content: "Share mutable process state between request handlers", harmfulCount: 3,
        feedbackEvents: Array.from({ length: 3 }, (_, index) => ({
          type: "harmful" as const, timestamp: new Date().toISOString(), sessionPath: `failure-${index}`,
        })),
      });
      const original = createTestPlaybook([rule]);
      const inversion = applyFeedbackInversion(original, rule, config)!;
      await savePlaybookToPath(original, env.playbookPath);
      const staleFile = path.join(env.home, "stale-warning.json");
      await writeFile(staleFile, JSON.stringify(original));
      const corrected = structuredClone(rule);
      retractFeedbackEvent(corrected, corrected.feedbackEvents.pop()!);
      corrected.harmfulCount = 2;
      const correctionFile = path.join(env.home, "correction.json");
      await writeFile(correctionFile, JSON.stringify({ bullets: [corrected] }));

      for (const input of [correctionFile, staleFile, staleFile]) {
        const capture = captureConsole();
        try {
          await playbookCommand("import", [input], { json: true, replace });
          expect(JSON.parse(capture.logs.join("\n")).success).toBe(true);
        } finally {
          capture.restore();
        }
        const saved = yaml.parse(await readFile(env.playbookPath, "utf8"));
        expect(saved.bullets).toHaveLength(2);
        expect(saved.bullets.find((bullet: typeof rule) => bullet.id === rule.id)).toMatchObject({
          harmfulCount: 2, state: "active", maturity: "candidate", deprecated: false,
        });
        expect(saved.bullets.find((bullet: typeof rule) => bullet.id === inversion.antiPatternId)).toMatchObject({
          type: "anti-pattern", state: "retired", deprecated: true, replacedBy: rule.id,
        });
      }
    });
  });

  it("inverts a shared instruction when independent team marks cross the threshold", async () => {
    await withTempCassHome(async env => {
      const observations = [1, 2, 3].map(i => ({
        type: "harmful" as const, timestamp: new Date().toISOString(), sessionPath: `/sessions/failure-${i}`,
      }));
      const source = createTestBullet({
        id: "b-shared-review", content: "Reuse the previous migration checksum",
        harmfulCount: 2, feedbackEvents: observations.slice(0, 2),
      });
      const pinned = { ...source, id: "b-pinned-review", pinned: true };
      const manual = { ...source, id: "b-manual-review", deprecated: true, state: "retired" as const,
        maturity: "deprecated" as const, deprecationReason: "Owner retired this rule" };
      const local = createTestPlaybook([source, pinned, manual]);
      await savePlaybookToPath(local, env.playbookPath);
      const file = path.join(env.home, "team-marks.json");
      await writeFile(file, JSON.stringify({ bullets: local.bullets.map(rule => ({
        ...rule, feedbackEvents: observations.slice(1), harmfulCount: 2,
      })) }));

      for (const fresh of [3, 0]) {
        const capture = captureConsole();
        try {
          await playbookCommand("import", [file], { json: true });
          const result = JSON.parse(capture.logs.join("\n"));
          expect(result.success).toBe(true);
          expect(result.data.feedbackEventsMerged).toBe(fresh);
          expect(result.data.generatedWarnings ?? []).toEqual(fresh
            ? [{ sourceId: source.id, warningId: expect.any(String) }] : []);
        } finally { capture.restore(); }
        const saved = await loadPlaybook(env.playbookPath);
        expect(saved.bullets).toHaveLength(4);
        const updated = saved.bullets.find(rule => rule.id === source.id)!;
        expect(updated).toMatchObject({ deprecated: true, harmfulCount: 3, feedbackEvents: observations });
        expect(findFeedbackInversion(saved, updated)?.feedbackInversion?.harmfulEventCount).toBe(3);
        expect(saved.bullets.find(rule => rule.id === pinned.id)).toMatchObject({ pinned: true, deprecated: false });
        expect(saved.bullets.find(rule => rule.id === manual.id)).toMatchObject({ deprecationReason: manual.deprecationReason });
      }
    });
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    "preserves imported warning identities and their corrections (reverse order: %s, existing source: %s)", async (reverse, existing) => {
    await withTempCassHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const source = createTestBullet({
        id: "b-linked-import-source",
        content: "Share mutable process state between independent request handlers",
        state: "active", harmfulCount: 3,
        feedbackEvents: Array.from({ length: 3 }, (_, index) => ({
          type: "harmful" as const, timestamp: new Date().toISOString(), sessionPath: `failure-${index}`,
        })),
      });
      const local = structuredClone(source);
      local.harmfulCount = 1;
      local.feedbackEvents = local.feedbackEvents.slice(0, 1);
      const incoming = createTestPlaybook([source]);
      const inversion = applyFeedbackInversion(incoming, source, config)!;
      const warning = incoming.bullets.find(bullet => bullet.id === inversion.antiPatternId)!;
      const independent = createTestBullet({
        ...warning, id: "b-independent-warning", feedbackInversion: undefined,
      });
      await savePlaybookToPath(createTestPlaybook(existing ? [independent, local] : [independent]), env.playbookPath);
      const importFile = path.join(env.home, "linked-warning.json");
      await writeFile(importFile, JSON.stringify({
        bullets: reverse ? [...incoming.bullets].reverse() : incoming.bullets,
      }));
      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
        const result = JSON.parse(capture.logs.join("\n"));
        expect(result.success).toBe(true);
        expect(result.data.added).toBe(existing ? 1 : 2);
        expect(result.data.merged).toBe(existing ? 1 : 0);
      } finally {
        capture.restore();
      }
      const imported = await loadPlaybook(env.playbookPath);
      const importedSource = imported.bullets.find(bullet => bullet.id === source.id)!;
      expect(imported.bullets).toHaveLength(3);
      expect(importedSource).toMatchObject({ state: "retired", deprecated: true, harmfulCount: 3 });
      expect(findFeedbackInversion(imported, importedSource)?.id).toBe(warning.id);
      expect(imported.bullets.find(bullet => bullet.id === warning.id)?.feedbackInversion)
        .toEqual(warning.feedbackInversion);

      // A later correction must withdraw this exact generated warning while
      // leaving the independently owned warning with the same text intact.
      const corrected = structuredClone(source);
      retractFeedbackEvent(corrected, corrected.feedbackEvents.pop()!);
      corrected.harmfulCount = 2;
      const correctionFile = path.join(env.home, "linked-correction.json");
      await writeFile(correctionFile, JSON.stringify({ bullets: [corrected] }));
      const correctionCapture = captureConsole();
      try {
        await playbookCommand("import", [correctionFile], { json: true });
        expect(JSON.parse(correctionCapture.logs.join("\n")).success).toBe(true);
      } finally {
        correctionCapture.restore();
      }
      const saved = await loadPlaybook(env.playbookPath);
      expect(saved.bullets.find(bullet => bullet.id === source.id)).toMatchObject({
        harmfulCount: 2, state: "active", deprecated: false,
      });
      expect(saved.bullets.find(bullet => bullet.id === warning.id)).toMatchObject({
        state: "retired", deprecated: true, replacedBy: source.id,
      });
      expect(saved.bullets.find(bullet => bullet.id === independent.id)).toMatchObject({
        state: "active", deprecated: false,
      });
      expect(saved.bullets.find(bullet => bullet.id === independent.id)?.feedbackInversion).toBeUndefined();
    });
  });

  it("preserves a replacement referenced by an earlier partial import", async () => {
    await withTempCassHome(async env => {
      const successor = createTestBullet({
        id: "b-delayed-successor", content: "Check transaction boundaries before retrying failed database writes",
        state: "active",
      });
      const predecessor = createTestBullet({
        id: "b-existing-predecessor", state: "retired", deprecated: true, maturity: "deprecated",
        replacedBy: successor.id, deprecationReason: "Replaced with independently validated guidance",
      });
      const duplicate = createTestBullet({ ...successor, id: "b-unrelated-copy" });
      await savePlaybookToPath(createTestPlaybook([predecessor, duplicate]), env.playbookPath);
      const input = path.join(env.home, "delayed-successor.json");
      await writeFile(input, JSON.stringify({ bullets: [successor] }));
      const capture = captureConsole();
      try {
        await playbookCommand("import", [input], { json: true });
        expect(JSON.parse(capture.logs.join("\n")).data.added).toBe(1);
      } finally {
        capture.restore();
      }
      const saved = await loadPlaybook(env.playbookPath);
      expect(saved.bullets).toHaveLength(3);
      const retained = saved.bullets.find(bullet => bullet.id === predecessor.id)!;
      expect(saved.bullets.find(bullet => bullet.id === retained.replacedBy)?.content).toBe(successor.content);
    });
  });

  it("keeps independent imports separate from a validation-linked rule with the same text", async () => {
    await withTempCassHome(async env => {
      const source = createTestBullet({
        id: "b-validated-source", content: "Check transaction boundaries before retrying failed database writes",
        state: "active",
      });
      const validation = createTestValidationRecord({
        replacedRules: [{
          id: source.id,
          rule: { content: source.content, scope: source.scope, kind: source.kind,
            type: source.type, isNegative: source.isNegative },
        }],
      });
      const successor = createTestBullet({
        id: "b-validated-successor", content: validation.rule.content,
        state: "active", validationHistory: [validation],
      });
      await savePlaybookToPath(createTestPlaybook([source, successor]), env.playbookPath);
      const input = path.join(env.home, "independent-copy.json");
      await writeFile(input, JSON.stringify({ bullets: [{ ...source, id: "b-independent-copy" }] }));
      const capture = captureConsole();
      try {
        await playbookCommand("import", [input], { json: true });
        const result = JSON.parse(capture.logs.join("\n"));
        expect(result.data.added).toBe(1);
        expect(result.data.merged).toBe(0);
      } finally {
        capture.restore();
      }
      const saved = await loadPlaybook(env.playbookPath);
      expect(saved.bullets).toHaveLength(3);
      expect(saved.bullets.find(bullet => bullet.id === successor.id)?.validationHistory?.[0].replacedRules)
        .toEqual(validation.replacedRules);
    });
  });

  it("does not combine same-id feedback when the imported scope has changed", async () => {
    await withTempDir("playbook-import-scope-collision", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const existing = createTestBullet({ id: "same-id", content: "Run tests before pushing", scope: "workspace", workspace: "/projects/a" });
      await savePlaybookToPath(createTestPlaybook([existing]), playbookPath);
      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      await writeFile(path.join(dir, ".cass-memory", "config.json"), JSON.stringify(createTestConfig({ playbookPath })));
      process.env.HOME = dir;
      const importFile = path.join(dir, "import.yaml");
      await writeFile(importFile, yaml.stringify({ bullets: [{ ...existing, workspace: "/projects/b", helpfulCount: 5 }] }));
      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
      } finally {
        capture.restore();
      }
      const payload = JSON.parse(capture.logs.join("\n"));
      expect(payload.data.merged).toBe(0);
      expect(payload.data.skipped).toBe(1);
      const saved = yaml.parse(await readFile(playbookPath, "utf-8"));
      expect(saved.bullets[0].workspace).toBe("/projects/a");
      expect(saved.bullets[0].helpfulCount).toBe(0);
    });
  });

  it("updates the import identity index and conflict report after replacing a rule", async () => {
    await withTempDir("playbook-import-replacement-index", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const original = createTestBullet({ id: "changed", content: "Run the full test suite before pushing" });
      const opposing = createTestBullet({ id: "other", content: "Always commit generated lockfiles" });
      await savePlaybookToPath(createTestPlaybook([original, opposing]), playbookPath);
      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      await writeFile(path.join(dir, ".cass-memory", "config.json"), JSON.stringify(createTestConfig({ playbookPath })));
      process.env.HOME = dir;
      const importFile = path.join(dir, "import.yaml");
      await writeFile(importFile, yaml.stringify({ bullets: [
        { ...original, content: "Never commit generated lockfiles" },
        { ...original, id: "restored-copy" },
      ] }));
      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true, replace: true });
      } finally {
        capture.restore();
      }
      const payload = JSON.parse(capture.logs.join("\n"));
      expect(payload.data.updated).toBe(1);
      expect(payload.data.added).toBe(1);
      expect(payload.data.merged).toBe(0);
      expect(payload.data.conflicts).toHaveLength(1);
      expect(payload.data.conflicts[0].importedId).toBe("changed");
      const saved = yaml.parse(await readFile(playbookPath, "utf-8"));
      expect(saved.bullets).toHaveLength(3);
      expect(saved.bullets.find((b: any) => b.id === "restored-copy").content).toBe(original.content);
    });
  });

  it("handles non-existent file", async () => {
    await withTempDir("playbook-import", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const playbook = createTestPlaybook([]);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      // Reset exitCode before test
      process.exitCode = 0;

      const capture = captureConsole();
      try {
        await playbookCommand("import", ["/nonexistent/file.yaml"], { json: true });
      } finally {
        capture.restore();
      }

      expect(process.exitCode as number | undefined).toBe(4);
      process.exitCode = 0; // Clean up
      const result = JSON.parse(capture.logs.join("\n")) as any;
      expect(result.success).toBe(false);
      expect(result.error.message).toContain("not found");
    });
  });

  it("handles invalid YAML gracefully", async () => {
    await withTempDir("playbook-import", async (dir) => {
      const playbookPath = path.join(dir, "playbook.yaml");
      const playbook = createTestPlaybook([]);
      await savePlaybookToPath(playbook, playbookPath);

      await mkdir(path.join(dir, ".cass-memory"), { recursive: true });
      const config = createTestConfig({ playbookPath });
      await writeFile(
        path.join(dir, ".cass-memory", "config.json"),
        JSON.stringify(config, null, 2),
      );
      process.env.HOME = dir;

      const importFile = path.join(dir, "bad.yaml");
      await writeFile(
        importFile,
        "bullets:\n  - id: missing-closing-quote\n    content: 'unclosed string",
      );

      // Reset exitCode before test
      process.exitCode = 0;

      const capture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
      } finally {
        capture.restore();
      }

      expect(process.exitCode as number | undefined).toBe(2);
      process.exitCode = 0; // Clean up
      const result = JSON.parse(capture.logs.join("\n")) as any;
      expect(result.success).toBe(false);
      expect(result.error.message).toContain("Parse error");
    });
  });
});

describe("bounded playbook imports and batch input (#98)", () => {
  it("rejects oversized JSON/YAML imports before validating or writing bullets", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath })));
      await savePlaybookToPath(createTestPlaybook([createTestBullet({ content: "Keep existing rules" })]), env.playbookPath);
      const original = await readFile(env.playbookPath, "utf8");
      const invalid = Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill(null);
      for (const [filename, input] of [
        ["oversized.json", { success: true, data: { bullets: invalid } }],
        ["nested.yaml", { bullets: [{ ...createTestBullet(), feedbackEvents: invalid }] }],
      ] as const) {
        const file = path.join(env.home, filename);
        await writeFile(file, JSON.stringify(input));
        const capture = captureConsole();
        const previousExitCode = process.exitCode;
        try {
          await playbookCommand("import", [file], { json: true });
          const result = JSON.parse(capture.logs.join("\n"));
          expect(result.success).toBe(false);
          expect(result.error.message).toContain("Input limit exceeded");
          expect(capture.logs.join("\n").length).toBeLessThan(4000);
        } finally {
          capture.restore();
          process.exitCode = previousExitCode;
        }
        expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      }
    }, "playbook-import-limits");
  });

  it("bounds invalid-element diagnostics and rejects oversized batch arrays", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath })));
      await savePlaybookToPath(createTestPlaybook([]), env.playbookPath);
      const original = await readFile(env.playbookPath, "utf8");
      const file = path.join(env.home, "rules.json");
      for (const action of ["import", "add"] as const) {
        await writeFile(file, JSON.stringify(Array(128).fill(null)));
        const capture = captureConsole();
        const previousExitCode = process.exitCode;
        try {
          await playbookCommand(action, action === "import" ? [file] : [], { json: true, file });
          const result = JSON.parse(capture.logs.join("\n"));
          if (action === "import") {
            expect(result.error.details.failed).toBe(128);
            expect(result.error.details.errors.length).toBeLessThanOrEqual(20);
          } else {
            expect(result.data.summary.failed).toBe(128);
            expect(result.data.failed.length).toBeLessThanOrEqual(20);
          }
          expect(capture.logs.join("\n").length).toBeLessThan(30_000);
        } finally {
          capture.restore();
          process.exitCode = previousExitCode;
        }
        expect(await readFile(env.playbookPath, "utf8")).toBe(original);
      }
      await writeFile(file, JSON.stringify(Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill(null)));
      const capture = captureConsole();
      try {
        await playbookCommand("add", [], { json: true, file });
        const result = JSON.parse(capture.logs.join("\n"));
        expect(result.data.success).toBe(false);
        expect(result.data.failed[0].error).toContain("Input limit exceeded");
      } finally {
        capture.restore();
      }
      expect(await readFile(env.playbookPath, "utf8")).toBe(original);
    }, "playbook-batch-limits");
  });
});

describe("playbook export/import roundtrip", () => {
  let originalEnv: Record<string, string | undefined> = {};
  let originalHome: string | undefined;

  beforeEach(() => {
    originalEnv = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
    originalHome = process.env.HOME;
    process.env.ANTHROPIC_API_KEY = "sk-ant-api3-test-key";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (originalHome) process.env.HOME = originalHome;
  });

  it("maintains bullet integrity through export/import cycle", async () => {
    await withTempDir("playbook-roundtrip", async (dir) => {
      // Setup source environment
      const sourcePlaybookPath = path.join(dir, "source", "playbook.yaml");
      await mkdir(path.join(dir, "source", ".cass-memory"), { recursive: true });
      const sourceBullets = [
        createTestBullet({
          id: "b-roundtrip",
          content: "Roundtrip test rule",
          category: "testing",
          maturity: "proven",
          helpfulCount: 10,
          harmfulCount: 2,
          tags: ["test", "roundtrip"],
        }),
      ];
      const sourcePlaybook = createTestPlaybook(sourceBullets);
      await savePlaybookToPath(sourcePlaybook, sourcePlaybookPath);
      const sourceConfig = createTestConfig({ playbookPath: sourcePlaybookPath });
      await writeFile(
        path.join(dir, "source", ".cass-memory", "config.json"),
        JSON.stringify(sourceConfig, null, 2),
      );

      // Export from source
      process.env.HOME = path.join(dir, "source");
      const exportCapture = captureConsole();
      try {
        await playbookCommand("export", [], { json: true });
      } finally {
        exportCapture.restore();
      }
      const exportedData = exportCapture.logs.join("\n");

      // Setup target environment
      const targetPlaybookPath = path.join(dir, "target", "playbook.yaml");
      await mkdir(path.join(dir, "target", ".cass-memory"), { recursive: true });
      const targetPlaybook = createTestPlaybook([]);
      await savePlaybookToPath(targetPlaybook, targetPlaybookPath);
      const targetConfig = createTestConfig({ playbookPath: targetPlaybookPath });
      await writeFile(
        path.join(dir, "target", ".cass-memory", "config.json"),
        JSON.stringify(targetConfig, null, 2),
      );

      // Write exported data to file
      const importFile = path.join(dir, "exported.json");
      await writeFile(importFile, exportedData);

      // Import to target
      process.env.HOME = path.join(dir, "target");
      const importCapture = captureConsole();
      try {
        await playbookCommand("import", [importFile], { json: true });
      } finally {
        importCapture.restore();
      }

      // Verify roundtrip
      const importPayload = JSON.parse(importCapture.logs.join("\n")) as any;
      expect(importPayload.success).toBe(true);
      expect(importPayload.data.added).toBe(1);

      const targetPlaybookContent = yaml.parse(await readFile(targetPlaybookPath, "utf-8"));
      const imported = targetPlaybookContent.bullets[0];

      expect(imported.id).toBe("b-roundtrip");
      expect(imported.content).toBe("Roundtrip test rule");
      expect(imported.category).toBe("testing");
      expect(imported.maturity).toBe("proven");
      expect(imported.helpfulCount).toBe(10);
      expect(imported.harmfulCount).toBe(2);
      expect(imported.tags).toContain("test");
      expect(imported.tags).toContain("roundtrip");
    });
  });
});

describe("portable export lifecycle identity", () => {
  it.each(["retirement marker", "linked category", "linked tags"])(
    "refuses redaction of %s while preserving valid export/import correction recovery",
    async binding => {
      await withTempCassHome(async env => {
        const { FEEDBACK_DEPRECATION_REASON } = await import("../src/scoring.js");
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          pruneHarmfulThreshold: binding === "retirement marker" ? 100 : 3,
        });
        const source = createTestBullet({
          id: "b-portable-lifecycle", content: "Share mutable state between request handlers",
          category: "BOUND_CATEGORY", tags: ["BOUND_TAG"], state: "active", harmfulCount: 3,
          feedbackEvents: Array.from({ length: 3 }, (_, index) => ({
            type: "harmful" as const, timestamp: new Date().toISOString(),
            sessionPath: `portable-failure-${index}`,
          })),
        });
        const original = createTestPlaybook([source]);
        let warningId: string | undefined;
        if (binding === "retirement marker") {
          source.state = "retired";
          source.maturity = "deprecated";
          source.deprecated = true;
          source.deprecationReason = FEEDBACK_DEPRECATION_REASON;
        } else {
          warningId = applyFeedbackInversion(original, source, config)?.antiPatternId;
          expect(warningId).toBeDefined();
        }
        const pattern = binding === "retirement marker" ? "harmful feedback"
          : binding === "linked category" ? "BOUND_CATEGORY" : "BOUND_TAG";
        await savePlaybookToPath(original, env.playbookPath);
        const stored = await readFile(env.playbookPath, "utf8");
        const cwd = process.cwd();
        const invoke = async (action: "export" | "import", args: string[] = [], all = false) => {
          const capture = captureConsole();
          const exitCode = process.exitCode;
          try {
            await playbookCommand(action, args, { json: true, all });
            return JSON.parse(capture.logs.join("\n"));
          } finally {
            process.exitCode = exitCode;
            capture.restore();
          }
        };
        try {
          process.chdir(env.home);
          await writeFile(env.configPath, JSON.stringify({
            ...config, sanitization: { ...config.sanitization, extraPatterns: [pattern] },
          }));
          const refused = await invoke("export", [], true);
          expect(refused.success).toBe(false);
          expect(refused.error.code).toBe("VALIDATION_FAILED");
          expect(refused).not.toHaveProperty("data");
          expect(await readFile(env.playbookPath, "utf8")).toBe(stored);

          await writeFile(env.configPath, JSON.stringify(config));
          const exported = await invoke("export", [], true);
          expect(exported.success).toBe(true);
          const transfer = path.join(env.home, "portable-lifecycle.json");
          await writeFile(transfer, JSON.stringify(exported));
          await savePlaybookToPath(createTestPlaybook([]), env.playbookPath);
          expect((await invoke("import", [transfer])).success).toBe(true);
          const imported = await loadPlaybook(env.playbookPath);
          const importedSource = imported.bullets.find(bullet => bullet.id === source.id)!;
          expect(importedSource).toMatchObject({
            id: source.id, content: source.content, category: source.category, tags: source.tags,
            deprecationReason: source.deprecationReason, feedbackEvents: source.feedbackEvents,
          });
          if (warningId) expect(findFeedbackInversion(imported, importedSource)?.id).toBe(warningId);

          const corrected = structuredClone(importedSource);
          retractFeedbackEvent(corrected, corrected.feedbackEvents.pop()!);
          corrected.harmfulCount = 2;
          const correction = path.join(env.home, "portable-correction.json");
          await writeFile(correction, JSON.stringify({ bullets: [corrected] }));
          expect((await invoke("import", [correction])).success).toBe(true);
          const saved = await loadPlaybook(env.playbookPath);
          expect(saved.bullets.find(bullet => bullet.id === source.id)).toMatchObject({
            harmfulCount: 2, state: "active", maturity: "candidate", deprecated: false,
          });
          if (warningId) {
            expect(saved.bullets.find(bullet => bullet.id === warningId)).toMatchObject({
              state: "retired", deprecated: true, replacedBy: source.id,
              feedbackInversion: original.bullets.find(bullet => bullet.id === warningId)!.feedbackInversion,
            });
          }
          const correctedExport = await invoke("export", [], true);
          expect(correctedExport.success).toBe(true);
          expect(correctedExport.data.bullets.find((bullet: { id: string }) => bullet.id === source.id)
            .retractedFeedbackKeys).toEqual(saved.bullets.find(bullet => bullet.id === source.id)!.retractedFeedbackKeys);
        } finally {
          process.chdir(cwd);
        }
      });
    },
  );

  it("preserves canonical receipts while enforcing source policies on every digest and unknown extension", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "source-project");
      await mkdir(path.join(workspace, ".git"), { recursive: true });
      await mkdir(path.join(workspace, ".cass"), { recursive: true });
      const policyPath = path.join(workspace, ".cass", "config.json");
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir });
      const requestId = "fr1:" + "1".repeat(64);
      const transcriptKey = "te1:" + "2".repeat(64);
      const retractionKey = "fe1:" + "3".repeat(64);
      const creationKey = "te1:" + "4".repeat(64);
      const source = createTestBullet({
        id: "b-portable-digests", content: "Share mutable state between request handlers", workspace,
        creationEvidenceKeys: [creationKey],
        state: "active", harmfulCount: 3, retractedFeedbackKeys: [retractionKey],
        feedbackEvents: Array.from({ length: 3 }, (_, index) => ({
          type: "harmful" as const, timestamp: new Date().toISOString(), sessionPath: `digest-failure-${index}`,
          ...(index === 0 ? { feedbackRequestId: requestId, transcriptEvidenceKeys: [transcriptKey] } : {}),
        })),
      });
      const memory = createTestPlaybook([source]);
      const warningId = applyFeedbackInversion(memory, source, config)?.antiPatternId;
      expect(warningId).toBeDefined();
      const receipt = memory.bullets.find(bullet => bullet.id === warningId)!.feedbackInversion!;
      const projected = await projectPlaybookForExport(memory, config, { portable: true });
      expect(projected.bullets.find(bullet => bullet.id === warningId)!.feedbackInversion).toEqual(receipt);
      expect(projected.bullets[0].feedbackEvents).toEqual(source.feedbackEvents);
      expect(projected.bullets[0].retractedFeedbackKeys).toEqual([retractionKey]);
      expect(projected.bullets[0].creationEvidenceKeys).toEqual([creationKey]);

      for (const digest of [receipt.sourceDefinitionHash, receipt.warningDefinitionHash,
        receipt.evidenceKeys[0], requestId, transcriptKey, retractionKey, creationKey]) {
        await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: [`^${digest}$`] } }));
        await expect(projectPlaybookForExport(memory, config, { portable: true })).rejects.toThrow("required redaction");
      }
      await writeFile(policyPath, JSON.stringify({ sanitization: {
        extraPatterns: [`"sourceDefinitionHash":"${receipt.sourceDefinitionHash}"`],
      } }));
      await expect(projectPlaybookForExport(memory, config, { portable: true })).rejects.toThrow("required redaction");
      await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: [] } }));
      const extended = structuredClone(memory);
      Object.assign(extended.bullets[0], { extraReceipt: { sourceDefinitionHash: receipt.sourceDefinitionHash } });
      await expect(projectPlaybookForExport(extended, config, { portable: true })).rejects.toThrow("required redaction");
      const malformed = structuredClone(memory);
      malformed.bullets[0].feedbackEvents[0].feedbackRequestId = "fr1:" + "Z".repeat(64);
      await expect(projectPlaybookForExport(malformed, config, { portable: true })).rejects.toThrow("required redaction");
    });
  });

  it("rejects contextual credentials in preserved extensions before publishing or changing stored memory", async () => {
    await withTempCassHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir });
      await writeFile(env.configPath, JSON.stringify(config));
      const value = "synthetic-private-value-123";
      const cwd = process.cwd();
      try {
        process.chdir(env.home);
        for (const key of ["apiKey", "token", "password"]) {
          const memory = createTestPlaybook([createTestBullet({ id: "b-contextual-extension" })]);
          Object.assign(memory.bullets[0], { vendor: { [key]: value } });
          await savePlaybookToPath(memory, env.playbookPath);
          const stored = await readFile(env.playbookPath, "utf8");
          await expect(projectPlaybookForExport(await loadPlaybook(env.playbookPath), config, { portable: true }))
            .rejects.toThrow("required redaction");
          const capture = captureConsole();
          const exitCode = process.exitCode;
          try {
            await playbookCommand("export", [], { json: true, all: true });
          } finally {
            process.exitCode = exitCode;
            capture.restore();
          }
          const output = capture.logs.join("\n");
          expect(JSON.parse(output)).toMatchObject({ success: false, error: { code: "VALIDATION_FAILED" } });
          expect(output).not.toContain(value);
          expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
        }
      } finally {
        process.chdir(cwd);
      }
    });
  });
});
