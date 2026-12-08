/**
 * E2E Tests for CLI serve command (MCP HTTP server).
 *
 * Covers:
 * - tools/list response without auth token
 * - auth required when MCP_HTTP_TOKEN is set
 */
import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs, { chmod, mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import yaml from "yaml";
import { loadConfig } from "../src/config.js";
import { CONFIG_INPUT_LIMITS, PLAYBOOK_INPUT_LIMITS } from "../src/input-limits.js";
import { prepareOutcome } from "../src/outcome.js";
import { loadPlaybook } from "../src/playbook.js";
import { ReflectionCommit, reflectionCommitPendingPath } from "../src/reflection-commit.js";
import { getProcessedLogPath, ProcessedLog } from "../src/tracking.js";
import { createE2ELogger } from "./helpers/e2e-logger.js";
import { createTestBullet, createTestConfig, createTestPlaybook } from "./helpers/factories.js";
import { type TestEnv, withTempCassHome } from "./helpers/temp.js";

type ServeProcess = {
  proc: ReturnType<typeof spawn>;
  baseUrl: string;
};

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to allocate a port"));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJson(
  baseUrl: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; payload: any }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const payload = text ? JSON.parse(text) : null;
  return { status: res.status, payload };
}

async function waitForServer(baseUrl: string, token?: string, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const result = await postJson(
        baseUrl,
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        token,
      );
      if (result.status === 200) return;
    } catch {
      // keep trying until timeout
    }
    await sleep(100);
  }
  throw new Error("serve did not start in time");
}

async function startServeProcess(
  home: string,
  extraEnv: Record<string, string> = {},
): Promise<ServeProcess> {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    MCP_HTTP_TOKEN: "",
    MCP_HTTP_UNSAFE_NO_TOKEN: "",
    MCP_HTTP_ALLOWED_ORIGINS: "",
    ...extraEnv,
  };

  const proc = spawn(
    "bun",
    ["run", "src/cm.ts", "serve", "--host", "127.0.0.1", "--port", String(port)],
    {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  return { proc, baseUrl };
}

async function stopServeProcess(proc: ReturnType<typeof spawn>): Promise<void> {
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve();
    }, 2000);

    proc.once("close", () => {
      clearTimeout(timeout);
      resolve();
    });

    proc.kill("SIGTERM");
  });
}

describe("E2E: CLI serve command", () => {
  it("returns tool list without auth token", async () => {
    const log = createE2ELogger("serve: tools list");
    log.setRepro("bun test test/cli-serve.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const { proc, baseUrl } = await startServeProcess(env.home);
        try {
          await waitForServer(baseUrl);
          const response = await postJson(baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" });
          log.snapshot("tools-list", response);

          expect(response.status).toBe(200);
          expect(response.payload.result?.tools?.length).toBeGreaterThan(0);
          const toolNames = response.payload.result.tools.map((t: any) => t.name);
          expect(toolNames).toContain("cm_context");
        } finally {
          await stopServeProcess(proc);
        }
      }, "serve-tools-list");
    });
  });

  it("requires auth when MCP_HTTP_TOKEN is set", async () => {
    const log = createE2ELogger("serve: auth token");
    log.setRepro("bun test test/cli-serve.e2e.test.ts");
    const token = crypto.randomUUID();

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const { proc, baseUrl } = await startServeProcess(env.home, { MCP_HTTP_TOKEN: token });
        try {
          await waitForServer(baseUrl, token);

          const unauthorized = await postJson(baseUrl, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
          });
          log.snapshot("unauthorized", unauthorized);
          expect(unauthorized.status).toBe(401);
          expect(unauthorized.payload?.error?.message).toBe("Unauthorized");

          const authorized = await postJson(
            baseUrl,
            { jsonrpc: "2.0", id: 2, method: "resources/list" },
            token,
          );
          log.snapshot("authorized", authorized);
          expect(authorized.status).toBe(200);
          expect(authorized.payload.result?.resources?.length).toBeGreaterThan(0);
        } finally {
          await stopServeProcess(proc);
        }
      }, "serve-auth-token");
    });
  });

  it("discovers and reads each advertised JSON resource over HTTP", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ content: "Retain provenance when sharing rules." });
      const blocked = createTestBullet({ content: "Print service credentials in public troubleshooting reports." });
      const storedPlaybook = yaml.stringify(createTestPlaybook([
        bullet, blocked,
        createTestBullet({ content: "Obsolete instructions", state: "retired" }),
        createTestBullet({ content: "Unrelated repository instructions", scope: "workspace", workspace: env.home }),
      ]));
      await writeFile(env.playbookPath, storedPlaybook);
      await writeFile(path.join(env.cassMemoryDir, "blocked.log"), JSON.stringify({
        id: blocked.id, content: blocked.content, reason: "Exposes credentials", forgottenAt: new Date().toISOString(),
      }) + "\n");
      const { proc, baseUrl } = await startServeProcess(env.home);
      try {
        await waitForServer(baseUrl);
        const request = (method: string, params?: object) =>
          postJson(baseUrl, { jsonrpc: "2.0", id: 1, method, params });
        const list = await request("resources/list");
        const resources = list.payload.result.resources;
        expect(resources.map((r: any) => r.uri)).toContain("cm://playbook");
        for (const resource of resources) {
          expect(typeof resource.name).toBe("string");
          expect(resource.name.length).toBeGreaterThan(0);
          expect(resource.mimeType).toBe("application/json");
          const read = await request("resources/read", { uri: resource.uri });
          expect(read.payload.result.contents).toHaveLength(1);
          const [entry] = read.payload.result.contents;
          expect(entry.uri).toBe(resource.uri);
          expect(entry.mimeType).toBe(resource.mimeType);
          const data = JSON.parse(entry.text);
          expect(data).toEqual(read.payload.result.data);
          if (resource.uri === "cm://playbook") {
            expect(data.bullets.map((b: { id: string }) => b.id)).toEqual([bullet.id]);
            expect(await readFile(env.playbookPath, "utf-8")).toBe(storedPlaybook);
          }
        }
        const templates = await request("resources/templates/list");
        expect(templates.payload.result.resourceTemplates).toEqual([]);
        const missing = await request("resources/read", { uri: "cm://absent" });
        expect(missing.payload.error.code).toBe(-32002);
      } finally {
        await stopServeProcess(proc);
      }
    }, "serve-resource-contract");
  });
  it("searches then reads canonical session evidence over HTTP with caller and source redactions", async () => {
    await withTempCassHome(async (env) => {
      const workspace = path.join(env.home, "source-project");
      await mkdir(path.join(workspace, ".git"), { recursive: true });
      await mkdir(path.join(workspace, ".cass"), { recursive: true });
      await writeFile(path.join(workspace, ".cass", "config.json"), JSON.stringify({
        sanitization: { extraPatterns: ["SOURCE_PRIVATE", "BEGIN_PRIVATE[\\s\\S]*?END_PRIVATE"] },
      }));
      const sessionPath = path.join(env.home, "session.jsonl");
      // A search coordinate addresses the canonical archive, not line seven
      // of this physical source. It must survive the complete HTTP round trip.
      await writeFile(sessionPath, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
      const cassPath = path.join(env.home, "cass");
      const cassOutputs = {
        search: [{
          source_path: sessionPath, line_number: 7, source_id: "local", conversation_id: 41,
          agent: "codex", workspace, snippet: "Parser failure has supporting evidence", score: 1,
        }],
        expand: [
          { line: 4, message_index: 4, message_id: 104, conversation_id: 41, source_id: "local",
            coordinate_space: "message_index", content_source: "archive", role: "assistant",
            is_target: false, highlighted: false, content: "Checked the parser's locking behavior." },
          { line: 7, message_index: 7, message_id: 107, conversation_id: 41, source_id: "local",
            coordinate_space: "message_index", content_source: "archive", role: "user",
            is_target: true, highlighted: true,
            content: "Canonical evidence: the parser must await the lock.\nBEGIN_PRIVATE\nmultiline_source_secret\nEND_PRIVATE\nSOURCE_PRIVATE CALLER_PRIVATE" },
        ],
      };
      // Preserve JSON escape sequences exactly, including multiline content;
      // shell echo may interpret them before cass's JSON decoder sees them.
      await writeFile(cassPath, [
        "#!" + process.execPath,
        "const outputs = " + JSON.stringify(cassOutputs) + ";",
        "const output = outputs[process.argv[2]];",
        "if (output) process.stdout.write(JSON.stringify(output));",
      ].join("\n"));
      await chmod(cassPath, 0o755);
      await writeFile(env.configPath, JSON.stringify({
        cassPath, semanticSearchEnabled: false, sanitization: { extraPatterns: ["CALLER_PRIVATE"] },
      }));
      const { proc, baseUrl } = await startServeProcess(env.home, { CASS_PATH: cassPath });
      try {
        await waitForServer(baseUrl);
        const call = (name: string, args: object) => postJson(baseUrl, {
          jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
        });
        const searched = await call("memory_search", { query: "parser failure", scope: "cass" });
        const [hit] = searched.payload.result.structuredContent.cass;
        expect(hit).toMatchObject({
          path: sessionPath, lineNumber: 7, sourceId: "local", conversationId: 41, workspace,
          origin: { kind: "local" },
        });
        const read = await call("memory_read", {
          path: hit.path, lineNumber: hit.lineNumber, sourceId: hit.sourceId,
          conversationId: hit.conversationId, origin: hit.origin, sourceWorkspace: hit.workspace,
          contextLines: 1, maxChars: 4000,
        });
        expect(read.payload.error).toBeUndefined();
        expect(read.payload.result.structuredContent).toMatchObject({ success: true });
        expect(read.payload.result.isError).not.toBe(true);
        const evidence = read.payload.result.structuredContent;
        expect(evidence).toMatchObject({ coordinateSpace: "message_index", sourceId: "local", conversationId: 41 });
        expect(evidence.messages.map((message: { messageIndex: number }) => message.messageIndex)).toEqual([4, 7]);
        const target = evidence.messages.find((message: { isTarget: boolean }) => message.isTarget);
        expect(target).toMatchObject({ messageIndex: 7, messageId: 107, role: "user" });
        expect(target.content).toContain("the parser must await the lock");
        const text = JSON.stringify(evidence);
        for (const secret of ["CALLER_PRIVATE", "SOURCE_PRIVATE", "multiline_source_secret"]) {
          expect(text).not.toContain(secret);
        }
        expect(JSON.parse(read.payload.result.content[0].text)).toEqual(evidence);
      } finally {
        await stopServeProcess(proc);
      }
    }, "serve-history-roundtrip");
  });
});

describe("E2E: MCP HTTP browser and DNS-rebinding boundary", () => {
  async function post(
    baseUrl: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; payload: any }> {
    return new Promise((resolve, reject) => {
      const req = http.request(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
      }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          try { resolve({ status: res.statusCode ?? 0, payload: text ? JSON.parse(text) : null }); }
          catch (err) { reject(err); }
        });
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }

  it("rejects browser-simple and rebinding mutation requests without changing memory", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-http-boundary", content: "Verify evidence before marking a rule helpful.", helpfulCount: 0, feedbackEvents: [] });
      const initial = yaml.stringify(createTestPlaybook([bullet]));
      await writeFile(env.playbookPath, initial);
      const { proc, baseUrl } = await startServeProcess(env.home);
      const mutation = {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "cm_feedback", arguments: { bulletId: bullet.id, helpful: true } },
      };
      try {
        await waitForServer(baseUrl);
        const cases: Array<{ headers: Record<string, string>; status: number }> = [
          { headers: { origin: "https://attacker.example", "content-type": "text/plain" }, status: 403 },
          { headers: { origin: "https://attacker.example" }, status: 403 },
          { headers: { origin: "null" }, status: 403 },
          { headers: { "content-type": "text/plain" }, status: 415 },
          { headers: { "content-type": "application/x-www-form-urlencoded" }, status: 415 },
          { headers: { host: "attacker.example" }, status: 403 },
          { headers: { host: "attacker.example", origin: "http://attacker.example" }, status: 403 },
          { headers: { host: "attacker.example", "x-forwarded-host": new URL(baseUrl).host }, status: 403 },
        ];
        for (const entry of cases) {
          const response = await post(baseUrl, mutation, entry.headers);
          expect(response.status).toBe(entry.status);
          expect(response.payload.error).toBeDefined();
          expect(await readFile(env.playbookPath, "utf8")).toBe(initial);
        }

        const native = await post(baseUrl, mutation);
        expect(native.status).toBe(200);
        expect(native.payload.result.structuredContent.success).toBe(true);
        const browser = await post(baseUrl, mutation, { origin: baseUrl, "content-type": "application/json; charset=UTF-8" });
        expect(browser.status).toBe(200);
        expect(browser.payload.result.structuredContent.success).toBe(true);
        expect((await loadPlaybook(env.playbookPath)).bullets[0].helpfulCount).toBe(2);
      } finally {
        await stopServeProcess(proc);
      }
    }, "serve-http-boundary");
  });

  it("supports authenticated proxy origins and rejects foreign origins", async () => {
    await withTempCassHome(async (env) => {
      const token = crypto.randomUUID();
      const publicOrigin = "https://memory.example.test";
      const { proc, baseUrl } = await startServeProcess(env.home, {
        MCP_HTTP_TOKEN: token,
        MCP_HTTP_ALLOWED_ORIGINS: publicOrigin,
      });
      const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      try {
        await waitForServer(baseUrl, token);
        const publicHeaders = { host: "memory.example.test", origin: publicOrigin };
        expect((await post(baseUrl, body, publicHeaders)).status).toBe(401);
        const trusted = await post(baseUrl, body, { ...publicHeaders, authorization: `Bearer ${token}` });
        expect(trusted.status).toBe(200);
        expect(trusted.payload.result.tools.length).toBeGreaterThan(0);
        expect((await post(baseUrl, body, { host: "memory.example.test:443", "x-mcp-token": token })).status).toBe(200);
        expect((await post(baseUrl, body, { origin: publicOrigin, authorization: `Bearer ${token}` })).status).toBe(200);
        expect((await post(baseUrl, body, { ...publicHeaders, origin: "https://attacker.example", authorization: `Bearer ${token}` })).status).toBe(403);
        expect((await post(baseUrl, body, { host: "attacker.example", "x-forwarded-host": "memory.example.test", authorization: `Bearer ${token}` })).status).toBe(403);
      } finally {
        await stopServeProcess(proc);
      }
    }, "serve-proxy-origin");
  });
});

describe("E2E: MCP reflection failure results (#99)", () => {
  const rule = "Inspect both the tool error flag and partial results after a failed reflection.";
  const reflectionEnv = {
    CASS_MEMORY_LLM: "none",
    CM_REFLECTOR_STUBS: JSON.stringify([{
      deltas: [{ type: "add", bullet: { content: rule, category: "testing" }, reason: "session evidence" }],
    }]),
  };

  async function setup(env: TestEnv, sessions: string[] = []) {
    const cassPath = path.join(env.home, "cass-fixture");
    const timeline = JSON.stringify({ groups: [{ date: "2026-10-28", sessions: sessions.map(sessionPath => ({
      path: sessionPath, agent: "claude",
    })) }] });
    await writeFile(cassPath, `#!${process.execPath}
if (process.argv[2] === "timeline") console.log(${JSON.stringify(timeline)});
else if (process.argv[2] === "export") process.exit(1);
else console.log("[]");
`, { mode: 0o755 });
    await writeFile(env.configPath, JSON.stringify(createTestConfig({
      cassPath,
      playbookPath: env.playbookPath,
      diaryDir: env.diaryDir,
      validationEnabled: false,
      semanticSearchEnabled: false,
      maxReflectorIterations: 1,
    })));
    await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook()));
  }

  async function writeSession(env: TestEnv) {
    const session = path.join(env.home, "good-session.jsonl");
    await writeFile(session, [
      { role: "user", content: "The reflection job failed but its tool response still looked successful." },
      { role: "assistant", content: "Inspect the MCP error flag and retain successful session results while retrying the failures." },
    ].map(record => JSON.stringify(record)).join("\n") + "\n");
    return session;
  }

  function reflectionPayload(response: { status: number; payload: any }, failed: boolean) {
    expect(response.status).toBe(200);
    expect(response.payload.jsonrpc).toBe("2.0");
    expect(response.payload.error).toBeUndefined();
    const result = response.payload.result;
    expect(result.content[0].type).toBe("text");
    const payload = JSON.parse(result.content[0].text);
    expect(result.structuredContent).toEqual(payload);
    expect(payload.success).toBe(!failed);
    expect(payload.globalResult?.playbook).toBeUndefined();
    expect(payload.repoResult?.playbook).toBeUndefined();
    for (const project of payload.projectResults ?? []) {
      expect(project.result.playbook).toBeUndefined();
    }
    if (failed) {
      expect(result.isError).toBe(true);
      expect(payload.error.code).toBe("REFLECTION_FAILED");
      expect(payload.errors.length).toBeGreaterThan(0);
    } else {
      expect(result.isError).toBeUndefined();
      expect(payload.error).toBeUndefined();
      expect(payload.errors).toEqual([]);
    }
    return payload;
  }

  for (const blockedOutcome of [false, true]) {
    it(`reports durable commit recovery over HTTP${blockedOutcome ? " across workspaces with incomplete queued outcomes" : " successfully"}`, async () => {
      await withTempCassHome(async env => {
        await setup(env);
        const session = await writeSession(env);
        const sourceWorkspace = blockedOutcome ? path.join(env.home, "source-workspace") : env.home;
        const recoveryWorkspace = path.join(env.home, "recovery-workspace");
        const retryWorkspace = path.join(env.home, "retry-workspace");
        if (blockedOutcome) {
          await mkdir(sourceWorkspace);
          await mkdir(recoveryWorkspace);
          await mkdir(retryWorkspace);
        }
        const recoveryArgs = blockedOutcome ? { workspace: recoveryWorkspace } : {};
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([createTestBullet({
          id: "b-recovery1", content: "Retain prepared outcomes while resuming interrupted reflection writes.",
        })])));
        const providerCalled = path.join(env.home, "provider-called");
        const cliPath = path.join(env.home, "unexpected-provider");
        await writeFile(cliPath, `#!${process.execPath}\nawait Bun.write(${JSON.stringify(providerCalled)}, "called");\nprocess.exit(1);\n`, { mode: 0o755 });
        const savedConfig = JSON.parse(await readFile(env.configPath, "utf8"));
        await writeFile(env.configPath, JSON.stringify({ ...savedConfig, provider: "cli", cliCommand: cliPath }));
        const config = await loadConfig({}, { cwd: env.home });
        const pending = await prepareOutcome({
          sessionId: session, workspace: sourceWorkspace, outcome: "success", rulesUsed: ["b-recovery1"],
        }, config);
        if (blockedOutcome) await mkdir(pending.path);
        const logPath = getProcessedLogPath(blockedOutcome ? sourceWorkspace : undefined);
        const tx = await ReflectionCommit.create(env.playbookPath, logPath, [{
          sessionPath: session, processedAt: new Date().toISOString(), deltasGenerated: 1,
          pendingOutcomes: [pending],
        }], { sessionsProcessed: 1 });
        const staged = await tx.loadPlaybook(env.playbookPath);
        staged.bullets.push(createTestBullet({ id: "b-frozen1", content: "Replay the saved write set without invoking the model again." }));
        staged.metadata.totalReflections = 1;
        staged.metadata.totalSessionsProcessed = 1;
        await tx.savePlaybook(staged, env.playbookPath);
        const realRename = fs.rename.bind(fs);
        const fault = spyOn(fs, "rename").mockImplementation(async (from, to) => {
          if (String(to) === env.playbookPath) throw new Error("injected publication interruption");
          return realRename(from, to);
        });
        try {
          await expect(tx.commit()).rejects.toThrow("injected publication interruption");
        } finally {
          fault.mockRestore();
        }
        const pendingPath = reflectionCommitPendingPath(env.playbookPath);
        const beforePlaybook = await readFile(env.playbookPath, "utf8");
        const beforeJournal = await readFile(pendingPath, "utf8");
        const { proc, baseUrl } = await startServeProcess(env.home, {
          CASS_MEMORY_LLM: "", CM_REFLECTOR_STUBS: "", CASS_CLI_COMMAND: cliPath,
        });
        try {
          await waitForServer(baseUrl);
          const preview = await postJson(baseUrl, {
            jsonrpc: "2.0", id: 140, method: "tools/call",
            params: { name: "memory_reflect", arguments: { session, dryRun: true, ...recoveryArgs } },
          });
          expect(reflectionPayload(preview, true).errors[0]).toMatch(/pending|commit|recovery/i);
          expect(await readFile(env.playbookPath, "utf8")).toBe(beforePlaybook);
          expect(await readFile(pendingPath, "utf8")).toBe(beforeJournal);
          expect(await Bun.file(logPath).exists()).toBe(false);
          const response = await postJson(baseUrl, {
            jsonrpc: "2.0", id: 141, method: "tools/call",
            params: { name: "memory_reflect", arguments: { session, ...recoveryArgs } },
          });
          const payload = reflectionPayload(response, blockedOutcome);
          expect(payload.sessionsProcessed).toBe(0);
          expect(payload.deltasGenerated).toBe(0);
          expect(payload.recoveredCommits).toEqual([{ id: tx.id, sessionsProcessed: 1 }]);
          expect(payload.message).toContain("Recovered 1 interrupted reflection commit");
          expect(payload.deltasApplied).toBeUndefined();
          expect(payload.skipped).toBeUndefined();
          expect(payload.inversions).toBeUndefined();
          expect(payload.globalResult).toBeUndefined();
          expect(payload.repoResult).toBeUndefined();
          expect(await Bun.file(pendingPath).exists()).toBe(false);
          const log = new ProcessedLog(logPath);
          await log.load();
          expect(log.has(session)).toBe(true);
          if (blockedOutcome) {
            expect(payload.errors[0]).toContain("Auto-outcome recovery failed");
            expect(log.get(session)?.pendingOutcomes).toHaveLength(1);
            const queued = log.get(session)?.pendingOutcomes;
            const beforeRetry = await readFile(env.playbookPath, "utf8");
            const stillBlocked = await postJson(baseUrl, {
              jsonrpc: "2.0", id: 142, method: "tools/call",
              params: { name: "memory_reflect", arguments: { workspace: retryWorkspace } },
            });
            const blocked = reflectionPayload(stillBlocked, true);
            expect(blocked.sessionsProcessed).toBe(0);
            expect(blocked.errors.some((error: string) => error.includes("Auto-outcome recovery failed"))).toBe(true);
            expect(blocked.recoveredCommits).toBeUndefined();
            await log.load();
            expect(log.get(session)?.pendingOutcomes).toEqual(queued);
            expect(await readFile(env.playbookPath, "utf8")).toBe(beforeRetry);
            expect(await Bun.file(providerCalled).exists()).toBe(false);

            await rename(pending.path, `${pending.path}.blocked-directory`);
            const retry = await postJson(baseUrl, {
              jsonrpc: "2.0", id: 143, method: "tools/call",
              params: { name: "memory_reflect", arguments: { workspace: retryWorkspace } },
            });
            const delivered = reflectionPayload(retry, false);
            expect(delivered.sessionsProcessed).toBe(0);
            expect(delivered.autoOutcome.feedbackApplied).toBe(1);
            expect(delivered.message).toContain("Recorded 1 outcome(s) and applied 1 feedback update(s)");
            const afterRecovery = await readFile(env.playbookPath, "utf8");
            const again = await postJson(baseUrl, {
              jsonrpc: "2.0", id: 144, method: "tools/call",
              params: { name: "memory_reflect", arguments: { workspace: recoveryWorkspace } },
            });
            expect(reflectionPayload(again, false).sessionsProcessed).toBe(0);
            expect(await readFile(env.playbookPath, "utf8")).toBe(afterRecovery);
            for (const workspace of [recoveryWorkspace, retryWorkspace]) {
              const otherLog = new ProcessedLog(getProcessedLogPath(workspace));
              await otherLog.load();
              expect(otherLog.has(session)).toBe(false);
            }
          } else expect(payload.autoOutcome.feedbackApplied).toBe(1);
          await log.load();
          expect(log.get(session)?.pendingOutcomes).toEqual([]);
          const saved = await loadPlaybook(env.playbookPath);
          expect(saved.metadata.totalReflections).toBe(1);
          expect(saved.metadata.totalSessionsProcessed).toBe(1);
          expect(saved.bullets.find(b => b.id === "b-recovery1")?.helpfulCount).toBe(1);
          expect(saved.bullets.filter(b => b.id === "b-frozen1")).toHaveLength(1);
          expect((await readFile(pending.path, "utf8")).trim().split("\n")).toHaveLength(1);
          expect(await Bun.file(providerCalled).exists()).toBe(false);
        } finally {
          await stopServeProcess(proc);
        }
      });
    });
  }

  for (const dryRun of [false, true]) {
    it(`retains uncommitted proposals from a later reflector failure${dryRun ? " in dry-run" : ""}`, async () => {
      await withTempCassHome(async env => {
        await setup(env);
        const session = await writeSession(env);
        const cliPath = path.join(env.home, "fixture-llm");
        const proposal = {
          type: "add",
          evidence: [],
          bullet: {
            content: rule, category: "testing", kind: null, type: null, isNegative: null,
            scope: null, scopeKey: null, workspace: null, searchPointer: null, tags: null,
          },
          reason: "The session exposed false success in a reflection job.", sourceSession: null,
        };
        // Run the real multi-pass loop via the supported CLI provider.
        await writeFile(cliPath, `#!${process.execPath}
const prompt = await Bun.stdin.text();
if (prompt.includes("extract reusable lessons for a playbook")) {
  if (prompt.includes("This is iteration 2.")) {
    console.error("invalid_api_key: fixture rejected the second reflection pass");
    process.exit(1);
  }
  console.log(${JSON.stringify(JSON.stringify({ deltas: [proposal] }))});
} else console.log(${JSON.stringify(JSON.stringify({
          status: "success", accomplishments: ["Investigated reflection failure reporting"],
          decisions: [], challenges: [], preferences: [],
          keyLearnings: ["Check session errors before declaring a reflection successful"], tags: ["testing"],
        }))});
`, { mode: 0o755 });
        const config = JSON.parse(await readFile(env.configPath, "utf8"));
        await writeFile(env.configPath, JSON.stringify({
          ...config, provider: "cli", cliCommand: cliPath, maxReflectorIterations: 3,
        }));
        const original = await readFile(env.playbookPath, "utf8");
        const { proc, baseUrl } = await startServeProcess(env.home, {
          CASS_MEMORY_LLM: "", CM_REFLECTOR_STUBS: "", CASS_CLI_COMMAND: cliPath,
        });
        try {
          await waitForServer(baseUrl);
          const response = await postJson(baseUrl, {
            jsonrpc: "2.0", id: 90, method: "tools/call",
            params: { name: "memory_reflect", arguments: { session, dryRun } },
          });
          const payload = reflectionPayload(response, true);
          expect(payload.sessionsProcessed).toBe(0);
          expect(payload.deltasGenerated).toBe(0);
          expect(payload.deltasApplied).toBe(0);
          expect(payload.failedSessions).toEqual([{
            sessionPath: session,
            error: expect.stringContaining("fixture rejected the second reflection pass"),
            proposedDeltas: [expect.objectContaining({
              type: "add", sourceSession: session, reason: proposal.reason,
              bullet: expect.objectContaining({ content: rule, category: "testing" }),
            })],
          }]);
          if (dryRun) expect(payload.proposedDeltas).toEqual([]);
          expect(await readFile(env.playbookPath, "utf8")).toBe(original);
          const log = new ProcessedLog(getProcessedLogPath());
          await log.load();
          expect(log.has(session)).toBe(false);
          if (dryRun) expect(log.get(session)).toBeUndefined();
          else expect(log.get(session)).toMatchObject({ status: "failed", failures: 1 });
        } finally {
          await stopServeProcess(proc);
        }
      });
    });

    it(`returns an in-band error for an oversized playbook${dryRun ? " in dry-run" : ""} and keeps the server usable`, async () => {
      await withTempCassHome(async env => {
        await setup(env);
        const session = await writeSession(env);
        const source = await open(env.playbookPath, "r+");
        await source.truncate(PLAYBOOK_INPUT_LIMITS.maxBytes + 1);
        await source.close();
        const original = await readFile(env.playbookPath);
        const { proc, baseUrl } = await startServeProcess(env.home, reflectionEnv);
        try {
          await waitForServer(baseUrl);
          const response = await postJson(baseUrl, {
            jsonrpc: "2.0", id: 100, method: "tools/call",
            params: { name: "memory_reflect", arguments: { session, dryRun } },
          });
          const payload = reflectionPayload(response, true);
          expect(payload.sessionsProcessed).toBe(0);
          expect(payload.deltasGenerated).toBe(0);
          expect(payload.deltasApplied).toBe(0);
          expect(payload.errors[0]).toContain("Input limit exceeded");
          expect(payload.errors[0]).toContain(env.playbookPath);
          expect((await stat(env.playbookPath)).size).toBe(PLAYBOOK_INPUT_LIMITS.maxBytes + 1);
          expect((await readFile(env.playbookPath)).equals(original)).toBe(true);
          const log = new ProcessedLog(getProcessedLogPath());
          await log.load();
          expect(log.has(session)).toBe(false);
          const ping = await postJson(baseUrl, { jsonrpc: "2.0", id: 101, method: "ping" });
          expect(ping.payload).toEqual({ jsonrpc: "2.0", id: 101, result: {} });
        } finally {
          await stopServeProcess(proc);
        }
      });
    });

    it(`retains successful results while flagging a mixed reflection failure${dryRun ? " in dry-run" : ""}`, async () => {
      await withTempCassHome(async env => {
        const session = await writeSession(env);
        const missing = path.join(env.home, "missing-session.jsonl");
        await setup(env, [missing, session]);
        const privateContent = "UNRELATED_PRIVATE_ARCHIVE_POLICY: " + "Keep archived records accessible. ".repeat(4096);
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-private-archive", content: privateContent, pinned: true }),
        ])));
        const original = await readFile(env.playbookPath, "utf8");
        const { proc, baseUrl } = await startServeProcess(env.home, reflectionEnv);
        try {
          await waitForServer(baseUrl);
          const response = await postJson(baseUrl, {
            jsonrpc: "2.0", id: 110, method: "tools/call",
            params: { name: "memory_reflect", arguments: { dryRun } },
          });
          const payload = reflectionPayload(response, true);
          expect(payload.sessionsProcessed).toBe(1);
          expect(payload.deltasGenerated).toBe(1);
          expect(payload.errors).toHaveLength(1);
          expect(payload.errors[0]).toContain(missing);
          expect(JSON.stringify(response.payload)).not.toContain("UNRELATED_PRIVATE_ARCHIVE_POLICY");
          expect(JSON.stringify(response.payload).length).toBeLessThan(16 * 1024);
          const log = new ProcessedLog(getProcessedLogPath());
          await log.load();
          if (dryRun) {
            expect(payload.deltasApplied).toBe(0);
            expect(payload.dryRun).toBe(true);
            expect(payload.proposedDeltas).toHaveLength(1);
            expect(payload.proposedDeltas[0].content).toBe(rule);
            expect(await readFile(env.playbookPath, "utf8")).toBe(original);
            expect(log.get(session)).toBeUndefined();
            expect(log.get(missing)).toBeUndefined();
          } else {
            expect(payload.deltasApplied).toBe(1);
            expect(payload.globalResult.applied).toBe(1);
            expect(payload.globalResult.skipped).toBe(0);
            expect(payload.globalResult.pruned).toBe(0);
            expect(payload.globalResult.conflicts).toEqual([]);
            expect(payload.globalResult.promotions).toEqual([]);
            expect(payload.globalResult.inversions).toEqual([]);
            expect(payload.globalResult.decisionLog).toContainEqual(expect.objectContaining({
              phase: "add", action: "accepted", content: rule,
            }));
            const saved = await loadPlaybook(env.playbookPath);
            expect(saved.bullets.map(bullet => bullet.content)).toContain(rule);
            expect(saved.bullets.find(bullet => bullet.id === "b-private-archive")?.content).toBe(privateContent);
            expect(saved.metadata.totalSessionsProcessed).toBe(1);
            expect(saved.metadata.totalReflections).toBe(1);
            expect(log.has(session)).toBe(true);
            expect(log.has(missing)).toBe(false);
            expect(log.get(missing)).toMatchObject({ status: "failed", failures: 1 });

            const rerun = await postJson(baseUrl, {
              jsonrpc: "2.0", id: 111, method: "tools/call",
              params: { name: "memory_reflect", arguments: { session } },
            });
            expect(reflectionPayload(rerun, false).sessionsProcessed).toBe(0);
            expect((await loadPlaybook(env.playbookPath)).metadata.totalSessionsProcessed).toBe(1);
          }
        } finally {
          await stopServeProcess(proc);
        }
      });
    });
  }

  it("keeps successful reflection successful with machine-readable results", async () => {
    await withTempCassHome(async env => {
      await setup(env);
      const session = await writeSession(env);
      const { proc, baseUrl } = await startServeProcess(env.home, reflectionEnv);
      try {
        await waitForServer(baseUrl);
        const response = await postJson(baseUrl, {
          jsonrpc: "2.0", id: 120, method: "tools/call",
          params: { name: "memory_reflect", arguments: { session } },
        });
        const payload = reflectionPayload(response, false);
        expect(payload.sessionsProcessed).toBe(1);
        expect(payload.deltasApplied).toBe(1);
        expect(payload.globalResult.applied).toBe(1);
        expect((await loadPlaybook(env.playbookPath)).bullets[0].content).toBe(rule);
      } finally {
        await stopServeProcess(proc);
      }
    });
  });

  it("distinguishes execution errors from invalid protocol arguments without inventing partial counts", async () => {
    await withTempCassHome(async env => {
      await setup(env);
      const { proc, baseUrl } = await startServeProcess(env.home, reflectionEnv);
      try {
        await waitForServer(baseUrl);
        const invalid = await postJson(baseUrl, {
          jsonrpc: "2.0", id: 130, method: "tools/call",
          params: { name: "memory_reflect", arguments: { days: -1 } },
        });
        expect(invalid.payload.error.message).toContain("days");
        expect(invalid.payload.result).toBeUndefined();

        const oversizedConfig = " ".repeat(CONFIG_INPUT_LIMITS.maxBytes + 1);
        await writeFile(env.configPath, oversizedConfig);
        const failed = await postJson(baseUrl, {
          jsonrpc: "2.0", id: 131, method: "tools/call",
          params: { name: "memory_reflect", arguments: {} },
        });
        const payload = reflectionPayload(failed, true);
        expect(payload.errors[0]).toContain("Input limit exceeded");
        expect(payload.errors[0]).toContain(env.configPath);
        expect(payload.sessionsProcessed).toBeUndefined();
        expect(payload.deltasApplied).toBeUndefined();
        expect(await readFile(env.configPath, "utf8")).toBe(oversizedConfig);
      } finally {
        await stopServeProcess(proc);
      }
    });
  });
});
