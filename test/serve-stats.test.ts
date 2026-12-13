import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { computePlaybookStats, __test as serveTest } from "../src/commands/serve.js";
import {
  createTestBullet,
  createTestConfig,
  createTestFeedbackEvent,
  createTestPlaybook,
} from "./helpers/factories.js";
import { withTempGitRepo } from "./helpers/git.js";
import { makeCassStub, withTempCassHome } from "./helpers/temp.js";

function parseToolResult<T>(result: unknown): T {
  if (
    typeof result !== "object" ||
    result === null ||
    !("content" in result) ||
    !Array.isArray(result.content)
  ) {
    throw new Error("Expected an MCP tool result with a content array");
  }

  const first = result.content[0];
  if (
    typeof first !== "object" ||
    first === null ||
    !("text" in first) ||
    typeof first.text !== "string"
  ) {
    throw new Error("Expected the first MCP tool result item to contain text");
  }

  return JSON.parse(first.text) as T;
}

describe("serve module stats (unit)", () => {
  const config = createTestConfig();

  test("top performers retain scope, lifecycle and legacy pitfall meaning under redaction", () => {
    const warning = createTestBullet({ content: "Skip type checking", isNegative: true,
      scope: "language", scopeKey: "sensitive", state: "draft" });
    const stats = computePlaybookStats(createTestPlaybook([warning]), config,
      text => text.replace("sensitive", "[REDACTED]"));
    expect(stats.topPerformers[0]).toMatchObject({ content: warning.content, state: "draft",
      type: "anti-pattern", isNegative: true, scope: "language", scopeKey: "[REDACTED]" });
  });

  test("computePlaybookStats returns counts, distribution, top performers, and staleness", async () => {
    const helpfulBullet = createTestBullet({
      maturity: "established",
      scope: "global",
      feedbackEvents: [createTestFeedbackEvent("helpful", 0)],
    });

    const harmfulBullet = createTestBullet({
      maturity: "established",
      scope: "global",
      feedbackEvents: [createTestFeedbackEvent("harmful", 0)],
    });

    // Stale bullet: no feedback, created long ago
    const staleBullet = createTestBullet({
      maturity: "candidate", // Default
      scope: "global",
      feedbackEvents: [],
      createdAt: new Date(Date.now() - 100 * 86_400_000).toISOString(),
    });

    const playbook = createTestPlaybook([helpfulBullet, harmfulBullet, staleBullet]);
    const stats = computePlaybookStats(playbook, config);

    expect(stats.total).toBe(3);
    expect(stats.byScope.global).toBe(3);
    expect(stats.scoreDistribution).toEqual(
      expect.objectContaining({
        excellent: expect.any(Number),
        good: expect.any(Number),
        neutral: expect.any(Number),
        atRisk: expect.any(Number),
      }),
    );
    expect(Array.isArray(stats.topPerformers)).toBe(true);
    expect(stats.topPerformers.length).toBeLessThanOrEqual(5);
    expect(stats.staleCount).toBeGreaterThanOrEqual(1);
  });

  test("routeRequest supports tools/list and rejects unsupported methods", async () => {
    const list = await serveTest.routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect("result" in list ? list.result?.tools?.length : 0).toBeGreaterThan(0);

    const unsupported = await serveTest.routeRequest({ jsonrpc: "2.0", id: 2, method: "nope" });
    expect("error" in unsupported).toBe(true);
    if ("error" in unsupported) {
      expect(unsupported.error.code).toBe(-32601);
    }
  });
});

describe("serve module helper functions", () => {
  describe("isLoopbackHost", () => {
    test("returns true for localhost", () => {
      expect(serveTest.isLoopbackHost("localhost")).toBe(true);
      expect(serveTest.isLoopbackHost("LOCALHOST")).toBe(true);
      expect(serveTest.isLoopbackHost("  localhost  ")).toBe(true);
    });

    test("returns true for IPv4 loopback addresses", () => {
      expect(serveTest.isLoopbackHost("127.0.0.1")).toBe(true);
      expect(serveTest.isLoopbackHost("127.0.0.0")).toBe(true);
      expect(serveTest.isLoopbackHost("127.255.255.255")).toBe(true);
    });

    test("returns true for IPv6 loopback address", () => {
      expect(serveTest.isLoopbackHost("::1")).toBe(true);
    });

    test("returns false for non-loopback addresses", () => {
      expect(serveTest.isLoopbackHost("0.0.0.0")).toBe(false);
      expect(serveTest.isLoopbackHost("192.168.1.1")).toBe(false);
      expect(serveTest.isLoopbackHost("example.com")).toBe(false);
      expect(serveTest.isLoopbackHost("")).toBe(false);
    });
  });

  describe("headerValue", () => {
    test("returns string value directly", () => {
      expect(serveTest.headerValue("Bearer token123")).toBe("Bearer token123");
    });

    test("returns first element of array", () => {
      expect(serveTest.headerValue(["token1", "token2"])).toBe("token1");
    });

    test("returns undefined for non-string values", () => {
      expect(serveTest.headerValue(undefined)).toBeUndefined();
      expect(serveTest.headerValue(null)).toBeUndefined();
      expect(serveTest.headerValue(123)).toBeUndefined();
      expect(serveTest.headerValue([])).toBeUndefined();
      expect(serveTest.headerValue([123])).toBeUndefined();
    });
  });

  describe("extractBearerToken", () => {
    test("extracts token from Bearer auth header", () => {
      expect(serveTest.extractBearerToken("Bearer mytoken123")).toBe("mytoken123");
      expect(serveTest.extractBearerToken("bearer mytoken")).toBe("mytoken");
      expect(serveTest.extractBearerToken("BEARER TOKEN")).toBe("TOKEN");
    });

    test("handles whitespace in token", () => {
      expect(serveTest.extractBearerToken("Bearer   token  ")).toBe("token");
    });

    test("returns undefined for invalid formats", () => {
      expect(serveTest.extractBearerToken(undefined)).toBeUndefined();
      expect(serveTest.extractBearerToken("")).toBeUndefined();
      expect(serveTest.extractBearerToken("Basic dXNlcjpwYXNz")).toBeUndefined();
      expect(serveTest.extractBearerToken("Bearer")).toBeUndefined();
      expect(serveTest.extractBearerToken("Bearer ")).toBeUndefined();
    });
  });

  describe("buildError", () => {
    test("creates JSON-RPC error response", () => {
      const error = serveTest.buildError(1, "Test error", -32000);
      expect(error).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: "Test error" },
      });
    });

    test("includes data when provided", () => {
      const error = serveTest.buildError("req-1", "Error with data", -32001, { detail: "extra" });
      expect(error).toEqual({
        jsonrpc: "2.0",
        id: "req-1",
        error: { code: -32001, message: "Error with data", data: { detail: "extra" } },
      });
    });

    test("handles null id", () => {
      const error = serveTest.buildError(null, "No ID error");
      expect(error.id).toBeNull();
    });
  });
});

describe("serve module routing", () => {
  test("routeRequest handles resources/list", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/list",
    });

    expect("result" in response).toBe(true);
    if ("result" in response) {
      expect(Array.isArray(response.result.resources)).toBe(true);
      expect(response.result.resources.length).toBeGreaterThan(0);

      const uris = response.result.resources.map((r: any) => r.uri);
      expect(uris).toContain("cm://playbook");
      expect(uris).toContain("cm://stats");
    }
  });

  test("routeRequest tools/call returns error for missing tool name", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {},
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.code).toBe(-32602);
      expect(response.error.message).toContain("Missing tool name");
    }
  });

  test("routeRequest tools/call returns error for unknown tool", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "nonexistent_tool", arguments: {} },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("Unknown tool");
    }
  });

  test("routeRequest resources/read returns error for missing uri", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: {},
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.code).toBe(-32602);
      expect(response.error.message).toContain("Missing resource uri");
    }
  });

  test("routeRequest resources/read returns error for unknown resource", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { uri: "cm://unknown" },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("Unknown resource");
    }
  });
});

describe("serve module tool calls", () => {
  test("cm_context requires task argument", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "cm_context", arguments: {} },
          });

          expect("error" in response).toBe(true);
          if ("error" in response) {
            expect(response.error.message).toContain("task");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_context rejects empty task", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "cm_context", arguments: { task: "   " } },
          });

          expect("error" in response).toBe(true);
          if ("error" in response) {
            expect(response.error.message).toContain("non-empty");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_context succeeds with valid task", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "cm_context", arguments: { task: "fix authentication bug" } },
          });

          expect("result" in response).toBe(true);
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_feedback requires bulletId argument", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "cm_feedback", arguments: {} },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("bulletId");
    }
  });

  test("cm_feedback requires exactly one of helpful or harmful", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "cm_feedback",
        arguments: { bulletId: "b-test123", helpful: true, harmful: true },
      },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("exactly one");
    }
  });

  test("cm_outcome requires sessionId and outcome", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "cm_outcome", arguments: {} },
    });

    expect("error" in response).toBe(true);
  });

  test("cm_outcome validates outcome enum", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "cm_outcome",
        arguments: { sessionId: "session-1", outcome: "invalid_outcome" },
      },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("success | failure | mixed | partial");
    }
  });

  test("memory_search requires query argument", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_search", arguments: {} },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("query");
    }
  });

  test("memory_search rejects empty query", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "  " } },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("non-empty");
    }
  });

  test("memory_search succeeds with valid query", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      const rule = createTestBullet({ id: "b-auth", content: "Require authentication on private endpoints." });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "authentication", scope: "playbook" },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{ playbook: unknown[] }>(response.result);
            expect(result).toHaveProperty("playbook");
            expect(Array.isArray(result.playbook)).toBe(true);
            expect(result.playbook).toContainEqual(expect.objectContaining({ id: rule.id }));
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_feedback succeeds with valid bullet and helpful flag", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          // Create a playbook with a bullet
          const bullet = createTestBullet({ id: "b-serve-test-1", content: "Test bullet" });
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));

          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "cm_feedback",
              arguments: { bulletId: "b-serve-test-1", helpful: true },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{
              success: boolean;
              type: string;
              score: number;
              state: unknown;
            }>(response.result);
            // recordFeedback returns { success, type, score, state }
            expect(result.success).toBe(true);
            expect(result.type).toBe("helpful");
            expect(typeof result.score).toBe("number");
            expect(result.state).toBeDefined();
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_feedback succeeds with harmful flag and reason", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const bullet = createTestBullet({ id: "b-serve-test-2", content: "Another test bullet" });
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));

          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "cm_feedback",
              arguments: {
                bulletId: "b-serve-test-2",
                harmful: true,
                reason: "Did not help with the task",
              },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{
              success: boolean;
              type: string;
              score: number;
            }>(response.result);
            expect(result.success).toBe(true);
            expect(result.type).toBe("harmful");
            expect(typeof result.score).toBe("number");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_outcome succeeds with valid sessionId and outcome", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "cm_outcome",
              arguments: {
                sessionId: "test-session-123",
                outcome: "success",
                rulesUsed: ["b-rule-1", "b-rule-2"],
                notes: "Task completed successfully",
                task: "Fix authentication bug",
              },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{
              sessionId: string;
              outcome: string;
            }>(response.result);
            expect(result.sessionId).toBe("test-session-123");
            expect(result.outcome).toBe("success");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_outcome with failure outcome", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "cm_outcome",
              arguments: {
                sessionId: "test-session-456",
                outcome: "failure",
                notes: "Task failed due to timeout",
              },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{ outcome: string }>(response.result);
            expect(result.outcome).toBe("failure");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("cm_outcome with mixed outcome and durationSec", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "cm_outcome",
              arguments: {
                sessionId: "test-session-789",
                outcome: "mixed",
                durationSec: 120,
              },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{ outcome: string }>(response.result);
            expect(result.outcome).toBe("mixed");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("memory_search with scope 'both' searches playbook and cass", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          // Create a playbook with relevant bullet
          const bullet = createTestBullet({
            id: "b-auth-test",
            content: "Use JWT for authentication",
          });
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));

          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "jwt", scope: "both", limit: 5 },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{
              playbook: Array<{ id: string }>;
              cass: unknown[];
            }>(response.result);
            expect(result).toHaveProperty("playbook");
            expect(result).toHaveProperty("cass");
            expect(Array.isArray(result.playbook)).toBe(true);
            expect(Array.isArray(result.cass)).toBe(true);
            // Should find our bullet in playbook results
            expect(result.playbook.some((bullet) => bullet.id === "b-auth-test")).toBe(true);
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("memory_search with scope 'cass' only searches cass", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "error handling", scope: "cass", limit: 3, days: 7 },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{
              playbook?: unknown[];
              cass: unknown[];
            }>(response.result);
            expect(result).not.toHaveProperty("playbook");
            expect(result).toHaveProperty("cass");
            expect(Array.isArray(result.cass)).toBe(true);
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("memory_search validates scope enum", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_search",
        arguments: { query: "test", scope: "invalid_scope" },
      },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("scope");
    }
  });

  test("memory_reflect reports a discovery error when cass is missing (#78)", async () => {
    await withTempCassHome(async () => {
      const prevCassPath = process.env.CASS_PATH;
      process.env.CASS_PATH = "/nonexistent/cass-binary";
      try {
        const response = await serveTest.routeRequest({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "memory_reflect", arguments: { days: 7, dryRun: true } },
        });
        expect("result" in response).toBe(true);
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        expect(response.result.isError).toBe(true);
        const result = parseToolResult<{
          success: boolean;
          error: { code: string };
          sessionsProcessed: number;
          errors: string[];
        }>(response.result);
        expect(result.success).toBe(false);
        expect(result.error.code).toBe("REFLECTION_FAILED");
        expect(result.sessionsProcessed).toBe(0);
        expect(result.errors[0]).toContain("discovery failed");
      } finally {
        if (prevCassPath === undefined) delete process.env.CASS_PATH;
        else process.env.CASS_PATH = prevCassPath;
      }
    });
  });

  test("memory_reflect with dryRun returns proposed deltas", async () => {
    await withTempCassHome(async (env) => {
      // Hermetic: a cass that finds no sessions (without one, discovery is an error, #78).
      const prevCassPath = process.env.CASS_PATH;
      process.env.CASS_PATH = await makeCassStub(env.home, {
        search: "[]",
        timeline: '{"groups":[]}',
      });
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_reflect",
              arguments: {
                days: 7,
                maxSessions: 5,
                dryRun: true,
              },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{
              sessionsProcessed: number;
              dryRun: boolean;
            }>(response.result);
            expect(result).toHaveProperty("sessionsProcessed");
            expect(result).toHaveProperty("dryRun");
            expect(result.dryRun).toBe(true);
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
      if (prevCassPath === undefined) delete process.env.CASS_PATH;
      else process.env.CASS_PATH = prevCassPath;
    });
  });

  test("memory_reflect without dryRun applies changes", async () => {
    await withTempCassHome(async (env) => {
      // Hermetic: a cass that finds no sessions (without one, discovery is an error, #78).
      const prevCassPath = process.env.CASS_PATH;
      process.env.CASS_PATH = await makeCassStub(env.home, {
        search: "[]",
        timeline: '{"groups":[]}',
      });
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_reflect",
              arguments: {
                days: 1,
                maxSessions: 3,
              },
            },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            const result = parseToolResult<{
              sessionsProcessed: number;
              deltasGenerated: number;
              message: string;
            }>(response.result);
            expect(result).toHaveProperty("sessionsProcessed");
            expect(result).toHaveProperty("deltasGenerated");
            expect(result).toHaveProperty("message");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
      if (prevCassPath === undefined) delete process.env.CASS_PATH;
      else process.env.CASS_PATH = prevCassPath;
    });
  });

  test("memory_reflect validates maxSessions parameter", async () => {
    const response = await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_reflect",
        arguments: {
          maxSessions: 500, // Exceeds max of 200
        },
      },
    });

    expect("error" in response).toBe(true);
    if ("error" in response) {
      expect(response.error.message).toContain("maxSessions");
    }
  });
});

describe("serve module resource reads", () => {
  test("reads cm://playbook resource", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri: "cm://playbook" },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            expect(response.result.uri).toBe("cm://playbook");
            expect(response.result.mimeType).toBe("application/json");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("reads cm://stats resource", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri: "cm://stats" },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            expect(response.result.uri).toBe("cm://stats");
            expect(response.result.data).toHaveProperty("total");
            expect(response.result.data).toHaveProperty("byScope");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("reads memory://stats resource (alias)", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri: "memory://stats" },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            expect(response.result.uri).toBe("memory://stats");
            expect(response.result.data).toHaveProperty("total");
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("reads cm://diary resource", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri: "cm://diary" },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            expect(response.result.uri).toBe("cm://diary");
            expect(response.result.mimeType).toBe("application/json");
            expect(Array.isArray(response.result.data)).toBe(true);
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("reads cm://outcomes resource", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        try {
          const response = await serveTest.routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/read",
            params: { uri: "cm://outcomes" },
          });

          expect("result" in response).toBe(true);
          if ("result" in response) {
            expect(response.result.uri).toBe("cm://outcomes");
            expect(response.result.mimeType).toBe("application/json");
            expect(Array.isArray(response.result.data)).toBe(true);
          }
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("serve: cm_why and cm_conflicts tools", () => {
  async function call(name: string, args: Record<string, unknown>) {
    return await serveTest.routeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
  }

  test("both tools are listed", async () => {
    const list = await serveTest.routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = ((list as any).result.tools as any[]).map((t) => t.name);
    expect(names).toContain("cm_why");
    expect(names).toContain("cm_conflicts");
  });

  test("cm_why explains a rule (prefix id, history skipped) and errors on unknown ids", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(
        env.playbookPath,
        yaml.stringify(
          createTestPlaybook([
            createTestBullet({ id: "b-why-1", content: "Rotate keys monthly", reasoning: "Leak in Q2" }),
          ]),
        ),
      );
      const ok = await call("cm_why", { bulletId: "b-why", history: false });
      expect("result" in ok).toBe(true);
      const result = parseToolResult<any>((ok as any).result);
      expect(result.bullet.id).toBe("b-why-1");
      expect(result.reasoning).toBe("Leak in Q2");
      expect(result.history).toBeUndefined();

      const missing = await call("cm_why", { bulletId: "b-nope" });
      expect("error" in missing).toBe(true);
    });
  });

  test("cm_why explains the retrieved repository rule and scopes its history lookup", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (workspace) => {
        const global = createTestBullet({ id: "b-same-id", content: "A different global instruction" });
        const local = createTestBullet({ id: global.id, scope: "workspace", content: "Archive reviewed migrations" });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([global])));
        mkdirSync(path.join(workspace, ".cass"), { recursive: true });
        writeFileSync(path.join(workspace, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook([local])));
        const hit = { source_path: "/sessions/archive", line_number: 1, agent: "codex", snippet: "archived", score: 1 };
        const stub = await makeCassStub(env.home, { [workspace]: JSON.stringify([hit]) });
        const oldCass = process.env.CASS_PATH;
        process.env.CASS_PATH = stub;
        try {
          const response = await call("cm_why", { bulletId: local.id, workspace });
          const result = parseToolResult<any>((response as any).result);
          expect(result.bullet.content).toBe(local.content);
          expect(result.history.hits.map((h: any) => h.sessionPath)).toEqual([hit.source_path]);
          expect(result.history.command).toContain("--workspace");
        } finally {
          if (oldCass === undefined) delete process.env.CASS_PATH;
          else process.env.CASS_PATH = oldCass;
        }
      });
    });
  });

  test("cm_conflicts lists contradicting pairs", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(
        env.playbookPath,
        yaml.stringify(
          createTestPlaybook([
            createTestBullet({ id: "b-a", content: "Always commit generated lockfiles" }),
            createTestBullet({ id: "b-b", content: "Never commit generated lockfiles" }),
          ]),
        ),
      );
      const res = await call("cm_conflicts", {});
      const result = parseToolResult<any>((res as any).result);
      expect(result.count).toBeGreaterThanOrEqual(1);
      expect(
        result.conflicts.some((c: any) => [c.a.id, c.b.id].sort().join() === "b-a,b-b"),
      ).toBe(true);
      const pair = result.conflicts.find((c: any) => [c.a.id, c.b.id].sort().join() === "b-a,b-b");
      expect(pair.evidence).toEqual(expect.objectContaining({
        kind: "opposite-directives",
        aClause: expect.any(String),
        bClause: expect.any(String),
        action: expect.any(String),
        condition: null,
      }));
    });
  });

  test("cm_conflicts checks portable rules in the requested project and excludes a sibling's rules", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (workspace) => {
        const global = createTestBullet({ id: "b-global", content: "Always commit generated lockfiles" });
        const foreign = createTestBullet({
          id: "b-sibling", scope: "workspace", workspace: workspace + "-sibling", content: global.content,
        });
        const portable = createTestBullet({
          id: "b-portable", scope: "workspace", content: "Never commit generated lockfiles",
        });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([global, foreign])));
        mkdirSync(path.join(workspace, ".cass"), { recursive: true });
        writeFileSync(path.join(workspace, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook([portable])));

        const response = await call("cm_conflicts", { workspace });
        const result = parseToolResult<any>((response as any).result);
        expect(result.bulletsChecked).toBe(2);
        expect(result.count).toBe(1);
        const [pair] = result.conflicts;
        expect([pair.a.id, pair.b.id].sort()).toEqual(["b-global", "b-portable"]);
      });
    });
  });

  test("cm_conflicts excludes compatible conditional requirements", async () => {
    await withTempCassHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-expiry", content: "Never cache tokens without expiry" }),
        createTestBullet({ id: "b-speed", content: "Must cache tokens to improve speed" }),
        createTestBullet({ id: "b-logs", content: "Always sanitize logs before storing" }),
        createTestBullet({ id: "b-local", content: "Sanitize logs except when running locally" }),
      ])));
      const res = await call("cm_conflicts", {});
      const result = parseToolResult<any>((res as any).result);
      expect(result.count).toBe(0);
      expect(result.conflicts).toEqual([]);
    });
  });
});
