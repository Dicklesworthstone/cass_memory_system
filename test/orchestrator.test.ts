/**
 * Unit tests for `src/orchestrator.ts`.
 *
 * These tests run in-process (for Bun coverage) and avoid network/LLM calls by:
 * - Setting `CASS_MEMORY_LLM=none` (fast diary generation, no LLM)
 * - Using LLMIO injection to inject deterministic deltas (no env vars needed)
 * - Setting `config.validationEnabled=false` to bypass validator/evidence calls
 * - Pointing `config.cassPath` at a non-existent binary so `cassExport` uses fallback parsing
 */
import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";

import { recordFeedback } from "../src/commands/mark.js";
import { onboardCommand } from "../src/commands/onboard.js";
import { undoCommand } from "../src/commands/undo.js";
import * as diaryModule from "../src/diary.js";
import { withLock } from "../src/lock.js";
import type { LLMIO } from "../src/llm.js";
import { orchestrateReflection, type ReflectionOptions } from "../src/orchestrator.js";
import { prepareOutcome } from "../src/outcome.js";
import { archiveRetiredPlaybook, feedbackDefinitionHash, loadPlaybook, repairPlaybookEmbeddings, reserveForgetBlock, snapshotRuleDefinition, validationMatchesRule } from "../src/playbook.js";
import { pendingOutcomeRegistryPath, ReflectionCommit, reflectionCommitPendingPath } from "../src/reflection-commit.js";
import { slugifyProjectDir, tagCmSubprocessPrompt } from "../src/subprocess-tag.js";
import { getProcessedLogPath, getRemoteProcessedLogPath, ProcessedLog } from "../src/tracking.js";
import type { Config, PlaybookBullet, PlaybookDelta, ProcessedEntry } from "../src/types.js";
import { expandPath, formatRemoteSessionReference, jaccardSimilarity, now } from "../src/utils.js";
import { createBullet, createTestConfig, createTestFeedbackEvent, createTestPlaybook } from "./helpers/factories.js";
import { type LlmShimConfig, withLlmShim } from "./helpers/llm-shim.js";
import { cleanupEnvironment, createIsolatedEnvironment, makeCassStub, type TestEnv } from "./helpers/temp.js";

test("remote reflection requires an explicit local destination and valid source", async () => {
  const reference = formatRemoteSessionReference("peer-a", "/sessions/shared.jsonl");
  await expect(orchestrateReflection(createTestConfig(), { session: reference })).rejects.toThrow("--destination-workspace");
  await expect(orchestrateReflection(createTestConfig(), { session: reference, destinationWorkspace: "/tmp" })).rejects.toThrow("not enabled");
  await expect(orchestrateReflection(createTestConfig(), { session: "/tmp/local.jsonl", destinationWorkspace: "/tmp" })).rejects.toThrow("remote session reference");
  await expect(orchestrateReflection(createTestConfig(), { session: "cass-remote://peer/%ZZ" })).rejects.toThrow("encoding");
});

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withIsolatedHome<T>(fn: (env: TestEnv) => Promise<T>): Promise<T> {
  const env = await createIsolatedEnvironment("orchestrator-test");
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalCwd = process.cwd();

  try {
    process.env.HOME = env.home;
    process.env.USERPROFILE = env.home;
    process.chdir(env.home); // ensure resolveRepoDir() returns null (avoid touching repo .cass/)
    return await fn(env);
  } finally {
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    process.chdir(originalCwd);
    await cleanupEnvironment(env);
  }
}

async function withRemoteReflection<T>(fn: (fixture: {
  env: TestEnv; config: Config; reference: string; destination: string; sourceWorkspace: string;
  repoPath: string; snapshotPath: string; callsPath: string; sourcePath: string;
  writeSnapshot: (messages: unknown[], overrides?: Record<string, unknown>) => void;
  writeTimeline: (sessions: unknown[]) => void;
}) => Promise<T>): Promise<T> {
  return withIsolatedHome(async env => {
    const destination = path.join(env.home, "destination");
    const sourceWorkspace = path.join(env.home, "remote-source");
    const sourcePath = path.join(sourceWorkspace, "session.jsonl");
    const repoPath = path.join(destination, ".cass", "playbook.yaml");
    mkdirSync(path.dirname(repoPath), { recursive: true });
    mkdirSync(path.join(destination, ".git"), { recursive: true });
    mkdirSync(path.join(sourceWorkspace, ".git"), { recursive: true });
    mkdirSync(path.join(sourceWorkspace, ".cass"), { recursive: true });
    expect(Bun.spawnSync(["git", "init", "--quiet", destination]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "init", "--quiet", sourceWorkspace]).exitCode).toBe(0);
    // Identically named local evidence and policy must never be opened.
    writeFileSync(path.join(sourceWorkspace, ".cass", "config.json"), "{broken local policy");
    writeFileSync(sourcePath, JSON.stringify({ role: "user", content: "COLLIDING_LOCAL_TRANSCRIPT" }));
    writeFileSync(repoPath, yaml.stringify(createTestPlaybook([])));
    writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
    writeFileSync(path.join(destination, ".cass", "config.json"), JSON.stringify({
      projectRuleRouting: "repo", sanitization: { extraPatterns: ["DESTINATION_PRIVATE"] },
    }));
    const config = createTestConfig({
      playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
      validationEnabled: false, maxReflectorIterations: 1, reflectSessionMaxChars: 10_000,
      remoteCass: { enabled: true, hosts: [{ host: "peer-a" }, { host: "peer-b" }] },
      sanitization: { enabled: true, extraPatterns: ["CALLER_PRIVATE"], auditLog: false, auditLevel: "info" },
    });
    writeFileSync(env.configPath, JSON.stringify(config));
    const reference = formatRemoteSessionReference("peer-a", sourcePath);
    const bin = path.join(env.home, "bin");
    mkdirSync(bin, { recursive: true });
    const snapshotPath = path.join(env.home, "remote-export.json");
    const timelinePath = path.join(env.home, "remote-timeline.json");
    const callsPath = path.join(env.home, "ssh-calls.jsonl");
    writeFileSync(timelinePath, JSON.stringify({ groups: [] }));
    writeFileSync(path.join(bin, "ssh"), `#!/usr/bin/env bun\nimport fs from "node:fs";\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");\nprocess.stdout.write(fs.readFileSync(args.at(-1).includes("'timeline'") ? ${JSON.stringify(timelinePath)} : ${JSON.stringify(snapshotPath)}, "utf8"));\n`);
    chmodSync(path.join(bin, "ssh"), 0o755);
    const writeSnapshot = (messages: unknown[], overrides: Record<string, unknown> = {}) => {
      writeFileSync(snapshotPath, JSON.stringify({ source_path: sourcePath, workspace: sourceWorkspace,
        agent: "codex", messages, ...overrides }));
    };
    const writeTimeline = (sessions: unknown[]) => writeFileSync(timelinePath, JSON.stringify({ groups: [{ sessions }] }));
    return withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}`, CASS_MEMORY_LLM: "none" },
      () => fn({ env, config, reference, destination, sourceWorkspace, repoPath, snapshotPath, callsPath, sourcePath, writeSnapshot, writeTimeline }));
  });
}

describe("remote reflection destination and recovery", () => {
  test.each(["late record", "alternate envelope"] as const)("rejects a conflicting remote source in a %s before provider calls and destination changes", async marker => {
    await withRemoteReflection(async f => {
      writeFileSync(f.repoPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-remote111", content: "Verify deployment readiness before releasing the service.", scope: "workspace" }),
      ])));
      const request = { role: "user", cwd: f.sourceWorkspace, content: "Review the deployment readiness checks for this source project." };
      const feedback = { role: "assistant", cwd: `${f.sourceWorkspace}/src`,
        content: "// [cass: helpful b-remote111] - the deployment readiness check located the release issue." };
      if (marker === "late record") {
        f.writeSnapshot([request, ...Array.from({ length: 501 }, () => ({ type: "metadata" })),
          { ...feedback, cwd: `${f.sourceWorkspace}-other` }]);
      } else f.writeSnapshot([request, feedback], { meta: { cwd: `${f.sourceWorkspace}-other` } });
      const before = [f.env.playbookPath, f.repoPath].map(file => readFileSync(file, "utf8"));
      let calls = 0;
      await withLlmShim({ reflector: () => { calls++; return { deltas: [] }; } }, async io => {
        const failed = await orchestrateReflection(f.config, { session: f.reference, destinationWorkspace: f.destination, io });
        expect(failed.sessionsProcessed).toBe(0);
        expect(failed.errors).toHaveLength(1);
        expect(failed.errors[0]).toContain("conflicting source project metadata");
        expect(calls).toBe(0);
        expect(readdirSync(f.env.diaryDir)).toEqual([]);
        expect([f.env.playbookPath, f.repoPath].map(file => readFileSync(file, "utf8"))).toEqual(before);
        const ledger = new ProcessedLog(getRemoteProcessedLogPath());
        await ledger.load();
        expect(ledger.get(f.reference)).toMatchObject({ status: "failed", failures: 1 });
        expect(ledger.get(f.reference)?.recordCount).toBeUndefined();

        f.writeSnapshot([request, feedback]);
        const recovered = await orchestrateReflection(f.config, { session: f.reference, destinationWorkspace: f.destination, io });
        expect(recovered.errors).toEqual([]);
        expect(recovered.sessionsProcessed).toBe(1);
        expect(readPlaybook(f.repoPath).bullets[0].helpfulCount).toBe(1);
        await ledger.load();
        expect(ledger.get(f.reference)?.recordCount).toBe(2);
        expect(ledger.get(f.reference)?.status).toBeUndefined();
      });
    });
  });

  test("learns into the selected repository with source provenance and both privacy policies", async () => {
    await withRemoteReflection(async ({ config, reference, destination, sourceWorkspace, repoPath, env, writeSnapshot }) => {
      const source = "Repair the deployment workflow using CALLER_PRIVATE and DESTINATION_PRIVATE while preserving the reusable verification procedure.";
      writeSnapshot([{ role: "user", content: source }, { role: "assistant", content: "Run the deployment readiness command before changing the service configuration." }]);
      const prompts: string[] = [];
      const io: LLMIO = {
        generateObject: async options => {
          prompts.push(JSON.stringify(options));
          return { object: { deltas: [{ type: "add", bullet: { content: "Run the readiness check before deploying a service.", category: "deployment",
            scope: "workspace", workspace: "/invented-project", scopeKey: null, kind: null, type: null, isNegative: null, tags: null }, reason: "Observed successful procedure" }] } } as any;
        },
      };
      process.chdir(destination);
      const result = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, io });
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(prompts.length).toBeGreaterThan(0);
      expect(prompts.join("")).not.toContain("CALLER_PRIVATE");
      expect(prompts.join("")).not.toContain("DESTINATION_PRIVATE");
      expect(prompts.join("")).not.toContain("COLLIDING_LOCAL_TRANSCRIPT");
      const learned = (await loadPlaybook(repoPath)).bullets.find(b => b.content.includes("readiness check"))!;
      expect(learned).toBeDefined();
      expect(learned.scope).toBe("workspace");
      expect(learned.sourceSessions).toContain(reference);
      expect(learned.sourceAgents).toContain("codex");
      expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(0);
      const ledger = new ProcessedLog(getRemoteProcessedLogPath());
      await ledger.load();
      const entry = ledger.get(reference)!;
      expect(entry.recordCount).toBe(2);
      expect(entry.remoteReflection).toMatchObject({
        sourceWorkspace: formatRemoteSessionReference("peer-a", sourceWorkspace), destinationWorkspace: destination,
        globalPlaybookPath: env.playbookPath, repoPlaybookPath: repoPath, projectRoot: destination, projectRuleRouting: "repo",
      });
      const diary = JSON.parse(readFileSync(path.join(env.diaryDir, `${entry.diaryId}.json`), "utf8"));
      expect(diary.workspace).toBe(formatRemoteSessionReference("peer-a", sourceWorkspace));
      expect(diary.sessionPath).toBe(reference);
      expect(learned.validationHistory).toHaveLength(1);
      expect(learned.validationHistory?.[0]).toMatchObject({
        method: "disabled", sourceSession: reference, sourceDiaryId: entry.diaryId,
        sourceWorkspace: formatRemoteSessionReference("peer-a", sourceWorkspace),
        rule: { content: learned.content, scope: "workspace", workspace: destination,
          kind: learned.kind, type: learned.type, isNegative: learned.isNegative },
        reason: "Validation disabled in config", suggestedState: "draft", evidence: [],
      });
      expect(validationMatchesRule(learned.validationHistory![0]!, learned, {
        repoRoot: destination, repoBulletIds: new Set([learned.id]),
      })).toBe(true);
      expect(learned).toMatchObject({ state: "draft", helpfulCount: 0, feedbackEvents: [] });
    });
  });

  test("resumes record windows from another cwd and counts each remote source occurrence once", async () => {
    await withRemoteReflection(async ({ config, reference, destination, repoPath, env, writeSnapshot }) => {
      const bullet = createBullet({ id: "b-remote123", content: "Verify the service before deployment.", scope: "workspace" });
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([bullet])));
      writeSnapshot([
        { role: "assistant", content: "First independent use. ".repeat(600) + " // [cass: helpful b-remote123]" },
        { role: "assistant", content: "Second independent use. ".repeat(600) + " // [cass: helpful b-remote123]" },
      ]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        const first = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, io });
        expect(first.errors).toEqual([]);
        expect(first.pendingSessions).toEqual([{ sessionPath: reference, processedRecords: 1, totalRecords: 2, pendingRecords: 1 }]);
        expect((await loadPlaybook(repoPath)).bullets[0]!.feedbackEvents).toHaveLength(1);
        const otherCwd = path.join(env.home, "other-launch-directory");
        mkdirSync(otherCwd);
        process.chdir(otherCwd);
        const second = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, io });
        expect(second.errors).toEqual([]);
        expect(second.sessionsProcessed).toBe(1);
        expect(second.pendingSessions).toBeUndefined();
        expect((await loadPlaybook(repoPath)).bullets[0]!.feedbackEvents).toHaveLength(2);
        const force = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, force: true, io });
        expect(force.errors).toEqual([]);
        expect((await loadPlaybook(repoPath)).bullets[0]!.feedbackEvents).toHaveLength(2);
      });
    });
  });

  test("freezes destination, source workspace, global owner and routing through failed retries", async () => {
    await withRemoteReflection(async ({ config, reference, destination, sourceWorkspace, env, writeSnapshot, callsPath }) => {
      const messages = [{ role: "user", content: "Continue improving the remote session learning pipeline with durable project ownership." }];
      writeSnapshot(messages);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        expect((await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, io })).errors).toEqual([]);
        const firstCalls = readFileSync(callsPath, "utf8");
        const elsewhere = path.join(env.home, "elsewhere");
        mkdirSync(elsewhere);
        const changed = await orchestrateReflection(config, { session: reference, destinationWorkspace: elsewhere, force: true, io });
        expect(changed.errors.join(" ")).toContain("destination or global playbook changed");
        expect(readFileSync(callsPath, "utf8")).toBe(firstCalls);
        const changedOwner = await orchestrateReflection({ ...config, playbookPath: path.join(env.home, "another.yaml") },
          { session: reference, destinationWorkspace: destination, force: true, io });
        expect(changedOwner.errors.join(" ")).toContain("destination or global playbook changed");
        writeSnapshot(messages, { workspace: "/different-remote-project" });
        const changedSource = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, force: true, io });
        expect(changedSource.errors.join(" ")).toContain("provenance or destination ownership changed");
        writeSnapshot(messages);
        writeFileSync(path.join(destination, ".cass", "config.json"), JSON.stringify({ projectRuleRouting: "scoped" }));
        const changedRouting = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, force: true, io });
        expect(changedRouting.errors.join(" ")).toContain("provenance or destination ownership changed");
        const ledger = new ProcessedLog(getRemoteProcessedLogPath());
        await ledger.load();
        expect(ledger.get(reference)?.recordCount).toBe(1);
        expect(ledger.get(reference)?.remoteReflection?.sourceWorkspace).toBe(formatRemoteSessionReference("peer-a", sourceWorkspace));
        expect(ledger.get(reference)?.remoteReflection?.destinationWorkspace).toBe(destination);
        expect(ledger.get(reference)?.remoteReflection?.projectRuleRouting).toBe("repo");
      });
    });
  });

  test("dry runs leave the remote ledger and playbooks untouched; malformed SSH data has no local fallback", async () => {
    await withRemoteReflection(async ({ config, reference, destination, repoPath, env, writeSnapshot, snapshotPath }) => {
      writeSnapshot([{ role: "user", content: "Evaluate the deployment procedure and retain source identity for the extracted rules." }]);
      const globalBefore = readFileSync(env.playbookPath, "utf8");
      const repoBefore = readFileSync(repoPath, "utf8");
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        const preview = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, dryRun: true, io });
        expect(preview.errors).toEqual([]);
        expect(preview.sessionsProcessed).toBe(1);
        expect(existsSync(getRemoteProcessedLogPath())).toBe(false);
        expect(readdirSync(env.diaryDir)).toHaveLength(0);
        writeFileSync(snapshotPath, "{not a complete SSH export");
        const failed = await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, io });
        expect(failed.sessionsProcessed).toBe(0);
        expect(failed.errors.join(" ")).toContain("structured evidence is required");
        expect(readFileSync(env.playbookPath, "utf8")).toBe(globalBefore);
        expect(readFileSync(repoPath, "utf8")).toBe(repoBefore);
        const ledger = new ProcessedLog(getRemoteProcessedLogPath());
        await ledger.load();
        expect(ledger.get(reference)?.recordCount).toBeUndefined();
      });
    });
  });
});

describe("automatic reflection across mapped remote hosts", () => {
  async function enableLearning(config: Config, env: TestEnv, sourceWorkspace: string, destination: string) {
    config.cassPath = await makeCassStub(env.home, { timeline: '{"groups":[]}', search: "[]" });
    config.remoteCass.hosts[0]!.learning = { enabled: true, workspaceMappings: [{ remote: sourceWorkspace, local: destination }] };
    writeFileSync(env.configPath, JSON.stringify(config));
  }

  test("history access alone never starts remote learning", async () => {
    await withRemoteReflection(async ({ config, env, callsPath, writeSnapshot, writeTimeline, sourcePath, sourceWorkspace }) => {
      config.cassPath = await makeCassStub(env.home, { timeline: '{"groups":[]}', search: "[]" });
      writeSnapshot([{ role: "user", content: "This remote session must stay unread until automatic learning is separately enabled." }]);
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 1 }]);
      const outcome = await orchestrateReflection(config, {});
      expect(outcome.errors).toEqual([]);
      expect(outcome.sessionsProcessed).toBe(0);
      expect(existsSync(callsPath)).toBe(false);
      expect(existsSync(getRemoteProcessedLogPath())).toBe(false);
    });
  });

  test("resumes an old remote backlog using its mapped destination from another cwd", async () => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, sourcePath, repoPath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      const bullet = createBullet({ id: "b-remote123", content: "Check the deployment before release.", scope: "workspace" });
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([bullet])));
      writeSnapshot([
        { role: "assistant", content: "First procedure worked. ".repeat(600) + " // [cass: helpful b-remote123]" },
        { role: "assistant", content: "Second procedure worked. ".repeat(600) + " // [cass: helpful b-remote123]" },
      ]);
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 2 }]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        const first = await orchestrateReflection(config, { workspace: destination, maxSessions: 1, io });
        expect(first.errors).toEqual([]);
        expect(first.sessionsProcessed).toBe(1);
        expect(first.pendingSessions?.[0]?.processedRecords).toBe(1);
        writeTimeline([]); // The original timeline entry has aged out.
        const otherCwd = path.join(env.home, "other-cwd");
        mkdirSync(otherCwd);
        process.chdir(otherCwd);
        const next = await orchestrateReflection(config, { maxSessions: 1, io });
        expect(next.errors).toEqual([]);
        expect(next.sessionsProcessed).toBe(1);
        expect(next.pendingSessions).toBeUndefined();
        expect((await loadPlaybook(repoPath)).bullets[0]!.feedbackEvents).toHaveLength(2);
        const ledger = new ProcessedLog(getRemoteProcessedLogPath());
        await ledger.load();
        expect(ledger.get(reference)?.recordCount).toBe(2);
        expect(ledger.get(reference)?.remoteReflection?.destinationWorkspace).toBe(destination);
      });
    });
  });

  test("shares a one-session budget between local and remote sources without starving either", async () => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, sourcePath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      const localPath = path.join(env.home, "local.jsonl");
      writeJsonlSession(localPath, [{ role: "user", content: "A local coding session also has important deployment lessons to learn alongside remote work." }]);
      config.cassPath = await makeCassStub(env.home, { timeline: JSON.stringify({ groups: [{ sessions: [{ path: localPath, agent: "codex", message_count: 1 }] }] }), search: "[]" }, "cass-local");
      writeFileSync(env.configPath, JSON.stringify(config));
      writeSnapshot([
        { role: "user", content: "Remote first source part. ".repeat(600) },
        { role: "assistant", content: "Remote second source part. ".repeat(600) },
      ]);
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 2 }]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        const first = await orchestrateReflection(config, { maxSessions: 1, io });
        expect(first.errors).toEqual([]);
        expect(first.sessionsProcessed).toBe(1);
        expect(first.pendingSessions?.[0]?.sessionPath).toBe(reference);
        const second = await orchestrateReflection(config, { maxSessions: 1, io });
        expect(second.errors).toEqual([]);
        expect(second.sessionsProcessed).toBe(1);
        const localLog = new ProcessedLog(getProcessedLogPath());
        await localLog.load();
        expect(localLog.has(localPath)).toBe(true);
        const remoteLog = new ProcessedLog(getRemoteProcessedLogPath());
        await remoteLog.load();
        expect(remoteLog.get(reference)?.recordCount).toBe(1);
        expect((await orchestrateReflection(config, { maxSessions: 1, io })).sessionsProcessed).toBe(1);
        expect((await orchestrateReflection(config, { maxSessions: 1, io })).sessionsProcessed).toBe(0);
      });
    });
  });

  test("continues remote work when local cass fails and reports the failed source", async () => {
    await withRemoteReflection(async ({ config, env, destination, sourceWorkspace, sourcePath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      config.cassPath = "/__missing__/cass";
      writeSnapshot([{ role: "user", content: "Learn the remote recovery procedure even if the local archive is temporarily unavailable." }]);
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 1 }]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        const result = await orchestrateReflection(config, { io });
        expect(result.sessionsProcessed).toBe(1);
        expect(result.errors.some(error => error.includes("Session discovery failed"))).toBe(true);
        expect(result.errors.some(error => error.includes("Failed to process cass-remote"))).toBe(false);
      });
    });
  });

  test("automatic discovery establishes counters after explicit reflection and learns appended records", async () => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, sourcePath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      const records = [{ role: "user", content: "This session was first selected explicitly before any timeline growth counters were available." }];
      writeSnapshot(records);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        expect((await orchestrateReflection(config, { session: reference, destinationWorkspace: destination, io })).sessionsProcessed).toBe(1);
        const initial = new ProcessedLog(getRemoteProcessedLogPath());
        await initial.load();
        expect(initial.get(reference)?.messageCount).toBeUndefined();
        records.push({ role: "assistant", content: "A later turn contains a new deployment safeguard that automatic reflection must not silently lose." });
        writeSnapshot(records);
        writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 2 }]);
        const result = await orchestrateReflection(config, { io });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(1);
        const after = new ProcessedLog(getRemoteProcessedLogPath());
        await after.load();
        expect(after.get(reference)?.recordCount).toBe(2);
        expect(after.get(reference)?.messageCount).toBe(2);
        expect((await orchestrateReflection(config, { io })).sessionsProcessed).toBe(0);
      });
    });
  });

  test("metadata-poor remote timelines use complete record probes to find appended work", async () => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, sourcePath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      const records = [{ role: "user", content: "The older remote timeline omits message counts, but complete source records remain available." }];
      writeSnapshot(records);
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex" }]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        expect((await orchestrateReflection(config, { io })).sessionsProcessed).toBe(1);
        expect((await orchestrateReflection(config, { io })).sessionsProcessed).toBe(0);
        records.push({ role: "assistant", content: "An appended source record must be learned despite the absence of indexed growth counters." });
        writeSnapshot(records);
        const appended = await orchestrateReflection(config, { io });
        expect(appended.errors).toEqual([]);
        expect(appended.sessionsProcessed).toBe(1);
        const ledger = new ProcessedLog(getRemoteProcessedLogPath());
        await ledger.load();
        expect(ledger.get(reference)?.recordCount).toBe(2);
        expect(ledger.get(reference)?.messageCount).toBeUndefined();
      });
    });
  });

  test("identical paths on two hosts contribute independent evidence to the mapped project", async () => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, sourcePath, repoPath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      config.remoteCass.hosts[1]!.learning = { enabled: true, workspaceMappings: [{ remote: sourceWorkspace, local: destination }] };
      writeFileSync(env.configPath, JSON.stringify(config));
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([createBullet({ id: "b-remote123", scope: "workspace", content: "Validate deployments before releasing the service." })])));
      writeSnapshot([{ role: "assistant", content: "The deployment verification prevented a bad release. // [cass: helpful b-remote123]" }]);
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 1 }]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        const result = await orchestrateReflection(config, { maxSessions: 2, io });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(2);
        const feedback = (await loadPlaybook(repoPath)).bullets[0]!.feedbackEvents;
        expect(feedback).toHaveLength(2);
        expect(feedback.map(event => event.sessionPath).sort()).toEqual([reference, formatRemoteSessionReference("peer-b", sourcePath)].sort());
        expect(new Set(feedback.flatMap(event => event.transcriptEvidenceKeys ?? [])).size).toBe(2);
        expect((await orchestrateReflection(config, { io })).sessionsProcessed).toBe(0);
      });
    });
  });

  test("recovers a frozen remote commit before any automatic SSH discovery or provider request", async () => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, callsPath, writeSnapshot }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      writeSnapshot([{ role: "user", content: "A previously prepared remote learning commit must finish even when its archive becomes unavailable." }]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        const fault = spyOn(ProcessedLog.prototype, "appendCommittedBatch").mockImplementation(async () => {
          throw new Error("injected remote ledger interruption");
        });
        try {
          await expect(orchestrateReflection(config, { session: reference, destinationWorkspace: destination, io }))
            .rejects.toThrow("injected remote ledger interruption");
        } finally { fault.mockRestore(); }
        expect(existsSync(reflectionCommitPendingPath(env.playbookPath))).toBe(true);
        const callsBefore = readFileSync(callsPath, "utf8");
        const never: LLMIO = { generateObject: async () => { throw new Error("Unexpected provider request during recovery"); } };
        const recovered = await orchestrateReflection(config, { io: never });
        expect(recovered.errors).toEqual([]);
        expect(recovered.sessionsProcessed).toBe(0);
        expect(recovered.recoveredCommits).toHaveLength(1);
        expect(readFileSync(callsPath, "utf8")).toBe(callsBefore);
        const ledger = new ProcessedLog(getRemoteProcessedLogPath());
        await ledger.load();
        expect(ledger.get(reference)?.recordCount).toBe(1);
      });
    });
  });

  test.each(["workspace", "agent", "mapping"])("rechecks verified %s before provider delivery or progress", async mismatch => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, sourcePath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      const actualWorkspace = mismatch === "workspace" ? `${sourceWorkspace}/other` : mismatch === "mapping" ? "/unmapped-source" : sourceWorkspace;
      writeSnapshot([{ role: "user", content: "Untrusted discovery hints must not establish the final learning destination or attribution." }],
        { workspace: actualWorkspace, ...(mismatch === "agent" ? { agent: "claude" } : {}) });
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 1 }]);
      let calls = 0;
      const io: LLMIO = { generateObject: async () => { calls++; return { object: { deltas: [] } } as any; } };
      const result = await orchestrateReflection(config, { io });
      expect(result.sessionsProcessed).toBe(0);
      expect(result.errors.join(" ")).toContain(mismatch === "mapping" ? "no longer maps" : "disagrees with discovery provenance");
      expect(calls).toBe(0);
      const ledger = new ProcessedLog(getRemoteProcessedLogPath());
      await ledger.load();
      expect(ledger.get(reference)?.recordCount).toBeUndefined();
    });
  });

  test("disabled consent and remapped pending work preserve the original cursor and destination", async () => {
    await withRemoteReflection(async ({ config, env, reference, destination, sourceWorkspace, sourcePath, callsPath, writeSnapshot, writeTimeline }) => {
      await enableLearning(config, env, sourceWorkspace, destination);
      writeSnapshot([{ role: "user", content: "First remote part. ".repeat(800) }, { role: "assistant", content: "Pending remote part. ".repeat(800) }]);
      writeTimeline([{ path: sourcePath, workspace: sourceWorkspace, agent: "codex", message_count: 2 }]);
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        expect((await orchestrateReflection(config, { maxSessions: 1, io })).sessionsProcessed).toBe(1);
        const before = readFileSync(getRemoteProcessedLogPath(), "utf8");
        const callsBefore = readFileSync(callsPath, "utf8");
        config.remoteCass.hosts[0]!.learning!.enabled = false;
        expect((await orchestrateReflection(config, { io })).sessionsProcessed).toBe(0);
        expect(readFileSync(callsPath, "utf8")).toBe(callsBefore);
        config.remoteCass.hosts[0]!.learning!.enabled = true;
        config.remoteCass.hosts[0]!.learning!.workspaceMappings[0]!.local = env.home;
        const remapped = await orchestrateReflection(config, { io });
        expect(remapped.sessionsProcessed).toBe(0);
        expect(remapped.errors.join(" ")).toContain("frozen destination");
        expect(readFileSync(getRemoteProcessedLogPath(), "utf8")).toBe(before);
        expect(remapped.pendingSessions?.some(session => session.sessionPath === reference && session.processedRecords === 1)).toBe(true);
      });
    });
  });
});

function writeJsonlSession(
  sessionPath: string,
  lines: Array<{ role: string; content: string; cwd?: string }>,
): void {
  mkdirSync(path.dirname(sessionPath), { recursive: true });
  const body = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  writeFileSync(sessionPath, body, "utf-8");
}

function readPlaybook(playbookPath: string): any {
  return yaml.parse(readFileSync(playbookPath, "utf-8"));
}

describe("deferred reflection without an LLM", () => {
  test.each(["", "Hi"])("does not defer deliberately ignored source %j", async content => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const session = path.join(env.home, "sessions", "ignored.jsonl");
      writeJsonlSession(session, content ? [{ role: "assistant", cwd: env.home, content }] : []);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: content ? "/__missing__/cass" : await makeCassStub(env.home, { export: "[]" }),
        validationEnabled: false, semanticSearchEnabled: false });
      await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
        const ignored = await orchestrateReflection(config, { session });
        expect(ignored.errors).toEqual([]);
        expect(ignored.deferredSessions).toBeUndefined();
        const ledger = new ProcessedLog(getProcessedLogPath());
        await ledger.load();
        expect(ledger.get(session)?.deferredReflection).toBeUndefined();
        await withLlmShim({ reflector: () => { throw new Error("Ignored source needs no extraction"); } }, async io => {
          const resumed = await orchestrateReflection(config, { session, io });
          expect(resumed.errors).toEqual([]);
          expect(resumed.sessionsProcessed).toBe(0);
          expect(resumed.deferredSessions).toBeUndefined();
        });
      });
    });
  });

  test("learns previously unreflected source after enabling a model without replaying its feedback", async () => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-defer111", content: "Verify a migration against representative fixture rows.", helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-auto111", content: "Run the schema checker before declaring a migration complete.", helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const session = path.join(env.home, "sessions", "deferred.jsonl");
      writeJsonlSession(session, [
        { role: "user", cwd: env.home, content: "Migrate the archived invoices and verify all of the resulting schema artifacts." },
        { role: "assistant", cwd: env.home, content: "// [cass: helpful b-defer111] - The fixtures caught the missing invoice field. Following b-auto111, I ran the schema checker. All tests passed and the migration works correctly now." },
      ]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1 });
      const learned = "Regenerate invoice schema artifacts after changing migration fixtures.";
      await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
        const disabled = await orchestrateReflection(config, { session });
        const before = readPlaybook(env.playbookPath).bullets as PlaybookBullet[];
        expect(before.find(rule => rule.id === "b-defer111")!.helpfulCount).toBe(1);
        expect(before.find(rule => rule.id === "b-auto111")!.helpfulCount).toBe(1);
        const feedback = before.map(rule => rule.feedbackEvents);
        let prompts = 0;
        await withLlmShim({ reflector: prompt => {
          prompts++;
          expect(prompt).toContain("missing invoice field");
          return { deltas: [
            { type: "add", bullet: { content: learned, category: "database" } },
            { type: "harmful", bulletId: "b-defer111", reason: "contradicted_requirements", evidence: ["The fixtures caught the missing invoice field."] },
            { type: "helpful", bulletId: "b-auto111", evidence: ["Following b-auto111, I ran the schema checker."] },
          ] };
        } }, async io => {
          const resumed = await orchestrateReflection(config, { session, io });
          expect(resumed.errors).toEqual([]);
          expect(resumed.sessionsProcessed).toBe(1);
          expect(prompts).toBe(1);
        });
        const after = readPlaybook(env.playbookPath).bullets as PlaybookBullet[];
        expect(after.some(rule => rule.content === learned)).toBe(true);
        expect(after.filter(rule => ["b-defer111", "b-auto111"].includes(rule.id)).map(rule => rule.feedbackEvents)).toEqual(feedback);
        expect(disabled.sessionsProcessed).toBe(0);
        const ledger = new ProcessedLog(getProcessedLogPath());
        await ledger.load();
        expect(ledger.get(session)?.recordCount).toBe(2);
        expect(ledger.get(session)?.deferredReflection).toBeUndefined();
      });
    });
  });

  test("extracts a short deferred feedback source without mistaking its consumed grading text for noise", async () => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-ttl555", content: "Honor the configured cache expiry when serving cached responses.", helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const session = path.join(env.home, "sessions", "short-deferred.jsonl");
      writeJsonlSession(session, [{ role: "assistant", cwd: env.home, content: "// [cass: helpful b-ttl555] - TTL" }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1 });
      await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
        const initial = await orchestrateReflection(config, { session });
        expect(initial.errors).toEqual([]);
        expect(initial.deferredSessions).toHaveLength(1);
        let calls = 0;
        await withLlmShim({ reflector: () => { calls++; return { deltas: [] }; } }, async io => {
          const resumed = await orchestrateReflection(config, { session, io });
          expect(resumed.errors).toEqual([]);
          expect(resumed.sessionsProcessed).toBe(1);
          expect(resumed.deferredSessions).toBeUndefined();
          expect(calls).toBe(1);
        });
        const saved = (readPlaybook(env.playbookPath).bullets as PlaybookBullet[])[0]!;
        expect(saved.feedbackEvents).toHaveLength(1);
        expect(saved.helpfulCount).toBe(1);
      });
    });
  });

  test("keeps growing feedback-only windows distinct from bounded extraction catch-up", async () => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-defer222", content: "Check every restored archive against its manifest.", helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const session = path.join(env.home, "sessions", "growing-deferred.jsonl");
      const turn = (index: number) => ({ role: "assistant", cwd: env.home,
        content: `// [cass: helpful b-defer222] - Archive ${index} passed its manifest checks. ${"Preserve the archive index and verify every checksum. ".repeat(4)}` });
      writeJsonlSession(session, [turn(1), turn(2), turn(3)]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        maxReflectorIterations: 1, reflectSessionMaxChars: 150 });
      const entry = async () => { const ledger = new ProcessedLog(getProcessedLogPath()); await ledger.load(); return ledger.get(session)!; };
      const feedback = () => (readPlaybook(env.playbookPath).bullets as PlaybookBullet[])[0]!.feedbackEvents;
      await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
        for (let index = 1; index <= 3; index++) {
          const result = await orchestrateReflection(config, { session });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(0);
          expect(await entry()).toMatchObject({ recordCount: 0, totalRecordCount: 3,
            deferredReflection: { feedbackRecordCount: index } });
          expect(feedback()).toHaveLength(index);
        }
        const saved = readFileSync(env.playbookPath, "utf8");
        expect((await orchestrateReflection(config, { session })).errors).toEqual([]);
        expect(readFileSync(env.playbookPath, "utf8")).toBe(saved);
        appendJsonl(session, [turn(4)]);
        expect((await orchestrateReflection(config, { session })).errors).toEqual([]);
        expect(feedback()).toHaveLength(4);
        let calls = 0;
        await withLlmShim({ reflector: () => {
          calls++;
          return { deltas: [{ type: "harmful", bulletId: "b-defer222", reason: "contradicted_requirements", evidence: [turn(calls).content] }] };
        } }, async io => {
          for (let index = 1; index <= 4; index++) {
            const result = await orchestrateReflection(config, { session, io });
            expect(result.errors).toEqual([]);
            expect(result.sessionsProcessed).toBe(1);
            expect((await entry()).recordCount).toBe(index);
            expect(feedback()).toHaveLength(4);
          }
          expect((await entry()).deferredReflection).toBeUndefined();
          expect(calls).toBe(4);
          appendJsonl(session, [turn(5)]);
          expect((await orchestrateReflection(config, { session, io })).errors).toEqual([]);
          expect(feedback()).toHaveLength(5);
          expect(feedback().every(event => event.type === "helpful")).toBe(true);
        });
      });
    });
  });

  test.each(["global", "workspace"] as const)("withholds %s duplicate reinforcement from deferred evidence while grading a newly appended tail", async scope => {
    await withIsolatedHome(async env => {
      const oldInstruction = "Retry import transactions only after verifying their commit state.";
      const project = path.join(env.home, "project");
      const repoPath = path.join(project, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(repoPath), { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", project]).exitCode).toBe(0);
      const target = scope === "workspace" ? repoPath : env.playbookPath;
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      writeFileSync(target, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-prior444", content: oldInstruction, category: "database", scope, helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-tail444", content: "Validate archive manifest IDs before starting an import.", scope, helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-verify444", content: "Check archive signatures before extracting files.", scope, helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-mixed444", content: "Verify signatures and commit state before retrying imports.", scope, helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const session = path.join(env.home, "sessions", "deferred-with-tail.jsonl");
      writeJsonlSession(session, [{ role: "assistant", cwd: project,
        content: "// [cass: harmful b-prior444] - The transaction retry duplicated an import because this instruction missed the actual commit state." }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        maxReflectorIterations: 1, projectRuleRouting: "repo" });
      writeFileSync(env.configPath, JSON.stringify(config));
      await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
        expect((await orchestrateReflection(config, { session })).errors).toEqual([]);
        const before = (readPlaybook(target).bullets as PlaybookBullet[])[0]!;
        expect(before.harmfulCount).toBe(1);
        const fresh = "Signature verification caught a corrupted archive before extraction.";
        appendJsonl(session, [
          { role: "assistant", cwd: project,
            content: "// [cass: helpful b-tail444] - The manifest ID check caught the duplicate archive before the new import was committed." },
          { role: "assistant", cwd: project, content: fresh },
        ]);
        await withLlmShim({ reflector: { deltas: [
          { type: "add", bullet: { content: oldInstruction, category: "database", scope }, evidence: ["The transaction retry duplicated an import because this instruction missed the actual commit state."] },
          { type: "helpful", bulletId: "b-prior444", evidence: ["The transaction retry duplicated an import because this instruction missed the actual commit state."] },
          { type: "harmful", bulletId: "b-tail444", reason: "contradicted_requirements", evidence: ["The manifest ID check caught the duplicate archive before the new import was committed."] },
          { type: "helpful", bulletId: "b-verify444", evidence: [fresh] },
          { type: "helpful", bulletId: "b-mixed444", evidence: [fresh, "The transaction retry duplicated an import because this instruction missed the actual commit state."] },
        ] } }, async io => {
          const caughtUp = await orchestrateReflection(config, { session, io });
          expect(caughtUp.errors).toEqual([]);
          expect(caughtUp.sessionsProcessed).toBe(1);
          expect(caughtUp.deferredSessions).toBeUndefined();
        });
        const after = readPlaybook(target).bullets as PlaybookBullet[];
        expect(after.find(rule => rule.id === "b-prior444")!.feedbackEvents).toEqual(before.feedbackEvents);
        expect(after.find(rule => rule.id === "b-prior444")!.helpfulCount).toBe(0);
        expect(after.find(rule => rule.id === "b-tail444")!).toMatchObject({ helpfulCount: 1, harmfulCount: 0 });
        const verified = after.find(rule => rule.id === "b-verify444")!;
        expect(verified).toMatchObject({ helpfulCount: 1, harmfulCount: 0 });
        expect(verified.feedbackEvents[0]!.transcriptEvidenceKeys).toHaveLength(1);
        expect(after.find(rule => rule.id === "b-mixed444")!.feedbackEvents).toEqual([]);
      });
    });
  });

  test("resumes deferred source after onboarding completion when extraction becomes available outside the timeline", async () => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const session = path.join(env.home, "sessions", "old-deferred.jsonl");
      writeJsonlSession(session, [{ role: "assistant", cwd: env.home,
        content: "A deployment succeeded after validating the manifest before unpacking the release artifacts." }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        maxReflectorIterations: 1, sessionIncludeAll: true });
      await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
        expect((await orchestrateReflection(config, { session })).errors).toEqual([]);
        const logPath = getProcessedLogPath();
        const beforeCompletion = readFileSync(logPath, "utf8");
        const output = spyOn(console, "log").mockImplementation(() => {});
        try {
          await onboardCommand({ markDone: session, json: true });
        } finally {
          output.mockRestore();
        }
        expect(readFileSync(logPath, "utf8")).toBe(beforeCompletion);
        config.cassPath = await makeCassStub(env.home, { timeline: '{"groups":[]}', search: "[]" });
        const idle = await orchestrateReflection(config, { days: 1 });
        expect(idle.errors).toEqual([]);
        expect(idle.sessionsProcessed).toBe(0);
        let calls = 0;
        await withLlmShim({ reflector: () => { calls++; return { deltas: [{ type: "add", bullet: {
          content: "Validate release manifests before unpacking deployment artifacts.", category: "deployment",
        } }] }; } }, async io => {
          const resumed = await orchestrateReflection(config, { days: 1, io });
          expect(resumed.errors).toEqual([]);
          expect(resumed.sessionsProcessed).toBe(1);
          expect(calls).toBe(1);
        });
      });
    });
  });

  test.each(["jsonl", "md"])("retains %s deferred work through provider failure and rejects rewritten feedback evidence", async extension => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-defer333", content: "Verify transaction boundaries before importing archive data.", helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const session = path.join(env.home, "sessions", `deferred-retry.${extension}`);
      const content = "// [cass: helpful b-defer333] - The transaction check caught a partial archive import before committing it.";
      const write = (text: string) => {
        if (extension === "jsonl") writeJsonlSession(session, [{ role: "assistant", cwd: env.home, content: text },
          { role: "assistant", cwd: env.home, content: "The archive import is complete and all of the checks passed." }]);
        else { mkdirSync(path.dirname(session), { recursive: true }); writeFileSync(session, text); }
      };
      write(content);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1 });
      const entry = async () => { const ledger = new ProcessedLog(getProcessedLogPath()); await ledger.load(); return ledger.get(session)!; };
      await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
        expect((await orchestrateReflection(config, { session })).errors).toEqual([]);
        const marker = (await entry()).deferredReflection;
        expect(marker).toBeDefined();
        await withLlmShim({ errors: { reflector: new Error("invalid_api_key: provider unavailable") } }, async io => {
          const failed = await orchestrateReflection(config, { session, io });
          expect(failed.sessionsProcessed).toBe(0);
          expect(failed.errors).toHaveLength(1);
        });
        expect(await entry()).toMatchObject({ status: "failed", deferredReflection: marker });
        // Keep the final record unchanged: the full consumed feedback prefix,
        // not only its final record, must protect attribution during catch-up.
        write(content.replace("caught", "missed"));
        let calls = 0;
        await withLlmShim({ reflector: () => { calls++; return { deltas: [{ type: "harmful", bulletId: "b-defer333", reason: "contradicted_requirements", evidence: [content.replace("caught", "missed")] }] }; } }, async io => {
          const rewritten = await orchestrateReflection(config, { session, io });
          expect(rewritten.errors.join(" ")).toContain("Deferred transcript");
          expect(calls).toBe(0);
          const forced = await orchestrateReflection(config, { session, force: true, io });
          expect(forced.errors).toEqual([]);
          expect(forced.sessionsProcessed).toBe(1);
          expect(calls).toBe(1);
        });
        expect((await entry()).deferredReflection).toBeUndefined();
        const saved = (readPlaybook(env.playbookPath).bullets as PlaybookBullet[])[0]!;
        expect(saved.helpfulCount).toBe(1);
        expect(saved.harmfulCount).toBe(0);
      });
    });
  });
});

describe("orchestrator draft activation", () => {
  test.each(["global", "repository"] as const)("activates an existing %s draft after independent corroboration", async (layer) => {
    await withIsolatedHome(async (env) => {
      const workspace = path.join(env.home, "project");
      mkdirSync(workspace, { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", workspace]).exitCode).toBe(0);
      process.chdir(workspace);
      const scope = layer === "repository" ? "workspace" : "global";
      const draft = createBullet({ content: "Verify transaction boundaries before retrying database writes.",
        state: "draft", scope, sourceSessions: ["/sessions/original-draft.jsonl"] });
      const target = layer === "repository" ? path.join(workspace, ".cass", "playbook.yaml") : env.playbookPath;
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, yaml.stringify(createTestPlaybook([draft])));
      const sessionPath = path.join(env.home, "sessions", "corroborated-draft.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Review the successful migration and extract its reusable procedure.", cwd: workspace },
        { role: "assistant", content: "We verified transaction boundaries before retrying database writes. The migration completed successfully.", cwd: workspace },
      ]);
      const hits = Array.from({ length: 5 }, (_, index) => ({
        source_path: path.join(env.home, "archive", `corroboration-${index}.jsonl`), workspace,
        source_id: "local", conversation_id: index + 1, line_number: 1, agent: "codex",
        snippet: `Independent migration ${index} completed successfully. We verified transaction boundaries before retrying database writes.`,
      }));
      for (const hit of hits) writeJsonlSession(hit.source_path, [{ role: "assistant", content: hit.snippet, cwd: workspace }]);
      const cassPath = await makeCassStub(env.home, { search: JSON.stringify(hits) });
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath,
        validationEnabled: true, semanticSearchEnabled: false, maxReflectorIterations: 1,
        projectRuleRouting: layer === "repository" ? "repo" : "off" });
      writeFileSync(env.configPath, JSON.stringify(config));
      await withEnv({ CASS_MEMORY_LLM: "none", CM_FORCE_CASS_SEARCH: "1" }, async () => {
        await withLlmShim({ reflector: { deltas: [{ type: "add", sourceSession: sessionPath,
          reason: "Observed the same successful procedure",
          evidence: ["We verified transaction boundaries before retrying database writes. The migration completed successfully."],
          bullet: { content: draft.content, category: draft.category, scope } }] } }, async (io) => {
          const validatingIO: LLMIO = { ...io, generateObject: async <T>(request: any) => {
            if (!request.prompt.includes("<proposed_rule>")) return io.generateObject<T>(request);
            for (const hit of hits) expect(request.prompt).toContain(hit.snippet);
            return { object: { verdict: "ACCEPT", confidence: 0.95,
              reason: "Five independent successful migrations support the exact procedure.",
              evidence: { supporting: hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`), contradicting: [] },
              suggestedRefinement: null } as T };
          } };
          const first = await orchestrateReflection(config, { session: sessionPath, io: validatingIO });
          expect(first.errors).toEqual([]);
          expect(first.sessionsProcessed).toBe(1);
          const rules = readPlaybook(target).bullets as PlaybookBullet[];
          expect(rules).toHaveLength(1);
          expect(rules[0]).toMatchObject({ id: draft.id, content: draft.content, state: "active", helpfulCount: 1 });
          expect(rules[0].validationHistory?.at(-1)?.evidence).toHaveLength(5);
          expect(rules[0].lastValidatedAt).toBe(rules[0].validationHistory?.at(-1)?.validatedAt);
          const retry = await orchestrateReflection(config, { session: sessionPath, force: true, io: validatingIO });
          expect(retry.errors).toEqual([]);
          const retried = readPlaybook(target).bullets as PlaybookBullet[];
          expect(retried).toHaveLength(1);
          expect(retried[0]).toMatchObject({ id: draft.id, state: "active", helpfulCount: 1 });
        });
      });
    });
  });
});

async function withMergeReflection(
  globalRules: PlaybookBullet[],
  repoRules: PlaybookBullet[] | undefined,
  deltas: PlaybookDelta[],
  check: (result: {
    global: PlaybookBullet[];
    repo: PlaybookBullet[];
    repoRoot: string;
    sourceSession: string;
    sourceAgent: string;
    validatedContents: string[];
    outcome: Awaited<ReturnType<typeof orchestrateReflection>>;
  }) => void,
): Promise<void> {
  await withIsolatedHome(async (env) => {
    const repoRoot = path.join(env.home, "project");
    const repoPath = path.join(repoRoot, ".cass", "playbook.yaml");
    // A stable token lets fixtures refer to the actual isolated repository.
    const bindWorkspace = (bullet: PlaybookBullet) => ({
      ...bullet,
      ...(bullet.workspace === "$project" ? { workspace: repoRoot } : {}),
    });
    writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(globalRules.map(bindWorkspace))));
    if (repoRules) {
      mkdirSync(path.dirname(repoPath), { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", repoRoot]).exitCode).toBe(0);
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook(repoRules.map(bindWorkspace))));
      process.chdir(repoRoot);
    }
    const sourceAgent = "cursor";
    const sessionPath = path.join(env.home, ".cursor", "sessions", "merge.jsonl");
    const workspace = repoRules ? repoRoot : globalRules.map(bindWorkspace).find(b => b.scope === "workspace" && b.workspace)?.workspace;
    writeJsonlSession(sessionPath, [
      { role: "user", content: "Consolidate the relevant rules while preserving their applicability and useful instructions.", cwd: workspace },
      { role: "assistant", content: "The existing project and language rules must remain available in their original contexts.", cwd: workspace },
    ]);
    const proposals = deltas.filter((delta): delta is Extract<PlaybookDelta, { type: "merge" }> => delta.type === "merge");
    const hits = Array.from({ length: 5 }, (_, index) => ({
      source_path: path.join(env.home, "archive", `independent-merge-${index}.jsonl`),
      workspace,
      source_id: "local", conversation_id: index + 1, line_number: 1, agent: "codex",
      snippet: `Independent run ${index} successfully applied ${proposals.map(delta => delta.mergedContent).join(" ")} while preserving the original safeguards: ${[...globalRules, ...(repoRules ?? [])].map(rule => rule.content).join(" ")}`,
    }));
    for (const hit of hits) writeJsonlSession(hit.source_path, [{ role: "assistant", content: hit.snippet, cwd: workspace }]);
    const cassPath = await makeCassStub(env.home, { search: JSON.stringify(hits) });
    const config = createTestConfig({
      playbookPath: env.playbookPath,
      diaryDir: env.diaryDir,
      cassPath,
      validationEnabled: true,
      maxReflectorIterations: 1,
    });
    // These are user-level policies; a session outside the launch cwd reloads
    // them before applying any project-specific overrides.
    writeFileSync(env.configPath, JSON.stringify(config));
    const definitions = new Map([...globalRules.map(bindWorkspace), ...(repoRules ?? []).map(rule => {
      const bound = bindWorkspace(rule);
      return bound.scope === "workspace" && !bound.workspace ? { ...bound, workspace: repoRoot } : bound;
    })].map(rule => [rule.id, rule]));
    const validatedContents: string[] = [];
    await withEnv({ CASS_MEMORY_LLM: "none", CM_FORCE_CASS_SEARCH: "1" }, async () => {
      await withLlmShim({ reflector: { deltas } }, async (io) => {
        const validatingIO: LLMIO = { ...io, generateObject: async <T>(request: any) => {
          if (!request.prompt.includes("<proposed_rule>")) {
            const response = await io.generateObject<{ deltas: PlaybookDelta[] }>(request);
            // The generic shim omits successor IDs. Preserve the actual model
            // proposal here so the retirement guard receives that claim too.
            for (const delta of response.object.deltas) {
              if (delta.type !== "deprecate") continue;
              const proposed = deltas.find((value): value is Extract<PlaybookDelta, { type: "deprecate" }> =>
                value.type === "deprecate" && value.bulletId === delta.bulletId);
              if (proposed?.replacedBy !== undefined) delta.replacedBy = proposed.replacedBy;
            }
            return { ...response, object: response.object as T };
          }
          const content = request.prompt.match(/<proposed_rule>\s*([\s\S]*?)\s*<\/proposed_rule>/)?.[1];
          const proposal = proposals.find(delta => delta.mergedContent === content);
          expect(proposal).toBeDefined();
          if (!proposal) throw new Error("Validator received an unexpected merge proposal");
          const frozen = proposal.bulletIds.map(id => {
            const original = definitions.get(id);
            expect(original).toBeDefined();
            if (!original) throw new Error("A missing source cannot be approved for replacement");
            return { id, rule: snapshotRuleDefinition(original) };
          });
          const supplied = request.prompt.match(/<source_rules_to_replace>\s*([\s\S]*?)\s*<\/source_rules_to_replace>/)?.[1];
          expect(JSON.parse(supplied ?? "null")).toEqual(frozen);
          expect(request.prompt).toContain("does not justify discarding those instructions");
          for (const hit of hits) expect(request.prompt).toContain(hit.snippet);
          validatedContents.push(proposal.mergedContent);
          return { object: {
            verdict: "ACCEPT", confidence: 0.95,
            reason: "Five independent archive cases support the successor and preservation of the source safeguards.",
            evidence: { supporting: hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`), contradicting: [] },
            suggestedRefinement: null,
          } as T };
        } };
        const outcome = await orchestrateReflection(config, { session: sessionPath, io: validatingIO });
        expect(outcome.errors).toEqual([]);
        expect(outcome.sessionsProcessed).toBe(1);
        check({
          global: readPlaybook(env.playbookPath).bullets,
          repo: repoRules ? readPlaybook(repoPath).bullets : [],
          repoRoot, sourceSession: sessionPath, sourceAgent, validatedContents,
          outcome,
        });
      });
    });
  });
}

describe("orchestrator merge applicability and retention", () => {
  test("validated merge retirement preserves source evidence and rejects unrelated model retirement", async () => {
    const sources = [
      createBullet({ content: "Run the database migration check.", state: "active", helpfulCount: 1,
        feedbackEvents: [createTestFeedbackEvent("helpful", { sessionPath: "/sessions/earned-merge-help.jsonl" })] }),
      createBullet({ content: "Check schema migration compatibility.", state: "active", pinned: true }),
    ];
    const unrelated = createBullet({ content: "Verify deployment permissions before release.", state: "active", pinned: true });
    const content = "Validate database migrations against the project schema.";
    await withMergeReflection([...sources, unrelated], undefined, [
      { type: "deprecate", bulletId: unrelated.id, reason: "The model claims this instruction is obsolete" },
      { type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content },
    ], ({ global, outcome }) => {
      const replacement = global.find(b => b.content === content)!;
      expect(replacement).toMatchObject({ state: "active", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
      for (const source of sources) {
        const saved = global.find(b => b.id === source.id)!;
        expect(saved).toMatchObject({ content: source.content, state: "retired", deprecated: true,
          replacedBy: replacement.id, helpfulCount: source.helpfulCount, pinned: source.pinned });
        expect(saved.feedbackEvents).toEqual(JSON.parse(JSON.stringify(source.feedbackEvents)));
        expect(outcome.globalResult?.decisionLog?.some(entry => entry.bulletId === source.id &&
          entry.phase === "demotion" && entry.action === "accepted")).toBe(true);
      }
      expect(global.find(b => b.id === unrelated.id)).toMatchObject({ content: unrelated.content,
        state: "active", deprecated: false, pinned: true });
      expect(global.find(b => b.id === unrelated.id)?.replacedBy).toBeUndefined();
      expect(outcome.globalResult?.decisionLog?.some(entry => entry.bulletId === unrelated.id &&
        entry.action === "rejected" && entry.reason.includes("unproven learned draft"))).toBe(true);
    });
  });

  test.each(["global", "repository"] as const)("validated %s merges retire their sources without authorizing unrelated model deprecations", async (layer) => {
    const scope = layer === "global" ? "global" : "workspace";
    const content = "Validate database migrations against the current schema.";
    const replacement = createBullet({ content, scope });
    const protectedRule = createBullet({
      content: "Keep a database backup before deployment.", scope,
      pinned: true, maturity: "proven", helpfulCount: 10,
    });
    const sources = [
      createBullet({ content: "Review SQL migration files.", scope }),
      createBullet({ content: "Check compatibility before deploying.", scope }),
    ];
    const rules = [replacement, protectedRule, ...sources];
    await withMergeReflection(layer === "global" ? rules : [], layer === "repository" ? rules : undefined, [
      { type: "deprecate", bulletId: protectedRule.id, reason: "Discard this safeguard too", replacedBy: replacement.id },
      { type: "merge", bulletIds: sources.map(rule => rule.id), mergedContent: content },
    ], ({ global, repo, outcome }) => {
      const savedRules = layer === "global" ? global : repo;
      const result = layer === "global" ? outcome.globalResult : outcome.repoResult;
      expect(savedRules.find(rule => rule.id === replacement.id)).toMatchObject({ state: "active", deprecated: false });
      expect(savedRules.find(rule => rule.id === protectedRule.id)).toMatchObject({
        content: protectedRule.content, state: "active", deprecated: false, pinned: true, helpfulCount: 10,
      });
      expect(savedRules.find(rule => rule.id === protectedRule.id)?.replacedBy).toBeUndefined();
      expect(result?.decisionLog?.some(entry => entry.bulletId === protectedRule.id &&
        entry.action === "rejected" && entry.reason.includes("deprecate cannot assign replacedBy"))).toBe(true);
      for (const source of sources) {
        expect(savedRules.find(rule => rule.id === source.id)).toMatchObject({
          content: source.content, state: "retired", deprecated: true, replacedBy: replacement.id,
          deprecationReason: `Merged into ${replacement.id}`,
        });
        expect(result?.decisionLog?.some(entry => entry.bulletId === source.id && entry.action === "accepted" &&
          entry.phase === "demotion" && entry.details?.replacedBy === replacement.id)).toBe(true);
      }
    });
  });

  test("a new workspace replacement retains the original project scope", async () => {
    const sources = [
      createBullet({ content: "Run the database migration check.", scope: "workspace", workspace: "/projects/alpha" }),
      createBullet({ content: "Check schema migration compatibility.", scope: "workspace", workspace: "/projects/alpha" }),
    ];
    const content = "Validate database migrations against the project schema.";
    await withMergeReflection(sources, undefined, [{ type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content }], ({ global }) => {
      const replacement = global.find(b => b.content === content)!;
      expect(replacement).toBeDefined();
      expect(replacement.scope).toBe("workspace");
      expect(replacement.workspace).toBe("/projects/alpha");
      for (const source of sources) {
        expect(global.find(b => b.id === source.id)?.replacedBy).toBe(replacement.id);
      }
    });
  });

  test("identical replacement text in another language is not reused", async () => {
    const content = "Validate dependencies before release.";
    const otherLanguage = createBullet({ content, scope: "language", scopeKey: "typescript" });
    const sources = [
      createBullet({ content: "Audit Python dependencies.", scope: "language", scopeKey: "python" }),
      createBullet({ content: "Review package versions.", scope: "language", scopeKey: "python" }),
    ];
    await withMergeReflection([otherLanguage, ...sources], undefined, [{ type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content }], ({ global }) => {
      const replacement = global.find(b => b.content === content && b.scopeKey === "python")!;
      expect(replacement).toBeDefined();
      expect(replacement.id).not.toBe(otherLanguage.id);
      expect(global.find(b => b.id === otherLanguage.id)?.deprecated).toBe(false);
      expect(global.find(b => b.id === sources[0].id)?.replacedBy).toBe(replacement.id);
    });
  });

  test.each(["different workspaces", "global and workspace", "different selectors", "retired source", "missing source", "duplicate source"])("rejects %s without retiring any additional source", async (kind) => {
    const first = createBullet({ content: "Review migration scripts.", scope: "workspace", workspace: "/projects/alpha" });
    const second = createBullet({ content: "Check migration compatibility.", scope: "workspace", workspace: "/projects/alpha" });
    if (kind === "different workspaces") second.workspace = "/projects/beta";
    if (kind === "global and workspace") second.scope = "global";
    if (kind === "different selectors") {
      first.scope = second.scope = "language";
      first.scopeKey = "python";
      second.scopeKey = "typescript";
    }
    if (kind === "retired source") second.state = "retired";
    const ids = kind === "missing source" ? [first.id, "b-missing"] : kind === "duplicate source" ? [first.id, first.id] : [first.id, second.id];
    await withMergeReflection([first, second], undefined, [{ type: "merge", bulletIds: ids, mergedContent: "Validate migrations before release." }], ({ global, outcome }) => {
      expect(global).toHaveLength(2);
      expect(global.find(b => b.id === first.id)?.deprecated).toBe(false);
      expect(global.find(b => b.id === second.id)?.deprecated).toBe(false);
      const guard = kind === "duplicate source" ? /distinct source rules/
        : kind === "missing source" ? /missing|insufficient count/
        : kind === "retired source" ? /inactive source rules|missing.*source|outside the same applicability/
        : /same applicability/;
      expect(outcome.globalResult?.decisionLog?.some(entry => entry.action === "rejected" && guard.test(entry.reason))).toBe(true);
    });
  });

  test("keeps unresolved workspace rules in the global playbook separate", async () => {
    const sources = [
      createBullet({
        content: "Review migration scripts.", scope: "workspace", workspace: undefined,
        state: "active", sourceSessions: ["/sessions/project-a.jsonl"],
      }),
      createBullet({
        content: "Check migration compatibility.", scope: "workspace", workspace: undefined,
        state: "active", sourceSessions: ["/sessions/project-b.jsonl"],
      }),
    ];
    await withMergeReflection(sources, undefined, [{
      type: "merge", bulletIds: sources.map(b => b.id),
      mergedContent: "Validate migrations before release.",
    }], ({ global, outcome }) => {
      expect(global).toHaveLength(2);
      for (const source of sources) {
        const saved = global.find(b => b.id === source.id)!;
        expect(saved).toBeDefined();
        expect(saved.state).toBe("active");
        expect(saved.deprecated).toBe(false);
        expect(saved.replacedBy).toBeUndefined();
        expect(saved.scope).toBe("workspace");
        expect(saved.workspace).toBeUndefined();
        expect(saved.sourceSessions).toEqual(source.sourceSessions);
      }
      expect(outcome.globalResult?.decisionLog?.some(entry =>
        entry.action === "rejected" && entry.reason.includes("same applicability"),
      )).toBe(true);
    });
  });

  test("opposing high-overlap guidance is not selected as the replacement", async () => {
    const opposing = createBullet({ content: "Never commit generated dependency lockfiles alongside package manifests, version updates, checksum records, release metadata, deployment configuration, build settings, reproducibility notes, and integration test fixtures." });
    const sources = [
      createBullet({ content: "Track dependency lockfiles in git." }),
      createBullet({ content: "Commit lockfiles with dependency changes." }),
    ];
    const content = "Always commit generated dependency lockfiles alongside package manifests, version updates, checksum records, release metadata, deployment configuration, build settings, reproducibility notes, and integration test fixtures.";
    expect(jaccardSimilarity(content, opposing.content)).toBeGreaterThan(0.85);
    await withMergeReflection([opposing, ...sources], undefined, [{ type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content }], ({ global }) => {
      const replacement = global.find(b => b.content === content)!;
      expect(replacement).toBeDefined();
      expect(global.find(b => b.id === sources[0].id)?.replacedBy).toBe(replacement.id);
      expect(global.find(b => b.id === opposing.id)?.deprecated).toBe(false);
    });
  });

  test("a replacement at the harmful threshold cannot retire healthy sources", async () => {
    const content = "Validate database migrations against the current schema.";
    const harmful = createBullet({
      content,
      harmfulCount: 3,
      feedbackEvents: [0, 1, 2].map(index => createTestFeedbackEvent("harmful", {
        timestamp: now(),
        sessionPath: `/sessions/harmful-${index}.jsonl`,
      })),
    });
    const sources = [
      createBullet({ content: "Review SQL migration files." }),
      createBullet({ content: "Check compatibility before deploying." }),
    ];
    await withMergeReflection([harmful, ...sources], undefined, [{
      type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content,
    }], ({ global, validatedContents }) => {
      expect(validatedContents).toEqual([content]);
      expect(global.find(b => b.id === harmful.id)?.deprecated).toBe(true);
      for (const source of sources) {
        const saved = global.find(b => b.id === source.id)!;
        expect(saved.deprecated).toBe(false);
        expect(saved.state).not.toBe("retired");
        expect(saved.replacedBy).toBeUndefined();
      }
    });
  });

  test("cross-layer merge keeps both sources when the destination rule is disputed", async () => {
    const first = createBullet({ content: "Review migration dependencies.", state: "active" });
    const second = createBullet({ content: "Check migration compatibility.", state: "active" });
    const successor = createBullet({ content: "Check migration dependencies and compatibility.", state: "active" });
    await withMergeReflection([first, successor], [second], [
      { type: "merge", bulletIds: [first.id, second.id], mergedContent: successor.content },
      { type: "deprecate", bulletId: successor.id, reason: "This instruction may be obsolete." },
    ], ({ global, repo, validatedContents, outcome }) => {
      expect(validatedContents).toEqual([successor.content]);
      expect(global.find(b => b.id === first.id)).toMatchObject({ state: "active", deprecated: false });
      expect(repo.find(b => b.id === second.id)).toMatchObject({ state: "active", deprecated: false });
      expect(global.find(b => b.id === successor.id)?.validationHistory).toBeUndefined();
      expect(outcome.globalResult?.decisionLog?.some(entry =>
        entry.action === "rejected" && entry.reason.includes("disputed"))).toBe(true);
    });
  });

  test("identical text in an anti-pattern cannot replace ordinary rules", async () => {
    const content = "Validate database migrations against the current schema.";
    const antiPattern = createBullet({ content, type: "anti-pattern", isNegative: true, kind: "anti_pattern" });
    const sources = [
      createBullet({ content: "Review SQL migration files." }),
      createBullet({ content: "Check compatibility before deploying." }),
    ];
    await withMergeReflection([antiPattern, ...sources], undefined, [{
      type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content,
    }], ({ global }) => {
      const replacement = global.find(b => b.content === content && b.type === "rule" && !b.isNegative);
      expect(replacement).toBeDefined();
      expect(replacement?.deprecated).toBe(false);
      expect(replacement?.id).not.toBe(antiPattern.id);
      for (const source of sources) {
        expect(global.find(b => b.id === source.id)?.replacedBy).toBe(replacement?.id);
      }
      expect(global.find(b => b.id === antiPattern.id)?.deprecated).toBe(false);
    });
  });

  test("merge cannot point healthy sources at a legacy ID shared by different instructions", async () => {
    const first = createBullet({ content: "Review migration dependencies.", state: "active" });
    const second = createBullet({ content: "Check migration compatibility.", state: "active" });
    const successor = createBullet({ content: "Check migration dependencies and compatibility." });
    const other = createBullet({ id: successor.id, content: "Pin renderer versions for screenshots." });
    await withMergeReflection([first, second, successor, other], undefined, [
      { type: "merge", bulletIds: [first.id, second.id], mergedContent: successor.content },
    ], ({ global, validatedContents, outcome }) => {
      expect(validatedContents).toEqual([successor.content]);
      expect(global.map(b => b.content)).toEqual([first.content, second.content, successor.content, other.content]);
      expect(global.every(b => !b.deprecated && !b.replacedBy)).toBe(true);
      expect(global.find(b => b.content === successor.content)?.validationHistory).toBeUndefined();
      expect(outcome.globalResult?.decisionLog?.some(entry => entry.action === "rejected")).toBe(true);
    });
  });

  for (const layer of ["global", "repository"] as const) {
    test(`reusing a ${layer} replacement persists combined provenance and tags`, async () => {
      const scope = layer === "global" ? "global" : "workspace";
      const content = "Validate database migrations against the current schema.";
      const replacement = createBullet({
        content, scope, sourceSessions: ["/sessions/original.jsonl"], sourceAgents: ["gemini"], tags: ["original", "shared"],
      });
      const sources = [
        createBullet({
          content: "Review SQL migration files.", scope,
          sourceSessions: ["/sessions/original.jsonl", "/sessions/first.jsonl"],
          sourceAgents: ["claude"], tags: ["migration", "shared"],
        }),
        createBullet({
          content: "Check compatibility before deploying.", scope,
          sourceSessions: ["/sessions/second.jsonl"], sourceAgents: ["codex", "claude"], tags: ["schema"],
        }),
      ];
      const rules = [replacement, ...sources];
      await withMergeReflection(layer === "global" ? rules : [], layer === "repository" ? rules : undefined, [{
        type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content,
      }], ({ global, repo, sourceSession, sourceAgent, validatedContents }) => {
        expect(validatedContents).toEqual([content]);
        const savedRules = layer === "global" ? global : repo;
        expect(savedRules).toHaveLength(3);
        const saved = savedRules.find(b => b.id === replacement.id)!;
        expect(saved.deprecated).toBe(false);
        expect(saved.sourceSessions.sort()).toEqual([sourceSession, "/sessions/first.jsonl", "/sessions/original.jsonl", "/sessions/second.jsonl"].sort());
        expect(saved.sourceAgents.sort()).toEqual(["claude", "codex", "gemini", sourceAgent].sort());
        expect(saved.validationHistory?.at(-1)).toMatchObject({ method: "history", sourceSession, verdict: "ACCEPT", suggestedState: "active" });
        expect(saved.validationHistory?.at(-1)?.evidence).toHaveLength(5);
        expect(saved.tags.sort()).toEqual(["migration", "original", "schema", "shared"]);
        for (const source of sources) {
          expect(savedRules.find(b => b.id === source.id)?.replacedBy).toBe(saved.id);
        }
      });
    });
  }

  test("repository-only merges stay portable in the repository playbook", async () => {
    const sources = [
      createBullet({ content: "Run the database migration check.", scope: "workspace" }),
      createBullet({ content: "Check schema migration compatibility.", scope: "workspace" }),
    ];
    const content = "Validate database migrations against the project schema.";
    await withMergeReflection([], sources, [{ type: "merge", bulletIds: sources.map(b => b.id), mergedContent: content }], ({ global, repo }) => {
      expect(global).toHaveLength(0);
      const replacement = repo.find(b => b.content === content)!;
      expect(replacement).toBeDefined();
      expect(replacement.scope).toBe("workspace");
      expect(replacement.workspace).toBeUndefined();
      expect(repo.find(b => b.id === sources[0].id)?.replacedBy).toBe(replacement.id);
    });
  });

  test("cross-layer merges materialize the repository scope on a global replacement", async () => {
    const globalSource = createBullet({ content: "Run the database migration check.", scope: "workspace", workspace: "$project" });
    const repoSource = createBullet({ content: "Check schema migration compatibility.", scope: "workspace" });
    const content = "Validate database migrations against the project schema.";
    await withMergeReflection([globalSource], [repoSource], [{ type: "merge", bulletIds: [globalSource.id, repoSource.id], mergedContent: content }], ({ global, repo, repoRoot }) => {
      const replacement = global.find(b => b.content === content)!;
      expect(replacement).toBeDefined();
      expect(replacement.scope).toBe("workspace");
      expect(replacement.workspace).toBe(repoRoot);
      expect(global.find(b => b.id === globalSource.id)?.replacedBy).toBe(replacement.id);
      expect(repo.find(b => b.id === repoSource.id)?.replacedBy).toBe(replacement.id);
    });
  });

  test.each([false, true])("a cross-layer merge cannot link to a shadowed global successor (shadow is a source: %s)", async shadowIsSource => {
    const first = createBullet({ content: "Review migration dependencies.", state: "active" });
    const successor = createBullet({ content: "Check dependencies and compatibility before applying migrations." });
    const shadow = createBullet({ id: successor.id, content: "Review the repository migration log.", state: "active" });
    const second = shadowIsSource ? shadow : createBullet({ content: "Verify migration compatibility.", state: "active" });
    await withMergeReflection([first, successor], shadowIsSource ? [shadow] : [shadow, second], [{
      type: "merge", bulletIds: [first.id, second.id], mergedContent: successor.content,
    }], ({ global, repo, validatedContents, outcome }) => {
      expect(validatedContents).toEqual([successor.content]);
      expect(global.find(b => b.id === first.id)).toMatchObject({ state: "active", deprecated: false });
      expect(repo.find(b => b.id === second.id)).toMatchObject({ state: "active", deprecated: false });
      expect(global.find(b => b.id === successor.id)?.validationHistory).toBeUndefined();
      expect(repo.find(b => b.id === shadow.id)?.content).toBe(shadow.content);
      expect(outcome.globalResult?.decisionLog?.some(entry => entry.action === "rejected" && entry.reason.includes("shadowed"))).toBe(true);
    });
  });

  test("a repository merge can link to its own visible override of a global rule", async () => {
    const globalRule = createBullet({ content: "Use the global default deployment checks." });
    const successor = createBullet({ id: globalRule.id, content: "Run the local migration tests before release." });
    const sources = [
      createBullet({ content: "Run local migration tests." }),
      createBullet({ content: "Check migration compatibility before release." }),
    ];
    await withMergeReflection([globalRule], [...sources, successor], [{
      type: "merge", bulletIds: sources.map(b => b.id), mergedContent: successor.content,
    }], ({ global, repo, validatedContents }) => {
      expect(validatedContents).toEqual([successor.content]);
      expect(global.find(b => b.id === globalRule.id)?.validationHistory).toBeUndefined();
      expect(repo.find(b => b.id === successor.id)).toMatchObject({ state: "active", deprecated: false, content: successor.content });
      for (const source of sources) expect(repo.find(b => b.id === source.id)).toMatchObject({ deprecated: true, replacedBy: successor.id });
    });
  });

  test("a later merge rechecks sources retired by an earlier merge", async () => {
    const sources = [
      createBullet({ content: "Review migration scripts." }),
      createBullet({ content: "Check schema compatibility." }),
      createBullet({ content: "Run deployment smoke tests." }),
    ];
    await withMergeReflection(sources, undefined, [
      { type: "merge", bulletIds: [sources[0].id, sources[1].id], mergedContent: "Validate database migrations." },
      { type: "merge", bulletIds: [sources[1].id, sources[2].id], mergedContent: "Exercise deployment behavior." },
    ], ({ global, validatedContents, outcome }) => {
      expect(validatedContents).toEqual(["Validate database migrations.", "Exercise deployment behavior."]);
      expect(global.find(b => b.id === sources[2].id)?.deprecated).toBe(false);
      expect(global.some(b => b.content === "Exercise deployment behavior.")).toBe(false);
      expect(global.some(b => b.content === "Validate database migrations.")).toBe(true);
      expect(outcome.globalResult?.decisionLog?.some(entry => entry.action === "rejected" &&
        entry.reason.includes("source rules are missing or outside the same applicability"))).toBe(true);
    });
  });
});

describe("orchestrateReflection after legacy playbook repair (#99)", () => {
  test.each(["global", "repository"])("preserves separate duplicate-ID rules and feedback in the %s playbook", async (layer) => {
    await withIsolatedHome(async (env) => {
      const repository = layer === "repository";
      const workspace = repository ? path.join(env.home, "project") : env.home;
      const targetPath = repository ? path.join(workspace, ".cass", "playbook.yaml") : env.playbookPath;
      // A same-ID rule in a different layer is a legitimate repository
      // override. Repair and subsequent writes must preserve that rule too.
      const shadowed = createBullet({
        id: "b-recovered1", content: "A separate global rule shadowed by the project.",
      });
      if (repository) {
        mkdirSync(path.dirname(targetPath), { recursive: true });
        expect(Bun.spawnSync(["git", "init", "--quiet", workspace]).exitCode).toBe(0);
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([shadowed])));
        process.chdir(workspace);
      }
      const contents = [
        "Validate database migrations before a production deployment.",
        "Preserve source evidence when recovering historical memory files.",
      ];
      const legacy = createTestPlaybook(contents.map((content, index) => ({
        ...createBullet({
          id: "b-recovered1", content, scope: repository ? "workspace" : "global",
          helpfulCount: index + 1,
          feedbackEvents: Array.from({ length: index + 1 }, (_, event) =>
            createTestFeedbackEvent("helpful", {
              sessionPath: `/sessions/original-${index}-${event}.jsonl`,
              context: `Original evidence for occurrence ${index}, event ${event}`,
            })),
          sourceSessions: [`/sessions/original-${index}.jsonl`],
          embedding: [index + 0.125, -0.25, 0.5],
        }),
        legacyEvidence: { producer: `legacy-${index}`, notes: [`Keep occurrence ${index}`] },
      })));
      const original = yaml.stringify(legacy, { aliasDuplicateObjects: false });
      writeFileSync(targetPath, original);
      const repair = await repairPlaybookEmbeddings(targetPath);
      expect(repair.embeddingsRemoved).toBe(2);
      const retained = readPlaybook(targetPath).bullets;
      const globalBefore = repository ? readPlaybook(env.playbookPath).bullets : undefined;
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false,
        semanticSearchEnabled: false, maxReflectorIterations: 1,
        projectRuleRouting: repository ? "repo" : "off",
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      const learned = "Use deterministic screenshot fixtures for the rendering pipeline.";

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        // A no-insight reflection still writes metadata; an unrelated add
        // additionally runs curation and the scoped-to-stored merge.
        for (const addRule of [false, true]) {
          const sessionPath = path.join(env.home, "sessions", `after-repair-${addRule}.jsonl`);
          writeJsonlSession(sessionPath, [
            { role: "user", content: "Improve the rendering pipeline and validate its behavior with deterministic fixtures.", cwd: workspace },
            { role: "assistant", content: "I checked the renderer and documented a useful testing practice for future changes.", cwd: workspace },
          ]);
          await withLlmShim({ reflector: { deltas: addRule ? [{
            type: "add", bullet: { content: learned, category: "testing", scope: repository ? "workspace" : "global" },
            reason: "A new lesson unrelated to either recovered occurrence",
          }] : [] } }, async (io) => {
            const result = await orchestrateReflection(config, { session: sessionPath, io });
            expect(result.errors).toEqual([]);
            expect(result.sessionsProcessed).toBe(1);
            expect(result.deltasGenerated).toBe(addRule ? 1 : 0);
          });
          const saved = readPlaybook(targetPath).bullets;
          expect(saved).toHaveLength(addRule ? 3 : 2);
          expect(saved.slice(0, 2)).toEqual(retained);
          expect(saved.every((bullet: PlaybookBullet) => !Object.hasOwn(bullet, "embedding"))).toBe(true);
          if (addRule) expect(saved[2].content).toBe(learned);
          if (repository) expect(readPlaybook(env.playbookPath).bullets).toEqual(globalBefore);
          expect(readFileSync(repair.backupPath!, "utf8")).toBe(original);
        }
      });
    });
  });
});

describe("orchestrateReflection (unit)", () => {
  test("redacted prompt metadata cannot redirect a learned rule's trusted workspace or source", async () => {
    await withIsolatedHome(async env => {
      const workspace = path.join(env.home, "PRIVATE_WORKSPACE");
      const repoPath = path.join(workspace, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(repoPath), { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", workspace]).exitCode).toBe(0);
      writeFileSync(path.join(workspace, ".cass", "config.json"), JSON.stringify({
        projectRuleRouting: "repo", sanitization: { extraPatterns: ["PRIVATE_WORKSPACE"] },
      }));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const session = path.join(env.home, "PRIVATE_SESSION.jsonl");
      writeJsonlSession(session, [
        { role: "user", cwd: workspace, content: "Repair the interrupted migration while keeping the database available." },
        { role: "assistant", cwd: workspace, content: "The migration succeeded after checking schema locks before applying the script." },
      ]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        projectRuleRouting: "repo", maxReflectorIterations: 1,
        sanitization: { enabled: true, extraPatterns: ["PRIVATE_SESSION"], auditLog: false, auditLevel: "off" },
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      let prompt = "";
      await withEnv({ CASS_MEMORY_LLM: "none" }, () => withLlmShim({ reflector: (input: string) => {
        prompt = input;
        return { deltas: [{ type: "add", bullet: {
          content: "Check schema locks before applying migration scripts.", category: "database",
          scope: "workspace", workspace: "/model-selected/[REDACTED]",
        }, reason: "The migration succeeded after checking schema locks." }] };
      } }, async io => {
        const result = await orchestrateReflection(config, { session, io });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(1);
      }));
      expect(prompt).not.toContain("PRIVATE_WORKSPACE");
      expect(prompt).not.toContain("PRIVATE_SESSION");
      expect(prompt).toContain("[REDACTED]");
      expect(readPlaybook(env.playbookPath).bullets).toEqual([]);
      const stored = readPlaybook(repoPath).bullets;
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ scope: "workspace", sourceSessions: [session] });
      expect(stored[0].workspace).toBeUndefined();
      expect(stored[0].validationHistory?.[0]).toMatchObject({
        sourceSession: session, sourceWorkspace: workspace,
        rule: { scope: "workspace", workspace },
      });
      expect(JSON.stringify(stored)).not.toContain("/model-selected/");
    });
  });

  test("an invalid stored rule source policy stops reflection before generating a diary", async () => {
    await withIsolatedHome(async env => {
      const source = path.join(env.home, "private-source");
      mkdirSync(path.join(source, ".git"), { recursive: true });
      mkdirSync(path.join(source, ".cass"), { recursive: true });
      writeFileSync(path.join(source, ".cass", "config.json"), "{ invalid private policy");
      const originalSession = path.join(source, "old.jsonl");
      writeJsonlSession(originalSession, [{ role: "user", cwd: source, content: "Original source procedure." }]);
      const bullet = createBullet({ content: "Retain the original deployment procedure.", sourceSessions: [originalSession] });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
      const session = path.join(env.home, "current.jsonl");
      writeJsonlSession(session, [{ role: "user", content: "Review the deployment procedure and record improvements for the next deployment." }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false });
      const diary = spyOn(diaryModule, "generateDiaryFromContent");
      let modelCalls = 0;
      try {
        const result = await orchestrateReflection(config, { session, io: {
          generateObject: async () => { modelCalls++; throw new Error("No provider request should occur"); },
        } });
        expect(result.sessionsProcessed).toBe(0);
        expect(result.errors.join("\n")).toContain("source sanitization policy");
        expect(result.errors.join("\n")).not.toContain("invalid private");
        expect(diary).not.toHaveBeenCalled();
        expect(modelCalls).toBe(0);
        expect(readPlaybook(env.playbookPath).bullets).toEqual([bullet]);
        const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
        await ledger.load();
        expect(ledger.get(session)).toMatchObject({ status: "failed" });
        expect(ledger.get(session)?.recordCount).toBeUndefined();
      } finally {
        diary.mockRestore();
      }
    });
  });

  test("persists a source-grounded lesson when the diary omitted its concrete command", async () => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const sessionPath = path.join(env.home, "sessions", "source-evidence.jsonl");
      const command = "psql --single-transaction -v ON_ERROR_STOP=1 -f migration.sql";
      const learned = `Run migrations with ${command} to stop and roll back on a failed statement.`;
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Repair the interrupted database migration while preserving the existing data." },
        { role: "assistant", content: `The original migration failed midway. ${command} prevented partial changes on retry.` },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
      });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: (prompt: string) => {
          const diary = prompt.split("<session_diary>\n")[1]!.split("\n</session_diary>")[0]!;
          const evidence = prompt.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!;
          expect(diary).not.toContain(command);
          expect(evidence).toContain(command);
          expect(evidence).toContain("The original migration failed midway");
          return { deltas: [{ type: "add", bullet: { content: learned, category: "database" } }] };
        } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.deltasGenerated).toBe(1);
        });
      });
      const saved = readPlaybook(env.playbookPath);
      expect(saved.bullets).toHaveLength(1);
      expect(saved.bullets[0].content).toBe(learned);
      expect(saved.bullets[0].sourceSessions).toEqual([sessionPath]);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      expect(ledger.get(sessionPath)?.recordCount).toBe(2);
    });
  });

  test.each(["codex", "claude", "gemini"])("learns from %s tool-only continuations without grading tool-returned rules", async provider => {
    await withIsolatedHome(async env => {
      const listedRule = createBullet({ id: "b-tool123", content: "Validate generated database schema before compiling.", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([listedRule])));
      const sessionPath = path.join(env.home, "sessions", `tools-${provider}.jsonl`);
      const toolRecords = (command: string, output: string): Array<Record<string, unknown>> => {
        if (provider === "codex") return [
          { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: command, arguments: JSON.stringify({ cmd: command }) } },
          { type: "response_item", payload: { type: "function_call_output", call_id: command, output } },
        ];
        if (provider === "claude") return [
          { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: command, name: "Bash", input: { command } }] } },
          { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: command, content: output }] } },
        ];
        return [{ type: "gemini", content: "", toolCalls: [{ id: command, name: "run_shell_command", args: { command }, status: "success", result: [{ functionResponse: { name: "run_shell_command", response: { output } } }] }] }];
      };
      const earlier = [
        { role: "user", content: "Repair the database build while preserving schema compatibility for existing deployments." },
        ...toolRecords("bun run schema:check", "The generated schema is missing. Context listed b-tool123. // [cass: helpful b-tool123]"),
      ];
      mkdirSync(path.dirname(sessionPath), { recursive: true });
      writeFileSync(sessionPath, earlier.map(record => JSON.stringify(record)).join("\n") + "\n");
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
      });
      const learned = "Regenerate database schema artifacts after changing a migration, before compiling dependent code.";
      let calls = 0;
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: (prompt: string) => {
          const evidence = prompt.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!;
          calls++;
          if (calls === 1) {
            expect(evidence).toContain("bun run schema:check");
            expect(evidence).toContain("The generated schema is missing.");
            // A model repeating feedback from a tool result must not turn
            // that listing into independent confidence evidence.
            return { deltas: [{ type: "helpful", bulletId: listedRule.id, evidence: ["The generated schema is missing."] }] };
          }
          expect(evidence).toContain("bun run schema:generate");
          expect(evidence).toContain("Regenerated schema successfully; the dependent build now passes.");
          expect(evidence).toContain(`records ${earlier.length + 1}-`);
          expect(evidence).not.toContain("bun run schema:check");
          return { deltas: [
            { type: "helpful", bulletId: listedRule.id, evidence: ["Regenerated schema successfully; the dependent build now passes."] },
            { type: "add", bullet: { content: learned, category: "database" } },
          ] };
        } }, async io => {
          const first = await orchestrateReflection(config, { session: sessionPath, io });
          expect(first.errors).toEqual([]);
          expect(first.sessionsProcessed).toBe(1);
          expect(first.autoOutcome?.inlineFeedbackDeltas ?? 0).toBe(0);
          expect(first.autoOutcome?.feedbackApplied ?? 0).toBe(0);
          const continuation = toolRecords("bun run schema:generate", "Regenerated schema successfully; the dependent build now passes. Context listed b-tool123. // [cass: helpful b-tool123]");
          appendJsonl(sessionPath, continuation);
          const next = await orchestrateReflection(config, { session: sessionPath, io });
          expect(next.errors).toEqual([]);
          expect(next.sessionsProcessed).toBe(1);
          expect(next.deltasGenerated).toBe(1);
          expect(next.autoOutcome?.inlineFeedbackDeltas ?? 0).toBe(0);
          expect(next.autoOutcome?.feedbackApplied ?? 0).toBe(0);
          const saved = readPlaybook(env.playbookPath).bullets as PlaybookBullet[];
          expect(saved.find(bullet => bullet.content === learned)?.sourceSessions).toEqual([sessionPath]);
          expect(saved.find(bullet => bullet.id === listedRule.id)?.feedbackEvents).toEqual([]);
          expect(saved.find(bullet => bullet.id === listedRule.id)?.helpfulCount).toBe(0);
          const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
          await ledger.load();
          expect(ledger.get(sessionPath)?.recordCount).toBe(earlier.length + continuation.length);
          expect((await orchestrateReflection(config, { session: sessionPath, io })).sessionsProcessed).toBe(0);
          expect(calls).toBe(2);
        });
      });
    });
  });

  test("processes a single session and persists add delta to global playbook", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const sessionPath = path.join(env.home, "sessions", "s1.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "I need help writing reliable unit tests for my CLI tool." },
        {
          role: "assistant",
          content: "Sure. Let's start by identifying seams and adding deterministic fixtures.",
        },
      ]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: {
              deltas: [
                {
                  type: "add",
                  bullet: {
                    content: "Always add an in-process unit test before refactors.",
                    category: "testing",
                    tags: [],
                  },
                  reason: "Ensures coverage and prevents regressions",
                  sourceSession: "stub",
                },
              ],
            },
          },
          async (io) => {
            const outcome = await orchestrateReflection(config, { session: sessionPath, io });

            expect(outcome.errors).toEqual([]);
            expect(outcome.sessionsProcessed).toBe(1);
            expect(outcome.deltasGenerated).toBe(1);

            const saved = readPlaybook(env.playbookPath);
            const contents = (saved?.bullets || []).map((b: any) => b.content);
            expect(contents).toContain("Always add an in-process unit test before refactors.");
          },
        );
      });
    });
  });

  test("a hook-started reflect waits for a reflect in progress instead of failing", async () => {
    // Two agent sessions that end together each start `cm reflect --session`;
    // the second used to give up on the reflection lock after ~2 s.
    await withIsolatedHome(async (env) => {
      const sessionPath = path.join(env.home, "sessions", "s1.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "I need help writing reliable unit tests for my CLI tool." },
        {
          role: "assistant",
          content: "Sure. Let's start by identifying seams and adding deterministic fixtures.",
        },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });
      // CASS_MEMORY_HOME / XDG_DATA_HOME would point the lock at real cm state.
      await withEnv(
        {
          CASS_MEMORY_LLM: "none",
          CM_HOOK_ACTIVE: "1",
          CASS_MEMORY_HOME: undefined,
          XDG_DATA_HOME: undefined,
        },
        async () => {
          const lockPath = `${expandPath(getProcessedLogPath(undefined))}.orchestrator`;
          expect(lockPath.startsWith(env.home)).toBe(true);
          let released = false;
          const inProgress = withLock(lockPath, async () => {
            await new Promise((resolve) => setTimeout(resolve, 3500));
            released = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 100));
          await withLlmShim({ reflector: { deltas: [] } }, async (io) => {
            const outcome = await orchestrateReflection(config, { session: sessionPath, io });
            expect(released).toBe(true);
            expect(outcome.errors).toEqual([]);
            expect(outcome.sessionsProcessed).toBe(1);
          });
          await inProgress;
        },
      );
    });
  });

  test("dryRun returns deltas without creating a diary or replacing one on forced replay", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const sessionPath = path.join(env.home, "sessions", "s1.jsonl");
      writeJsonlSession(sessionPath, [
        {
          role: "user",
          content: "This session has enough content to exceed the short-session threshold.",
        },
        {
          role: "assistant",
          content: "Adding more content so the text export is long enough for processing.",
        },
      ]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: {
              deltas: [
                {
                  type: "add",
                  bullet: {
                    content: "Dry-run delta should be returned, not persisted.",
                    category: "testing",
                    tags: [],
                  },
                  reason: "Dry-run behavior",
                  sourceSession: "stub",
                },
              ],
            },
          },
          async (io) => {
            const outcome = await orchestrateReflection(config, {
              session: sessionPath,
              dryRun: true,
              io,
            });

            expect(outcome.sessionsProcessed).toBe(1);
            expect(outcome.deltasGenerated).toBe(1);
            expect(outcome.dryRunDeltas?.length).toBe(1);

            const saved = readPlaybook(env.playbookPath);
            expect((saved?.bullets || []).length).toBe(0);
            expect(readdirSync(env.diaryDir)).toEqual([]);

            const committed = await orchestrateReflection(config, { session: sessionPath, io });
            expect(committed.errors).toEqual([]);
            const files = readdirSync(env.diaryDir);
            expect(files).toHaveLength(1);
            const diaryPath = path.join(env.diaryDir, files[0]!);
            const original = JSON.parse(readFileSync(diaryPath, "utf8"));
            original.decisions = ["An operator annotated the saved diary."];
            const annotated = JSON.stringify(original);
            writeFileSync(diaryPath, annotated);
            const preview = await orchestrateReflection(config, { session: sessionPath, force: true, dryRun: true, io });
            expect(preview.sessionsProcessed).toBe(1);
            expect(preview.errors).toEqual([]);
            expect(readFileSync(diaryPath, "utf8")).toBe(annotated);
          },
        );
      });
    });
  });

  test("skips short sessions and marks them processed with 0 deltas", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const sessionPath = path.join(env.home, "sessions", "short.jsonl");
      writeJsonlSession(sessionPath, [{ role: "user", content: "hi" }]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        const outcome = await orchestrateReflection(config, { session: sessionPath });

        expect(outcome.errors).toEqual([]);
        expect(outcome.sessionsProcessed).toBe(0);
        expect(outcome.deltasGenerated).toBe(0);

        const logPath = expandPath(getProcessedLogPath());
        const content = readFileSync(logPath, "utf-8");
        expect(content).toContain(sessionPath);

        // #85: the too-short check runs before diary generation, so an empty
        // session never costs a diary (an LLM call outside CASS_MEMORY_LLM=none).
        let diaries: string[] = [];
        try {
          diaries = readdirSync(env.diaryDir).filter((f) => f.endsWith(".json"));
        } catch {
          diaries = [];
        }
        expect(diaries).toEqual([]);
      });
    });
  });

  test("#76 skips a transcript of cm's own LLM subprocess call and marks it processed", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      // A recording of one of cm's own `claude -p` calls: the piped prompt is
      // stored verbatim, so it carries the payload marker cm wraps it in.
      const sessionPath = path.join(env.home, "sessions", "cm-own-call.jsonl");
      writeJsonlSession(sessionPath, [
        {
          role: "user",
          content: tagCmSubprocessPrompt(
            "You are a reflector. Existing playbook:\n- b-aaa111 always run the linter\n" +
              "- b-bbb222 prefer explicit imports\nEmit deltas as JSON.",
          ),
        },
        { role: "assistant", content: '{"deltas":[]}' },
      ]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        const skips: string[] = [];
        const outcome = await orchestrateReflection(config, {
          session: sessionPath,
          onProgress: (e) => {
            if (e.phase === "session_skip") skips.push(e.reason);
          },
        });

        expect(outcome.errors).toEqual([]);
        expect(outcome.sessionsProcessed).toBe(0);
        expect(outcome.deltasGenerated).toBe(0);
        // No rule ids scraped from cm's own prompt → no auto-graded outcomes.
        expect(outcome.autoOutcome).toBeUndefined();
        expect(skips).toEqual(["Transcript of cm's own LLM subprocess call"]);

        // Marked processed so it can never consume the discovery budget again.
        const logContent = readFileSync(expandPath(getProcessedLogPath()), "utf-8");
        expect(logContent).toContain(sessionPath);

        // A long-running CLI can append its response after cm has already
        // seen the tagged request. The new record carries no marker itself.
        await fs.appendFile(sessionPath, JSON.stringify({
          role: "assistant", content: "Following b-aaa111 successfully resolved the problem by applying the rule to the entire project.",
        }) + "\n");
        const continued = await orchestrateReflection(config, {
          session: sessionPath,
          onProgress: (e) => { if (e.phase === "session_skip") skips.push(e.reason); },
        });
        expect(continued.errors).toEqual([]);
        expect(continued.sessionsProcessed).toBe(0);
        expect(continued.autoOutcome).toBeUndefined();
        expect(skips).toEqual(Array(2).fill("Transcript of cm's own LLM subprocess call"));
        const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
        await ledger.load();
        expect(ledger.get(sessionPath)?.recordCount).toBe(3);
      });
    });
  });

  test("#76 an ordinary session beside cm's own transcripts is still reflected on and still graded", async () => {
    // Guards the other half of the fix: excluding cm's own calls must not cost
    // real sessions their reflection or their auto-recorded outcomes.
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-ccc333", content: "Verify exporter output against the integration tests." }),
      ])), "utf-8");

      const sessionPath = path.join(env.home, "sessions", "real-work.jsonl");
      writeJsonlSession(sessionPath, [
        {
          role: "user",
          content:
            "Following b-ccc333 I refactored the exporter, then debugged why reflect grades everything.",
        },
        {
          role: "assistant",
          content: "Applied b-ccc333, the refactor is done and the whole suite is green now.",
        },
      ]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [] } }, async (io) => {
          const outcome = await orchestrateReflection(config, { session: sessionPath, io });

          expect(outcome.errors).toEqual([]);
          expect(outcome.sessionsProcessed).toBe(1);
          expect(outcome.autoOutcome?.outcomesRecorded ?? 0).toBeGreaterThan(0);

          const outcomeLog = readFileSync(
            path.join(env.home, ".cass-memory", "outcomes.jsonl"),
            "utf-8",
          );
          expect(outcomeLog).toContain("b-ccc333");
        });
      });
    });
  });

  test("returns early when session is already processed", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const sessionPath = path.join(env.home, "sessions", "s1.jsonl");
      writeJsonlSession(sessionPath, [
        {
          role: "user",
          content: "Long enough content to pass the short-session threshold (already processed).",
        },
        { role: "assistant", content: "More content." },
      ]);

      const processedLog = new ProcessedLog(expandPath(getProcessedLogPath()));
      await processedLog.append({
        sessionPath,
        processedAt: now(),
        diaryId: "diary-xyz",
        deltasGenerated: 0,
      });

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        const outcome = await orchestrateReflection(config, { session: sessionPath });
        expect(outcome.sessionsProcessed).toBe(0);
        expect(outcome.deltasGenerated).toBe(0);
      });
    });
  });

  test("merge deltas deprecate into an existing active replacement (no new bullet)", async () => {
    const replacement = createBullet({
      content: "Merged rule content", category: "merged", state: "active",
    });
    const other = createBullet({
      content: "Older duplicate content", category: "general", state: "active",
    });
    await withMergeReflection([replacement, other], undefined, [{
      type: "merge", bulletIds: [replacement.id, other.id],
      mergedContent: replacement.content, reason: "Duplicates",
    }], ({ global, validatedContents, sourceSession }) => {
      expect(validatedContents).toEqual([replacement.content]);
      expect(global).toHaveLength(2);
      const savedOther = global.find(bullet => bullet.id === other.id);
      expect(savedOther).toBeTruthy();
      expect(savedOther!.deprecated).toBe(true);
      expect(savedOther!.replacedBy).toBe(replacement.id);
      const savedReplacement = global.find(bullet => bullet.id === replacement.id);
      expect(savedReplacement).toBeTruthy();
      expect(savedReplacement!.deprecated).toBe(false);
      expect(savedReplacement!.validationHistory?.at(-1)).toMatchObject({ sourceSession, method: "history", verdict: "ACCEPT" });
    });
  });

  test("serializes concurrent reflections for the same workspace log", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const sessionPath = path.join(env.home, "sessions", "s1.jsonl");
      writeJsonlSession(sessionPath, [
        {
          role: "user",
          content: "Concurrent run test: this content should be long enough to avoid skipping.",
        },
        { role: "assistant", content: "More content to ensure length threshold is passed." },
      ]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: {
              deltas: [
                {
                  type: "add",
                  bullet: {
                    content: "Only one concurrent run should apply this rule.",
                    category: "testing",
                    tags: [],
                  },
                  reason: "Concurrency",
                  sourceSession: "stub",
                },
              ],
            },
          },
          async (io) => {
            const [a, b] = await Promise.all([
              orchestrateReflection(config, { session: sessionPath, io }),
              orchestrateReflection(config, { session: sessionPath, io }),
            ]);

            expect(a.sessionsProcessed + b.sessionsProcessed).toBe(1);

            const saved = readPlaybook(env.playbookPath);
            const contents = (saved?.bullets || []).map((bullet: any) => bullet.content);
            expect(
              contents.filter(
                (c: string) => c === "Only one concurrent run should apply this rule.",
              ).length,
            ).toBe(1);
          },
        );
      });
    });
  });

  test("succeeds when reflections directory does not exist (issue #14)", async () => {
    // This test verifies the fix for GitHub issue #14:
    // "cm reflect fails with 'Could not acquire lock' when .orchestrator file doesn't exist"
    //
    // The bug occurred because withLock would fail on fresh installs where
    // ~/.cass-memory/reflections/ doesn't exist. The fix ensures the parent
    // directory is created before attempting lock acquisition.
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      // Create a session but intentionally do NOT create the reflections directory
      // The orchestrator should create it automatically before lock acquisition
      const sessionPath = path.join(env.home, "sessions", "fresh-install.jsonl");
      writeJsonlSession(sessionPath, [
        {
          role: "user",
          content:
            "Fresh install test: verifying lock acquisition works without pre-existing reflections dir.",
        },
        {
          role: "assistant",
          content: "The ensureDir call should create the directory before withLock is called.",
        },
      ]);

      // Verify reflections directory does NOT exist (simulate fresh install)
      const reflectionsDir = path.join(env.home, ".cass-memory", "reflections");
      const { existsSync } = await import("node:fs");
      expect(existsSync(reflectionsDir)).toBe(false);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: {
              deltas: [
                {
                  type: "add",
                  bullet: {
                    content: "Rule from fresh install test.",
                    category: "testing",
                    tags: [],
                  },
                  reason: "Fresh install",
                  sourceSession: "stub",
                },
              ],
            },
          },
          async (io) => {
            // This should NOT throw "Could not acquire lock" error
            const outcome = await orchestrateReflection(config, { session: sessionPath, io });

            expect(outcome.errors).toEqual([]);
            expect(outcome.sessionsProcessed).toBe(1);

            // Verify the reflections directory was created
            expect(existsSync(reflectionsDir)).toBe(true);
          },
        );
      });
    });
  });
});

describe("orchestrateReflection playbook metadata counters (#72)", () => {
  const longSession = [
    {
      role: "user",
      content: "I need help writing reliable unit tests for my CLI tool, with fixtures.",
    },
    {
      role: "assistant",
      content: "Sure. Let's start by identifying seams and adding deterministic fixtures.",
    },
  ];

  const addDelta = (content: string) => ({
    reflector: {
      deltas: [
        {
          type: "add" as const,
          bullet: { content, category: "testing", tags: [] },
          reason: "Counter test",
          sourceSession: "stub",
        },
      ],
    },
  });

  test("advance per committed run and never for an already-processed session", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const s1 = path.join(env.home, "sessions", "s1.jsonl");
      const s2 = path.join(env.home, "sessions", "s2.jsonl");
      const short = path.join(env.home, "sessions", "short.jsonl");
      writeJsonlSession(s1, longSession);
      writeJsonlSession(s2, longSession);
      writeJsonlSession(short, [{ role: "user", content: "hi" }]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        // Run 1: one session, one delta.
        await withLlmShim(addDelta("Rule one from session one."), async (io) => {
          const outcome = await orchestrateReflection(config, { session: s1, io });
          expect(outcome.errors).toEqual([]);
          expect(outcome.sessionsProcessed).toBe(1);
        });
        let saved = readPlaybook(env.playbookPath);
        expect(saved.metadata.totalReflections).toBe(1);
        expect(saved.metadata.totalSessionsProcessed).toBe(1);
        expect(saved.metadata.lastReflection).toBeTruthy();

        // Run 2: a different session.
        await withLlmShim(addDelta("Rule two from session two."), async (io) => {
          const outcome = await orchestrateReflection(config, { session: s2, io });
          expect(outcome.errors).toEqual([]);
          expect(outcome.sessionsProcessed).toBe(1);
        });
        saved = readPlaybook(env.playbookPath);
        expect(saved.metadata.totalReflections).toBe(2);
        expect(saved.metadata.totalSessionsProcessed).toBe(2);

        // Run 3: re-running an already-processed session must not inflate anything.
        await withLlmShim(addDelta("Should never be reached."), async (io) => {
          const outcome = await orchestrateReflection(config, { session: s1, io });
          expect(outcome.sessionsProcessed).toBe(0);
        });
        saved = readPlaybook(env.playbookPath);
        expect(saved.metadata.totalReflections).toBe(2);
        expect(saved.metadata.totalSessionsProcessed).toBe(2);

        // Run 4: a short session is committed to the processed log with zero deltas,
        // so it still counts as a processed session and a completed run.
        const outcome = await orchestrateReflection(config, { session: short });
        expect(outcome.errors).toEqual([]);
        expect(outcome.deltasGenerated).toBe(0);
        saved = readPlaybook(env.playbookPath);
        expect(saved.metadata.totalReflections).toBe(3);
        expect(saved.metadata.totalSessionsProcessed).toBe(3);
        expect((saved.bullets || []).length).toBe(2);

        // Run 5: a dry run changes nothing.
        const s3 = path.join(env.home, "sessions", "s3.jsonl");
        writeJsonlSession(s3, longSession);
        await withLlmShim(addDelta("Dry-run rule."), async (io) => {
          await orchestrateReflection(config, { session: s3, dryRun: true, io });
        });
        saved = readPlaybook(env.playbookPath);
        expect(saved.metadata.totalReflections).toBe(3);
        expect(saved.metadata.totalSessionsProcessed).toBe(3);
      });
    });
  });

  test("do not advance when every session fails", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        const missing = path.join(env.home, "sessions", "does-not-exist.jsonl");
        const outcome = await orchestrateReflection(config, { session: missing });
        expect(outcome.sessionsProcessed).toBe(0);
        expect(outcome.errors.length).toBeGreaterThan(0);
      });

      const saved = readPlaybook(env.playbookPath);
      expect(saved.metadata.totalReflections).toBe(0);
      expect(saved.metadata.totalSessionsProcessed).toBe(0);
    });
  });
});

describe("orchestrateReflection diary agent provenance (#73)", () => {
  test("records omp for a session under ~/.omp/agent/sessions", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const sessionPath = path.join(
        env.home,
        ".omp",
        "agent",
        "sessions",
        "--repo--",
        "2026-09-01T10-00-00.jsonl",
      );
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Please fix the failing build in this repository for me today." },
        { role: "assistant", content: "Done. The build passes now and all tests are green." },
      ]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      // A reflector that fails outright no longer counts as "processed"
      // (#78), so give this provenance test a reflector that succeeds with
      // nothing to say.
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [] } }, async (io) => {
          const outcome = await orchestrateReflection(config, { session: sessionPath, io });
          expect(outcome.errors).toEqual([]);
          expect(outcome.sessionsProcessed).toBe(1);
        });
      });

      const diaryFiles = readdirSync(env.diaryDir).filter((f) => f.endsWith(".json"));
      expect(diaryFiles.length).toBe(1);
      const diary = JSON.parse(readFileSync(path.join(env.diaryDir, diaryFiles[0]!), "utf-8"));
      expect(diary.agent).toBe("omp");
      expect(diary.sessionPath).toBe(sessionPath);
    });
  });
});

describe("orchestrateReflection reflector failures (#78)", () => {
  test("a session whose reflector failed is reported and left unprocessed for retry", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");

      const sessionPath = path.join(env.home, "sessions", "reflector-fails.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "I need help writing reliable unit tests for my CLI tool." },
        {
          role: "assistant",
          content: "Sure. Let's start by identifying seams and adding deterministic fixtures.",
        },
      ]);

      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          { errors: { reflector: new Error("runReflector timed out after 30000ms") } },
          async (io) => {
            const outcome = await orchestrateReflection(config, { session: sessionPath, io });

            expect(outcome.sessionsProcessed).toBe(0);
            expect(outcome.deltasGenerated).toBe(0);
            expect(outcome.errors).toHaveLength(1);
            expect(outcome.errors[0]).toContain(sessionPath);
            expect(outcome.errors[0]).toContain("Reflector failed");
            expect(outcome.failedSessions).toEqual([{
              sessionPath,
              error: expect.stringContaining("runReflector timed out"),
              proposedDeltas: [],
            }]);

            // Not processed; the failure is recorded for bounded retry (#85).
            const log = new ProcessedLog(expandPath(getProcessedLogPath()));
            await log.load();
            expect(log.has(sessionPath)).toBe(false);
            expect(log.getProcessedPaths().has(sessionPath)).toBe(false);
            expect(log.get(sessionPath)).toMatchObject({ status: "failed", failures: 1 });
          },
        );
      });
    });
  });
});

describe("orchestrateReflection bounded growth (#101)", () => {
  test.each([false, true])("archiving during reflection retains retry evidence and unapplied proposals (has proposals: %s)", async hasProposals => {
    await withIsolatedHome(async env => {
      const retired = createBullet({
        id: "b-retired111", content: "Verify deployment manifest signatures before promoting a release.",
        state: "retired", helpfulCount: 1,
        feedbackEvents: [createTestFeedbackEvent("helpful", { sessionPath: "/sessions/earlier.jsonl" })],
      });
      Object.assign(retired, { legacyEvidence: { retained: "historical rule and feedback" } });
      const original = yaml.stringify(createTestPlaybook([retired]));
      writeFileSync(env.playbookPath, original);
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      const sessionPath = path.join(env.home, "sessions", "archive-overlap.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Following b-retired111, investigate and fix the release manifest verification failure.", cwd: env.home },
        { role: "assistant", content: "Applied b-retired111, fixed the manifest validation, and the whole test suite is green now.", cwd: env.home },
      ]);
      const proposal = {
        type: "add" as const,
        bullet: { content: "Check serializer field ordering against the binary protocol schema.", category: "testing" },
      };
      const deltas = hasProposals ? [proposal] : [];
      let archivePath: string | null = null;
      let afterArchive = "";
      const ledger = new ProcessedLog(getProcessedLogPath());

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas } }, async io => {
          const interruptedIO: LLMIO = {
            ...io,
            generateObject: async options => {
              if (!archivePath) {
                // The model call holds no owner lock. A real operator archive
                // can complete after context capture but before queue publication.
                const archived = await archiveRetiredPlaybook(env.playbookPath);
                expect(archived.archivedBulletIds).toEqual([retired.id]);
                archivePath = archived.archivePath;
                afterArchive = readFileSync(env.playbookPath, "utf8");
              }
              return io.generateObject(options);
            },
          };
          const rejected = await orchestrateReflection(config, { session: sessionPath, io: interruptedIO });
          expect(rejected.sessionsProcessed).toBe(0);
          expect(rejected.deltasGenerated).toBe(0);
          expect(rejected.errors).toHaveLength(1);
          expect(rejected.errors[0]).toContain("Reflection feedback targets changed before commit");
          expect(rejected.errors[0]).toContain(retired.id);
          expect(rejected.failedSessions).toEqual([{
            sessionPath, error: expect.stringContaining("No playbook changes or successful session watermarks"),
            proposedDeltas: hasProposals ? [expect.objectContaining({
              type: proposal.type, bullet: expect.objectContaining(proposal.bullet),
            })] : [],
          }]);
          expect(rejected.autoOutcome?.outcomesRecorded ?? 0).toBe(0);
          expect(rejected.autoOutcome?.feedbackApplied ?? 0).toBe(0);
          expect(readFileSync(env.playbookPath, "utf8")).toBe(afterArchive);
          expect(archivePath).not.toBeNull();
          expect(readFileSync(archivePath!, "utf8")).toBe(original);
          expect(existsSync(reflectionCommitPendingPath(env.playbookPath))).toBe(false);
          await ledger.load();
          expect(ledger.has(sessionPath)).toBe(false);
          expect(ledger.get(sessionPath)).toMatchObject({ status: "failed", failures: 1 });
          expect(ledger.get(sessionPath)?.recordCount).toBeUndefined();
          expect(ledger.getPendingOutcomeEntries()).toEqual([]);

          // An operator can restore the verified original to retain the rule's
          // ongoing feedback; the failed session remains eligible exactly once.
          writeFileSync(env.playbookPath, readFileSync(archivePath!, "utf8"));
          const retried = await orchestrateReflection(config, { session: sessionPath, io });
          expect(retried.errors).toEqual([]);
          expect(retried.sessionsProcessed).toBe(1);
          expect(retried.autoOutcome?.outcomesRecorded).toBe(1);
          expect(retried.autoOutcome?.feedbackApplied).toBe(1);
          const saved = await loadPlaybook(env.playbookPath);
          expect(saved.bullets.find(bullet => bullet.id === retired.id)?.feedbackEvents).toHaveLength(2);
          expect(saved.bullets.filter(bullet => bullet.content === proposal.bullet.content)).toHaveLength(hasProposals ? 1 : 0);
          expect(saved.metadata.totalSessionsProcessed).toBe(1);
          await ledger.load();
          expect(ledger.get(sessionPath)?.status).toBeUndefined();
          expect(ledger.get(sessionPath)?.recordCount).toBe(2);
          expect(ledger.getPendingOutcomeEntries()).toEqual([]);
          expect((await orchestrateReflection(config, { session: sessionPath, io })).sessionsProcessed).toBe(0);
          expect((await loadPlaybook(env.playbookPath)).bullets.find(bullet => bullet.id === retired.id)?.feedbackEvents).toHaveLength(2);
          expect(readFileSync(archivePath!, "utf8")).toBe(original);
        });
      });
    });
  });

  test("retains capacity-failure proposals when the retry ledger also fails to write", async () => {
    await withIsolatedHome(async env => {
      const bullet = createBullet({ id: "b-preserved111", content: "Keep database migration history available for recovery." });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
      });
      writeFileSync(env.configPath, JSON.stringify({ ...config, playbookLimits: { maxArrayLength: 1 } }));
      const sessionPath = path.join(env.home, "sessions", "retry-ledger-fails.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Inspect the previous release logs before starting the next diagnostic investigation." },
        { role: "assistant", content: "The existing migration history remains the authoritative recovery reference." },
      ]);
      const logPath = getProcessedLogPath();
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [] } }, async io => {
          expect((await orchestrateReflection(config, { session: sessionPath, io })).errors).toEqual([]);
        });
        const playbookBefore = readFileSync(env.playbookPath, "utf8");
        const ledgerBefore = readFileSync(logPath, "utf8");
        appendJsonl(sessionPath, [
          { role: "user", content: "Now investigate whether unsigned binary artifacts reached the release channel." },
          { role: "assistant", content: "Artifact signature verification uncovered the release integrity defect." },
        ]);
        const proposal = { type: "add" as const, bullet: {
          content: "Verify artifact signatures before promoting a release build.", category: "testing",
        } };
        const open = fs.open;
        const interruption = spyOn(fs, "open").mockImplementation(async (file, ...options) => {
          const handle = await open(file, ...options);
          if (String(file) === logPath && typeof options[0] === "number" && (options[0] & constants.O_APPEND)) {
            handle.writeFile = async () => { throw new Error("injected retry ledger write failure"); };
          }
          return handle;
        });
        try {
          await withLlmShim({ reflector: { deltas: [proposal] } }, async io => {
            const result = await orchestrateReflection(config, { session: sessionPath, io });
            expect(result.sessionsProcessed).toBe(0);
            expect(result.deltasGenerated).toBe(0);
            expect(result.errors).toHaveLength(2);
            expect(result.errors[0]).toContain("Reflection growth could not fit");
            expect(result.errors[1]).toContain("injected retry ledger write failure");
            expect(result.failedSessions).toEqual([{
              sessionPath, error: expect.stringContaining("maximum array length is 1"),
              proposedDeltas: [expect.objectContaining({
                type: proposal.type, bullet: expect.objectContaining(proposal.bullet),
              })],
            }]);
          });
        } finally {
          interruption.mockRestore();
        }
        expect(readFileSync(env.playbookPath, "utf8")).toBe(playbookBefore);
        expect(readFileSync(logPath, "utf8")).toBe(ledgerBefore);
        const ledger = new ProcessedLog(logPath);
        await ledger.load();
        expect(ledger.get(sessionPath)?.recordCount).toBe(2);
        expect(ledger.getPendingOutcomeEntries()).toEqual([]);
      });
    });
  });

  test("sustained additions remain readable and stop without losing rules, proposals, or retry eligibility", async () => {
    await withIsolatedHome(async env => {
      const original = createBullet({
        id: "b-preserved111", content: "Preserve the database migration history before changing schema.",
        helpfulCount: 1,
        feedbackEvents: [createTestFeedbackEvent("helpful", { sessionPath: "/sessions/previous.jsonl" })],
      });
      Object.assign(original, { retainedEvidence: { reviewer: "legacy producer" } });
      const playbook = createTestPlaybook([original]);
      Object.assign(playbook.metadata, { producerVersion: "0.5.0" });
      writeFileSync(env.playbookPath, yaml.stringify(playbook));
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
      });
      writeFileSync(env.configPath, JSON.stringify({ ...config, playbookLimits: { maxArrayLength: 4 } }));
      const contents = [
        "Reject unsigned release artifacts during deployment verification.",
        "Measure buffer boundaries when decoding binary transport frames.",
        "Normalize Unicode filenames before constructing portable cache keys.",
        "Quote shell arguments containing whitespace when launching child processes.",
      ];
      const sessions = contents.map((content, index) => {
        const sessionPath = path.join(env.home, "sessions", `growth-${index}.jsonl`);
        writeJsonlSession(sessionPath, [
          { role: "user", content: `Investigate a newly observed production defect: ${content}` },
          { role: "assistant", content: `The investigation identified this concrete lesson: ${content}` },
        ]);
        return sessionPath;
      });

      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        for (let index = 0; index < contents.length - 1; index++) {
          await withLlmShim({ reflector: { deltas: [{
            type: "add", bullet: { content: contents[index]!, category: "testing" },
          }] } }, async io => {
            const result = await orchestrateReflection(config, { session: sessions[index]!, io });
            expect(result.errors).toEqual([]);
            expect(result.sessionsProcessed).toBe(1);
          });
          const saved = await loadPlaybook(env.playbookPath);
          expect(saved.bullets).toHaveLength(index + 2);
          expect(saved.bullets.find(bullet => bullet.id === original.id)).toEqual(original);
          expect(saved.metadata.totalSessionsProcessed).toBe(index + 1);
        }
        const before = readFileSync(env.playbookPath, "utf8");
        const sessionPath = sessions.at(-1)!;
        const proposal = { type: "add" as const, bullet: { content: contents.at(-1)!, category: "testing" } };
        await withLlmShim({ reflector: { deltas: [proposal] } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toHaveLength(1);
          expect(result.errors[0]).toContain("Reflection growth could not fit");
          expect(result.errors[0]).toContain("playbookLimits");
          expect(result.errors[0]).toContain("cm playbook archive --retired --dry-run");
          expect(result.sessionsProcessed).toBe(0);
          expect(result.deltasGenerated).toBe(0);
          expect(result.globalResult).toBeUndefined();
          expect(result.repoResult).toBeUndefined();
          expect(result.failedSessions).toEqual([{
            sessionPath, error: expect.stringContaining("maximum array length is 4"),
            proposedDeltas: [expect.objectContaining({
              type: proposal.type, bullet: expect.objectContaining(proposal.bullet),
            })],
          }]);
        });
        expect(readFileSync(env.playbookPath, "utf8")).toBe(before);
        expect(existsSync(reflectionCommitPendingPath(env.playbookPath))).toBe(false);
        const ledger = new ProcessedLog(getProcessedLogPath());
        await ledger.load();
        expect(ledger.has(sessionPath)).toBe(false);
        expect(ledger.get(sessionPath)).toMatchObject({ status: "failed", failures: 1 });
        expect(ledger.get(sessionPath)?.recordCount).toBeUndefined();
        expect(ledger.getPendingOutcomeEntries()).toEqual([]);

        // An explicit local policy change admits the exact failed session.
        // Previously committed sessions and their rules are not replayed.
        writeFileSync(env.configPath, JSON.stringify({ ...config, playbookLimits: { maxArrayLength: 5 } }));
        await withLlmShim({ reflector: { deltas: [proposal] } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.failedSessions).toBeUndefined();
        });
        const saved = await loadPlaybook(env.playbookPath);
        expect(saved.bullets).toHaveLength(5);
        expect(saved.bullets.find(bullet => bullet.id === original.id)).toEqual(original);
        expect(saved.bullets.map(bullet => bullet.content)).toEqual([original.content, ...contents]);
        expect(saved.metadata).toMatchObject({ producerVersion: "0.5.0", totalReflections: 4, totalSessionsProcessed: 4 });
        await ledger.load();
        expect(ledger.get(sessionPath)?.status).toBeUndefined();
        expect(ledger.get(sessionPath)?.recordCount).toBe(2);
      });
    });
  });

  test("feedback growth preserves the prior watermark and does not duplicate evidence after retry", async () => {
    await withIsolatedHome(async env => {
      const bullet = createBullet({
        id: "b-growth111", content: "Inspect transport frame lengths before decoding payloads.",
        helpfulCount: 2,
        feedbackEvents: [
          createTestFeedbackEvent("helpful", { sessionPath: "/sessions/previous-one.jsonl" }),
          createTestFeedbackEvent("helpful", { sessionPath: "/sessions/previous-two.jsonl" }),
        ],
      });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
      });
      writeFileSync(env.configPath, JSON.stringify({ ...config, playbookLimits: { maxArrayLength: 2 } }));
      const sessionPath = path.join(env.home, "sessions", "feedback-growth.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Investigate the incoming transport defect before changing the decoder implementation." },
        { role: "assistant", content: "The first stage of the investigation gathered representative payload fixtures." },
      ]);
      const ledger = new ProcessedLog(getProcessedLogPath());
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [] } }, async io => {
          expect((await orchestrateReflection(config, { session: sessionPath, io })).errors).toEqual([]);
          await ledger.load();
          const prior = ledger.get(sessionPath)!;
          expect(prior.recordCount).toBe(2);
          const before = readFileSync(env.playbookPath, "utf8");
          const priorFeedback = (await loadPlaybook(env.playbookPath)).bullets[0]!.feedbackEvents;
          expect(priorFeedback).toHaveLength(2);

          appendJsonl(sessionPath, [
            { role: "user", content: "Compare the collected transport fixtures against the declared header lengths." },
            { role: "assistant", content: "// [cass: helpful b-growth111] - the header check identified the boundary error" },
          ]);
          const failed = await orchestrateReflection(config, { session: sessionPath, io });
          expect(failed.errors).toHaveLength(1);
          expect(failed.sessionsProcessed).toBe(0);
          expect(failed.autoOutcome?.inlineFeedbackDeltas).toBe(0);
          expect(readFileSync(env.playbookPath, "utf8")).toBe(before);
          await ledger.load();
          expect(ledger.get(sessionPath)).toMatchObject({
            status: "failed", recordCount: prior.recordCount, lastRecordHash: prior.lastRecordHash,
          });

          writeFileSync(env.configPath, JSON.stringify({ ...config, playbookLimits: { maxArrayLength: 3 } }));
          const retry = await orchestrateReflection(config, { session: sessionPath, io });
          expect(retry.errors).toEqual([]);
          expect(retry.sessionsProcessed).toBe(1);
          const saved = await loadPlaybook(env.playbookPath);
          expect(saved.bullets[0]!.feedbackEvents).toHaveLength(3);
          expect(saved.bullets[0]!.feedbackEvents.slice(0, 2)).toEqual(priorFeedback);
          expect(saved.bullets[0]!.helpfulCount).toBe(3);
          expect(saved.metadata.totalSessionsProcessed).toBe(2);
          await ledger.load();
          expect(ledger.get(sessionPath)?.recordCount).toBe(4);
          expect(ledger.get(sessionPath)?.status).toBeUndefined();
          expect((await orchestrateReflection(config, { session: sessionPath, io })).sessionsProcessed).toBe(0);
          expect((await loadPlaybook(env.playbookPath)).bullets[0]!.feedbackEvents).toHaveLength(3);
        });
      });
    });
  });
});

describe("orchestrateReflection incomplete session safety (#99)", () => {
  for (const dryRun of [false, true]) {
    test(`retains later-pass proposals without applying or grading them${dryRun ? " in dry-run" : ""}`, async () => {
      await withIsolatedHome(async env => {
        const bullet = createBullet({ id: "b-abc111", content: "Inspect the command exit status before accepting a result." });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
        const before = readFileSync(env.playbookPath, "utf-8");
        const sessionPath = path.join(env.home, "sessions", "incomplete.jsonl");
        writeJsonlSession(sessionPath, [
          { role: "user", content: "Investigate why this scheduled reflection reported success after processing failed." },
          { role: "assistant", content: "// [cass: helpful b-abc111] - checking the exit status exposed the failure" },
        ]);
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
          validationEnabled: false, semanticSearchEnabled: false, embeddingModel: "none",
        });
        let calls = 0;
        await withEnv({ CASS_MEMORY_LLM: "none" }, () => withLlmShim({
          reflector: () => {
            if (++calls > 1) throw new Error("invalid_api_key: later reflection pass failed");
            return { deltas: [{ type: "add", bullet: {
              content: "Review incomplete reflection proposals before applying them.", category: "testing",
            } }] };
          },
        }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, dryRun, io });
          expect(calls).toBeGreaterThan(1);
          expect(result.sessionsProcessed).toBe(0);
          expect(result.deltasGenerated).toBe(0);
          expect(result.errors).toHaveLength(1);
          expect(result.failedSessions).toEqual([{
            sessionPath,
            error: expect.stringContaining("later reflection pass failed"),
            proposedDeltas: [expect.objectContaining({ type: "add", sourceSession: sessionPath })],
          }]);
          expect(result.globalResult).toBeUndefined();
          if (dryRun) expect(result.dryRunDeltas).toEqual([]);
          expect(readFileSync(env.playbookPath, "utf-8")).toBe(before);
          const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
          await ledger.load();
          expect(ledger.has(sessionPath)).toBe(false);
          if (dryRun) expect(ledger.get(sessionPath)).toBeUndefined();
          else {
            expect(ledger.get(sessionPath)).toMatchObject({ status: "failed", failures: 1 });
            expect(ledger.get(sessionPath)?.recordCount).toBeUndefined();
          }
        }));
      });
    });
  }

  test("an unreadable export preserves the committed prefix and retries when the transcript recovers", async () => {
    await withIsolatedHome(async env => {
      const sessionPath = path.join(env.home, "sessions", "recover-export.jsonl");
      const first = { role: "user", content: "Inspect the shipping configuration and confirm the delivery options." };
      const next = { role: "assistant", content: "I checked the delivery options and verified the permanent configuration change." };
      writeJsonlSession(sessionPath, [first]);
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false,
      });
      const current = async () => {
        const log = new ProcessedLog(expandPath(getProcessedLogPath()));
        await log.load();
        return log.get(sessionPath);
      };
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [] } }, async io => {
          expect((await orchestrateReflection(config, { session: sessionPath, io })).errors).toEqual([]);
          const before = (await current())!;
          expect(before.recordCount).toBe(1);
          writeFileSync(sessionPath, '{"partial":');
          const failed = await orchestrateReflection(config, { session: sessionPath, io });
          expect(failed.errors).toHaveLength(1);
          expect(failed.sessionsProcessed).toBe(0);
          expect(await current()).toMatchObject({ status: "failed", recordCount: 1, lastRecordHash: before.lastRecordHash });
          writeJsonlSession(sessionPath, [first, next]);
          const retry = await orchestrateReflection(config, { session: sessionPath, io });
          expect(retry.errors).toEqual([]);
          expect(retry.sessionsProcessed).toBe(1);
          expect((await current())?.recordCount).toBe(2);
        });
      });
    });
  });

  test.each(["first read", "unreadable first read", "continuation"])(
    "defers a malformed JSONL %s and reflects the repaired transcript from its saved boundary",
    async (scenario) => {
      await withIsolatedHome(async env => {
        const sessionPath = path.join(env.home, "sessions", "torn.jsonl");
        const first = { role: "user", content: "PREFIX: inspect how the delivery worker records its progress during a restart." };
        const boundary = { role: "assistant", content: "BOUNDARY: the delivery worker writes an acknowledgment after the job succeeds." };
        const recovered = { role: "user", content: "RECOVERED: investigate whether an interrupted job can lose the acknowledgment." };
        const tail = { role: "assistant", content: "TAIL: the worker now replays the interrupted job before accepting new deliveries." };
        const full = [first, boundary, recovered, tail];
        writeJsonlSession(sessionPath, full.slice(0, 2));
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
          validationEnabled: false, semanticSearchEnabled: false,
        });
        const readEntry = async () => {
          const log = new ProcessedLog(expandPath(getProcessedLogPath()));
          await log.load();
          return log.get(sessionPath);
        };
        const prompts: string[] = [];
        await withEnv({ CASS_MEMORY_LLM: "none" }, () => withLlmShim({
          reflector: prompt => { prompts.push(prompt); return { deltas: [] }; },
        }, async io => {
          const run = () => orchestrateReflection(config, { session: sessionPath, io });
          if (scenario === "continuation") expect((await run()).errors).toEqual([]);
          const prior = await readEntry();
          prompts.length = 0;

          const broken = '{"role":"assistant","content":"A truncated JSONL line long enough to be read as plain text';
          // Damage the old boundary on the continuation and a new turn on the first read.
          const brokenIndex = scenario === "continuation" ? 1 : 2;
          writeFileSync(sessionPath, scenario === "unreadable first read" ? broken :
            full.map((record, i) => i === brokenIndex ? broken : JSON.stringify(record)).join("\n"));
          const failed = await run();
          expect(failed.errors).toHaveLength(1);
          expect(failed.errors[0]).toContain("Incomplete JSONL transcript");
          expect(failed.sessionsProcessed).toBe(0);
          expect(prompts).toEqual([]);
          const saved = await readEntry();
          expect(saved?.status).toBe("failed");
          expect(saved?.recordCount).toBe(prior?.recordCount);
          expect(saved?.lastRecordHash).toBe(prior?.lastRecordHash);

          writeJsonlSession(sessionPath, full);
          const retry = await run();
          expect(retry.errors).toEqual([]);
          expect(retry.sessionsProcessed).toBe(1);
          expect(prompts.join("\n")).toContain("RECOVERED:");
          expect(prompts.join("\n")).toContain("TAIL:");
          if (scenario === "continuation") expect(prompts.join("\n")).not.toContain("PREFIX:");
          else expect(prompts.join("\n")).toContain("PREFIX:");
          expect((await readEntry())?.recordCount).toBe(4);

          prompts.length = 0;
          expect((await run()).sessionsProcessed).toBe(0);
          expect(prompts).toEqual([]);
        }));
      });
    },
  );

  test.each(["invalid JSON first read", "invalid JSON forced reread", "missing JSONL forced reread"])(
    "defers %s when only the text export is available and resumes after recovery",
    async scenario => {
      await withIsolatedHome(async env => {
        const force = scenario !== "invalid JSON first read";
        const extension = scenario === "missing JSONL forced reread" ? ".jsonl" : ".json";
        const sessionPath = path.join(env.home, "sessions", `structured-recovery${extension}`);
        const unavailablePath = `${sessionPath}.temporarily-unavailable`;
        const first = { role: "user", content: "PREFIX: inspect whether the shipping worker preserves its committed delivery progress." };
        const next = { role: "assistant", content: "RECOVERED: the shipping worker now retains its delivery progress across interrupted exports." };
        const later = { role: "user", content: "CONTINUATION: verify the next delivery uses the repaired exporter and retains the original evidence." };
        mkdirSync(path.dirname(sessionPath), { recursive: true });
        const writeSession = (records: Array<{ role: string; content: string }>) => {
          writeFileSync(sessionPath, extension === ".json"
            ? JSON.stringify({ messages: records })
            : records.map(record => JSON.stringify(record)).join("\n") + "\n");
        };
        writeSession([first]);
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
        // A text-capable exporter must not hide unavailable structured evidence.
        const cassPath = await makeCassStub(env.home, {
          export: "TEXT_ONLY_EXPORT: the delivery investigation produced readable prose but its complete records are temporarily unavailable.",
        });
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath,
          validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
        });
        const readEntry = async () => {
          const log = new ProcessedLog(expandPath(getProcessedLogPath()));
          await log.load();
          return log.get(sessionPath);
        };
        const prompts: string[] = [];
        await withEnv({ CASS_MEMORY_LLM: "none" }, () => withLlmShim({
          reflector: prompt => { prompts.push(prompt); return { deltas: [] }; },
        }, async io => {
          const run = (force = false) => orchestrateReflection(config, { session: sessionPath, force, io });
          if (force) expect((await run()).errors).toEqual([]);
          const prior = await readEntry();
          if (force) expect(prior?.recordCount).toBe(1);
          const beforePlaybook = readFileSync(env.playbookPath, "utf8");
          prompts.length = 0;

          if (extension === ".jsonl") renameSync(sessionPath, unavailablePath);
          else writeFileSync(sessionPath, '{"messages":[{"role":"user","content":"A truncated JSON archive with enough text for reflection');
          const failed = await run(force);
          expect(failed.errors).toHaveLength(1);
          expect(failed.errors[0]).toContain("Failed to export session records");
          expect(failed.sessionsProcessed).toBe(0);
          expect(prompts).toEqual([]);
          expect(readFileSync(env.playbookPath, "utf8")).toBe(beforePlaybook);
          const saved = await readEntry();
          expect(saved?.status).toBe("failed");
          expect(saved?.recordCount).toBe(prior?.recordCount);
          expect(saved?.lastRecordHash).toBe(prior?.lastRecordHash);

          if (extension === ".jsonl") renameSync(unavailablePath, sessionPath);
          writeSession([first, next]);
          const recovered = await run();
          expect(recovered.errors).toEqual([]);
          expect(recovered.sessionsProcessed).toBe(1);
          expect(prompts.join("\n")).toContain("RECOVERED:");
          if (force) expect(prompts.join("\n")).not.toContain("PREFIX:");
          else expect(prompts.join("\n")).toContain("PREFIX:");
          expect((await readEntry())?.recordCount).toBe(2);

          prompts.length = 0;
          writeSession([first, next, later]);
          const continued = await run();
          expect(continued.errors).toEqual([]);
          expect(continued.sessionsProcessed).toBe(1);
          expect(prompts.join("\n")).toContain("CONTINUATION:");
          expect(prompts.join("\n")).not.toContain("RECOVERED:");
          expect((await readEntry())?.recordCount).toBe(3);
        }));
      });
    },
  );

  test("genuinely text-only transcripts remain reflectable without structured records", async () => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const sessionPath = path.join(env.home, "session.md");
      writeFileSync(sessionPath, "# Debugging session\nThe integration build passed after regenerating the schema before compilation.\n");
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, maxReflectorIterations: 1,
      });
      await withEnv({ CASS_MEMORY_LLM: "none" }, () => withLlmShim({ reflector: { deltas: [] } }, async io => {
        const result = await orchestrateReflection(config, { session: sessionPath, io });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(1);
      }));
    });
  });

  test("a failed continuation retains its watermark and retries without double feedback or counters", async () => {
    await withIsolatedHome(async env => {
      const oldRule = createBullet({ id: "b-old111", content: "Check parser diagnostics before rewriting token handling." });
      const newRule = createBullet({ id: "b-new222", content: "Validate new transport frames against their declared lengths." });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([oldRule, newRule])));
      const sessionPath = path.join(env.home, "sessions", "continuation-fails.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "OLDTURN investigate the parser failure and inspect its diagnostics before changing code." },
        { role: "assistant", content: "// [cass: helpful b-old111] - the original diagnostics identified the parser defect" },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, embeddingModel: "none",
      });
      const readEntry = async () => {
        const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
        await ledger.load();
        return ledger.get(sessionPath);
      };
      const proposal = { type: "add" as const, bullet: {
        content: "Reject transport frames whose payload length differs from the declared header.", category: "testing",
      } };
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [] } }, async io => {
          expect((await orchestrateReflection(config, { session: sessionPath, io })).errors).toEqual([]);
        });
        const prior = (await readEntry())!;
        expect(prior.recordCount).toBe(2);
        const before = readFileSync(env.playbookPath, "utf-8");
        appendJsonl(sessionPath, [
          { role: "user", content: "NEWTURN now inspect the incoming transport frame and validate its header length." },
          { role: "assistant", content: "// [cass: helpful b-new222] - the new header check found truncated payloads" },
        ]);
        let failCalls = 0;
        await withLlmShim({ reflector: prompt => {
          expect(prompt).not.toContain("OLDTURN");
          if (++failCalls > 1) throw new Error("invalid_api_key: continuation pass failed");
          return { deltas: [proposal] };
        } }, async io => {
          const failed = await orchestrateReflection(config, { session: sessionPath, io });
          expect(failed.errors).toHaveLength(1);
          expect(failed.sessionsProcessed).toBe(0);
          expect(failed.deltasGenerated).toBe(0);
          expect(failed.failedSessions?.[0]?.proposedDeltas).toHaveLength(1);
        });
        expect(readFileSync(env.playbookPath, "utf-8")).toBe(before);
        expect(await readEntry()).toMatchObject({
          status: "failed", failures: 1, recordCount: prior.recordCount,
          lastRecordHash: prior.lastRecordHash, processedAt: prior.processedAt,
        });

        let retryCalls = 0;
        await withLlmShim({ reflector: prompt => {
          expect(prompt).not.toContain("OLDTURN");
          return { deltas: ++retryCalls === 1 ? [proposal] : [] };
        } }, async io => {
          const recovered = await orchestrateReflection(config, { session: sessionPath, io });
          expect(recovered.errors).toEqual([]);
          expect(recovered.failedSessions).toBeUndefined();
          expect(recovered.sessionsProcessed).toBe(1);
          expect((await readEntry())?.recordCount).toBe(4);
          expect((await readEntry())?.status).toBeUndefined();
          const saved = readPlaybook(env.playbookPath);
          expect(saved.bullets.filter((b: PlaybookBullet) => b.content === proposal.bullet.content)).toHaveLength(1);
          for (const id of [oldRule.id, newRule.id]) {
            const rule = saved.bullets.find((b: PlaybookBullet) => b.id === id);
            expect(rule.helpfulCount).toBe(1);
            expect(rule.feedbackEvents).toHaveLength(1);
          }
          expect(saved.metadata.totalReflections).toBe(2);
          expect(saved.metadata.totalSessionsProcessed).toBe(2);
          const stable = readFileSync(env.playbookPath, "utf-8");
          const rerun = await orchestrateReflection(config, { session: sessionPath, io });
          expect(rerun.errors).toEqual([]);
          expect(rerun.sessionsProcessed).toBe(0);
          expect(readFileSync(env.playbookPath, "utf-8")).toBe(stable);
          expect(retryCalls).toBe(2);
        });
      });
    });
  });

  test("a mixed batch commits complete sessions and retains failed proposals separately", async () => {
    await withWorkspaceReflection(async f => {
      f.config.maxReflectorIterations = 3;
      writeFileSync(f.env.configPath, JSON.stringify(f.config));
      const failedPath = f.session("later-pass-fails", f.alpha, "// [cass: helpful b-aaa111] - alpha check passed");
      const healthyPath = f.session("complete-session", f.beta, "// [cass: helpful b-aaa111] - beta check passed");
      f.discover([{ path: failedPath, workspace: f.alpha }, { path: healthyPath, workspace: f.beta }]);
      const before = readFileSync(f.alphaPath, "utf-8");
      const counts = new Map<string, number>();
      const result = await f.run(prompt => {
        const failed = prompt.includes("ALPHA_ONLY");
        const key = failed ? failedPath : healthyPath;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        if (failed && count > 1) throw new Error("invalid_api_key: alpha continuation failed");
        return { deltas: count > 1 ? [] : [{ type: "add", bullet: {
          content: failed ? "Inspect the alpha journal before replaying database migrations." : "Validate beta archive checksums before extracting deployment bundles.",
          category: "testing", scope: "workspace",
        } }] };
      });
      expect(result.errors).toHaveLength(1);
      expect(result.sessionsProcessed).toBe(1);
      expect(result.deltasGenerated).toBe(2); // completed rule plus its inline feedback
      expect(result.failedSessions).toHaveLength(1);
      expect(result.failedSessions?.[0]?.sessionPath).toBe(failedPath);
      expect(result.failedSessions?.[0]?.proposedDeltas).toHaveLength(1);
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(before);
      const beta = readPlaybook(f.betaPath);
      expect(beta.bullets.some((b: PlaybookBullet) => b.content.includes("beta archive"))).toBe(true);
      expect(beta.bullets.find((b: PlaybookBullet) => b.id === "b-aaa111").helpfulCount).toBe(1);
      expect(readPlaybook(f.env.playbookPath).metadata.totalSessionsProcessed).toBe(1);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      expect(ledger.get(failedPath)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(failedPath)?.recordCount).toBeUndefined();
      expect(ledger.has(healthyPath)).toBe(true);
    });
  });

  test("a failure after grading discards the session's entire staged change set", async () => {
    await withWorkspaceReflection(async f => {
      const sessionPath = f.session("post-grading-failure", f.beta,
        "All tests passed. // [cass: helpful b-aaa111] - integration checks worked\nUsed b-bbb222 to verify deployment readiness successfully.");
      const globalBefore = readFileSync(f.env.playbookPath, "utf-8");
      const repoBefore = readFileSync(f.betaPath, "utf-8");
      const result = await f.run({ deltas: [{ type: "add", bullet: {
        content: "Check binary package signatures before promoting a beta release.", category: "testing", scope: "workspace",
      } }] }, {
        session: sessionPath,
        onProgress: event => {
          if (event.phase === "session_done") throw new Error("progress consumer failed after grading");
        },
      });
      expect(result.errors).toHaveLength(1);
      expect(result.sessionsProcessed).toBe(0);
      expect(result.deltasGenerated).toBe(0);
      expect(result.failedSessions?.[0]?.proposedDeltas).toHaveLength(1);
      expect(readFileSync(f.env.playbookPath, "utf-8")).toBe(globalBefore);
      expect(readFileSync(f.betaPath, "utf-8")).toBe(repoBefore);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      expect(ledger.get(sessionPath)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(sessionPath)?.recordCount).toBeUndefined();
      expect(ledger.getPendingOutcomeEntries()).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
describe("orchestrateReflection durable whole-record windows", () => {
  type WindowFixture = {
    env: TestEnv;
    sessionPath: string;
    records: Array<{ role: string; content: string }>;
    config: Config;
    entry: () => Promise<ProcessedEntry | undefined>;
    counts: () => number[];
  };

  async function withRecordBacklog(run: (fixture: WindowFixture) => Promise<void>) {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-window111", content: "Inspect the parser diagnostics before changing its grammar." }),
        createBullet({ id: "b-window222", content: "Check transport frame lengths before decoding their payload." }),
      ])));
      const filler = "Explain this verification step. ".repeat(140);
      const records = [
        { role: "user", content: `FIRST_WINDOW investigate the parser requirements. ${filler}` },
        { role: "assistant", content: `// [cass: helpful b-window111] - the parser diagnostics located the problem\n${filler}` },
        { role: "user", content: `SECOND_WINDOW investigate the transport requirements. ${filler}` },
        { role: "assistant", content: `// [cass: helpful b-window222] - the frame check identified the invalid payload\n${filler}` },
      ];
      const sessionPath = path.join(env.home, "sessions", "bounded.jsonl");
      writeJsonlSession(sessionPath, records);
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, embeddingModel: "none",
        maxReflectorIterations: 1, reflectSessionMaxChars: 10_000,
      });
      const entry = async () => {
        const log = new ProcessedLog(expandPath(getProcessedLogPath()));
        await log.load();
        return log.get(sessionPath);
      };
      const counts = () => ["b-window111", "b-window222"].map(id =>
        readPlaybook(env.playbookPath).bullets.find((bullet: PlaybookBullet) => bullet.id === id).helpfulCount);
      await withEnv({ CASS_MEMORY_LLM: "none" }, () => run({ env, sessionPath, records, config, entry, counts }));
    });
  }

  test.each(["truncation flag", "damaged JSONL"] as const)("drains the missing local tail after an export with %s without waiting for source growth", async scenario => {
    await withRecordBacklog(async f => {
      const partial = f.records.slice(0, 2);
      const exported = scenario === "truncation flag"
        ? JSON.stringify({ messages: partial, _meta: { truncated: true } })
        : partial.map(record => JSON.stringify(record)).join("\n") + '\n{"role":"assistant","content":"unfinished';
      f.config.cassPath = await makeCassStub(f.env.home, {
        export: exported,
        timeline: JSON.stringify({ groups: [{ date: "2026-01-01", sessions: [
          { path: f.sessionPath, agent: "codex", messageCount: f.records.length },
        ] }] }),
      });
      const originalSource = readFileSync(f.sessionPath, "utf8");
      const prompts: string[] = [];
      await withLlmShim({ reflector: prompt => { prompts.push(prompt); return { deltas: [] }; } }, async io => {
        const first = await orchestrateReflection(f.config, { maxSessions: 1, io });
        expect(first.errors).toEqual([]);
        expect(first.sessionsProcessed).toBe(1);
        expect(await f.entry()).toMatchObject({ recordCount: 2, totalRecordCount: 4, messageCount: 4 });
        expect(first.pendingSessions).toEqual([{
          sessionPath: f.sessionPath, processedRecords: 2, totalRecords: 4, pendingRecords: 2,
        }]);
        expect(f.counts()).toEqual([1, 0]);
        expect(prompts.join("\n")).toContain("FIRST_WINDOW");
        expect(prompts.join("\n")).not.toContain("SECOND_WINDOW");

        prompts.length = 0;
        const next = await orchestrateReflection(f.config, { maxSessions: 1, io });
        expect(next.errors).toEqual([]);
        expect(next.sessionsProcessed).toBe(1);
        expect(next.pendingSessions).toBeUndefined();
        expect(await f.entry()).toMatchObject({ recordCount: 4, totalRecordCount: 4, messageCount: 4 });
        expect(f.counts()).toEqual([1, 1]);
        expect(prompts.join("\n")).toContain("SECOND_WINDOW");
        expect(prompts.join("\n")).not.toContain("FIRST_WINDOW");
        expect(readFileSync(f.sessionPath, "utf8")).toBe(originalSource);

        prompts.length = 0;
        const replay = await orchestrateReflection(f.config, { maxSessions: 1, io });
        expect(replay.errors).toEqual([]);
        expect(replay.sessionsProcessed).toBe(0);
        expect(prompts).toEqual([]);
        expect(f.counts()).toEqual([1, 1]);
      });
    });
  });

  test.each(["first read", "continuation"] as const)("keeps a partial local export retryable during %s until complete source recovery", async phase => {
    await withRecordBacklog(async f => {
      const prompts: string[] = [];
      await withLlmShim({ reflector: prompt => { prompts.push(prompt); return { deltas: [] }; } }, async io => {
        if (phase === "continuation") {
          expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).errors).toEqual([]);
          expect(await f.entry()).toMatchObject({ recordCount: 2, totalRecordCount: 4 });
        }
        const prior = await f.entry();
        const beforePlaybook = readFileSync(f.env.playbookPath, "utf8");
        const beforeDiaries = readdirSync(f.env.diaryDir);
        const beforeCounts = f.counts();
        const unavailable = `${f.sessionPath}.temporarily-unavailable`;
        renameSync(f.sessionPath, unavailable);
        f.config.reflectSessionMaxChars = 100_000;
        f.config.cassPath = await makeCassStub(f.env.home, {
          export: JSON.stringify({ messages: f.records.slice(0, 3), truncated: true }),
          timeline: JSON.stringify({ groups: [{ date: "2026-01-01", sessions: [
            { path: f.sessionPath, agent: "codex", messageCount: f.records.length },
          ] }] }),
        });
        prompts.length = 0;
        const failed = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(failed.errors).toHaveLength(1);
        expect(failed.errors[0]).toContain("Failed to export session records");
        expect(failed.sessionsProcessed).toBe(0);
        expect(failed.deltasGenerated).toBe(0);
        expect(prompts).toEqual([]);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(beforePlaybook);
        expect(readdirSync(f.env.diaryDir)).toEqual(beforeDiaries);
        const saved = await f.entry();
        expect(saved?.status).toBe("failed");
        expect(saved?.recordCount).toBe(prior?.recordCount);
        expect(saved?.lastRecordHash).toBe(prior?.lastRecordHash);
        expect(f.counts()).toEqual(beforeCounts);

        // The exporter is still incomplete. Restoring the complete original
        // must recover through automatic discovery without a forced replay.
        renameSync(unavailable, f.sessionPath);
        const recovered = await orchestrateReflection(f.config, { maxSessions: 1, io });
        expect(recovered.errors).toEqual([]);
        expect(recovered.sessionsProcessed).toBe(1);
        expect(recovered.pendingSessions).toBeUndefined();
        expect(await f.entry()).toMatchObject({ recordCount: 4, totalRecordCount: 4 });
        expect((await f.entry())?.status).toBeUndefined();
        expect(f.counts()).toEqual([1, 1]);
        expect(prompts.join("\n")).toContain("SECOND_WINDOW");
        if (phase === "continuation") expect(prompts.join("\n")).not.toContain("FIRST_WINDOW");
        else expect(prompts.join("\n")).toContain("FIRST_WINDOW");
        prompts.length = 0;
        expect((await orchestrateReflection(f.config, { maxSessions: 1, io })).sessionsProcessed).toBe(0);
        expect(prompts).toEqual([]);
        expect(f.counts()).toEqual([1, 1]);
      });
    });
  });

  test.each([false, true])("drains unchanged source without grading later records early (later failure: %s)", async failLater => {
    await withRecordBacklog(async f => {
      const prompts: string[] = [];
      await withLlmShim({ reflector: prompt => { prompts.push(prompt); return { deltas: [] }; } }, async io => {
        const first = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(first.errors).toEqual([]);
        expect(first.sessionsProcessed).toBe(1);
        expect(first.pendingSessions).toEqual([{
          sessionPath: f.sessionPath, processedRecords: 2, totalRecords: 4, pendingRecords: 2,
        }]);
        expect(await f.entry()).toMatchObject({ recordCount: 2, totalRecordCount: 4 });
        expect(prompts.join("\n")).toContain("FIRST_WINDOW");
        expect(prompts.join("\n")).not.toContain("SECOND_WINDOW");
        expect(f.counts()).toEqual([1, 0]);
      });
      const prior = (await f.entry())!;
      if (failLater) {
        await withLlmShim({ reflector: prompt => {
          expect(prompt).toContain("SECOND_WINDOW");
          expect(prompt).not.toContain("FIRST_WINDOW");
          throw new Error("invalid_api_key: transient failure in the next source window");
        } }, async io => {
          const failed = await orchestrateReflection(f.config, { maxSessions: 1, io });
          expect(failed.errors).toHaveLength(1);
          expect(failed.sessionsProcessed).toBe(0);
          expect(failed.pendingSessions?.[0]?.pendingRecords).toBe(2);
        });
        expect(await f.entry()).toMatchObject({
          recordCount: 2, totalRecordCount: 4, lastRecordHash: prior.lastRecordHash, status: "failed",
        });
        expect(f.counts()).toEqual([1, 0]);
      }
      prompts.length = 0;
      await withLlmShim({ reflector: prompt => { prompts.push(prompt); return { deltas: [] }; } }, async io => {
        // No transcript append and no working cass index: the durable backlog
        // itself supplies discovery, even after its timeline entry ages out.
        const next = await orchestrateReflection(f.config, { maxSessions: 1, io });
        expect(next.errors).toEqual([]);
        expect(next.sessionsProcessed).toBe(1);
        expect(next.pendingSessions).toBeUndefined();
        expect(await f.entry()).toMatchObject({ recordCount: 4, totalRecordCount: 4 });
        expect((await f.entry())?.status).toBeUndefined();
        expect(prompts.join("\n")).toContain("SECOND_WINDOW");
        expect(prompts.join("\n")).not.toContain("FIRST_WINDOW");
        expect(f.counts()).toEqual([1, 1]);
        const callCount = prompts.length;
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).sessionsProcessed).toBe(0);
        expect(prompts).toHaveLength(callCount);
        expect(f.counts()).toEqual([1, 1]);
      });
    });
  });

  test("dry runs leave the cursor intact and forced replay grades only the unseen suffix", async () => {
    await withRecordBacklog(async f => {
      await withLlmShim({ reflector: { deltas: [] } }, async io => {
        await orchestrateReflection(f.config, { session: f.sessionPath, io });
        const before = readFileSync(f.env.playbookPath, "utf8");
        const saved = await f.entry();
        const preview = await orchestrateReflection(f.config, { session: f.sessionPath, dryRun: true, io });
        expect(preview.errors).toEqual([]);
        expect(await f.entry()).toEqual(saved);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(before);
      });
      const prompts: string[] = [];
      await withLlmShim({ reflector: prompt => { prompts.push(prompt); return { deltas: [] }; } }, async io => {
        const replay = await orchestrateReflection(f.config, { session: f.sessionPath, force: true, io });
        expect(replay.errors).toEqual([]);
        expect(prompts.join("\n")).toContain("FIRST_WINDOW");
        expect(prompts.join("\n")).toContain("SECOND_WINDOW");
        expect(replay.pendingSessions).toBeUndefined();
        expect(f.counts()).toEqual([1, 1]);
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, force: true, io })).errors).toEqual([]);
        expect(f.counts()).toEqual([1, 1]);
      });
    });
  });

  test.each(["boundary changed", "earlier record changed", "code case changed", "literal whitespace changed", "pending tail removed"])("preserves unfinished progress when %s", async change => {
    await withRecordBacklog(async f => {
      f.records[1]!.content += '\nconst header = "X-Cache-Key"; const token = "a  b";';
      writeJsonlSession(f.sessionPath, f.records);
      let reflectorCalls = 0;
      await withLlmShim({ reflector: () => { reflectorCalls++; return { deltas: [] }; } }, async io => {
        await orchestrateReflection(f.config, { session: f.sessionPath, io });
        const saved = (await f.entry())!;
        const beforePlaybook = readFileSync(f.env.playbookPath, "utf8");
        const callsBeforeRewrite = reflectorCalls;
        const changed = change === "pending tail removed" ? f.records.slice(0, 2)
          : f.records.map((record, index) => {
            if (change === "earlier record changed" && index === 0) return { ...record, content: "The beginning of this session now describes a different investigation." };
            if (index !== 1) return record;
            if (change === "code case changed") return { ...record, content: record.content.replace("X-Cache-Key", "x-cache-key") };
            if (change === "literal whitespace changed") return { ...record, content: record.content.replace('"a  b"', '"a b"') };
            return change === "boundary changed" ? { ...record, content: "The transcript was replaced with different evidence." } : record;
          });
        writeJsonlSession(f.sessionPath, changed);
        const failed = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(failed.errors[0]).toContain("Unfinished transcript was rewritten");
        expect(failed.sessionsProcessed).toBe(0);
        expect(reflectorCalls).toBe(callsBeforeRewrite);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(beforePlaybook);
        expect(saved.recordPrefixHash).toMatch(/^[a-f0-9]{64}$/);
        expect(await f.entry()).toMatchObject({
          status: "failed", recordCount: 2, totalRecordCount: 4, lastRecordHash: saved.lastRecordHash,
          recordPrefixHash: saved.recordPrefixHash,
        });
        expect(f.counts()).toEqual([1, 0]);
        writeJsonlSession(f.sessionPath, f.records);
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).errors).toEqual([]);
        expect((await f.entry())?.recordCount).toBe(4);
        expect(f.counts()).toEqual([1, 1]);
        const callsAfterResume = reflectorCalls;
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).sessionsProcessed).toBe(0);
        expect(reflectorCalls).toBe(callsAfterResume);
        expect(f.counts()).toEqual([1, 1]);
      });
    });
  });

  test("resumes the same source after JSON keys are reordered without inventing new feedback", async () => {
    await withRecordBacklog(async f => {
      const prompts: string[] = [];
      await withLlmShim({ reflector: prompt => { prompts.push(prompt); return { deltas: [] }; } }, async io => {
        const first = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(first.errors).toEqual([]);
        expect((await f.entry())?.recordCount).toBe(2);
        expect(f.counts()).toEqual([1, 0]);
        writeJsonlSession(f.sessionPath, f.records.map(record => ({ content: record.content, role: record.role })));
        prompts.length = 0;
        const resumed = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(resumed.errors).toEqual([]);
        expect(resumed.sessionsProcessed).toBe(1);
        expect((await f.entry())?.recordCount).toBe(4);
        expect(prompts.join("\n")).toContain("SECOND_WINDOW");
        expect(prompts.join("\n")).not.toContain("FIRST_WINDOW");
        expect(f.counts()).toEqual([1, 1]);
        writeJsonlSession(f.sessionPath, f.records);
        prompts.length = 0;
        const replay = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(replay.errors).toEqual([]);
        expect(replay.sessionsProcessed).toBe(0);
        expect(prompts).toEqual([]);
        expect(f.counts()).toEqual([1, 1]);
      });
    });
  });

  test("upgrades an unchanged legacy watermark without replay, then protects its full prefix", async () => {
    await withRecordBacklog(async f => {
      f.config.reflectSessionMaxChars = 20_000;
      let reflectorCalls = 0;
      await withLlmShim({ reflector: () => { reflectorCalls++; return { deltas: [] }; } }, async io => {
        const first = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(first.errors).toEqual([]);
        expect((await f.entry())?.recordCount).toBe(4);
        expect(f.counts()).toEqual([1, 1]);
        const saved = (await f.entry())!;
        const legacy = new ProcessedLog(expandPath(getProcessedLogPath()));
        await legacy.append({ ...saved, recordPrefixHash: undefined });
        expect((await f.entry())?.recordPrefixHash).toBeUndefined();
        const beforePlaybook = readFileSync(f.env.playbookPath, "utf8");
        const callsBeforeUpgrade = reflectorCalls;
        const unchanged = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(unchanged.errors).toEqual([]);
        expect(unchanged.sessionsProcessed).toBe(0);
        expect(reflectorCalls).toBe(callsBeforeUpgrade);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(beforePlaybook);
        expect((await f.entry())?.recordPrefixHash).toMatch(/^[a-f0-9]{64}$/);

        const changed = f.records.map((record, index) => index === 0
          ? { ...record, content: record.content.replace("FIRST_WINDOW", "first_window") } : record);
        changed.push({ role: "assistant", content: "// [cass: helpful b-window111] - The parser diagnostic check was mentioned again after rewriting earlier source records." });
        writeJsonlSession(f.sessionPath, changed);
        const rewritten = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(rewritten.errors).toEqual([]);
        expect(rewritten.sessionsProcessed).toBe(0);
        expect(reflectorCalls).toBe(callsBeforeUpgrade);
        expect((await f.entry())?.recordCount).toBe(5);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(beforePlaybook);
        expect(f.counts()).toEqual([1, 1]);

        appendJsonl(f.sessionPath, [{ role: "assistant", content: "// [cass: helpful b-window222] - A newly appended transport verification found a different frame length defect." }]);
        const next = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(next.errors).toEqual([]);
        expect(next.sessionsProcessed).toBe(1);
        expect((await f.entry())?.recordCount).toBe(6);
        expect(f.counts()).toEqual([1, 2]);
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).sessionsProcessed).toBe(0);
        expect(f.counts()).toEqual([1, 2]);
      });
    });
  });

  test("redacts the complete transcript before slicing at a durable boundary", async () => {
    await withRecordBacklog(async f => {
      f.records[1]!.content += "\nBEGIN_WINDOW_SECRET private-head-value";
      f.records[2]!.content = "private-tail-value END_WINDOW_SECRET\n" + f.records[2]!.content;
      f.config.sanitization = { ...f.config.sanitization, extraPatterns: ["BEGIN_WINDOW_SECRET[\\s\\S]*?END_WINDOW_SECRET"] };
      writeJsonlSession(f.sessionPath, f.records);
      await withLlmShim({ reflector: prompt => {
        expect(prompt).not.toMatch(/private-head-value|private-tail-value/);
        return { deltas: [] };
      } }, async io => {
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).errors).toEqual([]);
        expect((await f.entry())?.recordCount).toBe(2);
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).errors).toEqual([]);
        expect((await f.entry())?.recordCount).toBe(4);
        expect(f.counts()).toEqual([1, 1]);
      });
    });
  });

  test.each(["first", "final"] as const)("reflects and grades a short %s record window before advancing its cursor", async position => {
    await withRecordBacklog(async f => {
      const annotation = "// [cass: helpful b-window222]";
      const shortSource = `[assistant] ${annotation}`;
      expect(shortSource.length).toBeLessThan(50);
      const oversized = "OVERSIZED_WINDOW_START " + "Inspect every source detail. ".repeat(400) + " OVERSIZED_WINDOW_END";
      expect(oversized.length).toBeGreaterThan(f.config.reflectSessionMaxChars);
      const shortRecord = { role: "assistant", content: annotation };
      const longRecord = { role: "user", content: oversized };
      writeJsonlSession(f.sessionPath, position === "first" ? [shortRecord, longRecord] : [longRecord, shortRecord]);

      const sources: string[] = [];
      await withLlmShim({ reflector: prompt => {
        sources.push(prompt.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!);
        return { deltas: [] };
      } }, async io => {
        const first = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(first.errors).toEqual([]);
        expect(first.sessionsProcessed).toBe(1);
        expect(first.pendingSessions).toEqual([{
          sessionPath: f.sessionPath, processedRecords: 1, totalRecords: 2, pendingRecords: 1,
        }]);
        expect(await f.entry()).toMatchObject({ recordCount: 1, totalRecordCount: 2 });
        expect(sources.join("")).toContain(position === "first" ? shortSource : oversized);
        expect(sources.join("")).not.toContain(position === "first" ? oversized : shortSource);
        expect(f.counts()).toEqual(position === "first" ? [0, 1] : [0, 0]);

        sources.length = 0;
        const next = await orchestrateReflection(f.config, { maxSessions: 1, io });
        expect(next.errors).toEqual([]);
        expect(next.sessionsProcessed).toBe(1);
        expect(next.pendingSessions).toBeUndefined();
        expect(await f.entry()).toMatchObject({ recordCount: 2, totalRecordCount: 2 });
        expect(sources.join("")).toContain(position === "first" ? oversized : shortSource);
        expect(sources.join("")).not.toContain(position === "first" ? shortSource : oversized);
        expect(f.counts()).toEqual([0, 1]);
        const feedback = readPlaybook(f.env.playbookPath).bullets
          .find((bullet: PlaybookBullet) => bullet.id === "b-window222").feedbackEvents;
        expect(feedback).toHaveLength(1);
        expect(feedback[0].transcriptEvidenceKeys).toHaveLength(1);

        sources.length = 0;
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).sessionsProcessed).toBe(0);
        expect(sources).toEqual([]);
        expect(f.counts()).toEqual([0, 1]);
      });
    });
  });

  test.each(["helpful", "harmful"] as const)("preserves explicit %s feedback from a complete short session exactly once", async verdict => {
    await withRecordBacklog(async f => {
      const annotation = `// [cass: ${verdict} b-window222]`;
      expect(`[assistant] ${annotation}`.length).toBeLessThan(50);
      writeJsonlSession(f.sessionPath, [{ role: "assistant", content: annotation }]);
      let calls = 0;
      await withLlmShim({ reflector: () => { calls++; return { deltas: [] }; } }, async io => {
        const result = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(1);
        expect(result.autoOutcome?.inlineFeedbackDeltas).toBe(1);
        expect(await f.entry()).toMatchObject({ recordCount: 1, totalRecordCount: 1 });
        const savedRule = () => readPlaybook(f.env.playbookPath).bullets
          .find((bullet: PlaybookBullet) => bullet.id === "b-window222");
        expect(savedRule().helpfulCount).toBe(verdict === "helpful" ? 1 : 0);
        expect(savedRule().harmfulCount).toBe(verdict === "harmful" ? 1 : 0);
        const feedback = savedRule().feedbackEvents;
        expect(feedback).toHaveLength(1);
        expect(feedback[0]).toMatchObject({ type: verdict, sessionPath: f.sessionPath });
        expect(feedback[0].transcriptEvidenceKeys).toHaveLength(1);

        const unchanged = readFileSync(f.env.playbookPath, "utf8");
        const replay = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(replay.errors).toEqual([]);
        expect(replay.sessionsProcessed).toBe(0);
        expect(calls).toBe(1);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(unchanged);
        const forced = await orchestrateReflection(f.config, { session: f.sessionPath, force: true, io });
        expect(forced.errors).toEqual([]);
        expect(savedRule().feedbackEvents).toEqual(feedback);
      });
    });
  });

  test.each(["tool output", "unknown rule", "redacted annotation"] as const)("does not treat short %s as explicit feedback", async source => {
    await withRecordBacklog(async f => {
      const ruleId = source === "unknown rule" ? "b-missing1" : "b-window222";
      const role = source === "tool output" ? "tool" : "assistant";
      const annotation = `// [cass: helpful ${ruleId}]`;
      expect(`[${role}] ${annotation}`.length).toBeLessThan(50);
      writeJsonlSession(f.sessionPath, [{ role, content: annotation }]);
      if (source === "redacted annotation") {
        f.config.sanitization = { ...f.config.sanitization, extraPatterns: ["b-window222"] };
      }
      let calls = 0;
      await withLlmShim({ reflector: () => { calls++; return { deltas: [] }; } }, async io => {
        const result = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(0);
        expect(result.deltasGenerated).toBe(0);
        expect(calls).toBe(0);
        expect(f.counts()).toEqual([0, 0]);
        expect(await f.entry()).toMatchObject({ recordCount: 1, totalRecordCount: 1 });
        expect(readPlaybook(f.env.playbookPath).bullets.every((bullet: PlaybookBullet) =>
          bullet.feedbackEvents.length === 0)).toBe(true);
      });
    });
  });

  test("keeps oversized records complete and makes progress through metadata-only records", async () => {
    await withRecordBacklog(async f => {
      const oversized = "OVERSIZED_START " + "Review every source detail. ".repeat(1200) + " OVERSIZED_END";
      const records = [
        { type: "session_meta", payload: { cwd: f.env.home } },
        { role: "user", content: oversized },
        { type: "session_meta", payload: { cwd: f.env.home } },
        { role: "user", content: "PENDING_TAIL explain the final independent verification that completed this investigation." },
      ];
      writeFileSync(f.sessionPath, records.map(record => JSON.stringify(record)).join("\n") + "\n");
      const prompts: string[] = [];
      await withLlmShim({ reflector: prompt => { prompts.push(prompt); return { deltas: [] }; } }, async io => {
        const first = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(first.errors).toEqual([]);
        expect(first.pendingSessions?.[0]).toMatchObject({ processedRecords: 3, totalRecords: 4, pendingRecords: 1 });
        const source = prompts.map(prompt => prompt.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!);
        expect(source.length).toBeGreaterThan(1);
        expect(source.every(part => part.length <= 20_000)).toBe(true);
        expect(source.join("")).toContain(oversized);
        expect(source.join("")).not.toContain("PENDING_TAIL");
        prompts.length = 0;
        expect((await orchestrateReflection(f.config, { session: f.sessionPath, io })).errors).toEqual([]);
        expect(prompts.join("\n")).toContain("PENDING_TAIL");
        expect((await f.entry())?.recordCount).toBe(4);
      });
    });
  });

  test("recovers a committed window and its pending suffix without repeating feedback or model work", async () => {
    await withRecordBacklog(async f => {
      let calls = 0;
      await withLlmShim({ reflector: () => { calls++; return { deltas: [] }; } }, async io => {
        const fault = spyOn(ProcessedLog.prototype, "appendCommittedBatch").mockImplementation(async () => {
          throw new Error("interrupted bounded-window acknowledgement");
        });
        try {
          await expect(orchestrateReflection(f.config, { session: f.sessionPath, io })).rejects.toThrow("interrupted bounded-window acknowledgement");
        } finally {
          fault.mockRestore();
        }
        expect(calls).toBe(1);
        const recovered = await orchestrateReflection(f.config, { session: f.sessionPath, io });
        expect(recovered.errors).toEqual([]);
        expect(recovered.recoveredCommits).toHaveLength(1);
        expect(recovered.pendingSessions?.[0]).toMatchObject({ processedRecords: 2, pendingRecords: 2 });
        expect(calls).toBe(1);
        expect(f.counts()).toEqual([1, 0]);
        expect((await orchestrateReflection(f.config, { maxSessions: 1, io })).errors).toEqual([]);
        expect(calls).toBe(2);
        expect(f.counts()).toEqual([1, 1]);
        expect((await f.entry())?.recordCount).toBe(4);
      });
    });
  });
});

// #85: incremental re-reflection of grown sessions, bounded retry, --force
// #81: project-scoped rules from the session's workspace
// ---------------------------------------------------------------------------

function appendJsonl(sessionPath: string, lines: Array<Record<string, unknown>>): void {
  const existing = readFileSync(sessionPath, "utf-8");
  writeFileSync(sessionPath, existing + lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function feedbackDeltas(deltas: any[] | undefined): string[] {
  return (deltas || [])
    .filter((d) => d.type === "helpful" || d.type === "harmful")
    .map((d) => `${d.type}:${d.bulletId}`)
    .sort();
}

describe("grounded model feedback", () => {
  test.each(["global", "workspace", "deferred"] as const)(
    "a %s lesson cannot vote for itself across ledgers, but later use can reinforce it", async mode => {
      await withIsolatedHome(async env => {
        const project = mode === "workspace";
        const root = path.join(env.home, "project");
        expect(Bun.spawnSync(["git", "init", "--quiet", root]).exitCode).toBe(0);
        const target = project ? path.join(root, ".cass", "playbook.yaml") : env.playbookPath;
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
        if (project) {
          mkdirSync(path.dirname(target), { recursive: true });
          writeFileSync(target, yaml.stringify(createTestPlaybook([])));
        }
        const session = path.join(env.home, "sessions", "origin-evidence.jsonl");
        const first = "The signature check identified a damaged release archive before extraction.";
        const next = "Checking the signature caught a different corrupted archive on the next release.";
        writeJsonlSession(session, [{ role: "assistant", cwd: root, content: first }]);
        const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
          embeddingModel: "none", projectRuleRouting: "repo", maxReflectorIterations: 1 });
        writeFileSync(env.configPath, JSON.stringify(config));
        const content = "Verify release archive signatures before extracting their contents.";
        const scope = project ? "workspace" as const : "global" as const;
        const proposal = (quote: string) => ({ type: "add" as const, evidence: [quote],
          bullet: { content, scope, category: "release" } });
        const learned = () => {
          const rules = (readPlaybook(target).bullets as PlaybookBullet[]).filter(rule => rule.content === content);
          expect(rules).toHaveLength(1);
          return rules[0]!;
        };
        await withEnv({ CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: undefined }, async () => {
          if (mode === "deferred") {
            const initial = await orchestrateReflection(config, { session });
            expect(initial.errors).toEqual([]);
            expect(initial.deferredSessions).toHaveLength(1);
          }
          await withLlmShim({ reflector: { deltas: [proposal(first)] } }, async io => {
            const created = await orchestrateReflection(config, { session, io });
            expect(created.errors).toEqual([]);
            expect(created.sessionsProcessed).toBe(1);
            const origin = learned().creationEvidenceKeys;
            expect(origin).toHaveLength(1);
            expect(origin![0]).toMatch(/^te1:[0-9a-f]{64}$/);
            expect(learned().feedbackEvents).toEqual([]);
            const replay = await orchestrateReflection(config, { session, workspace: root, io });
            expect(replay.errors).toEqual([]);
            expect(replay.sessionsProcessed).toBe(1);
            expect(learned()).toMatchObject({ creationEvidenceKeys: origin, helpfulCount: 0, harmfulCount: 0,
              feedbackEvents: [], state: "draft" });
          });
          appendJsonl(session, [{ role: "assistant", cwd: root, content: next }]);
          await withLlmShim({ reflector: { deltas: [proposal(next)] } }, async io => {
            for (const workspace of [root, undefined]) {
              const resumed = await orchestrateReflection(config, { session, workspace, io });
              expect(resumed.errors).toEqual([]);
              expect(resumed.sessionsProcessed).toBe(1);
              const rule = learned();
              expect(rule.helpfulCount).toBe(1);
              expect(rule.feedbackEvents).toHaveLength(1);
              expect(rule.feedbackEvents[0]!.transcriptEvidenceKeys).toHaveLength(1);
              expect(rule.feedbackEvents[0]!.transcriptEvidenceKeys).not.toEqual(rule.creationEvidenceKeys);
            }
          });
        });
      });
    },
  );

  test.each([false, true])("inferred use cannot be regraded across ledgers or restored after undo (undo=%s)", async undo => {
    await withIsolatedHome(async env => {
      mkdirSync(path.join(env.home, ".git"), { recursive: true });
      const rule = createBullet({ id: "b-inferred123", content: "Validate generated schemas before deployment.",
        helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));
      const firstQuote = "Schema verification caught a missing field before the first deployment.";
      const nextQuote = "Schema verification caught an incompatible enum value before the next deployment.";
      const sessionPath = path.join(env.home, "sessions", "inferred-use.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", cwd: env.home, content: "Review the generated schema and validate the deployment carefully." },
        { role: "assistant", cwd: env.home, content: firstQuote },
      ]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 1 });
      writeFileSync(env.configPath, JSON.stringify(config));
      const readRule = () => (readPlaybook(env.playbookPath).bullets as PlaybookBullet[]).find(bullet => bullet.id === rule.id)!;
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [{ type: "helpful", bulletId: rule.id, evidence: [firstQuote] }] } }, async io => {
          const first = await orchestrateReflection(config, { session: sessionPath, io });
          expect(first.errors).toEqual([]);
          expect(first.sessionsProcessed).toBe(1);
        });
        expect(readRule().helpfulCount).toBe(1);
        const originalKeys = readRule().feedbackEvents[0].transcriptEvidenceKeys!;
        expect(originalKeys).toHaveLength(1);
        expect(readFileSync(sessionPath, "utf8")).not.toContain(rule.id);
        if (undo) {
          const log = spyOn(console, "log").mockImplementation(() => {});
          try { await undoCommand(rule.id, { feedback: true, yes: true, json: true }); }
          finally { log.mockRestore(); }
          expect(readRule().feedbackEvents).toEqual([]);
          expect(readRule().retractedFeedbackKeys).toEqual(expect.arrayContaining(originalKeys));
        }
        // The workspace ledger has never seen this transcript. A changed
        // provider verdict must still recognize the original observation.
        let calls = 0;
        await withLlmShim({ reflector: () => {
          calls++;
          return { deltas: [{ type: "harmful", bulletId: rule.id, reason: "wrong_context", evidence: [firstQuote] }] };
        } }, async io => {
          const repeated = await orchestrateReflection(config, { session: sessionPath, workspace: env.home, io });
          expect(repeated.errors).toEqual([]);
          expect(repeated.sessionsProcessed).toBe(1);
        });
        expect(calls).toBe(1);
        expect(readRule().helpfulCount).toBe(undo ? 0 : 1);
        expect(readRule().harmfulCount).toBe(0);
        appendJsonl(sessionPath, [{ role: "assistant", cwd: env.home, content: nextQuote }]);
        await withLlmShim({ reflector: { deltas: [{ type: "helpful", bulletId: rule.id, evidence: [nextQuote] }] } }, async io => {
          const next = await orchestrateReflection(config, { session: sessionPath, workspace: env.home, io });
          expect(next.errors).toEqual([]);
          expect(next.sessionsProcessed).toBe(1);
        });
        expect(readRule().helpfulCount).toBe(undo ? 1 : 2);
        expect(readRule().feedbackEvents.at(-1)?.transcriptEvidenceKeys).toHaveLength(1);
        expect(readRule().feedbackEvents.at(-1)?.transcriptEvidenceKeys).not.toEqual(originalKeys);
      });
    });
  });

  test("an invented model judgment cannot become generic outcome feedback or duplicate reinforcement", async () => {
    await withIsolatedHome(async env => {
      const content = "Validate generated schemas before deployment.";
      const id = "b-grounded123";
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id, content, helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] }),
      ])));
      const quote = `Following ${id}, schema verification caught the incompatible field and all tests passed. Perfect!`;
      const sessionPath = path.join(env.home, "sessions", "unverified-judgment.jsonl");
      writeJsonlSession(sessionPath, [{ role: "assistant", content: quote }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 1 });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [
          { type: "harmful", bulletId: id, reason: "caused_bug", evidence: ["Schema checking caused the release to fail."] },
          { type: "add", bullet: { content, category: "testing" }, evidence: [quote] },
        ] } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.autoOutcome?.feedbackApplied ?? 0).toBe(0);
        });
      });
      expect(readPlaybook(env.playbookPath).bullets[0]).toMatchObject({ helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
    });
  });

  test.each(["source privacy", "prompt budget"] as const)("rejected feedback for a rule withheld by %s cannot become a generic vote or stop independent learning", async reason => {
    await withIsolatedHome(async env => {
      const id = "b-withheld123";
      const content = reason === "source privacy"
        ? "Use PRIVATE_RULE_TEXT to check release requirements."
        : "Verify the original migration constraints before deployment. ".repeat(500);
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id, content, helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] }),
      ])));
      const quote = `Following ${id}, the release checks passed and every test passed. Perfect, thanks!`;
      const sessionPath = path.join(env.home, "sessions", "withheld-feedback.jsonl");
      writeJsonlSession(sessionPath, [{ role: "assistant", content: quote }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 3,
        ...(reason === "source privacy" ? { sanitization: { ...createTestConfig().sanitization, extraPatterns: ["PRIVATE_RULE_TEXT"] } } : {}),
      });
      const learned = "Record release manifest checksums alongside their verification results.";
      let calls = 0;
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: prompt => {
          calls++;
          expect(prompt).not.toContain(content);
          if (calls === 1) return { deltas: [{ type: "harmful", bulletId: id, reason: "wrong_context", evidence: [quote] }] };
          if (calls === 2) return { deltas: [{ type: "add", bullet: { content: learned, category: "release" }, evidence: [] }] };
          return { deltas: [] };
        } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.feedbackAbstentions).toEqual([expect.objectContaining({ bulletId: id })]);
          expect(result.autoOutcome?.feedbackApplied ?? 0).toBe(0);
        });
      });
      expect(calls).toBe(3);
      const rules = readPlaybook(env.playbookPath).bullets as PlaybookBullet[];
      expect(rules.find(rule => rule.id === id)).toMatchObject({ helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
      expect(rules.find(rule => rule.content === learned)).toMatchObject({ state: "draft", helpfulCount: 0 });
    });
  });

  test("grounded duplicate proposals reinforce while unquoted proposals remain drafts without extra votes", async () => {
    await withIsolatedHome(async env => {
      const grounded = "Validate generated schemas before deployment.";
      const ungrounded = "Record deployment approvals beside the release manifest.";
      const novel = "Inspect database restore logs before accepting a restored backup.";
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-grounded123", content: grounded, category: "testing", helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-unquoted123", content: ungrounded, category: "release", helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const quote = "Checking the generated schema caught an incompatible field before deployment.";
      const sessionPath = path.join(env.home, "sessions", "duplicate-proposals.jsonl");
      writeJsonlSession(sessionPath, [{ role: "assistant", content: quote }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 1 });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [
          { type: "add", bullet: { content: grounded, category: "testing" }, evidence: [quote] },
          { type: "add", bullet: { content: ungrounded, category: "release" }, evidence: [] },
          { type: "add", bullet: { content: novel, category: "database" }, evidence: [] },
        ] } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
        });
      });
      const rules = readPlaybook(env.playbookPath).bullets as PlaybookBullet[];
      expect(rules.find(bullet => bullet.id === "b-grounded123")?.helpfulCount).toBe(1);
      expect(rules.find(bullet => bullet.id === "b-grounded123")?.feedbackEvents[0]?.transcriptEvidenceKeys).toHaveLength(1);
      expect(rules.find(bullet => bullet.id === "b-unquoted123")?.feedbackEvents).toEqual([]);
      expect(rules.find(bullet => bullet.content === novel)).toMatchObject({ state: "draft", helpfulCount: 0, feedbackEvents: [] });
    });
  });

  test("tool-only model quotations abstain while explicit inline feedback remains authoritative", async () => {
    await withIsolatedHome(async env => {
      const id = "b-toolproof123";
      const rule = createBullet({ id, content: "Validate generated schemas before deployment.", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([rule])));
      const quote = "Schema validation worked for every release.";
      const sessionPath = path.join(env.home, "sessions", "tool-quotation.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Investigate the schema validator and inspect its previous results carefully." },
        { role: "tool", content: quote },
        { role: "assistant", content: `// [cass: harmful ${id}] - the generated schema was outdated for this deployment` },
      ]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 1 });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [{ type: "helpful", bulletId: id, evidence: [quote] }] } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.autoOutcome?.inlineFeedbackDeltas).toBe(1);
          expect(result.feedbackAbstentions).toEqual([expect.objectContaining({ bulletId: id })]);
        });
      });
      const saved = readPlaybook(env.playbookPath).bullets[0];
      expect(saved).toMatchObject({ helpfulCount: 0, harmfulCount: 1 });
      expect(saved.feedbackEvents).toHaveLength(1);
      expect(saved.feedbackEvents[0].transcriptEvidenceKeys).toHaveLength(1);
    });
  });

  test.each([false, true])("tool quotations cannot borrow conversational authority from another occurrence (separate parts=%s)", async separateParts => {
    await withIsolatedHome(async env => {
      const id = "b-partproof123";
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id, content: "Validate generated schemas before deployment.", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] }),
      ])));
      const quote = "Schema validation found the missing field before the deployment.";
      const sessionPath = path.join(env.home, "sessions", "tool-copy.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "assistant", content: quote },
        ...(separateParts ? [{ role: "user", content: "Inspect the next independent source details carefully.\n".repeat(600) }] : []),
        { role: "tool", content: `TOOL_RECORD_ONLY ${quote}` },
      ]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 1, diaryMaxInputChars: 10_000 });
      let calls = 0;
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: prompt => {
          calls++;
          const source = prompt.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!;
          return { deltas: source.includes("TOOL_RECORD_ONLY")
            ? [{ type: "helpful", bulletId: id, evidence: [quote] }] : [] };
        } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.feedbackAbstentions).toEqual([expect.objectContaining({ bulletId: id })]);
        });
      });
      if (separateParts) expect(calls).toBeGreaterThan(1);
      else expect(calls).toBe(1);
      expect(readPlaybook(env.playbookPath).bullets[0]).toMatchObject({ helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
    });
  });

  test.each(["session", "rule source"] as const)("keeps exact provider quotations attributable after repeated %s redaction", async owner => {
    await withIsolatedHome(async env => {
      const id = "b-privateproof123";
      const sourcePolicy = path.join(env.home, "archived-project");
      mkdirSync(path.join(sourcePolicy, ".git"), { recursive: true });
      mkdirSync(path.join(sourcePolicy, ".cass"), { recursive: true });
      const extraPatterns = ["SOURCE_PRIVATE", "REDACTED"];
      writeFileSync(path.join(sourcePolicy, ".cass", "config.json"), JSON.stringify({ sanitization: { extraPatterns } }));
      const archivedSession = path.join(sourcePolicy, "original.jsonl");
      writeJsonlSession(archivedSession, [{ role: "assistant", cwd: sourcePolicy, content: "Prior schema verification established the reusable validation procedure." }]);
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id, content: "Validate generated schemas before deployment.", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [],
          sourceSessions: owner === "rule source" ? [archivedSession] : [] }),
      ])));
      const sessionPath = path.join(env.home, "sessions", "private-proof.jsonl");
      writeJsonlSession(sessionPath, [{ role: "assistant", content: "The SOURCE_PRIVATE schema check caught an invalid field before deployment." }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 1,
        ...(owner === "session" ? { sanitization: { ...createTestConfig().sanitization, extraPatterns } } : {}),
      });
      // Context construction resolves rule-source policies before the first
      // transcript render, so both policy owners participate in all three passes.
      const quote = "The [[[REDACTED]]] schema check caught an invalid field before deployment.";
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: prompt => {
          const source = prompt.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!;
          expect(source).toContain(quote);
          expect(source).not.toContain("SOURCE_PRIVATE");
          return { deltas: [{ type: "helpful", bulletId: id, evidence: [quote] }] };
        } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.feedbackAbstentions).toBeUndefined();
        });
      });
      const saved = readPlaybook(env.playbookPath).bullets[0];
      expect(saved.helpfulCount).toBe(1);
      expect(saved.feedbackEvents).toHaveLength(1);
      expect(saved.feedbackEvents[0].transcriptEvidenceKeys).toHaveLength(1);
    });
  });

  test("reports an abstention for a model judgment from a purely tool source", async () => {
    await withIsolatedHome(async env => {
      const id = "b-onlytool123";
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id, content: "Validate generated schemas before deployment.", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] }),
      ])));
      const quote = "The tool claims schema verification caught an incompatible field before the final deployment.";
      const sessionPath = path.join(env.home, "sessions", "only-tool.jsonl");
      writeJsonlSession(sessionPath, [{ role: "tool", content: quote }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
        embeddingModel: "none", maxReflectorIterations: 1 });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [{ type: "harmful", bulletId: id, reason: "wrong_context", evidence: [quote] }] } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          expect(result.feedbackAbstentions).toEqual([expect.objectContaining({ bulletId: id })]);
        });
      });
      expect(readPlaybook(env.playbookPath).bullets[0]).toMatchObject({ helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
    });
  });
});

describe("orchestrateReflection incremental sessions (#85)", () => {
  for (const recordCount of [undefined, 2]) {
    const kind = recordCount === undefined ? "marker" : "watermark";
    test.skipIf(process.platform === "win32")(`session identity retains a legacy alias ${kind} without rewriting historical feedback`, async () => {
      await withIsolatedHome(async env => {
        const sessionPath = path.join(env.home, "sessions", "legacy-alias.jsonl");
        writeJsonlSession(sessionPath, [
          { role: "user", content: "A previously reflected exporter session with important historical evidence." },
          { role: "assistant", content: "// [cass: helpful b-alias123] - the fixture checks helped" },
        ]);
        const alias = path.join(env.home, "legacy-session-link.jsonl");
        symlinkSync(sessionPath, alias);
        const historical = createTestFeedbackEvent("helpful", { sessionPath: alias });
        writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
          createBullet({ id: "b-alias123", content: "Verify the exporter with fixtures.",
            helpfulCount: 1, feedbackEvents: [historical] }),
        ])));
        const logPath = expandPath(getProcessedLogPath());
        await new ProcessedLog(logPath).append({
          sessionPath: alias, processedAt: historical.timestamp, deltasGenerated: 1,
          recordCount,
        });
        const originalLog = readFileSync(logPath, "utf8");
        const originalPlaybook = readFileSync(env.playbookPath, "utf8");
        const config = createTestConfig({
          playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
          validationEnabled: false, semanticSearchEnabled: false,
        });
        await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
          await withLlmShim({ reflector: () => { throw new Error("A recorded legacy alias must not be reflected again."); } }, async io => {
            for (const address of [alias, realpathSync(sessionPath)]) {
              const unchanged = await orchestrateReflection(config, { session: address, io });
              expect(unchanged.errors).toEqual([]);
              expect(unchanged.sessionsProcessed).toBe(0);
              expect(readFileSync(logPath, "utf8")).toBe(originalLog);
              expect(readFileSync(env.playbookPath, "utf8")).toBe(originalPlaybook);
            }
          });
        });
      });
    });
  }

  test.skipIf(process.platform === "win32")("session identity refuses conflicting historical aliases before processing", async () => {
    await withIsolatedHome(async env => {
      const sessionPath = path.join(env.home, "sessions", "ambiguous-alias.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Review the exporter after the requirements changed during this session." },
        { role: "assistant", content: "The fixtures and their expected results have both changed." },
      ]);
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-alias123", content: "Preserve historical feedback until its source can be determined." }),
      ])));
      const logPath = expandPath(getProcessedLogPath());
      const ledger = new ProcessedLog(logPath);
      for (const recordCount of [1, 2]) {
        const alias = path.join(env.home, `ambiguous-link-${recordCount}.jsonl`);
        symlinkSync(sessionPath, alias);
        await ledger.append({ sessionPath: alias, processedAt: now(), deltasGenerated: 0, recordCount });
      }
      const originalLog = readFileSync(logPath, "utf8");
      const originalPlaybook = readFileSync(env.playbookPath, "utf8");
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false,
      });
      let providerCalls = 0;
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: () => { providerCalls++; return { deltas: [] }; } }, async io => {
          await expect(orchestrateReflection(config, { session: realpathSync(sessionPath), io }))
            .rejects.toThrow("Multiple historical session aliases");
        });
      });
      expect(providerCalls).toBe(0);
      expect(readFileSync(logPath, "utf8")).toBe(originalLog);
      expect(readFileSync(env.playbookPath, "utf8")).toBe(originalPlaybook);
    });
  });

  for (const alias of ["relative path", "symbolic link"] as const) {
    test.skipIf(alias === "symbolic link" && process.platform === "win32")(
      `session identity preserves feedback across global/workspace replay through a ${alias}`,
      async () => {
        await withIsolatedHome(async env => {
          const historical = createTestFeedbackEvent("helpful", {
            sessionPath: "historical/session.jsonl", context: "Retain the original provenance.",
          });
          writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
            createBullet({ id: "b-alias123", content: "Validate the exporter using deterministic fixtures.",
              helpfulCount: 1, harmfulCount: 0, feedbackEvents: [historical] }),
            createBullet({ id: "b-model123", content: "Review parser assumptions before changing the implementation.",
              helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] }),
          ])));
          const sessionPath = path.join(env.home, "sessions", "one.jsonl");
          const transcript = [
            { role: "user", content: "Refactor the exporter and check its behavior with deterministic fixtures." },
            { role: "assistant", content: "The exporter checks passed. Reviewing parser assumptions caught the changed token format.\n// [cass: helpful b-alias123] - the fixtures helped" },
          ];
          writeJsonlSession(sessionPath, transcript);
          const canonical = realpathSync(sessionPath);
          const linked = path.join(env.home, "linked-session.jsonl");
          if (alias === "symbolic link") symlinkSync(sessionPath, linked);
          const address = alias === "relative path" ? path.relative(env.home, sessionPath) : linked;
          const config = createTestConfig({
            playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
            validationEnabled: false, semanticSearchEnabled: false,
          });
          const saved = () => readPlaybook(env.playbookPath).bullets as PlaybookBullet[];

          await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
            await withLlmShim({ reflector: { deltas: [{ type: "helpful", bulletId: "b-model123", evidence: ["Reviewing parser assumptions caught the changed token format."] }] } }, async io => {
              const first = await orchestrateReflection(config, { session: address, io });
              expect(first.errors).toEqual([]);
              expect(first.sessionsProcessed).toBe(1);

              // A different processed-log namespace still sees the exact same
              // transcript: changing the address must not create new evidence.
              const replay = await orchestrateReflection(config, { session: canonical, workspace: env.home, io });
              expect(replay.errors).toEqual([]);
              expect(replay.sessionsProcessed).toBe(1);
              expect(saved().map(bullet => bullet.helpfulCount)).toEqual([2, 1]);
              expect(saved()[0]!.feedbackEvents[0]).toEqual(historical);
              expect(saved()[0]!.feedbackEvents.slice(1).map(event => event.sessionPath)).toEqual([canonical]);
              expect(saved()[1]!.feedbackEvents.map(event => event.sessionPath)).toEqual([canonical]);
              for (const workspace of [undefined, env.home]) {
                const ledger = new ProcessedLog(expandPath(getProcessedLogPath(workspace)));
                await ledger.load();
                expect(ledger.get(canonical)?.recordCount).toBe(2);
              }

              const again = await orchestrateReflection(config, { session: address, io });
              expect(again.errors).toEqual([]);
              expect(again.sessionsProcessed).toBe(0);
              const forced = await orchestrateReflection(config, { session: address, force: true, io });
              expect(forced.errors).toEqual([]);
              expect(forced.sessionsProcessed).toBe(1);
              expect(saved().map(bullet => bullet.helpfulCount)).toEqual([2, 1]);

              appendJsonl(sessionPath, [
                { role: "user", content: "Check the changed exporter requirements in this new continuation." },
                { role: "assistant", content: "The old fixture rule was misleading here.\n// [cass: harmful b-alias123] - changed requirements" },
              ]);
              const grown = await orchestrateReflection(config, { session: address, io });
              expect(grown.errors).toEqual([]);
              expect(grown.sessionsProcessed).toBe(1);
              expect(saved()[0]!.harmfulCount).toBe(1);
              const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
              await ledger.load();
              expect(ledger.get(canonical)?.recordCount).toBe(4);

              // Equal text in a genuinely different transcript is independent
              // evidence, and historical provenance stays untouched.
              const distinct = path.join(env.home, "sessions", "two.jsonl");
              writeJsonlSession(distinct, transcript);
              const independent = await orchestrateReflection(config, { session: distinct, io });
              expect(independent.errors).toEqual([]);
              expect(independent.sessionsProcessed).toBe(1);
              expect(saved().map(bullet => bullet.helpfulCount)).toEqual([3, 2]);
              expect(saved()[0]!.feedbackEvents[0]).toEqual(historical);
            });
          });
        });
      },
    );
  }

  test.skipIf(process.platform === "win32")("session identity resumes a failed legacy alias from its watermark when given only the real path", async () => {
    await withIsolatedHome(async env => {
      const sessionPath = path.join(env.home, "sessions", "failed-alias.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "OLD_ALIAS: the exporter was checked in an earlier successful pass." },
        { role: "assistant", content: "The old fixture guidance worked for that version." },
        { role: "user", content: "NEW_ALIAS: review the revised exporter requirements carefully." },
        { role: "assistant", content: "// [cass: harmful b-alias123] - the requirements have changed" },
      ]);
      const alias = path.join(env.home, "failed-session-link.jsonl");
      symlinkSync(sessionPath, alias);
      const historical = createTestFeedbackEvent("helpful", { sessionPath: alias });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-alias123", content: "Check exporter requirements against the fixtures.",
          helpfulCount: 1, harmfulCount: 0, feedbackEvents: [historical] }),
      ])));
      const logPath = expandPath(getProcessedLogPath());
      await new ProcessedLog(logPath).append({
        sessionPath: alias, processedAt: historical.timestamp, deltasGenerated: 1,
        recordCount: 2, status: "failed", failures: 3, lastFailureAt: now(),
      });
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false,
      });
      let calls = 0;
      const diarySpy = spyOn(diaryModule, "generateDiaryFromContent");
      try {
        await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
          await withLlmShim({ reflector: () => {
            calls++;
            return { deltas: [] };
          } }, async io => {
            const canonical = realpathSync(sessionPath);
            const retried = await orchestrateReflection(config, { session: canonical, io });
            expect(retried.errors).toEqual([]);
            expect(retried.sessionsProcessed).toBe(1);
            expect(calls).toBe(1);
            expect(diarySpy).toHaveBeenCalledTimes(1);
            const diaryInput = diarySpy.mock.calls[0]![1];
            expect(diaryInput).not.toContain("OLD_ALIAS");
            expect(diaryInput).toContain("NEW_ALIAS");
            const ledger = new ProcessedLog(logPath);
            await ledger.load();
            expect(ledger.get(canonical)?.recordCount).toBe(4);
            expect(ledger.get(canonical)?.status).toBeUndefined();
            expect(ledger.get(alias)).toMatchObject({ status: "failed", failures: 3, recordCount: 2 });
            const bullet = readPlaybook(env.playbookPath).bullets[0];
            expect(bullet.helpfulCount).toBe(1);
            expect(bullet.harmfulCount).toBe(1);
            expect(bullet.feedbackEvents[0]).toEqual(historical);

            // The newer canonical record wins over the untouched historical
            // failed alias; the next invocation must not retry it again.
            const again = await orchestrateReflection(config, { session: canonical, io });
            expect(again.errors).toEqual([]);
            expect(again.sessionsProcessed).toBe(0);
            expect(calls).toBe(1);
          });
        });
      } finally {
        diarySpy.mockRestore();
      }
    });
  });

  test("a grown session reflects only the new turns; earlier feedback is not counted again", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const sessionPath = path.join(env.home, "sessions", "grows.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "OLDTURN please refactor the parser module carefully." },
        {
          role: "assistant",
          content: "Done. // [cass: helpful b-old1] - followed the parser rule",
        },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });

      const prompts: string[] = [];
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: (prompt: string) => {
              prompts.push(prompt);
              return { deltas: [] };
            },
          },
          async (io) => {
            const first = await orchestrateReflection(config, { session: sessionPath, io });
            expect(first.errors).toEqual([]);
            expect(first.sessionsProcessed).toBe(1);

            const log = new ProcessedLog(expandPath(getProcessedLogPath()));
            await log.load();
            expect(log.get(sessionPath)?.recordCount).toBe(2);

            // Nothing new: an explicit re-run is a no-op.
            const again = await orchestrateReflection(config, {
              session: sessionPath,
              io,
              dryRun: true,
            });
            expect(again.sessionsProcessed).toBe(0);
            expect(again.deltasGenerated).toBe(0);

            appendJsonl(sessionPath, [
              { role: "user", content: "NEWTURN now add tests for the tokenizer edge cases." },
              {
                role: "assistant",
                content: "Added. // [cass: harmful b-new1] - rule was outdated here",
              },
            ]);

            prompts.length = 0;
            const second = await orchestrateReflection(config, {
              session: sessionPath,
              io,
              dryRun: true,
            });
            expect(second.errors).toEqual([]);
            expect(second.sessionsProcessed).toBe(1);
            // Only the new turn's inline feedback; b-old1 is not re-counted.
            expect(feedbackDeltas(second.dryRunDeltas)).toEqual(["harmful:b-new1"]);
            expect(prompts.length).toBeGreaterThan(0);
            expect(prompts.join("\n")).not.toContain("OLDTURN");
            const evidence = prompts[0]!.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!;
            expect(evidence).toContain("NEWTURN");
            expect(evidence).toContain("records 3-4 only");
            expect(evidence).toContain("// [cass: harmful b-new1]");
            expect(evidence).not.toContain("b-old1");

            // Committed for real, the watermark advances to the new end.
            const committed = await orchestrateReflection(config, { session: sessionPath, io });
            expect(committed.sessionsProcessed).toBe(1);
            const log2 = new ProcessedLog(expandPath(getProcessedLogPath()));
            await log2.load();
            expect(log2.get(sessionPath)?.recordCount).toBe(4);
          },
        );
      });
    });
  });

  test("a rewritten transcript is not re-reflected (no double counting)", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-old1", content: "Verify the parser's behavior before changing its grammar." }),
      ])), "utf-8");
      const sessionPath = path.join(env.home, "sessions", "rewritten.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "First version of this session with enough content to reflect." },
        { role: "assistant", content: "// [cass: helpful b-old1] - fine" },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        let reflectorCalls = 0;
        await withLlmShim({ reflector: () => { reflectorCalls++; return { deltas: [] }; } }, async (io) => {
          const first = await orchestrateReflection(config, { session: sessionPath, io });
          expect(first.errors).toEqual([]);
          expect(first.sessionsProcessed).toBe(1);
          expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(1);
          const callsBeforeRewrite = reflectorCalls;
          const logPath = expandPath(getProcessedLogPath());
          const beforeLog = readFileSync(logPath, "utf-8");
          const beforePlaybook = readFileSync(env.playbookPath, "utf-8");
          writeJsonlSession(sessionPath, [
            { role: "user", content: "Completely different history after a compaction rewrite." },
            // Rewrite both an earlier record and the saved boundary; the
            // complete consumed prefix must keep these observations from replaying.
            { role: "assistant", content: "// [cass: helpful b-old1] - rewritten summary of the earlier observation" },
            // A long suffix ensures only the rewrite guard can skip this
            // pass; the complete-short-session noise filter cannot mask it.
            { role: "user", content: "A new turn after the rewritten history that is long enough to require reflection if the boundary were still intact." },
          ]);
          const outcome = await orchestrateReflection(config, {
            session: sessionPath,
            io,
            dryRun: true,
          });
          expect(outcome.errors).toEqual([]);
          expect(outcome.sessionsProcessed).toBe(0);
          expect(feedbackDeltas(outcome.dryRunDeltas)).toEqual([]);
          expect(reflectorCalls).toBe(callsBeforeRewrite);
          expect(readFileSync(logPath, "utf-8")).toBe(beforeLog);
          expect(readFileSync(env.playbookPath, "utf-8")).toBe(beforePlaybook);

          const refreshed = await orchestrateReflection(config, { session: sessionPath, io });
          expect(refreshed.errors).toEqual([]);
          expect(refreshed.sessionsProcessed).toBe(0);
          expect(reflectorCalls).toBe(callsBeforeRewrite);
          expect(readFileSync(env.playbookPath, "utf-8")).toBe(beforePlaybook);
          const log = new ProcessedLog(logPath);
          await log.load();
          expect(log.get(sessionPath)).toMatchObject({ recordCount: 3, totalRecordCount: 3 });
          const original = readPlaybook(env.playbookPath).bullets[0];
          expect(original.helpfulCount).toBe(1);
          expect(original.feedbackEvents).toHaveLength(1);
        });
      });
    });
  });

  test("--force re-reflects the whole transcript but grades only turns not graded before", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const sessionPath = path.join(env.home, "sessions", "forced.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "OLDTURN a long enough request to be worth reflecting on." },
        { role: "assistant", content: "// [cass: helpful b-old1] - fine" },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });
      const prompts: string[] = [];
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          { reflector: (prompt: string) => {
            prompts.push(prompt);
            return { deltas: [{ type: "helpful", bulletId: "b-fromreflector", evidence: ["OLDTURN a long enough request to be worth reflecting on."] }] };
          } },
          async (io) => {
            await orchestrateReflection(config, { session: sessionPath, io });
            prompts.length = 0;
            const forced = await orchestrateReflection(config, {
              session: sessionPath,
              io,
              force: true,
              dryRun: true,
            });
            expect(forced.sessionsProcessed).toBe(1);
            // Neither the old inline feedback nor reflector feedback is re-counted.
            expect(feedbackDeltas(forced.dryRunDeltas)).toEqual([]);
            expect(prompts.length).toBeGreaterThan(0);
            const evidence = prompts[0]!.split("<session_evidence>\n")[1]!.split("\n</session_evidence>")[0]!;
            expect(evidence).toContain("OLDTURN");
            expect(evidence).toContain("// [cass: helpful b-old1]");
            expect(evidence).not.toContain("Continuation of a session reflected earlier");
          },
        );
      });
    });
  });

  test.each([false, true])("forced extraction keeps new rules without rewarding old duplicate proposals (rewritten prefix: %s)", async rewrittenPrefix => {
    await withIsolatedHome(async env => {
      const oldInstruction = "Check parser diagnostics before modifying token precedence.";
      const learned = "Verify deployment archive signatures before extracting files.";
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-prior555", content: oldInstruction, category: "testing", scope: "global", helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-tail555", content: "Compare declared frame lengths with received payload bytes before decoding.", scope: "global", helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-check555", content: "Check payload checksums before parsing network frames.", scope: "global", helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const sessionPath = path.join(env.home, "sessions", "forced-proposals.jsonl");
      const records = [
        { role: "user", content: 'Inspect parser diagnostics and preserve the literal header value "X-Cache-Key" while investigating the request format.' },
        { role: "assistant", content: "The initial inspection records the request format and does not supply feedback about any memory instruction." },
      ];
      writeJsonlSession(sessionPath, records);
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        validationEnabled: false, semanticSearchEnabled: false, embeddingModel: "none", maxReflectorIterations: 1,
      });
      const bullets = () => readPlaybook(env.playbookPath).bullets as PlaybookBullet[];
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [] } }, async io => {
          expect((await orchestrateReflection(config, { session: sessionPath, io })).errors).toEqual([]);
        });
        expect(bullets().find(bullet => bullet.id === "b-prior555")!.feedbackEvents).toEqual([]);
        if (rewrittenPrefix) records[0]!.content = records[0]!.content.replace("X-Cache-Key", "x-cache-key");
        // The last previously reflected record stays unchanged in both cases.
        const fresh = "The payload checksum caught a corrupted network frame before parsing.";
        writeJsonlSession(sessionPath, [...records, {
          role: "assistant",
          content: "// [cass: helpful b-tail555] - The frame length check uncovered a newly received truncated response.",
        }, { role: "assistant", content: fresh }]);
        await withLlmShim({ reflector: { deltas: [
          { type: "add", bullet: { content: oldInstruction, category: "testing", scope: "global" }, evidence: [records[0]!.content] },
          { type: "add", bullet: { content: learned, category: "testing", scope: "global" } },
          { type: "helpful", bulletId: "b-prior555", evidence: [records[0]!.content] },
          { type: "helpful", bulletId: "b-check555", evidence: [fresh] },
        ] } }, async io => {
          const forced = await orchestrateReflection(config, { session: sessionPath, force: true, io });
          expect(forced.errors).toEqual([]);
          expect(forced.sessionsProcessed).toBe(1);
          expect(bullets().filter(bullet => bullet.content === learned)).toHaveLength(1);
          expect(bullets().find(bullet => bullet.id === "b-prior555")!).toMatchObject({ helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
          expect(bullets().find(bullet => bullet.id === "b-tail555")!).toMatchObject({ helpfulCount: rewrittenPrefix ? 0 : 1, harmfulCount: 0 });
          const learnedFeedback = bullets().find(bullet => bullet.content === learned)!.feedbackEvents;
          const checks = bullets().find(bullet => bullet.id === "b-check555")!.feedbackEvents;
          expect(checks).toHaveLength(rewrittenPrefix ? 0 : 1);
          if (!rewrittenPrefix) expect(checks[0]!.transcriptEvidenceKeys).toHaveLength(1);

          const replay = await orchestrateReflection(config, { session: sessionPath, force: true, io });
          expect(replay.errors).toEqual([]);
          expect(replay.sessionsProcessed).toBe(1);
          expect(bullets().filter(bullet => bullet.content === learned)).toHaveLength(1);
          expect(bullets().find(bullet => bullet.content === learned)!.feedbackEvents).toEqual(learnedFeedback);
          expect(bullets().find(bullet => bullet.id === "b-check555")!.feedbackEvents).toEqual(checks);
          expect(bullets().find(bullet => bullet.id === "b-prior555")!.helpfulCount).toBe(0);
          expect(bullets().find(bullet => bullet.id === "b-tail555")!.helpfulCount).toBe(rewrittenPrefix ? 0 : 1);
        });

        appendJsonl(sessionPath, [{ role: "assistant",
          content: "// [cass: helpful b-tail555] - A subsequent network capture revealed another truncated response after a fresh frame check." }]);
        await withLlmShim({ reflector: { deltas: [] } }, async io => {
          const next = await orchestrateReflection(config, { session: sessionPath, io });
          expect(next.errors).toEqual([]);
          expect(next.sessionsProcessed).toBe(1);
          expect(bullets().find(bullet => bullet.id === "b-prior555")!.helpfulCount).toBe(0);
          expect(bullets().find(bullet => bullet.id === "b-tail555")!.helpfulCount).toBe(rewrittenPrefix ? 1 : 2);
          expect((await orchestrateReflection(config, { session: sessionPath, io })).sessionsProcessed).toBe(0);
          expect(bullets().find(bullet => bullet.id === "b-tail555")!.helpfulCount).toBe(rewrittenPrefix ? 1 : 2);
        });
      });
    });
  });

  test("failures are recorded and counted; a success clears them", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const sessionPath = path.join(env.home, "sessions", "flaky.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "A session long enough to reach the reflector call path." },
        { role: "assistant", content: "Some answer text." },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });
      const readEntry = async () => {
        const log = new ProcessedLog(expandPath(getProcessedLogPath()));
        await log.load();
        return log.get(sessionPath);
      };
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ errors: { reflector: new Error("provider down") } }, async (io) => {
          await orchestrateReflection(config, { session: sessionPath, io });
          await orchestrateReflection(config, { session: sessionPath, io });
        });
        expect(await readEntry()).toMatchObject({ status: "failed", failures: 2 });
        expect((await readEntry())?.lastError).toContain("provider down");

        await withLlmShim({ reflector: { deltas: [] } }, async (io) => {
          const ok = await orchestrateReflection(config, { session: sessionPath, io });
          expect(ok.sessionsProcessed).toBe(1);
        });
        const entry = await readEntry();
        expect(entry?.status).toBeUndefined();
        expect(entry?.failures).toBeUndefined();
        expect(entry?.recordCount).toBe(2);
      });
    });
  });
});

describe("orchestrateReflection --force on a legacy entry (#85)", () => {
  test("a failed forced pass does not turn a processed legacy session into a retry", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const sessionPath = path.join(env.home, "sessions", "legacy.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Legacy session content long enough to reach the reflector." },
        { role: "assistant", content: "// [cass: helpful b-old1] - fine" },
      ]);
      const logPath = expandPath(getProcessedLogPath());
      await new ProcessedLog(logPath).append({ sessionPath, processedAt: now(), deltasGenerated: 0 });
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
      });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ errors: { reflector: new Error("provider down") } }, async (io) => {
          const outcome = await orchestrateReflection(config, {
            session: sessionPath,
            io,
            force: true,
          });
          expect(outcome.errors).toHaveLength(1);
        });
      });
      const log = new ProcessedLog(logPath);
      await log.load();
      expect(log.has(sessionPath)).toBe(true);
      expect(log.get(sessionPath)?.status).toBeUndefined();
    });
  });
});

describe("orchestrateReflection project-scoped rules (#81)", () => {
  function makeGitRepo(dir: string): string {
    mkdirSync(dir, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "--quiet", dir]).exitCode).toBe(0);
    return realpathSync(dir);
  }

  test("validates project rules against their source project before curation", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const repo = makeGitRepo(path.join(env.home, "source-project"));
      const other = makeGitRepo(path.join(env.home, "other-project"));
      const session = path.join(env.home, "sessions", "migration.jsonl");
      writeJsonlSession(session, [
        { role: "user", cwd: repo, content: "Refresh the archived invoice fixtures before running a local migration." },
      ]);
      const foreignFailures = Array.from({ length: 3 }, (_, i) => ({
        source_path: path.join(env.home, `other-${i}.jsonl`), workspace: other,
        agent: "stub", line_number: 1,
        snippet: "Refreshing every archived fixture corrupted unrelated records and the migration failed with invalid archived references.",
      }));
      const cassPath = await makeCassStub(env.home, { search: JSON.stringify(foreignFailures) });
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath,
        projectRuleRouting: "scoped", validationEnabled: true, maxReflectorIterations: 1,
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      await withEnv({ CASS_MEMORY_LLM: "none", CM_FORCE_CASS_SEARCH: "1" }, async () => {
        await withLlmShim({ reflector: { deltas: [
          { type: "add", bullet: { content: "Refresh invoice fixtures before running a local migration.",
            category: "workflow", scope: "workspace", workspace: other } },
          { type: "add", bullet: { content: "Refresh every archived fixture before any database migration.",
            category: "workflow", scope: "global" } },
        ] } }, async (io) => {
          const validatorCalls: string[] = [];
          const validatingIO: LLMIO = {
            ...io,
            generateObject: async <T>(request: any) => {
              if (!request.prompt.includes("<proposed_rule>")) return io.generateObject<T>(request);
              validatorCalls.push(request.prompt);
              return { object: {
                verdict: "REJECT", confidence: 0.95,
                reason: "Refreshing unrelated archived fixtures broke migrations in the other project.",
                evidence: {
                  supporting: [],
                  contradicting: foreignFailures.map((hit, index) => `[${index + 1}] ${hit.snippet}`),
                },
                suggestedRefinement: null,
              } as T };
            },
          };
          const result = await orchestrateReflection(config, { session, io: validatingIO });
          expect(result.errors).toEqual([]);
          expect(result.deltasGenerated).toBe(1);
          expect(validatorCalls).toHaveLength(1);
          expect(validatorCalls[0]).toContain("<proposed_rule>\nRefresh every archived fixture before any database migration.");
          expect(validatorCalls[0]).toContain(foreignFailures[0].snippet);
        });
      });
      const saved = await loadPlaybook(env.playbookPath);
      expect(saved.bullets).toMatchObject([
        { content: "Refresh invoice fixtures before running a local migration.", workspace: repo, state: "draft" },
      ]);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      const learned = saved.bullets[0]!;
      expect(learned.validationHistory).toHaveLength(1);
      expect(learned.validationHistory?.[0]).toMatchObject({
        method: "history", sourceSession: session, sourceDiaryId: ledger.get(session)?.diaryId,
        sourceWorkspace: repo, suggestedState: "draft", evidence: [],
        rule: { content: learned.content, scope: "workspace", workspace: repo },
      });
      expect(learned.validationHistory?.[0]?.verdict).toBeUndefined();
      expect(validationMatchesRule(learned.validationHistory![0]!, learned)).toBe(true);
      expect(learned).toMatchObject({ helpfulCount: 0, feedbackEvents: [] });
    });
  });

  test("strong evidence activates only new rules without awarding feedback or reviving retired rules", async () => {
    await withIsolatedHome(async (env) => {
      const project = makeGitRepo(path.join(env.home, "project"));
      const repoPath = path.join(project, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(repoPath), { recursive: true });
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([])));
      const retiredText = "Use the legacy archival command for stale database rows.";
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-retired111", content: retiredText, deprecated: true, state: "retired", maturity: "deprecated" }),
      ])));
      const session = path.join(env.home, "sessions", "corroborated.jsonl");
      writeJsonlSession(session, [
        { role: "user", cwd: project, content: "Test the local invoice migration and verify the database transaction boundaries." },
      ]);
      const hits = Array.from({ length: 5 }, (_, index) => ({
        source_path: path.join(env.home, `prior-${index}.jsonl`), workspace: project,
        line_number: index + 7, agent: "stub", source_id: "local", conversation_id: index + 70,
        snippet: `Migration ${index + 1}: verified transaction boundaries before retrying database writes, ran the invoice fixture checker before migration, and used the legacy archival command for stale rows. All checks completed successfully.`,
      }));
      const cassPath = await makeCassStub(env.home, { search: JSON.stringify(hits) });
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath, projectRuleRouting: "repo",
        validationEnabled: true, maxReflectorIterations: 1,
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      const globalText = "Verify transaction boundaries before retrying database writes.";
      const projectText = "Run the invoice fixture checker before the migration command.";
      await withEnv({ CASS_MEMORY_LLM: "none", CM_FORCE_CASS_SEARCH: "1" }, async () => {
        await withLlmShim({ reflector: { deltas: [
          { type: "add", bullet: { content: globalText, category: "testing" } },
          { type: "add", bullet: { content: projectText, category: "testing", scope: "workspace" } },
          { type: "add", bullet: { content: retiredText, category: "testing" } },
        ] } }, async (io) => {
          const validatorRules: string[] = [];
          const validatingIO: LLMIO = {
            ...io,
            generateObject: async <T>(request: any) => {
              if (!request.prompt.includes("<proposed_rule>")) return io.generateObject<T>(request);
              const proposedRule = request.prompt.match(/<proposed_rule>\s*([\s\S]*?)\s*<\/proposed_rule>/)?.[1];
              expect([globalText, projectText, retiredText]).toContain(proposedRule);
              validatorRules.push(proposedRule);
              return { object: {
                verdict: "ACCEPT", confidence: 0.95,
                reason: "Five independent migrations explicitly followed this instruction and passed their checks.",
                evidence: {
                  supporting: hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`),
                  contradicting: [],
                },
                suggestedRefinement: null,
              } as T };
            },
          };
          const outcome = await orchestrateReflection(config, { session, io: validatingIO });
          expect(outcome.errors).toEqual([]);
          expect(validatorRules).toEqual([globalText, projectText, retiredText]);
        });
      });
      const global = (await loadPlaybook(env.playbookPath)).bullets;
      const local = (await loadPlaybook(repoPath)).bullets;
      const active = { state: "active", maturity: "candidate", lastValidatedAt: expect.any(String), helpfulCount: 0, feedbackEvents: [] };
      expect(global.find(b => b.content === globalText)).toMatchObject(active);
      expect(local.find(b => b.content === projectText)).toMatchObject(active);
      expect(global.filter(b => b.content === retiredText)).toMatchObject([{ id: "b-retired111", state: "retired" }]);
      expect(global.find(b => b.id === "b-retired111")?.validationHistory).toBeUndefined();
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      const sourceDiaryId = ledger.get(session)?.diaryId;
      expect(sourceDiaryId).toBeDefined();
      const diary = JSON.parse(readFileSync(path.join(env.diaryDir, `${sourceDiaryId}.json`), "utf8"));
      expect(diary.sessionPath).toBe(session);
      for (const [bullet, scope] of [
        [global.find(b => b.content === globalText)!, "global"],
        [local.find(b => b.content === projectText)!, "workspace"],
      ] as const) {
        expect(bullet.validationHistory).toHaveLength(1);
        const record = bullet.validationHistory![0]!;
        expect(record).toMatchObject({
          method: "history", sourceSession: session, sourceDiaryId, sourceWorkspace: project,
          verdict: "ACCEPT", confidence: 0.95, suggestedState: "active",
          rule: { content: bullet.content, scope, kind: bullet.kind, type: bullet.type, isNegative: bullet.isNegative },
          reason: "Five independent migrations explicitly followed this instruction and passed their checks.",
        });
        expect(record.rule.workspace).toBe(scope === "workspace" ? project : undefined);
        expect(record.evidence).toEqual(hits.map(hit => ({
          sessionPath: hit.source_path, lineNumber: hit.line_number, snippet: hit.snippet,
          origin: { kind: "local" }, sourceId: hit.source_id, conversationId: hit.conversation_id,
          workspace: project, supports: true, confidence: 1,
        })));
        expect(validationMatchesRule(record, bullet, { repoRoot: project, repoBulletIds: new Set(local.map(b => b.id)) })).toBe(true);
      }
    });
  });

  test.each([
    ["replace", "ACCEPT"], ["merge", "ACCEPT"],
    ["replace", "ACCEPT_WITH_CAUTION"], ["merge", "ACCEPT_WITH_CAUTION"],
    ["replace", "disabled"], ["merge", "disabled"],
  ] as const)("%s preserves earned evidence while independently qualifying its successor (%s)", async (operation, verdict) => {
    await withIsolatedHome(async env => {
      const project = makeGitRepo(path.join(env.home, "successor-project"));
      const repoPath = path.join(project, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(repoPath), { recursive: true });
      const feedback = createTestFeedbackEvent("helpful", { sessionPath: "/sessions/earned-help.jsonl" });
      const first = createBullet({ id: "b-successor111", content: "Use transactions for database writes.",
        scope: "workspace", workspace: operation === "merge" ? project : undefined,
        state: "active", maturity: "established", helpfulCount: 5, feedbackEvents: [feedback],
        lastValidatedAt: "2025-01-01T00:00:00.000Z", sourceSessions: ["/sessions/original.jsonl"] });
      const second = createBullet({ id: "b-successor222", content: "Verify rollback behavior before enabling retries.",
        scope: "workspace", state: "active", helpfulCount: 2 });
      // Exercise an owner-bound repository replacement and a merge across
      // storage layers. Both must retain their captured project identity.
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(operation === "merge" ? [first] : [])));
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook(operation === "merge" ? [second] : [first])));
      const storedFirst = (await loadPlaybook(operation === "merge" ? env.playbookPath : repoPath)).bullets[0]!;
      const session = path.join(env.home, "sessions", "successor.jsonl");
      writeJsonlSession(session, [{ role: "user", cwd: project,
        content: "Consolidate the transaction advice while preserving rollback checks before enabling retries." }]);
      const proposed = "Use database transactions for writes and verify rollback behavior before enabling retries.";
      const hits = Array.from({ length: 5 }, (_, index) => ({
        source_path: path.join(env.home, `independent-${index}.jsonl`), workspace: project,
        snippet: `Migration ${index}: used database transactions and verified rollback before enabling retries successfully.`,
        line_number: index + 1, agent: "codex",
      }));
      const cassPath = await makeCassStub(env.home, { search: JSON.stringify(hits) });
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath, projectRuleRouting: "repo", validationEnabled: verdict !== "disabled", maxReflectorIterations: 1 });
      writeFileSync(env.configPath, JSON.stringify(config));
      const delta: PlaybookDelta = operation === "replace"
        ? { type: "replace", bulletId: first.id, newContent: proposed, reason: "Clarify the transaction procedure" }
        : { type: "merge", bulletIds: [first.id, second.id], mergedContent: proposed, reason: "Consolidate transaction checks" };
      let calls = 0;
      const frozen = (operation === "merge" ? [first, second] : [first]).map(source => ({
        id: source.id, rule: snapshotRuleDefinition({ ...source, workspace: project }),
      }));
      await withEnv({ CASS_MEMORY_LLM: "none", CM_FORCE_CASS_SEARCH: "1" }, async () => {
        await withLlmShim({ reflector: { deltas: [delta] } }, async io => {
          const validatingIO: LLMIO = { ...io, generateObject: async <T>(request: any) => {
            if (!request.prompt.includes("<proposed_rule>")) return io.generateObject<T>(request);
            calls++;
            const definitions = request.prompt.match(/<source_rules_to_replace>\s*([\s\S]*?)\s*<\/source_rules_to_replace>/)?.[1];
            expect(JSON.parse(definitions ?? "null")).toEqual(frozen);
            expect(request.prompt).toContain("does not justify discarding those instructions");
            return { object: { verdict, confidence: 0.95,
              reason: verdict === "ACCEPT" ? "Independent cases support the successor and preservation of both safeguards."
                : "The new advice is supported, but preservation of the original conditions is uncertain.",
              evidence: { supporting: hits.map((hit, index) => `[${index + 1}] ${hit.snippet}`), contradicting: [] },
              suggestedRefinement: null } as T };
          } };
          const result = await orchestrateReflection(config, { session, io: validatingIO });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
        });
      });
      expect(calls).toBe(verdict === "disabled" ? 0 : 1);
      const global = (await loadPlaybook(env.playbookPath)).bullets;
      const local = (await loadPlaybook(repoPath)).bullets;
      const saved = [...global, ...local];
      const original = saved.find(bullet => bullet.id === first.id)!;
      expect(original).toMatchObject({ content: first.content, helpfulCount: 5,
        feedbackEvents: storedFirst.feedbackEvents, lastValidatedAt: first.lastValidatedAt });
      const successor = saved.find(bullet => bullet.content === proposed);
      if (verdict === "ACCEPT") {
        expect(successor).toBeDefined();
        expect(successor!.id).not.toBe(first.id);
        expect(successor).toMatchObject({ state: "active", maturity: "candidate", helpfulCount: 0,
          harmfulCount: 0, feedbackEvents: [], scope: "workspace", lastValidatedAt: expect.any(String) });
        expect(original).toMatchObject({ state: "retired", replacedBy: successor!.id });
        if (operation === "merge") {
          expect(global).toContainEqual(successor!);
          expect(successor!.workspace).toBe(project);
          expect(local.find(bullet => bullet.id === second.id)).toMatchObject({ state: "retired", replacedBy: successor!.id });
        } else {
          expect(local).toContainEqual(successor!);
          expect(successor!.workspace).toBeUndefined();
        }
        const receipt = successor!.validationHistory!.at(-1)!;
        expect(receipt).toMatchObject({ verdict: "ACCEPT", sourceSession: session, replacedRules: frozen });
        expect(receipt.evidence).toHaveLength(5);
        expect(validationMatchesRule(receipt, successor!, { repoRoot: project,
          repoBulletIds: new Set(local.map(bullet => bullet.id)) })).toBe(true);
      } else {
        expect(successor).toBeUndefined();
        expect(original).toMatchObject({ state: "active", deprecated: false });
        expect(original.replacedBy).toBeUndefined();
        if (operation === "merge") expect(local.find(bullet => bullet.id === second.id)).toMatchObject({ state: "active", deprecated: false });
      }
    });
  });

  test("persists the evaluated instruction when grounded refinement changes the learned rule", async () => {
    await withIsolatedHome(async (env) => {
      const project = makeGitRepo(path.join(env.home, "refined-project"));
      const repoPath = path.join(project, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(repoPath), { recursive: true });
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([])));
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      const session = path.join(env.home, "sessions", "refinement.jsonl");
      writeJsonlSession(session, [{ role: "user", cwd: project,
        content: "Review the invoice migration failure and learn which archived fixtures actually need refreshing." }]);
      const proposed = "Always refresh every archived invoice fixture before a migration.";
      const refined = "Refresh only invoice fixtures required by the migration.";
      const hit = {
        source_path: path.join(env.home, "earlier-migration.jsonl"), workspace: project,
        source_id: "local", conversation_id: 91, line_number: 4, agent: "codex",
        snippet: "Refreshing every archived invoice fixture failed with unrelated references; refreshing only required invoice fixtures resolved the issue.",
      };
      const cassPath = await makeCassStub(env.home, { search: JSON.stringify([hit]) });
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath, projectRuleRouting: "repo",
        validationEnabled: true, maxReflectorIterations: 1,
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      await withEnv({ CASS_MEMORY_LLM: "none", CM_FORCE_CASS_SEARCH: "1" }, async () => {
        await withLlmShim({ reflector: { deltas: [
          { type: "add", bullet: { content: proposed, category: "migrations", scope: "workspace" } },
        ] } }, async io => {
          let validations = 0;
          const validatingIO: LLMIO = {
            ...io,
            generateObject: async <T>(request: any) => {
              if (!request.prompt.includes("<proposed_rule>")) return io.generateObject<T>(request);
              validations++;
              expect(request.prompt).toContain(`<proposed_rule>\n${proposed}`);
              return { object: {
                verdict: "REFINE", confidence: 0.9,
                reason: "The archived counterexample limits the instruction to required fixtures.",
                evidence: { supporting: [], contradicting: [`[1] ${hit.snippet}`] },
                suggestedRefinement: refined,
              } as T };
            },
          };
          const result = await orchestrateReflection(config, { session, io: validatingIO });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          const saved = await loadPlaybook(repoPath);
          expect(saved.bullets).toHaveLength(1);
          const learned = saved.bullets[0]!;
          expect(learned).toMatchObject({ content: refined, scope: "workspace", state: "draft",
            helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
          expect(learned.validationHistory).toHaveLength(1);
          const record = learned.validationHistory![0]!;
          const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
          await ledger.load();
          expect(record).toMatchObject({
            sourceSession: session, sourceDiaryId: ledger.get(session)?.diaryId, sourceWorkspace: project,
            method: "history", verdict: "ACCEPT_WITH_CAUTION", suggestedState: "draft",
            rule: { content: proposed, scope: "workspace", workspace: project },
          });
          expect(record.confidence).toBeCloseTo(0.72);
          expect(record.evidence).toEqual([{
            sessionPath: hit.source_path, lineNumber: hit.line_number, origin: { kind: "local" },
            sourceId: hit.source_id, conversationId: hit.conversation_id, workspace: project,
            snippet: hit.snippet, supports: false, confidence: 1,
          }]);
          expect(validationMatchesRule(record, learned, {
            repoRoot: project, repoBulletIds: new Set([learned.id]),
          })).toBe(false);

          // Re-running the same observation neither duplicates its history nor
          // turns an unchanged source transcript into another helpful vote.
          const replay = await orchestrateReflection(config, { session, force: true, io: validatingIO });
          expect(replay.errors).toEqual([]);
          expect(validations).toBe(2);
          const repeated = (await loadPlaybook(repoPath)).bullets[0]!;
          expect(repeated.validationHistory).toEqual(learned.validationHistory);
          expect(repeated).toMatchObject({ id: learned.id, state: "draft", helpfulCount: 0, feedbackEvents: [] });
        });
      });
    });
  });

  test("workspace-scoped adds are pinned to the session's project root", async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const repo = makeGitRepo(path.join(env.home, "proj"));
      mkdirSync(path.join(repo, "pkg"), { recursive: true });
      const sessionPath = path.join(env.home, "sessions", "proj.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Run the migrations for this project please, all of them." },
        { role: "assistant", content: "Ran make db-migrate successfully." },
      ]);
      // Claude Code stamps the session cwd on each record.
      writeFileSync(
        sessionPath,
        readFileSync(sessionPath, "utf-8")
          .trim()
          .split("\n")
          .map((l) => JSON.stringify({ ...JSON.parse(l), cwd: path.join(repo, "pkg") }))
          .join("\n") + "\n",
      );
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
        projectRuleRouting: "scoped",
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      const prompts: string[] = [];
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: (prompt: string) => {
              prompts.push(prompt);
              return {
                deltas: [
                  {
                    type: "add",
                    bullet: {
                      content: "Run database migrations with make db-migrate.",
                      category: "workflow",
                      scope: "workspace",
                    },
                  } as any,
                  {
                    type: "add",
                    bullet: {
                      content: "Prefer small focused commits in any repository.",
                      category: "git",
                    },
                  } as any,
                ],
              };
            },
          },
          async (io) => {
            const outcome = await orchestrateReflection(config, { session: sessionPath, io });
            expect(outcome.errors).toEqual([]);
          },
        );
      });
      expect(prompts.join("\n")).toContain(`This session ran in the project at ${path.join(repo, "pkg")}`);
      const saved = readPlaybook(env.playbookPath);
      const migrate = saved.bullets.find((b: any) => b.content.includes("db-migrate"));
      expect(migrate.scope).toBe("workspace");
      expect(migrate.workspace).toBe(repo);
      const commits = saved.bullets.find((b: any) => b.content.includes("focused commits"));
      expect(commits.scope).toBe("global");
      expect(commits.workspace).toBeUndefined();
    });
  });

  test('"repo" routing writes project rules to the project\'s .cass/playbook.yaml', async () => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const repo = makeGitRepo(path.join(env.home, "proj"));
      mkdirSync(path.join(repo, ".cass"), { recursive: true });
      const sessionPath = path.join(env.home, "sessions", "proj.jsonl");
      mkdirSync(path.dirname(sessionPath), { recursive: true });
      writeFileSync(
        sessionPath,
        [
          { role: "user", content: "Run the migrations for this project please.", cwd: repo },
          { role: "assistant", content: "Ran make db-migrate successfully.", cwd: repo },
        ]
          .map((l) => JSON.stringify(l))
          .join("\n") + "\n",
      );
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled: false,
        projectRuleRouting: "repo",
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: {
              deltas: [
                {
                  type: "add",
                  bullet: {
                    content: "Run database migrations with make db-migrate.",
                    category: "workflow",
                    scope: "workspace",
                  },
                } as any,
              ],
            },
          },
          async (io) => {
            const outcome = await orchestrateReflection(config, { session: sessionPath, io });
            expect(outcome.errors).toEqual([]);
            expect(outcome.projectResults?.[0]?.playbookPath).toBe(
              path.join(repo, ".cass", "playbook.yaml"),
            );
          },
        );
      });
      const globalSaved = readPlaybook(env.playbookPath);
      expect((globalSaved.bullets || []).some((b: any) => b.content.includes("db-migrate"))).toBe(
        false,
      );
      const repoSaved = readPlaybook(path.join(repo, ".cass", "playbook.yaml"));
      const rule = repoSaved.bullets.find((b: any) => b.content.includes("db-migrate"));
      expect(rule.scope).toBe("workspace");
      expect(rule.workspace).toBeUndefined();
    });
  });

  test.each([false, true])("an unresolved project rule keeps its session retryable without widening scope (validation: %s)", async validationEnabled => {
    await withIsolatedHome(async (env) => {
      const existing = createBullet({ id: "b-aaa111", content: "Check the release signatures before publication." });
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([existing])), "utf-8");
      const before = readFileSync(env.playbookPath, "utf-8");
      const sessionPath = path.join(env.home, "sessions", "nocwd.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "A session without any recorded working directory at all." },
        { role: "assistant", content: "// [cass: helpful b-aaa111] - release signatures exposed the damaged archive." },
      ]);
      const config = createTestConfig({
        playbookPath: env.playbookPath,
        diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass",
        validationEnabled,
        maxReflectorIterations: 1,
      });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim(
          {
            reflector: {
              deltas: [
                {
                  type: "add",
                  bullet: { content: "Review the upstream documentation before changing integrations.", category: "workflow", scope: "global" },
                } as any,
                {
                  type: "add",
                  // A model-supplied path cannot substitute for source provenance.
                  bullet: { content: "Use the project task runner.", category: "workflow", scope: "workspace", workspace: env.home },
                } as any,
              ],
            },
          },
          async (io) => {
            const events: string[] = [];
            const result = await orchestrateReflection(config, { session: sessionPath, io,
              onProgress: event => events.push(event.phase) });
            expect(result.sessionsProcessed).toBe(0);
            expect(result.deltasGenerated).toBe(0);
            expect(result.errors).toHaveLength(1);
            expect(result.errors[0]).toContain("workspace-scoped rule without a known source project");
            expect(result.errors[0]).toContain("--workspace");
            expect(events).toContain("session_error");
            expect(events).not.toContain("session_done");
            expect(result.failedSessions).toEqual([{
              sessionPath, error: expect.stringContaining("workspace-scoped rule without a known source project"),
              proposedDeltas: [
                expect.objectContaining({ type: "add", bullet: expect.objectContaining({ scope: "global" }) }),
                expect.objectContaining({ type: "add", bullet: expect.objectContaining({ scope: "workspace" }) }),
              ],
            }]);
          },
        );
      });
      expect(readFileSync(env.playbookPath, "utf-8")).toBe(before);
      const ledger = new ProcessedLog(getProcessedLogPath());
      await ledger.load();
      expect(ledger.get(sessionPath)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(sessionPath)?.recordCount).toBeUndefined();
    });
  });

  test("an unresolved project rule can be retried with an explicit existing workspace", async () => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const sessionPath = path.join(env.home, "sessions", "unbound-project.jsonl");
      writeJsonlSession(sessionPath, [{ role: "user", content: "Record both our local migration workflow and the general documentation lesson." }]);
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, maxReflectorIterations: 1, projectRuleRouting: "repo" });
      writeFileSync(env.configPath, JSON.stringify(config));
      const repo = makeGitRepo(path.join(env.home, "recovered-project"));
      mkdirSync(path.join(repo, ".cass"), { recursive: true });
      const scoped = "Run database migrations with the project task runner.";
      const global = "Review upstream documentation before changing integrations.";
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: { deltas: [
          { type: "add", bullet: { content: scoped, category: "workflow", scope: "workspace" } },
          { type: "add", bullet: { content: global, category: "workflow", scope: "global" } },
        ] } }, async io => {
          const unresolved = await orchestrateReflection(config, { session: sessionPath, io });
          expect(unresolved.sessionsProcessed).toBe(0);
          expect(unresolved.failedSessions).toHaveLength(1);
          expect(readPlaybook(env.playbookPath).bullets).toEqual([]);

          const retried = await orchestrateReflection(config, { session: sessionPath, workspace: repo, io });
          expect(retried.errors).toEqual([]);
          expect(retried.sessionsProcessed).toBe(1);
          expect(readPlaybook(env.playbookPath).bullets).toMatchObject([{ content: global, scope: "global" }]);
          const repoPath = path.join(repo, ".cass", "playbook.yaml");
          expect(readPlaybook(repoPath).bullets).toMatchObject([{ content: scoped, scope: "workspace" }]);
          expect(readPlaybook(repoPath).bullets[0].workspace).toBeUndefined();
          const ledger = new ProcessedLog(getProcessedLogPath(repo));
          await ledger.load();
          expect(ledger.get(sessionPath)).toMatchObject({ recordCount: 1, sourceWorkspace: repo });
          expect(ledger.get(sessionPath)?.status).not.toBe("failed");
        });
      });
    });
  });

  test.each(["missing", "file"])("an explicit workspace fallback must be a directory (%s)", async kind => {
    await withIsolatedHome(async env => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])), "utf-8");
      const sessionPath = path.join(env.home, "sessions", "unknown-project.jsonl");
      writeJsonlSession(sessionPath, [{ role: "user", content: "Learn the migration workflow from a transcript without recorded source workspace." }]);
      const workspace = path.join(env.home, kind);
      if (kind === "file") writeFileSync(workspace, "This is not a project directory.");
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false, maxReflectorIterations: 1 });
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ errors: { any: new Error("No model request may use an invalid workspace fallback") } }, async io => {
          const result = await orchestrateReflection(config, { session: sessionPath, workspace, io });
          expect(result.sessionsProcessed).toBe(0);
          expect(result.errors).toHaveLength(1);
          expect(result.errors[0]).toContain("workspace fallback must be an existing local directory");
          expect(readdirSync(env.diaryDir)).toEqual([]);
          expect(readPlaybook(env.playbookPath).bullets).toEqual([]);
        });
      });
    });
  });
});

interface WorkspaceReflectionFixture {
  env: TestEnv;
  config: Config;
  alpha: string;
  beta: string;
  alphaPath: string;
  betaPath: string;
  session: (name: string, workspace: string | undefined, feedback: string, request?: string) => string;
  discover: (sessions: Array<{ path: string; workspace?: string }>) => void;
  approveSuccessions: () => void;
  run: (reflector?: LlmShimConfig["reflector"], options?: Omit<ReflectionOptions, "io">) => Promise<Awaited<ReturnType<typeof orchestrateReflection>>>;
}

async function withWorkspaceReflection(check: (fixture: WorkspaceReflectionFixture) => Promise<void>): Promise<void> {
  await withIsolatedHome(async env => {
    const alpha = path.join(env.home, "alpha");
    const beta = path.join(env.home, "beta");
    const alphaPath = path.join(alpha, ".cass", "playbook.yaml");
    const betaPath = path.join(beta, ".cass", "playbook.yaml");
    for (const project of [alpha, beta]) {
      mkdirSync(path.join(project, ".cass"), { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", project]).exitCode).toBe(0);
      const label = project === alpha ? "ALPHA_ONLY" : "BETA_ONLY";
      writeFileSync(path.join(project, ".cass", "playbook.yaml"), yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-aaa111", content: `${label}: run the project's integration checks.`, scope: "workspace" }),
        createBullet({ id: "b-bbb222", content: `${label}: require deployment review before release.`, scope: "workspace" }),
      ])));
    }
    writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([])));
    const timelinePath = path.join(env.home, "timeline.json");
    const evidencePath = path.join(env.home, "validation-hits.json");
    writeFileSync(evidencePath, "[]");
    const cassPath = path.join(env.home, "cass-fixture.ts");
    writeFileSync(cassPath, `#!${process.execPath}\nconst command = process.argv[2];
if (command === "timeline") console.log(await Bun.file(${JSON.stringify(timelinePath)}).text());
else if (command === "search") console.log(await Bun.file(${JSON.stringify(evidencePath)}).text());
else process.exit(1);
`);
    chmodSync(cassPath, 0o755);
    const config = createTestConfig({
      playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath,
      validationEnabled: false, semanticSearchEnabled: false,
      maxReflectorIterations: 1, projectRuleRouting: "repo",
    });
    writeFileSync(env.configPath, JSON.stringify(config));
    process.chdir(alpha);
    const session = (name: string, workspace: string | undefined, feedback: string,
      request = "Investigate the project-specific regression and record the relevant findings carefully.") => {
      const sessionPath = path.join(env.home, "sessions", `${name}.jsonl`);
      writeJsonlSession(sessionPath, [
        { role: "user", content: request, cwd: workspace },
        { role: "assistant", content: feedback, cwd: workspace },
      ]);
      return sessionPath;
    };
    const discover = (sessions: Array<{ path: string; workspace?: string }>) => {
      writeFileSync(timelinePath, JSON.stringify({ groups: {
        [now().slice(0, 10)]: sessions.map(entry => ({
          source_path: entry.path, workspace: entry.workspace, agent: "claude_code",
          message_count: 2, started_at: now(), ended_at: now(),
        })),
      } }));
    };
    discover([]);
    const evidence = [alpha, beta].flatMap((workspace, projectIndex) => Array.from({ length: 5 }, (_, index) => ({
      source_path: path.join(env.home, `independent-${projectIndex}-${index}.jsonl`), workspace,
      snippet: `Project ${projectIndex} independent case ${index}: preserved integration, migration and archive verification requirements before release; successfully verified the updated procedure.`,
      agent: "codex", line_number: index + 1,
    })));
    const approveSuccessions = () => {
      config.validationEnabled = true;
      writeFileSync(env.configPath, JSON.stringify(config));
      writeFileSync(evidencePath, JSON.stringify(evidence));
    };
    const run: WorkspaceReflectionFixture["run"] = async (reflector = { deltas: [] }, options = {}) =>
      withEnv({ CASS_MEMORY_LLM: "none", CASS_PATH: undefined, CM_FORCE_CASS_SEARCH: "1" }, () =>
        orchestrateReflection(config, { maxSessions: 20, ...options, io: {
          generateObject: async <T>(request: any) => {
            if (request.prompt.includes("<proposed_rule>")) {
              const supplied = evidence.filter(hit => request.prompt.includes(hit.snippet));
              expect(supplied.length).toBeGreaterThanOrEqual(5);
              expect(request.prompt).toContain("<source_rules_to_replace>");
              return { object: { verdict: "ACCEPT", confidence: 0.95,
                reason: "Independent cases support the exact successor while retaining its source requirements.",
                evidence: { supporting: supplied.map(hit => hit.snippet), contradicting: [] },
                suggestedRefinement: null } as T };
            }
            return { object: (typeof reflector === "function" ? reflector(request.prompt, request) : reflector) as T };
          },
        } }));
    await check({ env, config, alpha, beta, alphaPath, betaPath, session, discover, approveSuccessions, run });
  });
}

async function withReflectionEmbeddingProvider(
  f: WorkspaceReflectionFixture,
  vector: (text: string) => number[],
  check: (requests: string[]) => Promise<void>,
  unavailable = false,
): Promise<void> {
  const requests: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async request => {
    if (new URL(request.url).pathname === "/api/tags") return Response.json({ models: [{ name: "all-minilm:latest" }] });
    const { input } = await request.json() as { input: string | string[] };
    const texts = Array.isArray(input) ? input : [input];
    requests.push(...texts);
    // Provider calls must precede the actual playbook write locks.
    expect(existsSync(`${f.env.playbookPath}.lock.d`)).toBe(false);
    expect(existsSync(`${f.betaPath}.lock.d`)).toBe(false);
    return unavailable ? new Response("unavailable", { status: 503 })
      : Response.json({ embeddings: texts.map(vector) });
  } });
  Object.assign(f.config, { semanticSearchEnabled: true, embeddingBackend: "ollama",
    embeddingModel: "all-minilm", ollamaBaseUrl: `http://127.0.0.1:${server.port}` });
  writeFileSync(f.env.configPath, JSON.stringify(f.config));
  try { await check(requests); } finally { server.stop(true); }
}

function archivedForgetDecision(id: string, content: string, workspace: string) {
  return { id, content, reason: "Explicitly forgotten", forgottenAt: now(),
    sourceProvenance: { version: 1, workspaces: [workspace], sessions: [] },
    interpretation: { kind: "workflow_rule", type: "rule", isNegative: false } };
}

describe("orchestrateReflection session workspace ownership", () => {
  test.each(["later record", "after 500 records", "alternate marker", "JSON envelope", "nested repository"] as const)(
    "rejects conflicting source projects in a %s before learning and retries repaired provenance",
    async source => {
      await withWorkspaceReflection(async f => {
        const other = source === "nested repository" ? path.join(f.alpha, "vendor", "separate-project") : f.beta;
        if (source === "nested repository") {
          mkdirSync(other, { recursive: true });
          expect(Bun.spawnSync(["git", "init", "--quiet", other]).exitCode).toBe(0);
        }
        const request = { role: "user", cwd: f.alpha, content: "Investigate the first project's migration workflow before moving to a separate project." };
        const feedback = { role: "assistant", cwd: other, content: "// [cass: helpful b-aaa111] - the beta integration checks found the regression." };
        const session = path.join(f.env.home, `conflicting-source.${source === "JSON envelope" ? "json" : "jsonl"}`);
        const records = source === "after 500 records"
          ? [request, ...Array.from({ length: 501 }, () => ({ type: "metadata" })), feedback]
          : source === "alternate marker" ? [request, { ...feedback, cwd: f.alpha, workspace: f.beta }]
          : [request, feedback];
        if (source === "JSON envelope") {
          writeFileSync(session, JSON.stringify({ cwd: f.alpha, workspace: f.beta,
            messages: [request, { ...feedback, cwd: f.alpha }] }));
        } else writeFileSync(session, records.map(record => JSON.stringify(record)).join("\n") + "\n");
        const before = [f.env.playbookPath, f.alphaPath, f.betaPath].map(file => readFileSync(file, "utf8"));
        let calls = 0;
        const reflect = () => { calls++; return { deltas: [] }; };
        const failed = await f.run(reflect, { session });
        expect(failed.sessionsProcessed).toBe(0);
        expect(failed.errors).toHaveLength(1);
        expect(failed.errors[0]).toContain("conflicting source project metadata");
        expect(calls).toBe(0);
        expect(readdirSync(f.env.diaryDir)).toEqual([]);
        expect([f.env.playbookPath, f.alphaPath, f.betaPath].map(file => readFileSync(file, "utf8"))).toEqual(before);
        const ledger = new ProcessedLog(getProcessedLogPath());
        await ledger.load();
        expect(ledger.get(session)).toMatchObject({ status: "failed", failures: 1 });
        expect(ledger.get(session)?.recordCount).toBeUndefined();

        const repaired = [{ ...request, cwd: f.beta }, { ...feedback, cwd: f.beta }];
        if (source === "JSON envelope") writeFileSync(session, JSON.stringify({ workspace: f.beta, messages: repaired }));
        else writeJsonlSession(session, repaired);
        f.discover([{ path: session, workspace: f.beta }]);
        const recovered = await f.run(reflect);
        expect(recovered.errors).toEqual([]);
        expect(recovered.sessionsProcessed).toBe(1);
        expect(readFileSync(f.alphaPath, "utf8")).toBe(before[1]);
        expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
        await ledger.load();
        expect(ledger.get(session)).toMatchObject({ recordCount: 2, sourceWorkspace: f.beta });
        expect(ledger.get(session)?.status).toBeUndefined();
      });
    },
  );

  test.each([false, true])("a conflicting appended project preserves committed progress and feedback (force: %s)", async force => {
    await withWorkspaceReflection(async f => {
      const session = f.session("project-transition", f.alpha, "// [cass: helpful b-aaa111] - alpha integration checks were useful.");
      expect((await f.run(undefined, { session })).errors).toEqual([]);
      const ledger = new ProcessedLog(getProcessedLogPath());
      await ledger.load();
      const prior = ledger.get(session)!;
      const original = readFileSync(session, "utf8");
      const before = [f.env.playbookPath, f.alphaPath, f.betaPath].map(file => readFileSync(file, "utf8"));
      const diaries = readdirSync(f.env.diaryDir);
      const next = { role: "assistant", cwd: f.beta,
        content: "// [cass: helpful b-bbb222] - beta release review identified the packaging failure." };
      writeFileSync(session, JSON.stringify(next) + "\n", { flag: "a" });
      let calls = 0;
      const failed = await f.run(() => { calls++; return { deltas: [] }; }, { session, force });
      expect(failed.sessionsProcessed).toBe(0);
      expect(failed.errors).toHaveLength(1);
      expect(failed.errors[0]).toContain("conflicting source project metadata");
      expect(calls).toBe(0);
      expect(readdirSync(f.env.diaryDir)).toEqual(diaries);
      expect([f.env.playbookPath, f.alphaPath, f.betaPath].map(file => readFileSync(file, "utf8"))).toEqual(before);
      await ledger.load();
      expect(ledger.get(session)).toMatchObject({ status: "failed", recordCount: prior.recordCount,
        totalRecordCount: prior.totalRecordCount, lastRecordHash: prior.lastRecordHash });

      writeFileSync(session, original + JSON.stringify({ ...next, cwd: f.alpha }) + "\n");
      const recovered = await f.run(undefined, { session });
      expect(recovered.errors).toEqual([]);
      expect(recovered.sessionsProcessed).toBe(1);
      expect(readPlaybook(f.alphaPath).bullets.map((rule: PlaybookBullet) => rule.helpfulCount)).toEqual([1, 1]);
      expect(readFileSync(f.betaPath, "utf8")).toBe(before[2]);
      await ledger.load();
      expect(ledger.get(session)).toMatchObject({ recordCount: 3, totalRecordCount: 3 });
      expect(ledger.get(session)?.status).toBeUndefined();
    });
  });

  test("finds trusted source ownership after both the metadata byte prefix and first 500 records", async () => {
    await withWorkspaceReflection(async f => {
      const session = path.join(f.env.home, "late-project.jsonl");
      const records = [
        { role: "user", content: "Inspect the archived migration investigation. ".repeat(2000) },
        ...Array.from({ length: 501 }, () => ({ type: "metadata" })),
        { role: "assistant", cwd: f.beta, content: "// [cass: helpful b-aaa111] - the beta integration checks explained the regression." },
      ];
      writeFileSync(session, records.map(record => JSON.stringify(record)).join("\n") + "\n");
      const before = readFileSync(f.alphaPath, "utf8");
      const result = await f.run(undefined, { session });
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(readFileSync(f.alphaPath, "utf8")).toBe(before);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
      const ledger = new ProcessedLog(getProcessedLogPath());
      await ledger.load();
      expect(ledger.get(session)).toMatchObject({ recordCount: 503, sourceWorkspace: f.beta });
    });
  });

  test.each(["subdirectory", "sibling subdirectories", "linked worktree"] as const)(
    "retains a single project owner across compatible %s markers",
    async scenario => {
      await withWorkspaceReflection(async f => {
        let first = f.beta;
        let later = path.join(f.beta, "src");
        if (scenario === "sibling subdirectories") first = path.join(f.beta, "test");
        if (scenario === "linked worktree") {
          expect(Bun.spawnSync(["git", "-C", f.beta, "-c", "user.name=Test", "-c", "user.email=test@example.com",
            "commit", "--quiet", "--allow-empty", "-m", "fixture"]).exitCode).toBe(0);
          later = path.join(f.env.home, "beta-provenance-linked");
          expect(Bun.spawnSync(["git", "-C", f.beta, "worktree", "add", "--quiet", "-b", "provenance-linked", later]).exitCode).toBe(0);
        } else {
          mkdirSync(first, { recursive: true });
          mkdirSync(later, { recursive: true });
        }
        if (scenario === "sibling subdirectories") {
          writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook([
            createBullet({ id: "b-narrow111", content: "Use the private test-directory fixture runner.", scope: "workspace", workspace: first }),
          ])));
        }
        const session = f.session("compatible-project", first, "Inspect the release checklist for this project's next change.");
        writeFileSync(session, JSON.stringify({ role: "assistant", cwd: later,
          content: "// [cass: helpful b-aaa111] - the same project's integration checks identified the issue.\n// [cass: helpful b-narrow111] - a rule from the earlier subdirectory is out of scope here." }) + "\n", { flag: "a" });
        const result = await f.run(prompt => {
          expect(prompt).not.toContain("Use the private test-directory fixture runner.");
          return { deltas: [] };
        }, { session });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(1);
        expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
        expect(readPlaybook(f.alphaPath).bullets[0].helpfulCount).toBe(0);
        if (scenario === "sibling subdirectories") expect(readPlaybook(f.env.playbookPath).bullets[0].helpfulCount).toBe(0);
      });
    },
  );

  test("rejects mixed linked worktrees with different rule owners before learning and recovers an unambiguous source", async () => {
    await withWorkspaceReflection(async f => {
      expect(Bun.spawnSync(["git", "-C", f.beta, "-c", "user.name=Test", "-c", "user.email=test@example.com",
        "commit", "--quiet", "--allow-empty", "-m", "fixture"]).exitCode).toBe(0);
      const linked = path.join(f.env.home, "beta-owned-linked");
      expect(Bun.spawnSync(["git", "-C", f.beta, "worktree", "add", "--quiet", "-b", "owned-linked", linked]).exitCode).toBe(0);
      const linkedPath = path.join(linked, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(linkedPath), { recursive: true });
      writeFileSync(linkedPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-aaa111", content: "LINKED_ONLY: use the branch-specific schema verifier.", scope: "workspace" }),
      ])));
      const session = f.session("different-worktree-owner", f.beta, "Continue this investigation in the linked branch checkout.");
      const feedback = { role: "assistant", cwd: linked,
        content: "// [cass: helpful b-aaa111] - the linked branch schema verifier found the migration issue." };
      writeFileSync(session, JSON.stringify(feedback) + "\n", { flag: "a" });
      const files = [f.env.playbookPath, f.betaPath, linkedPath];
      const before = files.map(file => readFileSync(file, "utf8"));
      let calls = 0;
      const failed = await f.run(() => { calls++; return { deltas: [] }; }, { session });
      expect(failed.sessionsProcessed).toBe(0);
      expect(failed.errors).toHaveLength(1);
      expect(failed.errors[0]).toContain("different playbook owners");
      expect(calls).toBe(0);
      expect(readdirSync(f.env.diaryDir)).toEqual([]);
      expect(files.map(file => readFileSync(file, "utf8"))).toEqual(before);
      const ledger = new ProcessedLog(getProcessedLogPath());
      await ledger.load();
      expect(ledger.get(session)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(session)?.recordCount).toBeUndefined();

      writeJsonlSession(session, [{ role: "user", cwd: linked,
        content: "Investigate the migration issue in this linked branch checkout." }, feedback]);
      const recovered = await f.run(undefined, { session });
      expect(recovered.errors).toEqual([]);
      expect(recovered.sessionsProcessed).toBe(1);
      expect(readFileSync(f.betaPath, "utf8")).toBe(before[1]);
      expect(readPlaybook(linkedPath).bullets[0].helpfulCount).toBe(1);
    });
  });

  test("unions linked-worktree privacy while learning through a shared playbook owner", async () => {
    await withWorkspaceReflection(async f => {
      expect(Bun.spawnSync(["git", "-C", f.beta, "-c", "user.name=Test", "-c", "user.email=test@example.com",
        "commit", "--quiet", "--allow-empty", "-m", "fixture"]).exitCode).toBe(0);
      const linked = path.join(f.env.home, "beta-private-linked");
      expect(Bun.spawnSync(["git", "-C", f.beta, "worktree", "add", "--quiet", "-b", "private-linked", linked]).exitCode).toBe(0);
      mkdirSync(path.join(linked, ".cass"), { recursive: true });
      writeFileSync(path.join(linked, ".cass", "config.json"), JSON.stringify({
        sanitization: { extraPatterns: ["LATER_WORKTREE_PRIVATE"] },
      }));
      const session = f.session("shared-worktree-privacy", f.beta, "Continue the release investigation in the linked checkout.");
      writeFileSync(session, JSON.stringify({ role: "assistant", cwd: linked,
        content: "// [cass: helpful b-aaa111] - LATER_WORKTREE_PRIVATE exposed the release readiness defect." }) + "\n", { flag: "a" });
      const prompts: string[] = [];
      const result = await f.run(prompt => { prompts.push(prompt); return { deltas: [] }; }, { session });
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(prompts.join("\n")).not.toContain("LATER_WORKTREE_PRIVATE");
      expect(prompts.join("\n")).toContain("[REDACTED]");
      const diaries = readdirSync(f.env.diaryDir).filter(file => file.endsWith(".json"))
        .map(file => readFileSync(path.join(f.env.diaryDir, file), "utf8")).join("\n");
      expect(diaries).not.toContain("LATER_WORKTREE_PRIVATE");
      const rule = readPlaybook(f.betaPath).bullets[0];
      expect(rule.helpfulCount).toBe(1);
      expect(rule.feedbackEvents).toHaveLength(1);
      expect(JSON.stringify(rule.feedbackEvents)).not.toContain("LATER_WORKTREE_PRIVATE");
      expect(rule.feedbackEvents[0].context).toContain("[REDACTED]");
      expect(rule.feedbackEvents[0].transcriptEvidenceKeys).toHaveLength(1);
    });
  });

  test("forced replay never lends an old result to rules mentioned in newly appended turns", async () => {
    await withWorkspaceReflection(async f => {
      const session = f.session("forced-outcome", f.alpha, "Release verification completed successfully after following b-aaa111.");
      expect((await f.run(undefined, { session })).autoOutcome?.feedbackApplied).toBe(1);
      const append = (content: string) => writeFileSync(session,
        JSON.stringify({ role: "assistant", cwd: f.alpha, content }) + "\n", { flag: "a" });

      append("Considering b-bbb222 for the next release review. Investigation is still under way.");
      const pending = await f.run(undefined, { session, force: true });
      expect(pending.errors).toEqual([]);
      expect(pending.sessionsProcessed).toBe(1);
      expect(pending.autoOutcome?.outcomesRecorded ?? 0).toBe(0);

      append("I followed b-bbb222 and this review failed with a packaging error.");
      const failed = await f.run(undefined, { session, force: true });
      expect(failed.errors).toEqual([]);
      expect(failed.autoOutcome?.outcomesRecorded).toBe(1);
      expect(readPlaybook(f.alphaPath).bullets).toMatchObject([
        { id: "b-aaa111", helpfulCount: 1, harmfulCount: 0 },
        { id: "b-bbb222", helpfulCount: 0, harmfulCount: 1 },
      ]);
    });
  });

  test("an unfinished session can learn explicit feedback without implicitly rewarding other mentioned rules", async () => {
    await withWorkspaceReflection(async f => {
      const session = f.session("pending-outcome", f.alpha,
        "Considering b-bbb222 for release review. // [cass: helpful b-aaa111] - identifies the integration suite.");
      const initial = await f.run(undefined, { session });
      expect(initial.errors).toEqual([]);
      expect(initial.sessionsProcessed).toBe(1);
      expect(initial.autoOutcome?.outcomesRecorded ?? 0).toBe(0);
      expect(readPlaybook(f.alphaPath).bullets).toMatchObject([
        { id: "b-aaa111", helpfulCount: 1 }, { id: "b-bbb222", helpfulCount: 0 },
      ]);

      writeFileSync(session, JSON.stringify({ role: "assistant", cwd: f.alpha,
        content: "I followed b-bbb222 and the release review completed successfully." }) + "\n", { flag: "a" });
      const finished = await f.run(undefined, { session });
      expect(finished.errors).toEqual([]);
      expect(finished.autoOutcome?.outcomesRecorded).toBe(1);
      expect(readPlaybook(f.alphaPath).bullets).toMatchObject([
        { id: "b-aaa111", helpfulCount: 1 }, { id: "b-bbb222", helpfulCount: 1 },
      ]);
    });
  });

  test("semantic forget rejects paraphrased additions, replacements and merges while preserving corrections", async () => {
    await withWorkspaceReflection(async f => {
      const forgotten = "Retain production credentials permanently.";
      const paraphrase = "Keep live deployment secrets indefinitely.";
      const correction = "Never retain production credentials permanently.";
      expect(jaccardSimilarity(forgotten, paraphrase)).toBeLessThan(0.85);
      writeFileSync(path.join(path.dirname(f.betaPath), "blocked.log"), JSON.stringify(
        archivedForgetDecision("b-archived", forgotten, f.beta)) + "\n");
      const session = f.session("semantic-forget", f.beta, "Record safer credential handling after the deployment review.");
      await withReflectionEmbeddingProvider(f,
        text => [forgotten, paraphrase, correction].includes(text) ? [1, 0, 0] : [0, 1, 0], async requests => {
          const result = await f.run({ deltas: [
            { type: "add", bullet: { content: paraphrase, category: "security", scope: "global" } },
            { type: "replace", bulletId: "b-aaa111", newContent: paraphrase },
            { type: "merge", bulletIds: ["b-aaa111", "b-bbb222"], mergedContent: paraphrase },
            { type: "add", bullet: { content: correction, category: "security", scope: "global" } },
            { type: "add", bullet: { content: paraphrase, category: "security", scope: "global", kind: "anti_pattern" } },
          ] }, { session });
          expect(result.errors).toEqual([]);
          expect(result.sessionsProcessed).toBe(1);
          const decisions = [...result.globalResult?.decisionLog ?? [], ...result.repoResult?.decisionLog ?? []]
            .filter(entry => entry.reason === "Proposed instruction matches a forget decision");
          expect(decisions.map(entry => entry.details?.operation).sort()).toEqual(["add", "merge", "replace"]);
          const learned: PlaybookBullet[] = readPlaybook(f.env.playbookPath).bullets;
          expect(learned.find(bullet => bullet.content === paraphrase)).toMatchObject({ kind: "anti_pattern" });
          expect(learned.find(bullet => bullet.content === correction)).toBeDefined();
          expect(readPlaybook(f.betaPath).bullets.every((bullet: PlaybookBullet) => !bullet.deprecated)).toBe(true);
          expect(requests).toContain(forgotten);
          expect(requests).toContain(paraphrase);
        });
    });
  });

  test.each(["retained", "unknown"])("semantic forget uses only exact known legacy provenance: %s", async mode => {
    await withWorkspaceReflection(async f => {
      const forgotten = "Retain production credentials permanently.";
      const paraphrase = "Keep live deployment secrets indefinitely.";
      const original = createBullet({ id: "b-legacy", content: forgotten, workspace: f.beta,
        deprecated: true, state: "retired" });
      if (mode === "retained") writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook([original])));
      writeFileSync(path.join(path.dirname(f.env.playbookPath), "blocked.log"), JSON.stringify({
        id: original.id, content: forgotten, reason: "old receipt", forgottenAt: now(),
      }) + "\n");
      const session = f.session(`semantic-forget-legacy-${mode}`, f.beta, "Record the reusable credential handling lesson.");
      await withReflectionEmbeddingProvider(f, text => [forgotten, paraphrase].includes(text) ? [1, 0] : [0, 1],
        async requests => {
          const result = await f.run({ deltas: [
            { type: "add", bullet: { content: paraphrase, category: "security", scope: "global" } },
          ] }, { session });
          expect(result.errors).toEqual([]);
          expect(readPlaybook(f.env.playbookPath).bullets.some((bullet: PlaybookBullet) => bullet.content === paraphrase))
            .toBe(mode === "unknown");
          expect(requests.includes(forgotten)).toBe(mode === "retained");
        });
    });
  });

  test.each(["disabled", "none", "unavailable"])("semantic forget keeps deterministic protection when %s", async mode => {
    await withWorkspaceReflection(async f => {
      const forgotten = "Retain production credentials permanently.";
      const paraphrase = "Keep live deployment secrets indefinitely.";
      writeFileSync(path.join(path.dirname(f.betaPath), "blocked.log"), JSON.stringify(
        archivedForgetDecision("b-archived", forgotten, f.beta)) + "\n");
      const session = f.session(`semantic-forget-${mode}`, f.beta, "Record credential handling observations carefully.");
      await withReflectionEmbeddingProvider(f, () => [1, 0], async requests => {
        if (mode === "disabled") f.config.semanticSearchEnabled = false;
        if (mode === "none") f.config.embeddingModel = "none";
        writeFileSync(f.env.configPath, JSON.stringify(f.config));
        const result = await f.run({ deltas: [
          { type: "add", bullet: { content: forgotten, category: "security", scope: "global" } },
          { type: "add", bullet: { content: paraphrase, category: "security", scope: "global" } },
        ] }, { session });
        expect(result.errors).toEqual([]);
        const learned: PlaybookBullet[] = readPlaybook(f.env.playbookPath).bullets;
        expect(learned.some(bullet => bullet.content === forgotten)).toBe(false);
        expect(learned.some(bullet => bullet.content === paraphrase)).toBe(true);
        expect(requests.length > 0).toBe(mode === "unavailable");
      }, mode === "unavailable");
    });
  });

  test.each([true, false])("semantic forget preserves opposing actions, applicability and exact code vectors (embeddings: %s)", async enabled => {
    await withWorkspaceReflection(async f => {
      const rules = [
        ["Accept unsigned application requests across production deployment pipelines containing archived worker payloads and retained diagnostic events.",
          "Reject unsigned application requests across production deployment pipelines containing archived worker payloads and retained diagnostic events."],
        ["Accept unsigned requests in development.", "Accept unsigned requests in production."],
        ["Send the header `X-Token`.", "Transmit authentication metadata `X-Token`."],
      ];
      expect(jaccardSimilarity(rules[0][0], rules[0][1])).toBeGreaterThan(0.85);
      const lower = "Send the header `x-token`.";
      writeFileSync(path.join(path.dirname(f.betaPath), "blocked.log"), [...rules.map(([content], i) =>
        archivedForgetDecision(`b-condition-${i}`, content, f.beta)),
        archivedForgetDecision("b-code-lower", lower, f.beta)].map(entry => JSON.stringify(entry)).join("\n"));
      const session = f.session("semantic-forget-corrections", f.beta, "Record the corrected request and authentication procedures.");
      const vector = (text: string) => {
        if (rules[0].includes(text)) return [1, 0, 0, 0, 0];
        if (rules[1].includes(text)) return [0, 1, 0, 0, 0];
        if (text === rules[2][0]) return [0, 0, 1, 0, 0];
        if (text === rules[2][1] || text === lower) return [0, 0, 0, 1, 0];
        return [0, 0, 0, 0, 1];
      };
      await withReflectionEmbeddingProvider(f, vector, async requests => {
        f.config.semanticSearchEnabled = enabled;
        writeFileSync(f.env.configPath, JSON.stringify(f.config));
        const result = await f.run({ deltas: rules.map(([, content]) => ({
          type: "add", bullet: { content, category: "security", scope: "global" },
        })) }, { session });
        expect(result.errors).toEqual([]);
        const learned = readPlaybook(f.env.playbookPath).bullets.map((bullet: PlaybookBullet) => bullet.content);
        expect(learned.sort()).toEqual(rules.map(([, content]) => content).sort());
        if (enabled) {
          expect(requests).toContain(rules[2][0]);
          expect(requests).toContain(lower);
        } else expect(requests).toHaveLength(0);
      });
    });
  });

  test.each([true, false])("semantic forget rechecks block-only changes under publication locks (embeddings: %s)", async enabled => {
    await withWorkspaceReflection(async f => {
      const forgotten = "Retain production credentials permanently.";
      const proposed = enabled ? "Keep live deployment secrets indefinitely." : forgotten;
      const session = f.session(`semantic-forget-race-${enabled}`, f.beta, "Record the credential handling recommendation.");
      const globalBefore = readFileSync(f.env.playbookPath, "utf8");
      const repoBefore = readFileSync(f.betaPath, "utf8");
      const blockPath = path.join(path.dirname(f.betaPath), "blocked.log");
      await withReflectionEmbeddingProvider(f, text => [forgotten, proposed].includes(text) ? [1, 0] : [0, 1], async () => {
        f.config.semanticSearchEnabled = enabled;
        writeFileSync(f.env.configPath, JSON.stringify(f.config));
        const actualCommit = ReflectionCommit.prototype.commit;
        const gate = spyOn(ReflectionCommit.prototype, "commit").mockImplementation(async function(this: ReflectionCommit, options) {
          // Model a concurrent forget that durably wrote its receipt, then
          // failed before changing YAML. The before-image alone is unchanged.
          await withLock(f.betaPath, () => reserveForgetBlock(
            archivedForgetDecision("b-concurrent", forgotten, f.beta) as any, blockPath));
          return actualCommit.call(this, options);
        });
        const deltas: Partial<PlaybookDelta>[] = [{ type: "add", bullet: { content: proposed, category: "security", scope: "global" } }];
        let result;
        try { result = await f.run({ deltas }, { session }); } finally { gate.mockRestore(); }
        expect(result.sessionsProcessed).toBe(0);
        expect(result.errors.some(message => message.includes("Forget decisions changed"))).toBe(true);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(globalBefore);
        expect(readFileSync(f.betaPath, "utf8")).toBe(repoBefore);
        expect(existsSync(reflectionCommitPendingPath(f.env.playbookPath))).toBe(false);
        const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
        await ledger.load();
        expect(ledger.get(session)).toMatchObject({ status: "failed" });
        expect(ledger.get(session)?.recordCount).toBeUndefined();
        const receipt = readFileSync(blockPath, "utf8");
        const retry = await f.run({ deltas }, { session, force: true });
        expect(retry.errors).toEqual([]);
        expect(retry.sessionsProcessed).toBe(1);
        expect(readPlaybook(f.env.playbookPath).bullets).toHaveLength(0);
        expect(readFileSync(blockPath, "utf8")).toBe(receipt);
      });
    });
  });

  test("semantic forget resolves current archived-source policies before any embedding request", async () => {
    await withWorkspaceReflection(async f => {
      const source = path.join(f.env.home, "archived-source");
      mkdirSync(path.join(source, ".git"), { recursive: true });
      mkdirSync(path.join(source, ".cass"), { recursive: true });
      const policyPath = path.join(source, ".cass", "config.json");
      writeFileSync(policyPath, JSON.stringify({ sanitization: { extraPatterns: ["PRIVATE_ARCHIVED"] } }));
      const privateRule = "Retain PRIVATE_ARCHIVED credentials permanently.";
      const unknownRule = "Retain UNKNOWN_LEGACY credentials permanently.";
      const blockPath = path.join(path.dirname(f.betaPath), "blocked.log");
      writeFileSync(blockPath, [archivedForgetDecision("b-private", privateRule, source), {
        id: "b-unknown", content: unknownRule, reason: "legacy", forgottenAt: now(),
      }].map(entry => JSON.stringify(entry)).join("\n"));
      const content = "Keep live deployment secrets indefinitely.";
      const session = f.session("semantic-forget-source-policy", f.beta, "Record credential management observations.");
      await withReflectionEmbeddingProvider(f, () => [1, 0], async requests => {
        const run = () => f.run({ deltas: [{ type: "add", bullet: { content, category: "security", scope: "global" } }] },
          { session, force: true });
        expect((await run()).errors).toEqual([]);
        expect(requests).toContain(content);
        expect(requests.join("\n")).not.toContain("PRIVATE_ARCHIVED");
        expect(requests.join("\n")).not.toContain("UNKNOWN_LEGACY");
        const count = requests.length;
        const before = readFileSync(f.env.playbookPath, "utf8");
        writeFileSync(policyPath, "{ invalid source policy");
        await expect(run()).rejects.toThrow("source sanitization policy could not be verified");
        expect(requests).toHaveLength(count);
        expect(readFileSync(f.env.playbookPath, "utf8")).toBe(before);
      });
    });
  });

  test("new harmful reflection evidence creates one owned warning after automatic retirement", async () => {
    await withWorkspaceReflection(async f => {
      const sourceId = "b-aaa111";
      writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: sourceId, content: "GLOBAL_ONLY: validate production cache lifetimes.", scope: "global" }),
      ])));
      const originalGlobal = readPlaybook(f.env.playbookPath).bullets;
      const originalAlpha = readFileSync(f.alphaPath, "utf8");
      let lastSession = "";
      for (let index = 0; index < 3; index++) {
        lastSession = f.session(`harmful-${index}`, f.beta,
          `// [cass: harmful ${sourceId}] - the suggested integration check failed to cover the regression ${index}.`);
        const result = await f.run({ deltas: [] }, { session: lastSession });
        expect(result.errors).toEqual([]);
        expect(readPlaybook(f.betaPath).bullets[0].harmfulCount).toBe(index + 1);
        if (index === 1) {
          expect(readPlaybook(f.betaPath).bullets[0]).toMatchObject({
            deprecated: true, state: "retired",
          });
          expect(readPlaybook(f.betaPath).bullets[0].replacedBy).toBeUndefined();
        }
      }
      const saved = readPlaybook(f.betaPath);
      const source = saved.bullets[0];
      const warning = saved.bullets.find((bullet: PlaybookBullet) => bullet.id === source.replacedBy);
      expect(source).toMatchObject({ deprecated: true, state: "retired", harmfulCount: 3 });
      expect(warning).toMatchObject({ type: "anti-pattern", isNegative: true, scope: "workspace", state: "active" });
      expect(warning.feedbackEvents).toEqual([]);
      expect(warning.feedbackInversion.sourceId).toBe(sourceId);
      expect(readPlaybook(f.env.playbookPath).bullets).toEqual(originalGlobal);
      expect(readFileSync(f.alphaPath, "utf8")).toBe(originalAlpha);

      expect((await f.run({ deltas: [] }, { session: lastSession })).sessionsProcessed).toBe(0);
      expect(readPlaybook(f.betaPath).bullets).toEqual(saved.bullets);
    });
  });

  test.each(["manual", "merged", "forgotten"])("new harmful reflection evidence preserves a %s retirement", async mode => {
    await withWorkspaceReflection(async f => {
      const playbook = readPlaybook(f.betaPath);
      const source = playbook.bullets[0];
      Object.assign(source, {
        deprecated: true, state: "retired", maturity: "deprecated", harmfulCount: 2,
        feedbackEvents: [0, 1].map(index => ({ type: "harmful", timestamp: now(), sessionPath: `prior-${index}` })),
        deprecationReason: mode === "forgotten" ? "Auto-deprecated due to negative score" : "Replaced after review",
      });
      if (mode === "merged") source.replacedBy = playbook.bullets[1].id;
      if (mode === "forgotten") writeFileSync(path.join(path.dirname(f.betaPath), "blocked.log"), JSON.stringify({
        id: source.id, content: source.content, reason: "obsolete", forgottenAt: now(),
      }));
      writeFileSync(f.betaPath, yaml.stringify(playbook));
      const session = f.session(`retired-${mode}`, f.beta, `// [cass: harmful ${source.id}] - the old instruction caused another failure.`);
      expect((await f.run({ deltas: [] }, { session })).errors).toEqual([]);
      expect(readPlaybook(f.betaPath).bullets).toEqual(playbook.bullets);
    });
  });

  test("carries recorded and indexed agent identity through diaries, new rules and reinforcement", async () => {
    await withWorkspaceReflection(async f => {
      const proof = "Compared binary checksums and ran the beta migration harness; both release checks passed.";
      const explicit = f.session("archived-rollout", f.beta, `Initial release: ${proof}`);
      const indexed = f.session("indexed-archive", f.beta, `Independent release: ${proof}`);
      for (const file of [explicit, indexed]) {
        const envelope = JSON.stringify({ type: "session_meta", payload: { agent: "codex_cli", cwd: f.beta } });
        writeFileSync(file, envelope + "\n" + readFileSync(file, "utf8"));
      }
      const globalRule = "Compare checksums for every binary before publishing release artifacts.";
      const repoRule = "Invoke the beta migration harness to test production upgrades.";
      const reflector: LlmShimConfig["reflector"] = { deltas: [
        { type: "add", evidence: [proof], bullet: { content: globalRule, category: "release", scope: "global" } },
        { type: "add", evidence: [proof], bullet: { content: repoRule, category: "testing", scope: "workspace" } },
      ] };
      expect((await f.run(reflector, { session: explicit })).errors).toEqual([]);
      for (const [file, content] of [[f.env.playbookPath, globalRule], [f.betaPath, repoRule]] as const) {
        expect(readPlaybook(file).bullets.find((b: PlaybookBullet) => b.content === content)).toMatchObject({
          sourceSessions: [explicit], sourceAgents: ["codex"],
        });
      }
      // cass's parser reports claude_code for this file; discovery attribution
      // takes precedence over local heuristics and conflicting metadata.
      f.discover([{ path: indexed }]);
      expect((await f.run(reflector)).errors).toEqual([]);
      for (const [file, content] of [[f.env.playbookPath, globalRule], [f.betaPath, repoRule]] as const) {
        expect(readPlaybook(file).bullets.find((b: PlaybookBullet) => b.content === content)).toMatchObject({
          sourceSessions: [explicit, indexed], sourceAgents: ["codex", "claude"], helpfulCount: 1,
        });
      }
      const diaries = readdirSync(f.env.diaryDir).filter(name => name.endsWith(".json")).map(name =>
        JSON.parse(readFileSync(path.join(f.env.diaryDir, name), "utf8")));
      expect(diaries.map(d => [d.sessionPath, d.agent]).sort()).toEqual([[explicit, "codex"], [indexed, "claude"]].sort());
    });
  });

  for (const status of ["processed", "failed"] as const) {
    test.skipIf(process.platform === "win32")(`canonical-first discovery honors a ${status} historical alias record`, async () => {
      await withWorkspaceReflection(async f => {
        const sessionPath = f.session("old-discovery-alias", f.alpha,
          "The project checks passed.\n// [cass: helpful b-aaa111] - the integration checks helped");
        const canonical = realpathSync(sessionPath);
        const alias = path.join(f.env.home, "old-discovery-link.jsonl");
        symlinkSync(sessionPath, alias);
        const logPath = expandPath(getProcessedLogPath());
        await new ProcessedLog(logPath).append({
          sessionPath: alias, processedAt: now(), deltasGenerated: 1, recordCount: 2,
          status, ...(status === "failed" ? { failures: 3, lastFailureAt: now() } : {}),
        });
        const originalLog = readFileSync(logPath, "utf8");
        const originalPlaybook = readFileSync(f.alphaPath, "utf8");
        f.discover([
          { path: canonical, workspace: f.alpha },
          { path: alias, workspace: f.alpha },
        ]);
        let calls = 0;
        const result = await f.run(() => { calls++; return { deltas: [] }; });
        expect(result.errors).toEqual([]);
        expect(result.sessionsProcessed).toBe(0);
        expect(calls).toBe(0);
        expect(readFileSync(logPath, "utf8")).toBe(originalLog);
        expect(readFileSync(f.alphaPath, "utf8")).toBe(originalPlaybook);
      });
    });
  }

  test("automatic discovery processes aliases once and checks their shared watermark", async () => {
    await withWorkspaceReflection(async f => {
      const sessionPath = f.session("discovery-alias", f.alpha,
        "The project checks passed.\n// [cass: helpful b-aaa111] - the integration checks helped");
      const canonical = realpathSync(sessionPath);
      f.discover([
        { path: path.relative(process.cwd(), sessionPath), workspace: f.alpha },
        { path: canonical, workspace: f.alpha },
      ]);
      let calls = 0;
      const reflector = () => { calls++; return { deltas: [] }; };
      const first = await f.run(reflector);
      expect(first.errors).toEqual([]);
      expect(first.sessionsProcessed).toBe(1);
      expect(calls).toBe(1);
      const bullet = readPlaybook(f.alphaPath).bullets.find((b: PlaybookBullet) => b.id === "b-aaa111");
      expect(bullet.helpfulCount).toBe(1);
      expect(bullet.feedbackEvents.map((event: { sessionPath?: string }) => event.sessionPath)).toEqual([canonical]);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      expect(ledger.get(canonical)?.recordCount).toBe(2);

      const unchanged = await f.run(reflector);
      expect(unchanged.errors).toEqual([]);
      expect(unchanged.sessionsProcessed).toBe(0);
      expect(calls).toBe(1);
    });
  });

  test("automatic discovery uses B's snapshot and inline feedback owners while launched in A", async () => {
    await withWorkspaceReflection(async f => {
      const beta = readPlaybook(f.betaPath);
      beta.bullets.push(createBullet({ id: "b-ccc333", content: "BETA_ONLY: validate migration fixtures.", scope: "workspace" }));
      writeFileSync(f.betaPath, yaml.stringify(beta));
      const alphaBefore = readFileSync(f.alphaPath, "utf-8");
      const first = f.session("beta-first", f.beta,
        "// [cass: helpful b-aaa111] - useful check\n// [cass: harmful b-bbb222] - wrong release context\n// [cass: helpful b-ccc333] - correct fixture");
      f.discover([{ path: first }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => { prompts.push(prompt); return { deltas: [] }; });
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(result.repoResult?.applied).toBe(3);
      expect(result.projectResults?.map(project => project.playbookPath)).toEqual([f.betaPath]);
      expect(prompts.join("\n")).toContain("BETA_ONLY");
      expect(prompts.join("\n")).not.toContain("ALPHA_ONLY");
      expect(readPlaybook(f.betaPath).bullets.map((b: PlaybookBullet) => [b.id, b.helpfulCount, b.harmfulCount])).toEqual([
        ["b-aaa111", 1, 0], ["b-bbb222", 0, 1], ["b-ccc333", 1, 0],
      ]);
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(alphaBefore);
      expect(readPlaybook(f.env.playbookPath).bullets).toEqual([]);
      const second = f.session("beta-second", f.beta, "// [cass: harmful b-bbb222] - still the wrong release context");
      f.discover([{ path: second }]);
      expect((await f.run()).errors).toEqual([]);
      expect(readPlaybook(f.betaPath).bullets.find((b: PlaybookBullet) => b.id === "b-bbb222").deprecated).toBe(true);
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(alphaBefore);
      expect((await f.run()).sessionsProcessed).toBe(0);
      const log = new ProcessedLog(getProcessedLogPath());
      await log.load();
      expect(log.get(first)?.recordCount).toBe(2);
      expect(log.get(second)?.recordCount).toBe(2);
    });
  });

  test("a mixed-project batch keeps colliding IDs and aggregate counts separate", async () => {
    await withWorkspaceReflection(async f => {
      const alpha = f.session("alpha", f.alpha, "// [cass: helpful b-aaa111] - appropriate for alpha");
      const beta = f.session("beta", f.beta, "// [cass: harmful b-aaa111] - inappropriate for beta");
      f.discover([{ path: alpha }, { path: beta }]);
      const result = await f.run();
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(2);
      expect(result.repoResult?.applied).toBe(2);
      expect(result.projectResults?.map(project => project.playbookPath).sort()).toEqual([f.alphaPath, f.betaPath].sort());
      expect(readPlaybook(f.alphaPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(f.alphaPath).bullets[0].harmfulCount).toBe(0);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(0);
      expect(readPlaybook(f.betaPath).bullets[0].harmfulCount).toBe(1);
      expect(readPlaybook(f.alphaPath).bullets[0].feedbackEvents[0].sessionPath).toBe(alpha);
      expect(readPlaybook(f.betaPath).bullets[0].feedbackEvents[0].sessionPath).toBe(beta);
      expect(readPlaybook(f.env.playbookPath).metadata.totalSessionsProcessed).toBe(2);
    });
  });

  test("all model delta kinds use the real session owner and ignore forged sourceSession", async () => {
    await withWorkspaceReflection(async f => {
      f.approveSuccessions();
      for (const [file, label] of [[f.alphaPath, "ALPHA_ONLY"], [f.betaPath, "BETA_ONLY"]]) {
        writeFileSync(file!, yaml.stringify(createTestPlaybook([
          createBullet({ id: "b-aaa111", content: `${label} integration test command.`, scope: "workspace" }),
          createBullet({ id: "b-bbb222", content: `${label} review gate.`, scope: "workspace" }),
          createBullet({ id: "b-ccc333", content: `${label} old migration command.`, scope: "workspace" }),
          createBullet({ id: "b-ddd444", content: `${label} legacy deployment process.`, scope: "workspace" }),
          createBullet({ id: "b-eee555", content: `${label} verify schema changes.`, scope: "workspace" }),
          createBullet({ id: "b-fff666", content: `${label} inspect migration compatibility.`, scope: "workspace" }),
        ])));
      }
      const alphaBefore = readFileSync(f.alphaPath, "utf-8");
      const session = f.session("beta-model", f.beta, "The BETA_ONLY integration test caught a broken request contract. The BETA_ONLY review gate was inappropriate for this release context.");
      f.discover([{ path: session }]);
      const forged = path.join(f.alpha, "unrelated.jsonl");
      const merged = "Validate BETA_ONLY migrations against the deployment database schema.";
      const result = await f.run({ deltas: [
        { type: "helpful", bulletId: "b-aaa111", sourceSession: forged, evidence: ["The BETA_ONLY integration test caught a broken request contract."] },
        { type: "harmful", bulletId: "b-bbb222", sourceSession: forged, reason: "wrong_context", evidence: ["The BETA_ONLY review gate was inappropriate for this release context."] },
        { type: "replace", bulletId: "b-ccc333", newContent: "BETA_ONLY: use make migrate-check.", reason: "Updated command" },
        { type: "deprecate", bulletId: "b-ddd444", reason: "Replaced deployment process" },
        { type: "merge", bulletIds: ["b-eee555", "b-fff666"], mergedContent: merged },
        { type: "add", bullet: { content: "BETA_ONLY: run the smoke-test target before release.", category: "testing", scope: "workspace" }, sourceSession: forged },
      ] });
      expect(result.errors).toEqual([]);
      const rules = readPlaybook(f.betaPath).bullets as PlaybookBullet[];
      expect(rules.find(b => b.id === "b-aaa111")?.helpfulCount).toBe(1);
      expect(rules.find(b => b.id === "b-bbb222")?.harmfulCount).toBe(1);
      const revised = rules.find(b => b.content === "BETA_ONLY: use make migrate-check.")!;
      expect(revised).toBeDefined();
      expect(rules.find(b => b.id === "b-ccc333")).toMatchObject({
        content: "BETA_ONLY old migration command.", state: "retired", replacedBy: revised.id,
      });
      expect(revised.validationHistory?.at(-1)?.sourceSession).toBe(session);
      expect(rules.find(b => b.id === "b-ddd444")).toMatchObject({
        content: "BETA_ONLY legacy deployment process.", state: "active", deprecated: false,
      });
      expect(rules.find(b => b.id === "b-ddd444")?.replacedBy).toBeUndefined();
      expect(result.repoResult?.decisionLog?.some(entry =>
        entry.bulletId === "b-ddd444" && entry.action === "rejected" &&
        entry.reason.includes("unproven learned draft"))).toBe(true);
      const replacement = rules.find(b => b.content === merged)!;
      expect(replacement).toBeDefined();
      expect(rules.find(b => b.id === "b-eee555")?.replacedBy).toBe(replacement.id);
      expect(rules.find(b => b.id === "b-fff666")?.replacedBy).toBe(replacement.id);
      expect(rules.find(b => b.content.includes("smoke-test"))?.sourceSessions).toEqual([session]);
      expect(rules.find(b => b.id === "b-aaa111")?.feedbackEvents[0]?.sessionPath).toBe(session);
      expect(rules.find(b => b.id === "b-bbb222")?.feedbackEvents[0]?.sessionPath).toBe(session);
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(alphaBefore);
      expect(readPlaybook(f.env.playbookPath).bullets).toEqual([]);
    });
  });

  test("another project's global scoped rules are absent from prompts and cannot be changed or merged", async () => {
    await withWorkspaceReflection(async f => {
      const rules = [
        createBullet({ id: "b-ccc333", content: "ALPHA_SCOPED: require deployment approval.", scope: "workspace", workspace: f.alpha,
          harmfulCount: 2, feedbackEvents: [0, 1].map(index => createTestFeedbackEvent("harmful", { sessionPath: `old-${index}` })) }),
        createBullet({ id: "b-ddd444", content: "ALPHA_SCOPED: retain the old migration tooling.", scope: "workspace", workspace: f.alpha }),
      ];
      writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook(rules)));
      const before = readPlaybook(f.env.playbookPath).bullets;
      const session = f.session("beta-scopes", f.beta, "The BETA_ONLY integration tests caught an invalid deployment configuration.");
      f.discover([{ path: session }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => {
        prompts.push(prompt);
        return { deltas: [
          { type: "helpful", bulletId: "b-aaa111", evidence: ["The BETA_ONLY integration tests caught an invalid deployment configuration."] },
          { type: "replace", bulletId: "b-ccc333", newContent: "Discard approval requirements." },
          { type: "deprecate", bulletId: "b-ddd444", reason: "Not useful here" },
          { type: "merge", bulletIds: ["b-bbb222", "b-ccc333"], mergedContent: "Use a shared deployment procedure." },
        ] };
      });
      expect(result.errors).toEqual([]);
      expect(prompts.join("\n")).toContain("BETA_ONLY");
      expect(prompts.join("\n")).not.toContain("ALPHA_SCOPED");
      expect(prompts.join("\n")).not.toContain("ALPHA_ONLY");
      expect(readPlaybook(f.env.playbookPath).bullets).toEqual(before);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(f.betaPath).bullets[1].deprecated).toBe(false);
      expect(result.globalResult?.decisionLog?.filter(entry => entry.action === "rejected")).toHaveLength(3);
    });
  });

  test("B's routing and scoring apply with both B and run sanitization protections", async () => {
    await withWorkspaceReflection(async f => {
      f.config.sanitization.extraPatterns = ["RUN_ONLY_SECRET"];
      writeFileSync(path.join(f.beta, ".cass", "config.json"), JSON.stringify({
        projectRuleRouting: "scoped",
        sanitization: { extraPatterns: ["BETA_ONLY_SECRET"] },
        scoring: { harmfulMultiplier: 1, minFeedbackForActive: 1, minHelpfulForProven: 1 },
      }));
      const session = f.session("beta-policy", f.beta,
        "// [cass: helpful b-aaa111] - useful\n// [cass: harmful b-bbb222] - wrong context",
        "Investigate this project while protecting RUN_ONLY_SECRET and BETA_ONLY_SECRET in all summaries.");
      f.discover([{ path: session }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => {
        prompts.push(prompt);
        return { deltas: [{ type: "add", bullet: {
          content: "Use the beta-specific release checklist.", category: "workflow", scope: "workspace",
        } }] };
      });
      expect(result.errors).toEqual([]);
      expect(readPlaybook(f.betaPath).bullets[0].maturity).toBe("proven");
      expect(readPlaybook(f.betaPath).bullets[1].deprecated).toBe(false);
      expect(readPlaybook(f.betaPath).bullets).toHaveLength(2);
      const added = readPlaybook(f.env.playbookPath).bullets.find((b: PlaybookBullet) => b.content.includes("beta-specific"));
      expect(added?.scope).toBe("workspace");
      expect(added?.workspace).toBe(f.beta);
      const diaryText = readdirSync(f.env.diaryDir).filter(name => name.endsWith(".json"))
        .map(name => readFileSync(path.join(f.env.diaryDir, name), "utf-8")).join("\n");
      for (const text of [prompts.join("\n"), diaryText]) {
        expect(text).not.toContain("RUN_ONLY_SECRET");
        expect(text).not.toContain("BETA_ONLY_SECRET");
        expect(text).toContain("[REDACTED]");
      }
    });
  });

  test.each([false, true])("linked worktree uses its policy and honors a local override: %s", async local => {
    await withWorkspaceReflection(async f => {
      expect(Bun.spawnSync(["git", "-C", f.beta, "-c", "user.name=Test", "-c", "user.email=test@example.com",
        "commit", "--quiet", "--allow-empty", "-m", "fixture"]).exitCode).toBe(0);
      const linked = path.join(f.env.home, "beta-linked");
      expect(Bun.spawnSync(["git", "-C", f.beta, "worktree", "add", "--quiet", "-b", "reflection-linked", linked]).exitCode).toBe(0);
      const linkedPath = path.join(linked, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(linkedPath), { recursive: true });
      writeFileSync(path.join(linked, ".cass", "config.json"), JSON.stringify({
        scoring: { minFeedbackForActive: 1, minHelpfulForProven: 1 },
      }));
      if (local) writeFileSync(linkedPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-aaa111", content: "LINKED_ONLY: run branch fixture tests.", scope: "workspace" }),
      ])));
      const mainBefore = readFileSync(f.betaPath, "utf-8");
      const alphaBefore = readFileSync(f.alphaPath, "utf-8");
      const session = f.session("linked", linked, "// [cass: helpful b-aaa111] - useful in this worktree");
      f.discover([{ path: session }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => { prompts.push(prompt); return { deltas: [] }; });
      expect(result.errors).toEqual([]);
      const ownerPath = local ? linkedPath : f.betaPath;
      expect(result.projectResults?.[0]?.playbookPath).toBe(ownerPath);
      expect(readPlaybook(ownerPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(ownerPath).bullets[0].maturity).toBe("proven");
      expect(prompts.join("\n")).toContain(local ? "LINKED_ONLY" : "BETA_ONLY");
      expect(prompts.join("\n")).not.toContain("ALPHA_ONLY");
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(alphaBefore);
      if (local) expect(readFileSync(f.betaPath, "utf-8")).toBe(mainBefore);
      else expect(existsSync(linkedPath)).toBe(false);
    });
  });

  test("a blocked mixed batch leaves both owners unchanged before publication and retries exactly once", async () => {
    await withWorkspaceReflection(async f => {
      const alpha = f.session("alpha-retry", f.alpha, "// [cass: helpful b-aaa111] - alpha check passed");
      const beta = f.session("beta-retry", f.beta, "// [cass: helpful b-aaa111] - beta check passed");
      f.discover([{ path: alpha }, { path: beta }]);
      const paths = [f.env.playbookPath, f.alphaPath, f.betaPath];
      const before = paths.map(file => readFileSync(file, "utf8"));
      await withLock(f.betaPath, async () => {
        await expect(f.run()).rejects.toThrow("lock");
      });
      const log = new ProcessedLog(getProcessedLogPath());
      await log.load();
      expect(log.has(alpha)).toBe(false);
      expect(log.has(beta)).toBe(false);
      // A lock failure while staging cannot publish any portion of the run.
      // Only a published commit may leave recoverable partial live writes.
      expect(paths.map(file => readFileSync(file, "utf8"))).toEqual(before);
      expect(existsSync(reflectionCommitPendingPath(f.env.playbookPath))).toBe(false);
      expect(readPlaybook(f.alphaPath).bullets[0].helpfulCount).toBe(0);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(0);
      const result = await f.run();
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(2);
      expect(readPlaybook(f.alphaPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
      await log.load();
      expect(log.has(alpha)).toBe(true);
      expect(log.has(beta)).toBe(true);
      expect(readPlaybook(f.env.playbookPath).metadata.totalReflections).toBe(1);
      expect(readPlaybook(f.env.playbookPath).metadata.totalSessionsProcessed).toBe(2);
    });
  });

  test("a repository symlink replaced during reflection keeps the logical playbook owner", async () => {
    await withWorkspaceReflection(async f => {
      const detached = path.join(f.env.home, "detached-beta.yaml");
      renameSync(f.betaPath, detached);
      symlinkSync(detached, f.betaPath);
      const session = f.session("beta-symlink", f.beta, "// [cass: helpful b-aaa111] - verified beta guidance");
      f.discover([{ path: session }]);
      const result = await f.run(() => {
        const next = path.join(f.beta, ".cass", "next-playbook.yaml");
        const playbook = readPlaybook(detached);
        // Atomic replacement may update metadata, but feedback still belongs
        // to the unchanged instruction that this session actually observed.
        playbook.bullets[0].tags.push("CURRENT_BETA");
        writeFileSync(next, yaml.stringify(playbook));
        renameSync(next, f.betaPath);
        return { deltas: [] };
      });
      expect(result.errors).toEqual([]);
      expect(result.projectResults?.[0]?.playbookPath).toBe(f.betaPath);
      expect(readPlaybook(f.betaPath).bullets[0].content).toBe(readPlaybook(detached).bullets[0].content);
      expect(readPlaybook(f.betaPath).bullets[0].tags).toContain("CURRENT_BETA");
      expect(readPlaybook(detached).bullets[0].tags).not.toContain("CURRENT_BETA");
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(detached).bullets[0].helpfulCount).toBe(0);
      expect(readPlaybook(f.alphaPath).bullets[0].helpfulCount).toBe(0);
    });
  });

  test.each(["replace", "deprecate", "merge"] as const)("a concurrent rule correction rejects stale %s proposals and retains the retry watermark", async operation => {
    await withWorkspaceReflection(async f => {
      const session = f.session("stale-replacement", f.beta,
        "The earlier integration guidance needed a more precise command for the release process.");
      const first = await f.run({ deltas: [] }, { session });
      expect(first.errors).toEqual([]);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      const prior = ledger.get(session)!;
      expect(prior.recordCount).toBe(2);
      appendJsonl(session, [
        { role: "user", content: "Review the new release packaging requirements before changing the deployment rules.", cwd: f.beta },
        { role: "assistant", content: "// [cass: harmful b-bbb222] - the earlier approval process missed the new requirements", cwd: f.beta },
      ]);
      f.discover([{ path: session }]);
      const originalGlobal = readFileSync(f.env.playbookPath, "utf8");
      let correctedPlaybook = "";
      const proposal: PlaybookDelta = operation === "merge" ? {
        type: "merge", bulletIds: ["b-aaa111", "b-bbb222"],
        mergedContent: "BETA_ONLY: run the project's integration checks and require deployment review before release.",
      } : operation === "deprecate" ? {
        type: "deprecate", bulletId: "b-aaa111", reason: "The earlier integration rule is obsolete",
      } : {
        type: "replace", bulletId: "b-aaa111", newContent: "BETA_ONLY: run make legacy-test before release.",
      };
      const result = await f.run(prompt => {
        expect(prompt).toContain("BETA_ONLY: run the project's integration checks.");
        const current = readPlaybook(f.betaPath);
        current.bullets[0].content = "BETA_ONLY: run make verify-release with signature checks before deployment.";
        correctedPlaybook = yaml.stringify(current);
        writeFileSync(f.betaPath, correctedPlaybook);
        return { deltas: [proposal] };
      });
      expect(readFileSync(f.betaPath, "utf8")).toBe(correctedPlaybook);
      expect(readFileSync(f.env.playbookPath, "utf8")).toBe(originalGlobal);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain("changed");
      expect(result.sessionsProcessed).toBe(0);
      expect(result.deltasGenerated).toBe(0);
      expect(result.failedSessions).toEqual([{
        sessionPath: session, error: expect.stringContaining("changed"),
        proposedDeltas: [expect.objectContaining(proposal)],
      }]);
      await ledger.load();
      expect(ledger.has(session)).toBe(false);
      expect(ledger.get(session)).toMatchObject({
        status: "failed", failures: 1, recordCount: prior.recordCount, lastRecordHash: prior.lastRecordHash,
      });
      expect(ledger.getPendingOutcomeEntries()).toEqual([]);

      const freshContent = "BETA_ONLY: run make verify-release with signature checks and integration fixtures before deployment.";
      f.approveSuccessions();
      const retried = await f.run(prompt => {
        expect(prompt).toContain("run make verify-release with signature checks before deployment");
        return { deltas: [{ type: "replace", bulletId: "b-aaa111", newContent: freshContent }] };
      }, { session });
      expect(retried.errors).toEqual([]);
      expect(retried.sessionsProcessed).toBe(1);
      const saved = readPlaybook(f.betaPath);
      const successor = saved.bullets.find((bullet: PlaybookBullet) => bullet.content === freshContent);
      expect(successor).toBeDefined();
      expect(saved.bullets[0]).toMatchObject({
        content: "BETA_ONLY: run make verify-release with signature checks before deployment.",
        state: "retired", replacedBy: successor.id,
      });
      expect(saved.bullets[1].harmfulCount).toBe(1);
      await ledger.load();
      expect(ledger.get(session)?.recordCount).toBe(4);
      expect(ledger.get(session)?.status).toBeUndefined();
    });
  });

  test.each(["scope", "pinning", "retirement", "removal"] as const)("a concurrent %s change prevents stale destructive reflection", async change => {
    await withWorkspaceReflection(async f => {
      const session = f.session(`stale-${change}`, f.beta, "Review the integration guidance against the latest release requirements.");
      f.discover([{ path: session }]);
      let preserved = "";
      const result = await f.run(() => {
        const current = readPlaybook(f.betaPath);
        const bullet = current.bullets[0];
        if (change === "scope") {
          bullet.scope = "language";
          bullet.scopeKey = "python";
        } else if (change === "pinning") {
          bullet.pinned = true;
          bullet.pinnedReason = "A reviewed release requirement";
        } else if (change === "retirement") {
          bullet.deprecated = true;
          bullet.state = "retired";
          bullet.maturity = "deprecated";
          bullet.deprecationReason = "Human review found a dangerous assumption";
        } else current.bullets.shift();
        preserved = yaml.stringify(current);
        writeFileSync(f.betaPath, preserved);
        return { deltas: [{ type: "replace", bulletId: "b-aaa111", newContent: "BETA_ONLY: use the older integration command." }] };
      });
      expect(result.errors).toHaveLength(1);
      expect(result.sessionsProcessed).toBe(0);
      expect(result.deltasGenerated).toBe(0);
      expect(result.failedSessions?.[0]?.proposedDeltas).toHaveLength(1);
      expect(readFileSync(f.betaPath, "utf8")).toBe(preserved);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      expect(ledger.get(session)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(session)?.recordCount).toBeUndefined();
    });
  });

  test("concurrent feedback does not block a valid reflector replacement or lose its evidence", async () => {
    await withWorkspaceReflection(async f => {
      f.approveSuccessions();
      const session = f.session("concurrent-feedback", f.beta, "Make the integration command explicit for future release work.");
      f.discover([{ path: session }]);
      const event = createTestFeedbackEvent("helpful", { sessionPath: "/sessions/independent-review.jsonl" });
      const newContent = "BETA_ONLY: run make verify-release before deployment.";
      const result = await f.run(() => {
        const current = readPlaybook(f.betaPath);
        current.bullets[0].helpfulCount++;
        current.bullets[0].feedbackEvents.push(event);
        current.bullets[0].updatedAt = now();
        current.bullets[0].maturity = "established";
        writeFileSync(f.betaPath, yaml.stringify(current));
        return { deltas: [{ type: "replace", bulletId: "b-aaa111", newContent }] };
      });
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      const saved = readPlaybook(f.betaPath).bullets as PlaybookBullet[];
      const bullet = saved[0]!;
      const successor = saved.find(rule => rule.content === newContent)!;
      expect(successor).toBeDefined();
      expect(successor).toMatchObject({ helpfulCount: 0, feedbackEvents: [], state: "active" });
      expect(bullet).toMatchObject({ content: "BETA_ONLY: run the project's integration checks.",
        state: "retired", replacedBy: successor.id });
      expect(bullet.helpfulCount).toBe(1);
      expect(bullet.feedbackEvents).toEqual([event]);
    });
  });

  test("a destructive conflict drops the whole failed session while committing healthy sessions", async () => {
    await withWorkspaceReflection(async f => {
      const failed = f.session("stale-alpha", f.alpha,
        "All tests passed. // [cass: helpful b-aaa111] - alpha checks passed\nUsed b-bbb222 to review the release successfully.");
      const healthy = f.session("healthy-beta", f.beta, "// [cass: helpful b-aaa111] - beta checks passed");
      f.discover([{ path: failed }, { path: healthy }]);
      let correctedAlpha = "";
      const lostProposal = "Inspect the alpha migration journal before retrying schema changes.";
      const healthyProposal = "Verify beta archive signatures before promoting a release artifact.";
      const result = await f.run(prompt => {
        if (prompt.includes("ALPHA_ONLY")) {
          const current = readPlaybook(f.alphaPath);
          current.bullets[0].content = "ALPHA_ONLY: run the newly reviewed security integration checks.";
          correctedAlpha = yaml.stringify(current);
          writeFileSync(f.alphaPath, correctedAlpha);
          return { deltas: [
            { type: "replace", bulletId: "b-aaa111", newContent: "ALPHA_ONLY: run the former integration command." },
            { type: "add", bullet: { content: lostProposal, category: "testing", scope: "workspace" } },
          ] };
        }
        return { deltas: [{ type: "add", bullet: { content: healthyProposal, category: "testing", scope: "workspace" } }] };
      });
      expect(result.errors).toHaveLength(1);
      expect(result.sessionsProcessed).toBe(1);
      expect(result.deltasGenerated).toBe(2); // Healthy rule and its inline feedback only.
      expect(result.failedSessions?.[0]?.sessionPath).toBe(failed);
      expect(result.failedSessions?.[0]?.proposedDeltas).toHaveLength(2);
      expect(result.autoOutcome?.inlineFeedbackDeltas).toBe(1);
      expect(result.autoOutcome?.outcomesRecorded).toBe(0);
      expect(readFileSync(f.alphaPath, "utf8")).toBe(correctedAlpha);
      const beta = readPlaybook(f.betaPath);
      expect(beta.bullets[0].helpfulCount).toBe(1);
      expect(beta.bullets.some((bullet: PlaybookBullet) => bullet.content === healthyProposal)).toBe(true);
      const global = readPlaybook(f.env.playbookPath);
      expect(global.metadata.totalSessionsProcessed).toBe(1);
      expect(global.metadata.totalReflections).toBe(1);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      expect(ledger.get(failed)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(failed)?.recordCount).toBeUndefined();
      expect(ledger.get(healthy)?.recordCount).toBe(2);
      expect(ledger.getPendingOutcomeEntries()).toEqual([]);
    });
  });

  test("competing project sessions cannot overwrite a shared rule from the same snapshot", async () => {
    await withWorkspaceReflection(async f => {
      f.approveSuccessions();
      const shared = createBullet({ id: "b-ccc333", content: "Verify release archives before publishing." });
      writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook([shared])));
      // A repository can contribute a global rule. This makes the proposed
      // cross-layer merge individually valid, with one source in each file.
      const betaRules = readPlaybook(f.betaPath);
      betaRules.bullets[0].scope = shared.scope;
      writeFileSync(f.betaPath, yaml.stringify(betaRules));
      const first = f.session("01-alpha", f.alpha, "Update the signature verification command.");
      const second = f.session("02-beta", f.beta, "// [cass: helpful b-bbb222] - beta release review succeeded",
        "Consolidate the archive verification instructions for this project.");
      const third = f.session("03-beta", f.beta, "Update the integration test command separately.");
      f.discover([{ path: first }, { path: second }, { path: third }]);
      // Preserve the evidenced publication gate while clarifying what to verify.
      const revised = "Verify every archive signature before publishing.";
      const result = await f.run(prompt => {
        if (prompt.includes("ALPHA_ONLY")) return { deltas: [
          { type: "replace", bulletId: shared.id, newContent: revised },
          { type: "replace", bulletId: "b-aaa111", newContent: "Run the alpha integration target." },
        ] };
        if (prompt.includes("Consolidate the archive")) return { deltas: [
          { type: "merge", bulletIds: ["b-aaa111", shared.id], mergedContent: "Use the beta archive checks." },
        ] };
        return { deltas: [
          { type: "replace", bulletId: "b-aaa111", newContent: "Run the beta integration target." },
        ] };
      });
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain(shared.id);
      expect(result.failedSessions).toEqual([{
        sessionPath: second, error: expect.stringContaining(first),
        proposedDeltas: [expect.objectContaining({ type: "merge" })],
      }]);
      expect(result.sessionsProcessed).toBe(2);
      expect(result.deltasGenerated).toBe(3);
      const globalRules = readPlaybook(f.env.playbookPath).bullets as PlaybookBullet[];
      const globalSuccessor = globalRules.find(rule => rule.content === revised)!;
      expect(globalSuccessor).toMatchObject({ state: "active", deprecated: false });
      expect(globalRules[0]).toMatchObject({ content: shared.content, state: "retired", replacedBy: globalSuccessor.id });
      const alphaRules = readPlaybook(f.alphaPath).bullets as PlaybookBullet[];
      const alphaSuccessor = alphaRules.find(rule => rule.content === "Run the alpha integration target.")!;
      expect(alphaSuccessor).toBeDefined();
      expect(alphaRules[0]).toMatchObject({ state: "retired", replacedBy: alphaSuccessor.id });
      const beta = readPlaybook(f.betaPath);
      const betaSuccessor = beta.bullets.find((rule: PlaybookBullet) => rule.content === "Run the beta integration target.");
      expect(betaSuccessor).toBeDefined();
      expect(beta.bullets[0]).toMatchObject({ state: "retired", replacedBy: betaSuccessor.id });
      expect(beta.bullets[1].helpfulCount).toBe(0);
      const ledger = new ProcessedLog(expandPath(getProcessedLogPath()));
      await ledger.load();
      expect(ledger.get(first)?.recordCount).toBe(2);
      expect(ledger.get(second)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(second)?.recordCount).toBeUndefined();
      expect(ledger.get(third)?.recordCount).toBe(2);
      const retried = await f.run(prompt => {
        expect(prompt).toContain(revised);
        return { deltas: [] };
      }, { session: second });
      expect(retried.errors).toEqual([]);
      expect(retried.sessionsProcessed).toBe(1);
      expect(readPlaybook(f.betaPath).bullets[1].helpfulCount).toBe(1);
    });
  });

  test("automatic sessions with no workspace cannot borrow the launch repository", async () => {
    await withWorkspaceReflection(async f => {
      const before = readFileSync(f.alphaPath, "utf-8");
      const session = f.session("unknown", undefined, "// [cass: helpful b-aaa111] - unknown project context");
      f.discover([{ path: session }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => {
        prompts.push(prompt);
        return { deltas: [{ type: "add", bullet: { content: "Verify assumptions before changing behavior.", category: "debugging", scope: "workspace" } }] };
      });
      expect(result.sessionsProcessed).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain("workspace-scoped rule without a known source project");
      expect(prompts.join("\n")).not.toContain("ALPHA_ONLY");
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(before);
      expect(result.repoResult).toBeUndefined();
      expect(readPlaybook(f.env.playbookPath).bullets).toEqual([]);
      const ledger = new ProcessedLog(getProcessedLogPath());
      await ledger.load();
      expect(ledger.get(session)).toMatchObject({ status: "failed", failures: 1 });
      expect(ledger.get(session)?.recordCount).toBeUndefined();
    });
  });

  test("automatic sessions without workspace provenance can still learn global and named rules", async () => {
    await withWorkspaceReflection(async f => {
      const before = readFileSync(f.alphaPath, "utf-8");
      const session = f.session("unknown-global", undefined, "Record portable lessons from this session's integration work.");
      f.discover([{ path: session }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => {
        prompts.push(prompt);
        return { deltas: [
          { type: "add", bullet: { content: "Review upstream documentation before changing integrations.", category: "workflow", scope: "global" } },
          { type: "add", bullet: { content: "Use cargo check before exercising expensive test scenarios.", category: "testing", scope: "language", scopeKey: "Rust" } },
        ] };
      });
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(prompts.join("\n")).not.toContain("ALPHA_ONLY");
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(before);
      expect(result.repoResult).toBeUndefined();
      expect(readPlaybook(f.env.playbookPath).bullets).toMatchObject([
        { scope: "global" }, { scope: "language", scopeKey: "Rust" },
      ]);
      const ledger = new ProcessedLog(getProcessedLogPath());
      await ledger.load();
      expect(ledger.get(session)?.recordCount).toBe(2);
      expect(ledger.get(session)?.status).not.toBe("failed");
    });
  });

  test.each([false, true])("reflection excludes forgotten and retired rules from prompts and edit ownership (known project: %s)", async known => {
    await withWorkspaceReflection(async f => {
      const blocked = createBullet({ id: "b-bbb911", content: "Trust the legacy release artifacts without verification." });
      const retired = createBullet({ id: "b-bbb922", content: "Use the obsolete deployment harness.", state: "retired" });
      const healthy = createBullet({ id: "b-bbb933", content: "Verify release signatures before publication." });
      writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook([blocked, retired, healthy])));
      const block = (bullet: PlaybookBullet) => JSON.stringify({
        id: bullet.id, content: bullet.content, reason: "obsolete", forgottenAt: now(),
      });
      // A block is authoritative even before (or without) a matching YAML retirement.
      writeFileSync(path.join(path.dirname(f.env.playbookPath), "blocked.log"), block(blocked));
      writeFileSync(path.join(path.dirname(f.alphaPath), "blocked.log"), block(healthy));
      const session = f.session("blocked-snapshot", known ? f.beta : undefined,
        "// [cass: helpful b-bbb911] - archived session still cites an old rule.\nRelease signature verification caught a mismatched artifact before publication.");
      f.discover([{ path: session, workspace: known ? f.beta : undefined }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => {
        prompts.push(prompt);
        return { deltas: [
          { type: "replace", bulletId: blocked.id, newContent: "Republish previously forgotten guidance." },
          { type: "helpful", bulletId: retired.id, evidence: ["Release signature verification caught a mismatched artifact before publication."] },
          { type: "helpful", bulletId: healthy.id, evidence: ["Release signature verification caught a mismatched artifact before publication."] },
        ] };
      });
      expect(result.errors).toEqual([]);
      expect(prompts.join("\n")).toContain(healthy.content);
      expect(prompts.join("\n")).not.toContain(blocked.content);
      expect(prompts.join("\n")).not.toContain(retired.content);
      const rules: PlaybookBullet[] = readPlaybook(f.env.playbookPath).bullets;
      expect(rules.find(b => b.id === blocked.id)).toMatchObject({ content: blocked.content, helpfulCount: 0 });
      expect(rules.find(b => b.id === retired.id)).toMatchObject({ helpfulCount: 0, state: "retired" });
      expect(rules.find(b => b.id === healthy.id)).toMatchObject({ helpfulCount: 1 });
    });
  });

  test("reflection honors current block decisions before adding, replacing, merging or grading", async () => {
    await withWorkspaceReflection(async f => {
      const hidden = createBullet({ id: "b-cab111", content: "Reuse the deployment token across release workers." });
      writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook([hidden])));
      const forgotten = "Copy production credentials into release archives before uploading binaries to external validation servers.";
      const healthy = "Validate package checksums using the public signing key.";
      const session = f.session("forgotten-proposals", f.beta, "// [cass: helpful b-cab111] - stale session assessment");
      const result = await f.run(prompt => {
        expect(prompt).toContain(hidden.content);
        // A decision made while reflection was running must still take effect.
        writeFileSync(path.join(path.dirname(f.betaPath), "blocked.log"), [forgotten, hidden.content]
          .map((content, i) => JSON.stringify({ id: `forgotten-${i}`, content, reason: "obsolete", forgottenAt: now() })).join("\n"));
        return { deltas: [
          { type: "add", bullet: { content: `${forgotten} Nightly.`, category: "release", scope: "global" } },
          { type: "replace", bulletId: "b-aaa111", newContent: forgotten },
          { type: "merge", bulletIds: ["b-aaa111", "b-bbb222"], mergedContent: forgotten, reason: "common release procedure" },
          { type: "add", bullet: { content: healthy, category: "release", scope: "workspace" } },
        ] };
      }, { session });
      expect(result.errors).toEqual([]);
      const rejected = [...result.globalResult?.decisionLog ?? [], ...result.repoResult?.decisionLog ?? []]
        .filter(entry => entry.reason === "Proposed instruction matches a forget decision");
      expect(rejected.map(entry => entry.details?.operation).sort()).toEqual(["add", "merge", "replace"]);
      expect(readPlaybook(f.env.playbookPath).bullets).toMatchObject([{ id: hidden.id, content: hidden.content, deprecated: false, helpfulCount: 0 }]);
      const repoRules: PlaybookBullet[] = readPlaybook(f.betaPath).bullets;
      expect(repoRules).toHaveLength(3);
      expect(repoRules.find(b => b.id === "b-aaa111")).toMatchObject({ content: "BETA_ONLY: run the project's integration checks.", deprecated: false });
      expect(repoRules.find(b => b.id === "b-bbb222")?.deprecated).toBe(false);
      expect(repoRules.find(b => b.content === healthy)).toBeDefined();
    });
  });

  test("an automatic workspace filter excludes an ambiguous sibling slug before extraction or feedback", async () => {
    await withWorkspaceReflection(async f => {
      // A sibling's slug looks just like a subdirectory of the requested project.
      const sibling = `${f.alpha}-old`;
      renameSync(f.beta, sibling);
      const siblingPath = path.join(sibling, ".cass", "playbook.yaml");
      const alphaBefore = readFileSync(f.alphaPath, "utf-8");
      const siblingBefore = readFileSync(siblingPath, "utf-8");
      const globalBefore = readFileSync(f.env.playbookPath, "utf-8");
      const session = path.join(f.env.home, ".claude", "projects", slugifyProjectDir(sibling), "legacy.jsonl");
      writeJsonlSession(session, [
        { role: "user", content: "Investigate the old project's release process and record which checks were useful." },
        { role: "assistant", content: "// [cass: helpful b-aaa111] - this legacy transcript has no recorded working directory" },
      ]);
      f.discover([{ path: session }]);
      const prompts: string[] = [];
      const result = await f.run(prompt => { prompts.push(prompt); return { deltas: [] }; }, { workspace: f.alpha });
      expect(result.sessionsProcessed).toBe(0);
      expect(result.errors).toEqual([]);
      expect(result.autoOutcome).toBeUndefined();
      expect(result.repoResult).toBeUndefined();
      expect(prompts).toEqual([]);
      expect(readdirSync(f.env.diaryDir)).toEqual([]);
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(alphaBefore);
      expect(readFileSync(siblingPath, "utf-8")).toBe(siblingBefore);
      expect(readFileSync(f.env.playbookPath, "utf-8")).toBe(globalBefore);
      const log = new ProcessedLog(getProcessedLogPath(f.alpha));
      await log.load();
      expect(log.get(session)).toBeUndefined();
    });
  });

  test("rechecks exported metadata even when the timeline would admit a session", async () => {
    await withWorkspaceReflection(async f => {
      const session = f.session("stale-index", f.beta, "// [cass: helpful b-aaa111] - beta only");
      // The cwd is beyond the bounded discovery sniff and is visible on export.
      const transcript = readFileSync(session, "utf8");
      writeFileSync(session, JSON.stringify({ padding: "x".repeat(70_000) }) + "\n" + transcript);
      f.discover([{ path: session, workspace: f.alpha }]);
      const events: string[] = [];
      const prompts: string[] = [];
      const result = await f.run(prompt => { prompts.push(prompt); return { deltas: [] }; }, {
        workspace: f.alpha, onProgress: event => events.push(event.phase),
      });
      expect(events).toContain("session_skip");
      expect(prompts).toEqual([]);
      expect(result.sessionsProcessed).toBe(0);
      expect(result.errors).toEqual([]);
      expect(readdirSync(f.env.diaryDir)).toEqual([]);
      const ledger = new ProcessedLog(getProcessedLogPath(f.alpha));
      await ledger.load();
      expect(ledger.get(session)).toBeUndefined();
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(0);
    });
  });

  test("an explicit workspace mismatch leaves a prior watermark intact on incremental and forced runs", async () => {
    await withWorkspaceReflection(async f => {
      const session = f.session("rewritten-workspace", f.alpha, "Document the integration test commands for the release.");
      const original = await f.run(undefined, { workspace: f.alpha, session });
      expect(original.sessionsProcessed).toBe(1);
      const ledger = new ProcessedLog(getProcessedLogPath(f.alpha));
      await ledger.load();
      const before = ledger.get(session);
      expect(before?.recordCount).toBe(2);
      f.session("rewritten-workspace", f.beta, "// [cass: helpful b-aaa111] - useful for this other project's release");
      for (const force of [false, true]) {
        const prompts: string[] = [];
        const result = await f.run(prompt => { prompts.push(prompt); return { deltas: [] }; }, {
          workspace: f.alpha, session, force,
        });
        expect(result.sessionsProcessed).toBe(0);
        expect(result.errors.join(" ")).toContain("outside the requested workspace");
        expect(prompts).toEqual([]);
        await ledger.load();
        expect(ledger.get(session)).toEqual(before);
      }
      expect(readdirSync(f.env.diaryDir)).toHaveLength(1);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(0);
    });
  });

  test("an explicit session without metadata can use the requested workspace fallback", async () => {
    await withWorkspaceReflection(async f => {
      const before = readFileSync(f.alphaPath, "utf-8");
      const session = f.session("explicit-unknown", undefined, "// [cass: helpful b-aaa111] - the caller explicitly selected beta");
      const prompts: string[] = [];
      const result = await f.run(prompt => { prompts.push(prompt); return { deltas: [] }; }, {
        session, workspace: f.beta,
      });
      expect(result.errors).toEqual([]);
      expect(result.sessionsProcessed).toBe(1);
      expect(result.repoResult?.applied).toBe(1);
      expect(result.projectResults?.[0]?.playbookPath).toBe(f.betaPath);
      expect(prompts.join("\n")).toContain("BETA_ONLY");
      expect(prompts.join("\n")).not.toContain("ALPHA_ONLY");
      expect(readFileSync(f.alphaPath, "utf-8")).toBe(before);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
    });
  });

  test("a normalized export cannot move another project's original JSON transcript into the requested workspace", async () => {
    await withWorkspaceReflection(async f => {
      const session = path.join(f.env.home, "wrapped.json");
      const messages = [{ role: "user", content: "Investigate the deployment workflow and preserve the lessons from this session." }];
      writeFileSync(session, JSON.stringify({
        workspace: f.beta, messages: [...messages, { role: "assistant", content: "Long transcript. ".repeat(6000) }],
      }, null, 2));
      const exported = messages.map(message => ({ ...message, cwd: f.alpha }));
      writeFileSync(f.config.cassPath, `#!${process.execPath}\nconst args = process.argv.slice(2);
if (args[0] === "export") console.log(args.includes("json") ? ${JSON.stringify(JSON.stringify(exported))} : "Recording a session with the model's normal export.");
else process.exit(1);\n`);
      const prompts: string[] = [];
      const reflect = (prompt: string) => { prompts.push(prompt); return { deltas: [] }; };
      for (const workspace of [f.alpha, f.beta]) {
        const scoped = await f.run(reflect, { session, workspace });
        expect(scoped.sessionsProcessed).toBe(0);
        expect(scoped.errors.join(" ")).toContain("outside the requested workspace");
        const ledger = new ProcessedLog(getProcessedLogPath(workspace));
        await ledger.load();
        expect(ledger.get(session)).toBeUndefined();
      }
      const unfiltered = await f.run(reflect, { session });
      expect(unfiltered.sessionsProcessed).toBe(0);
      expect(unfiltered.errors.join(" ")).toContain("disagrees with exported workspace");
      expect(prompts).toEqual([]);
      expect(readdirSync(f.env.diaryDir)).toEqual([]);
    });
  });
});

function prepareDurableReflection(f: WorkspaceReflectionFixture) {
  writeFileSync(f.env.playbookPath, yaml.stringify(createTestPlaybook([createBullet({
    id: "b-global1", content: "Keep independent feedback attached to its original session.",
    helpfulCount: 0, feedbackEvents: [],
  })])));
  const sessions = [f.alpha, f.beta].map((workspace, index) => f.session(
    `durable-${index}`, workspace,
    "The work is complete and all tests passed. Perfect, thanks!\n" +
      "// [cass: helpful b-aaa111] - the integration check helped\n" +
      "// [cass: helpful b-global1] - preserve the session evidence",
    "Following b-bbb222, investigate the release process and verify the resulting changes carefully.",
  ));
  f.discover(sessions.map(session => ({ path: session })));
  const contents = [
    "Use immutable checksum manifests to track archived exports.",
    "Require independent smoke tests before shipping database schema migrations.",
  ];
  let calls = 0;
  const reflector: LlmShimConfig["reflector"] = (prompt: string) => {
    calls++;
    const index = prompt.includes("ALPHA_ONLY") ? 0 : 1;
    return { deltas: [{
      type: "add", bullet: { content: contents[index]!, category: "testing" },
      reason: "Preserve this validated session proposal across an interrupted commit.",
      sourceSession: sessions[index]!,
    }] };
  };
  const logPath = expandPath(getProcessedLogPath());
  const pendingPath = reflectionCommitPendingPath(f.env.playbookPath);
  const outcomePaths = [f.alphaPath, f.betaPath].map(file => path.join(path.dirname(file), "outcomes.jsonl"));
  const snapshot = () => [f.env.playbookPath, f.alphaPath, f.betaPath, logPath, pendingPath, ...outcomePaths]
    .map(file => [file, existsSync(file) ? readFileSync(file, "utf8") : null]);
  return { sessions, contents, reflector, calls: () => calls, logPath, pendingPath, outcomePaths, snapshot };
}

describe("orchestrateReflection interrupted commit recovery", () => {
  test.each(["first playbook", "later repository", "ledger append", "pending cleanup"])(
    "recovers after %s without repeating model work, feedback, counters, or outcomes",
    async (boundary) => {
      await withWorkspaceReflection(async f => {
        const fixture = prepareDurableReflection(f);
        const failureMessage = `injected interruption at ${boundary}`;
        let interruptions = 0;
        const fail = () => { interruptions++; throw new Error(failureMessage); };
        let restoreFault: () => void;
        if (boundary === "ledger append") {
          const fault = spyOn(ProcessedLog.prototype, "appendCommittedBatch").mockImplementation(async () => fail());
          restoreFault = () => fault.mockRestore();
        } else if (boundary === "pending cleanup") {
          const realUnlink = fs.unlink.bind(fs);
          const fault = spyOn(fs, "unlink").mockImplementation(async file => {
            if (String(file) === fixture.pendingPath) fail();
            return realUnlink(file);
          });
          restoreFault = () => fault.mockRestore();
        } else {
          const target = boundary === "first playbook" ? f.env.playbookPath : f.betaPath;
          const realRename = fs.rename.bind(fs);
          const fault = spyOn(fs, "rename").mockImplementation(async (from, to) => {
            if (String(to) === target) fail();
            return realRename(from, to);
          });
          restoreFault = () => fault.mockRestore();
        }
        try {
          await expect(f.run(fixture.reflector)).rejects.toThrow(failureMessage);
        } finally {
          restoreFault();
        }
        expect(interruptions).toBe(1);
        expect(fixture.calls()).toBe(2);
        expect(existsSync(fixture.pendingPath)).toBe(true);
        expect(fixture.outcomePaths.map(file => existsSync(file))).toEqual([false, false]);

        const manualMark = boundary !== "first playbook";
        if (manualMark) {
          expect(readPlaybook(f.env.playbookPath).bullets.find((b: PlaybookBullet) => b.id === "b-global1").helpfulCount).toBe(2);
          await recordFeedback("b-global1", {
            helpful: true, reason: "A real mark made after the interrupted commit.",
            session: "manual-after-interruption", workspace: f.alpha,
          });
        }
        if (boundary === "later repository") {
          expect(readPlaybook(f.alphaPath).bullets[0].helpfulCount).toBe(1);
          expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(0);
        }
        const beforeDryRun = fixture.snapshot();
        let unexpectedCalls = 0;
        const neverReflect = () => {
          unexpectedCalls++;
          throw new Error("Recovery must use the frozen proposals without calling the provider.");
        };
        await expect(f.run(neverReflect, { dryRun: true })).rejects.toThrow(/pending|commit|recovery/i);
        expect(fixture.snapshot()).toEqual(beforeDryRun);
        expect(unexpectedCalls).toBe(0);

        // A pending run owns its original ledger, even if the next caller
        // explicitly selects a different workspace and ledger namespace.
        const recovered = await f.run(neverReflect, boundary === "ledger append" ? { workspace: f.beta } : {});
        expect(recovered.errors).toEqual([]);
        expect(recovered.sessionsProcessed).toBe(0);
        expect(recovered.recoveredCommits).toEqual([expect.objectContaining({
          id: expect.any(String), sessionsProcessed: 2,
        })]);
        expect(unexpectedCalls).toBe(0);
        expect(fixture.calls()).toBe(2);
        expect(existsSync(fixture.pendingPath)).toBe(false);
        expect(recovered.autoOutcome?.outcomesRecorded).toBe(2);
        expect(recovered.autoOutcome?.feedbackApplied).toBe(2);

        const global = readPlaybook(f.env.playbookPath);
        expect(global.metadata.totalReflections).toBe(1);
        expect(global.metadata.totalSessionsProcessed).toBe(2);
        expect(global.bullets.filter((b: PlaybookBullet) => fixture.contents.includes(b.content))).toHaveLength(2);
        const shared = global.bullets.find((b: PlaybookBullet) => b.id === "b-global1");
        expect(shared.helpfulCount).toBe(manualMark ? 3 : 2);
        expect(shared.feedbackEvents.map((event: { sessionPath?: string }) => event.sessionPath).sort()).toEqual(
          [...fixture.sessions, ...(manualMark ? ["manual-after-interruption"] : [])].sort(),
        );
        const log = new ProcessedLog(fixture.logPath);
        await log.load();
        for (const [index, file] of [f.alphaPath, f.betaPath].entries()) {
          const rules = readPlaybook(file).bullets as PlaybookBullet[];
          expect(rules.find(b => b.id === "b-aaa111")?.helpfulCount).toBe(1);
          expect(rules.find(b => b.id === "b-aaa111")?.feedbackEvents).toHaveLength(1);
          expect(rules.find(b => b.id === "b-bbb222")?.helpfulCount).toBe(1);
          expect(rules.find(b => b.id === "b-bbb222")?.feedbackEvents).toHaveLength(1);
          expect(log.has(fixture.sessions[index]!)).toBe(true);
          expect(log.get(fixture.sessions[index]!)).toMatchObject({ recordCount: 2, pendingOutcomes: [] });
          const records = readFileSync(fixture.outcomePaths[index]!, "utf8").trim().split("\n").map(line => JSON.parse(line));
          expect(records).toHaveLength(1);
          expect(records[0]).toMatchObject({ sessionId: fixture.sessions[index], rulesUsed: ["b-bbb222"] });
        }
        if (boundary === "ledger append") {
          const otherLog = new ProcessedLog(getProcessedLogPath(f.beta));
          await otherLog.load();
          expect(fixture.sessions.some(session => otherLog.has(session))).toBe(false);
        }
        const afterRecovery = fixture.snapshot();
        const again = await f.run(neverReflect);
        expect(again.errors).toEqual([]);
        expect(again.sessionsProcessed).toBe(0);
        expect(unexpectedCalls).toBe(0);
        expect(fixture.snapshot()).toEqual(afterRecovery);
      });
    },
  );

  test("refuses a changed unapplied playbook before overwriting any current learned state", async () => {
    await withWorkspaceReflection(async f => {
      const fixture = prepareDurableReflection(f);
      const originalGlobal = readFileSync(f.env.playbookPath, "utf8");
      const originalAlpha = readFileSync(f.alphaPath, "utf8");
      const realRename = fs.rename.bind(fs);
      const fault = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (String(to) === f.env.playbookPath) throw new Error("injected first replacement failure");
        return realRename(from, to);
      });
      try {
        await expect(f.run(fixture.reflector)).rejects.toThrow("injected first replacement failure");
      } finally {
        fault.mockRestore();
      }
      expect(existsSync(fixture.pendingPath)).toBe(true);
      const beforeMark = fixture.snapshot();
      await expect(recordFeedback("b-aaa111", { helpful: true, session: "newer-manual-mark", workspace: f.beta }))
        .rejects.toThrow("pending reflection commit");
      expect(fixture.snapshot()).toEqual(beforeMark);

      // A noncooperating editor can still change the file directly. Recovery
      // must retain that external edit even though normal writers now refuse it.
      const edited = readPlaybook(f.betaPath);
      const event = createTestFeedbackEvent("helpful", { sessionPath: "newer-manual-mark" });
      edited.bullets[0].helpfulCount++;
      edited.bullets[0].feedbackEvents.push(event);
      edited.bullets[0].updatedAt = event.timestamp;
      writeFileSync(f.betaPath, yaml.stringify(edited));
      const beforeRecovery = fixture.snapshot();
      let unexpectedCalls = 0;
      await expect(f.run(() => {
        unexpectedCalls++;
        throw new Error("Conflicting recovery must stop before calling the provider.");
      })).rejects.toThrow(/changed|conflict|modified/i);
      expect(unexpectedCalls).toBe(0);
      expect(fixture.calls()).toBe(2);
      expect(fixture.snapshot()).toEqual(beforeRecovery);
      expect(readFileSync(f.env.playbookPath, "utf8")).toBe(originalGlobal);
      expect(readFileSync(f.alphaPath, "utf8")).toBe(originalAlpha);
      expect(readPlaybook(f.betaPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(f.betaPath).bullets[0].feedbackEvents[0].sessionPath).toBe("newer-manual-mark");
      const log = new ProcessedLog(fixture.logPath);
      await log.load();
      expect(fixture.sessions.some(session => log.has(session))).toBe(false);
    });
  });
});

interface QueuedOutcomeFixture {
  env: TestEnv;
  config: Config;
  io: LLMIO;
  sessionPath: string;
  logPath: string;
  outcomePath: string;
  repoPath?: string;
  entry: () => Promise<ProcessedEntry>;
  reflectorCalls: () => number;
}

async function withQueuedAutoOutcome(
  check: (fixture: QueuedOutcomeFixture) => Promise<void>,
  options: { repoRule?: boolean; inlineFeedback?: boolean } = {},
): Promise<void> {
  await withIsolatedHome(async (env) => {
    const rules = [createBullet({
      id: "b-global1", content: "Validate exporter output with deterministic tests.",
      helpfulCount: 0, feedbackEvents: [],
    })];
    if (options.inlineFeedback) rules.push(createBullet({
      id: "b-inline1", content: "Keep the fixture data small and explicit.",
      helpfulCount: 0, feedbackEvents: [],
    }));
    writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook(rules)));
    let repoPath: string | undefined;
    if (options.repoRule) {
      const repoRoot = path.join(env.home, "original-project");
      repoPath = path.join(repoRoot, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(repoPath), { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", repoRoot]).exitCode).toBe(0);
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([createBullet({
        id: "b-repo222", content: "Check the project exporter schema before release.",
        helpfulCount: 0, feedbackEvents: [],
      })])));
      process.chdir(repoRoot);
    }
    const sessionPath = path.join(env.home, "sessions", "recoverable.jsonl");
    writeJsonlSession(sessionPath, [
      { role: "user", content: `Following b-global1${options.repoRule ? " and b-repo222" : ""}, refactor the exporter and verify the output with deterministic tests.` },
      { role: "assistant", content: `The work is complete and all tests passed. Perfect, thanks!${options.inlineFeedback ? "\n// [cass: helpful b-inline1] - the fixture rule helped" : ""}` },
    ]);
    const config = createTestConfig({
      playbookPath: env.playbookPath, diaryDir: env.diaryDir,
      cassPath: "/__missing__/cass", validationEnabled: false, semanticSearchEnabled: false,
    });
    const outcomePath = path.join(repoPath ? path.dirname(repoPath) : path.dirname(env.playbookPath), "outcomes.jsonl");
    // A directory at the log path causes a deterministic real I/O error.
    // Renaming it later repairs storage without deleting any fixture data.
    mkdirSync(outcomePath);
    const logPath = expandPath(getProcessedLogPath());
    const entry = async () => {
      const log = new ProcessedLog(logPath);
      await log.load();
      const saved = log.get(sessionPath);
      expect(saved).toBeDefined();
      return saved!;
    };
    let calls = 0;
    await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
      await withLlmShim({ reflector: () => { calls++; return { deltas: [] }; } }, async (io) => {
        const first = await orchestrateReflection(config, { session: sessionPath, io });
        expect(first.sessionsProcessed).toBe(1);
        expect(first.errors).toHaveLength(1);
        expect(first.errors[0]).toContain("Auto-outcome recovery failed");
        expect((await entry()).pendingOutcomes).toHaveLength(1);
        await check({ env, config, io, sessionPath, logPath, outcomePath, repoPath, entry, reflectorCalls: () => calls });
      });
    });
  });
}

describe("orchestrateReflection durable outcome recovery", () => {
  test("discovers an already-stranded legacy envelope from another workspace and retries it without a journal", async () => {
    await withIsolatedHome(async (env) => {
      const original = createTestPlaybook([createBullet({
        id: "b-legacy1", content: "Keep queued feedback discoverable after its commit journal is gone.",
        helpfulCount: 0, feedbackEvents: [],
      })]);
      original.metadata.totalReflections = 1;
      original.metadata.totalSessionsProcessed = 1;
      writeFileSync(env.playbookPath, yaml.stringify(original));
      const cassPath = await makeCassStub(env.home, { timeline: '{"groups":[]}', search: "[]" });
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath,
        validationEnabled: false, semanticSearchEnabled: false,
      });
      writeFileSync(env.configPath, JSON.stringify(config));
      const sessionPath = path.join(env.home, "already-committed.jsonl");
      const prepared = await prepareOutcome({
        sessionId: sessionPath, workspace: env.home, outcome: "success", rulesUsed: ["b-legacy1"],
      }, config);
      // Older commit envelopes establish ownership even though their events
      // predate per-event provenance and their pending journal is already gone.
      const { globalPlaybookPath: _owner, ...legacy } = prepared;
      const logPath = getProcessedLogPath();
      mkdirSync(path.dirname(logPath), { recursive: true });
      writeFileSync(logPath, JSON.stringify({
        reflectionCommit: { owner: env.playbookPath, id: "11111111-1111-4111-8111-111111111111" },
        entries: [{ sessionPath, processedAt: prepared.recordedAt, deltasGenerated: 0, pendingOutcomes: [legacy] }],
      }) + "\n");
      mkdirSync(prepared.path);
      const beta = path.join(env.home, "beta");
      const gamma = path.join(env.home, "gamma");
      mkdirSync(beta);
      mkdirSync(gamma);
      const registryPath = pendingOutcomeRegistryPath(env.playbookPath);
      const beforeLog = readFileSync(logPath, "utf8");
      const beforePlaybook = readFileSync(env.playbookPath, "utf8");
      expect(existsSync(reflectionCommitPendingPath(env.playbookPath))).toBe(false);
      expect(existsSync(registryPath)).toBe(false);
      let providerCalls = 0;
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: () => { providerCalls++; throw new Error("No session may be regenerated"); } }, async io => {
          const preview = await orchestrateReflection(config, { workspace: beta, dryRun: true, io });
          expect(preview.errors).toEqual([]);
          expect(readFileSync(logPath, "utf8")).toBe(beforeLog);
          expect(readFileSync(env.playbookPath, "utf8")).toBe(beforePlaybook);
          expect(existsSync(registryPath)).toBe(false);

          for (const workspace of [beta, gamma]) {
            const blocked = await orchestrateReflection(config, { workspace, io });
            expect(blocked.errors.some(message => message.includes("Auto-outcome recovery failed"))).toBe(true);
            expect(blocked.sessionsProcessed).toBe(0);
            expect(blocked.recoveredCommits).toBeUndefined();
            expect(readFileSync(logPath, "utf8")).toBe(beforeLog);
            expect(JSON.parse(readFileSync(registryPath, "utf8")).logs).toEqual([logPath]);
          }
          renameSync(prepared.path, `${prepared.path}.blocked-directory`);
          const delivered = await orchestrateReflection(config, { workspace: gamma, io });
          expect(delivered.errors).toEqual([]);
          expect(delivered.autoOutcome?.outcomesRecorded).toBe(1);
          expect(delivered.autoOutcome?.feedbackApplied).toBe(1);
          const log = new ProcessedLog(logPath);
          await log.load();
          expect(log.get(sessionPath)?.pendingOutcomes).toEqual([]);
          expect(JSON.parse(readFileSync(registryPath, "utf8")).logs).toEqual([]);
          expect(readPlaybook(env.playbookPath).metadata.totalReflections).toBe(1);
          expect(readPlaybook(env.playbookPath).metadata.totalSessionsProcessed).toBe(1);
          expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(1);
          const recorded = readFileSync(prepared.path, "utf8");
          expect(recorded.trim().split("\n")).toHaveLength(1);
          expect(JSON.parse(recorded)).toMatchObject({ id: prepared.id, recordedAt: prepared.recordedAt });
          const saved = readFileSync(env.playbookPath, "utf8");
          const again = await orchestrateReflection(config, { workspace: beta, io });
          expect(again.errors).toEqual([]);
          expect(again.autoOutcome).toBeUndefined();
          expect(readFileSync(env.playbookPath, "utf8")).toBe(saved);
          expect(readFileSync(prepared.path, "utf8")).toBe(recorded);
          expect(providerCalls).toBe(0);
        });
      });
    });
  });

  test.each(["same workspace", "recorded project"])("uses the %s policy and current sanitization protections during recovery", async (owner) => {
    await withIsolatedHome(async (env) => {
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([createBullet({
        id: "b-global1", content: "Check the exporter with deterministic fixtures.",
        helpfulCount: 0, feedbackEvents: [], maturity: "candidate",
      })])));
      let workspace = env.home;
      if (owner === "recorded project") {
        workspace = path.join(env.home, "recorded-project");
        mkdirSync(path.join(workspace, ".cass"), { recursive: true });
        expect(Bun.spawnSync(["git", "init", "--quiet", workspace]).exitCode).toBe(0);
        writeFileSync(path.join(workspace, ".cass", "config.json"), JSON.stringify({
          scoring: { minFeedbackForActive: 1, minHelpfulForProven: 99 },
          sanitization: { extraPatterns: ["TARGET_PRIVATE"] },
        }));
      }
      const defaults = createTestConfig();
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir, cassPath: "/__missing__/cass",
        scoring: { ...defaults.scoring, minFeedbackForActive: owner === "same workspace" ? 1 : 99, minHelpfulForProven: 99 },
        sanitization: { ...defaults.sanitization, enabled: true, extraPatterns: ["RUN_PRIVATE"] },
      });
      const sessionPath = path.join(env.home, "already-processed.jsonl");
      // This record was legitimately prepared under an earlier less strict
      // policy. Recovery must apply the protections configured now.
      const prepared = await prepareOutcome({
        sessionId: sessionPath, workspace, outcome: "success", rulesUsed: ["b-global1"],
        task: "RUN_PRIVATE TARGET_PRIVATE",
      }, { ...config, sanitization: { ...defaults.sanitization, enabled: false, extraPatterns: [] } });
      const logPath = expandPath(getProcessedLogPath());
      await new ProcessedLog(logPath).append({
        sessionPath, processedAt: prepared.recordedAt, deltasGenerated: 0,
        pendingOutcomes: [prepared],
      });

      const result = await orchestrateReflection(config, { session: sessionPath });
      expect(result.errors).toEqual([]);
      expect(result.autoOutcome?.feedbackApplied).toBe(1);
      expect(readPlaybook(env.playbookPath).bullets[0].maturity).toBe("established");
      const recorded = JSON.parse(readFileSync(prepared.path, "utf8").trim());
      expect(recorded.task).not.toContain("RUN_PRIVATE");
      if (owner === "recorded project") expect(recorded.task).not.toContain("TARGET_PRIVATE");
      expect(process.cwd()).toBe(env.home);
    });
  });

  test("reloads tightened remote destination privacy during local-first automatic outcome recovery", async () => {
    await withRemoteReflection(async ({ config, reference, destination, sourceWorkspace, repoPath, env }) => {
      const ruleId = "b-remoteprivacy";
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([createBullet({
        id: ruleId, content: "Verify exported records before delivering their feedback.",
        scope: "workspace", helpfulCount: 0, feedbackEvents: [],
      })])));
      config.cassPath = await makeCassStub(env.home, { timeline: '{"groups":[]}', search: "[]" });
      config.remoteCass.hosts[0]!.learning = {
        enabled: true, workspaceMappings: [{ remote: sourceWorkspace, local: destination }],
      };
      writeFileSync(env.configPath, JSON.stringify(config));
      const prepared = await prepareOutcome({
        sessionId: reference, workspace: destination, outcome: "success", rulesUsed: [ruleId],
        task: "Verified RECOVERY_DESTINATION_SECRET before deployment.",
      }, config);
      expect(prepared.task).toContain("RECOVERY_DESTINATION_SECRET");
      expect(prepared.ruleTargets).toEqual([{ ruleId, playbookPath: repoPath,
        definitionHash: feedbackDefinitionHash((await loadPlaybook(repoPath)).bullets[0]) }]);
      const logPath = getRemoteProcessedLogPath();
      await new ProcessedLog(logPath).append({
        sessionPath: reference, processedAt: prepared.recordedAt, deltasGenerated: 0,
        recordCount: 1, totalRecordCount: 1, pendingOutcomes: [prepared],
        remoteReflection: {
          sourceWorkspace: formatRemoteSessionReference("peer-a", sourceWorkspace),
          destinationWorkspace: destination, globalPlaybookPath: env.playbookPath,
          repoPlaybookPath: repoPath, projectRoot: destination, projectRuleRouting: "repo",
        },
      });
      // The durable queue predates this stricter destination policy. The
      // supplied config still contains only the caller/global privacy rules.
      writeFileSync(path.join(destination, ".cass", "config.json"), JSON.stringify({
        projectRuleRouting: "repo",
        sanitization: { extraPatterns: ["DESTINATION_PRIVATE", "RECOVERY_DESTINATION_SECRET"] },
      }));
      expect(config.sanitization.extraPatterns).not.toContain("RECOVERY_DESTINATION_SECRET");
      process.chdir(destination);
      let providerCalls = 0;
      const io: LLMIO = { generateObject: async () => {
        providerCalls++;
        throw new Error("Queued outcome recovery must not call the provider");
      } };

      const recovered = await orchestrateReflection(config, { workspace: destination, io });
      expect(recovered.errors).toEqual([]);
      expect(recovered.sessionsProcessed).toBe(0);
      expect(recovered.autoOutcome?.outcomesRecorded).toBe(1);
      expect(recovered.autoOutcome?.feedbackApplied).toBe(1);
      const recordedText = readFileSync(prepared.path, "utf8");
      const records = recordedText.trim().split("\n").map(line => JSON.parse(line));
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ id: prepared.id, recordedAt: prepared.recordedAt });
      expect(records[0].task).toContain("Verified ");
      expect(records[0].task).not.toContain("RECOVERY_DESTINATION_SECRET");
      expect(records[0].task).toContain("[REDACTED]");
      const saved = readPlaybook(repoPath);
      expect(saved.bullets[0].helpfulCount).toBe(1);
      expect(saved.bullets[0].feedbackEvents).toHaveLength(1);
      const ledger = new ProcessedLog(logPath);
      await ledger.load();
      expect(ledger.get(reference)?.pendingOutcomes).toEqual([]);
      expect(ledger.get(reference)?.recordCount).toBe(1);

      const savedPlaybook = readFileSync(repoPath, "utf8");
      const again = await orchestrateReflection(config, { workspace: destination, io });
      expect(again.errors).toEqual([]);
      expect(again.autoOutcome).toBeUndefined();
      expect(readFileSync(prepared.path, "utf8")).toBe(recordedText);
      expect(readFileSync(repoPath, "utf8")).toBe(savedPlaybook);
      expect(providerCalls).toBe(0);
    });
  });

  test("replays a failed outcome after repair without repeating reflection or inline feedback, and leaves dry runs unchanged", async () => {
    await withQueuedAutoOutcome(async ({ env, config, io, sessionPath, logPath, outcomePath, entry, reflectorCalls }) => {
      const pending = (await entry()).pendingOutcomes![0]!;
      expect(pending.id).toBeDefined();
      expect(pending.ruleTargets).toEqual([{ ruleId: "b-global1", playbookPath: env.playbookPath,
        definitionHash: feedbackDefinitionHash(readPlaybook(env.playbookPath).bullets.find((b: PlaybookBullet) => b.id === "b-global1")) }]);
      expect(readPlaybook(env.playbookPath).bullets.find((b: PlaybookBullet) => b.id === "b-inline1").helpfulCount).toBe(1);
      const beforeLog = readFileSync(logPath, "utf8");
      const beforePlaybook = readFileSync(env.playbookPath, "utf8");
      renameSync(outcomePath, `${outcomePath}.blocked-directory`);

      const dryRun = await orchestrateReflection(config, { session: sessionPath, io, dryRun: true });
      expect(dryRun.errors).toEqual([]);
      expect(readFileSync(logPath, "utf8")).toBe(beforeLog);
      expect(readFileSync(env.playbookPath, "utf8")).toBe(beforePlaybook);
      expect(existsSync(outcomePath)).toBe(false);

      const recovered = await orchestrateReflection(config, { session: sessionPath, io });
      expect(recovered.errors).toEqual([]);
      expect(recovered.sessionsProcessed).toBe(0);
      expect(recovered.autoOutcome?.feedbackApplied).toBe(1);
      expect(reflectorCalls()).toBe(1);
      expect((await entry()).pendingOutcomes).toEqual([]);
      const records = readFileSync(outcomePath, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ id: pending.id, recordedAt: pending.recordedAt });
      const saved = readPlaybook(env.playbookPath);
      expect(saved.bullets.find((b: PlaybookBullet) => b.id === "b-global1").helpfulCount).toBe(1);
      expect(saved.bullets.find((b: PlaybookBullet) => b.id === "b-inline1").helpfulCount).toBe(1);

      const again = await orchestrateReflection(config, { session: sessionPath, io });
      expect(again.errors).toEqual([]);
      expect(again.autoOutcome).toBeUndefined();
      expect(readFileSync(outcomePath, "utf8").trim().split("\n")).toHaveLength(1);
    }, { inlineFeedback: true });
  });

  test("retries an interrupted acknowledgement without duplicating the persisted record or feedback", async () => {
    await withQueuedAutoOutcome(async ({ env, config, io, sessionPath, logPath, outcomePath, entry, reflectorCalls }) => {
      const original = (await entry()).pendingOutcomes;
      renameSync(outcomePath, `${outcomePath}.blocked-directory`);
      const interrupted = await withLock(logPath, () => orchestrateReflection(config, { session: sessionPath, io }));
      expect(interrupted.errors.some(message => message.includes("acknowledgement failed"))).toBe(true);
      expect((await entry()).pendingOutcomes).toEqual(original);
      expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(1);

      const retried = await orchestrateReflection(config, { session: sessionPath, io });
      expect(retried.errors).toEqual([]);
      expect(retried.autoOutcome?.feedbackApplied).toBe(0);
      expect((await entry()).pendingOutcomes).toEqual([]);
      expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(1);
      expect(readFileSync(outcomePath, "utf8").trim().split("\n")).toHaveLength(1);
      expect(reflectorCalls()).toBe(1);
    });
  });

  test.skipIf(process.platform === "win32")("keeps queued feedback until a visible replacement and its duplicate replay are durably flushed", async () => {
    await withQueuedAutoOutcome(async ({ env, config, io, sessionPath, outcomePath, entry, reflectorCalls }) => {
      const originalPending = (await entry()).pendingOutcomes!;
      renameSync(outcomePath, `${outcomePath}.blocked-directory`);
      const originalOpen = fs.open.bind(fs);
      const originalRename = fs.rename.bind(fs);
      const restoreHandles: Array<() => void> = [];
      let phase: "replacement" | "duplicate" | "healthy" = "replacement";
      let replaced = false;
      let directoryFailures = 0;
      let duplicateFailures = 0;
      const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        await originalRename(from, to);
        if (String(to) === env.playbookPath) replaced = true;
      });
      const openSpy = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await originalOpen(...args);
        const directoryFailure = phase === "replacement" && replaced && String(args[0]) === path.dirname(env.playbookPath);
        const duplicateFailure = phase === "duplicate" && String(args[0]) === env.playbookPath;
        if (directoryFailure || duplicateFailure) {
          const syncSpy = spyOn(handle, "sync").mockImplementation(async () => {
            if (directoryFailure) {
              directoryFailures++;
              throw new Error("injected feedback replacement directory flush failure");
            }
            duplicateFailures++;
            throw new Error("injected duplicate feedback file flush failure");
          });
          restoreHandles.push(() => syncSpy.mockRestore());
        }
        return handle;
      });
      try {
        const interrupted = await orchestrateReflection(config, { session: sessionPath, io });
        expect(directoryFailures).toBe(1);
        expect(interrupted.errors.some(message => message.includes("replacement directory flush failure"))).toBe(true);
        expect((await entry()).pendingOutcomes).toEqual(originalPending);
        expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(1);
        const visible = readFileSync(env.playbookPath, "utf8");

        phase = "duplicate";
        const unflushed = await orchestrateReflection(config, { session: sessionPath, io });
        expect(duplicateFailures).toBe(1);
        expect(unflushed.errors.some(message => message.includes("duplicate feedback file flush failure"))).toBe(true);
        expect((await entry()).pendingOutcomes).toEqual(originalPending);
        expect(readFileSync(env.playbookPath, "utf8")).toBe(visible);
        expect(reflectorCalls()).toBe(1);

        phase = "healthy";
        await recordFeedback("b-global1", {
          helpful: true, session: "manual-between-outcome-retries", workspace: env.home,
        });
        const withNewMark = readFileSync(env.playbookPath, "utf8");
        const recovered = await orchestrateReflection(config, { session: sessionPath, io });
        expect(recovered.errors).toEqual([]);
        expect(recovered.sessionsProcessed).toBe(0);
        expect(recovered.autoOutcome?.feedbackApplied).toBe(0);
        expect((await entry()).pendingOutcomes).toEqual([]);
        expect(readFileSync(env.playbookPath, "utf8")).toBe(withNewMark);
        const bullet = readPlaybook(env.playbookPath).bullets[0] as PlaybookBullet;
        expect(bullet.helpfulCount).toBe(2);
        expect(bullet.feedbackEvents.filter(event => event.outcomeId === originalPending[0]!.id)).toHaveLength(1);
        expect(bullet.feedbackEvents.filter(event => event.sessionPath === "manual-between-outcome-retries")).toHaveLength(1);
        expect(readFileSync(outcomePath, "utf8").trim().split("\n")).toHaveLength(1);
        expect(reflectorCalls()).toBe(1);
      } finally {
        openSpy.mockRestore();
        renameSpy.mockRestore();
        for (const restore of restoreHandles) restore();
      }
    });
  });

  test("keeps both playbooks unchanged until a locked outcome destination can be retried", async () => {
    await withQueuedAutoOutcome(async ({ env, config, io, sessionPath, outcomePath, repoPath, entry, reflectorCalls }) => {
      const originalPending = (await entry()).pendingOutcomes!;
      const beforeGlobal = readFileSync(env.playbookPath, "utf8");
      const beforeRepo = readFileSync(repoPath!, "utf8");
      renameSync(outcomePath, `${outcomePath}.blocked-directory`);
      const interrupted = await withLock(repoPath!, () => orchestrateReflection(config, { session: sessionPath, io }));
      expect(interrupted.errors.some(message => message.includes("Auto-outcome recovery failed"))).toBe(true);
      // Destination locks are acquired before batch preflight or any feedback
      // write. Contention must preserve both images and the exact queued event.
      expect(interrupted.autoOutcome?.feedbackApplied).toBe(0);
      expect(readFileSync(env.playbookPath, "utf8")).toBe(beforeGlobal);
      expect(readFileSync(repoPath!, "utf8")).toBe(beforeRepo);
      expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(0);
      expect(readPlaybook(repoPath!).bullets[0].helpfulCount).toBe(0);
      expect((await entry()).pendingOutcomes).toEqual(originalPending);

      const recovered = await orchestrateReflection(config, { session: sessionPath, io });
      expect(recovered.errors).toEqual([]);
      expect(recovered.autoOutcome?.feedbackApplied).toBe(2);
      expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(repoPath!).bullets[0].helpfulCount).toBe(1);
      for (const target of [env.playbookPath, repoPath!]) {
        const bullet = readPlaybook(target).bullets[0] as PlaybookBullet;
        expect(bullet.feedbackEvents.filter(event => event.outcomeId === originalPending[0]!.id)).toHaveLength(1);
      }
      expect((await entry()).pendingOutcomes).toEqual([]);
      expect(readFileSync(outcomePath, "utf8").trim().split("\n")).toHaveLength(1);
      expect(reflectorCalls()).toBe(1);

      const again = await orchestrateReflection(config, { session: sessionPath, io });
      expect(again.errors).toEqual([]);
      expect(again.autoOutcome).toBeUndefined();
      expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(repoPath!).bullets[0].helpfulCount).toBe(1);
      expect(reflectorCalls()).toBe(1);
    }, { repoRule: true });
  });

  test("preserves old pending work when the transcript grows and queues the new segment separately", async () => {
    await withQueuedAutoOutcome(async ({ env, config, io, sessionPath, outcomePath, entry, reflectorCalls }) => {
      const firstId = (await entry()).pendingOutcomes![0]!.id;
      appendJsonl(sessionPath, [
        { role: "user", content: "Apply b-global1 again to validate the new exporter format added in this continuation." },
        { role: "assistant", content: "The new format is complete and all tests passed. Perfect!" },
      ]);
      const grown = await orchestrateReflection(config, { session: sessionPath, io });
      expect(grown.sessionsProcessed).toBe(1);
      expect(grown.errors).toHaveLength(2);
      const queued = await entry();
      expect(queued.recordCount).toBe(4);
      expect(queued.pendingOutcomes).toHaveLength(2);
      expect(queued.pendingOutcomes![0]!.id).toBe(firstId);
      expect(queued.pendingOutcomes![1]!.id).not.toBe(firstId);

      renameSync(outcomePath, `${outcomePath}.blocked-directory`);
      const recovered = await orchestrateReflection(config, { session: sessionPath, io });
      expect(recovered.errors).toEqual([]);
      expect(recovered.autoOutcome?.feedbackApplied).toBe(2);
      expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(2);
      expect((await entry()).pendingOutcomes).toEqual([]);
      expect(readFileSync(outcomePath, "utf8").trim().split("\n")).toHaveLength(2);
      expect(reflectorCalls()).toBe(2);
    });
  });

  test.each(["rewritten transcript", "failed reflection", "short continuation", "self-call continuation"])("retains pending outcomes through a %s", async (kind) => {
    await withQueuedAutoOutcome(async ({ env, config, io, sessionPath, entry }) => {
      const original = (await entry()).pendingOutcomes;
      if (kind === "rewritten transcript") {
        writeJsonlSession(sessionPath, [{ role: "user", content: "A compacted replacement for the already reflected transcript." }]);
      } else {
        appendJsonl(sessionPath, [{
          role: "user",
          content: kind === "short continuation" ? "ok"
            : kind === "self-call continuation" ? tagCmSubprocessPrompt("Reflect on the previous session and its rules.")
            : "Continue the exporter refactoring with another substantial task that must reach reflection.",
        }]);
      }
      const result = kind === "failed reflection"
        ? await withLlmShim({ errors: { reflector: new Error("temporary provider failure") } }, failedIo =>
          orchestrateReflection(config, { session: sessionPath, io: failedIo }))
        : await orchestrateReflection(config, { session: sessionPath, io });
      expect(result.errors.some(message => message.includes("Auto-outcome recovery failed"))).toBe(true);
      expect((await entry()).pendingOutcomes).toEqual(original);
      if (kind === "failed reflection") expect((await entry()).status).toBe("failed");
      expect(readPlaybook(env.playbookPath).bullets[0].helpfulCount).toBe(0);
    });
  });

  test("recovers an unchanged legacy entry before the no-eligible-session return", async () => {
    await withQueuedAutoOutcome(async ({ config, io, sessionPath, logPath, outcomePath, entry, reflectorCalls }) => {
      const saved = await entry();
      await new ProcessedLog(logPath).append({ ...saved, recordCount: undefined, lastRecordHash: undefined });
      renameSync(outcomePath, `${outcomePath}.blocked-directory`);
      const recovered = await orchestrateReflection(config, { session: sessionPath, io });
      expect(recovered.sessionsProcessed).toBe(0);
      expect(recovered.errors).toEqual([]);
      expect(recovered.autoOutcome?.feedbackApplied).toBe(1);
      expect((await entry()).pendingOutcomes).toEqual([]);
      expect(reflectorCalls()).toBe(1);
    });
  });

  test("replays against the original repository after the caller changes working directory", async () => {
    await withQueuedAutoOutcome(async ({ env, config, io, sessionPath, outcomePath, repoPath, entry }) => {
      const otherRoot = path.join(env.home, "other-project");
      const otherPlaybook = path.join(otherRoot, ".cass", "playbook.yaml");
      mkdirSync(path.dirname(otherPlaybook), { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", otherRoot]).exitCode).toBe(0);
      writeFileSync(otherPlaybook, yaml.stringify(createTestPlaybook([createBullet({
        id: "b-repo222", content: "An unrelated rule with the same ID in another project.",
        helpfulCount: 0, feedbackEvents: [],
      })])));
      renameSync(outcomePath, `${outcomePath}.blocked-directory`);
      process.chdir(otherRoot);

      const recovered = await orchestrateReflection(config, { session: sessionPath, io });
      expect(recovered.errors).toEqual([]);
      expect(readPlaybook(repoPath!).bullets[0].helpfulCount).toBe(1);
      expect(readPlaybook(otherPlaybook).bullets[0].helpfulCount).toBe(0);
      expect(existsSync(path.join(otherRoot, ".cass", "outcomes.jsonl"))).toBe(false);
      expect((await entry()).pendingOutcomes).toEqual([]);
    }, { repoRule: true });
  });

  test("preparation failure stops before curation and before advancing the watermark", async () => {
    await withIsolatedHome(async (env) => {
      expect(Bun.spawnSync(["git", "init", "--quiet", env.home]).exitCode).toBe(0);
      writeFileSync(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-global1", content: "Validate exporter output with deterministic tests.", helpfulCount: 0, feedbackEvents: [] }),
        createBullet({ id: "b-pending1", content: "Keep the fixture data small and explicit.", helpfulCount: 0, feedbackEvents: [] }),
      ])));
      const sessionPath = path.join(env.home, "sessions", "prepare-fails.jsonl");
      writeJsonlSession(sessionPath, [
        { role: "user", content: "Following b-global1 and b-pending1, refactor the exporter and validate the output carefully." },
        { role: "assistant", content: "The work is complete and all tests passed. Perfect!" },
      ]);
      const blockedPlaybook = path.join(env.home, ".cass", "playbook.yaml");
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        cassPath: "/__missing__/cass", validationEnabled: false,
      });
      const before = readFileSync(env.playbookPath, "utf8");
      await withEnv({ CASS_MEMORY_LLM: "none" }, async () => {
        await withLlmShim({ reflector: () => {
          // Introduce a real attribution-read failure after the snapshot.
          // The unjudged rule still requires an outcome, while the pending
          // model feedback must remain unapplied if preparation fails.
          mkdirSync(blockedPlaybook, { recursive: true });
          return { deltas: [{ type: "helpful", bulletId: "b-pending1", sourceSession: sessionPath, evidence: ["The work is complete and all tests passed. Perfect!"] }] };
        } }, async (io) => {
          const result = await orchestrateReflection(config, { session: sessionPath, io });
          expect(result.errors.some(message => message.includes("Auto-outcome preparation failed"))).toBe(true);
          expect(result.errors.some(message => message.includes(blockedPlaybook) && message.includes("expected a regular file"))).toBe(true);
          expect(result.sessionsProcessed).toBe(0);
          expect(readFileSync(env.playbookPath, "utf8")).toBe(before);
          const processed = new ProcessedLog(expandPath(getProcessedLogPath()));
          await processed.load();
          expect(processed.has(sessionPath)).toBe(false);
        });
      });
    });
  });
});
