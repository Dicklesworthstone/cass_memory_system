import crypto from "node:crypto";
import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import yaml, { isMap, isScalar, isSeq, Lexer, YAMLParseError } from "yaml";
import { z } from "zod";
import { directivesDisagree, splitDirectiveClauses } from "./directives.js";
import {
  assertInputLimits,
  assertTextSize,
  assertYamlTokenLimits,
  formatValidationIssues,
  InputLimitError,
  type InputLimits,
  parseYamlInput,
  PLAYBOOK_INPUT_LIMITS,
  readBoundedFile,
} from "./input-limits.js";
import { withLock } from "./lock.js";
import type { RuleSourceProvenance } from "./rule-privacy.js";
import { isAntiPattern, normalizeWorkspacePath, resolveProjectRoot, ruleInterpretationKey, sameRuleScope } from "./workspace.js";
import { formatMaturityIcon, iconPrefix } from "./output.js";
import { calculateMaturityState, FEEDBACK_DEPRECATION_REASON, getDecayedCounts, getEffectiveScore, isStale, SCORE_FEEDBACK_DEPRECATION_REASON, updateFeedbackMaturity } from "./scoring.js";
import {
  BulletMaturity,
  type Config,
  DeprecatedPatternSchema,
  type FeedbackEvent,
  FeedbackEventSchema,
  type InversionReport,
  NewBulletData,
  type Playbook,
  type PlaybookBullet,
  PlaybookBulletSchema,
  PlaybookMetadataSchema,
  PlaybookSchema,
  type PlaybookStats,
  type RuleValidationRecord,
  RuleValidationRecordSchema,
} from "./types.js";
import {
  atomicWrite,
  ensureDir,
  expandPath,
  extractAgentFromPath,
  fileExists,
  formatRemoteSessionReference,
  generateBulletId,
  hashContent,
  jaccardSimilarity,
  jaccardSimilaritySets,
  log,
  error as logError,
  now,
  truncate,
  resolveGlobalDir,
  resolveRepoDir,
  ruleTextKey,
  tokenize,
  warn,
} from "./utils.js";

// --- Interfaces ---

export interface BlockedEntry {
  id: string;
  content: string;
  reason: string;
  forgottenAt: string;
  replacementId?: string;
  /** Source addresses retained for current privacy policy checks, never excerpts. */
  sourceProvenance?: RuleSourceProvenance;
  interpretation?: Pick<PlaybookBullet, "kind" | "type" | "isNegative">;
}

export function forgottenAntiPatternContent(content: string, reason: string): string {
  return `AVOID: ${content}. ${reason}`;
}

/** @deprecated Use BlockedEntry instead */
export type ToxicEntry = BlockedEntry;

// --- Core Functions ---

// Persisted playbooks may contain evidence from older/newer producers (for
// example derivedFrom and helpfulEvents). Validate and default the fields we
// understand without deleting other learned state on the next mark/reflect
// write. Keep these storage-only schemas private: LLM and import contracts
// continue to use the existing schemas. loadPlaybook bounds the entire raw
// document before this validation, including every retained extension field.
function storedPlaybookSchema(limits: InputLimits) {
  const feedback = FeedbackEventSchema.extend({
    transcriptEvidenceKeys: z.array(FeedbackEventSchema.shape.transcriptEvidenceKeys.unwrap().element)
      .min(1).max(limits.maxArrayLength).optional(),
  }).passthrough();
  const bullet = PlaybookBulletSchema.extend({
    feedbackEvents: z.array(feedback).max(limits.maxArrayLength).default([]),
    creationEvidenceKeys: z.array(PlaybookBulletSchema.shape.creationEvidenceKeys.unwrap().element)
      .min(1).max(limits.maxArrayLength).optional(),
    retractedFeedbackKeys: z.array(PlaybookBulletSchema.shape.retractedFeedbackKeys.unwrap().element)
      .max(limits.maxArrayLength).optional(),
    sourceSessions: z.array(z.string()).max(limits.maxArrayLength).default([]),
    sourceAgents: z.array(z.string()).max(limits.maxArrayLength).default([]),
    validationHistory: z.array(RuleValidationRecordSchema).max(limits.maxArrayLength).optional(),
    tags: z.array(z.string()).max(limits.maxArrayLength).default([]),
    embedding: z.array(z.number()).max(limits.maxArrayLength).optional(),
  }).passthrough();
  return PlaybookSchema.extend({
    metadata: PlaybookMetadataSchema.passthrough(),
    deprecatedPatterns: z.array(DeprecatedPatternSchema.passthrough())
      .max(limits.maxArrayLength).default([]),
    bullets: z.array(bullet).max(limits.maxArrayLength).default([]),
  }).passthrough();
}

/** Validate bounded persisted state without stripping extension fields. */
export function validateStoredPlaybook(raw: unknown, limits: InputLimits, source: string): Playbook {
  assertInputLimits(raw, limits, source);
  const result = storedPlaybookSchema(limits).safeParse(raw);
  if (!result.success) {
    logError(`Playbook validation failed for ${source}: ${formatValidationIssues(result.error)}`);
    throw new PlaybookValidationError(
      `Playbook at ${source} is invalid. Please fix it manually or remove it to reset.`,
    );
  }
  // Schema defaults also consume resources when an older producer omitted them.
  assertInputLimits(result.data, limits, source);
  return result.data;
}

export interface PlaybookStorageOptions {
  /** Explicit repository/import provenance always wins over local configuration. */
  untrusted?: boolean;
  /** Internal reflection snapshots inherit only their independently trusted destination. */
  limitsSourcePath?: string;
}

async function storageLimits(filePath: string, options: PlaybookStorageOptions): Promise<InputLimits> {
  if (expandPath(filePath).split(/[\\/]/).includes("..")) return PLAYBOOK_INPUT_LIMITS;
  const { resolvePlaybookInputLimits } = await import("./config.js");
  const source = options.limitsSourcePath ?? filePath;
  const limits = await resolvePlaybookInputLimits(source, options);
  if (!options.limitsSourcePath || limits === PLAYBOOK_INPUT_LIMITS
    || path.resolve(expandPath(filePath)) === path.resolve(expandPath(source))) return limits;
  // An internal destination hint is not a general-purpose import bypass. Only
  // private reflection snapshots for that global owner inherit its budget.
  const { reflectionCommitPendingPath } = await import("./reflection-commit.js");
  const pending = reflectionCommitPendingPath(source);
  const target = path.resolve(expandPath(filePath));
  const directory = path.dirname(target);
  const prefix = `${path.basename(pending, ".pending.json")}.`;
  const name = path.basename(directory);
  if (path.dirname(directory) !== path.dirname(pending) || !name.startsWith(prefix)
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.stage$/.test(name.slice(prefix.length))
    || !/^target-(0|[1-9]\d*)\.yaml$/.test(path.basename(target))) return PLAYBOOK_INPUT_LIMITS;
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Trusted reflection snapshots require a private regular directory");
  }
  return limits;
}

// Only a confirmed syntax/schema failure may offer an empty replacement.
// Filesystem errors mean the learned state is unavailable, not corrupt.
class PlaybookValidationError extends Error {}

export function createEmptyPlaybook(name = "playbook"): Playbook {
  return {
    schema_version: 2,
    name,
    description: "Auto-generated from cass-memory reflections",
    metadata: {
      createdAt: now(),
      totalReflections: 0,
      totalSessionsProcessed: 0,
    },
    deprecatedPatterns: [],
    bullets: [],
  };
}

export async function loadPlaybook(filePath: string, options: PlaybookStorageOptions = {}): Promise<Playbook> {
  const expanded = expandPath(filePath);
  const limits = await storageLimits(filePath, options);

  try {
    // Read directly: a forgiving existence probe can turn a transient EIO or
    // permission failure into an empty playbook and erase rules on the next save.
    const content = await readBoundedFile(expanded, limits.maxBytes, { privateFile: limits !== PLAYBOOK_INPUT_LIMITS });
    if (!content.trim()) return createEmptyPlaybook();

    const raw = parseYamlInput(content, limits, expanded);
    return validateStoredPlaybook(raw, limits, expanded);
  } catch (err: any) {
    // Read first; a failed existence probe must never turn a valid file into
    // an empty playbook. Confirm ENOENT is not a dangling or replaced entry.
    if (err.code === "ENOENT" && !(await fileExists(expanded))) {
      return createEmptyPlaybook();
    }
    throw err;
  }
}

export async function savePlaybook(
  playbook: Playbook,
  filePath: string,
  options: PlaybookStorageOptions & { updateLastReflection?: boolean } = {},
): Promise<void> {
  const limits = await storageLimits(filePath, options);
  // Semantic search hydrates vectors in memory from the external cache. They
  // are derived data, not learned state, and must never inflate the YAML again.
  if (playbook.bullets.length > limits.maxArrayLength) {
    throw new InputLimitError(filePath, `maximum array length is ${limits.maxArrayLength}`);
  }
  const persisted = {
    ...playbook,
    metadata: options.updateLastReflection
      ? { ...playbook.metadata, lastReflection: now() } : playbook.metadata,
    bullets: playbook.bullets.map(({ embedding: _embedding, ...bullet }) => bullet),
  };
  validateStoredPlaybook(persisted, limits, filePath);
  // The expanded structure was bounded above. Do not introduce aliases that
  // could make our own saved file exceed the reader's alias-expansion limit.
  const yamlStr = yaml.stringify(persisted, { aliasDuplicateObjects: false });
  assertTextSize(yamlStr, limits.maxBytes, filePath);
  // The validated structure and alias-free encoder preserve the reader's
  // schema/expansion bounds; also preflight its lexical allocation budget.
  assertYamlTokenLimits(yamlStr, limits, filePath);
  const { assertPlaybookWriteAllowed } = await import("./reflection-commit.js");
  await assertPlaybookWriteAllowed(filePath, persisted);
  await atomicWrite(filePath, yamlStr);
  if (options.updateLastReflection) playbook.metadata.lastReflection = persisted.metadata.lastReflection;
}

/**
 * Record one completed reflection run on the playbook's metadata counters.
 *
 * `totalReflections` counts reflection runs that committed at least one
 * session to the processed log; `totalSessionsProcessed` counts the sessions
 * those runs committed. Callers must invoke this once per run, only for
 * sessions that were not already in the processed log, so re-running an
 * already-processed session never inflates either counter (#72).
 */
export function recordReflectionRun(playbook: Playbook, sessionsProcessed: number): void {
  if (!Number.isInteger(sessionsProcessed) || sessionsProcessed <= 0) return;
  playbook.metadata.totalReflections = (playbook.metadata.totalReflections || 0) + 1;
  playbook.metadata.totalSessionsProcessed =
    (playbook.metadata.totalSessionsProcessed || 0) + sessionsProcessed;
}

// --- Error Recovery ---

/** Only the explicit, trusted-local repair operation may use these ceilings. */
export const PLAYBOOK_REPAIR_INPUT_LIMITS = Object.freeze({
  ...PLAYBOOK_INPUT_LIMITS,
  maxBytes: 64 * 1024 * 1024,
  maxNodes: 2_000_000,
  maxArrayLength: 100_000,
});

export interface PlaybookEmbeddingRepairResult {
  path: string;
  dryRun: boolean;
  changed: boolean;
  wouldChange: boolean;
  originalBytes: number;
  repairedBytes: number;
  bytesSaved: number;
  bulletCount: number;
  embeddingsRemoved: number;
  backupPath: string | null;
  sha256Before: string;
  sha256After: string;
  preservationVerified: true;
}

function sameRepairFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Read a stable regular file without following a final symlink or a FIFO. */
async function readRepairFile(
  filePath: string,
  maxBytes = PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes,
): Promise<{ bytes: Buffer; stat: Stats }> {
  const before = await fs.lstat(filePath);
  if (!before.isFile() || before.nlink !== 1) {
    throw new Error(`Repair requires a regular local file with no symbolic or hard links: ${filePath}`);
  }
  const handle = await fs.open(
    filePath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !sameRepairFile(before, stat)) {
      throw new Error("Playbook changed while opening it; stop other writers and retry repair");
    }
    if (stat.size > maxBytes) {
      throw new InputLimitError(filePath, `trusted repair maximum file size is ${maxBytes} bytes`);
    }
    // One sentinel byte detects growth; no read can exceed the fixed ceiling.
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const read = await handle.read(bytes, total, Math.min(64 * 1024, bytes.length - total), null);
      if (read.bytesRead === 0) break;
      total += read.bytesRead;
    }
    if (total !== stat.size || !sameRepairFile(stat, await handle.stat()) ||
        !sameRepairFile(stat, await fs.lstat(filePath))) {
      throw new Error("Playbook changed while reading it; stop other writers and retry repair");
    }
    return { bytes: bytes.subarray(0, total), stat };
  } finally {
    await handle.close();
  }
}

function parseRepairPlaybook(content: string, source: string): Record<string, unknown> {
  assertTextSize(content, PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes, source);
  try {
    // Bound parser allocation before constructing the YAML document, including
    // legacy vectors that exceed the ordinary expanded-value ceiling.
    let tokens = 0;
    for (const token of new Lexer().lex(content)) {
      if (token === "\x02" || token === "\x1f" || /^[ \t\r\n]*$/.test(token)) continue;
      if (++tokens > PLAYBOOK_REPAIR_INPUT_LIMITS.maxNodes * 4) {
        throw new InputLimitError(source, "trusted repair YAML token count exceeded");
      }
    }
    const document = yaml.parseDocument(content, {
      resolveKnownTags: false,
      prettyErrors: false,
    });
    // Coerced/duplicate keys or unsupported tags can silently lose state before
    // a round-trip comparison. Fail closed instead of guessing their meaning.
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw new Error(`Cannot safely repair YAML: ${problem.message.slice(0, 500)}`);
    // Inspect the AST before conversion: coercing numeric/complex keys to JS
    // property names can collide or change their meaning before comparison.
    // Recurse only to the fixed depth bound, without following aliases here.
    let nodes = 0;
    const checkKeys = (node: unknown, depth: number): void => {
      if (++nodes > PLAYBOOK_REPAIR_INPUT_LIMITS.maxNodes ||
          depth > PLAYBOOK_REPAIR_INPUT_LIMITS.maxDepth) {
        throw new InputLimitError(source, "trusted repair YAML structure exceeds safe limits");
      }
      if (isMap(node)) {
        if (node.items.length > PLAYBOOK_REPAIR_INPUT_LIMITS.maxObjectKeys) {
          throw new InputLimitError(source, "trusted repair maximum object key count exceeded");
        }
        for (const pair of node.items) {
          if (!isScalar(pair.key) || typeof pair.key.value !== "string") {
            throw new Error("Cannot safely repair YAML with non-string or complex mapping keys");
          }
          checkKeys(pair.value, depth + 1);
        }
      } else if (isSeq(node)) {
        if (node.items.length > PLAYBOOK_REPAIR_INPUT_LIMITS.maxArrayLength) {
          throw new InputLimitError(source, "trusted repair maximum array length exceeded");
        }
        for (const item of node.items) checkKeys(item, depth + 1);
      }
    };
    checkKeys(document.contents, 0);
    const raw: unknown = document.toJS({ maxAliasCount: 100 });
    assertInputLimits(raw, PLAYBOOK_REPAIR_INPUT_LIMITS, source);
    if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
        !Array.isArray((raw as Record<string, unknown>).bullets)) {
      throw new Error("Repair requires a playbook object with an explicit bullets array");
    }
    return raw as Record<string, unknown>;
  } catch (err) {
    if (err instanceof RangeError ||
        (err instanceof Error && /Excessive alias count|resource exhaustion/i.test(err.message))) {
      throw new InputLimitError(source, "trusted repair YAML nesting or alias expansion exceeds safe limits");
    }
    throw err;
  }
}

/** Called only after structural bounds/cycle checks; recursion is at most 32. */
function assertRepairStateIsLossless(value: unknown): void {
  if (typeof value === "number" &&
      (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new Error("Cannot safely repair non-finite numbers or unsafe integers in learned state");
  }
  if (value === null || typeof value !== "object") return;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null) {
    throw new Error("Cannot safely repair non-plain YAML values in learned state");
  }
  for (const child of Object.values(value)) assertRepairStateIsLossless(child);
}

async function syncRepairDirectory(directory: string): Promise<void> {
  // Node cannot open directories for fsync on Windows. File flushes and a
  // single replacement rename still apply there; never move the source aside.
  if (process.platform === "win32") return;
  const handle = await fs.open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Keep a verified, durable original before replacing a playbook. Both explicit
 * vector repair and retired-rule archival use this publication protocol.
 * Callers hold the writer lock and validate the exact replacement beforehand.
 */
async function replacePlaybookWithSnapshot(
  target: string,
  original: { bytes: Buffer; stat: Stats },
  replacement: Buffer,
  options: {
    operation: "repair" | "archive";
    snapshotPath: string;
    temporaryPath: string;
    assertAuthority?: () => Promise<void>;
  },
): Promise<void> {
  const directory = path.dirname(target);
  const { snapshotPath, temporaryPath } = options;
  const archiving = options.operation === "archive";
  const assertUnchanged = async (): Promise<void> => {
    await options.assertAuthority?.();
    const current = await readRepairFile(target);
    if (!sameRepairFile(original.stat, current.stat) || !current.bytes.equals(original.bytes)) {
      throw new Error(`Playbook changed during ${archiving ? "archival" : "repair"}; stop other writers and retry`);
    }
  };
  let snapshotCreated = false;
  let temporaryCreated = false;
  let replaced = false;
  let snapshotVerified = false;
  try {
    await assertUnchanged();
    const snapshot = await fs.open(snapshotPath, "wx", 0o600);
    snapshotCreated = true;
    try {
      await snapshot.writeFile(original.bytes);
      await snapshot.sync();
    } finally {
      await snapshot.close();
    }
    const verified = await readRepairFile(snapshotPath);
    if (!verified.bytes.equals(original.bytes)) {
      throw new Error(archiving ? "Archive verification failed" : "Backup verification failed");
    }
    // The original's directory entry must be durable before any replacement.
    await syncRepairDirectory(directory);
    snapshotVerified = true;

    const temporary = await fs.open(temporaryPath, "wx", 0o600);
    temporaryCreated = true;
    try {
      await temporary.writeFile(replacement);
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    const staged = await readRepairFile(temporaryPath);
    if (!staged.bytes.equals(replacement)) {
      throw new Error(archiving ? "Active playbook verification failed" : "Repaired file verification failed");
    }
    await assertUnchanged();
    await fs.rename(temporaryPath, target);
    replaced = true;
    temporaryCreated = false;
    await syncRepairDirectory(directory);
  } catch (err) {
    const state = replaced
      ? archiving ? "Archived playbook installed, but final directory flush failed" : "Repaired file installed, but final directory flush failed"
      : archiving ? "Archive aborted" : "Repair aborted";
    const noun = archiving ? "archive" : "backup";
    const snapshot = snapshotCreated
      ? `; ${snapshotVerified ? `verified original ${noun}` : `${noun} file (may be incomplete)`}: ${snapshotPath}` : "";
    throw new Error(`${state}${snapshot}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    // Originals and partial originals are never automatically pruned.
    if (temporaryCreated) await fs.unlink(temporaryPath).catch(() => {});
  }
}

/**
 * Explicit recovery for a TRUSTED local legacy playbook. Ordinary readers and
 * imports never call this. Only bullets[*].embedding is removed; no schema
 * defaults, migrations, filtering or rescoring are applied to learned state.
 * The external cache is deliberately untouched: inline vectors lack reliable
 * model provenance, while existing cache entries remain usable by ID/content.
 */
export async function repairPlaybookEmbeddings(
  filePath: string,
  options: { dryRun?: boolean } = {},
): Promise<PlaybookEmbeddingRepairResult> {
  const expanded = path.resolve(expandPath(filePath));
  const directory = await fs.realpath(path.dirname(expanded));
  const target = path.join(directory, path.basename(expanded));
  const dryRun = options.dryRun === true;

  const repair = async (): Promise<PlaybookEmbeddingRepairResult> => {
    const { resolvePlaybookInputLimits } = await import("./config.js");
    // An explicit file repair historically works with unrelated broken config.
    // Failed authority resolution can only fall back to the strict defaults.
    // Keep the supplied provenance even after resolving the directory for the
    // locked replacement: a repository alias must not acquire global budgets.
    const limits = await resolvePlaybookInputLimits(filePath).catch(() => PLAYBOOK_INPUT_LIMITS);
    const original = await readRepairFile(target);
    // Re-encoding a lossy UTF-8 decode could silently alter learned text.
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original.bytes);
    const raw = parseRepairPlaybook(content, target);
    let embeddingsRemoved = 0;
    const bullets = (raw.bullets as unknown[]).map((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Cannot repair a playbook containing a non-object bullet");
      }
      const bullet = value as Record<string, unknown>;
      if (!Object.hasOwn(bullet, "embedding")) return { ...bullet };
      if (!Array.isArray(bullet.embedding) ||
          !bullet.embedding.every((n) => typeof n === "number" && Number.isFinite(n))) {
        throw new Error("Cannot strip an embedding that is not a derived numeric vector");
      }
      embeddingsRemoved++;
      // Clone rather than delete: an alias outside bullets may refer to the
      // same object, and its fields must remain completely untouched.
      const { embedding: _embedding, ...surviving } = bullet;
      return surviving;
    });
    const repaired = { ...raw, bullets };
    assertInputLimits(repaired, limits, target);
    assertRepairStateIsLossless(repaired);
    const candidate = embeddingsRemoved > 0
      ? yaml.stringify(repaired, { aliasDuplicateObjects: false })
      : content;
    const reparsed = parseYamlInput(candidate, limits, target);
    validateStoredPlaybook(reparsed, limits, target);
    if (!isDeepStrictEqual(repaired, reparsed)) {
      throw new Error("Repair preservation check failed; no playbook data was replaced");
    }
    const replacement = embeddingsRemoved > 0 ? Buffer.from(candidate, "utf8") : original.bytes;
    const sha256 = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
    const result: PlaybookEmbeddingRepairResult = {
      path: target, dryRun, changed: false, wouldChange: embeddingsRemoved > 0,
      originalBytes: original.bytes.length, repairedBytes: replacement.length,
      bytesSaved: original.bytes.length - replacement.length,
      bulletCount: bullets.length, embeddingsRemoved, backupPath: null,
      sha256Before: sha256(original.bytes), sha256After: sha256(replacement),
      preservationVerified: true,
    };
    if (dryRun || embeddingsRemoved === 0) return result;
    const { assertPlaybookWriteAllowed } = await import("./reflection-commit.js");
    await assertPlaybookWriteAllowed(target, repaired);

    const suffix = `${new Date().toISOString().replace(/[:.]/g, "-")}.${crypto.randomUUID()}`;
    const backupPath = `${target}.backup.strip-embeddings.${suffix}`;
    const temporaryPath = `${target}.repair.${suffix}.tmp`;
    await replacePlaybookWithSnapshot(target, original, replacement, {
      operation: "repair", snapshotPath: backupPath, temporaryPath,
    });
    result.backupPath = backupPath;
    result.changed = true;
    return result;
  };
  // A preview must not create a lock, backup, temporary file or directory.
  return dryRun ? repair() : withLock(target, repair);
}

function isRetiredForArchive(bullet: Pick<PlaybookBullet, "state" | "maturity" | "deprecated">): boolean {
  return bullet.state === "retired" || bullet.maturity === "deprecated" || bullet.deprecated === true;
}

/** Counts only explicit retirement/deprecation; absent feedback is not evidence. */
export function getRetiredPlaybookArchiveCounts(playbook: {
  bullets: ReadonlyArray<Pick<PlaybookBullet, "state" | "maturity" | "deprecated" | "pinned">>;
}): {
  eligibleBulletCount: number;
  protectedBulletCount: number;
} {
  let eligibleBulletCount = 0;
  let protectedBulletCount = 0;
  for (const bullet of playbook.bullets) {
    if (!isRetiredForArchive(bullet)) continue;
    if (bullet.pinned) protectedBulletCount++;
    else eligibleBulletCount++;
  }
  return { eligibleBulletCount, protectedBulletCount };
}

export interface PlaybookRetiredArchiveResult {
  path: string;
  dryRun: boolean;
  changed: boolean;
  wouldChange: boolean;
  originalBytes: number;
  activeBytes: number;
  bytesSaved: number;
  bulletCount: number;
  archivedBulletCount: number;
  retainedBulletCount: number;
  protectedRetiredBulletCount: number;
  archivedBulletIds: string[];
  archivePath: string | null;
  sha256Before: string;
  sha256After: string;
  preservationVerified: true;
}

/**
 * Operator-authorized archival of already-retired, unpinned rules. The archive
 * is the complete original file, including all learned history and metadata.
 * Active state changes only by removing the selected bullets from its array.
 */
export async function archiveRetiredPlaybook(
  filePath: string,
  options: { dryRun?: boolean } = {},
): Promise<PlaybookRetiredArchiveResult> {
  const { resolveTrustedPlaybookPolicy } = await import("./config.js");
  if (expandPath(filePath).split(/[\\/]/).includes("..")) {
    throw new Error("Archival requires an unambiguous trusted global playbook path without '..' components");
  }
  const requested = path.resolve(expandPath(filePath));
  const selected = await resolveTrustedPlaybookPolicy();
  if (!selected.trusted || requested !== selected.path ||
      requested === path.resolve(selected.configFile.path)) {
    throw new Error("Retired-rule archival requires the independently configured trusted global playbook; repository, imported, linked, and arbitrary files are not eligible");
  }
  const dryRun = options.dryRun === true;
  const archive = async (): Promise<PlaybookRetiredArchiveResult> => {
    const policy = await resolveTrustedPlaybookPolicy();
    if (!policy.trusted || policy.path !== selected.path ||
        policy.configFile.path !== selected.configFile.path) {
      throw new Error("Trusted configuration changed while starting archival; retry with the current global playbook");
    }
    const original = await readRepairFile(requested);
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original.bytes);
    const raw = parseRepairPlaybook(content, requested);
    assertRepairStateIsLossless(raw);
    const validated = validateStoredPlaybook(raw, PLAYBOOK_REPAIR_INPUT_LIMITS, requested);
    const counts = getRetiredPlaybookArchiveCounts(validated);
    const rawBullets = raw.bullets as PlaybookBullet[];
    const archived = rawBullets.filter(bullet => isRetiredForArchive(bullet) && !bullet.pinned);
    const surviving = rawBullets.filter(bullet => !isRetiredForArchive(bullet) || bullet.pinned);
    const active = { ...raw, bullets: surviving };
    const candidate = archived.length ? yaml.stringify(active, { aliasDuplicateObjects: false }) : content;
    try {
      const reparsed = parseYamlInput(candidate, policy.limits, requested);
      validateStoredPlaybook(reparsed, policy.limits, requested);
      if (!isDeepStrictEqual(active, reparsed)) {
        throw new Error("Archive preservation check failed; no learned state was replaced");
      }
    } catch (error) {
      if (error instanceof InputLimitError) {
        throw new InputLimitError(requested,
          `remaining playbook after archiving ${archived.length} retired rules still exceeds its selected limits; preview cm playbook repair --recover-limits --dry-run first (${error.message})`);
      }
      throw error;
    }
    const replacement = archived.length ? Buffer.from(candidate, "utf8") : original.bytes;
    const sha256 = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
    const result: PlaybookRetiredArchiveResult = {
      path: requested, dryRun, changed: false, wouldChange: archived.length > 0,
      originalBytes: original.bytes.length, activeBytes: replacement.length,
      bytesSaved: original.bytes.length - replacement.length,
      bulletCount: rawBullets.length, archivedBulletCount: archived.length,
      retainedBulletCount: surviving.length, protectedRetiredBulletCount: counts.protectedBulletCount,
      archivedBulletIds: archived.map(bullet => bullet.id), archivePath: null,
      sha256Before: sha256(original.bytes), sha256After: sha256(replacement), preservationVerified: true,
    };
    const { assertPlaybookArchiveAllowed } = await import("./reflection-commit.js");
    const assertAuthority = async (): Promise<void> => {
      const currentPolicy = await resolveTrustedPlaybookPolicy();
      if (!currentPolicy.trusted || currentPolicy.path !== policy.path ||
          currentPolicy.configFile.path !== policy.configFile.path ||
          !isDeepStrictEqual(currentPolicy.limits, policy.limits)) {
        throw new Error("Trusted playbook authority or limits changed during archival; no active state was replaced");
      }
      // Removing an ID before queued feedback drains would make that feedback
      // undeliverable. A retained commit receipt alone cannot protect it.
      await assertPlaybookArchiveAllowed(requested);
    };
    await assertAuthority();
    if (dryRun || !archived.length) {
      const current = await readRepairFile(requested);
      if (!sameRepairFile(original.stat, current.stat) || !current.bytes.equals(original.bytes)) {
        throw new Error("Playbook changed during archival preview; stop other writers and retry");
      }
      return result;
    }
    const suffix = `${new Date().toISOString().replace(/[:.]/g, "-")}.${crypto.randomUUID()}`;
    const archivePath = `${requested}.archive.retired.${suffix}.yaml`;
    await replacePlaybookWithSnapshot(requested, original, replacement, {
      operation: "archive", snapshotPath: archivePath,
      temporaryPath: `${requested}.archive.${suffix}.tmp`, assertAuthority,
    });
    result.archivePath = archivePath;
    result.changed = true;
    return result;
  };
  // Inspection creates neither locks nor files. Application locks the owner
  // and its policy in the same order as trusted-limit recovery.
  if (dryRun) return archive();
  const locks = [selected.configFile.path, requested].sort();
  return withLock(locks[0], () => withLock(locks[1], archive));
}

type RecoverablePlaybookLimits = {
  -readonly [K in "maxBytes" | "maxNodes" | "maxArrayLength"]: import("./input-limits.js").InputLimits[K];
};

export interface PlaybookLimitRecoveryResult {
  path: string;
  configPath: string;
  dryRun: boolean;
  changed: boolean;
  wouldChange: boolean;
  bulletCount: number;
  originalBytes: number;
  usage: {
    expandedValues: number;
    expandedTextBytes: number;
    maxArrayLength: number;
    normalizedValues: number;
    normalizedBytes: number;
  };
  proposedLimits: RecoverablePlaybookLimits;
  effectiveLimits: import("./input-limits.js").InputLimits;
  backupPath: string | null;
  sha256Before: string;
  sha256After: string;
  preservationVerified: true;
}

/**
 * Explicitly recover the trusted global owner by configuring sufficient bounded
 * limits. The playbook is never rewritten: even formatting and legacy vectors
 * remain byte-for-byte identical. Repository files cannot authorize this path.
 */
export async function recoverTrustedPlaybookLimits(
  filePath: string,
  options: { dryRun?: boolean } = {},
): Promise<PlaybookLimitRecoveryResult> {
  const { resolveTrustedPlaybookPolicy, readGlobalConfigRaw } = await import("./config.js");
  const { CONFIG_INPUT_LIMITS, measureInputUsage, parseJsonInput } = await import("./input-limits.js");
  if (expandPath(filePath).split(/[\\/]/).includes("..")) {
    throw new Error("Limit recovery requires an unambiguous trusted global playbook path without '..' components");
  }
  const requested = path.resolve(expandPath(filePath));
  const selected = await resolveTrustedPlaybookPolicy();
  if (!selected.trusted || requested !== path.resolve(selected.path)) {
    throw new Error("Limit recovery requires the independently configured trusted global playbook; repository, imported, linked, and arbitrary files cannot raise their limits");
  }
  if (requested === path.resolve(selected.configFile.path)) {
    throw new Error("The playbook and its trusted configuration must be different files");
  }
  const dryRun = options.dryRun === true;

  const recover = async (): Promise<PlaybookLimitRecoveryResult> => {
    const policy = await resolveTrustedPlaybookPolicy();
    if (!policy.trusted || policy.path !== selected.path ||
        policy.configFile.path !== selected.configFile.path) {
      throw new Error("Trusted configuration changed while starting recovery; retry with the current global playbook");
    }
    const original = await readRepairFile(requested);
    const configSnapshot = policy.configFile.exists
      ? await readRepairFile(policy.configFile.path, CONFIG_INPUT_LIMITS.maxBytes)
      : null;
    if (configSnapshot) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(configSnapshot.bytes);
      if (policy.configFile.format === "json") {
        const parsed = parseJsonInput(text, CONFIG_INPUT_LIMITS, policy.configFile.path);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Trusted configuration must be an object; recovery will not replace scalar or array configuration");
        }
      } else {
        parseYamlInput(text, CONFIG_INPUT_LIMITS, policy.configFile.path);
        const document = yaml.parseDocument(text);
        if (document.contents !== null && !isMap(document.contents)) {
          throw new Error("Trusted configuration must be a mapping; recovery will not replace scalar or array configuration");
        }
      }
    }
    const { file: configFile, data: configData } = await readGlobalConfigRaw();
    if (configData === null || configFile.path !== policy.configFile.path ||
        configFile.exists !== policy.configFile.exists) {
      throw new Error("Trusted configuration is invalid or changed; no recovery settings were written");
    }
    if (configSnapshot && configFile.format === "json") {
      // JSON.parse can round unsafe integers, accept overflow as Infinity, or
      // discard duplicate keys. A recovery must not rewrite unrelated operator
      // metadata after those losses. Validate before even offering a preview.
      const configText = new TextDecoder("utf-8", { fatal: true }).decode(configSnapshot.bytes);
      assertYamlTokenLimits(configText, CONFIG_INPUT_LIMITS, configFile.path);
      const document = yaml.parseDocument(configText, { resolveKnownTags: false, prettyErrors: false });
      const problem = document.errors[0] ?? document.warnings[0];
      if (problem) throw new Error(`Cannot safely update trusted configuration: ${problem.message.slice(0, 500)}`);
      assertRepairStateIsLossless(configData);
      const roundTrip = parseJsonInput(JSON.stringify(configData), CONFIG_INPUT_LIMITS, configFile.path);
      if (!isDeepStrictEqual(configData, roundTrip)) {
        throw new Error("Cannot safely update trusted configuration without changing unrelated values");
      }
    }

    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original.bytes);
    const raw = parseRepairPlaybook(content, requested);
    assertRepairStateIsLossless(raw);
    const validated = validateStoredPlaybook(raw, PLAYBOOK_REPAIR_INPUT_LIMITS, requested);
    const rawUsage = measureInputUsage(raw, PLAYBOOK_REPAIR_INPUT_LIMITS, requested);
    const normalizedUsage = measureInputUsage(validated, PLAYBOOK_REPAIR_INPUT_LIMITS, requested);
    // Defaults introduced by schema validation must also fit the next write.
    const normalizedYaml = yaml.stringify(validated, { aliasDuplicateObjects: false });
    assertTextSize(normalizedYaml, PLAYBOOK_REPAIR_INPUT_LIMITS.maxBytes, requested);
    let tokens = 0;
    for (const token of new Lexer().lex(content)) {
      if (token !== "\x02" && token !== "\x1f" && !/^[ \t\r\n]*$/.test(token)) tokens++;
    }
    const required: RecoverablePlaybookLimits = {
      maxNodes: Math.max(rawUsage.nodes, normalizedUsage.nodes, Math.ceil(tokens / 4)),
      maxBytes: Math.max(original.bytes.length, Buffer.byteLength(normalizedYaml, "utf8"),
        rawUsage.expandedTextBytes, normalizedUsage.expandedTextBytes),
      maxArrayLength: Math.max(rawUsage.maxArrayLength, normalizedUsage.maxArrayLength),
    };
    const keys = ["maxBytes", "maxNodes", "maxArrayLength"] as const;
    const proposedLimits: RecoverablePlaybookLimits = {
      maxBytes: policy.limits.maxBytes,
      maxNodes: policy.limits.maxNodes,
      maxArrayLength: policy.limits.maxArrayLength,
    };
    const envNames = {
      maxBytes: "CM_PLAYBOOK_MAX_BYTES",
      maxNodes: "CM_PLAYBOOK_MAX_NODES",
      maxArrayLength: "CM_PLAYBOOK_MAX_ARRAY_LENGTH",
    } as const;
    let wouldChange = false;
    for (const key of keys) {
      if (required[key] <= policy.limits[key]) continue;
      const envName = envNames[key];
      if (process.env[envName] !== undefined) {
        throw new Error(`${envName} overrides trusted configuration and is too small for this playbook (${required[key]} required); unset it or explicitly increase it before recovery`);
      }
      if (required[key] > PLAYBOOK_REPAIR_INPUT_LIMITS[key]) {
        throw new InputLimitError(requested, `trusted recovery ${key} ceiling is ${PLAYBOOK_REPAIR_INPUT_LIMITS[key]}`);
      }
      // Leave modest room for subsequent feedback/reflection, bounded by the
      // immutable ceiling. No existing choice is lowered or set to infinity.
      proposedLimits[key] = Math.min(PLAYBOOK_REPAIR_INPUT_LIMITS[key], Math.ceil(required[key] * 1.25));
      wouldChange = true;
    }
    const effectiveLimits = { ...policy.limits, ...proposedLimits };
    parseYamlInput(content, effectiveLimits, requested);
    validateStoredPlaybook(raw, effectiveLimits, requested);
    assertTextSize(normalizedYaml, effectiveLimits.maxBytes, requested);
    assertYamlTokenLimits(normalizedYaml, effectiveLimits, requested);

    const digest = crypto.createHash("sha256").update(original.bytes).digest("hex");
    const result: PlaybookLimitRecoveryResult = {
      path: requested, configPath: policy.configFile.path, dryRun,
      changed: false, wouldChange, bulletCount: (raw.bullets as unknown[]).length,
      originalBytes: original.bytes.length,
      usage: { expandedValues: rawUsage.nodes, expandedTextBytes: rawUsage.expandedTextBytes,
        maxArrayLength: rawUsage.maxArrayLength, normalizedValues: normalizedUsage.nodes,
        normalizedBytes: Buffer.byteLength(normalizedYaml, "utf8") },
      proposedLimits, effectiveLimits, backupPath: null,
      sha256Before: digest, sha256After: digest, preservationVerified: true,
    };

    const assertUnchanged = async (): Promise<void> => {
      const currentPolicy = await resolveTrustedPlaybookPolicy();
      if (!currentPolicy.trusted || currentPolicy.path !== policy.path ||
          currentPolicy.configFile.path !== policy.configFile.path ||
          currentPolicy.configFile.exists !== policy.configFile.exists ||
          !isDeepStrictEqual(currentPolicy.limits, policy.limits)) {
        throw new Error("Trusted configuration changed during recovery; no settings were replaced");
      }
      const current = await readRepairFile(requested);
      if (!sameRepairFile(original.stat, current.stat) || !current.bytes.equals(original.bytes)) {
        throw new Error("Playbook changed during recovery; stop other writers and retry");
      }
      if (configSnapshot) {
        const currentConfig = await readRepairFile(policy.configFile.path, CONFIG_INPUT_LIMITS.maxBytes);
        if (!sameRepairFile(configSnapshot.stat, currentConfig.stat) ||
            !currentConfig.bytes.equals(configSnapshot.bytes)) {
          throw new Error("Configuration changed during recovery; no settings were replaced");
        }
      } else if (await fileExists(policy.configFile.path)) {
        throw new Error("Configuration was created during recovery; retry without replacing it");
      }
    };
    await assertUnchanged();
    if (!wouldChange) return result;

    const previousLimits = configData.playbookLimits;
    const patch = {
      ...(previousLimits && typeof previousLimits === "object" && !Array.isArray(previousLimits)
        ? previousLimits as Record<string, unknown> : {}),
      ...proposedLimits,
    };
    let replacement: string;
    if (policy.configFile.format === "json") {
      replacement = JSON.stringify({ ...configData, playbookLimits: patch }, null, 2);
      parseJsonInput(replacement, CONFIG_INPUT_LIMITS, policy.configFile.path);
    } else {
      const originalConfig = configSnapshot
        ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(configSnapshot.bytes) : "";
      const doc = yaml.parseDocument(originalConfig);
      const problem = doc.errors[0] ?? doc.warnings[0];
      if (problem) throw new Error(`Cannot safely update trusted configuration: ${problem.message}`);
      if (doc.has("playbook_limits")) doc.delete("playbook_limits");
      doc.set("playbookLimits", patch);
      replacement = doc.toString();
      parseYamlInput(replacement, CONFIG_INPUT_LIMITS, policy.configFile.path);
    }
    if (dryRun) return result;

    const directory = path.dirname(policy.configFile.path);
    const suffix = `${new Date().toISOString().replace(/[:.]/g, "-")}.${crypto.randomUUID()}`;
    const temporaryPath = `${policy.configFile.path}.recover-limits.${suffix}.tmp`;
    let temporaryCreated = false;
    let replaced = false;
    let backupVerified = false;
    try {
      if (configSnapshot) {
        const backupPath = `${policy.configFile.path}.backup.recover-limits.${suffix}`;
        const backup = await fs.open(backupPath, "wx", 0o600);
        result.backupPath = backupPath;
        try {
          await backup.writeFile(configSnapshot.bytes);
          await backup.sync();
        } finally {
          await backup.close();
        }
        const verified = await readRepairFile(backupPath, CONFIG_INPUT_LIMITS.maxBytes);
        if (!verified.bytes.equals(configSnapshot.bytes)) throw new Error("Configuration backup verification failed");
        await syncRepairDirectory(directory);
        backupVerified = true;
      }
      const temporary = await fs.open(temporaryPath, "wx", 0o600);
      temporaryCreated = true;
      try {
        await temporary.writeFile(replacement, "utf8");
        await temporary.sync();
      } finally {
        await temporary.close();
      }
      const staged = await readRepairFile(temporaryPath, CONFIG_INPUT_LIMITS.maxBytes);
      if (!staged.bytes.equals(Buffer.from(replacement, "utf8"))) throw new Error("Recovery settings verification failed");
      await assertUnchanged();
      await fs.rename(temporaryPath, policy.configFile.path);
      replaced = true;
      temporaryCreated = false;
      await syncRepairDirectory(directory);
      result.changed = true;
      return result;
    } catch (err) {
      const state = replaced ? "Recovery settings installed, but final directory flush failed" : "Limit recovery aborted";
      const backup = result.backupPath
        ? `; ${backupVerified ? "verified configuration backup" : "configuration backup (may be incomplete)"}: ${result.backupPath}` : "";
      throw new Error(`${state}; playbook was not modified${backup}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (temporaryCreated) await fs.unlink(temporaryPath).catch(() => {});
    }
  };
  if (dryRun) return recover();
  const locks = [selected.configFile.path, requested].sort();
  return withLock(locks[0], () => withLock(locks[1], recover));
}

export interface PlaybookRecoveryResult {
  playbook: Playbook;
  backupPath: string | null;
  errorType: "parse_error" | "validation_error" | "truncation" | "unknown";
  originalError: Error;
}

/**
 * Recover from a corrupt or malformed playbook file.
 *
 * Prioritizes data safety:
 * 1. Backs up the corrupt file to {path}.backup.{timestamp}
 * 2. Logs the corruption details
 * 3. Creates a fresh empty playbook
 * 4. Returns recovery result with backup location
 *
 * @param playbookPath - Path to the corrupt playbook file
 * @param error - The error that was thrown during loading
 * @returns Recovery result with new playbook and backup info
 */
export async function recoverCorruptPlaybook(
  playbookPath: string,
  error: Error,
): Promise<PlaybookRecoveryResult> {
  // Resource limits, I/O failures and unexpected implementation errors are
  // not evidence of corruption. Never offer an empty replacement for them.
  if (!(error instanceof YAMLParseError) && !(error instanceof PlaybookValidationError)) throw error;
  const expanded = expandPath(playbookPath);
  const newPlaybook = createEmptyPlaybook(path.basename(expanded, path.extname(expanded)));
  const { assertPlaybookWriteAllowed } = await import("./reflection-commit.js");
  await assertPlaybookWriteAllowed(expanded, newPlaybook);
  let backupPath: string | null = null;

  // Determine error type for better diagnostics
  let errorType: PlaybookRecoveryResult["errorType"] = "unknown";
  if (
    error.message.includes("YAML") ||
    error.message.includes("parse") ||
    error.message.includes("Unexpected")
  ) {
    errorType = "parse_error";
  } else if (
    error.message.includes("validation") ||
    error.message.includes("invalid") ||
    error.name === "ZodError"
  ) {
    errorType = "validation_error";
  } else if (error.message.includes("truncat") || error.message.includes("incomplete")) {
    errorType = "truncation";
  }

  // Step 1: A replacement is safe to offer only after the original is backed
  // up. Use a unique, exclusive destination so concurrent attempts cannot
  // overwrite an earlier recovery copy.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const candidateBackup = `${expanded}.backup.${timestamp}.${crypto.randomUUID()}`;
  try {
    await fs.copyFile(expanded, candidateBackup, constants.COPYFILE_EXCL);
    backupPath = candidateBackup;
    log(`Backed up corrupt playbook to: ${backupPath}`, true);
  } catch (backupErr: any) {
    throw new Error(
      `Playbook recovery aborted: could not create backup at ${candidateBackup}: ${backupErr.message}`,
      { cause: backupErr },
    );
  }

  // Step 2: Log the corruption details
  logError(`Playbook recovery triggered for ${expanded}`);
  logError(`Error type: ${errorType}`);
  logError(`Original error: ${error.message}`);

  if (backupPath) {
    log(`Your original data was saved to: ${backupPath}`, true);
    log(`You can attempt manual recovery by examining the backup file.`, true);
  }

  // Step 3: Log recovery instructions for the replacement prepared above.
  log(`Created new empty playbook. Previous rules need manual recovery from backup.`, true);
  log(`To recover manually:`, true);
  log(`  1. Open ${backupPath || "the backup file"}`, true);
  log(`  2. Fix any syntax errors`, true);
  log(`  3. Copy valid bullets to the new playbook`, true);

  return {
    playbook: newPlaybook,
    backupPath,
    errorType,
    originalError: error,
  };
}

/**
 * Load playbook with automatic recovery on corruption.
 *
 * Use this when you want graceful degradation instead of hard failure.
 * Returns both the playbook and recovery info if recovery was needed.
 */
export async function loadPlaybookWithRecovery(
  filePath: string,
): Promise<{ playbook: Playbook; recovered: boolean; recovery?: PlaybookRecoveryResult }> {
  try {
    const playbook = await loadPlaybook(filePath);
    return { playbook, recovered: false };
  } catch (err: any) {
    // Filesystem failures are not evidence that learned state is corrupt.
    if (!(err instanceof YAMLParseError) && !(err instanceof PlaybookValidationError)) {
      throw err;
    }

    const recovery = await recoverCorruptPlaybook(filePath, err);
    return {
      playbook: recovery.playbook,
      recovered: true,
      recovery,
    };
  }
}

// --- Cascading & Merging ---

export async function loadBlockedLog(logPath: string): Promise<ToxicEntry[]> {
  const expanded = expandPath(logPath);

  try {
    const content = await readBoundedFile(expanded, PLAYBOOK_INPUT_LIMITS.maxBytes);
    const entries: ToxicEntry[] = [];

    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const entry = JSON.parse(trimmed);
        // Validate required fields
        if (entry.id && entry.content) {
          entries.push(entry);
        }
      } catch {
        // Skip malformed lines - don't let one bad line corrupt the whole log
        warn(`Skipping malformed line in blocked log: ${trimmed.slice(0, 50)}...`);
      }
    }
    return entries;
  } catch (err: any) {
    if (err?.code === "ENOENT" && !(await fileExists(expanded))) return [];
    // Ignoring an unreadable or oversized block list would silently re-enable
    // rules the user explicitly blocked.
    throw err;
  }
}

export async function appendBlockedLog(entry: BlockedEntry, logPath: string): Promise<void> {
  const expanded = expandPath(logPath);
  await withLock(expanded, async () => {
    await ensureDir(path.dirname(expanded));
    await fs.appendFile(expanded, JSON.stringify(entry) + "\n", "utf-8");
  });
}

/** Record one forget decision, reusing a replacement reserved before a failed save. */
export async function reserveForgetBlock(entry: BlockedEntry, logPath: string): Promise<BlockedEntry> {
  const expanded = expandPath(logPath);
  return withLock(expanded, async () => {
    await ensureDir(path.dirname(expanded));
    let content = "";
    try {
      content = await readBoundedFile(expanded, PLAYBOOK_INPUT_LIMITS.maxBytes);
    } catch (err: any) {
      if (err?.code !== "ENOENT" || await fileExists(expanded)) throw err;
    }
    const lines = content.split("\n");
    const matches: Array<{ index: number; entry: BlockedEntry }> = [];
    for (const [index, line] of lines.entries()) {
      let previous;
      try { previous = JSON.parse(line); } catch { continue; }
      if (previous?.id === entry.id && previous.content === entry.content && previous.reason === entry.reason) {
        if (previous.replacementId !== undefined && (typeof previous.replacementId !== "string"
          || !previous.replacementId.trim())) throw new Error(`Invalid inversion receipt for ${entry.id}`);
        matches.push({ index, entry: previous });
      }
    }
    const priorIds = new Set(matches.map(match => match.entry.replacementId).filter(Boolean));
    if (priorIds.size > 1) throw new Error(`Conflicting inversion receipts for ${entry.id}`);
    const replacementId = [...priorIds][0] ?? entry.replacementId;
    if (matches.length) {
      // A retry after the block write must use its reserved replacement ID.
      // Upgrade pre-receipt rows in place without disturbing other decisions.
      if (replacementId && priorIds.size === 0) {
        for (const match of matches) {
          lines[match.index] = JSON.stringify({ ...match.entry, replacementId });
        }
        const updated = lines.join("\n");
        assertTextSize(updated, PLAYBOOK_INPUT_LIMITS.maxBytes, expanded);
        await atomicWrite(expanded, updated);
      }
      return { ...matches[0].entry, replacementId };
    }
    const updated = content + (content && !content.endsWith("\n") ? "\n" : "") + JSON.stringify(entry) + "\n";
    assertTextSize(updated, PLAYBOOK_INPUT_LIMITS.maxBytes, expanded);
    await atomicWrite(expanded, updated);
    return entry;
  });
}

/**
 * Remove an entry from the blocked log by bullet ID.
 * This is needed when un-deprecating a bullet that was forgotten.
 */
export async function removeFromBlockedLog(
  bulletId: string, logPath: string, decisions?: readonly BlockedEntry[],
): Promise<boolean> {
  const expanded = expandPath(logPath);
  const key = (entry: BlockedEntry) =>
    JSON.stringify([entry.content, entry.reason, entry.forgottenAt, entry.replacementId ?? null]);
  const selected = decisions && new Set(decisions.map(key));
  if (selected?.size === 0) return false;
  return withLock(expanded, async () => {
    try {
      const content = await readBoundedFile(expanded, PLAYBOOK_INPUT_LIMITS.maxBytes);
      // Retain the exact bytes of other decisions, including malformed legacy lines.
      const kept = content.split(/(?<=\n)/).filter(line => {
        let entry;
        try { entry = JSON.parse(line); } catch { return true; }
        return entry?.id !== bulletId || (selected !== undefined && !selected.has(key(entry)));
      }).join("");
      if (kept === content) return false;
      await atomicWrite(expanded, kept);
      return true;
    } catch (err: any) {
      if (err?.code === "ENOENT" && !(await fileExists(expanded))) return false;
      throw err;
    }
  });
}

export function mergePlaybooks(global: Playbook, repo: Playbook | null): Playbook {
  if (!repo) return global;

  const merged = createEmptyPlaybook("merged-playbook");
  merged.metadata = { ...global.metadata };

  const bulletMap = new Map<string, PlaybookBullet>();

  for (const b of global.bullets) {
    bulletMap.set(b.id, b);
  }

  for (const b of repo.bullets) {
    bulletMap.set(b.id, b);
  }

  merged.bullets = Array.from(bulletMap.values());

  // Deduplicate deprecated patterns
  const seenPatterns = new Set<string>();
  const uniqueDeprecatedPatterns: Array<
    z.infer<typeof import("./types.js").DeprecatedPatternSchema>
  > = [];

  for (const p of [...global.deprecatedPatterns, ...repo.deprecatedPatterns]) {
    if (!seenPatterns.has(p.pattern)) {
      seenPatterns.add(p.pattern);
      uniqueDeprecatedPatterns.push(p);
    }
  }

  merged.deprecatedPatterns = uniqueDeprecatedPatterns;

  return merged;
}

export interface MergedPlaybookWithSources {
  playbook: Playbook;
  /** Git root whose `.cass/playbook.yaml` was merged in, or null when none was. */
  repoRoot: string | null;
  /**
   * Ids of bullets that came from the repo playbook. A repo playbook is
   * implicitly scoped to its repository, so its `scope: workspace` bullets may
   * omit `workspace` (portable across clones) and still apply there (#81).
   */
  repoBulletIds: Set<string>;
}

/** Resolve a portable workspace rule using the playbook it came from. */
export function ruleWorkspace(
  bullet: PlaybookBullet,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): string | undefined {
  if (bullet.scope !== "workspace") return undefined;
  if (bullet.workspace?.trim()) return bullet.workspace;
  return sources?.repoBulletIds.has(bullet.id) ? sources.repoRoot ?? undefined : undefined;
}

/** Keep the meaning and applicability of a rule when projecting a short list. */
export function ruleDisplayMetadata(
  bullet: PlaybookBullet,
  redact: (text: string) => string,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
) {
  const negative = isAntiPattern(bullet);
  const workspace = ruleWorkspace(bullet, sources);
  return {
    scope: bullet.scope,
    ...(bullet.scopeKey ? { scopeKey: redact(bullet.scopeKey) } : {}),
    ...(workspace ? { workspace: redact(workspace) } : {}),
    kind: bullet.kind,
    type: negative ? "anti-pattern" as const : "rule" as const,
    isNegative: negative,
    state: bullet.state,
  };
}

/** Only format projected, already redacted selectors. */
export function formatRuleScope(rule: { scope: string; scopeKey?: string; workspace?: string }): string {
  if (rule.scope === "global") return "global";
  const selector = rule.scope === "workspace" ? rule.workspace : rule.scopeKey;
  return `${rule.scope}: ${selector?.trim() || "unspecified"}`;
}

/** Freeze the instruction that was actually evaluated, before any refinement. */
export function snapshotRuleDefinition(data: NewBulletData): RuleValidationRecord["rule"] {
  return {
    content: data.content,
    scope: data.scope || "global",
    ...(data.scopeKey !== undefined ? { scopeKey: data.scopeKey } : {}),
    ...(data.workspace !== undefined ? { workspace: data.workspace } : {}),
    kind: data.kind || "workflow_rule",
    type: data.type || "rule",
    isNegative: data.isNegative || false,
  };
}

export function validationMatchesRule(
  record: RuleValidationRecord,
  bullet: PlaybookBullet,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): boolean {
  const rule = record.rule;
  return rule.content === bullet.content && rule.kind === bullet.kind &&
    rule.type === bullet.type && rule.isNegative === bullet.isNegative &&
    sameRuleScope(rule, { ...bullet, workspace: ruleWorkspace(bullet, sources) });
}

/** Preserve observations across retries and consolidation without changing confidence. */
export function appendValidationHistory(bullet: PlaybookBullet, records: readonly RuleValidationRecord[]): number {
  if (records.length === 0) return 0;
  const identity = (record: RuleValidationRecord): string => {
    const { validatedAt: _time, ...observation } = RuleValidationRecordSchema.parse(record);
    return crypto.createHash("sha256").update(JSON.stringify(observation)).digest("hex");
  };
  const history = bullet.validationHistory ?? [];
  const known = new Set(history.map(identity));
  const added: RuleValidationRecord[] = [];
  for (const record of records) {
    const key = identity(record);
    if (known.has(key)) continue;
    known.add(key);
    added.push(structuredClone(record));
  }
  if (added.length > 0) bullet.validationHistory = [...history, ...added];
  return added.length;
}

export async function loadMergedPlaybook(
  config: Config,
  options: MergedPlaybookOptions = {},
): Promise<Playbook> {
  return (await loadMergedPlaybookWithSources(config, options)).playbook;
}

export interface MergedPlaybookOptions {
  cwd?: string;
  globalOnly?: boolean;
  /**
   * Agent-facing hydration excludes ambiguous feedback targets even in
   * keyword mode, and can additionally suppress existing paraphrases of
   * forgotten instructions. Persistence, explicit editing and structured
   * transfers keep the stored definitions.
   */
  semanticBlocks?: {
    applies: (bullet: PlaybookBullet, sources: MergedPlaybookWithSources) => boolean;
    /**
     * Prepare privacy for this complete applicable snapshot before optional
     * semantic suppression or provider work. Runs even when semantic search
     * is disabled or no comparable forget receipts exist.
     */
    prepareSourcePolicy?: (candidates: readonly PlaybookBullet[], sources: MergedPlaybookWithSources) => Promise<Config["sanitization"]>;
    /** Shared with subsequent ranking so filtering cannot restart its budget. */
    signal?: AbortSignal;
  };
}

/**
 * Count occurrences before scope and lifecycle filtering, just as mark and
 * outcome do. A repository owns every ID it defines, even when its own
 * definition is ambiguous. Never fall back to the shadowed global rule.
 */
function ambiguousRetrievalRules(
  global: Playbook,
  repo: Playbook | null,
  repoBulletIds: ReadonlySet<string>,
): Map<string, PlaybookBullet[]> {
  const first = new Map<string, PlaybookBullet>();
  const duplicates = new Map<string, PlaybookBullet[]>();
  for (const owner of [global, repo]) {
    if (!owner) continue;
    for (const bullet of owner.bullets) {
      if (owner === global && repoBulletIds.has(bullet.id)) continue;
      const prior = first.get(bullet.id);
      if (!prior) {
        first.set(bullet.id, bullet);
        continue;
      }
      const group = duplicates.get(bullet.id) ?? [prior];
      group.push(bullet);
      duplicates.set(bullet.id, group);
    }
  }
  return duplicates;
}

/**
 * Resolve the repository playbook used for both retrieval and feedback.
 * A linked worktree prefers its own playbook, then the main worktree's file.
 * Returning the expected local path when neither exists preserves the
 * repository's block-log location without creating a playbook during lookup.
 */
export async function resolveRepoPlaybookPath(
  options: { cwd?: string } = {},
): Promise<string | null> {
  const repoDir = await resolveRepoDir(options.cwd);
  if (!repoDir) return null;
  const repoPath = path.join(repoDir, "playbook.yaml");
  if (await fileExists(repoPath)) return repoPath;

  const gitRoot = path.dirname(repoDir);
  const mainRoot = resolveProjectRoot(gitRoot);
  if (mainRoot !== normalizeWorkspacePath(gitRoot)) {
    const mainRepoPath = path.join(mainRoot, ".cass", "playbook.yaml");
    if (await fileExists(mainRepoPath)) return mainRepoPath;
  }
  return repoPath;
}

/**
 * Load the global playbook merged with the repo playbook of the git checkout
 * containing `options.cwd` (default: the process cwd), and report which
 * bullets came from the repo playbook. Pass globalOnly when there is no
 * trusted session workspace: global block decisions still apply.
 */
export async function loadMergedPlaybookWithSources(
  config: Config,
  options: MergedPlaybookOptions = {},
): Promise<MergedPlaybookWithSources & { blockedBulletIds: Set<string>; blockWarnings: string[] }> {
  const globalPlaybook = await loadPlaybook(config.playbookPath);

  let repoPlaybook: Playbook | null = null;
  const repoPath = options.globalOnly ? null : await resolveRepoPlaybookPath(options);
  const repoDir = repoPath ? path.dirname(repoPath) : null;

  if (repoPath && (await fileExists(repoPath))) {
    repoPlaybook = await loadPlaybook(repoPath, { untrusted: true });
  }

  const repoRoot = repoPlaybook && repoDir ? path.dirname(repoDir) : null;
  const repoBulletIds = new Set(repoPlaybook ? repoPlaybook.bullets.map((b) => b.id) : []);

  const merged = mergePlaybooks(globalPlaybook, repoPlaybook);
  const sources = { playbook: merged, repoRoot, repoBulletIds };
  const decisions = await loadRuleBlockDecisions(repoDir);
  const deterministicBlock = createRuleBlockFilter(decisions);
  let isBlocked = deterministicBlock;
  const blockWarnings: string[] = [];
  const semanticBlocks = options.semanticBlocks;
  const eligible = (bullet: PlaybookBullet) => semanticBlocks !== undefined
    && !deterministicBlock(bullet, repoBulletIds.has(bullet.id)) && semanticBlocks.applies(bullet, sources);
  let withheld: PlaybookBullet[] = [];
  if (semanticBlocks) {
    const duplicates = ambiguousRetrievalRules(globalPlaybook, repoPlaybook, repoBulletIds);
    if (duplicates.size) {
      // Only change this retrieval view. Keep the original inventories for
      // forget receipt provenance, diagnostics, and subsequent correction.
      sources.playbook = { ...merged, bullets: merged.bullets.filter(bullet => !duplicates.has(bullet.id)) };
      withheld = getActiveBullets({ bullets: [...duplicates.values()].flat() }).filter(eligible);
      const ids = new Set(withheld.map(bullet => bullet.id));
      if (ids.size) {
        blockWarnings.push(`Skipped ${ids.size} ambiguous rule ID${ids.size === 1 ? "" : "s"}. `
          + "Assign distinct IDs to duplicate entries within each playbook, including retired entries.");
      }
    }
  }
  const candidates = semanticBlocks ? getActiveBullets(sources.playbook).filter(eligible) : [];
  // Onboarding protects the entire session using every applicable source,
  // even when the corresponding instruction cannot be shown or embedded.
  const semanticConfig = semanticBlocks?.prepareSourcePolicy
    ? { ...config, sanitization: await semanticBlocks.prepareSourcePolicy(candidates.concat(withheld), sources) }
    : config;
  if (semanticBlocks && decisions.length > 0 && semanticConfig.semanticSearchEnabled !== false
    && semanticConfig.embeddingModel?.trim() !== "none") {
    if (candidates.length > 0) {
      const { buildSemanticDedupIndex, semanticRuleBlockMatcher, semanticRuleBlockSources } = await import("./semantic.js");
      // A repo shadow must not become the source of an older global receipt.
      const retained = [
        ...globalPlaybook.bullets.map(bullet => ({ bullet, repo: false })),
        ...(repoPlaybook?.bullets ?? []).map(bullet => ({ bullet, repo: true })),
      ];
      const forgotten = semanticRuleBlockSources(decisions, retained);
      const candidateMeanings = new Set(candidates.map(ruleInterpretationKey));
      const relevantBlocks = new Map([...forgotten.interpretations].filter(([, meanings]) =>
        [...meanings].some(meaning => candidateMeanings.has(meaning))));
      const interpretations = new Set([...relevantBlocks.values()].flatMap(values => [...values]));
      const comparable = candidates.filter(bullet => interpretations.has(ruleInterpretationKey(bullet)));
      const blockSources = forgotten.bullets.filter(bullet => relevantBlocks.has(bullet.content));
      // Unknown legacy provenance and corrective pitfalls cannot authorize an
      // embedding request merely because a block log happens to be present.
      if (blockSources.length > 0 && comparable.length > 0) {
        const index = await buildSemanticDedupIndex([...comparable, ...blockSources],
          [...relevantBlocks.keys()], semanticConfig, {
            workspace: options.cwd, repoRoot, signal: semanticBlocks.signal,
            fallbackMessage: "Forgotten-rule paraphrase filtering unavailable; using exact and word-overlap protection.",
            onFallback: warning => blockWarnings.push(warning),
          });
        isBlocked = createRuleBlockFilter(decisions, semanticRuleBlockMatcher(index, relevantBlocks));
      }
    }
  }
  const blockedBulletIds = new Set<string>();
  for (const bullet of sources.playbook.bullets) {
    if (!isBlocked(bullet, repoBulletIds.has(bullet.id))) continue;
    blockedBulletIds.add(bullet.id);
    // A legacy file may contain two occurrences with the same ID.
    if (!bullet.deprecated) retireBullet(bullet, "BLOCKED_CONTENT");
  }
  return { ...sources, blockedBulletIds, blockWarnings };
}

export type BlockCandidate = Pick<PlaybookBullet, "content"> & Partial<Pick<PlaybookBullet, "kind" | "type" | "id" | "isNegative">>;

export interface RuleBlockDecision {
  entry: BlockedEntry;
  repo: boolean;
}

/** Snapshot all applicable decisions before optional provider work. */
export async function loadRuleBlockDecisions(repoDir: string | null): Promise<RuleBlockDecision[]> {
  const globalBlocked = await loadBlockedLog(path.join(resolveGlobalDir(), "blocked.log"));
  const globalToxic = await loadBlockedLog(path.join(resolveGlobalDir(), "toxic_bullets.log"));
  const repoBlocked = repoDir ? await loadBlockedLog(path.join(repoDir, "blocked.log")) : [];
  const repoToxic = repoDir ? await loadBlockedLog(path.join(repoDir, "toxic.log")) : [];
  return [
    ...[...globalBlocked, ...globalToxic].map(entry => ({ entry, repo: false })),
    ...[...repoBlocked, ...repoToxic].map(entry => ({ entry, repo: true })),
  ];
}

/** Include receipts and provenance, so a stale semantic preparation cannot commit. */
export function ruleBlockDecisionKey(decisions: readonly RuleBlockDecision[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(decisions)).digest("hex");
}

/** Compile the same project and global forget decisions for retrieval and learning. */
export async function loadRuleBlockFilter(repoDir: string | null): Promise<(bullet: BlockCandidate, repository?: boolean) => boolean> {
  return createRuleBlockFilter(await loadRuleBlockDecisions(repoDir));
}

/** Pure decisions only; optional semantic vectors must be prepared before write locks. */
export function createRuleBlockFilter(
  allBlocked: readonly RuleBlockDecision[],
  semanticMatch?: (candidate: BlockCandidate, blocked: string) => boolean,
): (bullet: BlockCandidate, repository?: boolean) => boolean {
  if (!allBlocked.length) return () => false;

  // Identical blocks share tokenization, while each decision still matters
  // when checking whether a stored inversion is the authorized replacement.
  const groups = new Map<string, RuleBlockDecision[]>();
  for (const block of allBlocked) {
    const key = ruleTextKey(block.entry.content);
    const group = groups.get(key);
    if (group) group.push(block);
    else groups.set(key, [block]);
  }
  const blockedMeta = Array.from(groups, ([key, blocks]) => ({
    key, blocks, tokens: new Set(tokenize(blocks[0].entry.content)),
    clauses: splitDirectiveClauses(blocks[0].entry.content),
  }));
  return (b, repository = false) => {
    const key = ruleTextKey(b.content);
    const tokens = new Set(tokenize(b.content));
    const clauses = splitDirectiveClauses(b.content);
    return blockedMeta.some(meta => {
      // Generated inversions retain a receipt-bound exception. Copying one
      // or introducing an independent ban must not grant that exception anew.
      if (meta.blocks.some(({ entry }) => b.content === forgottenAntiPatternContent(entry.content, entry.reason))) {
        return !(b.id && b.type === "anti-pattern" && b.isNegative && meta.blocks.every(({ entry, repo }) =>
          entry.replacementId === b.id && repo === repository
          && b.content === forgottenAntiPatternContent(entry.content, entry.reason)));
      }
      // Exact instructions remain blocked even when their own clauses give
      // opposing advice in different contexts. This key preserves code literals.
      if (meta.key === key) return true;
      // A known change of action or applicability also vetoes high word
      // overlap; lexical fallback must not override a meaningful correction.
      if (directivesDisagree(clauses, meta.clauses, { semantic: true })) return false;
      if (semanticMatch && meta.blocks.some(({ entry }) => semanticMatch(b, entry.content))) return true;
      // The smaller/larger ratio bounds the best possible Jaccard score.
      const maxOverlap = Math.min(tokens.size, meta.tokens.size);
      return maxOverlap > 0.85 * Math.max(tokens.size, meta.tokens.size)
        && jaccardSimilaritySets(tokens, meta.tokens) > 0.85;
    });
  };
}

// --- Bullet Management ---

export function findBullet(playbook: Playbook, id: string): PlaybookBullet | undefined {
  return playbook.bullets.find((b) => b.id === id);
}

/** Private archive excerpts are exposed through source-aware why, not generic rule output. */
export function omitPrivateValidationHistory(bullet: PlaybookBullet): Omit<PlaybookBullet, "validationHistory"> {
  const { validationHistory: _history, ...details } = bullet;
  return details;
}

type PartialBulletData = Partial<z.infer<typeof PlaybookBulletSchema>> & {
  content: string;
  category: string;
};

export function addBullet(
  playbook: Playbook,
  data: PartialBulletData,
  sourceSession: string,
  defaultDecayHalfLifeDays: number = 90,
  sourceAgent: string = extractAgentFromPath(sourceSession),
): PlaybookBullet {
  const requestedId =
    typeof data.id === "string" && data.id.trim() !== "" ? data.id.trim() : undefined;
  if (requestedId && playbook.bullets.some((b) => b.id === requestedId)) {
    throw new Error(`Bullet id already exists: ${requestedId}`);
  }

  const newBullet: PlaybookBullet = {
    id: requestedId ?? generateBulletId(),
    content: data.content,
    category: data.category,
    kind: data.kind || "workflow_rule",
    type: data.type || "rule",
    isNegative: data.isNegative || false,
    scope: data.scope || "global",
    scopeKey: data.scopeKey,
    workspace: data.workspace,
    source: data.source || "learned",
    tags: data.tags || [],
    searchPointer: data.searchPointer,
    state: "draft",
    maturity: "candidate",
    createdAt: now(),
    updatedAt: now(),
    sourceSessions: [sourceSession],
    sourceAgents: [sourceAgent],
    helpfulCount: 0,
    harmfulCount: 0,
    feedbackEvents: [],
    deprecated: false,
    pinned: false,
    deprecatedAt: undefined,
    confidenceDecayHalfLifeDays: data.confidenceDecayHalfLifeDays ?? defaultDecayHalfLifeDays,
  };

  playbook.bullets.push(newBullet);
  return newBullet;
}

export function deprecateBullet(
  playbook: Playbook,
  id: string,
  reason: string,
  replacedBy?: string,
): boolean {
  const bullet = findBullet(playbook, id);
  if (!bullet) return false;
  retireBullet(bullet, reason, replacedBy);
  return true;
}

function retireBullet(bullet: PlaybookBullet, reason: string, replacedBy?: string): void {
  bullet.deprecated = true;
  bullet.deprecatedAt = now();
  bullet.deprecationReason = reason;
  bullet.replacedBy = replacedBy;
  bullet.state = "retired";
  bullet.maturity = "deprecated";
  bullet.updatedAt = now();
}

// --- Feedback-derived warnings ---

const WITHDRAWN_FEEDBACK_INVERSION_REASON = "Harmful evidence for this warning was retracted";

/** Only a known automatic retirement can acquire a warning from new harm. */
export function isFeedbackRetired(bullet: PlaybookBullet): boolean {
  if (bullet.replacedBy || !(bullet.deprecated || bullet.maturity === "deprecated" || bullet.state === "retired")) return false;
  return bullet.deprecationReason === FEEDBACK_DEPRECATION_REASON ||
    bullet.deprecationReason === SCORE_FEEDBACK_DEPRECATION_REASON;
}

/** Bind delayed feedback to the exact instruction, independent of its score or lifecycle. */
export function feedbackDefinitionHash(bullet: PlaybookBullet): string {
  return crypto.createHash("sha256").update(JSON.stringify([
    bullet.id, bullet.createdAt, bullet.content, bullet.category,
    bullet.scope, bullet.scopeKey ?? null, bullet.workspace ?? null,
    bullet.kind, bullet.type, bullet.isNegative,
  ])).digest("hex");
}

function warningDefinitionHash(warning: PlaybookBullet): string {
  return crypto.createHash("sha256").update(JSON.stringify([
    feedbackDefinitionHash(warning), [...warning.tags].sort(),
    warning.confidenceDecayHalfLifeDays ?? null,
  ])).digest("hex");
}

function hasInversionEvidence(bullet: PlaybookBullet, config: Config): boolean {
  const { decayedHarmful, decayedHelpful } = getDecayedCounts(bullet, config);
  return decayedHarmful >= (config.pruneHarmfulThreshold ?? 3) - 0.01 &&
    decayedHarmful > decayedHelpful * 2;
}

/**
 * Convert sufficiently supported harmful advice into one independent warning.
 * The source stays retired. A previously retired source requires new harmful
 * evidence and a known automatic retirement, never a manual/merge decision.
 * All callers save the source and warning together in their owning playbook.
 */
export function applyFeedbackInversion(
  playbook: Playbook,
  bullet: PlaybookBullet,
  config: Config,
  options: { newHarmfulEvidence?: boolean } = {},
): InversionReport | undefined {
  const retired = bullet.deprecated || bullet.maturity === "deprecated" || bullet.state === "retired";
  if (bullet.pinned || bullet.replacedBy || isAntiPattern(bullet) ||
      (retired && !(options.newHarmfulEvidence && isFeedbackRetired(bullet))) ||
      !hasInversionEvidence(bullet, config)) return undefined;
  // Never attach a warning to a different occurrence of an ambiguous ID.
  const sources = playbook.bullets.filter(candidate => candidate.id === bullet.id);
  if (sources.length !== 1 || sources[0] !== bullet) return undefined;

  const cleaned = bullet.content.replace(/^(always |prefer |use |try |consider |ensure )/i, "").trim();
  const content = `AVOID: ${cleaned}. Marked harmful ${bullet.harmfulCount} times`;
  const harmful = bullet.feedbackEvents.filter(event => event.type === "harmful");
  const warning: PlaybookBullet = {
    id: generateBulletId(), content, category: bullet.category,
    kind: "anti_pattern", type: "anti-pattern", isNegative: true,
    scope: bullet.scope, scopeKey: bullet.scopeKey, workspace: bullet.workspace,
    source: "learned", state: "active", maturity: "candidate",
    createdAt: now(), updatedAt: now(),
    sourceSessions: [...bullet.sourceSessions], sourceAgents: [...bullet.sourceAgents],
    tags: [...new Set([...bullet.tags, "inverted", "anti-pattern"])],
    feedbackEvents: [], helpfulCount: 0, harmfulCount: 0, deprecated: false, pinned: false,
    confidenceDecayHalfLifeDays: bullet.confidenceDecayHalfLifeDays,
  };
  warning.feedbackInversion = {
    sourceId: bullet.id,
    sourceDefinitionHash: feedbackDefinitionHash(bullet),
    warningDefinitionHash: warningDefinitionHash(warning),
    evidenceKeys: [...new Set(harmful.map(event => retractionKey(feedbackIdentity(event))))],
    harmfulEventCount: harmful.length,
  };
  playbook.bullets.push(warning);
  retireBullet(bullet, `Inverted to anti-pattern: ${warning.id}`, warning.id);
  return {
    originalId: bullet.id, originalContent: bullet.content,
    antiPatternId: warning.id, antiPatternContent: warning.content,
    bulletId: bullet.id, reason: "Marked as blocked/anti-pattern",
  };
}

function matchesFeedbackInversion(source: PlaybookBullet, warning: PlaybookBullet): boolean {
  const receipt = warning.feedbackInversion;
  return receipt !== undefined && receipt.sourceId === source.id &&
    receipt.sourceDefinitionHash === feedbackDefinitionHash(source) &&
    receipt.warningDefinitionHash === warningDefinitionHash(warning) &&
    warning.kind === "anti_pattern" && warning.type === "anti-pattern" && warning.isNegative &&
    warning.scope === source.scope && warning.scopeKey === source.scopeKey && warning.workspace === source.workspace;
}

/** A verified inverse that an explicit undo may retire together with its source. */
export function findFeedbackInversion(
  playbook: Pick<Playbook, "bullets">,
  source: PlaybookBullet,
): PlaybookBullet | undefined {
  if (!source.replacedBy || source.deprecationReason !== `Inverted to anti-pattern: ${source.replacedBy}`) return undefined;
  const candidates = playbook.bullets.filter(bullet => bullet.id === source.replacedBy);
  return candidates.length === 1 && matchesFeedbackInversion(source, candidates[0]) ? candidates[0] : undefined;
}

/** Reconnect a transferred warning when its source merged into a local copy. */
export function linkImportedFeedbackInversion(
  source: PlaybookBullet, imported: PlaybookBullet, warning: PlaybookBullet, config: Config,
): void {
  if (source.pinned || source.replacedBy || !imported.deprecated ||
      imported.replacedBy !== warning.id || imported.deprecationReason !== `Inverted to anti-pattern: ${warning.id}` ||
      warning.deprecated || warning.state === "retired" || warning.maturity === "deprecated" ||
      !matchesFeedbackInversion(imported, warning) || !matchesFeedbackInversion(source, warning)) return;
  const retired = source.deprecated || source.state === "retired" || source.maturity === "deprecated";
  if ((retired && !isFeedbackRetired(source)) || !hasInversionEvidence(source, config)) return;
  retireBullet(source, imported.deprecationReason, warning.id);
}

/**
 * Retracting the source evidence also retracts an unchanged warning with no
 * independent feedback. Mere passage of time never restores old advice.
 * Run after undo/scrub/import corrections; edited, pinned, manually retired,
 * or independently judged warnings keep their own lifecycle.
 */
export function reconcileFeedbackInversions(
  playbook: Playbook,
  config: Config,
  options: { restoreSources?: boolean; changedBulletIds?: ReadonlySet<string> } = {},
): string[] {
  const byId = new Map<string, PlaybookBullet[]>();
  for (const bullet of playbook.bullets) {
    const matches = byId.get(bullet.id) ?? [];
    matches.push(bullet);
    byId.set(bullet.id, matches);
  }
  const withdrawn: string[] = [];
  for (const warning of playbook.bullets) {
    const receipt = warning.feedbackInversion;
    if (!receipt || (options.changedBulletIds && !options.changedBulletIds.has(receipt.sourceId) &&
        !options.changedBulletIds.has(warning.id)) ||
        warning.pinned || warning.feedbackEvents.length || warning.helpfulCount || warning.harmfulCount ||
        byId.get(warning.id)?.length !== 1) continue;
    const sources = byId.get(receipt.sourceId);
    const source = sources?.length === 1 ? sources[0] : undefined;
    if (!source || !matchesFeedbackInversion(source, warning)) continue;
    const linked = source.replacedBy === warning.id &&
      source.deprecationReason === `Inverted to anti-pattern: ${warning.id}`;
    const restored = !source.replacedBy && !source.deprecated && source.maturity !== "deprecated" && source.state !== "retired";
    if (!linked && !restored) continue;
    const warningRetired = warning.deprecated || warning.maturity === "deprecated" || warning.state === "retired";
    if (warningRetired && warning.deprecationReason !== WITHDRAWN_FEEDBACK_INVERSION_REASON) continue;
    const harmful = source.feedbackEvents.filter(event => event.type === "harmful");
    const retained = new Set(harmful.map(event => retractionKey(feedbackIdentity(event))));
    const corrected = harmful.length < receipt.harmfulEventCount || receipt.evidenceKeys.some(key => !retained.has(key));
    if (!corrected || hasInversionEvidence(source, config)) continue;

    if (!warningRetired) {
      retireBullet(warning, WITHDRAWN_FEEDBACK_INVERSION_REASON, source.id);
      withdrawn.push(warning.id);
    }
    if (linked) {
      source.replacedBy = undefined;
      source.deprecationReason = FEEDBACK_DEPRECATION_REASON;
      if (options.restoreSources !== false) updateFeedbackMaturity(source, config, true);
      source.updatedAt = now();
    }
  }
  return withdrawn;
}

// --- Playbook Import Merge ---

/** Opaque identity of a mark submitted with a request ID in this canonical workspace. */
export function feedbackRequestKey(workspace: string, requestId: string): string {
  return "fr1:" + crypto.createHash("sha256").update(JSON.stringify([workspace, requestId])).digest("hex");
}

type FeedbackSubmission = Pick<FeedbackEvent, "feedbackRequestId" | "outcomeId">;

function submissionIdentity(event: FeedbackSubmission): string | undefined {
  return event.feedbackRequestId
    ? JSON.stringify(["feedback-request", event.feedbackRequestId])
    : event.outcomeId ? JSON.stringify([event.outcomeId]) : undefined;
}

function feedbackIdentity(event: FeedbackEvent): string {
  return submissionIdentity(event) ?? (event.transcriptEvidenceKeys
      ? JSON.stringify(["transcript", [...new Set(event.transcriptEvidenceKeys)].sort()])
      : JSON.stringify([event.type, event.timestamp, event.sessionPath ?? ""]));
}

function retractionKey(identity: string): string {
  return "fe1:" + crypto.createHash("sha256").update(identity).digest("hex");
}

export function wasFeedbackSubmissionRetracted(bullet: PlaybookBullet, submission: FeedbackSubmission): boolean {
  const identity = submissionIdentity(submission);
  return identity !== undefined && (bullet.retractedFeedbackKeys?.includes(retractionKey(identity)) ?? false);
}

/** Preserve a correction through replay and import without retaining the removed event's text. */
export function retractFeedbackEvent(bullet: PlaybookBullet, event: FeedbackEvent): void {
  const keys = new Set(bullet.retractedFeedbackKeys);
  keys.add(retractionKey(feedbackIdentity(event)));
  for (const key of event.transcriptEvidenceKeys ?? []) keys.add(key);
  bullet.retractedFeedbackKeys = [...keys];
}

/** Append one independent feedback event, consuming each transcript record once per rule. */
export function createFeedbackAppender(
  bullet: Pick<PlaybookBullet, "feedbackEvents" | "retractedFeedbackKeys" | "creationEvidenceKeys">,
  options: { preview?: boolean } = {},
): (event: FeedbackEvent) => boolean {
  const events = bullet.feedbackEvents;
  const identities = new Set(events.map(feedbackIdentity));
  const retracted = new Set(bullet.retractedFeedbackKeys);
  const consumed = new Set([...retracted, ...(bullet.creationEvidenceKeys ?? []),
    ...events.flatMap(event => event.transcriptEvidenceKeys ?? [])]);
  return (event) => {
    const key = feedbackIdentity(event);
    if (identities.has(key) || (retracted.size > 0 && retracted.has(retractionKey(key)))) return false;
    if (event.transcriptEvidenceKeys) {
      const novel = [...new Set(event.transcriptEvidenceKeys)].filter(record => !consumed.has(record));
      if (novel.length === 0) return false;
      for (const record of novel) consumed.add(record);
      event = { ...event, transcriptEvidenceKeys: novel };
    }
    if (!options.preview) events.push(event);
    identities.add(feedbackIdentity(event));
    return true;
  };
}

/** Older playbooks can carry counts for marks whose individual events were never stored. */
function unrecordedCounts(bullet: PlaybookBullet): { helpful: number; harmful: number } {
  let helpful = bullet.helpfulCount;
  let harmful = bullet.harmfulCount;
  for (const event of bullet.feedbackEvents) {
    if (event.type === "helpful") helpful--;
    else harmful--;
  }
  return { helpful: Math.max(0, helpful), harmful: Math.max(0, harmful) };
}

function updateImportedCounts(bullet: PlaybookBullet, helpful: number, harmful: number): void {
  for (const event of bullet.feedbackEvents) {
    if (event.type === "helpful") helpful++;
    else harmful++;
  }
  bullet.helpfulCount = helpful;
  bullet.harmfulCount = harmful;
}

/** New and replacement imports use the same source-evidence rules as merges and outcome replay. */
export function normalizeImportedFeedback(bullet: PlaybookBullet, config: Config): void {
  const previous = bullet.feedbackEvents;
  if (previous.length === 0) return;
  const legacy = unrecordedCounts(bullet);
  bullet.feedbackEvents = [];
  const append = createFeedbackAppender(bullet);
  for (const event of previous) append(event);
  updateImportedCounts(bullet, legacy.helpful, legacy.harmful);
  if (bullet.feedbackEvents.length !== previous.length) updateFeedbackMaturity(bullet, config, true);
}

/** Apply both files' non-scoring records before counting any imported votes. */
export function mergeFeedbackExclusions(target: PlaybookBullet, source: PlaybookBullet): void {
  for (const field of ["creationEvidenceKeys", "retractedFeedbackKeys"] as const) {
    const keys = source[field];
    if (keys?.length) target[field] = [...new Set([...(target[field] ?? []), ...keys])];
  }
}

/** Combine provenance and distinct feedback while keeping the destination rule's identity and text. */
export function mergeImportedBullet(
  existing: PlaybookBullet,
  incoming: PlaybookBullet,
  config: Config,
): number {
  const localLegacy = unrecordedCounts(existing);
  const incomingLegacy = unrecordedCounts(incoming);
  if (incoming.retractedFeedbackKeys?.length || incoming.creationEvidenceKeys?.length) {
    mergeFeedbackExclusions(existing, incoming);
    normalizeImportedFeedback(existing, config);
  }
  const previousLength = existing.feedbackEvents.length;
  const append = createFeedbackAppender(existing);
  for (const event of incoming.feedbackEvents) append(event);
  const fresh = existing.feedbackEvents.length - previousLength;
  // Counts with no source identity could be copies of the same marks.
  updateImportedCounts(existing, Math.max(localLegacy.helpful, incomingLegacy.helpful),
    Math.max(localLegacy.harmful, incomingLegacy.harmful));
  if (fresh > 0) updateFeedbackMaturity(existing, config);
  const union = (a: string[] = [], b: string[] = []) => Array.from(new Set([...a, ...b]));
  existing.sourceSessions = union(existing.sourceSessions, incoming.sourceSessions);
  existing.sourceAgents = union(existing.sourceAgents, incoming.sourceAgents);
  appendValidationHistory(existing, incoming.validationHistory ?? []);
  existing.tags = union(existing.tags, incoming.tags);
  if (!existing.reasoning && incoming.reasoning) existing.reasoning = incoming.reasoning;
  if (!existing.searchPointer && incoming.searchPointer) existing.searchPointer = incoming.searchPointer;
  existing.updatedAt = now();
  return fresh;
}

// --- Feedback Scrubbing (#77) ---

/**
 * Build a session-path matcher from a user pattern. A pattern with `*` is a
 * glob over the whole path (`*` matches any run of characters, including
 * `/`); anything else matches as a plain substring. Windows separators are
 * normalised to `/` on both sides, so one pattern covers both shapes.
 */
export function sessionPathMatcher(pattern: string): (sessionPath: string) => boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/");
  if (!normalizedPattern.includes("*")) {
    return (p) => p.replace(/\\/g, "/").includes(normalizedPattern);
  }
  const escaped = normalizedPattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  const re = new RegExp(`^${escaped}$`);
  return (p) => re.test(p.replace(/\\/g, "/"));
}

const MATURITY_RANK: Record<BulletMaturity, number> = {
  deprecated: 0,
  candidate: 1,
  established: 2,
  proven: 3,
};

export interface ScrubbedBulletReport {
  id: string;
  preview: string;
  removedEvents: number;
  removedSources: number;
  removedValidations?: number;
  remainingEvents: number;
  helpfulCount: { before: number; after: number };
  harmfulCount: { before: number; after: number };
  maturity: { before: BulletMaturity; after: BulletMaturity };
  effectiveScore: { before: number; after: number };
  /** Every feedback event this bullet had came from matching sessions. */
  noRemainingFeedback: boolean;
  /** The bullet was learned only from matching sessions (all its sources were scrubbed). */
  noRemainingSources: boolean;
}

export interface ScrubResult {
  bulletsTouched: number;
  eventsRemoved: number;
  sourcesRemoved: number;
  validationRecordsRemoved?: number;
  bullets: ScrubbedBulletReport[];
  /** Unchanged warnings whose generating harmful evidence was removed. */
  withdrawnInverseIds?: string[];
  deprecated?: string[];
}

/**
 * Remove feedback events and source-session references whose session path
 * matches, then re-derive what those events determined: helpful/harmful
 * counts and maturity (#77). Mutates `playbook` in place.
 *
 * Bullets left with no feedback, or learned only from matching sessions, are
 * reported (`noRemainingFeedback` / `noRemainingSources`) but never removed
 * implicitly; deprecateOrphans opts into retirement. Maturity is
 * recomputed but never raised, and pinned and deprecated bullets keep theirs
 * (calculateMaturityState respects both).
 */
export function scrubFeedbackFromSessions(
  playbook: Playbook,
  matches: (sessionPath: string) => boolean,
  config: Config,
  options: {
    deprecateOrphans?: boolean;
    /** Collect the original source references for a batch projection of the report. */
    onMatch?: (bullet: PlaybookBullet) => void;
  } = {},
): ScrubResult {
  const result: ScrubResult = { bulletsTouched: 0, eventsRemoved: 0, sourcesRemoved: 0, bullets: [] };

  const orphans: Array<{ bullet: PlaybookBullet; report: ScrubbedBulletReport }> = [];
  for (const bullet of playbook.bullets) {
    const events = bullet.feedbackEvents || [];
    const sources = bullet.sourceSessions || [];
    const keptEvents: FeedbackEvent[] = [];
    const removedFeedback: FeedbackEvent[] = [];
    for (const event of events) {
      if (event.sessionPath && matches(event.sessionPath)) removedFeedback.push(event);
      else keptEvents.push(event);
    }
    const keptSources = sources.filter((s) => !matches(s));
    const removedEvents = removedFeedback.length;
    const removedSources = sources.length - keptSources.length;
    // A citation can name an independent session absent from sourceSessions.
    // Remove the whole observation so its reason and rule snapshot cannot
    // retain text derived from an explicitly scrubbed source.
    const history = bullet.validationHistory ?? [];
    const keptValidations = history.filter(record => !matches(record.sourceSession) &&
      !record.evidence.some(evidence => {
        if (matches(evidence.sessionPath)) return true;
        const host = evidence.origin?.sshTarget ?? evidence.origin?.host ?? evidence.host;
        const remote = evidence.origin?.kind === "remote" || (!evidence.origin && !!evidence.host);
        if (!remote || host === undefined) return false;
        try {
          return matches(formatRemoteSessionReference(host, evidence.sessionPath));
        } catch {
          // Imported records may contain a display label without a navigable
          // SSH target; their raw source path remains scrubbable.
          return false;
        }
      }));
    const removedValidations = history.length - keptValidations.length;
    if (removedEvents === 0 && removedSources === 0 && removedValidations === 0) continue;

    options.onMatch?.({ ...bullet });
    const before = {
      helpful: bullet.helpfulCount || 0,
      harmful: bullet.harmfulCount || 0,
      maturity: bullet.maturity,
      score: getEffectiveScore(bullet, config),
    };

    // A scrub is an explicit correction, like undo. Keep opaque identities
    // so outcome replay, another reflection ledger, or an import cannot
    // restore the exact votes the user removed.
    for (const event of removedFeedback) retractFeedbackEvent(bullet, event);
    bullet.feedbackEvents = keptEvents;
    bullet.sourceSessions = keptSources;
    if (removedValidations > 0) bullet.validationHistory = keptValidations;
    if (removedEvents > 0) {
      bullet.helpfulCount = keptEvents.filter((e) => e.type === "helpful").length;
      bullet.harmfulCount = keptEvents.filter((e) => e.type === "harmful").length;
      // Re-derive from what is left, but never promote: removing evidence
      // can only keep or lower a bullet's standing.
      const recomputed = calculateMaturityState(bullet, config);
      bullet.maturity =
        MATURITY_RANK[recomputed] < MATURITY_RANK[before.maturity] ? recomputed : before.maturity;
    }
    bullet.updatedAt = now();

    result.bulletsTouched++;
    result.eventsRemoved += removedEvents;
    result.sourcesRemoved += removedSources;
    if (removedValidations > 0) {
      result.validationRecordsRemoved = (result.validationRecordsRemoved ?? 0) + removedValidations;
    }
    const report = {
      id: bullet.id,
      preview: truncate(bullet.content.trim().replace(/\s+/g, " "), 100),
      removedEvents,
      removedSources,
      ...(removedValidations > 0 ? { removedValidations } : {}),
      remainingEvents: keptEvents.length,
      helpfulCount: { before: before.helpful, after: bullet.helpfulCount || 0 },
      harmfulCount: { before: before.harmful, after: bullet.harmfulCount || 0 },
      maturity: { before: before.maturity, after: bullet.maturity },
      effectiveScore: { before: before.score, after: getEffectiveScore(bullet, config) },
      noRemainingFeedback: removedEvents > 0 && keptEvents.length === 0,
      noRemainingSources: removedSources > 0 && keptSources.length === 0,
    };
    result.bullets.push(report);
    if (options.deprecateOrphans && (report.noRemainingFeedback || report.noRemainingSources)) {
      orphans.push({ bullet, report });
    }
  }

  if (result.eventsRemoved > 0) {
    const withdrawn = reconcileFeedbackInversions(playbook, config, {
      // Scrub never promotes a retired source. It still withdraws guidance
      // generated solely from the evidence the user explicitly removed.
      restoreSources: false,
      changedBulletIds: new Set(result.bullets.filter(bullet => bullet.removedEvents > 0).map(bullet => bullet.id)),
    });
    if (withdrawn.length) result.withdrawnInverseIds = withdrawn;
  }
  // Legacy playbooks can contain distinct rules sharing an ID. Retire the
  // exact occurrence that lost support and preserve any unrelated namesake.
  for (const { bullet, report } of orphans) {
    if (bullet.deprecated || bullet.pinned) continue;
    retireBullet(bullet, "Scrubbed: no genuine support left after cm playbook scrub");
    report.maturity.after = bullet.maturity;
    report.effectiveScore.after = getEffectiveScore(bullet, config);
    (result.deprecated ??= []).push(bullet.id);
  }
  return result;
}

export function getActiveBullets(playbook: Pick<Playbook, "bullets">): PlaybookBullet[] {
  return playbook.bullets.filter(
    (b) => b.state !== "retired" && b.maturity !== "deprecated" && !b.deprecated,
  );
}

export function getBulletsByCategory(playbook: Playbook, category: string): PlaybookBullet[] {
  const active = getActiveBullets(playbook);
  return active.filter((b) => b.category.toLowerCase() === category.toLowerCase());
}

export { isAntiPattern };

export function groupRulesAndPitfalls<T extends PlaybookBullet>(bullets: T[]): { rules: T[]; antiPatterns: T[] } {
  const rules: T[] = [];
  const antiPatterns: T[] = [];
  for (const bullet of bullets) {
    if (isAntiPattern(bullet)) antiPatterns.push(bullet);
    else rules.push(bullet);
  }
  return { rules, antiPatterns };
}

export function exportToMarkdown(
  playbook: Playbook,
  options: { topN?: number; showCounts?: boolean; includeAntiPatterns?: boolean } = {},
): string {
  const active = getActiveBullets(playbook);
  const { rules, antiPatterns } = groupRulesAndPitfalls(active);

  const categories: Record<string, PlaybookBullet[]> = {};
  for (const b of rules) {
    if (!categories[b.category]) categories[b.category] = [];
    categories[b.category].push(b);
  }

  let md = `## Agent Playbook (auto-generated)\n\n`;

  for (const [cat, bullets] of Object.entries(categories)) {
    md += `### ${cat}\n`;
    const slice = options.topN ? bullets.slice(0, options.topN) : bullets;
    for (const b of slice) {
      const count = options.showCounts
        ? ` (${b.helpfulCount ?? 0}+ / ${b.harmfulCount ?? 0}-)`
        : "";
      md += `- ${b.content}${count}\n`;
    }
    md += "\n";
  }

  if (options.includeAntiPatterns && antiPatterns.length > 0) {
    md += `### PITFALLS (Anti-Patterns)\n`;
    const slice = options.topN ? antiPatterns.slice(0, Math.ceil(options.topN / 2)) : antiPatterns;
    for (const b of slice) {
      const count = options.showCounts
        ? ` (${b.helpfulCount ?? 0}+ / ${b.harmfulCount ?? 0}-)`
        : "";
      md += `- ${b.content}${count}\n`;
    }
    md += "\n";
  }

  return md;
}

/** Keep feedback addressable and preserve the applicability of instructions
 * when a mixed-language or multi-framework playbook is rendered as prose. */
function projectedRuleText(bullet: PlaybookBullet, redact: (text: string) => string): string {
  const named = bullet.scope === "language" || bullet.scope === "framework" || bullet.scope === "task";
  const scopeKey = bullet.scopeKey ? redact(bullet.scopeKey).trim() : "";
  const scope = named ? ` (${bullet.scope}: ${scopeKey || "unspecified"})` : "";
  return `${redact(bullet.content)}${scope} [${bullet.id}]`;
}

/**
 * Export playbook in AGENTS.md format.
 * Structured format with maturity badges and effectiveness metrics.
 */
export function exportToAgentsMd(
  playbook: Playbook,
  config: Config,
  options: { topN?: number; showCounts?: boolean; section?: boolean; redact?: (text: string) => string } = {},
): string {
  const active = getActiveBullets(playbook);
  const { rules, antiPatterns } = groupRulesAndPitfalls(active);
  const redact = options.redact ?? (text => text);

  // Sort by effective score (highest first)
  const sortedRules = [...rules].sort(
    (a, b) => getEffectiveScore(b, config) - getEffectiveScore(a, config),
  );
  const sortedAntiPatterns = [...antiPatterns].sort(
    (a, b) => getEffectiveScore(b, config) - getEffectiveScore(a, config),
  );

  // Group by category
  const categories: Record<string, PlaybookBullet[]> = Object.create(null);
  for (const b of sortedRules) {
    if (!categories[b.category]) categories[b.category] = [];
    categories[b.category].push(b);
  }

  const nested = options.section ? "#" : "";
  let md = options.section ? "## Agent Playbook\n\n" : "# AGENTS.md\n\n";
  md += `> Auto-generated playbook for AI coding assistants.\n`;
  md += `> Last updated: ${new Date().toISOString().split("T")[0]}\n\n`;

  // Stats summary
  const stats = computeFullStats(playbook, config);
  md += `${nested}## Summary\n\n`;
  md += `- **Total rules**: ${stats.total}\n`;
  md += `- **Proven**: ${stats.byMaturity.proven} | **Established**: ${stats.byMaturity.established} | **Candidate**: ${stats.byMaturity.candidate}\n`;
  md += `- **Score distribution**: ${stats.scoreDistribution.excellent} excellent, ${stats.scoreDistribution.good} good, ${stats.scoreDistribution.neutral} neutral, ${stats.scoreDistribution.atRisk} at-risk\n\n`;

  md += `${nested}## Rules\n\n`;

  for (const [cat, bullets] of Object.entries(categories)) {
    md += `${nested}### ${redact(cat)}\n\n`;
    const slice = options.topN ? bullets.slice(0, options.topN) : bullets;
    for (const b of slice) {
      const icon = formatMaturityIcon(b.maturity);
      const iconPrefix = icon ? `${icon} ` : "";
      const score = getEffectiveScore(b, config).toFixed(1);
      const counts = options.showCounts ? ` [${b.helpfulCount ?? 0}+/${b.harmfulCount ?? 0}-]` : "";
      md += `- ${iconPrefix}${projectedRuleText(b, redact)}${counts} _(score: ${score})_\n`;
    }
    md += "\n";
  }

  if (sortedAntiPatterns.length > 0) {
    md += `${nested}## Anti-Patterns (AVOID)\n\n`;
    const slice = options.topN ? sortedAntiPatterns.slice(0, options.topN) : sortedAntiPatterns;
    for (const b of slice) {
      const counts = options.showCounts ? ` [${b.helpfulCount ?? 0}+/${b.harmfulCount ?? 0}-]` : "";
      const avoidPrefix = iconPrefix("warning") || "AVOID: ";
      md += `- ${avoidPrefix}${projectedRuleText(b, redact)}${counts}\n`;
    }
    md += "\n";
  }

  return md;
}

/**
 * Export playbook in Claude-specific format.
 * Includes context sections and Claude-optimized instructions.
 */
export function exportToClaudeMd(
  playbook: Playbook,
  config: Config,
  options: { topN?: number; showCounts?: boolean; redact?: (text: string) => string } = {},
): string {
  const active = getActiveBullets(playbook);
  const { rules, antiPatterns } = groupRulesAndPitfalls(active);
  const redact = options.redact ?? (text => text);

  // Sort by effective score (highest first)
  const sortedRules = [...rules].sort(
    (a, b) => getEffectiveScore(b, config) - getEffectiveScore(a, config),
  );

  // Group by category
  const categories: Record<string, PlaybookBullet[]> = Object.create(null);
  for (const b of sortedRules) {
    if (!categories[b.category]) categories[b.category] = [];
    categories[b.category].push(b);
  }

  let md = `<project_rules>\n`;
  md += `<!-- Auto-generated rules from cass-memory playbook -->\n\n`;

  for (const [cat, bullets] of Object.entries(categories)) {
    md += `## ${redact(cat)}\n\n`;
    const slice = options.topN ? bullets.slice(0, options.topN) : bullets;
    for (const b of slice) {
      md += `- ${projectedRuleText(b, redact)}\n`;
    }
    md += "\n";
  }

  if (antiPatterns.length > 0) {
    md += `## IMPORTANT: Avoid These Patterns\n\n`;
    const ranked = antiPatterns.sort((a, b) => getEffectiveScore(b, config) - getEffectiveScore(a, config));
    const slice = options.topN ? ranked.slice(0, options.topN) : ranked;
    for (const b of slice) {
      md += `- ${projectedRuleText(b, redact)}\n`;
    }
    md += "\n";
  }

  md += `</project_rules>\n`;

  return md;
}

export function computeFullStats(playbook: Playbook, config: Config): PlaybookStats {
  const active = getActiveBullets(playbook);

  const stats: PlaybookStats = {
    total: active.length,
    byScope: { global: 0, workspace: 0 },
    byMaturity: { candidate: 0, established: 0, proven: 0, deprecated: 0 },
    byType: { rule: 0, antiPattern: 0 },
    scoreDistribution: { excellent: 0, good: 0, neutral: 0, atRisk: 0 },
  };

  for (const b of active) {
    if (b.scope === "workspace") stats.byScope.workspace++;
    else stats.byScope.global++;

    stats.byMaturity[b.maturity]++;
    if (isAntiPattern(b)) stats.byType.antiPattern++;
    else stats.byType.rule++;

    const score = getEffectiveScore(b, config);
    // Thresholds aligned with scoring.ts analyzeScoreDistribution
    if (score >= 10) stats.scoreDistribution.excellent++;
    else if (score >= 5) stats.scoreDistribution.good++;
    else if (score >= 0) stats.scoreDistribution.neutral++;
    else stats.scoreDistribution.atRisk++;
  }

  return stats;
}
