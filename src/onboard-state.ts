/**
 * Onboarding state management for tracking progress across sessions.
 *
 * This module provides persistence for onboarding progress, enabling agents
 * to resume where they left off if their context window fills up mid-onboarding.
 *
 * State is stored in ~/.cass-memory/onboarding-state.json
 */

import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { withLock } from "./lock.js";
import { atomicWrite, expandPath, fileExists, formatRemoteSessionReference, parseRemoteSessionReference, resolveGlobalDir, warn } from "./utils.js";

// Schema version for future migrations
const STATE_VERSION = 1;

/**
 * Schema for a processed session entry
 */
const ProcessedSessionSchema = z.object({
  path: z.string(),
  processedAt: z.string(), // ISO8601
  rulesExtracted: z.number().int().min(0),
  ruleIds: z.array(z.string()).optional(), // IDs already credited on top of any historical count
  skipped: z.boolean().optional(), // True if marked done without extracting rules
}).passthrough();

export type ProcessedSession = z.infer<typeof ProcessedSessionSchema>;

/**
 * Schema for onboarding state
 */
const OnboardStateSchema = z.object({
  version: z.number().int(),
  startedAt: z.string(), // ISO8601
  lastUpdatedAt: z.string(), // ISO8601
  processedSessions: z.array(ProcessedSessionSchema),
  stats: z.object({
    totalSessionsProcessed: z.number().int().min(0),
    totalRulesExtracted: z.number().int().min(0),
  }).passthrough(),
}).passthrough();

export type OnboardState = z.infer<typeof OnboardStateSchema>;

export function normalizeSessionPath(sessionPath: string): string {
  const trimmed = (sessionPath || "").trim();
  if (!trimmed) return "";
  const remote = parseRemoteSessionReference(trimmed);
  if (remote) return formatRemoteSessionReference(remote.host, remote.sessionPath);
  return path.resolve(expandPath(trimmed));
}

/**
 * Create an empty onboarding state
 */
export function createEmptyState(): OnboardState {
  const now = new Date().toISOString();
  return {
    version: STATE_VERSION,
    startedAt: now,
    lastUpdatedAt: now,
    processedSessions: [],
    stats: {
      totalSessionsProcessed: 0,
      totalRulesExtracted: 0,
    },
  };
}

/**
 * Get the path to the onboarding state file
 */
export function getStatePath(): string {
  return path.join(resolveGlobalDir(), "onboarding-state.json");
}

/**
 * Load onboarding state from disk.
 * Only an absent file starts fresh. An unreadable or unsupported history must
 * not make completed sessions eligible again or be overwritten by the next mark.
 */
export async function loadOnboardState(): Promise<OnboardState> {
  const statePath = getStatePath();
  let raw: string;
  try {
    raw = await fs.readFile(statePath, "utf-8");
  } catch (err: any) {
    // ENOENT can also mean a dangling symlink. Only confirmed absence permits
    // initialization; every other read failure must preserve the history.
    if (err?.code === "ENOENT" && !(await fileExists(statePath))) {
      return createEmptyState();
    }
    throw new Error(`Unable to read onboarding state at ${statePath}: ${err?.message || String(err)}`, { cause: err });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid onboarding state JSON at ${statePath}. Repair the existing history before continuing.`, { cause: err });
  }
  return validateOnboardState(parsed, statePath);
}

function validateOnboardState(value: unknown, statePath: string): OnboardState {
  const result = OnboardStateSchema.safeParse(value);
  if (!result.success) {
    throw new Error(`Invalid onboarding state at ${statePath}. Repair the existing history before continuing.`, { cause: result.error });
  }
  if (result.data.version !== STATE_VERSION) {
    throw new Error(
      `Unsupported onboarding state version ${result.data.version} at ${statePath} (expected ${STATE_VERSION}). `
      + "Use a compatible cass-memory version or migrate the existing history before continuing.",
    );
  }
  return result.data;
}

/**
 * Save onboarding state to disk atomically.
 */
export async function saveOnboardState(state: OnboardState): Promise<void> {
  const statePath = getStatePath();

  // Validate before replacing durable progress. Publish the timestamp and
  // recomputed counters to the caller only after the write succeeds.
  const next = validateOnboardState({
    ...state,
    lastUpdatedAt: new Date().toISOString(),
    stats: {
      ...state.stats,
      totalSessionsProcessed: state.processedSessions.length,
      totalRulesExtracted: state.processedSessions.reduce((sum, s) => sum + s.rulesExtracted, 0),
    },
  }, statePath);

  try {
    await atomicWrite(statePath, JSON.stringify(next, null, 2));
    state.lastUpdatedAt = next.lastUpdatedAt;
    state.stats = next.stats;
  } catch (err: any) {
    warn(`[onboard] Failed to save state (${statePath}): ${err.message}`);
    throw err;
  }
}

/**
 * Check if a session has already been processed
 */
export function getProcessedSession(state: OnboardState, sessionPath: string): ProcessedSession | undefined {
  const normalizedPath = normalizeSessionPath(sessionPath);
  if (!normalizedPath) return undefined;
  return state.processedSessions.find((s) => normalizeSessionPath(s.path) === normalizedPath);
}

export function isSessionProcessed(state: OnboardState, sessionPath: string): boolean {
  return getProcessedSession(state, sessionPath) !== undefined;
}

/**
 * Mark a session as processed
 */
export async function markSessionProcessed(
  sessionPath: string,
  extraction: number | readonly string[],
  options: { skipped?: boolean; increment?: boolean } = {},
): Promise<OnboardState> {
  const statePath = getStatePath();
  return await withLock(statePath, async () => {
    const state = await loadOnboardState();
    const normalizedPath = normalizeSessionPath(sessionPath);
    if (!normalizedPath) return state;

    const existing = getProcessedSession(state, normalizedPath);
    // Completing a session again must preserve any rules already credited to it.
    if (existing && options.skipped && (existing.rulesExtracted > 0 || existing.skipped)) return state;

    const ids = new Set(existing?.ruleIds);
    const knownCount = ids.size;
    if (typeof extraction !== "number") {
      for (const id of extraction) ids.add(id);
      if (existing && ids.size === knownCount) return state;
    }
    const entry: ProcessedSession = {
      path: normalizedPath,
      processedAt: new Date().toISOString(),
      rulesExtracted: typeof extraction === "number"
        ? extraction + (options.increment ? existing?.rulesExtracted ?? 0 : 0)
        : (existing?.rulesExtracted ?? 0) + (ids.size - knownCount),
      ...(ids.size > 0 ? { ruleIds: [...ids] } : {}),
      skipped: options.skipped,
    };

    if (existing) {
      Object.assign(existing, entry);
    } else {
      // Add new entry
      state.processedSessions.push(entry);
    }

    await saveOnboardState(state);
    return state;
  });
}

/**
 * Reset onboarding state (overwrite with empty state).
 */
export async function resetOnboardState(): Promise<void> {
  const statePath = getStatePath();
  await withLock(statePath, async () => {
    await saveOnboardState(createEmptyState());
  });
}

/**
 * Get a summary of onboarding progress
 */
export const OnboardProgressSchema = z
  .object({
    sessionsProcessed: z.number().int().min(0),
    rulesExtracted: z.number().int().min(0),
    startedAt: z.string().nullable(),
    lastActivity: z.string().nullable(),
    hasStarted: z.boolean(),
  })
  .strict();
export type OnboardProgress = z.infer<typeof OnboardProgressSchema>;

export async function getOnboardProgress(): Promise<OnboardProgress> {
  const state = await loadOnboardState();

  // Check if we have any actual progress
  const hasStarted = state.processedSessions.length > 0;

  return {
    sessionsProcessed: state.stats.totalSessionsProcessed,
    rulesExtracted: state.stats.totalRulesExtracted,
    startedAt: hasStarted ? state.startedAt : null,
    lastActivity: hasStarted ? state.lastUpdatedAt : null,
    hasStarted,
  };
}

/**
 * Filter out already-processed sessions from a list
 */
export function filterUnprocessedSessions<T extends { path: string }>(
  sessions: T[],
  state: OnboardState,
): T[] {
  const processedPaths = new Set(
    state.processedSessions.map((s) => normalizeSessionPath(s.path)).filter(Boolean),
  );

  return sessions.filter((session) => {
    const normalized = normalizeSessionPath(session.path);
    if (!normalized) return true;
    return !processedPaths.has(normalized);
  });
}
