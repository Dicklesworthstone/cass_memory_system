import crypto from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolvePlaybookInputLimits, resolvePlaybookStoragePath } from "./config.js";
import {
  assertInputLimits, assertTextSize, formatValidationIssues, InputLimitError,
  parseJsonInput, PLAYBOOK_INPUT_LIMITS,
} from "./input-limits.js";
import { withLock } from "./lock.js";
import {
  createEmptyPlaybook, loadPlaybook as loadStoredPlaybook, savePlaybook as saveStoredPlaybook,
} from "./playbook.js";
import { ProcessedLog, PROCESSED_LOG_RECOVERY_MAX_BYTES, type ProcessedLogReadBudget } from "./tracking.js";
import { type Playbook, type ProcessedEntry, ProcessedEntrySchema } from "./types.js";
import { atomicWrite, canonicalStoragePath, ensureDurableDirectory, expandPath, fileExists, formatRemoteSessionReference, parseRemoteSessionReference, resolveGlobalDir, syncDirectory } from "./utils.js";

const PROCESSED_LOG_FILENAME = /^(global|remote|ws-[a-f0-9]{8})\.processed\.log$/;

/** Journal limits do not relax the limits on any individual playbook. */
export const REFLECTION_COMMIT_LIMITS = Object.freeze({
  maxTargets: 64,
  maxManifestBytes: PLAYBOOK_INPUT_LIMITS.maxBytes,
  maxPendingManifestBytes: 64 * 1024 * 1024,
  maxStagedBytes: 256 * 1024 * 1024,
  maxCleanupEntries: 1024,
});

const ManifestSchema = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  owner: z.string().min(1).max(4096),
  logPath: z.string().min(1).max(4096),
  sessionsProcessed: z.number().int().nonnegative(),
  entries: z.array(ProcessedEntrySchema).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength),
  targets: z.array(z.object({
    path: z.string().min(1).max(4096),
    file: z.string().regex(/^target-(0|[1-9]\d*)\.yaml$/).max(32),
    beforeSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    afterSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).min(1).max(REFLECTION_COMMIT_LIMITS.maxTargets),
}).strict();

type Manifest = z.infer<typeof ManifestSchema>;
type Target = Manifest["targets"][number];
type Receipt = { owner: string; id: string };

export interface RecoveredReflectionCommit {
  id: string;
  logPath: string;
  sessionsProcessed: number;
}

/** A model-phase outcome became stale before its draft could be published. */
export class PendingOutcomeTargetError extends Error {
  constructor(readonly ruleId: string, readonly playbookPath: string, detail: string) {
    super(`Pending outcome rule ${ruleId} ${detail} in ${playbookPath}; `
      + "retry reflection against the current rules. No reflection commit was published.");
    this.name = "PendingOutcomeTargetError";
  }
}

/** Lets privacy boundaries preserve recovery guidance without copying paths. */
export class PendingReflectionCommitError extends Error {
  constructor(targetPath: string, owner: string, pendingPath: string) {
    super(`Cannot modify ${targetPath}: a pending reflection commit requires recovery. `
      + `Run cm reflect with global playbook ${owner}, then retry this operation. `
      + `Current data and the pending commit were preserved: ${pendingPath}`);
    this.name = "PendingReflectionCommitError";
  }
}

function canonicalSessionAddress(address: string): string {
  const trimmed = address.trim();
  if (!trimmed) throw new Error("Reflection commit paths must not be empty");
  const remote = parseRemoteSessionReference(trimmed);
  return remote
    ? formatRemoteSessionReference(remote.host, remote.sessionPath)
    : path.resolve(expandPath(trimmed));
}

function sha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function reflectionCommitPendingPath(globalPath: string): string {
  const key = sha256(Buffer.from(canonicalStoragePath(globalPath)));
  return canonicalStoragePath(path.join(resolveGlobalDir(), "reflections", "commits", `${key}.pending.json`));
}

function stageDirectory(owner: string, id: string): string {
  const pending = reflectionCommitPendingPath(owner);
  return path.join(path.dirname(pending), `${path.basename(pending, ".pending.json")}.${id}.stage`);
}

/** Read exact bytes, including a limit check if the opened file grows. */
async function readBytes(
  file: string,
  options: { privateFile?: boolean; missingOk?: boolean; maxBytes?: number } = {},
): Promise<Buffer | null> {
  const limit = options.maxBytes ?? PLAYBOOK_INPUT_LIMITS.maxBytes;
  const flags = constants.O_RDONLY | constants.O_NONBLOCK
    | (options.privateFile ? (constants.O_NOFOLLOW ?? 0) : 0);
  let handle;
  try {
    if (options.privateFile) {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected a regular reflection recovery file: ${file}`);
    }
    handle = await fs.open(file, flags);
  } catch (error: any) {
    if (options.missingOk && error?.code === "ENOENT" && !(await fileExists(file))) return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new InputLimitError(file, "expected a regular file");
    if (stat.size > limit) {
      throw new InputLimitError(file, `maximum file size is ${limit} bytes`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit) {
        throw new InputLimitError(file, `maximum file size is ${limit} bytes`);
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

function validateManifest(raw: unknown, owner: string): Manifest {
  const source = reflectionCommitPendingPath(owner);
  assertInputLimits(raw, PLAYBOOK_INPUT_LIMITS, source);
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid reflection commit: ${formatValidationIssues(parsed.error)}`);
  const manifest = parsed.data;
  if (manifest.owner !== owner || manifest.owner !== canonicalStoragePath(manifest.owner)) {
    throw new Error("Reflection commit belongs to a different global playbook");
  }
  const reflectionsDirectory = path.dirname(path.dirname(source));
  if (manifest.logPath !== canonicalStoragePath(manifest.logPath)
    || path.dirname(manifest.logPath) !== reflectionsDirectory
    || !PROCESSED_LOG_FILENAME.test(path.basename(manifest.logPath))) {
    throw new Error("Reflection commit has an invalid processed-log destination");
  }
  const targetPaths = new Set<string>();
  const files = new Set<string>();
  for (const target of manifest.targets) {
    const journalRelative = path.relative(path.dirname(source), target.path);
    if (target.path !== canonicalStoragePath(target.path) || target.path === manifest.logPath
      || (!journalRelative.startsWith(`..${path.sep}`) && journalRelative !== ".." && !path.isAbsolute(journalRelative))) {
      throw new Error("Reflection commit has an invalid playbook destination");
    }
    if (targetPaths.has(target.path) || files.has(target.file)) throw new Error("Reflection commit has duplicate targets");
    targetPaths.add(target.path);
    files.add(target.file);
  }
  if (!targetPaths.has(owner)) throw new Error("Reflection commit must include its global playbook");
  if (manifest.sessionsProcessed > manifest.entries.length
    || manifest.entries.some(entry => entry.sessionPath !== canonicalSessionAddress(entry.sessionPath))) {
    throw new Error("Reflection commit has invalid session records");
  }
  return manifest;
}

async function readManifest(owner: string): Promise<Manifest | null> {
  const pending = reflectionCommitPendingPath(owner);
  const bytes = await readBytes(pending, { privateFile: true, missingOk: true });
  if (bytes === null) return null;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return validateManifest(parseJsonInput(text, PLAYBOOK_INPUT_LIMITS, pending), owner);
}

function receiptMatches(playbook: unknown, expected: Receipt): boolean {
  if (!playbook || typeof playbook !== "object" || !("metadata" in playbook)
    || !playbook.metadata || typeof playbook.metadata !== "object") return false;
  const receipt = (playbook.metadata as Record<string, unknown>).reflectionCommit;
  return !!receipt && typeof receipt === "object"
    && (receipt as Receipt).owner === expected.owner && (receipt as Receipt).id === expected.id;
}

async function verifyStageDirectory(manifest: Pick<Manifest, "owner" | "id">): Promise<string> {
  const directory = stageDirectory(manifest.owner, manifest.id);
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Reflection commit stage is not a private directory");
  return directory;
}

async function readPayload(manifest: Manifest, target: Target): Promise<Buffer> {
  const directory = await verifyStageDirectory(manifest);
  const file = path.join(directory, target.file);
  // Staging does not change provenance: a repository payload retains the
  // strict repository ceilings, while a trusted global payload uses the
  // operator's current bounded settings for its original destination.
  const limits = await resolvePlaybookInputLimits(target.path);
  const bytes = (await readBytes(file, { privateFile: true, maxBytes: limits.maxBytes }))!;
  if (sha256(bytes) !== target.afterSha256) throw new Error(`Reflection commit payload checksum mismatch: ${target.path}`);
  const playbook = await loadStoredPlaybook(file, { limitsSourcePath: target.path });
  if (!receiptMatches(playbook, manifest)) throw new Error(`Reflection commit payload has the wrong receipt: ${target.path}`);
  return bytes;
}

async function targetState(manifest: Manifest, target: Target): Promise<"apply" | "applied"> {
  const limits = await resolvePlaybookInputLimits(target.path);
  const bytes = await readBytes(target.path, { missingOk: true, maxBytes: limits.maxBytes });
  const hash = bytes === null ? null : sha256(bytes);
  if (hash === target.afterSha256) return "applied";
  if (bytes !== null && receiptMatches(await loadStoredPlaybook(target.path), manifest)) return "applied";
  if (hash === target.beforeSha256) return "apply";
  throw new Error(
    `Reflection commit ${manifest.id} cannot replace a playbook changed since preparation: ${target.path}. `
    + `Current data and the pending commit were preserved. Resolve the conflict, then retry cm reflect.`,
  );
}

/** Validate every payload and live precondition before writing any playbook. */
async function preflight(manifest: Manifest): Promise<void> {
  let total = 0;
  for (const target of manifest.targets) {
    total += (await readPayload(manifest, target)).length;
    if (total > REFLECTION_COMMIT_LIMITS.maxStagedBytes) {
      throw new InputLimitError(reflectionCommitPendingPath(manifest.owner), "reflection commit staged-byte limit exceeded");
    }
    await targetState(manifest, target);
  }
}

async function withRepositoryLocks<T>(
  manifest: Manifest,
  operation: () => Promise<T>,
  readDependencies: string[] = [],
): Promise<T> {
  const repositories = [...new Set([...manifest.targets.map(target => target.path), ...readDependencies])]
    .filter(target => target !== manifest.owner).sort();
  const acquire = (index: number): Promise<T> => index === repositories.length
    ? operation() : withLock(repositories[index], () => acquire(index + 1));
  return acquire(0);
}

async function clearCommit(manifest: Manifest): Promise<void> {
  // The ledger acknowledgement makes missing stage files safe on restart.
  // Keep the manifest until cleanup succeeds, preventing an unbounded trail
  // of abandoned snapshots if storage refuses deletion.
  const directory = stageDirectory(manifest.owner, manifest.id);
  try {
    await verifyStageDirectory(manifest);
    await fs.rm(directory, { recursive: true, force: true });
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  const pending = reflectionCommitPendingPath(manifest.owner);
  await syncDirectory(path.dirname(pending));
  await fs.unlink(pending);
  await syncDirectory(path.dirname(pending));
}

async function syncFileAndParents(
  file: string, privateFile = false, maxBytes = PLAYBOOK_INPUT_LIMITS.maxBytes,
): Promise<void> {
  // A replacement can be visible after its directory flush failed. Reflush
  // both pending intent and already-applied targets before trusting them.
  if (privateFile) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected a regular reflection recovery file: ${file}`);
  }
  const handle = await fs.open(file, constants.O_RDWR | constants.O_NONBLOCK
    | (privateFile ? (constants.O_NOFOLLOW ?? 0) : 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new InputLimitError(file, "expected a bounded regular playbook");
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  await ensureDurableDirectory(path.dirname(file));
}

/** Some Bun versions defer opening the directory until the first read. Keep
 * that read inside the missing-directory check, separate from processing entries. */
async function* optionalDirectoryEntries(directory: string) {
  let started = false;
  try {
    for await (const entry of await fs.opendir(directory)) {
      started = true;
      yield entry;
    }
  } catch (error: any) {
    if (started || error?.code !== "ENOENT" || await fileExists(directory)) throw error;
  }
}

interface PlaybookWrite {
  path: string;
  replacement: unknown;
}

/**
 * Callers hold every destination lock. The shared journal directory finds
 * repository targets even when another global playbook prepared their commit.
 * Private staging files cannot be live targets (validateManifest enforces it).
 */
async function assertPlaybookWritesAllowed(writes: PlaybookWrite[], recovering?: Receipt): Promise<void> {
  if (!writes.length) return;
  const directory = path.dirname(reflectionCommitPendingPath(writes[0]!.path));
  const destinations = new Map(writes.map(write => [canonicalStoragePath(write.path), write.replacement]));
  for (const target of destinations.keys()) {
    const relative = path.relative(directory, target);
    if (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) {
      destinations.delete(target);
    }
  }
  if (!destinations.size) return;

  let examined = 0;
  let remainingManifestBytes = REFLECTION_COMMIT_LIMITS.maxPendingManifestBytes;
  const ledgerBudget = { remainingBytes: PROCESSED_LOG_RECOVERY_MAX_BYTES };
  for await (const entry of optionalDirectoryEntries(directory)) {
    if (++examined > REFLECTION_COMMIT_LIMITS.maxCleanupEntries) {
      throw new InputLimitError(directory, "pending reflection write check exceeds the journal directory entry limit");
    }
    if (!/^[a-f0-9]{64}\.pending\.json$/.test(entry.name)) continue;
    const pending = path.join(directory, entry.name);
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`Expected a regular reflection recovery file: ${pending}`);
    }
    if (remainingManifestBytes <= 0) {
      throw new InputLimitError(directory, "pending reflection write check exceeds the manifest byte limit");
    }
    const bytes = await readBytes(pending, { privateFile: true, missingOk: true,
      maxBytes: Math.min(REFLECTION_COMMIT_LIMITS.maxManifestBytes, remainingManifestBytes) });
    if (bytes === null) continue; // An acknowledged commit may have finished cleanup.
    remainingManifestBytes -= bytes.length;
    const raw = parseJsonInput(new TextDecoder("utf-8", { fatal: true }).decode(bytes), PLAYBOOK_INPUT_LIMITS, pending);
    if (!raw || typeof raw !== "object" || !("owner" in raw) || typeof raw.owner !== "string") {
      throw new Error(`Invalid reflection commit owner: ${pending}`);
    }
    const manifest = validateManifest(raw, raw.owner);
    if (reflectionCommitPendingPath(manifest.owner) !== pending) {
      throw new Error(`Reflection commit filename does not match its owner: ${pending}`);
    }
    if (recovering?.owner === manifest.owner && recovering.id === manifest.id) continue;
    const affected = manifest.targets.filter(target => destinations.has(target.path));
    if (!affected.length) continue;

    // A visible ACK can follow a failed flush. Confirm and flush it under its
    // own lock before permitting a replacement that drops the target receipt.
    const acknowledged = await withLock(manifest.logPath, async () => {
      const log = new ProcessedLog(manifest.logPath);
      await log.load({ budget: ledgerBudget });
      if (!log.hasCommittedBatch(manifest.owner, manifest.id)) return false;
      await syncFileAndParents(manifest.logPath, true, PROCESSED_LOG_RECOVERY_MAX_BYTES);
      return true;
    });
    if (acknowledged) continue;
    for (const target of affected) {
      if (await targetState(manifest, target) === "applied"
        && receiptMatches(destinations.get(target.path), manifest)) continue;
      throw new PendingReflectionCommitError(target.path, manifest.owner, pending);
    }
  }
}

/** Check a proposed full playbook replacement while holding its destination lock. */
export async function assertPlaybookWriteAllowed(filePath: string, replacement: unknown): Promise<void> {
  await assertPlaybookWritesAllowed([{ path: filePath, replacement }]);
}

/** Caller holds the global lock and, unless already acknowledged, every target lock. */
async function finishCommit(manifest: Manifest, preflighted = false): Promise<RecoveredReflectionCommit> {
  const log = new ProcessedLog(manifest.logPath);
  await log.load({ budget: { remainingBytes: PROCESSED_LOG_RECOVERY_MAX_BYTES } });
  if (!log.hasCommittedBatch(manifest.owner, manifest.id)) {
    // An earlier publish may have renamed the journal before its directory
    // sync failed. Recovery must make that intent durable before another
    // crash can leave live replacements without their recovery record.
    await syncFileAndParents(reflectionCommitPendingPath(manifest.owner), true);
    if (!preflighted) {
      await preflight(manifest);
      await assertPlaybookWritesAllowed(manifest.targets.map(target => ({
        path: target.path, replacement: { metadata: { reflectionCommit: { owner: manifest.owner, id: manifest.id } } },
      })), manifest);
    }
    // Replacements precede repository retirements, including cross-layer merges.
    const targets = [...manifest.targets].sort((a, b) =>
      a.path === manifest.owner ? -1 : b.path === manifest.owner ? 1 : a.path.localeCompare(b.path));
    for (const target of targets) {
      if (await targetState(manifest, target) === "applied") {
        const limits = await resolvePlaybookInputLimits(target.path);
        await syncFileAndParents(target.path, false, limits.maxBytes);
        continue;
      }
      const bytes = await readPayload(manifest, target);
      await atomicWrite(target.path, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    }
  }
  // A visible ACK may have survived a failed flush. Duplicate acknowledgement
  // flushes the existing record before the only recovery copy is removed.
  await log.appendCommittedBatch(manifest.owner, manifest.id, manifest.entries);
  if (log.getPendingOutcomeEntries(manifest.owner).length) {
    await registerPendingOutcomeLog(manifest.owner, manifest.logPath, { skipGlobalLock: true });
  }
  await clearCommit(manifest);
  return { id: manifest.id, logPath: manifest.logPath, sessionsProcessed: manifest.sessionsProcessed };
}

export async function recoverReflectionCommit(
  globalPath: string,
  options: { dryRun?: boolean; skipGlobalLock?: boolean } = {},
): Promise<RecoveredReflectionCommit | null> {
  const owner = await resolvePlaybookStoragePath(globalPath);
  if (await readManifest(owner) === null) return null;
  if (options.dryRun) {
    throw new Error(`A pending reflection commit requires recovery. Run cm reflect without --dry-run first: ${reflectionCommitPendingPath(owner)}`);
  }
  const recover = async () => {
    const manifest = await readManifest(owner);
    if (!manifest) return null;
    const log = new ProcessedLog(manifest.logPath);
    await log.load({ budget: { remainingBytes: PROCESSED_LOG_RECOVERY_MAX_BYTES } });
    if (log.hasCommittedBatch(owner, manifest.id)) return finishCommit(manifest);
    return withRepositoryLocks(manifest, () => finishCommit(manifest));
  };
  return options.skipGlobalLock ? recover() : withLock(owner, recover);
}

export const PENDING_OUTCOME_LIMITS = Object.freeze({
  maxLogs: 256,
  maxRegistryBytes: 1024 * 1024,
  maxDiscoveryEntries: 1024,
  maxReadBytes: PROCESSED_LOG_RECOVERY_MAX_BYTES,
});

const OutcomeRegistrySchema = z.object({
  version: z.literal(1),
  owner: z.string().min(1).max(4096),
  bootstrapped: z.boolean(),
  logs: z.array(z.string().min(1).max(4096)).max(PENDING_OUTCOME_LIMITS.maxLogs),
}).strict();
type OutcomeRegistry = z.infer<typeof OutcomeRegistrySchema>;

export function pendingOutcomeRegistryPath(globalPath: string): string {
  return reflectionCommitPendingPath(globalPath).replace(/\.pending\.json$/, ".outcome-queues.json");
}

function validateOutcomeLogPath(owner: string, logPath: string): string {
  const canonical = canonicalStoragePath(logPath);
  const directory = path.dirname(path.dirname(reflectionCommitPendingPath(owner)));
  if (canonical !== logPath || path.dirname(canonical) !== directory
    || !PROCESSED_LOG_FILENAME.test(path.basename(canonical))) {
    throw new Error(`Invalid pending-outcome ledger destination: ${logPath}`);
  }
  return canonical;
}

async function readOutcomeRegistry(owner: string): Promise<OutcomeRegistry | null> {
  const file = pendingOutcomeRegistryPath(owner);
  const bytes = await readBytes(file, { privateFile: true, missingOk: true,
    maxBytes: PENDING_OUTCOME_LIMITS.maxRegistryBytes });
  if (bytes === null) return null;
  const raw = parseJsonInput(new TextDecoder("utf-8", { fatal: true }).decode(bytes), PLAYBOOK_INPUT_LIMITS, file);
  return validateOutcomeRegistry(raw, owner);
}

function validateOutcomeRegistry(raw: unknown, owner: string): OutcomeRegistry {
  const registry = OutcomeRegistrySchema.parse(raw);
  if (registry.owner !== owner || canonicalStoragePath(registry.owner) !== owner) {
    throw new Error("Pending-outcome registry belongs to a different global playbook");
  }
  for (const log of registry.logs) validateOutcomeLogPath(owner, log);
  if (new Set(registry.logs).size !== registry.logs.length) throw new Error("Pending-outcome registry contains duplicate ledgers");
  return registry;
}

/**
 * Archiving must not remove a rule before a durable reflection or outcome can
 * finish using it. Callers hold the playbook lock when applying an archive;
 * previews may use this read-only check without creating locks or registries.
 * Unlike ordinary writes, retaining a commit receipt is not enough: queued
 * feedback for an archived rule would otherwise be acknowledged as missing.
 */
export async function assertPlaybookArchiveAllowed(filePath: string): Promise<void> {
  const owner = await resolvePlaybookStoragePath(filePath);
  const journalDirectory = path.dirname(reflectionCommitPendingPath(owner));
  const ledgerDirectory = path.dirname(journalDirectory);
  const logs = new Set<string>();
  const resolvedTargets = new Map<string, Promise<boolean>>();
  const referencesOwner = (file: string): Promise<boolean> => {
    let pending = resolvedTargets.get(file);
    if (pending) return pending;
    if (resolvedTargets.size >= PENDING_OUTCOME_LIMITS.maxDiscoveryEntries) {
      throw new InputLimitError(ledgerDirectory, "archive check exceeds the pending-outcome target path limit");
    }
    pending = (async () => {
      const canonical = canonicalStoragePath(file);
      if (canonical === owner) return true;
      // A final-component alias is a distinct atomic write destination, but
      // queued feedback still reads through it until that alias is replaced.
      try { return canonicalStoragePath(await fs.realpath(canonical)) === owner; }
      catch (error: any) {
        if (error?.code === "ENOENT") return false;
        throw error;
      }
    })();
    resolvedTargets.set(file, pending);
    return pending;
  };
  const hasPendingReference = async (entries: ProcessedEntry[], fallbackOwner?: string): Promise<boolean> => {
    for (const entry of entries) {
      for (const outcome of entry.pendingOutcomes ?? []) {
        const global = outcome.globalPlaybookPath ?? fallbackOwner;
        if (global && await referencesOwner(global)) return true;
        for (const target of outcome.ruleTargets ?? []) {
          if (target.playbookPath && await referencesOwner(target.playbookPath)) return true;
        }
      }
    }
    return false;
  };
  const addLog = (file: string): void => {
    if (!logs.has(file) && logs.size >= PENDING_OUTCOME_LIMITS.maxLogs) {
      throw new InputLimitError(ledgerDirectory,
        "archive check exceeds the pending-outcome ledger count; reconcile the recovery queues before archiving");
    }
    logs.add(file);
  };

  {
    let examined = 0;
    let remainingBytes = REFLECTION_COMMIT_LIMITS.maxPendingManifestBytes;
    for await (const entry of optionalDirectoryEntries(journalDirectory)) {
      if (++examined > REFLECTION_COMMIT_LIMITS.maxCleanupEntries) {
        throw new InputLimitError(journalDirectory, "archive check exceeds the journal directory entry limit");
      }
      const isManifest = /^[a-f0-9]{64}\.pending\.json$/.test(entry.name);
      const isRegistry = /^[a-f0-9]{64}\.outcome-queues\.json$/.test(entry.name);
      if (!isManifest && !isRegistry) continue;
      const file = path.join(journalDirectory, entry.name);
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error(`Expected a regular reflection recovery file: ${file}`);
      }
      if (remainingBytes <= 0) {
        throw new InputLimitError(journalDirectory, "archive check exceeds the recovery metadata byte limit");
      }
      const bytes = (await readBytes(file, { privateFile: true, maxBytes: Math.min(remainingBytes,
        isManifest ? REFLECTION_COMMIT_LIMITS.maxManifestBytes : PENDING_OUTCOME_LIMITS.maxRegistryBytes) }))!;
      remainingBytes -= bytes.length;
      const raw = parseJsonInput(new TextDecoder("utf-8", { fatal: true }).decode(bytes), PLAYBOOK_INPUT_LIMITS, file);
      if (!raw || typeof raw !== "object" || !("owner" in raw) || typeof raw.owner !== "string") {
        throw new Error(`Invalid reflection recovery owner: ${file}`);
      }
      if (isManifest) {
        const manifest = validateManifest(raw, raw.owner);
        if (reflectionCommitPendingPath(manifest.owner) !== file) {
          throw new Error(`Reflection commit filename does not match its owner: ${file}`);
        }
        const pendingFeedback = await hasPendingReference(manifest.entries, manifest.owner);
        if (manifest.targets.some(target => target.path === owner) || pendingFeedback) {
          // An ACK may be visible before its flush or journal cleanup succeeds.
          // The normal recovery operation can establish durability; a preview
          // must not flush files or remove the only remaining recovery record.
          throw new Error(`Cannot archive ${owner}: a pending reflection commit requires recovery or cleanup. `
            + `Run cm reflect with global playbook ${manifest.owner}, then retry archiving. Preserved: ${file}`);
        }
      } else {
        const registry = validateOutcomeRegistry(raw, raw.owner);
        if (pendingOutcomeRegistryPath(registry.owner) !== file) {
          throw new Error(`Pending-outcome registry filename does not match its owner: ${file}`);
        }
        // A foreign owner can have feedback targeting this playbook. Missing
        // registered ledgers are lost recovery state, never empty queues.
        for (const log of registry.logs) addLog(log);
      }
    }
  }

  {
    let examined = 0;
    for await (const entry of optionalDirectoryEntries(ledgerDirectory)) {
      if (++examined > PENDING_OUTCOME_LIMITS.maxDiscoveryEntries) {
        throw new InputLimitError(ledgerDirectory, "archive check exceeds the pending-outcome discovery entry limit");
      }
      if (!PROCESSED_LOG_FILENAME.test(entry.name)) continue;
      const file = path.join(ledgerDirectory, entry.name);
      if (!entry.isFile() || entry.isSymbolicLink()) {
        throw new Error(`Expected a regular pending-outcome ledger: ${file}`);
      }
      // Always include legacy ledgers, even when registries were bootstrapped
      // previously. Registry state cannot establish that an omitted queue is empty.
      addLog(validateOutcomeLogPath(owner, file));
    }
  }

  const budget = { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes };
  for (const file of [...logs].sort()) {
    const log = new ProcessedLog(file);
    await log.load({ budget, requireExists: true, strictRecovery: true });
    // This also rejects legacy records whose ownership cannot be established.
    const owned = log.getPendingOutcomeEntries(owner);
    const targetsOwner = !owned.length && await hasPendingReference(
      log.getPendingOutcomeEntries(undefined, { attributeOwners: true }));
    if (owned.length || targetsOwner) {
      throw new Error(`Cannot archive ${owner}: pending outcome feedback requires delivery. `
        + `Run cm reflect to drain the recorded outcome queues, then retry archiving. Preserved: ${file}`);
    }
  }
}

async function preflightOutcomeRegistry(manifest: Manifest): Promise<void> {
  const log = new ProcessedLog(manifest.logPath);
  await log.preflightCommittedBatch(manifest.owner, manifest.id, manifest.entries);
  // Reject a symlink, oversized ledger, or ambiguous pre-existing queue
  // before publishing intent or replacing any learned state.
  await log.load({ budget: { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes } });
  const existing = log.getPendingOutcomeEntries(manifest.owner).length;
  const incoming = manifest.entries.some(entry => entry.pendingOutcomes?.some(record =>
    !record.globalPlaybookPath || canonicalStoragePath(record.globalPlaybookPath) === manifest.owner));
  if (!existing && !incoming) return;
  const registry = await readOutcomeRegistry(manifest.owner);
  if (registry && !registry.logs.includes(manifest.logPath) && registry.logs.length >= PENDING_OUTCOME_LIMITS.maxLogs) {
    throw new InputLimitError(pendingOutcomeRegistryPath(manifest.owner),
      "pending-outcome registry capacity is full; retry after existing outcome queues drain");
  }
  const candidate = registry ?? { version: 1 as const, owner: manifest.owner, bootstrapped: false, logs: [] };
  candidate.logs = [...new Set([...candidate.logs, manifest.logPath])].sort();
  OutcomeRegistrySchema.parse(candidate);
  assertTextSize(JSON.stringify(candidate), PENDING_OUTCOME_LIMITS.maxRegistryBytes,
    pendingOutcomeRegistryPath(manifest.owner));
}

async function writeOutcomeRegistry(registry: OutcomeRegistry): Promise<void> {
  const file = pendingOutcomeRegistryPath(registry.owner);
  OutcomeRegistrySchema.parse(registry);
  const serialized = JSON.stringify(registry);
  assertTextSize(serialized, PENDING_OUTCOME_LIMITS.maxRegistryBytes, file);
  await ensureDurableDirectory(path.dirname(file));
  await fs.chmod(path.dirname(file), 0o700);
  await atomicWrite(file, serialized);
}

/** Publish discovery before deleting the commit journal, including ACK replay. */
export async function registerPendingOutcomeLog(
  globalPath: string, logPath: string, options: { skipGlobalLock?: boolean } = {},
): Promise<void> {
  const owner = canonicalStoragePath(globalPath);
  const log = validateOutcomeLogPath(owner, canonicalStoragePath(logPath));
  const register = async () => {
    const registry = await readOutcomeRegistry(owner)
      ?? { version: 1 as const, owner, bootstrapped: false, logs: [] };
    registry.logs = [...new Set([...registry.logs, log])].sort();
    // Rewriting an existing entry also flushes an uncertain prior publication.
    await writeOutcomeRegistry(registry);
  };
  return options.skipGlobalLock ? register() : withLock(owner, register);
}

export interface PendingOutcomeDiscovery {
  logPaths: string[];
  errors: string[];
}

/** Bounded bootstrap also finds older queues whose commit journal is already gone. */
export async function discoverPendingOutcomeLogs(
  globalPath: string, options: { dryRun?: boolean } = {},
): Promise<PendingOutcomeDiscovery> {
  const owner = canonicalStoragePath(globalPath);
  const discover = async (): Promise<PendingOutcomeDiscovery> => {
    const registry = await readOutcomeRegistry(owner)
      ?? { version: 1 as const, owner, bootstrapped: false, logs: [] };
    if (registry.bootstrapped) return { logPaths: registry.logs, errors: [] };
    const logs = new Set(registry.logs);
    const errors: string[] = [];
    const budget = { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes };
    const directory = path.dirname(path.dirname(reflectionCommitPendingPath(owner)));
    let examined = 0;
    try {
      for await (const entry of await fs.opendir(directory)) {
        if (++examined > PENDING_OUTCOME_LIMITS.maxDiscoveryEntries) {
          throw new InputLimitError(directory, "pending-outcome discovery entry limit exceeded; inspect the reflections directory before retrying");
        }
        if (!PROCESSED_LOG_FILENAME.test(entry.name)) continue;
        const file = path.join(directory, entry.name);
        try {
          if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`Expected a regular pending-outcome ledger: ${file}`);
          const log = new ProcessedLog(file);
          await log.load({ budget, requireExists: true });
          // A legacy file without this owner's provenance is not ours to adopt.
          if (!log.hasOutcomeOwner(owner) || !log.getPendingOutcomeEntries(owner).length) continue;
          if (!logs.has(file) && logs.size >= PENDING_OUTCOME_LIMITS.maxLogs) {
            throw new InputLimitError(directory, "pending-outcome ledger count exceeded; retry after the discovered queues drain");
          }
          logs.add(file);
        } catch (error: any) {
          errors.push(`Pending-outcome discovery failed for ${file}: ${error?.message || String(error)}`);
          if (budget.remainingBytes < 0) break;
        }
      }
    } catch (error: any) {
      if (error?.code !== "ENOENT") errors.push(`Pending-outcome discovery failed: ${error?.message || String(error)}`);
    }
    registry.logs = [...logs].sort();
    registry.bootstrapped = errors.length === 0;
    if (!options.dryRun) {
      try { await writeOutcomeRegistry(registry); }
      catch (error: any) { errors.push(`Pending-outcome registry could not be saved: ${error?.message || String(error)}`); }
    }
    return { logPaths: registry.logs, errors };
  };
  return options.dryRun ? discover() : withLock(owner, discover);
}

/** Remove a discovery pointer only after the owner's empty queue is durable. */
export async function prunePendingOutcomeLog(
  globalPath: string, logPath: string,
  budget: ProcessedLogReadBudget = { remainingBytes: PENDING_OUTCOME_LIMITS.maxReadBytes },
): Promise<void> {
  const owner = canonicalStoragePath(globalPath);
  const target = validateOutcomeLogPath(owner, canonicalStoragePath(logPath));
  await withLock(owner, async () => {
    const registry = await readOutcomeRegistry(owner);
    if (!registry?.logs.includes(target)) return;
    await withLock(target, async () => {
      const log = new ProcessedLog(target);
      // A missing registered ledger is lost recovery state, never an empty queue.
      await log.load({ budget, requireExists: true });
      if (log.getPendingOutcomeEntries(owner).length) return;
      await syncFileAndParents(target, true, PENDING_OUTCOME_LIMITS.maxReadBytes);
      registry.logs = registry.logs.filter(file => file !== target);
      await writeOutcomeRegistry(registry);
    });
  });
}

interface StagedTarget {
  path: string;
  file: string;
  beforeSha256: string | null;
  bytes: number;
  saved: boolean;
}

/** Caller holds the owner lock and has established that no journal is pending. */
async function cleanAbandonedDrafts(owner: string): Promise<void> {
  const pending = reflectionCommitPendingPath(owner);
  const parent = path.dirname(pending);
  const prefix = `${path.basename(pending, ".pending.json")}.`;
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  const payload = /^target-(0|[1-9]\d*)\.yaml(?:\.(?:tmp|bak)\.[a-f0-9]{16})?$/;
  const cleanup: Array<{ directory: string; files: string[] }> = [];
  let examined = 0;
  const countEntry = () => {
    if (++examined > REFLECTION_COMMIT_LIMITS.maxCleanupEntries) {
      throw new InputLimitError(parent,
        `reflection draft cleanup scan exceeds ${REFLECTION_COMMIT_LIMITS.maxCleanupEntries} entries; `
        + "inspect the abandoned draft directory before retrying cm reflect");
    }
  };
  for await (const entry of await fs.opendir(parent)) {
    countEntry();
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith(prefix)
      || !entry.name.endsWith(".stage") || !uuid.test(entry.name.slice(prefix.length, -6))) continue;
    const directory = path.join(parent, entry.name);
    const files: string[] = [];
    let recognized = true;
    for await (const file of await fs.opendir(directory)) {
      countEntry();
      const match = payload.exec(file.name);
      if (!file.isFile() || file.isSymbolicLink() || !match || Number(match[1]) >= REFLECTION_COMMIT_LIMITS.maxTargets) {
        recognized = false;
      } else files.push(path.join(directory, file.name));
    }
    // An unexpected file or symlink may belong to the user. Preserve the
    // entire directory rather than guessing whether any part is disposable.
    if (recognized) cleanup.push({ directory, files });
  }
  // Finish the bounded inspection before deleting any known orphan payload.
  for (const { directory, files } of cleanup) {
    for (const file of files) await fs.unlink(file);
    await fs.rmdir(directory);
  }
  if (cleanup.length) await syncDirectory(parent);
}

/** A bounded, prepared reflection commit. All methods run under its global lock. */
export class ReflectionCommit {
  readonly id = crypto.randomUUID();
  private readonly targets = new Map<string, StagedTarget>();
  private published = false;
  private finished = false;

  private constructor(
    readonly owner: string,
    readonly logPath: string,
    private readonly entries: ProcessedEntry[],
    private readonly sessionsProcessed: number,
  ) {}

  static async create(
    globalPath: string,
    logPath: string,
    entries: ProcessedEntry[],
    options: { sessionsProcessed?: number } = {},
  ): Promise<ReflectionCommit> {
    const owner = await resolvePlaybookStoragePath(globalPath);
    if (await readManifest(owner)) throw new Error("Recover the pending reflection commit before preparing another");
    assertInputLimits(entries, PLAYBOOK_INPUT_LIMITS, "reflection commit entries");
    const normalized = entries.map(entry => ({ ...entry, sessionPath: canonicalSessionAddress(entry.sessionPath) }));
    const encoded = JSON.stringify(normalized);
    assertTextSize(encoded, REFLECTION_COMMIT_LIMITS.maxManifestBytes, "reflection commit entries");
    const frozen = JSON.parse(encoded) as ProcessedEntry[];
    const transaction = new ReflectionCommit(owner, canonicalStoragePath(logPath), frozen, options.sessionsProcessed ?? 0);
    const parent = path.dirname(reflectionCommitPendingPath(owner));
    await ensureDurableDirectory(parent);
    await fs.chmod(parent, 0o700);
    await cleanAbandonedDrafts(owner);
    await fs.mkdir(stageDirectory(owner, transaction.id), { mode: 0o700 });
    await syncDirectory(parent);
    return transaction;
  }

  private assertDraft(): void {
    if (this.published || this.finished) throw new Error("Reflection commit is no longer a draft; recover its pending journal");
  }

  private checkStageBudget(): void {
    const total = [...this.targets.values()].reduce((sum, target) => sum + target.bytes, 0);
    if (total > REFLECTION_COMMIT_LIMITS.maxStagedBytes) {
      throw new InputLimitError(this.owner, "reflection commit staged-byte limit exceeded; process fewer sessions per run");
    }
  }

  private async capture(targetPath: string): Promise<StagedTarget> {
    this.assertDraft();
    const target = await resolvePlaybookStoragePath(targetPath);
    const existing = this.targets.get(target);
    if (existing) return existing;
    if (this.targets.size >= REFLECTION_COMMIT_LIMITS.maxTargets) {
      throw new InputLimitError(this.owner, `reflection commit maximum target count is ${REFLECTION_COMMIT_LIMITS.maxTargets}`);
    }
    const record: StagedTarget = {
      path: target, file: `target-${this.targets.size}.yaml`, beforeSha256: null, bytes: 0, saved: false,
    };
    const limits = await resolvePlaybookInputLimits(target);
    const original = await readBytes(target, { missingOk: true, maxBytes: limits.maxBytes });
    const file = path.join(stageDirectory(this.owner, this.id), record.file);
    if (original === null) await saveStoredPlaybook(createEmptyPlaybook(), file, { limitsSourcePath: target });
    else {
      record.beforeSha256 = sha256(original);
      const content = original.toString("utf8");
      assertTextSize(content, limits.maxBytes, target);
      await atomicWrite(file, content);
    }
    // Parse the exact captured source through the normal bounded storage
    // schema; a second read of the live target could capture a different edit.
    await loadStoredPlaybook(file, { limitsSourcePath: target });
    record.bytes = (await fs.stat(file)).size;
    this.targets.set(target, record);
    this.checkStageBudget();
    return record;
  }

  async loadPlaybook(targetPath: string): Promise<Playbook> {
    const record = await this.capture(targetPath);
    const file = path.join(stageDirectory(this.owner, this.id), record.file);
    const limits = await resolvePlaybookInputLimits(record.path);
    // Missing recovery files must never become empty playbooks.
    await readBytes(file, { privateFile: true, maxBytes: limits.maxBytes });
    return loadStoredPlaybook(file, { limitsSourcePath: record.path });
  }

  async savePlaybook(
    playbook: Playbook,
    targetPath: string,
    options: { updateLastReflection?: boolean } = {},
  ): Promise<void> {
    const record = await this.capture(targetPath);
    playbook.metadata = {
      ...playbook.metadata,
      reflectionCommit: { owner: this.owner, id: this.id },
    } as Playbook["metadata"];
    const file = path.join(stageDirectory(this.owner, this.id), record.file);
    await saveStoredPlaybook(playbook, file, { ...options, limitsSourcePath: record.path });
    record.bytes = (await fs.stat(file)).size;
    record.saved = true;
    this.checkStageBudget();
  }

  async commit(options: { beforePublish?: () => Promise<void> } = {}): Promise<RecoveredReflectionCommit> {
    this.assertDraft();
    // Outcome-only sessions may reference a playbook that curation never
    // loaded. Capture those files as bounded read dependencies so archival
    // cannot race publication of feedback for a rule it has just removed.
    const pendingTargets = new Map<string, Set<string>>();
    const addresses = new Map<string, Set<string>>();
    for (const entry of this.entries) {
      for (const outcome of entry.pendingOutcomes ?? []) {
        for (const target of outcome.ruleTargets ?? []) {
          if (!target.playbookPath) continue;
          let ids = addresses.get(target.playbookPath);
          if (!ids) addresses.set(target.playbookPath, ids = new Set());
          ids.add(target.ruleId);
        }
      }
    }
    for (const [address, ids] of addresses) {
      const record = await this.capture(address);
      let pending = pendingTargets.get(record.path);
      if (!pending) pendingTargets.set(record.path, pending = new Set());
      for (const id of ids) pending.add(id);
    }
    const targets: Target[] = [];
    for (const record of this.targets.values()) {
      if (!record.saved) continue;
      const limits = await resolvePlaybookInputLimits(record.path);
      const bytes = (await readBytes(path.join(stageDirectory(this.owner, this.id), record.file), {
        privateFile: true, maxBytes: limits.maxBytes,
      }))!;
      targets.push({ path: record.path, file: record.file, beforeSha256: record.beforeSha256, afterSha256: sha256(bytes) });
    }
    const manifest = validateManifest({
      version: 1, owner: this.owner, id: this.id, logPath: this.logPath,
      entries: this.entries, sessionsProcessed: this.sessionsProcessed, targets,
    }, this.owner);
    const pending = reflectionCommitPendingPath(this.owner);
    const serialized = JSON.stringify(manifest);
    assertTextSize(serialized, REFLECTION_COMMIT_LIMITS.maxManifestBytes, pending);
    return withRepositoryLocks(manifest, async () => {
      // A draft made stale by an ordinary writer can still be abandoned
      // safely. Publish only after all originals and all payloads check out.
      for (const record of this.targets.values()) {
        if (record.saved) continue;
        const limits = await resolvePlaybookInputLimits(record.path);
        const current = await readBytes(record.path, { missingOk: true, maxBytes: limits.maxBytes });
        if ((current === null ? null : sha256(current)) !== record.beforeSha256) {
          const ruleId = pendingTargets.get(record.path)?.values().next().value;
          if (ruleId) {
            throw new PendingOutcomeTargetError(ruleId, record.path, "cannot be committed because its read dependency changed");
          }
          throw new Error(`Reflection read dependency changed since preparation: ${record.path}; no commit was published`);
        }
      }
      for (const [target, ids] of pendingTargets) {
        if (!this.targets.get(target)!.saved) {
          try {
            if ((await fs.lstat(target)).isSymbolicLink()) {
              throw new PendingOutcomeTargetError(ids.values().next().value!, target,
                "depends on an unresolved final-component symlink; materialize or reconcile that playbook before retrying");
            }
          } catch (error: any) {
            if (error?.code !== "ENOENT") throw error;
          }
        }
        const playbook = await this.loadPlaybook(target);
        const matches = new Map<string, number>();
        for (const bullet of playbook.bullets) {
          if (ids.has(bullet.id)) matches.set(bullet.id, (matches.get(bullet.id) ?? 0) + 1);
        }
        for (const id of ids) {
          const count = matches.get(id) ?? 0;
          if (count !== 1) {
            throw new PendingOutcomeTargetError(id, target,
              count ? "has an ambiguous identifier" : "no longer exists");
          }
        }
      }
      await preflight(manifest);
      await preflightOutcomeRegistry(manifest);
      await assertPlaybookWritesAllowed(manifest.targets.map(target => ({
        path: target.path, replacement: { metadata: { reflectionCommit: { owner: this.owner, id: this.id } } },
      })));
      // Local read preconditions run under every captured owner lock. A
      // durable block receipt can change without changing a playbook image.
      // This hook must never perform provider work or publish mutations.
      await options.beforePublish?.();
      if (await readManifest(this.owner)) throw new Error("Another reflection commit is pending recovery");
      try {
        await atomicWrite(pending, serialized);
        this.published = true;
      } catch (error) {
        // rename may have succeeded before its directory flush failed.
        this.published = (await readManifest(this.owner))?.id === this.id;
        throw error;
      }
      const result = await finishCommit(manifest, true);
      this.finished = true;
      return result;
    }, [...this.targets.keys()]);
  }

  /** Return true only when no published commit can have changed live state. */
  async abort(): Promise<boolean> {
    if (this.published || this.finished) return false;
    if ((await readManifest(this.owner))?.id === this.id) return false;
    await fs.rm(stageDirectory(this.owner, this.id), { recursive: true, force: true });
    await syncDirectory(path.dirname(reflectionCommitPendingPath(this.owner)));
    this.finished = true;
    return true;
  }
}
