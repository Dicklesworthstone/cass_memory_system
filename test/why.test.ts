/**
 * Unit tests for why command
 *
 * Tests:
 * - Bullet lookup (exact ID, not found)
 * - WhyResult building (score, sessions, diary entries, feedback)
 * - JSON output format
 * - Text output (via stdout capture)
 * - Edge cases (no evidence, no feedback, deprecated bullets)
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "yaml";
import { whyCommand } from "../src/commands/why.js";
import type { DiaryEntry, Playbook, PlaybookBullet } from "../src/types.js";
import { normalizeSearchPointer } from "../src/utils.js";
import { makeCassStub, type TestEnv, withTempCassHome } from "./helpers/temp.js";

// Helper to create a test bullet with known properties
function createTestBullet(overrides: Partial<PlaybookBullet> = {}): PlaybookBullet {
  return {
    id: overrides.id || "b-test123",
    content: overrides.content || "Test bullet content for why command",
    category: overrides.category || "testing",
    kind: "workflow_rule",
    type: "rule",
    isNegative: overrides.isNegative ?? false,
    scope: "global",
    source: "learned",
    tags: overrides.tags || [],
    state: "active",
    maturity: overrides.maturity || "candidate",
    createdAt: overrides.createdAt || "2025-01-01T00:00:00Z",
    updatedAt: overrides.updatedAt || "2025-01-01T00:00:00Z",
    sourceSessions: overrides.sourceSessions || [],
    sourceAgents: overrides.sourceAgents || [],
    helpfulCount: overrides.helpfulCount ?? 0,
    harmfulCount: overrides.harmfulCount ?? 0,
    feedbackEvents: overrides.feedbackEvents || [],
    deprecated: overrides.deprecated ?? false,
    pinned: false,
    reasoning: overrides.reasoning,
    confidenceDecayHalfLifeDays: overrides.confidenceDecayHalfLifeDays ?? 90,
  };
}

// Helper to create a test playbook
function createTestPlaybook(bullets: PlaybookBullet[] = []): Playbook {
  return {
    schema_version: 2,
    name: "test-playbook",
    description: "Test playbook for why command",
    metadata: {
      createdAt: "2025-01-01T00:00:00Z",
      totalReflections: 0,
      totalSessionsProcessed: 0,
    },
    deprecatedPatterns: [],
    bullets,
  };
}

// Helper to create a diary entry
function createTestDiary(overrides: Partial<DiaryEntry> = {}): DiaryEntry {
  return {
    id: overrides.id ?? "diary-test123",
    sessionPath: overrides.sessionPath ?? "/tmp/session.jsonl",
    timestamp: overrides.timestamp ?? "2025-01-01T12:00:00Z",
    agent: overrides.agent ?? "claude",
    ...(overrides.workspace ? { workspace: overrides.workspace } : {}),
    ...(typeof overrides.duration === "number" ? { duration: overrides.duration } : {}),
    status: overrides.status ?? "success",
    accomplishments: overrides.accomplishments ?? ["Test accomplishment"],
    decisions: overrides.decisions ?? [],
    challenges: overrides.challenges ?? [],
    preferences: overrides.preferences ?? [],
    keyLearnings: overrides.keyLearnings ?? ["Test learning"],
    relatedSessions: overrides.relatedSessions ?? [],
    tags: overrides.tags ?? [],
    searchAnchors: overrides.searchAnchors ?? [],
  };
}

// Helper to set up a test environment with playbook and config
async function setupTestEnv(
  env: TestEnv,
  bullets: PlaybookBullet[],
  diaries: DiaryEntry[] = [],
): Promise<void> {
  const playbook = createTestPlaybook(bullets);
  writeFileSync(env.playbookPath, yaml.stringify(playbook));

  // Create config
  writeFileSync(
    env.configPath,
    JSON.stringify({
      playbookPath: env.playbookPath,
      diaryDir: env.diaryDir,
    }),
  );

  // Write diary entries if provided
  for (const diary of diaries) {
    const diaryPath = join(env.diaryDir, `${diary.id}.json`);
    writeFileSync(diaryPath, JSON.stringify(diary, null, 2));
  }
}

// Helper to capture console output
function captureConsole(): { logs: string[]; errors: string[]; restore: () => void } {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));

  return {
    logs,
    errors,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

function parseJsonSuccessData(stdout: string): any {
  const payload = JSON.parse(stdout) as any;
  expect(payload.success).toBe(true);
  return payload.data;
}

function parseJsonError(stdout: string): any {
  const payload = JSON.parse(stdout) as any;
  expect(payload.success).toBe(false);
  return payload.error;
}

describe("why command - Unit Tests", () => {
  describe("bullet lookup", () => {
    test("finds bullet by exact ID", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-exact123",
          content: "Use const for immutable values",
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-exact123", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);

        // Parse JSON output
        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.bullet.id).toBe("b-exact123");
        expect(output.bullet.content).toBe("Use const for immutable values");
      });
    });

    test("returns error for non-existent bullet", async () => {
      await withTempCassHome(async (env) => {
        await setupTestEnv(env, []);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-nonexistent", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(2);

        // Parse JSON error
        const err = parseJsonError(capture.logs.join(""));
        expect(err.message).toContain("not found");
      });
    });

    test("returns error with text output for non-existent bullet", async () => {
      await withTempCassHome(async (env) => {
        await setupTestEnv(env, []);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-nonexistent", {});
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(2);
        expect(capture.errors.some((e) => e.includes("not found"))).toBe(true);
      });
    });
  });

  describe("WhyResult building", () => {
    test("includes bullet metadata in result", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-meta123",
          content: "Test metadata extraction",
          category: "architecture",
          maturity: "proven",
          createdAt: "2025-06-15T10:30:00Z",
          helpfulCount: 5,
          harmfulCount: 1,
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-meta123", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.bullet.category).toBe("architecture");
        expect(output.bullet.maturity).toBe("proven");
        expect(output.bullet.createdAt).toBe("2025-06-15T10:30:00Z");
        expect(output.currentStatus.helpfulCount).toBe(5);
        expect(output.currentStatus.harmfulCount).toBe(1);
      });
    });

    test("includes reasoning when present", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-reason123",
          reasoning: 'Learned from session where "async operations" caused issues',
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-reason123", { json: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.reasoning).toContain("async operations");
      });
    });

    test("extracts evidence from reasoning quotes", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-evidence123",
          reasoning: 'The user said "always validate input" and "never trust user data"',
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-evidence123", { json: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.evidence).toContain("always validate input");
        expect(output.evidence).toContain("never trust user data");
      });
    });

    test("includes feedback history", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-feedback123",
          feedbackEvents: [
            {
              type: "helpful",
              timestamp: "2025-06-01T10:00:00Z",
              sessionPath: "/sessions/s1.jsonl",
            },
            {
              type: "harmful",
              timestamp: "2025-06-02T10:00:00Z",
              reason: "caused_bug",
            },
          ],
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-feedback123", { json: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.feedbackHistory).toHaveLength(2);
        expect(output.feedbackHistory[0].type).toBe("harmful"); // Sorted by timestamp desc
        expect(output.feedbackHistory[1].type).toBe("helpful");
      });
    });

    test("calculates effectiveness based on score and helpful count", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-effective123",
          helpfulCount: 15,
          harmfulCount: 0,
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-effective123", { json: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        // Effectiveness should be one of the defined levels
        expect(["Very high", "High", "Moderate", "Low", "Negative"]).toContain(
          output.currentStatus.effectiveness,
        );
        // Verify counts are passed through correctly
        expect(output.currentStatus.helpfulCount).toBe(15);
        expect(output.currentStatus.harmfulCount).toBe(0);
      });
    });
  });

  describe("source sessions", () => {
    test("includes source session paths", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-sources123",
          sourceSessions: ["/sessions/session1.jsonl", "/sessions/session2.jsonl"],
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-sources123", { json: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.sourceSessions).toHaveLength(2);
        expect(output.sourceSessions[0].path).toBe("/sessions/session1.jsonl");
        expect(output.sourceSessions[1].path).toBe("/sessions/session2.jsonl");
      });
    });

    test("limits source sessions to 5 by default", async () => {
      await withTempCassHome(async (env) => {
        const sessions = Array.from({ length: 10 }, (_, i) => `/sessions/s${i}.jsonl`);
        const bullet = createTestBullet({
          id: "b-many123",
          sourceSessions: sessions,
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-many123", { json: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.sourceSessions).toHaveLength(5);
      });
    });

    test("shows 10 source sessions with verbose flag", async () => {
      await withTempCassHome(async (env) => {
        const sessions = Array.from({ length: 15 }, (_, i) => `/sessions/s${i}.jsonl`);
        const bullet = createTestBullet({
          id: "b-verbose123",
          sourceSessions: sessions,
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-verbose123", { json: true, verbose: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.sourceSessions).toHaveLength(10);
      });
    });
  });

  describe("edge cases", () => {
    test("handles bullet with no evidence gracefully", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-noevidence123",
          sourceSessions: [],
          feedbackEvents: [],
          reasoning: undefined,
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-noevidence123", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);
        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.sourceSessions).toHaveLength(0);
        expect(output.feedbackHistory).toHaveLength(0);
        expect(output.reasoning).toBeNull();
        expect(output.evidence).toHaveLength(0);
      });
    });

    test("handles deprecated bullet", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-deprecated123",
          deprecated: true,
          deprecationReason: "Outdated practice",
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-deprecated123", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);
        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.bullet.id).toBe("b-deprecated123");
      });
    });

    test("handles anti-pattern bullet (isNegative)", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-antipattern123",
          content: "AVOID: Using var for variable declarations",
          isNegative: true,
          tags: ["anti-pattern"],
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-antipattern123", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);
        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.bullet.content).toContain("AVOID:");
      });
    });

    test("handles bullet with special characters in content", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-special123",
          content: 'Use "double quotes" and handle <html> & special chars',
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-special123", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);
        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output.bullet.content).toContain("double quotes");
        expect(output.bullet.content).toContain("<html>");
      });
    });
  });

  describe("text output", () => {
    test("displays formatted output for bullet", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-text123",
          content: "Always handle errors explicitly",
          category: "error-handling",
          maturity: "proven",
          helpfulCount: 8,
          harmfulCount: 2,
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-text123", {});
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);

        const output = capture.logs.join("\n");
        expect(output).toContain("WHY");
        expect(output).toContain("b-text123");
        expect(output).toContain("error-handling");
        expect(output).toContain("proven");
        expect(output).toContain("Always handle errors explicitly");
        expect(output).toContain("8 helpful");
        expect(output).toContain("2 harmful");
      });
    });

    test("shows next step suggestions in text output", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({ id: "b-tip123" });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-tip123", {});
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("playbook get");
        expect(output).toContain("mark");
      });
    });
  });

  describe("diary integration", () => {
    test("links dated evidence to the source session even when another diary is closer in time", async () => {
      await withTempCassHome(async (env) => {
        const linked = createTestDiary({
          id: "diary-linked", timestamp: "2024-03-04T12:00:00Z", keyLearnings: ["Evidence from the original session"],
        });
        const unrelated = createTestDiary({
          id: "diary-other", sessionPath: "/tmp/other-session", keyLearnings: ["Unrelated project notes"],
        });
        const bullet = createTestBullet({ sourceSessions: [linked.sessionPath, linked.id + ".json"] });
        await setupTestEnv(env, [bullet], [linked, unrelated]);
        const capture = captureConsole();
        try {
          await whyCommand(bullet.id, { json: true, history: false });
          const data = parseJsonSuccessData(capture.logs.join(""));
          expect(data.diaryEntries).toEqual([{ date: "2024-03-04", content: linked.keyLearnings[0] }]);
          expect(data.sourceSessions.map((s: any) => s.snippet)).toEqual(Array(2).fill(linked.keyLearnings[0]));
        } finally {
          capture.restore();
        }
      });
    });

    test("handles empty diary directory gracefully", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-diary123",
          createdAt: "2025-06-15T12:00:00Z",
        });
        await setupTestEnv(env, [bullet], []);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-diary123", { json: true });
        } finally {
          capture.restore();
        }

        expect(process.exitCode).toBe(0);
        const output = parseJsonSuccessData(capture.logs.join(""));
        // diaryEntries should be empty array when no diaries exist
        expect(Array.isArray(output.diaryEntries)).toBe(true);
      });
    });

    test("includes diaryEntries field in result", async () => {
      await withTempCassHome(async (env) => {
        const bullet = createTestBullet({
          id: "b-diary456",
        });
        await setupTestEnv(env, [bullet]);

        const capture = captureConsole();
        process.exitCode = 0;

        try {
          await whyCommand("b-diary456", { json: true });
        } finally {
          capture.restore();
        }

        const output = parseJsonSuccessData(capture.logs.join(""));
        expect(output).toHaveProperty("diaryEntries");
        expect(Array.isArray(output.diaryEntries)).toBe(true);
      });
    });
  });
});

describe("whyCommand history evidence (search pointers)", () => {
  // CASS_PATH (env) outranks config.cassPath; pin it to the stub for the call.
  async function runWhyJson(id: string, flags: Record<string, unknown> = {}, cassPath?: string) {
    const prevCassPath = process.env.CASS_PATH;
    if (cassPath) process.env.CASS_PATH = cassPath;
    const logs: string[] = [];
    const orig = console.log;
    const origErr = console.error;
    console.log = (...a: any[]) => logs.push(a.map(String).join(" "));
    console.error = () => {};
    try {
      await whyCommand(id, { json: true, ...flags });
    } finally {
      console.log = orig;
      console.error = origErr;
      if (prevCassPath === undefined) delete process.env.CASS_PATH;
      else process.env.CASS_PATH = prevCassPath;
    }
    return JSON.parse(logs.join("\n"));
  }

  function pointerPlaybook(searchPointer?: string): Playbook {
    const now = new Date().toISOString();
    return {
      schema_version: 2,
      name: "t",
      description: "",
      metadata: { createdAt: now, totalReflections: 0, totalSessionsProcessed: 0 },
      deprecatedPatterns: [],
      bullets: [
        {
          id: "b-ptr",
          content: "Refresh JWT tokens before expiry",
          category: "auth",
          kind: "workflow_rule",
          type: "rule",
          isNegative: false,
          scope: "global",
          source: "learned",
          state: "active",
          maturity: "candidate",
          createdAt: now,
          updatedAt: now,
          helpfulCount: 0,
          harmfulCount: 0,
          feedbackEvents: [],
          confidenceDecayHalfLifeDays: 90,
          deprecated: false,
          pinned: false,
          tags: [],
          sourceSessions: [],
          sourceAgents: [],
          ...(searchPointer ? { searchPointer } : {}),
        } as PlaybookBullet,
      ],
    };
  }

  test("runs the search pointer against cass and returns the hits", async () => {
    await withTempCassHome(async (env) => {
      const stub = await makeCassStub(env.home, {
        search:
          '[{"source_path":"/s/auth.jsonl","line_number":7,"agent":"claude","snippet":"token expired mid-request","score":0.9}]',
      });
      writeFileSync(env.configPath, JSON.stringify({ cassPath: stub }));
      writeFileSync(env.playbookPath, yaml.stringify(pointerPlaybook("cass search 'jwt expiry' --days 30")));
      const out = await runWhyJson("b-ptr", {}, stub);
      expect(out.data.history.source).toBe("searchPointer");
      expect(out.data.history.query).toBe("jwt expiry");
      expect(out.data.history.hits[0]).toMatchObject({ sessionPath: "/s/auth.jsonl", line: 7 });
    });
  });

  test("falls back to the rule text, and --no-history skips the search", async () => {
    await withTempCassHome(async (env) => {
      const stub = await makeCassStub(env.home, { search: "[]" });
      writeFileSync(env.configPath, JSON.stringify({ cassPath: stub }));
      writeFileSync(env.playbookPath, yaml.stringify(pointerPlaybook()));
      const out = await runWhyJson("b-ptr", {}, stub);
      expect(out.data.history.source).toBe("content");
      expect(out.data.history.hits).toEqual([]);
      const skipped = await runWhyJson("b-ptr", { history: false }, stub);
      expect(skipped.data.history).toBeUndefined();
    });
  });
});

describe("normalizeSearchPointer", () => {
  test("strips the cass command, quotes and flags", () => {
    expect(normalizeSearchPointer("cass search 'jwt expiry' --days 30 --robot")).toBe("jwt expiry");
    expect(normalizeSearchPointer('"oauth refresh token"')).toBe("oauth refresh token");
    expect(normalizeSearchPointer("plain words")).toBe("plain words");
    expect(normalizeSearchPointer("")).toBe("");
    expect(normalizeSearchPointer(undefined)).toBe("");
  });
});
