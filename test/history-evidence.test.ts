import { describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CASS_MESSAGE_WINDOW_MAX_BYTES,
  CassMessageReadError,
  cassExpandMessages,
  safeCassSearchWithDegraded,
  type CassRunner,
} from "../src/cass.js";
import { readHistoryEvidence, type HistoryEvidenceInput } from "../src/history-evidence.js";
import { CassHitSchema } from "../src/types.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { createTestBullet, createTestConfig, createTestPlaybook } from "./helpers/factories.js";
import { makeCassStub, withTempCassHome, writeFileInDir, type TestEnv } from "./helpers/temp.js";

type RobotMessage = {
  line: number;
  message_index: number;
  coordinate_space: string;
  content_source: string;
  message_id: number;
  conversation_id: number;
  source_id: string;
  role: string;
  content: string;
  is_target: boolean;
  highlighted: boolean;
};

function archiveMessage(index: number, content = "Useful archived evidence", target = 7): RobotMessage {
  return {
    line: index,
    message_index: index,
    coordinate_space: "message_index",
    content_source: "archive",
    message_id: 100 + index,
    conversation_id: 41,
    source_id: "local",
    role: index === target ? "user" : "assistant",
    content,
    is_target: index === target,
    highlighted: index === target,
  };
}

function archiveRunner(output: unknown, error?: unknown) {
  const calls: Array<Parameters<CassRunner["execFile"]>> = [];
  const probes: Array<Parameters<CassRunner["spawnSync"]>> = [];
  const runner: CassRunner = {
    execFile: async (file, args, options) => {
      calls.push([file, args, options]);
      if (error) throw error;
      return { stdout: typeof output === "string" ? output : JSON.stringify(output), stderr: "" };
    },
    spawnSync: (file, args, options) => {
      probes.push([file, args, options]);
      return { status: null, error: { code: "ENOENT" }, stdout: "", stderr: "" };
    },
    spawn: (() => { throw new Error("Canonical evidence must not use a subprocess fallback"); }) as CassRunner["spawn"],
  };
  return { runner, calls, probes };
}

async function isolated<T>(fn: (env: TestEnv, caller: string) => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  return withTempCassHome(async (env) => {
    const caller = path.join(env.home, "caller");
    await mkdir(caller, { recursive: true });
    try {
      process.chdir(caller);
      return await fn(env, caller);
    } finally {
      process.chdir(originalCwd);
    }
  }, "history-evidence");
}

async function policyRepository(directory: string, patterns: string[]): Promise<string> {
  await mkdir(path.join(directory, ".git"), { recursive: true });
  return writeFileInDir(directory, ".cass/config.json", JSON.stringify({ sanitization: { extraPatterns: patterns } }));
}

const input: HistoryEvidenceInput = {
  sessionPath: "/archive/provider.db",
  lineNumber: 7,
  contextLines: 1,
  sourceId: "local",
  conversationId: 41,
};

describe("canonical history evidence", () => {
  test("CLI opens the selected context hit with its exact archive identity and source policy", async () => {
    await isolated(async (env, caller) => {
      const source = path.join(env.home, "source");
      const project = path.join(env.home, "project");
      const ruleSource = path.join(env.home, "rule-provenance-project");
      const ruleDirectory = path.join(env.home, "physical-rule-source");
      const reader = path.join(env.home, "reader");
      await policyRepository(ruleDirectory, ["RULE-ONLY"]);
      await symlink(ruleDirectory, ruleSource, "junction");
      await policyRepository(reader, ["READER-ONLY"]);
      await writeFile(env.playbookPath, JSON.stringify(createTestPlaybook([
        createTestBullet({ id: "migration", content: "Migration", scope: "global", workspace: ruleSource }),
      ])));
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      await policyRepository(caller, ["CALLER-ONLY"]);
      await policyRepository(project, ["PROJECT-ONLY"]);
      await policyRepository(source, ["PRIVATE-EVIDENCE"]);
      const recorded = path.join(env.home, "recorded-project");
      await policyRepository(recorded, ["RECORDED-ONLY"]);
      const transcript = await writeFileInDir(env.home, "archive/sessions.jsonl",
        JSON.stringify({ type: "session_meta", payload: { cwd: recorded } }) + "\n");
      const hits = [1, 7].map((index, rank) => ({
        source_path: transcript, line_number: index,
        source_id: "local", conversation_id: rank ? 41 : 20,
        workspace: source, agent: "codex", snippet: "migration RULE-ONLY RECORDED-ONLY", score: 1 - rank / 10,
      }));
      const cass = await makeCassStub(env.home, {
        exitCode: 0, search: JSON.stringify(hits),
        expand: JSON.stringify([archiveMessage(4, "neighbor"), archiveMessage(7, "PRIVATE-EVIDENCE PROJECT-ONLY CALLER-ONLY RULE-ONLY READER-ONLY RECORDED-ONLY decision")]),
      });
      const binary = [process.execPath, fileURLToPath(new URL("../src/cm.ts", import.meta.url))];
      const options = {
        cwd: caller, env: { ...process.env, HOME: env.home, CASS_PATH: cass },
        stdout: "pipe" as const, stderr: "pipe" as const,
      };
      const search = () => Bun.spawnSync([...binary, "context", "migration", "--workspace", project, "--json"], options);
      const context = search();
      expect(context.exitCode).toBe(0);
      const envelope = JSON.parse(context.stdout.toString());
      expect(context.stdout.toString()).not.toContain("RECORDED-ONLY");
      expect(context.stdout.toString()).not.toContain("RULE-ONLY");
      await rename(transcript, transcript + ".moved");
      expect(envelope.data.relevantBullets.map((b: {id: string}) => b.id)).toEqual(["migration"]);
      const open = (hit: string, stdin = context.stdout, args: string[] = []) => Bun.spawnSync([...binary, "evidence", "--hit", hit, "--json", ...args], {
        ...options, cwd: reader, stdin,
      });
      const selected = open("2");
      expect(selected.exitCode).toBe(0);
      const { data } = JSON.parse(selected.stdout.toString());
      expect(data).toMatchObject({ conversationId: 41, lineNumber: 7, sourceId: "local" });
      expect(data.messages.map((message: {messageIndex: number}) => message.messageIndex)).toEqual([4, 7]);
      expect(data.messages[1].content).toContain("decision");
      expect(selected.stdout.toString()).not.toContain("PRIVATE-EVIDENCE");
      expect(selected.stdout.toString()).not.toContain("CALLER-ONLY");
      expect(selected.stdout.toString()).not.toContain("PROJECT-ONLY");
      expect(selected.stdout.toString()).not.toContain("RULE-ONLY");
      expect(selected.stdout.toString()).not.toContain("READER-ONLY");
      expect(selected.stdout.toString()).not.toContain("RECORDED-ONLY");
      // The stub always returns conversation 41. Hit 1 belongs to a different
      // conversation at the same path, so the shared reader must reject it.
      const wrong = open("1");
      expect(wrong.exitCode).not.toBe(0);
      expect(JSON.parse(wrong.stdout.toString())).toMatchObject({ success: false, error: { code: "INVALID_RESPONSE" } });
      const missing = open("3");
      expect(missing.exitCode).not.toBe(0);
      expect(JSON.parse(missing.stdout.toString())).toMatchObject({ success: false, error: { code: "INVALID_INPUT" } });
      const stale = structuredClone(envelope);
      delete stale.data.historySnippets[1].historyPolicyWorkspaces;
      expect(open("2", Buffer.from(JSON.stringify(stale))).exitCode).not.toBe(0);
      for (const field of ["conversation_id", "source_id", "origin"]) {
        const incomplete = structuredClone(envelope);
        delete incomplete.data.historySnippets[1][field];
        expect(open("2", Buffer.from(JSON.stringify(incomplete))).exitCode).not.toBe(0);
      }
      await policyRepository(ruleSource, ["RULE-ONLY", "rule-provenance-project"]);
      const hidden = search();
      expect(hidden.exitCode).toBe(0);
      expect(hidden.stdout.toString()).not.toContain("rule-provenance-project");
      expect(open("2", hidden.stdout).exitCode).not.toBe(0);
      const supplied = open("2", hidden.stdout, ["--policy-workspace", ruleSource]);
      expect(supplied.exitCode).toBe(0);
      expect(supplied.stdout.toString()).not.toContain("RULE-ONLY");
    });
  }, 30_000);

  test("retains the archive identity needed to follow a search hit", () => {
    const hit = CassHitSchema.parse({
      source_path: "/sessions/provider.db", line_number: 17, agent: "codex", snippet: "Chosen evidence",
      source_id: "local", conversation_id: 42,
    });
    expect(hit).toMatchObject({ source_id: "local", conversation_id: 42, line_number: 17 });
  });

  test("follows sparse message coordinates with explicit identity and bounded subprocess options", async () => {
    const { runner, calls } = archiveRunner([archiveMessage(4), archiveMessage(7), archiveMessage(99)]);
    const result = await cassExpandMessages({
      sessionPath: "/archive/special ' $(not-a-shell).db",
      messageIndex: 7,
      contextMessages: 1,
      sourceId: "local",
      conversationId: 41,
    }, "/configured/cass", runner);
    expect(result).toMatchObject({ sourceId: "local", conversationId: 41 });
    expect(result.messages.map(message => message.messageIndex)).toEqual([4, 7, 99]);
    expect(result.messages.filter(message => message.isTarget)).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      "/configured/cass",
      ["expand", "--message-index", "7", "-C", "1", "--source", "local", "--conversation-id", "41", "--robot", "--", "/archive/special ' $(not-a-shell).db"],
      { maxBuffer: CASS_MESSAGE_WINDOW_MAX_BYTES, timeout: 30_000, killSignal: "SIGKILL" },
    ]);
  });

  test("follows search evidence when only a discovered common-path cass is available", async () => {
    await isolated(async (env) => {
      const discoveredCass = path.join(env.home, ".cargo", "bin", "cass");
      const calls: Array<Parameters<CassRunner["execFile"]>> = [];
      const probes: Array<Parameters<CassRunner["spawnSync"]>> = [];
      const runner: CassRunner = {
        execFile: async (file, args, options) => {
          calls.push([file, args, options]);
          if (file === "cass") throw Object.assign(new Error("configured executable is missing"), { code: "ENOENT" });
          if (file !== discoveredCass) throw new Error("Unexpected executable");
          if (args[0] === "search") return {
            stdout: JSON.stringify([{
              source_path: input.sessionPath, line_number: 7, agent: "codex",
              source_id: "local", conversation_id: 41, snippet: "Useful archived evidence", score: 1,
            }]),
            stderr: "",
          };
          if (args[0] === "expand") return {
            stdout: JSON.stringify([archiveMessage(4), archiveMessage(7), archiveMessage(99)]),
            stderr: "",
          };
          throw new Error("Unexpected cass command");
        },
        spawnSync: (file, args, options) => {
          probes.push([file, args, options]);
          return file === discoveredCass
            ? { status: 0, stdout: "cass", stderr: "" }
            : { status: null, error: { code: "ENOENT" }, stdout: "", stderr: "" };
        },
        spawn: (() => { throw new Error("Unexpected subprocess fallback"); }) as CassRunner["spawn"],
      };
      const config = createTestConfig();
      const search = await safeCassSearchWithDegraded("archived evidence", { limit: 1 }, config.cassPath, config, runner);
      expect(search.resolvedCassPath).toBe(discoveredCass);
      expect(search.hits).toHaveLength(1);
      const hit = search.hits[0];
      const priorCalls = calls.length;
      const priorProbes = probes.length;
      const result = await readHistoryEvidence({
        sessionPath: hit.source_path,
        lineNumber: hit.line_number,
        sourceId: hit.source_id ?? undefined,
        conversationId: hit.conversation_id ?? undefined,
        origin: hit.origin,
        contextLines: 1,
      }, config, runner);
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Expected the reader to use the same discovered cass");
      expect(result).toMatchObject({ sourceId: "local", conversationId: 41, lineNumber: 7 });
      expect(result.messages.map(message => message.messageIndex)).toEqual([4, 7, 99]);
      expect(result.messages.find(message => message.isTarget)).toMatchObject({ messageIndex: 7, messageId: 107 });
      const readCalls = calls.slice(priorCalls);
      expect(readCalls.map(([file]) => file)).toEqual(["cass", discoveredCass]);
      expect(readCalls[0][1]).toEqual(readCalls[1][1]);
      expect(readCalls[1][1]).toEqual([
        "expand", "--message-index", "7", "-C", "1", "--source", "local", "--conversation-id", "41", "--robot", "--", hit.source_path,
      ]);
      expect(probes.slice(priorProbes)).toEqual([
        ["cass", ["--version"], { stdio: "pipe", timeout: 2000 }],
        ["/usr/local/bin/cass", ["--version"], { stdio: "pipe", timeout: 2000 }],
        [discoveredCass, ["--version"], { stdio: "pipe", timeout: 2000 }],
      ]);
    });
  });

  test("reads complete decoded messages using a real cass executable and every identified source policy", async () => {
    await isolated(async (env, caller) => {
      const destination = path.join(env.home, "destination");
      const indexedSource = path.join(env.home, "indexed-source");
      const recordedSource = path.join(env.home, "recorded-source");
      const policyFiles = await Promise.all([
        policyRepository(caller, ["CALLER_PRIVATE"]),
        policyRepository(destination, ["DESTINATION_PRIVATE"]),
        policyRepository(indexedSource, ["INDEXED_PRIVATE", "REDTAG:[A-Z_]+"]),
        policyRepository(recordedSource, ["RECORDED_PRIVATE", "BEGIN_PRIVATE\\n[\\s\\S]*?\\nEND_PRIVATE"]),
      ]);
      const sessionPath = await writeFileInDir(env.home, "archive/session.jsonl",
        JSON.stringify({ type: "session_meta", payload: { cwd: recordedSource } }) + "\n");
      const completeContent = [
        "The parser must await the lock.",
        "CALLER_PRIVATE DESTINATION_PRIVATE INDEXED_PRIVATE RECORDED_PRIVATE GLOBAL_PRIVATE",
        "REDTAG:OVERLAP_PRIVATE",
        "BEGIN_PRIVATE",
        "multiline_source_private",
        "END_PRIVATE",
        "Useful closing evidence.",
      ].join("\n");
      const rows = [archiveMessage(4, "Prior context"), archiveMessage(7, completeContent), archiveMessage(99, "Next context")];
      rows[1].role = "CALLER_PRIVATE";
      const fixturePath = await writeFileInDir(env.home, "archive/robot.json", JSON.stringify(rows));
      const invocationPath = path.join(env.home, "cass-invocations.jsonl");
      const script = [
        "#!" + process.execPath,
        'import { appendFileSync, readFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        "appendFileSync(" + JSON.stringify(invocationPath) + ', JSON.stringify(args) + "\\n");',
        'if (args[0] !== "expand" || !args.includes("--message-index") || args.includes("-n")) process.exit(19);',
        "process.stdout.write(readFileSync(" + JSON.stringify(fixturePath) + ', "utf8"));',
      ].join("\n");
      const cassPath = await writeFileInDir(env.home, "bin/cass", script);
      await chmod(cassPath, 0o755);
      const unchangedFiles = [...policyFiles, sessionPath, fixturePath];
      const before = await Promise.all(unchangedFiles.map(file => readFile(file, "utf8")));
      const config = createTestConfig();
      config.cassPath = cassPath;
      config.sanitization.extraPatterns = ["GLOBAL_PRIVATE", "REDTAG"];
      const result = await readHistoryEvidence({
        ...input, sessionPath, workspace: destination, sourceWorkspace: indexedSource, maxChars: 4000,
      }, config);
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Expected a successful archive read");
      expect(result.messages.map(message => message.messageIndex)).toEqual([4, 7, 99]);
      expect(result).toMatchObject({
        origin: { kind: "local" }, sourceId: "local", conversationId: 41, coordinateSpace: "message_index",
        range: { startMessageIndex: 4, endMessageIndex: 99 }, truncated: false, omittedMessages: 0,
      });
      expect(result.messages[1].content).toContain("The parser must await the lock.");
      expect(result.messages[1].content).toContain("Useful closing evidence.");
      expect(result.messages[1].role).not.toContain("CALLER_PRIVATE");
      for (const secret of ["CALLER_PRIVATE", "DESTINATION_PRIVATE", "INDEXED_PRIVATE", "RECORDED_PRIVATE",
        "GLOBAL_PRIVATE", "OVERLAP_PRIVATE", "multiline_source_private", "BEGIN_PRIVATE", "END_PRIVATE"]) {
        expect(JSON.stringify(result)).not.toContain(secret);
      }
      const invocations = (await readFile(invocationPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(invocations).toEqual([["expand", "--message-index", "7", "-C", "1", "--source", "local", "--conversation-id", "41", "--robot", "--", sessionPath]]);
      expect(await Promise.all(unchangedFiles.map(file => readFile(file, "utf8")))).toEqual(before);
    });
  });

  test("sanitizes the complete target before budgeting and retains its identity ahead of large neighbors", async () => {
    await isolated(async () => {
      const content = "BEGIN_PRIVATE\n" + "sensitive_payload".repeat(100) + "\nEND_PRIVATE\n" + "Useful target evidence. ".repeat(20);
      const { runner } = archiveRunner([
        archiveMessage(4, "Earlier neighbor. ".repeat(1000)),
        archiveMessage(7, content),
        archiveMessage(99, "Later neighbor. ".repeat(1000)),
      ]);
      const config = createTestConfig();
      config.sanitization.extraPatterns = ["BEGIN_PRIVATE\\n[\\s\\S]*?\\nEND_PRIVATE"];
      const result = await readHistoryEvidence({ ...input, maxChars: 48 }, config, runner);
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Expected a successful archive read");
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0]).toMatchObject({ messageIndex: 7, messageId: 107, isTarget: true, truncated: true });
      expect(result.messages[0].content).toContain("Useful target evidence.");
      expect(result.messages[0].content).not.toContain("sensitive_payload");
      expect(result.messages[0].content.length).toBeLessThanOrEqual(48);
      expect(result).toMatchObject({ truncated: true, omittedMessages: 2, range: { startMessageIndex: 7, endMessageIndex: 7 } });
    });
  });

  test("uses deterministic nearest-message budgeting and does not split a surrogate pair", async () => {
    await isolated(async () => {
      const config = createTestConfig();
      const { runner } = archiveRunner([
        archiveMessage(4, "LEFT"),
        archiveMessage(7, "TARGET"),
        archiveMessage(99, "RIGHT"),
      ]);
      const result = await readHistoryEvidence({ ...input, maxChars: 8 }, config, runner);
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Expected a successful archive read");
      expect(result.messages.map(message => [message.messageIndex, message.content])).toEqual([[4, "LE"], [7, "TARGET"]]);
      expect(result.messages.reduce((sum, message) => sum + message.content.length, 0)).toBe(8);
      expect(result.omittedMessages).toBe(1);
      const emoji = archiveRunner([archiveMessage(7, "A😀B")]);
      const tiny = await readHistoryEvidence({ ...input, contextLines: 0, maxChars: 2 }, config, emoji.runner);
      expect(tiny.success).toBe(true);
      if (!tiny.success) throw new Error("Expected a successful archive read");
      expect(tiny.messages[0]).toMatchObject({ messageIndex: 7, content: "A", truncated: true });
    });
  });

  test("reads an archive-only session without inventing a local-file fallback", async () => {
    await isolated(async (env) => {
      const source = path.join(env.home, "source");
      await policyRepository(source, ["SOURCE_PRIVATE"]);
      const sessionPath = path.join(env.home, "deleted-source", "missing.jsonl");
      const { runner, calls } = archiveRunner([archiveMessage(7, "SOURCE_PRIVATE useful archived content")]);
      const result = await readHistoryEvidence({
        ...input, sessionPath, contextLines: 0, conversationId: undefined, sourceWorkspace: source,
      }, createTestConfig(), runner);
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Expected a successful archive read");
      expect(result.conversationId).toBe(41);
      expect(result.messages[0].content).toContain("useful archived content");
      expect(result.messages[0].content).not.toContain("SOURCE_PRIVATE");
      expect(calls[0][1]).not.toContain("--conversation-id");
      expect(calls).toHaveLength(1);
    });
  });

  test("applies recorded source policy to a relative archive key without changing its identity", async () => {
    await isolated(async (env, caller) => {
      const source = path.join(env.home, "source");
      await policyRepository(source, ["RECORDED_PRIVATE"]);
      const file = await writeFileInDir(env.home, "archive/relative.jsonl",
        JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
      const sessionPath = path.relative(caller, file);
      const { runner, calls } = archiveRunner([archiveMessage(7, "RECORDED_PRIVATE useful evidence")]);
      const result = await readHistoryEvidence({ ...input, sessionPath, contextLines: 0 }, createTestConfig(), runner);
      expect(result.success).toBe(true);
      if (!result.success) throw new Error("Expected a successful archive read");
      expect(result.messages[0].content).not.toContain("RECORDED_PRIVATE");
      expect(result.messages[0].content).toContain("useful evidence");
      expect(result.sessionPath).toBe(sessionPath);
      expect(calls[0][1].at(-1)).toBe(sessionPath);
    });
  });

  test("reads enabled SSH search hits without consulting colliding local source policy", async () => {
    await isolated(async (env, caller) => {
      await policyRepository(caller, ["CALLER_PRIVATE"]);
      const collision = path.join(env.home, "remote-project");
      await policyRepository(collision, []);
      await writeFileInDir(collision, ".cass/config.json", "{broken local policy");
      const sessionPath = await writeFileInDir(env.home, "sessions/special ' $(not-a-shell).jsonl",
        JSON.stringify({ cwd: collision }) + "\n");
      const secret = "BEGIN_PRIVATE\n" + "private_payload".repeat(100) + "\nEND_PRIVATE";
      const { runner, calls, probes } = archiveRunner([archiveMessage(7,
        secret + " CALLER_PRIVATE Useful remote evidence. " + "x".repeat(200))]);
      const config = createTestConfig({
        remoteCass: { enabled: true, hosts: [{ host: "agent@buildbox", label: "Trusted buildbox" }] },
        sanitization: { ...createTestConfig().sanitization, extraPatterns: ["BEGIN_PRIVATE\\n[\\s\\S]*?\\nEND_PRIVATE"] },
      });
      const result = await readHistoryEvidence({ ...input, sessionPath, sourceWorkspace: collision,
        origin: { kind: "remote", host: "untrusted display label", sshTarget: "agent@buildbox" }, maxChars: 80,
      }, config, runner);
      expect(result).toMatchObject({ success: true,
        sessionPath: formatRemoteSessionReference("agent@buildbox", sessionPath),
        sourceId: "local", conversationId: 41, truncated: true,
        origin: { kind: "remote", host: "Trusted buildbox", sshTarget: "agent@buildbox" },
      });
      if (!result.success) return;
      expect(result.messages[0].content).toContain("Useful remote evidence");
      expect(result.messages[0].content.length).toBeLessThanOrEqual(80);
      expect(JSON.stringify(result)).not.toContain("private_payload");
      expect(JSON.stringify(result)).not.toContain("CALLER_PRIVATE");
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe("ssh");
      expect(calls[0][1]).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "agent@buildbox",
        "'cass' 'expand' '--message-index' '7' '-C' '1' '--source' 'local' '--conversation-id' '41' '--robot' '--' '" +
          sessionPath.replace("'", "'\"'\"'") + "'",
      ]);
      expect(calls[0][2]).toEqual({ maxBuffer: CASS_MESSAGE_WINDOW_MAX_BYTES, timeout: 30_000, killSignal: "SIGKILL" });
      expect(probes).toHaveLength(0);
    });
  });

  test("retains the remote archive source ID and validates conversation identity", async () => {
    await isolated(async () => {
      const reference = formatRemoteSessionReference("buildbox", "/sessions/source.db");
      const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "buildbox" }] } });
      const row = { ...archiveMessage(7), source_id: "imported-workstation" };
      const { runner, calls } = archiveRunner([row]);
      const result = await readHistoryEvidence({ ...input, sessionPath: reference, sourceId: row.source_id }, config, runner);
      expect(result).toMatchObject({ success: true, sourceId: row.source_id,
        origin: { kind: "remote", host: "buildbox", sshTarget: "buildbox" } });
      expect(calls[0][1].at(-1)).toContain("'--source' 'imported-workstation'");
      const mismatch = archiveRunner([{ ...row, conversation_id: 42 }]);
      expect(await readHistoryEvidence({ ...input, sessionPath: reference, sourceId: row.source_id }, config, mismatch.runner))
        .toMatchObject({ success: false, degraded: { reason: "INVALID_RESPONSE" } });
      expect(mismatch.calls).toHaveLength(1);
      expect(mismatch.probes).toHaveLength(0);
    });
  });

  test("the exported helper trims remote references and never sends malformed ones to local cass", async () => {
    const reference = formatRemoteSessionReference("buildbox", "/sessions/source.db");
    const config = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "buildbox" }] } });
    const { runner, calls, probes } = archiveRunner([archiveMessage(7)]);
    await cassExpandMessages({ sessionPath: "  " + reference + "  ", messageIndex: 7 }, "local-cass", runner, 30, config);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("ssh");
    await expect(cassExpandMessages({ sessionPath: "  cass-remote://malformed  ", messageIndex: 7 }, "local-cass", runner, 30, config))
      .rejects.toMatchObject({ reason: "INVALID_INPUT" });
    expect(calls).toHaveLength(1);
    expect(probes).toHaveLength(0);
  });

  test("rejects disabled, unknown and conflicting SSH identities before any archive access", async () => {
    await isolated(async () => {
      const reference = formatRemoteSessionReference("buildbox", "/sessions/source.db");
      const configured = createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "buildbox" }] } });
      const { runner, calls, probes } = archiveRunner([archiveMessage(7)]);
      for (const config of [createTestConfig(), createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "elsewhere" }] } })]) {
        expect(await readHistoryEvidence({ ...input, sessionPath: reference }, config, runner))
          .toMatchObject({ success: false, degraded: { reason: "REMOTE_NOT_CONFIGURED" } });
      }
      for (const origin of [{ kind: "local" as const }, { kind: "remote" as const, sshTarget: "elsewhere" }]) {
        expect(await readHistoryEvidence({ ...input, sessionPath: reference, origin }, configured, runner))
          .toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
      }
      expect(await readHistoryEvidence({ ...input, origin: { kind: "remote", host: "buildbox" } }, configured, runner))
        .toMatchObject({ success: false, degraded: { reason: "REMOTE_UNSUPPORTED" } });
      expect(calls).toHaveLength(0);
      expect(probes).toHaveLength(0);
    });
  });

  for (const [code, reason] of [["ENOENT", "CASS_UNAVAILABLE"], [255, "READ_FAILED"], ["ETIMEDOUT", "TIMEOUT"]] as const) {
    test("SSH failure never retries local cass: " + code, async () => {
      await isolated(async () => {
        const { runner, calls, probes } = archiveRunner([], Object.assign(new Error("PRIVATE_REMOTE_DIAGNOSTIC"), { code }));
        const result = await readHistoryEvidence({ ...input, sessionPath: formatRemoteSessionReference("buildbox", "/sessions/source.db") },
          createTestConfig({ remoteCass: { enabled: true, hosts: [{ host: "buildbox" }] } }), runner);
        expect(result).toMatchObject({ success: false, degraded: { reason } });
        if (!result.success && code === "ENOENT") expect(result.degraded.message).toContain("SSH");
        expect(JSON.stringify(result)).not.toContain("PRIVATE_REMOTE_DIAGNOSTIC");
        expect(calls).toHaveLength(1);
        expect(calls[0][0]).toBe("ssh");
        expect(probes).toHaveLength(0);
      });
    });
  }

  for (const [remote, reason] of [
    [{ origin: { kind: "remote", host: "remote-host" } }, "REMOTE_UNSUPPORTED"],
    [{ sourceId: "remote-archive" }, "REMOTE_UNSUPPORTED"],
    [{ sourceId: "remote-archive", origin: { kind: "local" } }, "REMOTE_UNSUPPORTED"],
    [{ sessionPath: "cass-remote://remote-host/%2Fsessions%2Fsame.jsonl" }, "REMOTE_NOT_CONFIGURED"],
    [{ sessionPath: "cass-remote://malformed" }, "INVALID_INPUT"],
    [{ sessionPath: "ssh://remote-host/sessions/same.jsonl" }, "REMOTE_UNSUPPORTED"],
    [{ sessionPath: "remote-host:/sessions/same.jsonl" }, "REMOTE_UNSUPPORTED"],
  ] as const) {
    test("rejects remote identity before inspecting colliding local metadata: " + JSON.stringify(remote), async () => {
      await isolated(async (env, caller) => {
        await policyRepository(caller, []);
        await writeFileInDir(caller, ".cass/config.json", "{broken source policy");
        const sessionPath = await writeFileInDir(env.home, "sessions/same.jsonl",
          JSON.stringify({ cwd: caller }) + "\n");
        const { runner, calls, probes } = archiveRunner([archiveMessage(7, "PRIVATE_LOCAL_TRANSCRIPT")]);
        const result = await readHistoryEvidence({
          ...input, sessionPath, sourceWorkspace: caller, ...remote,
        } as HistoryEvidenceInput, createTestConfig(), runner);
        expect(result).toMatchObject({ success: false, degraded: { reason, retryable: false } });
        expect(calls).toHaveLength(0);
        expect(probes).toHaveLength(0);
        expect(JSON.stringify(result)).not.toContain("PRIVATE_LOCAL_TRANSCRIPT");
      });
    });
  }

  for (const invalid of [
    { lineNumber: 0 }, { lineNumber: 1.5 }, { lineNumber: Number.POSITIVE_INFINITY },
    { contextLines: -1 }, { contextLines: 101 }, { contextLines: null },
    { maxChars: 0 }, { maxChars: 50_001 }, { maxChars: null },
    { conversationId: 0 }, { conversationId: Number.MAX_SAFE_INTEGER + 1 },
    { sourceId: "" }, { sourceId: null }, { origin: { kind: "unknown" } },
    { sessionPath: "" }, { workspace: "" }, { sourceWorkspace: "" },
    { workspace: "cass-remote://buildbox/%2Fproject" },
    { workspace: "Cass-Remote://buildbox/%2Fproject" },
  ]) {
    test("rejects invalid evidence inputs without calling cass: " + JSON.stringify(invalid), async () => {
      const { runner, calls, probes } = archiveRunner([archiveMessage(7)]);
      const result = await readHistoryEvidence({ ...input, ...invalid } as HistoryEvidenceInput, createTestConfig(), runner);
      expect(result).toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
      expect(calls).toHaveLength(0);
      expect(probes).toHaveLength(0);
    });
  }

  for (const broken of ["{broken", JSON.stringify({ sanitization: { extraPatterns: ["("] } }),
    JSON.stringify({ sanitization: { extraPatterns: ["(a+)+"] } }),
    JSON.stringify({ sanitization: { extraPatterns: [7] } })]) {
    test("fails closed before archive access when an identified source policy is invalid: " + broken, async () => {
      await isolated(async (env) => {
        const source = path.join(env.home, "source");
        await policyRepository(source, []);
        await writeFileInDir(source, ".cass/config.json", broken);
        const { runner, calls, probes } = archiveRunner([archiveMessage(7, "PROTECTED_CONTENT")]);
        const result = await readHistoryEvidence({ ...input, sourceWorkspace: source }, createTestConfig(), runner);
        expect(result).toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
        expect(calls).toHaveLength(0);
        expect(probes).toHaveLength(0);
        expect(JSON.stringify(result)).not.toContain("PROTECTED_CONTENT");
      });
    });
  }

  test("fails closed on unreadable policies and rejected caller patterns, while respecting an explicit disable", async () => {
    await isolated(async (env) => {
      const source = path.join(env.home, "source");
      await mkdir(path.join(source, ".git"), { recursive: true });
      await mkdir(path.join(source, ".cass", "config.json"), { recursive: true });
      const { runner, calls } = archiveRunner([archiveMessage(7, "UNCHANGED_CONTENT")]);
      const inaccessible = await readHistoryEvidence({ ...input, sourceWorkspace: source }, createTestConfig(), runner);
      expect(inaccessible).toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
      const config = createTestConfig();
      config.sanitization.extraPatterns = ["("];
      const rejected = await readHistoryEvidence(input, config, runner);
      expect(rejected).toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
      expect(calls).toHaveLength(0);
      config.sanitization.enabled = false;
      const disabled = await readHistoryEvidence({ ...input, sourceWorkspace: source }, config, runner);
      expect(disabled.success).toBe(true);
      if (!disabled.success) throw new Error("Expected explicit sanitization disable to be honored");
      expect(disabled.messages[0].content).toBe("UNCHANGED_CONTENT");
      expect(calls).toHaveLength(1);
    });
  });

  const invalidResponses: Array<[string, (rows: RobotMessage[]) => unknown]> = [
    ["different source", rows => { rows[1].source_id = "other-host"; return rows; }],
    ["different conversation", rows => { rows[1].conversation_id = 99; return rows; }],
    ["missing exact target", rows => [rows[0], rows[2]]],
    ["incorrect target marker", rows => { rows[1].is_target = false; return rows; }],
    ["duplicate message identity", rows => { rows[2].message_id = rows[0].message_id; return rows; }],
    ["out-of-order coordinates", rows => [rows[1], rows[0], rows[2]]],
    ["physical-line response", rows => { rows[1].coordinate_space = "physical_line"; return rows; }],
    ["unverified source content", rows => { rows[1].content_source = "file"; return rows; }],
    ["mismatched line alias", rows => { rows[1].line = 42; return rows; }],
    ["unbounded neighboring records", rows => [archiveMessage(1), ...rows]],
    ["legacy expansion", () => [{ line: 7, content: "PRIVATE_UNVERIFIED_RESPONSE", role: "user" }]],
    ["prose before robot JSON", rows => "PRIVATE_UNVERIFIED_RESPONSE\n" + JSON.stringify(rows)],
  ];
  for (const [name, alter] of invalidResponses) {
    test("rejects an entire unverified archive window: " + name, async () => {
      await isolated(async () => {
        const rows = [archiveMessage(4), archiveMessage(7, "PRIVATE_UNVERIFIED_RESPONSE"), archiveMessage(99)];
        const { runner, calls, probes } = archiveRunner(alter(rows));
        const result = await readHistoryEvidence(input, createTestConfig(), runner);
        expect(result).toMatchObject({ success: false, degraded: { reason: "INVALID_RESPONSE", retryable: false } });
        expect(JSON.stringify(result)).not.toContain("PRIVATE_UNVERIFIED_RESPONSE");
        expect(calls).toHaveLength(1);
        expect(probes).toHaveLength(0);
      });
    });
  }

  for (const [reason, error] of [
    ["UPGRADE_REQUIRED", Object.assign(new Error("unexpected argument '--message-index' PRIVATE_DIAGNOSTIC"), { code: 2 })],
    ["CASS_UNAVAILABLE", Object.assign(new Error("PRIVATE_DIAGNOSTIC"), { code: "ENOENT" })],
    ["TIMEOUT", Object.assign(new Error("PRIVATE_DIAGNOSTIC"), { killed: true, signal: "SIGKILL" })],
    ["OUTPUT_LIMIT", Object.assign(new Error("PRIVATE_DIAGNOSTIC"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })],
    ["NOT_FOUND", Object.assign(new Error("PRIVATE_DIAGNOSTIC"), { code: 4 })],
    ["AMBIGUOUS_SESSION", new Error("ambiguous_source: multiple archived conversations PRIVATE_DIAGNOSTIC")],
    ["READ_FAILED", new Error("PRIVATE_DIAGNOSTIC")],
  ] as const) {
    test("reports an actionable bounded read failure without echoing diagnostics: " + reason, async () => {
      await isolated(async () => {
        const { runner, calls, probes } = archiveRunner([], error);
        const result = await readHistoryEvidence(input, createTestConfig(), runner);
        expect(result).toMatchObject({ success: false, degraded: { reason } });
        if (result.success) throw new Error("Expected the archive read to fail");
        expect(result.degraded.suggestedFix.length).toBeGreaterThan(0);
        expect(JSON.stringify(result)).not.toContain("PRIVATE_DIAGNOSTIC");
        expect(calls).toHaveLength(1);
        if (reason === "CASS_UNAVAILABLE") {
          expect(probes).toHaveLength(4);
          for (const [, args, options] of probes) {
            expect(args).toEqual(["--version"]);
            expect(options).toEqual({ stdio: "pipe", timeout: 2000 });
          }
        } else {
          expect(probes).toHaveLength(0);
        }
      });
    });
  }

  test("the canonical decoder refuses unsupported request bounds before subprocess execution", async () => {
    const { runner, calls } = archiveRunner([archiveMessage(7)]);
    await expect(cassExpandMessages({ sessionPath: "/archive/a", messageIndex: 7, contextMessages: 101 }, "cass", runner))
      .rejects.toBeInstanceOf(CassMessageReadError);
    await expect(cassExpandMessages({ sessionPath: "/archive/a", messageIndex: 7 }, "cass", runner, 31))
      .rejects.toBeInstanceOf(CassMessageReadError);
    expect(calls).toHaveLength(0);
  });
});
