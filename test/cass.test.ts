import { describe, expect, it } from "bun:test";
import { rename, symlink } from "node:fs/promises";
import path from "node:path";
import {
  CASS_EXIT_CODES,
  type CassRunner,
  cassAvailable,
  cassExpand,
  cassExport,
  cassExportRecordSnapshot,
  cassSessionKey,
  cassSessionReference,
  cassNeedsIndex,
  cassTimeline,
  findUnprocessedSessions,
  handleCassUnavailable,
  safeCassSearch,
  safeCassSearchWithDegraded,
} from "../src/cass.js";
import { createTestConfig } from "./helpers/factories.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { withTempGitRepo } from "./helpers/git.js";
import { writeFileInDir } from "./helpers/temp.js";

function createCassRunnerStub(opts: {
  versionOk?: boolean;
  versionErrorCode?: string;
  healthStatus?: number;
  execStdout?: Partial<Record<string, string>>;
  execError?: Partial<Record<string, { code: any; message?: string }>>;
  searchFallbackStdout?: string;
  searchFallbackStatus?: number;
  onExecFile?: (
    file: string,
    args: string[],
    options?: { maxBuffer?: number; timeout?: number },
  ) => void;
  onSpawnSync?: (file: string, args: string[]) => void;
}): CassRunner {
  return {
    execFile: async (file, args, options) => {
      opts.onExecFile?.(file, args, options);
      const cmd = args[0] ?? "";
      const err = opts.execError?.[cmd];
      if (err) {
        const e: any = new Error(err.message || `cass ${cmd} failed`);
        e.code = err.code;
        throw e;
      }

      const stdout = opts.execStdout?.[cmd];
      if (stdout === undefined) {
        throw new Error(`Unexpected cass execFile command: ${cmd}`);
      }
      return { stdout, stderr: "" };
    },
    spawnSync: (file, args) => {
      opts.onSpawnSync?.(file, args);
      const cmd = args[0];
      if (cmd === "--version") {
        if (opts.versionOk === false) {
          return {
            status: null,
            stdout: "",
            stderr: "",
            error: { code: opts.versionErrorCode || "ENOENT" },
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      }
      if (cmd === "health") {
        return { status: opts.healthStatus ?? 0, stdout: "", stderr: "" };
      }
      if (cmd === "search") {
        return {
          status: opts.searchFallbackStatus ?? 0,
          stdout: opts.searchFallbackStdout ?? "",
          stderr: "",
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
    spawn: (() => {
      throw new Error("spawn not implemented in cass runner stub");
    }) as any,
  };
}

describe("cass.ts core functions (runner stubbed)", () => {
  it("cassAvailable returns true when version succeeds", () => {
    const runner = createCassRunnerStub({});
    expect(cassAvailable("cass", {}, runner)).toBe(true);
  });

  it("cassAvailable expands tilde paths", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const runner = createCassRunnerStub({
      onSpawnSync: (file, args) => calls.push({ file, args }),
    });

    const originalHome = process.env.HOME;
    process.env.HOME = "/test/home";
    try {
      expect(cassAvailable("~/bin/cass", {}, runner)).toBe(true);
      expect(calls[0]?.file).toBe("/test/home/bin/cass");
      expect(calls[0]?.args[0]).toBe("--version");
    } finally {
      process.env.HOME = originalHome;
    }
  });

  it("handleCassUnavailable falls back when cass missing", async () => {
    const runner = createCassRunnerStub({ versionOk: false, versionErrorCode: "ENOENT" });
    const result = await handleCassUnavailable(
      { cassPath: "/no/cass", searchCommonPaths: false },
      runner,
    );
    expect(result.fallbackMode).toBe("playbook-only");
    expect(result.canContinue).toBe(true);
  });

  it("cassNeedsIndex returns true on non-zero health code", () => {
    const runner = createCassRunnerStub({ healthStatus: CASS_EXIT_CODES.INDEX_MISSING });
    expect(cassNeedsIndex("cass", runner)).toBe(true);
  });

  it("safeCassSearch parses hits", async () => {
    const hitsData = [
      {
        source_path: "test.ts",
        line_number: 10,
        snippet: "test code",
        agent: "claude",
        score: 0.9,
      },
    ];

    const runner = createCassRunnerStub({
      execStdout: { search: JSON.stringify(hitsData) },
    });
    const config = createTestConfig();

    const hits = await safeCassSearch("query", { limit: 1, force: true }, "cass", config, runner);

    expect(hits).toHaveLength(1);
    expect(hits[0].source_path).toBe("test.ts");
  });

  it("safeCassSearch parses hits when cass prints logs before JSON", async () => {
    const hitsData = [
      {
        source_path: "test.ts",
        line_number: 10,
        snippet: "test code",
        agent: "claude",
        score: 0.9,
      },
    ];

    const output = `[WARN] cass warning: something happened\n${JSON.stringify(hitsData)}`;
    const runner = createCassRunnerStub({ execStdout: { search: output } });
    const config = createTestConfig();

    const hits = await safeCassSearch("query", { limit: 1, force: true }, "cass", config, runner);

    expect(hits).toHaveLength(1);
    expect(hits[0].source_path).toBe("test.ts");
  });

  for (const mode of ["normal", "missing", "failed", "recovered"] as const) {
    it(`ranks all available hosts and redacts transcript titles and snippets with local search ${mode}`, async () => {
      const config = createTestConfig();
      config.remoteCass = { enabled: true, hosts: [{ host: "first" }, { host: "best" }, { host: "offline" }] };
      config.sanitization.extraPatterns = ["private-ticket"];
      const output = (name: string, score: number) => JSON.stringify([{
        source_path: name, line_number: 1, agent: "codex", score,
        title: "Discuss private-ticket", snippet: "Reviewed private-ticket",
      }]);
      const runner = createCassRunnerStub({
        versionOk: mode !== "missing",
        execStdout: { search: output("local", 1) },
        execError: mode === "failed" || mode === "recovered"
          ? { search: { code: CASS_EXIT_CODES.INDEX_MISSING } } : undefined,
        searchFallbackStdout: output("local", 1),
      });
      const localExec = runner.execFile;
      runner.execFile = async (file, args, opts) => {
        if (file !== "ssh") return localExec(file, args, opts);
        const host = args.at(-2)!;
        if (host === "offline") throw new Error("connection refused");
        return { stdout: output(host, host === "best" ? 2 : 1), stderr: "" };
      };
      const result = await safeCassSearchWithDegraded("ticket", { limit: 1, force: mode === "recovered" },
        "cass", config, runner);
      const hasLocal = mode === "normal" || mode === "recovered";
      expect(result.hits.map(h => h.source_path)).toEqual(hasLocal ? ["best", "local", "first"] : ["best", "first"]);
      expect(result.hits[0].origin).toEqual({ kind: "remote", host: "best", sshTarget: "best" });
      expect(result.remoteDegraded?.map(r => r.host)).toEqual(["offline"]);
      expect(result.degraded?.reason).toBe(mode === "normal" ? undefined :
        mode === "missing" ? "NOT_FOUND" : "INDEX_MISSING");
      for (const hit of result.hits) {
        expect(hit.title).toBe("Discuss [REDACTED]");
        expect(hit.snippet).toBe("Reviewed [REDACTED]");
      }
    });
  }

  it("keeps remote identity distinct from display labels and local transcript paths", async () => {
    const config = createTestConfig({ remoteCass: { enabled: true,
      hosts: [{ host: "peer-a", label: "work" }, { host: "peer-b", label: "work" }] } });
    const hit = { source_path: "/same/session.jsonl", line_number: 1, agent: "codex", snippet: "Fixed parser", score: 1 };
    const runner = createCassRunnerStub({ execStdout: { search: JSON.stringify([hit]) } });
    const local = runner.execFile;
    runner.execFile = (file, args, options) => file === "ssh"
      ? Promise.resolve({ stdout: JSON.stringify([hit]), stderr: "" })
      : local(file, args, options);
    const { hits } = await safeCassSearchWithDegraded("parser", {}, "cass", config, runner);
    expect(hits).toHaveLength(3);
    expect(new Set(hits.map(cassSessionKey)).size).toBe(3);
    expect(hits.map(cassSessionReference)).toEqual([
      hit.source_path,
      formatRemoteSessionReference("peer-a", hit.source_path),
      formatRemoteSessionReference("peer-b", hit.source_path),
    ]);
    expect(() => cassSessionReference({ ...hits[1], origin: { kind: "remote", host: "work" } })).toThrow("SSH target");
  });

  it("exports and expands only the configured remote target with bounded sanitized output", async () => {
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "peer-a", label: "Display Only" }] },
      cassExportTimeoutSeconds: 7 });
    config.sanitization.extraPatterns = ["REMOTE_SECRET"];
    const reference = formatRemoteSessionReference("peer-a", "/srv/a b's $(echo leak).jsonl");
    const calls: Array<{ file: string; args: string[]; options: any }> = [];
    const runner = createCassRunnerStub({});
    runner.execFile = async (file, args, options) => {
      calls.push({ file, args, options });
      return { stdout: "User: REMOTE_SECRET\nAssistant: Fixed parser", stderr: "" };
    };
    expect(await cassExport(reference, "text", "/local/cass", config, runner)).toBe("User: [REDACTED]\nAssistant: Fixed parser");
    expect(calls[0].file).toBe("ssh");
    expect(calls[0].args).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "peer-a",
      "'cass' 'export' '--format' 'text' '--' '/srv/a b'\"'\"'s $(echo leak).jsonl'"]);
    expect(calls[0].options).toMatchObject({ timeout: 7000, killSignal: "SIGKILL", maxBuffer: 50 * 1024 * 1024 });
    expect(await cassExpand(reference, 12, 2, "/local/cass", config, runner)).not.toContain("REMOTE_SECRET");
    expect(calls[1].args.at(-1)).toStartWith("'cass' 'expand' '-n' '12' '-C' '2' '--robot' '--'");
  });

  it("exports complete remote record snapshots with bounded transport and unsanitized source metadata", async () => {
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "peer-a", label: "Display Only" }] } });
    config.sanitization.extraPatterns = ["REMOTE_SECRET"];
    const sourcePath = "/srv/a b's $(echo leak).jsonl";
    const reference = formatRemoteSessionReference("peer-a", sourcePath);
    const records = [
      { type: "session_meta", payload: { cwd: "/remote/project" } },
      { role: "user", content: "REMOTE_SECRET investigate the parser" },
    ];
    const calls: Array<{ file: string; args: string[]; options: any }> = [];
    const runner = createCassRunnerStub({});
    runner.execFile = async (file, args, options) => {
      calls.push({ file, args, options });
      return { stdout: JSON.stringify(records), stderr: "" };
    };
    expect(await cassExportRecordSnapshot(`  ${reference}  `, "/local/cass", runner, 7, config)).toEqual({
      records, malformedLines: 0, metadata: { agent: "codex", workspace: "/remote/project" },
    });
    expect(calls[0].file).toBe("ssh");
    expect(calls[0].args).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "peer-a",
      "'cass' 'export' '--format' 'json' '--' '/srv/a b'\"'\"'s $(echo leak).jsonl'"]);
    expect(calls[0].options).toMatchObject({ timeout: 7000, killSignal: "SIGKILL", maxBuffer: 50 * 1024 * 1024 });
  });

  it("preserves remote export envelope metadata without adding synthetic records", async () => {
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "peer-a" }] } });
    const records = [{ role: "user", content: "Inspect the complete source envelope." }];
    const runner = createCassRunnerStub({});
    runner.execFile = async () => ({ stdout: JSON.stringify({
      source_path: "/archive/session.jsonl", agent: "claude_code", workspace: "/source/project", messages: records,
    }), stderr: "" });
    expect(await cassExportRecordSnapshot(formatRemoteSessionReference("peer-a", "/archive/session.jsonl"), "cass", runner, 3, config)).toEqual({
      records, malformedLines: 0, metadata: { agent: "claude", workspace: "/source/project" },
    });
  });

  it("rejects incomplete or conflicting remote snapshots without local fallback or implicit authorization", async () => {
    await withTempGitRepo(async dir => {
      const local = await writeFileInDir(dir, "session.jsonl", JSON.stringify({ role: "user", content: "UNRELATED LOCAL EVIDENCE" }));
      const reference = formatRemoteSessionReference("peer-a", local);
      const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "peer-a", label: "friendly" }] } });
      const records = [{ role: "user", content: "Remote evidence", cwd: "/remote/project", agent: "codex" }];
      let output = "";
      let calls = 0;
      const runner = createCassRunnerStub({});
      runner.execFile = async file => { expect(file).toBe("ssh"); calls++; return { stdout: output, stderr: "" }; };
      for (const invalid of [
        '{"messages":[', 'diagnostic noise\n[]', "null", "17", "[null]", "[[]]",
        JSON.stringify({ messages: records, source_path: "/another/session.jsonl" }),
        JSON.stringify({ messages: records, workspace: "/other/project" }),
        JSON.stringify({ messages: records, agent: "claude" }),
        JSON.stringify({ messages: records, truncated: true }),
        JSON.stringify({ messages: records, _meta: { truncated: true } }),
      ]) {
        output = invalid;
        expect(await cassExportRecordSnapshot(reference, "cass", runner, 3, config)).toEqual({ records: null, malformedLines: 0 });
      }
      const before = calls;
      expect(await cassExportRecordSnapshot(reference, "cass", runner)).toEqual({ records: null, malformedLines: 0 });
      for (const forbidden of ["friendly", "other-peer"]) {
        expect(await cassExportRecordSnapshot(formatRemoteSessionReference(forbidden, local), "cass", runner, 3, config))
          .toEqual({ records: null, malformedLines: 0 });
      }
      config.remoteCass.enabled = false;
      expect(await cassExportRecordSnapshot(reference, "cass", runner, 3, config)).toEqual({ records: null, malformedLines: 0 });
      await expect(cassExportRecordSnapshot("  cass-remote://peer-a/%ZZ  ", "cass", runner, 3, config)).rejects.toThrow("encoding");
      expect(calls).toBe(before);
    });
  });

  it("never falls back to local files when a remote target is unavailable or unauthorized", async () => {
    await withTempGitRepo(async (dir) => {
      const localPath = await writeFileInDir(dir, "session.jsonl", JSON.stringify({ role: "user", content: "UNRELATED LOCAL EVIDENCE" }));
      let calls = 0;
      const runner = createCassRunnerStub({});
      runner.execFile = async () => { calls++; throw new Error("connection refused"); };
      const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "peer-a", label: "friendly" }] } });
      const reference = formatRemoteSessionReference("peer-a", localPath);
      expect(await cassExport(reference, "text", "cass", config, runner)).toBeNull();
      expect(calls).toBe(1);
      for (const forbidden of [formatRemoteSessionReference("friendly", localPath), formatRemoteSessionReference("other-peer", localPath)]) {
        expect(await cassExport(forbidden, "text", "cass", config, runner)).toBeNull();
      }
      config.remoteCass.enabled = false;
      expect(await cassExport(reference, "text", "cass", config, runner)).toBeNull();
      expect(calls).toBe(1);
      expect(await cassExportRecordSnapshot(reference, "cass", runner)).toEqual({ records: null, malformedLines: 0 });
      expect(calls).toBe(1);
      await expect(cassExport("cass-remote://peer-a/%ZZ", "text", "cass", config, runner)).rejects.toThrow("encoding");
      expect(calls).toBe(1);
    });
  });

  it("safeCassSearch parses NDJSON (one JSON object per line)", async () => {
    const hit1 = { source_path: "a.ts", line_number: 1, snippet: "a", agent: "stub", score: 0.9 };
    const hit2 = { source_path: "b.ts", line_number: 2, snippet: "b", agent: "stub", score: 0.8 };

    const output = `${JSON.stringify(hit1)}\n${JSON.stringify(hit2)}`;
    const runner = createCassRunnerStub({ execStdout: { search: output } });
    const config = createTestConfig();

    const hits = await safeCassSearch("query", { limit: 10, force: true }, "cass", config, runner);

    expect(hits).toHaveLength(2);
    expect(hits[0].source_path).toBe("a.ts");
    expect(hits[1].source_path).toBe("b.ts");
  });

  it("combines caller, indexed and recorded project redactions only for local history", async () => {
    await withTempGitRepo(async indexed => withTempGitRepo(async recorded => {
      await writeFileInDir(indexed, ".cass/config.yaml", "sanitization:\n  extra_patterns: [index-private]\n");
      await writeFileInDir(recorded, ".cass/config.json", JSON.stringify({
        sanitization: { enabled: false, extraPatterns: ["source-private", "source-private"] },
      }));
      const transcript = await writeFileInDir(recorded, "session.jsonl", JSON.stringify({ cwd: path.join(recorded, "old-subdir") }));
      const body = "caller-private index-private source-private";
      const row = { source_path: transcript, workspace: indexed, agent: "codex", line_number: 1, title: body, snippet: body };
      const config = createTestConfig();
      config.sanitization.extraPatterns = ["caller-private"];
      config.remoteCass = { enabled: true, hosts: [{ host: "other-host" }] };
      const runner = createCassRunnerStub({ execStdout: { search: JSON.stringify([row]) } });
      const localExec = runner.execFile;
      runner.execFile = async (file, args, opts) => file === "ssh"
        ? { stdout: JSON.stringify([row]), stderr: "" } : localExec(file, args, opts);

      const search = () => safeCassSearchWithDegraded("private", {}, "cass", config, runner);
      const first = await search();
      expect(first.degraded).toBeUndefined();
      expect(first.hits.map(h => [h.origin?.kind, h.title, h.snippet])).toEqual([
        ["local", "[REDACTED] [REDACTED] [REDACTED]", "[REDACTED] [REDACTED] [REDACTED]"],
        ["remote", "[REDACTED] index-private source-private", "[REDACTED] index-private source-private"],
      ]);

      const expectWithheld = async () => {
        const partial = await search();
        expect(partial.hits.map(h => h.origin?.kind)).toEqual(["remote"]);
        expect(partial.degraded?.message).toContain("Withheld 1");
        expect(partial.degraded?.available).toBe(true);
      };
      for (const invalid of ["{", "null", '{"sanitization":{"extraPatterns":[5]}}',
        '{"sanitization":{"extraPatterns":["["]}}']) {
        await writeFileInDir(recorded, ".cass/config.json", invalid);
        await expectWithheld();
      }
      if (process.platform !== "win32") {
        await rename(path.join(recorded, ".cass"), path.join(recorded, "moved-config"));
        await symlink(path.join(recorded, "missing-config-dir"), path.join(recorded, ".cass"));
        await expectWithheld();
      }
    }));
  });

  it("safeCassSearch parses JSON when prefixed by inline log text", async () => {
    const hitsData = [
      {
        source_path: "inline.ts",
        line_number: 3,
        snippet: "inline",
        agent: "stub",
        score: 0.7,
      },
    ];

    const output = `[INFO] cass search completed: ${JSON.stringify(hitsData)}`;
    const runner = createCassRunnerStub({ execStdout: { search: output } });
    const config = createTestConfig();

    const hits = await safeCassSearch("query", { limit: 1, force: true }, "cass", config, runner);

    expect(hits).toHaveLength(1);
    expect(hits[0].source_path).toBe("inline.ts");
  });

  it("safeCassSearchWithDegraded classifies INDEX_MISSING (no auto-repair)", async () => {
    const runner = createCassRunnerStub({
      execError: { search: { code: CASS_EXIT_CODES.INDEX_MISSING } },
    });
    const config = createTestConfig();

    const result = await safeCassSearchWithDegraded("query", { limit: 1 }, "cass", config, runner);

    expect(result.hits).toEqual([]);
    expect(result.degraded?.reason).toBe("INDEX_MISSING");
    expect(result.degraded?.available).toBe(false);
  });

  it("cassExport returns content", async () => {
    const runner = createCassRunnerStub({ execStdout: { export: "exported content\n" } });
    const config = createTestConfig();

    const content = await cassExport("session.jsonl", "text", "cass", config, runner);
    expect(content?.trim()).toBe("exported content");
  });

  it("cassExpand returns context", async () => {
    const runner = createCassRunnerStub({ execStdout: { expand: "expanded context\n" } });
    const config = createTestConfig();

    const content = await cassExpand("session.jsonl", 10, 2, "cass", config, runner);
    expect(content?.trim()).toBe("expanded context");
  });

  it("cassTimeline returns groups parsed from JSON", async () => {
    const output = JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: [
            {
              path: "s1.jsonl",
              agent: "claude",
              messageCount: 10,
              startTime: "10:00",
              endTime: "11:00",
            },
          ],
        },
      ],
    });

    const runner = createCassRunnerStub({ execStdout: { timeline: output } });
    const result = await cassTimeline(7, "cass", runner);

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].date).toBe("2025-01-01");
  });

  it("cassTimeline allows large JSON output and bounds execution time", async () => {
    let capturedOptions: { maxBuffer?: number; timeout?: number } | undefined;
    const runner = createCassRunnerStub({
      execStdout: { timeline: JSON.stringify({ groups: [] }) },
      onExecFile: (_file, args, options) => {
        if (args[0] === "timeline") capturedOptions = options;
      },
    });

    await cassTimeline(365, "cass", runner);

    expect(capturedOptions).toEqual({
      maxBuffer: 50 * 1024 * 1024,
      timeout: 120 * 1000,
    });
  });

  it("cassTimeline honors a configured timeout budget (#78)", async () => {
    let capturedOptions: { maxBuffer?: number; timeout?: number } | undefined;
    const runner = createCassRunnerStub({
      execStdout: { timeline: JSON.stringify({ groups: [] }) },
      onExecFile: (_file, args, options) => {
        if (args[0] === "timeline") capturedOptions = options;
      },
    });

    await cassTimeline(7, "cass", runner, { timeoutSeconds: 300 });
    expect(capturedOptions?.timeout).toBe(300 * 1000);

    // A nonsensical budget falls back to the default rather than disabling the timeout.
    await cassTimeline(7, "cass", runner, { timeoutSeconds: 0 });
    expect(capturedOptions?.timeout).toBe(120 * 1000);
  });

  it("cassTimeline reports the failure on the result (#78)", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      const runner = createCassRunnerStub({
        execError: { timeline: { code: "ETIMEDOUT", message: "timeline timed out" } },
      });
      const result = await cassTimeline(7, "cass", runner);
      expect(result.groups).toEqual([]);
      expect(result.error).toContain("timeline timed out");
    } finally {
      console.error = originalError;
    }
  });

  it("cassTimeline surfaces execution failures on stderr", async () => {
    const originalError = console.error;
    const errors: string[] = [];
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };

    try {
      const runner = createCassRunnerStub({
        execError: {
          timeline: {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            message: "stdout maxBuffer length exceeded",
          },
        },
      });

      const result = await cassTimeline(365, "cass", runner);

      expect(result.groups).toEqual([]);
      expect(result.error).toContain("stdout maxBuffer length exceeded");
      expect(errors.join("\n")).toContain("Timeline query failed");
      expect(errors.join("\n")).toContain("stdout maxBuffer length exceeded");
    } finally {
      console.error = originalError;
    }
  });

  it("cassTimeline tolerates leading logs before JSON", async () => {
    const output = `[INFO] cass timeline starting...\n${JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: [
            {
              path: "s1.jsonl",
              agent: "claude",
              messageCount: 10,
              startTime: "10:00",
              endTime: "11:00",
            },
          ],
        },
      ],
    })}`;

    const runner = createCassRunnerStub({ execStdout: { timeline: output } });
    const result = await cassTimeline(7, "cass", runner);

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].date).toBe("2025-01-01");
  });

  it("findUnprocessedSessions respects processed set", async () => {
    const output = JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: [
            {
              path: "s1.jsonl",
              agent: "claude",
              messageCount: 10,
              startTime: "10:00",
              endTime: "11:00",
            },
            {
              path: "s2.jsonl",
              agent: "claude",
              messageCount: 5,
              startTime: "12:00",
              endTime: "13:00",
            },
          ],
        },
      ],
    });

    const runner = createCassRunnerStub({ execStdout: { timeline: output } });
    const processed = new Set(["s1.jsonl"]);

    const result = await findUnprocessedSessions(processed, {}, "cass", runner);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ path: "s2.jsonl", agent: "claude" });
  });

  // #85: cass 0.8 emits `groups` from a HashMap (key order differs per run) and
  // uses `started_at` / `ended_at` (epoch ms) + `source_path` / `message_count`.
  const cass08Session = (p: string, startedAt: number | null, endedAt: number | null = null) => ({
    id: 1,
    agent: "claude_code",
    title: "t",
    started_at: startedAt,
    ended_at: endedAt,
    source_path: p,
    message_count: 7,
  });

  it("cassTimeline maps cass 0.8 started_at/ended_at epoch ms and sorts groups (#85)", async () => {
    const t1 = Date.UTC(2026, 8, 4, 23, 5);
    const t2 = Date.UTC(2026, 8, 11, 8, 30);
    const output = JSON.stringify({
      range: { start: 0, end: 1 },
      total_sessions: 2,
      groups: {
        "2026-09-11 08:00": [cass08Session("/s/b.jsonl", t2, t2 + 60_000)],
        "2026-09-04 23:00": [cass08Session("/s/a.jsonl", t1, null)],
      },
    });
    const runner = createCassRunnerStub({ execStdout: { timeline: output } });
    const result = await cassTimeline(30, "cass", runner);

    expect(result.groups.map((g) => g.date)).toEqual(["2026-09-04 23:00", "2026-09-11 08:00"]);
    expect(result.groups[0].sessions[0]).toEqual({
      path: "/s/a.jsonl",
      agent: "claude_code",
      messageCount: 7,
      startTime: new Date(t1).toISOString(),
      endTime: "",
    });
    expect(result.groups[1].sessions[0].endTime).toBe(new Date(t2 + 60_000).toISOString());
  });

  it("findUnprocessedSessions picks a deterministic oldest-first batch (#85)", async () => {
    const base = Date.UTC(2026, 8, 1);
    const hour = 3_600_000;
    const sessions = {
      "2026-09-01 05:00": [cass08Session("/s/e.jsonl", base + 5 * hour)],
      "2026-09-01 01:00": [
        cass08Session("/s/b.jsonl", base + 1 * hour + 1),
        cass08Session("/s/a.jsonl", base + 1 * hour),
      ],
      "2026-09-01 03:00": [cass08Session("/s/c.jsonl", base + 3 * hour)],
      "unknown": [cass08Session("/s/z-no-time.jsonl", null)],
      "2026-09-01 04:00": [cass08Session("/s/d.jsonl", base + 4 * hour)],
    };
    const keys = Object.keys(sessions);
    // cass's HashMap emits these keys in a different order on every run.
    const permutations = [
      keys,
      [...keys].reverse(),
      [keys[2], keys[4], keys[0], keys[3], keys[1], keys[5]],
    ];

    const batches: string[][] = [];
    for (const order of permutations) {
      const groups: Record<string, unknown> = {};
      for (const k of order) groups[k!] = sessions[k as keyof typeof sessions];
      const runner = createCassRunnerStub({
        execStdout: { timeline: JSON.stringify({ groups }) },
      });
      const result = await findUnprocessedSessions(
        new Set(["/s/a.jsonl"]),
        { maxSessions: 3 },
        "cass",
        runner,
      );
      batches.push(result.map((s) => s.path));
    }

    expect(batches[0]).toEqual(["/s/b.jsonl", "/s/c.jsonl", "/s/d.jsonl"]);
    expect(batches[1]).toEqual(batches[0]);
    expect(batches[2]).toEqual(batches[0]);

    // A session with no usable start time is still discoverable, after the timed ones.
    const runner = createCassRunnerStub({
      execStdout: { timeline: JSON.stringify({ groups: sessions }) },
    });
    const all = await findUnprocessedSessions(new Set(), { maxSessions: 10 }, "cass", runner);
    expect(all.map((s) => s.path)).toEqual([
      "/s/a.jsonl",
      "/s/b.jsonl",
      "/s/c.jsonl",
      "/s/d.jsonl",
      "/s/e.jsonl",
      "/s/z-no-time.jsonl",
    ]);
  });

  it("findUnprocessedSessions returns cass's agent attribution per session (#73)", async () => {
    const output = JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: [
            {
              path: "/home/u/.omp/agent/sessions/ws/s1.jsonl",
              agent: "omp",
              messageCount: 10,
              startTime: "10:00",
              endTime: "11:00",
            },
            {
              path: "/home/u/.claude/projects/p/s2.jsonl",
              agent: "claude_code",
              messageCount: 5,
              startTime: "12:00",
              endTime: "13:00",
            },
            {
              path: "/home/u/somewhere/s3.jsonl",
              messageCount: 5,
              startTime: "12:00",
              endTime: "13:00",
            },
          ],
        },
      ],
    });

    const runner = createCassRunnerStub({ execStdout: { timeline: output } });
    const result = await findUnprocessedSessions(new Set(), {}, "cass", runner);

    expect(result.map((s) => ({ path: s.path, agent: s.agent }))).toEqual([
      { path: "/home/u/.omp/agent/sessions/ws/s1.jsonl", agent: "omp" },
      { path: "/home/u/.claude/projects/p/s2.jsonl", agent: "claude_code" },
      { path: "/home/u/somewhere/s3.jsonl", agent: "unknown" },
    ]);
    // Growth signals ride along for incremental reflection (#85).
    expect(result[0]).toMatchObject({ messageCount: 10, endedAt: "11:00" });
  });

  it("findUnprocessedSessions agent filter folds aliases (claude matches cass's claude_code)", async () => {
    const output = JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: [
            {
              path: "s1.jsonl",
              agent: "claude_code",
              messageCount: 10,
              startTime: "10:00",
              endTime: "11:00",
            },
            {
              path: "s2.jsonl",
              agent: "omp",
              messageCount: 5,
              startTime: "12:00",
              endTime: "13:00",
            },
          ],
        },
      ],
    });

    const runner = createCassRunnerStub({ execStdout: { timeline: output } });

    const claude = await findUnprocessedSessions(new Set(), { agent: "claude" }, "cass", runner);
    expect(claude.map((s) => s.path)).toEqual(["s1.jsonl"]);

    const claudeCode = await findUnprocessedSessions(
      new Set(),
      { agent: "claude_code" },
      "cass",
      runner,
    );
    expect(claudeCode.map((s) => s.path)).toEqual(["s1.jsonl"]);

    const omp = await findUnprocessedSessions(new Set(), { agent: "oh-my-pi" }, "cass", runner);
    expect(omp.map((s) => s.path)).toEqual(["s2.jsonl"]);
  });

  it("findUnprocessedSessions normalizes agent filter (trim + case-insensitive)", async () => {
    const output = JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: [
            {
              path: "s1.jsonl",
              agent: "Claude",
              messageCount: 10,
              startTime: "10:00",
              endTime: "11:00",
            },
            {
              path: "s2.jsonl",
              agent: "cursor",
              messageCount: 5,
              startTime: "12:00",
              endTime: "13:00",
            },
          ],
        },
      ],
    });

    const runner = createCassRunnerStub({ execStdout: { timeline: output } });
    const processed = new Set<string>();

    const result = await findUnprocessedSessions(
      processed,
      { agent: "  cLaUdE  " },
      "cass",
      runner,
    );

    expect(result.map((s) => s.path)).toEqual(["s1.jsonl"]);
  });

  it("findUnprocessedSessions ignores invalid maxSessions (e.g. negative) instead of slicing from end", async () => {
    const output = JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: [
            {
              path: "s1.jsonl",
              agent: "claude",
              messageCount: 10,
              startTime: "10:00",
              endTime: "11:00",
            },
            {
              path: "s2.jsonl",
              agent: "claude",
              messageCount: 5,
              startTime: "12:00",
              endTime: "13:00",
            },
            {
              path: "s3.jsonl",
              agent: "claude",
              messageCount: 5,
              startTime: "14:00",
              endTime: "15:00",
            },
          ],
        },
      ],
    });

    const runner = createCassRunnerStub({ execStdout: { timeline: output } });
    const processed = new Set<string>();

    const result = await findUnprocessedSessions(processed, { maxSessions: -1 }, "cass", runner);

    expect(result).toHaveLength(3);
    expect(result.map((s) => s.path)).toEqual(["s1.jsonl", "s2.jsonl", "s3.jsonl"]);
  });

  it("safeCassSearch(force) parses output even when cass exits non-zero (leading logs)", async () => {
    const hitsData = [
      {
        source_path: "force.ts",
        line_number: 5,
        snippet: "force hit",
        agent: "stub",
        score: 0.9,
      },
    ];

    const output = `[WARN] cass failed but printed results anyway\n${JSON.stringify(hitsData)}`;
    const runner = createCassRunnerStub({
      execError: { search: { code: 1, message: "exit 1" } },
      searchFallbackStdout: output,
      searchFallbackStatus: 1,
    });
    const config = createTestConfig();

    const hits = await safeCassSearch("query", { limit: 5, force: true }, "cass", config, runner);

    expect(hits).toHaveLength(1);
    expect(hits[0].source_path).toBe("force.ts");
  });

  it("safeCassSearch(force) parses NDJSON even when cass exits non-zero", async () => {
    const hit1 = { source_path: "a.ts", line_number: 1, snippet: "a", agent: "stub", score: 0.9 };
    const hit2 = { source_path: "b.ts", line_number: 2, snippet: "b", agent: "stub", score: 0.8 };

    const output = `${JSON.stringify(hit1)}\n${JSON.stringify(hit2)}`;
    const runner = createCassRunnerStub({
      execError: { search: { code: 1, message: "exit 1" } },
      searchFallbackStdout: output,
      searchFallbackStatus: 1,
    });
    const config = createTestConfig();

    const hits = await safeCassSearch("query", { limit: 10, force: true }, "cass", config, runner);

    expect(hits).toHaveLength(2);
    expect(hits[0].source_path).toBe("a.ts");
    expect(hits[1].source_path).toBe("b.ts");
  });

  it("keeps the original workspace, agent and lookback when recovering wrapped search hits", async () => {
    const calls: string[][] = [];
    const recordSearch = (_file: string, args: string[]) => {
      if (args[0] === "search") calls.push(args);
    };
    const runner = createCassRunnerStub({
      onExecFile: recordSearch, onSpawnSync: recordSearch,
      execError: { search: { code: 1 } },
      searchFallbackStdout: JSON.stringify({ hits: [
        { source_path: "/sessions/work", line_number: 2, agent: "codex", snippet: "saved" },
      ] }),
    });
    const hits = await safeCassSearch("restore", {
      workspace: "/project", agent: "codex", days: 15, limit: 2, force: true,
    }, "cass", createTestConfig(), runner);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("--workspace");
    expect(calls[1]).toEqual(calls[0]);
    expect(hits.map(hit => hit.source_path)).toEqual(["/sessions/work"]);
  });
});

describe("findUnprocessedSessions fallback admission", () => {
  function hit(source_path: string, overrides: { agent?: string; workspace?: string } = {}) {
    return { source_path, line_number: 1, snippet: "Session evidence", agent: "claude", score: 1, ...overrides };
  }

  function fallbackRunner(results: Record<string, ReturnType<typeof hit>[]>, calls: string[][]) {
    const runner = createCassRunnerStub({ execStdout: { timeline: JSON.stringify({ groups: [] }) } });
    const execFile = runner.execFile;
    runner.execFile = async (file, args, options) => {
      if (args[0] !== "search") return execFile(file, args, options);
      calls.push([...args]);
      return { stdout: JSON.stringify({ hits: results[args.at(-1)!] ?? [] }), stderr: "" };
    };
    return runner;
  }

  for (const mode of ["processed", "classified skip"] as const) {
    it(`looks past ${mode} hits to discover new sessions`, async () => {
      const old = Array.from({ length: 15 }, (_, i) => hit(`/archive/processed-${i}.jsonl`));
      const fresh = hit("/archive/unprocessed.jsonl");
      const calls: string[][] = [];
      const classified = new Map<string, number>();
      const result = await findUnprocessedSessions(
        mode === "processed" ? new Set(old.map(h => h.source_path)) : new Set(),
        {
          maxSessions: 5,
          ...(mode === "classified skip" ? {
            classify: (session: { path: string }) => {
              classified.set(session.path, (classified.get(session.path) ?? 0) + 1);
              return session.path === fresh.source_path ? "new" as const : "skip" as const;
            },
          } : {}),
        },
        "cass",
        fallbackRunner({ the: old, and: [fresh] }, calls),
      );
      expect(result.map(s => s.path)).toEqual([fresh.source_path]);
      expect(calls.map(args => args.at(-1))).toContain("and");
      if (mode === "classified skip") {
        expect(classified.size).toBe(16);
        expect([...classified.values()]).toEqual(Array(16).fill(1));
      }
    });
  }

  for (const filter of ["agent", "workspace", "exclusion", "own subprocess"] as const) {
    it(`does not let ${filter} exclusions consume the fallback batch`, async () => {
      const options: Parameters<typeof findUnprocessedSessions>[1] = { maxSessions: 1 };
      if (filter === "agent") options.agent = "claude";
      if (filter === "workspace") options.workspace = "/projects/selected";
      if (filter === "exclusion") options.excludePatterns = ["/excluded/"];
      if (filter === "own subprocess") {
        options.cliSubprocessCwd = "/projects/cm-internal";
        options.includeAll = true;
      }
      const hidden = Array.from({ length: 3 }, (_, i) => hit(
        filter === "own subprocess" ? `/home/u/.claude/projects/-projects-cm-internal/${i}.jsonl`
          : filter === "exclusion" ? `/archive/excluded/${i}.jsonl` : `/archive/hidden-${i}.jsonl`,
        { agent: filter === "agent" ? "codex" : "claude", workspace: "/projects/other" },
      ));
      const visible = hit("/archive/visible.jsonl", { workspace: "/projects/selected" });
      const calls: string[][] = [];
      const result = await findUnprocessedSessions(
        new Set(), options, "cass", fallbackRunner({ the: hidden, and: [visible] }, calls),
      );
      expect(result.map(s => s.path)).toEqual([visible.source_path]);
      expect(calls.map(args => args.at(-1))).toEqual(["the", "and"]);
    });
  }

  for (const eligibility of ["new", "grown"] as const) {
    it(`keeps searching past retries and prioritizes later ${eligibility} work`, async () => {
      const retries = Array.from({ length: 6 }, (_, i) => hit(`/archive/retry-${i}.jsonl`));
      const due = hit("/archive/due.jsonl");
      const calls: string[][] = [];
      const classified = new Map<string, number>();
      const result = await findUnprocessedSessions(new Set(), {
        maxSessions: 2,
        classify: session => {
          classified.set(session.path, (classified.get(session.path) ?? 0) + 1);
          return session.path === due.source_path ? eligibility : "retry";
        },
      }, "cass", fallbackRunner({ the: retries, and: [due], to: [due] }, calls));
      expect(result.map(s => s.path)).toEqual([due.source_path, retries[0]!.source_path]);
      expect(calls).toHaveLength(10);
      expect([...classified.values()]).toEqual(Array(7).fill(1));
    });
  }

  it("stops after filling the batch with eligible work and classifies each path once", async () => {
    const due = [hit("/archive/a.jsonl"), hit("/archive/b.jsonl")];
    const calls: string[][] = [];
    const classified: string[] = [];
    const result = await findUnprocessedSessions(new Set(), {
      maxSessions: 2,
      classify: session => { classified.push(session.path); return "new"; },
    }, "cass", fallbackRunner({ the: [due[0]!, due[0]!, due[1]!] }, calls));
    expect(result.map(s => s.path)).toEqual(due.map(h => h.source_path));
    expect(calls.map(args => args.at(-1))).toEqual(["the"]);
    expect(classified).toEqual(due.map(h => h.source_path));
  });

  it("exhausts only the fixed query budget when all hits are ineligible", async () => {
    const old = Array.from({ length: 3 }, (_, i) => hit(`/archive/old-${i}.jsonl`));
    const calls: string[][] = [];
    const result = await findUnprocessedSessions(new Set(old.map(h => h.source_path)), {
      maxSessions: 1,
    }, "cass", fallbackRunner({ the: old }, calls));
    expect(result).toEqual([]);
    expect(calls.map(args => args.at(-1))).toEqual(["the", "and", "to", "is", "a", "for", "that", "in", "on", "with"]);
    for (const args of calls) expect(args[args.indexOf("--limit") + 1]).toBe("50");
  });

  it("propagates classification failures instead of treating them as failed searches", async () => {
    const calls: string[][] = [];
    await expect(findUnprocessedSessions(new Set(), {
      classify: () => { throw new Error("processed ledger unavailable"); },
    }, "cass", fallbackRunner({ the: [hit("/archive/a.jsonl")] }, calls))).rejects.toThrow("processed ledger unavailable");
  });
});

describe("findUnprocessedSessions discovery failures (#78)", () => {
  it("throws when the timeline failed and the fallback search found nothing", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      const runner = createCassRunnerStub({
        execError: {
          timeline: { code: "ETIMEDOUT", message: "cass timeline timed out after 30s" },
          search: { code: "ETIMEDOUT", message: "cass search timed out" },
        },
      });
      await expect(findUnprocessedSessions(new Set(), {}, "cass", runner)).rejects.toThrow(
        /cass timeline failed \(cass timeline timed out after 30s\)/,
      );
    } finally {
      console.error = originalError;
    }
  });

  it("still returns fallback-search sessions when only the timeline failed", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      const hit = {
        source_path: "/home/u/.claude/projects/p/s1.jsonl",
        line_number: 1,
        snippet: "the build is green",
        agent: "claude_code",
        score: 0.5,
      };
      const runner = createCassRunnerStub({
        execError: { timeline: { code: "ETIMEDOUT", message: "timeline timed out" } },
        execStdout: { search: JSON.stringify({ hits: [hit] }) },
      });
      const result = await findUnprocessedSessions(new Set(), {}, "cass", runner);
      expect(result.map((s) => s.path)).toEqual([hit.source_path]);
    } finally {
      console.error = originalError;
    }
  });

  it("treats a missing cass index as no sessions rather than a discovery failure", async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      const runner = createCassRunnerStub({
        execError: {
          timeline: { code: CASS_EXIT_CODES.INDEX_MISSING, message: "Database not found" },
          search: { code: CASS_EXIT_CODES.INDEX_MISSING, message: "Database not found" },
        },
      });
      const result = await findUnprocessedSessions(new Set(), {}, "cass", runner);
      expect(result).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });

  it("returns an empty list, not an error, when the timeline succeeds with no sessions", async () => {
    const runner = createCassRunnerStub({
      execStdout: {
        timeline: JSON.stringify({ groups: [] }),
        search: JSON.stringify({ hits: [] }),
      },
    });
    const result = await findUnprocessedSessions(new Set(), {}, "cass", runner);
    expect(result).toEqual([]);
  });

  it("passes the configured timeline budget through (#78)", async () => {
    let capturedTimeout: number | undefined;
    const runner = createCassRunnerStub({
      execStdout: {
        timeline: JSON.stringify({ groups: [] }),
        search: JSON.stringify({ hits: [] }),
      },
      onExecFile: (_file, args, options) => {
        if (args[0] === "timeline") capturedTimeout = options?.timeout;
      },
    });
    await findUnprocessedSessions(new Set(), { timelineTimeoutSeconds: 45 }, "cass", runner);
    expect(capturedTimeout).toBe(45 * 1000);
  });
});

describe("findUnprocessedSessions agent list and workspace filter", () => {
  const timeline = (sessions: Array<{ path: string; agent: string; workspace?: string }>) =>
    JSON.stringify({
      groups: [
        {
          date: "2025-01-01",
          sessions: sessions.map((s) => ({ ...s, messageCount: 3, startTime: "10:00", endTime: "11:00" })),
        },
      ],
    });

  it("accepts a comma-separated agent list matched on canonical names", async () => {
    const runner = createCassRunnerStub({
      execStdout: {
        timeline: timeline([
          { path: "a.jsonl", agent: "claude_code" },
          { path: "b.jsonl", agent: "codex" },
          { path: "c.jsonl", agent: "cursor" },
        ]),
      },
    });
    const result = await findUnprocessedSessions(new Set(), { agent: "claude, codex" }, "cass", runner);
    expect(result.map((s) => s.path).sort()).toEqual(["a.jsonl", "b.jsonl"]);
  });

  it("admits recorded workspaces before applying the batch limit, including timeline-only provenance", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, realpathSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { slugifyProjectDir } = await import("../src/subprocess-tag.js");
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cm-ws-")));
    const project = path.join(base, "proj");
    const other = path.join(base, "other");
    mkdirSync(project, { recursive: true });
    mkdirSync(other, { recursive: true });

    // A slug on its own cannot distinguish a directory separator from '-'.
    const claudeDir = path.join(base, ".claude", "projects", slugifyProjectDir(project));
    mkdirSync(claudeDir, { recursive: true });
    const inSlug = path.join(claudeDir, "s1.jsonl");
    writeFileSync(inSlug, "{}\n");
    // Codex layout: cwd stamped in the first record.
    const codexIn = path.join(base, "codex-in.jsonl");
    writeFileSync(codexIn, `${JSON.stringify({ type: "session_meta", payload: { cwd: path.join(project, "sub") } })}\n`);
    const codexOut = path.join(base, "codex-out.jsonl");
    writeFileSync(codexOut, `${JSON.stringify({ type: "session_meta", payload: { cwd: other } })}\n`);
    const unknown = path.join(base, "unknown.jsonl");
    writeFileSync(unknown, "not json\n");

    const runner = createCassRunnerStub({
      execStdout: {
        timeline: timeline([
          { path: inSlug, agent: "claude" },
          { path: codexIn, agent: "codex" },
          { path: codexOut, agent: "codex" },
          { path: unknown, agent: "codex" },
          { path: "timeline-only.jsonl", agent: "claude", workspace: project },
        ]),
      },
    });
    const result = await findUnprocessedSessions(new Set(), { workspace: project, maxSessions: 2 }, "cass", runner);
    expect(result.map((s) => s.path).sort()).toEqual([codexIn, "timeline-only.jsonl"].sort());
    expect(result.find(s => s.path === "timeline-only.jsonl")?.workspace).toBe(project);
  });
});

describe("sessionInWorkspace", () => {
  it("reads only complete JSON envelope fields or array entries inside the discovery budget", async () => {
    const { withTempDir } = await import("./helpers/temp.js");
    const { readSessionWorkspace } = await import("../src/cass.js");
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    await withTempDir("cass-bounded-workspace", async dir => {
      const file = path.join(dir, "transcript.json");
      const padding = "large message".repeat(7000);
      const disguised = JSON.stringify({ text: 'quote ", escaped slash \\, braces ]},', cwd: "/decoy" });
      await fs.writeFile(file, JSON.stringify({ note: disguised, meta: { debug: { cwd: "/decoy" } }, workspace: "/real", messages: [padding] }, null, 2));
      expect(readSessionWorkspace(file)).toBe("/real");
      await fs.writeFile(file, JSON.stringify([{ payload: { cwd: "/array" } }, { content: padding }]));
      expect(readSessionWorkspace(file)).toBe("/array");
      await fs.writeFile(file, JSON.stringify({ note: disguised, meta: { debug: { cwd: "/decoy" } }, messages: [padding], workspace: "/past-budget" }));
      expect(readSessionWorkspace(file)).toBeUndefined();
    });
  });

  it("uses the workspace cass reported when present", async () => {
    const { sessionInWorkspace } = await import("../src/cass.js");
    expect(sessionInWorkspace({ path: "/x.jsonl", agent: "a", workspace: "/srv/app/api" }, "/srv/app")).toBe(true);
    expect(sessionInWorkspace({ path: "/x.jsonl", agent: "a", workspace: "/srv/other" }, "/srv/app")).toBe(false);
  });
});
