/**
 * Unit tests for outcome.ts - Implicit feedback and outcome tracking
 *
 * Tests the core functions:
 * - detectSentiment: Sentiment detection from user text
 * - scoreImplicitFeedback: Scoring logic for outcome signals
 * - recordOutcome: Persistence with sanitization
 * - loadOutcomes: Loading with sanitization
 */
import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import {
  detectSentiment,
  loadOutcomes,
  type OutcomeInput,
  type OutcomeRecord,
  persistOutcomeRecord,
  prepareOutcome,
  recordOutcome,
  scoreImplicitFeedback,
} from "../src/outcome.js";
import { createEmptyPlaybook } from "../src/playbook.js";
import { FeedbackEventSchema, OutcomeInputSchema, OutcomeRecordSchema } from "../src/types.js";
import { createTestConfig } from "./helpers/factories.js";
import { type TestEnv, withTempCassHome } from "./helpers/temp.js";
import { formatRemoteSessionReference } from "../src/utils.js";

describe("transcript evidence validation", () => {
  const key = `te1:${"a".repeat(64)}`;
  const input = {
    sessionId: "/tmp/transcript.jsonl", outcome: "success", autoGraded: true,
    rulesUsed: ["b-evidence1"], transcriptEvidence: [{ ruleId: "b-evidence1", recordKeys: [key] }],
  };

  it("preserves source metadata in both prepared records and feedback events", () => {
    expect(OutcomeInputSchema.parse(input).transcriptEvidence).toEqual(input.transcriptEvidence);
    expect(OutcomeRecordSchema.parse({ ...input, recordedAt: "2026-10-21T00:00:00Z", path: "/tmp/outcomes.jsonl" }).transcriptEvidence)
      .toEqual(input.transcriptEvidence);
    expect(FeedbackEventSchema.parse({ type: "helpful", timestamp: "2026-10-21T00:00:00Z", transcriptEvidenceKeys: [key] }).transcriptEvidenceKeys)
      .toEqual([key]);
  });

  it.each([
    ["manual verdict", { autoGraded: false }],
    ["unlisted rule", { transcriptEvidence: [{ ruleId: "b-foreign1", recordKeys: [key] }] }],
    ["duplicate rule", { transcriptEvidence: [...input.transcriptEvidence, ...input.transcriptEvidence] }],
    ["duplicate key", { transcriptEvidence: [{ ruleId: "b-evidence1", recordKeys: [key, key] }] }],
    ["missing key", { transcriptEvidence: [{ ruleId: "b-evidence1", recordKeys: [] }] }],
    ["invalid key", { transcriptEvidence: [{ ruleId: "b-evidence1", recordKeys: ["raw transcript content"] }] }],
  ])("rejects %s metadata before preparation and pending-record replay", (_name, changes) => {
    const value = { ...input, ...changes };
    expect(OutcomeInputSchema.safeParse(value).success).toBe(false);
    expect(OutcomeRecordSchema.safeParse({ ...value, recordedAt: "2026-10-21T00:00:00Z", path: "/tmp/outcomes.jsonl" }).success).toBe(false);
  });

  it("distinguishes explicit abstention from legacy outcomes with unknown evidence", () => {
    expect(OutcomeInputSchema.parse({ ...input, transcriptEvidence: [] }).transcriptEvidence).toEqual([]);
    expect(OutcomeInputSchema.parse({ sessionId: "legacy", outcome: "success", autoGraded: true }).transcriptEvidence).toBeUndefined();
  });
});

describe("detectSentiment", () => {
  describe("positive patterns", () => {
    it("detects 'that worked' as positive", () => {
      expect(detectSentiment("that worked perfectly")).toBe("positive");
    });

    it("detects 'perfect' as positive", () => {
      expect(detectSentiment("Perfect!")).toBe("positive");
    });

    it("detects 'thanks' as positive", () => {
      expect(detectSentiment("Thanks for the help")).toBe("positive");
    });

    it("detects 'great' as positive", () => {
      expect(detectSentiment("Great job")).toBe("positive");
    });

    it("detects 'exactly what i needed' as positive", () => {
      expect(detectSentiment("That's exactly what I needed")).toBe("positive");
    });

    it("detects 'solved it' as positive", () => {
      expect(detectSentiment("You solved it")).toBe("positive");
    });
  });

  describe("negative patterns", () => {
    it("detects 'that's wrong' as negative", () => {
      expect(detectSentiment("That's wrong")).toBe("negative");
    });

    it("detects 'that is wrong' as negative", () => {
      expect(detectSentiment("That is wrong")).toBe("negative");
    });

    it("detects 'doesn't work' as negative", () => {
      expect(detectSentiment("This doesn't work")).toBe("negative");
    });

    it("detects 'broke' as negative", () => {
      expect(detectSentiment("You broke the build")).toBe("negative");
    });

    it("detects 'not what i wanted' as negative", () => {
      expect(detectSentiment("That's not what I wanted")).toBe("negative");
    });

    it("detects 'try again' as negative", () => {
      expect(detectSentiment("Please try again")).toBe("negative");
    });

    it("detects 'undo' as negative", () => {
      expect(detectSentiment("Can you undo that?")).toBe("negative");
    });
  });

  describe("neutral cases", () => {
    it("returns neutral for undefined input", () => {
      expect(detectSentiment(undefined)).toBe("neutral");
    });

    it("returns neutral for empty string", () => {
      expect(detectSentiment("")).toBe("neutral");
    });

    it("returns neutral for text with no sentiment markers", () => {
      expect(detectSentiment("Please implement the login feature")).toBe("neutral");
    });

    it("returns neutral when positive and negative counts are equal", () => {
      // "thanks" (positive) + "try again" (negative) = tie
      expect(detectSentiment("Thanks but please try again")).toBe("neutral");
    });
  });

  describe("case insensitivity", () => {
    it("matches UPPERCASE patterns", () => {
      expect(detectSentiment("THAT WORKED")).toBe("positive");
    });

    it("matches MixedCase patterns", () => {
      expect(detectSentiment("That's WRONG")).toBe("negative");
    });
  });
});

describe("scoreImplicitFeedback", () => {
  describe("outcome-based scoring", () => {
    it("returns helpful for success outcome", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.type).toBe("helpful");
      expect(result!.context).toContain("success");
    });

    it("returns harmful for failure outcome", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "failure",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.type).toBe("harmful");
      expect(result!.context).toContain("failure");
    });

    it("handles partial outcome with small scores", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "partial",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      // With equal small scores (0.1 each), helpful wins (>=)
      expect(result!.type).toBe("helpful");
      expect(result!.context).toContain("partial");
    });

    it("handles mixed outcome with small scores", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "mixed",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).toContain("mixed");
    });
  });

  describe("duration-based scoring", () => {
    it("adds bonus for fast completion (under 10 min) on success", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        durationSec: 300, // 5 minutes
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.type).toBe("helpful");
      expect(result!.context).toContain("fast");
      expect(result!.decayedValue).toBeGreaterThan(1); // 1 (success) + 0.5 (fast)
    });

    it("does not add fast bonus on failure even if quick", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "failure",
        durationSec: 60, // 1 minute
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).not.toContain("fast");
    });

    it("adds penalty for slow completion (over 1 hour)", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        durationSec: 4000, // Over 1 hour
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).toContain("slow");
    });

    it("ignores zero duration", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        durationSec: 0,
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).not.toContain("fast");
    });
  });

  describe("error-based scoring", () => {
    it("adds moderate penalty for single error", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        errorCount: 1,
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).toContain("error");
    });

    it("adds larger penalty for 2+ errors", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        errorCount: 3,
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).toContain("errors>=2");
    });

    it("no penalty for zero errors", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        errorCount: 0,
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).not.toContain("error");
    });
  });

  describe("retry-based scoring", () => {
    it("adds penalty for retries", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        hadRetries: true,
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).toContain("retries");
    });

    it("no penalty when hadRetries is false", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        hadRetries: false,
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).not.toContain("retries");
    });
  });

  describe("sentiment-based scoring", () => {
    it("adds bonus for positive sentiment", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        sentiment: "positive",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).toContain("sentiment+");
    });

    it("adds penalty for negative sentiment", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        sentiment: "negative",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).toContain("sentiment-");
    });

    it("no change for neutral sentiment", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        sentiment: "neutral",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.context).not.toContain("sentiment");
    });
  });

  describe("combined scoring", () => {
    it("success can become harmful with many negative signals", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success", // +1 helpful
        durationSec: 5000, // +0.3 harmful (slow)
        errorCount: 3, // +0.7 harmful
        hadRetries: true, // +0.5 harmful
        sentiment: "negative", // +0.5 harmful
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      // 1.0 helpful vs 2.0 harmful
      expect(result!.type).toBe("harmful");
    });

    it("failure can be mitigated by positive signals (but stays harmful)", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "failure", // +1 harmful
        sentiment: "positive", // +0.3 helpful
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.type).toBe("harmful");
    });

    it("decayedValue is clamped to max 2", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "success",
        durationSec: 60, // fast
        sentiment: "positive",
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.decayedValue).toBeLessThanOrEqual(2);
    });

    it("decayedValue is clamped to min 0.1", () => {
      const input: OutcomeInput = {
        sessionId: "test-session",
        outcome: "partial", // 0.1 each
      };
      const result = scoreImplicitFeedback(input);
      expect(result).not.toBeNull();
      expect(result!.decayedValue).toBeGreaterThanOrEqual(0.1);
    });
  });

  // Regression suite for #56: a non-failure session must never manufacture a
  // `harmful` mark from weak, incidental signals, and an auto-graded session
  // whose rule set is the injected context must never blanket-blame harm.
  describe("#56 harm-attribution policy", () => {
    it("does NOT mark mixed + single error as harmful (the corpus flood)", () => {
      // This is the exact incident scenario: a `mixed` session with errorCount 1.
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "mixed",
        errorCount: 1,
      });
      // Net harm (0.3) is below the override margin -> abstain, never harmful.
      expect(result?.type).not.toBe("harmful");
      expect(result).toBeNull();
    });

    it("does NOT mark partial + single error as harmful", () => {
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "partial",
        errorCount: 1,
      });
      expect(result).toBeNull();
    });

    it("does NOT mark mixed + negative sentiment as harmful", () => {
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "mixed",
        sentiment: "negative",
      });
      expect(result).toBeNull();
    });

    it("does NOT mark mixed + retries as harmful", () => {
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "mixed",
        hadRetries: true,
      });
      expect(result).toBeNull();
    });

    it("still allows mixed -> harmful when negative evidence is overwhelming", () => {
      // 2+ errors (0.7) + retries (0.5) + negative sentiment (0.5) = 1.7 net harm,
      // which clears the 1.0 override margin: a genuine pile-up still flips.
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "mixed",
        errorCount: 3,
        hadRetries: true,
        sentiment: "negative",
      });
      expect(result?.type).toBe("harmful");
    });

    it("still credits a pure mixed/partial session as helpful (non-null)", () => {
      expect(scoreImplicitFeedback({ sessionId: "s", outcome: "mixed" })?.type).toBe("helpful");
      expect(scoreImplicitFeedback({ sessionId: "s", outcome: "partial" })?.type).toBe("helpful");
    });

    it("suppresses harm for an auto-graded session with a blast-radius rule set", () => {
      // A genuine `failure` that injected the whole context (50 shown rules) must
      // NOT blanket-condemn all of them: we cannot attribute the failure to any
      // specific shown rule.
      const big = Array.from({ length: 50 }, (_, i) => `b-rule${i}0`);
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "failure",
        errorCount: 1,
        rulesUsed: big,
        autoGraded: true,
      });
      expect(result?.type).not.toBe("harmful");
      expect(result).toBeNull();
    });

    it("still grades harm for an auto-graded FAILURE with a small (citation-sized) rule set", () => {
      // Small-N deliberate-citation-sized sets on a real failure are trusted.
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "failure",
        rulesUsed: ["b-abc123", "b-def456"],
        autoGraded: true,
      });
      expect(result?.type).toBe("harmful");
    });

    it("does NOT apply the blast-radius guard to manual (non-auto) outcomes", () => {
      // A user who explicitly lists many rules in `cm outcome failure ...` is
      // trusted — the guard only fires for auto-harvested (shown) rule sets.
      const big = Array.from({ length: 50 }, (_, i) => `b-rule${i}0`);
      const result = scoreImplicitFeedback({
        sessionId: "s",
        outcome: "failure",
        rulesUsed: big,
        // autoGraded intentionally unset (manual path)
      });
      expect(result?.type).toBe("harmful");
    });
  });
});

describe("recordOutcome", () => {
  it("records outcome to outcomes.jsonl file", async () => {
    await withTempCassHome(async (env) => {
      // Change to temp dir to isolate from repo's .cass
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        const input: OutcomeInput = {
          sessionId: "test-session-123",
          outcome: "success",
          rulesUsed: ["rule-1", "rule-2"],
          notes: "Test notes",
          task: "Test task",
        };

        const record = await recordOutcome(input, config);

        expect(record.sessionId).toBe("test-session-123");
        expect(record.outcome).toBe("success");
        expect(record.rulesUsed).toEqual(["rule-1", "rule-2"]);
        expect(record.notes).toBe("Test notes");
        expect(record.task).toBe("Test task");
        expect(record.recordedAt).toBeDefined();
        expect(record.path).toContain("outcomes.jsonl");
      } finally {
        process.chdir(originalCwd);
      }
    }, "record-outcome");
  });

  it("sanitizes notes and task fields", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        const input: OutcomeInput = {
          sessionId: "test-session",
          outcome: "success",
          notes: "Secret: sk-12345678901234567890123456789012345678901234567890",
          task: "Use API key sk-abcdefghijklmnopqrstuvwxyz123456789012345678",
        };

        const record = await recordOutcome(input, config);

        // Should be sanitized (API key patterns replaced)
        expect(record.notes).not.toContain("sk-12345678901234567890123456789012345678901234567890");
        expect(record.task).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456789012345678");
      } finally {
        process.chdir(originalCwd);
      }
    }, "sanitize-outcome");
  });

  it("creates parent directory if not exists", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        const input: OutcomeInput = {
          sessionId: "test-session",
          outcome: "success",
        };

        const record = await recordOutcome(input, config);

        // Verify file was created
        const exists = await fs
          .stat(record.path)
          .then(() => true)
          .catch(() => false);
        expect(exists).toBe(true);
      } finally {
        process.chdir(originalCwd);
      }
    }, "create-dir-outcome");
  });

  it("appends to existing outcomes file", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        // Record two outcomes
        await recordOutcome({ sessionId: "session-1", outcome: "success" }, config);
        await recordOutcome({ sessionId: "session-2", outcome: "failure" }, config);

        // Load and verify both exist
        const outcomes = await loadOutcomes(config);
        expect(outcomes.length).toBe(2);
        expect(outcomes.map((o) => o.sessionId)).toContain("session-1");
        expect(outcomes.map((o) => o.sessionId)).toContain("session-2");
      } finally {
        process.chdir(originalCwd);
      }
    }, "append-outcome");
  });

  it("defaults rulesUsed to empty array", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        const input: OutcomeInput = {
          sessionId: "test-session",
          outcome: "success",
          // No rulesUsed provided
        };

        const record = await recordOutcome(input, config);
        expect(record.rulesUsed).toEqual([]);
      } finally {
        process.chdir(originalCwd);
      }
    }, "default-rules-outcome");
  });
});

describe("outcome recovery ownership", () => {
  it("retains the prepared global playbook owner through validation, persistence, and loading", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const record = await prepareOutcome({
        sessionId: "owned-outcome", workspace: env.home, outcome: "success",
      }, config);
      const owner = path.join(await fs.realpath(path.dirname(env.playbookPath)), path.basename(env.playbookPath));
      expect(record.globalPlaybookPath).toBe(owner);
      expect(OutcomeRecordSchema.parse(record).globalPlaybookPath).toBe(owner);
      await persistOutcomeRecord(record, config);
      const bytes = await fs.readFile(record.path, "utf8");
      expect(JSON.parse(bytes).globalPlaybookPath).toBe(owner);
      expect((await loadOutcomes(config, 100, env.home))[0]?.globalPlaybookPath).toBe(owner);
      await persistOutcomeRecord(record, config);
      expect(await fs.readFile(record.path, "utf8")).toBe(bytes);
    }, "outcome-recovery-owner");
  });

  it("preserves an interrupted tail and retries an old event without buffering the archive", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const input = { sessionId: "task", workspace: env.home, outcome: "success" } as const;
      const prior = await prepareOutcome(input, config);
      const next = await prepareOutcome(input, config);
      const filler = Array.from({ length: 1800 }, (_, i) => JSON.stringify({ id: "other-" + i, text: "✓".repeat(40) })).join("\n");
      const prefix = JSON.stringify(prior) + "\n" + filler + "\n" + '{"incomplete":';
      await fs.writeFile(prior.path, prefix);
      const reads = spyOn(fs, "readFile");
      try {
        await persistOutcomeRecord(prior, config);
        await persistOutcomeRecord(next, config);
        await persistOutcomeRecord(next, config);
        expect(reads.mock.calls.some(([file]) => String(file) === prior.path)).toBe(false);
      } finally {
        reads.mockRestore();
      }
      const bytes = await fs.readFile(prior.path, "utf8");
      expect(bytes.startsWith(prefix + "\n")).toBe(true);
      const appended = bytes.slice(prefix.length + 1).trimEnd().split("\n");
      expect(appended).toHaveLength(1);
      expect(JSON.parse(appended[0])).toMatchObject({ id: next.id, sessionId: next.sessionId });
    });
  });

  it("replays a legacy same-ID event without duplicating it or relaxing its verdict and rule targets", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const record = await prepareOutcome({
        sessionId: "legacy-pending-outcome", workspace: env.home,
        outcome: "success", rulesUsed: ["b-legacy1"],
      }, config);
      const { globalPlaybookPath: _owner, ...legacy } = record;
      const original = JSON.stringify(legacy) + "\n";
      await fs.writeFile(record.path, original);
      const replayed = await persistOutcomeRecord(record, config);
      expect(replayed.id).toBe(record.id);
      expect(replayed.globalPlaybookPath).toBe(record.globalPlaybookPath);
      await persistOutcomeRecord(legacy, config);
      expect(await fs.readFile(record.path, "utf8")).toBe(original);
      await expect(persistOutcomeRecord({ ...record, outcome: "failure" }, config))
        .rejects.toThrow(/different event/);
      await expect(persistOutcomeRecord({
        ...record, ruleTargets: [{ ruleId: "b-legacy1", playbookPath: env.playbookPath }],
      }, config)).rejects.toThrow(/different event/);
      expect(await fs.readFile(record.path, "utf8")).toBe(original);
    }, "legacy-outcome-recovery-owner");
  });

  it("does not reuse an outcome ID for a different explicitly bound global playbook", async () => {
    await withTempCassHome(async (env) => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const record = await prepareOutcome({
        sessionId: "same-session-two-configs", workspace: env.home, outcome: "success",
      }, config);
      await persistOutcomeRecord(record, config);
      const original = await fs.readFile(record.path, "utf8");
      const otherConfig = createTestConfig({ playbookPath: path.join(env.cassMemoryDir, "other-playbook.yaml") });
      const other = await prepareOutcome({
        sessionId: record.sessionId, workspace: env.home, outcome: "success",
      }, otherConfig);
      await expect(persistOutcomeRecord({
        ...record, globalPlaybookPath: other.globalPlaybookPath,
      }, otherConfig)).rejects.toThrow(/different|owner/i);
      expect(await fs.readFile(record.path, "utf8")).toBe(original);
    }, "foreign-outcome-recovery-owner");
  });

  const posixIt = process.platform === "win32" ? it.skip : it;
  posixIt("canonicalizes the owner directory while retaining a final playbook symlink's address", async () => {
    await withTempCassHome(async (env) => {
      const directoryAlias = path.join(env.home, "memory-alias");
      const playbookLink = path.join(env.cassMemoryDir, "playbook-link.yaml");
      await fs.symlink(env.cassMemoryDir, directoryAlias, "dir");
      await fs.writeFile(env.playbookPath, JSON.stringify(createEmptyPlaybook()));
      await fs.symlink(env.playbookPath, playbookLink);
      const config = createTestConfig({ playbookPath: path.join(directoryAlias, "playbook-link.yaml") });
      const record = await prepareOutcome({
        sessionId: "aliased-playbook-owner", workspace: env.home, outcome: "success",
      }, config);
      expect(record.globalPlaybookPath).toBe(path.join(await fs.realpath(env.cassMemoryDir), "playbook-link.yaml"));
      expect(record.globalPlaybookPath).not.toBe(await fs.realpath(playbookLink));
      await persistOutcomeRecord(record, config);
      expect(JSON.parse(await fs.readFile(record.path, "utf8")).globalPlaybookPath).toBe(record.globalPlaybookPath);
    }, "aliased-outcome-recovery-owner");
  });
});

describe("loadOutcomes", () => {
  const writeSourcePolicy = async (workspace: string, patterns: string[]): Promise<void> => {
    await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
    await fs.mkdir(path.join(workspace, ".cass"), { recursive: true });
    await fs.writeFile(path.join(workspace, ".cass", "config.json"),
      JSON.stringify({ sanitization: { extraPatterns: patterns } }));
  };
  const withSourceHome = async (run: (env: TestEnv) => Promise<void>): Promise<void> => {
    await withTempCassHome(async env => {
      const cwd = process.cwd();
      try {
        process.chdir(env.home);
        await run(env);
      } finally {
        process.chdir(cwd);
      }
    }, "outcome-source-policy");
  };

  it("reapplies all current source policies while preserving immutable retry identity and stored bytes", async () => {
    await withSourceHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      config.sanitization.extraPatterns = ["CALLER_PRIVATE"];
      const source = path.join(env.home, "source");
      const recorded = path.join(env.home, "recorded");
      await writeSourcePolicy(env.home, ["SELECTED_PRIVATE"]);
      // This source pattern needs an anchor that the caller also redacts.
      await writeSourcePolicy(source, ["CALLER_PRIVATE SOURCE_PRIVATE"]);
      await writeSourcePolicy(recorded, ["RECORDED_PRIVATE"]);
      const sessionId = path.join(env.home, "outcome-source.jsonl");
      await fs.writeFile(sessionId, JSON.stringify({ type: "session_meta", payload: { cwd: recorded } }));
      const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
      const text = "CALLER_PRIVATE SOURCE_PRIVATE SELECTED_PRIVATE RECORDED_PRIVATE LATER_PRIVATE";
      const raw = {
        id: "private-outcome", requestDigest: "a".repeat(64), sessionId,
        workspace: source, outcome: "success", notes: text, task: text,
        recordedAt: "2026-01-01T10:00:00Z", path: log,
        globalPlaybookPath: env.playbookPath, rulesUsed: [], ruleTargets: [],
      };
      const original = JSON.stringify(raw) + "\n";
      await fs.writeFile(log, original);
      const [first] = await loadOutcomes(config, 100, env.home);
      for (const secret of ["CALLER_PRIVATE", "SOURCE_PRIVATE", "SELECTED_PRIVATE", "RECORDED_PRIVATE"]) {
        expect(first.notes).not.toContain(secret);
        expect(first.task).not.toContain(secret);
      }
      expect(first.notes).toContain("LATER_PRIVATE");
      const restoredText: OutcomeRecord = { ...first, notes: raw.notes, task: raw.task };
      expect(restoredText).toEqual(OutcomeRecordSchema.parse(raw));
      await writeSourcePolicy(recorded, ["RECORDED_PRIVATE", "LATER_PRIVATE"]);
      const [refreshed] = await loadOutcomes(config, 100, env.home);
      expect(refreshed.notes).not.toContain("LATER_PRIVATE");
      expect(refreshed.task).not.toContain("LATER_PRIVATE");
      // A read-time projection must remain usable for a retry without appending
      // another event or changing any stored ownership/feedback identity.
      await persistOutcomeRecord(refreshed, config);
      expect(await fs.readFile(log, "utf8")).toBe(original);
    });
  });

  it("recovers a legacy outcome's source policy from absolute local transcript metadata", async () => {
    await withSourceHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const source = path.join(env.home, "legacy-source");
      await writeSourcePolicy(source, ["LEGACY_PRIVATE"]);
      const sessionId = path.join(env.home, "legacy-outcome.jsonl");
      await fs.writeFile(sessionId, JSON.stringify({ cwd: source }));
      const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
      const raw = { sessionId, outcome: "success", notes: "LEGACY_PRIVATE",
        task: "Review LEGACY_PRIVATE", recordedAt: "2026-01-01T10:00:00Z", path: log };
      const original = JSON.stringify(raw) + "\n";
      await fs.writeFile(log, original);
      const [record] = await loadOutcomes(config, 100, env.home);
      expect(record.notes).toBe("[REDACTED]");
      expect(record.task).toBe("Review [REDACTED]");
      expect(record.workspace).toBeUndefined();
      expect(record.sessionId).toBe(sessionId);
      expect(await fs.readFile(log, "utf8")).toBe(original);
    });
  });

  for (const [label, content] of [
    ["malformed", "{"],
    ["invalid-regex", JSON.stringify({ sanitization: { extraPatterns: ["["] } })],
    ["unsafe-regex", JSON.stringify({ sanitization: { extraPatterns: ["(a+)+"] } })],
    ["unreadable", undefined],
  ] as const) {
    it("rejects complete outcome history for " + label + " source policy without blocking unrelated targeted reads", async () => {
      await withSourceHome(async env => {
        const config = createTestConfig({ playbookPath: env.playbookPath });
        const source = path.join(env.home, "unverified-source");
        await fs.mkdir(path.join(source, ".git"), { recursive: true });
        await fs.mkdir(path.join(source, ".cass"), { recursive: true });
        const policy = path.join(source, ".cass", "config.json");
        if (content === undefined) await fs.mkdir(policy);
        else await fs.writeFile(policy, content);
        const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
        const base = { outcome: "success", recordedAt: "2026-01-01T10:00:00Z", path: log };
        const records = [
          { ...base, sessionId: "private", workspace: source, notes: "PRIVATE_VALUE" },
          { ...base, sessionId: "public", workspace: env.home, notes: "Safe summary" },
        ];
        const original = records.map(record => JSON.stringify(record)).join("\n") + "\n";
        await fs.writeFile(log, original);
        await expect(loadOutcomes(config, 100, env.home)).rejects.toThrow(
          "Outcome history unavailable: source sanitization policy could not be verified",
        );
        const selected = await loadOutcomes(config, 100, env.home, "public");
        expect(selected).toHaveLength(1);
        expect(selected[0].notes).toBe("Safe summary");
        expect(await fs.readFile(log, "utf8")).toBe(original);
      });
    });
  }

  for (const location of ["caller", "selected"] as const) {
    it("strictly verifies the " + location + " project policy even when the loaded config fell back", async () => {
      await withSourceHome(async env => {
        const config = createTestConfig({ playbookPath: env.playbookPath });
        const project = path.join(env.home, location);
        await writeSourcePolicy(project, []);
        await fs.writeFile(path.join(project, ".cass", "config.json"), "{");
        if (location === "caller") process.chdir(project);
        const workspace = location === "selected" ? project : env.home;
        const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
        await fs.writeFile(log, JSON.stringify({ sessionId: "legacy", outcome: "success",
          notes: "Private summary", recordedAt: "2026-01-01T10:00:00Z", path: log }) + "\n");
        await expect(loadOutcomes(config, 100, workspace)).rejects.toThrow(
          "Outcome history unavailable: source sanitization policy could not be verified",
        );
      });
    });
  }

  it("rejects an invalid current redaction pattern rather than exporting partially sanitized history", async () => {
    await withSourceHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      config.sanitization.extraPatterns = ["["];
      const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
      await fs.writeFile(log, JSON.stringify({ sessionId: "manual", outcome: "success",
        notes: "Private summary", recordedAt: "2026-01-01T10:00:00Z", path: log }) + "\n");
      await expect(loadOutcomes(config, 100, env.home)).rejects.toThrow(
        "Outcome history unavailable: source sanitization policy could not be verified",
      );
    });
  });

  it("honors disabled sanitization without consulting invalid caller or source policies", async () => {
    await withSourceHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      config.sanitization.enabled = false;
      config.sanitization.extraPatterns = ["["];
      await writeSourcePolicy(env.home, []);
      await fs.writeFile(path.join(env.home, ".cass", "config.json"), "{");
      const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
      const raw = { sessionId: "manual", outcome: "success", workspace: env.home,
        notes: "PRIVATE_VALUE", task: "PRIVATE_TASK", recordedAt: "2026-01-01T10:00:00Z", path: log };
      const original = JSON.stringify(raw) + "\n";
      await fs.writeFile(log, original);
      expect(await loadOutcomes(config, 100, env.home)).toEqual([OutcomeRecordSchema.parse(raw)]);
      expect(await fs.readFile(log, "utf8")).toBe(original);
    });
  });

  it("never treats remote or malformed host-qualified references as local policy authority", async () => {
    await withSourceHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      config.sanitization.extraPatterns = ["CALLER_PRIVATE"];
      const source = path.join(env.home, "remote-collision");
      await writeSourcePolicy(source, []);
      await fs.writeFile(path.join(source, ".cass", "config.json"), "{");
      const localTranscript = path.join(env.home, "remote-transcript.jsonl");
      await fs.writeFile(localTranscript, JSON.stringify({ cwd: source }));
      const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
      const base = { outcome: "success", recordedAt: "2026-01-01T10:00:00Z", path: log,
        notes: "CALLER_PRIVATE REMOTE_ONLY_PRIVATE" };
      const raw = [
        { ...base, sessionId: formatRemoteSessionReference("archive-host", localTranscript),
          workspace: formatRemoteSessionReference("archive-host", source) },
        { ...base, sessionId: " CASS-REMOTE:malformed ", workspace: " CASS-REMOTE:malformed " },
      ];
      const original = raw.map(record => JSON.stringify(record)).join("\n") + "\n";
      await fs.writeFile(log, original);
      const records = await loadOutcomes(config, 100, env.home);
      expect(records).toHaveLength(2);
      expect(records.map(record => record.sessionId)).toEqual(raw.map(record => record.sessionId));
      expect(records.map(record => record.workspace)).toEqual(raw.map(record => record.workspace));
      expect(records.map(record => record.notes)).toEqual([
        "[REDACTED] REMOTE_ONLY_PRIVATE", "[REDACTED] REMOTE_ONLY_PRIVATE",
      ]);
      expect(await fs.readFile(log, "utf8")).toBe(original);
    });
  });

  it("returns empty array when file does not exist", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        const outcomes = await loadOutcomes(config);
        expect(outcomes).toEqual([]);
      } finally {
        process.chdir(originalCwd);
      }
    }, "load-empty-outcome");
  });

  it("loads outcomes from file", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        // Record some outcomes first
        await recordOutcome({ sessionId: "s1", outcome: "success", task: "Task 1" }, config);
        await recordOutcome({ sessionId: "s2", outcome: "failure", task: "Task 2" }, config);
        await recordOutcome({ sessionId: "s3", outcome: "partial", task: "Task 3" }, config);

        const outcomes = await loadOutcomes(config);
        expect(outcomes.length).toBe(3);
        expect(outcomes[0].sessionId).toBe("s1");
        expect(outcomes[1].sessionId).toBe("s2");
        expect(outcomes[2].sessionId).toBe("s3");
      } finally {
        process.chdir(originalCwd);
      }
    }, "load-outcomes");
  });

  it("respects limit parameter", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        // Record 5 outcomes
        for (let i = 1; i <= 5; i++) {
          await recordOutcome({ sessionId: `s${i}`, outcome: "success" }, config);
        }

        const outcomes = await loadOutcomes(config, 2);
        expect(outcomes.length).toBe(2);
        // Should get the last 2 (most recent)
        expect(outcomes[0].sessionId).toBe("s4");
        expect(outcomes[1].sessionId).toBe("s5");
      } finally {
        process.chdir(originalCwd);
      }
    }, "load-limit-outcome");
  });

  it("handles malformed JSON lines gracefully", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        // Record one valid outcome
        await recordOutcome({ sessionId: "valid", outcome: "success" }, config);

        // Manually append malformed line
        const outcomesPath = path.join(env.cassMemoryDir, "outcomes.jsonl");
        await fs.appendFile(outcomesPath, "{ invalid json }\n");

        // Record another valid outcome
        await recordOutcome({ sessionId: "valid2", outcome: "failure" }, config);

        const outcomes = await loadOutcomes(config);
        // Should have 2 valid outcomes, malformed line ignored
        expect(outcomes.length).toBe(2);
        expect(outcomes.map((o) => o.sessionId)).toContain("valid");
        expect(outcomes.map((o) => o.sessionId)).toContain("valid2");
      } finally {
        process.chdir(originalCwd);
      }
    }, "load-malformed-outcome");
  });

  it("returns the newest valid matching events in log order across UTF-8 block boundaries", async () => {
    await withTempCassHome(async env => {
      const config = createTestConfig({ playbookPath: env.playbookPath });
      const log = path.join(env.cassMemoryDir, "outcomes.jsonl");
      const record = { sessionId: "s", outcome: "success", recordedAt: "2026-01-01T10:00:00Z", path: log };
      const notes = "月🍎".repeat(22_000);
      const entries = [
        { ...record, task: "older" },
        { ...record, notes, task: "first" },
        { ...record, task: "second" },
        { ...record, sessionId: "other" },
        { sessionId: "s" },
      ];
      await fs.writeFile(log, entries.map(entry => JSON.stringify(entry)).join("\r\n") + "\n{");
      const selected = await loadOutcomes(config, 2, env.home, "s");
      expect(selected.map(entry => entry.task)).toEqual(["first", "second"]);
      expect(selected[0].notes).toBe(notes);
      expect((await loadOutcomes(config, 1, env.home))[0].sessionId).toBe("other");
      expect(await loadOutcomes(config, 1, env.home, "absent")).toEqual([]);
    });
  });

  it("sanitizes notes and task on load", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        // Manually write outcome with unsanitized content
        const outcomesPath = path.join(env.cassMemoryDir, "outcomes.jsonl");
        await fs.mkdir(path.dirname(outcomesPath), { recursive: true });

        const rawOutcome = {
          sessionId: "test",
          outcome: "success",
          notes: "API key: sk-12345678901234567890123456789012345678901234567890",
          task: "Testing task",
          recordedAt: new Date().toISOString(),
          path: outcomesPath,
          rulesUsed: [],
        };
        await fs.writeFile(outcomesPath, JSON.stringify(rawOutcome) + "\n");

        const outcomes = await loadOutcomes(config);
        expect(outcomes.length).toBe(1);
        // Notes should be sanitized on load
        expect(outcomes[0].notes).not.toContain(
          "sk-12345678901234567890123456789012345678901234567890",
        );
      } finally {
        process.chdir(originalCwd);
      }
    }, "load-sanitize-outcome");
  });

  it("handles empty lines in file", async () => {
    await withTempCassHome(async (env) => {
      const originalCwd = process.cwd();
      process.chdir(env.home);

      try {
        const config = createTestConfig({
          playbookPath: path.join(env.cassMemoryDir, "playbook.yaml"),
        });

        // Manually write file with empty lines
        const outcomesPath = path.join(env.cassMemoryDir, "outcomes.jsonl");
        await fs.mkdir(path.dirname(outcomesPath), { recursive: true });

        const outcome1 = JSON.stringify({
          sessionId: "s1",
          outcome: "success",
          recordedAt: new Date().toISOString(),
          path: outcomesPath,
          rulesUsed: [],
        });
        const outcome2 = JSON.stringify({
          sessionId: "s2",
          outcome: "failure",
          recordedAt: new Date().toISOString(),
          path: outcomesPath,
          rulesUsed: [],
        });

        await fs.writeFile(outcomesPath, `${outcome1}\n\n\n${outcome2}\n`);

        const outcomes = await loadOutcomes(config);
        expect(outcomes.length).toBe(2);
      } finally {
        process.chdir(originalCwd);
      }
    }, "load-empty-lines-outcome");
  });
});
