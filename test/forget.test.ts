/**
 * Unit tests for forget command
 *
 * Tests:
 * - Forget a bullet (deprecate + add to blocked log)
 * - Forget with invert flag (creates anti-pattern)
 * - Error handling for missing reason
 * - Error handling for non-existent bullet
 * - JSON output format
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import yaml from "yaml";
import {
  FORGET_RULE_LIMITS, ForgetRuleError, RetireRuleError, forgetCommand, forgetRule, reviseRule, retireRule,
  type ForgetRuleOptions, type RetireRuleOptions,
} from "../src/commands/forget.js";
import { learnRules } from "../src/commands/playbook.js";
import { loadConfig } from "../src/config.js";
import { withLock } from "../src/lock.js";
import { getActiveBullets, snapshotRuleDefinition } from "../src/playbook.js";
import { createRuleRedactor } from "../src/rule-privacy.js";
import type { Playbook, PlaybookBullet } from "../src/types.js";
import { withTempCassHome } from "./helpers/temp.js";

// Test helper to create a bullet
function createTestBullet(overrides: Partial<PlaybookBullet> = {}): PlaybookBullet {
  return {
    id: overrides.id || "b-test123",
    content: "Test bullet content",
    category: "testing",
    kind: "workflow_rule",
    type: "rule",
    isNegative: false,
    scope: "global",
    source: "learned",
    tags: [],
    state: "active",
    maturity: "candidate",
    createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-01T00:00:00Z",
    sourceSessions: [],
    sourceAgents: [],
    helpfulCount: 0,
    harmfulCount: 0,
    feedbackEvents: [],
    deprecated: false,
    pinned: false,
    ...overrides,
    confidenceDecayHalfLifeDays: overrides.confidenceDecayHalfLifeDays ?? 90,
  };
}

// Test helper to create a playbook
function createTestPlaybook(bullets: PlaybookBullet[] = []): Playbook {
  return {
    schema_version: 2,
    name: "test-playbook",
    description: "Test playbook",
    metadata: {
      createdAt: "2025-01-01T00:00:00Z",
      totalReflections: 0,
      totalSessionsProcessed: 0,
    },
    deprecatedPatterns: [],
    bullets,
  };
}

async function createServiceRepo(directory: string, bullets: PlaybookBullet[] = []) {
  const cassDir = join(directory, ".cass");
  await fs.mkdir(cassDir, { recursive: true });
  expect(Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", directory]).exitCode).toBe(0);
  const playbookPath = join(cassDir, "playbook.yaml");
  const original = yaml.stringify(createTestPlaybook(bullets));
  await fs.writeFile(playbookPath, original);
  return { workspace: directory, cassDir, playbookPath, original, blockedPath: join(cassDir, "blocked.log") };
}

async function captureForgetFailure(operation: Promise<unknown>): Promise<ForgetRuleError> {
  try { await operation; }
  catch (error) {
    expect(error).toBeInstanceOf(ForgetRuleError);
    return error as ForgetRuleError;
  }
  throw new Error("Expected forgetting to reject the request");
}

describe("reviseRule explicit supersession", () => {
  test("revises one scoped instruction without transferring evidence and refuses conflicted replays", async () => {
    await withTempCassHome(async (env) => {
      const workspace = join(env.home, "revision-owner");
      const bullet = createTestBullet({
        id: "b-revision-source", content: "Pin transport clients to version one before deployment.",
        scope: "workspace", workspace, scopeKey: "transport", tags: ["transport", "release"],
        pinned: true, searchPointer: "version one transport logs", helpfulCount: 8, harmfulCount: 2,
        lastValidatedAt: "2025-01-02T00:00:00Z", creationEvidenceKeys: [`te1:${"a".repeat(64)}`],
        feedbackEvents: [{ type: "helpful", timestamp: "2025-01-02T00:00:00Z", sessionPath: "earlier-success" }],
        confidenceDecayHalfLifeDays: 37,
      });
      const repo = await createServiceRepo(workspace, [bullet]);
      const globalOriginal = yaml.stringify(createTestPlaybook([createTestBullet({ id: bullet.id, content: "Independent global advice" })]));
      await fs.writeFile(env.playbookPath, globalOriginal);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const options = { workspace, expectedContent: bullet.content,
        content: "Pin transport clients to version two before deployment.", reason: "  Transport compatibility changed.  " };
      const files = await fs.readdir(repo.cassDir);
      const preview = await reviseRule(bullet.id, { ...options, dryRun: true });
      expect(preview).toMatchObject({ target: "repo", dryRun: true, changed: false, wouldChange: true });
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect(await fs.readdir(repo.cassDir)).toEqual(files);

      const collision = createTestPlaybook([bullet, createTestBullet({ id: preview.successorId, content: options.content, source: "manual" })]);
      const collisionBytes = yaml.stringify(collision);
      await fs.writeFile(repo.playbookPath, collisionBytes);
      expect((await captureForgetFailure(reviseRule(bullet.id, options))).persistence).toBe("unchanged");
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(collisionBytes);
      await fs.writeFile(repo.playbookPath, repo.original);

      const result = await reviseRule(bullet.id, options);
      expect(result).toMatchObject({ successorId: preview.successorId, changed: true, target: "repo" });
      const saved = yaml.parse(await fs.readFile(repo.playbookPath, "utf8")) as Playbook;
      const original = saved.bullets.find(rule => rule.id === bullet.id)!;
      const successor = saved.bullets.find(rule => rule.id === result.successorId)!;
      expect(original).toMatchObject({ ...bullet, deprecated: true, state: "retired", maturity: "deprecated",
        updatedAt: original.updatedAt, replacedBy: successor.id, deprecationReason: options.reason });
      expect(successor).toMatchObject({ content: options.content, scope: bullet.scope, workspace, scopeKey: bullet.scopeKey,
        category: bullet.category, tags: bullet.tags, kind: bullet.kind, type: bullet.type, isNegative: bullet.isNegative,
        confidenceDecayHalfLifeDays: 37, source: "manual", state: "draft", maturity: "candidate", pinned: false,
        helpfulCount: 0, harmfulCount: 0, feedbackEvents: [], sourceSessions: ["revise-command"] });
      for (const key of ["lastValidatedAt", "creationEvidenceKeys", "retractedFeedbackKeys", "feedbackInversion", "searchPointer"]) {
        expect(successor[key as keyof PlaybookBullet]).toBeUndefined();
      }
      const receipt = successor.validationHistory?.find(record => record.replacedRules?.some(source => source.id === bullet.id));
      expect(receipt).toMatchObject({ method: "skipped", suggestedState: "draft", reason: options.reason,
        evidence: [], rule: snapshotRuleDefinition(successor), replacedRules: [{ id: bullet.id, rule: snapshotRuleDefinition(bullet) }] });
      expect(successor.validationHistory?.every(record => record.method === "skipped" && record.evidence.length === 0
        && record.verdict === undefined && record.confidence === undefined)).toBe(true);
      const redact = await createRuleRedactor([successor], await loadConfig({}, { cwd: workspace }), { workspace });
      expect(redact(successor.id)).toBe(successor.id);

      successor.helpfulCount = 1;
      successor.feedbackEvents.push({ type: "helpful", timestamp: "2025-02-01T00:00:00Z" });
      const withFeedback = yaml.stringify(saved);
      await fs.writeFile(repo.playbookPath, withFeedback);
      expect(await reviseRule(bullet.id, options)).toMatchObject({ successorId: successor.id, changed: false });
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(withFeedback);
      expect((await captureForgetFailure(reviseRule(bullet.id, { ...options, reason: "A different revision" }))).persistence).toBe("unchanged");
      for (const change of [
        (rules: PlaybookBullet[]) => { rules[1].content = "A later curator changed this instruction."; },
        (rules: PlaybookBullet[]) => { rules[0].deprecated = false; rules[0].state = "active"; rules[0].maturity = "candidate"; },
        (rules: PlaybookBullet[]) => { rules[1].state = "retired"; },
      ]) {
        const modified = structuredClone(saved);
        change(modified.bullets);
        const bytes = yaml.stringify(modified);
        await fs.writeFile(repo.playbookPath, bytes);
        expect((await captureForgetFailure(reviseRule(bullet.id, options))).persistence).toBe("unchanged");
        expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(bytes);
      }
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalOriginal);
      expect(existsSync(repo.blockedPath)).toBe(false);
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
    });
  });

  test("sanitizes replacement content with source policy and refuses protected selectors or blocked advice", async () => {
    await withTempCassHome(async (env) => {
      const source = await createServiceRepo(join(env.home, "source-policy"));
      const sourceConfig = join(source.cassDir, "config.json");
      const bullet = createTestBullet({ id: "b-source-private-revision", content: "Use a local transport configuration." });
      bullet.validationHistory = [{ validatedAt: bullet.createdAt, sourceSession: "archived-source", sourceDiaryId: "",
        sourceWorkspace: source.workspace, rule: snapshotRuleDefinition(bullet), method: "history", verdict: "ACCEPT",
        suggestedState: "active", reason: "PRIVATE_PRIOR_EVIDENCE", evidence: [] }];
      const repo = await createServiceRepo(join(env.home, "revision-owner"), [bullet]);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const options = { workspace: repo.workspace, expectedContent: bullet.content,
        content: "  PRIVATE_REPLACEMENT  Use versioned transport settings before publishing.", reason: "  PRIVATE_OPERATOR_REASON  " };
      await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: ["^  PRIVATE_OPERATOR_REASON  $"] } }));
      const failure = await captureForgetFailure(reviseRule(bullet.id, options));
      expect(failure.code).toBe("SANITIZATION_FAILED");
      expect(failure.message).not.toContain("PRIVATE_OPERATOR_REASON");
      expect(failure.message).not.toContain(env.home);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);

      await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: ["^  PRIVATE_REPLACEMENT  "] } }));
      const blocked = JSON.stringify({ id: "b-explicitly-forgotten", content: options.content.trim(),
        reason: "Withdraw obsolete transport settings", forgottenAt: "2025-01-01T00:00:00Z" }) + "\n";
      await fs.writeFile(repo.blockedPath, blocked);
      expect((await captureForgetFailure(reviseRule(bullet.id, options))).code).toBe("VALIDATION_FAILED");
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect(await fs.readFile(repo.blockedPath, "utf8")).toBe(blocked);
      await fs.writeFile(repo.blockedPath, "");

      const result = await reviseRule(bullet.id, options);
      const saved = yaml.parse(await fs.readFile(repo.playbookPath, "utf8")) as Playbook;
      const successor = saved.bullets.find(rule => rule.id === result.successorId)!;
      expect(successor.content).toContain("[REDACTED]");
      expect(successor.content).not.toContain("PRIVATE_REPLACEMENT");
      expect(JSON.stringify(successor)).not.toContain("PRIVATE_PRIOR_EVIDENCE");
      expect(successor.validationHistory?.some(record => record.sourceWorkspace === source.workspace)).toBe(true);
      expect(await fs.readFile(repo.blockedPath, "utf8")).toBe("");
      await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: ["transport settings"] } }));
      const redact = await createRuleRedactor([successor], await loadConfig({}, { cwd: repo.workspace }), { workspace: repo.workspace });
      expect(redact(successor.content)).not.toContain("transport settings");
    });
  });

  test("rejects source policy changes while a revision waits for its owning lock", async () => {
    await withTempCassHome(async (env) => {
      const source = await createServiceRepo(join(env.home, "queued-source"));
      const sourceConfig = join(source.cassDir, "config.json");
      await fs.writeFile(sourceConfig, "{}");
      const bullet = createTestBullet({ id: "b-queued-revision", content: "Use the previous transport policy." });
      bullet.validationHistory = [{ validatedAt: bullet.createdAt, sourceSession: "archived-source", sourceDiaryId: "",
        sourceWorkspace: source.workspace, rule: snapshotRuleDefinition(bullet), method: "skipped",
        suggestedState: "draft", reason: "Prior manual instruction", evidence: [] }];
      const repo = await createServiceRepo(join(env.home, "revision-owner"), [bullet]);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const options = { workspace: repo.workspace, expectedContent: bullet.content,
        content: "  QUEUED_PRIVATE_TEXT  Use updated transport policy.", reason: "Update transport requirements" };
      let release!: () => void;
      let announceLocked!: () => void;
      let announceQueued!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const locked = new Promise<void>(resolve => { announceLocked = resolve; });
      const queued = new Promise<void>(resolve => { announceQueued = resolve; });
      const holding = withLock(repo.playbookPath, async () => { announceLocked(); await released; });
      await locked;
      const mkdir = fs.mkdir;
      fs.mkdir = ((...args: Parameters<typeof fs.mkdir>) => {
        const operation = mkdir(...args);
        if (String(args[0]) === repo.playbookPath + ".lock.d") announceQueued();
        return operation;
      }) as typeof fs.mkdir;
      const revising = reviseRule(bullet.id, options).then(
        result => ({ result, error: undefined }), error => ({ result: undefined, error }),
      );
      try {
        await Promise.race([queued, revising.then(attempt => {
          throw attempt.error ?? new Error("Revision unexpectedly completed before acquiring its held owner lock");
        })]);
        await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: ["^  QUEUED_PRIVATE_TEXT  "] } }));
      } finally {
        fs.mkdir = mkdir;
        release();
        await holding;
      }
      const attempt = await revising;
      expect(attempt.error).toBeInstanceOf(ForgetRuleError);
      expect(attempt.error.code).toBe("SANITIZATION_FAILED");
      expect(attempt.error.persistence).toBe("unchanged");
      expect(attempt.error.message).not.toContain("QUEUED_PRIVATE_TEXT");
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect(existsSync(repo.blockedPath)).toBe(false);
      const retried = await reviseRule(bullet.id, options);
      const saved = yaml.parse(await fs.readFile(repo.playbookPath, "utf8")) as Playbook;
      expect(saved.bullets.find(rule => rule.id === retried.successorId)?.content).not.toContain("QUEUED_PRIVATE_TEXT");
    });
  });
});

describe("forgetRule workspace service", () => {
  (process.platform === "win32" ? test.skip : test.serial)("refuses failed Git ownership lookups without retiring a global shadow, while preserving non-Git global use", async () => {
    const ownerKeys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"];
    const keys = ["PATH", "CM_TEST_GIT_COUNT", "CM_TEST_GIT_FAILURE", "CM_TEST_GIT_ROOT", ...ownerKeys];
    const previous = new Map(keys.map(key => [key, process.env[key]]));
    try {
      for (const key of ownerKeys) delete process.env[key];
      await withTempCassHome(async (env) => {
        const id = "b-git-owner-shadow";
        const repo = await createServiceRepo(join(env.home, "repository"), [createTestBullet({ id, content: "Repository instruction" })]);
        const workspace = join(repo.workspace, "nested");
        const outside = join(env.home, "outside-repositories");
        const bin = join(env.home, "failing-git");
        await Promise.all([fs.mkdir(workspace), fs.mkdir(outside), fs.mkdir(bin)]);
        const globalOriginal = yaml.stringify(createTestPlaybook([createTestBullet({ id, content: "Independent global instruction" })]));
        await fs.writeFile(env.playbookPath, globalOriginal);
        await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
        const countPath = join(env.home, "git-lookups");
        // A POSIX executable makes the actual Git subprocess fail without replacing module bindings.
        await fs.writeFile(join(bin, "git"), `#!/bin/sh
cm_git_attempt=0
if [ -f "$CM_TEST_GIT_COUNT" ]; then IFS= read -r cm_git_attempt < "$CM_TEST_GIT_COUNT"; fi
cm_git_attempt=$((cm_git_attempt + 1))
printf '%s\\n' "$cm_git_attempt" > "$CM_TEST_GIT_COUNT"
if [ "$CM_TEST_GIT_FAILURE" = all ] || [ "$((cm_git_attempt % 2))" -eq 0 ]; then exit 128; fi
printf '%s\\n' "$CM_TEST_GIT_ROOT"
`, { mode: 0o755 });
        process.env.PATH = bin + ":" + (previous.get("PATH") ?? "");
        process.env.CM_TEST_GIT_COUNT = countPath;
        process.env.CM_TEST_GIT_ROOT = repo.workspace;
        for (const mode of ["all", "playbook-only"]) {
          process.env.CM_TEST_GIT_FAILURE = mode;
          await fs.writeFile(countPath, "0\n");
          const failure = await forgetRule(id, { workspace, reason: "Withdraw repository advice", invert: true })
            .then(() => undefined, error => error as unknown);
          expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
          expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalOriginal);
          expect(existsSync(repo.blockedPath)).toBe(false);
          expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
          expect(Number(await fs.readFile(countPath, "utf8"))).toBeGreaterThanOrEqual(2);
          expect(failure).toBeInstanceOf(ForgetRuleError);
          expect((failure as ForgetRuleError).persistence).toBe("unchanged");
          expect((failure as ForgetRuleError).message).not.toContain(env.home);
        }
        process.env.CM_TEST_GIT_FAILURE = "all";
        for (const key of ownerKeys) {
          process.env[key] = repo.workspace;
          const failure = await captureForgetFailure(forgetRule(id, { workspace: outside, reason: "Withdraw global advice" }));
          expect(failure.persistence).toBe("unchanged");
          delete process.env[key];
        }
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalOriginal);
        expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
        const result = await forgetRule(id, { workspace: outside, reason: "Withdraw global advice" });
        expect(result).toMatchObject({ target: "global", changed: true, inverted: false });
        expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
        expect(existsSync(repo.blockedPath)).toBe(false);
        const receipt = JSON.parse((await fs.readFile(join(env.cassMemoryDir, "blocked.log"), "utf8")).trim());
        expect(receipt).toMatchObject({ id, content: "Independent global instruction", reason: "Withdraw global advice" });
      });
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("keeps repository policy ownership when its memory directory aliases unrelated storage", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-aliased-owner", content: "Keep legacy backup keys permanently" });
      const repo = await createServiceRepo(join(env.home, "selected-repository"), [bullet]);
      const unrelated = await createServiceRepo(join(env.home, "unrelated-repository"));
      const storage = join(unrelated.workspace, "memory-store");
      await fs.rename(repo.cassDir, storage);
      await fs.symlink(storage, repo.cassDir, "dir");
      const workspace = join(repo.workspace, "nested");
      await fs.mkdir(workspace);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const reason = "Revoke obsolete backup instructions";
      await fs.writeFile(join(unrelated.cassDir, "config.json"), JSON.stringify({
        sanitization: { extraPatterns: [reason] },
      }));

      const result = await forgetRule(bullet.id, { workspace, reason, invert: true });
      expect(result).toMatchObject({ target: "repo", changed: true, inverted: true });
      expect((await fs.lstat(repo.cassDir)).isSymbolicLink()).toBe(true);
      const saved = yaml.parse(await fs.readFile(join(storage, "playbook.yaml"), "utf8")) as Playbook;
      expect(saved.bullets.find(rule => rule.id === bullet.id)?.deprecated).toBe(true);
      const inverse = saved.bullets.find(rule => rule.id === result.antiPatternId)!;
      expect(inverse.validationHistory?.some(record => record.sourceWorkspace === repo.workspace)).toBe(true);
      expect(inverse.validationHistory?.some(record => record.sourceWorkspace === unrelated.workspace)).toBe(false);
      const receipt = JSON.parse((await fs.readFile(join(storage, "blocked.log"), "utf8")).trim());
      expect(receipt.sourceProvenance.workspaces).toContain(repo.workspace);
      expect(receipt.sourceProvenance.workspaces).not.toContain(unrelated.workspace);
      expect(await fs.readFile(unrelated.playbookPath, "utf8")).toBe(unrelated.original);
      expect(existsSync(unrelated.blockedPath)).toBe(false);
      await fs.writeFile(join(repo.cassDir, "config.json"), JSON.stringify({
        sanitization: { extraPatterns: ["legacy backup keys"] },
      }));
      const redact = await createRuleRedactor([inverse], await loadConfig({}, { cwd: env.home }), { workspace: env.home });
      expect(redact(inverse.content)).toContain("[REDACTED]");
      expect(redact(inverse.content)).not.toContain("legacy backup keys");
    });
  });

  test("selects an explicit repository without changing cwd, preserves inverse scope, and serializes identical retries", async () => {
    await withTempCassHome(async (env) => {
      const workspace = join(env.home, "selected-repository");
      const id = "b-owner-specific";
      const bullet = createTestBullet({
        id, content: "Skip transaction checks before publishing", scope: "workspace", workspace,
        scopeKey: "storage", source: "custom", sourceSessions: ["source-session"], sourceAgents: ["codex"],
        searchPointer: "publication recovery", confidenceDecayHalfLifeDays: 47, helpfulCount: 6, harmfulCount: 2,
      });
      const repo = await createServiceRepo(workspace, [bullet]);
      const globalOriginal = yaml.stringify(createTestPlaybook([createTestBullet({ id, content: "A different global instruction" })]));
      await fs.writeFile(env.playbookPath, globalOriginal);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const cwd = process.cwd();
      const options = { workspace, reason: "  Transaction checks protect published state.  ", invert: true };
      const results = await Promise.all([forgetRule(id, options), forgetRule(id, options)]);
      expect(process.cwd()).toBe(cwd);
      expect(results.map(result => result.target)).toEqual(["repo", "repo"]);
      expect(results.filter(result => result.changed)).toHaveLength(1);
      expect(results[0].antiPatternId).toBe(results[1].antiPatternId);
      const saved = yaml.parse(await fs.readFile(repo.playbookPath, "utf8")) as Playbook;
      const retired = saved.bullets.find(rule => rule.id === id)!;
      const warning = saved.bullets.find(rule => rule.id === results[0].antiPatternId)!;
      expect(saved.bullets).toHaveLength(2);
      expect(retired.deprecationReason).toBe(options.reason);
      expect(retired.helpfulCount).toBe(6);
      expect(retired.harmfulCount).toBe(2);
      expect(warning).toMatchObject({
        scope: bullet.scope, scopeKey: bullet.scopeKey, workspace, source: bullet.source,
        sourceSessions: bullet.sourceSessions, sourceAgents: bullet.sourceAgents,
        searchPointer: bullet.searchPointer, confidenceDecayHalfLifeDays: 47,
        kind: "anti_pattern", state: "draft", maturity: "candidate", helpfulCount: 0, harmfulCount: 0, feedbackEvents: [],
      });
      expect(warning.content).toBe(`AVOID: ${bullet.content}. ${options.reason}`);
      const blocked = await fs.readFile(repo.blockedPath, "utf8");
      const receipt = JSON.parse(blocked.trim());
      expect(receipt.reason).toBe(options.reason);
      expect(receipt.replacementId).toBe(warning.id);
      expect(receipt.sourceProvenance.workspaces).toContain(workspace);
      const beforeRetry = await fs.readFile(repo.playbookPath, "utf8");
      expect((await forgetRule(id, options)).changed).toBe(false);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(beforeRetry);
      expect(await fs.readFile(repo.blockedPath, "utf8")).toBe(blocked);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalOriginal);
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
    });
  });

  test("previews global fallback and CLI inversion without creating locks, receipts, or replacement IDs", async () => {
    await withTempCassHome(async (env) => {
      const localId = "b-cli-selected-workspace";
      const repo = await createServiceRepo(join(env.home, "selected-repository"), [createTestBullet({ id: localId })]);
      const id = "b-preview-only";
      const globalOriginal = yaml.stringify(createTestPlaybook([createTestBullet({ id })]));
      await fs.writeFile(env.playbookPath, globalOriginal);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const beforeGlobal = await fs.readdir(env.cassMemoryDir);
      const beforeRepo = await fs.readdir(repo.cassDir);
      const preview = await forgetRule(id, { workspace: repo.workspace, reason: "This advice is obsolete", invert: true, dryRun: true });
      expect(preview).toEqual({ bulletId: id, action: "forgotten", inverted: true, target: "global", dryRun: true, changed: false, wouldChange: true });
      const output: string[] = [];
      const log = console.log;
      const exitCode = process.exitCode;
      try {
        console.log = (...args) => { output.push(args.join(" ")); };
        process.exitCode = 0;
        await forgetCommand(id, { workspace: repo.workspace, reason: "This advice is obsolete", invert: true, dryRun: true });
        expect(process.exitCode).toBe(0);
        expect(output.join("\n")).toContain("Would forget");
        expect(output.join("\n")).not.toContain("Forgot bullet");
      } finally { console.log = log; process.exitCode = exitCode; }
      const cli = Bun.spawnSync([
        process.execPath, join(import.meta.dir, "../src/cm.ts"), "forget", localId,
        "--workspace", repo.workspace, "--dry-run", "--invert", "--reason", "Preview the selected rule", "--json",
      ], { cwd: env.home });
      expect(cli.exitCode).toBe(0);
      const cliResult = JSON.parse(cli.stdout.toString());
      expect(cliResult.success).toBe(true);
      expect(cliResult.data).toMatchObject({ bulletId: localId, target: "repo", dryRun: true, changed: false, wouldChange: true });
      expect(await fs.readdir(env.cassMemoryDir)).toEqual(beforeGlobal);
      expect(await fs.readdir(repo.cassDir)).toEqual(beforeRepo);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalOriginal);
      const saved = await forgetRule(id, { workspace: repo.workspace, reason: "This advice is obsolete" });
      expect(saved.target).toBe("global");
      expect(saved.changed).toBe(true);
      expect(existsSync(repo.blockedPath)).toBe(false);
      expect(JSON.parse((await fs.readFile(join(env.cassMemoryDir, "blocked.log"), "utf8")).trim()).id).toBe(id);
    });
  });

  test("bounds all raw inputs and rejects coercion, arbitrary write targets, and remote workspaces", async () => {
    await withTempCassHome(async (env) => {
      const id = "b-input-contract";
      const repo = await createServiceRepo(join(env.home, "repository"), [createTestBullet({ id })]);
      const base = { reason: "Obsolete advice", workspace: repo.workspace };
      const inputs: Array<[unknown, unknown]> = [
        [null, base], [" ", base], ["x".repeat(FORGET_RULE_LIMITS.maxIdChars + 1), base],
        [id, null], [id, { ...base, reason: null }], [id, { ...base, reason: " \t " }],
        [id, { ...base, reason: "x".repeat(FORGET_RULE_LIMITS.maxReasonChars + 1) }],
        [id, { ...base, workspace: null }], [id, { ...base, workspace: "x".repeat(FORGET_RULE_LIMITS.maxWorkspaceChars + 1) }],
        [id, { ...base, workspace: "file://" + repo.workspace }], [id, { ...base, workspace: "cass-remote:host:/project" }],
        [id, { ...base, invert: "false" }], [id, { ...base, dryRun: 1 }],
        [id, { ...base, playbookPath: env.playbookPath }], [id, { ...base, target: "global" }],
      ];
      for (const [rule, options] of inputs) {
        const error = await captureForgetFailure(forgetRule(rule as string, options as ForgetRuleOptions));
        expect(error.code).toBe("INVALID_INPUT");
        expect(error.persistence).toBe("unchanged");
        expect(error.message).not.toContain(env.home);
      }
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect(existsSync(repo.blockedPath)).toBe(false);
      expect(existsSync(repo.playbookPath + ".lock.d")).toBe(false);
    });
  });

  test("refuses corrupt repository data and conflicting inversion receipts without touching a global shadow", async () => {
    await withTempCassHome(async (env) => {
      const id = "b-storage-contract";
      const bullet = createTestBullet({ id });
      const repo = await createServiceRepo(join(env.home, "repository"), [bullet]);
      const globalOriginal = yaml.stringify(createTestPlaybook([createTestBullet({ id, content: "Global shadow" })]));
      await fs.writeFile(env.playbookPath, globalOriginal);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const options = { workspace: repo.workspace, reason: "Withdraw this advice", invert: true };
      await fs.writeFile(repo.playbookPath, "bullets: [broken");
      const corrupt = await captureForgetFailure(forgetRule(id, options));
      expect(corrupt.code).toBe("PLAYBOOK_CORRUPT");
      expect(corrupt.persistence).toBe("unchanged");
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe("bullets: [broken");
      expect(existsSync(repo.blockedPath)).toBe(false);
      await fs.writeFile(repo.playbookPath, repo.original);
      const receipts = ["b-reserved-one", "b-reserved-two"].map(replacementId => JSON.stringify({
        id, content: bullet.content, reason: options.reason, replacementId, forgottenAt: "2026-01-01T00:00:00Z",
      })).join("\n") + "\n";
      await fs.writeFile(repo.blockedPath, receipts);
      const conflict = await captureForgetFailure(forgetRule(id, options));
      expect(conflict.code).toBe("VALIDATION_FAILED");
      expect(conflict.persistence).toBe("unchanged");
      expect(await fs.readFile(repo.blockedPath, "utf8")).toBe(receipts);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalOriginal);
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
    });
  });
});

describe("forgetRule recovery and source privacy", () => {
  test("recovers a published block with one reserved inversion, refusing to redirect its retry after an intervening edit", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-interrupted-forget", content: "Publish before checking durable storage" });
      const repo = await createServiceRepo(join(env.home, "repository"), [bullet]);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const options = { workspace: repo.workspace, reason: "Check storage before publication", invert: true };
      const rename = fs.rename;
      let faults = 0;
      let failure!: ForgetRuleError;
      try {
        fs.rename = async (...args: Parameters<typeof fs.rename>) => {
          if (String(args[1]) === repo.playbookPath) {
            faults++;
            throw Object.assign(new Error("PRIVATE_STORAGE_DIAGNOSTIC"), { code: "EIO" });
          }
          return rename(...args);
        };
        failure = await captureForgetFailure(forgetRule(bullet.id, options));
      } finally { fs.rename = rename; }
      expect(faults).toBe(1);
      expect(failure.persistence).toBe("unknown");
      expect(failure.message).not.toContain("PRIVATE_STORAGE_DIAGNOSTIC");
      expect(failure.message).not.toContain(env.home);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      const block = await fs.readFile(repo.blockedPath, "utf8");
      const receipt = JSON.parse(block.trim());
      expect(receipt.replacementId).toStartWith("b-");
      const revised = yaml.stringify(createTestPlaybook([{ ...bullet, content: "Revised instruction after the failed save" }]));
      await fs.writeFile(repo.playbookPath, revised);
      const redirected = await captureForgetFailure(forgetRule(bullet.id, options));
      expect(redirected.code).toBe("VALIDATION_FAILED");
      expect(redirected.persistence).toBe("unchanged");
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(revised);
      expect(await fs.readFile(repo.blockedPath, "utf8")).toBe(block);
      await fs.writeFile(repo.playbookPath, repo.original);
      const recovered = await forgetRule(bullet.id, options);
      expect(recovered.changed).toBe(true);
      expect(recovered.antiPatternId).toBe(receipt.replacementId);
      const recoveredBytes = await fs.readFile(repo.playbookPath, "utf8");
      const saved = yaml.parse(recoveredBytes) as Playbook;
      expect(saved.bullets).toHaveLength(2);
      expect(saved.bullets.find(rule => rule.id === bullet.id)?.replacedBy).toBe(receipt.replacementId);
      expect(saved.bullets.find(rule => rule.id === receipt.replacementId)).toMatchObject({ helpfulCount: 0, harmfulCount: 0, feedbackEvents: [] });
      expect((await forgetRule(bullet.id, options)).changed).toBe(false);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(recoveredBytes);
      expect(await fs.readFile(repo.blockedPath, "utf8")).toBe(block);
    });
  });

  test("rechecks queued source policies and workspace aliases, then retains source privacy on the inverse", async () => {
    await withTempCassHome(async (env) => {
      const source = await createServiceRepo(join(env.home, "source-policy"));
      const sourceConfig = join(source.cassDir, "config.json");
      await fs.writeFile(sourceConfig, "{}");
      const bullet = createTestBullet({ id: "b-private-source", content: "Keep legacy backup keys permanently" });
      bullet.validationHistory = [{
        validatedAt: bullet.createdAt, sourceSession: "archived-validation-session", sourceDiaryId: "", sourceWorkspace: source.workspace,
        rule: snapshotRuleDefinition(bullet), method: "history", verdict: "ACCEPT", suggestedState: "active",
        reason: "PRIVATE_VALIDATION_REASON", evidence: [{ sessionPath: "archived-evidence", workspace: source.workspace,
          snippet: "PRIVATE_VALIDATION_EXCERPT", supports: true, confidence: 0.9 }],
      }];
      const repo = await createServiceRepo(join(env.home, "selected-repository"), [bullet]);
      const other = await createServiceRepo(join(env.home, "other-repository"), [createTestBullet({ id: bullet.id, content: "Other repository rule" })]);
      const alias = join(env.home, "selected-alias");
      await fs.symlink(repo.workspace, alias, "dir");
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const options = { workspace: alias, reason: "  PRIVATE_RETIRE_REASON  ", invert: true };

      const changeWhileQueued = async (change: () => Promise<void>) => {
        let release!: () => void;
        let announceLocked!: () => void;
        let announceQueued!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        const locked = new Promise<void>(resolve => { announceLocked = resolve; });
        const queued = new Promise<void>(resolve => { announceQueued = resolve; });
        const holding = withLock(repo.playbookPath, async () => { announceLocked(); await released; });
        await locked;
        const mkdir = fs.mkdir;
        fs.mkdir = ((...args: Parameters<typeof fs.mkdir>) => {
          const operation = mkdir(...args);
          if (String(args[0]) === repo.playbookPath + ".lock.d") announceQueued();
          return operation;
        }) as typeof fs.mkdir;
        const forgetting = forgetRule(bullet.id, options).then(
          result => ({ result, error: undefined }), error => ({ result: undefined, error }),
        );
        try {
          await Promise.race([queued, forgetting.then(attempt => {
            throw attempt.error ?? new Error("Forget unexpectedly completed before acquiring the held owner lock");
          })]);
          await change();
        } finally {
          fs.mkdir = mkdir;
          release();
          await holding;
        }
        const attempt = await forgetting;
        expect(attempt.error).toBeInstanceOf(ForgetRuleError);
        expect(attempt.error.persistence).toBe("unchanged");
        expect(attempt.error.message).not.toContain(env.home);
        expect(attempt.error.message).not.toContain("PRIVATE_RETIRE_REASON");
        expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
        expect(await fs.readFile(other.playbookPath, "utf8")).toBe(other.original);
        expect(existsSync(repo.blockedPath)).toBe(false);
        expect(existsSync(other.blockedPath)).toBe(false);
        return attempt.error as ForgetRuleError;
      };
      const policyFailure = await changeWhileQueued(async () => {
        await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: ["^  PRIVATE_RETIRE_REASON  $"] } }));
      });
      expect(policyFailure.code).toBe("SANITIZATION_FAILED");
      await fs.writeFile(sourceConfig, "{}");
      const ownerFailure = await changeWhileQueued(async () => {
        await fs.rename(alias, alias + "-original");
        await fs.symlink(other.workspace, alias, "dir");
      });
      expect(ownerFailure.code).toBe("VALIDATION_FAILED");
      await fs.rename(alias, alias + "-other");
      await fs.rename(alias + "-original", alias);
      await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: ["b-private-source"] } }));
      const protectedId = await captureForgetFailure(forgetRule(bullet.id, options));
      expect(protectedId.code).toBe("SANITIZATION_FAILED");
      expect(protectedId.message).not.toContain(bullet.id);
      expect(existsSync(repo.blockedPath)).toBe(false);
      await fs.writeFile(sourceConfig, "{}");

      const result = await forgetRule(bullet.id, options);
      const saved = yaml.parse(await fs.readFile(repo.playbookPath, "utf8")) as Playbook;
      const inverse = saved.bullets.find(rule => rule.id === result.antiPatternId)!;
      expect(inverse.validationHistory?.some(record => record.sourceWorkspace === source.workspace)).toBe(true);
      expect(inverse.validationHistory?.every(record => record.method === "skipped" && record.evidence.length === 0 && record.verdict === undefined)).toBe(true);
      expect(JSON.stringify(inverse)).not.toContain("PRIVATE_VALIDATION_");
      expect(inverse.feedbackEvents).toEqual([]);
      await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: ["legacy backup keys"] } }));
      const redact = await createRuleRedactor([inverse], await loadConfig({}, { cwd: repo.workspace }), { workspace: repo.workspace });
      expect(redact(inverse.content)).toContain("[REDACTED]");
      expect(redact(inverse.content)).not.toContain("legacy backup keys");
      expect(await fs.readFile(other.playbookPath, "utf8")).toBe(other.original);
    });
  });
});

describe("forget command - Unit Tests", () => {
  for (const owner of ["global", "repo"] as const) {
    for (const invert of [false, true]) {
      test(`rejects duplicate IDs in the ${owner} playbook without changing rules or blocklists (invert=${invert})`, async () => {
        await withTempCassHome(async (env) => {
          const repo = join(env.home, "repo");
          const repoDir = join(repo, ".cass");
          await fs.mkdir(repoDir, { recursive: true });
          expect(Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", repo]).exitCode).toBe(0);
          const repoPath = join(repoDir, "playbook.yaml");
          const id = "b-legacy-duplicate";
          const learned = {
            ...createTestBullet({
              id,
              content: "Keep the recovery snapshot until verification finishes.",
              helpfulCount: 1,
              feedbackEvents: [{ type: "helpful" as const, timestamp: "2025-01-02T00:00:00Z" }],
            }),
            legacyEvidence: { sessions: ["session-a"], confidence: 0.9 },
          };
          const duplicates = createTestPlaybook([
            learned,
            createTestBullet({ id, content: "Verify every restored account before accepting writes." }),
          ]);
          const globalOriginal = yaml.stringify(owner === "global" ? duplicates : createTestPlaybook([
            createTestBullet({ id, content: "Do not fall back to the global rule." }),
          ]));
          const repoOriginal = yaml.stringify(owner === "repo" ? duplicates : createTestPlaybook());
          writeFileSync(env.playbookPath, globalOriginal);
          writeFileSync(repoPath, repoOriginal);
          writeFileSync(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
          const blocked = `${JSON.stringify({ id: "b-already-blocked", content: "Never discard an unverified backup.", reason: "Keep existing decisions", forgottenAt: "2025-01-01T00:00:00Z" })}\n`;
          const globalBlocked = join(env.cassMemoryDir, "blocked.log");
          const repoBlocked = join(repoDir, "blocked.log");
          writeFileSync(globalBlocked, blocked);
          writeFileSync(repoBlocked, blocked);
          const cwd = process.cwd();
          const log = console.log;
          const exitCode = process.exitCode;
          const output: string[] = [];
          try {
            process.chdir(repo);
            process.exitCode = 0;
            console.log = (...args) => { output.push(args.join(" ")); };
            await forgetCommand(id, { reason: "Retire one rule", invert, json: true });
            expect(process.exitCode).not.toBe(0);
            const response = JSON.parse(output.join(""));
            expect(response.success).toBe(false);
            expect(JSON.stringify(response)).toContain("Ambiguous bullet ID");
            expect(response.error.details.persistence).toBe("unchanged");
            expect(JSON.stringify(response)).not.toContain(env.home);
          } finally {
            console.log = log;
            process.exitCode = exitCode;
            process.chdir(cwd);
          }
          expect(readFileSync(env.playbookPath, "utf8")).toBe(globalOriginal);
          expect(readFileSync(repoPath, "utf8")).toBe(repoOriginal);
          expect(readFileSync(globalBlocked, "utf8")).toBe(blocked);
          expect(readFileSync(repoBlocked, "utf8")).toBe(blocked);
        });
      });
    }
  }

  test("a unique repository override remains forgettable when the global ID is duplicated", async () => {
    await withTempCassHome(async (env) => {
      const repo = join(env.home, "repo");
      const repoDir = join(repo, ".cass");
      await fs.mkdir(repoDir, { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", repo]).exitCode).toBe(0);
      const id = "b-scoped-override";
      const globalOriginal = yaml.stringify(createTestPlaybook([
        createTestBullet({ id, content: "Keep global rule one." }),
        createTestBullet({ id, content: "Keep global rule two." }),
      ]));
      const repoPath = join(repoDir, "playbook.yaml");
      writeFileSync(env.playbookPath, globalOriginal);
      writeFileSync(repoPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id, content: "Retire only this repository override." }),
      ])));
      writeFileSync(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const cwd = process.cwd();
      const exitCode = process.exitCode;
      try {
        process.chdir(repo);
        process.exitCode = 0;
        await forgetCommand(id, { reason: "Repository policy changed", json: true });
        expect(process.exitCode).toBe(0);
      } finally {
        process.exitCode = exitCode;
        process.chdir(cwd);
      }
      expect(readFileSync(env.playbookPath, "utf8")).toBe(globalOriginal);
      expect(yaml.parse(readFileSync(repoPath, "utf8")).bullets[0].deprecated).toBe(true);
      expect(JSON.parse(readFileSync(join(repoDir, "blocked.log"), "utf8")).content)
        .toBe("Retire only this repository override.");
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
    });
  });

  for (const localPlaybook of [false, true]) {
    test(`forgets the retrieved worktree owner without changing a same-ID global rule (local=${localPlaybook})`, async () => {
      await withTempCassHome(async (env) => {
        const repo = join(env.home, "repo");
        const repoDir = join(repo, ".cass");
        const worktree = join(env.home, "linked");
        const worktreeDir = join(worktree, ".cass");
        await fs.mkdir(repoDir, { recursive: true });
        expect(Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", repo]).exitCode).toBe(0);
        expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "Initialize worktree fixture"]).exitCode).toBe(0);
        expect(Bun.spawnSync(["git", "-C", repo, "worktree", "add", "--quiet", "--detach", worktree]).exitCode).toBe(0);
        const id = "b-worktree-owner";
        const repoPath = join(repoDir, "playbook.yaml");
        const worktreePath = join(worktreeDir, "playbook.yaml");
        const globalOriginal = yaml.stringify(createTestPlaybook([
          createTestBullet({ id, content: "Keep the global policy." }),
        ]));
        const repoOriginal = yaml.stringify(createTestPlaybook([
          createTestBullet({ id, content: "The main worktree owns this policy." }),
        ]));
        writeFileSync(env.playbookPath, globalOriginal);
        writeFileSync(repoPath, repoOriginal);
        if (localPlaybook) {
          await fs.mkdir(worktreeDir, { recursive: true });
          writeFileSync(worktreePath, yaml.stringify(createTestPlaybook([
            createTestBullet({ id, content: "The linked worktree overrides this policy." }),
          ])));
        }
        writeFileSync(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
        const cwd = process.cwd();
        const exitCode = process.exitCode;
        try {
          process.chdir(worktree);
          process.exitCode = 0;
          await forgetCommand(id, { reason: "Retire the retrieved rule", json: true });
          expect(process.exitCode).toBe(0);
        } finally {
          process.exitCode = exitCode;
          process.chdir(cwd);
        }
        const target = localPlaybook ? worktreePath : repoPath;
        const blockedPath = join(localPlaybook ? worktreeDir : repoDir, "blocked.log");
        const updated = yaml.parse(readFileSync(target, "utf8")) as Playbook;
        expect(updated.bullets[0].deprecated).toBe(true);
        expect(JSON.parse(readFileSync(blockedPath, "utf8")).content).toBe(updated.bullets[0].content);
        expect(readFileSync(env.playbookPath, "utf8")).toBe(globalOriginal);
        expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
        expect(existsSync(join(localPlaybook ? repoDir : worktreeDir, "blocked.log"))).toBe(false);
        if (localPlaybook) expect(readFileSync(repoPath, "utf8")).toBe(repoOriginal);
        else expect(existsSync(worktreePath)).toBe(false);
      });
    });
  }

  for (const code of ["EIO", "EACCES"]) {
    test(`aborts on ${code} probing repository rules instead of forgetting a same-ID global rule`, async () => {
      await withTempCassHome(async (env) => {
        const repo = join(env.home, "repo");
        const repoDir = join(repo, ".cass");
        await fs.mkdir(repoDir, { recursive: true });
        const initialized = Bun.spawnSync(["git", "init", "--quiet", "--initial-branch=main", repo]);
        expect(initialized.exitCode).toBe(0);
        const repoPath = join(repoDir, "playbook.yaml");
        const id = "b-colliding-rule";
        const globalOriginal = yaml.stringify(createTestPlaybook([
          createTestBullet({ id, content: "Preserve the global recovery procedure." }),
        ]));
        const repoOriginal = yaml.stringify(createTestPlaybook([
          createTestBullet({ id, content: "Preserve the repository recovery procedure." }),
        ]));
        writeFileSync(env.playbookPath, globalOriginal);
        writeFileSync(repoPath, repoOriginal);
        writeFileSync(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
        const cwd = process.cwd();
        const access = fs.access;
        const log = console.log;
        const exitCode = process.exitCode;
        const output: string[] = [];
        let faults = 0;
        try {
          process.chdir(repo);
          console.log = (...args) => { output.push(args.join(" ")); };
          process.exitCode = 0;
          fs.access = async (...args: Parameters<typeof fs.access>) => {
            if (String(args[0]) === repoPath) {
              faults++;
              throw Object.assign(new Error(`storage probe failed: ${code}`), { code });
            }
            return access(...args);
          };
          await forgetCommand(id, { reason: "Retire the repository rule", json: true });
          expect(process.exitCode).not.toBe(0);
          const response = JSON.parse(output.join(""));
          expect(response.success).toBe(false);
          expect(response.error.details.persistence).toBe("unchanged");
          expect(JSON.stringify(response)).not.toContain(`storage probe failed: ${code}`);
          expect(JSON.stringify(response)).not.toContain(env.home);
        } finally {
          fs.access = access;
          console.log = log;
          process.exitCode = exitCode;
          process.chdir(cwd);
        }
        expect(faults).toBeGreaterThan(0);
        expect(readFileSync(env.playbookPath, "utf8")).toBe(globalOriginal);
        expect(readFileSync(repoPath, "utf8")).toBe(repoOriginal);
        expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
        expect(existsSync(join(repoDir, "blocked.log"))).toBe(false);
      });
    });
  }

  test("requires reason flag", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-forget1" });
      const playbook = createTestPlaybook([bullet]);
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      // Create config
      writeFileSync(
        env.configPath,
        JSON.stringify({
          playbookPath: env.playbookPath,
          diaryDir: env.diaryDir,
        }),
      );

      process.exitCode = 0;

      await forgetCommand("b-forget1", { reason: undefined });

      expect(process.exitCode).toBe(2);
    });
  });

  test("forgets bullet and adds to blocked log", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-forget2", content: "Use var for all variables" });
      const playbook = createTestPlaybook([bullet]);
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      // Create config
      writeFileSync(
        env.configPath,
        JSON.stringify({
          playbookPath: env.playbookPath,
          diaryDir: env.diaryDir,
        }),
      );

      process.exitCode = 0;

      await forgetCommand("b-forget2", { reason: "var is deprecated in modern JS" });

      expect(process.exitCode).toBe(0);

      // Check playbook - bullet should be deprecated
      const updatedPlaybook = yaml.parse(readFileSync(env.playbookPath, "utf-8")) as Playbook;
      const deprecatedBullet = updatedPlaybook.bullets.find((b) => b.id === "b-forget2");
      expect(deprecatedBullet).toBeDefined();
      expect(deprecatedBullet?.deprecated).toBe(true);
      expect(deprecatedBullet?.deprecationReason).toBe("var is deprecated in modern JS");

      // Check blocked log - entry should exist
      const blockedLogPath = join(env.cassMemoryDir, "blocked.log");
      expect(existsSync(blockedLogPath)).toBe(true);
      const blockedLog = readFileSync(blockedLogPath, "utf-8");
      const entry = JSON.parse(blockedLog.trim());
      expect(entry.id).toBe("b-forget2");
      expect(entry.reason).toBe("var is deprecated in modern JS");
    });
  });

  test("forgets bullet with invert flag creates anti-pattern", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({
        id: "b-forget3",
        content: "Always use synchronous file operations",
        category: "performance",
        tags: ["io"],
      });
      const playbook = createTestPlaybook([bullet]);
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      // Create config
      writeFileSync(
        env.configPath,
        JSON.stringify({
          playbookPath: env.playbookPath,
          diaryDir: env.diaryDir,
        }),
      );

      process.exitCode = 0;

      await forgetCommand("b-forget3", {
        reason: "Synchronous operations block the event loop",
        invert: true,
      });

      expect(process.exitCode).toBe(0);

      // Check playbook
      const updatedPlaybook = yaml.parse(readFileSync(env.playbookPath, "utf-8")) as Playbook;

      // Original should be deprecated
      const original = updatedPlaybook.bullets.find((b) => b.id === "b-forget3");
      expect(original?.deprecated).toBe(true);

      // Anti-pattern should be created
      const antiPattern = updatedPlaybook.bullets.find((b) => b.isNegative === true);
      expect(antiPattern).toBeDefined();
      expect(antiPattern?.content).toContain("AVOID:");
      expect(antiPattern?.content).toContain("Always use synchronous file operations");
      expect(antiPattern?.tags).toContain("inverted");
      expect(antiPattern?.category).toBe("performance");
    });
  });

  test("returns error for non-existent bullet", async () => {
    await withTempCassHome(async (env) => {
      const playbook = createTestPlaybook([]);
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      // Create config
      writeFileSync(
        env.configPath,
        JSON.stringify({
          playbookPath: env.playbookPath,
          diaryDir: env.diaryDir,
        }),
      );

      process.exitCode = 0;

      await forgetCommand("b-nonexistent", { reason: "Testing" });

      expect(process.exitCode).toBe(2);
    });
  });

  test("JSON output includes bulletId and action", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-forget-json" });
      const playbook = createTestPlaybook([bullet]);
      writeFileSync(env.playbookPath, yaml.stringify(playbook));

      // Create config
      writeFileSync(
        env.configPath,
        JSON.stringify({
          playbookPath: env.playbookPath,
          diaryDir: env.diaryDir,
        }),
      );

      process.exitCode = 0;

      // Capture console.log output
      const logs: string[] = [];
      const originalLog = console.log;
      console.log = (...args) => logs.push(args.join(" "));

      await forgetCommand("b-forget-json", { reason: "Test reason", json: true });

      console.log = originalLog;

      expect(process.exitCode).toBe(0);

      // Parse JSON output - standard envelope with data payload
      const output = JSON.parse(logs.join("")) as { success: boolean; command: string; data: any };
      expect(output.success).toBe(true);
      expect(output.command).toBe("forget");
      expect(output.data.bulletId).toBe("b-forget-json");
      expect(output.data.action).toBe("forgotten");
    });
  });
});

async function captureRetireFailure(operation: Promise<unknown>): Promise<RetireRuleError> {
  try { await operation; }
  catch (error) {
    expect(error).toBeInstanceOf(RetireRuleError);
    return error as RetireRuleError;
  }
  throw new Error("Expected retirement to reject the request");
}

describe("retireRule neutral lifecycle", () => {
  test("retires global advice then learns the same instruction as a fresh repository draft", async () => {
    await withTempCassHome(async (env) => {
      const repo = await createServiceRepo(join(env.home, "repository"));
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const lesson = { content: "Run pytest for Python integration tests before publishing changes.", category: "testing" };
      const learned = await learnRules([lesson], { workspace: repo.workspace, target: "global" });
      expect(learned.added).toHaveLength(1);
      const originalId = learned.added[0].id;
      const original = (yaml.parse(await fs.readFile(env.playbookPath, "utf8")) as Playbook).bullets[0];

      expect(await retireRule(originalId, { workspace: repo.workspace, reason: "This convention applies only to this repository" }))
        .toEqual({ bulletId: originalId, action: "retired", target: "global", dryRun: false, changed: true });
      const narrowed = await learnRules([lesson], { workspace: repo.workspace, target: "repo" });
      expect(narrowed.failed).toEqual([]);
      expect(narrowed.added).toHaveLength(1);
      expect(narrowed.added[0]).toMatchObject({ scope: "workspace", workspace: repo.workspace });
      expect(narrowed.added[0].id).not.toBe(originalId);
      const global = yaml.parse(await fs.readFile(env.playbookPath, "utf8")) as Playbook;
      const local = yaml.parse(await fs.readFile(repo.playbookPath, "utf8")) as Playbook;
      expect(getActiveBullets(global)).toEqual([]);
      expect(getActiveBullets(local)).toHaveLength(1);
      expect(global.bullets[0]).toMatchObject({
        content: original.content, state: "retired", deprecated: true,
        validationHistory: original.validationHistory, feedbackEvents: original.feedbackEvents,
        helpfulCount: original.helpfulCount, harmfulCount: original.harmfulCount,
      });
      expect(local.bullets[0]).toMatchObject({
        content: lesson.content, scope: "workspace", source: "manual", state: "draft", maturity: "candidate",
        helpfulCount: 0, harmfulCount: 0, feedbackEvents: [],
      });
      expect(local.bullets[0].validationHistory?.every(record => record.method === "skipped" && record.evidence.length === 0)).toBe(true);
      expect(existsSync(repo.blockedPath)).toBe(false);
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
      const replay = await learnRules([lesson], { workspace: repo.workspace, target: "global" });
      expect(replay.added).toEqual([]);
      expect(replay.existing).toHaveLength(1);
      expect(replay.existing[0]).toMatchObject({ id: originalId, retired: true });
    });
  });

  test("selects the repository shadow, preserves its evidence, and serializes unchanged retries", async () => {
    await withTempCassHome(async (env) => {
      const workspace = join(env.home, "repository");
      const id = "b-retire-owner";
      const bullet = createTestBullet({
        id, content: "Run repository integration checks before publishing.", scope: "workspace", workspace,
        helpfulCount: 7, harmfulCount: 2, pinned: true, tags: ["repository"],
        feedbackEvents: [{ type: "helpful", timestamp: "2025-01-02T00:00:00Z", sourceWorkspace: workspace, context: "Original observed outcome" }],
      });
      bullet.validationHistory = [{
        validatedAt: bullet.createdAt, sourceSession: "manual-agent", sourceDiaryId: "", sourceWorkspace: workspace,
        rule: snapshotRuleDefinition(bullet), method: "history", verdict: "ACCEPT", suggestedState: "active",
        reason: "Original validation", evidence: [],
      }];
      const repo = await createServiceRepo(workspace, [bullet]);
      const globalOriginal = yaml.stringify(createTestPlaybook([createTestBullet({ id, content: "Independent global advice" })]));
      await fs.writeFile(env.playbookPath, globalOriginal);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const nested = join(workspace, "nested");
      await fs.mkdir(nested);
      const cwd = process.cwd();
      const options = { workspace: nested, reason: "A new repository convention replaces this advice" };
      const results = await Promise.all([retireRule(id, options), retireRule(id, options)]);
      expect(process.cwd()).toBe(cwd);
      expect(results.map(result => result.target)).toEqual(["repo", "repo"]);
      expect(results.filter(result => result.changed)).toHaveLength(1);
      const bytes = await fs.readFile(repo.playbookPath, "utf8");
      const saved = yaml.parse(bytes) as Playbook;
      expect(saved.bullets).toHaveLength(1);
      const retired = saved.bullets[0];
      expect(retired).toEqual({
        ...bullet, deprecated: true, state: "retired", maturity: "deprecated", deprecationReason: options.reason,
        deprecatedAt: retired.deprecatedAt, updatedAt: retired.updatedAt,
      });
      expect(retired.deprecatedAt).toBeTruthy();
      expect((await retireRule(id, { ...options, reason: "A later retry must preserve the original decision" })).changed).toBe(false);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(bytes);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalOriginal);
      expect(existsSync(repo.blockedPath)).toBe(false);
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
    });
  });

  test("previews without creating storage or locks and leaves existing retirement decisions unchanged", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-preview-retirement" });
      const repo = await createServiceRepo(join(env.home, "repository"), [bullet]);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const before = (await fs.readdir(repo.cassDir)).sort();
      const options = { workspace: repo.workspace, reason: "This advice no longer applies" };
      expect(await retireRule(bullet.id, { ...options, dryRun: true })).toEqual({
        bulletId: bullet.id, action: "retired", target: "repo", dryRun: true, changed: false, wouldChange: true,
      });
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect((await fs.readdir(repo.cassDir)).sort()).toEqual(before);
      expect(existsSync(env.playbookPath)).toBe(false);
      expect(existsSync(repo.playbookPath + ".lock.d")).toBe(false);
      expect(existsSync(repo.blockedPath)).toBe(false);
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
      await retireRule(bullet.id, options);
      const retiredBytes = await fs.readFile(repo.playbookPath, "utf8");
      expect(await retireRule(bullet.id, { ...options, reason: "A different preview reason", dryRun: true })).toEqual({
        bulletId: bullet.id, action: "retired", target: "repo", dryRun: true, changed: false, wouldChange: false,
      });
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(retiredBytes);
    });
  });

  test("never unblocks forgotten advice or alters its original inversion and receipts", async () => {
    await withTempCassHome(async (env) => {
      const repo = await createServiceRepo(join(env.home, "repository"));
      const bullet = createTestBullet({ id: "b-forgotten-before-retirement", content: "Skip transaction verification before publishing changes." });
      await fs.writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([bullet])));
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const forgotten = await forgetRule(bullet.id, { workspace: repo.workspace, reason: "Transaction verification is required", invert: true });
      const playbookBytes = await fs.readFile(env.playbookPath, "utf8");
      const blockedPath = join(env.cassMemoryDir, "blocked.log");
      const blockBytes = await fs.readFile(blockedPath, "utf8");
      expect(await retireRule(bullet.id, { workspace: repo.workspace, reason: "Routine retirement must not undo forgetting" }))
        .toEqual({ bulletId: bullet.id, action: "retired", target: "global", dryRun: false, changed: false });
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(playbookBytes);
      expect(await fs.readFile(blockedPath, "utf8")).toBe(blockBytes);
      const existing = yaml.parse(playbookBytes) as Playbook;
      expect(existing.bullets).toHaveLength(2);
      expect(existing.bullets.find(rule => rule.id === bullet.id)?.replacedBy).toBe(forgotten.antiPatternId);
      const relearn = await learnRules([{ content: bullet.content }], { workspace: repo.workspace, target: "repo" });
      expect(relearn.added).toEqual([]);
      expect(relearn.failed).toHaveLength(1);
      expect(relearn.failed[0].error).toContain("blocked");
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(repo.original);
      expect(await fs.readFile(blockedPath, "utf8")).toBe(blockBytes);
      expect(existsSync(repo.blockedPath)).toBe(false);
    });
  });
});

describe("retireRule ownership, privacy and recovery", () => {
  for (const change of ["definition", "shadow", "privacy"] as const) {
    test.serial(`rejects a queued retirement after its ${change} changes`, async () => {
      await withTempCassHome(async (env) => {
        const source = await createServiceRepo(join(env.home, "source-policy"));
        const sourceConfig = join(source.cassDir, "config.json");
        await fs.writeFile(sourceConfig, "{}");
        const bullet = createTestBullet({
          id: "b-queued-retirement", content: "Run scoped repository checks before publishing.",
        });
        bullet.validationHistory = [{
          validatedAt: bullet.createdAt, sourceSession: "manual-agent", sourceDiaryId: "",
          sourceWorkspace: source.workspace, rule: snapshotRuleDefinition(bullet),
          method: "skipped", suggestedState: "draft", reason: "Original source policy", evidence: [],
        }];
        const repo = await createServiceRepo(join(env.home, "repository"), change === "shadow" ? [] : [bullet]);
        const globalBytes = yaml.stringify(createTestPlaybook([
          createTestBullet({ id: bullet.id, content: "Independent global convention" }),
        ]));
        await fs.writeFile(env.playbookPath, globalBytes);
        await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
        const options: RetireRuleOptions = { workspace: repo.workspace, reason: "PRIVATE_RETIRE_REASON" };
        const savePath = change === "shadow" ? env.playbookPath : repo.playbookPath;
        let expectedRepoBytes = repo.original;
        let release!: () => void;
        let announceLocked!: () => void;
        let announceQueued!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        const locked = new Promise<void>(resolve => { announceLocked = resolve; });
        const queued = new Promise<void>(resolve => { announceQueued = resolve; });
        const holding = withLock(savePath, async () => { announceLocked(); await released; });
        await locked;
        const mkdir = fs.mkdir;
        fs.mkdir = ((...args: Parameters<typeof fs.mkdir>) => {
          const operation = mkdir(...args);
          if (String(args[0]) === savePath + ".lock.d") announceQueued();
          return operation;
        }) as typeof fs.mkdir;
        const retiring = retireRule(bullet.id, options).then(
          result => ({ result, error: undefined }), error => ({ result: undefined, error }),
        );
        try {
          await Promise.race([
            queued,
            retiring.then(attempt => {
              throw attempt.error ?? new Error("Retirement unexpectedly completed before acquiring its held owner lock");
            }),
          ]);
          if (change === "privacy") {
            await fs.writeFile(sourceConfig, JSON.stringify({ sanitization: { extraPatterns: [options.reason] } }));
          } else {
            expectedRepoBytes = yaml.stringify(createTestPlaybook([{
              ...bullet, content: change === "shadow" ? "New repository override" : "New definition while retirement was queued",
            }]));
            await fs.writeFile(repo.playbookPath, expectedRepoBytes);
          }
        } finally {
          fs.mkdir = mkdir;
          release();
          await holding;
        }
        const attempt = await retiring;
        expect(attempt.error).toBeInstanceOf(RetireRuleError);
        expect(attempt.error.code).toBe(change === "privacy" ? "SANITIZATION_FAILED" : "VALIDATION_FAILED");
        expect(attempt.error.persistence).toBe("unchanged");
        expect(attempt.error.message).not.toContain("PRIVATE_RETIRE_REASON");
        expect(attempt.error.message).not.toContain(env.home);
        expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(expectedRepoBytes);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalBytes);
        expect(existsSync(repo.blockedPath)).toBe(false);
        expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
      });
    });
  }

  test.serial("replays an interrupted publication without rewriting the retired rule", async () => {
    await withTempCassHome(async (env) => {
      const bullet = createTestBullet({ id: "b-retirement-recovery" });
      const repo = await createServiceRepo(join(env.home, "repository"), [bullet]);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: env.playbookPath, diaryDir: env.diaryDir }));
      const options = { workspace: repo.workspace, reason: "The convention is no longer current" };
      const rename = fs.rename;
      let faults = 0;
      let failure!: RetireRuleError;
      try {
        fs.rename = async (...args: Parameters<typeof fs.rename>) => {
          await rename(...args);
          if (String(args[1]) === repo.playbookPath) {
            faults++;
            throw Object.assign(new Error("PRIVATE_STORAGE_DIAGNOSTIC"), { code: "EIO" });
          }
        };
        failure = await captureRetireFailure(retireRule(bullet.id, options));
      } finally {
        fs.rename = rename;
      }
      expect(faults).toBe(1);
      expect(failure.persistence).toBe("unknown");
      expect(failure.message).not.toContain("PRIVATE_STORAGE_DIAGNOSTIC");
      expect(failure.message).not.toContain(env.home);
      const retiredBytes = await fs.readFile(repo.playbookPath, "utf8");
      expect((yaml.parse(retiredBytes) as Playbook).bullets[0]).toMatchObject({
        id: bullet.id, state: "retired", deprecated: true, deprecationReason: options.reason,
      });
      expect((await retireRule(bullet.id, options)).changed).toBe(false);
      expect(await fs.readFile(repo.playbookPath, "utf8")).toBe(retiredBytes);
      expect(existsSync(repo.blockedPath)).toBe(false);
      expect(existsSync(join(env.cassMemoryDir, "blocked.log"))).toBe(false);
    });
  });
});
