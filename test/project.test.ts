/**
 * Unit tests for project command
 *
 * Covers:
 * - Export formats (agents.md, claude.md, raw)
 * - --per-category + --showCounts behavior
 * - Safe overwrite guard for --output
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import yaml from "yaml";

import { projectCommand } from "../src/commands/project.js";
import { whyCommand } from "../src/commands/why.js";
import { applyFeedbackInversion, findFeedbackInversion, loadPlaybook, snapshotRuleDefinition } from "../src/playbook.js";
import { projectPlaybookForExport, RuleExportPrivacyError } from "../src/rule-privacy.js";
import {
  createTestBullet,
  createTestConfig,
  createTestFeedbackEvent,
  createTestPlaybook,
  createTestValidationRecord,
} from "./helpers/factories.js";
import { withTempCassHome } from "./helpers/temp.js";
import { withTempGitRepo } from "./helpers/git.js";

async function withEnvAsync<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withCwd<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    return await fn();
  } finally {
    process.chdir(previous);
  }
}

async function captureConsoleLog<T>(
  fn: () => Promise<T> | T,
): Promise<{ result: T; output: string }> {
  const original = console.log;
  const lines: string[] = [];

  // eslint-disable-next-line no-console
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };

  try {
    const result = await fn();
    return { result, output: lines.join("\n") };
  } finally {
    // eslint-disable-next-line no-console
    console.log = original;
  }
}

type JsonEnvelope<T> = {
  success: boolean;
  command: string;
  timestamp: string;
  data?: T;
  error?: { code: string; message: string; exitCode: number; hint?: string };
};

describe("project command - Unit Tests", () => {
  test("rejects private passthrough values and keys at every structured export boundary", async () => {
    await withTempCassHome(async env => {
      await withCwd(env.home, async () => {
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          sanitization: { enabled: true, extraPatterns: ["PRIVATE_EXTENSION"], auditLog: false, auditLevel: "off" },
        });
        const targets: Array<(playbook: ReturnType<typeof createTestPlaybook>) => object> = [
          playbook => playbook,
          playbook => playbook.metadata,
          playbook => playbook.bullets[0],
          playbook => playbook.bullets[0].feedbackEvents[0],
          playbook => playbook.deprecatedPatterns[0],
        ];
        for (const target of targets) {
          for (const extension of [
            { legacyExtension: { nested: [{ value: "PRIVATE_EXTENSION" }] } },
            { PRIVATE_EXTENSION: { nested: ["safe extension value"] } },
          ]) {
            const playbook = createTestPlaybook([createTestBullet({
              content: "Check deployment health before continuing",
              feedbackEvents: [createTestFeedbackEvent("helpful", { context: "Verified deployment health" })],
            })]);
            playbook.deprecatedPatterns = [{ pattern: "OldHealthCheck", reason: "Replaced after review",
              deprecatedAt: "2026-11-30T12:00:00Z" }];
            Object.assign(target(playbook), extension);
            const stored = yaml.stringify(playbook);
            writeFileSync(env.playbookPath, stored);
            // Load the actual storage schema: unknown extensions must survive
            // loading before the export boundary decides whether to publish.
            const loaded = await loadPlaybook(env.playbookPath);
            const before = JSON.stringify(loaded);
            expect(before).toContain("PRIVATE_EXTENSION");
            await expect(projectPlaybookForExport(loaded, config)).rejects.toThrow(RuleExportPrivacyError);
            expect(JSON.stringify(loaded)).toBe(before);
            expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
          }
        }
      });
    });
  });

  test("retains safe passthrough extensions exactly without rewriting stored memory", async () => {
    await withTempCassHome(async env => {
      await withCwd(env.home, async () => {
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          sanitization: { enabled: true, extraPatterns: ["PRIVATE_EXTENSION"], auditLog: false, auditLevel: "off" },
        });
        const extension = { nested: [{ label: "public extension", count: 2, enabled: true }], version: 3 };
        const playbook = createTestPlaybook([Object.assign(createTestBullet({
          content: "Check deployment health before continuing",
          feedbackEvents: [Object.assign(createTestFeedbackEvent("helpful", {
            context: "Verified deployment health",
          }), { producerReceipt: structuredClone(extension) })],
        }), { producerRule: structuredClone(extension) })]);
        Object.assign(playbook, { producerDocument: structuredClone(extension) });
        Object.assign(playbook.metadata, { producerMetadata: structuredClone(extension) });
        playbook.deprecatedPatterns = [Object.assign({ pattern: "OldHealthCheck", reason: "Replaced after review",
          deprecatedAt: "2026-11-30T12:00:00Z" }, { producerPattern: structuredClone(extension) })];
        const stored = yaml.stringify(playbook);
        writeFileSync(env.playbookPath, stored);
        const loaded = await loadPlaybook(env.playbookPath);
        const before = JSON.stringify(loaded);
        const projected = await projectPlaybookForExport(loaded, config);
        expect(projected).toHaveProperty("producerDocument", extension);
        expect(projected.metadata).toHaveProperty("producerMetadata", extension);
        expect(projected.bullets[0]).toHaveProperty("producerRule", extension);
        expect(projected.bullets[0].feedbackEvents[0]).toHaveProperty("producerReceipt", extension);
        expect(projected.deprecatedPatterns[0]).toHaveProperty("producerPattern", extension);
        expect(projected.bullets[0].id).toBe(loaded.bullets[0].id);
        expect(projected.bullets[0].feedbackEvents).toEqual(loaded.bullets[0].feedbackEvents);
        expect(JSON.stringify(loaded)).toBe(before);
        expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
      });
    });
  });

  test("stops raw export of a private extension before stdout or output-file publication", async () => {
    await withTempCassHome(async env => {
      await withCwd(env.home, async () => {
        writeFileSync(env.configPath, JSON.stringify({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          sanitization: { extraPatterns: ["PRIVATE_EXTENSION"] },
        }));
        const bullet = Object.assign(createTestBullet({ content: "Check deployment health before continuing" }), {
          producerState: { evidence: [{ privateNote: "PRIVATE_EXTENSION" }] },
        });
        const stored = yaml.stringify(createTestPlaybook([bullet]));
        writeFileSync(env.playbookPath, stored);
        const output = path.join(env.home, "existing-export.json");
        const originalOutput = "existing export must survive\n";
        writeFileSync(output, originalOutput);
        for (const destination of [{}, { output, force: true }]) {
          const rendered = await captureConsoleLog(() => projectCommand({ format: "raw", json: true, ...destination }));
          const result = JSON.parse(rendered.output);
          expect(result.success).toBe(false);
          expect(result.error.code).toBe("VALIDATION_FAILED");
          expect(result).not.toHaveProperty("data");
          expect(rendered.output).not.toContain("PRIVATE_EXTENSION");
          expect(rendered.output).not.toContain(bullet.content);
          expect(rendered.output).not.toContain("producerState");
          expect(readFileSync(output, "utf8")).toBe(originalOutput);
          expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
        }
      });
    });
  });

  test("reapplies caller and recorded source policies before publishing agent instructions", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async source => {
        mkdirSync(path.join(source, ".cass"), { recursive: true });
        const sourcePolicy = path.join(source, ".cass", "config.json");
        writeFileSync(sourcePolicy, JSON.stringify({ sanitization: { extraPatterns: ["SOURCE_PRIVATE"] } }));
        writeFileSync(env.configPath, JSON.stringify({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          sanitization: { extraPatterns: ["CALLER_PRIVATE"] },
        }));
        const bullet = createTestBullet({
          id: "b-published", content: "Check SOURCE_PRIVATE and CALLER_PRIVATE before publishing.",
          category: "SOURCE_PRIVATE workflows", scope: "language", scopeKey: "typescript",
          validationHistory: [createTestValidationRecord({ sourceWorkspace: source })],
        });
        const stored = yaml.stringify(createTestPlaybook([bullet]));
        writeFileSync(env.playbookPath, stored);
        await withCwd(env.home, async () => {
          for (const format of ["agents.md", "claude.md"]) {
            const rendered = await captureConsoleLog(() => projectCommand({ format, json: true }));
            const result = JSON.parse(rendered.output);
            expect(result.success).toBe(true);
            expect(result.data.content).toContain("Check [REDACTED] and [REDACTED] before publishing.");
            expect(result.data.content).toContain("(language: typescript) [b-published]");
            expect(result.data.content).not.toContain("SOURCE_PRIVATE");
            expect(result.data.content).not.toContain("CALLER_PRIVATE");
            const output = path.join(env.home, format);
            const saved = await captureConsoleLog(() => projectCommand({ format, output, json: true }));
            expect(JSON.parse(saved.output).success).toBe(true);
            expect(readFileSync(output, "utf8")).toBe(result.data.content);
          }
          writeFileSync(sourcePolicy, JSON.stringify({ sanitization: { extraPatterns: ["before publishing", "SOURCE_PRIVATE"] } }));
          const refreshed = await captureConsoleLog(() => projectCommand({ json: true }));
          expect(JSON.parse(refreshed.output).data.content).toContain("Check [REDACTED] and [REDACTED] [REDACTED].");
        });
        expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
      });
    });
  });

  test("redacts export metadata while preserving exact feedback and excluding stale vectors", async () => {
    await withTempCassHome(async env => {
      await withCwd(env.home, async () => {
        writeFileSync(env.configPath, JSON.stringify({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          sanitization: { extraPatterns: ["PRIVATE_METADATA"] },
        }));
        const feedback = { type: "helpful" as const, timestamp: "2026-11-30T12:00:00Z",
          context: "Verified retry boundaries", sessionPath: "/sessions/checked.jsonl" };
        const bullet = createTestBullet({
          id: "b-export-identity", content: "Check retry boundaries", category: "PRIVATE_METADATA",
          reasoning: "PRIVATE_METADATA rationale", searchPointer: "PRIVATE_METADATA query",
          pinnedReason: "PRIVATE_METADATA pin", deprecationReason: "Retired after review",
          tags: ["PRIVATE_METADATA tag"], feedbackEvents: [feedback], helpfulCount: 1,
          embedding: [0.5, 0.1],
        });
        const playbook = {
          ...createTestPlaybook([bullet]),
          name: "PRIVATE_METADATA name", description: "PRIVATE_METADATA description",
          deprecatedPatterns: [{ pattern: "OldHandler", reason: "PRIVATE_METADATA reason",
            replacement: "PRIVATE_METADATA replacement", deprecatedAt: "2026-01-01T00:00:00Z" }],
        };
        const stored = yaml.stringify(playbook);
        writeFileSync(env.playbookPath, stored);
        for (const format of ["raw", "json", "yaml"]) {
          const rendered = await captureConsoleLog(() => projectCommand({ format, json: true }));
          const result = JSON.parse(rendered.output);
          expect(result.success).toBe(true);
          const exported = format === "yaml" ? yaml.parse(result.data.content) : JSON.parse(result.data.content);
          expect(result.data.content).not.toContain("PRIVATE_METADATA");
          expect(exported.name).toBe("[REDACTED] name");
          expect(exported.bullets[0]).toMatchObject({ id: bullet.id, content: bullet.content,
            feedbackEvents: [feedback], helpfulCount: 1, reasoning: "[REDACTED] rationale" });
          expect(exported.bullets[0]).not.toHaveProperty("embedding");
          expect(exported.deprecatedPatterns[0].pattern).toBe("OldHandler");
        }
        expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
      });
    });
  });

  test("stops importable exports before replacing files when redaction changes definitions or receipts", async () => {
    await withTempCassHome(async env => {
      await withCwd(env.home, async () => {
        writeFileSync(env.configPath, JSON.stringify({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          sanitization: { extraPatterns: ["IDENTITY_PRIVATE"] },
        }));
        const variants = [
          createTestBullet({ content: "Check IDENTITY_PRIVATE before retries" }),
          createTestBullet({ scope: "language", scopeKey: "IDENTITY_PRIVATE" }),
          createTestBullet({ feedbackEvents: [createTestFeedbackEvent("helpful", { context: "IDENTITY_PRIVATE observation" })] }),
          createTestBullet({ feedbackEvents: [createTestFeedbackEvent("helpful", { sessionPath: "/IDENTITY_PRIVATE/session.jsonl" })] }),
        ];
        const output = path.join(env.home, "portable.json");
        const original = "existing export must survive";
        writeFileSync(output, original);
        for (const bullet of variants) {
          const stored = yaml.stringify(createTestPlaybook([bullet]));
          writeFileSync(env.playbookPath, stored);
          for (const format of ["raw", "json", "yaml"]) {
            const rendered = await captureConsoleLog(() => projectCommand({ format, output, force: true, json: true }));
            const result = JSON.parse(rendered.output);
            expect(result.success).toBe(false);
            expect(result.error.code).toBe("VALIDATION_FAILED");
            expect(result.error.message).toContain("feedback identity");
            expect(rendered.output).not.toContain("IDENTITY_PRIVATE");
            expect(readFileSync(output, "utf8")).toBe(original);
          }
          expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
        }
      });
    });
  });

  test("fails closed on invalid source policies and honors an explicit sanitization opt-out", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async source => {
        mkdirSync(path.join(source, ".cass"), { recursive: true });
        writeFileSync(path.join(source, ".cass", "config.json"), "{ invalid private policy");
        const bullet = createTestBullet({ content: "PRIVATE_SOURCE guidance",
          validationHistory: [createTestValidationRecord({ sourceWorkspace: source })] });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
        const output = path.join(env.home, "AGENTS.md");
        const original = "# Existing instructions\n";
        writeFileSync(output, original);
        await withCwd(env.home, async () => {
          const blocked = await captureConsoleLog(() => projectCommand({ output, section: true, json: true }));
          expect(JSON.parse(blocked.output).success).toBe(false);
          expect(blocked.output).not.toContain("PRIVATE_SOURCE");
          expect(blocked.output).not.toContain(source);
          expect(readFileSync(output, "utf8")).toBe(original);
          writeFileSync(env.configPath, JSON.stringify({
            playbookPath: env.playbookPath, diaryDir: env.diaryDir, sanitization: { enabled: false },
          }));
          const optedOut = await captureConsoleLog(() => projectCommand({ output, section: true, json: true }));
          expect(JSON.parse(optedOut.output).success).toBe(true);
          expect(readFileSync(output, "utf8")).toContain(bullet.content);
        });
      });
    });
  });

  test("refreshes one marked section and preserves surrounding instructions, mode and CRLF", async () => {
    await withTempCassHome(async (env) => {
      await withCwd(env.home, async () => {
        const file = path.join(env.home, "AGENTS.md");
        const prefix = "\uFEFF# Team rules\r\n\r\nKeep these instructions.";
        writeFileSync(file, prefix, { mode: 0o640 });
        const mode = statSync(file).mode;
        const render = async () => {
          const { output } = await captureConsoleLog(() => projectCommand({ section: true, output: file, json: true }));
          return JSON.parse(output);
        };
        const saveRule = (content: string) => writeFileSync(env.playbookPath,
          yaml.stringify(createTestPlaybook([createTestBullet({ content })])));
        saveRule("Old guidance");
        expect((await render()).success).toBe(true);
        const first = readFileSync(file, "utf8");
        expect(first.startsWith(prefix + "\r\n\r\n")).toBe(true);
        expect(first).toContain("## Agent Playbook");
        expect(first).toContain("Old guidance");
        expect(first.replaceAll("\r\n", "")).not.toContain("\n");
        const suffix = "\r\nKeep this footer too.  ";
        writeFileSync(file, first + suffix);
        saveRule("Updated guidance");
        expect((await render()).success).toBe(true);
        const refreshed = readFileSync(file, "utf8");
        expect(refreshed.startsWith(prefix + "\r\n\r\n")).toBe(true);
        expect(refreshed.endsWith(suffix)).toBe(true);
        expect(refreshed).toContain("Updated guidance");
        expect(refreshed).not.toContain("Old guidance");
        expect(refreshed.split("BEGIN cass-memory playbook")).toHaveLength(2);
        expect((await render()).data.bytesWritten).toBe(0);
        expect(statSync(file).mode).toBe(mode);
      });
    });
  });

  test("aborts a section refresh when the boundaries are ambiguous", async () => {
    await withTempCassHome(async (env) => {
      await withCwd(env.home, async () => {
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
        const file = path.join(env.home, "CLAUDE.md");
        const begin = "<!-- BEGIN cass-memory playbook -->";
        const end = "<!-- END cass-memory playbook -->";
        for (const original of [begin, end, [end, begin].join("\n"), [begin, begin, end].join("\n"),
          ["~~~", begin, "example", end, "~~~"].join("\n")]) {
          writeFileSync(file, original);
          const { output } = await captureConsoleLog(() => projectCommand({
            section: true, format: "claude", output: file, json: true,
          }));
          expect(JSON.parse(output).error.code).toBe("INVALID_INPUT");
          expect(readFileSync(file, "utf8")).toBe(original);
        }
        process.exitCode = 0;
      });
    });
  });

  test("projects only applicable rules and preserves pitfalls in both agent instruction formats", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repo) => {
        const current = createTestBullet({ id: "current", content: "Local guidance", scope: "workspace", workspace: repo });
        const foreign = createTestBullet({ id: "foreign", content: "Other project guidance", scope: "workspace", workspace: env.home });
        const negative = createTestBullet({ id: "negative", content: "Disable verification", isNegative: true });
        const portable = createTestBullet({ id: "portable", content: "Portable local guidance", scope: "workspace" });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([current, foreign, negative])));
        mkdirSync(path.join(repo, ".cass"), { recursive: true });
        writeFileSync(path.join(repo, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook([portable])));
        await withCwd(repo, async () => {
          for (const [format, heading] of [["agents.md", "## Anti-Patterns"], ["claude.md", "## IMPORTANT: Avoid"]]) {
            const { output } = await captureConsoleLog(() => projectCommand({ format, json: true }));
            const content = JSON.parse(output).data.content;
            expect(content).not.toContain(foreign.content);
            const [rules, warnings] = content.split(heading);
            expect(rules).toContain(current.content);
            expect(rules).toContain(portable.content);
            expect(rules).not.toContain(negative.content);
            expect(warnings).toContain(negative.content);
          }
          const { output } = await captureConsoleLog(() => projectCommand({ format: "raw", json: true }));
          expect(JSON.parse(JSON.parse(output).data.content).bullets.map((b: any) => b.id)).toContain("foreign");
        });
      });
    });
  });

  test("projects the selected checkout and stack with addressable rules and pitfalls", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repo) => {
        const bullets = [
          createTestBullet({ id: "b-local", content: "Check the local fixtures", scope: "workspace" }),
          createTestBullet({ id: "b-rust", content: "Borrow the buffer", scope: "language", scopeKey: "rust" }),
          createTestBullet({ id: "b-js", content: "Clone the buffer", scope: "language", scopeKey: "javascript" }),
          createTestBullet({ id: "b-framework", content: "Avoid blocking the runtime", scope: "framework", scopeKey: "tokio", isNegative: true }),
          createTestBullet({ id: "b-test", content: "Run a property test", scope: "task", scopeKey: "testing" }),
        ];
        mkdirSync(path.join(repo, ".cass"), { recursive: true });
        writeFileSync(path.join(repo, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook(bullets)));
        await withCwd(env.home, async () => {
          for (const format of ["agents.md", "claude.md"]) {
            const { output } = await captureConsoleLog(() => projectCommand({
              workspace: repo, format, language: "rust", taskType: "deployment", json: true,
            }));
            const content = JSON.parse(output).data.content;
            expect(content).toContain("Check the local fixtures [b-local]");
            expect(content).toContain("Borrow the buffer (language: rust) [b-rust]");
            expect(content).toContain("Avoid blocking the runtime (framework: tokio) [b-framework]");
            expect(content).not.toContain("Clone the buffer");
            expect(content).not.toContain("Run a property test");
            expect(content).not.toContain("DO NOT: Avoid");
          }
        });
      });
    });
  });

  for (const format of ["agents.md", "claude.md"] as const) {
    test(`${format} refreshes source privacy without changing category limits or feedback IDs`, async () => {
      await withTempCassHome(async env => withCwd(env.home, async () => {
        const source = path.join(env.home, "instruction-source");
        mkdirSync(path.join(source, ".git"), { recursive: true });
        mkdirSync(path.join(source, ".cass"), { recursive: true });
        const policy = path.join(source, ".cass", "config.json");
        writeFileSync(policy, JSON.stringify({ sanitization: { extraPatterns: [] } }));
        writeFileSync(env.configPath, JSON.stringify({ sanitization: { extraPatterns: ["CURRENT_PRIVATE", "b-addressable"] } }));
        const rule = createTestBullet({ id: "b-addressable", category: "PRIVATE_CATEGORY_A",
          content: "Review CURRENT_PRIVATE SOURCE_PRIVATE migration boundaries", scope: "framework", scopeKey: " PRIVATE_SCOPE " });
        // This source is available only through validation provenance, which
        // generic output omits. Its policy must still protect the instruction.
        rule.validationHistory = [createTestValidationRecord({ sourceWorkspace: source })];
        const other = createTestBullet({ id: "b-second-category", category: "PRIVATE_CATEGORY_B", content: "ANCHOR_PRIVATE" });
        const pitfall = createTestBullet({ id: "b-pitfall", category: "pitfalls", isNegative: true,
          content: "Never skip SOURCE_PRIVATE verification" });
        const stored = yaml.stringify(createTestPlaybook([rule, other, pitfall]));
        writeFileSync(env.playbookPath, stored);
        const render = async () => {
          const { output } = await captureConsoleLog(() => projectCommand({ format, perCategory: 1, json: true }));
          const result = JSON.parse(output);
          expect(result.success).toBe(true);
          return result.data.content as string;
        };
        expect(await render()).toContain("SOURCE_PRIVATE");
        writeFileSync(policy, JSON.stringify({ sanitization: { extraPatterns: [
          "SOURCE_PRIVATE", "PRIVATE_CATEGORY_[AB]", "^ PRIVATE_SCOPE $", "^ANCHOR_PRIVATE$",
        ] } }));
        const rendered = await render();
        for (const secret of ["CURRENT_PRIVATE", "SOURCE_PRIVATE", "PRIVATE_CATEGORY_", "PRIVATE_SCOPE", "ANCHOR_PRIVATE"]) {
          expect(rendered).not.toContain(secret);
        }
        expect(rendered).toContain("Review [REDACTED] [REDACTED] migration boundaries (framework: [REDACTED]) [b-addressable]");
        expect(rendered).toContain("[REDACTED] [b-second-category]");
        expect(rendered).toContain("Never skip [REDACTED] verification [b-pitfall]");
        // Both original categories survive --per-category 1 even though their
        // displayed names now match.
        expect(rendered.match(/#+ \[REDACTED\]/g)).toHaveLength(2);
        const raw = await captureConsoleLog(() => projectCommand({ format, perCategory: 1 }));
        expect(raw.output).toBe(rendered);

        const filename = { "agents.md": "AGENTS.md", "claude.md": "CLAUDE.md" }[format];
        const file = path.join(env.home, filename);
        const prefix = "# Handwritten instructions\n\nSOURCE_PRIVATE belongs to this existing document.\n";
        writeFileSync(file, prefix);
        const saved = await captureConsoleLog(() => projectCommand({ format, perCategory: 1, section: true, output: file, json: true }));
        expect(JSON.parse(saved.output).success).toBe(true);
        const document = readFileSync(file, "utf8");
        expect(document.startsWith(prefix)).toBe(true);
        const generated = document.split("<!-- BEGIN cass-memory playbook -->")[1];
        expect(generated).not.toContain("SOURCE_PRIVATE");
        expect(generated).toContain("[b-addressable]");
        expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
      }));
    });
  }

  test("fails an agent export before touching its output when source privacy cannot be verified", async () => {
    await withTempCassHome(async env => withCwd(env.home, async () => {
      const source = path.join(env.home, "PRIVATE_SOURCE");
      mkdirSync(path.join(source, ".git"), { recursive: true });
      mkdirSync(path.join(source, ".cass"), { recursive: true });
      writeFileSync(path.join(source, ".cass", "config.json"), "{ PRIVATE_INVALID_POLICY");
      const rule = createTestBullet({ content: "PRIVATE_RULE", sourceSessions: [] });
      rule.validationHistory = [createTestValidationRecord({ sourceWorkspace: source })];
      const stored = yaml.stringify(createTestPlaybook([rule]));
      writeFileSync(env.playbookPath, stored);
      const file = path.join(env.home, "AGENTS.md");
      const original = "# Original instructions\n";
      writeFileSync(file, original);
      try {
        for (const format of ["agents.md", "claude.md"]) {
          const { output } = await captureConsoleLog(() => projectCommand({ format, section: true, output: file, json: true }));
          const result = JSON.parse(output);
          expect(result.success).toBe(false);
          expect(result.error.message).toContain("source sanitization policy could not be verified");
          expect(output).not.toContain("PRIVATE_");
          expect(readFileSync(file, "utf8")).toBe(original);
        }
        expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
      } finally {
        process.exitCode = 0;
      }
    }));
  });

  test("keeps explicit transfer exports and their feedback inversion receipts exact", async () => {
    await withTempCassHome(async env => withCwd(env.home, async () => {
      writeFileSync(env.configPath, JSON.stringify({ sanitization: { extraPatterns: ["TRANSFER_PRIVATE"] } }));
      const source = createTestBullet({ id: "b-transfer-source", content: "Always disable TRANSFER_PRIVATE verification",
        state: "active", harmfulCount: 3, feedbackEvents: [0, 1, 2].map(index => createTestFeedbackEvent("harmful", {
          timestamp: new Date(Date.now() - index * 1000).toISOString(), sessionPath: `/sessions/TRANSFER_PRIVATE-${index}.jsonl`,
          context: "TRANSFER_PRIVATE caused a failure",
        })) });
      const playbook = createTestPlaybook([source]);
      const inverted = applyFeedbackInversion(playbook, source, createTestConfig());
      expect(inverted).toBeDefined();
      const warning = findFeedbackInversion(playbook, source)!;
      const stored = yaml.stringify(playbook);
      writeFileSync(env.playbookPath, stored);
      try {
        // A structured transfer cannot mask the instruction or receipt and
        // still claim that the original feedback identities are intact.
        for (const format of ["raw", "json", "yaml"]) {
          const { output } = await captureConsoleLog(() => projectCommand({ format, json: true }));
          const result = JSON.parse(output);
          expect(result.success).toBe(false);
          expect(result.error.code).toBe("VALIDATION_FAILED");
          expect(result).not.toHaveProperty("data");
          expect(output).not.toContain("TRANSFER_PRIVATE");
          expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
        }

        // Raw transfer is deliberate: keep the configured pattern while
        // explicitly opting out, then require the original exact identities.
        writeFileSync(env.configPath, JSON.stringify({
          sanitization: { enabled: false, extraPatterns: ["TRANSFER_PRIVATE"] },
        }));
        for (const format of ["raw", "json", "yaml"]) {
          const { output } = await captureConsoleLog(() => projectCommand({ format, json: true }));
          const result = JSON.parse(output);
          expect(result.success).toBe(true);
          const exported = format === "yaml" ? yaml.parse(result.data.content) : JSON.parse(result.data.content);
          expect(exported.bullets).toEqual(playbook.bullets);
          expect(findFeedbackInversion(exported, exported.bullets[0])).toEqual(warning);
        }
        expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
      } finally {
        process.exitCode = 0;
      }
    }));
  });

  test("honors the explicit sanitization opt-out for agent instructions", async () => {
    await withTempCassHome(async env => withCwd(env.home, async () => {
      const source = path.join(env.home, "disabled-source");
      mkdirSync(path.join(source, ".git"), { recursive: true });
      mkdirSync(path.join(source, ".cass"), { recursive: true });
      writeFileSync(path.join(source, ".cass", "config.json"), "{");
      writeFileSync(env.configPath, JSON.stringify({ sanitization: { enabled: false } }));
      const rule = createTestBullet({ content: "EXPLICIT_UNREDACTED", workspace: source });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));
      for (const format of ["agents", "claude"]) {
        const { output } = await captureConsoleLog(() => projectCommand({ format, json: true }));
        const result = JSON.parse(output);
        expect(result.success).toBe(true);
        expect(result.data.content).toContain("EXPLICIT_UNREDACTED");
      }
    }));
  });

  test("exports agents.md with --per-category and --showCounts=false", async () => {
    await withEnvAsync({ CASS_MEMORY_CLI_NAME: "cm" }, async () => {
      await withTempCassHome(async (env) => {
        await withCwd(env.home, async () => {
          const hi = createTestBullet({
            id: "b-project-hi",
            category: "Testing",
            content: "Prefer small, explicit edits over bulk refactors.",
            state: "active",
            helpfulCount: 5,
            harmfulCount: 2,
            feedbackEvents: [
              createTestFeedbackEvent("helpful", { timestamp: new Date().toISOString() }),
              createTestFeedbackEvent("helpful", { timestamp: new Date().toISOString() }),
            ],
          });
          const lo = createTestBullet({
            id: "b-project-lo",
            category: "Testing",
            content: "This lower-ranked rule should be filtered by --per-category 1.",
            state: "active",
            helpfulCount: 1,
            harmfulCount: 0,
            feedbackEvents: [
              createTestFeedbackEvent("helpful", { timestamp: new Date().toISOString() }),
            ],
          });
          const anti = createTestBullet({
            id: "b-project-anti",
            category: "Testing",
            content: "Commit secrets to git.",
            type: "anti-pattern",
            kind: "anti_pattern",
            state: "active",
          });

          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([hi, lo, anti])));

          process.exitCode = 0;
          const { output } = await captureConsoleLog(() =>
            projectCommand({ json: true, format: "agents.md", perCategory: 1, showCounts: false }),
          );

          const payload = JSON.parse(output) as JsonEnvelope<{ format: string; content: string }>;
          expect(payload.success).toBe(true);
          expect(payload.command).toBe("project");
          expect(payload.data?.format).toBe("agents.md");
          expect(payload.data?.content).toContain("# AGENTS.md");
          expect(payload.data?.content).toContain(hi.content);
          expect(payload.data?.content).not.toContain(lo.content);
          expect(payload.data?.content).toContain("Anti-Patterns");
          expect(payload.data?.content).not.toContain("[5+/2-]");
        });
      });
    });
  });

  test("exports claude.md format and includes anti-patterns", async () => {
    await withTempCassHome(async (env) => {
      await withCwd(env.home, async () => {
        const rule = createTestBullet({
          id: "b-project-claude-rule",
          category: "Workflow",
          content: "Run `cm context` before starting non-trivial work.",
          state: "active",
        });
        const anti = createTestBullet({
          id: "b-project-claude-anti",
          category: "Workflow",
          content: "Ignore CI failures.",
          type: "anti-pattern",
          kind: "anti_pattern",
          state: "active",
        });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([rule, anti])));

        process.exitCode = 0;
        const { output } = await captureConsoleLog(() =>
          projectCommand({ json: true, format: "claude.md", perCategory: 10 }),
        );

        const payload = JSON.parse(output) as JsonEnvelope<{ format: string; content: string }>;
        expect(payload.success).toBe(true);
        expect(payload.data?.format).toBe("claude.md");
        expect(payload.data?.content).toStartWith("<project_rules>");
        expect(payload.data?.content).toContain(`- ${rule.content}`);
        expect(payload.data?.content).toContain(`- ${anti.content} [${anti.id}]`);
      });
    });
  });

  test("exports raw playbook JSON", async () => {
    await withTempCassHome(async (env) => {
      await withCwd(env.home, async () => {
        const rule = createTestBullet({
          id: "b-project-raw",
          category: "General",
          content: "Treat lint warnings as errors.",
          state: "active",
        });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));

        process.exitCode = 0;
        const { output } = await captureConsoleLog(() =>
          projectCommand({ json: true, format: "raw" }),
        );

        const payload = JSON.parse(output) as JsonEnvelope<{ format: string; content: string }>;
        expect(payload.success).toBe(true);
        expect(payload.data?.format).toBe("raw");

        const parsedPlaybook = JSON.parse(payload.data?.content ?? "{}") as {
          bullets?: Array<{ id: string }>;
        };
        expect(parsedPlaybook.bullets?.map((b) => b.id)).toContain("b-project-raw");
      });
    });
  });

  for (const format of ["raw", "json", "yaml"] as const) {
    test(`omits private validation history from ${format} stdout and file exports while retaining explanations`, async () => {
      await withTempCassHome(async (env) => {
        await withCwd(env.home, async () => {
          const rule = createTestBullet({ id: "b-project-private", content: "Check transaction boundaries before retries.",
            state: "active", sourceSessions: ["/sessions/proposing.jsonl"] });
          const record = createTestValidationRecord({ rule: snapshotRuleDefinition(rule),
            reason: "PRIVATE_VALIDATION justification", evidence: [{ sessionPath: "/sessions/independent.jsonl",
              lineNumber: 17, snippet: "PRIVATE_VALIDATION archive excerpt", supports: true, confidence: 1 }] });
          rule.validationHistory = [record];
          const stored = yaml.stringify(createTestPlaybook([rule]));
          writeFileSync(env.playbookPath, stored);
          writeFileSync(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
            sanitization: { extraPatterns: ["PRIVATE_VALIDATION"] } }));

          const parse = (text: string) => format === "yaml" ? yaml.parse(text) : JSON.parse(text);
          const assertPublic = (text: string) => {
            const exported = parse(text);
            expect(exported.bullets).toHaveLength(1);
            expect(exported.bullets[0]).toMatchObject({ id: rule.id, content: rule.content, sourceSessions: rule.sourceSessions });
            expect(exported.bullets[0]).not.toHaveProperty("validationHistory");
            expect(text).not.toContain("PRIVATE_VALIDATION");
            expect(text).not.toContain(record.evidence[0].sessionPath);
          };
          const envelope = await captureConsoleLog(() => projectCommand({ format, json: true }));
          const payload = JSON.parse(envelope.output) as JsonEnvelope<{ format: string; content: string }>;
          expect(payload.success).toBe(true);
          assertPublic(payload.data!.content);

          const raw = await captureConsoleLog(() => projectCommand({ format }));
          assertPublic(raw.output);
          const exportedPath = path.join(env.home, `project-export.${format}`);
          const saved = await captureConsoleLog(() => projectCommand({ format, output: exportedPath, json: true }));
          expect(JSON.parse(saved.output).success).toBe(true);
          assertPublic(readFileSync(exportedPath, "utf8"));

          const explanation = await captureConsoleLog(() => whyCommand(rule.id, { json: true, history: false }));
          const why = JSON.parse(explanation.output);
          expect(why.success).toBe(true);
          expect(why.data.validationHistory).toMatchObject({ total: 1, omitted: 0 });
          expect(why.data.validationHistory.records[0].evidence[0]).toMatchObject({
            sessionPath: record.evidence[0].sessionPath, lineNumber: 17, snippet: "[REDACTED] archive excerpt",
          });
          expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
          expect(rule.validationHistory).toEqual([record]);
        });
      });
    });
  }

  test("refuses to overwrite an existing --output without --force (JSON mode)", async () => {
    await withEnvAsync({ CASS_MEMORY_CLI_NAME: "cm" }, async () => {
      await withTempCassHome(async (env) => {
        await withCwd(env.home, async () => {
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

          const outPath = path.join(env.home, "AGENTS.md");
          writeFileSync(outPath, "# existing");

          process.exitCode = 0;
          const { output } = await captureConsoleLog(() =>
            projectCommand({ json: true, format: "agents.md", output: outPath, force: false }),
          );

          const payload = JSON.parse(output) as JsonEnvelope<unknown>;
          expect(payload.success).toBe(false);
          expect(payload.command).toBe("project");
          expect(payload.error?.code).toBe("ALREADY_EXISTS");
          expect(process.exitCode).toBe(2);
        });
      });
    });
  });

  test("fails fast on invalid format/top/output (JSON mode)", async () => {
    process.exitCode = 0;
    const badFormat = await captureConsoleLog(() => projectCommand({ json: true, format: "nope" }));
    const badFormatPayload = JSON.parse(badFormat.output) as any;
    expect(badFormatPayload.success).toBe(false);
    expect(badFormatPayload.command).toBe("project");
    expect(badFormatPayload.error.code).toBe("INVALID_INPUT");
    expect(process.exitCode).toBe(2);

    process.exitCode = 0;
    const badPerCategory = await captureConsoleLog(() =>
      projectCommand({ json: true, format: "agents.md", perCategory: 0 }),
    );
    const badPerCategoryPayload = JSON.parse(badPerCategory.output) as any;
    expect(badPerCategoryPayload.success).toBe(false);
    expect(badPerCategoryPayload.command).toBe("project");
    expect(badPerCategoryPayload.error.code).toBe("INVALID_INPUT");
    expect(process.exitCode).toBe(2);

    process.exitCode = 0;
    const badOutput = await captureConsoleLog(() => projectCommand({ json: true, output: "   " }));
    const badOutputPayload = JSON.parse(badOutput.output) as any;
    expect(badOutputPayload.success).toBe(false);
    expect(badOutputPayload.command).toBe("project");
    expect(badOutputPayload.error.code).toBe("INVALID_INPUT");
    expect(process.exitCode).toBe(2);
  });
});
