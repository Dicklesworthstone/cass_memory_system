import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { withLock } from "./lock.js";
import { icon } from "./output.js";
import type { Config } from "./types.js";
import {
  atomicWrite,
  ensureDurableDirectory,
  now,
  resolveGlobalDir,
  syncDirectory,
} from "./utils.js";

export interface CostEntry {
  timestamp: string;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  context: string;
}

// Approximate costs per 1M tokens (as of mid 2026)
const MODEL_COSTS: Record<string, { input: number; output: number }> = {
  // Anthropic — current aliases
  "claude-sonnet-5": { input: 3.0, output: 15.0 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0 },
  "claude-sonnet-4-5": { input: 3.0, output: 15.0 },
  "claude-opus-5": { input: 5.0, output: 25.0 },
  "claude-opus-4-8": { input: 5.0, output: 25.0 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0 },
  // Anthropic — legacy/retired snapshots (kept so old cost logs still price)
  "claude-sonnet-4-20250514": { input: 3.0, output: 15.0 },
  "claude-3-5-sonnet-20241022": { input: 3.0, output: 15.0 },
  "claude-3-opus-20240229": { input: 15.0, output: 75.0 },
  "claude-3-haiku-20240307": { input: 0.25, output: 1.25 },

  // OpenAI
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4-turbo": { input: 10.0, output: 30.0 },

  // Google
  // https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite#pricing
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "gemini-1.5-pro": { input: 3.5, output: 10.5 },
  "gemini-1.5-flash": { input: 0.075, output: 0.3 },
  "gemini-2.0-flash": { input: 0.1, output: 0.4 }, // Estimate
};

export function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
  const rates = MODEL_COSTS[model] || { input: 5.0, output: 15.0 }; // Default to reasonably high
  return (inputTokens / 1_000_000) * rates.input + (outputTokens / 1_000_000) * rates.output;
}

export async function recordCost(
  config: Config,
  entry: Omit<CostEntry, "timestamp" | "cost">,
): Promise<void> {
  const cost = estimateCost(entry.model, entry.tokensIn, entry.tokensOut);
  if (!validCost(entry.tokensIn) || !validCost(entry.tokensOut) || !validCost(cost)) {
    throw new Error("Reported usage must have a finite, non-negative cost");
  }
  const costDir = path.join(resolveGlobalDir(), "cost");
  await ensureDurableDirectory(costDir);

  // Security: Do not log the full context (prompt) to disk as it may contain secrets
  const { context, ...usage } = entry;

  // All writers, including callers outside the LLM admission guard, use one
  // accounting lock. A partial append/update must not reopen stale headroom.
  const totalPath = path.join(costDir, "total.json");
  const pendingPath = path.join(costDir, "accounting-pending.json");
  await withLock(totalPath, async () => {
    await assertNoPending(pendingPath);
    const total = await readTotalCost(costDir, true);
    const journal = await prepareCharge(costDir, total, { ...usage, timestamp: now(), cost, chargeId: randomUUID() });
    await settleCharge(costDir, journal);
  });
}

type PendingKind = "accounting" | "admission";
interface ReconciliationReceipt {
  chargeId: string;
  kind: PendingKind;
  cost: number;
  timestamp: string;
}

interface TotalCostData {
  timeZone?: string;
  allTime: number;
  lastUpdated: string;
  currentMonth?: { month: string; cost: number };
  currentDay?: { day: string; cost: number };
  /** Explicit resolutions survive journal cleanup and make command retries idempotent. */
  reconciliations?: Record<string, ReconciliationReceipt>;
}

const validCost = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const validTimestamp = (value: unknown): value is string =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const validChargeTimestamp = (value: unknown): value is string =>
  validTimestamp(value) && new Date(value).toISOString() === value;
const validDigest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const pendingFingerprint = (kind: PendingKind, value: string | Uint8Array): string =>
  createHash("sha256").update(kind).update("\0").update(value).digest("hex");
const stateText = (value: unknown): string => JSON.stringify(value, null, 2);
const MAX_ACCOUNTING_STATE_BYTES = 4 * 1024 * 1024;

const budgetCalendar = (timeZone: string) => new Intl.DateTimeFormat("en-CA", {
  timeZone, year: "numeric", month: "2-digit", day: "2-digit",
});

function chargedTotal(before: TotalCostData & { timeZone: string }, amount: number, timestamp: string): TotalCostData & { timeZone: string } {
  const total = structuredClone(before);
  const today = budgetCalendar(total.timeZone).format(new Date(timestamp));
  const month = today.slice(0, 7); // YYYY-MM

  total.allTime += amount;
  if (!total.currentMonth || total.currentMonth.month !== month) {
    total.currentMonth = { month, cost: 0 };
  }
  total.currentMonth.cost += amount;
  if (!total.currentDay || total.currentDay.day !== today) {
    total.currentDay = { day: today, cost: 0 };
  }
  total.currentDay.cost += amount;
  total.lastUpdated = timestamp;
  if (!validCost(total.allTime) || !validCost(total.currentMonth.cost) || !validCost(total.currentDay.cost)) {
    throw new Error("Usage accounting totals would overflow; no charge was published");
  }
  return total;
}

async function writeTotalCost(totalPath: string, total: TotalCostData): Promise<void> {
  await atomicWrite(totalPath, stateText(total));
  const file = await fs.open(totalPath, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

interface AdmissionMarker {
  version: 1;
  type: "admission";
  id: string;
  startedAt: string;
  pid: number;
  phase: "started" | "completed";
}

type ChargeEntry = Omit<CostEntry, "context"> & { chargeId: string };
interface ChargeJournal {
  version: 1;
  type: "charge";
  startedAt: string;
  entry: ChargeEntry;
  beforeTotal: string;
  afterTotal: string;
  log?: { size: number; sha256: string; separator: "" | "\n" };
  reconciles?: { kind: PendingKind; fingerprint: string };
}

interface PendingFile {
  raw: string;
  fingerprint: string;
  value: unknown;
}

const pendingPathFor = (costDir: string, kind: PendingKind) => path.join(costDir, `${kind}-pending.json`);
const recordObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

async function readStateBytes(filePath: string): Promise<Buffer> {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || stat.size > MAX_ACCOUNTING_STATE_BYTES) {
    throw new Error("Accounting state must be a bounded regular file; restore it before recovery");
  }
  const bytes = await fs.readFile(filePath);
  if (bytes.length > MAX_ACCOUNTING_STATE_BYTES) throw new Error("Accounting state grew beyond its recovery limit");
  return bytes;
}

function decodeState(bytes: Buffer): string {
  // Invalid UTF-8 must not collapse distinct pending records to one identity.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function readStateFile(filePath: string): Promise<string> {
  return decodeState(await readStateBytes(filePath));
}

async function readPending(costDir: string, kind: PendingKind): Promise<PendingFile | undefined> {
  let bytes: Buffer;
  try {
    bytes = await readStateBytes(pendingPathFor(costDir, kind));
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  const raw = decodeState(bytes);
  let value: unknown;
  try { value = JSON.parse(raw); } catch {
    throw new Error(`Invalid ${kind} pending record; restore its original bytes before recovery`);
  }
  return { raw, fingerprint: pendingFingerprint(kind, bytes), value };
}

function isLegacyMarker(value: unknown): boolean {
  return recordObject(value) && value.version === undefined && validTimestamp(value.startedAt)
    && typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0
    && Object.keys(value).every(key => key === "startedAt" || key === "pid");
}

function parseAdmission(value: unknown): AdmissionMarker {
  if (!recordObject(value) || value.version !== 1 || value.type !== "admission" || !validId(value.id)
    || !validTimestamp(value.startedAt) || !Number.isSafeInteger(value.pid) || Number(value.pid) <= 0
    || (value.phase !== "started" && value.phase !== "completed")) {
    throw new Error("Invalid admission record; restore it before recovery");
  }
  return value as unknown as AdmissionMarker;
}

function parseTotalState(raw: string, description: string): TotalCostData {
  const total = JSON.parse(raw) as TotalCostData | null;
  if (!total || !recordObject(total) || !validCost(total.allTime) || !validTimestamp(total.lastUpdated)
    || (total.currentDay !== undefined && (!total.currentDay
      || typeof total.currentDay.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(total.currentDay.day)
      || !validCost(total.currentDay.cost)))
    || (total.currentMonth !== undefined && (!total.currentMonth
      || typeof total.currentMonth.month !== "string" || !/^\d{4}-\d{2}$/.test(total.currentMonth.month)
      || !validCost(total.currentMonth.cost)))) {
    throw new Error(`Invalid cost totals in ${description}`);
  }
  if (total.timeZone !== undefined) {
    if (typeof total.timeZone !== "string" || !total.timeZone) throw new Error(`Invalid cost time zone in ${description}`);
    budgetCalendar(total.timeZone);
  }
  if (total.reconciliations !== undefined && (!recordObject(total.reconciliations)
    || Object.entries(total.reconciliations).some(([key, receipt]) => !validDigest(key) || !recordObject(receipt)
      || !validId(receipt.chargeId) || !validCost(receipt.cost) || !validTimestamp(receipt.timestamp)
      || (receipt.kind !== "accounting" && receipt.kind !== "admission")))) {
    throw new Error(`Invalid reconciliation receipts in ${description}`);
  }
  return total;
}

function journalAfterTotal(journal: Pick<ChargeJournal, "entry" | "reconciles">,
  before: TotalCostData & { timeZone: string }): TotalCostData & { timeZone: string } {
  const after = chargedTotal(before, journal.entry.cost, journal.entry.timestamp);
  if (journal.reconciles) {
    after.reconciliations = { ...after.reconciliations, [journal.reconciles.fingerprint]: {
      chargeId: journal.entry.chargeId, kind: journal.reconciles.kind,
      cost: journal.entry.cost, timestamp: journal.entry.timestamp,
    } };
  }
  return after;
}

function parseChargeJournal(value: unknown): ChargeJournal {
  if (!recordObject(value) || value.version !== 1 || value.type !== "charge" || !validTimestamp(value.startedAt)
    || !recordObject(value.entry) || typeof value.beforeTotal !== "string" || typeof value.afterTotal !== "string") {
    throw new Error("Invalid accounting journal; restore it before recovery");
  }
  const entry = value.entry;
  if (!validId(entry.chargeId) || !validChargeTimestamp(entry.timestamp)
    || typeof entry.provider !== "string" || !entry.provider || typeof entry.model !== "string" || !entry.model
    || !validCost(entry.tokensIn) || !validCost(entry.tokensOut) || !validCost(entry.cost)
    || Object.hasOwn(entry, "context")) {
    throw new Error("Invalid pending charge; recovery cannot infer provider usage");
  }
  if (value.log !== undefined && (!recordObject(value.log) || !Number.isSafeInteger(value.log.size)
    || Number(value.log.size) < 0 || !validDigest(value.log.sha256)
    || (value.log.separator !== "" && value.log.separator !== "\n"))) {
    throw new Error("Invalid pending charge log boundary; restore it before recovery");
  }
  if (value.reconciles !== undefined && (!recordObject(value.reconciles)
    || (value.reconciles.kind !== "admission" && value.reconciles.kind !== "accounting")
    || !validDigest(value.reconciles.fingerprint))) {
    throw new Error("Invalid reconciliation identity; restore it before recovery");
  }
  const journal = value as unknown as ChargeJournal;
  const before = parseTotalState(journal.beforeTotal, "accounting journal");
  parseTotalState(journal.afterTotal, "accounting journal");
  if (!before.timeZone || stateText(journalAfterTotal(journal, { ...before, timeZone: before.timeZone })) !== journal.afterTotal) {
    throw new Error("Pending charge does not match its before/after totals; restore the journal before recovery");
  }
  if (journal.reconciles && before.reconciliations?.[journal.reconciles.fingerprint]) {
    throw new Error("Pending reconciliation was already recorded before this charge; refusing duplicate accounting");
  }
  return journal;
}

async function writeJournal(costDir: string, journal: ChargeJournal): Promise<string> {
  const raw = stateText(journal);
  if (Buffer.byteLength(raw) > MAX_ACCOUNTING_STATE_BYTES) throw new Error("Accounting journal exceeds its recovery limit");
  await atomicWrite(pendingPathFor(costDir, "accounting"), raw, 0o600);
  return raw;
}

async function removePending(costDir: string, kind: PendingKind, expected: string, allowAbsent = false): Promise<void> {
  const current = await readPending(costDir, kind);
  if (!current && allowAbsent) return;
  if (!current || current.fingerprint !== expected) {
    throw new Error(`The ${kind} pending record changed; refusing to clear another operation`);
  }
  await fs.unlink(pendingPathFor(costDir, kind));
  await syncDirectory(costDir);
}

/** The journal is published before touching the usage log or charging totals. */
async function prepareCharge(costDir: string, total: TotalCostData & { timeZone: string }, entry: ChargeEntry,
  reconciles?: ChargeJournal["reconciles"]): Promise<ChargeJournal> {
  const totalPath = path.join(costDir, "total.json");
  const beforeTotal = stateText(total);
  // Persist legacy period/calendar normalization separately from this charge.
  if (await readStateFile(totalPath) !== beforeTotal) await writeTotalCost(totalPath, total);
  const journal: ChargeJournal = {
    version: 1, type: "charge", startedAt: now(), entry, beforeTotal,
    afterTotal: stateText(journalAfterTotal({ entry, reconciles }, total)),
    ...(reconciles ? { reconciles } : {}),
  };
  parseChargeJournal(journal);
  if (reconciles?.kind === "accounting") {
    if ((await readPending(costDir, "accounting"))?.fingerprint !== reconciles.fingerprint) {
      throw new Error("Accounting record changed before reconciliation");
    }
  } else {
    await assertNoPending(pendingPathFor(costDir, "accounting"));
  }
  await writeJournal(costDir, journal);
  return journal;
}

async function hashLogPrefix(file: FileHandle, length: number): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(64 * 1024);
  for (let position = 0; position < length;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, length - position), position);
    if (bytesRead === 0) throw new Error("Usage log ended before its saved accounting boundary");
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("hex");
}

/** Resume only the exact append described by this journal; unrelated bytes are never rewritten. */
async function settleCharge(costDir: string, journal: ChargeJournal, expectedRaw = stateText(journal)): Promise<void> {
  const totalPath = path.join(costDir, "total.json");
  const currentTotal = await readStateFile(totalPath);
  if (currentTotal !== journal.beforeTotal && currentTotal !== journal.afterTotal) {
    throw new Error("Cost totals changed outside the pending transaction; restore its before/after image before recovery");
  }
  if (!journal.log && currentTotal === journal.afterTotal && journal.beforeTotal !== journal.afterTotal) {
    throw new Error("Published charge is missing its saved log boundary; restore the complete journal before recovery");
  }
  const pending = await readPending(costDir, "accounting");
  if (pending?.raw !== expectedRaw) throw new Error("Accounting journal changed before settlement");
  if (journal.reconciles?.kind === "admission") {
    const admission = await readPending(costDir, "admission");
    if (admission && admission.fingerprint !== journal.reconciles.fingerprint) {
      throw new Error("Admission changed before reconciliation; refusing to settle another operation");
    }
  }
  const logPath = path.join(costDir, `monthly-${journal.entry.timestamp.slice(0, 7)}.jsonl`);
  try {
    const stat = await fs.lstat(logPath);
    if (!stat.isFile()) throw new Error("Usage log is not a regular file; repair it before recovery");
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    if (journal.log && journal.log.size > 0) throw new Error("Usage log is missing its saved prefix; restore it before recovery");
  }
  const file = await fs.open(logPath, "a+", 0o600);
  try {
    if (!journal.log) {
      const { size } = await file.stat();
      if (!Number.isSafeInteger(size)) throw new Error("Usage log exceeds a safe accounting boundary");
      const last = Buffer.alloc(1);
      if (size > 0) await file.read(last, 0, 1, size - 1);
      journal.log = { size, sha256: await hashLogPrefix(file, size), separator: size > 0 && last[0] !== 10 ? "\n" : "" };
      // No append can happen until this exact original prefix is durable.
      expectedRaw = await writeJournal(costDir, journal);
    }
    const boundary = journal.log;
    const append = Buffer.from(boundary.separator + JSON.stringify(journal.entry) + "\n");
    const { size } = await file.stat();
    const suffixLength = size - boundary.size;
    if (suffixLength < 0 || suffixLength > append.length || await hashLogPrefix(file, boundary.size) !== boundary.sha256) {
      throw new Error("Usage log differs from its saved charge boundary; restore it before recovery");
    }
    const suffix = Buffer.alloc(suffixLength);
    if (suffixLength > 0) {
      const { bytesRead } = await file.read(suffix, 0, suffixLength, boundary.size);
      if (bytesRead !== suffixLength || !suffix.equals(append.subarray(0, suffixLength))) {
        throw new Error("Usage log contains unrelated bytes after the pending charge boundary");
      }
    }
    if ((await file.stat()).size !== size) throw new Error("Usage log changed during accounting recovery");
    if (suffixLength < append.length) await file.writeFile(append.subarray(suffixLength));
    await file.sync();
    await syncDirectory(costDir);
  } finally {
    await file.close();
  }
  // Both images are exact: repeating this replacement cannot charge twice.
  await atomicWrite(totalPath, journal.afterTotal, 0o600);
  if (journal.reconciles?.kind === "admission") {
    await removePending(costDir, "admission", journal.reconciles.fingerprint, true);
  }
  await removePending(costDir, "accounting", pendingFingerprint("accounting", expectedRaw));
}

async function assertNoPending(pendingPath: string): Promise<void> {
  try {
    await fs.lstat(pendingPath);
  } catch (error: any) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Unsettled usage accounting at ${pendingPath}; run cm usage --json, then cm usage --recover before making further requests`);
}

async function readTotalCost(costDir: string, holdingTotalLock = false, reconciling = false,
  initializeEmpty = holdingTotalLock): Promise<TotalCostData & { timeZone: string }> {
  const totalPath = path.join(costDir, "total.json");
  let raw: string;
  try {
    raw = await readStateFile(totalPath);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    let names: string[];
    try {
      names = await fs.readdir(costDir);
    } catch (directoryError: any) {
      if (directoryError?.code !== "ENOENT") throw directoryError;
      names = [];
    }
    if (names.some(name => /^monthly-.*\.jsonl$/.test(name))) {
      throw new Error("Cost totals are missing but usage logs exist; reconcile the cost ledger before making further requests");
    }
    if (names.includes("accounting-pending.json") || names.includes("admission-pending.json")) {
      throw new Error("Cost totals are missing while usage is pending; restore the ledger before recovery");
    }
    const empty = { allTime: 0, lastUpdated: now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    // Reading an empty store stays side-effect free. The first admission or
    // direct writer binds its calendar before it can incur any charge.
    if (initializeEmpty) await writeTotalCost(totalPath, empty);
    return empty;
  }

  const total = parseTotalState(raw, totalPath);
  if (total.timeZone === undefined && !holdingTotalLock) {
    return withLock(totalPath, () => readTotalCost(costDir, true, reconciling, initializeEmpty));
  }
  const timeZone = total.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Intl rejects an invalid stored zone. Never substitute the caller's zone.
  const calendar = budgetCalendar(timeZone);
  const migrating = total.timeZone === undefined;
  if (migrating && !reconciling) {
    await assertNoPending(path.join(costDir, "accounting-pending.json"));
    await assertNoPending(path.join(costDir, "admission-pending.json"));
  }
  await restoreCurrentPeriods(costDir, total, calendar, migrating);
  const settled = { ...total, timeZone };
  if (migrating) await writeTotalCost(totalPath, settled);
  return settled;
}

/**
 * Totals written before cm kept daily and monthly sums (cm releases up to
 * December 2025) hold only `allTime` and `lastUpdated`; budgets were enforced
 * from the per-request usage logs instead. Every charge bumps `lastUpdated`,
 * so a period that began after it has no recorded spend. Spend in a period
 * that may include charges is rebuilt from those logs, never assumed to be 0.
 * A legacy ledger with counters may have been written in a different zone.
 * Rebuild affected periods from timestamped logs, retaining booked spend as
 * a floor while the last charge is in the current period of the new calendar.
 */
async function restoreCurrentPeriods(costDir: string, total: TotalCostData, calendar: Intl.DateTimeFormat, migrating: boolean): Promise<void> {
  if (total.allTime === 0 || (!migrating && total.currentDay && total.currentMonth)) return;
  const today = calendar.format(new Date());
  const month = today.slice(0, 7);
  const lastChargeDay = calendar.format(new Date(total.lastUpdated));
  const lastChargeMonth = lastChargeDay.slice(0, 7);
  const differentCalendar = migrating && (
    (total.currentDay && total.currentDay.day !== lastChargeDay) ||
    (total.currentMonth && total.currentMonth.month !== lastChargeMonth)
  );
  const dayMayHaveSpend = lastChargeDay >= today && (!total.currentDay || differentCalendar);
  const monthMayHaveSpend = lastChargeMonth >= month && (!total.currentMonth || differentCalendar);
  const logged = dayMayHaveSpend || monthMayHaveSpend
    ? await sumLoggedSpend(costDir, today, calendar)
    : { day: 0, month: 0 };
  if (!total.currentDay || dayMayHaveSpend) total.currentDay = { day: today, cost: Math.max(total.currentDay?.cost ?? 0, logged.day) };
  if (!total.currentMonth || monthMayHaveSpend) total.currentMonth = { month, cost: Math.max(total.currentMonth?.cost ?? 0, logged.month) };
}

/** Sum the usage logs' charges on the local calendar day `today` and its month. */
async function sumLoggedSpend(costDir: string, today: string, calendar: Intl.DateTimeFormat): Promise<{ day: number; month: number }> {
  const month = today.slice(0, 7);
  // Logs are named for the UTC month of each charge, so one local month can
  // draw on the UTC months on either side of it.
  const year = Number(month.slice(0, 4));
  const monthIndex = Number(month.slice(5, 7)) - 1;
  const logNames = [-1, 0, 1].map(offset =>
    `monthly-${new Date(Date.UTC(year, monthIndex + offset, 1)).toISOString().slice(0, 7)}.jsonl`);

  let sawLog = false;
  let day = 0;
  let monthSum = 0;
  for (const name of logNames) {
    const logPath = path.join(costDir, name);
    let raw: string;
    try {
      raw = await fs.readFile(logPath, "utf-8");
    } catch (error: any) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    sawLog = true;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let entry: { timestamp?: unknown; cost?: unknown } | null;
      try {
        entry = JSON.parse(line);
      } catch {
        entry = null;
      }
      const chargedAt = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
      if (!entry || !Number.isFinite(chargedAt) || !validCost(entry.cost)) {
        throw new Error(`Invalid usage entry in ${logPath}; reconcile the cost ledger before making further requests`);
      }
      const chargedDay = calendar.format(new Date(chargedAt));
      if (chargedDay.slice(0, 7) === month) monthSum += entry.cost;
      if (chargedDay === today) day += entry.cost;
    }
  }
  if (!sawLog) {
    throw new Error("Cost totals predate daily and monthly tracking and no usage log covers the current period; reconcile the cost ledger before making further requests");
  }
  return { day, month: monthSum };
}

async function checkBudgetAt(config: Config, costDir: string, holdingTotalLock = false): Promise<{ allowed: boolean; reason?: string }> {
  try {
    await assertNoPending(path.join(costDir, "admission-pending.json"));
    await assertNoPending(path.join(costDir, "accounting-pending.json"));
    const total = await readTotalCost(costDir, holdingTotalLock);
    const budget = config.budget;
    if (!budget) return { allowed: true };
    const today = budgetCalendar(total.timeZone).format(new Date());
    const month = today.slice(0, 7);

    // Verify dates match current time to avoid using stale stats
    const dailyCost = total.currentDay?.day === today ? total.currentDay.cost || 0 : 0;
    const monthlyCost = total.currentMonth?.month === month ? total.currentMonth.cost || 0 : 0;

    // A limit of 0 (or less) means "no limit" (consistent with usage formatting).
    if (budget.dailyLimit > 0 && dailyCost >= budget.dailyLimit) {
      return {
        allowed: false,
        reason: `Daily budget exceeded ($${dailyCost.toFixed(2)} / $${budget.dailyLimit.toFixed(2)})`,
      };
    }

    if (budget.monthlyLimit > 0 && monthlyCost >= budget.monthlyLimit) {
      return {
        allowed: false,
        reason: `Monthly budget exceeded ($${monthlyCost.toFixed(2)} / $${budget.monthlyLimit.toFixed(2)})`,
      };
    }
  } catch (err) {
    return { allowed: false, reason: `Budget accounting unavailable: ${err}` };
  }

  return { allowed: true };
}

export async function checkBudget(config: Config): Promise<{ allowed: boolean; reason?: string }> {
  return checkBudgetAt(config, path.join(resolveGlobalDir(), "cost"));
}

/** Terminal: retrying admission/accounting failures could spend untracked money. */
export class BudgetAdmissionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BudgetAdmissionError";
  }
}

async function completeAdmission(costDir: string, marker: AdmissionMarker): Promise<void> {
  await withLock(path.join(costDir, "total.json"), async () => {
    await assertNoPending(pendingPathFor(costDir, "accounting"));
    await requireAdmissionTotals(costDir);
    const pending = await readPending(costDir, "admission");
    if (!pending || pending.raw !== stateText(marker)) throw new Error("Admission record changed before completion");
    const completed: AdmissionMarker = { ...marker, phase: "completed" };
    const raw = stateText(completed);
    // A durable completion proves the callback returned under the existing
    // accounting contract. Merely seeing one charge never proves that.
    await atomicWrite(pendingPathFor(costDir, "admission"), raw, 0o600);
    await removePending(costDir, "admission", pendingFingerprint("admission", raw));
  });
}

async function requireAdmissionTotals(costDir: string): Promise<void> {
  const total = parseTotalState(await readStateFile(path.join(costDir, "total.json")), "admission totals");
  if (!total.timeZone) throw new Error("Admission totals have lost their bound calendar; restore them before recovery");
}

/**
 * Serialize API spending across every workspace sharing a cost home. The
 * callback must settle reported usage before resolving; a rejection leaves a
 * durable marker so a failed accounting write cannot authorize the next call.
 * Provider failures whose usage was settled should be returned as values.
 * This enforces recorded-spend thresholds, not a pre-request cost reservation:
 * one response may still take the estimate past a configured limit.
 */
export async function withBudgetAdmission<T>(
  config: Config,
  operation: () => Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
  const costDir = path.join(resolveGlobalDir(), "cost");
  const pendingPath = path.join(costDir, "admission-pending.json");
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : 30_000;
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const timer = setTimeout(() => {
    controller.abort(new BudgetAdmissionError(`LLM budget admission timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  let operationStarted = false;

  try {
    return await withLock(path.join(costDir, "admission"), async () => {
      const admission = await withLock(path.join(costDir, "total.json"), async () => {
        const budget = await checkBudgetAt(config, costDir, true);
        if (!budget.allowed) throw new BudgetAdmissionError(`LLM budget exceeded or unavailable: ${budget.reason}`);
        controller.signal.throwIfAborted();
        const marker: AdmissionMarker = { version: 1, type: "admission", id: randomUUID(), startedAt: now(),
          pid: process.pid, phase: "started" };
        await atomicWrite(pendingPath, stateText(marker), 0o600);
        return marker;
      }, { signal: controller.signal });

      if (controller.signal.aborted) {
        await completeAdmission(costDir, admission);
        controller.signal.throwIfAborted();
      }
      // Only admission has this deadline, including the ledger check. The
      // provider's actual promise retains the lock through usage settlement.
      clearTimeout(timer);
      operationStarted = true;
      const result = await operation();
      try {
        await completeAdmission(costDir, admission);
      } catch (error) {
        throw new BudgetAdmissionError("Failed to settle LLM budget admission; refusing further requests", { cause: error });
      }
      return result;
    }, { signal: controller.signal, retries: Math.ceil(timeoutMs / 25) + 2, delay: 25 });
  } catch (error) {
    if (operationStarted || error instanceof BudgetAdmissionError) throw error;
    if (options.signal?.aborted) options.signal.throwIfAborted();
    throw new BudgetAdmissionError(`Unable to admit LLM request: ${error}`, { cause: error });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export interface PendingUsage {
  kind: PendingKind;
  /** SHA-256 of kind + NUL + exact pending bytes; binds an explicit resolution. */
  id: string;
  startedAt: string;
  recoverable: boolean;
  cost?: number;
}

export interface UsageStats {
  timeZone?: string;
  today: number | null;
  month: number | null;
  total: number | null;
  dailyLimit: number;
  monthlyLimit: number;
  accounting: {
    status: "settled" | "recovery-required" | "reconciliation-required" | "unavailable";
    pending: PendingUsage[];
    message?: string;
  };
}

function pendingUsage(kind: PendingKind, file: PendingFile): PendingUsage {
  if (isLegacyMarker(file.value)) {
    return { kind, id: file.fingerprint, startedAt: (file.value as { startedAt: string }).startedAt, recoverable: false };
  }
  if (kind === "accounting") {
    const journal = parseChargeJournal(file.value);
    return { kind, id: file.fingerprint, startedAt: journal.startedAt, recoverable: true, cost: journal.entry.cost };
  }
  const admission = parseAdmission(file.value);
  return { kind, id: file.fingerprint, startedAt: admission.startedAt, recoverable: admission.phase === "completed" };
}

export interface UsageRecoveryOptions {
  /** Verified additional unrecorded USD, booked now; explicit zero is allowed. */
  reconcile?: number;
  pendingId?: string;
}

export interface UsageRecoveryResult {
  chargesRecovered: number;
  admissionsRecovered: number;
  reconciliation?: { pendingId: string; cost: number; alreadyRecorded: boolean };
}

/**
 * Recovery serializes with live requests before taking the accounting lock.
 * It never estimates an abandoned request from its PID, age, or one charge.
 */
export async function recoverUsage(_config: Config, options: UsageRecoveryOptions = {}): Promise<UsageRecoveryResult> {
  if ((options.reconcile === undefined) !== (options.pendingId === undefined)
    || (options.reconcile !== undefined && (!validCost(options.reconcile) || !validDigest(options.pendingId)))) {
    throw new Error("Explicit reconciliation requires a finite non-negative --reconcile amount and the exact --pending-id from cm usage --json");
  }
  const costDir = path.join(resolveGlobalDir(), "cost");
  const result: UsageRecoveryResult = { chargesRecovered: 0, admissionsRecovered: 0 };
  return withLock(path.join(costDir, "admission"), () => withLock(path.join(costDir, "total.json"), async () => {
    const accounting = await readPending(costDir, "accounting");
    if (accounting && !isLegacyMarker(accounting.value)) {
      const journal = parseChargeJournal(accounting.value);
      if (options.pendingId === accounting.fingerprint) {
        throw new Error("This charge already has known usage; use cm usage --recover instead of reconciling another amount");
      }
      if (journal.reconciles && options.pendingId === journal.reconciles.fingerprint
        && options.reconcile !== journal.entry.cost) {
        throw new Error("This pending identity already has a different reconciliation amount");
      }
      await settleCharge(costDir, journal, accounting.raw);
      result.chargesRecovered++;
    }

    const admission = await readPending(costDir, "admission");
    if (admission && !isLegacyMarker(admission.value) && parseAdmission(admission.value).phase === "completed") {
      await assertNoPending(pendingPathFor(costDir, "accounting"));
      await requireAdmissionTotals(costDir);
      await removePending(costDir, "admission", admission.fingerprint);
      result.admissionsRecovered++;
    }
    if (options.reconcile === undefined || options.pendingId === undefined) return result;

    // Keep a durable receipt in the after-image, so a repeated command after
    // journal cleanup cannot book the same explicit resolution twice.
    let stored: TotalCostData | undefined;
    try { stored = parseTotalState(await readStateFile(path.join(costDir, "total.json")), "cost totals"); }
    catch (error: any) { if (error?.code !== "ENOENT") throw error; }
    const receipt = stored?.reconciliations?.[options.pendingId];
    if (receipt) {
      if (receipt.cost !== options.reconcile) throw new Error("This pending identity was already reconciled with a different amount");
      result.reconciliation = { pendingId: options.pendingId, cost: receipt.cost, alreadyRecorded: true };
      return result;
    }

    const remainingAccounting = await readPending(costDir, "accounting");
    const remainingAdmission = await readPending(costDir, "admission");
    const target = remainingAccounting?.fingerprint === options.pendingId
      ? { kind: "accounting" as const, file: remainingAccounting }
      : remainingAdmission?.fingerprint === options.pendingId
        ? { kind: "admission" as const, file: remainingAdmission } : undefined;
    if (!target) throw new Error("Pending identity no longer matches; inspect cm usage --json before reconciling");
    if (target.kind === "accounting" && !isLegacyMarker(target.file.value)) {
      throw new Error("Known accounting journals require recovery, not a replacement amount");
    }
    if (target.kind === "admission") {
      if (remainingAccounting) throw new Error("Resolve the pending accounting record before reconciling the admission");
      if (!isLegacyMarker(target.file.value) && parseAdmission(target.file.value).phase !== "started") {
        throw new Error("Completed admission requires recovery, not another charge");
      }
    }
    const total = await readTotalCost(costDir, true, true);
    if ((await readPending(costDir, target.kind))?.fingerprint !== options.pendingId) {
      throw new Error("Pending identity changed before reconciliation");
    }
    const entry: ChargeEntry = { chargeId: randomUUID(), timestamp: now(), provider: "reconciliation", model: "manual",
      tokensIn: 0, tokensOut: 0, cost: options.reconcile };
    const journal = await prepareCharge(costDir, total, entry, { kind: target.kind, fingerprint: options.pendingId });
    await settleCharge(costDir, journal);
    result.reconciliation = { pendingId: options.pendingId, cost: options.reconcile, alreadyRecorded: false };
    return result;
  }));
}

export async function getUsageStats(config: Config): Promise<UsageStats> {
  const costDir = path.join(resolveGlobalDir(), "cost");
  const limits = { dailyLimit: config.budget?.dailyLimit ?? 0, monthlyLimit: config.budget?.monthlyLimit ?? 0 };
  const pending: PendingUsage[] = [];
  try {
    try { await fs.lstat(costDir); } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
      return { ...limits, today: 0, month: 0, total: 0, accounting: { status: "settled", pending } };
    }
    return await withLock(path.join(costDir, "total.json"), async () => {
      const accounting = await readPending(costDir, "accounting");
      const admission = await readPending(costDir, "admission");
      if (accounting) pending.push(pendingUsage("accounting", accounting));
      if (admission) pending.push(pendingUsage("admission", admission));
      if (pending.length > 0) {
        const raw = await readStateFile(path.join(costDir, "total.json"));
        if (accounting && !isLegacyMarker(accounting.value)) {
          const journal = parseChargeJournal(accounting.value);
          if (raw !== journal.beforeTotal && raw !== journal.afterTotal) throw new Error("Pending charge and recorded totals disagree");
        }
      }
      // Do not manufacture a zero ledger when pending work has lost its totals.
      const total = await readTotalCost(costDir, true, false, false);
      const today = budgetCalendar(total.timeZone).format(new Date());
      const month = today.slice(0, 7);
      const status: UsageStats["accounting"]["status"] = pending.some(item => !item.recoverable) ? "reconciliation-required"
        : pending.length > 0 ? "recovery-required" : "settled";
      return { ...limits, timeZone: total.timeZone,
        today: total.currentDay?.day === today ? total.currentDay.cost : 0,
        month: total.currentMonth?.month === month ? total.currentMonth.cost : 0,
        total: total.allTime,
        accounting: { status, pending,
          ...(pending.length > 0 ? { message: "Pending work may still be running. After it stops, run cm usage --recover. Uncompleted admissions or legacy markers require an explicit verified additional amount and pending ID." } : {}),
        },
      };
    });
  } catch (error) {
    return { ...limits, today: null, month: null, total: null,
      accounting: { status: "unavailable", pending, message: error instanceof Error ? error.message : String(error) } };
  }
}

/**
 * Format a cost summary string for display after LLM operations.
 * Shows operation cost and current budget consumption.
 */
export function formatCostSummary(
  operationCost: number,
  stats: { today: number | null; month: number | null; dailyLimit: number; monthlyLimit: number },
): string {
  const parts: string[] = [];

  // Operation cost
  parts.push(`Cost: $${operationCost.toFixed(4)}`);

  // Daily usage
  if (stats.dailyLimit > 0 && stats.today !== null) {
    const dailyPercent = ((stats.today / stats.dailyLimit) * 100).toFixed(0);
    const warning = icon("warning");
    const dailyWarning = stats.today >= stats.dailyLimit * 0.8 && warning ? ` ${warning}` : "";
    parts.push(
      `Daily: $${stats.today.toFixed(2)}/$${stats.dailyLimit.toFixed(2)} (${dailyPercent}%)${dailyWarning}`,
    );
  }

  // Monthly usage
  if (stats.monthlyLimit > 0 && stats.month !== null) {
    const monthlyPercent = ((stats.month / stats.monthlyLimit) * 100).toFixed(0);
    parts.push(
      `Monthly: $${stats.month.toFixed(2)}/$${stats.monthlyLimit.toFixed(2)} (${monthlyPercent}%)`,
    );
  }

  return parts.join(", ");
}
