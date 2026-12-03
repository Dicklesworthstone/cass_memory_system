import { describe, expect, it } from "bun:test";
import { symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CassRunner } from "../src/cass.js";
import { CM_SUBPROCESS_PAYLOAD_BEGIN } from "../src/subprocess-tag.js";
import type { CassHit, NewBulletData, PlaybookDelta } from "../src/types.js";
import { collectValidationEvidence, evidenceCountGate, formatValidationEvidence, groundValidatorVerdict, normalizeValidatorVerdict, validateDelta } from "../src/validate.js";
import { VALIDATOR_EVIDENCE_CHARS } from "../src/llm.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { createTestConfig } from "./helpers/factories.js";
import { withTempDir } from "./helpers/temp.js";

function createCassRunnerForSearch(stdout: string): CassRunner {
  return {
    execFile: async (_file, args) => {
      const cmd = args[0] ?? "";
      if (cmd !== "search") throw new Error(`Unexpected cass execFile command: ${cmd}`);
      return { stdout, stderr: "" };
    },
    spawnSync: () => ({ status: 0, stdout: "", stderr: "" }),
    spawn: (() => {
      throw new Error("spawn not implemented in cass runner stub");
    }) as any,
  };
}

describe("validate.ts evidence gate", () => {
  it("finds independent evidence behind pages of self-matches and prolific sessions", async () => {
    const sourceSession = "/archive/proposal.jsonl";
    const hit = (source_path: string, line_number: number, snippet: string, title?: string) =>
      ({ source_path, line_number, snippet, title, agent: "codex" });
    const pages = [
      ...Array.from({ length: 20 }, (_, i) => hit(sourceSession, i + 1, "success in source")),
      ...Array.from({ length: 19 }, (_, i) => hit("/archive/verbose", i + 1, `resolved issue ${i}`)),
      hit("/archive/generated", 1, "resolved by generated suggestion"),
      hit("/archive/generated", 2, "another discussion", CM_SUBPROCESS_PAYLOAD_BEGIN),
      ...Array.from({ length: 5 }, (_, i) => hit(`/archive/independent-${i}`, 1, `resolved independently ${i}`)),
    ];
    const offsets: number[] = [];
    const runner = createCassRunnerForSearch("");
    runner.execFile = async (_file, args) => {
      const offset = args.includes("--offset") ? Number(args[args.indexOf("--offset") + 1]) : 0;
      const limit = Number(args[args.indexOf("--limit") + 1]);
      offsets.push(offset);
      return { stdout: JSON.stringify(pages.slice(offset, offset + limit)), stderr: "" };
    };
    const { hits, gate } = await collectValidationEvidence("Validate persisted record counts", createTestConfig(),
      runner, { type: "add", reason: "test", sourceSession, bullet: { category: "testing", content: "Validate persisted record counts" } });
    expect(offsets).toEqual([0, 20, 40]);
    expect(gate).toMatchObject({ sessionCount: 6, successCount: 6 });
    expect(hits).toHaveLength(20);
    expect(new Set(hits.slice(0, 6).map(h => h.source_path)).size).toBe(6);
    expect(hits.some(h => h.source_path === sourceSession || h.source_path === "/archive/generated")).toBe(false);
  });

  it("uses only complete, prompt-visible snippets for decisions and citations", async () => {
    const hits = [
      { source_path: "oversize", line_number: 1, snippet: "failed to compile " + "x".repeat(VALIDATOR_EVIDENCE_CHARS), agent: "stub" },
      ...Array.from({ length: 8 }, (_, i) => ({
        source_path: `session-${i}`, line_number: 1, snippet: `sample ${i} ` + "x".repeat(5000), agent: "stub",
      })),
    ];
    const selected = await collectValidationEvidence("Validate persisted record counts", createTestConfig(),
      createCassRunnerForSearch(JSON.stringify(hits)));
    expect(selected.gate.failureCount).toBe(0);
    expect(selected.gate.sessionCount).toBeGreaterThan(1);
    expect(selected.gate.sessionCount).toBeLessThan(hits.length - 1);
    expect(selected.gate.sessionCount).toBe(selected.hits.length);
    const prompt = formatValidationEvidence(selected.hits);
    expect(prompt.length).toBeLessThanOrEqual(VALIDATOR_EVIDENCE_CHARS);
    for (const hit of selected.hits) expect(prompt).toContain(hit.snippet);
  });

  it("excludes every page of a remote proposing transcript without excluding another host or local namesake", async () => {
    const sourcePath = "/archive/shared session.jsonl";
    const sourceHost = "learner@primary";
    const hit = (source_path: string, snippet: string, line_number = 1) =>
      ({ source_path, line_number, snippet, agent: "codex" });
    const primary = [
      ...Array.from({ length: 7 }, (_, index) => hit(sourcePath, `successfully tested self ${index}`, index + 1)),
      hit("/archive/independent.jsonl", "successfully tested a separate primary session"),
    ];
    const remoteOffsets: number[] = [];
    const runner = createCassRunnerForSearch("");
    runner.execFile = async (file, args) => {
      if (file !== "ssh") {
        const offset = args.includes("--offset") ? Number(args[args.indexOf("--offset") + 1]) : 0;
        return { stdout: JSON.stringify(offset === 0 ? [hit(sourcePath, "successfully tested the local namesake")] : []), stderr: "" };
      }
      const offset = Number(/'--offset' '(\d+)'/.exec(args[5])?.[1] ?? 0);
      if (args[4] === sourceHost) remoteOffsets.push(offset);
      const all = args[4] === sourceHost ? primary : [hit(sourcePath, "successfully tested the other remote host")];
      return { stdout: JSON.stringify(all.slice(offset, offset + 5)), stderr: "" };
    };
    const config = createTestConfig({ remoteCass: {
      enabled: true, hosts: [{ host: sourceHost, label: "Archive" }, { host: "second", label: "Archive" }],
    } });
    const { hits, gate } = await collectValidationEvidence("Validate persisted record counts", config, runner, {
      type: "add", reason: "test", sourceSession: formatRemoteSessionReference(sourceHost, sourcePath),
      bullet: { category: "testing", content: "Validate persisted record counts" },
    });
    expect(remoteOffsets).toEqual([0, 5]);
    expect(gate).toMatchObject({ sessionCount: 3, successCount: 3 });
    expect(hits.map(item => item.snippet)).toEqual([
      "successfully tested the local namesake",
      "successfully tested the other remote host",
      "successfully tested a separate primary session",
    ]);
    expect(hits.find(item => item.snippet.includes("other remote"))?.origin).toMatchObject({
      kind: "remote", host: "Archive", sshTarget: "second",
    });
  });

  it("normalizes REFINE verdict to ACCEPT_WITH_CAUTION", () => {
    const input = {
      valid: false,
      verdict: "REFINE",
      confidence: 0.9,
      reason: "Needs adjustments",
      evidence: [],
    } as any;

    const normalized = normalizeValidatorVerdict(input);
    expect(normalized.valid).toBe(true);
    expect(normalized.verdict).toBe("ACCEPT_WITH_CAUTION");
    expect(normalized.confidence).toBeCloseTo(0.72);
  });

  it("returns draft when no meaningful keywords exist (avoids empty cass query)", async () => {
    const config = createTestConfig();
    const result = await evidenceCountGate("the and the and the and the and", config);

    expect(result.passed).toBe(true);
    expect(result.suggestedState).toBe("draft");
    expect(result.sessionCount).toBe(0);
    expect(result.reason).toContain("No meaningful keywords");
  });

  it("counts unique sessions (not hits) for success/failure signals", async () => {
    await withTempDir("validate-gate-unique-sessions", async (dir) => {
      const hits = [
        {
          source_path: "s1.jsonl",
          line_number: 1,
          snippet: "fixed the bug",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s1.jsonl",
          line_number: 2,
          snippet: "fixed the bug",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s1.jsonl",
          line_number: 3,
          snippet: "fixed the bug",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s1.jsonl",
          line_number: 4,
          snippet: "fixed the bug",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s1.jsonl",
          line_number: 5,
          snippet: "fixed the bug",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s2.jsonl",
          line_number: 1,
          snippet: "nothing relevant",
          agent: "stub",
          score: 0.1,
        },
      ];

      const runner = createCassRunnerForSearch(JSON.stringify(hits));
      const config = createTestConfig({ cassPath: "cass" });

      const result = await evidenceCountGate(
        "Validate user input before processing requests",
        config,
        runner,
      );

      expect(result.sessionCount).toBe(2);
      expect(result.successCount).toBe(1);
      expect(result.failureCount).toBe(0);
      expect(result.passed).toBe(true);
      expect(result.suggestedState).toBe("draft");
      expect(result.reason).toContain("ambiguous");
    });
  });

  it("reports failure signals without treating them as contradiction of the rule", async () => {
    await withTempDir("validate-gate-failure-sessions", async (dir) => {
      const hits = [
        {
          source_path: "s1.jsonl",
          line_number: 1,
          snippet: "failed to compile",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s1.jsonl",
          line_number: 2,
          snippet: "failed to compile",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s2.jsonl",
          line_number: 1,
          snippet: "crashed with error",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s3.jsonl",
          line_number: 1,
          snippet: "doesn't work",
          agent: "stub",
          score: 0.9,
        },
      ];

      const runner = createCassRunnerForSearch(JSON.stringify(hits));
      const config = createTestConfig({ cassPath: "cass" });

      const result = await evidenceCountGate(
        "Always use var for everything in TypeScript code",
        config,
        runner,
      );

      expect(result.sessionCount).toBe(3);
      expect(result.successCount).toBe(0);
      expect(result.failureCount).toBe(3);
      expect(result.passed).toBe(true);
      expect(result.suggestedState).toBe("draft");
      expect(result.reason).toContain("Proceeding to LLM validation");
    });
  });

  it("reports success signals without treating them as support for the rule", async () => {
    await withTempDir("validate-gate-success-sessions", async () => {
      const hits = [
        {
          source_path: "s1.jsonl",
          line_number: 1,
          snippet: "fixed the bug",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s2.jsonl",
          line_number: 1,
          snippet: "solved the issue",
          agent: "stub",
          score: 0.9,
        },
        {
          source_path: "s3.jsonl",
          line_number: 1,
          snippet: "works correctly",
          agent: "stub",
          score: 0.9,
        },
        { source_path: "s4.jsonl", line_number: 1, snippet: "resolved", agent: "stub", score: 0.9 },
        {
          source_path: "s5.jsonl",
          line_number: 1,
          snippet: "working now",
          agent: "stub",
          score: 0.9,
        },
      ];

      const runner = createCassRunnerForSearch(JSON.stringify(hits));
      const config = createTestConfig({ cassPath: "cass" });

      const result = await evidenceCountGate(
        "Validate user input before processing requests",
        config,
        runner,
      );

      expect(result.sessionCount).toBe(5);
      expect(result.successCount).toBe(5);
      expect(result.failureCount).toBe(0);
      expect(result.passed).toBe(true);
      expect(result.suggestedState).toBe("draft");
      expect(result.reason).toContain("Proceeding to LLM validation");
    });
  });

  it("does not treat fixed-width as a success signal", async () => {
    await withTempDir("validate-gate-fixed-width", async () => {
      const hits = [
        {
          source_path: "s1.jsonl",
          line_number: 1,
          snippet: "fixed-width encoding",
          agent: "stub",
          score: 0.9,
        },
      ];

      const runner = createCassRunnerForSearch(JSON.stringify(hits));
      const config = createTestConfig({ cassPath: "cass" });

      const result = await evidenceCountGate("Investigate fixed-width parsing", config, runner);

      expect(result.sessionCount).toBe(1);
      expect(result.successCount).toBe(0);
      expect(result.failureCount).toBe(0);
      expect(result.passed).toBe(true);
      expect(result.suggestedState).toBe("draft");
      expect(result.reason).toContain("no outcome signal");
    });
  });
});

describe("validateDelta", () => {
  function createAddDelta(content: string): PlaybookDelta {
    const bullet: NewBulletData = {
      content,
      category: "testing",
    };
    return {
      type: "add",
      bullet,
      reason: "test",
      sourceSession: "/tmp/session.jsonl",
    };
  }

  function createHelpfulDelta(): PlaybookDelta {
    return {
      type: "helpful",
      bulletId: "b-test-1",
      sourceSession: "/tmp/session.jsonl",
    };
  }

  function createReplaceDelta(newContent: string): PlaybookDelta {
    return {
      type: "replace",
      bulletId: "b-test-1",
      newContent,
      reason: "test",
    };
  }

  it("skips validation for non-add delta types", async () => {
    const config = createTestConfig({ validationEnabled: true });
    const delta = createHelpfulDelta();

    const result = await validateDelta(delta, config);

    expect(result.valid).toBe(true);
    expect(result.decisionLog).toBeDefined();
    expect(result.decisionLog![0].action).toBe("skipped");
    expect(result.decisionLog![0].reason).toContain("Non-add delta type");
  });

  it("skips validation when validation is disabled in config", async () => {
    const config = createTestConfig({ validationEnabled: false });
    const delta = createAddDelta("Always validate user input before processing");

    const result = await validateDelta(delta, config);

    expect(result.valid).toBe(true);
    expect(result.decisionLog).toBeDefined();
    expect(result.decisionLog![0].action).toBe("skipped");
    expect(result.decisionLog![0].reason).toContain("Validation disabled");
  });

  it("skips validation for content shorter than 15 characters", async () => {
    const config = createTestConfig({ validationEnabled: true });
    const delta = createAddDelta("short");

    const result = await validateDelta(delta, config);

    expect(result.valid).toBe(true);
    expect(result.decisionLog).toBeDefined();
    expect(result.decisionLog![0].action).toBe("skipped");
    expect(result.decisionLog![0].reason).toContain("Content too short");
  });

  it("skips validation when bullet content is empty", async () => {
    const config = createTestConfig({ validationEnabled: true });
    const delta = createAddDelta("");

    const result = await validateDelta(delta, config);

    expect(result.valid).toBe(true);
    expect(result.decisionLog).toBeDefined();
    expect(result.decisionLog![0].action).toBe("skipped");
    expect(result.decisionLog![0].reason).toContain("Content too short");
  });

  it("logs content preview in decision log for disabled validation", async () => {
    const config = createTestConfig({ validationEnabled: false });
    const delta = createAddDelta("Always validate user input before processing requests");

    const result = await validateDelta(delta, config);

    expect(result.valid).toBe(true);
    expect(result.decisionLog).toBeDefined();
    const decisionLog = result.decisionLog ?? [];
    expect(decisionLog[0]?.content).toBe("Always validate user input before processing requests");
  });

  it("includes decision log for replace delta type", async () => {
    const config = createTestConfig({ validationEnabled: true });
    const delta = createReplaceDelta("Update this content");

    const result = await validateDelta(delta, config);

    expect(result.valid).toBe(true);
    expect(result.decisionLog).toBeArray();
    const decisionLog = result.decisionLog ?? [];
    expect(decisionLog.length).toBeGreaterThan(0);
    expect(decisionLog[0]?.phase).toBe("add");
    expect(decisionLog[0]?.timestamp).toBeString();
  });
});

// --- Novel lessons stay drafts when retrieved history has no outcome signal. ---
//
// The reflection→validation gate must follow the documented "candidates until
// proven" design: a novel rule with NO historical outcome signal should be
// accepted as a *draft* rather than handed to the historical-corroboration LLM
// validator (which REJECTS uncorroborated rules). Before the fix the bypass was
// keyed on `sessionCount === 0`, so the common "near-noise hits" case
// with neither success nor failure language fell through to the rejecting LLM.
describe("validateDelta — auto-draft bypass (Finding A, #54)", () => {
  function createAddDelta(content: string): Extract<PlaybookDelta, { type: "add" }> {
    const bullet: NewBulletData = { content, category: "testing" };
    return { type: "add", bullet, reason: "test", sourceSession: "/tmp/session.jsonl" };
  }

  // An LLMIO stub that records whether it was called. The bypass must NOT reach
  // the LLM; the non-bypass path must.
  function createRecordingLLMIO(
    verdict: "ACCEPT" | "REJECT" | "ACCEPT_WITH_CAUTION" | "REFINE",
    evidence: { supporting: string[]; contradicting: string[] } = { supporting: [], contradicting: [] },
  ) {
    const calls = { called: false, prompt: "" };
    const io: any = {
      generateObject: async <T>(options: any): Promise<{ object: T }> => {
        calls.called = true;
        calls.prompt = options.prompt;
        return {
          object: {
            verdict,
            confidence: 0.9,
            reason: `stub ${verdict}`,
            evidence,
            suggestedRefinement: null,
          } as unknown as T,
        };
      },
    };
    return { io, calls };
  }

  it("keeps a rule in draft when a later page fails after five supporting sessions", async () => {
    const firstPage = Array.from({ length: 20 }, (_, i) => ({
      source_path: `session-${i % 5}.jsonl`, line_number: i + 1, agent: "stub",
      snippet: `successfully tested deployment ${i}`,
    }));
    const runner = createCassRunnerForSearch("");
    const offsets: number[] = [];
    runner.execFile = async (_file, args) => {
      const offset = args.includes("--offset") ? Number(args[args.indexOf("--offset") + 1]) : 0;
      offsets.push(offset);
      if (offset > 0) throw new Error("search timed out");
      return { stdout: JSON.stringify(firstPage), stderr: "" };
    };
    const { io, calls } = createRecordingLLMIO("ACCEPT", {
      supporting: firstPage.slice(0, 5).map((h, i) => `[${i + 1}] ${h.snippet}`), contradicting: [],
    });
    const result = await validateDelta(createAddDelta("Always test deployments"),
      createTestConfig({ validationEnabled: true }), runner, io);
    expect(offsets).toEqual([0, 20]);
    expect(calls.called).toBe(false);
    expect(result.valid).toBe(true);
    expect(result.gate).toMatchObject({ suggestedState: "draft", sessionCount: 5, successCount: 5,
      historyIssues: ["local: TIMEOUT"] });
    expect(result.decisionLog?.at(-1)?.reason).toContain("History search incomplete");
  });

  it("retains partial hits as diagnostics when a configured remote archive fails", async () => {
    const runner = createCassRunnerForSearch("");
    runner.execFile = async (file) => {
      if (file === "ssh") throw new Error("connection timed out");
      return { stdout: JSON.stringify([{ source_path: "session.jsonl", line_number: 1,
        agent: "stub", snippet: "The build failed to compile after changing compiler flags." }]), stderr: "" };
    };
    const { io, calls } = createRecordingLLMIO("REJECT");
    const result = await validateDelta(createAddDelta("Use the documented compiler flags"),
      createTestConfig({ validationEnabled: true, remoteCass: { enabled: true, hosts: [{ host: "archive" }] } }),
      runner, io);
    expect(result.gate?.historyIssues?.[0]).toContain("archive:");
    expect(result.gate?.failureCount).toBe(1);
    expect(result.valid).toBe(true);
    expect(calls.called).toBe(false);
  });

  it("uses one project-filtered evidence set for the gate and the model", async () => {
    await withTempDir("validation-evidence", async (dir) => {
      const workspace = path.join(dir, "project");
      const add = createAddDelta("Check the response encoding when decoding archived requests");
      add.sourceSession = path.join(dir, "source.jsonl");
      add.bullet = { ...add.bullet, scope: "workspace", workspace };
      const hit = (name: string, snippet: string, project: string | undefined = workspace) => ({
        source_path: path.join(dir, name), workspace: project, line_number: 1, agent: "stub", snippet,
      });
      const hits = [
        hit("source.jsonl", "fixed the source-only-example"),
        hit("one.jsonl", "fixed the independent-example", path.join(workspace, "src")),
        hit("other.jsonl", "fixed the other-project-example", workspace + "-other"),
        { ...hit("unknown.jsonl", "fixed the missing-project-example"), workspace: undefined },
        hit("model.jsonl", "fixed the model-generated-example"),
        hit("model.jsonl", CM_SUBPROCESS_PAYLOAD_BEGIN),
      ];
      const config = createTestConfig({
        validationEnabled: true, validationLookbackDays: 17,
        remoteCass: { enabled: true, hosts: [{ host: "remote-workstation" }] },
      });
      const searches: string[][] = [];
      const runner = createCassRunnerForSearch(JSON.stringify(hits));
      const search = runner.execFile;
      runner.execFile = (file, args, options) => {
        searches.push([...args]);
        return search(file, args, options);
      };
      const { io, calls } = createRecordingLLMIO("ACCEPT");
      const result = await validateDelta(add, config, runner, io);
      expect(result.gate).toMatchObject({ sessionCount: 1, successCount: 1 });
      expect(searches).toHaveLength(1);
      expect(searches[0]).toContain("--workspace");
      expect(searches[0]).toContain(workspace);
      expect(searches[0]).toContain("17");
      expect(calls.prompt).toContain("independent-example");
      for (const excluded of ["source-only", "other-project", "missing-project", "model-generated"]) {
        expect(calls.prompt).not.toContain(excluded + "-example");
      }
    });
  });

  it.skipIf(process.platform === "win32")("does not count aliases of the original transcript as corroboration", async () => {
    await withTempDir("validation-alias", async (dir) => {
      const add = createAddDelta("Use reproducible random seeds for reconciliation tests");
      add.sourceSession = path.join(dir, "source.jsonl");
      await writeFile(add.sourceSession, "");
      const alias = path.join(dir, "alias.jsonl");
      await symlink(add.sourceSession, alias);
      const hits = [alias, add.sourceSession].map(source_path => ({
        source_path, line_number: 1, agent: "stub", snippet: "fixed the issue",
      }));
      const { io, calls } = createRecordingLLMIO("REJECT");
      const result = await validateDelta(add, createTestConfig({ validationEnabled: true }),
        createCassRunnerForSearch(JSON.stringify(hits)), io);
      expect(result.valid).toBe(true);
      expect(result.gate).toMatchObject({ suggestedState: "draft", sessionCount: 0, successCount: 0 });
      expect(calls.called).toBe(false);
    });
  });

  it("bypasses LLM and accepts as draft when sessions have no outcome signal (near-noise hits)", async () => {
    // Two on-topic-but-non-corroborating hits: no SUCCESS/FAILURE language, and
    // no outcomes for the validator to assess. sessionCount=2, successCount=0.
    const hits = [
      {
        source_path: "s1.jsonl",
        line_number: 1,
        snippet: "discussed the validation approach",
        agent: "stub",
        score: 0.0164,
      },
      {
        source_path: "s2.jsonl",
        line_number: 1,
        snippet: "reviewed the input handling code",
        agent: "stub",
        score: 0.0161,
      },
    ];
    const runner = createCassRunnerForSearch(JSON.stringify(hits));
    const { io, calls } = createRecordingLLMIO("REJECT");
    const config = createTestConfig({ validationEnabled: true, cassPath: "cass" });

    const result = await validateDelta(
      createAddDelta("Validate user input before processing requests"),
      config,
      runner,
      io,
    );

    expect(result.valid).toBe(true);
    expect(calls.called).toBe(false); // LLM must not be consulted
    expect(result.gate?.sessionCount).toBe(2);
    expect(result.gate?.successCount).toBe(0);
    expect(result.gate?.suggestedState).toBe("draft");
    const log = result.decisionLog ?? [];
    const accepted = log.find((e) => e.action === "accepted");
    expect(accepted).toBeDefined();
    expect(accepted!.reason).toContain("Accepted as draft");
  });

  it("does NOT bypass (normal gate → LLM) when successCount > 0", async () => {
    // An observed outcome must be assessed for support of the actual instruction.
    const hits = [
      {
        source_path: "s1.jsonl",
        line_number: 1,
        snippet: "fixed the validation bug",
        agent: "stub",
        score: 0.0164,
      },
      {
        source_path: "s2.jsonl",
        line_number: 1,
        snippet: "discussed the input handling",
        agent: "stub",
        score: 0.0161,
      },
    ];
    const runner = createCassRunnerForSearch(JSON.stringify(hits));
    const { io, calls } = createRecordingLLMIO("ACCEPT");
    const config = createTestConfig({ validationEnabled: true, cassPath: "cass" });

    const result = await validateDelta(
      createAddDelta("Validate user input before processing requests"),
      config,
      runner,
      io,
    );

    expect(calls.called).toBe(true); // normal gate applies: LLM consulted
    expect(result.gate?.successCount).toBe(1);
    expect(result.gate?.suggestedState).toBe("draft");
    expect(result.valid).toBe(true); // stub returned ACCEPT
    const log = result.decisionLog ?? [];
    expect(log.some((e) => e.reason?.startsWith("LLM validation:"))).toBe(true);
  });

  it("lets failure history support a correct prohibition instead of rejecting it by sentiment", async () => {
    const hits = [
      {
        source_path: "s1.jsonl",
        line_number: 1,
        snippet: "Disabling certificate checks failed to reject a forged server certificate.",
        agent: "stub",
        score: 0.0164,
      },
      {
        source_path: "s2.jsonl",
        line_number: 1,
        snippet: "The TLS check was disabled and a bug in certificate validation exposed requests.",
        agent: "stub",
        score: 0.0161,
      },
      {
        source_path: "s3.jsonl",
        line_number: 1,
        snippet: "Skipping TLS certificate verification is broken for untrusted endpoints.",
        agent: "stub",
        score: 0.0159,
      },
    ];
    const runner = createCassRunnerForSearch(JSON.stringify(hits));
    const { io, calls } = createRecordingLLMIO("ACCEPT", {
      supporting: hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`), contradicting: [],
    });
    const config = createTestConfig({ validationEnabled: true, cassPath: "cass" });

    const result = await validateDelta(
      createAddDelta("Never disable TLS certificate verification"),
      config,
      runner,
      io,
    );

    expect(result.valid).toBe(true);
    expect(calls.called).toBe(true);
    expect(calls.prompt).toContain("Never disable TLS certificate verification");
    expect(result.gate?.passed).toBe(true);
    expect(result.gate?.failureCount).toBe(3);
    expect(result.gate?.successCount).toBe(0);
    expect(result.gate?.suggestedState).toBe("draft");
    expect(result.result?.supportingEvidence.map(item => item.sessionPath)).toEqual(["s1.jsonl", "s2.jsonl", "s3.jsonl"]);
    expect(result.decisionLog?.some(entry => entry.reason.startsWith("LLM validation:"))).toBe(true);
  });

  it("rejects advice that contradicts five successful sessions instead of auto-accepting it", async () => {
    const hits = Array.from({ length: 5 }, (_, index) => ({
      source_path: `success-${index}.jsonl`, line_number: 1, agent: "stub",
      snippet: "Always run tests before deployment; successfully deployed after tests passed.",
    }));
    const { io, calls } = createRecordingLLMIO("REJECT", {
      supporting: [], contradicting: hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`),
    });
    const result = await validateDelta(createAddDelta("Never run tests before deployment"),
      createTestConfig({ validationEnabled: true }), createCassRunnerForSearch(JSON.stringify(hits)), io);

    expect(calls.called).toBe(true);
    expect(calls.prompt).toContain("Never run tests before deployment");
    expect(result.gate).toMatchObject({ sessionCount: 5, successCount: 5, suggestedState: "draft" });
    expect(result.valid).toBe(false);
    expect(result.result?.contradictingEvidence).toHaveLength(5);
  });

  it("activates a rule only after the model cites five independent supporting sessions", async () => {
    const hits = Array.from({ length: 5 }, (_, index) => ({
      source_path: `success-${index}.jsonl`, line_number: 1, agent: "stub",
      snippet: "Always run tests before deployment; successfully deployed after tests passed.",
    }));
    const { io, calls } = createRecordingLLMIO("ACCEPT", {
      supporting: hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`), contradicting: [],
    });
    const result = await validateDelta(createAddDelta("Always run tests before deployment"),
      createTestConfig({ validationEnabled: true }), createCassRunnerForSearch(JSON.stringify(hits)), io);

    expect(calls.called).toBe(true);
    expect(result.valid).toBe(true);
    expect(result.gate?.suggestedState).toBe("active");
    expect(result.result?.supportingEvidence.map(item => item.sessionPath)).toEqual(hits.map(hit => hit.source_path));
    expect(result.result?.confidence).toBe(0.9);
  });

  it("does not promote a remote lesson using its own transcript as the fifth supporting session", async () => {
    const sourceHost = "author@archive";
    const sourcePath = "/sessions/proposal.jsonl";
    const sourceSession = formatRemoteSessionReference(sourceHost, sourcePath);
    const snippets = ["self", "local", "other host", "independent one", "independent two"]
      .map(name => `Tests caught the regression in ${name}; the release works correctly.`);
    const hit = (source_path: string, snippet: string) =>
      ({ source_path, line_number: 1, agent: "codex", snippet });
    const runner = createCassRunnerForSearch("");
    runner.execFile = async (file, args) => {
      const hits = file !== "ssh" ? [hit(sourcePath, snippets[1])]
        : args[4] === sourceHost ? [hit(sourcePath, snippets[0]),
          hit("/sessions/independent-one.jsonl", snippets[3]), hit("/sessions/independent-two.jsonl", snippets[4])]
        : [hit(sourcePath, snippets[2])];
      return { stdout: JSON.stringify(hits), stderr: "" };
    };
    let prompt = "";
    const io: any = {
      generateObject: async (options: { prompt: string }) => {
        prompt = options.prompt;
        const supporting = [...prompt.matchAll(/Evidence \[(\d+)\]\nSession: [^\n]*\nSnippet: "([^\n]*)"/g)]
          .map(match => `[${match[1]}] ${match[2]}`);
        return { object: {
          verdict: "ACCEPT", confidence: 0.95, reason: "Every supplied transcript supports testing",
          evidence: { supporting, contradicting: [] }, suggestedRefinement: null,
        } };
      },
    };
    const config = createTestConfig({ validationEnabled: true, remoteCass: {
      enabled: true, hosts: [{ host: sourceHost, label: "Archive" }, { host: "second", label: "Archive" }],
    } });
    const result = await validateDelta({ ...createAddDelta("Always run tests before deployment"), sourceSession },
      config, runner, io);
    expect(result.valid).toBe(true);
    expect(result.gate).toMatchObject({ sessionCount: 4, successCount: 4, suggestedState: "draft" });
    expect(result.result?.supportingEvidence).toHaveLength(4);
    expect(prompt).not.toContain(snippets[0]);
    for (const snippet of snippets.slice(1)) expect(prompt).toContain(snippet);
  });
});

describe("groundValidatorVerdict", () => {
  const snippet = "Tests caught the regression before deployment; the release works correctly.";
  const hits: CassHit[] = Array.from({ length: 5 }, (_, index) => ({
    source_path: `/sessions/${index}.jsonl`, sessionPath: `/sessions/${index}.jsonl`,
    timestamp: undefined, line_number: 1, agent: "stub", snippet,
  }));
  const verdict = (quotes: string[], supports = true) => ({
    valid: true, verdict: "ACCEPT" as const, confidence: 0.95, reason: "Rule is supported",
    evidence: quotes.map(quote => ({ sessionPath: "unknown", snippet: quote, supports })),
  });

  it("cannot turn one repeated phrase into independent corroboration", () => {
    const result = groundValidatorVerdict(verdict([snippet]), hits);
    expect(result.suggestedState).toBe("draft");
    expect(result.result.verdict).toBe("ACCEPT_WITH_CAUTION");
    expect(result.result.evidence).toEqual([]);
  });

  it("counts multiple hits and repeated citations from one session only once", () => {
    const sameSession = hits.map(hit => ({ ...hit, source_path: "/sessions/only.jsonl" }));
    const quotes = sameSession.map((hit, index) => `[${index + 1}] ${hit.snippet}`);
    const result = groundValidatorVerdict(verdict([...quotes, ...quotes]), sameSession);
    expect(result.suggestedState).toBe("draft");
    expect(result.result.evidence).toHaveLength(1);
  });

  it("preserves the origin and line of identical quotes from distinct hosts", () => {
    const remote = ["first", "second"].map((host, i) => ({
      ...hits[0]!, source_path: "/sessions/shared.jsonl", line_number: i + 2,
      origin: { kind: "remote" as const, host },
    }));
    const grounded = groundValidatorVerdict(verdict([`[1] ${snippet}`, `[2] ${snippet}`]), remote);
    expect(grounded.result.evidence.map(c => [c.sessionPath, c.host, c.lineNumber])).toEqual([
      ["/sessions/shared.jsonl", "first", 2], ["/sessions/shared.jsonl", "second", 3],
    ]);
  });

  it("retains exact archive coordinates when hosts share a label and path", () => {
    const sourcePath = "/sessions/archive/../shared session.jsonl";
    const remote: CassHit[] = ["reader@first", "reader@second"].map((sshTarget, index) => ({
      ...hits[0]!, source_path: sourcePath, line_number: index + 42,
      origin: { kind: "remote", host: "Archive", sshTarget },
      source_id: `archive-${index}`, conversation_id: index + 70,
      workspace: `/remote/project-${index}`,
    }));
    const raw = verdict([`[1] ${snippet}`, `[2] ${snippet}`]);
    // Model-supplied coordinates are untrusted, even for a valid quotation.
    const forged = raw.evidence.map(citation => ({
      ...citation, sessionPath: "/invented/session.jsonl", lineNumber: 999,
      host: "Forged", origin: { kind: "remote" as const, host: "Forged", sshTarget: "attacker" },
      sourceId: "invented-source", conversationId: 999, workspace: "/invented/project",
    }));
    const { result, suggestedState } = groundValidatorVerdict({ ...raw, evidence: forged }, remote);
    expect(suggestedState).toBe("draft");
    expect(result.evidence).toEqual(remote.map(hit => ({
      sessionPath: sourcePath, snippet, supports: true, lineNumber: hit.line_number,
      host: "Archive", origin: hit.origin, sourceId: hit.source_id ?? undefined,
      conversationId: hit.conversation_id ?? undefined, workspace: hit.workspace,
    })));
    expect(result.evidence[0]?.origin).not.toBe(remote[0]?.origin);
  });

  it("preserves local coordinates without fabricating absent archive identifiers", () => {
    const local: CassHit = {
      ...hits[0]!, source_path: "/sessions/branch/../local.jsonl", line_number: 23,
      origin: { kind: "local" }, workspace: "/work/current-project",
    };
    const { result } = groundValidatorVerdict(verdict([`[1] ${snippet}`]), [local]);
    expect(result.evidence).toEqual([{
      sessionPath: local.source_path, snippet, supports: true, lineNumber: 23,
      origin: { kind: "local" }, workspace: "/work/current-project",
    }]);
    for (const key of ["host", "sourceId", "conversationId"]) {
      expect(Object.hasOwn(result.evidence[0]!, key)).toBe(false);
    }

    const legacy = groundValidatorVerdict(verdict([`[1] ${snippet}`]), [hits[0]!]);
    expect(legacy.result.evidence).toEqual([{
      sessionPath: hits[0]!.source_path, snippet, supports: true, lineNumber: 1,
    }]);
  });

  it("omits optional archive IDs that cannot identify a message", () => {
    for (const conversation_id of [null, undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const hit = { ...hits[0]!, source_id: null, conversation_id };
      const { result } = groundValidatorVerdict(verdict([`[1] ${snippet}`]), [hit]);
      expect(Object.hasOwn(result.evidence[0]!, "sourceId")).toBe(false);
      expect(Object.hasOwn(result.evidence[0]!, "conversationId")).toBe(false);
    }
  });

  it("does not promote fabricated, mismatched, or out-of-range citations", () => {
    for (const invalid of ["[1] A fabricated successful result", `[6] ${snippet}`, "Tests caught"]) {
      const quotes = hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`);
      const result = groundValidatorVerdict(verdict([...quotes, invalid]), hits);
      expect(result.suggestedState).toBe("draft");
      expect(result.result.verdict).toBe("ACCEPT_WITH_CAUTION");
      expect(result.result.evidence).toHaveLength(5);
      expect(result.result.reason).toContain("Ignored 1 citation");
    }
  });

  it("keeps an accepted refinement as draft because the exact new text was not searched", () => {
    const raw = { ...verdict(hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`)),
      suggestedRefinement: "Run deployment tests only for production releases" };
    expect(groundValidatorVerdict(raw, hits).suggestedState).toBe("draft");
  });

  it("keeps the original candidate when a rejection lacks a grounded contradiction", () => {
    for (const evidence of [
      [], verdict(["[1] invented failure"], false).evidence,
      verdict([snippet], false).evidence, verdict([`[1] ${snippet}`]).evidence,
    ]) {
      const raw = { ...verdict([]), verdict: "REJECT" as const, valid: false, evidence,
        suggestedRefinement: "An unsupported alternative instruction" };
      const grounded = groundValidatorVerdict(raw, hits);
      expect(grounded.result).toMatchObject({ verdict: "ACCEPT_WITH_CAUTION", valid: true, confidence: 0.6 });
      expect(grounded.result.suggestedRefinement).toBeUndefined();
      expect(grounded.suggestedState).toBe("draft");
    }
  });

  it("retains the original draft for refinements and rejections backed by fabricated citations", () => {
    const replacement = "Exclude release branches from deployment tests.";
    const original = { ...verdict([]), suggestedRefinement: replacement };
    const mixed = verdict([`[1] ${snippet}`, "[2] invented deployment failure"], false).evidence;
    for (const operation of ["ACCEPT", "ACCEPT_WITH_CAUTION", "REFINE", "REJECT"] as const) {
      for (const evidence of [[], mixed]) {
        const grounded = groundValidatorVerdict({ ...original, verdict: operation,
          valid: operation === "ACCEPT", evidence }, hits);
        expect(grounded.suggestedState).toBe("draft");
        expect(grounded.result).toMatchObject({ valid: true, verdict: "ACCEPT_WITH_CAUTION" });
        expect(grounded.result.suggestedRefinement).toBeUndefined();
      }
    }

    // A complete, verifiable counterexample can refine the original, while
    // the newly proposed wording has yet to earn its own promotion.
    const clean = groundValidatorVerdict({ ...original, verdict: "REFINE",
      evidence: verdict([`[1] ${snippet}`], false).evidence }, hits);
    expect(clean.result.suggestedRefinement).toBe(replacement);
    expect(clean.suggestedState).toBe("draft");
  });

  it("retains zero confidence and normalizes caution consistently", () => {
    const result = groundValidatorVerdict({ ...verdict([]), verdict: "ACCEPT_WITH_CAUTION", confidence: 0 }, hits);
    expect(result.result.confidence).toBe(0);
    expect(result.result.valid).toBe(true);
    expect(result.suggestedState).toBe("draft");
  });
});
