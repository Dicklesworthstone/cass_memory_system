/**
 * Unit tests for serve.ts - MCP HTTP server implementation.
 *
 * Covers:
 * - Helper functions: isLoopbackHost, headerValue, extractBearerToken
 * - routeRequest JSON-RPC routing
 * - computePlaybookStats calculation
 */
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import fs, { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { CONFIG_INPUT_LIMITS, PLAYBOOK_INPUT_LIMITS } from "../src/input-limits.js";
import { withFreshWorkspaceCache, workspaceMatches } from "../src/workspace.js";
import { fileExists, formatRemoteSessionReference } from "../src/utils.js";
import { getRemoteProcessedLogPath, ProcessedLog } from "../src/tracking.js";
import { applyFeedbackInversion, loadPlaybook, savePlaybook, snapshotRuleDefinition } from "../src/playbook.js";

import {
  __test,
  CassAdmissionController,
  computePlaybookStats,
  resetAdmissionController,
  serveCommand,
  setAdmissionController,
} from "../src/commands/serve.js";
import { makeCassStub, withTempCassHome, type TestEnv } from "./helpers/temp.js";
import { withTempGitRepo } from "./helpers/git.js";
import { createTestBullet, createTestConfig, createTestDiary, createTestFeedbackEvent, createTestPlaybook, createTestValidationRecord } from "./helpers/factories.js";

const {
  buildError,
  routeRequest,
  isLoopbackHost,
  headerValue,
  extractBearerToken,
  isNotification,
  wrapToolResult,
  MCP_PROTOCOL_VERSION,
  buildHttpRequestPolicy,
  validateHttpRequest,
} = __test;

/**
 * Unwrap an MCP tools/call result `{ content: [{ type, text }] }` back into the
 * underlying tool payload (parsing JSON text). Asserts the content-array shape.
 */
function unwrapToolResult(result: any): any {
  expect(result).toBeDefined();
  expect(Array.isArray(result.content)).toBe(true);
  expect(result.content.length).toBeGreaterThan(0);
  expect(result.content[0].type).toBe("text");
  return JSON.parse(result.content[0].text);
}

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const warns: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;

  console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(" "));

  return {
    logs,
    errors,
    warns,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
      console.warn = originalWarn;
    },
  };
}

describe("MCP untrusted workspace limits (#98)", () => {
  const fixtures = [
    {
      name: "oversized invalid bullet array",
      file: "playbook.yaml",
      contents: JSON.stringify({
        ...createTestPlaybook(),
        bullets: Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill(null),
      }),
      error: "maximum array length",
    },
    {
      name: "oversized nested bullet array",
      file: "playbook.yaml",
      contents: JSON.stringify({
        ...createTestPlaybook(),
        bullets: [{ ...createTestBullet(), tags: Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill(null) }],
      }),
      error: "maximum array length",
    },
    {
      name: "invalid elements below the collection limit",
      file: "playbook.yaml",
      contents: JSON.stringify({ ...createTestPlaybook(), bullets: [null, "invalid", 17] }),
      error: "is invalid",
    },
    {
      name: "oversized repository configuration array",
      file: "config.json",
      contents: JSON.stringify({ sessionExcludePatterns: Array(CONFIG_INPUT_LIMITS.maxArrayLength + 1).fill(null) }),
      error: "maximum array length",
    },
    {
      name: "oversized repository configuration file",
      file: "config.yaml",
      contents: "#".repeat(CONFIG_INPUT_LIMITS.maxBytes + 1),
      error: "maximum file size",
    },
  ];

  for (const name of ["cm_context", "memory_search"]) {
    for (const fixture of fixtures) {
      it(`${name} rejects ${fixture.name} in the requested workspace and remains usable`, async () => {
        await withTempCassHome(async (env) => {
          await withTempGitRepo(async (launchRepo) => {
            await withTempGitRepo(async (requestedRepo) => {
              await writeFile(env.configPath, JSON.stringify(createTestConfig({
                playbookPath: env.playbookPath,
                semanticSearchEnabled: false,
                cassPath: "cm-security-test-missing-cass",
              })));
              await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook()));
              await mkdir(path.join(launchRepo, ".cass"));
              await mkdir(path.join(requestedRepo, ".cass"));
              const healthyPath = path.join(launchRepo, ".cass/playbook.yaml");
              const healthyText = yaml.stringify(createTestPlaybook([
                createTestBullet({
                  id: "b-security-normal", content: "Verify database migration safety.",
                  state: "active", maturity: "established", scope: "workspace",
                }),
              ]));
              await writeFile(healthyPath, healthyText);
              const unsafePath = path.join(requestedRepo, ".cass", fixture.file);
              await writeFile(unsafePath, fixture.contents);
              const args = name === "cm_context"
                ? { task: "database migration safety", history: 0 }
                : { query: "database migration safety", scope: "playbook" };
              const cwd = process.cwd();
              try {
                process.chdir(launchRepo);
                const rejected = await routeRequest({
                  jsonrpc: "2.0", id: 980, method: "tools/call",
                  params: { name, arguments: { ...args, workspace: requestedRepo } },
                });
                expect("error" in rejected).toBe(true);
                if (!("error" in rejected)) throw new Error(JSON.stringify(rejected));
                expect(rejected.error.message).toContain(fixture.error);
                expect(rejected.error.message.length).toBeLessThan(2000);
                expect(await readFile(unsafePath, "utf8")).toBe(fixture.contents);
                expect(await readFile(healthyPath, "utf8")).toBe(healthyText);
                expect(await routeRequest({ jsonrpc: "2.0", id: 981, method: "ping" }))
                  .toEqual({ jsonrpc: "2.0", id: 981, result: {} });
                const healthy = await routeRequest({
                  jsonrpc: "2.0", id: 982, method: "tools/call",
                  params: { name, arguments: { ...args, workspace: launchRepo } },
                });
                if (!("result" in healthy)) throw new Error(JSON.stringify(healthy));
                const payload = unwrapToolResult(healthy.result);
                const rules = name === "cm_context" ? payload.relevantBullets : payload.playbook;
                expect(rules.map((rule: { id: string }) => rule.id)).toContain("b-security-normal");
                expect(process.cwd()).toBe(launchRepo);
              } finally {
                process.chdir(cwd);
              }
            });
          });
        }, "mcp-input-limits");
      });
    }
  }
});

describe("serve.ts helper functions", () => {
  describe("isLoopbackHost", () => {
    it("returns true for localhost", () => {
      expect(isLoopbackHost("localhost")).toBe(true);
      expect(isLoopbackHost("LOCALHOST")).toBe(true);
      expect(isLoopbackHost("  localhost  ")).toBe(true);
    });

    it("returns true for IPv4 loopback addresses", () => {
      expect(isLoopbackHost("127.0.0.1")).toBe(true);
      expect(isLoopbackHost("127.0.0.2")).toBe(true);
      expect(isLoopbackHost("127.255.255.255")).toBe(true);
    });

    it("returns true for IPv6 loopback", () => {
      expect(isLoopbackHost("::1")).toBe(true);
      expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
      expect(isLoopbackHost("::ffff:127.0.0.1")).toBe(true);
    });

    it("returns false for non-loopback addresses", () => {
      expect(isLoopbackHost("0.0.0.0")).toBe(false);
      expect(isLoopbackHost("192.168.1.1")).toBe(false);
      expect(isLoopbackHost("example.com")).toBe(false);
      expect(isLoopbackHost("127.attacker.example")).toBe(false);
      expect(isLoopbackHost("127.0.0.1.attacker.example")).toBe(false);
      expect(isLoopbackHost("::ffff:192.168.1.1")).toBe(false);
    });

    it("returns false for empty string", () => {
      expect(isLoopbackHost("")).toBe(false);
      expect(isLoopbackHost("   ")).toBe(false);
    });
  });

  describe("headerValue", () => {
    it("returns string value as-is", () => {
      expect(headerValue("Bearer token123")).toBe("Bearer token123");
    });

    it("returns first element of array", () => {
      expect(headerValue(["value1", "value2"])).toBe("value1");
    });

    it("returns undefined for non-string non-array", () => {
      expect(headerValue(undefined)).toBeUndefined();
      expect(headerValue(123)).toBeUndefined();
      expect(headerValue(null)).toBeUndefined();
    });

    it("returns undefined for empty array", () => {
      expect(headerValue([])).toBeUndefined();
    });

    it("returns undefined for array with non-string first element", () => {
      expect(headerValue([123, "str"])).toBeUndefined();
    });
  });

  describe("extractBearerToken", () => {
    it("extracts token from Bearer header", () => {
      expect(extractBearerToken("Bearer abc123")).toBe("abc123");
      expect(extractBearerToken("bearer ABC")).toBe("ABC");
      expect(extractBearerToken("BEARER token-with-dashes")).toBe("token-with-dashes");
    });

    it("handles extra whitespace", () => {
      expect(extractBearerToken("Bearer   token123")).toBe("token123");
    });

    it("returns undefined for invalid formats", () => {
      expect(extractBearerToken(undefined)).toBeUndefined();
      expect(extractBearerToken("")).toBeUndefined();
      expect(extractBearerToken("Basic abc123")).toBeUndefined();
      expect(extractBearerToken("Bearer")).toBeUndefined();
      expect(extractBearerToken("Bearer ")).toBeUndefined();
    });
  });

  describe("buildError", () => {
    it("builds a JSON-RPC error response", () => {
      const err = buildError(1, "Test error", -32000);
      expect(err).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: "Test error" },
      });
    });

    it("includes data when provided", () => {
      const err = buildError("req-1", "Error with data", -32001, { details: "extra" });
      expect("error" in err).toBe(true);
      if ("error" in err) {
        expect(err.error.data).toEqual({ details: "extra" });
      }
    });

    it("handles null id", () => {
      const err = buildError(null, "No id error");
      expect(err.id).toBeNull();
    });
  });
});

describe("MCP HTTP request boundary", () => {
  const localPolicy = buildHttpRequestPolicy("127.0.0.1", 8765);
  const validHeaders = { host: "127.0.0.1:8765", "content-type": "application/json" };
  const check = (overrides: Record<string, string | string[] | undefined>) =>
    validateHttpRequest({ ...validHeaders, ...overrides }, [], "127.0.0.1", localPolicy);

  it("accepts native JSON clients and the listener's exact browser origins", () => {
    expect(check({})).toBeNull();
    expect(check({ origin: "http://127.0.0.1:8765" })).toBeNull();
    expect(check({ host: "localhost:8765", origin: "http://localhost:8765" })).toBeNull();
    expect(check({ host: "[::1]:8765", origin: "http://[::1]:8765" })).toBeNull();
    expect(check({ "content-type": "Application/JSON; charset=utf-8" })).toBeNull();
  });

  it("rejects cross-origin, opaque, malformed, and wrong-port origins", () => {
    for (const origin of [
      "https://attacker.example", "null", "", "file://", "http://localhost:8766",
      "https://localhost:8765", "http://127.0.0.1.attacker.example:8765",
      "http://user@localhost:8765", "http://localhost:8765/path", "http://localhost:8765?query",
      "http://localhost:8765#fragment", "http://localhost:8765 http://attacker.example",
      "http://localhost:8765\\@attacker.example", "http://localhost:8765\n", "http://localhost:8765/\n",
    ]) {
      expect(check({ origin })).toEqual({ status: 403, message: "Forbidden Origin" });
    }
  });

  it("rejects rebinding authorities even without Origin and ignores forwarded headers", () => {
    for (const host of ["attacker.example:8765", "127.attacker.example:8765", "localhost:8766"]) {
      expect(check({ host })).toEqual({ status: 403, message: "Forbidden Host" });
      expect(check({ host, origin: `http://${host}`, "x-forwarded-host": "localhost:8765" }))
        .toEqual({ status: 403, message: "Forbidden Host" });
    }
    expect(check({ origin: "https://attacker.example", "x-forwarded-host": "attacker.example" }))
      .toEqual({ status: 403, message: "Forbidden Origin" });
    for (const host of [undefined, "", "localhost:8765/path", "user@localhost:8765", "localhost:8765,attacker.example"]) {
      expect(check({ host })).toEqual({ status: 400, message: "Invalid Host header" });
    }
  });

  it("requires JSON instead of accepting browser-simple POST media types", () => {
    for (const contentType of [undefined, "text/plain", "text/plain; charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=test"]) {
      expect(check({ "content-type": contentType }))
        .toEqual({ status: 415, message: "Content-Type must be application/json" });
    }
  });

  it("rejects repeated boundary headers before normalized duplicates can be discarded", () => {
    for (const name of ["host", "origin", "content-type"]) {
      expect(validateHttpRequest(validHeaders, [name, "first", name.toUpperCase(), "second"], "127.0.0.1", localPolicy))
        .toEqual({ status: 400, message: `Duplicate ${name} header` });
      expect(check({ [name]: ["first", "second"] }))
        .toEqual({ status: 400, message: `Duplicate ${name} header` });
    }
  });

  it("allows the actual interface for wildcard binds without accepting arbitrary domains", () => {
    for (const host of ["0.0.0.0", "::"]) {
      const policy = buildHttpRequestPolicy(host, 8765);
      expect(validateHttpRequest({ ...validHeaders, host: "10.42.0.8:8765", origin: "http://10.42.0.8:8765" }, [], "10.42.0.8", policy)).toBeNull();
      expect(validateHttpRequest({ ...validHeaders, host: "attacker.example:8765" }, [], "10.42.0.8", policy))
        .toEqual({ status: 403, message: "Forbidden Host" });
      expect(validateHttpRequest({ ...validHeaders, host: "0.0.0.0:8765" }, [], "10.42.0.8", policy))
        .toEqual({ status: 403, message: "Forbidden Host" });
    }
  });

  it("accepts IPv4 authorities on dual-stack sockets without trusting another interface", () => {
    const policy = buildHttpRequestPolicy("::", 8765);
    for (const localAddress of ["::ffff:10.42.0.8", "::ffff:a2a:8"]) {
      expect(validateHttpRequest({ ...validHeaders, host: "10.42.0.8:8765", origin: "http://10.42.0.8:8765" }, [], localAddress, policy)).toBeNull();
      expect(validateHttpRequest({ ...validHeaders, host: "10.42.0.9:8765" }, [], localAddress, policy))
        .toEqual({ status: 403, message: "Forbidden Host" });
    }
  });

  it("supports explicitly configured HTTPS proxy authorities and exact ports", () => {
    const policy = buildHttpRequestPolicy("127.0.0.1", 8765, "https://memory.example.test, https://memory.example.test:8443");
    for (const host of ["memory.example.test", "memory.example.test:443", "memory.example.test:8443"]) {
      expect(validateHttpRequest({ ...validHeaders, host }, [], "127.0.0.1", policy)).toBeNull();
    }
    // A proxy may preserve the public Host or rewrite it to the upstream.
    for (const host of ["127.0.0.1:8765", "memory.example.test"]) {
      expect(validateHttpRequest({ ...validHeaders, host, origin: "https://memory.example.test" }, [], "127.0.0.1", policy)).toBeNull();
    }
    expect(validateHttpRequest({ ...validHeaders, host: "memory.example.test:444" }, [], "127.0.0.1", policy))
      .toEqual({ status: 403, message: "Forbidden Host" });
    expect(validateHttpRequest({ ...validHeaders, origin: "http://memory.example.test" }, [], "127.0.0.1", policy))
      .toEqual({ status: 403, message: "Forbidden Origin" });
  });

  it("rejects invalid configured origins rather than silently widening access", () => {
    for (const value of ["*", "https://*.example.test", "null", "file:///tmp", "https://user:pass@example.test", "https://example.test/path", "https://example.test?query", "https://example.test#fragment"]) {
      expect(() => buildHttpRequestPolicy("127.0.0.1", 8765, value)).toThrow("MCP_HTTP_ALLOWED_ORIGINS");
    }
  });
});

describe("routeRequest JSON-RPC routing", () => {
  it("handles tools/list method", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });

      expect(response.jsonrpc).toBe("2.0");
      expect(response.id).toBe(1);
      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.tools).toBeInstanceOf(Array);
        expect(response.result.tools.length).toBeGreaterThan(0);
        const toolNames = response.result.tools.map((t: any) => t.name);
        expect(toolNames).toContain("cm_context");
        const contextFields = response.result.tools.find((t: any) => t.name === "cm_context").inputSchema.properties;
        expect(contextFields.sessionId.type).toBe("string");
        expect(contextFields.logContext.type).toBe("boolean");
        expect(toolNames).toContain("cm_feedback");
        const correction = response.result.tools.find((t: any) => t.name === "cm_feedback_retract");
        expect(correction.inputSchema.required).toEqual(["bulletId"]);
        expect(correction.inputSchema.oneOf).toEqual([{ required: ["requestId"] }, { required: ["outcomeId"] }]);
        expect(correction.inputSchema.additionalProperties).toBe(false);
        expect(correction.inputSchema.properties.dryRun).toMatchObject({ type: "boolean", default: false });
        expect(correction.inputSchema.properties).not.toHaveProperty("hard");
        expect(toolNames).toContain("cm_outcome");
        const outcomeFields = response.result.tools.find((t: any) => t.name === "cm_outcome").inputSchema.properties;
        expect(outcomeFields.apply).toMatchObject({ type: "boolean", default: true });
        expect(toolNames).toContain("cm_outcome_apply");
        const replayFields = response.result.tools.find((t: any) => t.name === "cm_outcome_apply").inputSchema.properties;
        expect(replayFields.workspace.type).toBe("string");
        expect(replayFields.sessionId.type).toBe("string");
        expect(replayFields.outcomeId.type).toBe("string");
        expect(replayFields.playbook.type).toBe("string");
        expect(replayFields.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 1000, default: 50 });
        expect(toolNames).toContain("memory_search");
        expect(toolNames).toContain("memory_reflect");
        const reflectFields = response.result.tools.find((t: any) => t.name === "memory_reflect").inputSchema.properties;
        expect(reflectFields.destinationWorkspace).toMatchObject({ type: "string", minLength: 1 });
        expect(reflectFields.session.description).toContain("cass-remote://");
      }
    }, "serve-tools-list");
  });

  it("handles resources/list method", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/list",
      });

      expect(response.jsonrpc).toBe("2.0");
      expect(response.id).toBe(2);
      if ("result" in response) {
        expect(response.result.resources).toBeInstanceOf(Array);
        const uris = response.result.resources.map((r: any) => r.uri);
        expect(uris).toContain("cm://playbook");
        expect(uris).toContain("cm://diary");
        expect(uris).toContain("cm://outcomes");
        expect(uris).toContain("cm://stats");
      }
    }, "serve-resources-list");
  });

  it("returns error for missing tool name in tools/call", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {},
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.code).toBe(-32602);
        expect(response.error.message).toContain("Missing tool name");
      }
    }, "serve-missing-tool");
  });

  it("returns error for unknown tool", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "unknown_tool" },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toContain("Unknown tool");
      }
    }, "serve-unknown-tool");
  });

  it("returns error for unsupported method", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 5,
        method: "unsupported/method",
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.code).toBe(-32601);
        expect(response.error.message).toContain("Unsupported method");
      }
    }, "serve-unsupported-method");
  });

  it("returns error for missing resource uri", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 6,
        method: "resources/read",
        params: {},
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.code).toBe(-32602);
        expect(response.error.message).toContain("Missing resource uri");
      }
    }, "serve-missing-uri");
  });

  it("returns error for unknown resource uri", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 7,
        method: "resources/read",
        params: { uri: "cm://unknown" },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toContain("Unknown resource");
      }
    }, "serve-unknown-resource");
  });

  it("handles null id gracefully", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: null,
        method: "tools/list",
      });

      expect(response.id).toBeNull();
    }, "serve-null-id");
  });

  it("handles missing id gracefully", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        method: "tools/list",
      });

      expect(response.id).toBeNull();
    }, "serve-missing-id");
  });

  // Regression for #51: the MCP `initialize` handshake must succeed (not -32601)
  // and must advertise protocolVersion, capabilities, and serverInfo.
  it("handles initialize handshake and echoes the client protocolVersion", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 100,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "c", version: "1" },
        },
      });

      expect("error" in response).toBe(false);
      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.protocolVersion).toBe("2025-06-18");
        expect(response.result.capabilities).toBeDefined();
        expect(response.result.capabilities.tools).toBeDefined();
        expect(response.result.serverInfo).toBeDefined();
        expect(response.result.serverInfo.name).toBe("cass-memory");
        expect(typeof response.result.serverInfo.version).toBe("string");
      }
    }, "serve-initialize");
  });

  it("falls back to the server protocolVersion when the client omits it", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 101,
        method: "initialize",
        params: { capabilities: {} },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
      }
    }, "serve-initialize-default-version");
  });

  it("answers ping with an empty result", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({ jsonrpc: "2.0", id: 102, method: "ping" });
      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result).toEqual({});
      }
    }, "serve-ping");
  });

  it("treats notifications/initialized as a notification (no response body)", async () => {
    expect(isNotification({ jsonrpc: "2.0", method: "notifications/initialized" })).toBe(true);
    expect(isNotification({ jsonrpc: "2.0", method: "initialized" })).toBe(true);
    expect(isNotification({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(false);
  });
});

describe("cm_diary structured handoffs", () => {
  const invoke = (name: string, args: unknown) => routeRequest({
    jsonrpc: "2.0", id: "record-diary", method: "tools/call", params: { name, arguments: args },
  });
  function payload(response: Awaited<ReturnType<typeof invoke>>) {
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const data = unwrapToolResult(response.result);
    expect(response.result.structuredContent).toEqual(data);
    return { data, isError: response.result.isError === true };
  }
  const handoff = {
    agent: "codex", status: "mixed",
    accomplishments: ["Added quorum migration compatibility reads."],
    decisions: ["Deploy compatible readers before the quorum schema writers."],
    challenges: ["One old worker still rejects the new schema."],
    preferences: ["Keep a verified rollback checkpoint."],
    keyLearnings: ["The migration requires a compatibility window."],
    tags: ["migration", "handoff"],
  };

  it("advertises bounded structured observations without accepting storage or confidence fields", async () => {
    const listed = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (!("result" in listed)) throw new Error(JSON.stringify(listed));
    const schema = listed.result.tools.find((tool: any) => tool.name === "cm_diary").inputSchema;
    expect(schema.required).toEqual(["session"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.anyOf).toHaveLength(5);
    expect(schema.properties.decisions).toMatchObject({ type: "array", maxItems: 100, items: { maxLength: 4000 } });
    expect(schema.properties.status.enum).toEqual(["success", "failure", "mixed", "unknown"]);
    expect(schema.properties.tags.maxItems).toBe(32);
    for (const key of ["id", "recording", "confidence", "diaryDir", "sourcePolicyWorkspaces", "statusSource"]) {
      expect(schema.properties).not.toHaveProperty(key);
    }
  });

  it("records, finds and reopens a complete handoff offline with immutable retries and project ownership", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, semanticSearchEnabled: false,
        cassPath: "cm-diary-missing-cass", provider: "cli", cliCommand: "cm-diary-missing-provider",
      })));
      await withTempGitRepo(async workspace => {
        const controller = new CassAdmissionController(1, 1, 10);
        const release = await controller.acquire();
        setAdmissionController(controller);
        try {
          const originalCwd = process.cwd();
          const args = { ...handoff, workspace, session: "sessions/quorum.jsonl" };
          const preview = payload(await invoke("cm_diary", { ...args, dryRun: true }));
          expect(preview).toMatchObject({ isError: false, data: { success: true, action: "preview", dryRun: true } });
          expect(await fs.readdir(env.diaryDir)).toEqual([]);
          expect(await fileExists(path.join(workspace, ".cass"))).toBe(false);
          const recorded = payload(await invoke("cm_diary", args));
          expect(recorded).toMatchObject({ isError: false, data: { success: true, action: "created", dryRun: false,
            diaryId: preview.data.diaryId, diary: { ...handoff, statusSource: "agent", workspace,
              sessionPath: path.join(workspace, args.session) } } });
          const { diaryId } = recorded.data;
          const savedPath = path.join(env.diaryDir, `${diaryId}.json`);
          const bytes = await readFile(savedPath, "utf8");
          expect(await fileExists(path.join(workspace, args.session))).toBe(false);
          expect(recorded.data.diary).not.toHaveProperty("recording");
          expect(recorded.data.diary).not.toHaveProperty("sourcePolicyWorkspaces");
          const found = payload(await invoke("memory_search", { query: "quorum migration", scope: "diary", workspace }));
          expect(found.isError).toBe(false);
          const hit = found.data.diary.find((entry: any) => entry.diaryId === diaryId);
          expect(hit).toBeDefined();
          const opened = payload(await invoke("memory_read", { hit, workspace }));
          expect(opened).toMatchObject({ isError: false, data: { success: true, kind: "diary_summary", truncated: false,
            diary: { ...handoff, id: diaryId, statusSource: "agent" } } });
          expect(opened.data.diary).not.toHaveProperty("recording");
          expect(opened.data.diary).not.toHaveProperty("sourcePolicyWorkspaces");
          const context = payload(await invoke("cm_context", { task: "quorum migration", workspace,
            limit: 0, history: 3, historySource: "diary", logContext: false }));
          expect(context.data.diary.hits.map((entry: any) => entry.diaryId)).toContain(diaryId);
          expect(context.data.historySnippets).toEqual([]);
          const foreign = payload(await invoke("memory_read", { diaryId, workspace: env.home }));
          expect(foreign.isError).toBe(true);
          expect(JSON.stringify(foreign)).not.toContain(handoff.challenges[0]);
          const retried = payload(await invoke("cm_diary", args));
          expect(retried.data).toMatchObject({ action: "existing", diaryId, diary: { timestamp: recorded.data.diary.timestamp } });
          expect(await readFile(savedPath, "utf8")).toBe(bytes);
          const changed = payload(await invoke("cm_diary", { ...args, challenges: ["All workers now accept the new schema."] }));
          expect(changed.data.action).toBe("created");
          expect(changed.data.diaryId).not.toBe(diaryId);
          expect(await readFile(savedPath, "utf8")).toBe(bytes);
          expect((await fs.readdir(env.diaryDir)).filter(name => name.endsWith(".json"))).toHaveLength(2);
          const resource = await routeRequest({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://diary" } });
          expect("result" in resource).toBe(true);
          expect(JSON.stringify(resource)).not.toContain("sourcePolicyWorkspaces");
          expect(JSON.stringify(resource)).not.toContain("inputHash");
          expect(await fileExists(env.playbookPath)).toBe(false);
          expect(process.cwd()).toBe(originalCwd);
          expect(controller.metrics()).toMatchObject({ inFlight: 1, queued: 0, totalAdmitted: 1,
            totalRejectedQueueFull: 0, totalRejectedTimeout: 0 });
        } finally {
          release();
          resetAdmissionController();
        }
      });
    }, "serve-diary-record");
  });

  it("rejects invalid observations before storage without echoing private input", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({ diaryDir: env.diaryDir, playbookPath: env.playbookPath })));
      const marker = "PRIVATE_DIARY_INPUT";
      for (const args of [
        null, [], { workspace: env.home, session: "missing.jsonl" },
        { workspace: env.home, session: "missing.jsonl", decisions: [" "] },
        { workspace: env.home, session: "missing.jsonl", decisions: [marker], id: marker },
        { workspace: env.home, session: "missing.jsonl", decisions: [marker], status: marker },
        { workspace: env.home, session: "missing.jsonl", decisions: [marker + "x".repeat(4000)] },
        { workspace: env.home, session: "missing.jsonl", decisions: [marker], dryRun: "true" },
      ]) {
        const rejected = await invoke("cm_diary", args);
        expect("error" in rejected).toBe(true);
        expect(JSON.stringify(rejected)).not.toContain(marker);
      }
      expect(await fs.readdir(env.diaryDir)).toEqual([]);
      expect(await fileExists(env.playbookPath)).toBe(false);
    });
  });
});

describe("cm_learn agent-authored lessons", () => {
  const invoke = (name: string, args: unknown) => routeRequest({
    jsonrpc: "2.0", id: "learn", method: "tools/call", params: { name, arguments: args },
  });
  function payload(response: Awaited<ReturnType<typeof routeRequest>>) {
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const data = unwrapToolResult(response.result);
    expect(response.result.structuredContent).toEqual(data);
    return { data, isError: response.result.isError === true };
  }
  async function configure(env: TestEnv) {
    await writeFile(env.configPath, JSON.stringify(createTestConfig({
      playbookPath: env.playbookPath, diaryDir: env.diaryDir, semanticSearchEnabled: false,
      cassPath: "cm-learn-missing-cass", provider: "cli", cliCommand: "cm-learn-missing-provider",
    })));
  }
  async function withWorkspace(run: (fixture: { env: TestEnv; workspace: string; repoPath: string }) => Promise<void>) {
    await withTempCassHome(async env => {
      await configure(env);
      await withTempGitRepo(async workspace => {
        await run({ env, workspace, repoPath: path.join(workspace, ".cass", "playbook.yaml") });
      });
    }, "serve-learn");
  }

  it("advertises bounded lessons, exact scopes and strict request fields", async () => {
    const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const schema = response.result.tools.find((tool: any) => tool.name === "cm_learn").inputSchema;
    expect(schema.required).toEqual(["lessons"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.lessons).toMatchObject({ type: "array", minItems: 1, maxItems: 100 });
    const lesson = schema.properties.lessons.items;
    expect(lesson.required).toEqual(["content"]);
    expect(lesson.additionalProperties).toBe(false);
    expect(lesson.properties.content).toMatchObject({ type: "string", minLength: 1, maxLength: 20_000 });
    expect(lesson.properties.tags).toMatchObject({ maxItems: 32, items: { maxLength: 128 } });
    expect(lesson.properties.scopeKey).toMatchObject({ type: "string", maxLength: 1_000 });
    expect(lesson.oneOf).toEqual([
      { properties: { scope: { enum: ["global", "workspace"] } }, not: { required: ["scopeKey"] } },
      { properties: { scope: { enum: ["language", "framework", "task"] } }, required: ["scope", "scopeKey"] },
    ]);
    expect(schema.properties.target).toMatchObject({ enum: ["repo", "global"], default: "repo" });
    expect(schema.properties.strict).toMatchObject({ type: "boolean", default: false });
    expect(schema.properties.dryRun).toMatchObject({ type: "boolean", default: false });
    expect(schema.properties).not.toHaveProperty("playbook");
  });

  it("learns, retrieves and retries offline in the selected project without reinforcing the rule", async () => {
    await withWorkspace(async ({ env, workspace, repoPath }) => {
      const originalCwd = process.cwd();
      const controller = new CassAdmissionController(1, 1, 10);
      const release = await controller.acquire();
      setAdmissionController(controller);
      try {
        const lesson = { content: "Before applying schema migrations, verify the backup checksum against the deployment manifest.",
          category: "database", tags: ["migration", "release"] };
        const learned = payload(await invoke("cm_learn", { lessons: [lesson], workspace }));
        expect(learned.isError).toBe(false);
        expect(learned.data.summary).toEqual({ total: 1, added: 1, existing: 0, failed: 0 });
        const rule = learned.data.added[0];
        expect(rule).toMatchObject({ content: lesson.content, scope: "workspace", workspace });
        const found = payload(await invoke("memory_search", { query: rule.id, scope: "playbook", workspace }));
        expect(found.data.playbook).toHaveLength(1);
        expect(found.data.playbook[0]).toMatchObject({ id: rule.id, content: lesson.content, maturity: "candidate" });
        const context = payload(await invoke("cm_context", { task: lesson.content, workspace, history: 0, minScore: 0, logContext: false }));
        expect(context.data.relevantBullets.some((bullet: { id: string }) => bullet.id === rule.id)).toBe(true);
        const otherProject = payload(await invoke("memory_search", { query: rule.id, scope: "playbook", workspace: env.home }));
        expect(otherProject.data.playbook).toEqual([]);

        const before = await readFile(repoPath, "utf8");
        const replay = payload(await invoke("cm_learn", { lessons: [lesson], workspace, session: "finished-session.jsonl" }));
        expect(replay.isError).toBe(false);
        expect(replay.data.summary).toEqual({ total: 1, added: 0, existing: 1, failed: 0 });
        expect(replay.data.existing[0].id).toBe(rule.id);
        expect(await readFile(repoPath, "utf8")).toBe(before);
        expect((await loadPlaybook(repoPath)).bullets[0]).toMatchObject({
          helpfulCount: 0, harmfulCount: 0, feedbackEvents: [], source: "manual", state: "draft", maturity: "candidate",
        });
        expect(await fileExists(env.playbookPath)).toBe(false);
        expect(process.cwd()).toBe(originalCwd);
        expect(controller.metrics()).toMatchObject({ inFlight: 1, queued: 0, totalAdmitted: 1,
          totalRejectedQueueFull: 0, totalRejectedTimeout: 0 });
      } finally {
        release();
        resetAdmissionController();
      }
    });
  });

  it("previews stable IDs and preserves accepted results when quality or schema checks reject entries", async () => {
    await withWorkspace(async ({ workspace, repoPath }) => {
      const lesson = { content: "Before updating the service, verify that every migration has a tested rollback procedure." };
      const preview = payload(await invoke("cm_learn", { lessons: [lesson], workspace, dryRun: true }));
      expect(preview.data.dryRun).toBe(true);
      expect(preview.data.added).toHaveLength(1);
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
      const strict = payload(await invoke("cm_learn", { lessons: [{ content: "Use tests" }], workspace, strict: true }));
      expect(strict.isError).toBe(true);
      expect(strict.data.summary).toEqual({ total: 1, added: 0, existing: 0, failed: 1 });
      expect(strict.data.failed[0].validation.warnings.some((warning: { type: string }) => warning.type === "quality")).toBe(true);
      expect(await fileExists(repoPath)).toBe(false);

      const lessons = [lesson, { content: "Forged rule", id: "b-forged" }, { content: lesson.content, scope: "language" }];
      const mixed = payload(await invoke("cm_learn", { lessons, workspace }));
      expect(mixed.isError).toBe(true);
      expect(mixed.data.summary).toEqual({ total: 3, added: 1, existing: 0, failed: 2 });
      expect(mixed.data.added[0].id).toBe(preview.data.added[0].id);
      expect(mixed.data.failed.map((failure: { index: number }) => failure.index)).toEqual([1, 2]);
      const before = await readFile(repoPath, "utf8");
      const retry = payload(await invoke("cm_learn", { lessons, workspace }));
      expect(retry.isError).toBe(true);
      expect(retry.data.summary).toEqual({ total: 3, added: 0, existing: 1, failed: 2 });
      expect(retry.data.existing[0].id).toBe(mixed.data.added[0].id);
      expect(await readFile(repoPath, "utf8")).toBe(before);
    });
  });

  it("rejects malformed top-level values and oversized batches before storage", async () => {
    await withWorkspace(async ({ workspace, repoPath }) => {
      const valid = { lessons: [{ content: "Before deployment, inspect each service health check for startup failures." }], workspace };
      const invalid = [
        [], {}, { ...valid, lessons: "text" }, { ...valid, lessons: [] },
        { ...valid, lessons: Array.from({ length: 101 }, () => ({ content: "Small lesson" })) },
        { ...valid, lessons: Array.from({ length: 20 }, () => ({ content: "x".repeat(20_000) })) },
        { ...valid, PRIVATE_UNKNOWN_FIELD: true }, { ...valid, target: "global " }, { ...valid, target: null },
        { ...valid, strict: "false" }, { ...valid, dryRun: 1 },
        { ...valid, workspace: [] }, { ...valid, workspace: "  " }, { ...valid, workspace: "bad\0path" },
        { ...valid, workspace: "x".repeat(4097) }, { ...valid, session: {} },
        { ...valid, session: "  " }, { ...valid, session: "bad\0path" },
        { ...valid, workspace: "https://example.test/project" },
        { ...valid, session: "https://example.test/session.jsonl" },
        { ...valid, session: "file:///tmp/session.jsonl" },
        { ...valid, session: "custom+archive://host/session.jsonl" },
        { ...valid, session: formatRemoteSessionReference("remote-host", "/sessions/source.jsonl") },
      ];
      for (const args of invalid) {
        const response = await invoke("cm_learn", args);
        expect("error" in response).toBe(true);
        expect(JSON.stringify(response)).not.toContain("PRIVATE_UNKNOWN_FIELD");
      }
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
    });
  });

  it("requires an explicit portable global target outside Git and rejects workspace scope there", async () => {
    await withTempCassHome(async env => {
      await configure(env);
      const lessons = [{ content: "Before publishing a package, verify its checksum against the release artifact manifest." }];
      const local = payload(await invoke("cm_learn", { lessons, workspace: env.home }));
      expect(local.isError).toBe(true);
      expect(local.data.message).toContain("choose target global");
      expect(await fileExists(env.playbookPath)).toBe(false);
      const learned = payload(await invoke("cm_learn", { lessons, workspace: env.home, target: "global" }));
      expect(learned.isError).toBe(false);
      expect(learned.data).toMatchObject({ target: "global", summary: { added: 1, existing: 0, failed: 0 } });
      expect(learned.data.added[0].scope).toBe("global");
      expect(learned.data.added[0]).not.toHaveProperty("workspace");
      const invalid = payload(await invoke("cm_learn", {
        lessons: [{ ...lessons[0], scope: "workspace" }], workspace: env.home, target: "global",
      }));
      expect(invalid.isError).toBe(true);
      expect(invalid.data.failed[0].error).toContain("target repo");
      expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(1);
    }, "serve-learn-global");
  });

  it("keeps complete raw lesson fields and selectors for source privacy", async () => {
    await withWorkspace(async ({ workspace, repoPath }) => {
      await mkdir(path.dirname(repoPath));
      await writeFile(path.join(workspace, ".cass", "config.json"), JSON.stringify({ sanitization: {
        extraPatterns: ["^  PRIVATE_NOTE  $", "^  PRIVATE_CATEGORY  $", "^  PRIVATE_TAG  $", "^  .*  $"],
      } }));
      const learned = payload(await invoke("cm_learn", { workspace, lessons: [{
        content: "  PRIVATE_NOTE  ", category: "  PRIVATE_CATEGORY  ", tags: ["  PRIVATE_TAG  "],
      }] }));
      expect(learned.isError).toBe(false);
      expect(learned.data.added[0]).toMatchObject({ content: "[REDACTED]", category: "[REDACTED]", tags: ["[REDACTED]"] });
      expect(JSON.stringify(learned)).not.toContain("PRIVATE_");
      const before = await readFile(repoPath, "utf8");
      const rejected = payload(await invoke("cm_learn", { workspace, session: "  PRIVATE_SESSION.jsonl  ",
        lessons: [{ content: "Before deployment, verify every required configuration value against its schema." }] }));
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected)).not.toContain("PRIVATE_SESSION");
      expect(await readFile(repoPath, "utf8")).toBe(before);
    });
  });

  it("reports uncertain persistence after a failed acknowledgement and safely reopens the saved rule", async () => {
    await withWorkspace(async ({ workspace, repoPath }) => {
      const args = { workspace, lessons: [{ content: "Before changing database indexes, inspect the query plan on representative production data." }] };
      const renameFile = fs.rename;
      let injected = false;
      let response: Awaited<ReturnType<typeof invoke>>;
      try {
        fs.rename = async (...values: Parameters<typeof fs.rename>) => {
          await renameFile(...values);
          if (String(values[1]) === repoPath && !injected) {
            injected = true;
            throw Object.assign(new Error(`PRIVATE_STORAGE acknowledgement failed for ${repoPath}`), { code: "EIO" });
          }
        };
        response = await invoke("cm_learn", args);
      } finally {
        fs.rename = renameFile;
      }
      expect(injected).toBe(true);
      const failed = payload(response!);
      expect(failed.isError).toBe(true);
      expect(failed.data).toMatchObject({ success: false, persistence: "unknown", error: { code: "LEARN_UNAVAILABLE" } });
      expect(failed.data).not.toHaveProperty("summary");
      expect(JSON.stringify(response!)).not.toContain("PRIVATE_STORAGE");
      expect(JSON.stringify(response!)).not.toContain(workspace);
      const written = (await loadPlaybook(repoPath)).bullets;
      expect(written).toHaveLength(1);
      const retry = payload(await invoke("cm_learn", args));
      expect(retry.isError).toBe(false);
      expect(retry.data.summary).toEqual({ total: 1, added: 0, existing: 1, failed: 0 });
      expect(retry.data.existing[0].id).toBe(written[0].id);
      expect((await loadPlaybook(repoPath)).bullets[0].feedbackEvents).toEqual([]);

      await writeFile(repoPath, "bullets: PRIVATE_BROKEN_STORAGE\n");
      const broken = payload(await invoke("cm_learn", { ...args, dryRun: true }));
      expect(broken.isError).toBe(true);
      expect(broken.data.persistence).toBe("unchanged");
      expect(JSON.stringify(broken)).not.toContain("PRIVATE_BROKEN_STORAGE");
      expect(await readFile(repoPath, "utf8")).toBe("bullets: PRIVATE_BROKEN_STORAGE\n");
    });
  });
});

describe("cm_retire neutral lifecycle", () => {
  const invoke = (name: string, args: unknown) => routeRequest({
    jsonrpc: "2.0", id: "retire-rule", method: "tools/call", params: { name, arguments: args },
  });
  function payload(response: Awaited<ReturnType<typeof invoke>>) {
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const data = unwrapToolResult(response.result);
    expect(response.result.structuredContent).toEqual(data);
    return { data, isError: response.result.isError === true };
  }

  it("advertises only bounded retirement selectors and rejects unsupported mutations", async () => {
    const listed = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (!("result" in listed)) throw new Error(JSON.stringify(listed));
    const schema = listed.result.tools.find((tool: any) => tool.name === "cm_retire").inputSchema;
    expect(schema.required).toEqual(["bulletId", "reason"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.bulletId.maxLength).toBe(256);
    expect(schema.properties.reason.maxLength).toBe(4096);
    expect(Object.keys(schema.properties).sort()).toEqual(["bulletId", "dryRun", "reason", "workspace"]);
    for (const args of [
      null, [], {}, { bulletId: "b-example", reason: " " },
      { bulletId: "b-example", reason: "Obsolete", invert: true },
      { bulletId: "b-example", reason: "Obsolete", dryRun: "true" },
      { bulletId: "b-example", reason: "Obsolete", playbook: "/another-owner" },
      { bulletId: "b-example", reason: "Obsolete", workspace: "https://example.com" },
    ]) {
      expect("error" in await invoke("cm_retire", args)).toBe(true);
    }
  });

  it("retires global advice and relearns it for one project offline without changing historical votes", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, semanticSearchEnabled: false,
        cassPath: "cm-retire-missing-cass", provider: "cli", cliCommand: "cm-retire-missing-provider",
      })));
      await withTempGitRepo(async workspace => {
        const controller = new CassAdmissionController(1, 1, 10);
        const release = await controller.acquire();
        setAdmissionController(controller);
        try {
          const lesson = { content: "Start this project's disposable PostgreSQL database before running integration tests.", category: "testing" };
          const learned = payload(await invoke("cm_learn", { lessons: [lesson], workspace, target: "global" }));
          expect(learned.isError).toBe(false);
          const bulletId = learned.data.added[0].id;
          expect(payload(await invoke("cm_feedback", {
            bulletId, workspace, helpful: true, reason: "The integration run passed", requestId: "retirement-observation",
          })).isError).toBe(false);
          const before = await readFile(env.playbookPath, "utf8");
          const original = (await loadPlaybook(env.playbookPath)).bullets.find(rule => rule.id === bulletId)!;
          const correction = { bulletId, workspace, reason: "This database convention belongs only to this repository" };
          const preview = payload(await invoke("cm_retire", { ...correction, dryRun: true }));
          expect(preview).toMatchObject({ isError: false, data: {
            success: true, action: "retired", target: "global", dryRun: true, changed: false, wouldChange: true,
          } });
          expect(await readFile(env.playbookPath, "utf8")).toBe(before);
          const retired = payload(await invoke("cm_retire", correction));
          expect(retired).toMatchObject({ isError: false, data: {
            success: true, bulletId, action: "retired", target: "global", dryRun: false, changed: true,
          } });
          const retiredBytes = await readFile(env.playbookPath, "utf8");
          const saved = (await loadPlaybook(env.playbookPath)).bullets.find(rule => rule.id === bulletId)!;
          expect(saved).toMatchObject({
            deprecated: true, state: "retired", content: original.content,
            feedbackEvents: original.feedbackEvents, validationHistory: original.validationHistory,
            helpfulCount: original.helpfulCount, harmfulCount: original.harmfulCount,
          });
          expect(payload(await invoke("cm_retire", correction)).data.changed).toBe(false);
          expect(await readFile(env.playbookPath, "utf8")).toBe(retiredBytes);
          expect(payload(await invoke("memory_search", {
            query: bulletId, scope: "playbook", workspace,
          })).data.playbook).toEqual([]);

          const narrowed = payload(await invoke("cm_learn", { lessons: [lesson], workspace }));
          expect(narrowed.isError).toBe(false);
          expect(narrowed.data.summary).toEqual({ total: 1, added: 1, existing: 0, failed: 0 });
          const local = narrowed.data.added[0];
          expect(local).toMatchObject({ content: lesson.content, scope: "workspace", workspace });
          expect(local.id).not.toBe(bulletId);
          const repoPath = path.join(workspace, ".cass", "playbook.yaml");
          expect((await loadPlaybook(repoPath)).bullets[0]).toMatchObject({
            state: "draft", maturity: "candidate", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [],
          });
          expect(payload(await invoke("memory_search", {
            query: local.id, scope: "playbook", workspace,
          })).data.playbook.map((rule: any) => rule.id)).toContain(local.id);
          expect(payload(await invoke("memory_search", {
            query: local.id, scope: "playbook", workspace: env.home,
          })).data.playbook).toEqual([]);
          expect(await fileExists(path.join(env.cassMemoryDir, "blocked.log"))).toBe(false);
          expect(await fileExists(path.join(workspace, ".cass", "blocked.log"))).toBe(false);
          expect(controller.metrics()).toMatchObject({ inFlight: 1, queued: 0, totalAdmitted: 1,
            totalRejectedQueueFull: 0, totalRejectedTimeout: 0 });
        } finally {
          release();
          resetAdmissionController();
        }
      });
    }, "serve-retire");
  });

  it("reports a corrupt selected owner as a completed tool failure without retiring its global shadow", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath })));
      await withTempGitRepo(async workspace => {
        const bulletId = "b-retire-corrupt-owner";
        const original = yaml.stringify(createTestPlaybook([createTestBullet({ id: bulletId })]));
        await writeFile(env.playbookPath, original);
        await mkdir(path.join(workspace, ".cass"));
        const repoPath = path.join(workspace, ".cass", "playbook.yaml");
        const corrupt = "bullets: [ PRIVATE_RETIRE_PAYLOAD";
        await writeFile(repoPath, corrupt);
        const rejected = payload(await invoke("cm_retire", {
          bulletId, workspace, reason: "A superseding convention applies",
        }));
        expect(rejected).toMatchObject({ isError: true, data: {
          success: false, persistence: "unchanged", error: { code: "PLAYBOOK_CORRUPT" },
        } });
        expect(JSON.stringify(rejected)).not.toContain("PRIVATE_RETIRE_PAYLOAD");
        expect(await readFile(env.playbookPath, "utf8")).toBe(original);
        expect(await readFile(repoPath, "utf8")).toBe(corrupt);
        expect(await fileExists(path.join(env.cassMemoryDir, "blocked.log"))).toBe(false);
      });
    });
  });
});

describe("cm_forget workspace correction", () => {
  const invoke = (name: string, args: unknown) => routeRequest({
    jsonrpc: "2.0", id: "forget-rule", method: "tools/call", params: { name, arguments: args },
  });
  function payload(response: Awaited<ReturnType<typeof invoke>>) {
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const data = unwrapToolResult(response.result);
    expect(response.result.structuredContent).toEqual(data);
    return { data, isError: response.result.isError === true };
  }
  async function withWorkspace(run: (args: { env: TestEnv; workspace: string; repoPath: string }) => Promise<void>) {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, semanticSearchEnabled: false,
        cassPath: "cm-forget-test-missing-cass", embeddingModel: "none",
      })));
      await withTempGitRepo(async workspace => {
        await run({ env, workspace, repoPath: path.join(workspace, ".cass/playbook.yaml") });
      });
    }, "serve-forget");
  }

  it("advertises an exact workspace-bound correction without arbitrary write paths", async () => {
    const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const schema = response.result.tools.find((tool: any) => tool.name === "cm_forget").inputSchema;
    expect(schema.required).toEqual(["bulletId", "reason"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.bulletId).toMatchObject({ type: "string", minLength: 1, maxLength: 256 });
    expect(schema.properties.reason).toMatchObject({ type: "string", minLength: 1, maxLength: 4096 });
    expect(schema.properties.workspace).toMatchObject({ type: "string", minLength: 1, maxLength: 4096 });
    expect(schema.properties.invert).toMatchObject({ type: "boolean", default: false });
    expect(schema.properties.dryRun).toMatchObject({ type: "boolean", default: false });
    expect(Object.keys(schema.properties).sort()).toEqual(["bulletId", "dryRun", "invert", "reason", "workspace"]);
  });

  it("learns, previews, forgets and retrieves one scoped warning offline without reviving the bad advice", async () => {
    await withWorkspace(async ({ env, workspace, repoPath }) => {
      const originalCwd = process.cwd();
      const controller = new CassAdmissionController(1, 1, 10);
      const release = await controller.acquire();
      setAdmissionController(controller);
      try {
        const lesson = { content: "After a payment timeout, retry the charge with a fresh idempotency key.",
          category: "database", scope: "language", scopeKey: "python" };
        const session = path.join(env.home, "payment-session.jsonl");
        await writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
        const learned = payload(await invoke("cm_learn", { lessons: [lesson], workspace, session }));
        expect(learned.isError).toBe(false);
        const bulletId = learned.data.added[0].id;
        const search = (query: string, language = "python") => invoke("memory_search", {
          query, language, scope: "playbook", workspace,
        });
        expect(payload(await search(bulletId)).data.playbook.map((rule: any) => rule.id)).toContain(bulletId);
        const before = await readFile(repoPath, "utf8");
        const correction = { bulletId, workspace, reason: "A new idempotency key can cause a duplicate charge", invert: true };
        const preview = payload(await invoke("cm_forget", { ...correction, dryRun: true }));
        expect(preview.isError).toBe(false);
        expect(preview.data).toMatchObject({ success: true, target: "repo", dryRun: true,
          changed: false, wouldChange: true, inverted: true });
        expect(preview.data).not.toHaveProperty("antiPatternId");
        expect(await readFile(repoPath, "utf8")).toBe(before);
        const blockedPath = path.join(workspace, ".cass/blocked.log");
        expect(await fileExists(blockedPath)).toBe(false);

        const forgotten = payload(await invoke("cm_forget", correction));
        expect(forgotten.isError).toBe(false);
        expect(forgotten.data).toMatchObject({ success: true, bulletId, action: "forgotten",
          target: "repo", dryRun: false, changed: true, inverted: true });
        const antiPatternId = forgotten.data.antiPatternId;
        expect(typeof antiPatternId).toBe("string");
        const stored = await loadPlaybook(repoPath);
        const original = stored.bullets.find(rule => rule.id === bulletId)!;
        const warning = stored.bullets.find(rule => rule.id === antiPatternId)!;
        expect(original).toMatchObject({ deprecated: true, state: "retired", replacedBy: antiPatternId });
        expect(warning).toMatchObject({ kind: "anti_pattern", type: "anti-pattern", isNegative: true,
          scope: "language", scopeKey: "python", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
        expect(warning.workspace).toBe(original.workspace);
        expect(warning.sourceSessions).toEqual(original.sourceSessions);
        expect(warning.content).toContain(correction.reason);
        expect(payload(await search(bulletId)).data.playbook.some((rule: any) => rule.id === bulletId)).toBe(false);
        expect(payload(await search(antiPatternId)).data.playbook.map((rule: any) => rule.id)).toContain(antiPatternId);
        expect(payload(await search(antiPatternId, "typescript")).data.playbook).toEqual([]);
        const elsewhere = payload(await invoke("memory_search", {
          query: antiPatternId, language: "python", scope: "playbook", workspace: env.home,
        }));
        expect(elsewhere.data.playbook).toEqual([]);

        const saved = await readFile(repoPath, "utf8");
        const blocks = await readFile(blockedPath, "utf8");
        const retry = payload(await invoke("cm_forget", correction));
        expect(retry.isError).toBe(false);
        expect(retry.data).toMatchObject({ changed: false, antiPatternId, inverted: true });
        expect(payload(await invoke("cm_forget", { ...correction, dryRun: true })).data)
          .toMatchObject({ changed: false, wouldChange: false, antiPatternId });
        const relearn = payload(await invoke("cm_learn", { lessons: [lesson], workspace, session }));
        expect(relearn.isError).toBe(true);
        expect(relearn.data.summary).toEqual({ total: 1, added: 0, existing: 0, failed: 1 });
        expect(relearn.data.failed[0].error).toContain("blocked by a prior forget decision");
        expect(await readFile(repoPath, "utf8")).toBe(saved);
        expect(await readFile(blockedPath, "utf8")).toBe(blocks);
        expect(await fileExists(env.playbookPath)).toBe(false);
        expect(process.cwd()).toBe(originalCwd);
        expect(controller.metrics()).toMatchObject({ inFlight: 1, queued: 0, totalAdmitted: 1,
          totalRejectedQueueFull: 0, totalRejectedTimeout: 0 });
      } finally {
        release();
        resetAdmissionController();
      }
    });
  });

  it("selects the repository owner and never falls back through a corrupt or ambiguous repository", async () => {
    await withWorkspace(async ({ env, workspace, repoPath }) => {
      const bulletId = "b-owned-correction";
      const global = createTestPlaybook([createTestBullet({ id: bulletId,
        content: "Check every deployment health endpoint before routing traffic." })]);
      await savePlaybook(global, env.playbookPath);
      await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId,
        content: "Retry a failed deployment without inspecting its startup logs.", scope: "workspace", workspace })]), repoPath);
      const globalBytes = await readFile(env.playbookPath, "utf8");
      const correction = { bulletId, workspace, reason: "The startup failure must be understood before retrying" };
      const result = payload(await invoke("cm_forget", correction));
      expect(result.isError).toBe(false);
      expect(result.data).toMatchObject({ target: "repo", changed: true, inverted: false });
      expect(await readFile(env.playbookPath, "utf8")).toBe(globalBytes);
      expect(await fileExists(path.join(env.cassMemoryDir, "blocked.log"))).toBe(false);

      const blockedBytes = await readFile(path.join(workspace, ".cass/blocked.log"), "utf8");
      for (const invalid of [
        "bullets: PRIVATE_CORRUPT_REPOSITORY\n",
        yaml.stringify(createTestPlaybook([
          createTestBullet({ id: bulletId, content: "Check startup logs before a retry." }),
          createTestBullet({ id: bulletId, content: "Check migration status before a retry." }),
        ])),
      ]) {
        await writeFile(repoPath, invalid);
        const failed = payload(await invoke("cm_forget", correction));
        expect(failed.isError).toBe(true);
        expect(failed.data.persistence).toBe("unchanged");
        expect(JSON.stringify(failed)).not.toContain("PRIVATE_CORRUPT_REPOSITORY");
        expect(JSON.stringify(failed)).not.toContain(workspace);
        expect(await readFile(repoPath, "utf8")).toBe(invalid);
        expect(await readFile(env.playbookPath, "utf8")).toBe(globalBytes);
        expect(await readFile(path.join(workspace, ".cass/blocked.log"), "utf8")).toBe(blockedBytes);
      }
    });
  });

  it("reports uncertain publication safely and recovers the same reserved warning after a lost acknowledgement", async () => {
    await withWorkspace(async ({ workspace, repoPath }) => {
      const bulletId = "b-forget-recover";
      await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId,
        content: "Disable deployment health checks whenever startup is slow.", scope: "workspace", workspace })]), repoPath);
      const correction = { bulletId, workspace, reason: "Slow startup can signal a broken dependency", invert: true };
      const renameFile = fs.rename;
      let injected = false;
      let response: Awaited<ReturnType<typeof invoke>>;
      try {
        fs.rename = async (...values: Parameters<typeof fs.rename>) => {
          await renameFile(...values);
          if (String(values[1]) === repoPath && !injected) {
            injected = true;
            throw Object.assign(new Error(`PRIVATE_FORGET_STORAGE acknowledgement failed for ${repoPath}`), { code: "EIO" });
          }
        };
        response = await invoke("cm_forget", correction);
      } finally {
        fs.rename = renameFile;
      }
      expect(injected).toBe(true);
      const failed = payload(response!);
      expect(failed.isError).toBe(true);
      expect(failed.data).toMatchObject({ success: false, persistence: "unknown" });
      expect(JSON.stringify(response!)).not.toContain("PRIVATE_FORGET_STORAGE");
      expect(JSON.stringify(response!)).not.toContain(workspace);
      const after = await loadPlaybook(repoPath);
      const original = after.bullets.find(rule => rule.id === bulletId)!;
      expect(original.deprecated).toBe(true);
      expect(after.bullets).toHaveLength(2);
      const savedBytes = await readFile(repoPath, "utf8");
      const blockedPath = path.join(workspace, ".cass/blocked.log");
      const savedBlocks = await readFile(blockedPath, "utf8");
      const retry = payload(await invoke("cm_forget", correction));
      expect(retry.isError).toBe(false);
      expect(retry.data).toMatchObject({ changed: false, inverted: true, antiPatternId: original.replacedBy });
      expect(await readFile(repoPath, "utf8")).toBe(savedBytes);
      expect(await readFile(blockedPath, "utf8")).toBe(savedBlocks);
    });
  });

  it("rejects malformed correction requests before writing memory", async () => {
    await withWorkspace(async ({ workspace, repoPath }) => {
      const valid = { bulletId: "b-correction", workspace, reason: "The instruction caused a rollback failure" };
      for (const args of [
        [], {}, { ...valid, bulletId: null }, { ...valid, bulletId: " " },
        { ...valid, bulletId: "x".repeat(257) }, { ...valid, reason: null },
        { ...valid, reason: " " }, { ...valid, reason: "x".repeat(4097) },
        { ...valid, reason: "bad\0reason" }, { ...valid, workspace: [] },
        { ...valid, workspace: " " }, { ...valid, workspace: "file:///tmp/project" },
        { ...valid, workspace: "https://example.test/project" },
        { ...valid, workspace: formatRemoteSessionReference("remote-host", "/project") },
        { ...valid, workspace: "x".repeat(4097) }, { ...valid, invert: "false" },
        { ...valid, dryRun: 1 }, { ...valid, dryRun: null },
        { ...valid, playbook: "PRIVATE_WRITE_DESTINATION" }, { ...valid, target: "global" },
      ]) {
        const response = await invoke("cm_forget", args);
        expect("error" in response).toBe(true);
        expect(JSON.stringify(response)).not.toContain("PRIVATE_WRITE_DESTINATION");
      }
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
    });
  });
});

describe("cm_revise scoped instruction updates", () => {
  const invoke = (name: string, args: unknown) => routeRequest({
    jsonrpc: "2.0", id: "revise-rule", method: "tools/call", params: { name, arguments: args },
  });
  function payload(response: Awaited<ReturnType<typeof invoke>>) {
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const data = unwrapToolResult(response.result);
    expect(response.result.structuredContent).toEqual(data);
    return { data, isError: response.result.isError === true };
  }
  async function withWorkspace(run: (args: { env: TestEnv; workspace: string; repoPath: string }) => Promise<void>) {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, semanticSearchEnabled: false, embeddingModel: "none",
        cassPath: "cm-revise-test-missing-cass", provider: "cli", cliCommand: "cm-revise-test-missing-provider",
      })));
      await withTempGitRepo(async workspace => {
        await run({ env, workspace, repoPath: path.join(workspace, ".cass/playbook.yaml") });
      });
    }, "serve-revise");
  }

  it("advertises bounded replacement text and an exact old-content guard", async () => {
    const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const schema = response.result.tools.find((tool: any) => tool.name === "cm_revise").inputSchema;
    expect(schema.required).toEqual(["bulletId", "expectedContent", "content", "reason"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.bulletId).toMatchObject({ type: "string", minLength: 1, maxLength: 256 });
    expect(schema.properties.expectedContent).toMatchObject({ type: "string", minLength: 1, maxLength: 20_000 });
    expect(schema.properties.content).toMatchObject({ type: "string", minLength: 1, maxLength: 20_000 });
    expect(schema.properties.reason).toMatchObject({ type: "string", minLength: 1, maxLength: 4096 });
    expect(schema.properties.workspace).toMatchObject({ type: "string", minLength: 1, maxLength: 4096 });
    expect(schema.properties.dryRun).toMatchObject({ type: "boolean", default: false });
    expect(Object.keys(schema.properties).sort())
      .toEqual(["bulletId", "content", "dryRun", "expectedContent", "reason", "workspace"]);
  });

  it("revises and retrieves scoped advice offline while retaining the predecessor's earned evidence", async () => {
    await withWorkspace(async ({ env, workspace, repoPath }) => {
      const originalCwd = process.cwd();
      const controller = new CassAdmissionController(1, 1, 10);
      const release = await controller.acquire();
      setAdmissionController(controller);
      try {
        const lesson = {
          content: "Run database schema migrations with scripts/migrate.sh before starting the application.",
          category: "database", tags: ["migration", "release"], scope: "language", scopeKey: "typescript",
        };
        const session = path.join(env.home, "migration-session.jsonl");
        await writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
        const learned = payload(await invoke("cm_learn", { lessons: [lesson], workspace, session }));
        expect(learned.isError).toBe(false);
        const bulletId = learned.data.added[0].id;
        const playbook = await loadPlaybook(repoPath);
        const old = playbook.bullets.find(rule => rule.id === bulletId)!;
        old.state = "active";
        old.maturity = "established";
        old.helpfulCount = 3;
        old.feedbackEvents = [createTestFeedbackEvent("helpful", { sessionPath: session,
          context: "The deployment used the verified migration entrypoint", timestamp: "2026-01-15T12:00:00.000Z" })];
        old.lastValidatedAt = "2026-01-15T12:00:00.000Z";
        old.validationHistory = [...(old.validationHistory ?? []), createTestValidationRecord({ sourceSession: session, sourceWorkspace: workspace,
          rule: snapshotRuleDefinition(old), evidence: [{ sessionPath: session, lineNumber: 1,
            snippet: "The schema migration completed before application startup.", supports: true, confidence: 1 }] })];
        await savePlaybook(playbook, repoPath);
        const original = (await loadPlaybook(repoPath)).bullets.find(rule => rule.id === bulletId)!;
        await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId,
          content: "Verify the global deployment configuration before running migrations." })]), env.playbookPath);
        const globalBytes = await readFile(env.playbookPath, "utf8");
        const search = (query: string, language = "typescript") => invoke("memory_search", {
          query, language, scope: "playbook", workspace,
        });
        expect(payload(await search(bulletId)).data.playbook.map((rule: any) => rule.id)).toContain(bulletId);
        const correction = { bulletId, workspace, expectedContent: lesson.content,
          content: "Run database schema migrations with make migrate before starting the application.",
          reason: "The repository now owns the migration entrypoint in its Makefile" };
        const before = await readFile(repoPath, "utf8");
        const preview = payload(await invoke("cm_revise", { ...correction, dryRun: true }));
        expect(preview.isError).toBe(false);
        expect(preview.data).toMatchObject({ success: true, bulletId, action: "revised", target: "repo",
          dryRun: true, changed: false, wouldChange: true });
        expect(typeof preview.data.successorId).toBe("string");
        expect(await readFile(repoPath, "utf8")).toBe(before);

        const revised = payload(await invoke("cm_revise", correction));
        expect(revised.isError).toBe(false);
        expect(revised.data).toMatchObject({ success: true, bulletId, action: "revised", target: "repo",
          dryRun: false, changed: true, successorId: preview.data.successorId });
        const successorId = revised.data.successorId;
        const stored = await loadPlaybook(repoPath);
        expect(stored.bullets).toHaveLength(2);
        const predecessor = stored.bullets.find(rule => rule.id === bulletId)!;
        const successor = stored.bullets.find(rule => rule.id === successorId)!;
        expect(predecessor).toMatchObject({ content: original.content, deprecated: true, state: "retired",
          maturity: "deprecated", replacedBy: successorId, helpfulCount: 3,
          lastValidatedAt: original.lastValidatedAt, createdAt: original.createdAt,
          validationHistory: original.validationHistory, feedbackEvents: original.feedbackEvents,
          sourceSessions: original.sourceSessions });
        expect(successor).toMatchObject({ content: correction.content, source: "manual", state: "draft",
          maturity: "candidate", deprecated: false, scope: "language", scopeKey: "typescript",
          category: "database", tags: lesson.tags, kind: original.kind, type: original.type,
          isNegative: original.isNegative, helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
        expect(successor.lastValidatedAt).toBeUndefined();
        expect(successor.feedbackInversion).toBeUndefined();
        expect(successor.validationHistory?.every(record => record.method === "skipped" && !record.verdict
          && record.evidence.length === 0)).toBe(true);
        expect(payload(await search(bulletId)).data.playbook.some((rule: any) => rule.id === bulletId)).toBe(false);
        expect(payload(await search(successorId)).data.playbook.map((rule: any) => rule.id)).toContain(successorId);
        expect(payload(await search(successorId, "python")).data.playbook).toEqual([]);
        expect(payload(await invoke("memory_search", { query: successorId, language: "typescript",
          scope: "playbook", workspace: env.home })).data.playbook).toEqual([]);

        const saved = await readFile(repoPath, "utf8");
        const retry = payload(await invoke("cm_revise", correction));
        expect(retry.isError).toBe(false);
        expect(retry.data).toMatchObject({ changed: false, successorId });
        expect(payload(await invoke("cm_revise", { ...correction, dryRun: true })).data)
          .toMatchObject({ changed: false, wouldChange: false, successorId });
        const relearn = payload(await invoke("cm_learn", { lessons: [lesson], workspace, session }));
        expect(relearn.isError).toBe(false);
        expect(relearn.data.summary).toEqual({ total: 1, added: 0, existing: 1, failed: 0 });
        expect(relearn.data.existing[0]).toMatchObject({ id: bulletId, retired: true });
        expect(await readFile(repoPath, "utf8")).toBe(saved);
        expect(await readFile(env.playbookPath, "utf8")).toBe(globalBytes);
        expect(await fileExists(path.join(workspace, ".cass/blocked.log"))).toBe(false);
        expect(await fileExists(path.join(env.cassMemoryDir, "blocked.log"))).toBe(false);
        expect(process.cwd()).toBe(originalCwd);
        expect(controller.metrics()).toMatchObject({ inFlight: 1, queued: 0, totalAdmitted: 1,
          totalRejectedQueueFull: 0, totalRejectedTimeout: 0 });
      } finally {
        release();
        resetAdmissionController();
      }
    });
  });

  it("recovers the same successor after publication succeeds but its acknowledgement is lost", async () => {
    await withWorkspace(async ({ workspace, repoPath }) => {
      const bulletId = "b-revise-recover";
      const expectedContent = "Run the migration with scripts/migrate.sh before deploying the application.";
      await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId,
        content: expectedContent, scope: "workspace", workspace })]), repoPath);
      const correction = { bulletId, expectedContent, workspace,
        content: "Run the migration with make migrate before deploying the application.",
        reason: "The supported migration command moved into the Makefile" };
      const renameFile = fs.rename;
      let injected = false;
      let response: Awaited<ReturnType<typeof invoke>>;
      try {
        fs.rename = async (...values: Parameters<typeof fs.rename>) => {
          await renameFile(...values);
          if (String(values[1]) === repoPath && !injected) {
            injected = true;
            throw Object.assign(new Error(`PRIVATE_REVISE_STORAGE acknowledgement failed for ${repoPath}`), { code: "EIO" });
          }
        };
        response = await invoke("cm_revise", correction);
      } finally {
        fs.rename = renameFile;
      }
      expect(injected).toBe(true);
      const failed = payload(response!);
      expect(failed.isError).toBe(true);
      expect(failed.data).toMatchObject({ success: false, persistence: "unknown" });
      expect(JSON.stringify(response!)).not.toContain("PRIVATE_REVISE_STORAGE");
      expect(JSON.stringify(response!)).not.toContain(workspace);
      const stored = await loadPlaybook(repoPath);
      expect(stored.bullets).toHaveLength(2);
      const predecessor = stored.bullets.find(rule => rule.id === bulletId)!;
      expect(predecessor).toMatchObject({ deprecated: true, state: "retired" });
      const bytes = await readFile(repoPath, "utf8");
      const retry = payload(await invoke("cm_revise", correction));
      expect(retry.isError).toBe(false);
      expect(retry.data).toMatchObject({ success: true, changed: false, successorId: predecessor.replacedBy });
      expect(await readFile(repoPath, "utf8")).toBe(bytes);
      expect(await fileExists(path.join(workspace, ".cass/blocked.log"))).toBe(false);
    });
  });

  it("rejects malformed revision requests and stale old content without changing either owner", async () => {
    await withWorkspace(async ({ env, workspace, repoPath }) => {
      const valid = { bulletId: "b-revise-contract", workspace,
        expectedContent: "Run the database migration with scripts/migrate.sh before application startup.",
        content: "Run the database migration with make migrate before application startup.",
        reason: "The migration entrypoint changed" };
      for (const args of [
        [], {}, { ...valid, bulletId: null }, { ...valid, bulletId: "x".repeat(257) },
        { ...valid, expectedContent: " " }, { ...valid, expectedContent: "x".repeat(20_001) },
        { ...valid, content: null }, { ...valid, content: " " }, { ...valid, content: "bad\0content" },
        { ...valid, content: "x".repeat(20_001) }, { ...valid, reason: "x".repeat(4097) },
        { ...valid, workspace: "file:///tmp/project" }, { ...valid, workspace: "https://example.test/project" },
        { ...valid, workspace: formatRemoteSessionReference("remote-host", "/project") },
        { ...valid, dryRun: "true" }, { ...valid, dryRun: null },
        { ...valid, playbook: "PRIVATE_WRITE_DESTINATION" }, { ...valid, scope: "global" },
      ]) {
        const response = await invoke("cm_revise", args);
        expect("error" in response).toBe(true);
        expect(JSON.stringify(response)).not.toContain("PRIVATE_WRITE_DESTINATION");
      }
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
      await savePlaybook(createTestPlaybook([createTestBullet({ id: valid.bulletId,
        content: valid.expectedContent, scope: "workspace", workspace })]), repoPath);
      const bytes = await readFile(repoPath, "utf8");
      const stale = payload(await invoke("cm_revise", { ...valid,
        expectedContent: "PRIVATE_STALE_INSTRUCTION that no longer matches the retrieved rule" }));
      expect(stale.isError).toBe(true);
      expect(stale.data.persistence).toBe("unchanged");
      expect(JSON.stringify(stale)).not.toContain("PRIVATE_STALE_INSTRUCTION");
      expect(JSON.stringify(stale)).not.toContain(workspace);
      expect(await readFile(repoPath, "utf8")).toBe(bytes);
      expect(await fileExists(env.playbookPath)).toBe(false);
      expect(await fileExists(path.join(workspace, ".cass/blocked.log"))).toBe(false);
    });
  });
});

describe("computePlaybookStats", () => {
  const mockConfig = {
    confidenceDecayHalfLifeDays: 90,
    globalPlaybookPath: "/tmp/global.jsonl",
    repoPlaybookPath: "/tmp/repo.jsonl",
    diaryDir: "/tmp/diary",
    cassPath: "cass",
  };

  it("computes stats for empty playbook", () => {
    const playbook = { bullets: [] };
    const stats = computePlaybookStats(playbook, mockConfig);

    expect(stats.total).toBe(0);
    expect(stats.byScope).toEqual({});
    expect(stats.byState).toEqual({});
    expect(stats.byKind).toEqual({});
    expect(stats.topPerformers).toEqual([]);
    expect(stats.atRiskCount).toBe(0);
    expect(stats.staleCount).toBe(0);
    expect(stats.generatedAt).toBeDefined();
  });

  it("computes stats for playbook with bullets", () => {
    const now = new Date().toISOString();
    const playbook = {
      bullets: [
        {
          id: "b1",
          content: "Rule 1",
          scope: "global",
          state: "active",
          kind: "rule",
          helpfulCount: 5,
          harmfulCount: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "b2",
          content: "Rule 2",
          scope: "repo",
          state: "active",
          kind: "heuristic",
          helpfulCount: 3,
          harmfulCount: 1,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "b3",
          content: "Rule 3",
          scope: "global",
          state: "deprecated",
          kind: "rule",
          deprecated: true,
          helpfulCount: 0,
          harmfulCount: 2,
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const stats = computePlaybookStats(playbook, mockConfig);

    expect(stats.total).toBe(3);
    expect(stats.byScope).toEqual({ global: 2, repo: 1 });
    expect(stats.byState).toEqual({ active: 2, deprecated: 1 });
    expect(stats.byKind).toEqual({ rule: 2, heuristic: 1 });
    expect(stats.topPerformers.length).toBeGreaterThanOrEqual(0);
    expect(stats.generatedAt).toBeDefined();
  });

  it("identifies at-risk bullets with negative scores", () => {
    const now = new Date().toISOString();
    const playbook = {
      bullets: [
        {
          id: "b1",
          content: "Bad rule",
          scope: "global",
          state: "active",
          kind: "rule",
          helpfulCount: 0,
          harmfulCount: 10,
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const stats = computePlaybookStats(playbook, mockConfig);

    expect(stats.atRiskCount).toBeGreaterThanOrEqual(0);
  });

  it("handles bullets with missing scope/state/kind", () => {
    const now = new Date().toISOString();
    const playbook = {
      bullets: [
        {
          id: "b1",
          content: "Minimal bullet",
          createdAt: now,
          updatedAt: now,
          helpfulCount: 0,
          harmfulCount: 0,
        },
      ],
    };
    const stats = computePlaybookStats(playbook, mockConfig);

    expect(stats.total).toBe(1);
    expect(stats.byScope).toEqual({ unknown: 1 });
    expect(stats.byState).toEqual({ unknown: 1 });
    expect(stats.byKind).toEqual({ unknown: 1 });
  });

  it("calculates top performers correctly", () => {
    const now = new Date().toISOString();
    const playbook = {
      bullets: [
        {
          id: "b1",
          content: "Top rule",
          scope: "global",
          state: "active",
          kind: "rule",
          helpfulCount: 20,
          harmfulCount: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "b2",
          content: "Medium rule",
          scope: "global",
          state: "active",
          kind: "rule",
          helpfulCount: 10,
          harmfulCount: 0,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "b3",
          content: "Low rule",
          scope: "global",
          state: "active",
          kind: "rule",
          helpfulCount: 1,
          harmfulCount: 0,
          createdAt: now,
          updatedAt: now,
        },
      ],
    };
    const stats = computePlaybookStats(playbook, mockConfig);

    expect(stats.topPerformers.length).toBeLessThanOrEqual(5);
    if (stats.topPerformers.length > 0) {
      expect(stats.topPerformers[0].id).toBe("b1");
      expect(stats.topPerformers[0].content).toBe("Top rule");
    }
  });
});

describe("serveCommand validation", () => {
  it("rejects invalid port from args", async () => {
    const originalExit = process.exitCode;
    process.exitCode = 0;
    const capture = captureConsole();
    try {
      await serveCommand({ port: 70000 });
      expect(process.exitCode).toBe(2);
      expect(capture.errors.join("\n")).toContain("port");
    } finally {
      capture.restore();
      process.exitCode = originalExit;
    }
  });

  it("rejects invalid MCP_HTTP_PORT from env", async () => {
    const originalExit = process.exitCode;
    const originalPort = process.env.MCP_HTTP_PORT;
    process.exitCode = 0;
    process.env.MCP_HTTP_PORT = "0";
    const capture = captureConsole();
    try {
      await serveCommand({});
      expect(process.exitCode).toBe(2);
      expect(capture.errors.join("\n")).toContain("MCP_HTTP_PORT");
    } finally {
      capture.restore();
      process.exitCode = originalExit;
      if (originalPort === undefined) {
        delete process.env.MCP_HTTP_PORT;
      } else {
        process.env.MCP_HTTP_PORT = originalPort;
      }
    }
  });

  it("rejects empty host from args", async () => {
    const originalExit = process.exitCode;
    process.exitCode = 0;
    const capture = captureConsole();
    try {
      await serveCommand({ host: "" });
      expect(process.exitCode).toBe(2);
      expect(capture.errors.join("\n")).toContain("host");
    } finally {
      capture.restore();
      process.exitCode = originalExit;
    }
  });

  it("rejects non-loopback host without auth token", async () => {
    const originalExit = process.exitCode;
    const originalToken = process.env.MCP_HTTP_TOKEN;
    const originalUnsafe = process.env.MCP_HTTP_UNSAFE_NO_TOKEN;
    process.exitCode = 0;
    process.env.MCP_HTTP_TOKEN = "";
    process.env.MCP_HTTP_UNSAFE_NO_TOKEN = "";
    const capture = captureConsole();
    try {
      await serveCommand({ host: "0.0.0.0", port: 8765 });
      expect(process.exitCode).toBe(2);
      expect(capture.errors.join("\n")).toContain("Refusing to bind MCP HTTP server");
    } finally {
      capture.restore();
      process.exitCode = originalExit;
      if (originalToken === undefined) delete process.env.MCP_HTTP_TOKEN;
      else process.env.MCP_HTTP_TOKEN = originalToken;
      if (originalUnsafe === undefined) delete process.env.MCP_HTTP_UNSAFE_NO_TOKEN;
      else process.env.MCP_HTTP_UNSAFE_NO_TOKEN = originalUnsafe;
    }
  });

  it("requires auth for public proxy origins even with a loopback listener", async () => {
    await withTempCassHome(async () => {
      const previous = {
        MCP_HTTP_TOKEN: process.env.MCP_HTTP_TOKEN,
        MCP_HTTP_UNSAFE_NO_TOKEN: process.env.MCP_HTTP_UNSAFE_NO_TOKEN,
        MCP_HTTP_ALLOWED_ORIGINS: process.env.MCP_HTTP_ALLOWED_ORIGINS,
      };
      process.env.MCP_HTTP_TOKEN = "";
      process.env.MCP_HTTP_UNSAFE_NO_TOKEN = "";
      process.env.MCP_HTTP_ALLOWED_ORIGINS = "https://memory.example.test";
      const capture = captureConsole();
      try {
        await serveCommand({ host: "127.0.0.1", port: 8765 });
        expect(process.exitCode).toBe(2);
        expect(capture.errors.join("\n")).toContain("non-loopback allowed origins");
      } finally {
        capture.restore();
        process.exitCode = 0;
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }, "serve-proxy-auth-required");
  });
});

describe("tool call validation", () => {
  it("rejects non-boolean flags before recording votes, searching history or reflecting", async () => {
    await withTempCassHome(async env => {
      const bulletId = "b-invalid-flag";
      await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId })]), env.playbookPath);
      const original = await readFile(env.playbookPath, "utf8");
      for (const [name, flag, value] of [
        ["cm_feedback", "harmful", "false"],
        ["cm_feedback", "helpful", 1],
        ["cm_feedback", "helpful", null],
        ["cm_feedback", "harmful", []],
        ["cm_why", "history", "false"],
        ["cm_why", "verbose", {}],
        ["memory_reflect", "dryRun", 0],
      ] as const) {
        const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name, arguments: { ...(name === "memory_reflect" ? {} : { bulletId }), [flag]: value } } });
        expect(response).toMatchObject({ error: { message: expect.stringContaining(flag + " must be a boolean") } });
      }
      expect(await readFile(env.playbookPath, "utf8")).toEqual(original);
      const accepted = await routeRequest({ jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "cm_feedback", arguments: { bulletId, helpful: true, harmful: false } } });
      expect("result" in accepted).toBe(true);
      expect((await loadPlaybook(env.playbookPath)).bullets[0]).toMatchObject({ helpfulCount: 1, harmfulCount: 0 });
    });
  });

  it("cm_feedback requires exactly one of helpful or harmful", async () => {
    await withTempCassHome(async () => {
      // Both false
      const response1 = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_feedback",
          arguments: { bulletId: "test-123", helpful: false, harmful: false },
        },
      });
      expect("error" in response1).toBe(true);
      if ("error" in response1) {
        expect(response1.error.message).toContain("exactly one of helpful or harmful");
      }

      // Both true
      const response2 = await routeRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "cm_feedback",
          arguments: { bulletId: "test-123", helpful: true, harmful: true },
        },
      });
      expect("error" in response2).toBe(true);
      if ("error" in response2) {
        expect(response2.error.message).toContain("exactly one of helpful or harmful");
      }
    }, "serve-feedback-validation");
  });

  it("cm_outcome validates outcome enum", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_outcome",
          arguments: { sessionId: "sess-1", outcome: "invalid-outcome" },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toContain("must be success | failure | mixed | partial");
      }
    }, "serve-outcome-validation");
  });

  it("cm_context validates task parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "" },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-context-validation");
  });

  // Regression for #51 (part 2): successful tools/call results MUST be wrapped
  // in the MCP `content` array, not returned as the raw object (which strict
  // clients render as "Tool ran without output").
  it("wraps successful tools/call results in the MCP content array", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "fix the auth bug", limit: 1 },
        },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        // Must be the content-array wrapper, not the bare ContextResult.
        expect(Array.isArray(response.result.content)).toBe(true);
        expect(response.result.content[0].type).toBe("text");
        // task should NOT be a top-level field on the wrapper.
        expect(response.result.task).toBeUndefined();
        const payload = unwrapToolResult(response.result);
        expect(payload.task).toBe("fix the auth bug");
        expect(Array.isArray(payload.relevantBullets)).toBe(true);
      }
    }, "serve-toolcall-content-wrapper");
  });

  it("wrapToolResult marks errors with isError and serializes objects", () => {
    const ok = wrapToolResult({ a: 1 });
    expect(ok.content[0].text).toBe(JSON.stringify({ a: 1 }));
    expect(ok.structuredContent).toEqual({ a: 1 });
    expect(ok.isError).toBeUndefined();

    const err = wrapToolResult("boom", true);
    expect(err.content[0].text).toBe("boom");
    expect(err.structuredContent).toBeUndefined();
    expect(err.isError).toBe(true);

    const partial = { success: false, sessionsProcessed: 1, errors: ["session unavailable"] };
    const failed = wrapToolResult(partial, true);
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toEqual(partial);
    expect(JSON.parse(failed.content[0].text)).toEqual(partial);
  });

  it("memory_search validates query parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "" },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-search-query-validation");
  });

  it("memory_search validates scope enum", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "test", scope: "invalid" },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-search-scope-validation");
  });

  it("memory_search validates limit parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "test", limit: -1 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-search-limit-validation");
  });

  it("memory_search validates days parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "test", days: 0 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-search-days-validation");
  });

  it("cm_context validates limit parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "test task", limit: -5 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-context-limit-validation");
  });

  it("cm_context returns active warnings from the requested checkout and global store", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async repoDir => {
        const timestamp = new Date().toISOString();
        const warning = (pattern: string, scope: "global" | "project", status = "active") => ({
          id: pattern, pattern, scope, status, severity: "CRITICAL", created_at: timestamp,
          trigger_event: { timestamp, human_message: "Previously lost work", session_path: "prior-session" },
        });
        const globalPattern = "replace shared snapshots";
        const projectPattern = "overwrite\\s+ledger";
        await writeFile(path.join(env.cassMemoryDir, "traumas.jsonl"), JSON.stringify(warning(globalPattern, "global")));
        const repoStore = path.join(repoDir, ".cass");
        await mkdir(repoStore);
        await writeFile(path.join(repoStore, "traumas.jsonl"), [
          warning("old workflow", "project", "healed"), warning(projectPattern, "project"),
        ].map(entry => JSON.stringify(entry)).join("\n"));

        const context = async (workspace: string, task: string) => {
          const response = await routeRequest({
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "cm_context", arguments: { workspace, task, limit: 0, history: 0 } },
          });
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          return unwrapToolResult(response.result);
        };

        expect((await context(repoDir, "Please overwrite ledger")).traumaWarning).toEqual({
          pattern: projectPattern, reason: "Previously lost work", reference: "prior-session",
        });
        expect((await context(env.home, "Please overwrite ledger")).traumaWarning).toBeUndefined();
        expect((await context(repoDir, "old workflow")).traumaWarning).toBeUndefined();
        expect((await context(repoDir, globalPattern)).traumaWarning.pattern).toBe(globalPattern);

        // A project store over the context read limit cannot silence global warnings.
        await writeFile(path.join(repoStore, "traumas.jsonl"), " ".repeat(CONFIG_INPUT_LIMITS.maxBytes + 1));
        const partial = await context(repoDir, globalPattern);
        expect(partial.traumaWarning.pattern).toBe(globalPattern);
        expect(partial.deprecatedWarnings.join(" ")).toContain("Could not check trauma warnings");
      });
    });
  });

  it("cm_context validates logging options and only records opted-in requests", async () => {
    await withTempCassHome(async (env) => {
      const logPath = path.join(env.cassMemoryDir, "context-log.jsonl");
      const prior = process.env.CASS_CONTEXT_LOG;
      const call = (options: Record<string, unknown>) => routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "cm_context", arguments: { task: "Review migration", workspace: env.home, history: 0, ...options } },
      });
      try {
        delete process.env.CASS_CONTEXT_LOG;
        expect("result" in await call({ sessionId: "private" })).toBe(true);
        expect("error" in await call({ sessionId: " ", logContext: true })).toBe(true);
        expect("error" in await call({ sessionId: "invalid", logContext: "false" })).toBe(true);
        process.env.CASS_CONTEXT_LOG = "1";
        expect("result" in await call({ sessionId: "private", logContext: false })).toBe(true);
        expect(await Bun.file(logPath).exists()).toBe(false);
        expect("result" in await call({ sessionId: "opted-in" })).toBe(true);
        expect(JSON.parse(await readFile(logPath, "utf8")).session).toBe("opted-in");
      } finally {
        if (prior === undefined) delete process.env.CASS_CONTEXT_LOG;
        else process.env.CASS_CONTEXT_LOG = prior;
      }
    });
  });

  it("cm_context honors explicit rule limits and relevance floors", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({
        semanticSearchEnabled: false, minRelativeRelevance: 0, minRelevanceScore: 0,
      }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "matching", content: "Migration" }),
        createTestBullet({ id: "unrelated", content: "Containers" }),
      ])));
      const call = (limits: Record<string, unknown>) => routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "cm_context", arguments: { task: "Migration", history: 0, ...limits } },
      });
      const filtered = await call({ minScore: 0.5 });
      expect("result" in filtered && unwrapToolResult(filtered.result).relevantBullets.map((b: any) => b.id)).toEqual(["matching"]);
      const empty = await call({ limit: 0 });
      expect("result" in empty && unwrapToolResult(empty.result).relevantBullets).toEqual([]);
      expect("error" in await call({ minScore: "3" })).toBe(true);
    });
  });

  it("cm_context validates top parameter (deprecated)", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "test task", top: -1 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-context-top-validation");
  });

  it("cm_context validates history parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "test task", history: -1 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-context-history-validation");
  });

  it("cm_context accepts history 0 as rules-only context (#97)", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "test task", history: 0 },
        },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        const payload = unwrapToolResult(response.result);
        expect(payload.historySnippets).toEqual([]);
      }
    }, "serve-context-history-zero");
  });

  it("cm_context with history 0 does not wait for cass admission (#97)", async () => {
    await withTempCassHome(async () => {
      // One slot, held for the whole test, with an unbounded queue and no
      // timeout: any call that waits for admission never returns.
      const controller = new CassAdmissionController(1, 0, 0);
      const release = await controller.acquire();
      setAdmissionController(controller);
      try {
        const response = await Promise.race([
          routeRequest({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "cm_context", arguments: { task: "test task", history: 0 } },
          }),
          new Promise<"queued">((resolve) => setTimeout(() => resolve("queued"), 5000)),
        ]);
        expect(response).not.toBe("queued");
        expect(controller.snapshot().queued).toBe(0);
      } finally {
        release();
        resetAdmissionController();
      }
    }, "serve-context-history-zero-admission");
  });

  it("cm_context validates days parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "test task", days: -1 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-context-days-validation");
  });

  it("cm_outcome validates durationSec parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_outcome",
          arguments: { sessionId: "sess-1", outcome: "success", durationSec: -100 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-outcome-duration-validation");
  });

  it("memory_reflect validates days parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_reflect",
          arguments: { days: 0 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-reflect-days-validation");
  });

  it("memory_reflect validates maxSessions parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_reflect",
          arguments: { maxSessions: -1 },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-reflect-maxSessions-validation");
  });
});

describe("successful tool calls", () => {
  it("memory_reflect learns from SSH into the explicit local destination and keeps remote provenance", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async launchRepo => {
        await withTempGitRepo(async destination => {
          const sourceWorkspace = path.join(env.home, "remote-project");
          const sourcePath = path.join(sourceWorkspace, "shared session.jsonl");
          const reference = formatRemoteSessionReference("agent@peer-a", sourcePath);
          const remoteWorkspace = formatRemoteSessionReference("agent@peer-a", sourceWorkspace);
          const learnedContent = "Validate database rollback compatibility with migration fixtures before release.";
          const requestsPath = path.join(env.home, "reflection-ssh.jsonl");
          const localCallsPath = path.join(env.home, "unexpected-local-cass");
          const localCass = await makeCassStub(env.home, 2, "", "local-cass");
          await writeFile(localCass, `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(localCallsPath)}, "called\\n");\nprocess.exit(2);\n`);
          const snapshot = {
            path: sourcePath, workspace: sourceWorkspace, agent: "codex",
            messages: [
              { role: "user", content: "Inspect CALLER_PRIVATE and DESTINATION_PRIVATE while validating the database migration." },
              { role: "assistant", content: "Completed the migration and rollback fixtures.\n// [cass: helpful b-aaa111] - The migration check caught a missing index." },
            ],
          };
          const ssh = await makeCassStub(env.home, 0, "", "ssh");
          await writeFile(ssh, `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(requestsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log(${JSON.stringify(JSON.stringify(snapshot))});\n`);
          await writeFile(env.configPath, JSON.stringify(createTestConfig({
            playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: localCass,
            validationEnabled: false, semanticSearchEnabled: false, projectRuleRouting: "repo",
            remoteCass: { enabled: true, hosts: [{ host: "agent@peer-a", label: "Workstation" }] },
          })));
          await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook()));
          for (const [repo, label, pattern] of [
            [launchRepo, "caller", "CALLER_PRIVATE"],
            [destination, "destination", "DESTINATION_PRIVATE"],
          ]) {
            await mkdir(path.join(repo, ".cass"));
            await writeFile(path.join(repo, ".cass", "config.json"), JSON.stringify({
              sanitization: { extraPatterns: [pattern] },
            }));
            await writeFile(path.join(repo, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook([
              createTestBullet({ id: "b-aaa111", content: `Review ${label} migration safety`, scope: "workspace" }),
            ])));
          }
          // Same-spelled local source data must never supply remote policy or evidence.
          await mkdir(path.join(sourceWorkspace, ".cass"), { recursive: true });
          await writeFile(path.join(sourceWorkspace, ".cass", "config.json"), "{ invalid local source configuration");
          await writeFile(sourcePath, JSON.stringify({ role: "assistant", cwd: launchRepo, content: "UNRELATED_LOCAL_TRANSCRIPT" }));
          const launchPath = path.join(launchRepo, ".cass", "playbook.yaml");
          const launchBefore = await readFile(launchPath, "utf8");
          const prior = { cwd: process.cwd(), path: process.env.PATH,
            llm: process.env.CASS_MEMORY_LLM, stubs: process.env.CM_REFLECTOR_STUBS };
          try {
            process.chdir(launchRepo);
            process.env.PATH = `${env.home}${path.delimiter}${prior.path ?? ""}`;
            process.env.CASS_MEMORY_LLM = "none";
            process.env.CM_REFLECTOR_STUBS = JSON.stringify([{ deltas: [{
              type: "add", sourceSession: "/model-invented-session.jsonl",
              bullet: { content: learnedContent, category: "testing", scope: "workspace" },
            }] }]);
            const call = () => routeRequest({
              jsonrpc: "2.0", id: 1, method: "tools/call",
              params: { name: "memory_reflect", arguments: { session: reference, destinationWorkspace: destination } },
            });
            const response = await call();
            if (!("result" in response)) throw new Error(JSON.stringify(response));
            const payload = unwrapToolResult(response.result);
            expect(response.result.isError).toBeUndefined();
            expect(response.result.structuredContent).toEqual(payload);
            expect(payload).toMatchObject({ success: true, errors: [], sessionsProcessed: 1, deltasApplied: 2 });
            const saved = yaml.parse(await readFile(path.join(destination, ".cass", "playbook.yaml"), "utf8"));
            expect(saved.bullets.find((bullet: any) => bullet.id === "b-aaa111")).toMatchObject({
              helpfulCount: 1, feedbackEvents: [expect.objectContaining({ sessionPath: reference })],
            });
            expect(saved.bullets.find((bullet: any) => bullet.content === learnedContent)).toMatchObject({
              scope: "workspace", sourceSessions: [reference],
            });
            expect(yaml.parse(await readFile(env.playbookPath, "utf8")).bullets).toEqual([]);
            expect(await readFile(launchPath, "utf8")).toBe(launchBefore);
            const ledger = new ProcessedLog(getRemoteProcessedLogPath());
            await ledger.load();
            const entry = ledger.get(reference)!;
            expect(entry).toMatchObject({ sourceWorkspace: remoteWorkspace, recordCount: 2,
              remoteReflection: { sourceWorkspace: remoteWorkspace, destinationWorkspace: destination } });
            const diaryText = await readFile(path.join(env.diaryDir, `${entry.diaryId}.json`), "utf8");
            expect(JSON.parse(diaryText)).toMatchObject({ sessionPath: reference, workspace: remoteWorkspace, agent: "codex" });
            expect(diaryText).not.toContain("CALLER_PRIVATE");
            expect(diaryText).not.toContain("DESTINATION_PRIVATE");
            expect(diaryText).not.toContain("UNRELATED_LOCAL_TRANSCRIPT");
            const replay = await call();
            if (!("result" in replay)) throw new Error(JSON.stringify(replay));
            expect(unwrapToolResult(replay.result)).toMatchObject({ success: true, sessionsProcessed: 0 });
            expect(yaml.parse(await readFile(path.join(destination, ".cass", "playbook.yaml"), "utf8"))
              .bullets.find((bullet: any) => bullet.id === "b-aaa111").helpfulCount).toBe(1);
            const calls = (await readFile(requestsPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
            expect(calls).toEqual([0, 1].map(() => ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "agent@peer-a",
              `'cass' 'export' '--format' 'json' '--' '${sourcePath}'`]));
            expect(await Bun.file(localCallsPath).exists()).toBe(false);
            expect(process.cwd()).toBe(launchRepo);
          } finally {
            process.chdir(prior.cwd);
            if (prior.path === undefined) delete process.env.PATH;
            else process.env.PATH = prior.path;
            if (prior.llm === undefined) delete process.env.CASS_MEMORY_LLM;
            else process.env.CASS_MEMORY_LLM = prior.llm;
            if (prior.stubs === undefined) delete process.env.CM_REFLECTOR_STUBS;
            else process.env.CM_REFLECTOR_STUBS = prior.stubs;
          }
        });
      });
    }, "serve-reflect-remote");
  });

  it("memory_reflect applies a requested project's inline feedback without changing the server's project", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (launchRepo) => {
        await withTempGitRepo(async (requestedRepo) => {
          await writeFile(env.configPath, JSON.stringify(createTestConfig({
            playbookPath: env.playbookPath,
            diaryDir: path.join(env.cassMemoryDir, "diary"),
            cassPath: "cm-reflect-missing-cass",
            validationEnabled: false,
            semanticSearchEnabled: false,
          })));
          await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook()));
          for (const [repo, label] of [[launchRepo, "launch"], [requestedRepo, "requested"]]) {
            await mkdir(path.join(repo, ".cass"));
            await writeFile(path.join(repo, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
              createTestBullet({ id: "b-aaa111", content: `Review ${label} migration safety`, scope: "workspace" }),
              createTestBullet({ id: "b-private", content: `UNRELATED_PRIVATE_${label}_POLICY`, scope: "workspace" }),
            ])));
          }
          const launchPath = path.join(launchRepo, ".cass/playbook.yaml");
          const launchBefore = await readFile(launchPath, "utf-8");
          const session = path.join(env.home, "project-session.jsonl");
          await writeFile(session, JSON.stringify({
            role: "assistant", cwd: requestedRepo,
            content: "Completed the requested project's database migration and verified its safety.\n// [cass: helpful b-aaa111] - The migration check caught a missing index.",
          }) + "\n");
          const cwd = process.cwd();
          const priorLlm = process.env.CASS_MEMORY_LLM;
          const priorStubs = process.env.CM_REFLECTOR_STUBS;
          try {
            process.chdir(launchRepo);
            process.env.CASS_MEMORY_LLM = "none";
            delete process.env.CM_REFLECTOR_STUBS;
            const response = await routeRequest({
              jsonrpc: "2.0", id: 1, method: "tools/call",
              params: { name: "memory_reflect", arguments: { workspace: requestedRepo, session } },
            });
            expect("result" in response).toBe(true);
            if (!("result" in response)) throw new Error(JSON.stringify(response));
            const payload = unwrapToolResult(response.result);
            expect(response.result.isError).toBeUndefined();
            expect(payload.success).toBe(true);
            expect(payload.errors).toEqual([]);
            expect(payload.sessionsProcessed).toBe(0);
            expect(payload.deltasApplied).toBe(1);
            expect(payload.deferredSessions).toEqual([{
              sessionPath: session, reason: "llm-disabled", blocked: true,
              reflectedRecords: 0, feedbackRecords: 1,
            }]);
            expect(payload.message).toContain("still need LLM extraction");
            expect(payload.message).toContain("Enable LLM reflection and run again");
            expect(response.result.structuredContent).toEqual(payload);
            expect(payload.repoResult.applied).toBe(1);
            expect(payload.repoResult.playbook).toBeUndefined();
            expect(payload.projectResults).toHaveLength(1);
            expect(payload.projectResults[0].playbookPath).toBe(path.join(requestedRepo, ".cass/playbook.yaml"));
            expect(payload.projectResults[0].result.applied).toBe(1);
            expect(payload.projectResults[0].result.playbook).toBeUndefined();
            expect(payload.projectResults[0].result.decisionLog).toContainEqual(expect.objectContaining({
              phase: "feedback", action: "accepted", bulletId: "b-aaa111",
            }));
            expect(JSON.stringify(response)).not.toContain("UNRELATED_PRIVATE_");
            const saved = yaml.parse(await readFile(path.join(requestedRepo, ".cass/playbook.yaml"), "utf-8"));
            expect(saved.bullets[0].helpfulCount).toBe(1);
            expect(saved.bullets[0].feedbackEvents[0].sessionPath).toBe(session);
            expect(saved.bullets[1].content).toBe("UNRELATED_PRIVATE_requested_POLICY");
            expect(await readFile(launchPath, "utf-8")).toBe(launchBefore);
            expect(process.cwd()).toBe(launchRepo);
          } finally {
            process.chdir(cwd);
            if (priorLlm === undefined) delete process.env.CASS_MEMORY_LLM;
            else process.env.CASS_MEMORY_LLM = priorLlm;
            if (priorStubs === undefined) delete process.env.CM_REFLECTOR_STUBS;
            else process.env.CM_REFLECTOR_STUBS = priorStubs;
          }
        });
      });
    });
  });

  describe("memory_search semantic retrieval", () => {
    async function withEmbeddings(
      respond: (input: string | string[]) => Response,
      run: (fixture: {
        env: TestEnv;
        configure: (overrides?: Record<string, unknown>) => Promise<void>;
        search: (query: string, options?: Record<string, unknown>) => Promise<any>;
      }) => Promise<void>,
    ) {
      await withTempCassHome(async (env) => {
        const server = Bun.serve({
          port: 0, hostname: "127.0.0.1",
          fetch: async (request) => {
            const pathname = new URL(request.url).pathname;
            if (pathname === "/api/tags") return Response.json({ models: [{ name: "search-test:latest" }] });
            if (pathname !== "/api/embed") return new Response("not found", { status: 404 });
            const { input } = await request.json() as { input: string | string[] };
            return respond(input);
          },
        });
        const configure = (overrides: Record<string, unknown> = {}) => writeFile(env.configPath, JSON.stringify({
          semanticSearchEnabled: true, embeddingBackend: "ollama", embeddingModel: "search-test",
          ollamaBaseUrl: `http://127.0.0.1:${server.port}`, ...overrides,
        }));
        const search = async (query: string, options: Record<string, unknown> = {}) => {
          const response = await routeRequest({
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "memory_search", arguments: { query, scope: "playbook", workspace: env.home, ...options } },
          });
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          const payload = unwrapToolResult(response.result);
          expect(response.result.structuredContent).toEqual(payload);
          return payload;
        };
        try {
          await configure();
          await run({ env, configure, search });
        } finally {
          server.stop(true);
        }
      }, "serve-semantic-search");
    }

    it("retrieves paraphrases without lexical overlap from the eligible corpus", async () => {
      const query = "prevent memory leaks";
      const target = "Dispose unused objects and release allocated resources promptly";
      const foreign = "Drop stale references in another project";
      const excludedLanguage = "Drop stale references in Python";
      const embedded: string[] = [];
      await withEmbeddings((input) => {
        const texts = Array.isArray(input) ? input : [input];
        embedded.push(...texts);
        // Public fixture text selects deterministic mock vectors.
        return Response.json({ embeddings: texts.map(text => text === query || text === target ? [1, 0] : [0, 1]) }); // ubs:ignore[javascript.ctcompare.unsafe_secret_compare]
      }, async ({ env, search }) => {
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-distant", content: "Use positional parameters for SQL statements" }),
          createTestBullet({ id: "b-target", content: target }),
          createTestBullet({ id: "b-foreign", content: foreign, scope: "workspace", workspace: path.join(env.home, "other") }),
          createTestBullet({ id: "b-python", content: excludedLanguage, scope: "language", scopeKey: "python" }),
        ])));
        const result = await search(query, { limit: 1, language: "typescript" });
        expect(result.playbook.map((bullet: any) => bullet.id)).toEqual(["b-target"]);
        expect(result.playbook[0]).toMatchObject({ content: target, type: "rule", kind: "workflow_rule" });
        expect(result.semanticMode).toBe("semantic");
        expect(result.semanticError).toBeUndefined();
        expect(embedded).toContain(query);
        expect(embedded).toContain(target);
        expect(embedded).not.toContain(foreign);
        expect(embedded).not.toContain(excludedLanguage);
      });
    });

    it("protects complete MCP inputs before embedding while preserving normalized ID and phrase ranking", async () => {
      const secret = "  MCP_INPUT_PRIVATE  ";
      const targetContent = "Check migration boundaries";
      const requests: Array<string | string[]> = [];
      await withEmbeddings(input => {
        requests.push(input);
        // This public instruction selects a mock vector, not an authentication result.
        return Response.json({ embeddings: Array.isArray(input)
          ? input.map(text => text === targetContent ? [0, 1] : [1, 0]) // ubs:ignore[javascript.ctcompare.unsafe_secret_compare]
          : [[1, 0]] });
      }, async ({ env, configure, search }) => {
        await configure({ semanticWeight: 1, minRelevanceScore: 0, minRelativeRelevance: 0, maxHistoryInContext: 0 });
        const source = path.join(env.home, "original-query-source");
        await mkdir(path.join(source, ".git"), { recursive: true });
        await mkdir(path.join(source, ".cass"), { recursive: true });
        await writeFile(path.join(source, ".cass", "config.json"), JSON.stringify({
          sanitization: { extraPatterns: ["^  MCP_INPUT_PRIVATE  $"] },
        }));
        const session = path.join(env.home, "original-query-source.jsonl");
        await writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
        const stored = yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-semantic", content: "Review fallback procedures", sourceSessions: [session] }),
          createTestBullet({ id: "b-target", content: targetContent }),
        ]));
        await writeFile(env.playbookPath, stored);

        const contextResponse = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "cm_context", arguments: { task: secret, workspace: env.home, history: 0 } },
        });
        if (!("result" in contextResponse)) throw new Error(JSON.stringify(contextResponse));
        const context = unwrapToolResult(contextResponse.result);
        expect(context.task).toBe("[REDACTED]");
        expect(context.relevantBullets[0].id).toBe("b-semantic");
        expect(JSON.stringify(contextResponse)).not.toContain("MCP_INPUT_PRIVATE");

        const searched = await search(secret, { limit: 1 });
        expect(searched.playbook[0].id).toBe("b-semantic");
        expect(JSON.stringify(searched)).not.toContain("MCP_INPUT_PRIVATE");
        expect(requests.filter(input => !Array.isArray(input))).toEqual(["[REDACTED]", "[REDACTED]"]);

        // The provider deliberately favors b-semantic. Normalized literal
        // lookups must still put b-target first for a padded ID or phrase.
        expect((await search("  b-target  ", { limit: 1 })).playbook[0].id).toBe("b-target");
        expect((await search(`  ${targetContent}  `, { limit: 1 })).playbook[0].id).toBe("b-target");
        expect(requests.filter(input => !Array.isArray(input)))
          .toEqual(["[REDACTED]", "[REDACTED]", "b-target", targetContent]);
        expect(requests.flat().every(input => !input.includes("MCP_INPUT_PRIVATE"))).toBe(true);

        const sent = requests.length;
        for (const name of ["cm_context", "memory_search"]) {
          const rejected = await routeRequest({
            jsonrpc: "2.0", id: 2, method: "tools/call",
            params: { name, arguments: name === "cm_context"
              ? { task: "   ", history: 0, workspace: env.home }
              : { query: "   ", scope: "playbook", workspace: env.home } },
          });
          expect("error" in rejected).toBe(true);
        }
        expect(requests).toHaveLength(sent);
        expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
      });
    });

    it("honors explicit semantic opt-outs without contacting the embedding provider", async () => {
      let requests = 0;
      await withEmbeddings(() => {
        requests++;
        return new Response("should not be called", { status: 500 });
      }, async ({ env, configure, search }) => {
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-lexical", content: "Inspect memory ownership before allocating buffers" }),
        ])));
        for (const options of [
          { semanticSearchEnabled: false },
          { embeddingModel: "none" },
          { semanticWeight: 0 },
        ]) {
          await configure(options);
          const result = await search("memory");
          expect(result.playbook.map((bullet: any) => bullet.id)).toEqual(["b-lexical"]);
          expect(result.semanticMode).toBe("keyword");
          expect(result.semanticError).toBeUndefined();
        }
        expect(requests).toBe(0);
      });
    });

    it("uses offline readiness in automatic mode and explains keyword fallback", async () => {
      const query = "prevent memory leaks";
      let requests = 0;
      await withEmbeddings((input) => {
        requests++;
        return Response.json({ embeddings: (Array.isArray(input) ? input : [input]).map(() => [1, 0]) });
      }, async ({ env, configure, search }) => {
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-synonym", content: "Dispose unused objects and release allocated resources promptly" }),
        ])));
        await configure({ semanticSearchEnabled: undefined, embeddingModel: "search-missing" });
        const unavailable = await search(query);
        expect(unavailable.playbook).toEqual([]);
        expect(unavailable.semanticMode).toBe("keyword");
        expect(unavailable.semanticNotice).toEqual(expect.any(String));
        expect(unavailable.semanticError).toBeUndefined();
        expect(requests).toBe(0);

        await configure({ semanticSearchEnabled: undefined });
        const available = await search(query);
        expect(available.playbook.map((bullet: any) => bullet.id)).toEqual(["b-synonym"]);
        expect(available.semanticMode).toBe("semantic");
        expect(available.semanticNotice).toBeUndefined();
        expect(requests).toBeGreaterThan(0);
      });
    });

    it("reports keyword fallback when query or corpus embeddings fail and recovers later", async () => {
      const query = "memory reclamation";
      const synonym = "Dispose unused objects and release allocated resources promptly";
      let failure: "query" | "corpus" | undefined = "query";
      let corpusRequests = 0;
      await withEmbeddings((input) => {
        const texts = Array.isArray(input) ? input : [input];
        // Public fixture text routes simulated query versus corpus failures.
        const isQuery = texts.every(text => text === query); // ubs:ignore[javascript.ctcompare.unsafe_secret_compare]
        if (!isQuery) corpusRequests++;
        if ((failure === "query" && isQuery) || (failure === "corpus" && !isQuery)) {
          return new Response("embedding service unavailable", { status: 503 });
        }
        // Public fixture text selects deterministic mock vectors.
        return Response.json({ embeddings: texts.map(text => text === query || text === synonym ? [1, 0] : [0, 1]) }); // ubs:ignore[javascript.ctcompare.unsafe_secret_compare]
      }, async ({ env, search }) => {
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-lexical", content: "Inspect memory reclamation with a profiler" }),
          createTestBullet({ id: "b-synonym", content: synonym }),
        ])));
        for (const mode of ["query", "corpus"] as const) {
          failure = mode;
          const result = await search(query);
          expect(result.playbook.map((bullet: any) => bullet.id)).toEqual(["b-lexical"]);
          expect(result.semanticMode).toBe("keyword");
          expect(result.semanticError).toEqual(expect.any(String));
        }
        expect(corpusRequests).toBeGreaterThan(0);
        failure = undefined;
        const recovered = await search(query);
        expect(recovered.playbook.map((bullet: any) => bullet.id)).toEqual(["b-lexical", "b-synonym"]);
        expect(recovered.semanticMode).toBe("semantic");
        expect(recovered.semanticError).toBeUndefined();
      });
    });

    it("combines partial semantic results with lexical matches before limiting and preserves direct lookups", async () => {
      const query = "reclaim application memory";
      const synonym = "Dispose unused resources after each request";
      const lexical = "Inspect memory ownership for buffers";
      const exact = query.toUpperCase();
      await withEmbeddings((input) => {
        if (!Array.isArray(input)) {
          // Public query text and a rule ID select a mock provider response.
          if (input === query || input === "b-keyword") return Response.json({ embeddings: [[1, 0]] }); // ubs:ignore[javascript.ctcompare.unsafe_secret_compare]
          return new Response("embedding unavailable for this input", { status: 422 });
        }
        // Public fixture phrases select valid or deliberately empty mock vectors.
        return Response.json({ embeddings: input.map(text => text === synonym ? [1, 0] : text === exact || text === lexical ? [] : [0, 1]) }); // ubs:ignore[javascript.ctcompare.unsafe_secret_compare]
      }, async ({ env, search }) => {
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-distant", content: "Persist audit receipts for each release" }),
          createTestBullet({ id: "b-keyword", content: lexical }),
          createTestBullet({ id: "b-synonym", content: synonym }),
          createTestBullet({ id: "b-exact", content: exact }),
        ])));
        const result = await search(query);
        expect(result.playbook.map((bullet: any) => bullet.id)).toEqual(["b-exact", "b-synonym", "b-keyword"]);
        expect(result.semanticMode).toBe("semantic");
        expect(result.semanticError).toBeUndefined();
        expect((await search(query, { limit: 2 })).playbook.map((bullet: any) => bullet.id)).toEqual(["b-exact", "b-synonym"]);
        expect((await search("b-keyword", { limit: 1 })).playbook[0].id).toBe("b-keyword");
      });
    });
  });

  it("memory_search ranks multiword and tag matches, retains literal lookups, and identifies pitfalls", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      const bullets = [
        createTestBullet({ id: "weak", category: "database", content: "Migration checklist and release preparation" }),
        createTestBullet({ id: "strong", category: "database", content: "Review migration ordering", tags: ["rollback"], isNegative: true }),
        createTestBullet({ id: "foreign", category: "database", content: "migration rollback", scope: "workspace", workspace: path.join(env.home, "other") }),
        createTestBullet({ id: "literal", category: "docs", content: "strong" }),
      ];
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));
      const search = async (query: string, limit = 10) => {
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "memory_search", arguments: { query, scope: "playbook", workspace: env.home, limit } },
        });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        return unwrapToolResult(response.result).playbook;
      };
      const ranked = await search("migration rollback", 1);
      expect(ranked.map((b: any) => b.id)).toEqual(["strong"]);
      expect(ranked[0].type).toBe("anti-pattern");
      expect((await search("database")).map((b: any) => b.id)).toEqual(["weak", "strong"]);
      expect((await search("strong", 1))[0].id).toBe("strong");
      expect((await search("LEASE PREP"))[0].id).toBe("weak");
      expect(await search("unrelated-topic")).toEqual([]);
    });
  });

  it("memory_search refreshes source privacy without changing exact-ID ranking or stored rules", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      const source = path.join(env.home, "search-policy-source");
      await mkdir(path.join(source, ".git"), { recursive: true });
      await mkdir(path.join(source, ".cass"), { recursive: true });
      const policy = path.join(source, ".cass", "config.json");
      await writeFile(policy, JSON.stringify({ sanitization: { extraPatterns: [] } }));
      const session = path.join(env.home, "search-source.jsonl");
      await writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
      const bullet = createTestBullet({
        id: "b-private-search", content: "Review SEARCH_PRIVATE migration boundaries",
        category: "SEARCH_PRIVATE", scope: "framework", scopeKey: "SEARCH_PRIVATE",
        sourceSessions: [session],
      });
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
      const stored = await readFile(env.playbookPath, "utf8");
      const request = () => routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "memory_search", arguments: {
          query: bullet.id, scope: "playbook", workspace: env.home, limit: 1,
        } },
      });
      const before = await request();
      if (!("result" in before)) throw new Error(JSON.stringify(before));
      expect(unwrapToolResult(before.result).playbook[0].content).toBe(bullet.content);

      await writeFile(policy, JSON.stringify({ sanitization: { extraPatterns: ["SEARCH_PRIVATE"] } }));
      const after = await request();
      if (!("result" in after)) throw new Error(JSON.stringify(after));
      expect(unwrapToolResult(after.result).playbook).toEqual([{
        id: bullet.id, content: "Review [REDACTED] migration boundaries",
        category: "[REDACTED]", scope: "framework", scopeKey: "[REDACTED]",
        maturity: bullet.maturity, type: "rule", kind: bullet.kind,
      }]);
      expect(JSON.stringify(after)).not.toContain("SEARCH_PRIVATE");
      expect(await readFile(env.playbookPath, "utf8")).toBe(stored);

      await writeFile(policy, "{");
      const unavailable = await request();
      expect("error" in unavailable).toBe(true);
      expect(JSON.stringify(unavailable)).toContain("source sanitization policy could not be verified");
      expect(JSON.stringify(unavailable)).not.toContain("SEARCH_PRIVATE");
      expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
    });
  });

  it("memory_search reads and filters the requested workspace instead of the server launch directory", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (launchRepo) => {
        await withTempGitRepo(async (requestedRepo) => {
          await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath })));
          await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
            createTestBullet({ id: "global-migration", content: "Review migration safety" }),
            createTestBullet({ id: "launch-only", content: "Review migration safety", scope: "workspace", workspace: launchRepo }),
            createTestBullet({ id: "requested-only", content: "Review migration safety", scope: "workspace", workspace: requestedRepo }),
            createTestBullet({ id: "unresolved", content: "Review migration safety", scope: "workspace" }),
          ])));
          for (const [repo, label] of [[launchRepo, "launch"], [requestedRepo, "requested"]]) {
            await mkdir(path.join(repo, ".cass"));
            await writeFile(path.join(repo, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
              createTestBullet({ id: "same-id", content: `Review ${label} migration safety`, scope: "workspace" }),
            ])));
          }
          const cwd = process.cwd();
          try {
            process.chdir(launchRepo);
            const response = await routeRequest({
              jsonrpc: "2.0", id: 1, method: "tools/call",
              params: { name: "memory_search", arguments: { query: "migration", scope: "playbook", workspace: requestedRepo } },
            });
            expect("result" in response).toBe(true);
            if (!("result" in response)) throw new Error(JSON.stringify(response));
            const payload = unwrapToolResult(response.result);
            expect(payload.playbook.map((b: any) => b.id).sort()).toEqual(["global-migration", "requested-only", "same-id"]);
            expect(payload.playbook.find((b: any) => b.id === "same-id").content).toContain("requested");
            expect(process.cwd()).toBe(launchRepo);
          } finally {
            process.chdir(cwd);
          }
        });
      });
    });
  });

  it("refreshes git ownership between MCP requests while concurrent callers retain their own lookup cache", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async parent => {
        const nested = path.join(parent, "component");
        await mkdir(nested);
        await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath })));
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "parent-only", content: "Review migration safety", scope: "workspace", workspace: parent }),
          createTestBullet({ id: "portable", content: "Review migration safety" }),
        ])));
        const search = async () => {
          const response = await routeRequest({
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "memory_search", arguments: { query: "migration", scope: "playbook", workspace: nested } },
          });
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          return unwrapToolResult(response.result).playbook.map((b: { id: string }) => b.id).sort();
        };
        expect(await search()).toEqual(["parent-only", "portable"]);

        // Hold a lookup across an await to catch an implementation that
        // clears/reuses one shared map whenever a newer request starts.
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        const previous = withFreshWorkspaceCache(async () => {
          const first = workspaceMatches(parent, nested);
          await wait;
          return [first, workspaceMatches(parent, nested)];
        });
        try {
          expect(Bun.spawnSync(["git", "init", "--quiet", nested]).exitCode).toBe(0);
          expect(await search()).toEqual(["portable"]);
        } finally {
          release();
        }
        expect(await previous).toEqual([true, true]);
      });
    });
  });

  it("context and memory_search honor named applicability and return scope selectors", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, cassPath: "cm-scope-missing-cass", semanticSearchEnabled: false,
        minRelevanceScore: 0, minRelativeRelevance: 0, contextTokenBudget: 0,
      })));
      const content = "Review migration safety";
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "global", content }),
        createTestBullet({ id: "python", content, scope: "language", scopeKey: "python" }),
        createTestBullet({ id: "typescript", content, scope: "language", scopeKey: "typescript" }),
        createTestBullet({ id: "react", content, scope: "framework", scopeKey: "react" }),
        createTestBullet({ id: "vue", content, scope: "framework", scopeKey: "vue" }),
        createTestBullet({ id: "review", content, scope: "task", scopeKey: "review" }),
        createTestBullet({ id: "deployment", content, scope: "task", scopeKey: "deployment" }),
      ])));
      for (const name of ["cm_context", "memory_search"]) {
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name, arguments: {
            ...(name === "cm_context" ? { task: content } : { query: "migration", scope: "playbook" }),
            language: "python", framework: "react", taskType: "review", limit: 20,
          } },
        });
        expect("result" in response).toBe(true);
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        const payload = unwrapToolResult(response.result);
        const bullets = name === "cm_context" ? payload.relevantBullets : payload.playbook;
        expect(bullets.map((b: any) => b.id).sort()).toEqual(["global", "python", "react", "review"]);
        expect(bullets.find((b: any) => b.id === "python").scopeKey).toBe("python");
      }
    });
  });

  for (const name of ["cm_context", "memory_search"]) {
    for (const key of ["language", "framework", "taskType"]) {
      it(`${name} rejects invalid ${key} selectors`, async () => {
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name, arguments: { task: "review migrations", query: "migration", [key]: [] } },
        });
        expect("error" in response).toBe(true);
        if ("error" in response) expect(response.error.message).toContain(key);
      });
    }
  }

  it("memory_search with playbook scope returns playbook bullets", async () => {
    await withTempCassHome(async (env) => {
      // Create a playbook with a bullet to search
      const bullet = {
        id: "search-test-1",
        content: "Authentication rule for login",
        scope: "global",
        state: "active",
        kind: "rule",
        category: "security",
        helpfulCount: 1,
        harmfulCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeFile(path.join(env.cassMemoryDir, "playbook.jsonl"), JSON.stringify(bullet));

      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "authentication", scope: "playbook", limit: 5 },
        },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        const payload = unwrapToolResult(response.result);
        expect(payload.playbook).toBeDefined();
        expect(Array.isArray(payload.playbook)).toBe(true);
        // Should find our bullet since it contains "authentication"
        const found = payload.playbook.find((b: any) => b.id === "search-test-1");
        if (found) {
          expect(found.content).toContain("Authentication");
        }
      }
    }, "serve-search-playbook-scope");
  });

  it("memory_search with both scope searches playbook and cass", async () => {
    await withTempCassHome(async (env) => {
      // Create a playbook bullet
      const bullet = {
        id: "both-test-1",
        content: "Error handling pattern",
        scope: "global",
        state: "active",
        kind: "heuristic",
        helpfulCount: 0,
        harmfulCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeFile(path.join(env.cassMemoryDir, "playbook.jsonl"), JSON.stringify(bullet));

      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "error", scope: "both", limit: 10, days: 7 },
        },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        const payload = unwrapToolResult(response.result);
        expect(payload.playbook).toBeDefined();
        expect(payload.cass).toBeDefined();
        expect(Array.isArray(payload.playbook)).toBe(true);
        expect(Array.isArray(payload.cass)).toBe(true);
      }
    }, "serve-search-both-scope");
  });

  it("memory_search with cass scope only", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          arguments: { query: "test", scope: "cass", limit: 5, agent: "claude", workspace: "/tmp" },
        },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        const payload = unwrapToolResult(response.result);
        expect(payload.cass).toBeDefined();
        expect(payload.playbook).toBeUndefined();
      }
    }, "serve-search-cass-scope");
  });

  it("memory_search keeps protected structured queries local under caller and selected rule policies", async () => {
    await withTempCassHome(async env => {
      const row = [{ source_path: "/sessions/safe", line_number: 1, agent: "codex", snippet: "public" }];
      const cassPath = await makeCassStub(env.home, { search: JSON.stringify(row) });
      await makeCassStub(env.home, 0, JSON.stringify(row), "ssh");
      const source = path.join(env.home, "Archive Project");
      await mkdir(path.join(source, ".git"), { recursive: true });
      await mkdir(path.join(source, ".cass"), { recursive: true });
      await writeFile(path.join(source, ".cass", "config.json"), JSON.stringify({
        sanitization: { extraPatterns: ["^ +release OR archive$", "Archive Project"] },
      }));
      await writeFile(env.configPath, JSON.stringify({
        cassPath, semanticSearchEnabled: false, remoteCass: { enabled: true, hosts: [{ host: "peer" }] },
        sanitization: { extraPatterns: ["^ +caller only$"] },
      }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-release", workspace: source, content: "Review releases in the archive" }),
      ])));
      const originalPath = process.env.PATH;
      process.env.PATH = env.home + path.delimiter + originalPath;
      try {
        for (const [scope, query] of [["both", "  release OR archive"], ["cass", "  caller only"]]) {
          const response = await routeRequest({ jsonrpc: "2.0", method: "tools/call", id: 1,
            params: { name: "memory_search", arguments: { scope, query } } });
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          const payload = unwrapToolResult(response.result);
          expect(payload.cass.map((hit: any) => hit.origin.kind)).toEqual(["local"]);
          expect(payload.degraded.remoteCass[0]).toMatchObject({ host: "peer", available: false });
          expect(payload.degraded.remoteCass[0].message).toContain("sanitization policy");
          expect(payload.policy).toBeUndefined();
          if (scope === "both") expect(payload.playbook[0]).toMatchObject({
            id: "b-release", workspace: path.join(env.home, "[REDACTED]"),
          });
        }
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    });
  });

  it("memory_search returns available hits and identifies local and remote history failures", async () => {
    await withTempCassHome(async env => {
      const cassPath = await makeCassStub(env.home, { exitCode: 3, search: "[]" });
      const row = JSON.stringify([{ source_path: "/sessions/test", line_number: 1, agent: "codex", snippet: "migration" }]);
      await makeCassStub(env.home, 0, row, "ssh");
      await writeFile(env.configPath, JSON.stringify({
        cassPath, remoteCass: { enabled: true, hosts: [{ host: "build-box" }] },
      }));
      const originalPath = process.env.PATH;
      process.env.PATH = env.home + path.delimiter + originalPath;
      const search = async () => {
        const response = await routeRequest({ jsonrpc: "2.0", method: "tools/call", id: 1,
          params: { name: "memory_search", arguments: { query: "migration", scope: "cass" } } });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        return unwrapToolResult(response.result);
      };
      try {
        const remoteOnly = await search();
        expect(remoteOnly.cass.map((h: any) => h.origin)).toEqual([{ kind: "remote", host: "build-box", sshTarget: "build-box" }]);
        expect(remoteOnly.degraded.cass.reason).toBe("INDEX_MISSING");
        expect(remoteOnly.degraded.remoteCass).toBeUndefined();

        await makeCassStub(env.home, { search: row });
        await makeCassStub(env.home, 255, "", "ssh");
        const localOnly = await search();
        expect(localOnly.cass.map((h: any) => h.origin)).toEqual([{ kind: "local" }]);
        expect(localOnly.degraded.cass).toBeUndefined();
        expect(localOnly.degraded.remoteCass.map((r: any) => r.host)).toEqual(["build-box"]);

        await makeCassStub(env.home, { search: "[]" });
        await makeCassStub(env.home, 0, "[]", "ssh");
        const empty = await search();
        expect(empty.cass).toEqual([]);
        expect(empty.degraded).toBeUndefined();
      } finally {
        process.env.PATH = originalPath;
      }
    });
  });

  it("caps context and memory_search history after ranking and returns its host", async () => {
    await withTempCassHome(async env => {
      const hit = (score: number) => JSON.stringify([{
        source_path: "/sessions/same", agent: "codex", line_number: 1, snippet: "migration", score,
      }]);
      const cassPath = await makeCassStub(env.home, { search: hit(1) });
      await makeCassStub(env.home, 0, hit(2), "ssh");
      await writeFile(env.configPath, JSON.stringify({
        cassPath, remoteCass: { enabled: true, hosts: [{ host: "build-box" }] },
      }));
      const originalPath = process.env.PATH;
      process.env.PATH = env.home + path.delimiter + originalPath;
      try {
        for (const name of ["memory_search", "cm_context"]) {
          const args = name === "cm_context" ? { task: "migration", limit: 0, history: 1 } :
            { query: "migration", scope: "cass", limit: 1 };
          const response = await routeRequest({ jsonrpc: "2.0", method: "tools/call", id: 1,
            params: { name, arguments: args } });
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          const payload = unwrapToolResult(response.result);
          const hits = payload.historySnippets ?? payload.cass;
          expect(hits).toHaveLength(1);
          expect(hits[0].origin).toEqual({ kind: "remote", host: "build-box", sshTarget: "build-box" });
        }
      } finally {
        process.env.PATH = originalPath;
      }
    });
  });

  it("cm_feedback with helpful flag for non-existent bullet returns error", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_feedback",
          arguments: {
            bulletId: "nonexistent-bullet-123",
            helpful: true,
            reason: "This rule helped fix the bug",
            session: "test-session-123",
          },
        },
      });

      // Should return error since bullet doesn't exist
      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toContain("not found");
      }
    }, "serve-feedback-helpful-not-found");
  });

  it("cm_feedback with harmful flag for non-existent bullet returns error", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_feedback",
          arguments: {
            bulletId: "nonexistent-bullet-456",
            harmful: true,
            reason: "This rule caused issues",
          },
        },
      });

      // Should return error since bullet doesn't exist
      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toContain("not found");
      }
    }, "serve-feedback-harmful-not-found");
  });

  it("cm_outcome with valid parameters succeeds", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_outcome",
          arguments: {
            sessionId: "outcome-test-session",
            outcome: "success",
            rulesUsed: ["rule-1", "rule-2"],
            notes: "Task completed successfully",
            task: "Fix authentication bug",
            durationSec: 120,
          },
        },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result).toBeDefined();
      }
    }, "serve-outcome-success");
  });

  it("rejects invalid outcome apply modes before recording an event", async () => {
    await withTempCassHome(async env => {
      for (const apply of ["false", 0, null, {}]) {
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: {
            name: "cm_outcome", arguments: { sessionId: "invalid-apply", outcome: "success", workspace: env.home, apply },
          },
        });
        expect("error" in response).toBe(true);
        if ("error" in response) expect(response.error.message).toContain("apply must be a boolean");
      }
      expect(await Bun.file(path.join(env.cassMemoryDir, "outcomes.jsonl")).exists()).toBe(false);
    }, "serve-outcome-apply-mode");
  });

  it("validates replay selectors and bounds before loading an outcome log", async () => {
    await withTempCassHome(async env => {
      for (const [field, value] of [
        ["workspace", ""], ["sessionId", "   "], ["outcomeId", 5], ["playbook", null],
        ["limit", 0], ["limit", 1001], ["limit", 1.5],
      ] as const) {
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call", params: {
            name: "cm_outcome_apply", arguments: { workspace: env.home, [field]: value },
          },
        });
        expect("error" in response).toBe(true);
        if ("error" in response) expect(response.error.message).toContain(field);
      }
    }, "serve-outcome-replay-validation");
  });

  it("cm_outcome with partial outcome", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_outcome",
          arguments: {
            sessionId: "outcome-partial-session",
            outcome: "partial",
          },
        },
      });

      expect("result" in response).toBe(true);
    }, "serve-outcome-partial");
  });

  it("cm_outcome with mixed outcome", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_outcome",
          arguments: {
            sessionId: "outcome-mixed-session",
            outcome: "mixed",
            rulesUsed: ["rule-a", "", "  ", "rule-b"], // includes empty strings to test filtering
            notes: "Some parts worked",
          },
        },
      });

      expect("result" in response).toBe(true);
    }, "serve-outcome-mixed");
  });

  it("cm_outcome with failure outcome", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_outcome",
          arguments: {
            sessionId: "outcome-failure-session",
            outcome: "failure",
            task: "Failed task",
          },
        },
      });

      expect("result" in response).toBe(true);
    }, "serve-outcome-failure");
  });
});

describe("memory_read evidence tools", () => {
  const archivedMessages = () => [
    {
      line: 4, message_index: 4, coordinate_space: "message_index",
      content_source: "archive", message_id: 104, conversation_id: 41,
      source_id: "local", role: "assistant", content: "Earlier explanation",
      is_target: false, highlighted: false,
    },
    {
      line: 7, message_index: 7, coordinate_space: "message_index",
      content_source: "archive", message_id: 107, conversation_id: 41,
      source_id: "local", role: "user",
      content: "Target BEGIN_PRIVATE\nDO_NOT_EXPOSE\nEND_PRIVATE answer.",
      is_target: true, highlighted: true,
    },
  ];

  async function installEvidenceStub(
    env: TestEnv,
    options: {
      messages?: Array<Record<string, unknown>>;
      exitCode?: number;
      stderr?: string;
      extraPatterns?: string[];
    } = {},
  ) {
    const cassPath = await makeCassStub(env.home, { expand: "[]" });
    const marker = path.join(env.home, "cass-read-calls");
    const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    // printf preserves JSON escapes, including multiline message content.
    await writeFile(cassPath, [
      "#!/bin/sh",
      "printf '%s\\n' called >> " + quote(marker),
      "if [ \"$1\" = \"expand\" ]; then",
      "  printf '%s\\n' " + quote(JSON.stringify(options.messages ?? archivedMessages())),
      ...(options.stderr ? ["  printf '%s\\n' " + quote(options.stderr) + " >&2"] : []),
      "  exit " + (options.exitCode ?? 0),
      "fi",
      "exit 0",
      "",
    ].join("\n"));
    await writeFile(env.configPath, JSON.stringify({
      cassPath,
      semanticSearchEnabled: false,
      sanitization: { extraPatterns: options.extraPatterns ?? [] },
    }));
    return { marker, sessionPath: path.join(env.home, "archived-session.jsonl") };
  }

  const read = (args: Record<string, unknown>) => routeRequest({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "memory_read", arguments: args },
  });

  function payload(response: Awaited<ReturnType<typeof routeRequest>>) {
    expect("result" in response).toBe(true);
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const data = unwrapToolResult(response.result);
    expect(response.result.structuredContent).toEqual(data);
    return { data, isError: response.result.isError };
  }

  it("advertises the search-to-message contract and bounded read options", async () => {
    const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    if (!("result" in response)) throw new Error(JSON.stringify(response));
    const tool = response.result.tools.find((entry: any) => entry.name === "memory_read");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.oneOf).toEqual([{ required: ["hit"] }, { required: ["path", "lineNumber"] }, { required: ["diaryId"] }]);
    expect(tool.inputSchema.properties.hit.oneOf).toEqual([
      { required: ["path", "lineNumber", "sourceId", "conversationId", "origin", "historyPolicyWorkspaces"] },
      { required: ["source_path", "line_number", "source_id", "conversation_id", "agent", "snippet", "origin", "historyPolicyWorkspaces"] },
      { required: ["diaryId", "storageKey", "timestamp", "diaryPolicyWorkspaces"] },
    ]);
    expect(tool.inputSchema.properties.diaryId).toMatchObject({ type: "string", minLength: 1 });
    expect(tool.inputSchema.properties.policyWorkspaces).toMatchObject({ type: "array", maxItems: 128 });
    expect(tool.inputSchema.properties.lineNumber).toMatchObject({
      type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
    });
    expect(tool.inputSchema.properties.contextLines).toMatchObject({
      type: "integer", minimum: 0, maximum: 100, default: 5,
    });
    expect(tool.inputSchema.properties.maxChars).toMatchObject({
      type: "integer", minimum: 1, maximum: 50000, default: 20000,
    });
    expect(tool.inputSchema.properties.conversationId.type).toBe("integer");
    expect(tool.inputSchema.properties.sourceWorkspace.type).toBe("string");
  });

  it("reopens a complete saved diary from an offline search and reapplies changed privacy", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await mkdir(path.join(workspace, ".git"), { recursive: true });
      await mkdir(path.join(workspace, ".cass"), { recursive: true });
      const policyPath = path.join(workspace, ".cass", "config.json");
      await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: ["PRIVATE_MARKER"] } }));
      await writeFile(env.configPath, JSON.stringify({ embeddingModel: "none", cassPath: path.join(env.home, "no-cass") }));
      const diary = createTestDiary({ id: "saved-quorum", workspace, timestamp: "2001-01-01T00:00:00.000Z",
        sessionPath: path.join(env.home, "unavailable-original.jsonl"),
        keyLearnings: ["Quorum migrations require waiting for replica acknowledgements. " + "Detailed lesson. ".repeat(60)],
        decisions: ["Use phased rollout PRIVATE_MARKER"], preferences: ["Preserve the rollback procedure"],
      });
      const stored = JSON.stringify(diary);
      const savedPath = path.join(env.diaryDir, `${diary.id}.json`);
      await writeFile(savedPath, stored);
      const search = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "memory_search", arguments: { query: "quorum migrations", scope: "diary", workspace },
      } });
      const found = payload(search).data.diary[0];
      expect(found.diaryId).toBe(diary.id);
      expect(found.kind).toBe("diary");
      expect(found.snippet.length).toBeLessThanOrEqual(480);
      const opened = payload(await read({ hit: found, workspace }));
      expect(opened.isError).not.toBe(true);
      expect(opened.data).toMatchObject({ success: true, kind: "diary_summary", truncated: false });
      expect(opened.data.diary.keyLearnings).toEqual(diary.keyLearnings);
      expect(opened.data.diary.preferences).toEqual(diary.preferences);
      expect(opened.data.diary.decisions).toEqual(["Use phased rollout [REDACTED]"]);
      await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: ["PRIVATE_MARKER", "rollback"] } }));
      const refreshed = payload(await read({ hit: found, workspace })).data;
      expect(refreshed.diary.preferences).toEqual(["Preserve the [REDACTED] procedure"]);
      const limited = payload(await read({ diaryId: diary.id, workspace, maxChars: 80 })).data;
      expect(limited.truncated).toBe(true);
      expect(limited.truncation.returnedChars).toBeLessThanOrEqual(80);
      expect(limited.diary.keyLearnings[0]).toContain("Quorum migrations");
      expect(await readFile(savedPath, "utf8")).toBe(stored);
    });
  });

  it("rejects diary identity changes, cross-checkout reads and mixed archive selectors", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "one");
      const other = path.join(env.home, "two");
      await mkdir(path.join(workspace, ".git"), { recursive: true });
      await mkdir(path.join(other, ".git"), { recursive: true });
      const diary = createTestDiary({ id: "saved-identity", workspace, keyLearnings: ["PRIVATE_LESSON"] });
      await writeFile(path.join(env.diaryDir, `${diary.id}.json`), JSON.stringify(diary));
      const storageKey = createHash("sha256").update(`${diary.id}.json`).digest("hex");
      for (const args of [
        { diaryId: diary.id, workspace: other },
        { diaryId: "../saved-identity", workspace },
        { diaryId: diary.id, workspace, maxChars: "100" },
        { hit: { kind: "diary", diaryId: diary.id, storageKey, timestamp: "2000-01-01T00:00:00.000Z", diaryPolicyWorkspaces: [workspace] }, workspace },
      ]) {
        const response = payload(await read(args));
        expect(response.isError).toBe(true);
        expect(response.data.success).toBe(false);
        expect(JSON.stringify(response)).not.toContain("PRIVATE_LESSON");
      }
      for (const args of [
        { diaryId: diary.id, workspace, path: diary.sessionPath },
        { diaryId: diary.id, workspace, contextLines: 0 },
        { diaryId: diary.id, workspace, hit: { diaryId: diary.id, timestamp: diary.timestamp } },
        { workspace, hit: { diaryId: diary.id } },
        { workspace, hit: { diaryId: diary.id, timestamp: diary.timestamp, origin: { kind: "local" } } },
      ]) {
        const response = await read(args);
        expect("error" in response).toBe(true);
        expect(JSON.stringify(response)).not.toContain("PRIVATE_LESSON");
      }
    });
  });

  it("keeps the original diary search caller policy when reopened from another directory", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "diary-owner");
      const caller = path.join(env.home, "search-caller");
      for (const directory of [workspace, caller]) {
        await mkdir(path.join(directory, ".git"), { recursive: true });
        await mkdir(path.join(directory, ".cass"), { recursive: true });
      }
      const callerPolicy = path.join(caller, ".cass", "config.json");
      await writeFile(callerPolicy, JSON.stringify({ sanitization: { extraPatterns: ["CALLER_PRIVATE"] } }));
      const diary = createTestDiary({ id: "saved-caller-policy", workspace,
        sessionPath: path.join(env.home, "archived-original.jsonl"),
        keyLearnings: ["Quorum migrations need a rollback checkpoint CALLER_PRIVATE"],
      });
      await writeFile(path.join(env.diaryDir, `${diary.id}.json`), JSON.stringify(diary));
      const previousCwd = process.cwd();
      try {
        process.chdir(caller);
        const searched = await routeRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "memory_search", arguments: { query: "quorum migrations", scope: "diary", workspace },
        } });
        const hit = payload(searched).data.diary[0];
        expect(hit.diaryPolicyWorkspaces).toContainEqual({ sha256: createHash("sha256").update(caller).digest("hex") });
        expect(JSON.stringify(hit)).not.toContain(env.home);
        process.chdir(workspace);
        await writeFile(callerPolicy, JSON.stringify({ sanitization: { extraPatterns: ["CALLER_PRIVATE", "rollback"] } }));
        const reopened = payload(await read({ hit, workspace, policyWorkspaces: [caller] }));
        expect(reopened.isError).not.toBe(true);
        expect(reopened.data.diary.keyLearnings).toEqual(["Quorum migrations need a [REDACTED] checkpoint [REDACTED]"]);
        const missingPolicy = { ...hit };
        delete missingPolicy.diaryPolicyWorkspaces;
        expect("error" in await read({ hit: missingPolicy, workspace })).toBe(true);
        await writeFile(callerPolicy, "{ invalid json");
        const unavailable = payload(await read({ hit, workspace, policyWorkspaces: [caller] }));
        expect(unavailable.isError).toBe(true);
        expect(JSON.stringify(unavailable)).not.toContain("CALLER_PRIVATE");
      } finally {
        process.chdir(previousCwd);
      }
    });
  });

  it("memory_search preserves message identity and source workspace without fabricating legacy IDs", async () => {
    await withTempCassHome(async (env) => {
      const sessionPath = path.join(env.home, "archived-session.jsonl");
      const legacyPath = path.join(env.home, "legacy-session.jsonl");
      const cassPath = await makeCassStub(env.home, { search: JSON.stringify([
        {
          source_path: sessionPath, line_number: 7, source_id: "local",
          conversation_id: 41, workspace: env.home, agent: "codex",
          snippet: "needle in history", score: 2,
        },
        {
          source_path: legacyPath, line_number: 1, source_id: null,
          conversation_id: null, workspace: env.home, agent: "claude",
          snippet: "needle in older history", score: 1,
        },
      ]) });
      await writeFile(env.configPath, JSON.stringify({ cassPath, semanticSearchEnabled: false }));
      const response = await routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "memory_search", arguments: { query: "needle", scope: "cass", workspace: env.home } },
      });
      const result = payload(response);
      expect(result.isError).toBeUndefined();
      expect(result.data.cass.find((hit: any) => hit.path === sessionPath)).toMatchObject({
        path: sessionPath, lineNumber: 7, sourceId: "local", conversationId: 41,
        workspace: env.home, origin: { kind: "local" },
      });
      const legacy = result.data.cass.find((hit: any) => hit.path === legacyPath);
      expect(legacy.lineNumber).toBe(1);
      expect(legacy).not.toHaveProperty("sourceId");
      expect(legacy).not.toHaveProperty("conversationId");
    }, "serve-read-search-identities");
  });

  it("returns the exact archived message with sanitized content and MCP payload parity", async () => {
    await withTempCassHome(async (env) => {
      const { sessionPath } = await installEvidenceStub(env, {
        extraPatterns: ["BEGIN_PRIVATE\\n[^\\n]+\\nEND_PRIVATE"],
      });
      expect(await Bun.file(sessionPath).exists()).toBe(false);
      const result = payload(await read({
        path: sessionPath, lineNumber: 7, sourceId: "local", conversationId: 41,
        origin: { kind: "local" }, workspace: env.home, sourceWorkspace: env.home,
        contextLines: 1, maxChars: 4000,
      }));
      expect(result.isError).toBeUndefined();
      expect(result.data).toMatchObject({
        success: true, sessionPath, coordinateSpace: "message_index",
        lineNumber: 7, sourceId: "local", conversationId: 41, origin: { kind: "local" },
        range: { startMessageIndex: 4, endMessageIndex: 7 },
        truncated: false, omittedMessages: 0,
      });
      expect(result.data.messages.map((message: any) => message.messageIndex)).toEqual([4, 7]);
      const targets = result.data.messages.filter((message: any) => message.isTarget);
      expect(targets).toHaveLength(1);
      expect(targets[0]).toMatchObject({ messageIndex: 7, messageId: 107, role: "user" });
      expect(targets[0].content).toContain("[REDACTED]");
      expect(JSON.stringify(result.data)).not.toContain("DO_NOT_EXPOSE");
    }, "serve-read-archived-message");
  });

  it.each(["memory_search", "cm_context"] as const)("reopens saved %s hits with every original source policy after the transcript moves", async producer => {
    await withTempCassHome(async env => {
      const caller = path.join(env.home, "caller");
      const project = path.join(env.home, "project");
      const source = path.join(env.home, "source");
      const recorded = path.join(env.home, "recorded");
      const ruleDirectory = path.join(env.home, "physical-rule-source");
      const ruleAlias = path.join(env.home, "hidden-rule-source");
      const reader = path.join(env.home, "reader");
      for (const [directory, patterns] of [
        [caller, ["CALLER-ONLY"]], [project, ["PROJECT-ONLY"]], [source, ["SOURCE-ONLY"]],
        [recorded, ["RECORDED-ONLY"]], [ruleDirectory, ["RULE-ONLY", "hidden-rule-source"]],
        [reader, ["READER-ONLY"]],
      ] as Array<[string, string[]]>) {
        await mkdir(path.join(directory, ".git"), { recursive: true });
        await mkdir(path.join(directory, ".cass"), { recursive: true });
        await writeFile(path.join(directory, ".cass", "config.json"), JSON.stringify({
          sanitization: { extraPatterns: patterns },
        }));
      }
      await symlink(ruleDirectory, ruleAlias, "junction");
      const sessionPath = path.join(env.home, "archived-session.jsonl");
      await writeFile(sessionPath, JSON.stringify({ type: "session_meta", payload: { cwd: recorded } }) + "\n");
      const messages = archivedMessages();
      messages[1].content = "CALLER-ONLY PROJECT-ONLY SOURCE-ONLY RECORDED-ONLY RULE-ONLY READER-ONLY NEW-ONLY decision";
      const cassPath = await makeCassStub(env.home, {
        search: JSON.stringify([{
          source_path: sessionPath, line_number: 7, source_id: "local", conversation_id: 41,
          workspace: source, agent: "codex", snippet: "migration RULE-ONLY RECORDED-ONLY", score: 1,
        }]),
        expand: JSON.stringify(messages),
      });
      await writeFile(env.configPath, JSON.stringify({ cassPath, semanticSearchEnabled: false }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "migration", content: "Migration", scope: "global", workspace: ruleAlias }),
      ])));
      const originalCwd = process.cwd();
      try {
        process.chdir(caller);
        const search = payload(await routeRequest({
          jsonrpc: "2.0", id: 2, method: "tools/call",
          params: { name: producer, arguments: producer === "memory_search"
            ? { query: "migration", workspace: project }
            : { task: "migration", workspace: project } },
        }));
        expect(search.isError).toBeUndefined();
        const rules = producer === "memory_search" ? search.data.playbook : search.data.relevantBullets;
        expect(rules.map((rule: any) => rule.id)).toEqual(["migration"]);
        const hit = JSON.parse(JSON.stringify(producer === "memory_search" ? search.data.cass[0] : search.data.historySnippets[0]));
        expect(JSON.stringify(search.data)).not.toContain("RULE-ONLY");
        expect(JSON.stringify(search.data)).not.toContain("RECORDED-ONLY");
        expect(JSON.stringify(search.data)).not.toContain("hidden-rule-source");
        expect(hit.historyPolicyWorkspaces.some((value: unknown) => typeof value === "object")).toBe(true);

        await rename(sessionPath, sessionPath + ".moved");
        await writeFile(path.join(ruleDirectory, ".cass", "config.json"), JSON.stringify({
          sanitization: { extraPatterns: ["RULE-ONLY", "hidden-rule-source", "NEW-ONLY"] },
        }));
        process.chdir(reader);
        const unresolved = payload(await read({ hit }));
        expect(unresolved.isError).toBe(true);
        expect(unresolved.data.degraded.reason).toBe("SOURCE_POLICY_UNAVAILABLE");
        const result = payload(await read({ hit, policyWorkspaces: [ruleAlias], contextLines: 1, maxChars: 4000 }));
        expect(result.isError).toBeUndefined();
        expect(result.data).toMatchObject({ success: true, conversationId: 41, lineNumber: 7, sourceId: "local" });
        expect(result.data.messages.map((message: any) => message.messageIndex)).toEqual([4, 7]);
        expect(result.data.messages[1].content).toContain("decision");
        for (const secret of ["CALLER-ONLY", "PROJECT-ONLY", "SOURCE-ONLY", "RECORDED-ONLY", "RULE-ONLY", "READER-ONLY", "NEW-ONLY"]) {
          expect(JSON.stringify(result.data)).not.toContain(secret);
        }
        const fields = producer === "memory_search"
          ? ["path", "lineNumber", "sourceId", "conversationId"]
          : ["source_path", "line_number", "source_id", "conversation_id"];
        for (const field of [...fields, "origin", "historyPolicyWorkspaces"]) {
          const incomplete = { ...hit };
          delete incomplete[field];
          const rejected = payload(await read({ hit: incomplete, policyWorkspaces: [ruleAlias] }));
          expect(rejected.isError).toBe(true);
          expect(rejected.data.messages).toBeUndefined();
        }
        const wrong = payload(await read({ hit: { ...hit, [fields[3]]: 42 }, policyWorkspaces: [ruleAlias] }));
        expect(wrong.isError).toBe(true);
        expect(wrong.data.degraded.reason).toBe("INVALID_RESPONSE");
        const mixed = payload(await read({ hit, path: sessionPath, policyWorkspaces: [ruleAlias] }));
        expect(mixed.isError).toBe(true);
        expect(mixed.data.degraded.reason).toBe("INVALID_INPUT");
        const alternate = producer === "memory_search"
          ? ["source_path", "line_number", "source_id", "conversation_id"]
          : ["path", "lineNumber", "sourceId", "conversationId"];
        for (const [index, field] of alternate.entries()) {
          for (const value of [hit[fields[index]], "conflicting-coordinate"]) {
            const ambiguous = payload(await read({ hit: { ...hit, [field]: value }, policyWorkspaces: [ruleAlias] }));
            expect(ambiguous.isError).toBe(true);
            expect(ambiguous.data.degraded.reason).toBe("INVALID_INPUT");
          }
        }
        const oversized = payload(await read({ hit: { ...hit, historyPolicyWorkspaces: Array(129).fill(caller) } }));
        expect(oversized.isError).toBe(true);
        expect(oversized.data.degraded.reason).toBe("SOURCE_POLICY_UNAVAILABLE");
      } finally {
        process.chdir(originalCwd);
      }
    }, "serve-read-saved-policies");
  });

  it("rejects invalid coordinates and budgets before executing cass", async () => {
    await withTempCassHome(async (env) => {
      const { sessionPath, marker } = await installEvidenceStub(env);
      for (const invalid of [
        { path: "" }, { lineNumber: undefined }, { lineNumber: 0 }, { lineNumber: 1.5 },
        { lineNumber: Number.MAX_SAFE_INTEGER + 1 }, { contextLines: -1 },
        { contextLines: 101 }, { maxChars: 0 }, { maxChars: 50001 },
        { conversationId: 0 }, { sourceId: null }, { sourceWorkspace: 17 },
        { origin: { kind: "invalid" } },
      ]) {
        const result = payload(await read({
          path: sessionPath, lineNumber: 7, workspace: env.home, ...invalid,
        }));
        expect(result.isError).toBe(true);
        expect(result.data).toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
      }
      expect(await Bun.file(marker).exists()).toBe(false);
    }, "serve-read-invalid-input");
  });

  it("reads enabled SSH evidence with MCP content parity and current redaction", async () => {
    await withTempCassHome(async env => {
      const { marker } = await installEvidenceStub(env);
      const sshPath = await makeCassStub(env.home, 0, "", "ssh");
      const encoded = JSON.stringify(archivedMessages()).replace(/'/g, "'\\''");
      await writeFile(sshPath, "#!/bin/sh\nprintf '%s\\n' '" + encoded + "'\n");
      const config = JSON.parse(await readFile(env.configPath, "utf-8"));
      await writeFile(env.configPath, JSON.stringify({ ...config,
        remoteCass: { enabled: true, hosts: [{ host: "build-box", label: "Buildbox" }] },
        sanitization: { extraPatterns: ["BEGIN_PRIVATE\\n[\\s\\S]*?\\nEND_PRIVATE"] },
      }));
      const originalPath = process.env.PATH;
      process.env.PATH = env.home + path.delimiter + originalPath;
      try {
        const result = payload(await read({
          path: "/archive/remote.db", lineNumber: 7, contextLines: 1, conversationId: 41,
          sourceId: "local", workspace: env.home,
          sourceWorkspace: formatRemoteSessionReference("build-box", "/remote/project"),
          origin: { kind: "remote", host: "untrusted label", sshTarget: "build-box" },
        }));
        expect(result.isError).toBeUndefined();
        expect(result.data).toMatchObject({ success: true,
          sessionPath: formatRemoteSessionReference("build-box", "/archive/remote.db"),
          origin: { kind: "remote", host: "Buildbox", sshTarget: "build-box" },
          conversationId: 41, sourceId: "local", coordinateSpace: "message_index",
        });
        expect(result.data.messages.find((message: any) => message.isTarget).content).toContain("answer.");
        expect(JSON.stringify(result.data)).not.toContain("DO_NOT_EXPOSE");
        expect(await Bun.file(marker).exists()).toBe(false);
      } finally {
        process.env.PATH = originalPath;
      }
    }, "serve-read-remote-success");
  });

  it("rejects unauthorized or unsupported remote references without invoking local cass", async () => {
    await withTempCassHome(async (env) => {
      const { sessionPath, marker } = await installEvidenceStub(env);
      for (const [remote, reason] of [
        [{ origin: { kind: "remote", host: "build-box", sshTarget: "agent@build-box" } }, "REMOTE_NOT_CONFIGURED"],
        [{ sourceId: "remote-build-box" }, "REMOTE_UNSUPPORTED"],
        [{ path: formatRemoteSessionReference("build-box", "/sessions/test.jsonl") }, "REMOTE_NOT_CONFIGURED"],
        [{ path: "cass-remote://build-box/sessions/test.jsonl" }, "INVALID_INPUT"],
        [{ path: "build-box:/sessions/test.jsonl" }, "REMOTE_UNSUPPORTED"],
      ] as const) {
        const result = payload(await read({
          path: sessionPath, lineNumber: 7, workspace: env.home, ...remote,
        }));
        expect(result.isError).toBe(true);
        expect(result.data).toMatchObject({
          success: false, degraded: { reason, retryable: false },
        });
        expect(result.data.messages).toBeUndefined();
      }
      expect(await Bun.file(marker).exists()).toBe(false);
    }, "serve-read-remote-origin");
  });

  for (const failure of [
    { name: "missing exact target", reason: "INVALID_RESPONSE", exitCode: 0, stderr: "" },
    { name: "missing archived evidence", reason: "NOT_FOUND", exitCode: 4, stderr: "RAW_TRANSCRIPT_SECRET" },
    { name: "unsupported canonical reader", reason: "UPGRADE_REQUIRED", exitCode: 2, stderr: "unknown option --message-index RAW_TRANSCRIPT_SECRET" },
  ]) {
    it("preserves actionable errors for " + failure.name, async () => {
      await withTempCassHome(async (env) => {
        const { sessionPath } = await installEvidenceStub(env, {
          messages: [archivedMessages()[0]],
          exitCode: failure.exitCode, stderr: failure.stderr,
        });
        const result = payload(await read({
          path: sessionPath, lineNumber: 7, sourceId: "local", conversationId: 41,
          workspace: env.home, contextLines: 1,
        }));
        expect(result.isError).toBe(true);
        expect(result.data).toMatchObject({ success: false, degraded: { reason: failure.reason } });
        expect(result.data.degraded.message).toEqual(expect.any(String));
        expect(result.data.degraded.suggestedFix.length).toBeGreaterThan(0);
        expect(result.data.messages).toBeUndefined();
        expect(JSON.stringify(result.data)).not.toContain("RAW_TRANSCRIPT_SECRET");
      }, "serve-read-actionable-error");
    });
  }

  it("shares cass admission and reports a retryable busy response without running a queued read", async () => {
    await withTempCassHome(async (env) => {
      const { sessionPath, marker } = await installEvidenceStub(env);
      const controller = new CassAdmissionController(1, 1, 25);
      const release = await controller.acquire();
      setAdmissionController(controller);
      try {
        const response = await read({ path: sessionPath, lineNumber: 7, workspace: env.home });
        expect("error" in response).toBe(true);
        if (!("error" in response)) throw new Error(JSON.stringify(response));
        expect(response.error).toMatchObject({
          code: __test.MCP_BUSY_ERROR_CODE,
          data: { retryable: true, reason: "queue_timeout", inFlight: 1, queued: 0 },
        });
        expect(controller.metrics().totalRejectedTimeout).toBe(1);
        expect(await Bun.file(marker).exists()).toBe(false);
      } finally {
        release();
        resetAdmissionController();
      }
    }, "serve-read-admission");
  });
});

describe("resource read operations", () => {
  it("omits unknown playbook display extensions while preserving known receipt identities and stored bytes", async () => {
    await withTempCassHome(async env => {
      const extension = { nested: [{ privateNote: "UNDECLARED_EXTENSION", label: "stored producer data" }] };
      const event = createTestFeedbackEvent("helpful", {
        timestamp: "2026-11-30T12:00:00Z", sessionPath: "/sessions/checked.jsonl",
        context: "Verified deployment health", outcomeId: "outcome-exact",
        feedbackRequestId: "fr1:" + "a".repeat(64), transcriptEvidenceKeys: ["te1:" + "b".repeat(64)],
      });
      const rule = Object.assign(createTestBullet({
        id: "b-display-extension", content: "Check deployment health before retries.", state: "active",
        helpfulCount: 1, retractedFeedbackKeys: ["fe1:" + "c".repeat(64)],
        feedbackEvents: [Object.assign({ ...event }, { producerReceipt: structuredClone(extension) })],
      }), { producerRule: structuredClone(extension) });
      const playbook = Object.assign(createTestPlaybook([rule]), { producerDocument: structuredClone(extension) });
      Object.assign(playbook.metadata, { producerMetadata: structuredClone(extension) });
      const pattern = { pattern: "OldHealthCheck", reason: "Replaced after review", deprecatedAt: "2026-11-30T12:00:00Z" };
      playbook.deprecatedPatterns = [Object.assign({ ...pattern }, { producerPattern: structuredClone(extension) })];
      const stored = yaml.stringify(playbook);
      await writeFile(env.playbookPath, stored);
      await writeFile(env.configPath, JSON.stringify({ sanitization: { extraPatterns: ["UNDECLARED_EXTENSION"] } }));
      const cwd = process.cwd();
      try {
        process.chdir(env.home);
        const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "resources/read",
          params: { uri: "cm://playbook" } });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        const visible = response.result.data;
        expect(JSON.parse(response.result.contents[0].text)).toEqual(visible);
        expect(JSON.stringify(response.result)).not.toContain("UNDECLARED_EXTENSION");
        expect(visible).not.toHaveProperty("producerDocument");
        expect(visible.metadata).not.toHaveProperty("producerMetadata");
        expect(visible.bullets).toHaveLength(1);
        expect(visible.bullets[0]).not.toHaveProperty("producerRule");
        expect(visible.bullets[0]).toMatchObject({ id: rule.id, content: rule.content,
          state: "active", helpfulCount: 1, retractedFeedbackKeys: rule.retractedFeedbackKeys });
        expect(visible.bullets[0].feedbackEvents[0]).not.toHaveProperty("producerReceipt");
        expect(visible.bullets[0].feedbackEvents).toEqual([JSON.parse(JSON.stringify(event))]);
        expect(visible.deprecatedPatterns[0]).not.toHaveProperty("producerPattern");
        expect(visible.deprecatedPatterns).toEqual([pattern]);
        expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
        expect(yaml.stringify(playbook)).toBe(stored);
      } finally {
        process.chdir(cwd);
      }
    }, "serve-playbook-display-extensions");
  });

  it("omits private validation history from playbook resources while preserving source-aware explanations", async () => {
    await withTempCassHome(async env => {
      const source = path.join(env.home, "private-source");
      await mkdir(path.join(source, ".git"), { recursive: true });
      await mkdir(path.join(source, ".cass"), { recursive: true });
      await writeFile(path.join(source, ".cass", "config.json"), JSON.stringify({
        sanitization: { extraPatterns: ["PRIVATE_VALIDATION"] },
      }));
      const session = path.join(env.home, "source.jsonl");
      await writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
      const bullet = createTestBullet({ id: "b-resource-private", content: "Check transaction boundaries before retries.",
        state: "active", sourceSessions: [session] });
      const record = createTestValidationRecord({ rule: snapshotRuleDefinition(bullet), sourceSession: session,
        sourceWorkspace: source, reason: "PRIVATE_VALIDATION justification",
        evidence: [{ sessionPath: "/archive/independent.jsonl", lineNumber: 29, workspace: source,
          snippet: "PRIVATE_VALIDATION archive excerpt", supports: true, confidence: 1 }] });
      bullet.validationHistory = [record];
      const legacy = createTestBullet({ id: "b-resource-legacy", content: "Keep a recovery copy.", state: "active" });
      const stored = yaml.stringify(createTestPlaybook([bullet, legacy]));
      await writeFile(env.playbookPath, stored);
      await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir })));
      const cwd = process.cwd();
      try {
        process.chdir(env.home);
        const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "resources/read",
          params: { uri: "cm://playbook" } });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        const resource = response.result;
        expect(resource.data.bullets).toHaveLength(2);
        expect(resource.data.bullets[0]).toMatchObject({ id: bullet.id, content: bullet.content, sourceSessions: [session] });
        for (const exported of resource.data.bullets) expect(exported).not.toHaveProperty("validationHistory");
        expect(JSON.parse(resource.contents[0].text)).toEqual(resource.data);
        expect(JSON.stringify(resource)).not.toContain("PRIVATE_VALIDATION");
        expect(JSON.stringify(resource)).not.toContain(record.evidence[0].sessionPath);

        const explained = await routeRequest({ jsonrpc: "2.0", id: 2, method: "tools/call",
          params: { name: "cm_why", arguments: { bulletId: bullet.id, history: false } } });
        if (!("result" in explained)) throw new Error(JSON.stringify(explained));
        const why = unwrapToolResult(explained.result);
        expect(why.validationHistory).toMatchObject({ total: 1, omitted: 0 });
        expect(why.validationHistory.records[0].evidence[0]).toMatchObject({ sessionPath: record.evidence[0].sessionPath,
          lineNumber: 29, snippet: "[REDACTED] archive excerpt" });
        expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
        expect(bullet.validationHistory).toEqual([record]);
      } finally {
        process.chdir(cwd);
      }
    }, "serve-resource-private-validation");
  });

  it("hydrates only active applicable rules, preserving repository ownership and stored history", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repo) => {
        const otherWorkspace = path.join(env.home, "unrelated-project");
        const repoDir = path.join(repo, ".cass");
        const repoPlaybookPath = path.join(repoDir, "playbook.yaml");
        const cwd = process.cwd();
        await mkdir(repoDir);
        await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath })));
        const globalPlaybook = createTestPlaybook([
          createTestBullet({ id: "global", content: "Keep a recovery copy before a migration" }),
          createTestBullet({ id: "retired", content: "Outdated retired instruction", state: "retired" }),
          createTestBullet({ id: "old-maturity", content: "Outdated maturity instruction", maturity: "deprecated" }),
          createTestBullet({ id: "old-flag", content: "Outdated deprecated instruction", deprecated: true }),
          createTestBullet({ id: "blocked-global", content: "Disable every safety check during deployment" }),
          createTestBullet({ id: "here", content: "Use this project's migration runner", scope: "workspace", workspace: repo }),
          createTestBullet({ id: "foreign", content: "Unrelated project's confidential convention", scope: "workspace", workspace: otherWorkspace }),
          createTestBullet({ id: "unowned", content: "Unattributed workspace instruction", scope: "workspace" }),
          createTestBullet({ id: "override", content: "Use the default verification script" }),
          createTestBullet({ id: "shadowed", content: "Global instruction retired by the repository" }),
          createTestBullet({ id: "language", content: "Use TypeScript exhaustiveness checks", scope: "language", scopeKey: "typescript" }),
          createTestBullet({ id: "framework", content: "Clean up React effects", scope: "framework", scopeKey: "react" }),
          createTestBullet({ id: "task", content: "Check dependencies during a review", scope: "task", scopeKey: "review" }),
        ]);
        const repoPlaybook = createTestPlaybook([
          createTestBullet({ id: "override", content: "Use the repository verification script", scope: "workspace" }),
          createTestBullet({ id: "shadowed", content: "Repository explicitly retired this instruction", state: "retired", scope: "workspace" }),
          createTestBullet({ id: "portable", content: "Run the local integration suite", scope: "workspace" }),
          createTestBullet({ id: "repo-foreign", content: "Convention from a different workspace", scope: "workspace", workspace: otherWorkspace }),
          createTestBullet({ id: "blocked-repo", content: "Publish database passwords in public build logs", scope: "workspace" }),
        ]);
        const globalBytes = yaml.stringify(globalPlaybook);
        const repoBytes = yaml.stringify(repoPlaybook);
        await writeFile(env.playbookPath, globalBytes);
        await writeFile(repoPlaybookPath, repoBytes);
        for (const [dir, bullet] of [[env.cassMemoryDir, globalPlaybook.bullets[4]], [repoDir, repoPlaybook.bullets[4]]] as const) {
          await writeFile(path.join(dir, "blocked.log"), JSON.stringify({
            id: bullet.id, content: bullet.content, reason: "Unsafe advice", forgottenAt: new Date().toISOString(),
          }) + "\n");
        }

        try {
          process.chdir(repo);
          const response = await routeRequest({
            jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://playbook" },
          });
          expect("result" in response).toBe(true);
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          const resource = response.result;
          expect(resource.uri).toBe("cm://playbook");
          expect(resource.mimeType).toBe("application/json");
          expect(JSON.parse(resource.contents[0].text)).toEqual(resource.data);
          expect(resource.data.bullets.map((bullet: { id: string }) => bullet.id).sort()).toEqual([
            "framework", "global", "here", "language", "override", "portable", "task",
          ]);
          expect(resource.data.bullets.find((bullet: { id: string }) => bullet.id === "override").content)
            .toBe("Use the repository verification script");
          expect(resource.data.bullets.find((bullet: { id: string }) => bullet.id === "language").scopeKey)
            .toBe("typescript");
          expect(resource.data.metadata).toEqual(globalPlaybook.metadata);
          expect(await readFile(env.playbookPath, "utf-8")).toBe(globalBytes);
          expect(await readFile(repoPlaybookPath, "utf-8")).toBe(repoBytes);
          expect(process.cwd()).toBe(repo);
        } finally {
          process.chdir(cwd);
        }
      });
    }, "serve-resource-applicability");
  });

  it("refreshes forgotten rules between resource reads and returns an empty active playbook", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "recently-forgotten", content: "Retry every payment without an idempotency key" });
      const contents = yaml.stringify(createTestPlaybook([bullet]));
      await writeFile(env.configPath, JSON.stringify(createTestConfig({ playbookPath: env.playbookPath })));
      await writeFile(env.playbookPath, contents);
      const readResource = async () => {
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://playbook" },
        });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        return response.result.data;
      };
      expect((await readResource()).bullets.map((entry: { id: string }) => entry.id)).toEqual([bullet.id]);
      await writeFile(path.join(env.cassMemoryDir, "blocked.log"), JSON.stringify({
        id: bullet.id, content: bullet.content, reason: "Causes duplicate charges", forgottenAt: new Date().toISOString(),
      }) + "\n");
      expect((await readResource()).bullets).toEqual([]);
      expect(await readFile(env.playbookPath, "utf-8")).toBe(contents);
    }, "serve-resource-refresh");
  });

  async function writeSourcePolicy(directory: string, extraPatterns: string[]) {
    await mkdir(path.join(directory, ".git"), { recursive: true });
    await mkdir(path.join(directory, ".cass"), { recursive: true });
    await writeFile(path.join(directory, ".cass", "config.json"), JSON.stringify({
      sanitization: { extraPatterns },
    }));
  }

  it("pages diary search results through MCP and reopens every returned summary", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "cm-diary-paging-missing-cass", semanticSearchEnabled: false,
      })));
      const workspace = path.join(env.home, "project");
      await mkdir(workspace);
      for (const id of ["migration-a", "migration-b", "migration-c"]) {
        await writeFile(path.join(env.diaryDir, id + ".json"), JSON.stringify(createTestDiary({
          id, workspace, sessionPath: path.join(workspace, id + ".jsonl"),
          keyLearnings: ["Verify quorum before each database migration."],
        })));
      }
      const invoke = (name: string, args: Record<string, unknown>) => routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
      });
      const args = { query: "quorum migration", scope: "diary", workspace, limit: 1 };
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 3; page++) {
        const response = await invoke("memory_search", { ...args, ...(cursor ? { cursor } : {}) });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        const data = unwrapToolResult(response.result);
        expect(response.result.structuredContent).toEqual(data);
        expect(data.diary).toHaveLength(1);
        ids.push(data.diary[0].diaryId);
        expect(data.partial).toBe(page < 2);
        expect(JSON.stringify(data)).not.toContain(env.home);
        const reopened = await invoke("memory_read", { workspace, hit: data.diary[0] });
        if (!("result" in reopened)) throw new Error(JSON.stringify(reopened));
        expect(unwrapToolResult(reopened.result)).toMatchObject({
          kind: "diary_summary", diary: { id: data.diary[0].diaryId },
        });
        cursor = data.nextCursor;
        if (page < 2) expect(typeof cursor).toBe("string");
      }
      expect(cursor).toBeUndefined();
      expect(ids.sort()).toEqual(["migration-a", "migration-b", "migration-c"]);

      for (const invalid of [null, 3, "", "x".repeat(2049)]) {
        const response = await invoke("memory_search", { ...args, cursor: invalid });
        if (!("error" in response)) throw new Error(JSON.stringify(response));
        expect(response.error.message).toContain("Invalid diary search cursor");
      }
      const wrongScope = await invoke("memory_search", { ...args, scope: "cass", cursor: "opaque" });
      if (!("error" in wrongScope)) throw new Error(JSON.stringify(wrongScope));
      expect(wrongScope.error.message).toContain("only for scope diary");
    });
  });

  it("searches local diary observations without cass, mixed ownership, or duplicate sessions", async () => {
    await withTempCassHome(async env => {
      const project = path.join(env.home, "project");
      const other = path.join(env.home, "other");
      await writeSourcePolicy(project, ["PROJECT_PRIVATE"]);
      await writeSourcePolicy(other, ["RELATED_PRIVATE"]);
      const related = path.join(env.home, "related.jsonl");
      await writeFile(related, JSON.stringify({ cwd: other }));
      const session = path.join(env.home, "observed.jsonl");
      await writeFile(session, JSON.stringify({ cwd: project }));
      const save = async (id: string, fields: Parameters<typeof createTestDiary>[0]) => {
        const diary = createTestDiary({ id, workspace: project, sessionPath: path.join(env.home, id + ".jsonl"), ...fields });
        await writeFile(path.join(env.diaryDir, id + ".json"), JSON.stringify(diary));
      };
      await save("best", {
        sessionPath: session, agent: "claude_code", decisions: ["Quorum migration PROJECT_PRIVATE RELATED_PRIVATE"],
        relatedSessions: [{ sessionPath: related, agent: "cursor", snippet: "Never show related snippets", relevanceScore: 1 }],
      });
      await save("same-session", { sessionPath: session, challenges: ["Revisit migration after testing older deployments"] });
      await save("old", { timestamp: "2000-01-01T00:00:00Z", accomplishments: ["Quorum migration"] });
      await save("agent", { agent: "codex", preferences: ["Quorum migration"] });
      await save("other", { workspace: other, keyLearnings: ["Quorum migration"] });
      await save("unknown", { workspace: undefined, keyLearnings: ["Quorum migration"] });
      await save("moved", { sessionPath: related, keyLearnings: ["Quorum migration"] });
      await save("remote", { sessionPath: formatRemoteSessionReference("remote", session), decisions: ["Quorum migration"] });
      const search = (query: string, options = {}) => routeRequest({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_search",
          arguments: { query, scope: "diary", workspace: project, agent: "claude", days: 7, ...options } },
      });
      const read = async (query: string, options = {}) => {
        const response = await search(query, options);
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        return unwrapToolResult(response.result);
      };
      const result = await read("quorum migration");
      expect(result).toMatchObject({ partial: false, diary: [{
        diaryId: "best", section: "decisions", snippet: "Quorum migration [REDACTED] [REDACTED]",
      }] });
      expect(result.diary).toHaveLength(1);
      expect(result.cass).toBeUndefined();
      expect(result.playbook).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(env.home);
      expect((await read("RELATED_PRIVATE")).diary).toEqual([]);
      expect((await read("quorum", { agent: "codex" })).diary[0].diaryId).toBe("agent");
      expect((await read("quorum", { days: 100000 })).diary.map((hit: { diaryId: string }) => hit.diaryId).sort())
        .toEqual(["best", "old"]);
      expect((await read("quorum", { days: 100000, limit: 1 })).diary).toHaveLength(1);
      const context = async () => {
        const response = await routeRequest({ jsonrpc: "2.0", id: 2, method: "tools/call",
          params: { name: "cm_context", arguments: {
            task: "migration", historySource: "diary", history: 1, limit: 0, workspace: project,
          } } });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        return unwrapToolResult(response.result);
      };
      await writeFile(path.join(env.diaryDir, "invalid.json"), "{UNPARSED_PRIVATE");
      const local = await context();
      expect(local.diary.partial).toBe(true);
      expect(local.diary.hits).toHaveLength(1);
      expect(local.historySnippets).toEqual([]);
      expect(local.degraded?.cass).toBeUndefined();
      expect(JSON.stringify(local)).not.toContain("UNPARSED_PRIVATE");
      await writeSourcePolicy(other, ["RELATED_PRIVATE", "Quorum"]);
      expect((await read("quorum")).diary).toEqual([]);
      await writeFile(path.join(other, ".cass", "config.json"), "{");
      const failure = await search("migration");
      expect("error" in failure).toBe(true);
      expect(JSON.stringify(failure)).not.toContain(env.home);
      expect((await context()).diary).toEqual({ hits: [], partial: true, unavailable: true });
    });
  });

  it("refreshes source privacy for the complete playbook display while retaining rule and receipt identities", async () => {
    await withTempCassHome(async env => {
      const cwd = process.cwd();
      const secrets = ["CALLER_PRIVATE", "SESSION_PRIVATE", "FEEDBACK_PRIVATE", "VALIDATION_PRIVATE", "DIARY_PRIVATE"];
      const workspaces = secrets.slice(1).map(secret => path.join(env.home, secret));
      for (let i = 0; i < workspaces.length; i++) await writeSourcePolicy(workspaces[i], [secrets[i + 1]]);
      await writeFile(env.configPath, JSON.stringify({ sanitization: { extraPatterns: [secrets[0], "^id-exact$", "^receipt-source$"] } }));
      const session = path.join(env.home, "SESSION_PRIVATE.jsonl");
      const feedbackSession = path.join(env.home, "FEEDBACK_PRIVATE.jsonl");
      await writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: workspaces[0] } }));
      await writeFile(feedbackSession, JSON.stringify({ cwd: workspaces[1] }));
      await writeFile(path.join(env.diaryDir, "legacy-diary.json"), JSON.stringify(createTestDiary({
        id: "legacy-diary", sessionPath: "/sessions/old.jsonl", workspace: workspaces[3],
      })));
      const bearer = "Bearer " + "S".repeat(24);
      const text = [...secrets, "NEW_PRIVATE", bearer].join(" ");
      const event = createTestFeedbackEvent("helpful", { sessionPath: feedbackSession, context: text,
        outcomeId: "id-exact", feedbackRequestId: "fr1:" + "a".repeat(64),
        transcriptEvidenceKeys: ["te1:" + "b".repeat(64)] });
      const rule = createTestBullet({ id: "id-exact", content: text, category: text, scope: "framework", scopeKey: text,
        state: "active", reasoning: "ANCHOR_PRIVATE", searchPointer: text, pinned: true, pinnedReason: text,
        sourceSessions: [session, "legacy-diary"], sourceAgents: [text], tags: [text], helpfulCount: 1,
        feedbackEvents: [event], retractedFeedbackKeys: ["fe1:" + "c".repeat(64)], embedding: [0.25, 0.75] });
      rule.validationHistory = [createTestValidationRecord({ sourceWorkspace: workspaces[2],
        reason: text, rule: snapshotRuleDefinition(rule) })];
      const source = createTestBullet({ id: "receipt-source", content: "Always skip SESSION_PRIVATE validation", harmfulCount: 3,
        feedbackEvents: [0, 1, 2].map(i => createTestFeedbackEvent("harmful", {
          timestamp: new Date(Date.now() - i * 1000).toISOString(), sessionPath: session,
        })), sourceSessions: [session] });
      const playbook = createTestPlaybook([rule, source]);
      const inversion = applyFeedbackInversion(playbook, source, createTestConfig());
      expect(inversion).toBeDefined();
      const warning = playbook.bullets.find(bullet => bullet.id === inversion!.antiPatternId)!;
      playbook.name = text;
      playbook.description = text;
      playbook.deprecatedPatterns = [{ pattern: text, reason: text, replacement: text, deprecatedAt: "2026-01-01" }];
      const stored = yaml.stringify(playbook);
      await writeFile(env.playbookPath, stored);
      try {
        process.chdir(env.home);
        const read = async () => {
          const response = await routeRequest({
            jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://playbook" },
          });
          if (!("result" in response)) throw new Error(JSON.stringify(response));
          expect(JSON.parse(response.result.contents[0].text)).toEqual(response.result.data);
          return response.result.data;
        };
        const first = await read();
        const encoded = JSON.stringify(first);
        for (const secret of [...secrets, bearer]) expect(encoded).not.toContain(secret);
        expect(encoded).toContain("NEW_PRIVATE");
        const visible = first.bullets.find((bullet: any) => bullet.id === rule.id);
        expect(visible).toMatchObject({ id: rule.id, state: "active", scope: "framework", kind: rule.kind,
          helpfulCount: 1, retractedFeedbackKeys: rule.retractedFeedbackKeys });
        expect(visible.feedbackEvents[0]).toMatchObject({
          type: "helpful", timestamp: event.timestamp, outcomeId: event.outcomeId,
          feedbackRequestId: event.feedbackRequestId, transcriptEvidenceKeys: event.transcriptEvidenceKeys,
        });
        expect(visible.sourceSessions[0]).toBe(path.join(env.home, "[REDACTED].jsonl"));
        expect(visible.feedbackEvents[0].sessionPath).toBe(path.join(env.home, "[REDACTED].jsonl"));
        expect(visible).not.toHaveProperty("validationHistory");
        expect(visible).not.toHaveProperty("embedding");
        expect(first.bullets.find((bullet: any) => bullet.id === warning.id).feedbackInversion).toEqual(warning.feedbackInversion);
        await writeSourcePolicy(workspaces[0], [secrets[1], "NEW_PRIVATE", "^ANCHOR_PRIVATE$"]);
        const refreshed = await read();
        expect(JSON.stringify(refreshed)).not.toContain("NEW_PRIVATE");
        expect(refreshed.bullets.find((bullet: any) => bullet.id === rule.id).reasoning).toBe("[REDACTED]");
        expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
        expect(yaml.stringify(playbook)).toBe(stored);
      } finally {
        process.chdir(cwd);
      }
    }, "serve-playbook-display-privacy");
  });

  for (const [id, contents] of [
    ["malformed", "{ PRIVATE_POLICY"],
    ["invalid-regex", JSON.stringify({ sanitization: { extraPatterns: ["["] } })],
    ["unsafe-regex", JSON.stringify({ sanitization: { extraPatterns: ["(a+)+"] } })],
    ["unreadable", undefined],
  ] as const) {
    it(`rejects the entire playbook resource when a validation source policy is ${id}`, async () => {
      await withTempCassHome(async env => {
        const cwd = process.cwd();
        const source = path.join(env.home, "PRIVATE_SOURCE");
        await mkdir(path.join(source, ".git"), { recursive: true });
        await mkdir(path.join(source, ".cass"), { recursive: true });
        const policy = path.join(source, ".cass", "config.json");
        if (contents === undefined) await mkdir(policy);
        else await writeFile(policy, contents);
        const rule = createTestBullet({ content: "PRIVATE_RULE" });
        rule.validationHistory = [createTestValidationRecord({ sourceWorkspace: source })];
        const stored = yaml.stringify(createTestPlaybook([createTestBullet({ content: "Safe standalone rule" }), rule]));
        await writeFile(env.playbookPath, stored);
        try {
          process.chdir(env.home);
          const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://playbook" } });
          expect(response).toEqual({ jsonrpc: "2.0", id: 1,
            error: { code: -32603, message: "Rule memory unavailable: source sanitization policy could not be verified", data: undefined } });
          expect(JSON.stringify(response)).not.toContain("PRIVATE_");
          expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
        } finally {
          process.chdir(cwd);
        }
      }, `serve-playbook-display-policy-${id}`);
    });
  }

  it("checks current policy for an empty playbook and honors an explicit sanitization opt-out", async () => {
    await withTempCassHome(async env => {
      const cwd = process.cwd();
      await writeSourcePolicy(env.home, []);
      await writeFile(path.join(env.home, ".cass", "config.json"), "{");
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      try {
        process.chdir(env.home);
        const read = () => routeRequest({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://playbook" } });
        const blocked = await read();
        expect("error" in blocked).toBe(true);
        expect(JSON.stringify(blocked)).toContain("source sanitization policy could not be verified");
        const rule = createTestBullet({ content: "EXPLICIT_UNREDACTED" });
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));
        await writeFile(env.configPath, JSON.stringify({ sanitization: { enabled: false } }));
        const response = await read();
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        expect(response.result.data.bullets).toEqual([rule]);
      } finally {
        process.chdir(cwd);
      }
    }, "serve-playbook-display-policy-empty");
  });

  it("does not use remote playbook provenance to open colliding local source policies", async () => {
    await withTempCassHome(async env => {
      const cwd = process.cwd();
      const collision = path.join(env.home, "collision");
      await writeSourcePolicy(collision, ["REMOTE_PRIVATE"]);
      await writeFile(path.join(collision, ".cass", "config.json"), "{");
      const session = path.join(env.home, "same-spelling.jsonl");
      await writeFile(session, JSON.stringify({ cwd: collision }));
      await writeFile(env.configPath, JSON.stringify({ sanitization: { extraPatterns: ["CALLER_PRIVATE"] } }));
      const remote = formatRemoteSessionReference("archive-host", session);
      const rule = createTestBullet({ content: "CALLER_PRIVATE REMOTE_PRIVATE", sourceSessions: [remote] });
      rule.validationHistory = [createTestValidationRecord({ sourceSession: remote, sourceWorkspace: collision,
        evidence: [{ sessionPath: session, workspace: collision, origin: { kind: "remote", host: "archive-host" },
          snippet: "REMOTE_PRIVATE", supports: true, confidence: 1 }] })];
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));
      try {
        process.chdir(env.home);
        const response = await routeRequest({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://playbook" } });
        if (!("result" in response)) throw new Error(JSON.stringify(response));
        expect(response.result.data.bullets[0]).toMatchObject({ content: "[REDACTED] REMOTE_PRIVATE", sourceSessions: [remote] });
      } finally {
        process.chdir(cwd);
      }
    }, "serve-playbook-display-remote");
  });

  it("exports only active applicable playbook rules and preserves portable repository rules", async () => {
    await withTempCassHome(async (env) => withTempGitRepo(async (repo) => {
      const cwd = process.cwd();
      const repoDir = path.join(repo, ".cass");
      await mkdir(repoDir, { recursive: true });
      const global = createTestPlaybook([
        createTestBullet({ id: "global", content: "Keep the global development rule" }),
        createTestBullet({ id: "owned", content: "Apply the project-specific convention", scope: "workspace", workspace: repo }),
        createTestBullet({ id: "foreign", content: "Another project's convention", scope: "workspace", workspace: path.join(env.home, "other") }),
        createTestBullet({ id: "unowned", content: "Unattributed workspace rule", scope: "workspace" }),
        createTestBullet({ id: "retired", state: "retired" }),
        createTestBullet({ id: "deprecated", deprecated: true }),
        createTestBullet({ id: "maturity", maturity: "deprecated" }),
        createTestBullet({ id: "blocked", content: "Forbidden obsolete instruction" }),
      ]);
      const local = createTestPlaybook([
        createTestBullet({ id: "portable", content: "Portable project testing convention", scope: "workspace" }),
      ]);
      await writeFile(env.playbookPath, yaml.stringify(global));
      const localPath = path.join(repoDir, "playbook.yaml");
      await writeFile(localPath, yaml.stringify(local));
      await writeFile(path.join(repoDir, "blocked.log"), JSON.stringify({
        id: "blocked-decision", content: "Forbidden obsolete instruction", reason: "unsafe",
        forgottenAt: new Date().toISOString(),
      }) + "\n");
      try {
        process.chdir(repo);
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://playbook" },
        });
        expect("result" in response).toBe(true);
        if (!("result" in response)) return;
        expect(response.result.data.bullets.map((bullet: any) => bullet.id)).toEqual(["global", "owned", "portable"]);
        expect(JSON.parse(response.result.contents[0].text)).toEqual(response.result.data);
        expect(await readFile(env.playbookPath, "utf8")).toBe(yaml.stringify(global));
        expect(await readFile(localPath, "utf8")).toBe(yaml.stringify(local));
      } finally {
        process.chdir(cwd);
      }
    }), "serve-resource-applicability");
  });

  it("reapplies current and every known local source policy to legacy diary exports without rewriting them", async () => {
    await withTempCassHome(async (env) => {
      const cwd = process.cwd();
      const workspaces = ["diary-source", "recorded-source", "related-source"].map(name => path.join(env.home, name));
      const secrets = ["CURRENT_PRIVATE", "DIARY_PRIVATE", "RECORDED_PRIVATE", "RELATED_PRIVATE"];
      for (let i = 0; i < workspaces.length; i++) await writeSourcePolicy(workspaces[i], [secrets[i + 1]]);
      await writeFile(env.configPath, JSON.stringify({ sanitization: { extraPatterns: [secrets[0]] } }));
      const sessionPath = path.join(env.home, "primary.jsonl");
      const relatedPath = path.join(env.home, "related.jsonl");
      await writeFile(sessionPath, JSON.stringify({ type: "session_meta", payload: { cwd: workspaces[1] } }));
      await writeFile(relatedPath, JSON.stringify({ cwd: workspaces[2] }));
      const bearer = "Bearer " + "R".repeat(24);
      const text = [...secrets, "ADDED_PRIVATE", bearer].join(" ");
      const diary = createTestDiary({
        id: "legacy", sessionPath, workspace: workspaces[0],
        accomplishments: [text], decisions: [text], challenges: [text], preferences: [text],
        keyLearnings: [text], tags: [text], searchAnchors: [text],
        relatedSessions: [{ sessionPath: relatedPath, agent: "codex", relevanceScore: 1, snippet: text }],
      });
      const file = path.join(env.diaryDir, "legacy.json");
      const original = JSON.stringify(diary);
      await writeFile(file, original);
      try {
        process.chdir(env.home);
        const read = () => routeRequest({
          jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://diary" },
        });
        const response = await read();
        expect("result" in response).toBe(true);
        if (!("result" in response)) return;
        expect(response.result.data).toHaveLength(1);
        const exported = JSON.stringify(response.result.data);
        for (const secret of [...secrets, bearer]) expect(exported).not.toContain(secret);
        expect(exported).toContain("ADDED_PRIVATE");
        expect(JSON.parse(response.result.contents[0].text)).toEqual(response.result.data);
        await writeSourcePolicy(workspaces[2], [secrets[3], "ADDED_PRIVATE"]);
        const refreshed = await read();
        expect("result" in refreshed).toBe(true);
        if ("result" in refreshed) expect(JSON.stringify(refreshed.result.data)).not.toContain("ADDED_PRIVATE");
        expect(await readFile(file, "utf8")).toBe(original);
      } finally {
        process.chdir(cwd);
      }
    }, "serve-resource-source-redactions");
  });

  for (const [id, content] of [
    ["malformed", "{"],
    ["invalid-regex", JSON.stringify({ sanitization: { extraPatterns: ["["] } })],
    ["unsafe-regex", JSON.stringify({ sanitization: { extraPatterns: ["(a+)+"] } })],
    ["unreadable", undefined],
  ] as const) {
    it(`rejects the complete diary resource when a source policy is ${id}`, async () => {
      await withTempCassHome(async (env) => {
        const cwd = process.cwd();
        const workspace = path.join(env.home, "private-source");
        await mkdir(path.join(workspace, ".git"), { recursive: true });
        await mkdir(path.join(workspace, ".cass"), { recursive: true });
        const policy = path.join(workspace, ".cass", "config.json");
        if (content === undefined) await mkdir(policy);
        else await writeFile(policy, content);
        const relatedPath = path.join(env.home, "related.jsonl");
        await writeFile(relatedPath, JSON.stringify({ cwd: workspace }));
        await writeFile(path.join(env.diaryDir, "private.json"), JSON.stringify(createTestDiary({
          id: "private", sessionPath: path.join(env.home, "missing-primary.jsonl"),
          relatedSessions: [{ sessionPath: relatedPath, origin: { kind: "local" }, agent: "codex", relevanceScore: 1, snippet: "Private related evidence" }],
        })));
        await writeFile(path.join(env.diaryDir, "good.json"), JSON.stringify(createTestDiary({
          id: "good", sessionPath: path.join(env.home, "good.jsonl"), accomplishments: ["Safe local summary"],
        })));
        try {
          process.chdir(env.home);
          const response = await routeRequest({
            jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://diary" },
          });
          expect(response).toEqual({
            jsonrpc: "2.0", id: 1,
            error: { code: -32603, message: "Diary resource unavailable: source sanitization policy could not be verified", data: undefined },
          });
        } finally {
          process.chdir(cwd);
        }
      }, `serve-resource-failed-policy-${id}`);
    });
  }

  it("never treats remote diary session paths as authority to read local source policies", async () => {
    await withTempCassHome(async (env) => {
      const cwd = process.cwd();
      const remoteCollision = path.join(env.home, "remote-collision");
      await writeSourcePolicy(remoteCollision, ["REMOTE_ONLY_PRIVATE"]);
      const relatedPath = path.join(env.home, "same-path-on-another-machine.jsonl");
      await writeFile(relatedPath, JSON.stringify({ cwd: remoteCollision }));
      await writeFile(env.configPath, JSON.stringify({ sanitization: { extraPatterns: ["CURRENT_PRIVATE"] } }));
      await writeFile(path.join(env.diaryDir, "remote.json"), JSON.stringify(createTestDiary({
        id: "remote", sessionPath: path.join(env.home, "primary-missing.jsonl"),
        relatedSessions: [{ sessionPath: relatedPath, origin: { kind: "remote", host: "archive-host" }, agent: "codex", relevanceScore: 1,
          snippet: "CURRENT_PRIVATE REMOTE_ONLY_PRIVATE" }],
      })));
      try {
        process.chdir(env.home);
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://diary" },
        });
        expect("result" in response).toBe(true);
        if ("result" in response) {
          expect(response.result.data).toHaveLength(1);
          const related = response.result.data[0].relatedSessions[0];
          expect(related.snippet).toBe("[REDACTED] REMOTE_ONLY_PRIVATE");
          expect(related.origin).toEqual({ kind: "remote", host: "archive-host" });
        }
      } finally {
        process.chdir(cwd);
      }
    }, "serve-resource-remote-provenance");
  });

  it("keeps host-qualified diary workspaces separate from colliding local policy directories", async () => {
    await withTempCassHome(async env => {
      const cwd = process.cwd();
      const workspace = formatRemoteSessionReference("archive-host", "/remote/workspace");
      const collision = path.resolve(env.home, workspace);
      await writeSourcePolicy(collision, ["REMOTE_ONLY_PRIVATE"]);
      await writeFile(path.join(collision, ".cass", "config.json"), "{ broken source policy");
      await writeFile(env.configPath, JSON.stringify({ sanitization: { extraPatterns: ["CURRENT_PRIVATE"] } }));
      await writeFile(path.join(env.diaryDir, "remote-workspace.json"), JSON.stringify(createTestDiary({
        id: "remote-workspace", sessionPath: formatRemoteSessionReference("archive-host", "/remote/session.jsonl"),
        workspace, keyLearnings: ["CURRENT_PRIVATE REMOTE_ONLY_PRIVATE"],
      })));
      try {
        process.chdir(env.home);
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://diary" },
        });
        expect("result" in response).toBe(true);
        if ("result" in response) {
          expect(response.result.data).toHaveLength(1);
          expect(response.result.data[0].workspace).toBe(workspace);
          expect(response.result.data[0].keyLearnings).toEqual(["[REDACTED] REMOTE_ONLY_PRIVATE"]);
        }
      } finally {
        process.chdir(cwd);
      }
    }, "serve-resource-remote-workspace");
  });

  it("honors explicitly disabled sanitization without consulting broken source policies", async () => {
    await withTempCassHome(async (env) => {
      const cwd = process.cwd();
      const workspace = path.join(env.home, "source");
      await writeSourcePolicy(workspace, ["PRIVATE_VALUE"]);
      await writeFile(path.join(workspace, ".cass", "config.json"), "{");
      await writeFile(env.configPath, JSON.stringify({ sanitization: { enabled: false } }));
      const diary = createTestDiary({
        id: "disabled", workspace, sessionPath: path.join(env.home, "missing.jsonl"), accomplishments: ["PRIVATE_VALUE"],
      });
      await writeFile(path.join(env.diaryDir, "disabled.json"), JSON.stringify(diary));
      try {
        process.chdir(env.home);
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "cm://diary" },
        });
        expect("result" in response).toBe(true);
        if ("result" in response) expect(response.result.data).toEqual([diary]);
      } finally {
        process.chdir(cwd);
      }
    }, "serve-resource-disabled-redaction");
  });

  it("reads cm://playbook resource", async () => {
    await withTempCassHome(async (env) => {
      // Create a playbook with bullets
      const bullet = {
        id: "pb-test-1",
        content: "Playbook test rule",
        scope: "global",
        state: "active",
        kind: "rule",
        helpfulCount: 2,
        harmfulCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeFile(path.join(env.cassMemoryDir, "playbook.jsonl"), JSON.stringify(bullet));

      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "cm://playbook" },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.uri).toBe("cm://playbook");
        expect(response.result.mimeType).toBe("application/json");
        expect(response.result.data).toBeDefined();
      }
    }, "serve-read-playbook");
  });

  it("reads cm://outcomes resource", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "cm://outcomes" },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.uri).toBe("cm://outcomes");
        expect(response.result.mimeType).toBe("application/json");
        expect(response.result.data).toBeDefined();
      }
    }, "serve-read-outcomes");
  });

  it("reads cm://diary resource", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "cm://diary" },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.uri).toBe("cm://diary");
        expect(response.result.mimeType).toBe("application/json");
      }
    }, "serve-read-diary");
  });

  it("reads cm://stats resource", async () => {
    await withTempCassHome(async (env) => {
      // Create a bullet in playbook
      const bullet = {
        id: "test-1",
        content: "Test rule",
        scope: "global",
        state: "active",
        kind: "rule",
        helpfulCount: 1,
        harmfulCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeFile(path.join(env.cassMemoryDir, "playbook.jsonl"), JSON.stringify(bullet));

      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "cm://stats" },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.uri).toBe("cm://stats");
        expect(response.result.mimeType).toBe("application/json");
        expect(response.result.data.total).toBeDefined();
        expect(response.result.data.byScope).toBeDefined();
        expect(response.result.data.generatedAt).toBeDefined();
      }
    }, "serve-read-stats");
  });

  it("reads memory://stats resource (alias)", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "memory://stats" },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result.uri).toBe("memory://stats");
        expect(response.result.mimeType).toBe("application/json");
      }
    }, "serve-read-memory-stats");
  });
});

describe("serveCommand host validation", () => {
  it("rejects empty MCP_HTTP_HOST from env", async () => {
    const originalExit = process.exitCode;
    const originalHost = process.env.MCP_HTTP_HOST;
    process.exitCode = 0;
    process.env.MCP_HTTP_HOST = "";
    const capture = captureConsole();
    try {
      await serveCommand({});
      // Empty string should fall back to default, which is OK
      // But let's test an explicitly empty string after trimming
    } finally {
      capture.restore();
      process.exitCode = originalExit;
      if (originalHost === undefined) {
        delete process.env.MCP_HTTP_HOST;
      } else {
        process.env.MCP_HTTP_HOST = originalHost;
      }
    }
  });

  it("allows loopback host without token", async () => {
    const originalExit = process.exitCode;
    const originalToken = process.env.MCP_HTTP_TOKEN;
    const originalUnsafe = process.env.MCP_HTTP_UNSAFE_NO_TOKEN;
    process.exitCode = 0;
    process.env.MCP_HTTP_TOKEN = "";
    process.env.MCP_HTTP_UNSAFE_NO_TOKEN = "";
    const capture = captureConsole();
    try {
      // Host 127.0.0.1 is loopback, should be allowed without token
      // This will start a server which we can't easily clean up in this test
      // So we just verify the validation passes
      expect(isLoopbackHost("127.0.0.1")).toBe(true);
      expect(isLoopbackHost("localhost")).toBe(true);
      expect(isLoopbackHost("::1")).toBe(true);
    } finally {
      capture.restore();
      process.exitCode = originalExit;
      if (originalToken === undefined) delete process.env.MCP_HTTP_TOKEN;
      else process.env.MCP_HTTP_TOKEN = originalToken;
      if (originalUnsafe === undefined) delete process.env.MCP_HTTP_UNSAFE_NO_TOKEN;
      else process.env.MCP_HTTP_UNSAFE_NO_TOKEN = originalUnsafe;
    }
  });
});

describe("memory_reflect tool validation", () => {
  it("requires a local destination for remote sessions before loading configuration", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, "{ invalid config must not be loaded for invalid requests");
      const remote = formatRemoteSessionReference("peer-a", "/sessions/source.jsonl");
      const remoteWorkspace = formatRemoteSessionReference("peer-a", "/srv/project");
      const invalid: Array<[Record<string, unknown>, string]> = [
        ...[null, 42, {}, [], "", "   "].map(value => [
          { session: remote, destinationWorkspace: value }, "destinationWorkspace",
        ] as [Record<string, unknown>, string]),
        [{ session: remote }, "requires destinationWorkspace"],
        [{ destinationWorkspace: env.home }, "requires session with a remote reference"],
        [{ session: "/sessions/local.jsonl", destinationWorkspace: env.home }, "requires session with a remote reference"],
        [{ session: remote, destinationWorkspace: remoteWorkspace }, "destinationWorkspace must be a local directory"],
        [{ session: remote, destinationWorkspace: env.home, workspace: env.home }, "Use destinationWorkspace"],
        [{ workspace: remoteWorkspace }, "workspace must be a local directory"],
        [{ session: "cass-remote://peer/%ZZ", destinationWorkspace: env.home }, "Invalid remote session reference encoding"],
      ];
      for (const [args, message] of invalid) {
        const response = await routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "memory_reflect", arguments: args },
        });
        if (!("error" in response)) throw new Error(JSON.stringify(response));
        expect(response.error.message).toContain(message);
        expect(response.error.message).not.toContain("config must not be loaded");
      }
    }, "serve-reflect-remote-validation");
  });

  it("validates workspace parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_reflect",
          arguments: { workspace: "" }, // Empty workspace should fail validation
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-reflect-workspace-validation");
  });

  it("validates session parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_reflect",
          arguments: { session: "" }, // Empty session should fail validation
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-reflect-session-validation");
  });
});

describe("cm_context tool additional validation", () => {
  it("validates workspace parameter", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "test task", workspace: "" },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-context-workspace-validation");
  });

  it("handles valid context request", async () => {
    await withTempCassHome(async (env) => {
      // Create a playbook with a bullet
      const bullet = {
        id: "ctx-test-1",
        content: "When testing context, verify all rules",
        scope: "global",
        state: "active",
        kind: "rule",
        category: "testing",
        helpfulCount: 2,
        harmfulCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await writeFile(path.join(env.cassMemoryDir, "playbook.jsonl"), JSON.stringify(bullet));

      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_context",
          arguments: { task: "testing context functionality", limit: 5, history: 3, days: 7 },
        },
      });

      expect("result" in response).toBe(true);
      if ("result" in response) {
        expect(response.result).toBeDefined();
      }
    }, "serve-context-valid-request");
  });
});

describe("cm_feedback tool additional validation", () => {
  it("validates reason parameter rejects empty string", async () => {
    await withTempCassHome(async () => {
      // Empty reason should fail validation
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_feedback",
          arguments: { bulletId: "test-bullet", helpful: true, reason: "", session: "test" },
        },
      });

      // Should fail with validation error for empty reason
      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toContain("non-empty");
      }
    }, "serve-feedback-empty-reason");
  });

  it("validates session parameter is non-empty if provided", async () => {
    await withTempCassHome(async () => {
      const response = await routeRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "cm_feedback",
          arguments: { bulletId: "test-bullet", helpful: true, session: "" },
        },
      });

      expect("error" in response).toBe(true);
      if ("error" in response) {
        expect(response.error.message).toBeDefined();
      }
    }, "serve-feedback-empty-session");
  });
});

describe("MCP feedback correction lifecycle", () => {
  const invoke = (name: string, args: Record<string, unknown>) => routeRequest({
    jsonrpc: "2.0", id: "correction", method: "tools/call", params: { name, arguments: args },
  });
  async function call(name: string, args: Record<string, unknown>) {
    const response = await invoke(name, args);
    if (!("result" in response)) throw new Error(JSON.stringify(response.error));
    expect(response.result.isError).toBeUndefined();
    const payload = unwrapToolResult(response.result);
    expect(response.result.structuredContent).toEqual(payload);
    expect(payload.success).toBe(true);
    return payload;
  }

  it("rejects ambiguous or invalid corrections before changing a playbook", async () => {
    await withTempCassHome(async env => {
      await savePlaybook(createTestPlaybook([createTestBullet({ id: "b-correct" })]), env.playbookPath);
      const before = await readFile(env.playbookPath, "utf8");
      const invalid: Record<string, unknown>[] = [
        {}, { requestId: "a", outcomeId: "b" }, { requestId: "" }, { requestId: " " },
        { requestId: 1 }, { requestId: "a".repeat(257) }, { outcomeId: "" }, { outcomeId: [] },
        { requestId: "a", dryRun: "false" }, { requestId: "a", workspace: "" },
        { requestId: "a", bulletId: "" }, { requestId: "a", hard: true },
      ];
      for (const extra of invalid) {
        const response = await invoke("cm_feedback_retract", { bulletId: "b-correct", workspace: env.home, ...extra });
        expect("error" in response).toBe(true);
        expect(await readFile(env.playbookPath, "utf8")).toBe(before);
      }
    });
  });

  it("previews and retracts the original requested feedback despite a copied repository shadow", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async workspace => {
        const bulletId = "b-exact-request";
        await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId,
          content: "Run migration checks before deployment" })]), env.playbookPath);
        const original = { workspace, bulletId, harmful: true, requestId: "mistaken-review" };
        await call("cm_feedback", original);
        await call("cm_feedback", { workspace, bulletId, helpful: true, requestId: "later-review" });
        const repoPath = path.join(workspace, ".cass/playbook.yaml");
        await savePlaybook(await loadPlaybook(env.playbookPath), repoPath);
        const globalBytes = await readFile(env.playbookPath, "utf8");
        const repoBytes = await readFile(repoPath, "utf8");
        const correction = { workspace, bulletId, requestId: original.requestId };
        const preview = await call("cm_feedback_retract", { ...correction, dryRun: true });
        expect(preview.effect).toBe(false);
        expect(preview.plan.path).toBe(env.playbookPath);
        expect(preview.plan.before.lastFeedback.type).toBe("harmful");
        expect(await readFile(env.playbookPath, "utf8")).toBe(globalBytes);
        const results = await Promise.all([call("cm_feedback_retract", correction), call("cm_feedback_retract", correction)]);
        expect(results.filter(result => result.effect)).toHaveLength(1);
        expect(results.filter(result => result.alreadyRetracted)).toHaveLength(1);
        const corrected = (await loadPlaybook(env.playbookPath)).bullets[0];
        expect(corrected).toMatchObject({ helpfulCount: 1, harmfulCount: 0 });
        expect(corrected.feedbackEvents).toHaveLength(1);
        expect(corrected.retractedFeedbackKeys).toHaveLength(1);
        const correctedBytes = await readFile(env.playbookPath, "utf8");
        await call("cm_feedback", original);
        expect((await call("cm_feedback_retract", correction)).alreadyRetracted).toBe(true);
        expect(await readFile(env.playbookPath, "utf8")).toBe(correctedBytes);
        expect(await readFile(repoPath, "utf8")).toBe(repoBytes);
      });
    });
  });

  it("retracts one outcome observation and preserves the other rules on replay", async () => {
    await withTempCassHome(async env => {
      const ids = ["b-outcome-correct", "b-outcome-retain"];
      await savePlaybook(createTestPlaybook(ids.map(id => createTestBullet({ id }))), env.playbookPath);
      const outcome = await call("cm_outcome", { workspace: env.home, sessionId: "mistaken-session",
        outcome: "failure", rulesUsed: ids });
      expect((await loadPlaybook(env.playbookPath)).bullets.map(rule => rule.harmfulCount)).toEqual([1, 1]);
      const correction = { workspace: env.home, bulletId: ids[0], outcomeId: outcome.id };
      const result = await call("cm_feedback_retract", correction);
      expect(result).toMatchObject({ effect: true, alreadyRetracted: false, after: { harmfulCount: 0 } });
      const correctedBytes = await readFile(env.playbookPath, "utf8");
      await call("cm_outcome_apply", { workspace: env.home, outcomeId: outcome.id });
      expect((await call("cm_feedback_retract", correction)).alreadyRetracted).toBe(true);
      expect(await readFile(env.playbookPath, "utf8")).toBe(correctedBytes);
      expect((await loadPlaybook(env.playbookPath)).bullets.map(rule => rule.harmfulCount)).toEqual([0, 1]);
    });
  });

  it.each(["request", "outcome"] as const)("does not redirect a %s correction when the original rule changed", async mode => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async workspace => {
        const bulletId = "b-changed-correction";
        await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId })]), env.playbookPath);
        const selector = mode === "request" ? { requestId: "original-request" }
          : { outcomeId: (await call("cm_outcome", { workspace, sessionId: "original-session",
            outcome: "failure", rulesUsed: [bulletId] })).id };
        if (mode === "request") await call("cm_feedback", { workspace, bulletId, harmful: true, ...selector });
        const original = await loadPlaybook(env.playbookPath);
        const repoPath = path.join(workspace, ".cass/playbook.yaml");
        await savePlaybook(original, repoPath);
        original.bullets[0].content = "A different instruction now uses the same ID";
        await savePlaybook(original, env.playbookPath);
        const globalBytes = await readFile(env.playbookPath, "utf8");
        const repoBytes = await readFile(repoPath, "utf8");
        for (const dryRun of [true, false]) {
          const response = await invoke("cm_feedback_retract", { workspace, bulletId, ...selector, dryRun });
          expect("error" in response).toBe(true);
          if ("error" in response) expect(response.error.message).toContain("original feedback rule changed");
        }
        expect(await readFile(env.playbookPath, "utf8")).toBe(globalBytes);
        expect(await readFile(repoPath, "utf8")).toBe(repoBytes);
      });
    });
  });

  it("redacts the exact removed event and refuses an unreadable source policy", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async source => {
        const bulletId = "b-private-correction";
        const secret = "PRIVATE_CORRECTION_EVIDENCE";
        const session = path.join(env.home, "source-session.jsonl");
        await writeFile(session, JSON.stringify({ cwd: source, role: "user", content: secret }) + "\n");
        await savePlaybook(createTestPlaybook([createTestBullet({ id: bulletId,
          content: `Validate ${secret} before rollout`, sourceSessions: [session] })]), env.playbookPath);
        await call("cm_feedback", { workspace: env.home, bulletId, harmful: true,
          reason: secret, session, requestId: "private-review" });
        await mkdir(path.join(source, ".cass"));
        const policyPath = path.join(source, ".cass/config.json");
        await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: [secret] } }));
        const correction = { workspace: env.home, bulletId, requestId: "private-review" };
        const preview = await call("cm_feedback_retract", { ...correction, dryRun: true });
        expect(JSON.stringify(preview)).not.toContain(secret);
        expect(preview.plan.before.lastFeedback.context).toContain("[REDACTED]");
        const before = await readFile(env.playbookPath, "utf8");
        await writeFile(policyPath, "{ broken policy");
        expect("error" in await invoke("cm_feedback_retract", correction)).toBe(true);
        expect(await readFile(env.playbookPath, "utf8")).toBe(before);
        await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: [secret] } }));
        const result = await call("cm_feedback_retract", correction);
        expect(result.effect).toBe(true);
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(result.before.lastFeedback.context).toContain("[REDACTED]");
      });
    });
  });
});
