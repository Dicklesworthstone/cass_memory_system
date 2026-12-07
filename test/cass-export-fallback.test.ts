import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CassRunner, cassExpand, cassExport, cassExportRecords, cassExportRecordSnapshot, formatSessionRecordParts, formatSessionRecords, handleSessionExportFailure, isCmSubprocessSession } from "../src/cass.js";
import { tagCmSubprocessPrompt } from "../src/subprocess-tag.js";
import { createTestConfig } from "./helpers/factories.js";

async function writeTempSession(ext: string, content: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cass-fallback-"));
  const file = path.join(dir, `session${ext}`);
  await fs.writeFile(file, content, "utf8");
  return file;
}

function recordExportRunner(stdout: string): CassRunner {
  return {
    execFile: async () => ({ stdout, stderr: "" }),
    spawnSync: () => { throw new Error("Unexpected synchronous cass call"); },
    spawn: () => { throw new Error("Unexpected streaming cass call"); },
  };
}

describe("full-context session record parts", () => {
  it("preserves record indexes while redacting secrets spanning a processing boundary", () => {
    const records = [
      { type: "session_meta", payload: { cwd: "/project" } },
      { role: "user", content: "Safe prefix. BEGIN_PRIVATE\nfirst-half" },
      { role: "assistant", content: "last-half\nEND_PRIVATE Safe suffix." },
      { role: "assistant", content: "Visible later lesson." },
    ];
    const base = createTestConfig();
    const config = createTestConfig({ sanitization: {
      ...base.sanitization, enabled: true, extraPatterns: ["BEGIN_PRIVATE[\\s\\S]*?END_PRIVATE"],
    } });
    const parts = formatSessionRecordParts(records, config);
    expect(parts).toHaveLength(records.length);
    expect(parts[0]).toBe("");
    expect(parts[1]).toBe("[user] Safe prefix. [REDACTED]");
    expect(parts[2]).toBe(" Safe suffix.");
    expect(parts.slice(2).join("")).not.toMatch(/first-half|last-half|END_PRIVATE/);
    expect(parts.join("")).toBe(formatSessionRecords(records, config));
  });

  it("retains all allowed text and empty metadata records with tool rendering enabled", () => {
    const records = [
      { role: "user", content: "Investigate the build 🙂" },
      { type: "session_meta", payload: { cwd: "/project" } },
      { type: "response_item", payload: { type: "function_call", name: "shell", call_id: "build-1", arguments: '{"command":"bun run build"}' } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "build-1", output: "The build passed." } },
      { role: "assistant", content: "The generated schema fixed the build." },
    ];
    const config = createTestConfig();
    const parts = formatSessionRecordParts(records, config, { includeToolEvidence: true });
    expect(parts[1]).toBe("");
    expect(parts.join("")).toBe(formatSessionRecords(records, config, { includeToolEvidence: true }));
    expect(parts.join("")).toContain("bun run build");
    expect(formatSessionRecordParts([], config)).toEqual([]);
  });
});

describe("handleSessionExportFailure", () => {
  it("parses jsonl sessions into readable text", async () => {
    const file = await writeTempSession(
      ".jsonl",
      [
        JSON.stringify({ type: "user", content: "hello" }),
        JSON.stringify({ type: "assistant", content: "hi there" }),
      ].join("\n"),
    );

    const result = await handleSessionExportFailure(file, new Error("export failed"));

    expect(result).toContain("[user] hello");
    expect(result).toContain("[assistant] hi there");
  });

  it("parses json session arrays", async () => {
    const file = await writeTempSession(
      ".json",
      JSON.stringify([
        { role: "user", content: "json content" },
        { role: "assistant", content: "json reply" },
      ]),
    );

    const result = await handleSessionExportFailure(file, new Error("export failed"));

    expect(result).toContain("[user] json content");
    expect(result).toContain("[assistant] json reply");
  });

  it("returns raw markdown for .md sessions", async () => {
    const file = await writeTempSession(".md", "# Session Notes\nDetails here.");

    const result = await handleSessionExportFailure(file, new Error("export failed"));

    expect(result?.startsWith("# Session Notes")).toBeTrue();
  });
});

describe("cassExport fallback integration", () => {
  it.skipIf(process.platform === "win32")("reaps an uncooperative exporter and reads the local transcript", async () => {
    const record = { role: "user", content: "Read the local copy." };
    const file = await writeTempSession(".jsonl", JSON.stringify(record));
    const bin = path.join(path.dirname(file), "hanging-cass");
    await fs.writeFile(bin, "#!/bin/sh\ntrap '' TERM\nprintf '%s\\n' \"$$\" > \"$0.pid\"\nexec sleep 30\n", { mode: 0o700 });
    expect(await cassExportRecords(file, bin, undefined, 1)).toEqual([record]);
    const pid = Number((await fs.readFile(bin + ".pid", "utf8")).trim());
    expect(pid).toBeGreaterThan(1);
    let probeError: unknown;
    try { process.kill(pid, 0); } catch (err) { probeError = err; }
    expect(probeError).toMatchObject({ code: "ESRCH" });
  });

  it("uses the configured deadline for text, record and expanded views", async () => {
    const options: unknown[] = [];
    const runner = { execFile: async (_file, _args, opts) => {
      options.push(opts);
      return { stdout: "[]", stderr: "" };
    } } as CassRunner;
    const config = createTestConfig({ cassExportTimeoutSeconds: 7 });
    await cassExport("session", "text", "cass", config, runner);
    await cassExpand("session", 1, 3, "cass", config, runner);
    await cassExportRecords("session", "cass", runner, config.cassExportTimeoutSeconds);
    expect(options).toHaveLength(3);
    for (const option of options) expect(option).toMatchObject({ timeout: 7000, killSignal: "SIGKILL" });
  });

  it.each(["truncation flag", "metadata truncation flag", "unclosed array", "damaged JSONL", "diagnostic noise", "invalid record"] as const)(
    "recovers the complete local source instead of acknowledging an export with %s",
    async scenario => {
      const records = [
        { role: "user", content: "Inspect the incident and retain every source record." },
        { role: "assistant", content: "MISSING_TAIL: the final investigation identified the repair." },
      ];
      const file = await writeTempSession(".jsonl", records.map(record => JSON.stringify(record)).join("\n"));
      const first = JSON.stringify(records[0]);
      const outputs = {
        "truncation flag": JSON.stringify({ messages: [records[0]], truncated: true }),
        "metadata truncation flag": JSON.stringify({ messages: [records[0]], _meta: { truncated: true } }),
        "unclosed array": `[\n${first}\n`,
        "damaged JSONL": `${first}\n{"role":"assistant","content":"unfinished`,
        "diagnostic noise": `Exporter stopped after its first record.\n[${first}]`,
        "invalid record": JSON.stringify([records[0], null]),
      };
      const runner = recordExportRunner(outputs[scenario]);
      expect(await cassExportRecordSnapshot(file, "cass", runner)).toEqual({ records, malformedLines: 0 });
      // When the original is unavailable, a partial export is not a usable
      // substitute and cannot establish a durable processing boundary.
      const missing = path.join(path.dirname(file), "unavailable.jsonl");
      expect(await cassExportRecordSnapshot(missing, "cass", runner)).toEqual({ records: null, malformedLines: 0 });
    },
  );

  it.each(["truncation flag", "metadata truncation flag", "invalid record"] as const)(
    "rejects an incomplete JSON source with %s after the exporter fails",
    async scenario => {
      const record = { role: "user", content: "This archive is missing its final evidence." };
      const sources = {
        "truncation flag": { messages: [record], truncated: true },
        "metadata truncation flag": { messages: [record], _meta: { truncated: true } },
        "invalid record": { messages: [record, null] },
      };
      const file = await writeTempSession(".json", JSON.stringify(sources[scenario]));
      expect(await cassExportRecordSnapshot(file, "/nonexistent/cass")).toEqual({ records: null, malformedLines: 0 });
    },
  );

  it("accepts complete local array, envelope, single-record and empty exports without a source file", async () => {
    const record = { role: "user", content: "Keep a complete archived export usable." };
    const file = path.join(os.tmpdir(), `missing-export-source-${crypto.randomUUID()}.jsonl`);
    for (const payload of [[record], { messages: [record] }, record]) {
      const runner = recordExportRunner(`\n ${JSON.stringify(payload)}\n`);
      expect(await cassExportRecordSnapshot(file, "cass", runner)).toEqual({ records: [record], malformedLines: 0 });
    }
    const emptyRunner = recordExportRunner("[]");
    expect(await cassExportRecordSnapshot(file, "cass", emptyRunner)).toEqual({ records: [], malformedLines: 0 });
    const runner = recordExportRunner(JSON.stringify({ messages: [], workspace: "/source/project" }));
    expect(await cassExportRecordSnapshot(file, "cass", runner)).toEqual({ records: [], malformedLines: 0,
      metadata: { workspace: "/source/project" } });
  });

  it("preserves source workspace after a large messages array in the complete JSON fallback", async () => {
    const records = [{ role: "user", content: "Verify the archived source. ".repeat(3000) }];
    const file = await writeTempSession(".json", JSON.stringify({ messages: records, workspace: "/source/project" }));
    expect(await cassExportRecordSnapshot(file, "/nonexistent/cass")).toEqual({ records, malformedLines: 0,
      metadata: { workspace: "/source/project" } });
  });

  it("recovers the requested transcript when a local exporter returns another session's messages", async () => {
    const local = { role: "user", content: "The requested session's evidence." };
    const foreign = { role: "user", content: "A different session's evidence." };
    const file = await writeTempSession(".jsonl", JSON.stringify(local));
    for (const field of ["source_path", "session_path", "sessionPath", "path"]) {
      const mismatch = recordExportRunner(JSON.stringify({
        source_path: file, [field]: file + ".other", messages: [foreign],
      }));
      expect(await cassExportRecords(file, "cass", mismatch)).toEqual([local]);
      expect(await cassExportRecords(file + ".unavailable", "cass", mismatch)).toBeNull();
    }
    // Some record types have their own path field. Only the export envelope
    // declares which transcript cass read.
    const tool = { type: "tool", path: "src/index.ts", content: "Inspected source." };
    expect(await cassExportRecords(file, "cass", recordExportRunner(JSON.stringify(tool)))).toEqual([tool]);
  });

  it.skipIf(process.platform === "win32")("recognizes a symlink to the requested local session", async () => {
    const file = await writeTempSession(".jsonl", '{"role":"user","content":"raw file"}');
    const alias = file + ".alias";
    await fs.symlink(file, alias);
    const message = { role: "user", content: "Canonical export with retained metadata." };
    const runner = recordExportRunner(JSON.stringify({ source_path: file, messages: [message] }));
    expect(await cassExportRecords(alias, "cass", runner)).toEqual([message]);
  });

  it("counts parseable non-record JSONL lines as incomplete evidence", async () => {
    const record = { role: "assistant", content: "Keep this recovered record." };
    const invalidLines = ["null", "false", '"truncated record"', "2", "[]"];
    const file = await writeTempSession(".jsonl", [JSON.stringify(record), ...invalidLines].join("\n"));
    const runner = recordExportRunner("not an export");
    expect(await cassExportRecordSnapshot(file, "cass", runner)).toEqual({
      records: [record], malformedLines: invalidLines.length,
    });
    await fs.writeFile(file, invalidLines.join("\n"));
    expect(await cassExportRecordSnapshot(file, "cass", runner)).toEqual({
      records: null, malformedLines: invalidLines.length,
    });
  });

  it.skipIf(process.platform === "win32")("rejects a FIFO without waiting for a writer", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cass-export-pipe-"));
    const file = path.join(dir, "session.jsonl");
    execFileSync("mkfifo", [file]);
    expect(await cassExportRecords(file, "/nonexistent/cass")).toBeNull();
    expect(await handleSessionExportFailure(file, new Error("unavailable"))).toBeNull();
  });

  it("retains good JSONL records for best-effort consumers and reports malformed lines from the same read", async () => {
    const first = { role: "user", content: "Inspect the incident." };
    const last = { role: "assistant", content: "Reviewed the event log." };
    const file = await writeTempSession(".jsonl", [JSON.stringify(first), "", '{"content":', "broken", JSON.stringify(last)].join("\r\n"));
    expect(await cassExportRecordSnapshot(file, "/nonexistent/cass")).toEqual({ records: [first, last], malformedLines: 2 });
    expect(await cassExportRecords(file, "/nonexistent/cass")).toEqual([first, last]);
  });

  it("distinguishes an unreadable JSONL transcript from a genuinely empty one", async () => {
    const file = await writeTempSession(".jsonl", '{"incomplete":');
    expect(await cassExportRecords(file, "/nonexistent/cass")).toBeNull();
    await fs.writeFile(file, "\n ");
    expect(await cassExportRecords(file, "/nonexistent/cass")).toEqual([]);
  });

  it("falls back to direct parsing when cass binary is missing", async () => {
    const file = await writeTempSession(
      ".jsonl",
      JSON.stringify({ type: "user", content: "fallback check" }),
    );

    const result = await cassExport(file, "text", "/nonexistent/cass");

    expect(result).toContain("fallback check");
  });
});

describe("session tool evidence", () => {
  const config = createTestConfig();
  const evidence = { includeToolEvidence: true };

  it("recognizes a tagged conversation on resume while accepting ordinary session records", () => {
    const finalTurn = { role: "assistant", content: "The checks passed." };
    const sessionPath = "/example/ordinary-session.jsonl";
    expect(isCmSubprocessSession([finalTurn], sessionPath)).toBeFalse();
    const prompt = { role: "user", content: tagCmSubprocessPrompt("Build the session diary.") };
    expect(isCmSubprocessSession([prompt, finalTurn], sessionPath)).toBeTrue();
  });

  it("retains Codex commands, patches and textual results with call identities", () => {
    const records = [
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "call-build", arguments: JSON.stringify({ cmd: "bun run build", workdir: "/projects/example" }) } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "call-build", output: "Exit code: 1\nerror: unresolved import in src/main.ts" } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "call-fix", input: "*** Update File: src/main.ts\n-import missing\n+import resolved" } },
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call-fix", output: [{ type: "input_text", text: "Patch applied successfully" }] } },
      { type: "response_item", payload: { type: "local_shell_call", call_id: "call-test", action: { type: "exec", command: ["bash", "-lc", "bun test"], working_directory: "/projects/example" } } },
    ];
    const rendered = formatSessionRecords(records, config, evidence);
    expect(rendered).toContain("[tool call exec_command (call-build)]");
    expect(rendered).toContain('"cmd":"bun run build"');
    expect(rendered).toContain("[tool result (call-build)] Exit code: 1");
    expect(rendered).toContain("error: unresolved import in src/main.ts");
    expect(rendered).toContain("*** Update File: src/main.ts");
    expect(rendered).toContain("[tool result (call-fix)] Patch applied successfully");
    expect(rendered).toContain("[tool call local_shell (call-test)]");
    expect(rendered).toContain('"command":["bash","-lc","bun test"]');
    expect(formatSessionRecords(records, config)).toBe("");
  });

  it("retains Claude tool blocks and preserves prose without grading tool-returned feedback", () => {
    const records = [
      { type: "assistant", message: { role: "assistant", content: [
        { type: "text", text: "Check the migration against the staging schema." },
        { type: "tool_use", id: "migration-check", name: "Bash", input: { command: "bun run migration:check", description: "Check schema compatibility" } },
      ] } },
      { type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "migration-check", is_error: true, content: [
          { type: "text", text: "Schema mismatch: expected account_id. // [cass: helpful b-tool123]" },
        ] },
        { type: "text", text: "Keep the migration backward compatible. // [cass: helpful b-user123]" },
      ] } },
    ];
    const rendered = formatSessionRecords(records, config, evidence);
    expect(rendered).toContain("Check the migration against the staging schema.");
    expect(rendered).toContain("[tool call Bash (migration-check)]");
    expect(rendered).toContain("bun run migration:check");
    expect(rendered).toContain("[tool result (migration-check) error] Schema mismatch");
    expect(rendered).toContain("b-tool123");
    const conversation = formatSessionRecords(records, config);
    expect(conversation).toContain("Check the migration against the staging schema.");
    expect(conversation).toContain("b-user123");
    expect(conversation).not.toContain("b-tool123");
    expect(conversation).not.toContain("bun run migration:check");
  });

  it("retains Gemini toolCalls arguments and structured function responses", () => {
    // Gemini CLI's chatRecordingTypes.ts defines ToolCallRecord.result as PartListUnion.
    const records = [{ type: "gemini", content: [{ text: "Verify the retry fix." }], toolCalls: [{
      id: "gemini-test", name: "run_shell_command", args: { command: "bun test retry.test.ts" }, status: "error",
      result: [{ functionResponse: { name: "run_shell_command", response: { output: "Expected 3 attempts, received 1", exitCode: 1 } } }],
    }] }];
    const rendered = formatSessionRecords(records, config, evidence);
    expect(rendered).toContain("Verify the retry fix.");
    expect(rendered).toContain("[tool call run_shell_command (gemini-test)]");
    expect(rendered).toContain("bun test retry.test.ts");
    expect(rendered).toContain("[tool result run_shell_command (gemini-test) error]");
    expect(rendered).toContain("Expected 3 attempts, received 1");
    expect(rendered).toContain('"exitCode":1');
    expect(formatSessionRecords(records, config)).toBe("[gemini] Verify the retry fix.");
  });

  it("omits reasoning, media, environment payloads and record metadata from tool evidence", () => {
    const sensitiveValues = Array.from({ length: 4 }, () => crypto.randomUUID());
    const records = [
      { type: "session_meta", payload: { secret: sensitiveValues[0] } },
      { type: "response_item", payload: { type: "reasoning", content: [{ type: "reasoning_text", text: "private-reasoning-value" }] } },
      { type: "assistant", message: { content: [
        { type: "thinking", text: "private-thinking-value" },
        { type: "image", source: { type: "base64", data: "private-image-value" } },
        { type: "tool_use", name: "Bash", input: { command: "bun test", env: { TOKEN: sensitiveValues[1] } } },
      ] }, metadata: "private-record-value" },
      { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "bun run build", env: { TOKEN: sensitiveValues[2] } }) } },
      { type: "response_item", payload: { type: "function_call_output", output: [
        { type: "input_text", text: "Tests passed" },
        { type: "input_image", image_url: "private-output-image-value" },
        { type: "input_text", text: JSON.stringify({ output: "Build passed", env: { TOKEN: sensitiveValues[3] } }) },
      ] } },
      { type: "gemini", thoughts: [{ text: "private-gemini-thought-value" }], content: [
        { text: "private-part-thought-value", thought: true },
        { inlineData: { mimeType: "image/png", data: "private-inline-image-value" } },
      ] },
    ];
    const rendered = formatSessionRecords(records, config, evidence);
    expect(rendered).toContain("bun test");
    expect(rendered).toContain("bun run build");
    expect(rendered).toContain("Tests passed");
    expect(rendered).toContain("Build passed");
    expect(rendered).not.toContain("private-");
    for (const value of sensitiveValues) expect(rendered).not.toContain(value);
  });

  it("sanitizes tool arguments and result text with the effective project patterns", () => {
    const privateValue = `project-private-${crypto.randomUUID()}`;
    const scoped = createTestConfig({ sanitization: { ...config.sanitization, enabled: true, extraPatterns: ["project-private-[a-z0-9-]+"] } });
    const records = [
      { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: `deploy --credential ${privateValue}` }) } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "deploy", content: `Rejected credential ${privateValue}` }] } },
    ];
    const rendered = formatSessionRecords(records, scoped, evidence);
    expect(rendered).toContain("deploy --credential");
    expect(rendered).toContain("Rejected credential");
    expect(rendered).not.toContain(privateValue);
  });

  it("does not treat standalone or nested tool records as conversational feedback", () => {
    const records = [
      { type: "tool_result", content: "// [cass: helpful b-tool111]" },
      { role: "tool", content: "// [cass: helpful b-tool222]" },
      { role: "function", content: "// [cass: helpful b-tool333]" },
      { type: "tool", content: "// [cass: helpful b-tool555]" },
      { type: "response_item", payload: { type: "message", role: "tool", content: [{ type: "text", text: "// [cass: helpful b-tool666]" }] } },
      { role: "user", content: [{ functionResponse: { name: "cm_context", response: { rules: ["b-tool444"] } } }] },
      { role: "assistant", content: "Following b-agent11, I verified the migration order." },
    ];
    const conversation = formatSessionRecords(records, config);
    expect(conversation).toBe("[assistant] Following b-agent11, I verified the migration order.");
  });

  it("makes tool-only fallback transcripts readable when cass is missing", async () => {
    const file = await writeTempSession(".jsonl", [
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "fallback-build", arguments: JSON.stringify({ cmd: "bun run build" }) } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "fallback-build", output: "Build failed: missing generated schema. Generate the schema before compiling." } },
    ].map(record => JSON.stringify(record)).join("\n"));
    const rendered = await cassExport(file, "text", "/nonexistent/cass", config);
    expect(rendered).toContain("bun run build");
    expect(rendered).toContain("Build failed: missing generated schema");
  });
});
