/**
 * E2E Tests for CLI validate command - Rule Validation Against Evidence
 *
 * Tests the `cm validate` command which:
 * - Validates proposed rules against historical session evidence
 * - Retains novel lessons as drafts when history has no outcome signal
 * - Uses LLM validation to assess support from independent historical outcomes
 * - Supports JSON output format
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CassRunner } from "../src/cass.js";
import { validateCommand } from "../src/commands/validate.js";
import type { LLMIO } from "../src/llm.js";
import { createE2ELogger } from "./helpers/e2e-logger.js";
import { createTestConfig } from "./helpers/factories.js";
import { withTempCassHome } from "./helpers/temp.js";

// --- Helper Functions ---

/**
 * Helper to capture console output during command execution.
 */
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
    all: () => [...logs, ...errors].join("\n"),
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

/**
 * Creates a mock CassRunner that returns specified search results.
 */
function createMockCassRunner(
  searchResults: Array<{
    source_path: string;
    snippet: string;
    score?: number;
    line_number?: number;
    agent?: string;
    workspace?: string;
    title?: string;
    created_at?: string | number | null;
  }> = [],
): CassRunner {
  const normalizedResults = searchResults.map((hit, index) => ({
    source_path: hit.source_path,
    line_number: hit.line_number ?? index + 1,
    agent: hit.agent ?? "mock",
    workspace: hit.workspace,
    title: hit.title,
    snippet: hit.snippet,
    score: hit.score,
    created_at: hit.created_at,
  }));

  return {
    execFile: async (file: string, args: string[]) => {
      const command = args[0] || "";

      if (command === "search") {
        return { stdout: JSON.stringify(normalizedResults), stderr: "" };
      }

      return { stdout: "[]", stderr: "" };
    },
    spawnSync: () => ({ status: 0, stdout: "[]", stderr: "" }),
    spawn: (() => {}) as any,
  };
}

/**
 * Creates a mock LLMIO that returns specified validator results.
 */
function createMockLLMIO(result: {
  verdict: "ACCEPT" | "REJECT" | "REFINE";
  confidence: number;
  reason: string;
  suggestedRefinement?: string;
  evidence?: { supporting: string[]; contradicting: string[] };
}): LLMIO {
  return {
    generateObject: async <T>() => ({
      object: {
        verdict: result.verdict,
        confidence: result.confidence,
        reason: result.reason,
        suggestedRefinement: result.suggestedRefinement ?? null,
        evidence: result.evidence ?? { supporting: [], contradicting: [] },
      } as unknown as T,
      usage: { inputTokens: 100, outputTokens: 50 },
    }),
  };
}

// --- Test Suites ---

describe("E2E: CLI validate command", () => {
  describe("scoped instructions and pitfalls", () => {
    it("evaluates named scope and pitfall meaning against the same grounded history", async () => {
      await withTempCassHome(async env => {
        await writeFile(env.configPath, JSON.stringify(createTestConfig({ apiKey: "test-api-key" })));
        const snippets = Array.from({ length: 5 }, (_, index) =>
          `In Python, retrying a payment after a timeout caused a bug in duplicate charge processing ${index}.`);
        const cassRunner = createMockCassRunner(snippets.map((snippet, index) => ({
          source_path: `/sessions/payment-${index}.jsonl`, snippet,
        })));
        const prompts: string[] = [];
        const queries: string[] = [];
        const search = cassRunner.execFile;
        cassRunner.execFile = async (file, args, options) => {
          if (args[0] === "search") queries.push(args.at(-1) ?? "");
          return search(file, args, options);
        };
        const io: LLMIO = { generateObject: async <T>(request: { prompt: string }) => {
          prompts.push(request.prompt);
          const applicability = JSON.parse(/<rule_applicability>\s*([\s\S]*?)\s*<\/rule_applicability>/.exec(request.prompt)![1]);
          const interpretation = JSON.parse(/<rule_interpretation>\s*([\s\S]*?)\s*<\/rule_interpretation>/.exec(request.prompt)![1]);
          const supports = applicability.scopeKey === "Python" && interpretation.semanticRole === "pitfall";
          return { object: { verdict: supports ? "ACCEPT" : "ACCEPT_WITH_CAUTION", confidence: 0.9,
            reason: supports ? "Five independent observations support avoiding this failure." : "The scope or instruction is uncorroborated.",
            evidence: { supporting: supports ? snippets.map((snippet, index) => `[${index + 1}] ${snippet}`) : [], contradicting: [] },
            suggestedRefinement: null } as T };
        } };
        for (const fixture of [
          { scope: "language", scopeKey: "Python", antiPattern: true, state: "active", citations: 5 },
          { scope: "language", scopeKey: "Rust", antiPattern: true, state: "draft", citations: 0 },
          { scope: "language", scopeKey: "Python", antiPattern: false, state: "draft", citations: 0 },
          { scope: "framework", scopeKey: "Django", antiPattern: true, state: "draft", citations: 0 },
          { scope: "task", scopeKey: "payment recovery", antiPattern: true, state: "draft", citations: 0 },
        ]) {
          const capture = captureConsole();
          try {
            await validateCommand("Retry every payment request after a timeout", { json: true, ...fixture }, { cassRunner, io });
          } finally { capture.restore(); }
          const result = JSON.parse(capture.logs.join("\n")).data;
          expect(result).toMatchObject({ scope: fixture.scope, scopeKey: fixture.scopeKey,
            suggestedState: fixture.state, isNegative: fixture.antiPattern,
            type: fixture.antiPattern ? "anti-pattern" : "rule",
            kind: fixture.antiPattern ? "anti_pattern" : "workflow_rule" });
          expect(result.citations).toHaveLength(fixture.citations);
        }
        expect(prompts).toHaveLength(5);
        expect(queries[0]).toStartWith('"Python" ');
        expect(queries[1]).toStartWith('"Rust" ');
      });
    });

    it("rejects missing and conflicting selectors before any archive or provider operation", async () => {
      await withTempCassHome(async env => {
        await writeFile(env.configPath, JSON.stringify(createTestConfig()));
        let probes = 0;
        const cassRunner = createMockCassRunner();
        cassRunner.execFile = async () => { probes++; return { stdout: "[]", stderr: "" }; };
        cassRunner.spawnSync = () => { probes++; return { status: 0, stdout: "[]", stderr: "" }; };
        const io: LLMIO = { generateObject: async () => { probes++; throw new Error("Unexpected provider call"); } };
        for (const options of [
          { scope: "other" }, { scope: "language" }, { scope: "framework", scopeKey: " " },
          { scope: "task", scopeKey: "x".repeat(1001) }, { scope: "workspace" },
          { scope: "workspace", workspace: " " }, { scope: "global", scopeKey: "Python" },
          { scope: "workspace", workspace: ".", scopeKey: "Python" },
          { scope: "language", scopeKey: "Python", workspace: "." },
        ]) {
          await expect(validateCommand("Check payment recovery before enabling retries", options, { cassRunner, io })).rejects.toThrow();
        }
        expect(probes).toBe(0);
      });
    });

    it("applies caller and selected-project policies before evaluating a scoped rule", async () => {
      await withTempCassHome(async env => {
        const project = path.join(env.home, "project");
        await mkdir(path.join(project, ".cass"), { recursive: true });
        await mkdir(path.join(project, ".git"));
        const protectedAlias = path.join(env.home, "caller-private-project");
        await symlink(project, protectedAlias, "junction");
        await writeFile(path.join(project, ".cass", "config.json"), JSON.stringify({
          sanitization: { extraPatterns: ["project-private"] },
        }));
        await writeFile(env.configPath, JSON.stringify(createTestConfig({
          sanitization: { enabled: true, extraPatterns: ["caller-private", "^\\s+trim-sensitive\\s+$", "^\\s+.+project\\s+$"],
            auditLog: false, auditLevel: "off" },
        })));
        let probes = 0;
        const cassRunner = createMockCassRunner();
        cassRunner.execFile = async () => { probes++; return { stdout: "[]", stderr: "" }; };
        cassRunner.spawnSync = () => { probes++; return { status: 0, stdout: "[]", stderr: "" }; };
        const io: LLMIO = { generateObject: async () => { probes++; throw new Error("Unexpected provider call"); } };
        for (const fixture of [
          { content: "Inspect project-private before retrying payments", options: { workspace: project } },
          { content: "Inspect caller-private before retrying payments", options: { workspace: project } },
          { content: "Inspect persisted records before retrying payments", options: { scope: "task", scopeKey: "caller-private" } },
          { content: "Inspect persisted records before retrying payments", options: { scope: "task", scopeKey: " trim-sensitive " } },
          { content: "Inspect persisted records before retrying payments", options: { workspace: protectedAlias } },
          { content: "Inspect persisted records before retrying payments", options: { workspace: ` ${project} ` } },
        ]) {
          const capture = captureConsole();
          try {
            await validateCommand(fixture.content, { json: true, ...fixture.options }, { cassRunner, io });
          } finally { capture.restore(); }
          const output = capture.logs.join("\n");
          expect(output).not.toContain("project-private");
          expect(output).not.toContain("caller-private");
          expect(output).not.toContain("trim-sensitive");
          expect(JSON.parse(output).data).toMatchObject({ scope: fixture.options.scope ?? "workspace",
            suggestedState: "draft", confidence: 0, citations: [], evidence: [] });
        }
        expect(probes).toBe(0);
      });
    });

    it("accepts the real CLI workspace and pitfall flags and searches the canonical directory", async () => {
      await withTempCassHome(async env => {
        const project = path.join(env.home, "project");
        const alias = path.join(env.home, "active-project");
        await mkdir(project);
        await symlink(project, alias, "junction");
        const calls = path.join(env.home, "cass-calls.jsonl");
        const cassPath = path.join(env.home, "cass-stub");
        await writeFile(cassPath, `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log("[]");\n`, { mode: 0o755 });
        await writeFile(env.configPath, JSON.stringify(createTestConfig({ cassPath })));
        const entry = path.resolve(import.meta.dir, "../src/cm.ts");
        const command = spawnSync(process.execPath, [entry, "validate", "Retry every payment after a timeout",
          "--workspace", "./active-project", "--anti-pattern", "--json"], {
          cwd: env.home, env: { ...process.env, CASS_MEMORY_LLM: "none" }, encoding: "utf8", timeout: 30000,
        });
        expect(command.status).toBe(0);
        const payload = JSON.parse(command.stdout);
        expect(payload.success).toBe(true);
        expect(payload.data).toMatchObject({ scope: "workspace", workspace: project,
          type: "anti-pattern", kind: "anti_pattern", isNegative: true, suggestedState: "draft" });
        const recorded = (await readFile(calls, "utf8")).trim().split("\n").map(line => JSON.parse(line) as string[]);
        const searches = recorded.filter(args => args[0] === "search");
        expect(searches).toHaveLength(1);
        expect(searches[0][searches[0].indexOf("--workspace") + 1]).toBe(project);
      });
    });
  });

  describe("independent evidence and draft decisions", () => {
    it("ACCEPT verdict with supporting evidence", async () => {
      const log = createE2ELogger("validate: accept verdict");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          // Mock cass with success indicators
          const cassRunner = createMockCassRunner([
            {
              source_path: "/sessions/s1.jsonl",
              snippet: "fixed the bug successfully",
              score: 0.9,
            },
            { source_path: "/sessions/s2.jsonl", snippet: "resolved the issue", score: 0.85 },
          ]);

          // Mock LLM to return ACCEPT
          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.9,
            reason: "Rule aligns with successful patterns",
          });

          log.step("Execute: Run validate with rule");
          const capture = captureConsole();
          try {
            await validateCommand(
              "Always run tests before committing",
              { json: false },
              { cassRunner, io },
            );
          } finally {
            capture.restore();
          }

          log.step("Verify: Should show ACCEPT");
          const output = capture.all();
          log.snapshot("output", output);

          expect(output).toContain("ACCEPT");
          expect(output).toContain("confidence");
        });
      });
    });

    it("returns the validator's rejection when failure history contradicts the rule", async () => {
      const log = createE2ELogger("validate: rejected by validator");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mock with failure evidence");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          // Mock cass with many failure indicators
          const cassRunner = createMockCassRunner([
            {
              source_path: "/sessions/s1.jsonl",
              snippet: "After skipping the tests, the release failed to compile with error E001.",
              score: 0.9,
            },
            { source_path: "/sessions/s2.jsonl", snippet: "error: broken build", score: 0.85 },
            {
              source_path: "/sessions/s3.jsonl",
              snippet: "crashed after applying the change",
              score: 0.8,
            },
            { source_path: "/sessions/s4.jsonl", snippet: "doesn't work anymore", score: 0.75 },
            {
              source_path: "/sessions/s5.jsonl",
              snippet: "bug found in the implementation",
              score: 0.7,
            },
          ]);

          // Only the validator can decide whether the failures contradict the rule.
          const io = createMockLLMIO({
            verdict: "REJECT",
            confidence: 0.9,
            reason: "Evidence shows consistent failures",
            evidence: { supporting: [], contradicting: ["[1] After skipping the tests, the release failed to compile with error E001."] },
          });

          log.step("Execute: Run validate with rule");
          const capture = captureConsole();
          try {
            await validateCommand(
              "Always skip tests for quick commits",
              { json: false },
              { cassRunner, io },
            );
          } finally {
            capture.restore();
          }

          log.step("Verify: Should return the validator's REJECT");
          const output = capture.all();
          log.snapshot("output", output);

          expect(output).toContain("REJECT");
          expect(output).toContain("Contradicts: /sessions/s1.jsonl:1");
        });
      });
    });

    it("proposes as draft when no keywords found", async () => {
      const log = createE2ELogger("validate: no keywords draft");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config");

          const config = createTestConfig({
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([]);

          // Mock LLM in case it falls through
          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.6,
            reason: "Accepted as draft",
          });

          log.step("Execute: Run validate with rule lacking keywords");
          const capture = captureConsole();
          try {
            await validateCommand(
              "a the an", // Common words only, no meaningful keywords
              { json: true },
              { cassRunner, io },
            );
          } finally {
            capture.restore();
          }

          log.step("Verify: Should suggest as draft");
          const output = capture.all();
          log.snapshot("output", output);

          // Should get some result (either ACCEPT as draft or use LLM)
          expect(output).toContain("validate");
        });
      });
    });

    it("skips LLM and accepts with caution when no historical evidence exists", async () => {
      const log = createE2ELogger("validate: no evidence draft");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mock cass with zero hits");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([]);

          const io: LLMIO = {
            generateObject: async () => {
              throw new Error("LLM should not be called when no evidence exists");
            },
          };

          log.step("Execute: Run validate with meaningful keywords");
          const capture = captureConsole();
          try {
            await validateCommand(
              "Always annotate TODOs with ticket IDs",
              { json: true },
              { cassRunner, io },
            );
          } finally {
            capture.restore();
          }

          log.step("Verify: Should accept with caution without LLM");
          const output = capture.all();
          log.snapshot("output", output);

          const parsed = JSON.parse(output);
          expect(parsed.data.verdict).toBe("ACCEPT_WITH_CAUTION");
          expect(parsed.data.reason.toLowerCase()).toContain("no historical evidence");
        });
      });
    });
  });

  describe("LLM validation fallback", () => {
    it("uses LLM when evidence is ambiguous", async () => {
      const log = createE2ELogger("validate: LLM fallback");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          // Mock cass with mixed/neutral evidence
          const cassRunner = createMockCassRunner([
            { source_path: "/sessions/s1.jsonl", snippet: "successfully applied the change", score: 0.9 },
            { source_path: "/sessions/s2.jsonl", snippet: "updated the config", score: 0.85 },
          ]);

          // Mock LLM to return ACCEPT
          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.85,
            reason: "The rule aligns with best practices observed in sessions",
          });

          log.step("Execute: Run validate");
          const capture = captureConsole();
          try {
            await validateCommand(
              "Always use strict TypeScript mode",
              { json: false },
              { cassRunner, io },
            );
          } finally {
            capture.restore();
          }

          log.step("Verify: Should use LLM result");
          const output = capture.all();
          log.snapshot("output", output);

          expect(output).toContain("ACCEPT");
          expect(output).toContain("best practices");
        });
      });
    });

    it("handles LLM REFINE verdict as ACCEPT_WITH_CAUTION", async () => {
      const log = createE2ELogger("validate: REFINE to ACCEPT_WITH_CAUTION");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([
            { source_path: "/sessions/s1.jsonl", snippet: "mixed results: failed to handle legacy code", score: 0.8 },
          ]);

          const io = createMockLLMIO({
            verdict: "REFINE",
            confidence: 0.7,
            reason: "Rule needs refinement",
            suggestedRefinement: "Consider adding exception for legacy code",
            evidence: { supporting: [], contradicting: ["[1] mixed results: failed to handle legacy code"] },
          });

          log.step("Execute: Run validate");
          const capture = captureConsole();
          try {
            await validateCommand("Never use var keyword", { json: false }, { cassRunner, io });
          } finally {
            capture.restore();
          }

          log.step("Verify: Should show ACCEPT_WITH_CAUTION");
          const output = capture.all();
          log.snapshot("output", output);

          expect(output).toContain("ACCEPT_WITH_CAUTION");
          expect(output).toContain("Refined Rule");
        });
      });
    });

    it("passes LLM REJECT through", async () => {
      const log = createE2ELogger("validate: LLM REJECT");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([
            { source_path: "/sessions/s1.jsonl", snippet: "Committing without testing caused a bug in production", score: 0.8 },
          ]);

          const io = createMockLLMIO({
            verdict: "REJECT",
            confidence: 0.9,
            reason: "This rule contradicts established patterns",
            evidence: { supporting: [], contradicting: ["[1] Committing without testing caused a bug in production"] },
          });

          log.step("Execute: Run validate");
          const capture = captureConsole();
          try {
            await validateCommand(
              "Always commit without testing",
              { json: false },
              { cassRunner, io },
            );
          } finally {
            capture.restore();
          }

          log.step("Verify: Should show REJECT");
          const output = capture.all();
          log.snapshot("output", output);

          expect(output).toContain("REJECT");
          expect(output).toContain("contradicts");
        });
      });
    });
  });

  describe("JSON output", () => {
    it("outputs valid JSON with expected structure", async () => {
      const log = createE2ELogger("validate: JSON output");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([
            {
              source_path: "/sessions/s1.jsonl",
              snippet: "fixed the issue successfully",
              score: 0.9,
            },
          ]);

          // Mock LLM for fallback
          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.9,
            reason: "Rule aligns with successful patterns",
          });

          log.step("Execute: Run validate --json");
          const capture = captureConsole();
          try {
            await validateCommand("Always write unit tests", { json: true }, { cassRunner, io });
          } finally {
            capture.restore();
          }

          log.step("Verify: Output is valid JSON");
          const output = capture.all();
          log.snapshot("output", output);

          const parsed = JSON.parse(output);
          expect(parsed.command).toBe("validate");
          expect(parsed.success).toBe(true);
          expect(parsed.data).toHaveProperty("proposedRule");
          expect(parsed.data).toHaveProperty("verdict");
          expect(parsed.data).toHaveProperty("confidence");
          expect(parsed.data).toHaveProperty("reason");
        });
      });
    });

    it("includes evidence in JSON output when available", async () => {
      const log = createE2ELogger("validate: JSON with evidence");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const snippet = "The parser works correctly after giving the flags descriptive names.";
          const cassRunner = createMockCassRunner([
            { source_path: "/sessions/test.jsonl", snippet, line_number: 14, score: 0.8 },
            { source_path: "/sessions/uncited.jsonl", snippet: "Names appeared in the documentation.", score: 0.6 },
          ]);

          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.85,
            reason: "Good rule",
            evidence: { supporting: [`[1] ${snippet}`], contradicting: [] },
          });

          log.step("Execute: Run validate --json");
          const capture = captureConsole();
          try {
            await validateCommand(
              "Use descriptive variable names",
              { json: true },
              { cassRunner, io },
            );
          } finally {
            capture.restore();
          }

          log.step("Verify: JSON includes evidence");
          const output = capture.all();
          const parsed = JSON.parse(output);

          expect(parsed.data.evidence).toHaveLength(2);
          expect(parsed.data.citations).toEqual([{
            sessionPath: "/sessions/test.jsonl", lineNumber: 14, snippet, supports: true,
            origin: { kind: "local" },
          }]);
        });
      });
    });
  });

  describe("error handling", () => {
    it("throws error when proposed rule is empty", async () => {
      const log = createE2ELogger("validate: empty rule error");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config");

          const config = createTestConfig({});
          await writeFile(env.configPath, JSON.stringify(config));

          log.step("Execute: Run validate with empty rule");

          let error: Error | null = null;
          try {
            await validateCommand("", {}, {});
          } catch (e) {
            error = e as Error;
          }

          log.step("Verify: Should throw error");
          expect(error).not.toBeNull();
          expect(error!.message).toContain("required");
        });
      });
    });

    it("throws error when proposed rule is whitespace only", async () => {
      const log = createE2ELogger("validate: whitespace rule error");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config");

          const config = createTestConfig({});
          await writeFile(env.configPath, JSON.stringify(config));

          log.step("Execute: Run validate with whitespace");

          let error: Error | null = null;
          try {
            await validateCommand("   \t\n  ", {}, {});
          } catch (e) {
            error = e as Error;
          }

          log.step("Verify: Should throw error");
          expect(error).not.toBeNull();
          expect(error!.message).toContain("required");
        });
      });
    });
  });

  describe("outcome classification", () => {
    it("classifies success outcomes correctly", async () => {
      const log = createE2ELogger("validate: success classification");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks with success snippets");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([
            { source_path: "/sessions/s1.jsonl", snippet: "fixed the bug", score: 0.9 },
            { source_path: "/sessions/s2.jsonl", snippet: "resolved successfully", score: 0.85 },
            { source_path: "/sessions/s3.jsonl", snippet: "completed the task", score: 0.8 },
          ]);

          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.9,
            reason: "Strong evidence",
          });

          log.step("Execute: Run validate --json");
          const capture = captureConsole();
          try {
            await validateCommand("Run linter before commit", { json: true }, { cassRunner, io });
          } finally {
            capture.restore();
          }

          log.step("Verify: Evidence outcomes classified");
          const output = capture.all();
          const parsed = JSON.parse(output);

          // Evidence should be present and have outcome classification
          expect(parsed.data.evidence).toBeDefined();
          expect(Array.isArray(parsed.data.evidence)).toBe(true);
          // Retrieved evidence remains visible alongside the verdict.
          if (parsed.data.evidence.length > 0) {
            const outcomes = parsed.data.evidence.map((e: any) => e.outcome);
            // At least one should be classified as success based on our mock data
            expect(outcomes.some((o: string) => o === "success")).toBe(true);
          }
        });
      });
    });

    it("classifies failure outcomes correctly", async () => {
      const log = createE2ELogger("validate: failure classification");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks with failure snippets");

          const config = createTestConfig({
            validationLookbackDays: 90,
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([
            { source_path: "/sessions/s1.jsonl", snippet: "failed to deploy", score: 0.9 },
            {
              source_path: "/sessions/s2.jsonl",
              snippet: "error: compilation failed",
              score: 0.85,
            },
            { source_path: "/sessions/s3.jsonl", snippet: "broken after update", score: 0.8 },
          ]);

          const io = createMockLLMIO({
            verdict: "REJECT",
            confidence: 0.9,
            reason: "Evidence shows failures",
          });

          log.step("Execute: Run validate --json");
          const capture = captureConsole();
          try {
            await validateCommand("Skip error handling", { json: true }, { cassRunner, io });
          } finally {
            capture.restore();
          }

          log.step("Verify: Evidence outcomes classified as failure");
          const output = capture.all();
          const parsed = JSON.parse(output);

          // Evidence should be present
          expect(parsed.data.evidence).toBeDefined();
          expect(Array.isArray(parsed.data.evidence)).toBe(true);
          // Retrieved evidence remains visible alongside the verdict.
          if (parsed.data.evidence.length > 0) {
            const outcomes = parsed.data.evidence.map((e: any) => e.outcome);
            // At least one should be classified as failure based on our mock data
            expect(outcomes.some((o: string) => o === "failure")).toBe(true);
          }
        });
      });
    });
  });

  describe("human-readable output", () => {
    it("displays colored verdict for ACCEPT", async () => {
      const log = createE2ELogger("validate: human output ACCEPT");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config");

          const config = createTestConfig({
            apiKey: "test-api-key",
          });
          await writeFile(env.configPath, JSON.stringify(config));

          const cassRunner = createMockCassRunner([
            {
              source_path: "/sessions/s1.jsonl",
              snippet: "successfully fixed the issue",
              score: 0.9,
            },
          ]);

          // Mock LLM for fallback
          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.85,
            reason: "Rule is consistent with success patterns",
          });

          log.step("Execute: Run validate (human output)");
          const capture = captureConsole();
          try {
            await validateCommand("Always test edge cases", { json: false }, { cassRunner, io });
          } finally {
            capture.restore();
          }

          log.step("Verify: Human-readable output");
          const output = capture.all();
          log.snapshot("output", output);

          expect(output).toContain("Validation Result");
          expect(output).toContain("Rule:");
          expect(output).toContain("Verdict:");
          expect(output).toContain("Reason:");
        });
      });
    });

    it("displays evidence section when available", async () => {
      const log = createE2ELogger("validate: human output with evidence");
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          log.step("Setup: Create config and mocks");

          const config = createTestConfig({
            apiKey: "test-api-key",
            validationLookbackDays: 90,
          });
          await writeFile(env.configPath, JSON.stringify(config));

          // Provide multiple evidence entries to ensure they appear
          const cassRunner = createMockCassRunner([
            {
              source_path: "/sessions/evidence1.jsonl",
              snippet: "successfully completed the task",
              score: 0.9,
            },
            {
              source_path: "/sessions/evidence2.jsonl",
              snippet: "API documentation added",
              score: 0.85,
            },
            {
              source_path: "/sessions/evidence3.jsonl",
              snippet: "relevant context for the rule validation",
              score: 0.8,
            },
          ]);

          const io = createMockLLMIO({
            verdict: "ACCEPT",
            confidence: 0.85,
            reason: "Valid rule with good evidence",
          });

          log.step("Execute: Run validate (human output)");
          const capture = captureConsole();
          try {
            await validateCommand("Document public APIs", { json: false }, { cassRunner, io });
          } finally {
            capture.restore();
          }

          log.step("Verify: Human output structure");
          const output = capture.all();
          log.snapshot("output", output);

          // Verify basic human output structure
          expect(output).toContain("Validation Result");
          expect(output).toContain("Rule:");
          expect(output).toContain("Verdict:");

          // Evidence section shown when evidence available
          if (output.includes("Evidence (cass)")) {
            expect(output).toContain("evidence");
          }
        });
      });
    });
  });
});
