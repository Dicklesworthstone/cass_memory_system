import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { mkdir, readFile, readdir, realpath, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.js";
import { DIARY_RECORD_LIMITS, findDiariesBySessions, findDiaryBySession, loadAllDiaries, loadDiary, readDiaryEntry, recordDiary, searchDiaries } from "../src/diary.js";
import { getProcessedLogPath } from "../src/tracking.js";
import type { DiaryEntry } from "../src/types.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { withTempDir } from "./helpers/index.js";
import { withTempCassHome } from "./helpers/temp.js";

const makeDiary = (overrides: Partial<DiaryEntry>): DiaryEntry => ({
  id: overrides.id ?? "d-1",
  sessionPath: overrides.sessionPath ?? "/sessions/s1.jsonl",
  timestamp: overrides.timestamp ?? new Date().toISOString(),
  agent: overrides.agent ?? "cursor",
  workspace: overrides.workspace,
  status: overrides.status ?? "success",
  accomplishments: overrides.accomplishments ?? [],
  decisions: overrides.decisions ?? [],
  challenges: overrides.challenges ?? [],
  preferences: overrides.preferences ?? [],
  keyLearnings: overrides.keyLearnings ?? [],
  relatedSessions: overrides.relatedSessions ?? [],
  tags: overrides.tags ?? [],
  searchAnchors: overrides.searchAnchors ?? [],
});

describe("agent-authored diary recording", () => {
  async function project(directory: string, patterns: string[] = []) {
    await mkdir(path.join(directory, ".git"), { recursive: true });
    await mkdir(path.join(directory, ".cass"), { recursive: true });
    await writeFile(path.join(directory, ".cass", "config.json"), JSON.stringify({ sanitization: { extraPatterns: patterns } }));
    return realpath(directory);
  }
  const observation = {
    agent: "claude_code", status: "mixed",
    accomplishments: ["Added compatibility reads"], decisions: ["Deploy readers before writers"],
    challenges: ["Older workers still reject the new format"], preferences: ["Keep deployments reversible"],
    keyLearnings: ["Quorum migration needs a compatibility window"], tags: ["migration"],
  };

  test("saves all fields with default sanitization, then searches and reopens without a transcript", async () => {
    await withTempCassHome(async env => {
      const workspace = await project(path.join(env.home, "project"));
      const other = await project(path.join(env.home, "other"));
      await writeFile(env.configPath, JSON.stringify({ diaryDir: env.diaryDir, cassPath: "/cass-must-not-run" }));
      const recorded = await recordDiary(observation, { workspace, session: "sessions/missing.jsonl" });
      expect(recorded).toMatchObject({ success: true, action: "created", dryRun: false, diary: {
        ...observation, agent: "claude", statusSource: "agent", workspace,
        sessionPath: path.join(workspace, "sessions/missing.jsonl"),
      } });
      expect(recorded.diary).not.toHaveProperty("sourcePolicyWorkspaces");
      expect(recorded.diary).not.toHaveProperty("recording");
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const found = await searchDiaries("quorum migration", config, { workspace, limit: 10 });
      expect(found.hits.map(hit => hit.diaryId)).toEqual([recorded.diaryId]);
      const hit = found.hits[0];
      const opened = await readDiaryEntry(hit.diaryId, config, { workspace, timestamp: hit.timestamp,
        storageKey: hit.storageKey, policyBindings: hit.diaryPolicyWorkspaces });
      expect(opened).toMatchObject({ success: true, truncated: false, diary: recorded.diary });
      expect(await readDiaryEntry(recorded.diaryId, config, { workspace: other }))
        .toMatchObject({ success: false, degraded: { reason: "WORKSPACE_MISMATCH" } });
      expect(await stat(env.playbookPath).catch(() => null)).toBeNull();
    });
  });

  test("serializes concurrent retries, preserves bytes and timestamp, and keeps changed observations", async () => {
    await withTempCassHome(async env => {
      const workspace = await project(path.join(env.home, "project"));
      const options = { workspace, session: "handoff.jsonl" };
      const results = await Promise.all(Array.from({ length: 3 }, () => recordDiary(observation, options)));
      expect(results.filter(result => result.action === "created")).toHaveLength(1);
      expect(new Set(results.map(result => result.diaryId)).size).toBe(1);
      expect(new Set(results.map(result => result.diary.timestamp)).size).toBe(1);
      const filename = path.join(env.diaryDir, results[0].diaryId + ".json");
      const original = await readFile(filename, "utf8");
      const before = await stat(filename);
      const replay = await recordDiary({ ...observation, agent: "claude" }, { ...options, workspace: workspace + "/.", session: "./handoff.jsonl" });
      expect(replay).toMatchObject({ action: "existing", diaryId: results[0].diaryId, diary: { timestamp: results[0].diary.timestamp } });
      expect(await readFile(filename, "utf8")).toBe(original);
      expect((await stat(filename)).mtimeMs).toBe(before.mtimeMs);
      const changed = await recordDiary({ ...observation, challenges: ["Workers now accept the new schema"] }, options);
      expect(changed.action).toBe("created");
      expect(changed.diaryId).not.toBe(replay.diaryId);
      expect((await readdir(env.diaryDir)).filter(name => name.endsWith(".json"))).toHaveLength(2);
      expect(await readFile(filename, "utf8")).toBe(original);
    });
  });

  test("previews stable identities without creating storage or rewriting saved observations", async () => {
    await withTempCassHome(async env => {
      const workspace = await project(path.join(env.home, "project"));
      const directory = path.join(env.home, "not-created", "diary");
      await writeFile(env.configPath, JSON.stringify({ diaryDir: directory }));
      const options = { workspace, session: "future.jsonl" };
      const preview = await recordDiary(observation, { ...options, dryRun: true });
      expect(preview).toMatchObject({ action: "preview", dryRun: true });
      expect(await stat(path.dirname(directory)).catch(() => null)).toBeNull();
      const created = await recordDiary(observation, options);
      expect(created.diaryId).toBe(preview.diaryId);
      const filename = path.join(directory, created.diaryId + ".json");
      const bytes = await readFile(filename, "utf8");
      const repeated = await recordDiary(observation, { ...options, dryRun: true });
      expect(repeated).toMatchObject({ action: "existing", dryRun: true, diary: { timestamp: created.diary.timestamp } });
      expect(await readFile(filename, "utf8")).toBe(bytes);
    });
  });

  test("confirms durability after an interrupted publication without rewriting the saved observation", async () => {
    await withTempCassHome(async env => {
      const workspace = await project(path.join(env.home, "project"));
      const options = { workspace, session: "interrupted.jsonl" };
      const preview = await recordDiary(observation, { ...options, dryRun: true });
      const filename = path.join(await realpath(env.diaryDir), preview.diaryId + ".json");
      const rename = fs.rename;
      let faults = 0;
      let failure: unknown;
      try {
        fs.rename = async (...args: Parameters<typeof fs.rename>) => {
          await rename(...args);
          if (String(args[1]) === filename) {
            faults++;
            throw Object.assign(new Error("PRIVATE_STORAGE_DIAGNOSTIC"), { code: "EIO" });
          }
        };
        try { await recordDiary(observation, options); } catch (error) { failure = error; }
      } finally { fs.rename = rename; }
      expect(faults).toBe(1);
      expect(failure).toMatchObject({ code: "WRITE_FAILED", persistence: "unknown" });
      expect(String(failure)).not.toContain("PRIVATE_STORAGE_DIAGNOSTIC");
      const bytes = await readFile(filename, "utf8");
      const saved = JSON.parse(bytes);
      const before = await stat(filename);
      const open = fs.open;
      const flushed = new Set<string>();
      let retry: Awaited<ReturnType<typeof recordDiary>>;
      try {
        fs.open = async (...args: Parameters<typeof fs.open>) => {
          const handle = await open(...args);
          const sync = handle.sync.bind(handle);
          handle.sync = async () => { await sync(); flushed.add(String(args[0])); };
          return handle;
        };
        retry = await recordDiary(observation, options);
      } finally { fs.open = open; }
      expect(retry!).toMatchObject({ action: "existing", diaryId: preview.diaryId, diary: { timestamp: saved.timestamp } });
      expect(flushed.has(filename)).toBe(true);
      if (process.platform !== "win32") expect(flushed.has(path.dirname(filename))).toBe(true);
      expect(await readFile(filename, "utf8")).toBe(bytes);
      expect((await stat(filename)).mtimeMs).toBe(before.mtimeMs);
    });
  });

  test("rejects malformed and oversized input before creating observations", async () => {
    await withTempCassHome(async env => {
      const workspace = await project(path.join(env.home, "project"));
      const options = { workspace, session: "missing.jsonl" };
      for (const input of [null, [], {}, { tags: ["tag-only"] }, { decisions: [" "] },
        { decisions: [3] }, { decisions: ["x"], id: "unsafe" },
        { decisions: ["x".repeat(DIARY_RECORD_LIMITS.maxItemChars + 1)] },
        { decisions: Array.from({ length: 101 }, () => "observation") },
        { decisions: Array.from({ length: 11 }, () => "x".repeat(4000)) }]) {
        await expect(recordDiary(input, options)).rejects.toMatchObject({ code: "INVALID_INPUT", persistence: "unchanged" });
      }
      for (const changed of [{ session: "" }, { session: "cass-remote://host/%2Fsession" },
        { session: "https://example.com/session" }, { dryRun: "true" }, { workspace: path.join(env.home, "missing") }]) {
        await expect(recordDiary(observation, { ...options, ...changed } as any))
          .rejects.toMatchObject({ code: "INVALID_INPUT", persistence: "unchanged" });
      }
      expect(await readdir(env.diaryDir)).toEqual([]);
    });
  });

  test("checks ownership beyond the metadata prefix and rejects incomplete structured sources", async () => {
    await withTempCassHome(async env => {
      const workspace = await project(path.join(env.home, "project"));
      const other = await project(path.join(env.home, "other"));
      const session = path.join(workspace, "recorded.jsonl");
      await writeFile(session, JSON.stringify({ role: "user", content: "x".repeat(70_000) }) + "\n" +
        JSON.stringify({ type: "session_meta", payload: { cwd: other } }) + "\n");
      await expect(recordDiary(observation, { workspace, session }))
        .rejects.toMatchObject({ code: "WORKSPACE_MISMATCH", persistence: "unchanged" });
      await writeFile(session, JSON.stringify({ cwd: workspace }) + "\n{PRIVATE_INCOMPLETE");
      await expect(recordDiary(observation, { workspace, session }))
        .rejects.toMatchObject({ code: "READ_FAILED", persistence: "unchanged" });
      expect(await readdir(env.diaryDir)).toEqual([]);
    });
  });
});

describe("recorded diary provenance", () => {
  test("retains caller policies across reads and retries without rewriting saved evidence", async () => {
    await withTempCassHome(async env => {
      const cwd = process.cwd();
      const workspace = path.join(env.home, "project");
      const caller = path.join(env.home, "original-caller");
      const policy = async (directory: string, patterns: string[]) => {
        await mkdir(path.join(directory, ".git"), { recursive: true });
        await mkdir(path.join(directory, ".cass"), { recursive: true });
        await writeFile(path.join(directory, ".cass", "config.json"), JSON.stringify({ sanitization: { extraPatterns: patterns } }));
      };
      await policy(workspace, ["PROJECT_PRIVATE"]);
      await policy(caller, ["CALLER_PRIVATE"]);
      const input = { keyLearnings: ["Quorum PROJECT_PRIVATE CALLER_PRIVATE FUTURE_PRIVATE"] };
      const options = { workspace, session: "absent.jsonl" };
      let recorded: Awaited<ReturnType<typeof recordDiary>>;
      try { process.chdir(caller); recorded = await recordDiary(input, options); }
      finally { process.chdir(cwd); }
      const filename = path.join(env.diaryDir, recorded!.diaryId + ".json");
      const original = await readFile(filename, "utf8");
      expect(original).not.toContain("PROJECT_PRIVATE");
      expect(original).not.toContain("CALLER_PRIVATE");
      await policy(caller, ["CALLER_PRIVATE", "FUTURE_PRIVATE"]);
      const replay = await recordDiary(input, options);
      expect(replay).toMatchObject({ action: "existing", diaryId: recorded!.diaryId,
        diary: { timestamp: recorded!.diary.timestamp, statusSource: "agent" } });
      expect(JSON.stringify(replay)).not.toContain("FUTURE_PRIVATE");
      expect(JSON.stringify(replay)).not.toContain(caller);
      expect(await readFile(filename, "utf8")).toBe(original);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const found = await searchDiaries("quorum", config, { workspace, limit: 10 });
      const hit = found.hits[0];
      expect(hit.diaryId).toBe(recorded!.diaryId);
      const opened = await readDiaryEntry(hit.diaryId, config, { workspace,
        storageKey: hit.storageKey, timestamp: hit.timestamp, policyBindings: hit.diaryPolicyWorkspaces });
      expect(opened.success).toBe(true);
      expect(JSON.stringify(opened)).not.toContain("FUTURE_PRIVATE");
      expect(JSON.stringify(opened)).not.toContain(caller);
      expect((await searchDiaries("FUTURE_PRIVATE", config, { workspace, limit: 10 })).hits).toEqual([]);
    });
  });

  test("refuses changed or invalid stored observations instead of replacing them", async () => {
    await withTempCassHome(async env => {
      const workspace = env.home;
      const input = { decisions: ["Keep the old reader during migration"] };
      const options = { workspace, session: "one.jsonl" };
      const recorded = await recordDiary(input, options);
      const filename = path.join(env.diaryDir, recorded.diaryId + ".json");
      const changed = { ...JSON.parse(await readFile(filename, "utf8")), decisions: ["An external edit"] };
      const bytes = JSON.stringify(changed);
      await writeFile(filename, bytes);
      await expect(recordDiary(input, options)).rejects.toMatchObject({ code: "IDENTITY_MISMATCH", persistence: "unchanged" });
      expect(await readFile(filename, "utf8")).toBe(bytes);
      const preview = await recordDiary(input, { workspace, session: "two.jsonl", dryRun: true });
      await writeFile(path.join(env.diaryDir, preview.diaryId + ".json"), "{PRIVATE_INVALID");
      await expect(recordDiary(input, { workspace, session: "two.jsonl" }))
        .rejects.toMatchObject({ code: "READ_FAILED", persistence: "unchanged" });
    });
  });
});

describe("saved diary reads", () => {
  async function writePolicy(directory: string, extraPatterns: string[]) {
    await mkdir(path.join(directory, ".git"), { recursive: true });
    await mkdir(path.join(directory, ".cass"), { recursive: true });
    await writeFile(path.join(directory, ".cass", "config.json"), JSON.stringify({ sanitization: { extraPatterns } }));
  }

  test("opens an old search result by exact ID with every working-memory section", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await writePolicy(workspace, []);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const entry = makeDiary({
        id: "diary-old", timestamp: "2000-01-01T00:00:00Z", workspace,
        accomplishments: ["Completed the migration"], decisions: ["Keep both schema versions during rollout"],
        challenges: ["Old workers still read the earlier format"], preferences: ["Deploy the compatibility reader first"],
        keyLearnings: ["Quorum migration needs staggered readers. " + "Retain historical details. ".repeat(40)],
        tags: ["migration"], searchAnchors: ["quorum rollout"],
      });
      const saved = path.join(env.diaryDir, "2000-01-01-historical-summary.json");
      await writeFile(saved, JSON.stringify(entry));
      await utimes(saved, new Date(entry.timestamp), new Date(entry.timestamp));
      for (let i = 0; i < 105; i++) {
        const newer = makeDiary({ id: `new-${i}`, workspace, sessionPath: `/sessions/new-${i}.jsonl` });
        await writeFile(path.join(env.diaryDir, newer.id + ".json"), JSON.stringify(newer));
      }
      expect((await loadAllDiaries(env.diaryDir)).some(diary => diary.id === entry.id)).toBe(false);
      const found = await searchDiaries("quorum migration", config, { workspace, limit: 1 });
      expect(found.hits).toHaveLength(1);
      expect(found.hits[0].kind).toBe("diary");
      expect(found.hits[0].snippet.length).toBeLessThan(entry.keyLearnings[0].length);
      const result = await readDiaryEntry(found.hits[0].diaryId, config, {
        workspace, timestamp: found.hits[0].timestamp, storageKey: found.hits[0].storageKey,
        policyBindings: found.hits[0].diaryPolicyWorkspaces,
      });
      expect(result).toMatchObject({ success: true, kind: "diary_summary", diary: entry, truncated: false });
      if (!result.success) throw new Error("Expected an available diary");
      expect(result.truncation.returnedChars).toBe(result.truncation.totalChars);
      expect(result.truncation.omittedItems).toBe(0);
      expect(result.diary.keyLearnings[0]).toBe(entry.keyLearnings[0]);
    });
  });

  test("rejects path lookups, malformed limits and coerced selectors before reading", async () => {
    const config = { ...DEFAULT_CONFIG, diaryDir: "/unavailable/diaries" };
    const options = { workspace: process.cwd() };
    for (const id of ["", "../secret", "/secret", "diary.json", "a\\b", " padded ", "a\0b", 12, null]) {
      expect(await readDiaryEntry(id as any, config, options)).toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
    }
    for (const maxChars of [0, -1, 50001, 1.5, NaN, Infinity, "12", null]) {
      expect(await readDiaryEntry("safe", config, { ...options, maxChars: maxChars as any }))
        .toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
    }
    for (const invalid of [
      { workspace: "" }, { workspace: 3 }, { workspace: null }, { workspace: "cass-remote://peer/%2Fproject" },
      { workspace: "https://example.com/project" }, { storageKey: "../secret" }, { storageKey: 42 },
      { timestamp: "not-a-date" }, { timestamp: 123 }, { sessionPath: {} }, { sessionPath: "a\0b" },
    ]) {
      expect(await readDiaryEntry("safe", config, { ...options, ...invalid } as any))
        .toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
    }
  });

  test("does not redirect mismatched files, stale timestamps, or conflicting session identities", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await writePolicy(workspace, []);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const diary = makeDiary({ id: "exact", workspace, keyLearnings: ["Quorum migration"] });
      await writeFile(path.join(env.diaryDir, "exact.json"), JSON.stringify(diary));
      await writeFile(path.join(env.diaryDir, "alias.json"), JSON.stringify(diary));
      for (const [id, extra] of [
        ["alias", {}], ["exact", { timestamp: "2000-01-01T00:00:00Z" }],
        ["exact", { sessionPath: "/sessions/different.jsonl" }],
      ] as const) {
        expect(await readDiaryEntry(id, config, { workspace, ...extra }))
          .toMatchObject({ success: false, degraded: { reason: "IDENTITY_MISMATCH" } });
      }
      expect(await readDiaryEntry("missing", config, { workspace }))
        .toMatchObject({ success: false, degraded: { reason: "NOT_FOUND" } });
      const found = await searchDiaries("quorum", config, { workspace, limit: 10 });
      expect(found.partial).toBe(false);
      expect(found.hits.map(hit => hit.diaryId)).toEqual(["exact"]);
    });
  });

  test("keeps an alias hit bound to its file and resolves legacy ID ambiguity explicitly", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await writePolicy(workspace, []);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const canonical = makeDiary({ id: "shared", workspace, keyLearnings: ["Canonical entry"] });
      const imported = makeDiary({ id: "shared", workspace, sessionPath: "/sessions/earlier.jsonl", keyLearnings: ["Quorum migration alias"] });
      await writeFile(path.join(env.diaryDir, "shared.json"), JSON.stringify(canonical));
      await writeFile(path.join(env.diaryDir, "2020-import.json"), JSON.stringify(imported));
      const found = await searchDiaries("quorum migration alias", config, { workspace, limit: 1 });
      const hit = found.hits[0];
      expect(hit.diaryId).toBe("shared");
      const selected = await readDiaryEntry(hit.diaryId, config, { workspace, storageKey: hit.storageKey, timestamp: hit.timestamp });
      expect(selected).toMatchObject({ success: true, diary: { keyLearnings: imported.keyLearnings, sessionPath: imported.sessionPath } });
      expect(await readDiaryEntry("shared", config, { workspace }))
        .toMatchObject({ success: true, diary: { keyLearnings: canonical.keyLearnings } });

      await writeFile(path.join(env.diaryDir, "first-legacy.json"), JSON.stringify(makeDiary({ id: "legacy", workspace })));
      expect(await readDiaryEntry("legacy", config, { workspace })).toMatchObject({ success: true, diary: { id: "legacy" } });
      await writeFile(path.join(env.diaryDir, "second-legacy.json"), JSON.stringify(makeDiary({ id: "legacy", workspace })));
      expect(await readDiaryEntry("legacy", config, { workspace }))
        .toMatchObject({ success: false, degraded: { reason: "AMBIGUOUS_ID" } });

      // A selected old hit and canonical direct reads do not depend on the
      // fallback's content-scan cap or unrelated invalid files.
      for (let i = 0; i < 520; i++) await writeFile(path.join(env.diaryDir, `unrelated-${i}.json`), "{ invalid");
      expect(await readDiaryEntry(hit.diaryId, config, { workspace, storageKey: hit.storageKey, timestamp: hit.timestamp }))
        .toMatchObject({ success: true, diary: { keyLearnings: imported.keyLearnings } });
      expect(await readDiaryEntry("shared", config, { workspace })).toMatchObject({ success: true });
    });
  });

  test("requires one unambiguous local checkout owner", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      const other = path.join(env.home, "other");
      await writePolicy(workspace, []);
      await writePolicy(other, []);
      const moved = path.join(env.home, "moved.jsonl");
      await writeFile(moved, JSON.stringify({ cwd: other }));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const entries = [
        makeDiary({ id: "other", workspace: other }),
        makeDiary({ id: "unknown" }),
        makeDiary({ id: "moved", workspace, sessionPath: moved }),
        makeDiary({ id: "remote", workspace, sessionPath: formatRemoteSessionReference("peer", "/session.jsonl") }),
      ];
      for (const diary of entries) {
        await writeFile(path.join(env.diaryDir, diary.id + ".json"), JSON.stringify(diary));
        const result = await readDiaryEntry(diary.id, config, { workspace });
        expect(result).toMatchObject({ success: false, degraded: { reason: "WORKSPACE_MISMATCH" } });
        expect(JSON.stringify(result)).not.toContain(env.home);
      }
    });
  });

  test("refuses invalid, oversized and linked storage without leaking parse contents", async () => {
    await withTempCassHome(async env => {
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const source = path.join(env.home, "external.json");
      await writeFile(source, JSON.stringify(makeDiary({ id: "linked", workspace: env.home })));
      await symlink(source, path.join(env.diaryDir, "linked.json"));
      await writeFile(path.join(env.diaryDir, "broken.json"), "{SECRET_UNPARSED");
      await writeFile(path.join(env.diaryDir, "oversized.json"), JSON.stringify(makeDiary({ id: "oversized", keyLearnings: ["x".repeat(513 * 1024)] })));
      for (const id of ["linked", "broken", "oversized"]) {
        const result = await readDiaryEntry(id, config, { workspace: env.home });
        expect(result).toMatchObject({ success: false, degraded: { reason: "READ_FAILED" } });
        expect(JSON.stringify(result)).not.toContain("SECRET_UNPARSED");
        expect(JSON.stringify(result)).not.toContain(env.home);
      }
    });
  });

  test("reapplies current and related source policies to complete fields before truncating", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      const relatedWorkspace = path.join(env.home, "related");
      await writePolicy(workspace, ["PROJECT_SECRET", "^spanning-secret[\\s\\S]*secret-end$"]);
      await writePolicy(relatedWorkspace, ["RELATED_SECRET"]);
      const relatedPath = path.join(env.home, "related.jsonl");
      await writeFile(relatedPath, JSON.stringify({ cwd: relatedWorkspace }));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir,
        sanitization: { ...DEFAULT_CONFIG.sanitization, extraPatterns: ["CALLER_SECRET"] } };
      const diary = makeDiary({ id: "private", workspace, agent: "CALLER_SECRET",
        sessionPath: "/sessions/PROJECT_SECRET.jsonl",
        keyLearnings: ["spanning-secret " + "x".repeat(1000) + " secret-end"],
        decisions: ["PROJECT_SECRET"], accomplishments: ["RELATED_SECRET"], tags: ["CALLER_SECRET"],
        searchAnchors: ["RELATED_SECRET"], preferences: ["PROJECT_SECRET"], challenges: ["CALLER_SECRET"],
        relatedSessions: [{ sessionPath: relatedPath, agent: "RELATED_SECRET", relevanceScore: 1, snippet: "CALLER_SECRET PROJECT_SECRET RELATED_SECRET" }],
      });
      await writeFile(path.join(env.diaryDir, "private.json"), JSON.stringify(diary));
      const small = await readDiaryEntry("private", config, { workspace, maxChars: 10 });
      expect(small).toMatchObject({ success: true, diary: { keyLearnings: ["[REDACTED]"] }, truncated: true,
        truncation: { returnedChars: 10 } });
      const full = await readDiaryEntry("private", config, { workspace });
      expect(full.success).toBe(true);
      const rendered = JSON.stringify(full);
      for (const secret of ["PROJECT_SECRET", "RELATED_SECRET", "CALLER_SECRET", "spanning-secret", "secret-end"]) {
        expect(rendered).not.toContain(secret);
      }
      await writePolicy(relatedWorkspace, ["RELATED_SECRET", "spanning-secret[\\s\\S]*secret-end"]);
      expect((await readDiaryEntry("private", config, { workspace })).success).toBe(true);
      await writeFile(path.join(relatedWorkspace, ".cass", "config.json"), "{");
      expect(await readDiaryEntry("private", config, { workspace, maxChars: 1 }))
        .toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
    });
  });

  test("retains the search caller and rule-source policies when reopening from another checkout", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      const caller = path.join(env.home, "search-caller");
      const ruleSource = path.join(env.home, "rule-source");
      const nextCaller = path.join(env.home, "later-caller");
      await writePolicy(workspace, []);
      await writePolicy(caller, ["CALLER_SECRET"]);
      await writePolicy(ruleSource, ["RULE_SECRET"]);
      await writePolicy(nextCaller, []);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const searchConfig = { ...config, sanitization: { ...config.sanitization, extraPatterns: ["RULE_SECRET"] } };
      for (const id of ["continuity", "cached-policy"]) {
        const diary = makeDiary({ id, workspace, sessionPath: `/sessions/${id}.jsonl`,
          keyLearnings: ["Quorum CALLER_SECRET RULE_SECRET FUTURE_SECRET"] });
        await writeFile(path.join(env.diaryDir, id + ".json"), JSON.stringify(diary));
      }
      const originalCwd = process.cwd();
      try {
        process.chdir(caller);
        const found = await searchDiaries("quorum", searchConfig, {
          workspace, limit: 2, policyWorkspaces: new Map([[ruleSource, ruleSource]]),
        });
        expect(found.hits).toHaveLength(2);
        for (const hit of found.hits) {
          expect(hit.diaryPolicyWorkspaces).toContainEqual({ sha256: createHash("sha256").update(caller).digest("hex") });
          expect(hit.diaryPolicyWorkspaces).toContainEqual({ sha256: createHash("sha256").update(ruleSource).digest("hex") });
          expect(JSON.stringify(hit)).not.toContain(env.home);
          expect(hit.snippet).not.toContain("CALLER_SECRET");
          expect(hit.snippet).not.toContain("RULE_SECRET");
        }
        const hit = found.hits.find(value => value.diaryId === "continuity")!;
        process.chdir(nextCaller);
        const saved = { workspace, storageKey: hit.storageKey, timestamp: hit.timestamp,
          policyBindings: hit.diaryPolicyWorkspaces };
        expect(await readDiaryEntry(hit.diaryId, config, saved))
          .toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
        const options = { ...saved, policyWorkspaces: [caller, ruleSource] };
        const reopened = await readDiaryEntry(hit.diaryId, config, options);
        expect(reopened).toMatchObject({ success: true, diary: {
          keyLearnings: ["Quorum [REDACTED] [REDACTED] FUTURE_SECRET"],
        } });
        await writePolicy(ruleSource, ["RULE_SECRET", "FUTURE_SECRET"]);
        const refreshed = await readDiaryEntry(hit.diaryId, config, options);
        expect(refreshed).toMatchObject({ success: true, diary: {
          keyLearnings: ["Quorum [REDACTED] [REDACTED] [REDACTED]"],
        } });
        await writeFile(path.join(caller, ".cass", "config.json"), "{PRIVATE_INVALID_POLICY");
        const unavailable = await readDiaryEntry(hit.diaryId, config, { ...options, maxChars: 1 });
        expect(unavailable).toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
        expect(JSON.stringify(unavailable)).not.toContain(caller);
        expect(JSON.stringify(unavailable)).not.toContain("PRIVATE_INVALID_POLICY");
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  test("keeps protected source directories opaque and requires their exact policy binding on reopen", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      const caller = path.join(env.home, "private-caller");
      const nextCaller = path.join(env.home, "later-caller");
      const primaryWorkspace = path.join(workspace, "src");
      const relatedWorkspace = path.join(env.home, "related-source");
      const primaryPath = path.join(env.home, "primary.jsonl");
      const relatedPath = path.join(env.home, "related.jsonl");
      await writePolicy(workspace, []);
      await writePolicy(caller, ["private-caller", "CALLER_SECRET"]);
      await writePolicy(nextCaller, []);
      await writePolicy(relatedWorkspace, ["RELATED_SECRET"]);
      await mkdir(primaryWorkspace, { recursive: true });
      await writeFile(primaryPath, JSON.stringify({ cwd: primaryWorkspace }));
      await writeFile(relatedPath, JSON.stringify({ cwd: relatedWorkspace }));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const diary = makeDiary({ id: "opaque", workspace, sessionPath: primaryPath,
        keyLearnings: ["Quorum CALLER_SECRET RELATED_SECRET"],
        relatedSessions: [{ sessionPath: relatedPath, agent: "cursor", relevanceScore: 1, snippet: "Related lesson RELATED_SECRET" }],
      });
      await writeFile(path.join(env.diaryDir, "opaque.json"), JSON.stringify(diary));
      const originalCwd = process.cwd();
      try {
        process.chdir(caller);
        const found = await searchDiaries("quorum", config, { workspace, limit: 1 });
        expect(found.hits).toHaveLength(1);
        const hit = found.hits[0];
        expect(hit.diaryPolicyWorkspaces).toContainEqual({ sha256: createHash("sha256").update(process.cwd()).digest("hex") });
        expect(hit.diaryPolicyWorkspaces).toContainEqual({ sha256: createHash("sha256").update(primaryWorkspace).digest("hex") });
        expect(hit.diaryPolicyWorkspaces).toContainEqual({ sha256: createHash("sha256").update(relatedWorkspace).digest("hex") });
        expect(JSON.stringify(hit)).not.toContain(env.home);
        expect(JSON.stringify(hit)).not.toContain(caller);
        expect(JSON.stringify(hit)).not.toContain("private-caller");
        const options = { workspace, storageKey: hit.storageKey, timestamp: hit.timestamp,
          policyBindings: hit.diaryPolicyWorkspaces };
        expect(await readDiaryEntry(hit.diaryId, config, options))
          .toMatchObject({ success: true, diary: { keyLearnings: ["Quorum [REDACTED] [REDACTED]"] } });
        process.chdir(nextCaller);
        expect(await readDiaryEntry(hit.diaryId, config, options))
          .toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
        expect(await readDiaryEntry(hit.diaryId, config, { ...options, policyWorkspaces: [workspace] }))
          .toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
        const reopened = await readDiaryEntry(hit.diaryId, config, { ...options, policyWorkspaces: [caller] });
        expect(reopened).toMatchObject({ success: true, diary: { keyLearnings: ["Quorum [REDACTED] [REDACTED]"] } });
        expect(JSON.stringify(reopened)).not.toContain(caller);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  test("bounds source-policy provenance and refuses incomplete or malformed saved-hit bindings", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await writePolicy(workspace, []);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const diary = makeDiary({ id: "many-policies", workspace, keyLearnings: ["Quorum policy check"] });
      await writeFile(path.join(env.diaryDir, diary.id + ".json"), JSON.stringify(diary));
      const policyWorkspaces = new Map(Array.from({ length: 129 }, (_, index) => {
        const source = path.join(env.home, `source-${index}`);
        return [source, source] as const;
      }));
      const found = await searchDiaries("quorum", config, { workspace, limit: 1, policyWorkspaces });
      expect(found.hits).toHaveLength(1);
      expect(found.hits[0].diaryPolicyWorkspaces).toBeNull();
      for (const policyBindings of [undefined, null, [], {}, ["relative"], ["/bad\0path"], ["/" + "x".repeat(4096)],
        [{ sha256: "0".repeat(64) }], [{ sha256: "a".repeat(64), extra: true }], Array(129).fill(workspace)]) {
        expect(await readDiaryEntry(diary.id, config, { workspace, policyBindings }))
          .toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
      }
      for (const supplied of [null, {}, [1], [""], ["bad\0path"], ["x".repeat(4097)],
        ["ssh://host/project"], Array(129).fill(workspace)]) {
        expect(await readDiaryEntry(diary.id, config, {
          workspace, policyBindings: [workspace], policyWorkspaces: supplied as any,
        })).toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
      }
      expect(await readDiaryEntry(diary.id, config, { workspace, policyWorkspaces: [] }))
        .toMatchObject({ success: false, degraded: { reason: "INVALID_INPUT" } });
    });
  });

  test("rejects selectors covered by current source policy without exposing their values", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await writePolicy(workspace, ["^hidden-id$", "^2000-01-01T00:00:00Z$", "^/sessions/hidden.jsonl$"]);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const entries = [makeDiary({ id: "hidden-id", workspace }),
        makeDiary({ id: "visible", workspace, timestamp: "2000-01-01T00:00:00Z", sessionPath: "/sessions/hidden.jsonl" })];
      for (const diary of entries) await writeFile(path.join(env.diaryDir, diary.id + ".json"), JSON.stringify(diary));
      for (const [id, extra] of [["hidden-id", {}], ["visible", { timestamp: entries[1].timestamp }],
        ["visible", { sessionPath: entries[1].sessionPath }]] as const) {
        expect(await readDiaryEntry(id, config, { workspace, ...extra }))
          .toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
      }
      await writePolicy(workspace, ["project$"]);
      expect(await readDiaryEntry("visible", config, { workspace }))
        .toMatchObject({ success: false, degraded: { reason: "SOURCE_POLICY_UNAVAILABLE" } });
    });
  });

  test("prioritizes lessons and decisions, counts omissions, and never splits a surrogate pair", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "project");
      await writePolicy(workspace, []);
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const diary = makeDiary({ id: "bounded", workspace, keyLearnings: ["A😀Z"],
        decisions: ["Decision"], accomplishments: ["Finished deployment"], tags: ["rollout"] });
      await writeFile(path.join(env.diaryDir, "bounded.json"), JSON.stringify(diary));
      const short = await readDiaryEntry("bounded", config, { workspace, maxChars: 2 });
      expect(short).toMatchObject({ success: true, diary: { keyLearnings: ["A"], decisions: ["D"], accomplishments: [], tags: [] },
        truncated: true, truncation: { returnedChars: 2, omittedItems: 2,
          truncatedFields: ["keyLearnings", "decisions", "accomplishments", "tags"] } });
      const enough = await readDiaryEntry("bounded", config, { workspace, maxChars: 12 });
      expect(enough).toMatchObject({ success: true, diary: { keyLearnings: ["A😀Z"], decisions: ["Decision"], accomplishments: [] } });
    });
  });
});

describe("resumable diary search", () => {
  const orderedTime = (order: number) => new Date(1_700_000_000_000 + order * 1000);
  async function workspaceAt(directory: string, patterns: string[] = []) {
    await mkdir(path.join(directory, ".git"), { recursive: true });
    await mkdir(path.join(directory, ".cass"), { recursive: true });
    await writeFile(path.join(directory, ".cass", "config.json"), JSON.stringify({ sanitization: { extraPatterns: patterns } }));
    return directory;
  }
  async function save(directory: string, workspace: string, id: string, order: number, fields: Partial<DiaryEntry> = {}) {
    const entry = makeDiary({ id, workspace, sessionPath: path.join(workspace, id + ".jsonl"),
      keyLearnings: ["Quorum migration requires staggered readers"], ...fields });
    const filename = path.join(directory, `${id}.json`);
    await writeFile(filename, JSON.stringify(entry));
    await utimes(filename, orderedTime(order), orderedTime(order));
    return entry;
  }
  function cursorBody(cursor: string | undefined) {
    expect(typeof cursor).toBe("string");
    return JSON.parse(Buffer.from(cursor!, "base64url").toString("utf8"));
  }

  test("reaches an older owned summary behind 512 foreign files without leaking their names", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "selected-project"));
      const other = await workspaceAt(path.join(env.home, "foreign-private-project"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const saved = await save(env.diaryDir, workspace, "older-owned", 0);
      for (let start = 0; start < 512; start += 32) {
        await Promise.all(Array.from({ length: 32 }, (_, offset) => {
          const index = start + offset;
          return save(env.diaryDir, other, `foreign-private-${index}`, index + 1);
        }));
      }
      const options = { workspace, limit: 1 };
      const first = await searchDiaries("quorum migration", config, options);
      expect(first).toMatchObject({ hits: [], partial: true });
      const opaque = JSON.stringify(cursorBody(first.nextCursor));
      expect(opaque).not.toContain("foreign-private");
      expect(opaque).not.toContain(env.home);
      // Inserting a newer file must not turn an absolute offset into a repeat
      // or cause the already reached boundary to move backwards.
      await save(env.diaryDir, other, "newer-private", 1000);
      const last = await searchDiaries("quorum migration", config, { ...options, cursor: first.nextCursor });
      expect(last).toMatchObject({ partial: false, hits: [{ diaryId: saved.id }] });
      expect(last.hits).toHaveLength(1);
      expect(last.nextCursor).toBeUndefined();
      const hit = last.hits[0];
      expect(await readDiaryEntry(hit.diaryId, config, {
        workspace, timestamp: hit.timestamp, storageKey: hit.storageKey, policyBindings: hit.diaryPolicyWorkspaces,
      })).toMatchObject({ success: true, diary: saved });
    });
  });

  test("returns every ranked session in one window before finishing, despite newer insertions", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "project"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const sameSession = path.join(workspace, "shared.jsonl");
      await save(env.diaryDir, workspace, "best", 5, { sessionPath: sameSession,
        timestamp: "2026-01-05T00:00:00Z", keyLearnings: ["Quorum migration"] });
      await save(env.diaryDir, workspace, "same-session", 6, { sessionPath: sameSession,
        keyLearnings: ["Quorum readers need additional preparation for the migration and deployment"] });
      await save(env.diaryDir, workspace, "second", 4, { timestamp: "2026-01-04T00:00:00Z", keyLearnings: ["Quorum migration"] });
      await save(env.diaryDir, workspace, "third", 3, { keyLearnings: ["Quorum safety"] });
      await save(env.diaryDir, workspace, "fourth", 2, { keyLearnings: ["Migration readiness"] });
      await save(env.diaryDir, workspace, "fifth", 1, { keyLearnings: ["Quorum operation"] });
      const unpaged = await searchDiaries("quorum migration", config, { workspace, limit: 100 });
      expect(unpaged.hits).toHaveLength(5);
      expect(unpaged.hits[0].diaryId).toBe("best");
      const first = await searchDiaries("quorum migration", config, { workspace, limit: 2 });
      expect(first.hits).toEqual(unpaged.hits.slice(0, 2));
      expect(first.partial).toBe(true);
      expect(cursorBody(first.nextCursor).mode).toBe("window");
      await save(env.diaryDir, workspace, "newer-match", 1000);
      const second = await searchDiaries("quorum migration", config, { workspace, limit: 2, cursor: first.nextCursor });
      expect(second.hits).toEqual(unpaged.hits.slice(2, 4));
      const last = await searchDiaries("quorum migration", config, { workspace, limit: 2, cursor: second.nextCursor });
      expect(last.hits).toEqual(unpaged.hits.slice(4));
      expect(last.partial).toBe(false);
      expect(last.nextCursor).toBeUndefined();
      expect([...first.hits, ...second.hits, ...last.hits].map(hit => hit.diaryId)).not.toContain("same-session");
      expect((await searchDiaries("quorum migration", config, { workspace, limit: 2, cursor: first.nextCursor })).hits)
        .toEqual(second.hits);
    });
  });

  test("continues after the candidate cap without discarding the next summary", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "project"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      await save(env.diaryDir, workspace, "older-match", 0);
      const lines = Array.from({ length: 100 }, () => "An unrelated working observation");
      for (let i = 1; i <= 20; i++) {
        await save(env.diaryDir, workspace, `full-${i}`, i, {
          keyLearnings: lines, decisions: lines, challenges: lines, accomplishments: lines, preferences: lines,
        });
      }
      const first = await searchDiaries("quorum", config, { workspace, limit: 10 });
      expect(first).toMatchObject({ hits: [], partial: true });
      expect(cursorBody(first.nextCursor).mode).toBe("after");
      const last = await searchDiaries("quorum", config, { workspace, limit: 10, cursor: first.nextCursor });
      expect(last.hits.map(hit => hit.diaryId)).toEqual(["older-match"]);
      expect(last.partial).toBe(false);
      expect(last.nextCursor).toBeUndefined();
    });
  });

  test("continues after the byte budget instead of permanently skipping a bounded summary", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "project"));
      const other = await workspaceAt(path.join(env.home, "other"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const tags = ["x".repeat(500 * 1024)];
      await save(env.diaryDir, workspace, "older-match", 0, { tags });
      for (let i = 1; i <= 16; i++) await save(env.diaryDir, other, `large-${i}`, i, { tags });
      const first = await searchDiaries("quorum", config, { workspace, limit: 10 });
      expect(first).toMatchObject({ hits: [], partial: true });
      expect(cursorBody(first.nextCursor).mode).toBe("after");
      const last = await searchDiaries("quorum", config, { workspace, limit: 10, cursor: first.nextCursor });
      expect(last.hits.map(hit => hit.diaryId)).toEqual(["older-match"]);
      expect(last.partial).toBe(false);
      expect(last.nextCursor).toBeUndefined();
    });
  });

  test("binds continuation to all search inputs and preserves its original lookback cutoff", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "project"));
      const other = await workspaceAt(path.join(env.home, "other"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      for (let i = 1; i <= 3; i++) await save(env.diaryDir, workspace, `entry-${i}`, i);
      const options = { workspace, limit: 1, days: 7, agent: "cursor" };
      const first = await searchDiaries("quorum", config, options);
      const body = cursorBody(first.nextCursor);
      const resumed = await searchDiaries(" quorum ", config, { ...options, workspace: workspace + "/.", cursor: first.nextCursor });
      expect(cursorBody(resumed.nextCursor).cutoff).toBe(body.cutoff);
      for (const changed of [{ workspace: other }, { limit: 2 }, { days: 8 }, { agent: "claude" },
        { policyWorkspaces: new Map([[other, other]]) }]) {
        await expect(searchDiaries("quorum", config, { ...options, ...changed, cursor: first.nextCursor }))
          .rejects.toThrow("does not match");
      }
      await expect(searchDiaries("migration", config, { ...options, cursor: first.nextCursor })).rejects.toThrow("does not match");
      await expect(searchDiaries("quorum", { ...config, diaryDir: path.join(env.home, "another-store") }, {
        ...options, cursor: first.nextCursor,
      })).rejects.toThrow("does not match");
      await expect(searchDiaries("quorum", config, { ...options,
        cursor: Buffer.from(JSON.stringify({ ...body, cutoff: body.cutoff - 1 })).toString("base64url"),
      })).rejects.toThrow("does not match");
    });
  });

  test("rejects malformed cursors without publishing storage or query details", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "private-project"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      for (const cursor of [null, 5, "", "?", "a".repeat(2049), Buffer.from("{}").toString("base64url")]) {
        await expect(searchDiaries("PRIVATE_QUERY", config, { workspace, limit: 1, cursor: cursor as string }))
          .rejects.toThrow("Invalid diary search cursor. Restart the search without a cursor.");
      }
    });
  });

  test("requires a fresh search after a saved window's content or boundary changes", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "project"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const older = await save(env.diaryDir, workspace, "older", 0);
      await save(env.diaryDir, workspace, "newer", 1);
      const first = await searchDiaries("quorum", config, { workspace, limit: 1 });
      // Preserving the filesystem timestamp must not hide changed contents.
      await save(env.diaryDir, workspace, "older", 0, { ...older, keyLearnings: ["Quorum needs revised readers"] });
      await expect(searchDiaries("quorum", config, { workspace, limit: 1, cursor: first.nextCursor }))
        .rejects.toThrow("cursor is stale");
      const restarted = await searchDiaries("quorum", config, { workspace, limit: 1 });
      await utimes(path.join(env.diaryDir, "older.json"), orderedTime(3), orderedTime(3));
      await expect(searchDiaries("quorum", config, { workspace, limit: 1, cursor: restarted.nextCursor }))
        .rejects.toThrow("cursor is stale");
    });
  });

  test("refreshes privacy and ownership before resuming a ranked window", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "project"));
      const other = await workspaceAt(path.join(env.home, "other"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      const firstEntry = await save(env.diaryDir, workspace, "first", 1, { keyLearnings: ["Quorum PRIVATE_DETAIL"] });
      await save(env.diaryDir, workspace, "second", 2, { keyLearnings: ["Quorum PRIVATE_DETAIL"] });
      const first = await searchDiaries("quorum", config, { workspace, limit: 1 });
      await workspaceAt(workspace, ["PRIVATE_DETAIL"]);
      await expect(searchDiaries("quorum", config, { workspace, limit: 1, cursor: first.nextCursor }))
        .rejects.toThrow("cursor is stale");
      const refreshed = await searchDiaries("quorum", config, { workspace, limit: 1 });
      expect(JSON.stringify(refreshed)).not.toContain("PRIVATE_DETAIL");
      await writeFile(firstEntry.sessionPath, JSON.stringify({ cwd: other }));
      await expect(searchDiaries("quorum", config, { workspace, limit: 1, cursor: refreshed.nextCursor }))
        .rejects.toThrow("cursor is stale");
      const owned = await searchDiaries("quorum", config, { workspace, limit: 10 });
      expect(owned.hits.map(hit => hit.diaryId)).toEqual(["second"]);
    });
  });

  test("reports an incomplete terminal page without promising an endless retry", async () => {
    await withTempCassHome(async env => {
      const workspace = await workspaceAt(path.join(env.home, "project"));
      const config = { ...DEFAULT_CONFIG, diaryDir: env.diaryDir };
      await writeFile(path.join(env.diaryDir, "bad.json"), "{PRIVATE_INVALID");
      const result = await searchDiaries("quorum", config, { workspace, limit: 10 });
      expect(result).toEqual({ hits: [], partial: true });
      expect(result.nextCursor).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("PRIVATE_INVALID");
    });
  });
});

describe("diary loading", () => {
  test("loadAllDiaries returns [] when directory missing", async () => {
    const result = await loadAllDiaries("/tmp/non-existent-diaries-xyz");
    expect(result).toEqual([]);
  });

  test("loadAllDiaries sorts by timestamp desc and skips invalid files", async () => {
    await withTempDir("diary-load", async (tmp) => {
      const dir = path.join(tmp, "diary");
      await mkdir(dir, { recursive: true });

      const newer = makeDiary({
        id: "newer",
        timestamp: new Date("2025-12-08T10:00:00Z").toISOString(),
      });
      const older = makeDiary({
        id: "older",
        timestamp: new Date("2025-12-07T10:00:00Z").toISOString(),
      });

      await writeFile(path.join(dir, "newer.json"), JSON.stringify(newer, null, 2));
      await writeFile(path.join(dir, "older.json"), JSON.stringify(older, null, 2));
      // invalid file should be skipped
      await writeFile(path.join(dir, "bad.json"), "{ not: valid");

      const result = await loadAllDiaries(dir);
      expect(result.map((d) => d.id)).toEqual(["newer", "older"]);
    });
  });

  test("loadDiary loads by id (without .json) and returns null on bad JSON", async () => {
    await withTempDir("diary-load-single", async (tmp) => {
      const cfg = { ...DEFAULT_CONFIG, diaryDir: tmp };
      const entry = makeDiary({ id: "single" });
      await writeFile(path.join(tmp, "single.json"), JSON.stringify(entry, null, 2));
      await writeFile(path.join(tmp, "broken.json"), "{ nope");

      const loaded = await loadDiary("single", cfg);
      expect(loaded?.id).toBe("single");

      const broken = await loadDiary("broken", cfg);
      expect(broken).toBeNull();
    });
  });

  test("findDiaryBySession keeps local and remote identities distinct and skips malformed saved references", async () => {
    await withTempDir("diary-find-remote", async tmp => {
      const local = path.join(tmp, "same-session.jsonl");
      const first = formatRemoteSessionReference("peer-a", local);
      const second = formatRemoteSessionReference("peer-b", local);
      const entries = [
        makeDiary({ id: "local", sessionPath: local }),
        makeDiary({ id: "first", sessionPath: first }),
        makeDiary({ id: "second", sessionPath: second }),
        makeDiary({ id: "malformed", sessionPath: "cass-remote://peer-a/%ZZ", timestamp: "2099-01-01T00:00:00.000Z" }),
      ];
      for (const entry of entries) await writeFile(path.join(tmp, `${entry.id}.json`), JSON.stringify(entry));
      expect((await findDiaryBySession(local, tmp))?.id).toBe("local");
      expect((await findDiaryBySession(`  ${first.replace("cass-remote:", "CASS-REMOTE:").replaceAll("%2F", "%2f")}  `, tmp))?.id).toBe("first");
      expect((await findDiaryBySession(second, tmp))?.id).toBe("second");
      expect(await findDiaryBySession(formatRemoteSessionReference("peer-c", local), tmp)).toBeNull();
    });
  });

  test("findDiaryBySession matches by absolute path resolution", async () => {
    await withTempDir("diary-find", async (tmp) => {
      const cfg = { ...DEFAULT_CONFIG, diaryDir: tmp };
      const sessionPath = path.join(tmp, "sessions", "s1.jsonl");
      const entry = makeDiary({ id: "findme", sessionPath });
      await writeFile(path.join(tmp, "findme.json"), JSON.stringify(entry, null, 2));

      const found = await findDiaryBySession(sessionPath, cfg.diaryDir);
      expect(found?.id).toBe("findme");

      const notFound = await findDiaryBySession("/other/path.jsonl", cfg.diaryDir);
      expect(notFound).toBeNull();
    });
  });

  test("batch lookup preserves ledger precedence, verifies stale entries and refreshes every request", async () => {
    await withTempCassHome(async env => {
      const session = path.join(env.home, "original.jsonl");
      const staleSession = path.join(env.home, "stale.jsonl");
      const workspaceSession = path.join(env.home, "workspace.jsonl");
      const remote = formatRemoteSessionReference("peer", session);
      const entries = [
        makeDiary({ id: "global", sessionPath: session, timestamp: "2024-01-01T00:00:00Z", keyLearnings: ["original"] }),
        makeDiary({ id: "workspace", sessionPath: session, timestamp: "2025-01-01T00:00:00Z" }),
        makeDiary({ id: "newest", sessionPath: session, timestamp: "2026-01-01T00:00:00Z" }),
        makeDiary({ id: "actual", sessionPath: staleSession }),
        makeDiary({ id: "workspace-only", sessionPath: workspaceSession }),
        makeDiary({ id: "remote", sessionPath: remote }),
      ];
      for (const entry of entries) await writeFile(path.join(env.diaryDir, `${entry.id}.json`), JSON.stringify(entry));
      const globalLog = getProcessedLogPath();
      await mkdir(path.dirname(globalLog), { recursive: true });
      await writeFile(globalLog, [
        { sessionPath: session, diaryId: "global" },
        // A ledger pointing at another session is stale and must fall back to verified provenance.
        { sessionPath: staleSession, diaryId: "global" },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      await writeFile(getProcessedLogPath(env.home), [
        { sessionPath: session, diaryId: "workspace" },
        { sessionPath: workspaceSession, diaryId: "workspace-only" },
      ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const alias = `  ${remote.replace("cass-remote:", "CASS-REMOTE:").replaceAll("%2F", "%2f")}  `;
      const sources = [session, staleSession, workspaceSession, remote, alias, "/missing/session", "cass-remote://peer/%ZZ"];
      const found = await findDiariesBySessions(sources, env.diaryDir);
      expect(found.get(session)?.id).toBe("global");
      expect(found.get(staleSession)?.id).toBe("actual");
      expect(found.get(workspaceSession)?.id).toBe("workspace-only");
      expect(found.get(remote)?.id).toBe("remote");
      expect(found.get(alias)?.id).toBe("remote");
      expect(found.has("/missing/session")).toBe(false);
      expect(found.has("cass-remote://peer/%ZZ")).toBe(false);
      await writeFile(path.join(env.diaryDir, "global.json"), JSON.stringify({ ...entries[0], keyLearnings: ["refreshed"] }));
      const refreshed = await findDiariesBySessions([session], env.diaryDir);
      expect(refreshed.get(session)?.keyLearnings).toEqual(["refreshed"]);
      expect(found.get(session)?.keyLearnings).toEqual(["original"]);
    });
  });
});
