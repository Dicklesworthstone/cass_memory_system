import { describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { classifySessionForReflection, getProcessedLogPath, ProcessedLog } from "../src/tracking.js";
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
  it.each(["ordinary", "committed"])("preserves the exact consumed prefix through %s reload, failure, and compaction", async (kind) => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "prefix.processed.log");
    const sessionPath = path.join(dir, "prefix.jsonl");
    const owner = path.join(dir, "playbook.yaml");
    const recordPrefixHash = "a".repeat(64);
    const entry = {
      sessionPath, processedAt: "2026-12-02T00:00:00Z", deltasGenerated: 1,
      recordCount: 2, totalRecordCount: 4, lastRecordHash: "b".repeat(16), recordPrefixHash,
    };
    const log = new ProcessedLog(logPath);
    if (kind === "committed") await log.appendCommittedBatch(owner, "prefix-commit", [entry]);
    else await log.append(entry);

    const loaded = new ProcessedLog(logPath);
    await loaded.load();
    expect(loaded.get(sessionPath)?.recordPrefixHash).toBe(recordPrefixHash);
    await loaded.append({
      ...loaded.get(sessionPath)!, status: "failed", failures: 1,
      lastError: "Unfinished transcript was rewritten",
    });
    const failed = new ProcessedLog(logPath);
    await failed.load();
    expect(failed.get(sessionPath)?.recordPrefixHash).toBe(recordPrefixHash);
    expect(failed.get(sessionPath)?.recordCount).toBe(2);

    await failed.save();
    const compacted = new ProcessedLog(logPath);
    await compacted.load();
    expect(compacted.get(sessionPath)).toEqual({
      ...entry, status: "failed", failures: 1, lastError: "Unfinished transcript was rewritten",
    });
    if (kind === "committed") expect(compacted.hasCommittedBatch(owner, "prefix-commit")).toBe(true);
  });

  it.each(["", "not-a-hash", "a".repeat(63), null, 17])("fails closed on an invalid consumed-prefix hash: %s", async (recordPrefixHash) => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "invalid-prefix.processed.log");
    await fs.writeFile(logPath, JSON.stringify({
      sessionPath: path.join(dir, "session.jsonl"), processedAt: "2026-12-02T00:00:00Z",
      deltasGenerated: 1, recordCount: 2, totalRecordCount: 4, recordPrefixHash,
    }) + "\n");
    await expect(new ProcessedLog(logPath).load()).rejects.toThrow("invalid transcript prefix boundary");
  });

  it("preserves deferred feedback through append, compaction, and model availability changes", async () => {
    const dir = await createTmpDir();
    const logPath = path.join(dir, "deferred.processed.log");
    const sessionPath = path.join(dir, "deferred.jsonl");
    const marker = { reason: "llm-disabled" as const, feedbackRecordCount: 4, feedbackPrefixHash: "a".repeat(64) };
    const log = new ProcessedLog(logPath);
    await log.append({ sessionPath, processedAt: "2026-12-02T00:00:00Z", deltasGenerated: 0,
      recordCount: 1, totalRecordCount: 4, deferredReflection: marker });
    const loaded = new ProcessedLog(logPath);
    await loaded.load();
    expect(loaded.get(sessionPath)?.deferredReflection).toEqual(marker);
    expect(loaded.has(sessionPath)).toBe(false);
    expect(loaded.getProcessedPaths().has(sessionPath)).toBe(false);
    await loaded.save();
    const compacted = new ProcessedLog(logPath);
    await compacted.load();
    const saved = compacted.get(sessionPath)!;
    expect(saved.deferredReflection).toEqual(marker);
    const retry = { maxFailures: 3, cooldownMs: 0 };
    expect(classifySessionForReflection(saved, {}, retry, Date.now(), true)).toBe("skip");
    expect(classifySessionForReflection(saved, {}, retry, Date.now(), false)).toBe("grown");
    expect(classifySessionForReflection({ ...saved, totalRecordCount: 5 }, {}, retry, Date.now(), true)).toBe("grown");
    await fs.appendFile(logPath, JSON.stringify({ sessionPath, deferredReflection: {
      reason: "llm-disabled", feedbackRecordCount: 4,
    } }) + "\n");
    await expect(new ProcessedLog(logPath).load()).rejects.toThrow("invalid deferred reflection boundary");
  });

  it("does not reinterpret historical zero-delta completion as deferred extraction", async () => {
    const dir = await createTmpDir();
    const log = new ProcessedLog(path.join(dir, "legacy.processed.log"));
    await log.append({ sessionPath: "old-session", processedAt: "2025-12-01T00:00:00Z", deltasGenerated: 0,
      recordCount: 4, totalRecordCount: 4 });
    const saved = log.get("old-session")!;
    expect(log.has("old-session")).toBe(true);
    expect(saved.deferredReflection).toBeUndefined();
    expect(classifySessionForReflection(saved, {}, { maxFailures: 3, cooldownMs: 0 }, Date.now(), false)).toBe("skip");
  });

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
