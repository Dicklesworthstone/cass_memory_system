import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { InputLimitError, measureInputUsage, PLAYBOOK_INPUT_LIMITS } from "../src/input-limits.js";
import { withLock } from "../src/lock.js";
import { applyOutcomeFeedback } from "../src/outcome.js";
import {
  archiveRetiredPlaybook,
  createEmptyPlaybook,
  getRetiredPlaybookArchiveCounts,
  loadPlaybook,
  PLAYBOOK_REPAIR_INPUT_LIMITS,
  recoverTrustedPlaybookLimits,
  repairPlaybookEmbeddings,
  savePlaybook,
  validateStoredPlaybook,
} from "../src/playbook.js";
import { recoverReflectionCommit, ReflectionCommit, reflectionCommitPendingPath } from "../src/reflection-commit.js";
import { getProcessedLogPath, ProcessedLog } from "../src/tracking.js";
import type { ProcessedEntry } from "../src/types.js";
import { createTestBullet, createTestConfig } from "./helpers/factories.js";
import { type TestEnv, withTempCassHome, withTempDir } from "./helpers/temp.js";

const timestamp = "2026-10-28T12:00:00.000Z";
const realOpen = fs.open.bind(fs);
const realWriteFile = fs.writeFile.bind(fs);
const realRename = fs.rename.bind(fs);
const restoreSpies: Array<() => unknown> = [];

function rememberSpy<T extends { mockRestore(): unknown }>(spy: T): T {
  restoreSpies.push(() => spy.mockRestore());
  return spy;
}

afterEach(() => {
  while (restoreSpies.length) restoreSpies.pop()!();
});

async function withLimitRecoveryFixture(
  fn: (env: TestEnv, original: string, originalConfig: string) => Promise<void>,
): Promise<void> {
  await withTempCassHome(async (env) => {
    const original = legacyYaml();
    const originalConfig = JSON.stringify({
      embeddingModel: "none",
      playbookLimits: { maxNodes: 100 },
      keepOperatorMetadata: { note: "Do not change unrelated configuration" },
    }, null, 2);
    await fs.writeFile(env.playbookPath, original);
    await fs.writeFile(env.configPath, originalConfig);
    await fn(env, original, originalConfig);
  }, "trusted-limit-recovery");
}

function legacyState() {
  return {
    ...createEmptyPlaybook("preserve-legacy-state"),
    schema_version: 1,
    description: "Keep this description and its schema version.",
    metadata: {
      createdAt: timestamp,
      lastReflection: timestamp,
      totalReflections: 13,
      totalSessionsProcessed: 42,
      extension: { checkpoint: "9007199254740993", embedding: { keep: "metadata" } },
    },
    deprecatedPatterns: [{
      pattern: "An older pattern",
      deprecatedAt: timestamp,
      reason: "Keep its history",
      replacement: "Use the replacement",
      extension: { reviewed: true },
    }],
    extension: {
      values: [null, false, -0, 0.125, "No", "2026-10-28", "漢字 🍀"],
      embedding: [8, 9],
    },
    bullets: [
      {
        ...createTestBullet({
          id: "b-z",
          content: "First learned rule: preserve café and 漢字.\n  Keep indentation.\n",
          category: "recovery",
          state: "active",
          maturity: "proven",
          createdAt: timestamp,
          updatedAt: timestamp,
          helpfulCount: 7,
          harmfulCount: 2,
          sourceSessions: ["/sessions/first.jsonl", "/sessions/second.jsonl"],
          sourceAgents: ["claude", "codex"],
          tags: ["recovery", "history"],
          pinned: true,
          pinnedReason: "An explicit user decision",
        }),
        feedbackEvents: [{
          type: "helpful",
          timestamp,
          sessionPath: "/sessions/first.jsonl",
          context: "Preserve the original feedback.",
          decayedValue: 0.75,
          outcomeId: "outcome-original",
          transcriptEvidenceKeys: ["te1:" + "a".repeat(64)],
          extension: { evidence: ["one", "two"], embedding: [6, 7] },
        }],
        embedding: [0.125, -0.25, 0.5],
        extension: { annotation: "An unknown bullet field", embedding: [4, 5] },
      },
      createTestBullet({
        id: "b-a",
        content: "A rule without an inline embedding.",
        createdAt: timestamp,
        updatedAt: timestamp,
        deprecated: true,
        deprecationReason: "Keep retired rules too",
        replacedBy: "b-z",
      }),
      {
        ...createTestBullet({
          // Migration must preserve order and even existing duplicate IDs.
          id: "b-z",
          content: "Another rule with an existing duplicate ID.",
          createdAt: timestamp,
          updatedAt: timestamp,
        }),
        embedding: [],
      },
    ],
  };
}

function legacyYaml(): string {
  return yaml.stringify(legacyState(), { aliasDuplicateObjects: false });
}

function retiredArchiveState() {
  const legacy = legacyState();
  return {
    ...legacy,
    bullets: [
      { ...legacy.bullets[0], id: "b-retired", state: "retired" as const, maturity: "candidate" as const, pinned: false },
      { ...legacy.bullets[0], id: "b-pinned-retired", state: "retired" as const, pinned: true },
      { ...legacy.bullets[1], id: "b-deprecated", state: "active" as const, deprecated: true },
      { ...legacy.bullets[2], id: "b-maturity-deprecated", state: "active" as const, maturity: "deprecated" as const },
      createTestBullet({ id: "b-unused-candidate", state: "active", maturity: "candidate", feedbackEvents: [],
        content: "An untested candidate remains learned state; do not discard it." }),
      createTestBullet({ id: "b-proven", state: "active", maturity: "proven", helpfulCount: 12,
        feedbackEvents: [{ type: "helpful", timestamp, context: "Preserve useful history" }],
        content: "Keep the proven rule and its feedback." }),
    ],
  };
}

async function withArchiveFixture(
  fn: (env: TestEnv, original: string, state: ReturnType<typeof retiredArchiveState>) => Promise<void>,
): Promise<void> {
  await withTempCassHome(async (env) => {
    const state = retiredArchiveState();
    const original = "\ufeff# Preserve this complete original, including comments.\n" +
      yaml.stringify(state, { aliasDuplicateObjects: false });
    await fs.writeFile(env.playbookPath, original);
    await fs.writeFile(env.configPath, JSON.stringify({ embeddingModel: "none" }));
    await fn(env, original, state);
  }, "retired-playbook-archive");
}

type Fixture = { directory: string; file: string; original: Buffer<ArrayBuffer> };

async function withFixture(
  run: (fixture: Fixture) => Promise<void>,
  content: string | Buffer = legacyYaml(),
): Promise<void> {
  await withTempDir("playbook-repair-safety", async (directory) => {
    const file = path.join(directory, "playbook.yaml");
    const original = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, "utf8");
    await fs.writeFile(file, original, { mode: 0o640 });
    await run({ directory, file, original });
  });
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function expectNoChanges(fixture: Fixture): Promise<void> {
  expect(await fs.readFile(fixture.file)).toEqual(fixture.original);
  expect(await fs.readdir(fixture.directory)).toEqual(["playbook.yaml"]);
}

async function getOnlyBackup(directory: string): Promise<string> {
  const entries = await fs.readdir(directory);
  const backups = entries.filter((entry) => entry.includes(".backup.strip-embeddings."));
  expect(backups).toHaveLength(1);
  expect(entries.filter((entry) => entry.includes(".repair.") || entry.endsWith(".lock.d"))).toEqual([]);
  expect(entries).toHaveLength(2);
  return path.join(directory, backups[0]);
}

async function captureRepairFailure(file: string): Promise<Error> {
  let failure: unknown;
  try {
    await repairPlaybookEmbeddings(file);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  return failure as Error;
}

describe("trusted local playbook repair: preservation", () => {
  it("preserves every non-embedding field, bullet order, duplicate IDs, and feedback", async () => {
    await withFixture(async ({ directory, file, original }) => {
      const expected = yaml.parse(original.toString("utf8"));
      delete expected.bullets[0].embedding;
      delete expected.bullets[2].embedding;

      const result = await repairPlaybookEmbeddings(file);
      const repairedBytes = await fs.readFile(file);
      expect(yaml.parse(repairedBytes.toString("utf8"))).toEqual(expected);
      expect(result).toMatchObject({
        path: file,
        dryRun: false,
        changed: true,
        wouldChange: true,
        bulletCount: 3,
        embeddingsRemoved: 2,
        preservationVerified: true,
        originalBytes: original.length,
        repairedBytes: repairedBytes.length,
        bytesSaved: original.length - repairedBytes.length,
        sha256Before: sha256(original),
        sha256After: sha256(repairedBytes),
      });
      expect(result.backupPath).toBe(await getOnlyBackup(directory));
      expect(await fs.readFile(result.backupPath!)).toEqual(original);
      if (process.platform !== "win32") {
        expect((await fs.stat(result.backupPath!)).mode & 0o777).toBe(0o600);
        expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      }
      const loaded = await loadPlaybook(file);
      expect(loaded.bullets.map((bullet) => bullet.id)).toEqual(["b-z", "b-a", "b-z"]);
      expect(loaded.bullets[0].feedbackEvents[0].outcomeId).toBe("outcome-original");
      expect(loaded.metadata.totalSessionsProcessed).toBe(42);
      expect(loaded.schema_version).toBe(1);
    });
  });

  it("does not remove fields from aliases outside bullets or from nested extension fields", async () => {
    const bullet = {
      ...createTestBullet({
        id: "b-aliased",
        createdAt: timestamp,
        updatedAt: timestamp,
      }),
      embedding: [0.25, 0.5],
      extension: { embedding: [3, 4] },
    };
    const state = {
      ...createEmptyPlaybook(),
      snapshot: bullet,
      bullets: [bullet, bullet],
    };
    const source = yaml.stringify(state);
    expect(source).toContain("*");
    await withFixture(async ({ file, original }) => {
      const result = await repairPlaybookEmbeddings(file);
      const repaired = yaml.parse(await fs.readFile(file, "utf8"));
      expect(result.embeddingsRemoved).toBe(2);
      expect(repaired.snapshot).toEqual(yaml.parse(original.toString("utf8")).snapshot);
      expect(repaired.snapshot.embedding).toEqual([0.25, 0.5]);
      expect(repaired.bullets).toHaveLength(2);
      for (const item of repaired.bullets) {
        expect(Object.hasOwn(item, "embedding")).toBe(false);
        expect(item.extension.embedding).toEqual([3, 4]);
      }
    }, source);
  });

  it("previews without creating locks, backups, temporary files, or any writes", async () => {
    await withFixture(async (fixture) => {
      const before = await fs.stat(fixture.file);
      const mkdir = rememberSpy(spyOn(fs, "mkdir"));
      const writeFile = rememberSpy(spyOn(fs, "writeFile"));
      const rename = rememberSpy(spyOn(fs, "rename"));

      const preview = await repairPlaybookEmbeddings(fixture.file, { dryRun: true });
      expect(preview).toMatchObject({
        dryRun: true, changed: false, wouldChange: true,
        embeddingsRemoved: 2, bulletCount: 3, backupPath: null,
        preservationVerified: true, sha256Before: sha256(fixture.original),
      });
      expect(preview.repairedBytes).toBeLessThan(preview.originalBytes);
      expect(preview.sha256After).not.toBe(preview.sha256Before);
      expect(mkdir).not.toHaveBeenCalled();
      expect(writeFile).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect((await fs.stat(fixture.file)).mtimeMs).toBe(before.mtimeMs);
      await expectNoChanges(fixture);
    });
  });

  it("keeps normal-sized embedding-free files byte-exact, including comments and a BOM", async () => {
    const source = Buffer.from("\ufeff# Retain this comment.\n" + yaml.stringify(createEmptyPlaybook()));
    await withFixture(async (fixture) => {
      const before = await fs.stat(fixture.file);
      for (const dryRun of [true, false]) {
        const result = await repairPlaybookEmbeddings(fixture.file, { dryRun });
        expect(result).toMatchObject({
          dryRun, changed: false, wouldChange: false, embeddingsRemoved: 0,
          backupPath: null, bytesSaved: 0, originalBytes: source.length, repairedBytes: source.length,
          sha256Before: sha256(source), sha256After: sha256(source),
        });
        await expectNoChanges(fixture);
      }
      const after = await fs.stat(fixture.file);
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    }, source);
  });

  it("is idempotent and does not overwrite or add to the first verified backup", async () => {
    await withFixture(async ({ directory, file, original }) => {
      const first = await repairPlaybookEmbeddings(file);
      const installed = await fs.readFile(file);
      const second = await repairPlaybookEmbeddings(file);
      expect(second).toMatchObject({ changed: false, wouldChange: false, backupPath: null, bytesSaved: 0 });
      expect(await fs.readFile(file)).toEqual(installed);
      expect(await getOnlyBackup(directory)).toBe(first.backupPath!);
      expect(await fs.readFile(first.backupPath!)).toEqual(original);
    });
  });

  it("preserves quoted numeric keys and large numeric strings exactly", async () => {
    const source = legacyYaml() + "quotedKeys: { '1.0': one, '0x10': sixteen, '9007199254740993': large }\n";
    await withFixture(async ({ file }) => {
      await repairPlaybookEmbeddings(file);
      expect(yaml.parse(await fs.readFile(file, "utf8")).quotedKeys).toEqual({
        "1.0": "one", "0x10": "sixteen", "9007199254740993": "large",
      });
    }, source);
  });
});

describe("trusted local playbook repair: rejected inputs", () => {
  const invalidCases: Array<[string, () => string | Buffer]> = [
    ["invalid YAML", () => "bullets: [\n"],
    ["invalid UTF-8", () => Buffer.concat([Buffer.from(legacyYaml()), Buffer.from([0xff])])],
    ["invalid bullet schema", () => yaml.stringify({
      ...createEmptyPlaybook(), bullets: [{ id: "b-invalid", embedding: [1] }],
    })],
    ["missing explicit bullet array", () => yaml.stringify({ metadata: { createdAt: timestamp } })],
    ["non-object bullet", () => yaml.stringify({ ...createEmptyPlaybook(), bullets: [null] })],
    ["non-numeric embedding", () => yaml.stringify({
      ...createEmptyPlaybook(), bullets: [{ ...createTestBullet(), embedding: [1, "not a vector"] }],
    })],
    ["unsafe integer", () => legacyYaml() + "unsafe: 9007199254740993\n"],
    ["non-finite learned value", () => legacyYaml() + "nonfinite: .nan\n"],
    ["unknown YAML tag", () => legacyYaml() + "tagged: !custom keep\n"],
    ["explicit timestamp tag", () => legacyYaml() + "tagged: !!timestamp 2026-10-28T12:00:00Z\n"],
    ["complex mapping key", () => legacyYaml() + "complex:\n  ? [one, two]\n  : keep\n"],
    ["numeric mapping key", () => legacyYaml() + "numeric: {1.0: one}\n"],
    ["hexadecimal mapping key", () => legacyYaml() + "numeric: {0x10: sixteen}\n"],
    ["boolean mapping key", () => legacyYaml() + "boolean: {true: affirmative}\n"],
    ["coercion-colliding keys", () => legacyYaml() + "collision: {1: one, '1': other}\n"],
    ["duplicate string keys", () => legacyYaml() + "collision: {field: one, field: other}\n"],
    ["cyclic alias", () => legacyYaml() + "cycle: &cycle {self: *cycle}\n"],
    ["excessive aliases", () => legacyYaml() +
      "a: &a [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]\n" +
      "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\n" +
      "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\n"],
    ["multiple YAML documents", () => legacyYaml() + "---\n" + legacyYaml()],
  ];

  for (const [name, content] of invalidCases) {
    it("refuses " + name + " without changing or backing up the source", async () => {
      await withFixture(async (fixture) => {
        await expect(repairPlaybookEmbeddings(fixture.file)).rejects.toThrow();
        await expectNoChanges(fixture);
      }, content());
    });
  }

  it("retains source bounds on individual arrays even when values are derived", async () => {
    const source = JSON.stringify({
      ...createEmptyPlaybook(),
      bullets: [{ ...createTestBullet(), embedding: Array(PLAYBOOK_REPAIR_INPUT_LIMITS.maxArrayLength + 1).fill(0) }],
    });
    await withFixture(async (fixture) => {
      await expect(repairPlaybookEmbeddings(fixture.file)).rejects.toBeInstanceOf(InputLimitError);
      await expectNoChanges(fixture);
    }, source);
  });

  it("rejects excessive nesting before conversion or replacement", async () => {
    let nested: unknown = "leaf";
    for (let i = 0; i <= PLAYBOOK_REPAIR_INPUT_LIMITS.maxDepth; i++) nested = { child: nested };
    const source = JSON.stringify({ ...legacyState(), nested });
    await withFixture(async (fixture) => {
      await expect(repairPlaybookEmbeddings(fixture.file)).rejects.toBeInstanceOf(InputLimitError);
      await expectNoChanges(fixture);
    }, source);
  });

  it("rejects a source one byte over the 64 MiB ceiling before reading its contents", async () => {
    await withTempDir("playbook-repair-limit", async (directory) => {
      const file = path.join(directory, "playbook.yaml");
      const sparse = await realOpen(file, "wx");
      await sparse.truncate(PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes + 1);
      await sparse.close();
      let reads = 0;
      rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        if (String(args[0]) === file) {
          rememberSpy(spyOn(handle, "read").mockImplementation(async () => {
            reads++;
            throw new Error("Oversized source must never be read");
          }));
        }
        return handle;
      }));
      await expect(repairPlaybookEmbeddings(file, { dryRun: true })).rejects.toBeInstanceOf(InputLimitError);
      expect(reads).toBe(0);
      expect((await fs.stat(file)).size).toBe(PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes + 1);
      expect(await fs.readdir(directory)).toEqual(["playbook.yaml"]);
    });
  });

  it("accepts a trusted source at exactly the repair byte ceiling when stripping makes it readable", async () => {
    const base = legacyYaml();
    const source = base + "#" +
      " ".repeat(PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes - Buffer.byteLength(base) - 2) + "\n";
    expect(Buffer.byteLength(source)).toBe(PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes);
    await withFixture(async (fixture) => {
      const result = await repairPlaybookEmbeddings(fixture.file, { dryRun: true });
      expect(result.originalBytes).toBe(PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes);
      expect(result.repairedBytes).toBeLessThan(PLAYBOOK_INPUT_LIMITS.maxBytes);
      expect(result.embeddingsRemoved).toBe(2);
      expect(result.preservationVerified).toBe(true);
      await expectNoChanges(fixture);
    }, source);
  });

  it("refuses to replace a playbook whose surviving learned state still exceeds ordinary limits", async () => {
    const source = JSON.stringify({
      ...legacyState(), description: "x".repeat(PLAYBOOK_INPUT_LIMITS.maxBytes),
    });
    await withFixture(async (fixture) => {
      await expect(repairPlaybookEmbeddings(fixture.file)).rejects.toBeInstanceOf(InputLimitError);
      await expectNoChanges(fixture);
    }, source);
  });

  it("counts a BOM against the ordinary byte ceiling even for an embedding-free no-op", async () => {
    const base = yaml.stringify(createEmptyPlaybook());
    const bounded = base + "#" +
      " ".repeat(PLAYBOOK_INPUT_LIMITS.maxBytes - Buffer.byteLength(base) - 2) + "\n";
    expect(Buffer.byteLength(bounded)).toBe(PLAYBOOK_INPUT_LIMITS.maxBytes);
    await withFixture(async (fixture) => {
      await expect(repairPlaybookEmbeddings(fixture.file, { dryRun: true })).rejects.toBeInstanceOf(InputLimitError);
      await expectNoChanges(fixture);
    }, Buffer.from("\ufeff" + bounded));
  });
});

describe("trusted local playbook limit recovery (#101)", () => {
  it.serial("recovers a 6,543-rule v0.5.0 playbook above the v0.5.1 value cap without changing a byte", async () => {
    await withTempCassHome(async (env) => {
      const state = {
        ...createEmptyPlaybook("v0.5.0-reflection-output"),
        schema_version: 1,
        metadata: { createdAt: timestamp, totalReflections: 83, totalSessionsProcessed: 209,
          producer: "v0.5.0", provenance: { lastSession: "/sessions/preserved.jsonl" } },
        bullets: Array.from({ length: 6543 }, (_, index) => ({
          ...createTestBullet({
            id: `b-legacy-${index}`, content: `Learned rule ${index}: ${"preserved evidence ".repeat(25)}`,
            state: index < 150 ? "retired" : "active",
            maturity: index < 150 ? "deprecated" : "candidate",
            deprecated: index < 150,
            pinned: index === 42,
            createdAt: timestamp, updatedAt: timestamp,
            feedbackEvents: index < 3138 ? [{ type: "helpful", timestamp,
              sessionPath: `/sessions/${index}.jsonl`, context: "Keep every historical event" }] : [],
          }),
          derivedFrom: { observations: ["first", "second", "third", "fourth", "fifth", "sixth"] },
          helpfulEvents: index === 0 ? [{ timestamp, sessionPath: "/sessions/repeated.jsonl" },
            { timestamp, sessionPath: "/sessions/repeated.jsonl" }] : [],
        })),
      };
      const original = yaml.stringify(state, { aliasDuplicateObjects: false });
      expect(Buffer.byteLength(original)).toBeLessThan(PLAYBOOK_INPUT_LIMITS.maxBytes);
      expect(measureInputUsage(state, PLAYBOOK_REPAIR_INPUT_LIMITS, "legacy fixture").nodes)
        .toBeGreaterThan(PLAYBOOK_INPUT_LIMITS.maxNodes);
      const originalConfig = JSON.stringify({ embeddingModel: "none", extra: { preserve: "operator choice" } });
      await fs.writeFile(env.playbookPath, original);
      await fs.writeFile(env.configPath, originalConfig);
      await expect(loadPlaybook(env.playbookPath)).rejects.toBeInstanceOf(InputLimitError);

      const preview = await recoverTrustedPlaybookLimits(env.playbookPath, { dryRun: true });
      expect(preview).toMatchObject({ dryRun: true, changed: false, wouldChange: true,
        bulletCount: 6543, backupPath: null, preservationVerified: true });
      expect(preview.proposedLimits.maxNodes).toBeGreaterThan(200_000);
      expect(preview.proposedLimits.maxNodes).toBeLessThanOrEqual(2_000_000);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect(await fs.readFile(env.configPath, "utf8")).toBe(originalConfig);
      expect((await fs.readdir(env.cassMemoryDir)).some((entry) => /backup|\.tmp$|\.lock$/.test(entry))).toBe(false);

      const recovered = await recoverTrustedPlaybookLimits(env.playbookPath);
      expect(recovered.changed).toBe(true);
      expect(recovered.sha256After).toBe(recovered.sha256Before);
      expect(await fs.readFile(recovered.backupPath!, "utf8")).toBe(originalConfig);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect(JSON.parse(await fs.readFile(env.configPath, "utf8")).extra).toEqual({ preserve: "operator choice" });
      const loaded = await loadPlaybook(env.playbookPath);
      expect(loaded.schema_version).toBe(1);
      expect(loaded.metadata).toEqual(state.metadata);
      expect(loaded.bullets.map((bullet) => bullet.id)).toEqual(state.bullets.map((bullet) => bullet.id));
      expect(loaded.bullets.filter((bullet) => bullet.state === "retired")).toHaveLength(150);
      expect(loaded.bullets[42].pinned).toBe(true);
      expect((loaded.bullets[0] as any).helpfulEvents).toEqual(state.bullets[0].helpfulEvents);
      expect(loaded.bullets.reduce((sum, bullet) => sum + bullet.feedbackEvents.length, 0)).toBe(3138);
    }, "v050-limit-upgrade");
  }, 60_000);

  it.serial("keeps YAML configuration comments and unrelated keys while changing only trusted limits", async () => {
    await withLimitRecoveryFixture(async (env, original) => {
      await fs.rename(env.configPath, `${env.configPath}.previous`);
      const configPath = path.join(env.cassMemoryDir, "config.yaml");
      const config = "# operator comment\nembedding_model: none\nplaybook_limits:\n  max_nodes: 100\nextra_setting:\n  preserve: yes # keep this annotation\n";
      await fs.writeFile(configPath, config);
      const recovered = await recoverTrustedPlaybookLimits(env.playbookPath);
      expect(recovered.configPath).toBe(configPath);
      expect(recovered.changed).toBe(true);
      const updated = await fs.readFile(configPath, "utf8");
      expect(updated).toContain("# operator comment");
      expect(updated).toContain("# keep this annotation");
      expect(yaml.parse(updated).extra_setting).toEqual({ preserve: "yes" });
      expect(await fs.readFile(recovered.backupPath!, "utf8")).toBe(config);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(3);
    });
  });

  for (const [label, metadata] of [
    ["an unsafe integer", '{"sequence":9007199254740993}'],
    ["a non-finite number", '{"maximum":1e400}'],
    ["negative zero", '{"negativeZero":-0}'],
    ["duplicate mapping keys", '{"sequence":1,"sequence":2}'],
  ] as const) {
    it.serial(`refuses recovery that would alter unrelated JSON configuration containing ${label}`, async () => {
      await withLimitRecoveryFixture(async (env, original) => {
        const config = `{"playbookLimits":{"maxNodes":100},"operatorMetadata":${metadata}}`;
        await fs.writeFile(env.configPath, config);
        const entries = (await fs.readdir(env.cassMemoryDir)).sort();
        for (const dryRun of [true, false]) {
          await expect(recoverTrustedPlaybookLimits(env.playbookPath, { dryRun })).rejects.toThrow();
          expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
          expect(await fs.readFile(env.configPath, "utf8")).toBe(config);
          expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(entries);
        }
      });
    });
  }

  it.serial("leaves a fitting playbook and absent configuration untouched", async () => {
    await withTempCassHome(async (env) => {
      const original = legacyYaml();
      await fs.writeFile(env.playbookPath, original);
      const before = await fs.readdir(env.cassMemoryDir);
      const result = await recoverTrustedPlaybookLimits(env.playbookPath);
      expect(result).toMatchObject({ changed: false, wouldChange: false, backupPath: null });
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect(await fs.readdir(env.cassMemoryDir)).toEqual(before);
    });
  });

  it.serial("does not hide a smaller environment override by writing ineffective configuration", async () => {
    await withLimitRecoveryFixture(async (env, original, originalConfig) => {
      const previous = process.env.CM_PLAYBOOK_MAX_NODES;
      process.env.CM_PLAYBOOK_MAX_NODES = "100";
      try {
        for (const dryRun of [true, false]) {
          await expect(recoverTrustedPlaybookLimits(env.playbookPath, { dryRun })).rejects.toThrow("CM_PLAYBOOK_MAX_NODES overrides");
        }
      } finally {
        if (previous === undefined) delete process.env.CM_PLAYBOOK_MAX_NODES;
        else process.env.CM_PLAYBOOK_MAX_NODES = previous;
      }
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect(await fs.readFile(env.configPath, "utf8")).toBe(originalConfig);
      expect((await fs.readdir(env.cassMemoryDir)).some((entry) => entry.includes("backup"))).toBe(false);
    });
  });

  it.skipIf(process.platform === "win32")("embedding repair cannot acquire trusted limits through a repository directory alias", async () => {
    await withTempCassHome(async (env) => {
      const state = legacyState();
      const original = yaml.stringify({
        ...state,
        extension: { ...state.extension, retainedHistory: Array(10_001).fill("keep") },
      }, { aliasDuplicateObjects: false });
      const originalConfig = JSON.stringify({ playbookLimits: { maxNodes: 500_000, maxArrayLength: 20_000 } });
      await fs.writeFile(env.playbookPath, original);
      await fs.writeFile(env.configPath, originalConfig);
      const repo = path.join(env.home, "repository");
      await fs.mkdir(path.join(repo, ".git"), { recursive: true });
      await fs.symlink(env.cassMemoryDir, path.join(repo, ".cass"), "dir");
      const alias = path.join(repo, ".cass", "playbook.yaml");
      const entries = (await fs.readdir(env.cassMemoryDir)).sort();
      expect((await repairPlaybookEmbeddings(env.playbookPath, { dryRun: true })).wouldChange).toBe(true);
      for (const dryRun of [true, false]) {
        await expect(repairPlaybookEmbeddings(alias, { dryRun })).rejects.toBeInstanceOf(InputLimitError);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
        expect(await fs.readFile(env.configPath, "utf8")).toBe(originalConfig);
        expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(entries);
      }
    }, "embedding-repair-alias");
  });

  it.serial("rejects arbitrary files and repository-controlled owners before authorizing larger reads", async () => {
    await withLimitRecoveryFixture(async (env, original, originalConfig) => {
      const arbitrary = path.join(env.home, "imported.yaml");
      await fs.writeFile(arbitrary, original);
      await expect(recoverTrustedPlaybookLimits(arbitrary)).rejects.toThrow("trusted global playbook");
      const repo = path.join(env.home, "checkout");
      await fs.mkdir(path.join(repo, ".cass"), { recursive: true });
      await fs.mkdir(path.join(repo, ".git"));
      const repoPlaybook = path.join(repo, ".cass", "playbook.yaml");
      await fs.writeFile(repoPlaybook, original);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: repoPlaybook, playbookLimits: { maxNodes: 1_000_000 } }));
      await expect(recoverTrustedPlaybookLimits(repoPlaybook, { dryRun: true })).rejects.toThrow("trusted global playbook");
      expect(await fs.readFile(repoPlaybook, "utf8")).toBe(original);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      await fs.writeFile(env.configPath, originalConfig);
      const link = path.join(env.home, "linked.yaml");
      await fs.symlink(env.playbookPath, link);
      await expect(recoverTrustedPlaybookLimits(link)).rejects.toThrow("trusted global playbook");
    });
  });

  it.serial("retains fixed structural ceilings and refuses malformed data or configuration", async () => {
    await withLimitRecoveryFixture(async (env, original, originalConfig) => {
      for (const bad of [
        original + "cycle: &cycle [*cycle]\n",
        JSON.stringify({ ...legacyState(), extension: Array(PLAYBOOK_REPAIR_INPUT_LIMITS.maxArrayLength + 1).fill(0) }),
        "name: invalid\nbullets: [null]\n",
      ]) {
        await fs.writeFile(env.playbookPath, bad);
        await expect(recoverTrustedPlaybookLimits(env.playbookPath)).rejects.toThrow();
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(bad);
        expect(await fs.readFile(env.configPath, "utf8")).toBe(originalConfig);
      }
      await fs.writeFile(env.playbookPath, original);
      for (const badConfig of ["null", "[1]", "{broken", '{"playbookLimits":null}']) {
        await fs.writeFile(env.configPath, badConfig);
        await expect(recoverTrustedPlaybookLimits(env.playbookPath)).rejects.toThrow();
        expect(await fs.readFile(env.configPath, "utf8")).toBe(badConfig);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      }
    });
  });

  it.serial("keeps both originals and a verified config backup if replacement is interrupted, then retries", async () => {
    await withLimitRecoveryFixture(async (env, original, originalConfig) => {
      const interrupted = rememberSpy(spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
        if (String(args[0]).includes(".recover-limits.") && String(args[0]).endsWith(".tmp")) {
          throw new Error("injected interrupted recovery rename");
        }
        return realRename(...args);
      }));
      await expect(recoverTrustedPlaybookLimits(env.playbookPath)).rejects.toThrow("playbook was not modified; verified configuration backup");
      interrupted.mockRestore();
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect(await fs.readFile(env.configPath, "utf8")).toBe(originalConfig);
      const backups = (await fs.readdir(env.cassMemoryDir)).filter((entry) => entry.includes(".backup.recover-limits."));
      expect(backups).toHaveLength(1);
      expect(await fs.readFile(path.join(env.cassMemoryDir, backups[0]), "utf8")).toBe(originalConfig);
      const retry = await recoverTrustedPlaybookLimits(env.playbookPath);
      expect(retry.changed).toBe(true);
      expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(3);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
    });
  });

  it.serial("refuses stale recovery when another writer changes either source or config after backup", async () => {
    for (const changedFile of ["playbook", "config"] as const) {
      await withLimitRecoveryFixture(async (env, original, originalConfig) => {
        const changed = changedFile === "playbook" ? original + "\n# external edit\n"
          : JSON.stringify({ ...JSON.parse(originalConfig), keepExternalEdit: true });
        let writes = 0;
        const interference = rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
          if (args[1] === "wx" && String(args[0]).includes(".recover-limits.") && String(args[0]).endsWith(".tmp")) {
            writes++;
            await realWriteFile(changedFile === "playbook" ? env.playbookPath : env.configPath, changed);
          }
          return realOpen(...args);
        }));
        await expect(recoverTrustedPlaybookLimits(env.playbookPath)).rejects.toThrow("changed during recovery");
        interference.mockRestore();
        expect(writes).toBe(1);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(changedFile === "playbook" ? changed : original);
        expect(await fs.readFile(env.configPath, "utf8")).toBe(changedFile === "config" ? changed : originalConfig);
      });
    }
  });

  it.serial("requires a durable configuration backup and reports a post-replacement flush failure honestly", async () => {
    for (const failFlush of [1, 2]) {
      await withLimitRecoveryFixture(async (env, original, originalConfig) => {
        let flushes = 0;
        const flushFailure = rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
          const handle = await realOpen(...args);
          if (String(args[0]) === env.cassMemoryDir) {
            const sync = handle.sync.bind(handle);
            rememberSpy(spyOn(handle, "sync").mockImplementation(async () => {
              if (++flushes === failFlush) throw new Error("injected recovery directory flush failure");
              await sync();
            }));
          }
          return handle;
        }));
        await expect(recoverTrustedPlaybookLimits(env.playbookPath)).rejects.toThrow(failFlush === 1
          ? "Limit recovery aborted; playbook was not modified"
          : "Recovery settings installed, but final directory flush failed; playbook was not modified");
        flushFailure.mockRestore();
        expect(flushes).toBe(failFlush);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
        if (failFlush === 1) expect(await fs.readFile(env.configPath, "utf8")).toBe(originalConfig);
        else expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(3);
        const backups = (await fs.readdir(env.cassMemoryDir)).filter((entry) => entry.includes(".backup.recover-limits."));
        expect(backups).toHaveLength(1);
        expect(await fs.readFile(path.join(env.cassMemoryDir, backups[0]), "utf8")).toBe(originalConfig);
      });
    }
  });
});

describe("explicit trusted retired-rule archival (#101)", () => {
  it.serial("previews only unpinned explicit retirement and creates no files or locks", async () => {
    await withArchiveFixture(async (env, original, state) => {
      const before = (await fs.readdir(env.cassMemoryDir)).sort();
      expect(getRetiredPlaybookArchiveCounts(state)).toEqual({ eligibleBulletCount: 3, protectedBulletCount: 1 });
      const preview = await archiveRetiredPlaybook(env.playbookPath, { dryRun: true });
      expect(preview).toMatchObject({ dryRun: true, changed: false, wouldChange: true,
        archivedBulletCount: 3, retainedBulletCount: 3, protectedRetiredBulletCount: 1,
        archivePath: null, preservationVerified: true });
      expect(preview.archivedBulletIds).toEqual(["b-retired", "b-deprecated", "b-maturity-deprecated"]);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(before);
    });
  });

  it.serial("archives the complete exact original and changes only the selected bullet positions", async () => {
    await withArchiveFixture(async (env, original, state) => {
      const originalConfig = await fs.readFile(env.configPath, "utf8");
      const archived = await archiveRetiredPlaybook(env.playbookPath);
      expect(archived.changed).toBe(true);
      expect(archived.archivePath).toContain(".archive.retired.");
      expect(await fs.readFile(archived.archivePath!, "utf8")).toBe(original);
      expect(archived.sha256Before).toBe(createHash("sha256").update(original).digest("hex"));
      const active = await fs.readFile(env.playbookPath, "utf8");
      expect(archived.sha256After).toBe(createHash("sha256").update(active).digest("hex"));
      expect(yaml.parse(active)).toEqual({ ...state, bullets: [state.bullets[1], state.bullets[4], state.bullets[5]] });
      expect(await fs.readFile(env.configPath, "utf8")).toBe(originalConfig);
      expect((await loadPlaybook(env.playbookPath)).bullets.map(bullet => bullet.id))
        .toEqual(["b-pinned-retired", "b-unused-candidate", "b-proven"]);
      const files = (await fs.readdir(env.cassMemoryDir)).sort();
      const repeated = await archiveRetiredPlaybook(env.playbookPath);
      expect(repeated).toMatchObject({ changed: false, wouldChange: false, archivedBulletCount: 0,
        protectedRetiredBulletCount: 1, archivePath: null });
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(active);
      expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(files);
      expect(await fs.readFile(archived.archivePath!, "utf8")).toBe(original);
    });
  });

  it.serial("keeps a same-ID active record when a distinct legacy retired record is archived", async () => {
    await withArchiveFixture(async (env, _original, state) => {
      state.bullets[4].id = state.bullets[0].id;
      const original = yaml.stringify(state, { aliasDuplicateObjects: false });
      await fs.writeFile(env.playbookPath, original);
      const archived = await archiveRetiredPlaybook(env.playbookPath);
      expect(await fs.readFile(archived.archivePath!, "utf8")).toBe(original);
      const surviving = yaml.parse(await fs.readFile(env.playbookPath, "utf8")).bullets;
      expect(surviving.filter((bullet: any) => bullet.id === "b-retired")).toEqual([state.bullets[4]]);
    });
  });

  it.serial("recovers an over-budget source only when the complete surviving learned state fits", async () => {
    await withArchiveFixture(async (env, original, state) => {
      const active = { ...state, bullets: [state.bullets[1], state.bullets[4], state.bullets[5]] };
      const normalized = validateStoredPlaybook(active, PLAYBOOK_REPAIR_INPUT_LIMITS, "archive fixture");
      const maxNodes = measureInputUsage(normalized, PLAYBOOK_REPAIR_INPUT_LIMITS, "archive fixture").nodes + 10;
      const configuration = JSON.stringify({ embeddingModel: "none", playbookLimits: { maxNodes } });
      await fs.writeFile(env.configPath, configuration);
      await expect(loadPlaybook(env.playbookPath)).rejects.toBeInstanceOf(InputLimitError);
      const result = await archiveRetiredPlaybook(env.playbookPath);
      expect(result.changed).toBe(true);
      expect(await fs.readFile(result.archivePath!, "utf8")).toBe(original);
      expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(3);
      expect(await fs.readFile(env.configPath, "utf8")).toBe(configuration);
    });
    await withArchiveFixture(async (env, original) => {
      await fs.writeFile(env.configPath, JSON.stringify({ playbookLimits: { maxNodes: 10 } }));
      const before = (await fs.readdir(env.cassMemoryDir)).sort();
      for (const dryRun of [true, false]) {
        await expect(archiveRetiredPlaybook(env.playbookPath, { dryRun })).rejects.toThrow("remaining playbook");
      }
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(before);
    });
  });

  it.serial("rejects untrusted paths, traversal selectors and unsafe learned values without side effects", async () => {
    await withArchiveFixture(async (env, original) => {
      const foreign = path.join(env.home, "imported.yaml");
      await fs.writeFile(foreign, original);
      await expect(archiveRetiredPlaybook(foreign)).rejects.toThrow("trusted global playbook");
      const traversal = path.join(env.cassMemoryDir, "unused") + "/../playbook.yaml";
      await expect(archiveRetiredPlaybook(traversal)).rejects.toThrow("without '..'");
      await expect(recoverTrustedPlaybookLimits(traversal)).rejects.toThrow("without '..'");
      const repo = path.join(env.home, "checkout", ".cass");
      await fs.mkdir(repo, { recursive: true });
      const repoPlaybook = path.join(repo, "playbook.yaml");
      await fs.writeFile(repoPlaybook, original);
      await fs.writeFile(env.configPath, JSON.stringify({ playbookPath: repoPlaybook, playbookLimits: { maxNodes: 1_000_000 } }));
      await expect(archiveRetiredPlaybook(repoPlaybook)).rejects.toThrow("trusted global playbook");
      expect(await fs.readFile(repoPlaybook, "utf8")).toBe(original);
      await fs.writeFile(env.configPath, "{}");
      const before = (await fs.readdir(env.cassMemoryDir)).sort();
      for (const bad of [original + "unsafe: 9007199254740993\n", original + "cycle: &cycle [*cycle]\n",
        original + "coercive: { 12: value }\n", original + "ambiguous: { key: one, key: two }\n"]) {
        await fs.writeFile(env.playbookPath, bad);
        await expect(archiveRetiredPlaybook(env.playbookPath)).rejects.toThrow();
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(bad);
        expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(before);
      }
    });
  });

  it.serial("requires a complete durable archive before replacement and retains interrupted copies", async () => {
    for (const failure of ["archive-write", "archive-flush", "stage-write", "rename"] as const) {
      await withArchiveFixture(async (env, original) => {
        let injected = false;
        const interruptOpen = rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
          const handle = await realOpen(...args);
          const target = String(args[0]);
          if (args[1] === "wx" && (
            (failure === "archive-write" && target.includes(".archive.retired.")) ||
            (failure === "stage-write" && target.includes(".archive.") && target.endsWith(".tmp")))) {
            const writeFile = handle.writeFile.bind(handle);
            rememberSpy(spyOn(handle, "writeFile").mockImplementation(async () => {
              injected = true;
              await writeFile(Buffer.from("partial interrupted write"));
              throw new Error(`injected ${failure}`);
            }));
          } else if (failure === "archive-flush" && target === env.cassMemoryDir) {
            rememberSpy(spyOn(handle, "sync").mockImplementation(async () => {
              injected = true;
              throw new Error("injected archive-flush");
            }));
          }
          return handle;
        }));
        const interruptRename = rememberSpy(spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
          if (failure === "rename" && String(args[1]) === env.playbookPath) {
            injected = true;
            throw new Error("injected rename");
          }
          return realRename(...args);
        }));
        await expect(archiveRetiredPlaybook(env.playbookPath)).rejects.toThrow(`injected ${failure}`);
        interruptOpen.mockRestore();
        interruptRename.mockRestore();
        expect(injected).toBe(true);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
        const files = await fs.readdir(env.cassMemoryDir);
        const archives = files.filter(entry => entry.includes(".archive.retired."));
        expect(archives).toHaveLength(1);
        expect(files.filter(entry => entry.endsWith(".tmp"))).toHaveLength(0);
        const snapshot = await fs.readFile(path.join(env.cassMemoryDir, archives[0]), "utf8");
        expect(snapshot).toBe(failure === "archive-write" ? "partial interrupted write" : original);
      });
    }
  });

  it.serial("detects a changed source or policy after creating the archive and preserves the external edit", async () => {
    for (const edit of ["playbook", "limits"] as const) {
      await withArchiveFixture(async (env, original) => {
        const configuration = JSON.stringify({ playbookLimits: { maxNodes: 1000 }, externalEdit: true });
        let writes = 0;
        const interference = rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
          if (args[1] === "wx" && String(args[0]).includes(".archive.") && String(args[0]).endsWith(".tmp")) {
            writes++;
            await realWriteFile(edit === "playbook" ? env.playbookPath : env.configPath,
              edit === "playbook" ? original + "\n# concurrent edit\n" : configuration);
          }
          return realOpen(...args);
        }));
        await expect(archiveRetiredPlaybook(env.playbookPath)).rejects.toThrow("changed during archival");
        interference.mockRestore();
        expect(writes).toBe(1);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(edit === "playbook" ? original + "\n# concurrent edit\n" : original);
        if (edit === "limits") expect(await fs.readFile(env.configPath, "utf8")).toBe(configuration);
        const archive = (await fs.readdir(env.cassMemoryDir)).find(entry => entry.includes(".archive.retired."))!;
        expect(await fs.readFile(path.join(env.cassMemoryDir, archive), "utf8")).toBe(original);
      });
    }
  });

  it.serial("reports a final directory flush failure without hiding the installed active state or its original archive", async () => {
    await withArchiveFixture(async (env, original, state) => {
      let flushes = 0;
      const failure = rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        if (String(args[0]) === env.cassMemoryDir) {
          const sync = handle.sync.bind(handle);
          rememberSpy(spyOn(handle, "sync").mockImplementation(async () => {
            if (++flushes === 2) throw new Error("injected final archive directory flush");
            await sync();
          }));
        }
        return handle;
      }));
      await expect(archiveRetiredPlaybook(env.playbookPath)).rejects.toThrow("Archived playbook installed, but final directory flush failed; verified original archive");
      failure.mockRestore();
      expect(flushes).toBe(2);
      const archive = (await fs.readdir(env.cassMemoryDir)).find(entry => entry.includes(".archive.retired."))!;
      expect(await fs.readFile(path.join(env.cassMemoryDir, archive), "utf8")).toBe(original);
      expect(yaml.parse(await fs.readFile(env.playbookPath, "utf8")))
        .toEqual({ ...state, bullets: [state.bullets[1], state.bullets[4], state.bullets[5]] });
      expect((await loadPlaybook(env.playbookPath)).bullets).toHaveLength(3);
      const retry = await archiveRetiredPlaybook(env.playbookPath);
      expect(retry.changed).toBe(false);
      expect((await fs.readdir(env.cassMemoryDir)).filter(entry => entry.includes(".archive.retired."))).toHaveLength(1);
    });
  });

  it.serial("refuses archival until an applied pending reflection and its queued feedback finish", async () => {
    await withArchiveFixture(async (env) => {
      const repoPath = path.join(env.home, "project", ".cass", "playbook.yaml");
      await savePlaybook(createEmptyPlaybook(), repoPath);
      const logPath = getProcessedLogPath();
      const sessionPath = path.join(env.home, "pending-session.jsonl");
      const recoveredEvidenceKey = "te1:" + "b".repeat(64);
      const pending: NonNullable<ProcessedEntry["pendingOutcomes"]>[number] = {
        id: "outcome-before-archival", sessionId: sessionPath, outcome: "success",
        rulesUsed: ["b-retired"], recordedAt: timestamp, workspace: env.home,
        globalPlaybookPath: env.playbookPath, path: path.join(env.cassMemoryDir, "outcomes.jsonl"),
        ruleTargets: [{ ruleId: "b-retired", playbookPath: env.playbookPath }],
        autoGraded: true,
        transcriptEvidence: [{ ruleId: "b-retired", recordKeys: [recoveredEvidenceKey] }],
      };
      const entry: ProcessedEntry = { sessionPath, processedAt: timestamp, deltasGenerated: 1, pendingOutcomes: [pending] };
      const interruption = rememberSpy(spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
        if (String(args[1]) === repoPath) throw new Error("injected pending repository replacement");
        return realRename(...args);
      }));
      await withLock(env.playbookPath, async () => {
        const transaction = await ReflectionCommit.create(env.playbookPath, logPath, [entry], { sessionsProcessed: 1 });
        await transaction.savePlaybook(await transaction.loadPlaybook(env.playbookPath), env.playbookPath);
        await transaction.savePlaybook(await transaction.loadPlaybook(repoPath), repoPath);
        await expect(transaction.commit()).rejects.toThrow("pending repository replacement");
      });
      interruption.mockRestore();
      const committedGlobal = await fs.readFile(env.playbookPath, "utf8");
      const journalPath = reflectionCommitPendingPath(env.playbookPath);
      const journal = await fs.readFile(journalPath, "utf8");
      for (const dryRun of [true, false]) {
        await expect(archiveRetiredPlaybook(env.playbookPath, { dryRun })).rejects.toThrow(/pending|queued/i);
      }
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(committedGlobal);
      expect(await fs.readFile(journalPath, "utf8")).toBe(journal);
      expect((await fs.readdir(env.cassMemoryDir)).some(entry => entry.includes(".archive."))).toBe(false);

      await recoverReflectionCommit(env.playbookPath);
      await expect(archiveRetiredPlaybook(env.playbookPath)).rejects.toThrow(/pending|queued/i);
      const feedback = await applyOutcomeFeedback(pending, createTestConfig({ playbookPath: env.playbookPath }), env.home);
      expect(feedback).toEqual({ applied: 1, missing: [] });
      const log = new ProcessedLog(logPath);
      await log.acknowledgeOutcomes([{ sessionPath, outcomeIds: [pending.id!] }], { requireExists: true });
      const beforeArchive = await fs.readFile(env.playbookPath, "utf8");
      const archived = await archiveRetiredPlaybook(env.playbookPath);
      expect(archived.changed).toBe(true);
      expect(await fs.readFile(archived.archivePath!, "utf8")).toBe(beforeArchive);
      const history = yaml.parse(beforeArchive).bullets.find((bullet: any) => bullet.id === "b-retired");
      expect(history.feedbackEvents.some((event: any) => event.outcomeId === pending.id)).toBe(true);
      expect(history.state).toBe("retired");
      expect(history.feedbackEvents.find((event: any) => event.outcomeId === pending.id))
        .toMatchObject({ transcriptEvidenceKeys: [recoveredEvidenceKey] });
    });
  });
});

describe("trusted local playbook repair: filesystem targets", () => {
  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt("rejects a final symlink and preserves its target", async () => {
    await withFixture(async (fixture) => {
      const link = path.join(fixture.directory, "linked.yaml");
      await fs.symlink(fixture.file, link);
      await expect(repairPlaybookEmbeddings(link)).rejects.toThrow("regular local file");
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(fixture.file)).toEqual(fixture.original);
      expect((await fs.readdir(fixture.directory)).sort()).toEqual(["linked.yaml", "playbook.yaml"]);
    });
  });

  it("rejects hard links without changing either name", async () => {
    await withFixture(async (fixture) => {
      const link = path.join(fixture.directory, "hard-link.yaml");
      await fs.link(fixture.file, link);
      await expect(repairPlaybookEmbeddings(fixture.file)).rejects.toThrow("hard links");
      expect(await fs.readFile(fixture.file)).toEqual(fixture.original);
      expect(await fs.readFile(link)).toEqual(fixture.original);
      expect((await fs.readdir(fixture.directory)).sort()).toEqual(["hard-link.yaml", "playbook.yaml"]);
    });
  });

  posixIt("rejects a FIFO without waiting for a writer", async () => {
    await withTempDir("playbook-repair-fifo", async (directory) => {
      const file = path.join(directory, "playbook.yaml");
      const result = spawnSync("mkfifo", [file], { encoding: "utf8", timeout: 5000 });
      expect(result.status).toBe(0);
      await expect(repairPlaybookEmbeddings(file)).rejects.toThrow("regular local file");
      expect((await fs.lstat(file)).isFIFO()).toBe(true);
      expect(await fs.readdir(directory)).toEqual(["playbook.yaml"]);
    });
  });

  it("rejects a directory without creating a playbook or leaving a lock", async () => {
    await withTempDir("playbook-repair-directory", async (directory) => {
      const target = path.join(directory, "playbook.yaml");
      await fs.mkdir(target);
      await expect(repairPlaybookEmbeddings(target)).rejects.toThrow("regular local file");
      expect(await fs.readdir(target)).toEqual([]);
      expect(await fs.readdir(directory)).toEqual(["playbook.yaml"]);
    });
  });
});

type Fault =
  | "backup-create" | "backup-write" | "backup-sync" | "backup-verify"
  | "directory-sync" | "temporary-create" | "temporary-write"
  | "temporary-sync" | "temporary-verify";

function injectIoFailure(fault: Fault, directory: string): () => number {
  let failures = 0;
  const fail = () => {
    failures++;
    throw new Error("injected " + fault);
  };
  rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const opened = String(args[0]);
    const creating = args[1] === "wx";
    const backup = opened.includes(".backup.strip-embeddings.");
    const temporary = opened.includes(".repair.") && opened.endsWith(".tmp");
    if (creating && ((backup && fault === "backup-create") || (temporary && fault === "temporary-create"))) {
      fail();
    }
    if (!creating && ((backup && fault === "backup-verify") || (temporary && fault === "temporary-verify"))) {
      failures++;
      await realWriteFile(opened, backup ? "corrupt-backup" : "corrupt-temporary");
    }
    const handle: FileHandle = await realOpen(...args);
    if (creating && ((backup && fault === "backup-write") || (temporary && fault === "temporary-write"))) {
      rememberSpy(spyOn(handle, "writeFile").mockImplementation(async () => {
        await handle.write(Buffer.from(backup ? "partial-backup" : "partial-temporary"));
        fail();
      }));
    }
    if ((creating && ((backup && fault === "backup-sync") || (temporary && fault === "temporary-sync"))) ||
        (opened === directory && fault === "directory-sync")) {
      rememberSpy(spyOn(handle, "sync").mockImplementation(async () => fail()));
    }
    return handle;
  }));
  return () => failures;
}

describe("trusted local playbook repair: transactional failures", () => {
  const faults: Fault[] = [
    "backup-create", "backup-write", "backup-sync", "backup-verify",
    "temporary-create", "temporary-write", "temporary-sync", "temporary-verify",
  ];
  if (process.platform !== "win32") faults.push("directory-sync");

  for (const fault of faults) {
    it("preserves the source and cleans staged files after " + fault + " fails", async () => {
      await withFixture(async (fixture) => {
        const failures = injectIoFailure(fault, fixture.directory);
        const failure = await captureRepairFailure(fixture.file);
        expect(failures()).toBe(1);
        expect(failure.message).toContain("Repair aborted");
        expect(await fs.readFile(fixture.file)).toEqual(fixture.original);
        if (fault === "backup-create") {
          await expectNoChanges(fixture);
          return;
        }
        const backup = await getOnlyBackup(fixture.directory);
        if (fault === "backup-write") {
          expect(await fs.readFile(backup, "utf8")).toBe("partial-backup");
        } else if (fault === "backup-verify") {
          expect(await fs.readFile(backup, "utf8")).toBe("corrupt-backup");
        } else {
          expect(await fs.readFile(backup)).toEqual(fixture.original);
        }
        expect(failure.message).toContain(backup);
        expect(failure.message).toContain(
          fault.startsWith("temporary-") ? "verified original backup" : "backup file (may be incomplete)",
        );
      });
    });
  }

  it("retains a verified original backup and source when replacement rename fails", async () => {
    await withFixture(async (fixture) => {
      let attempts = 0;
      rememberSpy(spyOn(fs, "rename").mockImplementation(async (from, to) => {
        attempts++;
        expect(String(from)).toContain(".repair.");
        expect(String(to)).toBe(fixture.file);
        throw new Error("injected replacement failure");
      }));
      const failure = await captureRepairFailure(fixture.file);
      expect(attempts).toBe(1);
      expect(failure.message).toContain("injected replacement failure");
      expect(failure.message).toContain("verified original backup");
      expect(await fs.readFile(fixture.file)).toEqual(fixture.original);
      expect(await fs.readFile(await getOnlyBackup(fixture.directory))).toEqual(fixture.original);
    });
  });

  const posixIt = process.platform === "win32" ? it.skip : it;
  posixIt("reports installation accurately if the final directory flush fails", async () => {
    await withFixture(async (fixture) => {
      let directoryFlushes = 0;
      rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await realOpen(...args);
        if (String(args[0]) === fixture.directory) {
          const sync = handle.sync.bind(handle);
          rememberSpy(spyOn(handle, "sync").mockImplementation(async () => {
            if (++directoryFlushes === 2) throw new Error("injected final directory flush");
            await sync();
          }));
        }
        return handle;
      }));
      const failure = await captureRepairFailure(fixture.file);
      expect(directoryFlushes).toBe(2);
      expect(failure.message).toContain("Repaired file installed, but final directory flush failed");
      expect(failure.message).toContain("verified original backup");
      const installed = await loadPlaybook(fixture.file);
      expect(installed.bullets).toHaveLength(3);
      expect(installed.bullets.every((bullet) => bullet.embedding === undefined)).toBe(true);
      expect(await fs.readFile(await getOnlyBackup(fixture.directory))).toEqual(fixture.original);
    });
  });

  it("refuses to overwrite a non-cooperating writer's edit after the backup", async () => {
    await withFixture(async (fixture) => {
      const changed = Buffer.concat([fixture.original, Buffer.from("\n# External writer added this.\n")]);
      let edits = 0;
      rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (args[1] === "wx" && String(args[0]).includes(".repair.")) {
          edits++;
          await realWriteFile(fixture.file, changed);
        }
        return realOpen(...args);
      }));
      const failure = await captureRepairFailure(fixture.file);
      expect(edits).toBe(1);
      expect(failure.message).toContain("Playbook changed during repair");
      expect(await fs.readFile(fixture.file)).toEqual(changed);
      expect(await fs.readFile(await getOnlyBackup(fixture.directory))).toEqual(fixture.original);
    });
  });

  it("detects replacement of the source inode even when its bytes are identical", async () => {
    await withFixture(async (fixture) => {
      const before = await fs.stat(fixture.file);
      let replacements = 0;
      rememberSpy(spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (args[1] === "wx" && String(args[0]).includes(".repair.")) {
          replacements++;
          const alternate = path.join(fixture.directory, "external.yaml");
          await realWriteFile(alternate, fixture.original);
          await realRename(alternate, fixture.file);
        }
        return realOpen(...args);
      }));
      const failure = await captureRepairFailure(fixture.file);
      expect(replacements).toBe(1);
      expect(failure.message).toContain("Playbook changed during repair");
      expect((await fs.stat(fixture.file)).ino).not.toBe(before.ino);
      expect(await fs.readFile(fixture.file)).toEqual(fixture.original);
      expect(await fs.readFile(await getOnlyBackup(fixture.directory))).toEqual(fixture.original);
    });
  });
});
