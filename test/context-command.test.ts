/**
 * Tests for the context command input validation and helper functions
 *
 * Tests:
 * - Input validation for task, limit, top, history, days, format, workspace, session
 * - buildContextResult function
 * - contextWithoutCass function
 * - Error handling paths
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  buildCassHistoryQuery,
  buildContextResult,
  contextCommand,
  contextWithoutCass,
  generateContextResult,
  resolveWorkspaceFilter,
  type ScoreBulletsMeta,
} from "../src/commands/context.js";
import { createTestBullet, createTestConfig, createTestDiary, createTestPlaybook, createTestValidationRecord } from "./helpers/factories.js";
import { withTempGitRepo } from "./helpers/git.js";
import { withTempCassHome, type TestEnv } from "./helpers/temp.js";
import { loadConfig } from "../src/config.js";
import { loadMergedPlaybookWithSources } from "../src/playbook.js";
import { __test as serveTest } from "../src/commands/serve.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { CONFIG_INPUT_LIMITS } from "../src/input-limits.js";
import { saveTrauma } from "../src/trauma.js";
import { ContextResultSchema, type TraumaEntry } from "../src/types.js";

/**
 * Capture console output during async function execution.
 *
 * Structured JSON/TOON output is routed through console.log by test/setup.ts,
 * so the same capture helper works for both human and structured formats.
 */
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
    getOutput: () => logs.join("\n"),
    getErrors: () => errors.join("\n"),
  };
}

describe("contextCommand input validation", () => {
  for (const key of ["language", "framework", "taskType"] as const) {
    test(`rejects empty ${key} applicability selector`, async () => {
      const capture = captureConsole();
      try {
        await contextCommand("review database migrations", { json: true, [key]: "  " });
        const output = JSON.parse(capture.getOutput());
        expect(output.success).toBe(false);
        expect(JSON.stringify(output.error)).toContain(key);
      } finally {
        capture.restore();
      }
    });
  }
  test("rejects empty task", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("", { json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("task");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects whitespace-only task", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("   ", { json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("task");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects invalid limit (negative)", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { limit: -5, json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("limit");
      } finally {
        capture.restore();
      }
    });
  });

  test("zero rule limit skips ranking even when semantic search is enabled", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-migration", content: "Review the migration" }),
      ])));
      writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: true }));
      const { result } = await generateContextResult("Review the migration", { limit: 0, history: 0 });
      expect(result.relevantBullets).toEqual([]);
      expect(result.antiPatterns).toEqual([]);
      expect(result.retrieval).toMatchObject({ candidates: 1, droppedByLimit: 1, returned: 0 });
      expect(result.semanticError).toBeUndefined();
    });
  });

  test("rejects invalid top (negative)", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { top: -3, json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("top");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects invalid history (negative)", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { history: -10, json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("history");
      } finally {
        capture.restore();
      }
    });
  });

  test("accepts --history 0 as rules-only context (#97)", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { history: 0, json: true });
        const output = JSON.parse(capture.getOutput());
        expect(output.success).toBe(true);
        expect(output.data.historySnippets).toEqual([]);
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects non-finite and out-of-range relevance floors", async () => {
    for (const minScore of [Number.NaN, Number.POSITIVE_INFINITY, -0.01, 10.01]) {
      await expect(generateContextResult("check migrations", { minScore })).rejects.toThrow("--min-score");
    }
  });

  test("a zero relevance override applies to normal and playbook-only retrieval", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({
        playbookPath: env.playbookPath, minRelevanceScore: 1, minRelativeRelevance: 0,
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "db", content: "Database migration" }),
      ])));
      const task = "network socket";
      const normal = await generateContextResult(task, { workspace: env.home, history: 0 });
      expect(normal.result.relevantBullets).toHaveLength(0);
      const override = await generateContextResult(task, { workspace: env.home, history: 0, minScore: 0 });
      const offline = await contextWithoutCass(task, config, { workspace: env.home, minScore: 0 });
      for (const result of [override.result, offline]) {
        expect(result.relevantBullets.map((b) => b.id)).toEqual(["db"]);
      }
    });
  });

  test("keeps distinctive category and scope terms late in a task when ranking eligible rules", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({ playbookPath: env.playbookPath, semanticSearchEnabled: false });
      writeFileSync(env.configPath, JSON.stringify(config));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "ledger", category: "reconciliation", content: "Balance both sides before posting" }),
        createTestBullet({ id: "renderer", scope: "framework", scopeKey: "svelte", content: "Dispose subscriptions on unmount" }),
        createTestBullet({ id: "neither", content: "Set a timeout for transient errors" }),
      ])));
      const preamble = "Please investigate carefully review prior discussions explore alternatives compare approaches double check assumptions then explain";
      for (const [subject, expected] of [["reconciliation", "ledger"], ["svelte", "renderer"]]) {
        const task = preamble + " " + subject;
        const normal = await generateContextResult(task, { workspace: env.home, history: 0 });
        const offline = await contextWithoutCass(task, config, { workspace: env.home });
        for (const result of [normal.result, offline]) {
          expect(result.relevantBullets.map(b => b.id)).toEqual([expected]);
        }
      }
    });
  });

  test("a warning-store failure preserves matching rules in normal and playbook-only retrieval", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({ playbookPath: env.playbookPath, semanticSearchEnabled: false });
      writeFileSync(env.configPath, JSON.stringify(config));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "ledger", content: "Reconcile ledger balances" }),
      ])));
      writeFileSync(path.join(env.cassMemoryDir, "traumas.jsonl"), " ".repeat(CONFIG_INPUT_LIMITS.maxBytes + 1));
      const task = "ledger balances";
      const normal = await generateContextResult(task, { workspace: env.home, history: 0 });
      const fallback = await contextWithoutCass(task, config, { workspace: env.home });
      for (const result of [normal.result, fallback]) {
        expect(result.relevantBullets.map(b => b.id)).toEqual(["ledger"]);
        expect(result.deprecatedWarnings.join(" ")).toContain("Could not check trauma warnings");
        expect(result.traumaWarning).toBeUndefined();
      }
    });
  });

  test("config maxHistoryInContext 0 skips history and says so (#97)", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      writeFileSync(env.configPath, JSON.stringify({ maxHistoryInContext: 0 }));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { format: "markdown" });
        const output = capture.getOutput();
        expect(output).toContain("History search skipped");
        expect(output).not.toContain("No relevant history found");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects invalid days (negative)", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { days: -7, json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("days");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects invalid days (zero)", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { days: 0, json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("days");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects invalid format value", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        // Don't use json: true so the format validation is triggered
        await contextCommand("fix bug", { format: "xml" as any });
        const output = capture.getOutput();
        const errors = capture.getErrors();
        // Error could be in stdout or stderr
        const combined = output + errors;
        expect(combined.toLowerCase()).toContain("format");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects empty workspace string", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { workspace: "", json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("workspace");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects empty session string", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix bug", { session: "", json: true });
        const output = capture.getOutput();
        expect(output).toContain("error");
        expect(output).toContain("session");
      } finally {
        capture.restore();
      }
    });
  });

  test("accepts valid inputs and returns success", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      const bullets = [
        createTestBullet({ id: "b-auth", content: "Use JWT for authentication", tags: ["auth"] }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        await contextCommand("implement auth", { json: true, limit: 5, days: 30, history: 0, workspace: env.home });
        const output = capture.getOutput();
        const result = JSON.parse(output);

        expect(result.success).toBe(true);
        expect(result.data.task).toBe("implement auth");
        expect(result.data.relevantBullets).toContainEqual(expect.objectContaining({ id: "b-auth" }));
      } finally {
        capture.restore();
      }
    });
  });

  test("accepts format=markdown", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("test task", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("# Context for:");
        expect(output).toContain("test task");
      } finally {
        capture.restore();
      }
    });
  });

  test("shows deprecation warning for --top when used with --limit", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("test task", { limit: 5, top: 3, json: true });
        const errors = capture.getErrors();

        expect(errors).toContain("deprecated");
        expect(errors).toContain("--top");
      } finally {
        capture.restore();
      }
    });
  });
});

describe("buildContextResult", () => {
  test("builds result with rules and anti-patterns", () => {
    const rules = [
      {
        ...createTestBullet({ id: "r-1" }),
        relevanceScore: 8,
        effectiveScore: 0.9,
        finalScore: 7.2,
      },
      {
        ...createTestBullet({ id: "r-2" }),
        relevanceScore: 6,
        effectiveScore: 0.8,
        finalScore: 4.8,
      },
    ];
    const antiPatterns = [
      {
        ...createTestBullet({ id: "a-1", isNegative: true }),
        relevanceScore: 7,
        effectiveScore: 0.85,
        finalScore: 5.95,
      },
    ];
    const history = [
      {
        source_path: "/test/session.jsonl",
        line_number: 42,
        timestamp: new Date().toISOString(),
        agent: "claude",
        snippet: "test snippet",
        score: 0.9,
      },
    ];
    const warnings = ["Test warning"];
    const suggestedQueries = ["cass search 'test'"];

    const result = buildContextResult(
      "test task",
      rules as any,
      antiPatterns as any,
      history as any,
      warnings,
      suggestedQueries,
      { maxBullets: 10, maxHistory: 10 },
    );

    expect(result.task).toBe("test task");
    expect(result.relevantBullets).toHaveLength(2);
    expect(result.antiPatterns).toHaveLength(1);
    expect(result.historySnippets).toHaveLength(1);
    expect(result.deprecatedWarnings).toEqual(["Test warning"]);
    expect(result.suggestedCassQueries).toEqual(["cass search 'test'"]);
  });

  test("respects maxBullets limit", () => {
    const rules = Array.from({ length: 20 }, (_, i) => ({
      ...createTestBullet({ id: `r-${i}` }),
      relevanceScore: 8 - i * 0.1,
      effectiveScore: 0.9,
      finalScore: (8 - i * 0.1) * 0.9,
    }));

    const result = buildContextResult("test", rules as any, [], [], [], [], {
      maxBullets: 5,
      maxHistory: 10,
    });

    expect(result.relevantBullets).toHaveLength(5);
  });

  test("respects maxHistory limit", () => {
    const history = Array.from({ length: 15 }, (_, i) => ({
      source_path: `/test/session-${i}.jsonl`,
      line_number: i,
      timestamp: new Date().toISOString(),
      agent: "claude",
      snippet: `Snippet ${i}`,
      score: 0.9 - i * 0.01,
    }));

    const result = buildContextResult("test", [], [], history as any, [], [], {
      maxBullets: 10,
      maxHistory: 3,
    });

    expect(result.historySnippets).toHaveLength(3);
  });

  test("truncates long snippets", () => {
    const longSnippet = "A".repeat(500);
    const history = [
      {
        source_path: "/test/session.jsonl",
        line_number: 1,
        timestamp: new Date().toISOString(),
        agent: "claude",
        snippet: longSnippet,
        score: 0.9,
      },
    ];

    const result = buildContextResult("test", [], [], history as any, [], [], {
      maxBullets: 10,
      maxHistory: 10,
    });

    expect(result.historySnippets[0].snippet.length).toBeLessThan(500);
    // truncateWithIndicator uses "..." as the default indicator
    expect(result.historySnippets[0].snippet).toContain("...");
  });

  test("adds lastHelpful and reasoning to bullets", () => {
    const rules = [
      {
        ...createTestBullet({ id: "r-1" }),
        relevanceScore: 8,
        effectiveScore: 0.9,
        finalScore: 7.2,
        helpfulEvents: [{ timestamp: new Date().toISOString() }],
      },
    ];

    const result = buildContextResult("test", rules as any, [], [], [], [], {
      maxBullets: 10,
      maxHistory: 10,
    });

    expect(result.relevantBullets[0].lastHelpful).toBeDefined();
    expect(result.relevantBullets[0].reasoning).toBeDefined();
  });

  test("handles empty inputs", () => {
    const result = buildContextResult("test", [], [], [], [], [], {
      maxBullets: 10,
      maxHistory: 10,
    });

    expect(result.task).toBe("test");
    expect(result.relevantBullets).toEqual([]);
    expect(result.antiPatterns).toEqual([]);
    expect(result.historySnippets).toEqual([]);
    expect(result.deprecatedWarnings).toEqual([]);
    expect(result.suggestedCassQueries).toEqual([]);
  });

  test("handles invalid maxBullets (uses default)", () => {
    const rules = Array.from({ length: 15 }, (_, i) => ({
      ...createTestBullet({ id: `r-${i}` }),
      relevanceScore: 8,
      effectiveScore: 0.9,
      finalScore: 7.2,
    }));

    const result = buildContextResult("test", rules as any, [], [], [], [], {
      maxBullets: -5,
      maxHistory: 10,
    });

    // Should use default of 10
    expect(result.relevantBullets).toHaveLength(10);
  });
});

describe("buildCassHistoryQuery", () => {
  test("builds a bounded OR query for cass history", () => {
    const query = buildCassHistoryQuery("implement auth timeout retry handling for API gateway");

    expect(query).toContain(" OR ");
    expect(query.split(" OR ").length).toBeLessThanOrEqual(8);
  });

  test("filters bead-style identifiers and path-like tokens from cass history queries", () => {
    const query = buildCassHistoryQuery(
      "Manual operator loop for ntm swarm completion; verify bd-j9jo3.3.5 redaction/disclosure adapter slice",
    );

    expect(query).not.toContain("bd-j9jo3.3.5");
    expect(query).not.toContain("/");
    expect(query).toContain(" OR ");
  });
});

describe("contextWithoutCass", () => {
  test("routes every stored anti-pattern representation to pitfalls in normal and offline context", async () => {
    await withTempCassHome(async (env) => {
      const content = "Migration validation";
      const bullets = [
        createTestBullet({ id: "regular", content }),
        createTestBullet({ id: "type-only", content, type: "anti-pattern" }),
        createTestBullet({ id: "kind-only", content, kind: "anti_pattern" }),
        createTestBullet({ id: "negative-only", content, isNegative: true }),
      ];
      const config = createTestConfig({ playbookPath: env.playbookPath, semanticSearchEnabled: false });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));
      writeFileSync(env.configPath, JSON.stringify(config));
      const normal = await generateContextResult(content, { history: 0 });
      const offline = await contextWithoutCass(content, config);
      for (const result of [normal.result, offline]) {
        expect(result.relevantBullets.map((b) => b.id)).toEqual(["regular"]);
        expect(result.antiPatterns.map((b) => b.id).sort()).toEqual(["kind-only", "negative-only", "type-only"]);
        expect(result.antiPatterns.every((b) => b.isNegative && b.type === "anti-pattern")).toBe(true);
      }
    });
  });

  test("returns context with playbook-only rules", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({ id: "b-1", content: "Use TypeScript", tags: ["typescript"] }),
        createTestBullet({ id: "b-2", content: "Write tests", tags: ["testing"] }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      // Use correct playbook path from the temp environment
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const capture = captureConsole();
      try {
        const result = await contextWithoutCass("write unit tests", config);

        expect(result.task).toBe("write unit tests");
        expect(result.historySnippets).toEqual([]);
        expect(result.deprecatedWarnings).toContain(
          "Context generated without historical data (cass unavailable)",
        );
      } finally {
        capture.restore();
      }
    });
  });

  test("respects workspace filter", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({ id: "b-global", content: "Global rule", scope: "global" }),
        createTestBullet({
          id: "b-frontend",
          content: "Frontend rule",
          scope: "workspace",
          workspace: "frontend",
        }),
        createTestBullet({
          id: "b-backend",
          content: "Backend rule",
          scope: "workspace",
          workspace: "backend",
        }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      // Use correct playbook path from the temp environment
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const capture = captureConsole();
      try {
        const result = await contextWithoutCass("build API", config, { workspace: "frontend" });

        const ids = result.relevantBullets.map((b) => b.id);
        expect(ids).not.toContain("b-backend");
      } finally {
        capture.restore();
      }
    });
  });

  test("respects maxBullets option", async () => {
    await withTempCassHome(async (env) => {
      const bullets = Array.from({ length: 20 }, (_, i) =>
        createTestBullet({ id: `b-${i}`, content: `Rule ${i} about API`, tags: ["api"] }),
      );
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      // Use correct playbook path from the temp environment
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const capture = captureConsole();
      try {
        const result = await contextWithoutCass("build API", config, { maxBullets: 3 });

        expect(result.relevantBullets.length).toBeLessThanOrEqual(3);
      } finally {
        capture.restore();
      }
    });
  });

  test("handles playbook gracefully when validation fails", async () => {
    await withTempCassHome(async (env) => {
      // Write playbook with invalid schema (missing required fields)
      writeFileSync(env.playbookPath, yaml.stringify({ invalid: true }));

      // Use correct playbook path from the temp environment
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const capture = captureConsole();
      try {
        const result = await contextWithoutCass("test task", config);

        // contextWithoutCass catches playbook errors and returns fallback
        expect(result.task).toBe("test task");
        // Should either have empty bullets OR the fallback warning
        expect(Array.isArray(result.relevantBullets)).toBe(true);
        expect(Array.isArray(result.deprecatedWarnings)).toBe(true);
      } finally {
        capture.restore();
      }
    });
  });

  test("includes deprecated pattern warnings", async () => {
    await withTempCassHome(async (env) => {
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: "moment",
            replacement: "date-fns",
            reason: "maintenance mode",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      // Use correct playbook path from the temp environment
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const capture = captureConsole();
      try {
        const result = await contextWithoutCass("add moment.js", config);

        const hasDeprecatedWarning = result.deprecatedWarnings.some(
          (w) => w.includes("deprecated pattern") && w.includes("moment"),
        );
        expect(hasDeprecatedWarning).toBe(true);
      } finally {
        capture.restore();
      }
    });
  });
});

describe("context trauma warning parity", () => {
  function trauma(id: string, pattern: string, overrides: Partial<TraumaEntry> = {}): TraumaEntry {
    return {
      id,
      severity: "CRITICAL",
      pattern,
      scope: "global",
      status: "active",
      trigger_event: {
        session_path: `/sessions/${id}.jsonl`,
        timestamp: new Date().toISOString(),
        human_message: `Do not repeat ${id}`,
      },
      created_at: new Date().toISOString(),
      ...overrides,
    };
  }

  test("preserves active warnings with no history, no rules, and a failed playbook fallback", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({ playbookPath: env.playbookPath, semanticSearchEnabled: false });
      writeFileSync(env.configPath, JSON.stringify(config));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      await saveTrauma(trauma("trauma-database", "DROP\\s+DATABASE"));
      const expected = {
        pattern: "DROP\\s+DATABASE",
        reason: "Do not repeat trauma-database",
        reference: "/sessions/trauma-database.jsonl",
      };
      const observed: unknown[] = [];
      const { result } = await generateContextResult("DROP DATABASE production", {
        workspace: env.home, history: 0, limit: 0,
      }, { onTraumaWarning: (warning) => observed.push(warning) });
      expect(result.traumaWarning).toEqual(expected);
      expect(observed).toEqual([expected]);
      expect(result.historySnippets).toEqual([]);
      expect(result.relevantBullets).toEqual([]);
      expect(ContextResultSchema.safeParse(result).success).toBe(true);

      const offline = await contextWithoutCass("DROP DATABASE production", config, { workspace: env.home });
      expect(offline.traumaWarning).toEqual(expected);

      // A corrupt playbook must not suppress a separate, valid safety registry.
      writeFileSync(env.playbookPath, "bullets: [unterminated");
      const unavailable = await contextWithoutCass("DROP DATABASE production", config, { workspace: env.home });
      expect(unavailable.traumaWarning).toEqual(expected);
      expect(unavailable.relevantBullets).toEqual([]);
    });
  });

  test("CLI and MCP share the requested project's warning, including relative and nested workspaces", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, semanticSearchEnabled: false,
      })));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      await withTempGitRepo(async (launchRepo) => {
        await withTempGitRepo(async (requestedRepo) => {
          const task = "deploy production";
          await saveTrauma(trauma("trauma-launch-only", task, {
            scope: "project", projectPath: launchRepo,
          }));
          await saveTrauma(trauma("trauma-requested-only", task, {
            scope: "project", projectPath: requestedRepo,
          }));
          const nested = path.join(requestedRepo, "src");
          mkdirSync(nested, { recursive: true });
          const originalCwd = process.cwd();
          try {
            process.chdir(launchRepo);
            const workspace = path.relative(launchRepo, nested);
            const { result } = await generateContextResult(task, { workspace, history: 0 });
            expect(result.traumaWarning?.reason).toBe("Do not repeat trauma-requested-only");

            const capture = captureConsole();
            try {
              await contextCommand(task, { workspace, history: 0, json: true });
              const cli = JSON.parse(capture.getOutput());
              expect(cli.success).toBe(true);
              expect(cli.data.traumaWarning).toEqual(result.traumaWarning);
              expect(capture.getErrors().match(/CRITICAL WARNING/g)).toHaveLength(1);
              expect(capture.getErrors()).toContain("trauma-requested-only");
              expect(capture.getErrors()).not.toContain("trauma-launch-only");
            } finally {
              capture.restore();
            }

            const { __test } = await import("../src/commands/serve.js");
            const request = (selected: string, id: number) => __test.routeRequest({
              jsonrpc: "2.0", id, method: "tools/call",
              params: { name: "cm_context", arguments: { task, workspace: selected, history: 0 } },
            });
            const [mcp, other] = await Promise.all([request(nested, 1), request(launchRepo, 2)]);
            if (!("result" in mcp) || !("result" in other)) throw new Error(JSON.stringify([mcp, other]));
            const mcpData = JSON.parse(mcp.result.content[0].text);
            expect(mcpData.traumaWarning).toEqual(result.traumaWarning);
            expect(mcp.result.structuredContent.traumaWarning).toEqual(result.traumaWarning);
            expect(JSON.parse(other.result.content[0].text).traumaWarning.reason).toBe("Do not repeat trauma-launch-only");
            expect(process.cwd()).toBe(launchRepo);

            const outside = await generateContextResult(task, { workspace: env.home, history: 0 });
            expect(outside.result.traumaWarning).toBeUndefined();
          } finally {
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  test("sanitizes matching trauma details before returning or printing them", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath,
        semanticSearchEnabled: false,
        sanitization: { enabled: true, extraPatterns: ["private-safety-token"], auditLog: false, auditLevel: "off" },
      })));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      await saveTrauma(trauma("trauma-secret", "deploy private-safety-token", {
        trigger_event: {
          session_path: "/sessions/private-safety-token.jsonl",
          timestamp: new Date().toISOString(),
          human_message: "Do not reuse private-safety-token",
        },
      }));
      const capture = captureConsole();
      try {
        await contextCommand("deploy private-safety-token", { workspace: env.home, history: 0, json: true });
        const result = JSON.parse(capture.getOutput()).data;
        expect(result.traumaWarning).toEqual({
          pattern: "deploy [REDACTED]",
          reason: "Do not reuse [REDACTED]",
          reference: "/sessions/[REDACTED].jsonl",
        });
        expect(capture.getErrors()).not.toContain("private-safety-token");
        expect(capture.getErrors()).toContain("[REDACTED]");
      } finally {
        capture.restore();
      }
    });
  });

  test("ignores healed, malformed, and unrelated entries and reloads changes between calls", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, semanticSearchEnabled: false,
      })));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const file = path.join(env.cassMemoryDir, "traumas.jsonl");
      const inactive = [
        trauma("trauma-healed", "deploy production", { status: "healed" }),
        trauma("trauma-unrelated", "DROP DATABASE"),
        trauma("trauma-invalid-regex", "[invalid"),
      ];
      writeFileSync(file, "invalid json\n" + inactive.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      const before = await generateContextResult("deploy production", { workspace: env.home, history: 0 });
      expect(before.result.traumaWarning).toBeUndefined();
      expect(before.result.deprecatedWarnings.join(" ")).toContain("invalid trauma entries");
      expect(before.result.deprecatedWarnings.join(" ")).toContain("invalid regex patterns");
      await saveTrauma(trauma("trauma-new", "deploy production"));
      const after = await generateContextResult("deploy production", { workspace: env.home, history: 0 });
      expect(after.result.traumaWarning?.reason).toBe("Do not repeat trauma-new");
    });
  });
});

describe("contextCommand output modes", () => {
  test("human output mode shows CONTEXT FOR header", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("test task", {});
        const output = capture.getOutput();

        expect(output).toContain("CONTEXT FOR:");
        expect(output).toContain("test task");
      } finally {
        capture.restore();
      }
    });
  });

  test("human output mode shows playbook rules section", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      const bullets = [
        createTestBullet({ id: "b-test", content: "Test rule content", tags: ["test"] }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        await contextCommand("test task", { history: 0, workspace: env.home });
        const output = capture.getOutput();

        expect(output).toContain("PLAYBOOK RULES");
        expect(output).toContain("Test rule content");
      } finally {
        capture.restore();
      }
    });
  });

  test("markdown output mode uses markdown headers", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("test task", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("# Context for:");
        expect(output).toContain("## Playbook rules");
      } finally {
        capture.restore();
      }
    });
  });

  test("JSON output includes metadata", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("test task", { json: true });
        const output = capture.getOutput();
        const result = JSON.parse(output);

        expect(result.success).toBe(true);
        expect(result.command).toBe("context");
        expect(result.data).toBeDefined();
        expect(result.metadata).toBeDefined();
      } finally {
        capture.restore();
      }
    });
  });
});

describe("safeDeprecatedPatternMatcher via playbook patterns", () => {
  test("matches simple substring pattern (case-insensitive)", async () => {
    await withTempCassHome(async (env) => {
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: "moment",
            replacement: "date-fns",
            reason: "maintenance mode",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      const capture = captureConsole();
      try {
        await contextCommand("add MOMENT.js to handle dates", { json: true });
        const output = capture.getOutput();
        const result = JSON.parse(output);

        expect(result.success).toBe(true);
        const hasDeprecatedWarning = result.data.deprecatedWarnings.some(
          (w: string) => w.includes("deprecated pattern") && w.includes("moment"),
        );
        expect(hasDeprecatedWarning).toBe(true);
      } finally {
        capture.restore();
      }
    });
  });

  test("skips excessively long regex pattern (> 256 chars)", async () => {
    await withTempCassHome(async (env) => {
      // Create a regex pattern > 256 chars
      const longPattern = "/" + "a".repeat(300) + "/";
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: longPattern,
            replacement: "shorter",
            reason: "too long",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      const capture = captureConsole();
      try {
        // Pattern should be skipped - no match even if task contains 'a's
        await contextCommand("aaaaaaa task", { json: true });
        const output = capture.getOutput();
        const errors = capture.getErrors();
        const result = JSON.parse(output);

        expect(result.success).toBe(true);
        // Warning about skipping long pattern should appear in stderr
        expect(errors).toContain("Skipped excessively long");
      } finally {
        capture.restore();
      }
    });
  });

  test("skips potentially unsafe ReDoS pattern", async () => {
    await withTempCassHome(async (env) => {
      // ReDoS-prone pattern: nested quantifiers like (a+)+
      const unsafePattern = "/(a+)+$/";
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: unsafePattern,
            replacement: "safe",
            reason: "redos",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      const capture = captureConsole();
      try {
        await contextCommand("test aaaaaaaa task", { json: true });
        const output = capture.getOutput();
        const errors = capture.getErrors();
        const result = JSON.parse(output);

        expect(result.success).toBe(true);
        // Warning about unsafe pattern should appear in stderr
        expect(errors).toContain("Skipped potentially unsafe");
      } finally {
        capture.restore();
      }
    });
  });

  test("handles invalid regex syntax gracefully", async () => {
    await withTempCassHome(async (env) => {
      // Invalid regex - unclosed bracket
      const invalidPattern = "/[abc/";
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: invalidPattern,
            replacement: "valid",
            reason: "bad regex",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      const capture = captureConsole();
      try {
        await contextCommand("test abc task", { json: true });
        const output = capture.getOutput();
        const errors = capture.getErrors();
        const result = JSON.parse(output);

        expect(result.success).toBe(true);
        // Warning about invalid regex should appear in stderr
        expect(errors).toContain("Invalid deprecated pattern regex");
      } finally {
        capture.restore();
      }
    });
  });

  test("matches valid regex pattern", async () => {
    await withTempCassHome(async (env) => {
      // Valid regex pattern
      const validPattern = "/var\\s+\\w+/";
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: validPattern,
            replacement: "const/let",
            reason: "use const or let",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      const capture = captureConsole();
      try {
        await contextCommand("fix var myVariable issue", { json: true });
        const output = capture.getOutput();
        const result = JSON.parse(output);

        expect(result.success).toBe(true);
        const hasDeprecatedWarning = result.data.deprecatedWarnings.some((w: string) =>
          w.includes("deprecated pattern"),
        );
        expect(hasDeprecatedWarning).toBe(true);
      } finally {
        capture.restore();
      }
    });
  });
});

describe("scoreBulletsEnhanced", () => {
  test("returns empty array for empty bullets", async () => {
    const { scoreBulletsEnhanced } = await import("../src/commands/context.js");
    const config = createTestConfig({});
    const result = await scoreBulletsEnhanced([], "test task", ["test"], config);
    expect(result).toEqual([]);
  });

  test("scores bullets with keyword-only when semantic disabled", async () => {
    await withTempCassHome(async (env) => {
      const { scoreBulletsEnhanced } = await import("../src/commands/context.js");
      const bullets = [
        createTestBullet({
          id: "b-1",
          content: "Use TypeScript for type safety",
          tags: ["typescript"],
        }),
        createTestBullet({ id: "b-2", content: "Write tests before code", tags: ["testing"] }),
      ];
      const config = createTestConfig({
        semanticSearchEnabled: false,
        playbookPath: env.playbookPath,
      });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const result = await scoreBulletsEnhanced(
        bullets,
        "typescript types",
        ["typescript", "types"],
        config,
      );

      expect(result.length).toBe(2);
      // TypeScript bullet should score higher
      expect(result[0].id).toBe("b-1");
      expect(result[0].relevanceScore).toBeGreaterThan(0);
      expect(result[0].finalScore).toBeGreaterThan(0);
    });
  });

  test("handles semantic embedding error gracefully", async () => {
    await withTempCassHome(async (env) => {
      const { scoreBulletsEnhanced } = await import("../src/commands/context.js");
      const bullets = [createTestBullet({ id: "b-1", content: "Test bullet", tags: ["test"] })];
      // A missing local model exercises the real loader failure without
      // looking up a synthetic Hub model or waiting for a network timeout.
      const config = createTestConfig({
        semanticSearchEnabled: true,
        embeddingModel: path.join(env.home, "missing-model"),
        playbookPath: env.playbookPath,
      });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const progressEvents: any[] = [];
      const capture = captureConsole();
      try {
        const meta: ScoreBulletsMeta = { semanticMode: "keyword" };
        const result = await scoreBulletsEnhanced(bullets, "test query", ["test"], config, {
          json: false,
          meta,
          onSemanticProgress: (event) => progressEvents.push(event),
        });

        // Should still return scored bullets using keyword-only fallback
        expect(result.length).toBe(1);
        expect(result[0].relevanceScore).toBeGreaterThanOrEqual(0);
        expect(meta.semanticMode).toBe("keyword");
        expect(meta.semanticError).toBeTruthy();
      } finally {
        capture.restore();
      }
    });
  });

  test("uses queryEmbedding from options when provided", async () => {
    await withTempCassHome(async (env) => {
      const { scoreBulletsEnhanced } = await import("../src/commands/context.js");
      const bullets = [
        { ...createTestBullet({ id: "b-1", content: "Test bullet" }), embedding: [0.1, 0.2, 0.3] },
      ];
      const config = createTestConfig({
        semanticSearchEnabled: true,
        embeddingModel: "none", // Disable actual embedding but enable semantic scoring
        playbookPath: env.playbookPath,
      });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        // Providing queryEmbedding skips embedText call
        const result = await scoreBulletsEnhanced(bullets as any, "test", ["test"], config, {
          queryEmbedding: [0.1, 0.2, 0.3],
          skipEmbeddingLoad: true,
        });

        expect(result.length).toBe(1);
      } finally {
        capture.restore();
      }
    });
  });
});

describe("generateContextResult", () => {
  test("calls onProgress callback during execution", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const progressEvents: any[] = [];
      const capture = captureConsole();
      try {
        await generateContextResult(
          "test task",
          { json: true },
          {
            onProgress: (event) => progressEvents.push(event),
          },
        );

        // Should have at least cass_search events
        const cassEvents = progressEvents.filter((e) => e.phase === "cass_search");
        expect(cassEvents.length).toBeGreaterThanOrEqual(1);
      } finally {
        capture.restore();
      }
    });
  });

  test("filters bullets by workspace when provided", async () => {
    await withTempCassHome(async (env) => {
      const frontend = path.join(env.home, "frontend");
      const backend = path.join(env.home, "backend");
      mkdirSync(frontend);
      mkdirSync(backend);
      writeFileSync(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        semanticSearchEnabled: false, maxHistoryInContext: 0,
      })));
      const bullets = [
        createTestBullet({ id: "b-global", content: "Global API rule", scope: "global" }),
        createTestBullet({
          id: "b-frontend",
          content: "Frontend API rule",
          scope: "workspace",
          workspace: frontend,
        }),
        createTestBullet({
          id: "b-backend",
          content: "Backend API rule",
          scope: "workspace",
          workspace: backend,
        }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        const { result } = await generateContextResult("build API", {
          workspace: path.relative(process.cwd(), frontend),
        });

        const ids = result.relevantBullets.map((b) => b.id);
        // Global should be included, frontend should be included, backend should be excluded
        expect(ids).toContain("b-global");
        expect(ids).toContain("b-frontend");
        expect(ids).not.toContain("b-backend");
      } finally {
        capture.restore();
      }
    });
  });

  // Regression for #52: workspace-scoped rules stored with an ABSOLUTE
  // `workspace` path must surface (a) when running inside that dir without
  // --workspace (default to cwd), and (b) with the documented `--workspace .`
  // (relative paths normalized to absolute). Previously both returned nothing.
  describe("#52 workspace defaulting + normalization", () => {
    test("resolveWorkspaceFilter defaults to cwd and canonicalizes relative paths", () => {
      const cwdReal = realpathSync(process.cwd());
      // No argument -> cwd
      expect(resolveWorkspaceFilter()).toBe(cwdReal);
      expect(resolveWorkspaceFilter("")).toBe(cwdReal);
      // "." and relative -> absolute cwd
      expect(resolveWorkspaceFilter(".")).toBe(cwdReal);
      // Absolute path passes through (canonicalized)
      expect(resolveWorkspaceFilter(cwdReal)).toBe(cwdReal);
    });

    test("absolute workspace bullet surfaces from cwd (no --workspace) and via --workspace .", async () => {
      await withTempCassHome(async (env) => {
        await withTempGitRepo(async (repoDir) => {
          const absRepo = realpathSync(repoDir);
          const bullets = [
            createTestBullet({
              id: "b-global",
              content: "Global API rule",
              scope: "global",
              tags: ["api"],
            }),
            createTestBullet({
              id: "b-ws",
              content: "Repo-local API rule",
              scope: "workspace",
              workspace: absRepo,
              tags: ["api"],
            }),
            createTestBullet({
              id: "b-other",
              content: "Other repo API rule",
              scope: "workspace",
              workspace: "/some/other/absolute/path",
              tags: ["api"],
            }),
          ];
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

          const originalCwd = process.cwd();
          const capture = captureConsole();
          try {
            process.chdir(absRepo);

            // (a) No --workspace: should default to cwd (= the repo) and surface b-ws.
            const fromCwd = await generateContextResult("build API endpoint", {});
            const idsCwd = fromCwd.result.relevantBullets.map((b) => b.id);
            expect(idsCwd).toContain("b-ws");
            expect(idsCwd).not.toContain("b-other");

            // (b) --workspace . : relative path normalized to absolute cwd.
            const fromDot = await generateContextResult("build API endpoint", { workspace: "." });
            const idsDot = fromDot.result.relevantBullets.map((b) => b.id);
            expect(idsDot).toContain("b-ws");
            expect(idsDot).not.toContain("b-other");
          } finally {
            process.chdir(originalCwd);
            capture.restore();
          }
        });
      });
    });
  });

  describe("canonical history workspace selection", () => {
    type Surface = "cli" | "cm_context" | "memory_search";

    async function withIndexedHistory(
      surface: Surface,
      run: (fixture: {
        project: string;
        other: string;
        alias: string;
        home: string;
        read: (workspace?: string) => Promise<any>;
        lastSearchWorkspace: () => string | null;
        enableRemote: () => void;
        remoteCalls: () => number;
        lastRemoteCommand: () => string;
      }) => Promise<void>,
    ) {
      await withTempCassHome(async env => {
        const project = path.join(env.home, "project with spaces");
        const other = path.join(env.home, "other project");
        for (const directory of [project, other]) {
          mkdirSync(path.join(directory, ".git"), { recursive: true });
          mkdirSync(path.join(directory, ".cass"), { recursive: true });
        }
        const alias = path.join(env.home, "project alias");
        symlinkSync(project, alias, process.platform === "win32" ? "junction" : "dir");
        const canonicalProject = realpathSync(project);
        const canonicalOther = realpathSync(other);
        const rows = [canonicalProject, canonicalOther].map((workspace, index) => ({
          source_path: path.join(workspace, "archived-session.jsonl"),
          line_number: 1,
          agent: "codex",
          workspace,
          snippet: "Use migration transactions for this project.",
          score: 10 - index,
        }));
        const cassPath = path.join(env.home, "workspace-cass");
        const callsPath = path.join(env.home, "history-calls.jsonl");
        const sshCallsPath = path.join(env.home, "ssh-calls.jsonl");
        writeFileSync(cassPath, [
          "#!" + process.execPath,
          'import { appendFileSync } from "node:fs";',
          "const args = process.argv.slice(2);",
          'if (args[0] !== "search") process.exit(0);',
          'const position = args.indexOf("--workspace");',
          "const workspace = position < 0 ? null : args[position + 1];",
          "appendFileSync(" + JSON.stringify(callsPath) + ', JSON.stringify(workspace) + "\\n");',
          "const rows = " + JSON.stringify(rows) + ";",
          "console.log(JSON.stringify(workspace === null ? rows : rows.filter(row => row.workspace === workspace)));",
        ].join("\n"), { mode: 0o755 });
        writeFileSync(path.join(env.home, "ssh"), [
          "#!" + process.execPath,
          'import { appendFileSync } from "node:fs";',
          "appendFileSync(" + JSON.stringify(sshCallsPath) + ', JSON.stringify(process.argv.slice(2)) + "\\n");',
          "console.log(" + JSON.stringify(JSON.stringify([rows[0]])) + ");",
        ].join("\n"), { mode: 0o755 });
        const config = createTestConfig({
          cassPath, playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          semanticSearchEnabled: false,
        });
        writeFileSync(env.configPath, JSON.stringify(config));
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-history-project", scope: "workspace", workspace: canonicalProject,
            content: "Use migration transactions for this project.", tags: ["migration"] }),
          createTestBullet({ id: "b-history-other", scope: "workspace", workspace: canonicalOther,
            content: "Use migration transactions for the other project.", tags: ["migration"] }),
        ])));
        const previousCwd = process.cwd();
        const previousPath = process.env.PATH;
        process.env.PATH = env.home + path.delimiter + (previousPath ?? "");
        try {
          const read = async (workspace?: string) => {
            let data: any;
            if (surface === "cli") {
              const capture = captureConsole();
              try {
                await contextCommand("migration transactions", { workspace, history: 10, json: true });
                const output = JSON.parse(capture.getOutput());
                expect(output.success).toBe(true);
                data = output.data;
              } finally {
                capture.restore();
              }
            } else {
              const response = await serveTest.routeRequest({
                jsonrpc: "2.0", id: 1, method: "tools/call",
                params: { name: surface, arguments: surface === "cm_context"
                  ? { task: "migration transactions", workspace, history: 10 }
                  : { query: "migration transactions", workspace, scope: "both", limit: 10 } },
              });
              if (!("result" in response)) throw new Error(JSON.stringify(response));
              expect(response.result.isError).toBeUndefined();
              data = JSON.parse(response.result.content[0].text);
            }
            return {
              ruleIds: (data.relevantBullets ?? data.playbook).map((rule: { id: string }) => rule.id),
              hits: data.historySnippets ?? data.cass,
              degraded: data.degraded,
            };
          };
          await run({
            project: canonicalProject, other: canonicalOther, alias, home: env.home, read,
            lastSearchWorkspace: () => JSON.parse(readFileSync(callsPath, "utf8").trim().split("\n").at(-1)!),
            enableRemote: () => {
              writeFileSync(env.configPath, JSON.stringify({
                ...config,
                remoteCass: { enabled: true, hosts: [{ host: "history-peer" }] },
                sanitization: { ...config.sanitization, extraPatterns: [
                  "^\\./project alias$", "^  \\./project with spaces  $",
                ] },
              }));
            },
            remoteCalls: () => existsSync(sshCallsPath)
              ? readFileSync(sshCallsPath, "utf8").trim().split("\n").length : 0,
            lastRemoteCommand: () => JSON.parse(readFileSync(sshCallsPath, "utf8").trim().split("\n").at(-1)!).at(-1),
          });
        } finally {
          process.chdir(previousCwd);
          if (previousPath === undefined) delete process.env.PATH;
          else process.env.PATH = previousPath;
        }
      });
    }

    for (const surface of ["cli", "cm_context", "memory_search"] as const) {
      test(surface + " retrieves the selected project's history through local path aliases", async () => {
        await withIndexedHistory(surface, async fixture => {
          // Omitting the selector intentionally keeps cross-project history.
          process.chdir(fixture.project);
          const unscoped = await fixture.read();
          expect(unscoped.hits.map((hit: { workspace: string }) => hit.workspace))
            .toEqual([fixture.project, fixture.other]);
          expect(unscoped.ruleIds).toEqual(["b-history-project"]);
          expect(fixture.lastSearchWorkspace()).toBeNull();

          const absolute = await fixture.read(fixture.project);
          expect(absolute.hits).toHaveLength(1);
          expect(absolute.ruleIds).toEqual(["b-history-project"]);
          expect(fixture.lastSearchWorkspace()).toBe(fixture.project);

          for (const workspace of [".", "../project with spaces", "~/project with spaces",
            fixture.alias, "../project alias", "../other project/../project with spaces"]) {
            const selected = await fixture.read(workspace);
            expect(selected.hits.map((hit: { workspace: string }) => hit.workspace)).toEqual([fixture.project]);
            expect(selected.ruleIds).toEqual(["b-history-project"]);
            expect(fixture.lastSearchWorkspace()).toBe(fixture.project);
          }

          const missing = await fixture.read("../missing project");
          expect(missing.hits).toEqual([]);
          expect(missing.ruleIds).toEqual([]);
          expect(fixture.lastSearchWorkspace()).toBe(path.join(fixture.home, "missing project"));
        });
      });

      test(surface + " canonicalizes local history while keeping SSH workspace selectors in their remote namespace", async () => {
        await withIndexedHistory(surface, async fixture => {
          fixture.enableRemote();
          process.chdir(fixture.project);
          const unscoped = await fixture.read();
          expect(unscoped.hits.filter((hit: { origin: { kind: string } }) => hit.origin.kind === "local")
            .map((hit: { workspace: string }) => hit.workspace)).toEqual([fixture.project, fixture.other]);
          expect(fixture.lastSearchWorkspace()).toBeNull();
          expect(fixture.lastRemoteCommand()).not.toContain("--workspace");

          const selectors = [".", "~/project with spaces", "../project alias", fixture.alias];
          for (const workspace of selectors) {
            const selected = await fixture.read(workspace);
            expect(selected.hits.map((hit: { origin: { kind: string } }) => hit.origin.kind))
              .toEqual(["local", "remote"]);
            expect(selected.ruleIds).toEqual(["b-history-project"]);
            expect(fixture.lastSearchWorkspace()).toBe(fixture.project);
            expect(fixture.lastRemoteCommand()).toContain(`'--workspace' '${workspace}'`);
            expect(fixture.lastRemoteCommand()).not.toContain(`'--workspace' '${fixture.project}'`);
          }
          expect(fixture.remoteCalls()).toBe(1 + selectors.length);
        });
      });

      test(surface + " keeps protected original workspace selectors off SSH after normalization", async () => {
        await withIndexedHistory(surface, async fixture => {
          fixture.enableRemote();
          process.chdir(fixture.home);
          const publicRequest = await fixture.read(fixture.project);
          expect(publicRequest.hits.map((hit: { origin: { kind: string } }) => hit.origin.kind))
            .toEqual(["local", "remote"]);
          expect(fixture.remoteCalls()).toBe(1);

          for (const workspace of ["./project alias", "  ./project with spaces  "]) {
            const protectedRequest = await fixture.read(workspace);
            expect(protectedRequest.hits.map((hit: { workspace: string }) => hit.workspace)).toEqual([fixture.project]);
            expect(protectedRequest.hits[0].origin.kind).toBe("local");
            expect(protectedRequest.ruleIds).toEqual(["b-history-project"]);
            expect(protectedRequest.degraded.remoteCass[0].message).toContain("sanitization policy");
            expect(fixture.lastSearchWorkspace()).toBe(fixture.project);
            expect(fixture.remoteCalls()).toBe(1);
          }
        });
      });
    }
  });

  test("result always includes semanticMode (issue #42)", async () => {
    // Regression guard: before v0.2.6, `ContextResult` had no `semanticMode`
    // field, so agents consuming `jq '.data.semanticMode'` could not tell
    // whether semantic search actually ran or silently fell back to
    // keyword-only. The fix adds the field unconditionally.
    await withTempCassHome(async (env) => {
      const bullets = [createTestBullet({ id: "b-1", content: "rule one" })];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        const { result } = await generateContextResult("any query", { json: true });
        expect(result.semanticMode).toBeDefined();
        expect(["semantic", "keyword"]).toContain(result.semanticMode!);
      } finally {
        capture.restore();
      }
    });
  });

  test("orders relevant bullets by relevance score", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({
          id: "b-low",
          content: "Document API usage guidelines",
          tags: ["documentation"],
        }),
        createTestBullet({
          id: "b-high",
          content: "Optimize API performance with caching",
          tags: ["performance", "api"],
        }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        const { result } = await generateContextResult("optimize API performance", {
          limit: 5,
          json: true,
        });
        const ids = result.relevantBullets.map((b) => b.id);

        expect(ids[0]).toBe("b-high");
        // b-low only shares "api", which both bullets contain (near-zero IDF):
        // far below the relative relevance floor, so it is dropped, not shown last.
        expect(ids).not.toContain("b-low");
        expect(result.retrieval?.droppedByRelevance).toBe(1);
      } finally {
        capture.restore();
      }
    });
  });
});

describe("contextCommand markdown output", () => {
  test("markdown output shows rules with scores", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({
          id: "b-api",
          content: "Use REST for API design",
          category: "api",
          tags: ["api", "rest"],
        }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        await contextCommand("build REST API", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("## Playbook rules");
        expect(output).toContain("b-api");
        expect(output).toContain("relevance");
        expect(output).toContain("confidence");
      } finally {
        capture.restore();
      }
    });
  });

  test("markdown output shows pitfalls section", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({
          id: "ap-1",
          content: "Never use eval for API input",
          isNegative: true,
          kind: "anti_pattern",
          tags: ["api", "security"],
        }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        await contextCommand("handle API input", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("## Pitfalls");
      } finally {
        capture.restore();
      }
    });
  });

  test("markdown output shows history section placeholder", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("test task", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("## History");
      } finally {
        capture.restore();
      }
    });
  });

  test("markdown output shows empty state for no rules", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("random obscure task xyz123", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("No relevant playbook rules found");
      } finally {
        capture.restore();
      }
    });
  });

  test("markdown output shows warnings when present", async () => {
    await withTempCassHome(async (env) => {
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: "legacy",
            replacement: "modern",
            reason: "outdated",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      const capture = captureConsole();
      try {
        await contextCommand("fix legacy code", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("## Warnings");
        expect(output).toContain("legacy");
      } finally {
        capture.restore();
      }
    });
  });

  test("markdown output shows suggested searches", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix authentication bug", { format: "markdown" });
        const output = capture.getOutput();

        expect(output).toContain("## Suggested searches");
      } finally {
        capture.restore();
      }
    });
  });
});

describe("contextCommand human output", () => {
  test("human output shows PLAYBOOK RULES section with bullets", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({
          id: "b-test",
          content: "Test rule for human output",
          category: "testing",
          tags: ["test"],
        }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        await contextCommand("test code", {});
        const output = capture.getOutput();

        expect(output).toContain("PLAYBOOK RULES");
        expect(output).toContain("b-test");
        expect(output).toContain("testing");
      } finally {
        capture.restore();
      }
    });
  });

  test("human output shows empty playbook guidance", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("random obscure task xyz789", {});
        const output = capture.getOutput();

        expect(output).toContain("PLAYBOOK RULES (0)");
        expect(output).toContain("No relevant playbook rules found");
      } finally {
        capture.restore();
      }
    });
  });

  test("human output shows PITFALLS section for anti-patterns", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({
          id: "ap-sql",
          content: "Never concatenate user input into SQL queries",
          isNegative: true,
          kind: "anti_pattern",
          tags: ["sql", "security"],
        }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

      const capture = captureConsole();
      try {
        await contextCommand("fix SQL query", {});
        const output = capture.getOutput();

        expect(output).toContain("PITFALLS");
        expect(output).toContain("ap-sql");
      } finally {
        capture.restore();
      }
    });
  });

  test("human output shows HISTORY section or degraded warning when empty", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("test task", {});
        const output = capture.getOutput();

        // When cass is available but empty, shows "HISTORY (0)"
        // When cass is unavailable/degraded, shows warning about local history
        const hasHistorySection = output.includes("HISTORY (0)") || output.includes("HISTORY (");
        const hasDegradedWarning = output.includes("Local history unavailable");
        expect(hasHistorySection || hasDegradedWarning).toBe(true);
      } finally {
        capture.restore();
      }
    });
  });

  test("human output shows WARNINGS section when present", async () => {
    await withTempCassHome(async (env) => {
      const playbook = {
        ...createTestPlaybook([]),
        deprecatedPatterns: [
          {
            pattern: "callback",
            replacement: "async/await",
            reason: "modernize",
            deprecatedAt: new Date().toISOString(),
          },
        ],
      };
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      const capture = captureConsole();
      try {
        await contextCommand("add callback function", {});
        const output = capture.getOutput();

        expect(output).toContain("WARNINGS");
        expect(output).toContain("callback");
      } finally {
        capture.restore();
      }
    });
  });

  test("human output shows SUGGESTED SEARCHES section", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        await contextCommand("fix user login bug", {});
        const output = capture.getOutput();

        expect(output).toContain("SUGGESTED SEARCHES");
      } finally {
        capture.restore();
      }
    });
  });
});

describe("getContext wrapper", () => {
  test("returns same structure as generateContextResult", async () => {
    await withTempCassHome(async (env) => {
      const { getContext } = await import("../src/commands/context.js");
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

      const capture = captureConsole();
      try {
        const result = await getContext("test task", { json: true });

        expect(result.result).toBeDefined();
        expect(result.rules).toBeDefined();
        expect(result.antiPatterns).toBeDefined();
        expect(result.cassHits).toBeDefined();
        expect(result.warnings).toBeDefined();
        expect(result.suggestedQueries).toBeDefined();
      } finally {
        capture.restore();
      }
    });
  });
});

describe("context applicability", () => {
  test("same-owner duplicates cannot borrow relevance, consume the limit or enter a briefing log", async () => {
    await withTempCassHome(async env => {
      writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      const config = await loadConfig({}, { cwd: env.home });
      const pair = [
        createTestBullet({ id: "b-conflicted", content: "Use the snapshot formatter" }),
        createTestBullet({ id: "b-conflicted", content: "Inspect CockroachDB migrations" }),
      ];
      const neighbor = createTestBullet({ id: "b-healthy", content: "Check CockroachDB transaction retry boundaries" });
      const flags = { workspace: env.home, history: 0, limit: 1 };
      for (const order of [pair, [...pair].reverse()]) {
        const stored = yaml.stringify(createTestPlaybook([...order, neighbor]));
        writeFileSync(env.playbookPath, stored);
        const normal = await generateContextResult("CockroachDB", { ...flags, logContext: true, session: "db" });
        const offline = await contextWithoutCass("CockroachDB", config, { workspace: env.home, maxBullets: 1 });
        const hook = await generateContextResult("CockroachDB", flags, { promptHook: true });
        for (const result of [normal.result, offline, hook.result]) {
          expect(result.relevantBullets.map(b => b.id)).toEqual([neighbor.id]);
          expect(result.retrieval?.candidates).toBe(1);
          expect(result.deprecatedWarnings.join(" ")).toContain("1 ambiguous rule ID");
          expect(JSON.stringify(result)).not.toContain("b-conflicted");
        }
        const inspection = await loadMergedPlaybookWithSources(config, { cwd: env.home });
        expect(inspection.playbook.bullets.map(b => b.content)).toEqual([...order, neighbor].map(b => b.content));
        expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
      }
      const log = readFileSync(path.join(env.cassMemoryDir, "context-log.jsonl"), "utf8").trim().split("\n");
      expect(log).toHaveLength(2);
      for (const line of log) {
        const entry = JSON.parse(line);
        expect(entry.ruleIds).toEqual([neighbor.id]);
        expect(entry.ruleTargets.map((target: { ruleId: string }) => target.ruleId)).toEqual([neighbor.id]);
      }
    });
  });

  test("MCP skips ambiguous repository IDs without exposing shadowed globals or hiding valid overrides", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async workspace => {
        const content = "Review migrations";
        const global = yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-override", content: "Review migrations in global layer" }),
          createTestBullet({ id: "b-override", content: "Review migrations in second global entry" }),
          createTestBullet({ id: "b-conflicted", content: "Review migrations with old fallback" }),
        ]));
        const repo = yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-override", content, scope: "workspace" }),
          createTestBullet({ id: "b-conflicted", content, state: "retired" }),
          createTestBullet({ id: "b-conflicted", content, pinned: true }),
        ]));
        const repoPath = path.join(workspace, ".cass", "playbook.yaml");
        mkdirSync(path.dirname(repoPath), { recursive: true });
        writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
        writeFileSync(env.playbookPath, global);
        writeFileSync(repoPath, repo);
        for (const name of ["cm_context", "memory_search"]) {
          const args = name === "cm_context" ? { task: content, history: 0 } : { query: content, scope: "playbook" };
          const response = await serveTest.routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name, arguments: { workspace, ...args } } });
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          const result = JSON.parse(response.result.content[0].text);
          const rules = result.relevantBullets ?? result.playbook;
          expect(rules).toHaveLength(1);
          expect(rules[0]).toMatchObject({ id: "b-override", content, scope: "workspace" });
          expect((result.deprecatedWarnings ?? result.warnings).join(" ")).toContain("1 ambiguous rule ID");
        }
        expect(readFileSync(env.playbookPath, "utf8")).toBe(global);
        expect(readFileSync(repoPath, "utf8")).toBe(repo);
      });
    });
  });

  test("filters named scopes before ranking and preserves selectors in normal and degraded output", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({
        playbookPath: env.playbookPath, cassPath: "cm-applicability-missing-cass",
        semanticSearchEnabled: false, minRelevanceScore: 0, minRelativeRelevance: 0,
        contextTokenBudget: 0, maxBulletsInContext: 50,
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      const content = "Review database migration changes before deployment";
      const bullets = [
        createTestBullet({ id: "global", content }),
        createTestBullet({ id: "python", content, scope: "language", scopeKey: "python" }),
        createTestBullet({ id: "typescript", content, scope: "language", scopeKey: "typescript", pinned: true }),
        createTestBullet({ id: "unknown-language", content, scope: "language" }),
        createTestBullet({ id: "react", content, scope: "framework", scopeKey: "react" }),
        createTestBullet({ id: "vue", content, scope: "framework", scopeKey: "vue" }),
        createTestBullet({ id: "review", content, scope: "task", scopeKey: "review" }),
        createTestBullet({ id: "deploy", content, scope: "task", scopeKey: "deploy" }),
        createTestBullet({ id: "python-warning", content, scope: "language", scopeKey: "python", isNegative: true }),
        createTestBullet({ id: "typescript-warning", content, scope: "language", scopeKey: "typescript", isNegative: true }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));
      const filters = { language: " python ", framework: "react", taskType: "review" };
      const normal = await generateContextResult(content, { ...filters, json: true });
      const degraded = await contextWithoutCass(content, config, filters);
      for (const result of [normal.result, degraded]) {
        expect(result.relevantBullets.map((b) => b.id).sort()).toEqual(["global", "python", "react", "review"]);
        expect(result.antiPatterns.map((b) => b.id)).toEqual(["python-warning"]);
        expect(result.retrieval?.candidates).toBe(5);
        const parsed = ContextResultSchema.parse(result);
        expect(parsed.relevantBullets.find((b) => b.id === "python")?.scopeKey).toBe("python");
        expect(parsed.antiPatterns[0].scopeKey).toBe("python");
      }
      // Without an explicit selector, keep the scope visible and tell callers
      // which named applicability belongs to each rule.
      const open = await generateContextResult(content, { json: true });
      expect(open.result.relevantBullets).toHaveLength(8);
      expect(open.result.relevantBullets.find((b) => b.id === "typescript")?.scopeKey).toBe("typescript");
      expect(open.result.antiPatterns).toHaveLength(2);
      for (const format of ["markdown", undefined] as const) {
        const capture = captureConsole();
        try {
          await contextCommand(content, { ...filters, history: 0, format });
          const rendered = capture.getOutput();
          expect(rendered.match(/language: python/g)).toHaveLength(2);
          expect(rendered).toContain("framework: react");
          expect(rendered).toContain("task: review");
          expect(rendered).not.toContain("language: typescript");
        } finally {
          capture.restore();
        }
      }
    });
  });

  test("uses requested workspace config and logs sanitized context to that repository", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (launchRepo) => {
        await withTempGitRepo(async (requestedRepo) => {
          const config = createTestConfig({
            playbookPath: env.playbookPath, cassPath: "cm-applicability-missing-cass",
            semanticSearchEnabled: false, minRelevanceScore: 0, minRelativeRelevance: 0,
            contextTokenBudget: 0,
          });
          writeFileSync(env.configPath, JSON.stringify(config));
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
          for (const repo of [launchRepo, requestedRepo]) mkdirSync(path.join(repo, ".cass"));
          writeFileSync(path.join(launchRepo, ".cass/config.json"), JSON.stringify({ maxBulletsInContext: 5 }));
          writeFileSync(path.join(requestedRepo, ".cass/config.json"), JSON.stringify({
            maxBulletsInContext: 1,
            sanitization: { enabled: false, extraPatterns: ["PROJECT_SECRET_123"] },
          }));
          writeFileSync(path.join(requestedRepo, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
            createTestBullet({ id: "requested-1", content: "Review database migrations before deployment", scope: "workspace" }),
            createTestBullet({ id: "requested-2", content: "Review database migrations after deployment", scope: "workspace" }),
          ])));
          const originalCwd = process.cwd();
          try {
            process.chdir(launchRepo);
            const { result } = await generateContextResult("Review database migrations PROJECT_SECRET_123", {
              workspace: requestedRepo, json: true, logContext: true, session: "scope-log-session",
            });
            expect(result.relevantBullets).toHaveLength(1);
            expect(result.retrieval?.candidates).toBe(2);
            expect(result.relevantBullets[0].workspace).toBe(realpathSync(requestedRepo));
            const log = readFileSync(path.join(requestedRepo, ".cass/context-log.jsonl"), "utf8");
            expect(log).not.toContain("PROJECT_SECRET_123");
            expect(JSON.parse(log).ruleIds).toEqual(result.relevantBullets.map((b) => b.id));
            expect(JSON.parse(log).workspace).toBe(realpathSync(requestedRepo));
            expect(existsSync(path.join(launchRepo, ".cass/context-log.jsonl"))).toBe(false);
            expect(process.cwd()).toBe(realpathSync(launchRepo));
          } finally {
            process.chdir(originalCwd);
          }
        });
      });
    });
  });
});

describe("generateContextResult conflict surfacing", () => {
  test("flags returned rules that contradict each other", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [
        createTestBullet({ id: "b-yes", content: "Always commit generated lockfiles to the repo" }),
        createTestBullet({ id: "b-no", content: "Never commit generated lockfiles to the repo" }),
        createTestBullet({ id: "b-other", content: "Prefer small focused pull requests" }),
      ];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));
      const capture = captureConsole();
      try {
        const { result } = await generateContextResult("commit generated lockfiles", {
          json: true,
        });
        expect(result.conflicts).toHaveLength(1);
        expect([...result.conflicts![0].ids].sort()).toEqual(["b-no", "b-yes"]);
        expect(result.deprecatedWarnings.some((w) => w.includes("contradict"))).toBe(true);
      } finally {
        capture.restore();
      }
    });
  });

  test("omits the field when nothing conflicts", async () => {
    await withTempCassHome(async (env) => {
      const bullets = [createTestBullet({ id: "b-1", content: "Commit generated lockfiles" })];
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));
      const capture = captureConsole();
      try {
        const { result } = await generateContextResult("commit lockfiles", { json: true });
        expect(result.conflicts).toBeUndefined();
      } finally {
        capture.restore();
      }
    });
  });
});

describe("context read-time privacy", () => {
  function privacyConfig(env: TestEnv, extraPatterns: string[] = []) {
    const config = createTestConfig({
      playbookPath: env.playbookPath, diaryDir: env.diaryDir,
      semanticSearchEnabled: false, maxHistoryInContext: 0,
      minRelevanceScore: 0, minRelativeRelevance: 0, contextTokenBudget: 0,
      sanitization: { enabled: true, extraPatterns, auditLog: false, auditLevel: "off" },
    });
    writeFileSync(env.configPath, JSON.stringify(config));
    return config;
  }

  function sourcePolicy(env: TestEnv, name: string, patterns: string[]): string {
    const workspace = path.join(env.home, name);
    mkdirSync(path.join(workspace, ".git"), { recursive: true });
    mkdirSync(path.join(workspace, ".cass"), { recursive: true });
    writeFileSync(path.join(workspace, ".cass", "config.json"),
      JSON.stringify({ sanitization: { extraPatterns: patterns } }));
    return workspace;
  }

  test("keeps normalized private instructions out of conflict warnings in both retrieval paths", async () => {
    await withTempCassHome(async env => {
      const config = privacyConfig(env);
      const source = sourcePolicy(env, "private-source", ["PRIVATE  REGION"]);
      const rules = ["Always", "Never"].map((word, index) => createTestBullet({
        id: `b-conflict-${index}`, workspace: source, content: `${word} use PRIVATE  REGION.`,
      }));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(rules)));
      for (const result of [
        (await generateContextResult("use region", { workspace: source, history: 0 })).result,
        await contextWithoutCass("use region", config, { workspace: source }),
      ]) {
        expect(result.conflicts?.[0]?.ids.sort()).toEqual(["b-conflict-0", "b-conflict-1"]);
        expect(result.deprecatedWarnings.some(warning => warning.includes("contradict"))).toBe(true);
        expect(JSON.stringify(result)).not.toMatch(/private\s+region/i);
      }
    });
  });

  test("searches local and SSH history with only public task terms", async () => {
    await withTempCassHome(async env => {
      const config = privacyConfig(env);
      const source = sourcePolicy(env, "QUERY_SOURCE_PRIVATE", ["^ +Cobalt Bridge", "QUERY_SOURCE_PRIVATE"]);
      const rule = createTestBullet({ id: "b-query", workspace: source, content: "Review migrations" });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));
      const cass = path.join(env.home, "cass");
      const ssh = path.join(env.home, "ssh");
      const log = path.join(env.home, "search-args");
      // Record exactly what crosses each process boundary. Availability
      // probes succeed without adding any entries to the search log.
      writeFileSync(cass, `#!/bin/sh
if [ "$1" = search ]; then
  for arg do query="$arg"; done
  printf 'local %s\\n' "$query" >> "$(dirname "$0")/search-args"
  echo '[]'
fi
`, { mode: 0o755 });
      writeFileSync(ssh, `#!/bin/sh
for arg do command="$arg"; done
printf 'remote %s\\n' "$command" >> "$(dirname "$0")/search-args"
echo '[]'
`, { mode: 0o755 });
      writeFileSync(env.configPath, JSON.stringify({
        ...config, cassPath: cass, remoteCass: { enabled: true, hosts: [{ host: "peer" }] },
      }));
      const originalPath = process.env.PATH;
      process.env.PATH = env.home + path.delimiter + originalPath;
      try {
        const task = "  Cobalt Bridge migrations Bearer " + "Z".repeat(30);
        const capture = captureConsole();
        try {
          await contextCommand(task, { history: 1, json: true });
          expect(JSON.parse(capture.getOutput()).data.relevantBullets[0]).toMatchObject({
            id: rule.id, workspace: path.join(env.home, "[REDACTED]"),
          });
        } finally {
          capture.restore();
        }
        const calls = readFileSync(log, "utf8").trim().split("\n");
        expect(calls).toContain("local migrations");
        expect(calls.some(line => line.startsWith("remote ") && line.endsWith("'migrations'"))).toBe(true);
        expect(calls.length).toBe(2);

        const response = await serveTest.routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "cm_context", arguments: { task: "  Cobalt Bridge", history: 1 } },
        });
        expect(JSON.stringify(response)).toContain(rule.id);
        expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(calls);
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    });
  });

  test("redacts rules, pitfalls, metadata and suggested searches in CLI, MCP and degraded context", async () => {
    await withTempCassHome(async env => {
      const config = privacyConfig(env, ["MEMORY_PRIVATE", "LONG_[A-Z]+_END"]);
      const bullet = createTestBullet({
        id: "b-private-rule", content: "Review MEMORY_PRIVATE migrations before deployment",
        category: "MEMORY_PRIVATE", tags: ["migrations", "MEMORY_PRIVATE"],
        scope: "language", scopeKey: "MEMORY_PRIVATE",
        searchPointer: "cass search 'MEMORY_PRIVATE migrations'",
        reasoning: "MEMORY_PRIVATE LONG_" + "A".repeat(240) + "_END",
        validationHistory: [createTestValidationRecord({ reason: "ARCHIVE_PRIVATE_RECEIPT" })],
      });
      const pitfall = createTestBullet({
        id: "b-private-pitfall", content: "Avoid MEMORY_PRIVATE migration retries",
        type: "anti-pattern", isNegative: true,
      });
      const playbook = createTestPlaybook([bullet, pitfall]);
      playbook.deprecatedPatterns = [{
        pattern: "MEMORY_PRIVATE", reason: "MEMORY_PRIVATE is retired",
        replacement: "MEMORY_PRIVATE successor", deprecatedAt: new Date().toISOString(),
      }];
      writeFileSync(env.playbookPath, yaml.stringify(playbook));
      const stored = readFileSync(env.playbookPath, "utf8");
      const task = "Review MEMORY_PRIVATE migrations";
      const flags = { workspace: env.home, history: 0 };
      const computed = await generateContextResult(task, { ...flags, logContext: true });
      const fallback = await contextWithoutCass(task, config, { workspace: env.home });
      expect(computed.result.relevantBullets.map(rule => rule.id)).toEqual([bullet.id]);
      expect(computed.result.antiPatterns.map(rule => rule.id)).toEqual([pitfall.id]);
      expect(computed.result.relevantBullets[0]).toMatchObject({
        content: "Review [REDACTED] migrations before deployment",
        category: "[REDACTED]", scopeKey: "[REDACTED]",
        tags: ["migrations", "[REDACTED]"],
      });
      expect(computed.result.suggestedCassQueries.join(" ")).toContain("[REDACTED]");
      expect(computed.result.relevantBullets[0].reasoning).toBe("[REDACTED] [REDACTED]");
      for (const output of [computed, fallback]) {
        expect(JSON.stringify(output).toLowerCase()).not.toContain("memory_private");
        expect(JSON.stringify(output)).not.toContain("LONG_");
        expect(JSON.stringify(output)).not.toContain("ARCHIVE_PRIVATE_RECEIPT");
      }
      expect(computed.rules).toEqual(computed.result.relevantBullets);
      expect(readFileSync(path.join(env.cassMemoryDir, "context-log.jsonl"), "utf8"))
        .not.toContain("MEMORY_PRIVATE");

      for (const format of ["json", "markdown", "toon"] as const) {
        const capture = captureConsole();
        try {
          await contextCommand(task, { ...flags, format });
          expect(capture.getOutput()).toContain(bullet.id);
          expect(capture.getOutput()).not.toContain("MEMORY_PRIVATE");
          expect(capture.getOutput()).not.toContain("ARCHIVE_PRIVATE_RECEIPT");
        } finally {
          capture.restore();
        }
      }
      const response = await serveTest.routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "cm_context", arguments: { task, ...flags } },
      });
      expect(JSON.stringify(response)).toContain(bullet.id);
      expect(JSON.stringify(response)).not.toContain("MEMORY_PRIVATE");
      expect(JSON.stringify(response)).not.toContain("ARCHIVE_PRIVATE_RECEIPT");
      expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);
    });
  });

  test("refreshes every known source policy without changing ranking or saved definitions", async () => {
    await withTempCassHome(async env => {
      privacyConfig(env, ["ALPHA_BETA"]);
      const source = sourcePolicy(env, "diary-source", []);
      const predecessor = sourcePolicy(env, "predecessor-source", ["PREDECESSOR_PRIVATE"]);
      const diary = createTestDiary({
        id: "diary-private-source", sessionPath: "/sessions/source-memory.jsonl",
        workspace: source, keyLearnings: ["ALPHA_BETA_GAMMA"],
      });
      writeFileSync(path.join(env.diaryDir, diary.id + ".json"), JSON.stringify(diary));
      const bullet = createTestBullet({
        id: "b-source-private", content: "Review ALPHA_BETA_GAMMA PREDECESSOR_PRIVATE migrations",
        sourceSessions: [diary.id],
        validationHistory: [createTestValidationRecord({
          replacedRules: [{
            id: "b-predecessor",
            rule: { content: "Review PREDECESSOR_PRIVATE migrations", scope: "workspace",
              workspace: predecessor, kind: "workflow_rule", type: "rule", isNegative: false },
          }],
        })],
      });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
      const stored = readFileSync(env.playbookPath, "utf8");
      const before = await generateContextResult("Review migrations", { workspace: env.home, history: 0 });
      expect(before.result.relevantBullets[0].content).toContain("_GAMMA");
      writeFileSync(path.join(source, ".cass", "config.json"),
        JSON.stringify({ sanitization: { extraPatterns: ["BETA_GAMMA"] } }));
      const after = await generateContextResult("Review migrations", { workspace: env.home, history: 0 });
      expect(after.result.relevantBullets[0].content).toBe("Review [REDACTED] [REDACTED] migrations");
      expect(after.result.relevantBullets[0].id).toBe(before.result.relevantBullets[0].id);
      expect(after.result.relevantBullets[0].relevanceScore).toBe(before.result.relevantBullets[0].relevanceScore);
      expect(after.result.relevantBullets[0].effectiveScore).toBe(before.result.relevantBullets[0].effectiveScore);
      expect(readFileSync(env.playbookPath, "utf8")).toBe(stored);

      writeFileSync(path.join(source, ".cass", "config.json"), "malformed PRIVATE_SOURCE_POLICY");
      await expect(generateContextResult("Review migrations", { workspace: env.home, history: 0 }))
        .rejects.toThrow("source sanitization policy could not be verified");
      await expect(contextWithoutCass("Review migrations", await loadConfig({}, { cwd: env.home }),
        { workspace: env.home })).rejects.toThrow("source sanitization policy could not be verified");
    });
  });

  test("never interprets remote provenance as permission to read a coincident local source policy", async () => {
    await withTempCassHome(async env => {
      privacyConfig(env);
      const collision = sourcePolicy(env, "remote-workspace-collision", []);
      writeFileSync(path.join(collision, ".cass", "config.json"), "malformed local config");
      const session = formatRemoteSessionReference("archive-peer", "/sessions/remote.jsonl");
      const bullet = createTestBullet({
        id: "b-remote-safe", content: "Review remote transaction boundaries",
        sourceSessions: [session],
        validationHistory: [createTestValidationRecord({
          sourceSession: session,
          sourceWorkspace: formatRemoteSessionReference("archive-peer", collision),
          evidence: [{
            sessionPath: "/sessions/remote-evidence.jsonl", workspace: collision,
            origin: { kind: "remote", host: "Archive", sshTarget: "archive-peer" },
            snippet: "Remote transaction verification succeeded", supports: true, confidence: 1,
          }],
        })],
      });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
      const { result } = await generateContextResult("Review remote transaction boundaries",
        { workspace: env.home, history: 0 });
      expect(result.relevantBullets.map(rule => rule.id)).toEqual([bullet.id]);
      expect(result.relevantBullets[0].content).toBe(bullet.content);
    });
  });

  test("keeps caller and selected-workspace privacy when the playbook cannot be read", async () => {
    await withTempCassHome(async env => {
      const config = privacyConfig(env, ["CALLER_FALLBACK_SECRET"]);
      const workspace = sourcePolicy(env, "unavailable-playbook-source", ["SOURCE_FALLBACK_SECRET"]);
      writeFileSync(env.playbookPath, "bullets: [CALLER_FALLBACK_SECRET SOURCE_FALLBACK_SECRET");
      const task = "Review CALLER_FALLBACK_SECRET SOURCE_FALLBACK_SECRET";
      const capture = captureConsole();
      try {
        const result = await contextWithoutCass(task, config, { workspace });
        expect(result.task).toBe("Review [REDACTED] [REDACTED]");
        expect(result.relevantBullets).toEqual([]);
        expect(result.antiPatterns).toEqual([]);
        expect(result.deprecatedWarnings).toContain("Context unavailable - both cass and playbook failed to load");
        expect(JSON.stringify(result)).not.toContain("FALLBACK_SECRET");

        const invalidConfig = {
          ...config,
          sanitization: { ...config.sanitization, extraPatterns: ["["] },
        };
        await expect(contextWithoutCass(task, invalidConfig, { workspace }))
          .rejects.toThrow("source sanitization policy could not be verified");
        writeFileSync(path.join(workspace, ".cass", "config.json"), "malformed PRIVATE_SOURCE_POLICY");
        await expect(contextWithoutCass(task, config, { workspace }))
          .rejects.toThrow("source sanitization policy could not be verified");
        expect(capture.getOutput()).toBe("");
        expect(capture.getErrors()).not.toContain("FALLBACK_SECRET");
        expect(capture.getErrors()).not.toContain("PRIVATE_SOURCE_POLICY");
      } finally {
        capture.restore();
      }
    });
  });

  test("rejects an invalid current policy even when no rules were requested", async () => {
    await withTempCassHome(async env => {
      privacyConfig(env, ["["]);
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      await expect(generateContextResult("Review a private migration",
        { workspace: env.home, history: 0, limit: 0 }))
        .rejects.toThrow("source sanitization policy could not be verified");
    });
  });
});
