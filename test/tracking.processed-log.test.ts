import { describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getProcessedLogPath, ProcessedLog } from "../src/tracking.js";
import { formatRemoteSessionReference } from "../src/utils.js";

async function createTmpDir(prefix = "tracking-test-") {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("getProcessedLogPath", () => {
  it("uses global path when workspace not provided", () => {
    const p = getProcessedLogPath();
    expect(p.endsWith(path.join(".cass-memory", "reflections", "global.processed.log"))).toBeTrue();
  });

  it("hashes workspace path into ws-<hash>.processed.log", () => {
    const p = getProcessedLogPath("/tmp/my-workspace");
    expect(p.includes("ws-")).toBeTrue();
    expect(p.endsWith(".processed.log")).toBeTrue();
  });
});

describe("ProcessedLog", () => {
  it("preserves remote host identity across durable completion log reloads", async () => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "remote.processed.log");
    const local = path.join(dir, "shared.jsonl");
    const first = formatRemoteSessionReference("peer-a", local);
    const second = formatRemoteSessionReference("peer-b", local);
    const log = new ProcessedLog(logPath);
    for (const sessionPath of [local, first, second]) {
      await log.append({ sessionPath, processedAt: "2026-12-01T00:00:00Z", deltasGenerated: 0 });
    }
    const loaded = new ProcessedLog(logPath);
    await loaded.load();
    expect([...loaded.getProcessedPaths()].sort()).toEqual([local, first, second].sort());
    for (const sessionPath of [local, first, second]) expect(loaded.has(sessionPath)).toBe(true);
  });

  it("retains frozen remote ownership through compaction and fails on corrupt ownership", async () => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "remote.processed.log");
    const reference = formatRemoteSessionReference("peer", "/sessions/chat.jsonl");
    const remoteReflection = {
      sourceWorkspace: formatRemoteSessionReference("peer", "/project"),
      destinationWorkspace: dir, globalPlaybookPath: path.join(dir, "playbook.yaml"),
      repoPlaybookPath: null, projectRoot: dir, projectRuleRouting: "scoped" as const,
    };
    const log = new ProcessedLog(logPath);
    await log.append({ sessionPath: reference, processedAt: "2026-12-02T00:00:00Z", deltasGenerated: 1,
      recordCount: 2, totalRecordCount: 4, remoteReflection });
    const loaded = new ProcessedLog(logPath);
    await loaded.load();
    await loaded.save();
    const compacted = new ProcessedLog(logPath);
    await compacted.load();
    expect(compacted.get(reference)?.remoteReflection).toEqual(remoteReflection);
    await fs.appendFile(logPath, JSON.stringify({ sessionPath: reference,
      remoteReflection: { ...remoteReflection, destinationWorkspace: null } }) + "\n");
    await expect(new ProcessedLog(logPath).load()).rejects.toThrow("invalid remote reflection ownership");
  });

  it("saves and reloads entries round-trip", async () => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "log.processed.log");

    const log = new ProcessedLog(logPath);
    log.add({
      sessionPath: "s1",
      processedAt: "2025-12-01T00:00:00Z",
      diaryId: "d1",
      deltasGenerated: 3,
    });
    log.add({ sessionPath: "s2", processedAt: "2025-12-02T00:00:00Z", deltasGenerated: 0 });
    await log.save();

    const loaded = new ProcessedLog(logPath);
    await loaded.load();

    expect(loaded.has("s1")).toBeTrue();
    expect(loaded.has("s2")).toBeTrue();
    expect(loaded.getProcessedPaths().size).toBe(2);
  });

  it("ignores malformed lines and continues loading", async () => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "log.processed.log");

    const content = [
      "# header",
      "-\ts1\t2025-12-01T00:00:00Z\t1\t0",
      "malformed line with no tabs",
      "-\ts2\t2025-12-02T00:00:00Z\t0\t0",
      "", // empty line should be skipped
    ].join("\n");
    await fs.writeFile(logPath, content, "utf-8");

    const log = new ProcessedLog(logPath);
    await log.load();

    // Use has() which normalizes paths internally
    expect(log.has("s1")).toBeTrue();
    expect(log.has("s2")).toBeTrue();
    expect(log.getProcessedPaths().size).toBe(2);
  });

  it("adds entries and reports has()/getProcessedPaths()", async () => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "log.processed.log");
    const log = new ProcessedLog(logPath);

    log.add({ sessionPath: "a", processedAt: "t1", deltasGenerated: 1 });
    log.add({ sessionPath: "b", processedAt: "t2", deltasGenerated: 0 });

    // has() normalizes paths internally, so relative paths work
    expect(log.has("a")).toBeTrue();
    expect(log.has("c")).toBeFalse();
    // getProcessedPaths() returns normalized (absolute) paths
    expect(log.getProcessedPaths().size).toBe(2);
    // The paths should be normalized versions of "a" and "b"
    expect(log.getProcessedPaths().has(path.resolve("a"))).toBeTrue();
    expect(log.getProcessedPaths().has(path.resolve("b"))).toBeTrue();
  });
});
