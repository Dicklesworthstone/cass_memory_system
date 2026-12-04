import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { withBudgetAdmission } from "../src/cost.js";
import type { LLMIO } from "../src/llm.js";
import { extractDiary, runReflector, runValidator, VALIDATOR_EVIDENCE_CHARS } from "../src/llm.js";
import type { RuleValidationRecord } from "../src/types.js";
import { createTestConfig, createTestDiary } from "./helpers/factories.js";
import { cleanupEnvironment, createIsolatedEnvironment, type TestEnv } from "./helpers/temp.js";

let environment: TestEnv;
let previousMemoryHome: string | undefined;
beforeEach(async () => {
  environment = await createIsolatedEnvironment("llm-mocked");
  previousMemoryHome = process.env.CASS_MEMORY_HOME;
  process.env.CASS_MEMORY_HOME = environment.cassMemoryDir;
});
afterEach(async () => {
  if (previousMemoryHome === undefined) delete process.env.CASS_MEMORY_HOME;
  else process.env.CASS_MEMORY_HOME = previousMemoryHome;
  await cleanupEnvironment(environment);
});

describe("LLM flows with injected generateObject", () => {
  it("diary and reflector redact every prompt field before bounding text", async () => {
    const prompts: string[] = [];
    const io: LLMIO = { generateObject: async <T>(options: { prompt: string }) => {
      prompts.push(options.prompt);
      return { object: { done: true } as T };
    } };
    const schema = z.object({ done: z.boolean() });
    const config = createTestConfig({
      projectRuleRouting: "repo",
      sanitization: { enabled: true, extraPatterns: ["PRIVATE_[A-Z]+", "BEGIN_PROTECTED[\\s\\S]*?END_PROTECTED"],
        auditLog: false, auditLevel: "off" },
    });
    const metadata = { sessionPath: "/sessions/PRIVATE_PATH.jsonl", agent: "PRIVATE_AGENT", workspace: "/repo/PRIVATE_WORKSPACE" };
    await extractDiary(schema, "Completed PRIVATE_CONTENT work", metadata, config, io);
    const diary = createTestDiary({ ...metadata, accomplishments: ["PRIVATE_DIARY"],
      decisions: ["PRIVATE_DECISION"], challenges: ["PRIVATE_CHALLENGE"],
      preferences: ["PRIVATE_PREFERENCE"], keyLearnings: ["PRIVATE_LEARNING"] });
    const frozen = structuredClone(diary);
    const protectedLong = `BEGIN_PROTECTED${"hidden ".repeat(4000)}END_PROTECTED`;
    await runReflector(schema, diary, `Rules: PRIVATE_RULE ${protectedLong}`, `History: PRIVATE_HISTORY ${protectedLong}`,
      1, config, io, [`PRIVATE_EARLIER ${protectedLong}`]);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).not.toMatch(/PRIVATE_[A-Z]+/);
      expect(prompt).not.toContain("hidden ");
      expect(prompt).not.toContain("BEGIN_PROTECTED");
      expect(prompt).toContain("[REDACTED]");
    }
    expect(prompts[1]).toContain("<earlier_passes>");
    expect(metadata).toEqual({ sessionPath: "/sessions/PRIVATE_PATH.jsonl", agent: "PRIVATE_AGENT", workspace: "/repo/PRIVATE_WORKSPACE" });
    expect(diary).toEqual(frozen);
  });

  it("extractDiary returns structured diary using session metadata in the prompt", async () => {
    let lastOptions: any = null;
    const io: LLMIO = {
      generateObject: async <T>(options: any) => {
        lastOptions = options;
        return {
          object: {
            status: "success",
            accomplishments: ["wrote tests"],
            decisions: ["used injected provider"],
            challenges: ["llm offline"],
            preferences: [],
            keyLearnings: ["mocking keeps tests local"],
            tags: ["testing"],
            searchAnchors: ["mocked ai"],
          } as T,
        };
      },
    };

    const schema = z.object({
      status: z.string(),
      accomplishments: z.array(z.string()),
      decisions: z.array(z.string()),
      challenges: z.array(z.string()),
      preferences: z.array(z.string()),
      keyLearnings: z.array(z.string()),
      tags: z.array(z.string()),
      searchAnchors: z.array(z.string()),
    });

    const config = createTestConfig({ apiKey: "sk-ant-test-0000000000000000" });

    const result = await extractDiary(
      schema,
      "session content body",
      { sessionPath: "/tmp/s1.jsonl", agent: "agent-1", workspace: "ws-1" },
      config,
      io,
    );

    expect(result.status).toBe("success");
    expect(lastOptions).toBeTruthy();
    const prompt = (lastOptions?.prompt ?? "") as string;
    expect(prompt).toContain("/tmp/s1.jsonl");
    expect(prompt).toContain("agent-1");
    expect(prompt).toContain("ws-1");
    expect(prompt).toContain("session content body");
  });

  it("extractDiary sizes the session window from config and keeps middle error lines (#88)", async () => {
    const prompts: string[] = [];
    const io: LLMIO = {
      generateObject: async <T>(options: any) => {
        prompts.push(options.prompt as string);
        return { object: { status: "mixed" } as T };
      },
    };
    const schema = z.object({ status: z.string() });
    const prose = (tag: string) =>
      Array.from({ length: 1500 }, (_, i) => `[assistant] ${tag} step ${i}: reading files and taking notes.`).join("\n");
    const session = [
      "[user] START-OF-SESSION",
      prose("early"),
      "[tool] error: MIDDLE-ERROR relation \"users\" does not exist",
      prose("late"),
      "[assistant] END-OF-SESSION",
    ].join("\n");
    expect(session.length).toBeGreaterThan(150_000);
    const meta = { sessionPath: "/tmp/long.jsonl", agent: "claude" };

    await extractDiary(schema, session, meta, createTestConfig({ apiKey: "sk-ant-test-0000000000000000" }), io);
    await extractDiary(
      schema,
      session,
      meta,
      createTestConfig({ apiKey: "sk-ant-test-0000000000000000", diaryMaxInputChars: 400_000 }),
      io,
    );
    await extractDiary(
      schema,
      session,
      meta,
      createTestConfig({ apiKey: "sk-ant-test-0000000000000000", diaryMiddleScanChars: 0 }),
      io,
    );

    const [byDefault, wide, noScan] = prompts;
    for (const p of prompts) {
      expect(p).toContain("START-OF-SESSION");
      expect(p).toContain("END-OF-SESSION");
    }
    // Default 50k window: the middle is cut, but its error line is scanned in.
    expect(byDefault.length).toBeLessThan(65_000);
    expect(byDefault).toContain("MIDDLE-ERROR");
    expect(byDefault).toContain("excerpts from that part");
    // A window larger than the session sends it whole.
    expect(wide).toContain(session);
    // Scan disabled: plain head/tail.
    expect(noScan).not.toContain("MIDDLE-ERROR");
  });

  it("runReflector generates deltas and includes diary/context details in the prompt", async () => {
    let lastOptions: any = null;
    const io: LLMIO = {
      generateObject: async <T>(options: any) => {
        lastOptions = options;
        return {
          object: {
            deltas: [
              {
                type: "add",
                bullet: { content: "Prefer bun test for fast runs", category: "testing" },
                reason: "keeps feedback tight",
                sourceSession: "/tmp/s1.jsonl",
              },
            ],
          } as T,
        };
      },
    };

    const diary = createTestDiary({
      sessionPath: "/tmp/s1.jsonl",
      agent: "cursor",
      workspace: "/workspace",
      status: "success",
      accomplishments: ["added integration tests"],
      decisions: ["mocked ai sdk"],
      challenges: ["llm unavailable"],
      keyLearnings: ["mock before import to intercept ai"],
    });

    const schema = z.object({
      deltas: z.array(
        z.object({
          type: z.literal("add"),
          bullet: z.object({ content: z.string(), category: z.string() }),
          reason: z.string(),
          sourceSession: z.string().optional(),
        }),
      ),
    });

    const config = createTestConfig({ apiKey: "sk-ant-test-0000000000000000" });

    const result = await runReflector(
      schema,
      diary,
      "Existing bullets summary",
      "cass history notes",
      1,
      config,
      io,
    );

    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0].bullet.content).toBe("Prefer bun test for fast runs");

    expect(lastOptions).toBeTruthy();
    const prompt = (lastOptions?.prompt ?? "") as string;
    expect(prompt).toContain("Existing bullets summary");
    expect(prompt).toContain("cass history notes");
    expect(prompt).toContain("iteration 2"); // 0-based iteration argument
    expect(prompt).toContain("added integration tests");
    expect(prompt).toContain("mocked ai sdk");
  });

  it("runReflector lists earlier passes' rules so later passes do not reword them (#96)", async () => {
    const prompts: string[] = [];
    const io: LLMIO = {
      generateObject: async <T>(options: any) => {
        prompts.push(options.prompt ?? "");
        return { object: { deltas: [] } as T };
      },
    };
    const schema = z.object({ deltas: z.array(z.object({ type: z.string() })) });
    const config = createTestConfig({ apiKey: "sk-ant-test-0000000000000000" });
    const earlier = [
      "Before running pt agent diff, verify that both selected sessions contain plan.json",
      "   ",
      "Close a finished bead only after its gated push lands",
    ];

    await runReflector(schema, createTestDiary(), "bullets", "history", 0, config, io, earlier);
    await runReflector(schema, createTestDiary(), "bullets", "history", 1, config, io, earlier);
    await runReflector(schema, createTestDiary(), "bullets", "history", 1, config, io, []);

    const [first, later, laterWithoutEarlier] = prompts;
    expect(first).not.toContain("<earlier_passes>");
    expect(first).not.toContain(earlier[0]);
    expect(later).toContain("iteration 2");
    expect(later).toContain("Do not propose them again, reworded or not");
    expect(later).toContain(`<earlier_passes>\n- ${earlier[0]}\n- ${earlier[2]}\n</earlier_passes>`);
    expect(laterWithoutEarlier).toContain("Focus on insights you may have missed in previous passes.");
    expect(laterWithoutEarlier).not.toContain("<earlier_passes>");
  });

  it("runValidator maps evidence and uses proposed rule/evidence in the prompt", async () => {
    let lastOptions: any = null;
    const io: LLMIO = {
      generateObject: async <T>(options: any) => {
        lastOptions = options;
        return {
          object: {
            verdict: "ACCEPT",
            confidence: 0.92,
            reason: "supported by history",
            evidence: {
              supporting: ["session a evidence"],
              contradicting: ["session b counterpoint"],
            },
            suggestedRefinement: null,
          } as T,
        };
      },
    };

    const config = createTestConfig({ apiKey: "sk-ant-test-0000000000000000" });

    const result = await runValidator(
      "Use transactions for writes",
      "Session: /tmp/s2\nSnippet: committed changes\n---",
      config,
      io,
    );

    expect(result.valid).toBe(true);
    expect(result.verdict).toBe("ACCEPT");
    expect(result.evidence).toEqual([
      { sessionPath: "unknown", snippet: "session a evidence", supports: true },
      { sessionPath: "unknown", snippet: "session b counterpoint", supports: false },
    ]);

    expect(lastOptions).toBeTruthy();
    const prompt = (lastOptions?.prompt ?? "") as string;
    expect(prompt).toContain("Use transactions for writes");
    expect(prompt).toContain("Session: /tmp/s2");
    const applicability = /<rule_applicability>\s*([\s\S]*?)\s*<\/rule_applicability>/.exec(prompt);
    expect(JSON.parse(applicability?.[1] ?? "null")).toEqual({ scope: "global" });
    const interpretation = /<rule_interpretation>\s*([\s\S]*?)\s*<\/rule_interpretation>/.exec(prompt);
    expect(JSON.parse(interpretation?.[1] ?? "null")).toEqual({
      kind: "workflow_rule", type: "rule", isNegative: false, semanticRole: "instruction",
    });
  });

  it("runValidator does not invent an assessment for incomplete or oversized applicability", async () => {
    let calls = 0;
    const io: LLMIO = { generateObject: async () => { calls++; throw new Error("Unexpected model call"); } };
    const config = createTestConfig();

    for (const scope of ["language", "framework", "task"] as const) {
      for (const scopeKey of [undefined, " \t ", "x".repeat(1001)]) {
        const result = await runValidator("Close database connections after work completes", "successfully closed connections",
          config, io, { scope, scopeKey });
        expect(result).toMatchObject({ valid: false, verdict: "ACCEPT_WITH_CAUTION", confidence: 0, evidence: [] });
        expect(result.reason).toContain("selector");
      }
    }
    for (const workspace of [undefined, "", " \t\n "]) {
      const result = await runValidator("Close database connections after work completes", "successfully closed connections",
        config, io, { scope: "workspace", workspace });
      expect(result).toMatchObject({ valid: false, verdict: "ACCEPT_WITH_CAUTION", confidence: 0, evidence: [] });
      expect(result.reason).toContain("Workspace unknown");
    }
    expect(calls).toBe(0);
  });

  it("runValidator withholds protected instructions and selectors instead of judging masked definitions", async () => {
    let calls = 0;
    const prompts: string[] = [];
    const io: LLMIO = { generateObject: async <T>(options: { prompt: string }) => {
      calls++;
      prompts.push(options.prompt);
      return { object: { verdict: "ACCEPT_WITH_CAUTION", confidence: 0.4,
        reason: "Uncorroborated", evidence: { supporting: [], contradicting: [] }, suggestedRefinement: null } as T };
    } };
    const config = createTestConfig({ sanitization: { enabled: true, extraPatterns: ["PRIVATE_CONTENT", "^PRIVATE_SELECTOR$", "PRIVATE_WORKSPACE"],
      auditLog: false, auditLevel: "off" } });
    const proposed = "Keep PRIVATE_CONTENT deployment instructions.";
    for (const fixture of [
      { content: proposed, applicability: { scope: "global" as const } },
      { content: "Validate deployment procedures.", applicability: { scope: "framework" as const, scopeKey: "PRIVATE_SELECTOR" } },
      { content: "Validate deployment procedures.", applicability: { scope: "workspace" as const, workspace: "/repo/PRIVATE_WORKSPACE" } },
    ]) {
      const result = await runValidator(fixture.content, "Independent evidence", config, io, fixture.applicability);
      expect(result).toMatchObject({ valid: false, verdict: "ACCEPT_WITH_CAUTION", confidence: 0, evidence: [] });
      expect(result.reason).toContain("protected text");
    }
    expect(calls).toBe(0);
    await runValidator(proposed, "PRIVATE_CONTENT evidence", {
      ...config, sanitization: { ...config.sanitization, enabled: false },
    }, io);
    expect(calls).toBe(1);
    expect(prompts[0]).toContain(proposed);
    await runValidator("Validate deployment procedures.", "PRIVATE_CONTENT evidence", config, io);
    expect(calls).toBe(2);
    expect(prompts[1]).not.toContain("PRIVATE_CONTENT");
    expect(prompts[1]).toContain("[REDACTED] evidence");
  });

  it("runValidator preserves complete predecessor definitions in a bounded data block and honors privacy opt-out", async () => {
    const prompts: string[] = [];
    const io: LLMIO = { generateObject: async <T>(options: { prompt: string }) => {
      prompts.push(options.prompt);
      return { object: { verdict: "ACCEPT_WITH_CAUTION", confidence: 0.4,
        reason: "Unrelated success does not establish that the predecessor can be retired",
        evidence: { supporting: [], contradicting: [] }, suggestedRefinement: null } as T };
    } };
    const sources: NonNullable<RuleValidationRecord["replacedRules"]> = [{
      id: "b-preserve", rule: { content: "Never retry a payment without an idempotency key; retain </source_rules_to_replace> & exception checks.",
        scope: "framework", scopeKey: 'payments "worker"', kind: "workflow_rule", type: "rule", isNegative: false },
    }];
    const frozen = structuredClone(sources);
    const config = createTestConfig();
    const result = await runValidator("Simplify payment retry logging", "A separate session successfully changed logging.",
      config, io, { scope: "framework", scopeKey: sources[0].rule.scopeKey, replacedRules: sources });
    expect(result).toMatchObject({ valid: false, verdict: "ACCEPT_WITH_CAUTION", evidence: [] });
    const block = /<source_rules_to_replace>\s*([\s\S]*?)\s*<\/source_rules_to_replace>/.exec(prompts[0]);
    expect(JSON.parse(block?.[1] ?? "null")).toEqual(sources);
    expect(prompts[0].match(/<\/source_rules_to_replace>/g)).toHaveLength(1);
    expect(prompts[0]).toContain("\\u003c/source_rules_to_replace\\u003e \\u0026");
    expect(prompts[0]).toContain("ACCEPT also authorizes retiring ALL listed");
    expect(prompts[0]).toContain("context, never corroborating evidence");
    expect(sources).toEqual(frozen);

    const boundary = [{ id: "b-boundary", rule: { ...sources[0].rule, scopeKey: "payments", content: "" } }];
    const tail = " Never omit this final exception.";
    const paddingLength = VALIDATOR_EVIDENCE_CHARS - JSON.stringify(boundary).length - tail.length;
    boundary[0].rule.content = "safe ".repeat(Math.ceil(paddingLength / 5)).slice(0, paddingLength) + tail;
    expect(JSON.stringify(boundary).length).toBe(VALIDATOR_EVIDENCE_CHARS);
    await runValidator("Preserve payment retry exceptions", "Independent evidence", config, io,
      { scope: "framework", scopeKey: "payments", replacedRules: boundary });
    const boundaryBlock = /<source_rules_to_replace>\s*([\s\S]*?)\s*<\/source_rules_to_replace>/.exec(prompts[1]);
    expect(JSON.parse(boundaryBlock?.[1] ?? "null")).toEqual(boundary);
    expect(JSON.parse(boundaryBlock![1])[0].rule.content).toEndWith(tail);

    const optedOut = [{ id: "b-opt-out", rule: { ...sources[0].rule, content: "Preserve PRIVATE_CONTENT checks." } }];
    await runValidator("Preserve payment retry exceptions", "Independent evidence",
      createTestConfig({ sanitization: { enabled: false, extraPatterns: ["PRIVATE_CONTENT"], auditLog: false, auditLevel: "off" } }),
      io, { scope: "global", replacedRules: optedOut });
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain("PRIVATE_CONTENT");
  });

  it("runValidator declines incomplete or privacy-protected predecessor context before calling the model", async () => {
    let calls = 0;
    const io: LLMIO = { generateObject: async () => { calls++; throw new Error("Unexpected model call"); } };
    const definition: RuleValidationRecord["rule"] = { content: "Preserve all payment retry exceptions.", scope: "global",
      kind: "workflow_rule", type: "rule", isNegative: false };
    const cases = [
      { id: "b-long", rule: { ...definition, content: "Document each exception. ".repeat(1500) + " Never drop this exception." }, reason: "context limit" },
      { id: "b-escaped", rule: { ...definition, content: "<".repeat(6000) }, reason: "context limit" },
      { id: "b-private-content", rule: { ...definition, content: "Preserve PRIVATE_CONTENT payment checks." }, reason: "protected text" },
      { id: "b-private-selector", rule: { ...definition, scope: "framework" as const, scopeKey: "PRIVATE_SELECTOR" }, reason: "protected text" },
      { id: "PRIVATE_ID", rule: definition, reason: "protected text" },
      { id: "b-private-workspace", rule: { ...definition, scope: "workspace" as const, workspace: "/source/PRIVATE_WORKSPACE" }, reason: "protected text" },
      // The raw value matches; its JSON-escaped spelling would not. Privacy
      // must inspect the actual source fields before serializing the block.
      { id: "b-private-multiline", rule: { ...definition, content: "Retain private\ncondition before retrying." }, reason: "protected text" },
    ];
    const config = createTestConfig({ sanitization: { enabled: true, extraPatterns: ["PRIVATE_[A-Z]+", "private\\s+condition"],
      auditLog: false, auditLevel: "off" } });
    for (const fixture of cases) {
      const sources = [{ id: fixture.id, rule: fixture.rule }];
      const frozen = structuredClone(sources);
      const result = await runValidator("Preserve payment retry exceptions", "Independent evidence", config, io,
        { scope: "global", replacedRules: sources });
      expect(result).toMatchObject({ valid: false, verdict: "ACCEPT_WITH_CAUTION", confidence: 0, evidence: [] });
      expect(result.reason).toContain(fixture.reason);
      expect(result.reason).toContain("preserve the originals");
      expect(sources).toEqual(frozen);
    }
    expect(calls).toBe(0);
  });
});

describe("runReflector honors configured LLM timeouts (#78)", () => {
  it("times out after config.llmTimeoutMs instead of the 30s default", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const io: LLMIO = {
      generateObject: async <T>() => {
        await hold; // Deliberately outlives the caller's deadline.
        return { object: { deltas: [] } as T };
      },
    };
    const config = createTestConfig({
      apiKey: "sk-ant-test-0000000000000000",
      llmTimeoutMs: 20,
      llmTotalTimeoutMs: 5000,
    });
    const schema = z.object({ deltas: z.array(z.object({ type: z.string() })) });
    const started = Date.now();
    try {
      await expect(
        runReflector(schema, createTestDiary(), "bullets", "history", 0, config, io),
      ).rejects.toThrow(/runReflector timed out after 20ms/);
      expect(Date.now() - started).toBeLessThan(20000);
    } finally {
      // Caller timeout must not discard an in-flight provider's guard. Settle
      // the fake work and wait for its accounting before removing its home.
      release();
      await withBudgetAdmission(config, async () => undefined);
    }
  }, 25000);
});
