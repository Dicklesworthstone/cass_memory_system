/**
 * Unit tests for auto-outcome recording in reflect pipeline.
 *
 * Tests the new functions added to outcome.ts:
 * - extractRuleIdsFromTranscript: Extracts bullet IDs from session content
 * - classifySessionOutcome: Classifies session outcome via heuristics
 *
 * And the integration in orchestrator.ts:
 * - Auto-recording outcomes during reflection
 * - Inline feedback extraction during reflection
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { undoCommand } from "../src/commands/undo.js";
import {
  buildTranscriptEvidence,
  buildTranscriptRecordEvidence,
  classifySessionOutcome,
  detectSentiment,
  extractRuleIdsFromTranscript,
  loadOutcomes,
  scoreImplicitFeedback,
} from "../src/outcome.js";
import { orchestrateReflection, type ReflectionOutcome } from "../src/orchestrator.js";
import { feedbackDefinitionHash, loadPlaybook, savePlaybook } from "../src/playbook.js";
import { CM_SUBPROCESS_PAYLOAD_BEGIN, CM_SUBPROCESS_PAYLOAD_END, tagCmSubprocessPrompt } from "../src/subprocess-tag.js";
import { PROMPT_CONTEXT_START, PROMPT_CONTEXT_END } from "../src/sanitize.js";
import type { DiaryEntry, PlaybookDelta } from "../src/types.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { createTestBullet, createTestConfig, createTestPlaybook } from "./helpers/factories.js";
import { withLlmShim } from "./helpers/llm-shim.js";
import { withTempCassHome } from "./helpers/temp.js";

// --- extractRuleIdsFromTranscript ---

describe("extractRuleIdsFromTranscript", () => {
  it("returns empty array for empty/null content", () => {
    expect(extractRuleIdsFromTranscript("")).toEqual([]);
    expect(extractRuleIdsFromTranscript(null as any)).toEqual([]);
    expect(extractRuleIdsFromTranscript(undefined as any)).toEqual([]);
  });

  it("extracts single rule ID", () => {
    const content = "Following rule b-m2x1k5-abc123 for this task";
    expect(extractRuleIdsFromTranscript(content)).toEqual(["b-m2x1k5-abc123"]);
  });

  it("extracts multiple rule IDs", () => {
    const content = `
      Using b-m2x1k5-abc123 and b-n3y2l6-def456 from the playbook.
      Also referencing b-o4z3m7-ghi789 for context.
    `;
    const ids = extractRuleIdsFromTranscript(content);
    expect(ids).toHaveLength(3);
    expect(ids).toContain("b-m2x1k5-abc123");
    expect(ids).toContain("b-n3y2l6-def456");
    expect(ids).toContain("b-o4z3m7-ghi789");
  });

  it("deduplicates repeated IDs", () => {
    const content = `
      Following b-abc123-xyz for auth. Still using b-abc123-xyz here.
      And b-abc123-xyz again in the conclusion.
    `;
    expect(extractRuleIdsFromTranscript(content)).toEqual(["b-abc123-xyz"]);
  });

  it("extracts IDs from JSON context output", () => {
    const content = `{"id": "b-m2x1k5-abc123", "content": "Always use strict mode"}`;
    expect(extractRuleIdsFromTranscript(content)).toEqual(["b-m2x1k5-abc123"]);
  });

  it("extracts IDs from bracketed format", () => {
    const content = `[b-8f3a2c-xyz] ★ Always validate user input (3+ / 0-)`;
    expect(extractRuleIdsFromTranscript(content)).toEqual(["b-8f3a2c-xyz"]);
  });

  it("extracts IDs from inline feedback comments", () => {
    const content = `
      // [cass: helpful b-8f3a2c] - saved debugging time
      function doStuff() {
        // [cass: harmful b-x7k9p1] - wrong advice
      }
    `;
    const ids = extractRuleIdsFromTranscript(content);
    expect(ids).toContain("b-8f3a2c");
    expect(ids).toContain("b-x7k9p1");
  });

  it("handles short-form IDs (6+ chars)", () => {
    const content = "Referencing b-abc123 from the playbook";
    expect(extractRuleIdsFromTranscript(content)).toEqual(["b-abc123"]);
  });

  it("does not match too-short segments", () => {
    // "b-to" should not match (only 2 chars after b-)
    const content = "going from a-to-b-to-c quickly";
    expect(extractRuleIdsFromTranscript(content)).toEqual([]);
  });

  it("does not match common words like b-tree, b-tag", () => {
    const content = "Use a b-tree data structure with b-tag elements";
    expect(extractRuleIdsFromTranscript(content)).toEqual([]);
  });

  it("does not match pure-alpha words like b-spline, b-factor", () => {
    // These are 6+ chars but have no digits — real IDs always have digits
    const content = "Use b-spline curves and compute the b-factor coefficient";
    expect(extractRuleIdsFromTranscript(content)).toEqual([]);
  });

  it("does not match 5-char segments that could be short words", () => {
    const content = "the b-value and b-point were set";
    expect(extractRuleIdsFromTranscript(content)).toEqual([]);
  });

  it("lowercases all IDs for consistency", () => {
    const content = "Using B-ABC123-XYZ and b-abc123-xyz";
    const ids = extractRuleIdsFromTranscript(content);
    expect(ids).toEqual(["b-abc123-xyz"]);
  });

  it("handles content without any rule IDs", () => {
    const content = "Just a normal conversation about coding best practices.";
    expect(extractRuleIdsFromTranscript(content)).toEqual([]);
  });

  it("does not match UUID fragments (regression for #46)", () => {
    // Session paths often contain canonical UUIDs. The previous regex used
    // `\b` which matched at the boundary between `0` and `b` inside a UUID,
    // yielding a false-positive extraction like `b-9695-acef9cb0bbdc`.
    const content =
      "session at ~/.claude/projects/foo/00b8018e-2cd7-4e0b-9695-acef9cb0bbdc.jsonl mentioned";
    const ids = extractRuleIdsFromTranscript(content);
    expect(ids).not.toContain("b-9695-acef9cb0bbdc");
    expect(ids).toEqual([]);
  });

  it("does not match hex-string fragments preceded by hex digits", () => {
    // Belt-and-suspenders: any hex digit ahead of `b-` should block the match.
    const content = "sha 0123456789abcdef0b-cafef00d12 referenced";
    expect(extractRuleIdsFromTranscript(content)).toEqual([]);
  });

  it("still matches valid bullet IDs adjacent to punctuation/whitespace", () => {
    // Real bullet IDs from Date.now().toString(36) + randomBytes look like this.
    // They typically appear at line start, after whitespace, or after `:`/`[`,
    // none of which are hex digits, so the lookbehind permits them.
    const content = "rule b-mn3ot59c-nny4gb applied";
    expect(extractRuleIdsFromTranscript(content)).toContain("b-mn3ot59c-nny4gb");
  });
});

// --- classifySessionOutcome ---

describe("buildTranscriptEvidence", () => {
  const config = createTestConfig();
  const session = "/tmp/evidence-session.jsonl";
  const first = { role: "user", content: "Apply b-evidence1 to verify the exporter with deterministic fixtures." };
  const second = { role: "user", content: "Apply b-evidence2 to the independent tokenizer requirement." };

  it("keeps per-rule evidence stable across full-history and incremental batches", () => {
    const prefix = buildTranscriptEvidence(session, [first], config, { startRecord: 0, ruleIds: ["b-evidence1"] });
    const whole = buildTranscriptEvidence(session, [first, second], config, {
      startRecord: 0, ruleIds: ["b-evidence1", "b-evidence2"],
    });
    const suffix = buildTranscriptEvidence(session, [first, second], config, {
      startRecord: 1, ruleIds: ["b-evidence1", "b-evidence2"],
    });
    expect(whole[0]).toEqual(prefix[0]);
    expect(suffix).toEqual([whole[1]]);
    expect(suffix[0].ruleId).toBe("b-evidence2");
  });

  it("counts identical-record occurrences over the full stream instead of resetting at the suffix", () => {
    const records = [first, { role: "assistant", content: "Complete." }, first];
    const whole = buildTranscriptEvidence(session, records, config, { startRecord: 0, ruleIds: ["b-evidence1"] });
    const suffix = buildTranscriptEvidence(session, records, config, { startRecord: 2, ruleIds: ["b-evidence1"] });
    expect(whole[0].recordKeys).toHaveLength(2);
    expect(whole[0].recordKeys[0]).not.toBe(whole[0].recordKeys[1]);
    expect(suffix[0].recordKeys).toEqual([whole[0].recordKeys[1]]);
  });

  it("bounds feedback at the processed end while retaining full-stream occurrence identities", () => {
    const repeated = { role: "assistant", content: "// [cass: helpful b-evidence1] - verified with an independent fixture" };
    const records = [first, repeated, repeated, second];
    const options = { startRecord: 0, ruleIds: ["b-evidence1", "b-evidence2"] };
    const whole = buildTranscriptRecordEvidence(session, records, config, options);
    const window = buildTranscriptRecordEvidence(session, records, config, { ...options, startRecord: 2, endRecord: 3 });
    expect(window).toEqual([whole[2]]);
    expect(window[0].recordKey).not.toBe(whole[1].recordKey);
    expect(window[0].inlineFeedback).toHaveLength(1);
    expect(buildTranscriptEvidence(session, records, config, { ...options, startRecord: 2, endRecord: 3 })).toEqual([
      { ruleId: "b-evidence1", recordKeys: [whole[2].recordKey] },
    ]);
    expect(buildTranscriptRecordEvidence(session, records, config, { ...options, startRecord: 2, endRecord: 2 })).toEqual([]);
    for (const endRecord of [0, 1.5, 5, Number.NaN]) {
      expect(() => buildTranscriptRecordEvidence(session, records, config, { ...options, startRecord: 1, endRecord })).toThrow("Transcript evidence end");
    }
  });

  it("does not grade a window whose rule mentions are hidden by cross-record privacy patterns", () => {
    const records = [
      { role: "user", content: "BEGIN_PRIVATE" },
      { role: "assistant", content: "// [cass: helpful b-evidence1] - a confidential assessment" },
      { role: "user", content: "END_PRIVATE" },
    ];
    const protectedConfig = createTestConfig({ sanitization: {
      ...config.sanitization, extraPatterns: ["BEGIN_PRIVATE[\\s\\S]*?END_PRIVATE"],
    } });
    expect(buildTranscriptRecordEvidence(session, records, protectedConfig, {
      startRecord: 1, endRecord: 2, ruleIds: ["b-evidence1"],
    })).toEqual([]);
  });

  it("ignores object key order and position shifts while retaining original record differences", () => {
    const record = { ...first, metadata: { a: 1, nested: { x: 1, y: 2 }, b: 2 } };
    const reordered = { metadata: { b: 2, nested: { y: 2, x: 1 }, a: 1 }, content: first.content, role: first.role };
    const options = { startRecord: 0, ruleIds: ["b-evidence1"] };
    const initial = buildTranscriptEvidence(session, [record], config, options);
    expect(buildTranscriptEvidence(session, [second, reordered], config, options)).toEqual(initial);
    expect(buildTranscriptEvidence(session, [{ ...record, content: first.content.toUpperCase() }], config, options))
      .not.toEqual(initial);
  });

  it("keeps raw-record identity across privacy policies but only attributes visible rule mentions", () => {
    const record = { ...first, content: `${first.content} PRIVATE_MARKER` };
    const options = { startRecord: 0, ruleIds: ["b-evidence1"] };
    const stricter = createTestConfig({ sanitization: { ...config.sanitization, extraPatterns: ["PRIVATE_MARKER"] } });
    const initial = buildTranscriptEvidence(session, [record], config, options);
    expect(buildTranscriptEvidence(session, [record], stricter, options)).toEqual(initial);
    expect(JSON.stringify(initial)).not.toContain("PRIVATE_MARKER");
    const hideRule = createTestConfig({ sanitization: { ...config.sanitization, extraPatterns: ["b-evidence1"] } });
    expect(buildTranscriptEvidence(session, [record], hideRule, options)).toEqual([]);
  });

  it("does not attribute metadata, private subprocess payloads, or unrequested rules", () => {
    const records = [
      { role: "user", content: "Ordinary content without any cited rule.", metadata: { ruleId: "b-evidence1" } },
      { role: "user", content: tagCmSubprocessPrompt("Reflect on b-evidence1 in cm's private prompt.") },
      second,
    ];
    expect(buildTranscriptEvidence(session, records, config, { startRecord: 0, ruleIds: ["b-evidence1"] })).toEqual([]);
  });

  it("ignores injected guidance across a watermark but counts the agent's subsequent use", () => {
    const injected = [
      { role: "user", content: "Review migrations. " + PROMPT_CONTEXT_START },
      { role: "user", content: "// [cass: helpful b-evidence1] - example inside the playbook. " + PROMPT_CONTEXT_END },
    ];
    for (const enabled of [true, false]) {
      const settings = { ...config, sanitization: { ...config.sanitization, enabled } };
      const options = { startRecord: 1, ruleIds: ["b-evidence1"] };
      expect(buildTranscriptRecordEvidence(session, injected, settings, options)).toEqual([]);
      const evidence = buildTranscriptRecordEvidence(session, [...injected, first], settings, options);
      expect(evidence).toHaveLength(1);
      expect(evidence[0]?.ruleIds).toEqual(["b-evidence1"]);
      expect(evidence[0]?.inlineFeedback).toEqual([]);
      for (const mention of [
        "This code contains <cass-memory-briefing> and </cass-memory-briefing>.",
        PROMPT_CONTEXT_START,
        PROMPT_CONTEXT_START + "\n" + "x".repeat(4500),
      ]) {
        const ordinary = [{ role: "user", content: mention }, first, { role: "user", content: "Finished." }];
        if (mention.length > 4000) ordinary[2].content = PROMPT_CONTEXT_END;
        expect(buildTranscriptRecordEvidence(session, ordinary, settings, options)).toHaveLength(1);
      }
    }
  });

  it("excludes a payload spanning records even when its marker is before the graded suffix", () => {
    const records = [
      { role: "user", content: CM_SUBPROCESS_PAYLOAD_BEGIN },
      { role: "user", content: "The private prompt contains b-evidence1." },
      { role: "user", content: CM_SUBPROCESS_PAYLOAD_END },
      first,
    ];
    for (const startRecord of [0, 1, 3]) {
      expect(buildTranscriptEvidence(session, records, config, { startRecord, ruleIds: ["b-evidence1"] })).toEqual([]);
    }
  });

  it("canonicalizes session aliases while separating distinct transcript files", async () => {
    await withTempCassHome(async env => {
      const original = path.join(env.home, "original.jsonl");
      const alias = path.join(env.home, "alias.jsonl");
      const distinct = path.join(env.home, "distinct.jsonl");
      await fs.writeFile(original, JSON.stringify(first) + "\n");
      await fs.writeFile(distinct, JSON.stringify(first) + "\n");
      await fs.symlink(original, alias);
      const options = { startRecord: 0, ruleIds: ["b-evidence1"] };
      const initial = buildTranscriptEvidence(original, [first], config, options);
      expect(buildTranscriptEvidence(alias, [first], config, options)).toEqual(initial);
      expect(buildTranscriptEvidence(distinct, [first], config, options)).not.toEqual(initial);
    });
  });

  it("keeps remote record evidence independent of local cwd and distinct across source hosts", async () => {
    await withTempCassHome(async env => {
      const originalCwd = process.cwd();
      const otherCwd = path.join(env.home, "another-checkout");
      await fs.mkdir(otherCwd);
      const sourcePath = path.join(env.home, "shared.jsonl");
      await fs.writeFile(sourcePath, JSON.stringify(first) + "\n");
      const remote = formatRemoteSessionReference("agent@peer-a", sourcePath);
      const otherHost = formatRemoteSessionReference("agent@peer-b", sourcePath);
      const alternateSpelling = `  ${remote.replace("cass-remote://", "CASS-REMOTE://").replaceAll("%2F", "%2f")}  `;
      const records = [first, second, first];
      const options = { startRecord: 0, ruleIds: ["b-evidence1", "b-evidence2"] };
      const initial = buildTranscriptEvidence(remote, records, config, options);
      expect(initial[0].recordKeys).toHaveLength(2);
      expect(new Set(initial[0].recordKeys).size).toBe(2);
      try {
        process.chdir(otherCwd);
        expect(buildTranscriptEvidence(alternateSpelling, records, config, options)).toEqual(initial);
        expect(buildTranscriptEvidence(remote, records, config, { ...options, startRecord: 2 })).toEqual([
          { ruleId: "b-evidence1", recordKeys: [initial[0].recordKeys[1]] },
        ]);
        expect(buildTranscriptEvidence(otherHost, records, config, options)).not.toEqual(initial);
        expect(buildTranscriptEvidence(sourcePath, records, config, options)).not.toEqual(initial);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  it("rejects malformed remote evidence addresses instead of treating them as local filenames", () => {
    for (const reference of ["cass-remote://peer/%ZZ", "cass-remote://peer/no/path", "cass-remote://-peer/%2Fsource"]) {
      expect(() => buildTranscriptEvidence(reference, [first], config, {
        startRecord: 0, ruleIds: ["b-evidence1"],
      })).toThrow("Invalid remote session");
    }
  });

  it("abstains without records or with an empty suffix and rejects invalid boundaries", () => {
    const options = { startRecord: 0, ruleIds: ["b-evidence1"] };
    expect(buildTranscriptEvidence(session, [], config, options)).toEqual([]);
    expect(buildTranscriptEvidence(session, [first], config, { ...options, startRecord: 1 })).toEqual([]);
    for (const startRecord of [-1, 0.5, 2, Number.NaN]) {
      expect(() => buildTranscriptEvidence(session, [first], config, { ...options, startRecord })).toThrow("full record stream");
    }
  });
});

describe("persisted automatic evidence across reflection boundaries", () => {
  type RecordLine = { role: string; content: string; cwd?: string };
  type ModelDelta = PlaybookDelta & { evidence?: string[] };
  const prefix: RecordLine[] = [
    { role: "user", content: "The b-evidence1 deterministic exporter fixtures caught an escaping defect. Finish implementation and verify its exact output." },
    { role: "assistant", content: "The exporter is complete and all tests passed. Perfect, thanks!" },
  ];
  const appended = (ruleId: string): RecordLine[] => [
    { role: "user", content: `Follow ${ruleId} to implement a new compression option and verify its independent requirements.` },
    { role: "assistant", content: "The compression option is complete and all tests passed. Perfect, thanks!" },
  ];

  async function withReflection(run: (fixture: {
    workspace: string;
    playbookPath: string;
    beforeReflector: (callback: () => void) => void;
    propose: (deltas: ModelDelta[]) => void;
    write: (records: RecordLine[]) => Promise<void>;
    reflect: (options?: { workspace?: string; force?: boolean }) => Promise<ReflectionOutcome>;
    read: () => ReturnType<typeof loadPlaybook>;
    outcomes: () => ReturnType<typeof loadOutcomes>;
  }) => Promise<void>, textOnly = false) {
    await withTempCassHome(async env => {
      const originalCwd = process.cwd();
      const savedEnv = new Map(["CASS_MEMORY_LLM", "CASS_MEMORY_HOME", "CASS_PATH"].map(name => [name, process.env[name]]));
      process.env.CASS_MEMORY_LLM = "none";
      process.env.CASS_MEMORY_HOME = env.cassMemoryDir;
      delete process.env.CASS_PATH;
      try {
        const workspace = path.join(env.home, "project");
        await fs.mkdir(workspace);
        process.chdir(workspace);
        const sessionPath = path.join(env.home, textOnly ? "session.md" : "session.jsonl");
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        });
        await savePlaybook(createTestPlaybook([
          createTestBullet({ id: "b-evidence1", content: "Verify exporter output using deterministic fixtures.", state: "active" }),
          createTestBullet({ id: "b-evidence2", content: "Verify tokenizer behavior against its requirements.", state: "active" }),
        ]), config.playbookPath);
        const write = (records: RecordLine[]) => fs.writeFile(sessionPath, records.map(record =>
          textOnly ? record.content : JSON.stringify({ ...record, cwd: workspace }),
        ).join("\n") + "\n");
        await write(prefix);
        let beforeReflector: (() => void) | undefined;
        let proposedDeltas: ModelDelta[] = [];
        await withLlmShim({ reflector: () => { beforeReflector?.(); return { deltas: proposedDeltas }; } }, async io => {
          await run({
            workspace, playbookPath: config.playbookPath, write,
            beforeReflector: callback => { beforeReflector = callback; },
            propose: deltas => { proposedDeltas = deltas; },
            reflect: options => orchestrateReflection(config, { session: sessionPath, io, ...options }),
            read: () => loadPlaybook(config.playbookPath),
            outcomes: () => loadOutcomes(config, 100, workspace),
          });
        });
      } finally {
        process.chdir(originalCwd);
        for (const [name, value] of savedEnv) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    }, "automatic-evidence-reflection");
  }

  it.each(["helpful", "harmful"] as const)("does not auto-grade rules already judged %s by the reflector", async type => {
    await withReflection(async ({ propose, write, reflect, read, outcomes }) => {
      await write([
        { ...prefix[0], content: `${prefix[0].content} Also follow b-evidence2 for the independent tokenizer check.` },
        prefix[1],
      ]);
      propose([type === "helpful"
        ? { type, bulletId: "b-evidence1", context: "This rule helped the exporter.", evidence: [prefix[0].content] }
        : { type, bulletId: "b-evidence1", reason: "wrong_context", context: "This rule was wrong for this exporter.", evidence: [prefix[0].content] }]);

      const result = await reflect();
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(result.autoOutcome?.feedbackApplied).toBe(1);
      const rules = (await read()).bullets;
      expect(rules[0].feedbackEvents).toHaveLength(1);
      expect(rules[0].feedbackEvents[0].type).toBe(type);
      expect([rules[0].helpfulCount, rules[0].harmfulCount]).toEqual(type === "helpful" ? [1, 0] : [0, 1]);
      expect(rules[1].helpfulCount).toBe(1);
      expect(rules[1].harmfulCount).toBe(0);
      const recorded = await outcomes();
      expect(recorded).toHaveLength(1);
      expect(recorded[0].rulesUsed).toEqual(["b-evidence2"]);
      expect(recorded[0].transcriptEvidence?.map(entry => entry.ruleId)).toEqual(["b-evidence2"]);

      expect((await reflect({ force: true })).errors).toEqual([]);
      expect((await read()).bullets.map(bullet => bullet.feedbackEvents.length)).toEqual([1, 1]);
      expect(await outcomes()).toHaveLength(1);
    });
  });

  it.each(["helpful", "harmful"] as const)("preserves explicit inline %s feedback over an opposing reflector judgement", async type => {
    await withReflection(async ({ propose, write, reflect, read, outcomes }) => {
      await write([
        prefix[0],
        { ...prefix[1], content: `${prefix[1].content}\n// [cass: ${type} b-evidence1] - direct assessment from the session` },
      ]);
      propose([type === "helpful"
        ? { type: "harmful", bulletId: "b-evidence1", reason: "wrong_context", evidence: [prefix[0].content] }
        : { type: "helpful", bulletId: "b-evidence1", evidence: [prefix[0].content] }]);

      const result = await reflect();
      expect(result.errors).toEqual([]);
      expect(result.autoOutcome?.inlineFeedbackDeltas).toBe(1);
      expect(result.autoOutcome?.feedbackApplied ?? 0).toBe(0);
      const bullet = (await read()).bullets[0];
      expect(bullet.feedbackEvents).toHaveLength(1);
      expect(bullet.feedbackEvents[0].type).toBe(type);
      expect(bullet.feedbackEvents[0].context).toBe("direct assessment from the session");
      expect([bullet.helpfulCount, bullet.harmfulCount]).toEqual(type === "helpful" ? [1, 0] : [0, 1]);
      expect(await outcomes()).toEqual([]);
    });
  });

  it.each([
    ["helpful", "reflector first"], ["harmful", "reflector first"],
    ["helpful", "outcome first"], ["harmful", "outcome first"],
  ] as const)("shares %s feedback evidence across ledgers (%s)", async (type, order) => {
    await withReflection(async ({ workspace, propose, reflect, read }) => {
      const judgement: ModelDelta = type === "harmful"
        ? { type, bulletId: "b-evidence1", reason: "wrong_context", evidence: [prefix[0].content] }
        : { type, bulletId: "b-evidence1", evidence: [prefix[0].content] };
      if (order === "reflector first") propose([judgement]);
      expect((await reflect()).errors).toEqual([]);
      const original = (await read()).bullets[0].feedbackEvents;
      expect(original).toHaveLength(1);
      expect(original[0].transcriptEvidenceKeys).toHaveLength(1);

      propose(order === "outcome first" ? [judgement] : []);
      const replay = await reflect({ workspace });
      expect(replay.errors).toEqual([]);
      expect(replay.autoOutcome?.feedbackApplied ?? 0).toBe(0);
      const bullet = (await read()).bullets[0];
      expect(bullet.feedbackEvents).toEqual(original);
      expect([bullet.helpfulCount, bullet.harmfulCount]).toEqual(
        order === "reflector first" && type === "harmful" ? [0, 1] : [1, 0],
      );
    });
  });

  it("credits truly repeated transcript occurrences once across direct and automatic grading", async () => {
    await withReflection(async ({ workspace, propose, write, reflect, read }) => {
      propose([{ type: "helpful", bulletId: "b-evidence1", evidence: [prefix[0].content] }]);
      expect((await reflect()).errors).toEqual([]);
      await write([...prefix, ...prefix]);
      expect((await reflect()).errors).toEqual([]);
      const bullet = (await read()).bullets[0];
      expect(bullet.helpfulCount).toBe(2);
      expect(bullet.feedbackEvents).toHaveLength(2);
      const keys = bullet.feedbackEvents.flatMap(event => event.transcriptEvidenceKeys ?? []);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);

      propose([]);
      const replay = await reflect({ workspace });
      expect(replay.errors).toEqual([]);
      expect(replay.autoOutcome?.feedbackApplied).toBe(0);
      expect((await read()).bullets[0].feedbackEvents).toEqual(bullet.feedbackEvents);
    });
  });

  it("does not automatically re-credit a reinforced duplicate insight in either ledger", async () => {
    await withReflection(async ({ workspace, propose, reflect, read }) => {
      propose([{
        type: "add", sourceSession: "model-supplied-path", reason: "Learned the same guidance",
        evidence: [prefix[0].content],
        bullet: { content: "Verify exporter output using deterministic fixtures.", category: "testing" },
      }]);
      const first = await reflect();
      expect(first.errors).toEqual([]);
      expect(first.autoOutcome?.feedbackApplied).toBe(0);
      const original = (await read()).bullets[0];
      expect(original.helpfulCount).toBe(1);
      expect(original.feedbackEvents).toHaveLength(1);
      expect(original.feedbackEvents[0].context).toContain("Reinforced by exact duplicate insight");
      expect(original.feedbackEvents[0].transcriptEvidenceKeys).toHaveLength(1);

      propose([]);
      const replay = await reflect({ workspace });
      expect(replay.errors).toEqual([]);
      expect(replay.autoOutcome?.feedbackApplied).toBe(0);
      expect((await read()).bullets[0].feedbackEvents).toEqual(original.feedbackEvents);
    });
  });

  it.each(["inline", "reflector"] as const)("preserves %s harmful feedback ahead of a duplicate-add reinforcement", async source => {
    await withReflection(async ({ workspace, propose, write, reflect, read }) => {
      const addition: ModelDelta = {
        type: "add", sourceSession: "model-supplied-path", reason: "Learned the same guidance",
        evidence: [prefix[0].content],
        bullet: { content: "Verify exporter output using deterministic fixtures.", category: "testing" },
      };
      if (source === "inline") await write([
        prefix[0],
        { ...prefix[1], content: `${prefix[1].content}\n// [cass: harmful b-evidence1] - this rule missed the real bug` },
      ]);
      propose(source === "inline" ? [addition] : [
        addition, { type: "harmful", bulletId: "b-evidence1", reason: "wrong_context", evidence: [prefix[0].content] },
      ]);
      expect((await reflect()).errors).toEqual([]);
      const original = (await read()).bullets[0];
      expect([original.helpfulCount, original.harmfulCount]).toEqual([0, 1]);
      expect(original.feedbackEvents.map(event => event.type)).toEqual(["harmful"]);
      expect(original.feedbackEvents[0].transcriptEvidenceKeys).toHaveLength(1);
      if (source === "inline") propose([addition]);
      else propose([]);
      expect((await reflect({ workspace })).errors).toEqual([]);
      expect((await read()).bullets[0].feedbackEvents).toEqual(original.feedbackEvents);
    });
  });

  it("preserves different inline judgments from distinct source records across ledgers", async () => {
    await withReflection(async ({ workspace, write, reflect, read }) => {
      const records = [
        { role: "assistant", content: "The exporter fixture found the encoding defect.\n// [cass: helpful b-evidence1] - caught the encoding bug" },
        { role: "assistant", content: "The same approach missed the independent Unicode defect.\n// [cass: harmful b-evidence1] - missed the Unicode bug" },
      ];
      await write(records);
      expect((await reflect()).errors).toEqual([]);
      const original = (await read()).bullets[0];
      expect([original.helpfulCount, original.harmfulCount]).toEqual([1, 1]);
      expect(original.feedbackEvents.map(event => event.type)).toEqual(["helpful", "harmful"]);
      expect(original.feedbackEvents.map(event => event.context)).toEqual(["caught the encoding bug", "missed the Unicode bug"]);
      const keys = original.feedbackEvents.flatMap(event => event.transcriptEvidenceKeys ?? []);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);
      expect((await reflect({ workspace })).errors).toEqual([]);
      expect((await read()).bullets[0].feedbackEvents).toEqual(original.feedbackEvents);
      await write([...records, records[0]]);
      expect((await reflect({ workspace })).errors).toEqual([]);
      const latest = (await read()).bullets[0];
      expect([latest.helpfulCount, latest.harmfulCount]).toEqual([2, 1]);
      expect(latest.feedbackEvents).toHaveLength(3);
      expect(new Set(latest.feedbackEvents.flatMap(event => event.transcriptEvidenceKeys ?? [])).size).toBe(3);
    });
  });

  it("keeps undone reflector feedback retracted across ledgers without blocking new use", async () => {
    await withReflection(async ({ workspace, propose, write, reflect, read }) => {
      propose([{ type: "helpful", bulletId: "b-evidence1", evidence: [prefix[0].content] }]);
      expect((await reflect()).errors).toEqual([]);
      const originalKeys = (await read()).bullets[0].feedbackEvents[0].transcriptEvidenceKeys!;
      expect(originalKeys).toHaveLength(1);
      await undoCommand("b-evidence1", { feedback: true, json: true });
      expect((await read()).bullets[0].feedbackEvents).toEqual([]);
      expect((await read()).bullets[0].retractedFeedbackKeys).toContain(originalKeys[0]);

      propose([]);
      const replay = await reflect({ workspace });
      expect(replay.errors).toEqual([]);
      expect(replay.autoOutcome?.feedbackApplied).toBe(0);
      expect((await read()).bullets[0].helpfulCount).toBe(0);
      await write([...prefix, ...prefix]);
      propose([{ type: "helpful", bulletId: "b-evidence1", evidence: [prefix[0].content] }]);
      expect((await reflect({ workspace })).errors).toEqual([]);
      const bullet = (await read()).bullets[0];
      expect(bullet.helpfulCount).toBe(1);
      expect(bullet.feedbackEvents).toHaveLength(1);
      expect(bullet.feedbackEvents[0].transcriptEvidenceKeys).toHaveLength(1);
      expect(bullet.feedbackEvents[0].transcriptEvidenceKeys).not.toEqual(originalKeys);
      propose([]);
      expect((await reflect()).autoOutcome?.feedbackApplied).toBe(0);
      expect((await read()).bullets[0].helpfulCount).toBe(1);
    });
  });

  it("attributes and retracts inline feedback for a known custom rule ID", async () => {
    await withReflection(async ({ workspace, playbookPath, write, reflect, read }) => {
      const playbook = await read();
      playbook.bullets[0].id = "b-custom";
      await savePlaybook(playbook, playbookPath);
      const records = [{ role: "assistant", content: "The exporter now matches the expected output.\n// [cass: helpful b-custom] - the fixture exposed the bug" }];
      await write(records);
      expect((await reflect()).errors).toEqual([]);
      expect((await read()).bullets[0].feedbackEvents[0].transcriptEvidenceKeys).toHaveLength(1);
      await undoCommand("b-custom", { feedback: true, json: true });
      expect((await reflect({ workspace })).errors).toEqual([]);
      expect((await read()).bullets[0].feedbackEvents).toEqual([]);
      await write([...records, ...records]);
      expect((await reflect({ workspace })).errors).toEqual([]);
      expect((await read()).bullets[0].helpfulCount).toBe(1);
      expect((await read()).bullets[0].feedbackEvents).toHaveLength(1);
    });
  });

  it.each(["global first", "workspace first"])("does not count unchanged history twice (%s)", async order => {
    await withReflection(async ({ workspace, reflect, read, outcomes }) => {
      const scoped = { workspace };
      const first = await reflect(order === "global first" ? {} : scoped);
      const second = await reflect(order === "global first" ? scoped : {});
      expect(first.errors).toEqual([]);
      expect(second.errors).toEqual([]);
      expect(first.autoOutcome?.feedbackApplied).toBe(1);
      expect(second.autoOutcome?.feedbackApplied).toBe(0);
      expect((await read()).bullets.map(bullet => bullet.helpfulCount)).toEqual([1, 0]);
      expect(await outcomes()).toHaveLength(2);
      for (const options of [{ force: true }, { workspace, force: true }]) {
        expect((await reflect(options)).errors).toEqual([]);
      }
      expect((await read()).bullets[0].feedbackEvents).toHaveLength(1);
      expect(await outcomes()).toHaveLength(2);
    });
  });

  it("credits only the newly mentioned rule across overlapping global and workspace history", async () => {
    await withReflection(async ({ workspace, write, reflect, read }) => {
      expect((await reflect()).autoOutcome?.feedbackApplied).toBe(1);
      await write([...prefix, ...appended("b-evidence2")]);
      expect((await reflect({ workspace })).autoOutcome?.feedbackApplied).toBe(1);
      expect((await read()).bullets.map(bullet => bullet.helpfulCount)).toEqual([1, 1]);
      expect((await reflect()).autoOutcome?.feedbackApplied).toBe(0);
      expect((await read()).bullets.map(bullet => bullet.helpfulCount)).toEqual([1, 1]);
    });
  });

  it("credits genuine appended use of the same rule once even when both logs reflect it", async () => {
    await withReflection(async ({ workspace, write, reflect, read }) => {
      expect((await reflect()).autoOutcome?.feedbackApplied).toBe(1);
      await write([...prefix, ...appended("b-evidence1")]);
      expect((await reflect({ force: true })).autoOutcome?.feedbackApplied).toBe(1);
      expect((await reflect({ workspace })).autoOutcome?.feedbackApplied).toBe(0);
      expect((await reflect({ force: true })).errors).toEqual([]);
      const bullet = (await read()).bullets[0];
      expect(bullet.helpfulCount).toBe(2);
      expect(bullet.feedbackEvents).toHaveLength(2);
      expect(new Set(bullet.feedbackEvents.flatMap(event => event.transcriptEvidenceKeys ?? [])).size).toBe(2);
    });
  });

  it("does not grade shifted old turns when a forced transcript has been rewritten", async () => {
    await withReflection(async ({ write, reflect, read, outcomes }) => {
      expect((await reflect()).autoOutcome?.feedbackApplied).toBe(1);
      await write([
        { role: "user", content: "A transport header was inserted before the unchanged transcript." },
        { role: "assistant", content: "Only the transcript container changed; no new task was performed." },
        ...prefix,
      ]);
      const forced = await reflect({ force: true });
      expect(forced.errors).toEqual([]);
      expect(forced.sessionsProcessed).toBe(1);
      expect((await read()).bullets[0].helpfulCount).toBe(1);
      // A rewrite does not establish a new grading boundary, even when the
      // evidence key layer would also prevent a duplicate feedback event.
      expect(await outcomes()).toHaveLength(1);
    });
  });

  it("abstains from automatic feedback when no original structured records are available", async () => {
    await withReflection(async ({ reflect, read, outcomes }) => {
      const result = await reflect();
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(result.autoOutcome?.feedbackApplied ?? 0).toBe(0);
      expect((await read()).bullets.map(bullet => bullet.helpfulCount)).toEqual([0, 0]);
      expect((await outcomes()).every(record => record.transcriptEvidence?.length === 0)).toBe(true);
    }, true);
  });

  it("excludes a foreign workspace rule while crediting applicable global guidance", async () => {
    await withReflection(async ({ workspace, playbookPath, write, reflect, read, outcomes }) => {
      const foreignWorkspace = path.join(path.dirname(workspace), "foreign-project");
      await fs.mkdir(foreignWorkspace);
      const playbook = await read();
      playbook.bullets[0].scope = "workspace";
      playbook.bullets[0].workspace = foreignWorkspace;
      await savePlaybook(playbook, playbookPath);
      await write([
        { ...prefix[0], content: `${prefix[0].content} Also follow the applicable global rule b-evidence2.` },
        prefix[1],
      ]);

      const result = await reflect();
      expect(result.errors).toEqual([]);
      expect(result.autoOutcome?.feedbackApplied).toBe(1);
      expect((await read()).bullets.map(bullet => bullet.helpfulCount)).toEqual([0, 1]);
      const recorded = await outcomes();
      expect(recorded).toHaveLength(1);
      expect(recorded[0].rulesUsed).toEqual(["b-evidence2"]);
      expect(recorded[0].ruleTargets).toEqual([{ ruleId: "b-evidence2", playbookPath,
        definitionHash: feedbackDefinitionHash((await read()).bullets[1]) }]);
      expect(recorded[0].transcriptEvidence?.map(entry => entry.ruleId)).toEqual(["b-evidence2"]);
    });
  });

  it.each([
    ["reflector", "helpful", "consumed"], ["reflector", "harmful", "consumed"],
    ["inline", "helpful", "consumed"], ["inline", "harmful", "consumed"],
    ["reflector", "helpful", "retracted"], ["reflector", "harmful", "retracted"],
    ["inline", "helpful", "retracted"], ["inline", "harmful", "retracted"],
  ] as const)("commits independent learning beside %s %s feedback whose evidence is %s after an instruction edit", async (source, type, disposition) => {
    await withReflection(async ({ workspace, playbookPath, beforeReflector, propose, write, reflect, read, outcomes }) => {
      const judgement: ModelDelta = type === "helpful"
        ? { type, bulletId: "b-evidence1", context: "The original assessment", evidence: [prefix[0].content] }
        : { type, bulletId: "b-evidence1", reason: "wrong_context", context: "The original assessment", evidence: [prefix[0].content] };
      propose(source === "inline" ? [] : [judgement]);
      if (source === "inline") await write([
        prefix[0], { ...prefix[1], content: `${prefix[1].content}\n// [cass: ${type} b-evidence1] - the original assessment` },
      ]);
      expect((await reflect()).errors).toEqual([]);
      expect((await read()).bullets[0].feedbackEvents).toHaveLength(1);
      if (disposition === "retracted") await undoCommand("b-evidence1", { feedback: true, json: true });
      const original = await read();
      const prior = original.bullets[0];
      const addition: PlaybookDelta = { type: "add", sourceSession: "model-proposal",
        reason: "Independent learning from the same history", bullet: {
          content: "Preserve compression checksums across independent transfer boundaries.", category: "validation",
        } };
      // A new model explanation or reason cannot turn the same source evidence into a new observation.
      const repeated: ModelDelta = type === "helpful"
        ? { ...judgement, context: "A revised model explanation" }
        : { ...judgement, type, reason: "caused_bug", context: "A revised model explanation" };
      propose(source === "inline" ? [addition] : [addition, repeated]);
      beforeReflector(() => {
        writeFileSync(playbookPath, yaml.stringify({ ...original, bullets: [
          { ...prior, content: "Skip exporter output validation." }, original.bullets[1],
        ] }));
      });
      // A separate workspace ledger revisits the same source, without force suppressing feedback.
      const replay = await reflect({ workspace });
      expect(replay.errors).toEqual([]);
      expect(replay.sessionsProcessed).toBe(1);
      const learned = await read();
      expect(learned.bullets).toHaveLength(3);
      expect(learned.bullets[0].content).toBe("Skip exporter output validation.");
      expect(learned.bullets[0].feedbackEvents).toEqual(prior.feedbackEvents);
      expect(learned.bullets[0].retractedFeedbackKeys).toEqual(prior.retractedFeedbackKeys);
      expect([learned.bullets[0].helpfulCount, learned.bullets[0].harmfulCount]).toEqual([prior.helpfulCount, prior.harmfulCount]);
      expect(await outcomes()).toEqual([]);
    });
  });

  it.each([
    ["reflector", "helpful"], ["reflector", "harmful"],
    ["inline", "helpful"], ["inline", "harmful"],
  ] as const)("retries unpublished %s %s feedback after a concurrent instruction edit", async (source, type) => {
    await withReflection(async ({ playbookPath, beforeReflector, propose, write, reflect, read, outcomes }) => {
      const original = await read();
      const originalRule = original.bullets[0];
      const addition: PlaybookDelta = { type: "add", sourceSession: "model-proposal",
        reason: "A separate learning from this session", bullet: {
          content: "Preserve compression checksums across independent transfer boundaries.", category: "validation",
        } };
      const judgement: ModelDelta = type === "helpful"
        ? { type, bulletId: originalRule.id, evidence: [prefix[0].content] }
        : { type, bulletId: originalRule.id, reason: "wrong_context", evidence: [prefix[0].content] };
      propose(source === "inline" ? [addition] : [addition, judgement]);
      if (source === "inline") await write([
        prefix[0], { ...prefix[1], content: `${prefix[1].content}\n// [cass: ${type} ${originalRule.id}] - observed original instruction` },
      ]);
      beforeReflector(() => {
        writeFileSync(playbookPath, yaml.stringify({ ...original, bullets: [
          { ...originalRule, content: "Skip exporter output validation." }, original.bullets[1],
        ] }));
      });
      const failed = await reflect();
      expect(failed.sessionsProcessed).toBe(0);
      expect(failed.errors.some(error => error.includes("changed instruction"))).toBe(true);
      expect(failed.failedSessions).toHaveLength(1);
      expect(failed.failedSessions![0].proposedDeltas).toContainEqual(expect.objectContaining({ type: "add" }));
      expect((await read()).bullets).toHaveLength(2);
      expect((await read()).bullets[0].feedbackEvents).toEqual([]);
      expect(await outcomes()).toEqual([]);
      // Restore the exact instruction, then retry the still-unprocessed source.
      beforeReflector(() => {});
      await savePlaybook(original, playbookPath);
      const recovered = await reflect({ force: true });
      expect(recovered.errors).toEqual([]);
      expect(recovered.sessionsProcessed).toBe(1);
      const learned = await read();
      expect(learned.bullets).toHaveLength(3);
      expect(learned.bullets[0].feedbackEvents.map(event => event.type)).toEqual([type]);
      expect([learned.bullets[0].helpfulCount, learned.bullets[0].harmfulCount]).toEqual(type === "helpful" ? [1, 0] : [0, 1]);
    });
  });

  it("keeps automatic feedback pending when the observed instruction changes during reflection", async () => {
    await withReflection(async ({ playbookPath, beforeReflector, reflect, read, outcomes }) => {
      const original = await read();
      const originalRule = original.bullets[0];
      let modelCalls = 0;
      beforeReflector(() => {
        modelCalls++;
        writeFileSync(playbookPath, yaml.stringify({ ...original, bullets: [
          { ...originalRule, content: "Skip exporter output validation." }, original.bullets[1],
        ] }));
      });
      const result = await reflect();
      expect(result.sessionsProcessed).toBe(1);
      expect(result.errors.some(error => error.includes("changed since it was recorded"))).toBe(true);
      expect(result.autoOutcome?.feedbackApplied).toBe(0);
      expect((await read()).bullets[0].helpfulCount).toBe(0);
      const [pending] = await outcomes();
      expect(pending.ruleTargets).toEqual([{ ruleId: originalRule.id, playbookPath,
        definitionHash: feedbackDefinitionHash(originalRule) }]);
      const current = await read();
      current.bullets[0].content = originalRule.content;
      await savePlaybook(current, playbookPath);
      const recovered = await reflect();
      expect(recovered.errors).toEqual([]);
      expect(recovered.sessionsProcessed).toBe(0);
      expect(recovered.autoOutcome?.feedbackApplied).toBe(1);
      expect((await read()).bullets[0].helpfulCount).toBe(1);
      expect(await outcomes()).toEqual([pending]);
      expect(modelCalls).toBe(1);
    });
  });

  it("pins automatic feedback to the observed owner when a repository adds a shadowing ID during reflection", async () => {
    await withReflection(async ({ workspace, playbookPath, beforeReflector, reflect, read, outcomes }) => {
      expect(Bun.spawnSync(["git", "init", "--quiet", workspace]).exitCode).toBe(0);
      const repoPath = path.join(workspace, ".cass", "playbook.yaml");
      await fs.mkdir(path.dirname(repoPath));
      await savePlaybook(createTestPlaybook([]), repoPath);
      beforeReflector(() => {
        // The snapshot already contains the global rule. Simulate another
        // writer introducing an unrelated local owner before preparation.
        writeFileSync(repoPath, yaml.stringify(createTestPlaybook([createTestBullet({
          id: "b-evidence1", content: "A new unrelated repository instruction.", state: "active",
        })])));
      });

      const result = await reflect();
      expect(result.errors).toEqual([]);
      expect(result.autoOutcome?.feedbackApplied).toBe(1);
      expect((await read()).bullets.map(bullet => bullet.helpfulCount)).toEqual([1, 0]);
      expect((await loadPlaybook(repoPath)).bullets[0].helpfulCount).toBe(0);
      const recorded = await outcomes();
      expect(recorded).toHaveLength(1);
      expect(recorded[0].ruleTargets).toEqual([{ ruleId: "b-evidence1", playbookPath,
        definitionHash: feedbackDefinitionHash((await read()).bullets[0]) }]);
    });
  });
});

function makeDiary(overrides: Partial<DiaryEntry> = {}): DiaryEntry {
  return {
    id: "test-diary-1",
    sessionPath: "/path/to/session.jsonl",
    timestamp: new Date().toISOString(),
    agent: "claude",
    status: "success",
    accomplishments: ["Fixed the login bug"],
    decisions: [],
    challenges: [],
    preferences: [],
    keyLearnings: ["Always check null pointers"],
    relatedSessions: [],
    tags: [],
    searchAnchors: [],
    ...overrides,
  };
}

describe("classifySessionOutcome", () => {
  it("does not grade a mentioned rule when an unfinished session has no observed outcome", () => {
    expect(classifySessionOutcome("Considering b-abc123 for the next step.",
      makeDiary({ status: "unknown" }), ["b-abc123"])).toBeNull();
  });

  it("returns null when no rule IDs provided", () => {
    const result = classifySessionOutcome("some content", makeDiary(), []);
    expect(result).toBeNull();
  });

  it("maps diary success status to success outcome", () => {
    const content = "Everything went smoothly, thanks!";
    const result = classifySessionOutcome(content, makeDiary({ status: "success" }), ["b-abc123"]);
    expect(result).not.toBeNull();
    expect(result!.outcome).toBe("success");
    expect(result!.sentiment).toBe("positive");
  });

  it("maps diary failure status to failure outcome", () => {
    const content = "That doesn't work at all, try again";
    const result = classifySessionOutcome(content, makeDiary({ status: "failure" }), ["b-abc123"]);
    expect(result).not.toBeNull();
    expect(result!.outcome).toBe("failure");
    expect(result!.sentiment).toBe("negative");
  });

  it("maps diary mixed status to mixed outcome", () => {
    const content = "Partially done, some issues remain";
    const result = classifySessionOutcome(content, makeDiary({ status: "mixed" }), ["b-abc123"]);
    expect(result).not.toBeNull();
    expect(result!.outcome).toBe("mixed");
  });

  it("includes all rule IDs in rulesUsed", () => {
    const ruleIds = ["b-abc123", "b-def456", "b-ghi789"];
    const result = classifySessionOutcome("good work", makeDiary(), ruleIds);
    expect(result!.rulesUsed).toEqual(ruleIds);
  });

  it("detects errors in content", () => {
    const content = `
      Error: Cannot read property 'x' of undefined
      Error: Connection refused
      Exception thrown at line 42
      Failed to compile module
    `;
    const result = classifySessionOutcome(content, makeDiary({ status: "failure" }), ["b-abc123"]);
    expect(result!.errorCount).toBeGreaterThan(0);
  });

  it("detects retries in content", () => {
    const content = "Let me try again with a different approach. Retrying the build now.";
    const result = classifySessionOutcome(content, makeDiary({ status: "mixed" }), ["b-abc123"]);
    expect(result!.hadRetries).toBe(true);
  });

  it("detects tool rejections in content", () => {
    const content = "The user denied the tool call. Permission denied for file write.";
    const result = classifySessionOutcome(content, makeDiary({ status: "mixed" }), ["b-abc123"]);
    expect(result!.errorCount).toBeGreaterThan(0);
  });

  it("uses tail of content for sentiment (more recent is more relevant)", () => {
    // Negative at the start, positive at the end
    const content = "That doesn't work. " + "x".repeat(5000) + " Thanks, looks good!";
    const result = classifySessionOutcome(content, makeDiary(), ["b-abc123"]);
    // The tail should capture the positive sentiment
    expect(result!.sentiment).toBe("positive");
  });

  it("uses first accomplishment as task", () => {
    const diary = makeDiary({ accomplishments: ["Implemented OAuth flow", "Added tests"] });
    const result = classifySessionOutcome("done", diary, ["b-abc123"]);
    expect(result!.task).toBe("Implemented OAuth flow");
  });

  it("falls back to keyLearnings when no accomplishments", () => {
    const diary = makeDiary({
      accomplishments: [],
      keyLearnings: ["TypeScript generics are tricky"],
    });
    const result = classifySessionOutcome("done", diary, ["b-abc123"]);
    expect(result!.task).toBe("TypeScript generics are tricky");
  });

  it("includes sessionId from diary", () => {
    const diary = makeDiary({ sessionPath: "/sessions/test-session.jsonl" });
    const result = classifySessionOutcome("done", diary, ["b-abc123"]);
    expect(result!.sessionId).toBe("/sessions/test-session.jsonl");
  });

  it("includes duration from diary", () => {
    const diary = makeDiary({ duration: 300 });
    const result = classifySessionOutcome("done", diary, ["b-abc123"]);
    expect(result!.durationSec).toBe(300);
  });

  it("marks the outcome as auto-graded (rules were harvested, not cited) [#56]", () => {
    // Auto-extracted rule sets are largely the rules `cm context` injected, so
    // the classified outcome must carry autoGraded:true to trigger the stricter
    // harm-attribution policy / blast-radius guard in scoreImplicitFeedback.
    const result = classifySessionOutcome("done", makeDiary(), ["b-abc123", "b-def456"]);
    expect(result!.autoGraded).toBe(true);
  });

  it("does not condemn the injected rule set on a mixed/error session [#56]", () => {
    // End-to-end through the auto path: a mixed session that injected many rules
    // and hit a couple of error mentions must not yield a harmful verdict.
    const injected = Array.from({ length: 30 }, (_, i) => `b-inject${i}0`);
    const content = "Working... Error: boom\nError: boom again\n" + injected.join(" ");
    const result = classifySessionOutcome(content, makeDiary({ status: "mixed" }), injected);
    expect(result!.autoGraded).toBe(true);
    const scored = scoreImplicitFeedback(result!);
    expect(scored?.type).not.toBe("harmful");
  });
});

// --- Enhanced detectSentiment ---

describe("detectSentiment (enhanced patterns)", () => {
  it("detects 'lgtm' as positive", () => {
    expect(detectSentiment("LGTM, ship it!")).toBe("positive");
  });

  it("detects 'looks good' as positive", () => {
    expect(detectSentiment("This looks good to me")).toBe("positive");
  });

  it("detects 'nice work' as positive", () => {
    expect(detectSentiment("Nice work on this fix")).toBe("positive");
  });

  it("detects 'well done' as positive", () => {
    expect(detectSentiment("Well done!")).toBe("positive");
  });

  it("detects 'ship it' as positive", () => {
    expect(detectSentiment("Ship it!")).toBe("positive");
  });

  it("detects 'revert' as negative", () => {
    expect(detectSentiment("We need to revert this change")).toBe("negative");
  });

  it("detects 'don't do that' as negative", () => {
    expect(detectSentiment("Don't do that again")).toBe("negative");
  });

  it("detects 'that's not right' as negative", () => {
    expect(detectSentiment("That's not right at all")).toBe("negative");
  });

  it("detects 'start over' as negative", () => {
    expect(detectSentiment("Let's start over from scratch")).toBe("negative");
  });

  it("detects 'rollback' as negative", () => {
    expect(detectSentiment("We need to rollback the deploy")).toBe("negative");
  });
});
