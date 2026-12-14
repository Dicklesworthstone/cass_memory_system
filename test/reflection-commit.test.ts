import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { assertInputLimits, PLAYBOOK_INPUT_LIMITS } from "../src/input-limits.js";
import { forgetCommand, forgetRule } from "../src/commands/forget.js";
import { recordFeedback } from "../src/commands/mark.js";
import { undoCommand } from "../src/commands/undo.js";
import { getActiveLocks, withLock } from "../src/lock.js";
import { archiveRetiredPlaybook, createEmptyPlaybook, loadPlaybook, loadPlaybookWithRecovery, recordReflectionRun, repairPlaybookEmbeddings, savePlaybook } from "../src/playbook.js";
import {
  assertPlaybookArchiveAllowed, discoverPendingOutcomeLogs, PendingOutcomeTargetError, pendingOutcomeRegistryPath, PENDING_OUTCOME_LIMITS,
  recoverReflectionCommit, REFLECTION_COMMIT_LIMITS, ReflectionCommit, reflectionCommitPendingPath,
} from "../src/reflection-commit.js";
import { getProcessedLogPath, ProcessedLog } from "../src/tracking.js";
import type { ProcessedEntry } from "../src/types.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { createBullet, createTestPlaybook } from "./helpers/factories.js";
import { type TestEnv, withTempCassHome } from "./helpers/temp.js";

interface Fixture {
  env: TestEnv;
  repoPath: string;
  logPath: string;
  entry: ProcessedEntry;
  prepare: () => Promise<ReflectionCommit>;
}

async function withFixture(check: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withTempCassHome(async env => {
    const repoPath = path.join(env.home, "project", ".cass", "playbook.yaml");
    await savePlaybook(createTestPlaybook([createBullet({
      id: "b-global111", content: "Check command exit status before accepting a result.",
    })]), env.playbookPath);
    await savePlaybook(createTestPlaybook([createBullet({
      id: "b-repo222", content: "Run project-specific migration checks before release.", scope: "workspace",
    })]), repoPath);
    const logPath = getProcessedLogPath();
    const sessionPath = path.join(env.home, "session.jsonl");
    const entry: ProcessedEntry = {
      sessionPath, processedAt: "2026-10-28T12:00:00.000Z", deltasGenerated: 2,
      recordCount: 4, lastRecordHash: "frozen-transcript-boundary",
      pendingOutcomes: [{
        id: "outcome-frozen-before-commit", sessionId: sessionPath, outcome: "success",
        rulesUsed: ["b-repo222"], recordedAt: "2026-10-28T12:00:00.000Z",
        globalPlaybookPath: env.playbookPath,
        workspace: path.dirname(path.dirname(repoPath)), path: path.join(path.dirname(repoPath), "outcomes.jsonl"),
        ruleTargets: [{ ruleId: "b-repo222", playbookPath: repoPath }],
      }],
    };
    const prepare = async () => {
      const transaction = await ReflectionCommit.create(env.playbookPath, logPath, [entry], { sessionsProcessed: 1 });
      const global = await transaction.loadPlaybook(env.playbookPath);
      global.bullets[0]!.content = "Inspect both structured errors and process exit status before accepting reflection success.";
      recordReflectionRun(global, 1);
      await transaction.savePlaybook(global, env.playbookPath, { updateLastReflection: true });
      const repo = await transaction.loadPlaybook(repoPath);
      repo.bullets[0]!.helpfulCount++;
      repo.bullets[0]!.feedbackEvents.push({
        type: "helpful", timestamp: entry.processedAt, sessionPath,
      });
      await transaction.savePlaybook(repo, repoPath, { updateLastReflection: true });
      return transaction;
    };
    await check({ env, repoPath, logPath, entry, prepare });
  }, "reflection-commit");
}

async function publishBeforeFirstWrite(fixture: Fixture, transaction: ReflectionCommit): Promise<void> {
  const rename = fs.rename;
  const interruption = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
    if (String(destination) === fixture.env.playbookPath) throw new Error("injected first live rename failure");
    return rename(source, destination);
  });
  try {
    await expect(transaction.commit()).rejects.toThrow("injected first live rename failure");
  } finally {
    interruption.mockRestore();
  }
  expect(await fs.stat(reflectionCommitPendingPath(fixture.env.playbookPath))).toBeDefined();
}

async function publishBeforeRepositoryWrite(fixture: Fixture): Promise<void> {
  const rename = fs.rename;
  const interrupted = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
    if (String(destination) === fixture.repoPath) throw new Error("injected repository replacement failure");
    await rename(source, destination);
  });
  try {
    await withLock(fixture.env.playbookPath, async () => {
      const transaction = await fixture.prepare();
      await expect(transaction.commit()).rejects.toThrow("repository replacement failure");
    });
  } finally {
    interrupted.mockRestore();
  }
}

async function pendingData(globalPath: string) {
  const pending = reflectionCommitPendingPath(globalPath);
  const manifest = JSON.parse(await fs.readFile(pending, "utf8"));
  const directory = path.join(path.dirname(pending), `${path.basename(pending, ".pending.json")}.${manifest.id}.stage`);
  return { pending, manifest, directory };
}

async function snapshotRecoveryFiles(env: TestEnv): Promise<Array<[string, string]>> {
  const snapshot: Array<[string, string]> = [];
  for (const relative of (await fs.readdir(env.cassMemoryDir, { recursive: true })).sort()) {
    const file = path.join(env.cassMemoryDir, relative);
    const stat = await fs.lstat(file);
    snapshot.push([relative, stat.isFile() ? await fs.readFile(file, "utf8") : "<directory>"]);
  }
  return snapshot;
}

async function writeOutcomeLedger(f: Fixture, entry = f.entry): Promise<void> {
  await fs.mkdir(path.dirname(f.logPath), { recursive: true });
  await fs.writeFile(f.logPath, JSON.stringify(entry) + "\n");
}

async function writeOutcomeRegistry(f: Fixture, logs: string[], owner = f.env.playbookPath): Promise<void> {
  const registry = pendingOutcomeRegistryPath(owner);
  await fs.mkdir(path.dirname(registry), { recursive: true });
  await fs.writeFile(registry, JSON.stringify({ version: 1, owner, bootstrapped: true, logs }));
}

describe("archive recovery guard", () => {
  test("allows first-time writes and archive checks before creating a journal", async () => {
    await withTempCassHome(async env => {
      const journal = path.dirname(reflectionCommitPendingPath(env.playbookPath));
      await expect(fs.stat(journal)).rejects.toMatchObject({ code: "ENOENT" });
      await savePlaybook(createEmptyPlaybook(), env.playbookPath);
      await assertPlaybookArchiveAllowed(env.playbookPath);
      await expect(fs.stat(journal)).rejects.toMatchObject({ code: "ENOENT" });

      // An existing journal path that cannot be scanned must still block writes.
      await fs.mkdir(path.dirname(journal), { recursive: true });
      await fs.writeFile(journal, "unexpected file");
      await expect(savePlaybook(createEmptyPlaybook(), env.playbookPath)).rejects.toThrow();
      await expect(assertPlaybookArchiveAllowed(env.playbookPath)).rejects.toThrow();
    });
  });

  test("a fresh playbook needs no recovery directories or writes to permit archival", async () => {
    await withFixture(async f => {
      const before = await snapshotRecoveryFiles(f.env);
      await assertPlaybookArchiveAllowed(f.env.playbookPath);
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
      expect(await Bun.file(pendingOutcomeRegistryPath(f.env.playbookPath)).exists()).toBe(false);
    });
  });

  test.each(["unapplied", "applied with a retained receipt"])("blocks a %s pending reflection without changing recovery state", async phase => {
    await withFixture(async f => {
      if (phase === "unapplied") {
        await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      } else {
        await publishBeforeRepositoryWrite(f);
        expect((await loadPlaybook(f.env.playbookPath)).metadata).toHaveProperty("reflectionCommit");
      }
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("pending reflection commit");
      // A foreign global commit targeting another playbook must protect that
      // destination as well as its own owner.
      await expect(assertPlaybookArchiveAllowed(f.repoPath)).rejects.toThrow("pending reflection commit");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("an acknowledged journal still requires cleanup before a read-only archive preview", async () => {
    await withFixture(async f => {
      const pending = reflectionCommitPendingPath(f.env.playbookPath);
      const unlink = fs.unlink;
      const interrupted = spyOn(fs, "unlink").mockImplementation(async file => {
        if (String(file) === pending) throw new Error("injected archive journal cleanup failure");
        return unlink(file);
      });
      try {
        await withLock(f.env.playbookPath, async () => {
          await expect((await f.prepare()).commit()).rejects.toThrow("archive journal cleanup failure");
        });
      } finally {
        interrupted.mockRestore();
      }
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("recovery or cleanup");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test.each(["registered", "unregistered after bootstrap"])("blocks %s pending outcomes without changing the registry or ledger", async registration => {
    await withFixture(async f => {
      await writeOutcomeLedger(f);
      await writeOutcomeRegistry(f, registration === "registered" ? [f.logPath] : []);
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("pending outcome feedback");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("ambiguous legacy pending outcomes fail closed even without a registry", async () => {
    await withFixture(async f => {
      const record = { ...f.entry.pendingOutcomes![0]! };
      delete record.globalPlaybookPath;
      await writeOutcomeLedger(f, { ...f.entry, pendingOutcomes: [record] });
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("ownership is ambiguous");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("commit-attributed legacy pending outcomes remain protected", async () => {
    await withFixture(async f => {
      const record = { ...f.entry.pendingOutcomes![0]! };
      delete record.globalPlaybookPath;
      await fs.mkdir(path.dirname(f.logPath), { recursive: true });
      await fs.writeFile(f.logPath, JSON.stringify({
        reflectionCommit: { owner: f.env.playbookPath, id: "legacy-owner-receipt" },
        entries: [{ ...f.entry, pendingOutcomes: [record] }],
      }) + "\n");
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("pending outcome feedback");
    });
  });

  test("a foreign owner cannot hide feedback targeting the selected playbook", async () => {
    await withFixture(async f => {
      const alias = path.join(f.env.home, "memory-alias");
      await fs.symlink(f.env.cassMemoryDir, alias, "dir");
      await writeOutcomeLedger(f, {
        ...f.entry, pendingOutcomes: [{ ...f.entry.pendingOutcomes![0]!,
          globalPlaybookPath: path.join(f.env.home, "foreign.yaml"),
          ruleTargets: [{ ruleId: "b-global111", playbookPath: path.join(alias, "playbook.yaml") }],
        }],
      });
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("pending outcome feedback");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("explicit foreign outcomes with unrelated targets do not block an archive", async () => {
    await withFixture(async f => {
      const foreign = path.join(f.env.home, "foreign.yaml");
      await writeOutcomeLedger(f, {
        ...f.entry, pendingOutcomes: [{ ...f.entry.pendingOutcomes![0]!, globalPlaybookPath: foreign }],
      });
      await writeOutcomeRegistry(f, [f.logPath], foreign);
      const before = await snapshotRecoveryFiles(f.env);
      await assertPlaybookArchiveAllowed(f.env.playbookPath);
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test.each(["selected", "foreign"])("a missing ledger registered by a %s owner is not an empty queue", async selected => {
    await withFixture(async f => {
      await writeOutcomeRegistry(f, [f.logPath], selected === "selected"
        ? f.env.playbookPath : path.join(f.env.home, "foreign.yaml"));
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("ENOENT");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("drained queues and historical receipts permit archival without registry cleanup", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => (await f.prepare()).commit());
      const log = new ProcessedLog(f.logPath);
      await log.acknowledgeOutcomes([{ sessionPath: f.entry.sessionPath,
        outcomeIds: [f.entry.pendingOutcomes![0]!.id!] }]);
      const before = await snapshotRecoveryFiles(f.env);
      await assertPlaybookArchiveAllowed(f.env.playbookPath);
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test.each([
    '{"sessionPath":"/sessions/torn.jsonl","pendingOutcomes":[',
    '{"unknownRecord":"possibly incomplete recovery state"}',
    'unrecognized legacy recovery line',
  ])("malformed ledger records fail closed for archive but retain ordinary recovery behavior: %s", async line => {
    await withFixture(async f => {
      await fs.mkdir(path.dirname(f.logPath), { recursive: true });
      await fs.writeFile(f.logPath, line + "\n");
      const ordinary = new ProcessedLog(f.logPath);
      await ordinary.load();
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("malformed recovery record");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("valid legacy TSV without pending work remains archivable", async () => {
    await withFixture(async f => {
      await fs.mkdir(path.dirname(f.logPath), { recursive: true });
      await fs.writeFile(f.logPath, `legacy-id\t${f.entry.sessionPath}\t${f.entry.processedAt}\t2\n`);
      await assertPlaybookArchiveAllowed(f.env.playbookPath);
    });
  });

  test("the ledger discovery entry bound cannot be bypassed by a bootstrapped registry", async () => {
    await withFixture(async f => {
      await writeOutcomeRegistry(f, []);
      const directory = path.dirname(f.logPath);
      for (let index = 0; index < PENDING_OUTCOME_LIMITS.maxDiscoveryEntries; index++) {
        await fs.writeFile(path.join(directory, `unrelated-${index}`), "");
      }
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("discovery entry limit");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("an outcome prepared before archival cannot acknowledge its removed rule afterward", async () => {
    await withFixture(async f => {
      const retired = await loadPlaybook(f.env.playbookPath);
      retired.bullets[0]!.state = "retired";
      retired.bullets[0]!.pinned = false;
      await savePlaybook(retired, f.env.playbookPath);
      const prepared: ProcessedEntry = { ...f.entry, pendingOutcomes: [{
        ...f.entry.pendingOutcomes![0]!, rulesUsed: ["b-global111"],
        ruleTargets: [{ ruleId: "b-global111", playbookPath: f.env.playbookPath }],
      }] };
      const archived = await archiveRetiredPlaybook(f.env.playbookPath);
      expect(archived.archivedBulletIds).toEqual(["b-global111"]);
      const before = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [prepared], { sessionsProcessed: 1 });
        const draft = await transaction.loadPlaybook(f.env.playbookPath);
        recordReflectionRun(draft, 1);
        await transaction.savePlaybook(draft, f.env.playbookPath);
        await expect(transaction.commit()).rejects.toThrow(PendingOutcomeTargetError);
        expect(await transaction.abort()).toBe(true);
      });
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(before);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
      expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(false);
      expect((await loadPlaybook(f.env.playbookPath)).metadata.totalSessionsProcessed).toBe(0);
      expect((await loadPlaybook(archived.archivePath!)).bullets[0]!.id).toBe("b-global111");
    });
  });

  test("foreign outcome-only commits lock their feedback target and protect it while a journal remains", async () => {
    await withFixture(async f => {
      const foreign = path.join(f.env.home, "foreign.yaml");
      await savePlaybook(createTestPlaybook([]), foreign);
      const entry: ProcessedEntry = { ...f.entry, pendingOutcomes: [{
        ...f.entry.pendingOutcomes![0]!, globalPlaybookPath: foreign, rulesUsed: ["b-global111"],
        ruleTargets: [{ ruleId: "b-global111", playbookPath: f.env.playbookPath }],
      }] };
      const pending = reflectionCommitPendingPath(foreign);
      const rename = fs.rename;
      let publicationLocks: string[] = [];
      const interrupted = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
        if (String(destination) === pending) publicationLocks = getActiveLocks();
        if (String(destination) === foreign) throw new Error("injected foreign publication failure");
        return rename(source, destination);
      });
      try {
        await withLock(foreign, async () => {
          const transaction = await ReflectionCommit.create(foreign, f.logPath, [entry], { sessionsProcessed: 1 });
          const draft = await transaction.loadPlaybook(foreign);
          recordReflectionRun(draft, 1);
          await transaction.savePlaybook(draft, foreign);
          await expect(transaction.commit()).rejects.toThrow("foreign publication failure");
        });
      } finally {
        interrupted.mockRestore();
      }
      expect(publicationLocks).toContain(`${f.env.playbookPath}.lock.d`);
      const manifest = JSON.parse(await fs.readFile(pending, "utf8"));
      expect(manifest.targets.map((target: { path: string }) => target.path)).toEqual([foreign]);
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("pending reflection commit");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("a changed feedback read dependency remains retryable before publication", async () => {
    await withFixture(async f => {
      const originalGlobal = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        const draft = await transaction.loadPlaybook(f.env.playbookPath);
        await transaction.savePlaybook(draft, f.env.playbookPath);
        await transaction.loadPlaybook(f.repoPath);
        await withLock(f.repoPath, async () => savePlaybook(createEmptyPlaybook(), f.repoPath));
        await expect(transaction.commit()).rejects.toThrow(PendingOutcomeTargetError);
        expect(await transaction.abort()).toBe(true);
      });
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(originalGlobal);
      expect((await loadPlaybook(f.repoPath)).bullets).toEqual([]);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
      expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(false);
    });
  });

  test("feedback read dependencies share the existing staged-target count bound", async () => {
    await withFixture(async f => {
      const entry: ProcessedEntry = { ...f.entry, pendingOutcomes: [{
        ...f.entry.pendingOutcomes![0]!, ruleTargets: Array.from({ length: REFLECTION_COMMIT_LIMITS.maxTargets }, (_, index) => ({
          ruleId: `b-target-${index}`, playbookPath: path.join(f.env.home, `target-${index}.yaml`),
        })),
      }] };
      const before = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [entry]);
        await transaction.savePlaybook(await transaction.loadPlaybook(f.env.playbookPath), f.env.playbookPath);
        await expect(transaction.commit()).rejects.toThrow("maximum target count");
        expect(await transaction.abort()).toBe(true);
      });
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(before);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
    });
  });

  test("queued feedback through a final-component symlink blocks archival of its read source", async () => {
    await withFixture(async f => {
      const alias = path.join(f.env.home, "queued-alias.yaml");
      await fs.symlink(f.env.playbookPath, alias);
      await writeOutcomeLedger(f, { ...f.entry, pendingOutcomes: [{
        ...f.entry.pendingOutcomes![0]!, globalPlaybookPath: path.join(f.env.home, "foreign.yaml"),
        rulesUsed: ["b-global111"], ruleTargets: [{ ruleId: "b-global111", playbookPath: alias }],
      }] });
      await writeOutcomeRegistry(f, []);
      const before = await snapshotRecoveryFiles(f.env);
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("pending outcome feedback");
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
      expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
    });
  });

  test("legacy outcome ownership inferred from a final-symlink owner still protects its read source", async () => {
    await withFixture(async f => {
      const alias = path.join(f.env.home, "legacy-owner.yaml");
      await fs.symlink(f.env.playbookPath, alias);
      const record = { ...f.entry.pendingOutcomes![0]! };
      delete record.globalPlaybookPath;
      delete record.ruleTargets;
      await fs.mkdir(path.dirname(f.logPath), { recursive: true });
      await fs.writeFile(f.logPath, JSON.stringify({
        reflectionCommit: { owner: alias, id: "legacy-alias-owner" },
        entries: [{ ...f.entry, pendingOutcomes: [record] }],
      }) + "\n");
      await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("pending outcome feedback");
    });
  });

  test.each(["read-only", "saved in the same commit"])("a final-symlink outcome target is safe only when materialized: %s", async disposition => {
    await withFixture(async f => {
      const original = await loadPlaybook(f.env.playbookPath);
      original.bullets[0]!.state = "retired";
      original.bullets[0]!.pinned = false;
      await savePlaybook(original, f.env.playbookPath);
      const alias = path.join(f.env.home, "outcome-alias.yaml");
      await fs.symlink(f.env.playbookPath, alias);
      const foreign = path.join(f.env.home, "foreign.yaml");
      await savePlaybook(createTestPlaybook([]), foreign);
      const entry: ProcessedEntry = { ...f.entry, pendingOutcomes: [{
        ...f.entry.pendingOutcomes![0]!, globalPlaybookPath: foreign, rulesUsed: ["b-global111"],
        ruleTargets: [{ ruleId: "b-global111", playbookPath: alias }],
      }] };
      const before = await fs.readFile(foreign, "utf8");
      await withLock(foreign, async () => {
        const transaction = await ReflectionCommit.create(foreign, f.logPath, [entry], { sessionsProcessed: 1 });
        const draft = await transaction.loadPlaybook(foreign);
        recordReflectionRun(draft, 1);
        await transaction.savePlaybook(draft, foreign);
        if (disposition === "saved in the same commit") {
          await transaction.savePlaybook(await transaction.loadPlaybook(alias), alias);
          await transaction.commit();
        } else {
          await expect(transaction.commit()).rejects.toThrow("unresolved final-component symlink");
          expect(await transaction.abort()).toBe(true);
        }
      });
      if (disposition === "saved in the same commit") {
        expect((await fs.lstat(alias)).isSymbolicLink()).toBe(false);
        expect((await archiveRetiredPlaybook(f.env.playbookPath)).archivedBulletIds).toEqual(["b-global111"]);
        expect((await loadPlaybook(alias)).bullets[0]!.id).toBe("b-global111");
        const ledger = new ProcessedLog(f.logPath);
        await ledger.load();
        expect(ledger.getPendingOutcomeEntries(foreign)[0]!.pendingOutcomes).toEqual(entry.pendingOutcomes);
      } else {
        expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true);
        expect(await fs.readFile(foreign, "utf8")).toBe(before);
        expect(await Bun.file(f.logPath).exists()).toBe(false);
        expect(await Bun.file(reflectionCommitPendingPath(foreign)).exists()).toBe(false);
      }
    });
  });

  test("unexpected target-resolution IO failures cannot be interpreted as an unrelated queue", async () => {
    await withFixture(async f => {
      const foreign = path.join(f.env.home, "foreign.yaml");
      await writeOutcomeLedger(f, { ...f.entry, pendingOutcomes: [{
        ...f.entry.pendingOutcomes![0]!, globalPlaybookPath: foreign,
      }] });
      const realpath = fs.realpath;
      const failure = spyOn(fs, "realpath").mockImplementation((async (...args: Parameters<typeof fs.realpath>) => {
        if (String(args[0]) === foreign) throw Object.assign(new Error("injected archive lookup failure"), { code: "EACCES" });
        return realpath(...args);
      }) as typeof fs.realpath);
      try {
        await expect(assertPlaybookArchiveAllowed(f.env.playbookPath)).rejects.toThrow("archive lookup failure");
      } finally {
        failure.mockRestore();
      }
    });
  });
});

describe("prepared reflection commits", () => {
  test("a remote session keeps its source identity and frozen destination through fresh-process recovery", async () => {
    await withFixture(async f => {
      const reference = formatRemoteSessionReference("agent@peer-a", "/sessions/shared project.jsonl");
      const sourceWorkspace = formatRemoteSessionReference("agent@peer-a", "/srv/project");
      const destinationWorkspace = path.dirname(path.dirname(f.repoPath));
      const remoteLogPath = path.join(path.dirname(f.logPath), "remote.processed.log");
      const binding = {
        sourceWorkspace, destinationWorkspace,
        globalPlaybookPath: f.env.playbookPath, repoPlaybookPath: f.repoPath,
        projectRoot: destinationWorkspace, projectRuleRouting: "repo" as const,
      };
      const entry: ProcessedEntry = {
        ...f.entry,
        sessionPath: ` ${reference.replace("cass-remote://", "CASS-REMOTE://").replaceAll("%2F", "%2f")} `,
        sourceWorkspace,
        remoteReflection: binding,
        pendingOutcomes: f.entry.pendingOutcomes!.map(outcome => ({ ...outcome, sessionId: reference })),
      };
      let id = "";
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, remoteLogPath, [entry], { sessionsProcessed: 1 });
        id = transaction.id;
        const global = await transaction.loadPlaybook(f.env.playbookPath);
        recordReflectionRun(global, 1);
        await transaction.savePlaybook(global, f.env.playbookPath);
        const repo = await transaction.loadPlaybook(f.repoPath);
        repo.bullets[0]!.helpfulCount++;
        repo.bullets[0]!.feedbackEvents.push({ type: "helpful", timestamp: entry.processedAt, sessionPath: reference });
        await transaction.savePlaybook(repo, f.repoPath);
        await publishBeforeFirstWrite(f, transaction);
        expect(await transaction.abort()).toBe(false);
      });
      const { manifest } = await pendingData(f.env.playbookPath);
      expect(manifest.entries[0].sessionPath).toBe(reference);
      expect(manifest.entries[0].remoteReflection).toEqual(binding);
      expect(manifest.logPath).toBe(remoteLogPath);

      // A restart in an unrelated checkout must replay the already-approved
      // images, without resolving source addresses against that checkout.
      const retryCwd = path.join(f.env.home, "retry-checkout");
      await fs.mkdir(retryCwd);
      const modulePath = path.resolve(import.meta.dir, "../src/reflection-commit.ts");
      const child = Bun.spawn([process.execPath, "-e", `
import { recoverReflectionCommit } from ${JSON.stringify(modulePath)};
console.log(JSON.stringify(await recoverReflectionCommit(process.argv[1])));
`, f.env.playbookPath], {
        cwd: retryCwd, env: { ...process.env, HOME: f.env.home }, stdout: "pipe", stderr: "pipe",
      });
      const [status, output, errors] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(errors).toBe("");
      expect(status).toBe(0);
      expect(JSON.parse(output)).toEqual({ id, logPath: remoteLogPath, sessionsProcessed: 1 });
      const ledger = new ProcessedLog(remoteLogPath);
      await ledger.load();
      expect([...ledger.getSessionPaths()]).toEqual([reference]);
      expect(ledger.get(reference)).toMatchObject({
        recordCount: entry.recordCount, sourceWorkspace, remoteReflection: binding,
        pendingOutcomes: entry.pendingOutcomes,
      });
      expect((await loadPlaybook(f.env.playbookPath)).metadata.totalSessionsProcessed).toBe(1);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.feedbackEvents).toEqual([
        { type: "helpful", timestamp: entry.processedAt, sessionPath: reference },
      ]);
      expect(await discoverPendingOutcomeLogs(f.env.playbookPath)).toEqual({ logPaths: [remoteLogPath], errors: [] });
      await expect(assertPlaybookArchiveAllowed(f.repoPath)).rejects.toThrow("pending outcome feedback");
      expect(await recoverReflectionCommit(f.env.playbookPath)).toBeNull();
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
    });
  });

  test("unregistered remote outcome queues remain discoverable and block archival", async () => {
    await withFixture(async f => {
      const reference = formatRemoteSessionReference("peer-a", "/sessions/source.jsonl");
      const remoteLogPath = path.join(path.dirname(f.logPath), "remote.processed.log");
      const sourceWorkspace = formatRemoteSessionReference("peer-a", "/srv/project");
      const destinationWorkspace = path.dirname(path.dirname(f.repoPath));
      await new ProcessedLog(remoteLogPath).append({
        ...f.entry, sessionPath: reference, sourceWorkspace,
        remoteReflection: {
          sourceWorkspace, destinationWorkspace, globalPlaybookPath: f.env.playbookPath,
          repoPlaybookPath: f.repoPath, projectRoot: destinationWorkspace, projectRuleRouting: "repo",
        },
        pendingOutcomes: f.entry.pendingOutcomes!.map(outcome => ({ ...outcome, sessionId: reference })),
      });
      expect(await Bun.file(pendingOutcomeRegistryPath(f.env.playbookPath)).exists()).toBe(false);
      await expect(assertPlaybookArchiveAllowed(f.repoPath)).rejects.toThrow("pending outcome feedback");
      const before = await fs.readFile(remoteLogPath, "utf8");
      expect(await discoverPendingOutcomeLogs(f.env.playbookPath, { dryRun: true })).toEqual({
        logPaths: [remoteLogPath], errors: [],
      });
      expect(await Bun.file(pendingOutcomeRegistryPath(f.env.playbookPath)).exists()).toBe(false);
      expect(await fs.readFile(remoteLogPath, "utf8")).toBe(before);
      expect(await discoverPendingOutcomeLogs(f.env.playbookPath)).toEqual({ logPaths: [remoteLogPath], errors: [] });
    });
  });

  test("malformed remote session references cannot be published as local commit records", async () => {
    await withFixture(async f => {
      const before = await snapshotRecoveryFiles(f.env);
      await withLock(f.env.playbookPath, async () => {
        for (const reference of ["cass-remote://peer/%ZZ", "cass-remote://peer/no/path", "cass-remote://-peer/%2Fsource"]) {
          await expect(ReflectionCommit.create(f.env.playbookPath, f.logPath, [{
            ...f.entry, sessionPath: reference,
          }])).rejects.toThrow("Invalid remote session");
        }
      });
      expect(await snapshotRecoveryFiles(f.env)).toEqual(before);
    });
  });

  test("stages and recovers a trusted playbook beyond the ordinary node ceiling without changing history", async () => {
    await withFixture(async f => {
      await fs.writeFile(f.env.configPath, JSON.stringify({ playbookLimits: { maxNodes: 500_000 } }));
      const feedback = Array.from({ length: 3 }, (_, index) => ({
        type: "helpful" as const, timestamp: "2026-10-27T12:00:00.000Z",
        sessionPath: `/sessions/prior-${index}.jsonl`, context: `Preserved evidence ${index}`,
      }));
      const legacy = createTestPlaybook(Array.from({ length: 32 }, (_, index) => createBullet({
        id: `b-legacy-${index}`, content: `Preserve the learned instruction for subsystem ${index}.`,
        helpfulCount: 3, feedbackEvents: feedback.map(event => ({ ...event })),
      })));
      const historicalValues = Array.from({ length: 20 }, () => Array.from({ length: 10_000 }, () => 0));
      Object.assign(legacy.metadata, { producerVersion: "0.5.0", extension: { preserved: true }, historicalValues });
      Object.assign(legacy.bullets[1]!, { reviewedBy: "original producer", priorVersions: ["kept verbatim"] });
      expect(() => assertInputLimits(legacy, PLAYBOOK_INPUT_LIMITS, "legacy fixture")).toThrow("expanded value count");
      // Simulate the old producer directly. The transaction itself must perform
      // all bounded reads, writes, and recovery of this over-default document.
      await fs.writeFile(f.env.playbookPath, yaml.stringify(legacy, { aliasDuplicateObjects: false }));

      // Interrupt after the trusted global replacement but before the repo
      // replacement. Recovery must read and flush the large already-applied
      // target using its original provenance, and must not replay feedback.
      await publishBeforeRepositoryWrite(f);
      const recovery = await recoverReflectionCommit(f.env.playbookPath);
      expect(recovery?.sessionsProcessed).toBe(1);
      const saved = await loadPlaybook(f.env.playbookPath);
      expect(saved.bullets).toHaveLength(32);
      expect(saved.bullets.slice(1)).toEqual(legacy.bullets.slice(1));
      expect(saved.bullets[0]!.feedbackEvents).toEqual(legacy.bullets[0]!.feedbackEvents);
      expect(saved.metadata).toMatchObject({
        producerVersion: "0.5.0", extension: { preserved: true }, totalReflections: 1, totalSessionsProcessed: 1,
      });
      expect((saved.metadata as any).historicalValues).toEqual(historicalValues);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.feedbackEvents).toHaveLength(1);
      expect(await recoverReflectionCommit(f.env.playbookPath)).toBeNull();
    });
  }, 30_000);

  test("trusted byte overrides follow a payload through interrupted publication and recovery", async () => {
    await withFixture(async f => {
      await fs.writeFile(f.env.configPath, JSON.stringify({ playbookLimits: { maxBytes: 32 * 1024 * 1024 } }));
      const original = await loadPlaybook(f.env.playbookPath);
      original.description = "x".repeat(PLAYBOOK_INPUT_LIMITS.maxBytes + 1);
      await savePlaybook(original, f.env.playbookPath);
      let transaction!: ReflectionCommit;
      await withLock(f.env.playbookPath, async () => {
        transaction = await f.prepare();
        await publishBeforeFirstWrite(f, transaction);
        expect(await transaction.abort()).toBe(false);
      });
      expect((await recoverReflectionCommit(f.env.playbookPath))?.id).toBe(transaction.id);
      const saved = await loadPlaybook(f.env.playbookPath);
      expect(saved.description).toBe(original.description);
      expect(saved.metadata.totalReflections).toBe(1);
      expect(saved.metadata.totalSessionsProcessed).toBe(1);
      expect(await recoverReflectionCommit(f.env.playbookPath)).toBeNull();
    });
  }, 30_000);

  test("global overrides never enlarge repository payload ceilings, including checksum-valid recovery files", async () => {
    await withFixture(async f => {
      await fs.writeFile(f.env.configPath, JSON.stringify({ playbookLimits: { maxNodes: 500_000 } }));
      // Bounded arrays whose combined expanded size exceeds the repository
      // ceiling; extension state is subject to the same ceiling as rules.
      const malicious = createTestPlaybook([]);
      Object.assign(malicious.metadata, {
        repositoryData: Array.from({ length: 21 }, () => Array.from({ length: 10_000 }, () => 0)),
      });
      const encoded = yaml.stringify(malicious, { aliasDuplicateObjects: false });
      expect(() => assertInputLimits(malicious, PLAYBOOK_INPUT_LIMITS, "repository fixture")).toThrow("expanded value count");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        await expect(transaction.savePlaybook(malicious, f.repoPath)).rejects.toThrow("expanded value count");
        expect(await transaction.abort()).toBe(true);
      });

      await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      const { pending, manifest, directory } = await pendingData(f.env.playbookPath);
      const repoTarget = manifest.targets.find((target: { path: string }) => target.path === f.repoPath);
      await fs.writeFile(path.join(directory, repoTarget.file), encoded);
      repoTarget.afterSha256 = crypto.createHash("sha256").update(encoded).digest("hex");
      await fs.writeFile(pending, JSON.stringify(manifest));
      const globalBefore = await fs.readFile(f.env.playbookPath, "utf8");
      const repoBefore = await fs.readFile(f.repoPath, "utf8");
      await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow("expanded value count");
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(globalBefore);
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(repoBefore);
      expect(await Bun.file(pending).exists()).toBe(true);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
    });
  }, 30_000);

  test("stages accumulated changes and preserves extension state while stripping derived embeddings", async () => {
    await withFixture(async f => {
      const original = await loadPlaybook(f.env.playbookPath);
      Object.assign(original.metadata, { producerVersion: "legacy-producer" });
      Object.assign(original.bullets[0]!, { derivedFrom: ["b-prior"], producerEvidence: { retained: true }, embedding: [0.1, 0.2] });
      await savePlaybook(original, f.env.playbookPath);
      const globalBefore = await fs.readFile(f.env.playbookPath, "utf8");
      const repoBefore = await fs.readFile(f.repoPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await f.prepare();
        if (process.platform !== "win32") {
          const journalRoot = path.dirname(reflectionCommitPendingPath(f.env.playbookPath));
          expect((await fs.stat(journalRoot)).mode & 0o077).toBe(0);
        }
        const staged = await transaction.loadPlaybook(f.env.playbookPath);
        staged.bullets[0]!.tags.push("reviewed");
        staged.bullets[0]!.embedding = [0.3, 0.4];
        await transaction.savePlaybook(staged, f.env.playbookPath);
        expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(globalBefore);
        expect(await fs.readFile(f.repoPath, "utf8")).toBe(repoBefore);
        expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(false);
        const committed = await transaction.commit();
        expect(committed.sessionsProcessed).toBe(1);
        const saved = await loadPlaybook(f.env.playbookPath);
        expect(saved.metadata).toMatchObject({
          totalReflections: 1, totalSessionsProcessed: 1, producerVersion: "legacy-producer",
          reflectionCommit: { owner: f.env.playbookPath, id: transaction.id },
        });
        expect(saved.bullets[0]).toMatchObject({
          id: "b-global111", derivedFrom: ["b-prior"], producerEvidence: { retained: true }, tags: ["reviewed"],
        });
        expect(saved.bullets[0]!.embedding).toBeUndefined();
        const ledger = new ProcessedLog(f.logPath);
        await ledger.load();
        expect(ledger.hasCommittedBatch(f.env.playbookPath, transaction.id)).toBe(true);
        expect(ledger.get(f.entry.sessionPath)?.pendingOutcomes).toEqual(f.entry.pendingOutcomes);
      });
      expect(await recoverReflectionCommit(f.env.playbookPath)).toBeNull();
      const registryPath = pendingOutcomeRegistryPath(f.env.playbookPath);
      expect(await fs.readdir(path.dirname(registryPath))).toEqual([path.basename(registryPath)]);
      expect(JSON.parse(await fs.readFile(registryPath, "utf8"))).toMatchObject({
        owner: f.env.playbookPath, logs: [f.logPath],
      });
    });
  });

  test.skipIf(process.platform === "win32")("directory aliases share recovery identity while final symlinks remain separate addresses", async () => {
    await withFixture(async f => {
      const aliasDirectory = path.join(f.env.home, "state-alias");
      await fs.symlink(f.env.cassMemoryDir, aliasDirectory, "dir");
      const aliasPath = path.join(aliasDirectory, "playbook.yaml");
      const aliasLog = path.join(aliasDirectory, "reflections", "global.processed.log");
      const aliasSession = path.join(aliasDirectory, "session.jsonl");
      expect(reflectionCommitPendingPath(aliasPath)).toBe(reflectionCommitPendingPath(f.env.playbookPath));
      let id = "";
      await withLock(aliasPath, async () => {
        const transaction = await ReflectionCommit.create(aliasPath, aliasLog,
          [{ ...f.entry, sessionPath: aliasSession, pendingOutcomes: [] }], { sessionsProcessed: 1 });
        id = transaction.id;
        const global = await transaction.loadPlaybook(aliasPath);
        recordReflectionRun(global, 1);
        await transaction.savePlaybook(global, aliasPath);
        await publishBeforeFirstWrite(f, transaction);
      });
      await recoverReflectionCommit(f.env.playbookPath);
      const log = new ProcessedLog(f.logPath);
      await log.load();
      expect(log.hasCommittedBatch(aliasPath, id)).toBe(true);
      expect(log.hasCommittedBatch(f.env.playbookPath, id)).toBe(true);
      // Session keys retain their existing lexical normalization semantics.
      expect(log.get(aliasSession)?.recordCount).toBe(4);
      expect(log.get(path.join(f.env.cassMemoryDir, "session.jsonl"))).toBeUndefined();
      expect((await loadPlaybook(f.env.playbookPath)).metadata.totalReflections).toBe(1);

      const finalLink = path.join(f.env.cassMemoryDir, "alternate.yaml");
      await fs.symlink(f.env.playbookPath, finalLink);
      expect(reflectionCommitPendingPath(finalLink)).not.toBe(reflectionCommitPendingPath(f.env.playbookPath));
      const original = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(finalLink, async () => {
        const transaction = await ReflectionCommit.create(finalLink, f.logPath, []);
        const playbook = await transaction.loadPlaybook(finalLink);
        playbook.bullets[0]!.content = "This instruction belongs only to the replaced logical file address.";
        await transaction.savePlaybook(playbook, finalLink);
        await transaction.commit();
      });
      expect((await fs.lstat(finalLink)).isSymbolicLink()).toBe(false);
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(original);
      expect((await loadPlaybook(finalLink)).bullets[0]!.content).toContain("logical file address");
    });
  });

  test.skipIf(process.platform === "win32")("a repository directory alias cannot inherit the global playbook's configured parsing budget", async () => {
    await withFixture(async f => {
      await fs.writeFile(f.env.configPath, JSON.stringify({ playbookLimits: { maxNodes: 500_000 } }));
      const repository = path.join(f.env.home, "untrusted-checkout");
      await fs.mkdir(repository);
      execFileSync("git", ["init", "--quiet", repository]);
      await fs.symlink(f.env.cassMemoryDir, path.join(repository, ".cass"), "dir");
      const alias = path.join(repository, ".cass", "playbook.yaml");
      const before = await fs.readFile(f.env.playbookPath, "utf8");
      await expect(ReflectionCommit.create(alias, f.logPath, [f.entry])).rejects.toThrow("path alias cannot change input limits");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        // The trusted path being captured first must not grant its later alias
        // authority through an already-existing target record.
        await transaction.loadPlaybook(f.env.playbookPath);
        await expect(transaction.loadPlaybook(alias)).rejects.toThrow("path alias cannot change input limits");
        await expect(transaction.savePlaybook(createEmptyPlaybook(), alias)).rejects.toThrow("path alias cannot change input limits");
        expect(await transaction.abort()).toBe(true);
      });
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(before);

      await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      const pending = reflectionCommitPendingPath(f.env.playbookPath);
      const journal = await fs.readFile(pending, "utf8");
      await expect(recoverReflectionCommit(alias)).rejects.toThrow("path alias cannot change input limits");
      expect(await fs.readFile(pending, "utf8")).toBe(journal);
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(before);
      expect((await recoverReflectionCommit(f.env.playbookPath))?.sessionsProcessed).toBe(1);
    });
  });

  test("cleans only recognized abandoned drafts for this owner before preparing another", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => {
        const abandoned = await f.prepare(); // Simulate a process exiting before publication.
        const pending = reflectionCommitPendingPath(f.env.playbookPath);
        const parent = path.dirname(pending);
        const key = path.basename(pending, ".pending.json");
        const draft = path.join(parent, `${key}.${abandoned.id}.stage`);
        await fs.writeFile(path.join(draft, "target-0.yaml.tmp.0123456789abcdef"), "incomplete private write");
        const foreignKey = crypto.createHash("sha256").update(f.repoPath).digest("hex");
        const foreign = path.join(parent, `${foreignKey}.${crypto.randomUUID()}.stage`);
        const unknown = path.join(parent, `${key}.${crypto.randomUUID()}.stage`);
        await fs.mkdir(foreign);
        await fs.mkdir(unknown);
        await fs.writeFile(path.join(foreign, "target-0.yaml"), "another owner's staged work");
        await fs.writeFile(path.join(unknown, "notes.txt"), "preserve unknown user files");
        await fs.writeFile(path.join(unknown, "target-0.yaml"), "preserve this directory as a whole");
        const link = path.join(parent, `${key}.${crypto.randomUUID()}.stage`);
        if (process.platform !== "win32") await fs.symlink(f.env.home, link, "dir");
        const replacement = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        await expect(fs.stat(draft)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(path.join(foreign, "target-0.yaml"), "utf8")).toBe("another owner's staged work");
        expect(await fs.readFile(path.join(unknown, "notes.txt"), "utf8")).toBe("preserve unknown user files");
        expect(await fs.readFile(path.join(unknown, "target-0.yaml"), "utf8")).toBe("preserve this directory as a whole");
        if (process.platform !== "win32") expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
        expect(await Bun.file(pending).exists()).toBe(false);
        expect((await loadPlaybook(f.env.playbookPath)).metadata.totalReflections).toBe(0);
        await replacement.abort();
      });
    });
  });

  test("bounded orphan inspection fails before removing any draft when the scan is too large", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => {
        const abandoned = await f.prepare();
        const pending = reflectionCommitPendingPath(f.env.playbookPath);
        const parent = path.dirname(pending);
        const draft = path.join(parent, `${path.basename(pending, ".pending.json")}.${abandoned.id}.stage`);
        const staged = await fs.readFile(path.join(draft, "target-0.yaml"), "utf8");
        for (let index = 0; index < REFLECTION_COMMIT_LIMITS.maxCleanupEntries; index++) {
          await fs.writeFile(path.join(parent, `unrelated-${index}`), "");
        }
        await expect(ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry])).rejects.toThrow("cleanup scan exceeds");
        expect(await fs.readFile(path.join(draft, "target-0.yaml"), "utf8")).toBe(staged);
        expect(await Bun.file(pending).exists()).toBe(false);
        expect(await Bun.file(f.logPath).exists()).toBe(false);
      });
    });
  });

  test("a changed write target aborts before journal publication and preserves every live file", async () => {
    await withFixture(async f => {
      const globalBefore = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await f.prepare();
        await withLock(f.repoPath, async () => {
          const edited = await loadPlaybook(f.repoPath);
          edited.bullets[0]!.content = "An ordinary writer's newer instruction must survive.";
          await savePlaybook(edited, f.repoPath);
        });
        const repoEdited = await fs.readFile(f.repoPath, "utf8");
        await expect(transaction.commit()).rejects.toThrow("changed since preparation");
        expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(globalBefore);
        expect(await fs.readFile(f.repoPath, "utf8")).toBe(repoEdited);
        expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(false);
        await transaction.abort();
      });
      expect(await fs.readdir(path.dirname(reflectionCommitPendingPath(f.env.playbookPath)))).toEqual([]);
    });
  });

  test("an unsaved read dependency cannot change between curation and publication", async () => {
    await withFixture(async f => {
      const globalBefore = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        await transaction.loadPlaybook(f.repoPath); // Deduplication inspected this file without modifying it.
        const global = await transaction.loadPlaybook(f.env.playbookPath);
        recordReflectionRun(global, 1);
        await transaction.savePlaybook(global, f.env.playbookPath);
        await withLock(f.repoPath, async () => {
          const edited = await loadPlaybook(f.repoPath);
          edited.bullets[0]!.content = "The repository rule changed after the curation decision.";
          await savePlaybook(edited, f.repoPath);
        });
        const repoEdited = await fs.readFile(f.repoPath, "utf8");
        await expect(transaction.commit()).rejects.toThrow("read dependency changed");
        expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(globalBefore);
        expect(await fs.readFile(f.repoPath, "utf8")).toBe(repoEdited);
        expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(false);
        await transaction.abort();
      });
    });
  });

  test("a published journal survives abort and completes in a fresh process", async () => {
    await withFixture(async f => {
      let id = "";
      await withLock(f.env.playbookPath, async () => {
        const transaction = await f.prepare();
        id = transaction.id;
        await publishBeforeFirstWrite(f, transaction);
        await transaction.abort();
        expect(await fs.stat(reflectionCommitPendingPath(f.env.playbookPath))).toBeDefined();
        await expect(ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry])).rejects.toThrow("pending reflection commit");
      });
      const modulePath = path.resolve(import.meta.dir, "../src/reflection-commit.ts");
      const child = Bun.spawn([process.execPath, "-e", `
import { recoverReflectionCommit } from ${JSON.stringify(modulePath)};
console.log(JSON.stringify(await recoverReflectionCommit(process.argv[1])));
`, f.env.playbookPath], {
        cwd: f.env.home, env: { ...process.env, HOME: f.env.home }, stdout: "pipe", stderr: "pipe",
      });
      const [status, output, errors] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(errors).toBe("");
      expect(status).toBe(0);
      expect(JSON.parse(output)).toEqual({ id, logPath: f.logPath, sessionsProcessed: 1 });
      const saved = await loadPlaybook(f.env.playbookPath);
      expect(saved.metadata.totalReflections).toBe(1);
      expect(saved.metadata.totalSessionsProcessed).toBe(1);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
      const log = new ProcessedLog(f.logPath);
      await log.load();
      expect(log.get(f.entry.sessionPath)).toMatchObject({ recordCount: 4, lastRecordHash: f.entry.lastRecordHash });
      expect(log.get(f.entry.sessionPath)?.pendingOutcomes).toEqual(f.entry.pendingOutcomes);
      expect(await recoverReflectionCommit(f.env.playbookPath)).toBeNull();
    });
  });

  test("pending dry-run recovery is read-only and tells the caller how to resume", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      const { pending, directory } = await pendingData(f.env.playbookPath);
      const before = await fs.readFile(pending, "utf8");
      const files = await fs.readdir(directory);
      const global = await fs.readFile(f.env.playbookPath, "utf8");
      const repo = await fs.readFile(f.repoPath, "utf8");
      await expect(recoverReflectionCommit(f.env.playbookPath, { dryRun: true })).rejects.toThrow("without --dry-run");
      expect(await fs.readFile(pending, "utf8")).toBe(before);
      expect(await fs.readdir(directory)).toEqual(files);
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(global);
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(repo);
    });
  });

  test("corrupted staged data is rejected before any live replacement", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      const { manifest, directory } = await pendingData(f.env.playbookPath);
      const target = manifest.targets.find((entry: { path: string }) => entry.path === f.repoPath);
      await fs.appendFile(path.join(directory, target.file), "\n# interrupted or tampered stage\n");
      const global = await fs.readFile(f.env.playbookPath, "utf8");
      const repo = await fs.readFile(f.repoPath, "utf8");
      await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow("checksum mismatch");
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(global);
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(repo);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
    });
  });

  test("a visible journal must become durable before recovery replaces any playbook", async () => {
    await withFixture(async f => {
      const pending = reflectionCommitPendingPath(f.env.playbookPath);
      const global = await fs.readFile(f.env.playbookPath, "utf8");
      const repo = await fs.readFile(f.repoPath, "utf8");
      const rename = fs.rename;
      const interrupted = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
        await rename(source, destination);
        if (String(destination) === pending) throw new Error("injected failure after journal rename");
      });
      try {
        await withLock(f.env.playbookPath, async () => {
          const transaction = await f.prepare();
          await expect(transaction.commit()).rejects.toThrow("failure after journal rename");
          await transaction.abort();
        });
      } finally {
        interrupted.mockRestore();
      }
      const open = fs.open;
      const unflushed = spyOn(fs, "open").mockImplementation(async (file, ...options) => {
        const handle = await open(file, ...options);
        if (String(file) === pending) {
          handle.sync = async () => { throw new Error("injected journal flush failure"); };
        }
        return handle;
      });
      try {
        await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow("journal flush failure");
      } finally {
        unflushed.mockRestore();
      }
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(global);
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(repo);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
      expect(await Bun.file(pending).exists()).toBe(true);
      await recoverReflectionCommit(f.env.playbookPath);
      expect((await loadPlaybook(f.env.playbookPath)).metadata.totalReflections).toBe(1);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
    });
  });

  test("a visible receipt is flushed before acknowledgement after an interrupted replacement", async () => {
    await withFixture(async f => {
      const rename = fs.rename;
      const interrupted = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
        await rename(source, destination);
        if (String(destination) === f.env.playbookPath) throw new Error("injected failure after successful replacement");
      });
      try {
        await withLock(f.env.playbookPath, async () => {
          const transaction = await f.prepare();
          await expect(transaction.commit()).rejects.toThrow("failure after successful replacement");
        });
      } finally {
        interrupted.mockRestore();
      }
      const global = await fs.readFile(f.env.playbookPath, "utf8");
      const repo = await fs.readFile(f.repoPath, "utf8");
      const open = fs.open;
      const unflushed = spyOn(fs, "open").mockImplementation(async (file, ...options) => {
        const handle = await open(file, ...options);
        if (String(file) === f.env.playbookPath) {
          handle.sync = async () => { throw new Error("injected receipt-target flush failure"); };
        }
        return handle;
      });
      try {
        await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow("receipt-target flush failure");
      } finally {
        unflushed.mockRestore();
      }
      expect(await Bun.file(f.logPath).exists()).toBe(false);
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(global);
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(repo);
      expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(true);
      await recoverReflectionCommit(f.env.playbookPath);
      const saved = await loadPlaybook(f.env.playbookPath);
      expect(saved.metadata.totalReflections).toBe(1);
      expect(saved.metadata.totalSessionsProcessed).toBe(1);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
    });
  });

  test("ordinary feedback cannot make an unapplied pending target impossible to recover", async () => {
    await withFixture(async f => {
      const workspace = path.dirname(path.dirname(f.repoPath));
      execFileSync("git", ["init", "--quiet"], { cwd: workspace });
      await publishBeforeRepositoryWrite(f);

      let markError: Error | undefined;
      try {
        await recordFeedback("b-repo222", { helpful: true, workspace });
      } catch (error) {
        markError = error as Error;
      }
      let recoveryError: Error | undefined;
      try {
        await recoverReflectionCommit(f.env.playbookPath);
      } catch (error) {
        recoveryError = error as Error;
      }
      expect({ markError: markError?.message, recoveryError: recoveryError?.message }).toEqual({
        markError: expect.stringContaining("pending reflection commit"), recoveryError: undefined,
      });
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
      await recordFeedback("b-repo222", { helpful: true, workspace });
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(2);
    });
  });

  test("already-applied targets accept later feedback but cannot drop their pending receipt", async () => {
    await withFixture(async f => {
      await publishBeforeRepositoryWrite(f);
      await recordFeedback("b-global111", { helpful: true, workspace: f.env.home });
      const applied = await fs.readFile(f.env.playbookPath, "utf8");
      expect((await loadPlaybook(f.env.playbookPath)).bullets[0]!.helpfulCount).toBe(1);
      await withLock(f.env.playbookPath, async () => {
        await expect(savePlaybook(createEmptyPlaybook(), f.env.playbookPath)).rejects.toThrow("pending reflection commit");
      });
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(applied);
      await recoverReflectionCommit(f.env.playbookPath);
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(applied);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
    });
  });

  for (const command of ["forget", "undo"] as const) {
    test(`${command} leaves blocked state intact when its target needs reflection recovery`, async () => {
      await withFixture(async f => {
        const workspace = path.dirname(path.dirname(f.repoPath));
        execFileSync("git", ["init", "--quiet"], { cwd: workspace });
        const blockedPath = path.join(path.dirname(f.repoPath), "blocked.log");
        const blocked = JSON.stringify({ id: "b-repo222", content: "Retain this blocked instruction.",
          reason: "Earlier explicit decision", forgottenAt: f.entry.processedAt }) + "\n";
        await fs.writeFile(blockedPath, blocked);
        if (command === "undo") {
          const repo = await loadPlaybook(f.repoPath);
          repo.bullets[0]!.deprecated = true;
          repo.bullets[0]!.state = "retired";
          await savePlaybook(repo, f.repoPath);
        }
        await publishBeforeRepositoryWrite(f);
        const original = await fs.readFile(f.repoPath, "utf8");
        const cwd = process.cwd();
        const exitCode = process.exitCode;
        const output: string[] = [];
        const capture = spyOn(console, "log").mockImplementation((...args) => { output.push(args.join(" ")); });
        try {
          process.chdir(workspace);
          process.exitCode = 0;
          if (command === "forget") await forgetCommand("b-repo222", { reason: "New decision", json: true });
          else await undoCommand("b-repo222", { json: true });
          expect(process.exitCode).not.toBe(0);
          const result = JSON.parse(output.find(line => line.startsWith("{"))!);
          expect(result.success).toBe(false);
          expect(result.error.message).toContain("pending reflection commit");
          if (command === "forget") {
            expect(result.error.message).toContain("Run cm reflect");
            expect(result.error).toMatchObject({ code: "VALIDATION_FAILED", details: { persistence: "unchanged" } });
            expect(JSON.stringify(result)).not.toContain(f.env.home);
            const recoveryBeforePreview = await snapshotRecoveryFiles(f.env);
            const mkdir = spyOn(fs, "mkdir");
            try {
              const preview = await forgetRule("b-repo222", { workspace, reason: "New decision", dryRun: true });
              expect(preview).toMatchObject({ target: "repo", dryRun: true, changed: false, wouldChange: true });
              expect(mkdir).not.toHaveBeenCalled();
            } finally { mkdir.mockRestore(); }
            expect(await snapshotRecoveryFiles(f.env)).toEqual(recoveryBeforePreview);
            const { __test } = await import("../src/commands/serve.js");
            const response = await __test.routeRequest({
              jsonrpc: "2.0", id: "recover-before-forget", method: "tools/call",
              params: { name: "cm_forget", arguments: { bulletId: "b-repo222", workspace, reason: "New decision" } },
            });
            if (!("result" in response)) throw new Error(JSON.stringify(response));
            expect(response.result.isError).toBe(true);
            const payload = JSON.parse(response.result.content[0].text);
            expect(response.result.structuredContent).toEqual(payload);
            expect(payload).toMatchObject({ success: false, persistence: "unchanged", error: { code: "VALIDATION_FAILED" } });
            expect(payload.error.message).toContain("pending reflection commit");
            expect(payload.error.message).toContain("Run cm reflect");
            expect(JSON.stringify(response)).not.toContain(f.env.home);
          }
        } finally {
          capture.mockRestore();
          process.chdir(cwd);
          process.exitCode = exitCode;
        }
        expect(await fs.readFile(f.repoPath, "utf8")).toBe(original);
        expect(await fs.readFile(blockedPath, "utf8")).toBe(blocked);
        await recoverReflectionCommit(f.env.playbookPath);
        expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
      });
    });
  }

  test("embedding repair previews a pending target but does not rewrite it or create a backup", async () => {
    await withFixture(async f => {
      const legacy = await loadPlaybook(f.repoPath);
      legacy.bullets[0]!.embedding = [0.1, 0.2, 0.3];
      await fs.writeFile(f.repoPath, yaml.stringify(legacy));
      await publishBeforeRepositoryWrite(f);
      const original = await fs.readFile(f.repoPath, "utf8");
      const files = (await fs.readdir(path.dirname(f.repoPath))).sort();
      expect((await repairPlaybookEmbeddings(f.repoPath, { dryRun: true })).wouldChange).toBe(true);
      await expect(repairPlaybookEmbeddings(f.repoPath)).rejects.toThrow("pending reflection commit");
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(original);
      expect((await fs.readdir(path.dirname(f.repoPath))).sort()).toEqual(files);
      await recoverReflectionCommit(f.env.playbookPath);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.embedding).toBeUndefined();
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
    });
  });

  test("automatic corruption recovery does not offer replacement state for a pending target", async () => {
    await withFixture(async f => {
      await publishBeforeRepositoryWrite(f);
      const corrupt = "bullets: [\n";
      await fs.writeFile(f.repoPath, corrupt);
      const files = (await fs.readdir(path.dirname(f.repoPath))).sort();
      await expect(loadPlaybookWithRecovery(f.repoPath)).rejects.toThrow();
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(corrupt);
      expect((await fs.readdir(path.dirname(f.repoPath))).sort()).toEqual(files);
      expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(true);
    });
  });

  test("another global owner cannot publish over a pending repository target", async () => {
    await withFixture(async f => {
      const otherOwner = path.join(f.env.home, "another-global.yaml");
      await savePlaybook(createEmptyPlaybook(), otherOwner);
      await publishBeforeRepositoryWrite(f);
      const original = await fs.readFile(f.repoPath, "utf8");
      await withLock(otherOwner, async () => {
        const transaction = await ReflectionCommit.create(otherOwner, f.logPath, []);
        const global = await transaction.loadPlaybook(otherOwner);
        await transaction.savePlaybook(global, otherOwner);
        const repo = await transaction.loadPlaybook(f.repoPath);
        repo.bullets[0]!.content = "A second global owner must wait for the first commit.";
        await transaction.savePlaybook(repo, f.repoPath);
        await expect(transaction.commit()).rejects.toThrow("pending reflection commit");
        expect(await Bun.file(reflectionCommitPendingPath(otherOwner)).exists()).toBe(false);
        await transaction.abort();
      });
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(original);
      await recoverReflectionCommit(f.env.playbookPath);
      expect((await loadPlaybook(f.repoPath)).bullets[0]!.helpfulCount).toBe(1);
    });
  });

  test("recovery preserves legacy overlapping journals before replacing any shared target", async () => {
    await withFixture(async f => {
      const otherOwner = path.join(f.env.home, "legacy-global.yaml");
      await savePlaybook(createEmptyPlaybook(), otherOwner);
      await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      const original = await fs.readFile(f.env.playbookPath, "utf8");
      const repo = await fs.readFile(f.repoPath, "utf8");
      const first = await pendingData(f.env.playbookPath);
      const firstJournal = await fs.readFile(first.pending, "utf8");
      const otherPending = reflectionCommitPendingPath(otherOwner);
      await withLock(otherOwner, async () => {
        const transaction = await ReflectionCommit.create(otherOwner, f.logPath, []);
        const global = await transaction.loadPlaybook(otherOwner);
        await transaction.savePlaybook(global, otherOwner);
        const shared = await transaction.loadPlaybook(f.repoPath);
        shared.bullets[0]!.content = "Preserve this separately prepared legacy transaction for inspection.";
        await transaction.savePlaybook(shared, f.repoPath);
        const directory = path.join(path.dirname(otherPending),
          `${path.basename(otherPending, ".pending.json")}.${transaction.id}.stage`);
        const hash = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
        const targets = [];
        for (const [index, target] of [otherOwner, f.repoPath].entries()) {
          const file = `target-${index}.yaml`;
          targets.push({ path: target, file,
            beforeSha256: hash(await fs.readFile(target)),
            afterSha256: hash(await fs.readFile(path.join(directory, file))),
          });
        }
        // Simulate a journal published by an older writer before publication
        // checked for another owner's pending target.
        await fs.writeFile(otherPending, JSON.stringify({
          version: 1, id: transaction.id, owner: otherOwner, logPath: f.logPath,
          sessionsProcessed: 0, entries: [], targets,
        }));
      });
      const otherJournal = await fs.readFile(otherPending, "utf8");
      await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow("pending reflection commit");
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(original);
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(repo);
      expect(await fs.readFile(first.pending, "utf8")).toBe(firstJournal);
      expect(await fs.readFile(otherPending, "utf8")).toBe(otherJournal);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
    });
  });

  test("an acknowledged target can drop its receipt only after the ledger is flushed", async () => {
    await withFixture(async f => {
      const pending = reflectionCommitPendingPath(f.env.playbookPath);
      const unlink = fs.unlink;
      const interrupted = spyOn(fs, "unlink").mockImplementation(async file => {
        if (String(file) === pending) throw new Error("injected journal cleanup failure");
        await unlink(file);
      });
      try {
        await withLock(f.env.playbookPath, async () => {
          await expect((await f.prepare()).commit()).rejects.toThrow("journal cleanup failure");
        });
      } finally {
        interrupted.mockRestore();
      }
      const original = await fs.readFile(f.env.playbookPath, "utf8");
      const open = fs.open;
      const failedFlush = spyOn(fs, "open").mockImplementation(async (file, ...options) => {
        const handle = await open(file, ...options);
        if (String(file) === f.logPath) handle.sync = async () => { throw new Error("injected ACK flush failure"); };
        return handle;
      });
      try {
        await withLock(f.env.playbookPath, async () => {
          await expect(savePlaybook(createEmptyPlaybook(), f.env.playbookPath)).rejects.toThrow("ACK flush failure");
        });
      } finally {
        failedFlush.mockRestore();
      }
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(original);
      await withLock(f.env.playbookPath, async () => {
        await savePlaybook(createEmptyPlaybook(), f.env.playbookPath);
      });
      await recoverReflectionCommit(f.env.playbookPath);
      expect((await loadPlaybook(f.env.playbookPath)).bullets).toEqual([]);
    });
  });

  test("ordinary writes fail closed when the bounded pending-journal inspection cannot finish", async () => {
    await withFixture(async f => {
      const directory = path.dirname(reflectionCommitPendingPath(f.env.playbookPath));
      await fs.mkdir(directory, { recursive: true });
      for (let index = 0; index <= REFLECTION_COMMIT_LIMITS.maxCleanupEntries; index++) {
        await fs.writeFile(path.join(directory, `unrelated-${index}`), "");
      }
      const original = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        await expect(savePlaybook(createEmptyPlaybook(), f.env.playbookPath)).rejects.toThrow("journal directory entry limit");
      });
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(original);
    });
  });

  test("a ledger ACK permits cleanup after stage removal without replaying newer state", async () => {
    await withFixture(async f => {
      const pending = reflectionCommitPendingPath(f.env.playbookPath);
      const unlink = fs.unlink;
      const interruption = spyOn(fs, "unlink").mockImplementation(async file => {
        if (String(file) === pending) throw new Error("injected pending-manifest removal failure");
        return unlink(file);
      });
      try {
        await withLock(f.env.playbookPath, async () => {
          const transaction = await f.prepare();
          await expect(transaction.commit()).rejects.toThrow("pending-manifest removal failure");
        });
      } finally {
        interruption.mockRestore();
      }
      const { directory } = await pendingData(f.env.playbookPath);
      expect(await Bun.file(path.join(directory, "target-0.yaml")).exists()).toBe(false);
      await withLock(f.env.playbookPath, async () => {
        const edited = await loadPlaybook(f.env.playbookPath);
        edited.bullets[0]!.content = "A later ordinary edit made after the ledger committed.";
        await savePlaybook(edited, f.env.playbookPath);
      });
      const beforeRecovery = await fs.readFile(f.env.playbookPath, "utf8");
      const ledger = new ProcessedLog(f.logPath);
      await ledger.load();
      await ledger.acknowledgeOutcomes([{ sessionPath: f.entry.sessionPath, outcomeIds: [f.entry.pendingOutcomes![0]!.id!] }]);
      await ledger.append({ ...f.entry, recordCount: 9, pendingOutcomes: [] });
      await ledger.save(); // ACKs must survive compaction too.
      expect(await recoverReflectionCommit(f.env.playbookPath)).not.toBeNull();
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(beforeRecovery);
      const recovered = new ProcessedLog(f.logPath);
      await recovered.load();
      expect(recovered.get(f.entry.sessionPath)?.recordCount).toBe(9);
      expect(recovered.get(f.entry.sessionPath)?.pendingOutcomes).toEqual([]);
      expect(await Bun.file(pending).exists()).toBe(false);
    });
  });

  test.each(["owner", "duplicate target", "payload traversal", "ledger destination"])("rejects a malformed %s without touching live files", async kind => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      const { pending, manifest } = await pendingData(f.env.playbookPath);
      if (kind === "owner") manifest.owner = f.repoPath;
      if (kind === "duplicate target") manifest.targets.push(manifest.targets[0]);
      if (kind === "payload traversal") manifest.targets[0].file = "../playbook.yaml";
      if (kind === "ledger destination") manifest.logPath = f.repoPath;
      await fs.writeFile(pending, JSON.stringify(manifest));
      const global = await fs.readFile(f.env.playbookPath, "utf8");
      const repo = await fs.readFile(f.repoPath, "utf8");
      await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow();
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(global);
      expect(await fs.readFile(f.repoPath, "utf8")).toBe(repo);
      expect(await Bun.file(f.logPath).exists()).toBe(false);
    });
  });

  test("a checksum-valid payload still requires the matching transaction receipt", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => publishBeforeFirstWrite(f, await f.prepare()));
      const { pending, manifest, directory } = await pendingData(f.env.playbookPath);
      const target = manifest.targets[0];
      const file = path.join(directory, target.file);
      const staged = await loadPlaybook(file);
      Object.assign(staged.metadata, { reflectionCommit: { owner: f.env.playbookPath, id: crypto.randomUUID() } });
      await savePlaybook(staged, file);
      target.afterSha256 = crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex");
      await fs.writeFile(pending, JSON.stringify(manifest));
      const original = await fs.readFile(f.env.playbookPath, "utf8");
      await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow("wrong receipt");
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(original);
    });
  });

  test("oversized originals and pending manifests are rejected before parsing", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        await fs.truncate(f.repoPath, PLAYBOOK_INPUT_LIMITS.maxBytes + 1); // Sparse fixture: no large allocation.
        await expect(transaction.loadPlaybook(f.repoPath)).rejects.toThrow("Input limit exceeded");
        await transaction.abort();
      });
      const pending = reflectionCommitPendingPath(f.env.playbookPath);
      await fs.writeFile(pending, "{}");
      await fs.truncate(pending, PLAYBOOK_INPUT_LIMITS.maxBytes + 1);
      await expect(recoverReflectionCommit(f.env.playbookPath)).rejects.toThrow("Input limit exceeded");
      expect(await Bun.file(f.logPath).exists()).toBe(false);
    });
  });

  test("staged output must fit the ordinary playbook limit before publication", async () => {
    await withFixture(async f => {
      const original = await fs.readFile(f.env.playbookPath, "utf8");
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        const staged = await transaction.loadPlaybook(f.env.playbookPath);
        staged.description = "x".repeat(PLAYBOOK_INPUT_LIMITS.maxBytes);
        await expect(transaction.savePlaybook(staged, f.env.playbookPath)).rejects.toThrow("Input limit exceeded");
        await transaction.abort();
      });
      expect(await fs.readFile(f.env.playbookPath, "utf8")).toBe(original);
      expect(await Bun.file(reflectionCommitPendingPath(f.env.playbookPath)).exists()).toBe(false);
    });
  });

  test("target count is bounded even for unsaved read dependencies", async () => {
    await withFixture(async f => {
      await withLock(f.env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(f.env.playbookPath, f.logPath, [f.entry]);
        for (let index = 0; index < REFLECTION_COMMIT_LIMITS.maxTargets; index++) {
          await transaction.loadPlaybook(path.join(f.env.home, `missing-${index}.yaml`));
        }
        await expect(transaction.loadPlaybook(f.env.playbookPath)).rejects.toThrow("maximum target count");
        await transaction.abort();
      });
      expect(await fs.readdir(path.dirname(reflectionCommitPendingPath(f.env.playbookPath)))).toEqual([]);
    });
  });
});
