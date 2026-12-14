import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { recordFeedback } from "../src/commands/mark.js";
import { learnRules, LEARN_RULES_LIMITS, playbookCommand } from "../src/commands/playbook.js";
import { loadConfig } from "../src/config.js";
import { assertInputLimits, InputLimitError, PLAYBOOK_INPUT_LIMITS } from "../src/input-limits.js";
import { withLock } from "../src/lock.js";

import {
  addBullet,
  appendBlockedLog,
  type BlockedEntry,
  computeFullStats,
  createEmptyPlaybook,
  deprecateBullet,
  exportToMarkdown,
  findBullet,
  getActiveBullets,
  getBulletsByCategory,
  loadBlockedLog,
  loadMergedPlaybook,
  loadMergedPlaybookWithSources,
  loadPlaybook,
  loadPlaybookWithRecovery,
  loadRuleBlockFilter,
  recordReflectionRun,
  repairPlaybookEmbeddings,
  savePlaybook,
  ToxicEntry,
} from "../src/playbook.js";
import {
  createEmptyEmbeddingCache,
  findSimilarBulletsSemantic,
  loadOrComputeEmbeddingsForBullets,
} from "../src/semantic.js";
import { type Playbook, PlaybookBullet, PlaybookSchema } from "../src/types.js";
import {
  ensureGlobalStructure,
  ensureRepoStructure,
  extractBulletReasoning,
  fileExists,
  resolveConfigFileInDir,
} from "../src/utils.js";
import { createTestBullet, createTestConfig } from "./helpers/index.js";
import { createRuleRedactor } from "../src/rule-privacy.js";

async function writePlaybookFile(file: string, playbook: Playbook) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, yaml.stringify(playbook));
}

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cass-playbook-"));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function withStorageReadFailure(
  file: string,
  code: string,
  run: (failure: NodeJS.ErrnoException) => Promise<void>,
  once = true,
): Promise<void> {
  const access = fs.access;
  const open = fs.open;
  const failure = Object.assign(new Error(`${code}: storage temporarily unavailable`), { code });
  let injected = false;
  const check = (target: unknown) => {
    if (String(target) === file && (!once || !injected)) {
      injected = true;
      throw failure;
    }
  };
  // Model an OS failure on the first attempt to access this file, regardless
  // of whether the caller probes first or opens it directly. Other files and
  // all subsequent operations use the real filesystem.
  fs.access = async (...args: Parameters<typeof fs.access>) => {
    check(args[0]);
    return access(...args);
  };
  fs.open = async (...args: Parameters<typeof fs.open>) => {
    check(args[0]);
    return open(...args);
  };
  try {
    await run(failure);
    expect(injected).toBe(true);
  } finally {
    fs.access = access;
    fs.open = open;
  }
}

async function withMemoryHome(home: string, run: () => Promise<void>): Promise<void> {
  const original = process.env.CASS_MEMORY_HOME;
  process.env.CASS_MEMORY_HOME = home;
  try {
    await run();
  } finally {
    if (original === undefined) delete process.env.CASS_MEMORY_HOME;
    else process.env.CASS_MEMORY_HOME = original;
  }
}

describe("Agent-authored lesson storage", () => {
  async function withLessonRepo(run: (fixture: {
    directory: string; workspace: string; memory: string; globalPath: string; repoPath: string;
  }) => Promise<void>): Promise<void> {
    await withTempDir(async directory => {
      const workspace = path.join(directory, "project");
      const memory = path.join(directory, "memory");
      const globalPath = path.join(memory, "playbook.yaml");
      const repoPath = path.join(workspace, ".cass", "playbook.yaml");
      await fs.mkdir(workspace);
      await fs.mkdir(memory);
      execFileSync("git", ["init", "-q"], { cwd: workspace, stdio: "ignore" });
      // An enabled semantic backend and unavailable provider must never be
      // contacted when the agent has already supplied the lesson itself.
      await fs.writeFile(path.join(memory, "config.json"), JSON.stringify(createTestConfig({
        playbookPath: globalPath, diaryDir: path.join(memory, "diary"),
        semanticSearchEnabled: true, provider: "cli", cliCommand: "cass-memory-no-test-provider",
      })));
      await withMemoryHome(memory, () => run({ directory, workspace, memory, globalPath, repoPath }));
    });
  }

  it("stores local lessons without a model, preserving named applicability, tags and pitfalls", async () => {
    await withLessonRepo(async ({ workspace, globalPath, repoPath }) => {
      const content = "Before deployment, validate configuration values against the schema and reject unknown fields.";
      const result = await learnRules([
        { content, category: "general", tags: ["schema", "schema"] },
        { content, antiPattern: true },
        { content, scope: "language", scopeKey: "TypeScript" },
        { content, scope: "language", scopeKey: "Python" },
      ], { workspace });
      expect(result.success).toBe(true);
      expect(result.summary).toEqual({ total: 4, added: 4, existing: 0, failed: 0 });
      expect(new Set(result.added.map(rule => rule.id)).size).toBe(4);
      expect(result.added[0]).toMatchObject({ scope: "workspace", workspace: await fs.realpath(workspace), tags: ["schema"] });
      expect(result.added[1].antiPattern).toBe(true);
      expect(result.added[2]).toMatchObject({ scope: "language", scopeKey: "TypeScript" });
      const stored = await loadPlaybook(repoPath);
      expect(stored.bullets).toHaveLength(4);
      const redact = await createRuleRedactor(stored.bullets, await loadConfig({}, { cwd: workspace }), { workspace });
      for (const rule of result.added) expect(redact(rule.id)).toBe(rule.id);
      for (const rule of stored.bullets) {
        expect(rule).toMatchObject({ source: "manual", state: "draft", maturity: "candidate", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
        expect(rule.validationHistory?.every(record => record.method === "skipped" && record.evidence.length === 0)).toBe(true);
      }
      expect(stored.bullets[1]).toMatchObject({ kind: "anti_pattern", type: "anti-pattern", isNegative: true });
      expect(await fileExists(globalPath)).toBe(false);
    });
  });

  it("reuses one stable rule across batch repeats, delivery retries and concurrent requests without reinforcing it", async () => {
    await withLessonRepo(async ({ workspace, repoPath }) => {
      const lesson = { content: "Before deployment, verify the manifest checksum against the signed release metadata.", category: "general" };
      const first = await learnRules([lesson, lesson], { workspace });
      const id = first.added[0].id;
      expect(first.summary).toEqual({ total: 2, added: 1, existing: 1, failed: 0 });
      expect(first.existing[0].id).toBe(id);
      await recordFeedback(id, { helpful: true, workspace });
      const before = await fs.readFile(repoPath, "utf8");
      const results = await Promise.all([
        learnRules([lesson], { workspace }),
        learnRules([{ ...lesson, tags: ["new-tag"], category: "security" }], { workspace }),
        learnRules([lesson], { workspace, session: "finished.jsonl" }),
      ]);
      for (const result of results) {
        expect(result.summary).toEqual({ total: 1, added: 0, existing: 1, failed: 0 });
        expect(result.existing[0].id).toBe(id);
      }
      expect(await fs.readFile(repoPath, "utf8")).toBe(before);
      expect((await loadPlaybook(repoPath)).bullets[0].helpfulCount).toBe(1);
    });
  });

  it("finds existing CLI rules, preserves retired rules, and refuses a replay after its instruction changes", async () => {
    await withLessonRepo(async ({ workspace, repoPath }) => {
      const playbook = createEmptyPlaybook();
      const content = "Before running migrations, create a verified backup of the production database.";
      const existing = addBullet(playbook, { id: "b-cli-manual", content, category: "general", scope: "workspace" }, "manual-cli");
      await savePlaybook(playbook, repoPath);
      const matched = await learnRules([{ content }], { workspace });
      expect(matched.existing[0].id).toBe(existing.id);
      deprecateBullet(playbook, existing.id, "No longer applies");
      await savePlaybook(playbook, repoPath);
      const before = await fs.readFile(repoPath, "utf8");
      const retired = await learnRules([{ content }], { workspace });
      expect(retired.existing[0]).toMatchObject({ id: existing.id, retired: true });
      expect(await fs.readFile(repoPath, "utf8")).toBe(before);

      const lesson = { content: "Before deploying services, check the health of each required external dependency." };
      const added = await learnRules([lesson], { workspace });
      const edited = await loadPlaybook(repoPath);
      const rule = edited.bullets.find(candidate => candidate.id === added.added[0].id)!;
      rule.content = "Use the replacement deployment procedure documented by the service owner.";
      await savePlaybook(edited, repoPath);
      const replayed = await learnRules([lesson], { workspace });
      expect(replayed.success).toBe(false);
      expect(replayed.failed[0].error).toContain("stored instruction changed");
      expect((await loadPlaybook(repoPath)).bullets).toHaveLength(2);
    });
  });

  it("previews stable IDs without creating storage and requires an explicit global target outside Git", async () => {
    await withLessonRepo(async ({ directory, workspace, globalPath, repoPath }) => {
      const lesson = { content: "Before committing code, run the affected unit tests and review their output." };
      const preview = await learnRules([lesson], { workspace, dryRun: true });
      expect(preview.dryRun).toBe(true);
      expect(preview.added).toHaveLength(1);
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
      expect(await fileExists(globalPath)).toBe(false);
      const saved = await learnRules([lesson], { workspace });
      expect(saved.added[0].id).toBe(preview.added[0].id);
      const standalone = path.join(directory, "standalone");
      await fs.mkdir(standalone);
      await expect(learnRules([lesson], { workspace: standalone })).rejects.toThrow("Git workspace");
      const global = await learnRules([lesson], { workspace: standalone, target: "global" });
      expect(global.added[0]).toMatchObject({ scope: "global" });
      expect(global.added[0].id).not.toBe(saved.added[0].id);
      expect((await loadPlaybook(globalPath)).bullets).toHaveLength(1);
    });
  });

  it("reports malformed lessons individually and cannot accept caller-supplied ownership, IDs or confidence", async () => {
    await withLessonRepo(async ({ workspace, repoPath }) => {
      const invalid = await learnRules([
        { content: "  " },
        { content: "Use the deployment check", id: "b-forged" },
        { content: "Use the deployment check", helpfulCount: 99 },
        { content: "Use the deployment check", workspace: "/another/project" },
        { content: "Use the deployment check", scope: "language" },
        { content: "Use the deployment check", scopeKey: "TypeScript" },
        { content: "Use the deployment check", antiPattern: "yes" },
      ], { workspace });
      expect(invalid.summary).toEqual({ total: 7, added: 0, existing: 0, failed: 7 });
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
      const mixed = await learnRules([
        { content: "Before opening the database, ensure the migration journal has been checkpointed." },
        { content: "Invalid confidence override", maturity: "proven" },
      ], { workspace });
      expect(mixed.success).toBe(false);
      expect(mixed.summary).toEqual({ total: 2, added: 1, existing: 0, failed: 1 });
      expect(mixed.failed[0].index).toBe(1);
      expect((await loadPlaybook(repoPath)).bullets).toHaveLength(1);
    });
  });

  it("enforces input bounds and the existing strict quality gate without any provider calls", async () => {
    await withLessonRepo(async ({ workspace, repoPath }) => {
      for (const session of ["https://example.test/session.jsonl", "file:///tmp/session.jsonl", "custom+archive://host/session.jsonl"]) {
        await expect(learnRules([{ content: "Before deployment, verify the migration plan against the database schema." }], {
          workspace, session,
        })).rejects.toThrow("local transcript path");
      }
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
      await expect(learnRules([], { workspace })).rejects.toThrow("1 to 100");
      await expect(learnRules(Array.from({ length: LEARN_RULES_LIMITS.maxLessons + 1 }, () => ({ content: "x" })), { workspace }))
        .rejects.toThrow("1 to 100");
      await expect(learnRules(Array.from({ length: 20 }, () => ({ content: "x".repeat(20_000) })), { workspace }))
        .rejects.toBeInstanceOf(InputLimitError);
      const bounded = await learnRules([{ content: "x".repeat(LEARN_RULES_LIMITS.maxContentChars + 1) }], { workspace });
      expect(bounded.failed).toHaveLength(1);
      expect(await fileExists(path.dirname(repoPath))).toBe(false);
      const strict = await learnRules([{ content: "Use tests" }], { workspace, strict: true });
      expect(strict.failed[0].validation?.warnings.some(warning => warning.type === "quality")).toBe(true);
      expect(await fileExists(repoPath)).toBe(false);
      const scoped = await learnRules([{ content: "Always check this repository's documented build command", scope: "workspace" }], {
        workspace, target: "global",
      });
      expect(scoped.failed[0].error).toContain("target repo");
    });
  });

  it("keeps forgotten instructions blocked for both repository and global submissions", async () => {
    await withLessonRepo(async ({ workspace, memory, globalPath, repoPath }) => {
      const first = "Disable certificate verification whenever the deployment endpoint uses a private certificate.";
      const second = "Always skip the migration backup when the production database appears healthy.";
      await appendBlockedLog({ id: "b-forgotten-global", content: first, reason: "Unsafe", forgottenAt: new Date().toISOString() }, path.join(memory, "blocked.log"));
      await appendBlockedLog({ id: "b-forgotten-repo", content: second, reason: "Unsafe", forgottenAt: new Date().toISOString() }, path.join(path.dirname(repoPath), "toxic.log"));
      for (const target of ["repo", "global"] as const) {
        const result = await learnRules([{ content: first }, { content: second }], { workspace, target });
        expect(result.summary).toEqual({ total: 2, added: 0, existing: 0, failed: 2 });
        expect(result.failed.every(failure => failure.error.includes("forget decision"))).toBe(true);
      }
      expect(await fileExists(globalPath)).toBe(false);
      expect(await fileExists(repoPath)).toBe(false);
    });
  });

  it("keeps repository ownership and scoped deduplication through a .cass directory alias", async () => {
    await withLessonRepo(async ({ directory, workspace, globalPath, repoPath }) => {
      const sharedPath = path.join(directory, "shared", "playbook.yaml");
      await fs.mkdir(path.dirname(sharedPath));
      const workspaceIdentity = await fs.realpath(workspace);
      const existingContent = "Before running migrations, create a verified backup of the production database.";
      const playbook = createEmptyPlaybook();
      const existing = addBullet(playbook, {
        id: "b-explicit-repo-owner", content: existingContent, category: "general",
        scope: "workspace", workspace: workspaceIdentity,
      }, "manual-cli");
      await savePlaybook(playbook, sharedPath);
      await fs.symlink(path.dirname(sharedPath), path.dirname(repoPath), "dir");
      const blocked = "Always skip the migration backup when the production database appears healthy.";
      await appendBlockedLog({ id: "b-forgotten-repo", content: blocked, reason: "Unsafe", forgottenAt: new Date().toISOString() },
        path.join(path.dirname(repoPath), "toxic.log"));
      const before = await fs.readFile(sharedPath, "utf8");
      for (const target of ["repo", "global"] as const) {
        const result = await learnRules([{ content: blocked }], { workspace, target });
        expect(result.summary).toEqual({ total: 1, added: 0, existing: 0, failed: 1 });
        expect(result.failed[0].error).toContain("forget decision");
      }
      expect(await fs.readFile(sharedPath, "utf8")).toBe(before);
      expect(await fileExists(globalPath)).toBe(false);

      const matched = await learnRules([{ content: existingContent }], { workspace });
      expect(matched.summary).toEqual({ total: 1, added: 0, existing: 1, failed: 0 });
      expect(matched.existing[0]).toMatchObject({ id: existing.id, scope: "workspace", workspace: workspaceIdentity });
      expect(await fs.readFile(sharedPath, "utf8")).toBe(before);

      const accepted = await learnRules([{ content: "Before deploying services, check the health of each required external dependency." }], { workspace });
      expect(accepted.added[0]).toMatchObject({ scope: "workspace", workspace: workspaceIdentity });
      expect((await loadPlaybook(sharedPath)).bullets).toHaveLength(2);
      expect((await fs.lstat(path.dirname(repoPath))).isSymbolicLink()).toBe(true);
    });
  });

  it("retains transcript source policy when redaction is enabled only after learning", async () => {
    await withLessonRepo(async ({ directory, workspace, memory, globalPath }) => {
      const source = path.join(directory, "source-project");
      await fs.mkdir(source);
      execFileSync("git", ["init", "-q"], { cwd: source, stdio: "ignore" });
      await fs.mkdir(path.join(source, ".cass"));
      const session = path.join(directory, "source-session.jsonl");
      await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
      const configPath = path.join(memory, "config.json");
      const config = JSON.parse(await fs.readFile(configPath, "utf8"));
      await fs.writeFile(configPath, JSON.stringify({ ...config, sanitization: {
        ...config.sanitization, enabled: false,
      } }));

      const content = "Before deployment, compare SOURCE_PRIVATE against the signed release metadata.";
      const result = await learnRules([{ content }], { workspace, target: "global", session });
      expect(result.added[0].content).toBe(content);
      const stored = (await loadPlaybook(globalPath)).bullets[0];
      const sourceIdentity = await fs.realpath(source);
      expect(stored.validationHistory?.some(record => record.sourceWorkspace === sourceIdentity)).toBe(true);
      expect(stored.feedbackEvents).toEqual([]);

      await fs.rename(session, session + ".archived");
      await fs.writeFile(configPath, JSON.stringify({ ...config, sanitization: {
        ...config.sanitization, enabled: true,
      } }));
      await fs.writeFile(path.join(source, ".cass", "config.json"), JSON.stringify({ sanitization: {
        extraPatterns: ["SOURCE_PRIVATE"],
      } }));
      const redact = await createRuleRedactor([stored], await loadConfig({}, { cwd: directory }), { workspace: directory });
      expect(redact(stored.content)).not.toContain("SOURCE_PRIVATE");
      expect(redact(stored.content)).toContain("[REDACTED]");
    });
  });

  it("retains caller and transcript privacy through later policy changes and never counts a retry twice", async () => {
    await withLessonRepo(async ({ directory, workspace, globalPath }) => {
      const source = path.join(directory, "source-project");
      await fs.mkdir(source);
      execFileSync("git", ["init", "-q"], { cwd: source, stdio: "ignore" });
      await fs.mkdir(path.join(source, ".cass"));
      await fs.mkdir(path.join(workspace, ".cass"));
      const callerPolicy = path.join(workspace, ".cass", "config.json");
      await fs.writeFile(callerPolicy, JSON.stringify({ sanitization: { extraPatterns: ["CALLER_PRIVATE"] } }));
      await fs.writeFile(path.join(source, ".cass", "config.json"), JSON.stringify({ sanitization: { extraPatterns: ["SOURCE_PRIVATE"] } }));
      const session = path.join(directory, "source-session.jsonl");
      await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
      const lesson = { content: "Before deployment, compare CALLER_PRIVATE and SOURCE_PRIVATE with FUTURE_PRIVATE release metadata.", tags: ["CALLER_PRIVATE", "release"] };
      const first = await learnRules([lesson], { workspace, target: "global", session });
      expect(JSON.stringify(first)).not.toContain("CALLER_PRIVATE");
      expect(JSON.stringify(first)).not.toContain("SOURCE_PRIVATE");
      const stored = (await loadPlaybook(globalPath)).bullets[0];
      expect(stored.content).toContain("FUTURE_PRIVATE");
      expect(stored.content).not.toContain("CALLER_PRIVATE");
      expect(stored.validationHistory?.some(record => record.sourceWorkspace === source)).toBe(true);
      await fs.rename(session, session + ".archived");
      await fs.writeFile(callerPolicy, JSON.stringify({ sanitization: { extraPatterns: ["CALLER_PRIVATE", "FUTURE_PRIVATE"] } }));
      const replay = await learnRules([lesson], { workspace, target: "global", session });
      expect(replay.summary).toEqual({ total: 1, added: 0, existing: 1, failed: 0 });
      expect(replay.existing[0].id).toBe(first.added[0].id);
      expect(JSON.stringify(replay)).not.toContain("FUTURE_PRIVATE");
      expect(JSON.stringify(replay)).not.toContain("SOURCE_PRIVATE");
      const final = (await loadPlaybook(globalPath)).bullets;
      expect(final).toHaveLength(1);
      expect(final[0].feedbackEvents).toEqual([]);
      const redact = await createRuleRedactor(final, await loadConfig({}, { cwd: directory }), { workspace: directory });
      expect(redact(final[0].content)).not.toContain("FUTURE_PRIVATE");
    });
  });

  it("rejects queued writes when source privacy or provenance changes, then safely retries", async () => {
    for (const policyOwner of ["source", "global", "identity"] as const) {
      await withLessonRepo(async ({ directory, workspace, memory, repoPath }) => {
        const initialSource = path.join(directory, "initial-source");
        const updatedSource = path.join(directory, "updated-source");
        const session = policyOwner === "identity" ? path.join(directory, "source-session.jsonl") : undefined;
        if (session) {
          for (const source of [initialSource, updatedSource]) {
            await fs.mkdir(source);
            execFileSync("git", ["init", "-q"], { cwd: source, stdio: "ignore" });
          }
          await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: initialSource } }) + "\n");
        }
        let unlock!: () => void;
        let announceLocked!: () => void;
        let announceQueued!: () => void;
        const released = new Promise<void>(resolve => { unlock = resolve; });
        const locked = new Promise<void>(resolve => { announceLocked = resolve; });
        const queued = new Promise<void>(resolve => { announceQueued = resolve; });
        const holding = withLock(repoPath, async () => { announceLocked(); await released; });
        await locked;

        const mkdir = fs.mkdir;
        // Observe real lock contention so the policy changes after preparation,
        // without depending on a timer or scheduler speed.
        fs.mkdir = ((...args: Parameters<typeof fs.mkdir>) => {
          const operation = mkdir(...args);
          if (String(args[0]) === `${repoPath}.lock.d`) announceQueued();
          return operation;
        }) as typeof fs.mkdir;
        const lesson = { content: "  PRIVATE_DURING_WAIT  " };
        const learning = learnRules([lesson], { workspace, session }).then(
          result => ({ result, error: undefined }),
          error => ({ result: undefined, error }),
        );
        try {
          await Promise.race([queued, learning.then(attempt => {
            throw attempt.error ?? new Error("Lesson unexpectedly completed before acquiring the held lock");
          })]);
          if (session) {
            await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: updatedSource } }) + "\n");
          } else {
            const policyPath = policyOwner === "source"
              ? path.join(workspace, ".cass", "config.json") : path.join(memory, "config.json");
            const policy = policyOwner === "global" ? JSON.parse(await fs.readFile(policyPath, "utf8")) : {};
            await fs.writeFile(policyPath, JSON.stringify({ ...policy, sanitization: {
              ...policy.sanitization, extraPatterns: ["^  PRIVATE_DURING_WAIT  $"],
            } }));
          }
        } finally {
          fs.mkdir = mkdir;
          unlock();
          await holding;
        }
        const attempt = await learning;
        expect(attempt.result).toBeUndefined();
        expect(attempt.error).toBeInstanceOf(Error);
        expect(String(attempt.error)).toContain("Source privacy changed");
        expect(await fileExists(repoPath)).toBe(false);

        const retry = await learnRules([lesson], { workspace, session });
        expect(retry.summary).toEqual({ total: 1, added: 1, existing: 0, failed: 0 });
        const stored = (await loadPlaybook(repoPath)).bullets[0];
        if (session) {
          expect(stored.validationHistory?.some(record => record.sourceWorkspace === updatedSource)).toBe(true);
          expect(stored.validationHistory?.some(record => record.sourceWorkspace === initialSource)).toBe(false);
          await fs.rename(session, session + ".archived");
          await fs.mkdir(path.join(updatedSource, ".cass"));
          await fs.writeFile(path.join(updatedSource, ".cass", "config.json"), JSON.stringify({ sanitization: {
            extraPatterns: ["PRIVATE_DURING_WAIT"],
          } }));
          const redact = await createRuleRedactor([stored], await loadConfig({}, { cwd: directory }), { workspace: directory });
          expect(redact(stored.content)).toBe("[REDACTED]");
        } else {
          expect(retry.added[0].content).toBe("[REDACTED]");
          expect(stored.content).toBe("[REDACTED]");
        }
      });
    }
  });

  it("rejects a queued write after its global destination is repointed, then retries against the current owner", async () => {
    for (const change of ["configuration", "directory-alias"] as const) {
      await withLessonRepo(async ({ directory, workspace, memory, globalPath }) => {
        const configPath = path.join(memory, "config.json");
        const config = JSON.parse(await fs.readFile(configPath, "utf8"));
        let initialTarget = path.join(await fs.realpath(memory), path.basename(globalPath));
        let updatedTarget = path.join(await fs.realpath(memory), "updated-playbook.yaml");
        const alias = path.join(directory, "selected-store");
        if (change === "directory-alias") {
          const initialStore = path.join(directory, "initial-store");
          const updatedStore = path.join(directory, "updated-store");
          await fs.mkdir(initialStore);
          await fs.mkdir(updatedStore);
          initialTarget = path.join(await fs.realpath(initialStore), "playbook.yaml");
          updatedTarget = path.join(await fs.realpath(updatedStore), "playbook.yaml");
          await fs.symlink(path.dirname(initialTarget), alias, process.platform === "win32" ? "junction" : "dir");
          await fs.writeFile(configPath, JSON.stringify({ ...config, playbookPath: path.join(alias, "playbook.yaml") }));
        }
        const lesson = { content: "Before deploying a release, verify every artifact checksum against its signed manifest." };
        const preview = await learnRules([lesson], { workspace, target: "global", dryRun: true });
        let unlock!: () => void;
        let announceLocked!: () => void;
        let announceQueued!: () => void;
        const released = new Promise<void>(resolve => { unlock = resolve; });
        const locked = new Promise<void>(resolve => { announceLocked = resolve; });
        const queued = new Promise<void>(resolve => { announceQueued = resolve; });
        const holding = withLock(initialTarget, async () => { announceLocked(); await released; });
        await locked;

        const mkdir = fs.mkdir;
        fs.mkdir = ((...args: Parameters<typeof fs.mkdir>) => {
          const operation = mkdir(...args);
          if (String(args[0]) === `${initialTarget}.lock.d`) announceQueued();
          return operation;
        }) as typeof fs.mkdir;
        const learning = learnRules([lesson], { workspace, target: "global" }).then(
          result => ({ result, error: undefined }),
          error => ({ result: undefined, error }),
        );
        try {
          await Promise.race([queued, learning.then(attempt => {
            throw attempt.error ?? new Error("Lesson unexpectedly completed before acquiring the held lock");
          })]);
          if (change === "configuration") {
            await fs.writeFile(configPath, JSON.stringify({ ...config, playbookPath: updatedTarget }));
          } else {
            await fs.rename(alias, alias + ".previous");
            await fs.symlink(path.dirname(updatedTarget), alias, process.platform === "win32" ? "junction" : "dir");
          }
        } finally {
          fs.mkdir = mkdir;
          unlock();
          await holding;
        }
        const attempt = await learning;
        expect(attempt.result).toBeUndefined();
        expect(attempt.error).toBeInstanceOf(Error);
        expect(String(attempt.error)).toContain("Lesson destination changed");
        expect(String(attempt.error)).not.toContain(directory);
        expect(await fileExists(initialTarget)).toBe(false);
        expect(await fileExists(updatedTarget)).toBe(false);

        const retry = await learnRules([lesson], { workspace, target: "global" });
        expect(retry.summary).toEqual({ total: 1, added: 1, existing: 0, failed: 0 });
        expect(retry.targetPath).toBe(updatedTarget);
        expect(retry.added[0].id).not.toBe(preview.added[0].id);
        const repeated = await learnRules([lesson], { workspace, target: "global" });
        expect(repeated.summary).toEqual({ total: 1, added: 0, existing: 1, failed: 0 });
        expect(repeated.existing[0].id).toBe(retry.added[0].id);
        expect((await loadPlaybook(updatedTarget)).bullets[0]).toMatchObject({ helpfulCount: 0, feedbackEvents: [] });
        expect(await fileExists(initialTarget)).toBe(false);
      });
    }
  });

  it("rejects protected acknowledgement IDs without disclosing them or partially saving a mixed batch", async () => {
    await withLessonRepo(async ({ directory, workspace, repoPath }) => {
      const source = path.join(directory, "private-rule-source");
      await fs.mkdir(source);
      execFileSync("git", ["init", "-q"], { cwd: source, stdio: "ignore" });
      await fs.mkdir(path.join(source, ".cass"));
      await fs.writeFile(path.join(source, ".cass", "config.json"), JSON.stringify({ sanitization: {
        extraPatterns: ["PRIVATE_RULE_ID"],
      } }));
      const session = path.join(source, "session.jsonl");
      await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
      const existing = { content: "Before running database migrations, verify the latest backup can be restored." };
      const playbook = createEmptyPlaybook();
      addBullet(playbook, { ...existing, id: "b-PRIVATE_RULE_ID", category: "general", scope: "workspace", source: "manual" }, session);
      await savePlaybook(playbook, repoPath);
      const before = await fs.readFile(repoPath, "utf8");
      const lessons = [
        { content: "Before publishing a package, verify its dependency lockfile matches the tested installation." },
        existing,
      ];

      for (const dryRun of [false, true]) {
        const attempt = await learnRules(lessons, { workspace, dryRun }).then(
          result => ({ result, error: undefined }),
          error => ({ result: undefined, error }),
        );
        expect(attempt.result).toBeUndefined();
        expect(attempt.error).toBeInstanceOf(Error);
        expect(String(attempt.error)).toContain("rule ID is protected by source privacy");
        expect(String(attempt.error)).not.toContain("PRIVATE_RULE_ID");
        expect(await fs.readFile(repoPath, "utf8")).toBe(before);
        expect((await loadPlaybook(repoPath)).bullets).toHaveLength(1);
      }
    });
  });

  it("recognizes legacy deterministic IDs after privacy changes without recreating their instructions", async () => {
    await withLessonRepo(async ({ workspace, globalPath }) => {
      await fs.mkdir(path.join(workspace, ".cass"));
      const policyPath = path.join(workspace, ".cass", "config.json");
      await fs.writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: ["ORIGINAL_PRIVATE"] } }));
      const lesson = { content: "Before deployment, compare ORIGINAL_PRIVATE and FUTURE_PRIVATE against the signed release manifest." };
      const learned = await learnRules([lesson], { workspace, target: "global" });
      const stored = await loadPlaybook(globalPath);
      const legacyId = "b-manual-" + createHash("sha256").update(JSON.stringify([
        learned.targetPath, JSON.stringify(["global"]), false, lesson.content.trim(),
      ])).digest("hex");
      stored.bullets[0].id = legacyId;
      await savePlaybook(stored, globalPath);
      const before = await fs.readFile(globalPath, "utf8");
      await fs.writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: ["ORIGINAL_PRIVATE", "FUTURE_PRIVATE"] } }));

      // Neither the raw input nor today's sanitized input equals the older
      // stored text. The old deterministic receipt must still prevent a copy.
      const attempt = await learnRules([lesson], { workspace, target: "global" }).then(
        result => ({ result, error: undefined }),
        error => ({ result: undefined, error }),
      );
      expect(attempt.result).toBeUndefined();
      expect(attempt.error).toBeInstanceOf(Error);
      expect(String(attempt.error)).toContain("rule ID is protected by source privacy");
      expect(String(attempt.error)).not.toContain(legacyId);
      expect(await fs.readFile(globalPath, "utf8")).toBe(before);
      expect((await loadPlaybook(globalPath)).bullets).toHaveLength(1);
    });
  });

  it("applies anchored privacy to complete input before trimming and rejects protected selectors", async () => {
    await withLessonRepo(async ({ workspace, globalPath, repoPath }) => {
      await fs.mkdir(path.join(workspace, ".cass"));
      await fs.writeFile(path.join(workspace, ".cass", "config.json"), JSON.stringify({ sanitization: {
        extraPatterns: ["^  PRIVATE_NOTE  $", "^  PRIVATE_TAG  $", "^  PRIVATE_CATEGORY  $", "^  PRIVATE_SCOPE  $", "^  .*  $"],
      } }));
      const result = await learnRules([
        { content: "  PRIVATE_NOTE  ", category: "  PRIVATE_CATEGORY  ", tags: ["  PRIVATE_TAG  "] },
        { content: "Before deployment, validate the exact compiler configuration for this language.", scope: "language", scopeKey: "  PRIVATE_SCOPE  " },
      ], { workspace, target: "global" });
      expect(result.summary).toEqual({ total: 2, added: 1, existing: 0, failed: 1 });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_");
      expect((await loadPlaybook(globalPath)).bullets[0]).toMatchObject({ content: "[REDACTED]", category: "[REDACTED]", tags: ["[REDACTED]"] });
      await expect(learnRules([{ content: "Before deployment, check the full migration plan against the schema." }], {
        workspace: `  ${workspace}  `,
      })).rejects.toThrow("protected by source privacy");
      await expect(learnRules([{ content: "Before deployment, check the full migration plan against the schema." }], {
        workspace, session: "  session.jsonl  ",
      })).rejects.toThrow("protected by source privacy");
      expect(await fileExists(repoPath)).toBe(false);
    });
  });
});

// =============================================================================
// createEmptyPlaybook
// =============================================================================
describe("createEmptyPlaybook", () => {
  it("creates playbook with default name", () => {
    const pb = createEmptyPlaybook();
    expect(pb.name).toBe("playbook");
  });

  it("creates playbook with custom name", () => {
    const pb = createEmptyPlaybook("custom-name");
    expect(pb.name).toBe("custom-name");
  });

  it("has correct schema version", () => {
    const pb = createEmptyPlaybook();
    expect(pb.schema_version).toBe(2);
  });

  it("has empty bullets array", () => {
    const pb = createEmptyPlaybook();
    expect(pb.bullets).toEqual([]);
  });

  it("has empty deprecatedPatterns array", () => {
    const pb = createEmptyPlaybook();
    expect(pb.deprecatedPatterns).toEqual([]);
  });

  it("has metadata with createdAt", () => {
    const pb = createEmptyPlaybook();
    expect(pb.metadata.createdAt).toBeTruthy();
    expect(typeof pb.metadata.createdAt).toBe("string");
  });

  it("has zero totalReflections", () => {
    const pb = createEmptyPlaybook();
    expect(pb.metadata.totalReflections).toBe(0);
  });

  it("has zero totalSessionsProcessed", () => {
    const pb = createEmptyPlaybook();
    expect(pb.metadata.totalSessionsProcessed).toBe(0);
  });
});

// =============================================================================
// loadPlaybook
// =============================================================================
describe("loadPlaybook", () => {
  it("creates empty playbook when file missing", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const playbook = await loadPlaybook(file);
      expect(playbook.bullets.length).toBe(0);
      expect(playbook.metadata.createdAt).toBeTruthy();
    });
  });

  it("loads valid YAML playbook", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const pb = createEmptyPlaybook("test");
      pb.bullets = [
        createTestBullet({ content: "Rule 1", category: "testing" }),
        createTestBullet({ content: "Rule 2", category: "style" }),
      ];
      await fs.writeFile(file, yaml.stringify(pb));

      const loaded = await loadPlaybook(file);
      expect(loaded.bullets.length).toBe(2);
      expect(loaded.bullets[0].content).toBe("Rule 1");
      expect(loaded.bullets[1].content).toBe("Rule 2");
    });
  });

  it("returns empty playbook for empty file", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      await fs.writeFile(file, "");

      const loaded = await loadPlaybook(file);
      expect(loaded.bullets.length).toBe(0);
    });
  });

  it("returns empty playbook for whitespace-only file", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      await fs.writeFile(file, "   \n  \n  ");

      const loaded = await loadPlaybook(file);
      expect(loaded.bullets.length).toBe(0);
    });
  });

  it("throws on invalid YAML structure", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      // Invalid playbook - missing required metadata
      await fs.writeFile(file, yaml.stringify({ bullets: [], invalid: true }));

      await expect(loadPlaybook(file)).rejects.toThrow();
    });
  });

  it("preserves all bullet fields", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const bullet = createTestBullet({
        content: "Test content",
        category: "testing",
        maturity: "proven",
        helpfulCount: 10,
        harmfulCount: 2,
        pinned: true,
        tags: ["important", "verified"],
      });
      const pb = createEmptyPlaybook("test");
      pb.bullets = [bullet];
      await fs.writeFile(file, yaml.stringify(pb));

      const loaded = await loadPlaybook(file);
      const loadedBullet = loaded.bullets[0];
      expect(loadedBullet.maturity).toBe("proven");
      expect(loadedBullet.helpfulCount).toBe(10);
      expect(loadedBullet.harmfulCount).toBe(2);
      expect(loadedBullet.pinned).toBe(true);
      expect(loadedBullet.tags).toContain("important");
    });
  });
});

describe("persisted memory storage failures", () => {
  for (const code of ["EIO", "EACCES", "ESTALE"]) {
    for (const recovery of [false, true]) {
      it.serial(`preserves learned rules after ${code}${recovery ? " through automatic recovery" : " during an ordinary update"}`, async () => {
        await withTempDir(async (dir) => {
          const file = path.join(dir, "playbook.yaml");
          const bullet = {
            ...createTestBullet({
              id: "b-preserved",
              content: "Never replace unavailable learned state with defaults",
              helpfulCount: 4,
              feedbackEvents: [{ type: "helpful" as const, timestamp: "2026-10-28", context: "Keep this evidence" }],
            }),
            legacyEvidence: { source: "original learning" },
          };
          await writePlaybookFile(file, { ...createEmptyPlaybook(), bullets: [bullet] });
          const before = await fs.readFile(file, "utf8");

          await withStorageReadFailure(file, code, async (failure) => {
            const update = async () => {
              const playbook = recovery
                ? (await loadPlaybookWithRecovery(file)).playbook
                : await loadPlaybook(file);
              addBullet(playbook, { content: "A later learned rule", category: "testing" }, "later-session");
              await savePlaybook(playbook, file);
            };
            await expect(update()).rejects.toBe(failure);
          });

          expect(await fs.readFile(file, "utf8")).toBe(before);
          expect(await fs.readdir(dir)).toEqual(["playbook.yaml"]);
          expect((await loadPlaybook(file)).bullets).toEqual([bullet]);
        });
      });
    }
  }

  it.serial("distinguishes confirmed missing paths from invalid paths", async () => {
    await withTempDir(async (dir) => {
      expect(await fileExists(path.join(dir, "missing", "playbook.yaml"))).toBe(false);
      const file = path.join(dir, "existing-file");
      await fs.writeFile(file, "existing contents");
      const invalid = path.join(file, "playbook.yaml");
      await expect(fileExists(invalid)).rejects.toMatchObject({ code: "ENOTDIR" });
      await expect(loadPlaybook(invalid)).rejects.toMatchObject({ code: "ENOTDIR" });
      expect(await fs.readFile(file, "utf8")).toBe("existing contents");
    });
  });

  for (const scope of ["global", "repo"] as const) {
    for (const filename of ["playbook.yaml", "blocked.log"]) {
      it.serial(`does not reinitialize an unavailable ${scope} ${filename}`, async () => {
        await withTempDir(async (dir) => {
          await withMemoryHome(dir, async () => {
            const initialize = scope === "global"
              ? () => ensureGlobalStructure()
              : () => ensureRepoStructure(dir);
            await initialize();
            const file = path.join(dir, filename);
            const original = filename === "playbook.yaml"
              ? yaml.stringify({ ...createEmptyPlaybook(), bullets: [createTestBullet({ content: "Existing learned rule" })] })
              : JSON.stringify({ id: "b-blocked", content: "Never suggest this rule", reason: "Harmful", forgottenAt: "2026-10-28" }) + "\n";
            await fs.writeFile(file, original);
            await withStorageReadFailure(file, "EIO", async (failure) => {
              await expect(initialize()).rejects.toBe(failure);
            });
            expect(await fs.readFile(file, "utf8")).toBe(original);
          });
        });
      });
    }
  }

  it.serial("does not select a different configuration when the active file is unavailable", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "config.json");
      await fs.writeFile(file, JSON.stringify({ playbookPath: "/original/playbook.yaml" }));
      await fs.writeFile(path.join(dir, "config.yaml"), "playbookPath: /different/playbook.yaml\n");
      await withStorageReadFailure(file, "EACCES", async (failure) => {
        await expect(resolveConfigFileInDir(dir)).rejects.toBe(failure);
      });
      expect((await resolveConfigFileInDir(dir)).path).toBe(file);
    });
  });

  for (const target of ["repo-playbook", "global-blocklist", "repo-blocklist"] as const) {
    it.serial(`does not ignore an unavailable ${target} when merging memory`, async () => {
      await withTempDir(async (dir) => {
        const home = path.join(dir, "home");
        const repo = path.join(dir, "repo");
        await fs.mkdir(repo);
        execSync("git init", { cwd: repo, stdio: "pipe" });
        const globalPath = path.join(home, "playbook.yaml");
        const repoPath = path.join(repo, ".cass", "playbook.yaml");
        await writePlaybookFile(globalPath, { ...createEmptyPlaybook(), bullets: [createTestBullet({ id: "b-global", content: "Global learned rule" })] });
        await writePlaybookFile(repoPath, { ...createEmptyPlaybook(), bullets: [createTestBullet({ id: "b-repo", content: "Repository learned rule" })] });
        const file = target === "repo-playbook" ? repoPath : path.join(target === "global-blocklist" ? home : path.dirname(repoPath), "blocked.log");
        if (target !== "repo-playbook") {
          await fs.writeFile(file, JSON.stringify({ id: "b-repo", content: "Repository learned rule", reason: "Blocked by the user", forgottenAt: "2026-10-28" }) + "\n");
        }
        const original = await fs.readFile(file, "utf8");
        await withMemoryHome(home, async () => {
          await withStorageReadFailure(file, "EACCES", async (failure) => {
            await expect(loadMergedPlaybook(createTestConfig({ playbookPath: globalPath }), { cwd: repo })).rejects.toBe(failure);
          }, false);
        });
        expect(await fs.readFile(file, "utf8")).toBe(original);
      });
    });
  }
});

// =============================================================================
// loadPlaybookWithRecovery
// =============================================================================
describe("untrusted playbook resource limits (#98)", () => {
  it("rejects oversized outer and nested arrays before validating their elements", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const invalid = Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill(null);
      for (const fields of [
        { bullets: invalid },
        { deprecatedPatterns: invalid },
        { bullets: [{ ...createTestBullet(), tags: invalid }] },
        { bullets: [{ ...createTestBullet(), feedbackEvents: invalid }] },
      ]) {
        // JSON is valid YAML and keeps these fixtures small and deterministic.
        const content = JSON.stringify({ ...createEmptyPlaybook(), ...fields });
        await fs.writeFile(file, content);
        await expect(loadPlaybook(file)).rejects.toBeInstanceOf(InputLimitError);
        expect(await fs.readFile(file, "utf8")).toBe(content);
      }
    });
  });

  it("rejects modest arrays of invalid bullets with bounded diagnostics", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      await fs.writeFile(file, JSON.stringify({ ...createEmptyPlaybook(), bullets: Array(128).fill(null) }));
      const messages: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => { messages.push(args.map(String).join(" ")); };
      try {
        await expect(loadPlaybook(file)).rejects.toThrow("is invalid");
      } finally {
        console.error = original;
      }
      expect(messages.join("\n").length).toBeLessThan(3000);
      expect(messages.join("\n")).toContain("validation");
    });
  });

  it("does not recover, back up, or replace files rejected by resource limits", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      // A sparse file exercises the byte limit without allocating its contents.
      const handle = await fs.open(file, "w");
      await handle.truncate(PLAYBOOK_INPUT_LIMITS.maxBytes + 1);
      await handle.close();
      await expect(loadPlaybookWithRecovery(file)).rejects.toBeInstanceOf(InputLimitError);
      expect((await fs.stat(file)).size).toBe(PLAYBOOK_INPUT_LIMITS.maxBytes + 1);
      expect(await fs.readdir(dir)).toEqual(["playbook.yaml"]);
    });
  });

  it("rejects cyclic YAML aliases and refuses oversized writes without losing saved rules", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      await fs.writeFile(file, "metadata: &meta { createdAt: now, recursive: *meta }\nbullets: []\n");
      await expect(loadPlaybookWithRecovery(file)).rejects.toBeInstanceOf(InputLimitError);
      const playbook = createEmptyPlaybook();
      playbook.bullets = [createTestBullet({ content: "Preserve ordinary playbooks" })];
      await savePlaybook(playbook, file);
      const original = await fs.readFile(file, "utf8");
      playbook.bullets[0].sourceSessions = Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill("session");
      await expect(savePlaybook(playbook, file)).rejects.toBeInstanceOf(InputLimitError);
      expect(await fs.readFile(file, "utf8")).toBe(original);
      expect((await loadPlaybook(file)).bullets[0].content).toBe("Preserve ordinary playbooks");
    });
  });

  it("saves repeated object references without producing an unreadable alias-heavy file", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const playbook = createEmptyPlaybook();
      const shared = createTestBullet({ content: "A normal bounded rule" });
      playbook.bullets = Array(128).fill(shared);
      await savePlaybook(playbook, file);
      expect((await loadPlaybook(file)).bullets).toHaveLength(128);
    });
  });
});

describe("loadPlaybookWithRecovery", () => {
  it("returns recovered=false for valid playbook roundtrip", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const bullet = createTestBullet({
        content: "Keep tests fast",
        category: "testing",
        maturity: "established",
        helpfulCount: 3,
        tags: ["speed"],
      });

      const playbook = createEmptyPlaybook("roundtrip");
      playbook.bullets = [bullet];
      await savePlaybook(playbook, file);

      const { playbook: loaded, recovered } = await loadPlaybookWithRecovery(file);
      expect(recovered).toBe(false);
      expect(loaded.name).toBe("roundtrip");
      expect(loaded.bullets[0].content).toBe("Keep tests fast");
      expect(loaded.bullets[0].helpfulCount).toBe(3);
      expect(loaded.bullets[0].tags).toEqual(["speed"]);
    });
  });

  it("creates empty playbook when file is missing", async () => {
    await withTempDir(async (dir) => {
      const missing = path.join(dir, "does-not-exist.yaml");
      const { playbook, recovered } = await loadPlaybookWithRecovery(missing);
      expect(recovered).toBe(false);
      expect(playbook.bullets).toHaveLength(0);
      expect(playbook.metadata.createdAt).toBeTruthy();
    });
  });

  it("backs up corrupt YAML and returns fresh playbook", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const corruptContent = "::: not valid yaml :::";
      await fs.writeFile(file, corruptContent, "utf-8");

      const { playbook, recovered, recovery } = await loadPlaybookWithRecovery(file);

      expect(recovered).toBe(true);
      expect(playbook.bullets).toHaveLength(0);
      expect(recovery?.backupPath).toBeTruthy();
      if (recovery?.backupPath) {
        const backupExists = await fs
          .stat(recovery.backupPath)
          .then(() => true)
          .catch(() => false);
        expect(backupExists).toBe(true);
        const backupContents = await fs.readFile(recovery.backupPath, "utf-8");
        expect(backupContents).toContain("not valid yaml");
      }
    });
  });

  it("backs up schema-invalid learned state before offering a fresh playbook", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const original = JSON.stringify({ ...createEmptyPlaybook(), bullets: [null] });
      await fs.writeFile(file, original);
      const result = await loadPlaybookWithRecovery(file);
      expect(result.recovered).toBe(true);
      expect(result.playbook.bullets).toEqual([]);
      expect(await fs.readFile(result.recovery!.backupPath!, "utf8")).toBe(original);
      expect(await fs.readFile(file, "utf8")).toBe(original);
    });
  });

  for (const partial of [false, true]) {
    it.serial(`refuses to offer a replacement if the corruption backup fails${partial ? " after a partial copy" : ""}`, async () => {
      await withTempDir(async (dir) => {
        const file = path.join(dir, "playbook.yaml");
        const original = "::: not valid yaml :::";
        await fs.writeFile(file, original);
        const copy = fs.copyFile;
        fs.copyFile = async (...args: Parameters<typeof fs.copyFile>) => {
          if (String(args[0]) === file) {
            if (partial) await fs.writeFile(args[1], "partial backup", { flag: "wx" });
            throw Object.assign(new Error("backup device is full"), { code: "ENOSPC" });
          }
          return copy(...args);
        };
        try {
          await expect(loadPlaybookWithRecovery(file)).rejects.toThrow("could not create backup");
        } finally {
          fs.copyFile = copy;
        }
        expect(await fs.readFile(file, "utf8")).toBe(original);
        const backups = (await fs.readdir(dir)).filter(name => name.includes(".backup."));
        expect(backups).toHaveLength(partial ? 1 : 0);
        if (partial) expect(await fs.readFile(path.join(dir, backups[0]), "utf8")).toBe("partial backup");
      });
    });
  }
});

// =============================================================================
// loadMergedPlaybook
// =============================================================================
describe("loadMergedPlaybook", () => {
  const originalCwd = process.cwd();
  const originalHome = process.env.HOME;

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalHome !== undefined) process.env.HOME = originalHome;
  });

  it.serial("merges global and repo playbooks, with repo overriding duplicate ids", async () => {
    await withTempDir(async (dir) => {
      const home = path.join(dir, "home");
      const repo = path.join(dir, "repo");
      process.env.HOME = home;
      await fs.mkdir(home, { recursive: true });
      await fs.mkdir(repo, { recursive: true });
      // Initialize git repo so resolveRepoDir() can find .cass directory
      execSync("git init", { cwd: repo, stdio: "pipe" });
      process.chdir(repo);

      const globalPath = path.join(home, ".cass-memory", "playbook.yaml");
      const repoPath = path.join(repo, ".cass", "playbook.yaml");

      const globalPb = createEmptyPlaybook("global");
      const repoPb = createEmptyPlaybook("repo");

      const sharedId = "b-shared";
      globalPb.bullets = [
        createTestBullet({ id: sharedId, content: "global-content" }),
        createTestBullet({ id: "b-global", content: "only-global" }),
      ];
      repoPb.bullets = [
        createTestBullet({ id: sharedId, content: "repo-content" }),
        createTestBullet({ id: "b-repo", content: "only-repo" }),
      ];

      await writePlaybookFile(globalPath, globalPb);
      await writePlaybookFile(repoPath, repoPb);

      const config = createTestConfig({ playbookPath: globalPath });
      const merged = await loadMergedPlaybook(config);

      expect(merged.bullets.length).toBe(3);
      const shared = merged.bullets.find((b) => b.id === sharedId)!;
      expect(shared.content).toBe("repo-content");
      expect(merged.bullets.some((b) => b.content === "only-global")).toBe(true);
      expect(merged.bullets.some((b) => b.content === "only-repo")).toBe(true);
    });
  });

  it.each([
    ["direct prohibition", "Use cached authentication tokens for requests to the production service", "Never use cached authentication tokens for requests to the production service"],
    ["opposite advice", "Use cached authentication tokens for requests to the production service", "Do not use cached authentication tokens for requests to the production service"],
    ["different thresholds", "Retry failed production deployment requests up to 5 times", "Retry failed production deployment requests up to 3 times"],
    ["opposing action verbs", "Accept unsigned application requests across production deployment pipelines containing archived worker payloads and retained diagnostic events.", "Reject unsigned application requests across production deployment pipelines containing archived worker payloads and retained diagnostic events."],
    ["mixed-direction exact bans", "Use the production deployment authentication tokens in testing. Never use the production deployment authentication tokens in production.", "Never use the production deployment authentication tokens in testing. Never use the production deployment authentication tokens in production."],
    ["case-sensitive code", "Set the application header to `X-Token` before every production service request", "Set the application header to `x-token` before every production service request"],
    ["different conditions", "Use cached authentication tokens for requests to the production service without expiry", "Use cached authentication tokens for requests to the production service with expiry"],
    ["qualified conditions", "Use cached authentication tokens when sending encrypted application requests to the production payment service without expiry", "Use cached authentication tokens when sending encrypted application requests to the production payment service with expiry"],
  ])("keeps %s available after forgetting a similar instruction", async (_description, forgotten, candidate) => {
    await withTempDir(async dir => withMemoryHome(dir, async () => {
      const globalPath = path.join(dir, "playbook.yaml");
      const playbook = createEmptyPlaybook("global");
      playbook.bullets = [
        createTestBullet({ id: "b-forgotten", content: forgotten }),
        createTestBullet({ id: "b-safe", content: candidate }),
      ];
      await writePlaybookFile(globalPath, playbook);
      const original = await fs.readFile(globalPath, "utf8");
      await fs.writeFile(path.join(dir, "blocked.log"), JSON.stringify({
        id: "b-forgotten", content: forgotten, reason: "Incorrect instruction", forgottenAt: "2026-12-04T00:00:00Z",
      }) + "\n");

      const isBlocked = await loadRuleBlockFilter(null);
      expect(isBlocked({ content: candidate })).toBe(false);
      expect(isBlocked({ content: forgotten })).toBe(true);
      const { playbook: merged } = await loadMergedPlaybookWithSources(
        createTestConfig({ playbookPath: globalPath }), { globalOnly: true },
      );
      expect(getActiveBullets(merged).map(bullet => bullet.id)).toEqual(["b-safe"]);
      expect(merged.bullets.find(bullet => bullet.id === "b-safe")?.content).toBe(candidate);
      expect(await fs.readFile(globalPath, "utf8")).toBe(original);
    }));
  });

  it.serial("filters bullets present in blocked logs (global or repo)", async () => {
    await withTempDir(async (dir) => {
      const home = path.join(dir, "home");
      const repo = path.join(dir, "repo");
      process.env.HOME = home;
      await fs.mkdir(home, { recursive: true });
      await fs.mkdir(repo, { recursive: true });
      // Initialize git repo so resolveRepoDir() can find .cass directory
      execSync("git init", { cwd: repo, stdio: "pipe" });
      process.chdir(repo);

      const globalPath = path.join(home, ".cass-memory", "playbook.yaml");
      const repoPath = path.join(repo, ".cass", "playbook.yaml");

      const blockedContent = "bad rule to block";
      const globalPb = createEmptyPlaybook("global");
      globalPb.bullets = [
        createTestBullet({ id: "b-keep", content: "keep me" }),
        createTestBullet({ id: "b-blocked", content: blockedContent }),
      ];

      const repoPb = createEmptyPlaybook("repo");
      repoPb.bullets = [createTestBullet({ id: "b-repo-keep", content: "repo keep" })];

      await writePlaybookFile(globalPath, globalPb);
      await writePlaybookFile(repoPath, repoPb);

      const globalBlockedPath = path.join(home, ".cass-memory", "blocked.log");
      const repoBlockedPath = path.join(repo, ".cass", "blocked.log");
      const blockedEntry = {
        id: "t-1",
        content: blockedContent,
        reason: "blocked",
        forgottenAt: new Date().toISOString(),
      };
      await fs.mkdir(path.dirname(globalBlockedPath), { recursive: true });
      await fs.mkdir(path.dirname(repoBlockedPath), { recursive: true });
      await fs.writeFile(globalBlockedPath, JSON.stringify(blockedEntry) + "\n");
      await fs.writeFile(repoBlockedPath, JSON.stringify(blockedEntry) + "\n");

      const config = createTestConfig({ playbookPath: globalPath });
      const merged = await loadMergedPlaybook(config);

      const activeContents = getActiveBullets(merged).map((b) => b.content);
      expect(activeContents).not.toContain(blockedContent);
      expect(activeContents).toContain("keep me");
      expect(activeContents).toContain("repo keep");

      const blockedBullet = merged.bullets.find((b) => b.content === blockedContent);
      expect(blockedBullet?.deprecated).toBe(true);
      expect(blockedBullet?.deprecationReason).toBe("BLOCKED_CONTENT");
    });
  });
});

// =============================================================================
// savePlaybook
// =============================================================================
describe("savePlaybook", () => {
  it("saves playbook to YAML file", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const pb = createEmptyPlaybook("test");
      pb.bullets = [createTestBullet({ content: "Rule", category: "test" })];

      await savePlaybook(pb, file);

      const content = await fs.readFile(file, "utf-8");
      expect(content).toContain("Rule");
      expect(content).toContain("test");
    });
  });

  it("updates lastReflection timestamp", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const pb = createEmptyPlaybook("test");
      const beforeSave = pb.metadata.lastReflection;

      await savePlaybook(pb, file, { updateLastReflection: true });

      expect(pb.metadata.lastReflection).toBeTruthy();
      expect(pb.metadata.lastReflection).not.toBe(beforeSave);
    });
  });

  it("does not update lastReflection timestamp by default", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const pb = createEmptyPlaybook("test");
      // Set an initial timestamp
      const initialTs = "2024-01-01T00:00:00.000Z";
      pb.metadata.lastReflection = initialTs;

      await savePlaybook(pb, file);

      const loaded = await loadPlaybook(file);
      expect(loaded.metadata.lastReflection).toBe(initialTs);
    });
  });

  it("creates parent directories", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "nested/deep/playbook.yaml");
      const pb = createEmptyPlaybook("test");

      await savePlaybook(pb, file);

      const stats = await fs.stat(file);
      expect(stats.isFile()).toBe(true);
    });
  });

  it("overwrites existing file", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");

      // Save first version
      const pb1 = createEmptyPlaybook("v1");
      pb1.bullets = [createTestBullet({ content: "Old rule", category: "test" })];
      await savePlaybook(pb1, file);

      // Save second version
      const pb2 = createEmptyPlaybook("v2");
      pb2.bullets = [createTestBullet({ content: "New rule", category: "test" })];
      await savePlaybook(pb2, file);

      const loaded = await loadPlaybook(file);
      expect(loaded.bullets[0].content).toBe("New rule");
    });
  });
});

describe("persisted legacy evidence preservation (#99)", () => {
  it.serial("retains legacy evidence through repair, a real mark, and reflection metadata writes", async () => {
    await withTempDir(async dir => {
      const file = path.join(dir, "playbook.yaml");
      const createdAt = "2026-10-01T00:00:00.000Z";
      const legacy = {
        ...createEmptyPlaybook("legacy-evidence"),
        evidenceSources: { sessions: ["original-session"], embedding: { retain: "top-level evidence" } },
        metadata: {
          createdAt, totalReflections: 7, totalSessionsProcessed: 11,
          checkpoint: { source: "legacy-session-index", sequence: "9007199254740993" },
        },
        deprecatedPatterns: [{
          pattern: "Ignore failed writes", deprecatedAt: createdAt, reason: "Data preservation",
          evidence: { incident: "previous-write-failure" },
        }],
        bullets: [{
          ...createTestBullet({ id: "b-legacy-evidence", content: "Use atomic writes for learned state.", helpfulCount: 1 }),
          derivedFrom: {
            sessionPath: "/sessions/original.jsonl", extractedBy: "claude", timestamp: createdAt,
            keyEvidence: ["Missing transaction boundary caused partial writes."],
          },
          helpfulEvents: [{ timestamp: createdAt, context: "Original validation evidence" }],
          harmfulEvents: [{ timestamp: createdAt, reason: "wrong_context", context: "An earlier counterexample" }],
          verification: { type: "file_exists", pattern: "src/storage.ts", mode: "exists" },
          feedbackEvents: [{
            type: "helpful" as const, timestamp: createdAt, outcomeId: "original-outcome",
            evidence: { sessionHash: "original-session-hash", lines: [10, 11] },
          }],
          extension: { annotation: "Keep nested state", embedding: [4, 5] },
          embedding: [0.25, 0.5, 0.75],
        }],
      };
      const source = yaml.stringify(legacy, { aliasDuplicateObjects: false });
      await fs.writeFile(file, source);
      const repair = await repairPlaybookEmbeddings(file);
      expect(repair.embeddingsRemoved).toBe(1);
      expect(extractBulletReasoning((await loadPlaybook(file)).bullets[0]))
        .toBe(legacy.bullets[0].derivedFrom.keyEvidence[0]);

      const previousGlobalDir = process.env.CASS_MEMORY_HOME;
      process.env.CASS_MEMORY_HOME = dir;
      try {
        const feedback = await recordFeedback("b-legacy-evidence", {
          helpful: true, workspace: dir, session: "/sessions/after-repair.jsonl", reason: "A successful post-repair use",
        });
        expect(feedback.type).toBe("helpful");
      } finally {
        if (previousGlobalDir === undefined) delete process.env.CASS_MEMORY_HOME;
        else process.env.CASS_MEMORY_HOME = previousGlobalDir;
      }

      const loaded = await loadPlaybook(file);
      expect(loaded.bullets[0].feedbackEvents).toHaveLength(2);
      expect(loaded.bullets[0].helpfulCount).toBe(2);
      recordReflectionRun(loaded, 1);
      await savePlaybook(loaded, file, { updateLastReflection: true });

      const stored = yaml.parse(await fs.readFile(file, "utf8"));
      expect(stored.evidenceSources).toEqual(legacy.evidenceSources);
      expect(stored.metadata.checkpoint).toEqual(legacy.metadata.checkpoint);
      expect(stored.metadata.totalReflections).toBe(8);
      expect(stored.metadata.totalSessionsProcessed).toBe(12);
      expect(stored.deprecatedPatterns).toEqual(legacy.deprecatedPatterns);
      expect(stored.bullets[0].derivedFrom).toEqual(legacy.bullets[0].derivedFrom);
      expect(stored.bullets[0].helpfulEvents).toEqual(legacy.bullets[0].helpfulEvents);
      expect(stored.bullets[0].harmfulEvents).toEqual(legacy.bullets[0].harmfulEvents);
      expect(stored.bullets[0].verification).toEqual(legacy.bullets[0].verification);
      expect(stored.bullets[0].feedbackEvents[0]).toEqual(legacy.bullets[0].feedbackEvents[0]);
      expect(stored.bullets[0].feedbackEvents[1].context).toBe("A successful post-repair use");
      expect(stored.bullets[0].extension).toEqual(legacy.bullets[0].extension);
      expect(Object.hasOwn(stored.bullets[0], "embedding")).toBe(false);
      expect(extractBulletReasoning((await loadPlaybook(file)).bullets[0]))
        .toBe(legacy.bullets[0].derivedFrom.keyEvidence[0]);
      expect(await fs.readFile(repair.backupPath!, "utf8")).toBe(source);
    });
  });

  it("preserves ordinary playbook extensions while applying the existing defaults", async () => {
    await withTempDir(async dir => {
      const file = path.join(dir, "playbook.yaml");
      const createdAt = "2026-10-01T00:00:00.000Z";
      const raw = {
        metadata: { createdAt, evidenceIndex: { version: 3 } },
        bullets: [{
          id: "b-minimal", category: "testing", content: "Keep existing evidence.", createdAt, updatedAt: createdAt,
          derivedFrom: { keyEvidence: ["A useful earlier observation"] },
        }],
        extension: { producer: "other-cm-version" },
      };
      await fs.writeFile(file, JSON.stringify(raw));
      const loaded = await loadPlaybook(file);
      expect(loaded.name).toBe("playbook");
      expect(loaded.schema_version).toBe(2);
      expect(loaded.deprecatedPatterns).toEqual([]);
      expect(loaded.metadata.totalReflections).toBe(0);
      expect(loaded.metadata.totalSessionsProcessed).toBe(0);
      expect(loaded.bullets[0]).toMatchObject({ scope: "global", source: "learned", helpfulCount: 0, harmfulCount: 0 });
      expect(loaded.bullets[0].feedbackEvents).toEqual([]);
      await savePlaybook(loaded, file);
      const stored = yaml.parse(await fs.readFile(file, "utf8"));
      expect(stored.extension).toEqual(raw.extension);
      expect(stored.metadata.evidenceIndex).toEqual(raw.metadata.evidenceIndex);
      expect(stored.bullets[0].derivedFrom).toEqual(raw.bullets[0].derivedFrom);

      // Storage preservation must not broaden model/import schema contracts.
      const ordinarySchemaResult = PlaybookSchema.parse(raw);
      expect(Object.hasOwn(ordinarySchemaResult, "extension")).toBe(false);
      expect(Object.hasOwn(ordinarySchemaResult.metadata, "evidenceIndex")).toBe(false);
      expect(Object.hasOwn(ordinarySchemaResult.bullets[0], "derivedFrom")).toBe(false);
    });
  });

  const invalidKnownFields = [
    { name: "metadata counter", fields: { metadata: { createdAt: "now", totalReflections: "invalid" } } },
    { name: "bullet content", fields: { bullets: [{ ...createTestBullet(), content: { text: "invalid" } }] } },
    { name: "feedback type", fields: { bullets: [{ ...createTestBullet(), feedbackEvents: [{ type: "invalid", timestamp: "now" }] }] } },
    { name: "deprecated-pattern reason", fields: { deprecatedPatterns: [{ pattern: "old", deprecatedAt: "now", reason: 123 }] } },
  ];
  for (const invalid of invalidKnownFields) {
    it(`still rejects an invalid known ${invalid.name} without changing the file`, async () => {
      await withTempDir(async dir => {
        const file = path.join(dir, "playbook.yaml");
        const source = JSON.stringify({ ...createEmptyPlaybook(), ...invalid.fields, extension: { retain: true } });
        await fs.writeFile(file, source);
        await expect(loadPlaybook(file)).rejects.toThrow("is invalid");
        expect(await fs.readFile(file, "utf8")).toBe(source);
        expect(await fs.readdir(dir)).toEqual(["playbook.yaml"]);
      });
    });
  }

  it("bounds unknown extension data before storage validation and before writes", async () => {
    await withTempDir(async dir => {
      const file = path.join(dir, "playbook.yaml");
      const oversized = Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill("evidence");
      const unknownFields = [
        { extension: oversized },
        { metadata: { createdAt: "now", evidence: oversized } },
        { bullets: [{ ...createTestBullet(), derivedFrom: { keyEvidence: oversized } }] },
        { bullets: [{ ...createTestBullet(), feedbackEvents: [{ type: "helpful", timestamp: "now", evidence: oversized }] }] },
        { deprecatedPatterns: [{ pattern: "old", deprecatedAt: "now", reason: "legacy", evidence: oversized }] },
      ];
      for (const fields of unknownFields) {
        const source = JSON.stringify({ ...createEmptyPlaybook(), ...fields });
        await fs.writeFile(file, source);
        await expect(loadPlaybook(file)).rejects.toBeInstanceOf(InputLimitError);
        expect(await fs.readFile(file, "utf8")).toBe(source);
      }

      const ordinary = { ...createEmptyPlaybook(), extension: { notes: ["Keep this evidence"] } };
      await fs.writeFile(file, JSON.stringify(ordinary));
      const loaded = await loadPlaybook(file);
      const baseline = await fs.readFile(file, "utf8");
      (loaded as Playbook & { extension: unknown }).extension = oversized;
      await expect(savePlaybook(loaded, file)).rejects.toBeInstanceOf(InputLimitError);
      expect(await fs.readFile(file, "utf8")).toBe(baseline);
    });
  });
});

describe("embedding-free playbook persistence (#99)", () => {
  it("retains learned state through repair, feedback, reflection counters, and subsequent writes", async () => {
    await withTempDir(async dir => {
      const file = path.join(dir, "playbook.yaml");
      const retained = createEmptyPlaybook("legacy-learning");
      retained.metadata = {
        createdAt: "2025-03-01T00:00:00.000Z",
        lastReflection: "2026-10-01T00:00:00.000Z",
        totalReflections: 17,
        totalSessionsProcessed: 41,
      };
      retained.deprecatedPatterns = [{
        pattern: "Ignore failed reflection jobs",
        deprecatedAt: "2026-10-01T00:00:00.000Z",
        reason: "Failures need investigation",
        replacement: "Check the process exit status",
      }];
      retained.bullets = [
        createTestBullet({
          id: "b-preserve-feedback",
          content: "Check the reflection exit status before counting a session as learned.",
          helpfulCount: 1,
          feedbackEvents: [{
            type: "helpful", timestamp: "2026-10-01T00:00:00.000Z",
            sessionPath: "/sessions/original.jsonl", context: "Caught a failed job",
          }],
          sourceSessions: ["/sessions/original.jsonl"],
          sourceAgents: ["claude"],
          tags: ["reliability", "cron"],
          pinned: true,
          pinnedReason: "Keep automated learning observable",
        }),
        createTestBullet({
          id: "b-preserve-scope",
          content: "Type-check TypeScript before publishing a package.",
          scope: "language", scopeKey: "typescript", maturity: "proven",
          sourceSessions: ["/sessions/build.jsonl"], sourceAgents: ["codex"],
        }),
      ];
      const legacy = structuredClone(retained);
      legacy.bullets[0].embedding = [0.25, 0.5, 0.75];
      legacy.bullets[1].embedding = [-0.25, 0.75, 0.5];
      const original = yaml.stringify(legacy);
      await fs.writeFile(file, original);

      const repair = await repairPlaybookEmbeddings(file);
      expect(repair.changed).toBe(true);
      expect(repair.embeddingsRemoved).toBe(2);
      expect(await fs.readFile(repair.backupPath!, "utf8")).toBe(original);
      const loaded = await loadPlaybook(file);
      expect(loaded).toEqual(retained);

      const feedback = {
        type: "helpful" as const, timestamp: "2026-10-28T12:00:00.000Z",
        sessionPath: "/sessions/after-repair.jsonl", context: "The recovered rule remains useful",
      };
      loaded.bullets[0].feedbackEvents.push(feedback);
      loaded.bullets[0].helpfulCount++;
      loaded.bullets[0].updatedAt = feedback.timestamp;
      recordReflectionRun(loaded, 2);
      await savePlaybook(loaded, file, { updateLastReflection: true });

      const reloaded = await loadPlaybook(file);
      const expected = structuredClone(retained);
      expected.bullets[0].feedbackEvents.push(feedback);
      expected.bullets[0].helpfulCount = 2;
      expected.bullets[0].updatedAt = feedback.timestamp;
      expected.metadata.totalReflections = 18;
      expected.metadata.totalSessionsProcessed = 43;
      expected.metadata.lastReflection = loaded.metadata.lastReflection;
      expect(reloaded).toEqual(expected);
      expect(reloaded.metadata.lastReflection).not.toBe(retained.metadata.lastReflection);
      expect(reloaded.bullets.map(bullet => bullet.id)).toEqual(retained.bullets.map(bullet => bullet.id));
      expect(reloaded.bullets.every(bullet => !Object.hasOwn(bullet, "embedding"))).toBe(true);
      expect(await fs.readFile(repair.backupPath!, "utf8")).toBe(original);
    });
  });

  it("reuses the untouched external cache after repair and never persists hydrated vectors", async () => {
    await withTempDir(async dir => {
      const file = path.join(dir, "playbook.yaml");
      const cachePath = path.join(dir, "embeddings", "bullets.json");
      const retained = createEmptyPlaybook("cached-rules");
      retained.bullets = [
        createTestBullet({ id: "b-cache-first", content: "Inspect errors from the reflection job." }),
        createTestBullet({ id: "b-cache-second", content: "Keep backups before migrating learned rules." }),
      ];
      const cache = {
        ...createEmptyEmbeddingCache("none"),
        // External cache receipts identify the exact provider text.
        bullets: {
          "b-cache-first": {
            contentHash: createHash("sha256").update(retained.bullets[0].content).digest("hex"),
            embedding: [1, 0, 0], computedAt: "2026-10-01T00:00:00.000Z",
          },
          "b-cache-second": {
            contentHash: createHash("sha256").update(retained.bullets[1].content).digest("hex"),
            embedding: [0, 1, 0], computedAt: "2026-10-02T00:00:00.000Z",
          },
          "b-other-playbook": {
            contentHash: createHash("sha256").update("A rule owned by another playbook").digest("hex"),
            embedding: [0, 0, 1], computedAt: "2026-10-03T00:00:00.000Z",
          },
        },
      };
      // Deliberate non-default formatting detects even a needless cache rewrite.
      const cacheBytes = JSON.stringify(cache, null, 4) + "\n";
      await fs.mkdir(path.dirname(cachePath), { recursive: true });
      await fs.writeFile(cachePath, cacheBytes);
      const legacy = structuredClone(retained);
      // Unproven inline vectors must not overwrite the model-labelled cache.
      legacy.bullets[0].embedding = [-1, 0, 0];
      legacy.bullets[1].embedding = [0, -1, 0];
      await writePlaybookFile(file, legacy);

      await repairPlaybookEmbeddings(file);
      expect(await fs.readFile(cachePath, "utf8")).toBe(cacheBytes);
      const loaded = await loadPlaybook(file);
      expect(loaded).toEqual(retained);
      const hydrated = await loadOrComputeEmbeddingsForBullets(loaded.bullets, { cachePath, model: "none" });
      expect(hydrated.stats).toEqual({ reused: 2, computed: 0, skipped: 0 });
      expect(loaded.bullets[0].embedding).toEqual([1, 0, 0]);
      expect(loaded.bullets[1].embedding).toEqual([0, 1, 0]);
      const matches = await findSimilarBulletsSemantic("reflection errors", loaded.bullets, 2, {
        cachePath, model: "none", queryEmbedding: [1, 0, 0], threshold: 0.9,
      });
      expect(matches.map(match => match.bullet.id)).toEqual(["b-cache-first"]);

      const snapshot = structuredClone(loaded);
      const vector = loaded.bullets[0].embedding;
      await savePlaybook(loaded, file);
      expect(loaded).toEqual(snapshot);
      expect(loaded.bullets[0].embedding).toBe(vector);
      expect(yaml.parse(await fs.readFile(file, "utf8"))).toEqual(retained);
      expect(await loadPlaybook(file)).toEqual(retained);
      expect(await fs.readFile(cachePath, "utf8")).toBe(cacheBytes);
    });
  });

  it("omits more than 200,000 in-memory embedding values before applying ordinary write limits", async () => {
    await withTempDir(async dir => {
      const file = path.join(dir, "playbook.yaml");
      const playbook = createEmptyPlaybook("hydrated-large-playbook");
      playbook.bullets = Array.from({ length: 600 }, (_, index) => createTestBullet({
        id: `b-hydrated-${index}`,
        content: `Preserve learned rule ${index} when saving cached embeddings.`,
        embedding: Array.from({ length: 384 }, (_, component) => (component - 192) / 384),
      }));
      expect(600 * 384).toBeGreaterThan(PLAYBOOK_INPUT_LIMITS.maxNodes);
      expect(() => assertInputLimits(playbook, PLAYBOOK_INPUT_LIMITS, file)).toThrow(InputLimitError);
      const vectors = playbook.bullets.map(bullet => bullet.embedding);

      await savePlaybook(playbook, file);
      const loaded = await loadPlaybook(file);
      expect(loaded.bullets).toHaveLength(600);
      expect(loaded.bullets.map(bullet => [bullet.id, bullet.content]))
        .toEqual(playbook.bullets.map(bullet => [bullet.id, bullet.content]));
      expect(loaded.bullets.every(bullet => !Object.hasOwn(bullet, "embedding"))).toBe(true);
      expect(playbook.bullets.every((bullet, index) => bullet.embedding === vectors[index])).toBe(true);
      expect((await fs.stat(file)).size).toBeLessThan(PLAYBOOK_INPUT_LIMITS.maxBytes);
    });
  });

  const invalidRetainedState: Array<{
    name: string;
    message: string;
    mutate: (playbook: Playbook) => void;
  }> = [
    {
      name: "bullet count", message: "maximum array length",
      mutate: playbook => { playbook.bullets = Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1).fill(playbook.bullets[0]); },
    },
    {
      name: "feedback count", message: "maximum array length",
      mutate: playbook => {
        playbook.bullets[0].feedbackEvents = Array(PLAYBOOK_INPUT_LIMITS.maxArrayLength + 1)
          .fill({ type: "helpful", timestamp: "2026-10-01T00:00:00.000Z" });
      },
    },
    {
      name: "expanded text bytes", message: "maximum expanded text size",
      mutate: playbook => { playbook.description = "é".repeat(PLAYBOOK_INPUT_LIMITS.maxBytes / 2 + 1); },
    },
    {
      name: "object keys", message: "maximum object key count",
      mutate: playbook => {
        Object.assign(playbook, { extension: Object.fromEntries(
          Array.from({ length: PLAYBOOK_INPUT_LIMITS.maxObjectKeys + 1 }, (_, index) => [`field-${index}`, true]),
        ) });
      },
    },
    {
      name: "nesting depth", message: "maximum nesting depth",
      mutate: playbook => {
        let extension: Record<string, unknown> = {};
        for (let depth = 0; depth <= PLAYBOOK_INPUT_LIMITS.maxDepth; depth++) extension = { child: extension };
        Object.assign(playbook, { extension });
      },
    },
    {
      name: "expanded nodes", message: "maximum expanded value count",
      mutate: playbook => {
        Object.assign(playbook, { extension: Array.from({ length: 21 }, () => Array(10_000).fill(0)) });
      },
    },
  ];

  for (const invalid of invalidRetainedState) {
    it(`still rejects excessive non-embedding ${invalid.name} without replacing the saved playbook`, async () => {
      await withTempDir(async dir => {
        const file = path.join(dir, "playbook.yaml");
        const playbook = createEmptyPlaybook("protected-state");
        playbook.bullets = [createTestBullet({
          id: "b-retained", content: "Keep the last valid playbook on write failure.", embedding: [1, 0, 0],
        })];
        await savePlaybook(playbook, file);
        const original = await fs.readFile(file, "utf8");
        invalid.mutate(playbook);

        await expect(savePlaybook(playbook, file)).rejects.toThrow(invalid.message);
        expect(await fs.readFile(file, "utf8")).toBe(original);
        expect((await loadPlaybook(file)).bullets.map(bullet => bullet.id)).toEqual(["b-retained"]);
        expect(await fs.readdir(dir)).toEqual(["playbook.yaml"]);
      });
    });
  }

  it("still enforces the serialized byte limit after omitting vectors", async () => {
    await withTempDir(async dir => {
      const file = path.join(dir, "playbook.yaml");
      const playbook = createEmptyPlaybook("serialized-limit");
      playbook.bullets = [createTestBullet({ content: "Preserve the prior saved rule.", embedding: [1, 0, 0] })];
      await savePlaybook(playbook, file);
      const original = await fs.readFile(file, "utf8");
      // YAML escapes each control character as four bytes, so raw text is
      // comfortably bounded while its serialized representation is too large.
      playbook.description = "\u0001".repeat(PLAYBOOK_INPUT_LIMITS.maxBytes / 4);
      expect(() => assertInputLimits(playbook, PLAYBOOK_INPUT_LIMITS, file)).not.toThrow();

      await expect(savePlaybook(playbook, file)).rejects.toThrow("maximum file size");
      expect(await fs.readFile(file, "utf8")).toBe(original);
      expect(await fs.readdir(dir)).toEqual(["playbook.yaml"]);
    });
  });
});

// =============================================================================
// saves and loads playbook roundtrip (original test)
// =============================================================================
describe("playbook roundtrip", () => {
  it("saves and loads playbook roundtrip", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "playbook.yaml");
      const pb = createEmptyPlaybook("test");
      const bullet = addBullet(
        pb,
        { content: "Test rule content", category: "testing" },
        "~/.cursor/sessions/abc.jsonl",
      );
      expect(bullet.id).toMatch(/^b-/);
      await savePlaybook(pb, file);

      const reloaded = await loadPlaybook(file);
      expect(reloaded.bullets.length).toBe(1);
      const loadedBullet = reloaded.bullets[0];
      expect(loadedBullet.content).toBe("Test rule content");
      expect(loadedBullet.category).toBe("testing");
      expect(loadedBullet.sourceAgents).toContain("cursor");
    });
  });
});

// =============================================================================
// addBullet
// =============================================================================
describe("addBullet", () => {
  it("adds bullet with generated ID", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { content: "New rule", category: "testing" },
      "/path/session.jsonl",
    );

    expect(bullet.id).toMatch(/^b-/);
    expect(pb.bullets.length).toBe(1);
  });

  it("respects provided id when unique", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { id: "b-custom-1", content: "New rule", category: "testing" },
      "/path/session.jsonl",
    );

    expect(bullet.id).toBe("b-custom-1");
    expect(pb.bullets.length).toBe(1);
  });

  it("throws when provided id already exists", () => {
    const pb = createEmptyPlaybook();
    addBullet(
      pb,
      { id: "b-collision", content: "Rule 1", category: "testing" },
      "/path/session.jsonl",
    );

    expect(() => {
      addBullet(
        pb,
        { id: "b-collision", content: "Rule 2", category: "testing" },
        "/path/session.jsonl",
      );
    }).toThrow();
  });

  it("sets content and category from data", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { content: "Rule content", category: "style" },
      "/path/session.jsonl",
    );

    expect(bullet.content).toBe("Rule content");
    expect(bullet.category).toBe("style");
  });

  it("sets default values for optional fields", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(pb, { content: "Rule", category: "test" }, "/path/session.jsonl");

    expect(bullet.scope).toBe("global");
    expect(bullet.type).toBe("rule");
    expect(bullet.kind).toBe("workflow_rule");
    expect(bullet.state).toBe("draft");
    expect(bullet.maturity).toBe("candidate");
    expect(bullet.helpfulCount).toBe(0);
    expect(bullet.harmfulCount).toBe(0);
    expect(bullet.pinned).toBe(false);
    expect(bullet.deprecated).toBe(false);
  });

  it("extracts agent from session path", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { content: "Rule", category: "test" },
      "~/.claude-code/sessions/abc.jsonl",
    );

    expect(bullet.sourceAgents).toContain("claude");
    expect(bullet.sourceSessions).toContain("~/.claude-code/sessions/abc.jsonl");
  });

  it("accepts custom kind", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { content: "Rule", category: "test", kind: "project_convention" },
      "/path/session.jsonl",
    );

    expect(bullet.kind).toBe("project_convention");
  });

  it("accepts custom scope", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { content: "Rule", category: "test", scope: "workspace" },
      "/path/session.jsonl",
    );

    expect(bullet.scope).toBe("workspace");
  });

  it("accepts tags", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { content: "Rule", category: "test", tags: ["tag1", "tag2"] },
      "/path/session.jsonl",
    );

    expect(bullet.tags).toContain("tag1");
    expect(bullet.tags).toContain("tag2");
  });

  it("sets timestamps", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(pb, { content: "Rule", category: "test" }, "/path/session.jsonl");

    expect(bullet.createdAt).toBeTruthy();
    expect(bullet.updatedAt).toBeTruthy();
  });

  it("uses custom decay half-life", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(pb, { content: "Rule", category: "test" }, "/path/session.jsonl", 60);

    expect(bullet.confidenceDecayHalfLifeDays).toBe(60);
  });

  it("keeps an explicit rule half-life instead of replacing it with the creation default", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(pb, {
      content: "Rule", category: "test", confidenceDecayHalfLifeDays: 14,
    }, "/path/session.jsonl", 60);

    expect(bullet.confidenceDecayHalfLifeDays).toBe(14);
  });
});

// =============================================================================
// findBullet
// =============================================================================
describe("findBullet", () => {
  it("finds bullet by ID", () => {
    const pb = createEmptyPlaybook();
    const bullet = createTestBullet({ id: "b-123", content: "Test" });
    pb.bullets = [bullet];

    const found = findBullet(pb, "b-123");
    expect(found).toBeDefined();
    expect(found?.content).toBe("Test");
  });

  it("returns undefined for non-existent ID", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [createTestBullet({ id: "b-123" })];

    const found = findBullet(pb, "b-999");
    expect(found).toBeUndefined();
  });

  it("returns undefined for empty playbook", () => {
    const pb = createEmptyPlaybook();

    const found = findBullet(pb, "b-123");
    expect(found).toBeUndefined();
  });

  it("finds first match when multiple bullets exist", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ id: "b-1", content: "First" }),
      createTestBullet({ id: "b-2", content: "Second" }),
      createTestBullet({ id: "b-3", content: "Third" }),
    ];

    const found = findBullet(pb, "b-2");
    expect(found?.content).toBe("Second");
  });
});

// =============================================================================
// deprecateBullet
// =============================================================================
describe("deprecateBullet", () => {
  it("deprecates bullet with reason and replacedBy", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(
      pb,
      { content: "Rule to deprecate", category: "testing" },
      "~/.cursor/sessions/abc.jsonl",
    );

    const ok = deprecateBullet(pb, bullet.id, "Superseded", "new-id");

    expect(ok).toBe(true);
    const updated = findBullet(pb, bullet.id)!;
    expect(updated.deprecated).toBe(true);
    expect(updated.state).toBe("retired");
    expect(updated.maturity).toBe("deprecated");
    expect(updated.deprecationReason).toBe("Superseded");
    expect(updated.replacedBy).toBe("new-id");
    expect(updated.deprecatedAt).toBeTruthy();
  });

  it("returns false for non-existent bullet", () => {
    const pb = createEmptyPlaybook();

    const ok = deprecateBullet(pb, "non-existent", "reason");
    expect(ok).toBe(false);
  });

  it("deprecates without replacedBy", () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(pb, { content: "Rule", category: "test" }, "/s.jsonl");

    const ok = deprecateBullet(pb, bullet.id, "No longer needed");

    expect(ok).toBe(true);
    const updated = findBullet(pb, bullet.id)!;
    expect(updated.deprecated).toBe(true);
    expect(updated.replacedBy).toBeUndefined();
  });

  it("updates updatedAt timestamp", async () => {
    const pb = createEmptyPlaybook();
    const bullet = addBullet(pb, { content: "Rule", category: "test" }, "/s.jsonl");
    const originalUpdatedAt = bullet.updatedAt;

    // Small delay to ensure different timestamp
    await new Promise((r) => setTimeout(r, 10));
    deprecateBullet(pb, bullet.id, "reason");

    const updated = findBullet(pb, bullet.id)!;
    expect(updated.updatedAt).not.toBe(originalUpdatedAt);
  });
});

// =============================================================================
// getActiveBullets
// =============================================================================
describe("getActiveBullets", () => {
  it("returns empty array for empty playbook", () => {
    const pb = createEmptyPlaybook();
    expect(getActiveBullets(pb)).toEqual([]);
  });

  it("returns all non-deprecated bullets", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ id: "b-1", content: "Active 1" }),
      createTestBullet({ id: "b-2", content: "Active 2" }),
    ];

    const active = getActiveBullets(pb);
    expect(active.length).toBe(2);
  });

  it("excludes deprecated bullets", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ id: "b-1", content: "Active", deprecated: false }),
      createTestBullet({ id: "b-2", content: "Deprecated", deprecated: true }),
    ];

    const active = getActiveBullets(pb);
    expect(active.length).toBe(1);
    expect(active[0].content).toBe("Active");
  });

  it("excludes retired state bullets", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ id: "b-1", content: "Active", state: "active" }),
      createTestBullet({ id: "b-2", content: "Retired", state: "retired" }),
    ];

    const active = getActiveBullets(pb);
    expect(active.length).toBe(1);
    expect(active[0].content).toBe("Active");
  });

  it("excludes deprecated maturity bullets", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ id: "b-1", content: "Active", maturity: "proven" }),
      createTestBullet({ id: "b-2", content: "Deprecated", maturity: "deprecated" }),
    ];

    const active = getActiveBullets(pb);
    expect(active.length).toBe(1);
    expect(active[0].content).toBe("Active");
  });
});

// =============================================================================
// getBulletsByCategory
// =============================================================================
describe("getBulletsByCategory", () => {
  it("returns empty array for no matches", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [createTestBullet({ category: "testing" })];

    const result = getBulletsByCategory(pb, "style");
    expect(result).toEqual([]);
  });

  it("returns matching bullets", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ id: "b-1", category: "testing" }),
      createTestBullet({ id: "b-2", category: "style" }),
      createTestBullet({ id: "b-3", category: "testing" }),
    ];

    const result = getBulletsByCategory(pb, "testing");
    expect(result.length).toBe(2);
  });

  it("is case-insensitive", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [createTestBullet({ category: "Testing" })];

    const result = getBulletsByCategory(pb, "testing");
    expect(result.length).toBe(1);
  });

  it("excludes deprecated bullets", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ id: "b-1", category: "testing", deprecated: false }),
      createTestBullet({ id: "b-2", category: "testing", deprecated: true }),
    ];

    const result = getBulletsByCategory(pb, "testing");
    expect(result.length).toBe(1);
  });
});

// =============================================================================
// exportToMarkdown
// =============================================================================
describe("exportToMarkdown", () => {
  it("generates markdown header", () => {
    const pb = createEmptyPlaybook();
    const md = exportToMarkdown(pb);
    expect(md).toContain("## Agent Playbook");
  });

  it("includes category sections", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ content: "Rule 1", category: "testing" }),
      createTestBullet({ content: "Rule 2", category: "style" }),
    ];

    const md = exportToMarkdown(pb);
    expect(md).toContain("### testing");
    expect(md).toContain("### style");
  });

  it("includes bullet content", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [createTestBullet({ content: "Always write tests", category: "testing" })];

    const md = exportToMarkdown(pb);
    expect(md).toContain("- Always write tests");
  });

  it("shows counts when option enabled", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ content: "Rule", category: "test", helpfulCount: 5, harmfulCount: 1 }),
    ];

    const md = exportToMarkdown(pb, { showCounts: true });
    expect(md).toContain("(5+ / 1-)");
  });

  it("respects topN limit", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ content: "Rule 1", category: "test" }),
      createTestBullet({ content: "Rule 2", category: "test" }),
      createTestBullet({ content: "Rule 3", category: "test" }),
    ];

    const md = exportToMarkdown(pb, { topN: 2 });
    expect(md).toContain("Rule 1");
    expect(md).toContain("Rule 2");
    expect(md).not.toContain("Rule 3");
  });

  it("includes anti-patterns section when enabled", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ content: "Good rule", category: "test", type: "rule" }),
      createTestBullet({ content: "Bad pattern", category: "test", type: "anti-pattern" }),
    ];

    const md = exportToMarkdown(pb, { includeAntiPatterns: true });
    expect(md).toContain("PITFALLS");
    expect(md).toContain("Bad pattern");
  });

  it("excludes anti-patterns by default", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ content: "Good rule", category: "test", type: "rule" }),
      createTestBullet({ content: "Bad pattern", category: "test", type: "anti-pattern" }),
    ];

    const md = exportToMarkdown(pb);
    expect(md).not.toContain("PITFALLS");
  });

  it("excludes deprecated bullets", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ content: "Active rule", category: "test", deprecated: false }),
      createTestBullet({ content: "Old rule", category: "test", deprecated: true }),
    ];

    const md = exportToMarkdown(pb);
    expect(md).toContain("Active rule");
    expect(md).not.toContain("Old rule");
  });
});

// =============================================================================
// loadBlockedLog
// =============================================================================
describe("loadBlockedLog", () => {
  it("returns empty array for non-existent file", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const entries = await loadBlockedLog(logPath);
      expect(entries).toEqual([]);
    });
  });

  it("loads valid blocked entries", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const entry: BlockedEntry = {
        id: "t-1",
        content: "Blocked rule",
        reason: "Caused bugs",
        forgottenAt: "2024-01-01T00:00:00Z",
      };
      await fs.writeFile(logPath, JSON.stringify(entry) + "\n");

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(1);
      expect(entries[0].content).toBe("Blocked rule");
    });
  });

  it("loads multiple entries", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const lines = [
        JSON.stringify({
          id: "t-1",
          content: "Blocked 1",
          reason: "r1",
          forgottenAt: "2024-01-01",
        }),
        JSON.stringify({
          id: "t-2",
          content: "Blocked 2",
          reason: "r2",
          forgottenAt: "2024-01-02",
        }),
      ].join("\n");
      await fs.writeFile(logPath, lines + "\n");

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(2);
    });
  });

  it("skips malformed lines", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const lines = [
        JSON.stringify({ id: "t-1", content: "Valid", reason: "r", forgottenAt: "2024-01-01" }),
        "not valid json",
        JSON.stringify({
          id: "t-2",
          content: "Also valid",
          reason: "r",
          forgottenAt: "2024-01-02",
        }),
      ].join("\n");
      await fs.writeFile(logPath, lines + "\n");

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(2);
    });
  });

  it("skips empty lines", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const lines = [
        JSON.stringify({ id: "t-1", content: "Valid", reason: "r", forgottenAt: "2024-01-01" }),
        "",
        "   ",
        JSON.stringify({
          id: "t-2",
          content: "Also valid",
          reason: "r",
          forgottenAt: "2024-01-02",
        }),
      ].join("\n");
      await fs.writeFile(logPath, lines);

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(2);
    });
  });

  it("skips entries without required id field", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const lines = [
        JSON.stringify({ content: "No ID", reason: "r", forgottenAt: "2024-01-01" }),
        JSON.stringify({ id: "t-1", content: "Has ID", reason: "r", forgottenAt: "2024-01-01" }),
      ].join("\n");
      await fs.writeFile(logPath, lines);

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(1);
      expect(entries[0].id).toBe("t-1");
    });
  });
});

// =============================================================================
// appendBlockedLog
// =============================================================================
describe("appendBlockedLog", () => {
  it("appends entry to new file", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const entry: BlockedEntry = {
        id: "t-1",
        content: "Blocked rule",
        reason: "Bad",
        forgottenAt: "2024-01-01T00:00:00Z",
      };

      await appendBlockedLog(entry, logPath);

      const content = await fs.readFile(logPath, "utf-8");
      expect(content).toContain("Blocked rule");
    });
  });

  it("appends to existing file", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "blocked.log");
      const entry1: BlockedEntry = {
        id: "t-1",
        content: "First",
        reason: "r",
        forgottenAt: "2024-01-01",
      };
      const entry2: BlockedEntry = {
        id: "t-2",
        content: "Second",
        reason: "r",
        forgottenAt: "2024-01-02",
      };

      await appendBlockedLog(entry1, logPath);
      await appendBlockedLog(entry2, logPath);

      const entries = await loadBlockedLog(logPath);
      expect(entries.length).toBe(2);
    });
  });

  it("creates parent directories", async () => {
    await withTempDir(async (dir) => {
      const logPath = path.join(dir, "nested/deep/blocked.log");
      const entry: BlockedEntry = {
        id: "t-1",
        content: "Test",
        reason: "r",
        forgottenAt: "2024-01-01",
      };

      await appendBlockedLog(entry, logPath);

      const stats = await fs.stat(logPath);
      expect(stats.isFile()).toBe(true);
    });
  });
});

// =============================================================================
// computeFullStats
// =============================================================================
describe("computeFullStats", () => {
  const config = createTestConfig();

  it("returns zero counts for empty playbook", () => {
    const pb = createEmptyPlaybook();
    const stats = computeFullStats(pb, config);

    expect(stats.total).toBe(0);
    expect(stats.byScope.global).toBe(0);
    expect(stats.byScope.workspace).toBe(0);
  });

  it("counts bullets by scope", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ scope: "global" }),
      createTestBullet({ scope: "global" }),
      createTestBullet({ scope: "workspace" }),
    ];

    const stats = computeFullStats(pb, config);
    expect(stats.byScope.global).toBe(2);
    expect(stats.byScope.workspace).toBe(1);
  });

  it("counts bullets by maturity", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ maturity: "candidate" }),
      createTestBullet({ maturity: "established" }),
      createTestBullet({ maturity: "proven" }),
      createTestBullet({ maturity: "proven" }),
    ];

    const stats = computeFullStats(pb, config);
    expect(stats.byMaturity.candidate).toBe(1);
    expect(stats.byMaturity.established).toBe(1);
    expect(stats.byMaturity.proven).toBe(2);
  });

  it("counts bullets by type", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ type: "rule" }),
      createTestBullet({ type: "rule" }),
      createTestBullet({ type: "anti-pattern" }),
    ];

    const stats = computeFullStats(pb, config);
    expect(stats.byType.rule).toBe(2);
    expect(stats.byType.antiPattern).toBe(1);
  });

  it("excludes deprecated bullets from stats", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ content: "Active" }),
      createTestBullet({ content: "Deprecated", deprecated: true }),
    ];

    const stats = computeFullStats(pb, config);
    expect(stats.total).toBe(1);
  });

  it("calculates score distribution", () => {
    const pb = createEmptyPlaybook();
    pb.bullets = [
      createTestBullet({ helpfulCount: 10, harmfulCount: 0 }), // excellent
      createTestBullet({ helpfulCount: 3, harmfulCount: 0 }), // good
      createTestBullet({ helpfulCount: 0, harmfulCount: 0 }), // neutral
    ];

    const stats = computeFullStats(pb, config);
    // Score distribution depends on scoring.ts getEffectiveScore
    expect(
      stats.scoreDistribution.excellent +
        stats.scoreDistribution.good +
        stats.scoreDistribution.neutral +
        stats.scoreDistribution.atRisk,
    ).toBe(3);
  });
});

describe("recordReflectionRun (#72)", () => {
  it("increments totalReflections once per run and totalSessionsProcessed by the committed count", () => {
    const pb = createEmptyPlaybook();
    recordReflectionRun(pb, 3);
    expect(pb.metadata.totalReflections).toBe(1);
    expect(pb.metadata.totalSessionsProcessed).toBe(3);

    recordReflectionRun(pb, 1);
    expect(pb.metadata.totalReflections).toBe(2);
    expect(pb.metadata.totalSessionsProcessed).toBe(4);
  });

  it("ignores runs that committed no sessions", () => {
    const pb = createEmptyPlaybook();
    recordReflectionRun(pb, 0);
    recordReflectionRun(pb, -2);
    recordReflectionRun(pb, Number.NaN);
    expect(pb.metadata.totalReflections).toBe(0);
    expect(pb.metadata.totalSessionsProcessed).toBe(0);
  });

  it("tolerates legacy playbooks whose counters are missing", () => {
    const pb = createEmptyPlaybook();
    delete (pb.metadata as any).totalReflections;
    delete (pb.metadata as any).totalSessionsProcessed;
    recordReflectionRun(pb, 2);
    expect(pb.metadata.totalReflections).toBe(1);
    expect(pb.metadata.totalSessionsProcessed).toBe(2);
  });
});

describe("playbook storage failures are not absence", () => {
  interface OwnedPlaybooks {
    directory: string;
    workspace: string;
    globalPath: string;
    repoPath: string;
    globalBytes: Buffer<ArrayBuffer>;
    repoBytes: Buffer<ArrayBuffer>;
  }

  async function withOwnedPlaybooks(check: (fixture: OwnedPlaybooks) => Promise<void>): Promise<void> {
    await withTempDir(async directory => {
      const globalDirectory = path.join(directory, "memory");
      const workspace = path.join(directory, "repo");
      const globalPath = path.join(globalDirectory, "playbook.yaml");
      const repoPath = path.join(workspace, ".cass", "playbook.yaml");
      await fs.mkdir(workspace, { recursive: true });
      execFileSync("git", ["init", "-q", "--initial-branch=main", workspace]);
      const previousHome = process.env.CASS_MEMORY_HOME;
      const previousCwd = process.cwd();
      process.env.CASS_MEMORY_HOME = globalDirectory;
      process.chdir(workspace);
      try {
        const global = createEmptyPlaybook("global-learned-state");
        global.bullets = [createTestBullet({
          id: "b-storage-owned", content: "Preserve learned feedback when storage is temporarily unavailable.",
          sourceSessions: ["global-source-session"],
        })];
        const repo = createEmptyPlaybook("repository-learned-state");
        repo.bullets = [createTestBullet({
          id: "b-storage-owned", content: "Run repository-specific database checks before applying migrations.",
          scope: "workspace", sourceSessions: ["repo-source-session"],
        })];
        await savePlaybook(global, globalPath);
        await savePlaybook(repo, repoPath);
        await fs.writeFile(path.join(globalDirectory, "config.json"), JSON.stringify({
          playbookPath: globalPath, embeddingModel: "none", semanticSearchEnabled: false,
        }));
        await check({
          directory, workspace, globalPath, repoPath,
          globalBytes: await fs.readFile(globalPath), repoBytes: await fs.readFile(repoPath),
        });
      } finally {
        process.chdir(previousCwd);
        if (previousHome === undefined) delete process.env.CASS_MEMORY_HOME;
        else process.env.CASS_MEMORY_HOME = previousHome;
      }
    });
  }

  it.serial("a failed existence probe cannot make the actual add command replace existing learned state", async () => {
    await withOwnedPlaybooks(async ({ globalPath, repoPath, repoBytes }) => {
      const failure = Object.assign(new Error("injected EIO existence probe"), { code: "EIO" });
      const realAccess = fs.access.bind(fs);
      const accessSpy = spyOn(fs, "access").mockImplementation(async (...args: Parameters<typeof fs.access>) => {
        if (String(args[0]) === globalPath) throw failure;
        return realAccess(...args);
      });
      const output: string[] = [];
      const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => { output.push(args.join(" ")); });
      try {
        await playbookCommand("add", ["Record deployment package checksums before publishing artifacts."], { json: true });
      } finally {
        logSpy.mockRestore();
        accessSpy.mockRestore();
      }
      expect(JSON.parse(output.find(line => line.startsWith("{"))!).success).toBe(true);
      const stored = await loadPlaybook(globalPath);
      expect(stored.bullets).toHaveLength(2);
      expect(stored.bullets.find(bullet => bullet.id === "b-storage-owned")?.sourceSessions).toEqual(["global-source-session"]);
      expect(stored.bullets.some(bullet => bullet.content === "Record deployment package checksums before publishing artifacts.")).toBe(true);
      expect(await fs.readFile(repoPath)).toEqual(repoBytes);
    });
  });

  for (const code of ["EIO", "EACCES"]) {
    it.serial(`propagates ${code} from real reads and prevents recovery or add from overwriting the playbook`, async () => {
      await withOwnedPlaybooks(async ({ globalPath, globalBytes, repoPath, repoBytes }) => {
        const directory = path.dirname(globalPath);
        const beforeFiles = (await fs.readdir(directory)).sort();
        const failure = Object.assign(new Error(`injected ${code} playbook read`), { code });
        const realOpen = fs.open.bind(fs);
        const openSpy = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
          if (String(args[0]) === globalPath) throw failure;
          return realOpen(...args);
        });
        try {
          await expect(loadPlaybook(globalPath)).rejects.toBe(failure);
          await expect(loadPlaybookWithRecovery(globalPath)).rejects.toBe(failure);
          await expect(playbookCommand("add", ["Keep this failed addition from replacing learned state."], { json: true })).rejects.toBe(failure);
        } finally {
          openSpy.mockRestore();
        }
        expect(await fs.readFile(globalPath)).toEqual(globalBytes);
        expect(await fs.readFile(repoPath)).toEqual(repoBytes);
        expect((await fs.readdir(directory)).sort()).toEqual(beforeFiles);
      });
    });

    it.serial(`propagates ${code} from repository ownership checks instead of marking the global duplicate`, async () => {
      await withOwnedPlaybooks(async ({ workspace, globalPath, globalBytes, repoPath, repoBytes }) => {
        const failure = Object.assign(new Error(`injected ${code} repository probe`), { code });
        const realAccess = fs.access.bind(fs);
        const accessSpy = spyOn(fs, "access").mockImplementation(async (...args: Parameters<typeof fs.access>) => {
          if (String(args[0]) === repoPath) throw failure;
          return realAccess(...args);
        });
        try {
          await expect(recordFeedback("b-storage-owned", { helpful: true, workspace })).rejects.toBe(failure);
          await expect(loadMergedPlaybook(createTestConfig({ playbookPath: globalPath }), { cwd: workspace })).rejects.toBe(failure);
        } finally {
          accessSpy.mockRestore();
        }
        expect(await fs.readFile(globalPath)).toEqual(globalBytes);
        expect(await fs.readFile(repoPath)).toEqual(repoBytes);
        await recordFeedback("b-storage-owned", { helpful: true, workspace });
        expect((await loadPlaybook(repoPath)).bullets[0]?.helpfulCount).toBe(1);
        expect(await fs.readFile(globalPath)).toEqual(globalBytes);
      });
    });
  }

  it.serial("still marks the global owner when the repository playbook is genuinely missing", async () => {
    await withOwnedPlaybooks(async ({ workspace, globalPath, repoPath, repoBytes }) => {
      const preserved = `${repoPath}.preserved`;
      await fs.rename(repoPath, preserved);
      await recordFeedback("b-storage-owned", { helpful: true, workspace });
      expect((await loadPlaybook(globalPath)).bullets[0]?.helpfulCount).toBe(1);
      expect(await fs.readFile(preserved)).toEqual(repoBytes);
      await expect(fs.lstat(repoPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("rejects directories without creating recovery artifacts", async () => {
    await withTempDir(async directory => {
      const file = path.join(directory, "playbook.yaml");
      await fs.mkdir(file);
      await expect(loadPlaybook(file)).rejects.toBeInstanceOf(InputLimitError);
      await expect(loadPlaybookWithRecovery(file)).rejects.toBeInstanceOf(InputLimitError);
      expect(await fs.readdir(directory)).toEqual(["playbook.yaml"]);
      expect((await fs.lstat(file)).isDirectory()).toBe(true);
    });
  });

  it.skipIf(process.platform === "win32")("rejects FIFOs without blocking or creating recovery artifacts", async () => {
    await withTempDir(async directory => {
      const file = path.join(directory, "playbook.yaml");
      execFileSync("mkfifo", [file]);
      await expect(loadPlaybook(file)).rejects.toBeInstanceOf(InputLimitError);
      await expect(loadPlaybookWithRecovery(file)).rejects.toBeInstanceOf(InputLimitError);
      expect(await fs.readdir(directory)).toEqual(["playbook.yaml"]);
      expect((await fs.lstat(file)).isFIFO()).toBe(true);
    });
  });

  it.skipIf(process.platform === "win32")("a dangling repository symlink cannot become empty state or redirect feedback globally", async () => {
    await withOwnedPlaybooks(async ({ workspace, globalPath, globalBytes, repoPath, repoBytes }) => {
      const preserved = `${repoPath}.preserved`;
      await fs.rename(repoPath, preserved);
      await fs.symlink(path.join(path.dirname(repoPath), "missing-playbook.yaml"), repoPath);
      await expect(loadPlaybook(repoPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(loadPlaybookWithRecovery(repoPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(recordFeedback("b-storage-owned", { helpful: true, workspace })).rejects.toMatchObject({ code: "ENOENT" });
      expect((await fs.lstat(repoPath)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(globalPath)).toEqual(globalBytes);
      expect(await fs.readFile(preserved)).toEqual(repoBytes);
    });
  });
});
