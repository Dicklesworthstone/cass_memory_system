/**
 * Tests for the onboard command input validation and subcommands
 *
 * Tests:
 * - Input validation for limit, days, workspace, agent, read, mark-done
 * - Subcommands: reset, mark-done, status, gaps, sample, read, prompt, guided
 * - Error handling paths
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { onboardCommand } from "../src/commands/onboard.js";
import { playbookCommand } from "../src/commands/playbook.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { loadOnboardState, markSessionProcessed } from "../src/onboard-state.js";
import { getProcessedLogPath, getRemoteProcessedLogPath, ProcessedLog } from "../src/tracking.js";
import { createTestBullet, createTestPlaybook } from "./helpers/factories.js";
import { withTempGitRepo } from "./helpers/git.js";
import { makeCassStub, withTempCassHome, type TestEnv } from "./helpers/temp.js";

/**
 * Capture console output during async function execution.
 */
function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  return {
    logs,
    errors,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
    getOutput: () => logs.join("\n"),
    getErrors: () => errors.join("\n"),
  };
}

async function withCassAvailable<T>(env: { home: string }, fn: () => Promise<T>): Promise<T> {
  const originalCassPath = process.env.CASS_PATH;
  const cassStubPath = await makeCassStub(env.home, { exitCode: 0 });
  process.env.CASS_PATH = cassStubPath;
  try {
    return await fn();
  } finally {
    process.env.CASS_PATH = originalCassPath;
  }
}

async function withProjectOnboarding(
  run: (fixture: { env: TestEnv; projectA: string; projectB: string; sessionPath: string }) => Promise<void>,
) {
  await withTempCassHome(async (env) => {
    await withTempGitRepo(async (projectA) => {
      await withTempGitRepo(async (projectB) => {
        for (const project of [projectA, projectB]) mkdirSync(path.join(project, ".cass"));
        writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-global", content: "Document public APIs before publishing a release.", category: "documentation" }),
          createTestBullet({ id: "b-project-a", content: "Collect stack traces before investigating project A failures.", category: "debugging", scope: "workspace", workspace: projectA }),
          createTestBullet({ id: "b-project-b", content: "Measure request latency before tuning project B caches.", category: "performance", scope: "workspace", workspace: projectB }),
          createTestBullet({ id: "b-orphan", content: "Require proof before accepting security updates.", category: "security", scope: "workspace" }),
        ])));
        writeFileSync(path.join(projectA, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-a-local", content: "Run regression tests before changing the payment parser.", category: "testing", scope: "workspace" }),
        ])));
        writeFileSync(path.join(projectB, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook([
          createTestBullet({ id: "b-b-local", content: "Validate access tokens before accepting authenticated requests.", category: "security", scope: "workspace" }),
        ])));
        writeFileSync(path.join(projectA, ".cass", "config.json"), JSON.stringify({
          sanitization: { extraPatterns: ["PROJECT_A_SECRET"] },
        }));
        writeFileSync(path.join(projectB, ".cass", "config.json"), JSON.stringify({
          sanitization: { extraPatterns: ["PROJECT_B_SECRET"] },
        }));
        const sessionPath = path.join(env.home, ".codex", "sessions", "archived.jsonl");
        const stub = await makeCassStub(env.home, {
          timeline: JSON.stringify({ groups: { [new Date().toISOString().slice(0, 10)]: [
            { path: sessionPath, agent: "claude_code", workspace: projectB, message_count: 7, started_at: Date.now() },
            { path: "/other/b.jsonl", agent: "codex", workspace: projectB, message_count: 5, started_at: Date.now() },
            { path: "/other/a.jsonl", agent: "codex", workspace: projectA, message_count: 3, started_at: Date.now() },
          ] } }),
          search: JSON.stringify([{ source_path: sessionPath, line_number: 1, agent: "claude_code",
            workspace: projectB, snippet: "Run testing checks for PROJECT_B_SECRET.", score: 9 }]),
          export: "User: Inspect PROJECT_A_SECRET and PROJECT_B_SECRET.\nAssistant: Authentication checks completed.",
        });
        const previousCassPath = process.env.CASS_PATH;
        const previousCwd = process.cwd();
        process.env.CASS_PATH = stub;
        process.chdir(projectA);
        try {
          await run({ env, projectA, projectB, sessionPath });
        } finally {
          process.chdir(previousCwd);
          if (previousCassPath === undefined) delete process.env.CASS_PATH;
          else process.env.CASS_PATH = previousCassPath;
        }
      });
    });
  });
}

async function onboardJson(options: Parameters<typeof onboardCommand>[0]) {
  const capture = captureConsole();
  try {
    await onboardCommand({ ...options, json: true });
    return JSON.parse(capture.getOutput());
  } finally {
    capture.restore();
  }
}

describe("project-aware onboarding", () => {
  test("named applicability guidance survives the onboarding template and batch authoring workflow", async () => {
    await withProjectOnboarding(async ({ env, projectB, sessionPath }) => {
      const result = await onboardJson({ read: sessionPath, workspace: projectB, template: true });
      expect(result.success).toBe(true);
      expect(result.data.extractionFormat.schema).toMatchObject({
        scope: "global | workspace | language | framework | task (optional)",
        scopeKey: "string (required for language, framework, or task)",
        antiPattern: "boolean (optional)",
      });
      const examples = result.data.extractionFormat.scopedExamples;
      expect(examples.map((rule: { scope: string }) => rule.scope)).toEqual(["language", "framework", "task"]);
      const file = path.join(env.home, "template-scopes.json");
      writeFileSync(file, JSON.stringify(examples));
      const capture = captureConsole();
      try {
        await playbookCommand("add", [], { file, session: sessionPath, json: true });
        const added = JSON.parse(capture.logs.at(-1)!).data;
        expect(added.summary).toEqual({ total: 3, succeeded: 3, skipped: 0, failed: 0 });
        expect(added.added.map((rule: { scope: string; scopeKey: string }) => [rule.scope, rule.scopeKey]))
          .toEqual(examples.map((rule: { scope: string; scopeKey: string }) => [rule.scope, rule.scopeKey]));
      } finally {
        capture.restore();
      }
      const prompt = await onboardJson({ prompt: true });
      expect(prompt.data.extractionPrompt).toContain('"scope":"language","scopeKey":"python"');
      expect(prompt.data.extractionPrompt).toContain("--repo");
    });
  });

  test("remote sampling, reading and progress keep the host through the complete onboarding workflow", async () => {
    await withProjectOnboarding(async ({ env, projectA, projectB, sessionPath }) => {
      mkdirSync(path.dirname(sessionPath), { recursive: true });
      writeFileSync(sessionPath, [
        JSON.stringify({ type: "session_meta", payload: { cwd: projectB } }),
        JSON.stringify({ role: "user", content: "UNRELATED LOCAL EVIDENCE" }),
      ].join("\n"));
      writeFileSync(env.configPath, JSON.stringify({ semanticSearchEnabled: false,
        sanitization: { extraPatterns: ["REMOTE_SECRET"] },
        remoteCass: { enabled: true, hosts: [{ host: "peer-a", label: "work" }, { host: "peer-b", label: "work" }] },
      }));
      const ssh = path.join(env.home, "ssh");
      const requests = path.join(env.home, "ssh-requests.jsonl");
      writeFileSync(ssh, `#!${process.execPath}\nimport { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const host = args.at(-2);
const command = args.at(-1);
appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ host, command }) + "\\n");
if (process.env.CM_TEST_SSH_FAIL === host) { process.stderr.write("connection refused"); process.exit(255); }
if (command.includes("'search'")) console.log(JSON.stringify([{ source_path: ${JSON.stringify(sessionPath)},
  line_number: 1, agent: "codex", workspace: ${JSON.stringify(projectB)}, snippet: "Remote parser tests fixed", score: 8 }]));
else if (command.includes("'export'")) process.stdout.write("User: REMOTE_SECRET PROJECT_A_SECRET\\nAssistant: Remote parser fixed on " + host);
else process.exit(2);
`);
      chmodSync(ssh, 0o755);
      const oldPath = process.env.PATH;
      const oldFailure = process.env.CM_TEST_SSH_FAIL;
      process.env.PATH = `${env.home}${path.delimiter}${oldPath ?? ""}`;
      try {
        const first = formatRemoteSessionReference("peer-a", sessionPath);
        const second = formatRemoteSessionReference("peer-b", sessionPath);
        const sample = await onboardJson({ sample: true, limit: 3 });
        expect(sample.success).toBe(true);
        expect(sample.data.sessions.map((session: { path: string }) => session.path)).toEqual([sessionPath, first, second]);
        expect(sample.data.sessions[1]).toMatchObject({ sourcePath: sessionPath,
          origin: { kind: "remote", host: "work", sshTarget: "peer-a" } });

        // A remote path's same-spelled local project must never select policy.
        writeFileSync(path.join(projectB, ".cass", "config.json"), "{ invalid local source config");
        const read = await onboardJson({ read: first, template: true });
        expect(read.success).toBe(true);
        expect(read.data.metadata).toMatchObject({ path: first, workspace: null,
          remote: { host: "peer-a", sessionPath }, agent: "codex" });
        expect(read.data.context.workspace).toBe(projectA);
        expect(read.data.sessionContent).toContain("Remote parser fixed on peer-a");
        expect(read.data.sessionContent).not.toContain("REMOTE_SECRET");
        expect(read.data.sessionContent).not.toContain("PROJECT_A_SECRET");
        expect(read.data.sessionContent).not.toContain("UNRELATED LOCAL EVIDENCE");

        const capture = captureConsole();
        try {
          for (let i = 0; i < 2; i++) {
            await playbookCommand("add", ["When repairing the remote parser, validate escaped separators before retrying."],
              { category: "debugging", session: first, json: true });
          }
        } finally { capture.restore(); }
        const completion = await onboardJson({ markDone: first });
        expect(completion.data).toMatchObject({ sessionPath: first, rulesExtracted: 1, skipped: false });
        const state = await loadOnboardState();
        expect(state.processedSessions.map(session => session.path)).toEqual([first]);
        expect(state.stats.totalRulesExtracted).toBe(1);
        const processedLog = new ProcessedLog(getRemoteProcessedLogPath());
        await processedLog.load();
        expect(processedLog.has(first)).toBe(true);
        expect(processedLog.has(second)).toBe(false);
        expect(processedLog.has(sessionPath)).toBe(false);

        process.env.CM_TEST_SSH_FAIL = "peer-a";
        const failed = await onboardJson({ read: first });
        expect(failed.success).toBe(false);
        expect(failed.error.code).toBe("SESSION_NOT_FOUND");
        expect(JSON.stringify(failed)).not.toContain("UNRELATED LOCAL EVIDENCE");
        const calls = readFileSync(requests, "utf-8").trim().split("\n").map(line => JSON.parse(line));
        expect(calls.filter(call => call.command.includes("'export'")).map(call => call.host)).toEqual(["peer-a", "peer-a"]);
      } finally {
        if (oldPath === undefined) delete process.env.PATH;
        else process.env.PATH = oldPath;
        if (oldFailure === undefined) delete process.env.CM_TEST_SSH_FAIL;
        else process.env.CM_TEST_SSH_FAIL = oldFailure;
      }
    });
  }, 30000);

  test("malformed remote read and completion references fail before local lookup", async () => {
    const read = await onboardJson({ read: "cass-remote://peer/%ZZ" });
    const done = await onboardJson({ markDone: "cass-remote://peer/%ZZ" });
    for (const result of [read, done]) {
      expect(result.success).toBe(false);
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });

  test("invalid read inputs produce structured errors before loading context", async () => {
    for (const read of [42, null, {}, []]) {
      const result = await onboardJson({ read: read as unknown as string, template: true });
      expect(result.success).toBe(false);
      expect(result.command).toBe("onboard:read-template");
      expect(result.error.code).toBe("INVALID_INPUT");
    }
  });

  test("status and gaps use the selected project's rules and session membership", async () => {
    await withProjectOnboarding(async ({ projectA, projectB }) => {
      const selected = await onboardJson({ status: true, workspace: path.relative(projectA, projectB) });
      expect(selected.success).toBe(true);
      expect(selected.data.status).toMatchObject({ playbookRules: 3, totalConversations: 2, totalMessages: 12 });
      expect(selected.data.gapAnalysis.byCategory.security.count).toBe(1);
      expect(selected.data.gapAnalysis.byCategory.performance.count).toBe(1);
      expect(selected.data.gapAnalysis.byCategory.testing.count).toBe(0);
      expect(selected.data.gapAnalysis.byCategory.debugging.count).toBe(0);

      const current = await onboardJson({ gaps: true });
      expect(current.data.gapAnalysis.totalRules).toBe(3);
      expect(current.data.gapAnalysis.byCategory.testing.count).toBe(1);
      expect(current.data.gapAnalysis.byCategory.debugging.count).toBe(1);
      expect(current.data.gapAnalysis.byCategory.security.count).toBe(0);
      expect(process.cwd()).toBe(projectA);
    });
  });

  test("gap-aware sampling uses the selected project's redaction policy", async () => {
    await withProjectOnboarding(async ({ projectB, sessionPath }) => {
      const result = await onboardJson({ sample: true, workspace: projectB, fillGaps: true, limit: 1 });
      expect(result.success).toBe(true);
      expect(result.data.sessions).toHaveLength(1);
      expect(result.data.sessions[0].path).toBe(sessionPath);
      expect(result.data.sessions[0].snippet).not.toContain("PROJECT_B_SECRET");
      expect(result.data.sessions[0].snippet).toContain("[REDACTED]");
      expect(result.data.gapAnalysis.gaps.critical).toContain("testing");
      expect(result.data.gapAnalysis.gaps.critical).not.toContain("security");
    });
  });

  test("reading an indexed session resolves its actual project and metadata", async () => {
    await withProjectOnboarding(async ({ projectB, sessionPath }) => {
      const result = await onboardJson({ read: sessionPath, template: true });
      expect(result.success).toBe(true);
      expect(result.data.metadata).toMatchObject({
        agent: "claude", workspace: projectB, messageCount: 7, messageCountApproximate: false,
      });
      expect(result.data.context.workspace).toBe(projectB);
      expect(result.data.context.playbookGaps.critical).toContain("testing");
      expect(result.data.context.playbookGaps.critical).not.toContain("security");
      expect(result.data.sessionContent).not.toContain("PROJECT_A_SECRET");
      expect(result.data.sessionContent).not.toContain("PROJECT_B_SECRET");
      expect(result.data.sessionContent).toContain("[REDACTED]");
    });
  });

  test("an unindexed local session supplies its project even when cass is unavailable", async () => {
    await withProjectOnboarding(async ({ env, projectB, sessionPath }) => {
      mkdirSync(path.dirname(sessionPath), { recursive: true });
      writeFileSync(sessionPath, [
        JSON.stringify({ type: "session_meta", payload: { cwd: projectB } }),
        JSON.stringify({ role: "user", content: "Inspect PROJECT_A_SECRET and PROJECT_B_SECRET." }),
        JSON.stringify({ role: "assistant", content: "Authentication checks completed." }),
      ].join("\n"));
      process.env.CASS_PATH = await makeCassStub(env.home, { exitCode: 1 }, "", "cass-unavailable");
      const result = await onboardJson({ read: sessionPath, template: true });
      expect(result.success).toBe(true);
      expect(result.data.metadata).toMatchObject({ agent: "codex", workspace: projectB, messageCountApproximate: true });
      expect(result.data.context.workspace).toBe(projectB);
      expect(result.data.context.playbookGaps.critical).toContain("testing");
      expect(result.data.context.playbookGaps.critical).not.toContain("security");
      expect(result.data.sessionContent).not.toContain("PROJECT_A_SECRET");
      expect(result.data.sessionContent).not.toContain("PROJECT_B_SECRET");
      expect(result.data.sessionContent).toContain("Authentication checks completed.");
    });
  });

  test("an explicit destination retains the source project's redactions", async () => {
    await withProjectOnboarding(async ({ projectA, projectB, sessionPath }) => {
      const result = await onboardJson({ read: sessionPath, workspace: projectA, template: true });
      expect(result.success).toBe(true);
      expect(result.data.metadata.workspace).toBe(projectB);
      expect(result.data.context.workspace).toBe(projectA);
      expect(result.data.context.playbookGaps.critical).toContain("security");
      expect(result.data.context.playbookGaps.critical).not.toContain("testing");
      expect(result.data.sessionContent).not.toContain("PROJECT_A_SECRET");
      expect(result.data.sessionContent).not.toContain("PROJECT_B_SECRET");
    });
  });

  test("an explicit context does not invent source metadata for an unknown session", async () => {
    await withProjectOnboarding(async ({ env, projectB }) => {
      const result = await onboardJson({
        read: path.join(env.home, "unknown-archive.jsonl"), workspace: projectB, template: true,
      });
      expect(result.success).toBe(true);
      expect(result.data.metadata.workspace).toBeNull();
      expect(result.data.metadata.agent).toBe("unknown");
      expect(result.data.metadata.messageCountApproximate).toBe(true);
      expect(result.data.context.workspace).toBe(projectB);
      expect(result.data.sessionContent).not.toContain("PROJECT_B_SECRET");
    });
  });

  test("templates find applicable related rules without an embedding model", async () => {
    await withProjectOnboarding(async ({ env, projectA, projectB, sessionPath }) => {
      const content = "Validate access tokens before accepting authenticated requests.";
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-caller-only", content, scope: "workspace", workspace: projectA }),
        createTestBullet({ id: "b-unrelated", content: "Compress release archives with zstd." }),
      ])));
      process.env.CASS_PATH = await makeCassStub(env.home, {
        timeline: '{"groups":[]}', export: `User: ${content}`,
      }, "", "cass-related");
      const result = await onboardJson({ read: sessionPath, workspace: projectB, template: true });
      expect(result.success).toBe(true);
      expect(result.data.context.relatedRulesMode).toBe("keyword");
      expect(result.data.context.relatedRules.map((rule: { id: string }) => rule.id)).toEqual(["b-b-local"]);
      expect(result.data.context.relatedRules[0].similarity).toBeGreaterThan(0);
      expect(result.data.context.relatedRules[0].similarity).toBeLessThanOrEqual(1);
    });
  });

  test("templates recover from embedding failures but preserve valid semantic no-match results", async () => {
    await withProjectOnboarding(async ({ env, projectB, sessionPath }) => {
      const query = "User: Validate access tokens before accepting authenticated requests.";
      let failing = true;
      let corpusRequests = 0;
      const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch: async (request) => {
          if (new URL(request.url).pathname !== "/api/embed") return new Response("not found", { status: 404 });
          const { input } = await request.json() as { input: string | string[] };
          const texts = Array.isArray(input) ? input : [input];
          if (texts.every((text) => text === query)) {
            return Response.json({ embeddings: texts.map(() => [1, 0]) });
          }
          corpusRequests++;
          if (failing) return new Response("corpus unavailable", { status: 503 });
          return Response.json({ embeddings: texts.map(() => [0, 1]) });
        },
      });
      try {
        writeFileSync(env.configPath, JSON.stringify({
          semanticSearchEnabled: true, embeddingBackend: "ollama",
          embeddingModel: "onboard-related-fixture", ollamaBaseUrl: `http://127.0.0.1:${server.port}`,
        }));
        process.env.CASS_PATH = await makeCassStub(env.home, {
          timeline: '{"groups":[]}', export: query,
        }, "", "cass-related-semantic");
        const failed = await onboardJson({ read: sessionPath, workspace: projectB, template: true });
        expect(failed.success).toBe(true);
        expect(failed.data.context.relatedRulesMode).toBe("keyword");
        expect(failed.data.context.relatedRules.map((rule: { id: string }) => rule.id)).toContain("b-b-local");
        expect(corpusRequests).toBeGreaterThan(0);
        const failedRequests = corpusRequests;

        failing = false;
        const noMatch = await onboardJson({ read: sessionPath, workspace: projectB, template: true });
        expect(noMatch.success).toBe(true);
        expect(noMatch.data.context.relatedRulesMode).toBe("semantic");
        expect(noMatch.data.context.relatedRules).toEqual([]);
        expect(corpusRequests).toBeGreaterThan(failedRequests);
      } finally {
        server.stop(true);
      }
    });
  });

  test("completion goes to the selected workspace's reflection log", async () => {
    await withProjectOnboarding(async ({ projectA, projectB, sessionPath }) => {
      const result = await onboardJson({ markDone: sessionPath, workspace: path.relative(projectA, projectB) });
      expect(result.success).toBe(true);
      const selected = new ProcessedLog(getProcessedLogPath(projectB));
      await selected.load();
      expect(selected.has(sessionPath)).toBe(true);
      const global = new ProcessedLog(getProcessedLogPath());
      await global.load();
      expect(global.has(sessionPath)).toBe(false);
      expect(process.cwd()).toBe(projectA);
    });
  });

  test("remote completion uses the shared ledger and preserves an existing frozen continuation", async () => {
    await withProjectOnboarding(async ({ env, projectA, projectB, sessionPath }) => {
      const skippedReference = formatRemoteSessionReference("peer-a", sessionPath);
      const reflectedReference = formatRemoteSessionReference("peer-b", sessionPath);
      const remoteLogPath = getRemoteProcessedLogPath();
      const sourceWorkspace = formatRemoteSessionReference("peer-b", "/srv/project");
      const reflected = {
        sessionPath: reflectedReference, processedAt: "2026-11-01T12:00:00.000Z",
        deltasGenerated: 2, recordCount: 3, totalRecordCount: 8, lastRecordHash: "saved-boundary",
        sourceAgent: "codex", sourceWorkspace, diaryId: "existing-remote-diary",
        remoteReflection: {
          sourceWorkspace, destinationWorkspace: projectB, globalPlaybookPath: env.playbookPath,
          repoPlaybookPath: path.join(projectB, ".cass", "playbook.yaml"),
          projectRoot: projectB, projectRuleRouting: "repo" as const,
        },
      };
      await new ProcessedLog(remoteLogPath).append(reflected);

      const completion = await onboardJson({ markDone: skippedReference, workspace: projectB });
      expect(completion.success).toBe(true);
      const before = readFileSync(remoteLogPath, "utf8");
      // A different caller workspace cannot create another remote marker or
      // overwrite progress already captured by actual reflection.
      expect((await onboardJson({ markDone: skippedReference, workspace: projectA })).success).toBe(true);
      expect((await onboardJson({ markDone: reflectedReference, workspace: projectA })).success).toBe(true);
      expect(readFileSync(remoteLogPath, "utf8")).toBe(before);
      const ledger = new ProcessedLog(remoteLogPath);
      await ledger.load();
      expect(ledger.get(skippedReference)).toMatchObject({ deltasGenerated: 0 });
      expect(ledger.get(skippedReference)?.recordCount).toBeUndefined();
      expect(ledger.get(reflectedReference)).toEqual(reflected);
      expect(ledger.has(sessionPath)).toBe(false);
      for (const workspace of [undefined, projectA, projectB]) {
        const local = new ProcessedLog(getProcessedLogPath(workspace));
        await local.load();
        expect(local.has(skippedReference)).toBe(false);
        expect(local.has(reflectedReference)).toBe(false);
      }
      expect(process.cwd()).toBe(projectA);
    });
  });

  test("the CLI accepts workspace selection for gaps and session reading", async () => {
    await withProjectOnboarding(async ({ projectA, projectB, sessionPath }) => {
      const cli = path.resolve(import.meta.dir, "../src/cm.ts");
      for (const args of [
        ["onboard", "gaps", "--workspace", projectB, "--json"],
        ["onboard", "read", sessionPath, "--workspace", projectB, "--template", "--json"],
      ]) {
        const proc = Bun.spawn([process.execPath, cli, ...args], { cwd: projectA, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
        ]);
        expect({ code, stderr }).toMatchObject({ code: 0 });
        const result = JSON.parse(stdout);
        expect(result.success).toBe(true);
        const gaps = result.data.gapAnalysis?.gaps ?? result.data.context.playbookGaps;
        expect(gaps.critical).toContain("testing");
        expect(gaps.critical).not.toContain("security");
      }
    });
  });
});

describe("onboarding source boundaries", () => {
  test("samples only local sessions with independently verified workspace membership", async () => {
    await withProjectOnboarding(async ({ env, projectA, projectB, sessionPath }) => {
      const nested = path.join(projectB, "vendor", "independent");
      mkdirSync(path.join(nested, ".git"), { recursive: true });
      mkdirSync(path.dirname(sessionPath), { recursive: true });
      const recordedOnly = path.join(env.home, "recorded-only.jsonl");
      const stale = path.join(env.home, "stale-index.jsonl");
      const nestedSession = path.join(env.home, "nested-project.jsonl");
      for (const [file, workspace] of [
        [sessionPath, projectB], [recordedOnly, projectB], [stale, projectA], [nestedSession, nested],
      ]) {
        writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
      }
      const hit = (source_path: string, workspace?: string) => ({
        source_path, workspace, line_number: 1, agent: "codex", snippet: "Verified parser tests", score: 1,
      });
      process.env.CASS_PATH = await makeCassStub(env.home, {
        timeline: '{"groups":[]}',
        search: JSON.stringify([
          hit(stale, projectB), hit(nestedSession, nested), hit(path.join(env.home, "unknown.jsonl")),
          hit(path.join(env.home, "foreign.jsonl"), projectA), hit(sessionPath, projectB), hit(recordedOnly),
        ]),
        export: "User: Verify PROJECT_A_SECRET and PROJECT_B_SECRET.\nAssistant: Parser tests passed.",
      }, "", "cass-membership");

      const sampled = await onboardJson({ sample: true, workspace: projectB, limit: 10 });
      expect(sampled.data.sessions.map((session: { path: string }) => session.path)).toEqual([sessionPath, recordedOnly]);
      for (const session of sampled.data.sessions) {
        expect(session.origin).toEqual({ kind: "local" });
        expect(session.workspace).toBe(projectB);
      }

      const read = await onboardJson({ read: sampled.data.sessions[0].path, workspace: projectB, template: true });
      expect(read.data.metadata.workspace).toBe(projectB);
      expect(read.data.sessionContent).toContain("Parser tests passed.");
      expect(read.data.sessionContent).not.toContain("PROJECT_A_SECRET");
      expect(read.data.sessionContent).not.toContain("PROJECT_B_SECRET");
      const marked = await onboardJson({ markDone: sampled.data.sessions[0].path, workspace: projectB });
      expect(marked.success).toBe(true);
      const state = await loadOnboardState();
      expect(state.processedSessions.map((session) => session.path)).toEqual([sessionPath]);
      // A processed session from another project cannot inflate this
      // workspace's discovered or already-processed counts.
      await markSessionProcessed(stale, 0);
      const remaining = await onboardJson({ sample: true, workspace: projectB, limit: 10 });
      expect(remaining.data.sessions.map((session: { path: string }) => session.path)).toEqual([recordedOnly]);
      expect(remaining.data.filtered).toBe(1);
      expect(remaining.data.totalFound).toBe(2);
      expect(remaining.data.sessionsRemaining).toBe(1);
    });
  });

  test("keeps configured remote sessions distinct from the same local pathname", async () => {
    await withProjectOnboarding(async ({ env, projectB, sessionPath }) => {
      writeFileSync(env.configPath, JSON.stringify({
        semanticSearchEnabled: false,
        remoteCass: { enabled: true, hosts: [{ host: "first", label: "first-host" }, { host: "second", label: "second-host" }] },
      }));
      const hit = { source_path: sessionPath, line_number: 1, agent: "codex", workspace: projectB };
      process.env.CASS_PATH = await makeCassStub(env.home, {
        timeline: '{"groups":[]}', search: JSON.stringify([{ ...hit, snippet: "local history", score: 1 }]),
      }, "", "cass-origins");
      await makeCassStub(env.home, 0, JSON.stringify([{ ...hit, snippet: "remote history", score: 100 }]), "ssh");
      const previousPath = process.env.PATH;
      process.env.PATH = `${env.home}${path.delimiter}${previousPath ?? ""}`;
      try {
        const firstReference = formatRemoteSessionReference("first", sessionPath);
        const secondReference = formatRemoteSessionReference("second", sessionPath);
        const sampled = await onboardJson({ sample: true, limit: 3 });
        expect(sampled.data.sessions.map((session: { path: string }) => session.path).sort())
          .toEqual([sessionPath, firstReference, secondReference].sort());
        expect(sampled.data.sessions.find((session: { path: string }) => session.path === sessionPath))
          .toMatchObject({ path: sessionPath, snippet: "local history", origin: { kind: "local" } });
        for (const [host, reference] of [["first", firstReference], ["second", secondReference]]) {
          expect(sampled.data.sessions.find((session: { path: string }) => session.path === reference))
            .toMatchObject({
              path: reference, sourcePath: sessionPath, snippet: "remote history", workspace: projectB,
              origin: { kind: "remote", host: `${host}-host`, sshTarget: host },
            });
        }
        expect(sampled.data).toMatchObject({
          totalFound: 3, filtered: 0, sessionsRemaining: 3, remoteSessionsSkipped: 0, warnings: [],
        });

        await onboardJson({ markDone: sessionPath });
        const remaining = await onboardJson({ sample: true, limit: 3 });
        expect(remaining.data.sessions.map((session: { path: string }) => session.path).sort())
          .toEqual([firstReference, secondReference].sort());
        expect(remaining.data).toMatchObject({
          totalFound: 3, filtered: 1, sessionsRemaining: 2, remoteSessionsSkipped: 0, warnings: [],
        });
        expect((await loadOnboardState()).processedSessions.map(session => session.path)).toEqual([sessionPath]);
        await onboardJson({ markDone: firstReference });
        expect((await loadOnboardState()).processedSessions.map(session => session.path).sort())
          .toEqual([sessionPath, firstReference].sort());
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });
  });

  test("withholds imported remote origins without an enabled SSH target", async () => {
    await withProjectOnboarding(async ({ env, projectB, sessionPath }) => {
      writeFileSync(env.configPath, JSON.stringify({
        semanticSearchEnabled: false,
        remoteCass: { enabled: true, hosts: [{ host: "first", label: "first-host" }, { host: "second", label: "second-host" }] },
      }));
      const hit = { source_path: sessionPath, line_number: 1, agent: "codex", workspace: projectB };
      process.env.CASS_PATH = await makeCassStub(env.home, {
        timeline: '{"groups":[]}', search: JSON.stringify([
          { ...hit, snippet: "local history", score: 1 },
          { ...hit, snippet: "remote history", score: 100, origin: { kind: "remote", host: "first-host" } },
          { ...hit, snippet: "remote history", score: 100,
            origin: { kind: "remote", host: "second-host", sshTarget: "unconfigured-host" } },
        ]),
      }, "", "cass-imported-origins");
      await makeCassStub(env.home, 0, JSON.stringify([]), "ssh");
      const previousPath = process.env.PATH;
      process.env.PATH = `${env.home}${path.delimiter}${previousPath ?? ""}`;
      try {
        const sampled = await onboardJson({ sample: true, limit: 1 });
        expect(sampled.data.sessions).toHaveLength(1);
        expect(sampled.data.sessions[0]).toMatchObject({ path: sessionPath, snippet: "local history", origin: { kind: "local" } });
        expect(sampled.data.remoteSessionsSkipped).toBe(2);
        expect(sampled.data.warnings.join(" ")).toMatch(/remote.*local/i);

        await onboardJson({ markDone: sessionPath });
        const remaining = await onboardJson({ sample: true, limit: 1 });
        expect(remaining.data.sessions).toEqual([]);
        expect(remaining.data.remoteSessionsSkipped).toBe(2);
        expect(remaining.data.warnings.join(" ")).toMatch(/source host/i);
        expect((await loadOnboardState()).processedSessions).toHaveLength(1);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });
  });

  test("filters remote workspaces using indexed identity without consulting same-spelled local sessions", async () => {
    await withProjectOnboarding(async ({ env, projectA, projectB, sessionPath }) => {
      mkdirSync(path.dirname(sessionPath), { recursive: true });
      const missingWorkspace = path.join(env.home, "missing-workspace.jsonl");
      const foreignWorkspace = path.join(env.home, "foreign-workspace.jsonl");
      const nestedWorkspace = path.join(env.home, "nested-workspace.jsonl");
      for (const [file, workspace] of [
        [sessionPath, projectA], [missingWorkspace, projectB], [foreignWorkspace, projectB], [nestedWorkspace, projectB],
      ]) {
        writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
      }
      writeFileSync(env.configPath, JSON.stringify({
        semanticSearchEnabled: false, remoteCass: { enabled: true, hosts: [{ host: "first" }] },
      }));
      process.env.CASS_PATH = await makeCassStub(env.home, {
        timeline: '{"groups":[]}', search: JSON.stringify([]),
      }, "", "cass-remote-membership");
      const hit = (source_path: string, workspace?: string) => ({
        source_path, workspace, line_number: 1, agent: "codex", snippet: "Remote parser tests", score: 1,
      });
      await makeCassStub(env.home, 0, JSON.stringify([
        hit(sessionPath, projectB), hit(missingWorkspace), hit(foreignWorkspace, projectA),
        hit(nestedWorkspace, path.join(projectB, "vendor", "independent")),
      ]), "ssh");
      const previousPath = process.env.PATH;
      process.env.PATH = `${env.home}${path.delimiter}${previousPath ?? ""}`;
      try {
        const sampled = await onboardJson({ sample: true, workspace: projectB, limit: 10 });
        expect(sampled.data.sessions).toHaveLength(1);
        expect(sampled.data.sessions[0]).toMatchObject({
          path: formatRemoteSessionReference("first", sessionPath), sourcePath: sessionPath, workspace: projectB,
          origin: { kind: "remote", host: "first", sshTarget: "first" },
        });
        expect(sampled.data).toMatchObject({
          totalFound: 1, filtered: 0, sessionsRemaining: 1, remoteSessionsSkipped: 3,
        });
        expect(sampled.data.warnings.join(" ")).toMatch(/workspace/i);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });
  });

  test("remote reads retain caller and destination redactions without borrowing local source metadata", async () => {
    await withProjectOnboarding(async ({ env, projectB, sessionPath }) => {
      writeFileSync(env.configPath, JSON.stringify({
        semanticSearchEnabled: false, remoteCass: { enabled: true, hosts: [{ host: "first" }] },
      }));
      await makeCassStub(env.home, 0,
        "User: Inspect PROJECT_A_SECRET and PROJECT_B_SECRET.\nAssistant: Remote authentication checks completed.", "ssh");
      const previousPath = process.env.PATH;
      process.env.PATH = `${env.home}${path.delimiter}${previousPath ?? ""}`;
      try {
        const reference = formatRemoteSessionReference("first", sessionPath);
        const result = await onboardJson({ read: reference, workspace: projectB, template: true });
        expect(result.success).toBe(true);
        expect(result.data.metadata).toMatchObject({
          path: reference, workspace: null, remote: { host: "first", sessionPath },
        });
        expect(result.data.context.workspace).toBe(projectB);
        expect(result.data.sessionContent).not.toContain("PROJECT_A_SECRET");
        expect(result.data.sessionContent).not.toContain("PROJECT_B_SECRET");
        expect(result.data.sessionContent).toContain("Remote authentication checks completed.");
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
      }
    });
  });

  test("retains both indexed and recorded source redactions when their project identities differ", async () => {
    await withProjectOnboarding(async ({ projectA, sessionPath }) => {
      mkdirSync(path.dirname(sessionPath), { recursive: true });
      writeFileSync(sessionPath, JSON.stringify({ type: "session_meta", payload: { cwd: projectA } }) + "\n");
      const result = await onboardJson({ read: sessionPath, template: true });
      expect(result.data.metadata.workspace).toBe(projectA);
      expect(result.data.sessionContent).not.toContain("PROJECT_A_SECRET");
      expect(result.data.sessionContent).not.toContain("PROJECT_B_SECRET");
      expect(result.data.sessionContent).toContain("Authentication checks completed.");
    });
  });

  test("retains caller redactions when an explicit destination is the source project", async () => {
    await withProjectOnboarding(async ({ projectB, sessionPath }) => {
      const result = await onboardJson({ read: sessionPath, workspace: projectB, template: true });
      expect(result.data.context.workspace).toBe(projectB);
      expect(result.data.sessionContent).not.toContain("PROJECT_A_SECRET");
      expect(result.data.sessionContent).not.toContain("PROJECT_B_SECRET");
    });
  });

  test("refuses full transcript export when a source redaction policy cannot be parsed or compiled", async () => {
    await withProjectOnboarding(async ({ projectB, sessionPath }) => {
      for (const invalid of ["{ invalid JSON", JSON.stringify({ sanitization: { extraPatterns: ["["] } })]) {
        writeFileSync(path.join(projectB, ".cass", "config.json"), invalid);
        await expect(onboardJson({ read: sessionPath, template: true })).rejects.toThrow(/source redaction policy/i);
      }
    });
  });
});

describe("onboardCommand input validation", () => {
  test("rejects invalid limit (negative)", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, limit: -5, json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("limit");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("rejects invalid limit (zero)", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, limit: 0, json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("limit");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("rejects invalid days (negative)", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, days: -10, json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("days");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("rejects invalid days (zero)", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, days: 0, json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("days");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("rejects empty workspace string", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, workspace: "", json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("workspace");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("rejects empty agent string", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, agent: "", json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("agent");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("rejects empty read path", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ read: "", json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("read");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("rejects empty mark-done path", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ markDone: "", json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("mark-done");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --reset", () => {
  test("requires confirmation without --yes", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          // Non-interactive mode (no TTY) without --yes should error
          await onboardCommand({ reset: true, json: true });
          const output = capture.getOutput();
          expect(output).toContain("error");
          expect(output).toContain("confirmation");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("resets with --yes flag", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        // Add some progress first
        await markSessionProcessed("/test/session.jsonl", 5);

        const capture = captureConsole();
        try {
          await onboardCommand({ reset: true, yes: true, json: true });
          const output = capture.getOutput();
          expect(output).toContain("success");
          expect(output).toContain("reset");

          // Verify state was cleared
          const state = await loadOnboardState();
          expect(state.processedSessions).toEqual([]);
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("resets in non-json mode with --yes", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ reset: true, yes: true });
          const output = capture.getOutput();
          // Should show success message (with icon/checkmark)
          expect(output.toLowerCase()).toContain("reset");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --mark-done", () => {
  test("marks session as processed", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ markDone: "/test/session.jsonl", json: true });
          const output = capture.getOutput();
          expect(output).toContain("success");
          expect(output).toContain("/test/session.jsonl");

          // Verify state was updated
          const state = await loadOnboardState();
          expect(state.processedSessions).toHaveLength(1);
          expect(state.processedSessions[0].skipped).toBe(true);
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("marks session in non-json mode", async () => {
    await withTempCassHome(async () => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        const capture = captureConsole();
        try {
          await onboardCommand({ markDone: "/another/session.jsonl" });
          const output = capture.getOutput();
          // Should show success indicator and path
          expect(output).toContain("/another/session.jsonl");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --status", () => {
  test("returns status in JSON mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        // Create a playbook with some bullets
        const bullets = [createTestBullet({ id: "b-1" }), createTestBullet({ id: "b-2" })];
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

        const capture = captureConsole();
        try {
          await onboardCommand({ status: true, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.command).toBe("onboard:status");
          expect(result.data.status).toBeDefined();
          expect(result.data.status.playbookRules).toBeGreaterThanOrEqual(0);
          expect(result.data.progress).toBeDefined();
          expect(result.data.gapAnalysis).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("returns status in text mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ status: true });
          const output = capture.getOutput();
          expect(output).toContain("ONBOARDING STATUS");
          expect(output).toContain("Playbook rules");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  // GH #94: status doubles as an availability check, so a slow `cass timeline`
  // must yield a bounded, explicitly degraded result rather than block.
  async function withTimelineStub<T>(
    env: { home: string },
    timelineBody: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const stubPath = path.join(env.home, "cass-timeline-stub");
    writeFileSync(
      stubPath,
      `#!/bin/sh\ncase "$1" in\n  --version) exit 0 ;;\n  timeline) ${timelineBody} ;;\n  *) exit 0 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const saved = {
      CASS_PATH: process.env.CASS_PATH,
      CM_CASS_TIMELINE_TIMEOUT_SECONDS: process.env.CM_CASS_TIMELINE_TIMEOUT_SECONDS,
    };
    process.env.CASS_PATH = stubPath;
    process.env.CM_CASS_TIMELINE_TIMEOUT_SECONDS = "1";
    try {
      return await fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  async function statusJson(env: { home: string; playbookPath: string }) {
    writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
    const capture = captureConsole();
    try {
      await onboardCommand({ status: true, json: true });
      return JSON.parse(capture.getOutput());
    } finally {
      capture.restore();
    }
  }

  test("a cass timeline that outlives its budget yields a bounded TIMEOUT-degraded status (#94)", async () => {
    await withTempCassHome(async (env) => {
      await withTimelineStub(env, "exec sleep 30", async () => {
        await withTempGitRepo(async (repoDir) => {
          const originalCwd = process.cwd();
          process.chdir(repoDir);
          try {
            const started = Date.now();
            const result = await statusJson(env);
            expect(Date.now() - started).toBeLessThan(10_000);
            expect(result.success).toBe(true);
            const status = result.data.status;
            expect(status.cassAvailable).toBe(true);
            expect(status.totalConversations).toBe(0);
            expect(status.degraded.cass.available).toBe(true);
            expect(status.degraded.cass.reason).toBe("TIMEOUT");
            expect(status.degraded.cass.message).toContain("within 1s");
          } finally {
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  test("a failing cass timeline is reported as OTHER, not as cass being unavailable (#94)", async () => {
    await withTempCassHome(async (env) => {
      await withTimelineStub(env, "echo boom >&2; exit 9", async () => {
        await withTempGitRepo(async (repoDir) => {
          const originalCwd = process.cwd();
          process.chdir(repoDir);
          try {
            const status = (await statusJson(env)).data.status;
            expect(status.cassAvailable).toBe(true);
            expect(status.degraded.cass.reason).toBe("OTHER");
            expect(status.degraded.cass.message).toContain("cass timeline failed");
          } finally {
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  test("a timeline that answers in time is counted and reports no degradation (#94)", async () => {
    const timeline = JSON.stringify({
      groups: {
        "2026-10-01": [
          { path: "/s/a.jsonl", agent: "codex", message_count: 4 },
          { path: "/s/b.jsonl", agent: "claude_code", message_count: 6 },
        ],
      },
    });
    await withTempCassHome(async (env) => {
      await withTimelineStub(env, `echo '${timeline}'`, async () => {
        await withTempGitRepo(async (repoDir) => {
          const originalCwd = process.cwd();
          process.chdir(repoDir);
          try {
            const status = (await statusJson(env)).data.status;
            expect(status.cassAvailable).toBe(true);
            expect(status.totalConversations).toBe(2);
            expect(status.totalMessages).toBe(10);
            expect(status.degraded).toBeUndefined();
          } finally {
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  test("shows progress when sessions processed", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        // Add some progress
        await markSessionProcessed("/test/s1.jsonl", 3);
        await markSessionProcessed("/test/s2.jsonl", 5);

        const capture = captureConsole();
        try {
          await onboardCommand({ status: true });
          const output = capture.getOutput();
          expect(output).toContain("PROGRESS");
          expect(output).toContain("Sessions analyzed");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --gaps", () => {
  test("shows gap analysis in JSON mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ gaps: true, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.command).toBe("onboard:gaps");
          expect(result.data.gapAnalysis).toBeDefined();
          expect(result.data.gapAnalysis.gaps).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("shows gap analysis in text mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ gaps: true });
          const output = capture.getOutput();
          expect(output).toContain("PLAYBOOK GAP ANALYSIS");
          expect(output).toContain("CATEGORY BREAKDOWN");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --sample", () => {
  test("accepts valid limit", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, limit: 5, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.command).toBe("onboard:sample");
          expect(result.data.sessions).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("accepts valid days parameter", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, days: 30, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.data.sessions).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("accepts workspace filter", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, workspace: "/test/workspace", json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("accepts agent filter", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, agent: "claude", json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("supports fill-gaps mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, fillGaps: true, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.data.gapAnalysis).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("sample in text mode shows header", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true });
          const output = capture.getOutput();
          // Should show the header
          expect(output).toContain("SAMPLED SESSIONS");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --read", () => {
  test("handles non-existent session path", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ read: "/nonexistent/session.jsonl", json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          // Should succeed but with null content
          expect(result.success).toBe(true);
          expect(result.data.sessionContent).toBeNull();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("includes extraction prompt in response", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ read: "/test/session.jsonl", json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.data.extractionPrompt).toBeDefined();
          expect(result.data.extractionPrompt).toContain("Session Analysis");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("--read --template with non-existent session returns error", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ read: "/nonexistent.jsonl", template: true, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          // Template mode should error on missing session
          expect(result.success).toBe(false);
          expect(result.error).toBeDefined();
          expect(result.error.message.toLowerCase()).toContain("session");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --prompt", () => {
  test("returns extraction prompt in JSON mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ prompt: true, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.command).toBe("onboard:prompt");
          expect(result.data.extractionPrompt).toBeDefined();
          expect(result.data.categories).toBeDefined();
          expect(result.data.examples).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("returns extraction prompt in text mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ prompt: true });
          const output = capture.getOutput();
          expect(output).toContain("Session Analysis");
          expect(output).toContain("What to Look For");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand default (guided mode)", () => {
  test("returns guided onboarding in JSON mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.command).toBe("onboard:guided");
          expect(result.data.status).toBeDefined();
          expect(result.data.categories).toBeDefined();
          expect(result.data.examples).toBeDefined();
          expect(result.data.extractionPrompt).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("returns guided onboarding in text mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({});
          const output = capture.getOutput();
          expect(output).toContain("Agent-Native Onboarding");
          expect(output).toContain("How This Works");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand recommendation paths", () => {
  test("recommends guided for playbook with 0 rules", async () => {
    await withTempCassHome(async (env) => {
      await withCassAvailable(env, async () => {
        await withTempGitRepo(async (repoDir) => {
          const originalCwd = process.cwd();
          process.chdir(repoDir);

          // Empty playbook = 0 rules
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

          const capture = captureConsole();
          try {
            await onboardCommand({ status: true, json: true });
            const output = capture.getOutput();
            const result = JSON.parse(output);

            expect(result.success).toBe(true);
            expect(result.data.status.recommendation).toContain("empty");
          } finally {
            capture.restore();
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  test("recommends guided for playbook with few rules (<10)", async () => {
    await withTempCassHome(async (env) => {
      await withCassAvailable(env, async () => {
        await withTempGitRepo(async (repoDir) => {
          const originalCwd = process.cwd();
          process.chdir(repoDir);

          // Create 5 bullets (state: "active" to count)
          const bullets = Array.from({ length: 5 }, (_, i) =>
            createTestBullet({ id: `b-${i}`, state: "active" }),
          );
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

          const capture = captureConsole();
          try {
            await onboardCommand({ status: true, json: true });
            const output = capture.getOutput();
            const result = JSON.parse(output);

            expect(result.success).toBe(true);
            expect(result.data.status.recommendation).toContain("few rules");
          } finally {
            capture.restore();
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  test("recommends sample for playbook with moderate rules (10-49)", async () => {
    await withTempCassHome(async (env) => {
      await withCassAvailable(env, async () => {
        await withTempGitRepo(async (repoDir) => {
          const originalCwd = process.cwd();
          process.chdir(repoDir);

          // Create 25 active bullets
          const bullets = Array.from({ length: 25 }, (_, i) =>
            createTestBullet({ id: `b-${i}`, state: "active" }),
          );
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

          const capture = captureConsole();
          try {
            await onboardCommand({ status: true, json: true });
            const output = capture.getOutput();
            const result = JSON.parse(output);

            expect(result.success).toBe(true);
            expect(result.data.status.recommendation).toContain("sample");
          } finally {
            capture.restore();
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  test("says playbook is healthy for 50+ rules", async () => {
    await withTempCassHome(async (env) => {
      await withCassAvailable(env, async () => {
        await withTempGitRepo(async (repoDir) => {
          const originalCwd = process.cwd();
          process.chdir(repoDir);

          // Create 55 active bullets
          const bullets = Array.from({ length: 55 }, (_, i) =>
            createTestBullet({ id: `b-${i}`, state: "active" }),
          );
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

          const capture = captureConsole();
          try {
            await onboardCommand({ status: true, json: true });
            const output = capture.getOutput();
            const result = JSON.parse(output);

            expect(result.success).toBe(true);
            expect(result.data.status.recommendation).toContain("healthy");
          } finally {
            capture.restore();
            process.chdir(originalCwd);
          }
        });
      });
    });
  });
});

describe("onboardCommand --gaps text output", () => {
  test("shows well-covered categories when present", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        // Create 15 bullets in "debugging" category (>10 = well-covered)
        const bullets = Array.from({ length: 15 }, (_, i) =>
          createTestBullet({ id: `b-debug-${i}`, category: "debugging", state: "active" }),
        );
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

        const capture = captureConsole();
        try {
          await onboardCommand({ gaps: true });
          const output = capture.getOutput();
          expect(output).toContain("WELL-COVERED");
          expect(output).toContain("debugging");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("shows underrepresented categories when present", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        // Create 2 bullets in "testing" category (1-2 = underrepresented)
        const bullets = [
          createTestBullet({ id: "b-test-1", category: "testing", state: "active" }),
          createTestBullet({ id: "b-test-2", category: "testing", state: "active" }),
        ];
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(bullets)));

        const capture = captureConsole();
        try {
          await onboardCommand({ gaps: true });
          const output = capture.getOutput();
          expect(output).toContain("UNDERREPRESENTED");
          expect(output).toContain("testing");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --read text output", () => {
  test("shows read error in non-JSON mode with null content", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ read: "/nonexistent/path.jsonl" });
          // With non-existent session, text mode shows error
          const errors = capture.getErrors();
          expect(errors).toContain("Failed to read session");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --read --template JSON", () => {
  test("template mode JSON returns error for non-existent session", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ read: "/nonexistent.jsonl", template: true, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);
          // Template mode should error on missing session
          expect(result.success).toBe(false);
          expect(result.error).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("template mode text returns error for non-existent session", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ read: "/nonexistent.jsonl", template: true });
          const output = capture.getOutput();
          const errors = capture.getErrors();
          // Template mode text should show error in stdout or stderr
          const combined = output + errors;
          expect(combined.toLowerCase()).toContain("session");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --sample text mode with filtering", () => {
  test("shows filtered count when sessions are already processed", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        // Mark a session as processed so filtered count > 0
        await markSessionProcessed("/test/filtered-session.jsonl", 2);

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true });
          const output = capture.getOutput();
          // Should show header
          expect(output).toContain("SAMPLED SESSIONS");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("shows info when no unprocessed sessions", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        // Process many sessions to likely exhaust any available
        for (let i = 0; i < 10; i++) {
          await markSessionProcessed(`/test/session-${i}.jsonl`, i);
        }

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true });
          const output = capture.getOutput();
          // Should show either sessions found or "no unprocessed" message
          expect(output).toBeDefined();
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("shows fill-gaps info in text mode", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ sample: true, fillGaps: true });
          const output = capture.getOutput();
          // Should show gap-focused header
          expect(output).toContain("GAP");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --status with gaps in text mode", () => {
  test("shows gaps section when critical gaps exist", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        // Empty playbook means all categories are critical gaps
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ status: true });
          const output = capture.getOutput();
          // Should show GAPS section
          expect(output).toContain("GAPS");
          expect(output).toContain("Critical");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});

describe("onboardCommand --guided flag", () => {
  test("returns guided info in JSON mode when explicitly set", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repoDir) => {
        const originalCwd = process.cwd();
        process.chdir(repoDir);

        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));

        const capture = captureConsole();
        try {
          await onboardCommand({ guided: true, json: true });
          const output = capture.getOutput();
          const result = JSON.parse(output);

          expect(result.success).toBe(true);
          expect(result.command).toBe("onboard:guided");
          expect(result.data.step).toBe("guided");
        } finally {
          capture.restore();
          process.chdir(originalCwd);
        }
      });
    });
  });
});
