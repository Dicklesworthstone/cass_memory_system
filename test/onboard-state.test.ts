/**
 * Unit tests for onboard-state module
 *
 * Tests:
 * - createEmptyState() creates proper structure
 * - loadOnboardState() handles missing, valid, and invalid files
 * - saveOnboardState() writes atomically and recomputes stats
 * - isSessionProcessed() detects processed sessions
 * - markSessionProcessed() adds/updates session entries
 * - resetOnboardState() clears all state
 * - getOnboardProgress() returns summary
 * - filterUnprocessedSessions() filters correctly
 */
import { describe, expect, spyOn, test } from "bun:test";
import fs, { lstat, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createEmptyState,
  filterUnprocessedSessions,
  getOnboardProgress,
  isSessionProcessed,
  loadOnboardState,
  markSessionProcessed,
  type OnboardState,
  resetOnboardState,
  saveOnboardState,
} from "../src/onboard-state.js";
import { withTempCassHome } from "./helpers/temp.js";
import { formatRemoteSessionReference } from "../src/utils.js";

describe("onboard-state - Unit Tests", () => {
  test("credits remote extractions independently of local paths and other source hosts", async () => {
    await withTempCassHome(async (env) => {
      const local = path.join(env.home, "shared.jsonl");
      const first = formatRemoteSessionReference("peer-a", local);
      const second = formatRemoteSessionReference("peer-b", local);
      await markSessionProcessed(local, ["b-local"]);
      await markSessionProcessed(first, ["b-remote-a"]);
      await markSessionProcessed(first, ["b-remote-a"]);
      let state = await loadOnboardState();
      expect(state.processedSessions.map(session => session.path)).toEqual([local, first]);
      expect(state.stats).toEqual({ totalSessionsProcessed: 2, totalRulesExtracted: 2 });
      expect(isSessionProcessed(state, second)).toBe(false);
      expect(filterUnprocessedSessions([{ path: local }, { path: first }, { path: second }], state)).toEqual([{ path: second }]);
      await markSessionProcessed(second, 0, { skipped: true });
      state = await loadOnboardState();
      expect(state.processedSessions.map(session => session.path)).toEqual([local, first, second]);
      expect(state.stats.totalRulesExtracted).toBe(2);
    });
  });

  describe("createEmptyState", () => {
    test("creates valid empty state structure", () => {
      const state = createEmptyState();

      expect(state.version).toBe(1);
      expect(state.startedAt).toBeDefined();
      expect(state.lastUpdatedAt).toBeDefined();
      expect(state.processedSessions).toEqual([]);
      expect(state.stats).toEqual({
        totalSessionsProcessed: 0,
        totalRulesExtracted: 0,
      });
    });

    test("timestamps are ISO8601 format", () => {
      const state = createEmptyState();

      // Should not throw when parsed
      expect(() => new Date(state.startedAt)).not.toThrow();
      expect(() => new Date(state.lastUpdatedAt)).not.toThrow();
    });
  });

  describe("loadOnboardState", () => {
    test("returns empty state when file does not exist", async () => {
      await withTempCassHome(async () => {
        const state = await loadOnboardState();

        expect(state.version).toBe(1);
        expect(state.processedSessions).toEqual([]);
      });
    });

    test("loads valid state from disk", async () => {
      await withTempCassHome(async (env) => {
        const testState: OnboardState = {
          version: 1,
          startedAt: "2025-01-01T00:00:00Z",
          lastUpdatedAt: "2025-01-02T00:00:00Z",
          processedSessions: [
            {
              path: "/sessions/test.jsonl",
              processedAt: "2025-01-01T00:00:00Z",
              rulesExtracted: 5,
            },
          ],
          stats: {
            totalSessionsProcessed: 1,
            totalRulesExtracted: 5,
          },
        };

        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        await writeFile(statePath, JSON.stringify(testState));

        const loaded = await loadOnboardState();

        expect(loaded.version).toBe(1);
        expect(loaded.processedSessions).toHaveLength(1);
        expect(loaded.processedSessions[0].rulesExtracted).toBe(5);
      });
    });

    test("rejects malformed JSON without replacing the existing history", async () => {
      await withTempCassHome(async (env) => {
        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        const raw = '{"version":1,"processedSessions":[{"path":"/sessions/learned.jsonl","rulesExtracted":7}]';
        await writeFile(statePath, raw);

        await expect(loadOnboardState()).rejects.toThrow("Invalid onboarding state JSON");
        await expect(markSessionProcessed("/sessions/new.jsonl", ["b-new"])).rejects.toThrow("Invalid onboarding state JSON");
        expect(await readFile(statePath, "utf-8")).toBe(raw);
      });
    });

    test("does not treat an existing empty file as a missing history", async () => {
      await withTempCassHome(async (env) => {
        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        await writeFile(statePath, "");

        await expect(markSessionProcessed("/sessions/new.jsonl", 1)).rejects.toThrow("Invalid onboarding state JSON");
        await expect(getOnboardProgress()).rejects.toThrow("Invalid onboarding state JSON");
        expect(await readFile(statePath, "utf-8")).toBe("");
      });
    });

    test("rejects schema-invalid history before marking another session", async () => {
      await withTempCassHome(async (env) => {
        const invalidState = {
          version: 1,
          // Missing required fields
        };

        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        await writeFile(statePath, JSON.stringify(invalidState));

        await expect(loadOnboardState()).rejects.toThrow("Invalid onboarding state");
        await expect(markSessionProcessed("/sessions/new.jsonl", 1)).rejects.toThrow("Invalid onboarding state");
        expect(await readFile(statePath, "utf-8")).toBe(JSON.stringify(invalidState));
      });
    });

    test("preserves progress written by an unsupported version", async () => {
      await withTempCassHome(async (env) => {
        const futureState: OnboardState = {
          version: 999, // Future version
          startedAt: "2025-01-01T00:00:00Z",
          lastUpdatedAt: "2025-01-02T00:00:00Z",
          processedSessions: [{
            path: "/sessions/learned.jsonl", processedAt: "2025-01-01T00:00:00Z",
            rulesExtracted: 2, ruleIds: ["b-first", "b-second"],
          }],
          stats: { totalSessionsProcessed: 1, totalRulesExtracted: 2 },
        };

        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        await writeFile(statePath, JSON.stringify(futureState));

        await expect(loadOnboardState()).rejects.toThrow("Unsupported onboarding state version 999");
        await expect(markSessionProcessed("/sessions/new.jsonl", 1)).rejects.toThrow("Unsupported onboarding state version 999");
        expect(await readFile(statePath, "utf-8")).toBe(JSON.stringify(futureState));
      });
    });

    test("propagates a transient read failure without overwriting durable receipts", async () => {
      await withTempCassHome(async (env) => {
        await markSessionProcessed("/sessions/learned.jsonl", ["b-first", "b-second"]);
        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        const before = await readFile(statePath, "utf-8");
        const readFailure = Object.assign(new Error("simulated storage read failure"), { code: "EIO" });
        // Inject only the failed read; locking, persistence and retry use the
        // real filesystem, including the previously committed receipts.
        const read = spyOn(fs, "readFile").mockRejectedValueOnce(readFailure);
        try {
          await expect(markSessionProcessed("/sessions/new.jsonl", ["b-third"])).rejects.toThrow("Unable to read onboarding state");
        } finally {
          read.mockRestore();
        }
        expect(await readFile(statePath, "utf-8")).toBe(before);

        const state = await markSessionProcessed("/sessions/new.jsonl", ["b-third"]);
        expect(state.processedSessions).toHaveLength(2);
        expect(state.stats.totalRulesExtracted).toBe(3);
        expect(state.processedSessions[0].ruleIds).toEqual(["b-first", "b-second"]);
      });
    });

    test.skipIf(process.platform === "win32")("does not overwrite a dangling history symlink", async () => {
      await withTempCassHome(async (env) => {
        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        await symlink(path.join(env.cassMemoryDir, "missing-history.json"), statePath);

        await expect(markSessionProcessed("/sessions/new.jsonl", 1)).rejects.toThrow();
        expect((await lstat(statePath)).isSymbolicLink()).toBe(true);
      });
    });
  });

  describe("saveOnboardState", () => {
    test("saves state to disk", async () => {
      await withTempCassHome(async (env) => {
        const state = createEmptyState();
        state.processedSessions.push({
          path: "/test/session.jsonl",
          processedAt: new Date().toISOString(),
          rulesExtracted: 3,
        });

        await saveOnboardState(state);

        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        const raw = await readFile(statePath, "utf-8");
        const saved = JSON.parse(raw);

        expect(saved.processedSessions).toHaveLength(1);
        expect(saved.processedSessions[0].rulesExtracted).toBe(3);
      });
    });

    test("recomputes stats from processedSessions", async () => {
      await withTempCassHome(async (env) => {
        const state = createEmptyState();
        state.processedSessions = [
          { path: "/s1.jsonl", processedAt: "2025-01-01T00:00:00Z", rulesExtracted: 3 },
          { path: "/s2.jsonl", processedAt: "2025-01-01T00:00:00Z", rulesExtracted: 7 },
        ];
        // Intentionally wrong stats
        state.stats = { totalSessionsProcessed: 0, totalRulesExtracted: 0 };

        await saveOnboardState(state);

        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        const saved = JSON.parse(await readFile(statePath, "utf-8"));

        expect(saved.stats.totalSessionsProcessed).toBe(2);
        expect(saved.stats.totalRulesExtracted).toBe(10);
      });
    });

    test("updates lastUpdatedAt timestamp", async () => {
      await withTempCassHome(async (env) => {
        const state = createEmptyState();
        const originalTime = state.lastUpdatedAt;

        // Small delay to ensure different timestamp
        await new Promise((r) => setTimeout(r, 10));
        await saveOnboardState(state);

        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        const saved = JSON.parse(await readFile(statePath, "utf-8"));

        expect(saved.lastUpdatedAt).not.toBe(originalTime);
      });
    });

    test("rejects invalid replacement state before changing the saved history", async () => {
      await withTempCassHome(async (env) => {
        const state = await markSessionProcessed("/sessions/learned.jsonl", ["b-first"]);
        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        const before = await readFile(statePath, "utf-8");
        const timestamp = state.lastUpdatedAt;
        state.processedSessions[0].rulesExtracted = -1;

        await expect(saveOnboardState(state)).rejects.toThrow("Invalid onboarding state");
        expect(await readFile(statePath, "utf-8")).toBe(before);
        expect(state.lastUpdatedAt).toBe(timestamp);
      });
    });
  });

  describe("isSessionProcessed", () => {
    test("returns true for processed session", () => {
      const state: OnboardState = {
        version: 1,
        startedAt: "2025-01-01T00:00:00Z",
        lastUpdatedAt: "2025-01-01T00:00:00Z",
        processedSessions: [
          { path: "/sessions/test.jsonl", processedAt: "2025-01-01T00:00:00Z", rulesExtracted: 5 },
        ],
        stats: { totalSessionsProcessed: 1, totalRulesExtracted: 5 },
      };

      expect(isSessionProcessed(state, "/sessions/test.jsonl")).toBe(true);
    });

    test("returns false for unprocessed session", () => {
      const state = createEmptyState();

      expect(isSessionProcessed(state, "/sessions/unknown.jsonl")).toBe(false);
    });

    test("normalizes paths for comparison", () => {
      const state: OnboardState = {
        version: 1,
        startedAt: "2025-01-01T00:00:00Z",
        lastUpdatedAt: "2025-01-01T00:00:00Z",
        processedSessions: [
          { path: "/sessions/test.jsonl", processedAt: "2025-01-01T00:00:00Z", rulesExtracted: 5 },
        ],
        stats: { totalSessionsProcessed: 1, totalRulesExtracted: 5 },
      };

      // Different path representation should still match after normalization
      expect(isSessionProcessed(state, "/sessions/../sessions/test.jsonl")).toBe(true);
    });
  });

  describe("markSessionProcessed", () => {
    test("retains same-version extension metadata while recording new progress", async () => {
      await withTempCassHome(async (env) => {
        const state = createEmptyState();
        state.producer = { version: "future-compatible" };
        state.stats.importedSessions = 1;
        state.processedSessions = [{
          path: "/sessions/learned.jsonl", processedAt: new Date().toISOString(),
          rulesExtracted: 1, ruleIds: ["b-first"], source: { agent: "codex" },
        }];
        const statePath = path.join(env.cassMemoryDir, "onboarding-state.json");
        await writeFile(statePath, JSON.stringify(state));

        await markSessionProcessed("/sessions/learned.jsonl", ["b-first", "b-second"]);
        const saved = JSON.parse(await readFile(statePath, "utf-8"));
        expect(saved.producer).toEqual(state.producer);
        expect(saved.stats).toEqual({ totalSessionsProcessed: 1, totalRulesExtracted: 2, importedSessions: 1 });
        expect(saved.processedSessions[0].source).toEqual({ agent: "codex" });
        expect(saved.processedSessions[0].ruleIds).toEqual(["b-first", "b-second"]);
      });
    });

    test("preserves counts from older entries while crediting concurrent new extractions once", async () => {
      await withTempCassHome(async () => {
        const session = "/sessions/example.jsonl";
        await markSessionProcessed(session, 4);
        await Promise.all([
          markSessionProcessed(session, ["b-first", "b-second"]),
          markSessionProcessed(session, ["b-second", "b-third"]),
        ]);
        const state = await markSessionProcessed(session, 0, { skipped: true });
        expect(state.processedSessions).toHaveLength(1);
        expect(state.processedSessions[0].rulesExtracted).toBe(7);
        expect(state.processedSessions[0].skipped).toBeFalsy();
      });
    });

    test("adds new session to state", async () => {
      await withTempCassHome(async () => {
        const state = await markSessionProcessed("/test/session.jsonl", 5);

        expect(state.processedSessions).toHaveLength(1);
        expect(state.processedSessions[0].rulesExtracted).toBe(5);
        expect(state.stats.totalRulesExtracted).toBe(5);
      });
    });

    test("updates existing session (idempotent)", async () => {
      await withTempCassHome(async () => {
        // Mark once
        await markSessionProcessed("/test/session.jsonl", 3);

        // Mark again with different count
        const state = await markSessionProcessed("/test/session.jsonl", 7);

        expect(state.processedSessions).toHaveLength(1);
        expect(state.processedSessions[0].rulesExtracted).toBe(7);
      });
    });

    test("sets skipped flag when provided", async () => {
      await withTempCassHome(async () => {
        const state = await markSessionProcessed("/test/session.jsonl", 0, { skipped: true });

        expect(state.processedSessions[0].skipped).toBe(true);
      });
    });
  });

  describe("resetOnboardState", () => {
    test("clears all progress", async () => {
      await withTempCassHome(async () => {
        // Add some progress first
        await markSessionProcessed("/test/s1.jsonl", 5);
        await markSessionProcessed("/test/s2.jsonl", 3);

        // Reset
        await resetOnboardState();

        // Verify it's cleared
        const state = await loadOnboardState();
        expect(state.processedSessions).toEqual([]);
        expect(state.stats.totalRulesExtracted).toBe(0);
      });
    });
  });

  describe("getOnboardProgress", () => {
    test("returns hasStarted false when no progress", async () => {
      await withTempCassHome(async () => {
        const progress = await getOnboardProgress();

        expect(progress.hasStarted).toBe(false);
        expect(progress.sessionsProcessed).toBe(0);
        expect(progress.startedAt).toBeNull();
        expect(progress.lastActivity).toBeNull();
      });
    });

    test("returns progress summary when sessions processed", async () => {
      await withTempCassHome(async () => {
        await markSessionProcessed("/test/s1.jsonl", 5);
        await markSessionProcessed("/test/s2.jsonl", 3);

        const progress = await getOnboardProgress();

        expect(progress.hasStarted).toBe(true);
        expect(progress.sessionsProcessed).toBe(2);
        expect(progress.rulesExtracted).toBe(8);
        expect(progress.startedAt).not.toBeNull();
        expect(progress.lastActivity).not.toBeNull();
      });
    });
  });

  describe("filterUnprocessedSessions", () => {
    test("filters out processed sessions", () => {
      const state: OnboardState = {
        version: 1,
        startedAt: "2025-01-01T00:00:00Z",
        lastUpdatedAt: "2025-01-01T00:00:00Z",
        processedSessions: [
          { path: "/sessions/s1.jsonl", processedAt: "2025-01-01T00:00:00Z", rulesExtracted: 5 },
        ],
        stats: { totalSessionsProcessed: 1, totalRulesExtracted: 5 },
      };

      const sessions = [
        { path: "/sessions/s1.jsonl", name: "s1" },
        { path: "/sessions/s2.jsonl", name: "s2" },
        { path: "/sessions/s3.jsonl", name: "s3" },
      ];

      const unprocessed = filterUnprocessedSessions(sessions, state);

      expect(unprocessed).toHaveLength(2);
      expect(unprocessed.map((s) => s.name)).toEqual(["s2", "s3"]);
    });

    test("returns all sessions when none processed", () => {
      const state = createEmptyState();

      const sessions = [{ path: "/sessions/s1.jsonl" }, { path: "/sessions/s2.jsonl" }];

      const unprocessed = filterUnprocessedSessions(sessions, state);

      expect(unprocessed).toHaveLength(2);
    });

    test("returns empty array when all processed", () => {
      const state: OnboardState = {
        version: 1,
        startedAt: "2025-01-01T00:00:00Z",
        lastUpdatedAt: "2025-01-01T00:00:00Z",
        processedSessions: [
          { path: "/sessions/s1.jsonl", processedAt: "2025-01-01T00:00:00Z", rulesExtracted: 5 },
        ],
        stats: { totalSessionsProcessed: 1, totalRulesExtracted: 5 },
      };

      const sessions = [{ path: "/sessions/s1.jsonl" }];

      const unprocessed = filterUnprocessedSessions(sessions, state);

      expect(unprocessed).toEqual([]);
    });
  });
});
