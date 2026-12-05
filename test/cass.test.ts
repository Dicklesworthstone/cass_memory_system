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
  findUnprocessedRemoteSessions,
  findUnprocessedSessions,
  handleCassUnavailable,
  isCmSubprocessSession,
  resolveRemoteLearningDestination,
  safeCassSearch,
  safeCassSearchWithDegraded,
} from "../src/cass.js";
import { RemoteCassConfigSchema, type RemoteCassHost } from "../src/types.js";
import { createTestConfig } from "./helpers/factories.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { withTempGitRepo } from "./helpers/git.js";
import { writeFileInDir } from "./helpers/temp.js";
import { slugifyProjectDir } from "../src/subprocess-tag.js";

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

  it("retains exact local query and filters while withholding protected searches from all SSH archives", async () => {
    const config = createTestConfig({
      remoteCass: { enabled: true, hosts: [{ host: "peer-a" }, { host: "peer-b" }] },
    });
    config.sanitization.extraPatterns = ["Archive Secret"];
    const row = { source_path: "/local.jsonl", line_number: 1, agent: "test", snippet: "public" };
    const runner = createCassRunnerStub({});
    const calls: Array<{ file: string; args: string[] }> = [];
    runner.execFile = async (file, args) => {
      calls.push({ file, args });
      return { stdout: JSON.stringify([row]), stderr: "" };
    };
    const cases: Array<[string, { workspace?: string; agent?: string | string[] }]> = [
      ['"Archive Secret" OR timeout', { workspace: "/project" }],
      ["timeout", { workspace: "/Archive Secret", agent: "codex" }],
      ["timeout", { agent: ["claude", "Archive Secret"] }],
    ];
    for (const [query, options] of cases) {
      calls.length = 0;
      const result = await safeCassSearchWithDegraded(query, options, "cass", config, runner);
      expect(calls.map(call => call.file)).toEqual(["cass"]);
      expect(calls[0].args.at(-1)).toBe(query);
      if (options.workspace) expect(calls[0].args).toContain(options.workspace);
      for (const agent of [options.agent ?? []].flat()) expect(calls[0].args).toContain(agent);
      expect(result.hits.map(hit => hit.source_path)).toEqual([row.source_path]);
      expect(result.remoteDegraded?.map(info => info.host)).toEqual(["peer-a", "peer-b"]);
      expect(JSON.stringify(result)).not.toContain("Archive Secret");
    }
    calls.length = 0;
    await safeCassSearchWithDegraded('"public phrase" OR timeout', {}, "cass", config, runner);
    expect(calls.filter(call => call.file === "ssh")).toHaveLength(2);
    expect(calls.filter(call => call.file === "ssh").every(call =>
      call.args.at(-1)?.endsWith(`'"public phrase" OR timeout'`))).toBe(true);
  });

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

  it("recovers session identity, workspace and chronology from either timeline group format", async () => {
    const row = { source_path: "/archive/session.jsonl", agent: "codex", payload: { cwd: "/project" },
      message_count: 4, started_at: 1_700_000_000, ended_at: 1_700_000_007_000 };
    for (const groups of [{ day: [row] }, [{ date: "day", sessions: [row] }]]) {
      const runner = createCassRunnerStub({ execStdout: { timeline: JSON.stringify({ groups }) } });
      const result = await cassTimeline(1, "cass", runner);
      expect(result.error).toBeUndefined();
      expect(result.groups[0]!.sessions[0]).toMatchObject({
        path: row.source_path, workspace: "/project", agent: "codex", messageCount: 4,
        startTime: "2023-11-14T22:13:20.000Z", endTime: "2023-11-14T22:13:27.000Z",
      });
    }
  });

  it("reports unreadable inventory instead of silently returning an empty or partial timeline", async () => {
    for (const data of [{ diagnostic: "archive unavailable" }, { groups: { bad: {} } },
      { groups: [{ sessions: [{ agent: "codex" }] }] }]) {
      const runner = createCassRunnerStub({ execStdout: { timeline: JSON.stringify(data) } });
      const result = await cassTimeline(1, "cass", runner);
      expect(result.error).toContain("cass timeline");
      expect(result.groups).toEqual([]);
    }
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

describe("automatic remote reflection discovery", () => {
  const host = (target: string, local = "/mapped/project"): RemoteCassHost => ({
    host: target,
    label: "Shared display label",
    learning: { enabled: true, workspaceMappings: [{ remote: "/srv/project", local }] },
  });
  const row = (sourcePath: string, time = 1, workspace: string | undefined = "/srv/project") => ({
    source_path: sourcePath, agent: "claude_code", message_count: 3,
    started_at: Date.UTC(2026, 10, 1, time), ended_at: Date.UTC(2026, 10, 1, time, 10),
    ...(workspace ? { workspace } : {}),
  });
  const timeline = (sessions: unknown[]) => ({ groups: { "2026-11-01": sessions }, total_sessions: sessions.length });

  function sshRunner(
    timelines: Record<string, unknown>,
    exportResult?: (target: string, command: string) => unknown,
  ) {
    const calls: Array<{ file: string; args: string[]; options?: Parameters<CassRunner["execFile"]>[2] }> = [];
    const runner: CassRunner = {
      ...createCassRunnerStub({}),
      execFile: async (file, args, options) => {
        calls.push({ file, args, options });
        if (file !== "ssh") throw new Error("Unexpected local execution: " + file);
        const target = args[4];
        const command = args[5];
        const result = command.includes("'timeline'") ? timelines[target] : exportResult?.(target, command);
        if (result instanceof Error) throw result;
        if (result === undefined) throw new Error("Unexpected SSH request to " + target + ": " + command);
        return { stdout: typeof result === "string" ? result : JSON.stringify(result), stderr: "" };
      },
    };
    return { runner, calls };
  }

  it("requires separate learning consent and explicit stable workspace mappings", async () => {
    expect(RemoteCassConfigSchema.parse({ enabled: true, hosts: [{ host: "peer" }] }).hosts[0].learning).toBeUndefined();
    expect(RemoteCassConfigSchema.parse({ hosts: [{ host: "peer", learning: {} }] }).hosts[0].learning?.enabled).toBe(false);
    for (const mapping of [
      { remote: "relative/project", local: "/mapped/project" },
      { remote: "~/project", local: "/mapped/project" },
      { remote: "/srv/project/../other", local: "/mapped/project" },
      { remote: "/srv/project/./sub", local: "/mapped/project" },
      { remote: "/srv/project", local: "relative/project" },
      { remote: "/srv/project", local: formatRemoteSessionReference("peer", "/srv/project") },
    ]) {
      expect(RemoteCassConfigSchema.safeParse({ hosts: [{ host: "peer", learning: {
        enabled: true, workspaceMappings: [mapping],
      } }] }).success).toBe(false);
    }
    expect(RemoteCassConfigSchema.safeParse({ hosts: [{ host: "peer", learning: { enabled: true } }] }).success).toBe(false);
    expect(RemoteCassConfigSchema.safeParse({ hosts: [{ host: "peer", learning: {
      enabled: true, workspaceMappings: [
        { remote: "/srv/project", local: "/one" }, { remote: "/srv//project/", local: "/two" },
      ],
    } }] }).success).toBe(false);

    const { runner, calls } = sshRunner({});
    for (const remoteCass of [
      { enabled: false, hosts: [host("peer")] },
      { enabled: true, hosts: [{ host: "peer" }] },
      { enabled: true, hosts: [{ ...host("peer"), learning: { enabled: false, workspaceMappings: [] } }] },
    ]) {
      const result = await findUnprocessedRemoteSessions(new Set(), { includeAll: true }, createTestConfig({ remoteCass }), runner);
      expect(result).toEqual({ sessions: [], errors: [] });
    }
    expect(calls).toHaveLength(0);
  });

  it("maps the most specific source root to a fixed destination without copying remote suffixes", () => {
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{
      ...host("peer"), learning: { enabled: true, workspaceMappings: [
        { remote: "/srv/project", local: "/mapped/project" },
        { remote: "/srv/project/vendor", local: "/mapped/dependency" },
      ] },
    }, host("other", "/mapped/other")] } });
    const reference = formatRemoteSessionReference("peer", "/archive/session.jsonl");
    expect(resolveRemoteLearningDestination(reference, "/srv/project/src/deep", config)).toBe("/mapped/project");
    expect(resolveRemoteLearningDestination(reference, "/srv/project/vendor/src", config)).toBe("/mapped/dependency");
    expect(resolveRemoteLearningDestination(reference, "/srv/project-other", config)).toBeUndefined();
    expect(resolveRemoteLearningDestination(reference, "/srv/project/../other", config)).toBeUndefined();
    expect(resolveRemoteLearningDestination(reference, formatRemoteSessionReference("peer", "/srv/project/src"), config)).toBe("/mapped/project");
    expect(() => resolveRemoteLearningDestination(reference, formatRemoteSessionReference("other", "/srv/project"), config)).toThrow("belongs to");
    expect(resolveRemoteLearningDestination(formatRemoteSessionReference("label-only", "/archive/s"), "/srv/project", config)).toBeUndefined();
    config.remoteCass.hosts.push(host("peer", "/ambiguous"));
    expect(() => resolveRemoteLearningDestination(reference, "/srv/project", config)).toThrow("ambiguous");
  });

  it("keeps identical paths on different hosts distinct and orders work deterministically before the shared limit", async () => {
    const { runner, calls } = sshRunner({
      "peer-b": timeline([row("/archive/retry.jsonl", 1), row("/archive/same.jsonl", 3)]),
      "peer-a": { groups: [{ date: "2026-11-01", sessions: [
        { path: "/archive/same.jsonl", agent: "claude", workspace: "/srv/project", messageCount: 4, startTime: "2026-11-01T02:00:00Z" },
        { path: "/archive/late.jsonl", agent: "claude", workspace: "/srv/project", startTime: "2026-11-01T04:00:00Z" },
      ] }] },
    });
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer-b"), host("peer-a")] } });
    const result = await findUnprocessedRemoteSessions(new Set(["/archive/same.jsonl"]), {
      maxSessions: 3, days: 14, timelineTimeoutSeconds: 45,
      classify: session => session.path.includes("retry") ? "retry" : "new",
    }, config, runner);
    expect(result.errors).toEqual([]);
    expect(result.sessions.map(session => session.path)).toEqual([
      formatRemoteSessionReference("peer-a", "/archive/same.jsonl"),
      formatRemoteSessionReference("peer-b", "/archive/same.jsonl"),
      formatRemoteSessionReference("peer-a", "/archive/late.jsonl"),
    ]);
    expect(result.sessions[0]).toMatchObject({
      workspace: formatRemoteSessionReference("peer-a", "/srv/project"),
      destinationWorkspace: "/mapped/project", messageCount: 4,
    });
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.file).toBe("ssh");
      expect(call.args.slice(0, 4)).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"]);
      expect(call.args[5]).toBe("'cass' 'timeline' '--since' '14d' '--json'");
      expect(call.options).toEqual({ timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 50 * 1024 * 1024 });
    }
  });

  it("filters by source agent and path but applies --workspace only to the mapped local destination", async () => {
    const { runner } = sshRunner({ peer: timeline([
      { ...row("/archive/codex.jsonl", 1), agent: "codex" },
      row("/archive/prompt_suggestion.jsonl", 2),
      row("/archive/unmapped.jsonl", 3, "/srv/other"),
      row("/archive/vendor.jsonl", 4, "/srv/project/vendor/src"),
      row("/archive/valid.jsonl", 5, "/srv/project/src"),
    ]) });
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{
      ...host("peer"), learning: { enabled: true, workspaceMappings: [
        { remote: "/srv/project", local: "/mapped/project" },
        { remote: "/srv/project/vendor", local: "/mapped/dependency" },
      ] },
    }] } });
    const result = await findUnprocessedRemoteSessions(new Set(), {
      agent: " CLAUDE ", workspace: "/mapped/project", maxSessions: 1, excludePatterns: ["prompt_suggestion"],
    }, config, runner);
    expect(result.errors).toEqual([]);
    expect(result.sessions.map(session => session.path)).toEqual([formatRemoteSessionReference("peer", "/archive/valid.jsonl")]);
  });

  it("resumes old pending source tails without asking the recent timeline", async () => {
    const { runner, calls } = sshRunner({});
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } });
    const sessionPath = formatRemoteSessionReference("peer", "/archive/old.jsonl");
    const pending = { path: sessionPath, agent: "claude", messageCount: 100,
      workspace: formatRemoteSessionReference("peer", "/srv/project"), destinationWorkspace: "/mapped/project" };
    const result = await findUnprocessedRemoteSessions(new Set([sessionPath]), {
      days: 1, maxSessions: 1, pendingSessions: [pending], classify: () => "grown",
    }, config, runner);
    expect(result).toEqual({ sessions: [pending], errors: [] });
    expect(calls).toHaveLength(0);
  });

  it("preserves pending work when a host is offline and rejects changed destinations before timeline admission", async () => {
    const { runner } = sshRunner({ peer: new Error("SSH host unavailable") });
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } });
    const pending = { path: formatRemoteSessionReference("peer", "/archive/old.jsonl"), agent: "claude",
      workspace: formatRemoteSessionReference("peer", "/srv/project"), destinationWorkspace: "/mapped/project" };
    const result = await findUnprocessedRemoteSessions(new Set(), { pendingSessions: [pending] }, config, runner);
    expect(result.sessions).toEqual([pending]);
    expect(result.errors[0].message).toContain("SSH host unavailable");
    const changed = createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer", "/mapped/elsewhere")] } });
    const available = sshRunner({ peer: timeline([row("/archive/old.jsonl")]) });
    const refused = await findUnprocessedRemoteSessions(new Set(), { pendingSessions: [pending] }, changed, available.runner);
    expect(refused.sessions).toEqual([]);
    expect(refused.errors[0].message).toContain("frozen destination");
    changed.remoteCass.hosts[0].learning!.enabled = false;
    const callsBefore = available.calls.length;
    const optedOut = await findUnprocessedRemoteSessions(new Set(), { pendingSessions: [pending] }, changed, available.runner);
    expect(optedOut.sessions).toEqual([]);
    expect(available.calls).toHaveLength(callsBefore);
  });

  it("reports each failed or incomplete host while retaining valid work from another host", async () => {
    for (const invalid of [
      new Error("SSH authentication failed"), "[INFO] partial\n" + JSON.stringify(timeline([])),
      { groups: {}, truncated: true }, { groups: {}, _meta: { truncated: true } },
      { groups: {}, total_sessions: 2 }, { groups: { today: null } },
      { groups: [{ sessions: [null] }] }, { other: [] },
      timeline([{ ...row("/archive/a.jsonl"), path: "/archive/b.jsonl" }]),
      timeline([{ ...row("/archive/a.jsonl"), message_count: -1 }]),
    ]) {
      const { runner, calls } = sshRunner({ good: timeline([row("/archive/good.jsonl")]), bad: invalid });
      const config = createTestConfig({ remoteCass: { enabled: true, hosts: [host("bad"), host("good")] } });
      const result = await findUnprocessedRemoteSessions(new Set(), {}, config, runner);
      expect(result.sessions.map(session => session.path)).toEqual([formatRemoteSessionReference("good", "/archive/good.jsonl")]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].host).toBe("bad");
      expect(calls.every(call => call.file === "ssh" && call.args[5].includes("'timeline'"))).toBe(true);
    }
  });

  it("refuses ambiguous host policies and unsafe SSH targets without making network calls", async () => {
    const { runner, calls } = sshRunner({});
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [
      host("-oProxyCommand=malicious"), host("duplicate", "/one"), host("duplicate", "/two"),
    ] } });
    const result = await findUnprocessedRemoteSessions(new Set(), {}, config, runner);
    expect(result.sessions).toEqual([]);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.some(error => error.message.includes("Ambiguous"))).toBe(true);
    expect(result.errors.some(error => error.message.includes("Invalid remote"))).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("queries the whole configured fleet with no more than four SSH requests in flight", async () => {
    const hosts = Array.from({ length: 9 }, (_, index) => host("peer-" + index));
    let active = 0;
    let peak = 0;
    const visited: string[] = [];
    const runner: CassRunner = {
      ...createCassRunnerStub({}),
      execFile: async (file, args) => {
        expect(file).toBe("ssh");
        visited.push(args[4]);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return { stdout: JSON.stringify(timeline([row("/archive/same.jsonl")])), stderr: "" };
      },
    };
    const result = await findUnprocessedRemoteSessions(new Set(), {}, createTestConfig({ remoteCass: { enabled: true, hosts } }), runner);
    expect(result.errors).toEqual([]);
    expect(result.sessions).toHaveLength(9);
    expect(new Set(visited).size).toBe(9);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("never reads a local transcript whose pathname collides with a remote source", async () => {
    await withTempGitRepo(async repo => {
      const localFile = path.join(repo, "session.jsonl");
      await writeFileInDir(repo, "session.jsonl", JSON.stringify({ cwd: "/unmapped/local", agent: "codex" }) + "\n");
      await writeFileInDir(repo, ".cass/config.json", "{ malformed local policy");
      const { runner } = sshRunner({ peer: timeline([row(localFile)]) });
      const config = createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } });
      const result = await findUnprocessedRemoteSessions(new Set(), {}, config, runner);
      expect(result.errors).toEqual([]);
      expect(result.sessions[0]).toMatchObject({
        path: formatRemoteSessionReference("peer", localFile), agent: "claude_code",
        workspace: formatRemoteSessionReference("peer", "/srv/project"), destinationWorkspace: "/mapped/project",
      });
    });
  });

  it("recovers missing timeline workspace and agent only through complete verified remote snapshots", async () => {
    const missing = { ...row("/archive/legacy.jsonl"), workspace: undefined, agent: "unknown" };
    const { runner, calls } = sshRunner({ peer: timeline([missing]) }, () => ({
      source_path: "/archive/legacy.jsonl", workspace: "/srv/project/src", agent: "claude",
      messages: [{ role: "user", content: "The remote project contains important session evidence." }],
    }));
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } });
    const result = await findUnprocessedRemoteSessions(new Set(), { agent: "claude" }, config, runner);
    expect(result.errors).toEqual([]);
    expect(result.sessions[0]).toMatchObject({ agent: "claude", recordCount: 1, destinationWorkspace: "/mapped/project",
      workspace: formatRemoteSessionReference("peer", "/srv/project/src") });
    expect(calls).toHaveLength(2);
    expect(calls[1].args[5]).toBe("'cass' 'export' '--format' 'json' '--' '/archive/legacy.jsonl'");
  });

  it("reports unverified metadata and refuses exports that contradict known source provenance", async () => {
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } });
    for (const snapshot of [
      new Error("SSH export failed"), { messages: [], truncated: true },
      { source_path: "/different/session.jsonl", workspace: "/srv/project", messages: [] },
      { messages: [{ role: "user", content: "No source workspace was recorded." }] },
    ]) {
      const { runner, calls } = sshRunner({ peer: timeline([{ ...row("/archive/legacy.jsonl"), workspace: undefined }]) }, () => snapshot);
      const result = await findUnprocessedRemoteSessions(new Set(), {}, config, runner);
      expect(result.sessions).toEqual([]);
      expect(result.errors[0].message).toContain("Cannot establish source workspace");
      expect(calls).toHaveLength(2);
      expect(calls.every(call => call.file === "ssh")).toBe(true);
    }
    const contradictory = sshRunner({ peer: timeline([{ ...row("/archive/legacy.jsonl"), agent: "unknown" }]) }, () => ({
      workspace: "/srv/project/different", agent: "claude", messages: [],
    }));
    const result = await findUnprocessedRemoteSessions(new Set(), { agent: "claude" }, config, contradictory.runner);
    expect(result.sessions).toEqual([]);
    expect(result.errors[0].message).toContain("disagrees with the indexed source workspace");
  });

  it("reclassifies completed metadata-poor sources using a verified record count without manufacturing message counts", async () => {
    const unchanged = formatRemoteSessionReference("peer", "/archive/unchanged.jsonl");
    const grown = formatRemoteSessionReference("peer", "/archive/grown.jsonl");
    const observations: Array<{ path: string; records?: number; messages?: number }> = [];
    const { runner, calls } = sshRunner({ peer: timeline([
      { ...row("/archive/unchanged.jsonl", 1), message_count: undefined, ended_at: "not a timestamp" },
      { ...row("/archive/grown.jsonl", 2), message_count: undefined, ended_at: undefined },
    ]) }, (_target, command) => ({
      workspace: "/srv/project",
      messages: Array.from({ length: command.includes("grown.jsonl") ? 3 : 2 },
        () => ({ role: "assistant", content: "A complete source record." })),
    }));
    const result = await findUnprocessedRemoteSessions(new Set([unchanged, grown]), {
      classify: session => {
        observations.push({ path: session.path, records: session.recordCount, messages: session.messageCount });
        return session.recordCount === 2 ? "skip" : "grown";
      },
    }, createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } }), runner);
    expect(result.errors).toEqual([]);
    expect(result.sessions.map(session => session.path)).toEqual([grown]);
    expect(result.sessions[0].recordCount).toBe(3);
    expect(result.sessions[0].messageCount).toBeUndefined();
    expect(observations.filter(observation => observation.path === unchanged).map(observation => observation.records)).toEqual([undefined, 2]);
    expect(observations.filter(observation => observation.path === grown).map(observation => observation.records)).toEqual([undefined, 3]);
    expect(observations.every(observation => observation.messages === undefined)).toBe(true);
    expect(calls.filter(call => call.args[5].includes("'export'"))).toHaveLength(2);
  });

  it("discovers new metadata-poor work before old completed probes consume the lookup budget", async () => {
    const old = Array.from({ length: 8 }, (_, index) => "/archive/old-" + index + ".jsonl");
    const { runner, calls } = sshRunner({ peer: timeline([
      ...old.map((source, index) => ({ ...row(source, index + 1), message_count: undefined, ended_at: undefined })),
      { ...row("/archive/new.jsonl", 10), workspace: undefined, message_count: undefined, ended_at: undefined },
    ]) }, () => ({ workspace: "/srv/project", messages: [{ role: "user", content: "Fresh source evidence." }] }));
    const result = await findUnprocessedRemoteSessions(new Set(old.map(source => formatRemoteSessionReference("peer", source))), {
      maxSessions: 1,
      classify: session => session.path.includes("new.jsonl") ? "new" : session.recordCount === undefined ? "grown" : "skip",
    }, createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } }), runner);
    expect(result.errors).toEqual([]);
    expect(result.sessions.map(session => session.path)).toEqual([formatRemoteSessionReference("peer", "/archive/new.jsonl")]);
    const exports = calls.filter(call => call.args[5].includes("'export'"));
    expect(exports).toHaveLength(1);
    expect(exports[0].args[5]).toContain("/archive/new.jsonl");
  });

  it("bounds metadata exports per host and per pass, and does not re-export already processed sessions", async () => {
    const hosts = Array.from({ length: 6 }, (_, index) => host("peer-" + index));
    const timelines = Object.fromEntries(hosts.map(({ host: target }) => [target, timeline(
      Array.from({ length: 8 }, (_, index) => ({ ...row("/archive/" + index + ".jsonl", index + 1), workspace: undefined })),
    )]));
    const { runner, calls } = sshRunner(timelines, () => ({ workspace: "/unmapped", messages: [] }));
    const config = createTestConfig({ remoteCass: { enabled: true, hosts } });
    const result = await findUnprocessedRemoteSessions(new Set(), {}, config, runner);
    const exports = calls.filter(call => call.args[5].includes("'export'"));
    expect(exports).toHaveLength(20);
    for (const { host: target } of hosts) expect(exports.filter(call => call.args[4] === target).length).toBeLessThanOrEqual(5);
    expect(result.sessions).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.every(error => error.message.includes("bounded lookup limit"))).toBe(true);

    const singleHost = sshRunner({ "peer-0": timelines["peer-0"] }, () => ({ workspace: "/unmapped", messages: [] }));
    const limited = await findUnprocessedRemoteSessions(new Set(), {}, createTestConfig({ remoteCass: { enabled: true, hosts: [hosts[0]] } }), singleHost.runner);
    expect(singleHost.calls.filter(call => call.args[5].includes("'export'"))).toHaveLength(5);
    expect(limited.errors).toHaveLength(1);
    expect(limited.errors[0].message).toContain("bounded lookup limit");

    const processed = new Set(Array.from({ length: 7 }, (_, index) => formatRemoteSessionReference("peer-0", "/archive/" + index + ".jsonl")));
    const remaining = sshRunner({ "peer-0": timelines["peer-0"] }, () => ({ workspace: "/srv/project", messages: [] }));
    const resumed = await findUnprocessedRemoteSessions(processed, {}, createTestConfig({ remoteCass: { enabled: true, hosts: [hosts[0]] } }), remaining.runner);
    expect(resumed.errors).toEqual([]);
    expect(resumed.sessions.map(session => session.path)).toEqual([formatRemoteSessionReference("peer-0", "/archive/7.jsonl")]);
    expect(remaining.calls.filter(call => call.args[5].includes("'export'"))).toHaveLength(1);
  });

  it("excludes cm subprocess paths inside canonical remote references even with includeAll", async () => {
    const subprocessCwd = "/remote/home/.cass-memory/llm-subprocess-cwd";
    const subprocessPath = "/remote/home/.claude/projects/" + slugifyProjectDir(subprocessCwd) + "/session.jsonl";
    expect(isCmSubprocessSession([], formatRemoteSessionReference("peer", subprocessPath), subprocessCwd)).toBe(true);
    expect(isCmSubprocessSession([], formatRemoteSessionReference("peer", "/archive/user.jsonl"), subprocessCwd)).toBe(false);
    const { runner } = sshRunner({ peer: timeline([row(subprocessPath), row("/archive/user.jsonl", 2)]) });
    const result = await findUnprocessedRemoteSessions(new Set(), { includeAll: true, cliSubprocessCwd: subprocessCwd },
      createTestConfig({ remoteCass: { enabled: true, hosts: [host("peer")] } }), runner);
    expect(result.sessions.map(session => session.path)).toEqual([formatRemoteSessionReference("peer", "/archive/user.jsonl")]);
  });
});
