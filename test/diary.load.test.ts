import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.js";
import { findDiariesBySessions, findDiaryBySession, loadAllDiaries, loadDiary } from "../src/diary.js";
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
