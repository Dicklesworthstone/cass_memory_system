import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { safeCassSearchWithDegraded } from "../cass.js";
import { loadConfig } from "../config.js";
import { createDiaryPolicyResolver, DIARY_RECORD_LIMITS, DiaryRecordError, loadAllDiaries, readDiaryEntry, recordDiary, searchDiaries } from "../diary.js";
import { captureHistoryPolicyWorkspaces, parseHistoryHit, readHistoryEvidence, resolveHistoryPolicyWorkspaces } from "../history-evidence.js";
import { assertInputLimits, assertTextSize } from "../input-limits.js";
import { VALIDATOR_SCOPE_KEY_CHARS } from "../llm.js";
import { applyOutcomeFeedback, loadOutcomes, recordOutcome, replayOutcomeLog, scoreImplicitFeedback } from "../outcome.js";
import { findBulletConflicts } from "../curate.js";
import {
  getActiveBullets,
  isAntiPattern,
  loadMergedPlaybookWithSources,
  ruleDisplayMetadata,
  type MergedPlaybookWithSources,
} from "../playbook.js";
import { createRuleRedactor, redactConflictForDisplay, redactPlaybookForDisplay, resolveRuleSanitization } from "../rule-privacy.js";
import { analyzeScoreDistribution, getEffectiveScore, isStale } from "../scoring.js";
import { createEmbeddingDeadline } from "../semantic.js";
import { sanitize, type SanitizationConfig } from "../sanitize.js";
import { type CassSearchHit, type Config, type ContextResult, type CurationResult, ErrorCode, MAX_HISTORY_POLICY_WORKSPACES, type PlaybookBullet } from "../types.js";
import {
  extractKeywords,
  getVersion,
  log,
  error as logError,
  parseRemoteSessionReference,
  reportError,
  validateNonEmptyString,
  validateOneOf,
  validatePositiveInt,
  warn,
} from "../utils.js";
import {
  bulletAppliesToNamedScopes,
  bulletAppliesToWorkspace,
  generateContextResult,
  parseContextFilters,
  parseNamedScopeFilters,
  resolveWorkspaceFilter,
  scoreBulletsEnhanced,
  type ScoreBulletsMeta,
} from "./context.js";
import { recordFeedback } from "./mark.js";
import { learnRules, LEARN_RULES_LIMITS } from "./playbook.js";
import {
  forgetRule, reviseRule, retireRule, ForgetRuleError, RetireRuleError,
  FORGET_RULE_LIMITS, REVISE_RULE_LIMITS, RETIRE_RULE_LIMITS,
} from "./forget.js";
import { retractFeedbackSubmission } from "./undo.js";
import { buildWhyResult, lookupWhyBullet } from "./why.js";
import { withFreshWorkspaceCache } from "../workspace.js";

// --- CASS-backed admission control (bounded concurrency) --------------------
//
// A single shared `cm serve` instance can be hit by several MCP clients at once.
// CASS-backed tool calls (cm_context, memory_search with cass scope,
// memory_read, memory_reflect) all contend on one `cassPath` and can block each other past
// client timeouts while a resumable CASS backfill is running (#61). The
// controller below caps how many run concurrently and bounds/queues the rest,
// returning a retryable "busy" error instead of letting callers hang.

// JSON-RPC error code for a retryable, load-shedding "server busy" response.
// Chosen in the server-defined -32000..-32099 range; clients should back off
// and retry rather than treating it as a hard failure.
export const MCP_BUSY_ERROR_CODE = -32010;

/** A completed tool invocation can fail while still producing useful data. */
class ToolExecutionError extends Error {
  constructor(readonly payload: Record<string, unknown>) {
    super(typeof payload.message === "string" ? payload.message : "Tool execution failed");
    this.name = "ToolExecutionError";
  }
}

/** Report curation decisions without copying unrelated learned state into MCP. */
function summarizeCuration(result: CurationResult): Omit<CurationResult, "playbook"> {
  const { playbook: _playbook, ...summary } = result;
  return summary;
}

export interface AdmissionSnapshot {
  inFlight: number;
  queued: number;
  limit: number;
  maxQueue: number;
}

export interface AdmissionMetrics extends AdmissionSnapshot {
  enabled: boolean;
  queueTimeoutMs: number;
  totalAdmitted: number;
  totalRejectedQueueFull: number;
  totalRejectedTimeout: number;
  maxObservedInFlight: number;
  maxObservedQueued: number;
  maxObservedWaitMs: number;
}

/**
 * Raised when a CASS-backed call cannot be admitted: either the wait queue is
 * full or the caller waited longer than the configured timeout. Surfaced to MCP
 * clients as a retryable JSON-RPC error (`MCP_BUSY_ERROR_CODE`).
 */
export class AdmissionBusyError extends Error {
  readonly retryable = true;
  constructor(
    readonly reason: "queue_full" | "queue_timeout",
    readonly snapshot: AdmissionSnapshot,
  ) {
    super(
      reason === "queue_full"
        ? "cass search server busy: admission queue is full; retry shortly"
        : "cass search server busy: timed out waiting for an admission slot; retry shortly",
    );
    this.name = "AdmissionBusyError";
  }
}

interface Waiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Bounded-concurrency semaphore with an optional bounded wait queue and a
 * per-waiter timeout. Single-threaded (Node event loop) so no locking needed.
 */
export class CassAdmissionController {
  private inFlight = 0;
  private readonly queue: Waiter[] = [];

  totalAdmitted = 0;
  totalRejectedQueueFull = 0;
  totalRejectedTimeout = 0;
  maxObservedInFlight = 0;
  maxObservedQueued = 0;
  maxObservedWaitMs = 0;

  constructor(
    readonly limit: number,
    readonly maxQueue: number, // 0 = unbounded queue
    readonly queueTimeoutMs: number, // 0 = wait indefinitely
  ) {}

  snapshot(): AdmissionSnapshot {
    return {
      inFlight: this.inFlight,
      queued: this.queue.length,
      limit: this.limit,
      maxQueue: this.maxQueue,
    };
  }

  metrics(): AdmissionMetrics {
    return {
      ...this.snapshot(),
      enabled: true,
      queueTimeoutMs: this.queueTimeoutMs,
      totalAdmitted: this.totalAdmitted,
      totalRejectedQueueFull: this.totalRejectedQueueFull,
      totalRejectedTimeout: this.totalRejectedTimeout,
      maxObservedInFlight: this.maxObservedInFlight,
      maxObservedQueued: this.maxObservedQueued,
      maxObservedWaitMs: Math.round(this.maxObservedWaitMs),
    };
  }

  /**
   * Acquire a slot. Resolves with a `release()` you MUST call exactly once
   * (use try/finally). Rejects with `AdmissionBusyError` if the queue is full
   * or the wait times out.
   */
  async acquire(): Promise<() => void> {
    if (this.inFlight < this.limit) {
      this.grant();
      return this.makeRelease();
    }

    if (this.maxQueue > 0 && this.queue.length >= this.maxQueue) {
      this.totalRejectedQueueFull++;
      throw new AdmissionBusyError("queue_full", this.snapshot());
    }

    const waitStart = performance.now();
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, timer: null };
      if (this.queueTimeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) this.queue.splice(idx, 1);
          this.totalRejectedTimeout++;
          reject(new AdmissionBusyError("queue_timeout", this.snapshot()));
        }, this.queueTimeoutMs);
        // Don't keep the process alive solely for a pending admission timer.
        (waiter.timer as any)?.unref?.();
      }
      this.queue.push(waiter);
      if (this.queue.length > this.maxObservedQueued) this.maxObservedQueued = this.queue.length;
    });

    // Slot was handed off to us directly (inFlight already reflects it).
    const waited = performance.now() - waitStart;
    if (waited > this.maxObservedWaitMs) this.maxObservedWaitMs = waited;
    this.totalAdmitted++;
    return this.makeRelease();
  }

  private grant(): void {
    this.inFlight++;
    this.totalAdmitted++;
    if (this.inFlight > this.maxObservedInFlight) this.maxObservedInFlight = this.inFlight;
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      // Hand the in-flight slot directly to the next waiter (inFlight unchanged).
      if (next.timer) clearTimeout(next.timer);
      if (this.inFlight > this.maxObservedInFlight) this.maxObservedInFlight = this.inFlight;
      next.resolve();
    } else {
      this.inFlight--;
    }
  }
}

// Lazily constructed from config on first CASS-backed call so that unit tests
// which drive routeRequest() directly (without serveCommand) still get sane
// bounded behavior. `null` means the limiter is disabled (unbounded).
let admissionController: CassAdmissionController | null = null;
let admissionControllerInitialized = false;

export function buildAdmissionController(config: Config): CassAdmissionController | null {
  const serve = config.serve;
  const limit = serve?.maxConcurrentCassCalls ?? 2;
  // <= 0 (or non-finite) disables admission control entirely.
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const maxQueue = Math.max(0, serve?.maxQueuedCassCalls ?? 32);
  const queueTimeoutMs = Math.max(0, serve?.cassQueueTimeoutMs ?? 20000);
  return new CassAdmissionController(limit, maxQueue, queueTimeoutMs);
}

async function getAdmissionController(): Promise<CassAdmissionController | null> {
  if (admissionControllerInitialized) return admissionController;
  const config = await loadConfig();
  admissionController = buildAdmissionController(config);
  admissionControllerInitialized = true;
  return admissionController;
}

/** Test/serve hook: install a controller (or null to disable) and mark initialized. */
export function setAdmissionController(controller: CassAdmissionController | null): void {
  admissionController = controller;
  admissionControllerInitialized = true;
}

/** Test hook: forget any cached controller so the next call rebuilds from config. */
export function resetAdmissionController(): void {
  admissionController = null;
  admissionControllerInitialized = false;
}

/**
 * Run `fn` under the CASS admission limiter. If the limiter is disabled the
 * function runs directly. Emits a queue-wait profiling line when profiling is on.
 */
async function withCassAdmission<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const controller = await getAdmissionController();
  if (!controller) return fn();
  const waitStart = performance.now();
  const release = await controller.acquire();
  maybeProfile(`${label} admission wait`, waitStart);
  try {
    return await fn();
  } finally {
    release();
  }
}

// Simple per-tool argument validation helper to reduce drift.
function assertArgs(args: any, required: Record<string, string>) {
  if (!args) throw new Error("missing arguments");
  for (const [key, type] of Object.entries(required)) {
    const ok = type === "array" ? Array.isArray(args[key]) : typeof args[key] === type;
    if (!ok) {
      throw new Error(`invalid or missing '${key}' (expected ${type})`);
    }
  }
}

/** JSON flags must never change an observation or start work by truthiness. */
function booleanOption(args: Record<string, unknown> | undefined, key: string, fallback = false): boolean {
  const value = args?.[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

function maybeProfile(label: string, start: number) {
  if (process.env.MCP_PROFILING !== "1") return;
  const durMs = (performance.now() - start).toFixed(1);
  log(`[mcp] ${label} took ${durMs}ms`, true);
}

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
};

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: any }
  | {
      jsonrpc: "2.0";
      id: string | number | null;
      error: { code: number; message: string; data?: any };
    };

// Latest MCP protocol version this server implements. We echo the client's
// requested version when it is a string (per the MCP spec's version
// negotiation), otherwise fall back to this.
const MCP_PROTOCOL_VERSION = "2025-06-18";

const SERVER_INFO = {
  name: "cass-memory",
  version: getVersion(),
};

const TOOL_DEFS = [
  {
    name: "cm_context",
    description: "Get relevant rules and history for a task",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "Task description" },
        workspace: { type: "string" },
        sessionId: { type: "string", description: "Use the same identifier in cm_outcome to link a logged briefing. Supplying an ID alone does not enable logging." },
        logContext: { type: "boolean", description: "Record the sanitized task and displayed rule IDs for implicit feedback; defaults to the server's CASS_CONTEXT_LOG setting" },
        language: { type: "string", description: "Exact scopeKey for language-scoped rules; omit to leave this scope open" },
        framework: { type: "string", description: "Exact scopeKey for framework-scoped rules; omit to leave this scope open" },
        taskType: { type: "string", description: "Exact scopeKey for task-scoped rules; omit to leave this scope open" },
        limit: { type: "integer", minimum: 0, description: "Max rules to return; 0 skips rule scoring" },
        top: { type: "integer", minimum: 0, description: "DEPRECATED: use limit" },
        minScore: { type: "number", minimum: 0, maximum: 10, description: "Minimum task relevance for a rule" },
        history: {
          type: "integer",
          minimum: 0,
          description: "Max history snippets; 0 returns rules only and skips the cass search",
        },
        historySource: { type: "string", enum: ["auto", "cass", "diary"], default: "auto",
          description: "Use diary for local summaries only. Auto falls back to summaries if the archive is unavailable." },
        days: { type: "integer", minimum: 1 },
        maxTokens: {
          type: "integer",
          minimum: 0,
          description: "Approximate token budget for returned rules (0 = unlimited)",
        },
      },
      required: ["task"],
    },
  },
  {
    name: "cm_learn",
    description: "Save lessons already extracted by an agent, without cass or another model call. Defaults to the selected repository; choose global for portable advice. Exact repeats in the same scope and polarity return existing IDs without increasing confidence. New lessons are manual draft candidates.",
    inputSchema: {
      type: "object",
      properties: {
        lessons: {
          type: "array", minItems: 1, maxItems: LEARN_RULES_LIMITS.maxLessons,
          description: `Lessons to store; the complete lessons array must fit within ${LEARN_RULES_LIMITS.maxBytes} UTF-8 bytes. Invalid entries are reported individually, preserving accepted IDs.`,
          items: {
            type: "object",
            properties: {
              content: { type: "string", minLength: 1, maxLength: LEARN_RULES_LIMITS.maxContentChars, pattern: "\\S", description: "One specific, reusable instruction" },
              category: { type: "string", minLength: 1, maxLength: LEARN_RULES_LIMITS.maxCategoryChars, pattern: "\\S", default: "general" },
              tags: { type: "array", maxItems: LEARN_RULES_LIMITS.maxTags,
                items: { type: "string", minLength: 1, maxLength: LEARN_RULES_LIMITS.maxTagChars, pattern: "\\S" } },
              antiPattern: { type: "boolean", default: false, description: "Store a pitfall to avoid" },
              scope: { type: "string", enum: ["global", "workspace", "language", "framework", "task"],
                description: "Defaults to workspace for target repo, or global for target global. Workspace scope requires target repo." },
              scopeKey: { type: "string", minLength: 1, maxLength: VALIDATOR_SCOPE_KEY_CHARS, pattern: "\\S",
                description: "Exact selector, required only for language, framework or task scope" },
            },
            required: ["content"],
            oneOf: [
              { properties: { scope: { enum: ["global", "workspace"] } }, not: { required: ["scopeKey"] } },
              { properties: { scope: { enum: ["language", "framework", "task"] } }, required: ["scope", "scopeKey"] },
            ],
            additionalProperties: false,
          },
        },
        workspace: { type: "string", minLength: 1, maxLength: 4096, pattern: "\\S", not: { pattern: "\\u0000" },
          description: "Existing local project directory; selects configuration and repository ownership without changing the server directory" },
        target: { type: "string", enum: ["repo", "global"], default: "repo", description: "Repository storage by default; explicitly choose global for portable lessons or a directory outside Git" },
        session: { type: "string", minLength: 1, maxLength: 4096, pattern: "\\S", not: { pattern: "\\u0000" },
          description: "Optional local source transcript, relative to workspace; retained as provenance without extracting or validating with a model" },
        strict: { type: "boolean", default: false, description: "Reject lessons with quality warnings; category suggestions alone do not reject a lesson" },
        dryRun: { type: "boolean", default: false, description: "Preview stable IDs and validation without creating or changing storage" },
      },
      required: ["lessons"],
      additionalProperties: false,
    },
  },
  {
    name: "cm_diary",
    description: "Save an agent-authored structured session handoff without cass or a model. Preserve accomplishments, decisions, blockers and observations for offline search and exact reading. An unchanged retry returns the original diary and timestamp without rewriting it. These observations do not add rule confidence or feedback.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", minLength: 1, maxLength: 4096, pattern: "\\S",
          description: "Explicit local session path, relative to workspace; the transcript may be absent. Existing recorded workspace metadata must agree with this project." },
        workspace: { type: "string", minLength: 1, maxLength: 4096, pattern: "\\S",
          description: "Existing local project directory that owns this handoff; defaults to the server directory" },
        agent: { type: "string", minLength: 1, maxLength: DIARY_RECORD_LIMITS.maxAgentChars, pattern: "\\S", default: "unknown" },
        status: { type: "string", enum: ["success", "failure", "mixed", "unknown"], default: "unknown",
          description: "The working agent's reported outcome; stored with statusSource agent" },
        ...Object.fromEntries(["accomplishments", "decisions", "challenges", "preferences", "keyLearnings"].map(section => [section, {
          type: "array", maxItems: DIARY_RECORD_LIMITS.maxItemsPerSection,
          items: { type: "string", minLength: 1, maxLength: DIARY_RECORD_LIMITS.maxItemChars, pattern: "\\S" },
        }])),
        tags: { type: "array", maxItems: DIARY_RECORD_LIMITS.maxTags,
          items: { type: "string", minLength: 1, maxLength: DIARY_RECORD_LIMITS.maxTagChars, pattern: "\\S" } },
        dryRun: { type: "boolean", default: false, description: "Preview the sanitized diary and stable ID without creating storage" },
      },
      required: ["session"],
      anyOf: ["accomplishments", "decisions", "challenges", "preferences", "keyLearnings"].map(section => ({
        required: [section], properties: { [section]: { minItems: 1 } },
      })),
      additionalProperties: false,
    },
  },
  {
    name: "cm_feedback",
    description: "Record helpful/harmful feedback for a rule. Reuse requestId after a lost response to avoid counting the same observation twice.",
    inputSchema: {
      type: "object",
      properties: {
        bulletId: { type: "string" },
        requestId: { type: "string", minLength: 1, maxLength: 256, description: "Stable ID for one feedback submission in this workspace; omit for an independent observation every call" },
        helpful: { type: "boolean" },
        harmful: { type: "boolean" },
        reason: { type: "string" },
        session: { type: "string" },
        workspace: { type: "string", description: "Workspace used to retrieve the rule; defaults to the server's working directory" },
      },
      required: ["bulletId"],
    },
  },
  {
    name: "cm_feedback_retract",
    description: "Retract one mistaken feedback submission using its original requestId, or one rule's feedback from a recorded outcomeId. Repeating a correction is safe; replay cannot restore the retracted observation.",
    inputSchema: {
      type: "object",
      properties: {
        bulletId: { type: "string", minLength: 1, description: "Exact rule ID whose observation should be retracted" },
        requestId: { type: "string", minLength: 1, maxLength: 256, description: "The original cm_feedback requestId; use outcomeId for cm_outcome feedback" },
        outcomeId: { type: "string", minLength: 1, description: "The durable event ID returned by cm_outcome; retracts this rule's observation only" },
        workspace: { type: "string", minLength: 1, description: "The original submission workspace; defaults to the server's working directory" },
        dryRun: { type: "boolean", default: false, description: "Preview the exact observation and original owner without changing feedback" },
      },
      required: ["bulletId"],
      oneOf: [{ required: ["requestId"] }, { required: ["outcomeId"] }],
      additionalProperties: false,
    },
  },
  {
    name: "cm_forget",
    description: "Retire a bad rule from the workspace where it was retrieved and block it from being learned again. Optionally preserve its lesson as a scoped warning. Repeating the same request reuses the original block and inversion; no cass or model call is needed.",
    inputSchema: {
      type: "object",
      properties: {
        bulletId: { type: "string", minLength: 1, maxLength: FORGET_RULE_LIMITS.maxIdChars,
          description: "Exact rule ID returned by memory retrieval in this workspace" },
        reason: { type: "string", minLength: 1, maxLength: FORGET_RULE_LIMITS.maxReasonChars, pattern: "\\S",
          description: "Why this instruction should no longer be used; reuse the same reason when retrying" },
        workspace: { type: "string", minLength: 1, maxLength: FORGET_RULE_LIMITS.maxWorkspaceChars,
          description: "Local workspace used to retrieve the rule; defaults to the server directory" },
        invert: { type: "boolean", default: false, description: "Create one warning that retains the original rule's scope and source provenance" },
        dryRun: { type: "boolean", default: false, description: "Preview the owning store and proposed correction without changing memory" },
      },
      required: ["bulletId", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "cm_revise",
    description: "Replace an outdated instruction with a manual draft successor in the same owning playbook, retaining the original instruction and its evidence. Requires the exact expected old content. Preserves scope and polarity, adds no feedback votes, and leaves forget blocklists untouched. Exact retries reuse the successor; no cass or model call is needed.",
    inputSchema: {
      type: "object",
      properties: {
        bulletId: { type: "string", minLength: 1, maxLength: REVISE_RULE_LIMITS.maxIdChars,
          description: "Exact rule ID returned by retrieval in this workspace" },
        expectedContent: { type: "string", minLength: 1, maxLength: REVISE_RULE_LIMITS.maxContentChars, pattern: "\\S",
          description: "Exact current instruction; a mismatch rejects a stale revision" },
        content: { type: "string", minLength: 1, maxLength: REVISE_RULE_LIMITS.maxContentChars, pattern: "\\S",
          description: "The corrected instruction, retaining the original scope and rule/pitfall classification" },
        reason: { type: "string", minLength: 1, maxLength: REVISE_RULE_LIMITS.maxReasonChars, pattern: "\\S",
          description: "Why this instruction changed; reuse the same reason for retries" },
        workspace: { type: "string", minLength: 1, maxLength: REVISE_RULE_LIMITS.maxWorkspaceChars,
          description: "Local workspace used to retrieve the rule; defaults to the server directory" },
        dryRun: { type: "boolean", default: false, description: "Preview the owner and successor identity without changing memory" },
      },
      required: ["bulletId", "expectedContent", "content", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "cm_retire",
    description: "Retire an obsolete, superseded or wrongly scoped rule while preserving its evidence and history. Does not block learning the advice in its correct scope, create warnings or add feedback votes. Use cm_forget for advice that should be blocked from relearning. No cass or model call is needed.",
    inputSchema: {
      type: "object",
      properties: {
        bulletId: { type: "string", minLength: 1, maxLength: RETIRE_RULE_LIMITS.maxIdChars,
          description: "Exact rule ID returned by memory retrieval in this workspace" },
        reason: { type: "string", minLength: 1, maxLength: RETIRE_RULE_LIMITS.maxReasonChars, pattern: "\\S",
          description: "Why the rule should be retired; saved with its history" },
        workspace: { type: "string", minLength: 1, maxLength: RETIRE_RULE_LIMITS.maxWorkspaceChars,
          description: "Local workspace used to retrieve the rule; defaults to the server directory" },
        dryRun: { type: "boolean", default: false, description: "Preview the owning store and retirement without changing memory" },
      },
      required: ["bulletId", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "cm_outcome",
    description: "Record a session outcome and apply implicit feedback to its rules. Set apply to false to defer learning.",
    inputSchema: {
      type: "object",
      properties: {
        requestId: { type: "string", minLength: 1, maxLength: 256, description: "Stable ID for one submission in this workspace. Reuse it after a lost response to avoid duplicate feedback." },
        sessionId: { type: "string" },
        outcome: { type: "string", description: "success | failure | mixed | partial" },
        rulesUsed: { type: "array", items: { type: "string" } },
        notes: { type: "string" },
        task: { type: "string" },
        durationSec: { type: "integer", minimum: 0 },
        workspace: { type: "string", description: "Workspace used to retrieve the rules; defaults to the server's working directory" },
        apply: { type: "boolean", default: true, description: "Apply feedback after durably recording the outcome; false records only for later cm_outcome_apply" },
      },
      required: ["sessionId", "outcome"],
    },
  },
  {
    name: "cm_outcome_apply",
    description: "Apply recorded session outcomes, including deferred or interrupted learning. Replaying the same event never counts feedback twice.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", description: "Workspace whose outcome log to replay" },
        sessionId: { type: "string", description: "Replay only this session's outcomes" },
        outcomeId: { type: "string", description: "Replay one durable event returned by cm_outcome; use this after an interrupted application instead of recording it again" },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 50, description: "Maximum matching outcomes to replay" },
        playbook: { type: "string", description: "Explicitly select the known original global playbook if its configured path has changed; recorded paths never grant write authority themselves" },
      },
    },
  },
  {
    name: "memory_search",
    description: "Search playbook rules and/or cass history. Pass a complete cass hit to memory_read to preserve archive identity and source policies. Use scope diary for local session summaries in this checkout, without cass or a model; pass a complete diary hit to memory_read to reopen it. Continue diary nextCursor with the same query and options, even after an empty page. Summaries are observations, not original messages. semanticMode reports the playbook mode. Partial or unavailable history is reported in degraded.cass and degraded.remoteCass.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text" },
        scope: { type: "string", enum: ["playbook", "cass", "both", "diary"], default: "both" },
        cursor: { type: "string", minLength: 1, maxLength: 2048, description: "Diary scope only: opaque nextCursor from the previous page. Keep query, workspace, filters and limit unchanged. Restart without a cursor if the saved window changed." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        days: { type: "integer", minimum: 1, description: "Limit archive or diary search to lookback days" },
        agent: { type: "string", description: "Filter archive or diary search by agent" },
        workspace: { type: "string", description: "Workspace whose rules, archive or local diaries to search" },
        language: { type: "string", description: "Exact scopeKey for language-scoped playbook rules" },
        framework: { type: "string", description: "Exact scopeKey for framework-scoped playbook rules" },
        taskType: { type: "string", description: "Exact scopeKey for task-scoped playbook rules" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_read",
    description: "Read an archived message or reopen a saved local diary summary. Pass a complete cm_context historySnippets entry, cm_why history.hits entry or memory_search cass entry as hit to reapply every original source privacy policy. Pass a cm_context diary.hits or memory_search diary entry to reopen that summary in the same workspace, without cass or a model; direct diary reads accept diaryId. Summaries return kind diary_summary. Protected archive policy directories can be supplied through policyWorkspaces. Direct archive reads accept path, lineNumber and identity fields. Complete content is sanitized before truncation.",
    inputSchema: {
      type: "object",
      properties: {
        hit: {
          type: "object",
          description: "Complete unmodified archive hit (with identity and historyPolicyWorkspaces) or diary hit (with diaryId, storageKey, timestamp and diaryPolicyWorkspaces). Use the same workspace as the original diary search.",
          oneOf: [
            { required: ["path", "lineNumber", "sourceId", "conversationId", "origin", "historyPolicyWorkspaces"] },
            { required: ["source_path", "line_number", "source_id", "conversation_id", "agent", "snippet", "origin", "historyPolicyWorkspaces"] },
            { required: ["diaryId", "storageKey", "timestamp", "diaryPolicyWorkspaces"] },
          ],
        },
        diaryId: { type: "string", minLength: 1, description: "Exact saved diary ID from a diary search in this workspace; cannot be combined with archive coordinates or hit" },
        policyWorkspaces: {
          type: "array", maxItems: MAX_HISTORY_POLICY_WORKSPACES,
          items: { type: "string", minLength: 1, maxLength: 4096 },
          description: "Local directories needed to resolve protected policy addresses in hit",
        },
        path: { type: "string", minLength: 1, description: "Session path returned by memory_search" },
        lineNumber: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Canonical message coordinate returned by memory_search; not a physical file line" },
        contextLines: { type: "integer", minimum: 0, maximum: 100, default: 5, description: "Neighboring messages to request on each side of the target" },
        sourceId: { type: "string", minLength: 1, default: "local", description: "Exact sourceId from the search hit, within its local or SSH archive" },
        conversationId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Exact conversationId from the search hit; resolves duplicate indexed paths" },
        origin: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["local", "remote"] },
            host: { type: "string", minLength: 1 },
            sshTarget: { type: "string", minLength: 1 },
          },
          required: ["kind"],
          description: "Origin returned by search; remote paths are never opened locally",
        },
        workspace: { type: "string", minLength: 1, description: "Caller workspace used to load configuration and sanitization policy" },
        sourceWorkspace: { type: "string", minLength: 1, description: "Workspace recorded in the search hit; local sources add that repository's sanitization policy, while SSH source paths remain remote provenance" },
        maxChars: { type: "integer", minimum: 1, maximum: 50000, default: 20000, description: "Returned message or summary text budget; archive target messages and diary key learnings receive priority" },
      },
      oneOf: [{ required: ["hit"] }, { required: ["path", "lineNumber"] }, { required: ["diaryId"] }],
    },
  },
  {
    name: "memory_reflect",
    description: "Trigger reflection on recent sessions to extract insights, or learn from one enabled SSH session into an explicit local destination",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "integer",
          minimum: 1,
          description: "Look back this many days for sessions",
          default: 7,
        },
        maxSessions: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum sessions to process",
          default: 20,
        },
        dryRun: {
          type: "boolean",
          description: "If true, return proposed changes without applying",
          default: false,
        },
        workspace: {
          type: "string",
          description: "Filter local session projects and mapped remote destinations to this directory (or below)",
        },
        destinationWorkspace: {
          type: "string",
          minLength: 1,
          description: "Local project that owns learned rules from a remote session; required with a cass-remote:// session and mutually exclusive with workspace",
        },
        agent: {
          type: "string",
          description: "Only reflect sessions from these agents (comma-separated, e.g. claude,codex)",
        },
        session: { type: "string", description: "Specific local session path or canonical cass-remote:// reference to reflect on" },
      },
    },
  },
  {
    name: "cm_why",
    description:
      "Explain a rule: its reasoning, source sessions, feedback history, and matching cass history found by its search pointer",
    inputSchema: {
      type: "object",
      properties: {
        bulletId: { type: "string", description: "Rule id (or a unique prefix)" },
        workspace: { type: "string", description: "Workspace used to retrieve the rule and search its history" },
        history: {
          type: "boolean",
          description: "Search cass history for evidence (default true)",
          default: true,
        },
        verbose: { type: "boolean", default: false },
      },
      required: ["bulletId"],
    },
  },
  {
    name: "cm_conflicts",
    description: "List directly opposing instructions in active playbook rules, with evidence for manual scope review",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Only check one category" },
        workspace: { type: "string", description: "Workspace whose repo playbook to include" },
      },
    },
  },
];

const RESOURCE_DEFS = [
  {
    uri: "cm://playbook",
    name: "Playbook",
    description: "Active applicable rules with current source privacy applied. This is a read-only display; use rule IDs to submit feedback.",
    mimeType: "application/json",
  },
  {
    uri: "cm://diary",
    name: "Diary",
    description: "Recent diary entries with current and source sanitization policies applied",
    mimeType: "application/json",
  },
  {
    uri: "cm://outcomes",
    name: "Outcomes",
    description: "Recent recorded outcomes",
    mimeType: "application/json",
  },
  {
    uri: "cm://stats",
    name: "Playbook Stats",
    description: "Playbook health metrics",
    mimeType: "application/json",
  },
  {
    uri: "memory://stats",
    name: "Playbook Stats (alias)",
    description: "Playbook health metrics",
    mimeType: "application/json",
  },
  {
    uri: "cm://serve",
    name: "Serve Admission Metrics",
    description: "CASS-backed concurrency limiter: in-flight, queue depth, wait latency, rejects",
    mimeType: "application/json",
  },
  {
    uri: "memory://serve",
    name: "Serve Admission Metrics (alias)",
    description: "CASS-backed concurrency limiter metrics",
    mimeType: "application/json",
  },
];

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB guard to avoid runaway payloads
const MCP_HTTP_TOKEN_ENV = "MCP_HTTP_TOKEN";
const MCP_HTTP_UNSAFE_NO_TOKEN_ENV = "MCP_HTTP_UNSAFE_NO_TOKEN";
const MCP_HTTP_ALLOWED_ORIGINS_ENV = "MCP_HTTP_ALLOWED_ORIGINS";

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[([^\]]+)\]$/, "$1");
  if (normalized === "localhost") return true;
  if (isIP(normalized) === 4) return normalized.startsWith("127.");
  if (isIP(normalized) !== 6) return false;
  const canonical = new URL(`http://[${normalized}]`).hostname;
  return canonical === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(canonical);
}

interface HttpRequestPolicy {
  host: string;
  port: number;
  origins: Set<string>;
}

/** Parse an authority without accepting URL credentials, paths, or forwarded lists. */
function parseHttpAuthority(value: string): string | null {
  if (/\s/.test(value)) return null;
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/i.exec(value);
  if (!match) return null;
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  try {
    const parsed = new URL(`http://${value}`);
    // Retain an explicit default port so Host checks can use the originating
    // scheme, including HTTPS terminated by an explicitly trusted proxy.
    return `${parsed.hostname}${port === undefined ? "" : `:${port}`}`;
  } catch {
    return null;
  }
}

function parseHttpOrigin(value: string): URL | null {
  if (/\s/.test(value)) return null;
  const match = /^https?:\/\/([^/?#]+)\/?$/i.exec(value);
  if (!match || !parseHttpAuthority(match[1])) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function originForListener(host: string, port: number): string {
  const hostname = isIP(host) === 6 ? `[${host}]` : host;
  const origin = parseHttpOrigin(`http://${hostname}:${port}`);
  if (!origin) throw new Error("MCP HTTP host must be a hostname or IP address without a port or path");
  return origin.origin;
}

function addListenerOrigin(origins: Set<string>, host: string, port: number): void {
  const origin = new URL(originForListener(host, port));
  origins.add(origin.origin);
  // A dual-stack IPv6 listener reports IPv4 connections as mapped addresses.
  // The client's Host and Origin still use the ordinary dotted IPv4 address.
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(origin.hostname);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    origins.add(originForListener(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`, port));
  }
}

function buildHttpRequestPolicy(host: string, port: number, allowedOrigins = ""): HttpRequestPolicy {
  const origins = new Set<string>();
  for (const value of allowedOrigins.split(",").map((v) => v.trim()).filter(Boolean)) {
    const origin = parseHttpOrigin(value);
    if (!origin) {
      throw new Error(`${MCP_HTTP_ALLOWED_ORIGINS_ENV} must contain exact HTTP(S) origins, without wildcards, credentials, paths, or query strings`);
    }
    origins.add(origin.origin);
  }
  // A wildcard bind address is not an authority and does not trust every
  // hostname. The socket's local IP below identifies the actual interface.
  if (host !== "0.0.0.0" && host !== "::") addListenerOrigin(origins, host, port);
  return { host, port, origins };
}

/** Reject browser-origin and DNS-rebinding requests before any tool can run. */
function validateHttpRequest(
  headers: http.IncomingHttpHeaders,
  rawHeaders: string[],
  localAddress: string | undefined,
  policy: HttpRequestPolicy,
): { status: number; message: string } | null {
  const counts = new Map<string, number>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index].toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const name of ["host", "origin", "content-type"]) {
    if ((counts.get(name) ?? 0) > 1 || Array.isArray(headers[name])) {
      return { status: 400, message: `Duplicate ${name} header` };
    }
  }

  const host = typeof headers.host === "string" ? parseHttpAuthority(headers.host) : null;
  if (!host) return { status: 400, message: "Invalid Host header" };

  const origins = new Set(policy.origins);
  if (localAddress && isIP(localAddress)) addListenerOrigin(origins, localAddress, policy.port);
  if (isLoopbackHost(policy.host) || (localAddress && isLoopbackHost(localAddress))) {
    for (const name of ["localhost", "127.0.0.1", "::1"]) {
      origins.add(originForListener(name, policy.port));
    }
  }
  const authorities = new Set<string>();
  for (const value of origins) {
    const origin = new URL(value);
    authorities.add(origin.host);
    authorities.add(`${origin.hostname}:${origin.port || (origin.protocol === "https:" ? "443" : "80")}`);
  }
  if (!authorities.has(host)) return { status: 403, message: "Forbidden Host" };

  // Native MCP clients generally omit Origin. A present Origin must be a
  // trusted listener/public origin, never an opaque origin or a domain merely
  // copied from Host/X-Forwarded-Host (which would reintroduce DNS rebinding).
  if (headers.origin !== undefined) {
    const origin = typeof headers.origin === "string" ? parseHttpOrigin(headers.origin) : null;
    if (!origin || !origins.has(origin.origin)) return { status: 403, message: "Forbidden Origin" };
  }
  // Browsers can send text/plain or form POSTs without a CORS preflight.
  // Requiring JSON closes that path even if Origin is omitted by a client.
  const contentType = headers["content-type"];
  if (typeof contentType !== "string" || contentType.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return { status: 415, message: "Content-Type must be application/json" };
  }
  return null;
}

function getMcpHttpToken(): string | undefined {
  const raw = (process.env[MCP_HTTP_TOKEN_ENV] ?? "").trim();
  return raw ? raw : undefined;
}

function headerValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function extractBearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token ? token : undefined;
}

function tokensMatch(provided: string, expected: string): boolean {
  const providedHash = createHash("sha256").update(provided, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedHash, expectedHash);
}

function countBy<T>(items: T[], keyFn: (item: T) => string): Record<string, number> {
  return items.reduce<Record<string, number>>((acc, item) => {
    const key = keyFn(item) || "unknown";
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
}

function computePlaybookStats(
  playbook: any,
  config: any,
  redact: (text: string) => string = text => text,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
) {
  const bullets: PlaybookBullet[] = playbook?.bullets || [];
  const active = getActiveBullets(playbook);

  const distribution = analyzeScoreDistribution(active, config);
  const total = bullets.length;
  const byScope = countBy(bullets, (b) => b.scope ?? "unknown");
  const byState = countBy(bullets, (b) => b.state ?? "unknown");
  const byKind = countBy(bullets, (b) => b.kind ?? "unknown");

  // Health metrics should align with scoreDistribution (active bullets only).
  const scores = active.map((b) => ({
    bullet: b,
    score: getEffectiveScore(b, config),
  }));

  const topPerformers = scores
    .filter((s) => Number.isFinite(s.score))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .slice(0, 5)
    .map(({ bullet, score }) => ({
      id: bullet.id,
      content: redact(bullet.content),
      ...ruleDisplayMetadata(bullet, redact, sources),
      score,
      helpfulCount: bullet.helpfulCount || 0,
    }));

  const atRiskCount = scores.filter((s) => (s.score ?? 0) < 0).length;
  const staleCount = active.filter((b) => isStale(b, 90)).length;

  return {
    total,
    byScope,
    byState,
    byKind,
    scoreDistribution: distribution,
    topPerformers,
    atRiskCount,
    staleCount,
    generatedAt: new Date().toISOString(),
  };
}

export { computePlaybookStats };

/** Search only the eligible corpus so another project's vocabulary cannot affect ranking. */
async function searchPlaybookRules(
  bullets: PlaybookBullet[], query: string, limit: number, config: Config,
  options: { workspace?: string; repoRoot?: string | null; originalQuery?: string;
    policyWorkspaces?: Map<string, string>; signal?: AbortSignal } = {},
) {
  const q = query.toLowerCase();
  const documents = bullets.map((b) => ({
    ...b,
    tags: [...b.tags, b.category, b.scope, ...(b.scopeKey ? [b.scopeKey] : [])],
  }));
  const meta: ScoreBulletsMeta = { semanticMode: "keyword" };
  // Share context's bounded embedding hydration, partial-vector fallback and
  // configured lexical/semantic blend. Score before limiting so paraphrases
  // with no shared words can enter the result set.
  const scored = await scoreBulletsEnhanced(documents, options.originalQuery ?? query,
    extractKeywords(query, Infinity), config, { json: true, meta, ...options });
  const scores = new Map(scored.map(bullet => [bullet.id, bullet.relevanceScore]));
  const selected = bullets.map((bullet, index) => {
    const { content, tags } = documents[index];
    const fields = [content, ...tags].map((field) => field.toLowerCase());
    // Direct lookups win. Keep their original order for equal names;
    // otherwise prefer literal phrases, then rank by task relevance.
    const exactId = bullet.id.toLowerCase() === q;
    const exactField = fields.includes(q);
    const phrase = fields.some((field) => field.includes(q)) ||
      `${content} ${bullet.category} ${bullet.scope}`.toLowerCase().includes(q);
    const match = exactId ? 3 : exactField ? 2 : phrase ? 1 : 0;
    return { bullet, match, relevance: scores.get(bullet.id) ?? 0 };
  }).filter((hit) => hit.match > 0 || hit.relevance > 0)
    .sort((a, b) => b.match - a.match || (a.match >= 2 ? 0 : b.relevance - a.relevance))
    .slice(0, limit);
  const policy = await resolveRuleSanitization(selected.map(hit => hit.bullet), config, options);
  const redact = (text: string) => sanitize(text, policy);
  const playbook = selected.map(({ bullet }) => ({
    id: bullet.id,
    content: redact(bullet.content),
    category: redact(bullet.category),
    scope: bullet.scope,
    ...(bullet.scopeKey ? { scopeKey: redact(bullet.scopeKey) } : {}),
    ...(bullet.workspace ? { workspace: redact(bullet.workspace) } : {}),
    maturity: bullet.maturity,
    type: isAntiPattern(bullet) ? "anti-pattern" : "rule",
    kind: bullet.kind,
  }));
  return {
    policy, playbook, ...meta,
    ...(meta.semanticError !== undefined ? { semanticError: redact(meta.semanticError) } : {}),
    ...(meta.semanticNotice !== undefined ? { semanticNotice: redact(meta.semanticNotice) } : {}),
  };
}

async function handleToolCall(name: string, args: any): Promise<any> {
  switch (name) {
    case "cm_context": {
      assertArgs(args, { task: "string" });
      const taskCheck = validateNonEmptyString(args?.task, "task", { trim: true });
      if (!taskCheck.ok) throw new Error(taskCheck.message);
      const limit = validatePositiveInt(args?.limit, "limit", { min: 0, allowUndefined: true });
      if (!limit.ok) throw new Error(limit.message);
      const top = validatePositiveInt(args?.top, "top", { min: 0, allowUndefined: true });
      if (!top.ok) throw new Error(top.message);
      const history = validatePositiveInt(args?.history, "history", {
        min: 0,
        allowUndefined: true,
      });
      if (!history.ok) throw new Error(history.message);
      const days = validatePositiveInt(args?.days, "days", { min: 1, allowUndefined: true });
      if (!days.ok) throw new Error(days.message);
      const maxTokens = validatePositiveInt(args?.maxTokens, "maxTokens", {
        min: 0,
        allowUndefined: true,
      });
      if (!maxTokens.ok) throw new Error(maxTokens.message);
      const workspace = validateNonEmptyString(args?.workspace, "workspace", {
        allowUndefined: true,
      });
      if (!workspace.ok) throw new Error(workspace.message);
      const sessionId = validateNonEmptyString(args?.sessionId, "sessionId", { allowUndefined: true, trim: false });
      if (!sessionId.ok) throw new Error(sessionId.message);
      if (args?.logContext !== undefined && typeof args.logContext !== "boolean") {
        throw new Error("logContext must be a boolean");
      }

      // cm_context fans out to cass history — gate it under the admission limiter.
      // history: 0 never reaches cass, so a rules-only call does not queue
      // behind history searches.
      const filters = parseContextFilters(args);
      const computeContext = () =>
        generateContextResult(taskCheck.value, {
          ...filters,
          limit: limit.value ?? top.value,
          history: history.value,
          days: days.value,
          maxTokens: maxTokens.value,
          workspace: workspace.value,
          session: sessionId.value,
          logContext: args?.logContext,
          json: true,
        }, { originalTask: args.task, originalWorkspace: args.workspace });
      const context =
        history.value === 0 || filters.historySource === "diary"
          ? await computeContext()
          : await withCassAdmission("cm_context", computeContext);
      return context.result;
    }
    case "cm_why": {
      assertArgs(args, { bulletId: "string" });
      const history = booleanOption(args, "history", true);
      const verbose = booleanOption(args, "verbose");
      const id = validateNonEmptyString(args.bulletId, "bulletId", { trim: true });
      if (!id.ok) throw new Error(id.message);
      const selected = validateNonEmptyString(args.workspace, "workspace", { allowUndefined: true });
      if (!selected.ok) throw new Error(selected.message);
      const { config, workspace, sources, resolved } = await lookupWhyBullet(id.value, selected.value);
      if ("error" in resolved) {
        throw new Error(resolved.hint ? `${resolved.error}. ${resolved.hint}` : resolved.error);
      }
      const explain = () => buildWhyResult(resolved.bullet, config, verbose, history, workspace, sources);
      return history ? withCassAdmission("cm_why", explain) : explain();
    }
    case "cm_conflicts": {
      const category = validateNonEmptyString(args?.category, "category", { allowUndefined: true });
      if (!category.ok) throw new Error(category.message);
      const workspace = validateNonEmptyString(args?.workspace, "workspace", {
        allowUndefined: true,
      });
      if (!workspace.ok) throw new Error(workspace.message);
      const effectiveWorkspace = resolveWorkspaceFilter(workspace.value);
      const config = await loadConfig({}, { cwd: effectiveWorkspace });
      const sources = await loadMergedPlaybookWithSources(config, { cwd: effectiveWorkspace });
      const bullets = getActiveBullets(sources.playbook).filter(
        (b) => (!category.value || b.category === category.value) &&
          (!workspace.value || bulletAppliesToWorkspace(b, effectiveWorkspace, sources)),
      );
      const pairs = findBulletConflicts(bullets, sources);
      const displayedIds = new Set(pairs.flatMap(pair => [pair.a.id, pair.b.id]));
      const redact = await createRuleRedactor(bullets.filter(bullet => displayedIds.has(bullet.id)), config, {
        workspace: effectiveWorkspace, repoRoot: sources.repoRoot,
      });
      const conflicts = pairs.map(pair => redactConflictForDisplay(pair, redact));
      return { bulletsChecked: bullets.length, count: conflicts.length, conflicts };
    }
    case "cm_diary": {
      const accepted = ["session", "workspace", "agent", "status", "accomplishments", "decisions", "challenges", "preferences", "keyLearnings", "tags", "dryRun"];
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(key => !accepted.includes(key))) {
        throw new Error("cm_diary accepts only session, workspace, agent, status, accomplishments, decisions, challenges, preferences, keyLearnings, tags and dryRun");
      }
      for (const key of ["session", "workspace"] as const) {
        const value = args[key];
        if (value === undefined && key === "workspace") continue;
        if (typeof value !== "string" || !value.trim() || value.length > 4096 || value.includes("\0")) {
          throw new Error(`${key} must be a non-empty local path of at most 4096 characters`);
        }
      }
      const dryRun = booleanOption(args, "dryRun");
      const { session, workspace, dryRun: _dryRun, ...input } = args;
      try {
        return await recordDiary(input, { session, workspace, dryRun });
      } catch (error) {
        if (error instanceof DiaryRecordError) {
          if (error.code === "INVALID_INPUT") throw new Error(error.message);
          throw new ToolExecutionError({ success: false, persistence: error.persistence,
            error: { code: error.code, message: error.message }, message: error.message });
        }
        const message = dryRun
          ? "The diary preview could not be completed. Check the selected workspace and source privacy settings."
          : "The diary recording could not be confirmed. Retry the same handoff, session and workspace to recover its saved identity.";
        throw new ToolExecutionError({ success: false, persistence: dryRun ? "unchanged" : "unknown",
          error: { code: "DIARY_RECORD_UNAVAILABLE", message }, message });
      }
    }
    case "cm_learn": {
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("cm_learn arguments must be an object");
      }
      assertArgs(args, { lessons: "array" });
      const accepted = new Set(["lessons", "workspace", "target", "session", "strict", "dryRun"]);
      if (Object.keys(args).some(key => !accepted.has(key))) {
        throw new Error("cm_learn accepts only lessons, workspace, target, session, strict and dryRun");
      }
      if (args.lessons.length === 0 || args.lessons.length > LEARN_RULES_LIMITS.maxLessons) {
        throw new Error(`lessons must contain 1 to ${LEARN_RULES_LIMITS.maxLessons} rules`);
      }
      const strict = booleanOption(args, "strict");
      const dryRun = booleanOption(args, "dryRun");
      const target = args.target === undefined ? "repo" : args.target;
      if (target !== "repo" && target !== "global") throw new Error("target must be repo or global");
      for (const key of ["workspace", "session"] as const) {
        const value = args[key];
        if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 4096 || value.includes("\0"))) {
          throw new Error(`${key} must be a non-empty local path of at most 4096 characters`);
        }
        if (value !== undefined && (/^[a-z][a-z\d+.-]*:\/\//i.test(value.trim()) || parseRemoteSessionReference(value.trim()))) {
          throw new Error(`${key} must be local; use memory_reflect for mapped remote sessions`);
        }
      }
      try {
        assertInputLimits(args.lessons, { maxBytes: LEARN_RULES_LIMITS.maxBytes, maxArrayLength: LEARN_RULES_LIMITS.maxLessons,
          maxObjectKeys: 32, maxDepth: 5, maxNodes: 5000 }, "lessons");
        assertTextSize(JSON.stringify(args.lessons), LEARN_RULES_LIMITS.maxBytes, "lessons");
      } catch {
        throw new Error(`lessons exceed the supported input bounds; use at most ${LEARN_RULES_LIMITS.maxLessons} lessons and ${LEARN_RULES_LIMITS.maxBytes} UTF-8 bytes`);
      }

      let result: Awaited<ReturnType<typeof learnRules>>;
      try {
        // Preserve complete raw strings for source privacy. Manual lessons
        // never need cass admission or another extraction/model request.
        result = await learnRules(args.lessons, {
          workspace: args.workspace, target, session: args.session, strict, dryRun,
        });
      } catch {
        // Infrastructure errors can contain paths or protected source text.
        // A failed acknowledgement after rename does not prove no write occurred.
        const message = dryRun
          ? "Lesson preview could not be completed. Check the local Git workspace (or choose target global), source privacy settings, and memory configuration."
          : "Lesson storage could not be confirmed. Check the local Git workspace (or choose target global), source privacy settings, and memory configuration. The write may have completed; retry the same lessons with the same workspace and target to recover existing IDs without adding confidence.";
        throw new ToolExecutionError({ success: false, persistence: dryRun ? "unchanged" : "unknown",
          error: { code: "LEARN_UNAVAILABLE", message }, message });
      }
      if (!result.success) {
        throw new ToolExecutionError({ ...result, message: dryRun
          ? "Some lesson previews were rejected. Inspect failed entries; added and existing contain the successful previews."
          : "Some lessons were rejected. Stored and existing instructions remain listed with their IDs; correct the failed entries." });
      }
      return result;
    }
    case "cm_retire":
    case "cm_forget": {
      const retirement = name === "cm_retire";
      const accepted = retirement
        ? ["bulletId", "reason", "workspace", "dryRun"]
        : ["bulletId", "reason", "workspace", "invert", "dryRun"];
      if (!args || typeof args !== "object" || Array.isArray(args) ||
          Object.keys(args).some(key => !accepted.includes(key))) {
        throw new Error(`${name} accepts only ${accepted.join(", ")}`);
      }
      for (const [key, limit, required] of [
        ["bulletId", FORGET_RULE_LIMITS.maxIdChars, true],
        ["reason", FORGET_RULE_LIMITS.maxReasonChars, true],
        ["workspace", FORGET_RULE_LIMITS.maxWorkspaceChars, false],
      ] as const) {
        const value = args[key];
        if (value === undefined && !required) continue;
        if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) {
          throw new Error(`${key} must be a non-empty string of at most ${limit} characters`);
        }
      }
      if (args.workspace !== undefined && (/^[a-z][a-z\d+.-]*:\/\//i.test(args.workspace.trim()) ||
          parseRemoteSessionReference(args.workspace.trim()))) {
        throw new Error("workspace must be an existing local directory");
      }
      const invert = booleanOption(args, "invert");
      const dryRun = booleanOption(args, "dryRun");
      try {
        const result = retirement
          ? await retireRule(args.bulletId, { reason: args.reason, workspace: args.workspace, dryRun })
          : await forgetRule(args.bulletId, { reason: args.reason, workspace: args.workspace, invert, dryRun });
        return { success: true, ...result };
      } catch (error) {
        if (error instanceof ForgetRuleError || error instanceof RetireRuleError) {
          throw new ToolExecutionError({ success: false, persistence: error.persistence,
            error: { code: error.code, message: error.message }, message: error.message });
        }
        const message = dryRun
          ? "The correction preview could not be completed. Check the selected workspace and source privacy settings."
          : retirement
            ? "The retirement could not be confirmed. Retry the same rule, reason and workspace to recover its saved state."
            : "The memory correction could not be confirmed. Retry the same rule, reason, workspace and inversion choice to recover the recorded decision.";
        throw new ToolExecutionError({ success: false, persistence: dryRun ? "unchanged" : "unknown",
          error: { code: retirement ? "RETIRE_UNAVAILABLE" : "FORGET_UNAVAILABLE", message }, message });
      }
    }
    case "cm_revise": {
      if (!args || typeof args !== "object" || Array.isArray(args) ||
          Object.keys(args).some(key => !["bulletId", "expectedContent", "content", "reason", "workspace", "dryRun"].includes(key))) {
        throw new Error("cm_revise accepts only bulletId, expectedContent, content, reason, workspace and dryRun");
      }
      for (const [key, limit, required] of [
        ["bulletId", REVISE_RULE_LIMITS.maxIdChars, true],
        ["expectedContent", REVISE_RULE_LIMITS.maxContentChars, true],
        ["content", REVISE_RULE_LIMITS.maxContentChars, true],
        ["reason", REVISE_RULE_LIMITS.maxReasonChars, true],
        ["workspace", REVISE_RULE_LIMITS.maxWorkspaceChars, false],
      ] as const) {
        const value = args[key];
        if (value === undefined && !required) continue;
        if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) {
          throw new Error(`${key} must be a non-empty string of at most ${limit} characters`);
        }
      }
      if (args.workspace !== undefined && (/^[a-z][a-z\d+.-]*:\/\//i.test(args.workspace.trim()) ||
          parseRemoteSessionReference(args.workspace.trim()))) {
        throw new Error("workspace must be an existing local directory");
      }
      const dryRun = booleanOption(args, "dryRun");
      try {
        const result = await reviseRule(args.bulletId, {
          expectedContent: args.expectedContent, content: args.content, reason: args.reason,
          workspace: args.workspace, dryRun,
        });
        return { success: true, ...result };
      } catch (error) {
        if (error instanceof ForgetRuleError) {
          throw new ToolExecutionError({ success: false, persistence: error.persistence,
            error: { code: error.code, message: error.message }, message: error.message });
        }
        const message = dryRun
          ? "The revision preview could not be completed. Check the selected workspace and source privacy settings."
          : "The revision could not be confirmed. Retry the same rule, expected content, replacement, reason and workspace.";
        throw new ToolExecutionError({ success: false, persistence: dryRun ? "unchanged" : "unknown",
          error: { code: "REVISE_UNAVAILABLE", message }, message });
      }
    }
    case "cm_feedback": {
      assertArgs(args, { bulletId: "string" });
      const helpful = booleanOption(args, "helpful");
      const harmful = booleanOption(args, "harmful");
      if (helpful === harmful) {
        throw new Error("cm_feedback requires exactly one of helpful or harmful to be set");
      }
      const reason = validateNonEmptyString(args?.reason, "reason", {
        allowUndefined: true,
        trim: false,
      });
      if (!reason.ok) throw new Error(reason.message);
      const session = validateNonEmptyString(args?.session, "session", { allowUndefined: true });
      if (!session.ok) throw new Error(session.message);
      const workspace = validateNonEmptyString(args?.workspace, "workspace", { allowUndefined: true });
      if (!workspace.ok) throw new Error(workspace.message);
      const result = await recordFeedback(args.bulletId, {
        requestId: args.requestId,
        helpful,
        harmful,
        reason: reason.value,
        session: session.value,
        workspace: workspace.value,
      });
      return { success: true, ...result };
    }
    case "cm_feedback_retract": {
      assertArgs(args, { bulletId: "string" });
      const accepted = new Set(["bulletId", "requestId", "outcomeId", "workspace", "dryRun"]);
      if (Object.keys(args).some(key => !accepted.has(key))) {
        throw new Error("cm_feedback_retract accepts only bulletId, requestId or outcomeId, workspace, and dryRun");
      }
      const result = await retractFeedbackSubmission(args.bulletId, {
        requestId: args.requestId, outcomeId: args.outcomeId,
        workspace: args.workspace, dryRun: args.dryRun,
      });
      return { success: true, ...result };
    }
    case "cm_outcome": {
      assertArgs(args, { outcome: "string", sessionId: "string" });
      if (!["success", "failure", "mixed", "partial"].includes(args.outcome)) {
        throw new Error("outcome must be success | failure | mixed | partial");
      }
      if (args.apply !== undefined && typeof args.apply !== "boolean") {
        throw new Error("apply must be a boolean");
      }
      if (args.rulesUsed !== undefined &&
        (!Array.isArray(args.rulesUsed) || args.rulesUsed.some((id: unknown) => typeof id !== "string"))) {
        throw new Error("rulesUsed must be an array of strings");
      }
      const rulesUsed = Array.isArray(args?.rulesUsed)
        ? args.rulesUsed
            .filter((r: unknown): r is string => typeof r === "string" && r.trim().length > 0)
            .map((r: string) => r.trim())
        : undefined;
      const durationSec = validatePositiveInt(args?.durationSec, "durationSec", {
        min: 0,
        allowUndefined: true,
      });
      if (!durationSec.ok) throw new Error(durationSec.message);
      const workspaceCheck = validateNonEmptyString(args?.workspace, "workspace", { allowUndefined: true });
      if (!workspaceCheck.ok) throw new Error(workspaceCheck.message);
      const workspace = resolveWorkspaceFilter(workspaceCheck.value);
      const config = await loadConfig({}, { cwd: workspace });
      const record = await recordOutcome(
        {
          sessionId: args?.sessionId,
          outcome: args.outcome,
          rulesUsed,
          notes: typeof args?.notes === "string" ? args.notes : undefined,
          task: typeof args?.task === "string" ? args.task : undefined,
          durationSec: durationSec.value,
          workspace,
        },
        config,
        args.requestId,
      );
      const recovery = {
        tool: "cm_outcome_apply",
        arguments: { workspace, outcomeId: record.id, playbook: record.globalPlaybookPath },
      };
      if (args.apply === false) {
        return { ...record, success: true, recorded: true, feedback: { status: "deferred" }, recovery };
      }
      try {
        const scored = scoreImplicitFeedback(record);
        const feedback = await applyOutcomeFeedback(record, config, workspace);
        return {
          ...record,
          success: true,
          recorded: true,
          feedback: {
            status: feedback.missing.length ? "partial"
              : !scored || !record.rulesUsed?.length ? "not_applicable" : "applied",
            ...feedback,
            ...(scored ? { type: scored.type, weight: scored.decayedValue } : {}),
          },
        };
      } catch (err) {
        // Persistence precedes learning: a write barrier or interrupted save
        // must leave the original event available for idempotent replay. Do
        // not suggest a fresh cm_outcome call, which would create a new event.
        const message = err instanceof Error ? err.message : String(err);
        throw new ToolExecutionError({
          ...record,
          success: false,
          recorded: true,
          feedback: { status: "pending" },
          error: { code: ErrorCode.FILE_WRITE_FAILED, message },
          message: "Outcome recorded, but feedback application did not complete. Replay this stored event with cm_outcome_apply; do not record it again.",
          recovery,
        });
      }
    }
    case "cm_outcome_apply": {
      const workspaceCheck = validateNonEmptyString(args?.workspace, "workspace", { allowUndefined: true });
      if (!workspaceCheck.ok) throw new Error(workspaceCheck.message);
      const sessionCheck = validateNonEmptyString(args?.sessionId, "sessionId", { allowUndefined: true });
      if (!sessionCheck.ok) throw new Error(sessionCheck.message);
      const outcomeCheck = validateNonEmptyString(args?.outcomeId, "outcomeId", { allowUndefined: true });
      if (!outcomeCheck.ok) throw new Error(outcomeCheck.message);
      const playbookCheck = validateNonEmptyString(args?.playbook, "playbook", { allowUndefined: true });
      if (!playbookCheck.ok) throw new Error(playbookCheck.message);
      const limitCheck = validatePositiveInt(args?.limit, "limit", { min: 1, max: 1000, allowUndefined: true });
      if (!limitCheck.ok) throw new Error(limitCheck.message);
      const workspace = resolveWorkspaceFilter(workspaceCheck.value);
      // Explicit caller selection grants authority; an outcome log cannot
      // select the global file merely by storing a path in its own records.
      const config = await loadConfig(
        playbookCheck.value === undefined ? {} : { playbookPath: playbookCheck.value },
        { cwd: workspace },
      );
      let result: Awaited<ReturnType<typeof replayOutcomeLog>>;
      try {
        result = await replayOutcomeLog(config, {
          workspace, sessionId: sessionCheck.value, outcomeId: outcomeCheck.value, limit: limitCheck.value,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new ToolExecutionError({
          success: false,
          error: { code: ErrorCode.FILE_WRITE_FAILED, message },
          message: "Outcome replay did not complete. Stored events remain available; retry this replay after resolving the error. Already applied feedback will not be counted twice.",
          workspace,
        });
      }
      const selectedMissing = outcomeCheck.value !== undefined && result.totalOutcomes === 0;
      const failed = selectedMissing || result.outcomesSkipped > 0
        && (result.outcomesSelected === 0 || playbookCheck.value === undefined);
      const warnings = result.skippedOwners.map(group =>
        `Skipped ${group.outcomes} outcome(s) recorded for global playbook ${group.playbookPath}`);
      const payload = {
        ...result,
        success: !failed,
        workspace,
        ...(sessionCheck.value ? { sessionId: sessionCheck.value } : {}),
        ...(outcomeCheck.value ? { outcomeId: outcomeCheck.value } : {}),
        warnings,
        ...(failed ? {
          error: {
            code: ErrorCode.VALIDATION_FAILED,
            message: selectedMissing
              ? "The requested outcome was not found in this workspace's log."
              : "Outcome replay left records for other global playbooks unapplied. Review skippedOwners and explicitly select a known original playbook to recover them.",
          },
        } : {}),
      };
      if (failed) throw new ToolExecutionError({ ...payload, message: payload.error!.message });
      return payload;
    }
    case "memory_search": {
      assertArgs(args, { query: "string" });
      const queryCheck = validateNonEmptyString(args?.query, "query", { trim: true });
      if (!queryCheck.ok) throw new Error(queryCheck.message);
      const scopeCheck = validateOneOf(args.scope, "scope", ["playbook", "cass", "both", "diary"] as const, {
        allowUndefined: true,
        caseInsensitive: true,
      });
      if (!scopeCheck.ok) throw new Error(scopeCheck.message);
      const scope = scopeCheck.value ?? "both";
      if (args.cursor !== undefined && scope !== "diary") {
        throw new Error("cursor is supported only for scope diary");
      }

      const limitCheck = validatePositiveInt(args?.limit, "limit", {
        min: 1,
        max: 100,
        allowUndefined: true,
      });
      if (!limitCheck.ok) throw new Error(limitCheck.message);
      const limit = limitCheck.value ?? 10;

      const daysCheck = validatePositiveInt(args?.days, "days", { min: 1, allowUndefined: true });
      if (!daysCheck.ok) throw new Error(daysCheck.message);
      const days = daysCheck.value;

      const agentCheck = validateNonEmptyString(args?.agent, "agent", { allowUndefined: true });
      if (!agentCheck.ok) throw new Error(agentCheck.message);
      const agent = agentCheck.value;

      const workspaceCheck = validateNonEmptyString(args?.workspace, "workspace", {
        allowUndefined: true,
      });
      if (!workspaceCheck.ok) throw new Error(workspaceCheck.message);
      const workspace = workspaceCheck.value;
      const effectiveWorkspace = resolveWorkspaceFilter(workspace);
      const namedScopes = parseNamedScopeFilters(args);
      const config = await loadConfig({}, { cwd: effectiveWorkspace });
      if (scope === "diary") {
        if (!effectiveWorkspace) throw new Error("Diary search requires a local workspace");
        const { hits, partial, nextCursor } = await searchDiaries(queryCheck.value, config, {
          workspace: effectiveWorkspace, limit, days, agent, cursor: args.cursor,
        });
        return { diary: hits, partial, ...(nextCursor ? { nextCursor } : {}) };
      }

      const result: { playbook?: any[]; cass?: any[]; degraded?: ContextResult["degraded"]; warnings?: string[] } & Partial<ScoreBulletsMeta> = {};
      let policy: Config["sanitization"] | undefined;
      const policyWorkspaces = new Map<string, string>([[process.cwd(), process.cwd()]]);
      if (effectiveWorkspace) policyWorkspaces.set(effectiveWorkspace, effectiveWorkspace);

      if (scope === "playbook" || scope === "both") {
        const t0 = performance.now();
        const applies = (bullet: PlaybookBullet, sources: MergedPlaybookWithSources) =>
          bulletAppliesToWorkspace(bullet, effectiveWorkspace, sources) && bulletAppliesToNamedScopes(bullet, namedScopes);
        const embeddingSignal = createEmbeddingDeadline(config);
        const sources = await loadMergedPlaybookWithSources(config, {
          cwd: effectiveWorkspace, semanticBlocks: { applies, signal: embeddingSignal },
        });
        const bullets = getActiveBullets(sources.playbook).filter(bullet => applies(bullet, sources));
        const { policy: selectedPolicy, ...found } = await searchPlaybookRules(bullets, queryCheck.value, limit, config, {
          workspace: effectiveWorkspace, repoRoot: sources.repoRoot, originalQuery: args.query, policyWorkspaces,
          signal: embeddingSignal,
        });
        Object.assign(result, found);
        if (sources.blockWarnings.length > 0) result.warnings = sources.blockWarnings;
        policy = selectedPolicy;
        maybeProfile("memory_search playbook scan", t0);
      }

      if (scope === "cass" || scope === "both") {
        const t0 = performance.now();
        policy ??= await resolveRuleSanitization([], config, { workspace: effectiveWorkspace, policyWorkspaces });
        const historyConfig = { ...config, sanitization: policy };
        const hitPolicies = new Map<CassSearchHit, { addresses: Map<string, string>; redact: (value: string) => string }>();
        // Only the cass-backed branch contends on `cassPath`; a playbook-only
        // search stays unbounded and fast.
        const history = await withCassAdmission("memory_search", () =>
          safeCassSearchWithDegraded(
            queryCheck.value,
            { limit, days, agent, workspace, localWorkspace: workspace ? effectiveWorkspace : undefined,
              onHitPolicy: (hit, addresses, redact) => hitPolicies.set(hit, { addresses, redact }),
              originalSearchValues: [args.query, args.agent, args.workspace]
              .filter((value): value is string => typeof value === "string") },
            config.cassPath,
            historyConfig,
          ),
        );
        maybeProfile("memory_search cass search", t0);
        if (history.degraded || history.remoteDegraded) {
          result.degraded = { cass: history.degraded, remoteCass: history.remoteDegraded };
        }
        result.cass = history.hits.slice(0, limit).map((h) => ({
          path: h.source_path,
          lineNumber: h.line_number,
          ...(h.source_id != null ? { sourceId: h.source_id } : {}),
          ...(h.conversation_id != null ? { conversationId: h.conversation_id } : {}),
          ...(h.workspace != null ? { workspace: h.workspace } : {}),
          agent: h.agent,
          origin: h.origin,
          score: h.score,
          snippet: h.snippet,
          timestamp: h.timestamp,
          historyPolicyWorkspaces: captureHistoryPolicyWorkspaces(
            [...policyWorkspaces, ...(hitPolicies.get(h)?.addresses ?? [])],
            hitPolicies.get(h)?.redact ?? (value => sanitize(value, policy)),
          ),
        }));
      }

      return result;
    }
    case "memory_read": {
      const diaryHit = args?.hit && typeof args.hit === "object" && !Array.isArray(args.hit)
        && (args.hit.kind === "diary" || args.hit.diaryId !== undefined);
      if (args?.diaryId !== undefined || diaryHit) {
        if (Object.keys(args).some(field => !["diaryId", "hit", "workspace", "maxChars", "policyWorkspaces"].includes(field))) {
          throw new Error("Diary reads accept diaryId or hit, workspace, maxChars and hit policyWorkspaces only.");
        }
        const archiveFields = ["path", "lineNumber", "sourceId", "conversationId", "origin", "sourceWorkspace",
          "source_path", "line_number", "source_id", "conversation_id", "historyPolicyWorkspaces",
          "contextLines"];
        if (args?.hit !== undefined && args?.diaryId !== undefined ||
            archiveFields.some(field => args[field] !== undefined || diaryHit && args.hit[field] !== undefined)) {
          throw new Error("Select one diaryId or diary hit, without archive coordinates or archive read options.");
        }
        if (diaryHit && args.hit.kind !== undefined && args.hit.kind !== "diary") {
          throw new Error("Expected a saved diary hit.");
        }
        if (diaryHit && !Object.hasOwn(args.hit, "diaryPolicyWorkspaces")) {
          throw new Error("The diary hit is missing its source policies. Repeat the search and pass the complete diary hit.");
        }
        if (!diaryHit && args.policyWorkspaces !== undefined) {
          throw new Error("policyWorkspaces resolves protected policy addresses in a saved hit; use it with a complete diary hit.");
        }
        const diaryId = diaryHit ? args.hit.diaryId : args.diaryId;
        const idCheck = validateNonEmptyString(diaryId, "diaryId", { trim: false });
        if (!idCheck.ok) throw new Error(idCheck.message);
        const timestampCheck = diaryHit
          ? validateNonEmptyString(args.hit.timestamp, "timestamp", { trim: false })
          : validateNonEmptyString(undefined, "timestamp", { allowUndefined: true, trim: false });
        if (!timestampCheck.ok) throw new Error(timestampCheck.message);
        const storageCheck = diaryHit
          ? validateNonEmptyString(args.hit.storageKey, "storageKey", { trim: false })
          : validateNonEmptyString(undefined, "storageKey", { allowUndefined: true, trim: false });
        if (!storageCheck.ok) throw new Error(storageCheck.message);
        const workspaceCheck = validateNonEmptyString(args.workspace, "workspace", { allowUndefined: true, trim: false });
        if (!workspaceCheck.ok) throw new Error(workspaceCheck.message);
        const workspace = workspaceCheck.value ?? process.cwd();
        const config = await loadConfig({}, { cwd: workspace });
        // Offline summaries never contend with archive reads or launch a model.
        const result = await readDiaryEntry(idCheck.value!, config, {
          workspace, maxChars: args.maxChars, timestamp: timestampCheck.value, storageKey: storageCheck.value,
          ...(diaryHit ? { policyBindings: args.hit.diaryPolicyWorkspaces, policyWorkspaces: args.policyWorkspaces } : {}),
        });
        if (!result.success) throw new ToolExecutionError({ ...result });
        return result;
      }
      let selected = args;
      let contextPolicyWorkspaces: string[] | undefined;
      if (args?.hit !== undefined) {
        selected = args.hit;
        let reason = "INVALID_INPUT";
        try {
          if (!selected || typeof selected !== "object" || Array.isArray(selected) ||
              ["path", "lineNumber", "sourceId", "conversationId", "origin", "sourceWorkspace"]
                .some(field => args[field] !== undefined)) {
            throw new Error("Pass a complete history hit with its original archive identity and separate read limits.");
          }
          selected = parseHistoryHit(selected);
          if (!selected) throw new Error("Expected a complete history hit with consistent archive coordinates.");
          reason = "SOURCE_POLICY_UNAVAILABLE";
          contextPolicyWorkspaces = resolveHistoryPolicyWorkspaces(selected.historyPolicyWorkspaces, {
            workspace: args.workspace, policyWorkspaces: args.policyWorkspaces,
          });
        } catch (error) {
          throw new ToolExecutionError({ success: false, degraded: {
            reason, retryable: false,
            message: error instanceof Error ? error.message : "Invalid history hit.",
            suggestedFix: ["Repeat cm_context, cm_why or memory_search and pass the complete history hit as hit.",
              "Supply protected local policy directories through policyWorkspaces."],
          } });
        }
      }
      const result = await withCassAdmission("memory_read", () => readHistoryEvidence({
        sessionPath: selected?.path,
        lineNumber: selected?.lineNumber,
        contextLines: args?.contextLines,
        sourceId: selected?.sourceId,
        conversationId: selected?.conversationId,
        origin: selected?.origin,
        workspace: args?.workspace,
        sourceWorkspace: args?.hit === undefined ? args?.sourceWorkspace : selected?.workspace,
        contextPolicyWorkspaces,
        maxChars: args?.maxChars,
      }));
      if (!result.success) throw new ToolExecutionError({ ...result });
      return result;
    }
    case "memory_reflect": {
      const t0 = performance.now();

      const daysCheck = validatePositiveInt(args?.days, "days", { min: 1, allowUndefined: true });
      if (!daysCheck.ok) throw new Error(daysCheck.message);
      const maxSessionsCheck = validatePositiveInt(args?.maxSessions, "maxSessions", {
        min: 1,
        max: 200,
        allowUndefined: true,
      });
      if (!maxSessionsCheck.ok) throw new Error(maxSessionsCheck.message);
      const days = daysCheck.value ?? 7;
      const maxSessions = maxSessionsCheck.value ?? 20;
      const dryRun = booleanOption(args, "dryRun");
      const workspaceCheck = validateNonEmptyString(args?.workspace, "workspace", {
        allowUndefined: true,
      });
      if (!workspaceCheck.ok) throw new Error(workspaceCheck.message);
      const sessionCheck = validateNonEmptyString(args?.session, "session", {
        allowUndefined: true,
      });
      if (!sessionCheck.ok) throw new Error(sessionCheck.message);
      const destinationCheck = validateNonEmptyString(args?.destinationWorkspace, "destinationWorkspace", {
        allowUndefined: true,
      });
      if (!destinationCheck.ok) throw new Error(destinationCheck.message);
      const agentCheck = validateNonEmptyString(args?.agent, "agent", { allowUndefined: true });
      if (!agentCheck.ok) throw new Error(agentCheck.message);
      const workspace = workspaceCheck.value;
      const session = sessionCheck.value;
      const destinationWorkspace = destinationCheck.value;
      const remote = session ? parseRemoteSessionReference(session) : undefined;
      if (workspace && parseRemoteSessionReference(workspace)) {
        throw new Error("workspace must be a local directory, not a remote source reference");
      }
      if (destinationWorkspace && parseRemoteSessionReference(destinationWorkspace)) {
        throw new Error("destinationWorkspace must be a local directory");
      }
      if (destinationWorkspace && !remote) {
        throw new Error("destinationWorkspace requires session with a remote reference");
      }
      if (remote && !destinationWorkspace) {
        throw new Error("Remote reflection requires destinationWorkspace to select the local owner of learned rules");
      }
      if (remote && workspace) {
        throw new Error("Use destinationWorkspace for a remote session; workspace filters automatic discovery");
      }
      let outcome: import("../orchestrator.js").ReflectionOutcome;
      try {
        const config = await loadConfig({}, { cwd: workspace });
        // Delegate to orchestrator (reads cass sessions) under the admission limiter.
        outcome = await withCassAdmission("memory_reflect", () =>
          import("../orchestrator.js").then((m) =>
            m.orchestrateReflection(config, {
              days,
              maxSessions,
              dryRun,
              workspace,
              destinationWorkspace,
              ...(agentCheck.value ? { agent: agentCheck.value } : {}),
              session,
            }),
          ),
        );
      } catch (err) {
        // Admission failures retain the distinct retryable protocol response.
        // Once execution starts, errors belong in an MCP tool result. Do not
        // invent zero partial counts when orchestration could not return them.
        if (err instanceof AdmissionBusyError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new ToolExecutionError({
          success: false,
          error: { code: ErrorCode.REFLECTION_FAILED, message },
          errors: [message],
          dryRun,
          message: `Reflection failed: ${message}`,
        });
      }

      const failed = outcome.errors.length > 0;
      const { dryRunDeltas, globalResult, repoResult, projectResults, ...details } = outcome;
      const summary = {
        ...details,
        ...(globalResult ? { globalResult: summarizeCuration(globalResult) } : {}),
        ...(repoResult ? { repoResult: summarizeCuration(repoResult) } : {}),
        ...(projectResults ? {
          projectResults: projectResults.map(({ playbookPath, result }) => ({
            playbookPath, result: summarizeCuration(result),
          })),
        } : {}),
        success: !failed,
        ...(failed ? {
          error: { code: ErrorCode.REFLECTION_FAILED, message: "Reflection completed with errors." },
        } : {}),
      };
      const finish = (payload: Record<string, unknown>) => {
        maybeProfile("memory_reflect", t0);
        if (failed) throw new ToolExecutionError(payload);
        return payload;
      };
      const withDeferredNotice = (message: string) => {
        const deferred = outcome.deferredSessions;
        if (!deferred?.length) return message;
        const nextStep = deferred.some(session => session.blocked)
          ? "Enable LLM reflection and run again to extract the remaining lessons."
          : "Run again to continue extracting the deferred lessons.";
        const prefix = message && !message.endsWith(".") ? `${message}.` : message;
        return [prefix, `${deferred.length} session(s) still need LLM extraction.`, nextStep]
          .filter(Boolean).join(" ");
      };

      if (dryRun) {
        const deltas = dryRunDeltas || [];
        return finish({
          ...summary,
          deltasApplied: 0,
          dryRun: true,
          proposedDeltas: deltas.map((d) => {
            const base = { type: d.type };
            if (d.type === "add") {
              return {
                ...base,
                content: d.bullet.content,
                category: d.bullet.category,
                reason: d.reason,
              };
            }
            if (d.type === "replace") {
              return { ...base, bulletId: d.bulletId, newContent: d.newContent, reason: d.reason };
            }
            if (d.type === "merge") {
              return {
                ...base,
                bulletIds: d.bulletIds,
                mergedContent: d.mergedContent,
                reason: d.reason,
              };
            }
            if (d.type === "deprecate") {
              return { ...base, bulletId: d.bulletId, reason: d.reason };
            }
            // helpful/harmful
            if ("bulletId" in d) {
              return {
                ...base,
                bulletId: d.bulletId,
                ...("reason" in d ? { reason: d.reason } : {}),
              };
            }
            return base;
          }),
          message: withDeferredNotice(`${failed ? "Reflection completed with errors. " : ""}Would apply ${outcome.deltasGenerated} changes from ${outcome.sessionsProcessed} sessions`),
        });
      }

      if (outcome.recoveredCommits?.length) {
        // Recovery completes a previously prepared write set. Its original
        // curation counts were not recomputed; do not fabricate zero applied
        // changes for an invocation that may have finished pending writes.
        return finish({
          ...summary,
          message: withDeferredNotice(`${failed ? "Reflection completed with errors. " : ""}Recovered ${outcome.recoveredCommits.length} interrupted reflection commit(s). No new sessions were reflected; run again to process new work.`),
        });
      }

      const applied = (outcome.globalResult?.applied || 0) + (outcome.repoResult?.applied || 0);
      const skipped = (outcome.globalResult?.skipped || 0) + (outcome.repoResult?.skipped || 0);
      const inversions =
        (outcome.globalResult?.inversions?.length || 0) +
        (outcome.repoResult?.inversions?.length || 0);

      return finish({
        ...summary,
        deltasApplied: applied,
        skipped,
        inversions,
        message: withDeferredNotice(
          failed
            ? `Reflection completed with errors. Applied ${applied} changes from ${outcome.sessionsProcessed} sessions`
            : outcome.deltasGenerated > 0
            ? `Applied ${applied} changes from ${outcome.sessionsProcessed} sessions`
            : outcome.autoOutcome
            ? `Recorded ${outcome.autoOutcome.outcomesRecorded} outcome(s) and applied ${outcome.autoOutcome.feedbackApplied} feedback update(s).`
            : outcome.deferredSessions?.length ? "" : "No new insights found",
        ),
      });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function buildError(
  id: string | number | null,
  message: string,
  code = -32000,
  data?: any,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

/** Redact values, not serialized JSON: custom patterns must not corrupt its structure. */
function sanitizeResourceStrings(value: unknown, policy: SanitizationConfig): unknown {
  if (typeof value === "string") return sanitize(value, policy);
  if (Array.isArray(value)) return value.map(item => sanitizeResourceStrings(item, policy));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeResourceStrings(item, policy)]));
  }
  return value;
}

async function readDiaryResource(config: Config): Promise<unknown[]> {
  const diaries = (await loadAllDiaries(config.diaryDir)).slice(0, 50);
  if (!diaries.length) return [];
  const { policyFor } = createDiaryPolicyResolver(config);
  const exported: unknown[] = [];
  for (const diary of diaries) {
    const { sourcePolicyWorkspaces: _policies, recording: _recording, ...display } = diary;
    exported.push(sanitizeResourceStrings(display, await policyFor(diary)));
  }
  return exported;
}

async function handleResourceRead(uri: string): Promise<{ uri: string; mimeType: string; data: unknown }> {
  const config = await loadConfig();
  switch (uri) {
    case "cm://playbook": {
      const workspace = resolveWorkspaceFilter();
      const sources = await loadMergedPlaybookWithSources(config, { cwd: workspace,
        semanticBlocks: { applies: (bullet, loaded) => bulletAppliesToWorkspace(bullet, workspace, loaded) } });
      // Resource hydration is another retrieval path: blocked and retired
      // instructions must stay excluded, and portable repo rules must use the
      // same ownership checks as context and memory_search. Keep the stored
      // playbooks intact so history, feedback and explicit recovery still work.
      const playbook = {
        ...sources.playbook,
        bullets: getActiveBullets(sources.playbook).filter((bullet) =>
          bulletAppliesToWorkspace(bullet, workspace, sources),
        ),
      };
      const redact = await createRuleRedactor(playbook.bullets, config, {
        workspace, repoRoot: sources.repoRoot,
      });
      return { uri, mimeType: "application/json", data: {
        ...redactPlaybookForDisplay(playbook, redact),
        ...(sources.blockWarnings.length > 0 ? { warnings: sources.blockWarnings.map(redact) } : {}),
      } };
    }
    case "cm://diary": {
      return { uri, mimeType: "application/json", data: await readDiaryResource(config) };
    }
    case "cm://outcomes": {
      const outcomes = await loadOutcomes(config, 50);
      return { uri, mimeType: "application/json", data: outcomes };
    }
    case "cm://stats":
    case "memory://stats": {
      const sources = await loadMergedPlaybookWithSources(config);
      const redact = await createRuleRedactor(getActiveBullets(sources.playbook), config, {
        repoRoot: sources.repoRoot,
      });
      const stats = computePlaybookStats(sources.playbook, config, redact, sources);
      return { uri, mimeType: "application/json", data: stats };
    }
    case "cm://serve":
    case "memory://serve": {
      const controller = await getAdmissionController();
      const data: AdmissionMetrics = controller
        ? controller.metrics()
        : {
            enabled: false,
            inFlight: 0,
            queued: 0,
            limit: 0,
            maxQueue: 0,
            queueTimeoutMs: 0,
            totalAdmitted: 0,
            totalRejectedQueueFull: 0,
            totalRejectedTimeout: 0,
            maxObservedInFlight: 0,
            maxObservedQueued: 0,
            maxObservedWaitMs: 0,
          };
      return { uri, mimeType: "application/json", data };
    }
    default:
      throw new Error(`Unknown resource: ${uri}`);
  }
}

/**
 * Wrap a tool-call payload in the MCP-required `content` array form.
 * MCP clients (e.g. Claude Code) expect `tools/call` results shaped as
 * `{ content: [{ type: "text", text: "..." }], isError?: boolean }`.
 * Returning the bare result object renders as "Tool ran without output".
 */
function wrapToolResult(
  payload: unknown,
  isError = false,
): { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean } {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  const wrapped: { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean } = {
    content: [{ type: "text", text }],
  };
  // MCP 2025-06-18 exposes machine-readable results directly while retaining
  // the serialized text for clients that only consume content blocks.
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    wrapped.structuredContent = payload as Record<string, unknown>;
  }
  if (isError) wrapped.isError = true;
  return wrapped;
}

/**
 * JSON-RPC notifications carry no `id` and expect no response. MCP uses
 * `notifications/initialized` after the handshake; we acknowledge it without a
 * body. `routeRequest` still returns a (suppressed) result for these so its
 * return type stays non-null for the many request-oriented call sites/tests.
 */
function isNotification(body: JsonRpcRequest): boolean {
  return body.method === "notifications/initialized" || body.method === "initialized";
}

function routeRequest(body: JsonRpcRequest): Promise<JsonRpcResponse> {
  return withFreshWorkspaceCache(() => dispatchRequest(body));
}

async function dispatchRequest(body: JsonRpcRequest): Promise<JsonRpcResponse> {
  // MCP lifecycle: every client MUST complete an `initialize` handshake
  // before any other request. Echo the client's protocolVersion when it is a
  // string (spec version negotiation), advertise the tools/resources we serve.
  if (body.method === "initialize") {
    const requested = body.params?.protocolVersion;
    const protocolVersion =
      typeof requested === "string" && requested.trim() !== "" ? requested : MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id: body.id ?? null,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  // The `initialized` notification has no `id` and expects no response; the
  // HTTP layer suppresses the body via isNotification(). We still return a
  // well-formed result so callers that don't pre-check get a valid object.
  if (isNotification(body)) {
    return { jsonrpc: "2.0", id: body.id ?? null, result: {} };
  }

  // Liveness check used by clients during/after the handshake.
  if (body.method === "ping") {
    return { jsonrpc: "2.0", id: body.id ?? null, result: {} };
  }

  if (body.method === "tools/list") {
    return { jsonrpc: "2.0", id: body.id ?? null, result: { tools: TOOL_DEFS } };
  }

  if (body.method === "tools/call") {
    const name = body.params?.name;
    const args = body.params?.arguments ?? {};
    if (!name) {
      return buildError(body.id ?? null, "Missing tool name", -32602);
    }

    try {
      const result = await handleToolCall(name, args);
      // MCP requires tools/call results in the `content` array form. Returning
      // the raw object renders as "Tool ran without output" in strict clients.
      return {
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: wrapToolResult(result),
      };
    } catch (err: any) {
      if (err instanceof ToolExecutionError) {
        return { jsonrpc: "2.0", id: body.id ?? null, result: wrapToolResult(err.payload, true) };
      }
      // Load-shedding: a bounded CASS-backed call that couldn't be admitted is a
      // retryable "server busy" condition, not a hard failure. Surface it with a
      // distinct code + retryable data so clients back off and retry.
      if (err instanceof AdmissionBusyError) {
        return buildError(body.id ?? null, err.message, MCP_BUSY_ERROR_CODE, {
          retryable: true,
          reason: err.reason,
          ...err.snapshot,
        });
      }
      // Invalid tool calls and unclassified server failures remain protocol
      // errors; completed reflection failures retain their results above.
      return buildError(body.id ?? null, err?.message || "Tool call failed");
    }
  }

  if (body.method === "resources/list") {
    return { jsonrpc: "2.0", id: body.id ?? null, result: { resources: RESOURCE_DEFS } };
  }

  if (body.method === "resources/templates/list") {
    return { jsonrpc: "2.0", id: body.id ?? null, result: { resourceTemplates: [] } };
  }

  if (body.method === "resources/read") {
    const uri = body.params?.uri;
    if (typeof uri !== "string" || !uri.trim()) {
      return buildError(body.id ?? null, "Missing resource uri (expected a nonempty string)", -32602);
    }
    if (!RESOURCE_DEFS.some((resource) => resource.uri === uri)) {
      return buildError(body.id ?? null, "Unknown resource", -32002, { uri });
    }
    try {
      const resource = await handleResourceRead(uri);
      // Raw HTTP clients also consume the original top-level data field.
      const contents = [{ uri, mimeType: resource.mimeType, text: JSON.stringify(resource.data) }];
      return { jsonrpc: "2.0", id: body.id ?? null, result: { ...resource, contents } };
    } catch (err: any) {
      return buildError(body.id ?? null, err?.message || "Resource read failed", -32603);
    }
  }

  return buildError(body.id ?? null, `Unsupported method: ${body.method}`, -32601);
}

// Internal exports for unit tests (kept small to avoid expanding public API surface).
export const __test = {
  buildError,
  routeRequest,
  isLoopbackHost,
  headerValue,
  extractBearerToken,
  isNotification,
  wrapToolResult,
  MCP_PROTOCOL_VERSION,
  getAdmissionController,
  setAdmissionController,
  resetAdmissionController,
  buildAdmissionController,
  MCP_BUSY_ERROR_CODE,
  buildHttpRequestPolicy,
  validateHttpRequest,
};

export async function serveCommand(options: { port?: number; host?: string } = {}): Promise<void> {
  const startedAtMs = Date.now();
  const command = "serve";

  const portFromArgs = validatePositiveInt(options.port, "port", {
    min: 1,
    max: 65535,
    allowUndefined: true,
  });
  if (!portFromArgs.ok) {
    reportError(portFromArgs.message, {
      code: ErrorCode.INVALID_INPUT,
      details: portFromArgs.details,
      hint: `Example: cm serve --port 8765`,
      command,
      startedAtMs,
    });
    return;
  }

  const portFromEnv = validatePositiveInt(process.env.MCP_HTTP_PORT, "MCP_HTTP_PORT", {
    min: 1,
    max: 65535,
    allowUndefined: true,
  });
  if (!portFromEnv.ok) {
    reportError(portFromEnv.message, {
      code: ErrorCode.INVALID_INPUT,
      details: portFromEnv.details,
      hint: `Unset MCP_HTTP_PORT or set it to an integer 1-65535`,
      command,
      startedAtMs,
    });
    return;
  }

  const port = portFromArgs.value ?? portFromEnv.value ?? 8765;
  // Default strictly to localhost loopback for security
  const hostFromArgs = validateNonEmptyString(options.host, "host", { allowUndefined: true });
  if (!hostFromArgs.ok) {
    reportError(hostFromArgs.message, {
      code: ErrorCode.INVALID_INPUT,
      details: hostFromArgs.details,
      hint: `Example: cm serve --host 127.0.0.1 --port ${port}`,
      command,
      startedAtMs,
    });
    return;
  }
  const hostFromEnv = validateNonEmptyString(process.env.MCP_HTTP_HOST, "MCP_HTTP_HOST", {
    allowUndefined: true,
  });
  if (!hostFromEnv.ok) {
    reportError(hostFromEnv.message, {
      code: ErrorCode.INVALID_INPUT,
      details: hostFromEnv.details,
      hint: `Unset MCP_HTTP_HOST or set it to a valid hostname/IP`,
      command,
      startedAtMs,
    });
    return;
  }
  const host = hostFromArgs.value ?? hostFromEnv.value ?? "127.0.0.1";

  // Install the CASS admission limiter from config up front so its bounds apply
  // from the very first request (rather than lazily on the first CASS call).
  const serveConfig = await loadConfig();
  setAdmissionController(buildAdmissionController(serveConfig));

  const token = getMcpHttpToken();
  const allowInsecureNoToken = process.env[MCP_HTTP_UNSAFE_NO_TOKEN_ENV] === "1";
  const loopback = isLoopbackHost(host);

  let httpPolicy: HttpRequestPolicy;
  try {
    httpPolicy = buildHttpRequestPolicy(host, port, process.env[MCP_HTTP_ALLOWED_ORIGINS_ENV]);
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.INVALID_INPUT,
      hint: `For a reverse proxy, set ${MCP_HTTP_ALLOWED_ORIGINS_ENV}=https://memory.example.com and preserve its Host header.`,
      command,
      startedAtMs,
    });
    return;
  }

  const publicOrigins = [...httpPolicy.origins].some((origin) => !isLoopbackHost(new URL(origin).hostname));
  if ((!loopback || publicOrigins) && !token && !allowInsecureNoToken) {
    reportError(
      `Refusing to bind MCP HTTP server ${publicOrigins ? "with non-loopback allowed origins" : `to '${host}'`} without auth. Set ${MCP_HTTP_TOKEN_ENV} or use a loopback-only listener and origins.`,
      {
        code: ErrorCode.INVALID_INPUT,
        details: { host, tokenEnv: MCP_HTTP_TOKEN_ENV, overrideEnv: MCP_HTTP_UNSAFE_NO_TOKEN_ENV },
        hint: `Example: ${MCP_HTTP_TOKEN_ENV}='<random>' cm serve --host ${host} --port ${port}`,
        command,
        startedAtMs,
      },
    );
    return;
  }

  if ((!loopback || publicOrigins) && !token && allowInsecureNoToken) {
    warn(
      `Warning: ${MCP_HTTP_UNSAFE_NO_TOKEN_ENV}=1 disables auth for a non-loopback listener or origin. This exposes your playbook/diary/history to the network.`,
    );
  } else if (host === "0.0.0.0" && process.env.NODE_ENV !== "development") {
    warn("Warning: Binding to 0.0.0.0 exposes the server to the network. Ensure this is intended.");
  }

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.end();
      return;
    }

    const rejection = validateHttpRequest(req.headers, req.rawHeaders, req.socket.localAddress, httpPolicy);
    if (rejection) {
      res.statusCode = rejection.status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(buildError(null, rejection.message, -32600)));
      return;
    }

    if (token) {
      const authHeader = headerValue(req.headers.authorization);
      const bearer = extractBearerToken(authHeader);
      const xToken = headerValue(req.headers["x-mcp-token"]);
      const provided = bearer ?? (xToken ? xToken.trim() : undefined);

      if (!provided || !tokensMatch(provided, token)) {
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(buildError(null, "Unauthorized", -32001)));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;
    req.on("data", (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        res.statusCode = 413;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(buildError(null, "Payload too large", -32600)));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", async () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString("utf-8");
        const parsed = JSON.parse(raw) as JsonRpcRequest;
        // Notifications (e.g. notifications/initialized) produce no response
        // body per JSON-RPC; acknowledge with 202 Accepted and an empty body.
        if (isNotification(parsed)) {
          res.writeHead(202);
          res.end();
          return;
        }
        const response = await routeRequest(parsed);
        res.setHeader("content-type", "application/json");
        res.writeHead(200);
        res.end(JSON.stringify(response));
      } catch (err: any) {
        logError(err?.message || "Failed to process request");
        res.statusCode = 400;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(buildError(null, "Bad request", -32700)));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(port, host, () => resolve());
    server.on("error", reject);
  });

  const baseUrl = `http://${host}:${port}`;
  log(`MCP HTTP server listening on ${baseUrl}`, true);
  if (token) {
    log(
      `Auth enabled via ${MCP_HTTP_TOKEN_ENV} (send: Authorization: Bearer <token> or X-MCP-Token)`,
      true,
    );
  }
  warn("Transport is HTTP-only; stdio/SSE are intentionally disabled.");
  {
    const c = await getAdmissionController();
    if (c) {
      log(
        `CASS admission limiter: max ${c.limit} concurrent, queue ${c.maxQueue === 0 ? "unbounded" : c.maxQueue}, wait timeout ${c.queueTimeoutMs === 0 ? "none" : `${c.queueTimeoutMs}ms`} (metrics: resource cm://serve)`,
        true,
      );
    } else {
      warn(
        "CASS admission limiter DISABLED (serve.maxConcurrentCassCalls <= 0): concurrent CASS calls are unbounded.",
      );
    }
  }
  log(`Tools: ${TOOL_DEFS.map((t) => t.name).join(", ")}`, true);
  log(`Resources: ${RESOURCE_DEFS.map((r) => r.uri).join(", ")}`, true);
  log("Example (list tools):", true);
  const authHeaderExample = token ? ` -H "authorization: Bearer <token>"` : "";
  log(
    `  curl -sS -X POST ${baseUrl} -H "content-type: application/json"${authHeaderExample} -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    true,
  );
  log("Example (call cm_context):", true);
  log(
    `  curl -sS -X POST ${baseUrl} -H "content-type: application/json"${authHeaderExample} -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"cm_context","arguments":{"task":"fix auth timeout","limit":5,"history":3}}}'`,
    true,
  );
}
