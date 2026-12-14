/**
 * E2E Tests for CLI diary command - Session diary generation
 *
 * Tests the `cm diary` command for:
 * - Raw mode (no cass dependency)
 * - JSON output including savedTo
 * - Human output with save-only behavior
 * - Error handling for missing sessions
 */
import { describe, expect, it } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readSessionMetadata } from "../src/cass.js";
import { diaryCommand } from "../src/commands/diary.js";
import { PROMPT_CONTEXT_END, PROMPT_CONTEXT_START } from "../src/sanitize.js";
import { fileExists, formatRemoteSessionReference } from "../src/utils.js";
import { createE2ELogger } from "./helpers/e2e-logger.js";
import { createTestDiary } from "./helpers/factories.js";
import { makeCassStub, withTempCassHome, type TestEnv } from "./helpers/temp.js";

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
  };
}

describe("CLI structured diary recording", () => {
  const cli = path.resolve(import.meta.dirname, "../src/cm.ts");
  const handoff = {
    agent: "codex", status: "mixed",
    accomplishments: ["Added compatibility reads for the migration."],
    decisions: ["Deploy bluegreen readers before switching schema writers."],
    challenges: ["An older worker still rejects the new schema version."],
    preferences: ["Run migration checks before deployment."],
    keyLearnings: ["Keep a verified rollback checkpoint during the compatibility window."],
    tags: ["migration", "handoff"],
  };

  async function run(env: TestEnv, args: string[], input?: string) {
    const child = Bun.spawn([process.execPath, cli, ...args], {
      cwd: env.home,
      env: { ...process.env, HOME: env.home, CASS_MEMORY_HOME: env.cassMemoryDir,
        CASS_MEMORY_LLM: "none", CASS_PATH: path.join(env.home, "missing-cass"), NO_COLOR: "1" },
      stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { code, stdout, stderr, payload: JSON.parse(stdout) };
  }

  async function withProject(runTest: (fixture: { env: TestEnv; workspace: string }) => Promise<void>) {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await mkdir(workspace);
      const initialized = Bun.spawnSync(["git", "init", "--quiet", workspace], {
        stdout: "pipe", stderr: "pipe",
      });
      expect(initialized.exitCode).toBe(0);
      await writeFile(env.configPath, JSON.stringify({
        diaryDir: env.diaryDir, playbookPath: env.playbookPath,
        cassPath: path.join(env.home, "missing-cass"), semanticSearchEnabled: false,
        embeddingModel: "none", crossAgent: { enabled: false },
        provider: "cli", cliCommand: path.join(env.home, "missing-provider"),
      }));
      await runTest({ env, workspace });
    }, "cli-diary-record");
  }

  it("records a JSON handoff, retries from stdin and reopens it through offline context and exact read", async () => {
    await withProject(async ({ env, workspace }) => {
      const inputPath = path.join(env.home, "handoff.json");
      const session = "sessions/migration.jsonl";
      await writeFile(inputPath, JSON.stringify(handoff));
      const options = ["--session", session, "--workspace", workspace, "--json"];
      const created = await run(env, ["diary", "record", "--file", inputPath, ...options]);
      expect(created.code).toBe(0);
      expect(created.payload).toMatchObject({ success: true, command: "diary record", data: {
        action: "created", dryRun: false,
        diary: { ...handoff, statusSource: "agent", workspace, sessionPath: path.join(workspace, session) },
      } });
      const { diaryId, diary } = created.payload.data;
      expect(diaryId).toBe(diary.id);
      expect(diary).not.toHaveProperty("recording");
      expect(diary).not.toHaveProperty("sourcePolicyWorkspaces");
      expect(await fileExists(path.join(workspace, session))).toBe(false);
      const storedPath = path.join(env.diaryDir, `${diaryId}.json`);
      const stored = await readFile(storedPath, "utf8");

      const retried = await run(env, ["diary", "record", "--file", "-", ...options], JSON.stringify(handoff));
      expect(retried.code).toBe(0);
      expect(retried.payload.data).toMatchObject({ action: "existing", diaryId, diary: { timestamp: diary.timestamp } });
      expect(await readFile(storedPath, "utf8")).toBe(stored);
      expect((await readdir(env.diaryDir)).filter(name => name.endsWith(".json"))).toEqual([`${diaryId}.json`]);

      const reopened = await run(env, ["diary", "show", diaryId, "--workspace", workspace, "--json"]);
      expect(reopened.code).toBe(0);
      expect(reopened.payload).toMatchObject({ success: true, command: "diary show", data: {
        kind: "diary_summary", truncated: false, diary: { ...handoff, id: diaryId, statusSource: "agent" },
      } });
      const context = await run(env, ["context", "bluegreen migration", "--workspace", workspace,
        "--history-source", "diary", "--history", "3", "--limit", "0", "--json"]);
      expect(context.code).toBe(0);
      expect(context.payload.data.diary.hits.map((hit: { diaryId: string }) => hit.diaryId)).toContain(diaryId);
      expect(context.payload.data.historySnippets).toEqual([]);
      expect(await readFile(storedPath, "utf8")).toBe(stored);
      expect(await fileExists(env.playbookPath)).toBe(false);
    });
  });

  it("previews a stable diary ID without creating storage and then records it", async () => {
    await withProject(async ({ env, workspace }) => {
      const diaryDir = path.join(env.home, "uncreated", "handoffs");
      const config = JSON.parse(await readFile(env.configPath, "utf8"));
      await writeFile(env.configPath, JSON.stringify({ ...config, diaryDir }));
      const args = ["diary", "record", "--file", "-", "--session", "missing.jsonl", "--workspace", workspace, "--json"];
      const preview = await run(env, [...args, "--dry-run"], JSON.stringify(handoff));
      expect(preview.code).toBe(0);
      expect(preview.payload.data).toMatchObject({ action: "preview", dryRun: true });
      expect(await fileExists(diaryDir)).toBe(false);
      expect(await fileExists(path.join(workspace, ".cass"))).toBe(false);
      const recorded = await run(env, args, JSON.stringify(handoff));
      expect(recorded.code).toBe(0);
      expect(recorded.payload.data).toMatchObject({ action: "created", dryRun: false, diaryId: preview.payload.data.diaryId });
      expect(await fileExists(path.join(diaryDir, `${recorded.payload.data.diaryId}.json`))).toBe(true);
      expect(await fileExists(env.playbookPath)).toBe(false);
    });
  });

  it("rejects malformed, oversized and unsupported input without leaking private text or paths", async () => {
    await withProject(async ({ env, workspace }) => {
      const marker = "PRIVATE_HANDOFF_CLI";
      const malformed = path.join(env.home, `${marker}.json`);
      await writeFile(malformed, `{"decisions":["${marker}`);
      const fixtures = [
        { file: malformed, input: undefined },
        { file: "-", input: JSON.stringify({ decisions: [marker + "x".repeat(128 * 1024)] }) },
        { file: path.join(env.home, `${marker}-missing.json`), input: undefined },
        { file: "-", input: JSON.stringify({ id: marker, decisions: ["Retain the migration checkpoint."] }) },
      ];
      for (const fixture of fixtures) {
        const rejected = await run(env, ["diary", "record", "--file", fixture.file,
          "--session", "missing.jsonl", "--workspace", workspace, "--json"], fixture.input);
        expect(rejected.code).not.toBe(0);
        expect(rejected.payload).toMatchObject({ success: false, command: "diary record", error: { code: "INVALID_INPUT" } });
        expect(rejected.stdout + rejected.stderr).not.toContain(marker);
      }
      expect(await readdir(env.diaryDir)).toEqual([]);
      expect(await fileExists(env.playbookPath)).toBe(false);
    });
  });
});

describe("CLI saved diary retrieval", () => {
  const cli = path.resolve(import.meta.dirname, "../src/cm.ts");
  async function runShow(workspace: string, args: string[]) {
    const child = Bun.spawn([process.execPath, cli, "diary", "show", ...args, "--workspace", workspace, "--json"], {
      cwd: workspace, env: { ...process.env, CASS_MEMORY_LLM: "none", CASS_PATH: path.join(workspace, "missing-cass") },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { code, data: JSON.parse(stdout), stderr };
  }

  it("opens the saved summary by exact ID without needing its original transcript", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await mkdir(path.join(workspace, ".git"), { recursive: true });
      await mkdir(path.join(workspace, ".cass"), { recursive: true });
      await writeFile(path.join(workspace, ".cass", "config.json"), JSON.stringify({
        sanitization: { extraPatterns: ["PRIVATE_MARKER"] },
      }));
      const diary = createTestDiary({ id: "saved-migration", workspace,
        sessionPath: path.join(env.home, "missing-session.jsonl"),
        keyLearnings: ["For migrations, retain a verified rollback checkpoint. " + "Detailed explanation. ".repeat(40)],
        decisions: ["Use transaction boundaries PRIVATE_MARKER"],
      });
      const file = path.join(env.diaryDir, `${diary.id}.json`);
      const stored = JSON.stringify(diary);
      await writeFile(file, stored);
      const opened = await runShow(workspace, [diary.id]);
      expect(opened.code).toBe(0);
      expect(opened.data).toMatchObject({ success: true, command: "diary show", data: {
        kind: "diary_summary", truncated: false, diary: { id: diary.id, keyLearnings: diary.keyLearnings },
      } });
      expect(JSON.stringify(opened)).not.toContain("PRIVATE_MARKER");
      const limited = await runShow(workspace, [diary.id, "--max-chars", "70"]);
      expect(limited.code).toBe(0);
      expect(limited.data.data.truncated).toBe(true);
      expect(limited.data.data.truncation.returnedChars).toBeLessThanOrEqual(70);
      expect(await readFile(file, "utf8")).toBe(stored);
    });
  });

  it("returns structured failures for invalid selectors and unavailable diaries", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await mkdir(workspace, { recursive: true });
      for (const args of [["../private"], ["unknown"], ["unknown", "--max-chars", "0"]]) {
        const result = await runShow(workspace, args);
        expect(result.code).not.toBe(0);
        expect(result.data.success).toBe(false);
        expect(result.data.command).toBe("diary show");
        expect(result.data.error.message).toBeTruthy();
      }
    });
  });
});

const privateMarkers = ["GLOBAL_CANARY", "CALLER_CANARY", "SOURCE_CANARY", "SELECTED_CANARY"];

async function withProjectDiaries(
  run: (fixture: { env: TestEnv; caller: string; source: string; selected: string; session: string }) => Promise<void>,
) {
  await withTempCassHome(async (env) => {
    const originalCwd = process.cwd();
    const originalLLM = process.env.CASS_MEMORY_LLM;
    const originalCass = process.env.CASS_PATH;
    const caller = path.join(env.home, "caller");
    const source = path.join(env.home, "source");
    const selected = path.join(env.home, "selected");
    const session = path.join(env.home, "archived-session.jsonl");
    try {
      for (const [project, marker] of [[caller, "CALLER"], [source, "SOURCE"], [selected, "SELECTED"]]) {
        await mkdir(path.join(project, ".cass"), { recursive: true });
        const initialized = Bun.spawnSync(["git", "init", "--quiet", project], { env: process.env, stdout: "pipe", stderr: "pipe" });
        if (initialized.exitCode !== 0) throw new Error(initialized.stderr.toString());
        await writeFile(path.join(project, ".cass", "config.json"), JSON.stringify({
          provider: "openai", model: `${marker.toLowerCase()}-diary-model`,
          sanitization: { extraPatterns: [`${marker}_CANARY`] },
          // Repository config must not redirect persistence or provider traffic.
          diaryDir: path.join(project, "untrusted-diary"),
          baseUrl: "http://127.0.0.1:1/untrusted-provider",
        }));
      }
      await writeFile(env.configPath, JSON.stringify({
        embeddingModel: "none", crossAgent: { enabled: false },
        sanitization: { extraPatterns: ["GLOBAL_CANARY"] },
      }));
      await writeFile(session, [
        JSON.stringify({ type: "session_meta", payload: { cwd: source, originator: "codex_cli_rs" } }),
        JSON.stringify({ type: "response_item", payload: {
          type: "message", role: "user",
          content: [{ type: "input_text", text: `Raw authentication task ${privateMarkers.join(" ")}.` }],
        } }),
        JSON.stringify({ role: "assistant", content: "Completed authentication changes. All tests passed." }),
      ].join("\n"));
      process.env.CASS_PATH = await makeCassStub(env.home, {
        export: JSON.stringify({ source_path: session, workspace: source, agent: "codex",
          messages: [{ role: "user", content: `Exported authentication task ${privateMarkers.join(" ")}.` },
            { role: "assistant", content: "All tests passed." }],
        }),
        search: "[]",
      });
      process.env.CASS_MEMORY_LLM = "none";
      process.chdir(caller);
      await run({ env, caller, source, selected, session });
    } finally {
      process.chdir(originalCwd);
      if (originalLLM === undefined) delete process.env.CASS_MEMORY_LLM;
      else process.env.CASS_MEMORY_LLM = originalLLM;
      if (originalCass === undefined) delete process.env.CASS_PATH;
      else process.env.CASS_PATH = originalCass;
    }
  }, "diary-projects");
}

async function diaryJson(session: string, options: Parameters<typeof diaryCommand>[1] = {}) {
  const capture = captureConsole();
  try {
    await diaryCommand(session, { ...options, json: true });
    return JSON.parse(capture.logs.join("\n"));
  } finally {
    capture.restore();
  }
}

describe("diary project policy and provenance", () => {
  for (const raw of [true, false]) {
    it(`resolves source privacy beyond the metadata prefix for ${raw ? "raw" : "exported"} diaries`, async () => {
      await withProjectDiaries(async ({ env, source, session }) => {
        const records = [
          { role: "user", content: "Raw authentication task SOURCE_CANARY CALLER_CANARY GLOBAL_CANARY." },
          ...Array.from({ length: 501 }, () => ({ role: "assistant", content: "Already observed work. ".repeat(10) })),
          { type: "session_meta", payload: { cwd: source, agent: "codex" } },
        ];
        await writeFile(session, records.map(record => JSON.stringify(record)).join("\n"));
        // The exporter omits the source metadata; the full original image
        // still supplies its policy before the exported task is rendered.
        process.env.CASS_PATH = await makeCassStub(env.home, { export: JSON.stringify({ messages: [
          { role: "user", content: "Exported authentication task SOURCE_CANARY CALLER_CANARY GLOBAL_CANARY." },
        ] }) });
        expect(readSessionMetadata(session)).toEqual({});
        const result = await diaryJson(session, { raw });
        expect(result.success).toBe(true);
        expect(result.data.diary.workspace).toBe(source);
        expect(result.data.diary.agent).toBe("codex");
        const stored = await readFile(result.data.savedTo, "utf8");
        expect(stored).toContain(`${raw ? "Raw" : "Exported"} authentication task`);
        for (const marker of privateMarkers.slice(0, 3)) expect(stored).not.toContain(marker);
      });
    });
  }

  it("uses the complete JSON envelope when source metadata follows a large conversation", async () => {
    await withProjectDiaries(async ({ env, source }) => {
      const session = path.join(env.home, "late-envelope.json");
      await writeFile(session, JSON.stringify({ messages: [
        { role: "user", content: "Review SOURCE_CANARY authentication policy." },
        { role: "assistant", content: "Detailed evidence. ".repeat(5000) },
      ], workspace: source, agent: "claude_code" }));
      expect(readSessionMetadata(session)).toEqual({});
      const result = await diaryJson(session, { raw: true });
      expect(result.success).toBe(true);
      expect(result.data.diary.workspace).toBe(source);
      expect(result.data.diary.agent).toBe("claude");
      expect(JSON.stringify(result.data.diary)).not.toContain("SOURCE_CANARY");
    });
  });

  for (const extension of [".txt", ".log", ".md"]) {
    it(`preserves structural source privacy in ${extension} archives`, async () => {
      await withProjectDiaries(async ({ env, source }) => {
        const session = path.join(env.home, `renamed-session${extension}`);
        await writeFile(session, [
          JSON.stringify({ role: "user", content: "Investigate SOURCE_CANARY authentication retries." }),
          JSON.stringify({ type: "session_meta", payload: { cwd: source, agent: "codex" } }),
        ].join("\n"));
        process.env.CASS_PATH = await makeCassStub(env.home, { export: JSON.stringify({ messages: [
          { role: "user", content: "Investigate SOURCE_CANARY authentication retries." },
        ] }) });
        for (const raw of [true, false]) {
          const result = await diaryJson(session, { raw });
          expect(result.success).toBe(true);
          expect(result.data.diary.workspace).toBe(source);
          expect(result.data.diary.agent).toBe("codex");
          expect(JSON.stringify(result.data.diary)).not.toContain("SOURCE_CANARY");
          expect(await readFile(result.data.savedTo, "utf8")).not.toContain("SOURCE_CANARY");
        }
        await writeFile(session, JSON.stringify({ messages: [
          { role: "user", content: "Investigate SOURCE_CANARY authentication retries." },
        ], workspace: source, agent: "codex" }, null, 2));
        const envelope = await diaryJson(session, { raw: true });
        expect(envelope.success).toBe(true);
        expect(envelope.data.diary.workspace).toBe(source);
        expect(JSON.stringify(envelope.data.diary)).not.toContain("SOURCE_CANARY");
      });
    });
  }

  it("keeps plain text around structural metadata and rejects incomplete renamed JSONL", async () => {
    await withProjectDiaries(async ({ env, source }) => {
      const session = path.join(env.home, "plain-transcript.txt");
      await writeFile(session, ["# Archived conversation", JSON.stringify({ cwd: source, agent: "codex" }),
        "User: Investigate SOURCE_CANARY authentication retries.", "Assistant: All tests passed.",
      ].join("\n"));
      const result = await diaryJson(session, { raw: true });
      expect(result.success).toBe(true);
      expect(result.data.diary.workspace).toBe(source);
      expect(JSON.stringify(result.data.diary)).not.toContain("SOURCE_CANARY");
      const plain = path.join(env.home, "role-prefixed.txt");
      await writeFile(plain, "[user]\nInvestigate authentication retries.\n\n[assistant]\nAll tests passed.");
      const plainResult = await diaryJson(plain, { raw: true });
      expect(plainResult.success).toBe(true);
      expect(plainResult.data.diary.workspace).toBeUndefined();
      const savedBefore = await readdir(env.diaryDir);
      const previousExitCode = process.exitCode;
      try {
        await writeFile(session, `${JSON.stringify({ cwd: source, role: "user", content: "SOURCE_CANARY" })}\n{unfinished`);
        for (const raw of [true, false]) {
          const failed = await diaryJson(session, { raw });
          expect(failed.success).toBe(false);
          expect(failed.error.message).toContain("Incomplete structured diary source");
        }
        expect(await readdir(env.diaryDir)).toEqual(savedBefore);
      } finally {
        process.exitCode = previousExitCode;
      }
    });
  });

  it("keeps the inspected local snapshot when the exporter changes the source then fails", async () => {
    await withProjectDiaries(async ({ env, source, session }) => {
      const replacement = path.join(env.home, "replacement.jsonl");
      const calls = path.join(env.home, "export-calls");
      await writeFile(replacement, JSON.stringify({ role: "user", content: "Changed uninspected task MUST_NOT_BE_LEARNED." }));
      const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
      await writeFile(process.env.CASS_PATH!, ["#!/bin/sh",
        `printf '%s\\n' "$*" >> ${quote(calls)}`,
        `cp ${quote(replacement)} ${quote(session)}`, "exit 1",
      ].join("\n"));
      const result = await diaryJson(session);
      expect(result.success).toBe(true);
      expect(result.data.diary.workspace).toBe(source);
      const stored = await readFile(result.data.savedTo, "utf8");
      expect(stored).toContain("Raw authentication task");
      expect(stored).not.toContain("MUST_NOT_BE_LEARNED");
      expect(stored).not.toContain("SOURCE_CANARY");
      expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
      expect(await readFile(session, "utf8")).toContain("MUST_NOT_BE_LEARNED");
    });
  });

  it("stops malformed policies, incomplete records, and conflicting source projects before provider calls or saves", async () => {
    await withProjectDiaries(async ({ env, caller, source, selected, session }) => {
      let providerCalls = 0;
      const previousExitCode = process.exitCode;
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
        fetch: () => { providerCalls++; return new Response("Unexpected provider call", { status: 500 }); },
      });
      const sourcePolicy = path.join(source, ".cass", "config.json");
      const callerPolicy = path.join(caller, ".cass", "config.json");
      const selectedPolicy = path.join(selected, ".cass", "config.json");
      const original = await readFile(sourcePolicy, "utf8");
      const originalCaller = await readFile(callerPolicy, "utf8");
      const originalSelected = await readFile(selectedPolicy, "utf8");
      const originalSession = await readFile(session, "utf8");
      try {
        delete process.env.CASS_MEMORY_LLM;
        await writeFile(env.configPath, JSON.stringify({
          provider: "openai", apiKey: "local-test-key", baseUrl: `http://127.0.0.1:${server.port}/v1`,
          crossAgent: { enabled: false }, llmTimeoutMs: 200, llmTotalTimeoutMs: 200,
        }));
        for (const raw of [true, false]) {
          for (const invalid of ['{"sanitization":', JSON.stringify({ sanitization: { extraPatterns: ["("] } }),
            JSON.stringify({ sanitization: { extraPatterns: [42] } })]) {
            await writeFile(sourcePolicy, invalid);
            const failed = await diaryJson(session, { raw });
            expect(failed.success).toBe(false);
            expect(failed.error.message).toMatch(/privacy policy|redaction pattern/);
          }
          await writeFile(sourcePolicy, original);
          await writeFile(callerPolicy, '{"sanitization":');
          expect((await diaryJson(session, { raw })).success).toBe(false);
          await writeFile(callerPolicy, originalCaller);
          await writeFile(selectedPolicy, '{"sanitization":');
          expect((await diaryJson(session, { raw, workspace: selected })).success).toBe(false);
          await writeFile(selectedPolicy, originalSelected);
          await writeFile(session, `${originalSession}\n{unfinished`);
          expect((await diaryJson(session, { raw })).success).toBe(false);
          await writeFile(session, `${originalSession}\n${JSON.stringify({ cwd: selected, role: "user", content: "Another project." })}`);
          const conflicting = await diaryJson(session, { raw });
          expect(conflicting.success).toBe(false);
          expect(conflicting.error.message).toContain("conflicting source projects");
          await writeFile(session, originalSession);
        }
        expect(providerCalls).toBe(0);
        expect(await readdir(env.diaryDir)).toEqual([]);
      } finally {
        server.stop(true);
        process.exitCode = previousExitCode;
      }
    });
  });

  it("applies the same source policy to model output before indexing, enrichment, storage, and display", async () => {
    await withProjectDiaries(async ({ env, session }) => {
      const requests: unknown[] = [];
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
        fetch: async request => {
          requests.push(await request.json());
          return Response.json({ id: "diary-policy", object: "chat.completion", created: 1, model: "test",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
              status: "success", accomplishments: ["Reviewed SOURCE_CANARY authentication."],
              decisions: ["Keep SOURCE_CANARY private."], challenges: ["Protect SOURCE_CANARY credentials."],
              preferences: ["Mask SOURCE_CANARY."], keyLearnings: ["SOURCE_CANARY authentication lesson."],
              tags: ["SOURCE_CANARY"],
            }) } }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          });
        },
      });
      const calls = path.join(env.home, "enrichment-calls");
      const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
      await writeFile(process.env.CASS_PATH!, ["#!/bin/sh", '[ "$1" = search ] || exit 0',
        `printf '%s\\n' "$*" >> ${quote(calls)}`, "printf '[]\\n'",
      ].join("\n"));
      try {
        delete process.env.CASS_MEMORY_LLM;
        await writeFile(env.configPath, JSON.stringify({
          provider: "openai", apiKey: "local-test-key", baseUrl: `http://127.0.0.1:${server.port}/v1`,
          crossAgent: { enabled: true, consentGiven: true, auditLog: false },
          llmTimeoutMs: 2000, llmTotalTimeoutMs: 5000,
        }));
        const result = await diaryJson(session, { raw: true });
        expect(result.success).toBe(true);
        expect(requests).toHaveLength(1);
        expect(JSON.stringify(requests)).not.toContain("SOURCE_CANARY");
        expect(JSON.stringify(result.data.diary).toLowerCase()).not.toContain("source_canary");
        const stored = await readFile(result.data.savedTo, "utf8");
        expect(stored).toContain("[REDACTED]");
        expect(JSON.parse(stored)).toEqual(result.data.diary);
        expect((await readFile(calls, "utf8")).toLowerCase()).not.toContain("source_canary");
      } finally {
        server.stop(true);
      }
    });
  });

  it("respects an explicit trusted global sanitization opt-out", async () => {
    await withProjectDiaries(async ({ env, session }) => {
      await writeFile(env.configPath, JSON.stringify({ sanitization: { enabled: false } }));
      const result = await diaryJson(session, { raw: true });
      expect(result.success).toBe(true);
      expect(JSON.stringify(result.data.diary)).toContain("SOURCE_CANARY");
    });
  });

  it("learns from the observed task without recycling injected playbook instructions in a raw diary", async () => {
    await withProjectDiaries(async ({ env, session }) => {
      const injected = "Run the old migration twice before reviewing the rollback.";
      const observed = "Investigate why the new migration was rolled back.";
      await writeFile(session, JSON.stringify({ role: "user", content:
        `${observed}\n${PROMPT_CONTEXT_START}\n${injected}\n${PROMPT_CONTEXT_END}` }));
      for (const enabled of [true, false]) {
        await writeFile(env.configPath, JSON.stringify({ sanitization: { enabled } }));
        const result = await diaryJson(session, { raw: true });
        expect(result.success).toBe(true);
        const stored = await readFile(result.data.savedTo, "utf8");
        expect(stored).toContain(observed);
        expect(stored).not.toContain(injected);
        expect(stored).not.toContain("cass-memory-briefing");
      }
    });
  });

  it("creates host-qualified remote diaries with caller policy and authoritative source metadata", async () => {
    await withProjectDiaries(async ({ env, source, selected, session }) => {
      const previousPath = process.env.PATH;
      // An identical pathname on this machine has no authority over the
      // remote source, even when its local policy is malformed.
      await writeFile(path.join(source, ".cass", "config.json"), '{"sanitization":');
      const config = JSON.parse(await readFile(env.configPath, "utf8"));
      await writeFile(env.configPath, JSON.stringify({ ...config, remoteCass: { enabled: true,
        hosts: [{ host: "peer-a", label: "Shared label" }, { host: "peer-b", label: "Shared label" }],
      } }));
      await makeCassStub(env.home, { "-o": JSON.stringify({
        source_path: session, workspace: source, agent: "claude_code",
        messages: [{ role: "assistant", content: "The agent is ready to receive the next request." },
          { role: "user", content: `Remote authentication task ${privateMarkers.join(" ")}.` },
          { role: "assistant", content: "Completed the remote authentication changes. All tests passed." }],
      }) }, "", "ssh");
      process.env.PATH = `${env.home}${path.delimiter}${previousPath ?? ""}`;
      try {
        const diaries = [];
        for (const host of ["peer-a", "peer-b"]) {
          const reference = formatRemoteSessionReference(host, session);
          const result = await diaryJson(`  ${reference}  `, { workspace: selected });
          expect(result.success).toBe(true);
          const diary = result.data.diary;
          diaries.push(diary);
          expect(diary.sessionPath).toBe(reference);
          expect(diary.workspace).toBe(formatRemoteSessionReference(host, source));
          expect(diary.agent).toBe("claude");
          expect(diary.accomplishments).toHaveLength(1);
          expect(diary.accomplishments[0]).toStartWith("Remote authentication task");
          expect(diary.accomplishments[0]).not.toContain("Completed the remote");
          const stored = await readFile(result.data.savedTo, "utf8");
          expect(JSON.parse(stored)).toEqual(diary);
          expect(stored).toContain("Remote authentication task");
          expect(stored).toContain("SOURCE_CANARY");
          expect(stored).not.toContain("Raw authentication task");
          for (const marker of ["GLOBAL_CANARY", "CALLER_CANARY", "SELECTED_CANARY"]) expect(stored).not.toContain(marker);
        }
        expect(diaries[0].id).not.toBe(diaries[1].id);
        expect(await readdir(env.diaryDir)).toHaveLength(2);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });
  });

  it("rejects unauthorized, malformed, raw and incomplete remote diaries without local fallback", async () => {
    await withProjectDiaries(async ({ env, source, selected, session }) => {
      const previousPath = process.env.PATH;
      const previousExitCode = process.exitCode;
      const config = JSON.parse(await readFile(env.configPath, "utf8"));
      await writeFile(env.configPath, JSON.stringify({ ...config,
        remoteCass: { enabled: true, hosts: [{ host: "peer-a", label: "friendly" }] },
      }));
      const reference = formatRemoteSessionReference("peer-a", session);
      process.env.PATH = `${env.home}${path.delimiter}${previousPath ?? ""}`;
      try {
        await makeCassStub(env.home, { "-o": "[]" }, "", "ssh");
        for (const input of [formatRemoteSessionReference("other-peer", session),
          formatRemoteSessionReference("friendly", session), "cass-remote://peer-a/%ZZ", reference]) {
          expect((await diaryJson(input)).success).toBe(false);
        }
        expect((await diaryJson(reference, { raw: true })).success).toBe(false);
        await makeCassStub(env.home, { "-o": '{"messages":[' }, "", "ssh");
        expect((await diaryJson(reference)).success).toBe(false);
        await makeCassStub(env.home, { "-o": JSON.stringify({ workspace: source,
          messages: [{ role: "user", content: "Review the remote task." },
            ...Array.from({ length: 501 }, () => ({ role: "assistant", content: "Recorded work." })),
            { role: "assistant", cwd: selected, content: "Unrelated remote project." }],
        }) }, "", "ssh");
        expect((await diaryJson(reference)).success).toBe(false);
        expect(await readdir(env.diaryDir)).toEqual([]);
      } finally {
        process.exitCode = previousExitCode;
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });
  });

  it("fills a diary with distinct allowed sessions from its configured history window", async () => {
    await withProjectDiaries(async ({ env, session }) => {
      delete process.env.CASS_MEMORY_LLM;
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
        fetch: () => Response.json({
          id: "diary", object: "chat.completion", created: 1, model: "test",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content:
            JSON.stringify({ status: "success", accomplishments: ["Restored authentication."],
              keyLearnings: [], preferences: [], decisions: [], challenges: [], tags: [] }) } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }),
      });
      const calls = path.join(env.home, "search-calls");
      const hit = (source_path: string, line_number: number, agent: string) => ({
        source_path, line_number, agent, snippet: "Reviewed GLOBAL_CANARY", score: 1 / line_number,
      });
      const first = Array.from({ length: 10 }, (_, n) => hit("/sessions/own", n + 1, "codex"));
      const second = [hit("/a", 1, "claude_code"), hit("/a", 2, "claude_code"),
        hit("/b", 3, "aider"), hit("/c", 4, "claude_code"), hit("/d", 5, "claude_code")];
      await writeFile(process.env.CASS_PATH!, [
        "#!/bin/sh", '[ "$1" = search ] || exit 0',
        `echo "$*" >> "${calls}"`,
        `case " $* " in *" --offset 10 "*) echo '${JSON.stringify(second)}';; *) echo '${JSON.stringify(first)}';; esac`,
      ].join("\n"));
      try {
        for (const [consent, maxSessions] of [[false, 2], [true, 0], [true, 2]] as const) {
          await writeFile(env.configPath, JSON.stringify({
            provider: "openai", apiKey: "local-test-key", baseUrl: `http://127.0.0.1:${server.port}/v1`,
            relatedSessionsDays: 43, maxRelatedSessions: maxSessions,
            crossAgent: { enabled: true, consentGiven: consent, agents: ["claude"], auditLog: false },
            sanitization: { extraPatterns: ["GLOBAL_CANARY"] },
          }));
          const result = await diaryJson(session, { raw: true });
          expect(result.success).toBe(true);
          expect(result.data.diary.statusSource).toBe("model");
          const saved = JSON.parse(await readFile(result.data.savedTo, "utf8"));
          if (!consent || maxSessions === 0) {
            expect(saved.relatedSessions).toEqual([]);
            expect(await Bun.file(calls).exists()).toBe(false);
          } else {
            expect(saved.relatedSessions.map((r: any) => r.sessionPath)).toEqual(["/a", "/c"]);
            expect(saved.relatedSessions[0]).toMatchObject({ origin: { kind: "local" }, snippet: "Reviewed [REDACTED]" });
            const queries = (await readFile(calls, "utf8")).trim().split("\n");
            expect(queries).toHaveLength(2);
            expect(queries.every(q => q.includes("--days 43"))).toBe(true);
          }
        }
      } finally {
        server.stop(true);
      }
    });
  });

  for (const raw of [true, false]) {
    it(`uses recorded project metadata and redactions for ${raw ? "raw" : "exported"} sessions`, async () => {
      await withProjectDiaries(async ({ env, caller, source, session }) => {
        const result = await diaryJson(session, { raw });
        expect(result.success).toBe(true);
        expect(result.data.diary.statusSource).toBe("heuristic");
        expect(result.data.diary.workspace).toBe(source);
        expect(result.data.diary.agent).toBe("codex");
        expect(result.data.savedTo).toBe(path.join(env.diaryDir, `${result.data.diary.id}.json`));
        const stored = await readFile(result.data.savedTo, "utf8");
        expect(JSON.parse(stored)).toEqual(result.data.diary);
        expect(stored).toContain(`${raw ? "Raw" : "Exported"} authentication task`);
        for (const marker of privateMarkers.slice(0, 3)) expect(stored).not.toContain(marker);
        expect(process.cwd()).toBe(caller);
      });
    });
  }

  it("combines caller, source, and selected project redactions without rewriting source identity", async () => {
    await withProjectDiaries(async ({ caller, source, selected, session }) => {
      const result = await diaryJson(session, { raw: true, workspace: path.relative(caller, selected) });
      expect(result.success).toBe(true);
      expect(result.data.diary.workspace).toBe(source);
      expect(result.data.diary.agent).toBe("codex");
      const stored = await readFile(result.data.savedTo, "utf8");
      expect(stored).toContain("authentication task");
      for (const marker of privateMarkers) expect(stored).not.toContain(marker);
    });
  });

  it("does not invent source metadata from the caller, selection, or transcript prose", async () => {
    await withProjectDiaries(async ({ env, selected }) => {
      const session = path.join(env.home, "unknown.jsonl");
      await writeFile(session, JSON.stringify({ role: "user", content: `Using codex in ${selected}. CALLER_CANARY SELECTED_CANARY` }));
      const result = await diaryJson(session, { raw: true, workspace: selected });
      expect(result.success).toBe(true);
      expect(result.data.diary.agent).toBe("unknown");
      expect(result.data.diary.workspace).toBeUndefined();
      const stored = await readFile(result.data.savedTo, "utf8");
      expect(stored).not.toContain("CALLER_CANARY");
      expect(stored).not.toContain("SELECTED_CANARY");
    });
  });

  it("bounds metadata reads and recognizes structured agent envelopes", async () => {
    await withTempCassHome(async (env) => {
      const session = path.join(env.home, "metadata.jsonl");
      for (const [record, agent] of [
        [{ type: "session_meta", payload: { cwd: env.home, originator: "codex_cli_rs" } }, "codex"],
        [{ type: "assistant", sessionId: "claude-session", cwd: env.home, message: { role: "assistant", content: [] } }, "claude"],
        [{ type: "session", version: 3, id: "pi-session", cwd: env.home, agent: "pi" }, "pi_agent"],
        [{ agent: "gemini_cli", workspace: env.home }, "gemini"],
      ] as const) {
        await writeFile(session, JSON.stringify(record));
        expect(readSessionMetadata(session)).toEqual({ agent, workspace: env.home });
      }
      // Pi and Oh My Pi share this envelope; it cannot identify the agent.
      await writeFile(session, JSON.stringify({ type: "session", version: 3, id: "session", cwd: env.home }));
      expect(readSessionMetadata(session)).toEqual({ workspace: env.home });
      const jsonSession = path.join(env.home, "metadata.json");
      const metadata = { agent: "claude_code", workspace: env.home };
      const padding = "large message ".repeat(6000);
      await writeFile(jsonSession, JSON.stringify({ ...metadata, messages: [padding] }));
      expect(readSessionMetadata(jsonSession)).toEqual({ agent: "claude", workspace: env.home });
      await writeFile(jsonSession, JSON.stringify({ messages: [padding], ...metadata }));
      expect(readSessionMetadata(jsonSession)).toEqual({});
      await writeFile(session, `${JSON.stringify({ role: "user", content: JSON.stringify(metadata) })}\n${padding}\n${JSON.stringify(metadata)}`);
      expect(readSessionMetadata(session)).toEqual({});
    }, "diary-metadata");
  });

  it("preserves path attribution when related agents share a transcript format", async () => {
    await withProjectDiaries(async ({ env, source }) => {
      const session = path.join(env.home, ".omp", "agent", "sessions", "session.jsonl");
      await mkdir(path.dirname(session), { recursive: true });
      await writeFile(session, [
        JSON.stringify({ type: "session", version: 3, id: "session", cwd: source }),
        JSON.stringify({ role: "user", content: "Fix authentication." }),
      ].join("\n"));
      const result = await diaryJson(session, { raw: true });
      expect(result.success).toBe(true);
      expect(result.data.diary.agent).toBe("omp");
      expect(result.data.diary.workspace).toBe(source);
    });
  });

  it("selects project model policy and sanitizes both paths before provider delivery", async () => {
    await withProjectDiaries(async ({ env, caller, source, selected, session }) => {
      const requests: { model: string; messages: unknown[] }[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch: async (request) => {
          if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
          const body = await request.json() as { model: string; messages: unknown[] };
          requests.push(body);
          return Response.json({
            id: "diary-test", object: "chat.completion", created: 1, model: body.model,
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
              status: "success", accomplishments: ["Completed authentication changes."],
              decisions: [], challenges: [], preferences: [], keyLearnings: [], tags: [],
            }) } }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          });
        },
      });
      try {
        delete process.env.CASS_MEMORY_LLM;
        await writeFile(env.configPath, JSON.stringify({
          provider: "openai", apiKey: "local-test-key", baseUrl: `http://127.0.0.1:${server.port}/v1`,
          embeddingModel: "none", crossAgent: { enabled: false },
          sanitization: { extraPatterns: ["GLOBAL_CANARY"] },
          llmTimeoutMs: 2000, llmTotalTimeoutMs: 5000,
        }));
        for (const raw of [true, false]) {
          for (const workspace of [undefined, path.relative(caller, selected)]) {
            const result = await diaryJson(session, { raw, workspace });
            expect(result.success).toBe(true);
            expect(result.data.diary.workspace).toBe(source);
            const request = requests.at(-1)!;
            expect(request.model).toBe(`${workspace ? "selected" : "source"}-diary-model`);
            const prompt = JSON.stringify(request.messages);
            expect(prompt).toContain(`${raw ? "Raw" : "Exported"} authentication task`);
            for (const marker of privateMarkers.slice(0, workspace ? 4 : 3)) expect(prompt).not.toContain(marker);
            expect(prompt).toContain(source);
            expect(prompt).toContain("codex");
          }
        }
        expect(requests).toHaveLength(4);
      } finally {
        server.stop(true);
      }
    });
  });

  it("accepts explicit workspace selection through the real CLI", async () => {
    await withProjectDiaries(async ({ caller, source, selected, session }) => {
      const cli = path.resolve(import.meta.dir, "../src/cm.ts");
      const result = Bun.spawnSync([process.execPath, cli, "diary", session, "--raw", "--workspace", path.relative(caller, selected), "--json"], {
        cwd: caller, env: process.env, stdout: "pipe", stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout.toString());
      expect(payload.success).toBe(true);
      expect(payload.data.diary.workspace).toBe(source);
      for (const marker of privateMarkers) expect(JSON.stringify(payload.data.diary)).not.toContain(marker);
    });
  });
});

describe("E2E: CLI diary command", () => {
  it("writes diary from raw session and returns JSON with savedTo", async () => {
    const log = createE2ELogger("diary: raw json");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    const originalLLM = process.env.CASS_MEMORY_LLM;
    process.env.CASS_MEMORY_LLM = "none";

    try {
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const sessionPath = path.join(env.home, "session.jsonl");
          const sessionLines = [
            JSON.stringify({ role: "user", content: "Please fix the bug" }),
            JSON.stringify({ role: "assistant", content: "Working on it" }),
          ].join("\n");
          await writeFile(sessionPath, sessionLines, "utf-8");

          const capture = captureConsole();
          try {
            await diaryCommand(sessionPath, { raw: true, json: true, save: true });
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          const payload = JSON.parse(output);
          log.snapshot("json-output", payload);

          expect(payload.success).toBe(true);
          expect(payload.command).toBe("diary");
          expect(payload.data?.diary?.sessionPath).toBe(sessionPath);
          expect(typeof payload.data?.savedTo).toBe("string");
        }, "diary-raw-json");
      });
    } finally {
      if (originalLLM === undefined) {
        delete process.env.CASS_MEMORY_LLM;
      } else {
        process.env.CASS_MEMORY_LLM = originalLLM;
      }
    }
  });

  it("prints save-only message when --save is used without --json", async () => {
    const log = createE2ELogger("diary: save only");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    const originalLLM = process.env.CASS_MEMORY_LLM;
    process.env.CASS_MEMORY_LLM = "none";

    try {
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const sessionPath = path.join(env.home, "session.jsonl");
          const sessionLines = [
            JSON.stringify({ role: "user", content: "Summarize changes" }),
            JSON.stringify({ role: "assistant", content: "Done" }),
          ].join("\n");
          await writeFile(sessionPath, sessionLines, "utf-8");

          const capture = captureConsole();
          try {
            await diaryCommand(sessionPath, { raw: true, save: true });
          } finally {
            capture.restore();
          }

          const allOutput = capture.logs.join("\n");
          log.snapshot("output", { logs: capture.logs, errors: capture.errors });

          expect(allOutput).toContain("Saved diary");
          expect(allOutput).not.toContain("Diary:");
        }, "diary-save-only");
      });
    } finally {
      if (originalLLM === undefined) {
        delete process.env.CASS_MEMORY_LLM;
      } else {
        process.env.CASS_MEMORY_LLM = originalLLM;
      }
    }
  });

  it("reports missing session file", async () => {
    const log = createE2ELogger("diary: missing session");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const missingPath = path.join(env.home, "missing.jsonl");

        const capture = captureConsole();
        try {
          await diaryCommand(missingPath, { raw: true });
        } finally {
          capture.restore();
        }

        const output = [...capture.logs, ...capture.errors].join("\n");
        log.snapshot("error-output", { logs: capture.logs, errors: capture.errors });
        expect(output).toContain("Session file not found");
      }, "diary-missing-session");
    });
  });

  it("reports error for empty session path", async () => {
    const log = createE2ELogger("diary: empty path");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const capture = captureConsole();
        try {
          await diaryCommand("", { raw: true });
        } finally {
          capture.restore();
        }

        const output = [...capture.logs, ...capture.errors].join("\n");
        log.snapshot("error-output", { logs: capture.logs, errors: capture.errors });
        expect(output).toContain("Session file not found");
      }, "diary-empty-path");
    });
  });

  it("reports error when path is a directory not a file", async () => {
    const log = createE2ELogger("diary: path is directory");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        // Use the temp directory itself as path
        const capture = captureConsole();
        try {
          await diaryCommand(env.home, { raw: true });
        } finally {
          capture.restore();
        }

        const output = [...capture.logs, ...capture.errors].join("\n");
        log.snapshot("error-output", { logs: capture.logs, errors: capture.errors });
        expect(output).toContain("Session file not found");
      }, "diary-is-directory");
    });
  });

  it("reports error for missing session file in JSON mode", async () => {
    const log = createE2ELogger("diary: missing session JSON");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const missingPath = path.join(env.home, "missing.jsonl");

        const capture = captureConsole();
        try {
          await diaryCommand(missingPath, { raw: true, json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("json-error", { logs: capture.logs, errors: capture.errors });

        // Should output valid JSON error
        const parsed = JSON.parse(output);
        expect(parsed.success).toBe(false);
        expect(parsed.error.message).toContain("Session file not found");
      }, "diary-missing-json");
    });
  });

  it("outputs human-readable diary with all fields populated", async () => {
    const log = createE2ELogger("diary: human readable full");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    const originalLLM = process.env.CASS_MEMORY_LLM;
    process.env.CASS_MEMORY_LLM = "none";

    try {
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          // Create a rich session that will produce a diary with various fields
          const sessionPath = path.join(env.home, "session.jsonl");
          const sessionLines = [
            JSON.stringify({
              role: "user",
              content: "Please fix the authentication bug in the login module",
            }),
            JSON.stringify({
              role: "assistant",
              content: "I'll analyze the authentication issue and fix it.",
            }),
            JSON.stringify({ role: "user", content: "Thanks! Also add some tests please." }),
            JSON.stringify({
              role: "assistant",
              content:
                "Fixed the bug and added comprehensive tests. The issue was with token expiry validation.",
            }),
          ].join("\n");
          await writeFile(sessionPath, sessionLines, "utf-8");

          const capture = captureConsole();
          try {
            // Use default options (human readable, no save)
            await diaryCommand(sessionPath, { raw: true });
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          log.snapshot("human-output", { logs: capture.logs, errors: capture.errors });

          // Should have diary header
          expect(output).toContain("Diary:");
          // Should show session info
          expect(output).toContain("Session:");
          expect(output).toContain("Agent:");
          expect(output).toContain("Timestamp:");
          expect(output).toContain("Status:");
        }, "diary-human-full");
      });
    } finally {
      if (originalLLM === undefined) {
        delete process.env.CASS_MEMORY_LLM;
      } else {
        process.env.CASS_MEMORY_LLM = originalLLM;
      }
    }
  });

  it("handles different file extensions in raw mode", async () => {
    const log = createE2ELogger("diary: different extensions");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    const originalLLM = process.env.CASS_MEMORY_LLM;
    process.env.CASS_MEMORY_LLM = "none";

    try {
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          // Test with .md extension
          const mdPath = path.join(env.home, "session.md");
          const mdContent = `# Session Log

## User
Fix the bug

## Assistant
Done!`;
          await writeFile(mdPath, mdContent, "utf-8");

          const capture = captureConsole();
          try {
            await diaryCommand(mdPath, { raw: true, json: true });
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          const payload = JSON.parse(output);
          log.snapshot("md-output", payload);

          expect(payload.success).toBe(true);
          expect(payload.data?.diary?.sessionPath).toBe(mdPath);
        }, "diary-md-extension");
      });
    } finally {
      if (originalLLM === undefined) {
        delete process.env.CASS_MEMORY_LLM;
      } else {
        process.env.CASS_MEMORY_LLM = originalLLM;
      }
    }
  });

  it("handles plain text files without formatting", async () => {
    const log = createE2ELogger("diary: plain text");
    log.setRepro("bun test test/cli-diary.e2e.test.ts");

    const originalLLM = process.env.CASS_MEMORY_LLM;
    process.env.CASS_MEMORY_LLM = "none";

    try {
      await log.run(async () => {
        await withTempCassHome(async (env) => {
          // Test with .txt extension (not formatted)
          const txtPath = path.join(env.home, "session.txt");
          const txtContent = `User: Fix the bug
Assistant: Done!`;
          await writeFile(txtPath, txtContent, "utf-8");

          const capture = captureConsole();
          try {
            await diaryCommand(txtPath, { raw: true, json: true });
          } finally {
            capture.restore();
          }

          const output = capture.logs.join("\n");
          const payload = JSON.parse(output);
          log.snapshot("txt-output", payload);

          expect(payload.success).toBe(true);
          expect(payload.data?.diary?.sessionPath).toBe(txtPath);
        }, "diary-txt-extension");
      });
    } finally {
      if (originalLLM === undefined) {
        delete process.env.CASS_MEMORY_LLM;
      } else {
        process.env.CASS_MEMORY_LLM = originalLLM;
      }
    }
  });
});

describe("E2E: diary validateSessionPath", () => {
  it("returns null for empty path", async () => {
    const { validateSessionPath } = await import("../src/commands/diary.js");

    expect(await validateSessionPath("")).toBeNull();
    expect(await validateSessionPath("  ")).toBeNull();
  });

  it("returns null for non-existent path", async () => {
    const { validateSessionPath } = await import("../src/commands/diary.js");

    expect(await validateSessionPath("/nonexistent/path/file.jsonl")).toBeNull();
  });

  it("returns null for directory path", async () => {
    const { validateSessionPath } = await import("../src/commands/diary.js");

    await withTempCassHome(async (env) => {
      expect(await validateSessionPath(env.home)).toBeNull();
    }, "validate-dir");
  });

  it("returns expanded path for valid file", async () => {
    const { validateSessionPath } = await import("../src/commands/diary.js");

    await withTempCassHome(async (env) => {
      const sessionPath = path.join(env.home, "session.jsonl");
      await writeFile(sessionPath, "{}", "utf-8");

      const result = await validateSessionPath(sessionPath);
      expect(result).toBe(sessionPath);
    }, "validate-valid");
  });
});

describe("E2E: diary handleDiaryOutput", () => {
  it("outputs diary with accomplishments", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: output accomplishments");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const diary = {
          id: "diary-test-123",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "success" as const,
          accomplishments: ["Fixed auth bug", "Added tests"],
          decisions: [],
          challenges: [],
          keyLearnings: [],
          preferences: [],
          tags: [],
          relatedSessions: [],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(diary, {}, config, { command: "diary", startedAtMs: Date.now() });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("output", output);

        expect(output).toContain("Accomplishments");
        expect(output).toContain("Fixed auth bug");
        expect(output).toContain("Added tests");
      }, "diary-accomplishments");
    });
  });

  it("outputs diary with decisions", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: output decisions");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const diary = {
          id: "diary-test-456",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "success" as const,
          accomplishments: [],
          decisions: ["Used JWT for auth", "Chose PostgreSQL"],
          challenges: [],
          keyLearnings: [],
          preferences: [],
          tags: [],
          relatedSessions: [],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(diary, {}, config, { command: "diary", startedAtMs: Date.now() });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("output", output);

        expect(output).toContain("Decisions");
        expect(output).toContain("Used JWT for auth");
      }, "diary-decisions");
    });
  });

  it("outputs diary with challenges", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: output challenges");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const diary = {
          id: "diary-test-789",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "mixed" as const,
          accomplishments: [],
          decisions: [],
          challenges: ["Type errors in legacy code", "Flaky tests"],
          keyLearnings: [],
          preferences: [],
          tags: [],
          relatedSessions: [],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(diary, {}, config, { command: "diary", startedAtMs: Date.now() });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("output", output);

        expect(output).toContain("Challenges");
        expect(output).toContain("Type errors in legacy code");
      }, "diary-challenges");
    });
  });

  it("outputs diary with key learnings", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: output keyLearnings");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const diary = {
          id: "diary-test-learn",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "success" as const,
          accomplishments: [],
          decisions: [],
          challenges: [],
          keyLearnings: ["Always check token expiry", "Use parameterized queries"],
          preferences: [],
          tags: [],
          relatedSessions: [],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(diary, {}, config, { command: "diary", startedAtMs: Date.now() });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("output", output);

        expect(output).toContain("Key Learnings");
        expect(output).toContain("Always check token expiry");
      }, "diary-keylearnings");
    });
  });

  it("outputs diary with preferences", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: output preferences");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const diary = {
          id: "diary-test-prefs",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "success" as const,
          accomplishments: [],
          decisions: [],
          challenges: [],
          keyLearnings: [],
          preferences: ["Prefers TypeScript", "Uses functional style"],
          tags: [],
          relatedSessions: [],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(diary, {}, config, { command: "diary", startedAtMs: Date.now() });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("output", output);

        expect(output).toContain("Preferences");
        expect(output).toContain("Prefers TypeScript");
      }, "diary-preferences");
    });
  });

  it("outputs diary with tags", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: output tags");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const diary = {
          id: "diary-test-tags",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "success" as const,
          accomplishments: [],
          decisions: [],
          challenges: [],
          keyLearnings: [],
          preferences: [],
          tags: ["auth", "security", "typescript"],
          relatedSessions: [],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(diary, {}, config, { command: "diary", startedAtMs: Date.now() });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("output", output);

        expect(output).toContain("Tags:");
        expect(output).toContain("auth");
        expect(output).toContain("security");
      }, "diary-tags");
    });
  });

  it("outputs diary with related sessions", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: output related sessions");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        const diary = {
          id: "diary-test-related",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "success" as const,
          accomplishments: [],
          decisions: [],
          challenges: [],
          keyLearnings: [],
          preferences: [],
          tags: [],
          relatedSessions: [
            {
              agent: "cursor",
              sessionPath: "/cursor/session1.jsonl",
              snippet: "Fixed similar auth issue in another project last week",
              relevanceScore: 0.85,
            },
          ],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(diary, {}, config, { command: "diary", startedAtMs: Date.now() });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("output", output);

        expect(output).toContain("Related Sessions:");
        expect(output).toContain("cursor:");
      }, "diary-related");
    });
  });

  it("shows status color based on success/failure/mixed", async () => {
    const { handleDiaryOutput } = await import("../src/commands/diary.js");
    const log = createE2ELogger("diary: status colors");

    await log.run(async () => {
      await withTempCassHome(async (env) => {
        // Test failure status
        const failureDiary = {
          id: "diary-failure",
          sessionPath: "/test/session.jsonl",
          agent: "claude",
          workspace: "/test/workspace",
          timestamp: "2024-01-01T00:00:00Z",
          status: "failure" as const,
          accomplishments: [],
          decisions: [],
          challenges: [],
          keyLearnings: [],
          preferences: [],
          tags: [],
          relatedSessions: [],
          searchAnchors: [],
        };

        const config = {
          diaryDir: env.home,
        } as any;

        const capture = captureConsole();
        try {
          await handleDiaryOutput(failureDiary, {}, config, {
            command: "diary",
            startedAtMs: Date.now(),
          });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        log.snapshot("failure-output", output);

        expect(output).toContain("Status:");
        expect(output).toContain("failure");
      }, "diary-status-failure");
    });
  });
});
