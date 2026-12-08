/**
 * onboard command - Agent-native guided onboarding
 *
 * This command guides AI coding agents through the process of populating
 * the playbook from historical cass sessions WITHOUT using external LLM APIs.
 *
 * The agent itself does the reflection work - no API costs!
 */

import fs from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import { z } from "zod";
import {
  type CassSearchOptions,
  cassExport,
  cassSessionKey,
  cassSessionReference,
  cassTimeline,
  handleCassUnavailable,
  readSessionWorkspace,
  safeCassSearchWithDegraded,
  sessionInWorkspace,
} from "../cass.js";
import { loadConfig, loadSourceRedactions } from "../config.js";
import {
  analyzePlaybookGaps,
  detectCategories,
  getGapSearchQueries,
  type PlaybookGapAnalysis,
  RULE_CATEGORIES,
  type RuleCategory,
  scoreSessionForGaps,
} from "../gap-analysis.js";
import {
  getOnboardProgress,
  getProcessedSession,
  loadOnboardState,
  markSessionProcessed,
  normalizeSessionPath,
  type OnboardProgress,
  resetOnboardState,
} from "../onboard-state.js";
import { withLock } from "../lock.js";
import {
  agentIconPrefix,
  formatKv,
  formatRule,
  getOutputStyle,
  icon,
  iconPrefix,
} from "../output.js";
import { getActiveBullets, isAntiPattern, loadMergedPlaybookWithSources, ruleWorkspace, type MergedPlaybookWithSources } from "../playbook.js";
import { createProgress, type ProgressReporter } from "../progress.js";
import { resolveRuleSanitization, RulePrivacyError } from "../rule-privacy.js";
import { compileExtraPatterns, sanitize } from "../sanitize.js";
import { createEmbeddingDeadline, findSimilarBulletsSemantic, resolveSemanticEnabled } from "../semantic.js";
import { containsCmSubprocessPayload, isCmSubprocessTranscriptPath } from "../subprocess-tag.js";
import { getProcessedLogPath, getRemoteProcessedLogPath, ProcessedLog, PROCESSED_LOG_RECOVERY_MAX_BYTES } from "../tracking.js";
import { type CassHitOrigin, type CassTimelineGroup, type Config, DegradedCassSchema, ErrorCode, type Playbook, type PlaybookBullet } from "../types.js";
import {
  canonicalAgentName,
  expandPath,
  extractAgentFromPath,
  extractKeywords,
  formatRelativeTime,
  getCliName,
  now,
  parseRemoteSessionReference,
  printJson,
  printJsonResult,
  reportError,
  validateNonEmptyString,
  validatePositiveInt,
} from "../utils.js";
import { normalizeWorkspacePath } from "../workspace.js";
import { bulletAppliesToWorkspace, scoreBulletsKeyword } from "./context.js";

// Also published by `cm robot-docs schemas` as part of `onboard status` output.
export const OnboardStatusSchema = z
  .object({
    cassAvailable: z.boolean(),
    totalConversations: z.number().int().min(0),
    totalMessages: z.number().int().min(0),
    playbookRules: z.number().int().min(0),
    needsOnboarding: z.boolean(),
    onboardingRatio: z.number(), // rules per 100 conversations
    recommendation: z.string(),
    // Present when cass is available but the session inventory behind
    // totalConversations/totalMessages could not be read in time (#94). The
    // counts are then 0 because they are unknown, not because cass is empty.
    degraded: z.object({ cass: DegradedCassSchema }).strict().optional(),
  })
  .strict();
type OnboardStatus = z.infer<typeof OnboardStatusSchema>;

/**
 * Budget for the `cass timeline` call behind the status counts (#94).
 *
 * `cm onboard status` doubles as a quick availability check (other tools run
 * it before `cm context`), but its counts come from a 365-day `cass timeline`,
 * which can take minutes on a loaded host or a large archive. The counts are
 * informational, so the status path caps the timeline at this many seconds
 * (or the lower `cassTimelineTimeoutSeconds`) and reports a degraded result
 * instead of blocking on it.
 */
export const ONBOARD_STATUS_TIMELINE_TIMEOUT_SECONDS = 15;

interface SessionSample {
  path: string;
  /** Original pathname on the source machine, when path is a remote reference. */
  sourcePath?: string;
  origin: CassHitOrigin;
  agent: string;
  workspace: string;
  snippet: string;
  score: number;
  gapScore?: number;
  matchedCategories?: string[];
  gapReason?: string;
}

interface OnboardJsonOutput {
  status: OnboardStatus;
  workspace?: string;
  progress?: OnboardProgress;
  step?: string;
  sessions?: SessionSample[];
  sessionsRemaining?: number;
  sessionContent?: string;
  extractionPrompt?: string;
  categories?: string[];
  examples?: { rule: string; category: string }[];
  gapAnalysis?: PlaybookGapAnalysis;
}

// RULE_CATEGORIES is imported from gap-analysis.ts (single source of truth)

const EXAMPLE_RULES = [
  {
    rule: "Before implementing a fix, search the codebase to verify the issue still exists",
    category: "debugging",
  },
  {
    rule: "When claiming a task, first check its current status - another agent may have completed it",
    category: "workflow",
  },
  {
    rule: "When parsing JSON from external CLIs, handle both arrays and wrapper objects",
    category: "integration",
  },
  { rule: "Always run the full test suite before committing", category: "testing" },
  {
    rule: "Use centralized constant files instead of hardcoding magic strings",
    category: "architecture",
  },
  {
    rule: "AVOID: Mocking entire modules in tests - prefer mocking specific functions",
    category: "testing",
  },
];

// These examples are directly accepted by `playbook add --file`, so agents
// can preserve applicability without translating a separate template shape.
const SCOPED_EXAMPLE_RULES = [
  { content: "When opening files in Python, use a context manager so handles close after exceptions.",
    category: "workflow", scope: "language", scopeKey: "python" },
  { content: "When testing Django database behavior, isolate each test with the framework's transaction fixtures.",
    category: "testing", scope: "framework", scopeKey: "django" },
  { content: "Before deploying a database migration, verify the rollback plan against a staging snapshot.",
    category: "workflow", scope: "task", scopeKey: "deployment" },
];

interface SessionInventory {
  groups: CassTimelineGroup[];
  cassPath: string;
}

type OnboardRuleSources = Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">;

type OnboardRelatedRule = Pick<PlaybookBullet, "id" | "content" | "category" | "scope" | "scopeKey" | "kind" | "type" | "isNegative"> & {
  workspace?: string;
  repository?: string;
  interpretation: "instruction" | "pitfall";
  similarity: number;
};

function relatedRuleHeading(rule: OnboardRelatedRule): string {
  const applicability = rule.scope === "workspace"
    ? `workspace: ${rule.workspace ?? "(unresolved)"}`
    : rule.scope === "global" ? "global" : `${rule.scope}: ${rule.scopeKey || "(unspecified)"}`;
  const repository = rule.repository ? `; repository: ${rule.repository}` : "";
  return `${rule.interpretation === "pitfall" ? "PITFALL" : "INSTRUCTION"} [${rule.id}] (${applicability}${repository}; ${rule.category})`;
}

/** Extraction examples must retain their complete meaning or be withheld. */
function projectRelatedRules(
  matches: Array<{ bullet: PlaybookBullet; similarity: number }>,
  sources: OnboardRuleSources,
  redact: (text: string) => string,
): { relatedRules: OnboardRelatedRule[]; withheldRelatedRules: number } {
  const relatedRules: OnboardRelatedRule[] = [];
  let withheldRelatedRules = 0;
  for (const { bullet, similarity } of matches) {
    const repositoryOwned = sources.repoBulletIds.has(bullet.id);
    const projected: OnboardRelatedRule = {
      id: bullet.id, content: bullet.content, category: bullet.category,
      scope: bullet.scope, scopeKey: bullet.scopeKey, workspace: ruleWorkspace(bullet, sources),
      repository: repositoryOwned ? sources.repoRoot ?? undefined : undefined,
      kind: bullet.kind, type: bullet.type, isNegative: bullet.isNegative,
      interpretation: isAntiPattern(bullet) ? "pitfall" : "instruction", similarity,
    };
    const rendered = `${relatedRuleHeading(projected)}\n${projected.content}`;
    // Check complete fields and their rendered context. A masked selector
    // must never become an unrestricted example, nor may an edited
    // instruction keep its original rule ID.
    const unresolvedScope = (repositoryOwned && !projected.repository?.trim())
      || (projected.scope === "workspace" ? !projected.workspace?.trim()
        : projected.scope !== "global" && !projected.scopeKey?.trim());
    if (unresolvedScope || Object.values(projected).some(value => typeof value === "string" && redact(value) !== value)
      || redact(rendered) !== rendered || redact(JSON.stringify(projected)) !== JSON.stringify(projected)) {
      withheldRelatedRules++;
    } else {
      relatedRules.push(projected);
    }
  }
  return { relatedRules, withheldRelatedRules };
}

async function loadOnboardContext(options: { workspace?: string; read?: string; template?: boolean }): Promise<{
  status: OnboardStatus;
  inventory?: SessionInventory;
  config: Config;
  playbook: Playbook;
  ruleSources: OnboardRuleSources;
  blockWarnings: string[];
  embeddingSignal?: AbortSignal;
  workspace: string;
  sourceWorkspace?: string;
  readSession?: CassTimelineGroup["sessions"][number];
}> {
  const callerWorkspace = normalizeWorkspacePath(process.cwd());
  const configuredWorkspace = options.workspace ?? callerWorkspace;
  let config = await loadConfig({}, { cwd: configuredWorkspace });
  const availability = await handleCassUnavailable({ cassPath: config.cassPath });
  const cassReady = availability.canContinue && availability.fallbackMode === "none";

  // Query cassTimeline for real conversation/message counts, within a budget
  // short enough that a slow inventory never stalls the status check (#94).
  let totalConversations = 0;
  let totalMessages = 0;
  let inventory: SessionInventory | undefined;
  let degraded: OnboardStatus["degraded"];
  if (cassReady) {
    const timeoutSeconds = Math.min(
      config.cassTimelineTimeoutSeconds,
      ONBOARD_STATUS_TIMELINE_TIMEOUT_SECONDS,
    );
    let timelineError: string | undefined;
    let timedOut = false;
    try {
      const timeline = await cassTimeline(
        365,
        availability.resolvedCassPath ?? config.cassPath,
        undefined,
        { timeoutSeconds },
      );
      timelineError = timeline.error;
      timedOut = timeline.timedOut === true;
      if (timelineError === undefined) {
        inventory = { groups: timeline.groups, cassPath: availability.resolvedCassPath ?? config.cassPath };
      }
    } catch (err) {
      timelineError = err instanceof Error ? err.message : String(err);
    }
    if (timelineError !== undefined) {
      totalConversations = 0;
      totalMessages = 0;
      degraded = {
        cass: {
          available: true,
          reason: timedOut ? "TIMEOUT" : "OTHER",
          message: timedOut
            ? `cass timeline did not finish within ${timeoutSeconds}s; conversation and message counts are unknown (reported as 0). cass itself is available.`
            : `cass timeline failed (${timelineError}); conversation and message counts are unknown (reported as 0). cass itself is available.`,
          suggestedFix: ["cass health --json", "cass timeline --since 7d --json"],
        },
      };
    }
  }

  // Session archives usually live outside their project (e.g. ~/.codex).
  // Prefer bounded local provenance, then cass's recorded workspace; never
  // infer project identity from the transcript's parent directory. Local
  // provenance also works when cass is unavailable or the session is old.
  // An explicit workspace selects the destination whose gaps/rules to show.
  const readPath = options.read ? normalizeSessionPath(options.read) : undefined;
  const remote = readPath ? parseRemoteSessionReference(readPath) : undefined;
  const readSession = readPath && !remote
    ? inventory?.groups.flatMap((group) => group.sessions)
      .find((session) => normalizeSessionPath(session.path) === readPath)
    : undefined;
  const recordedWorkspace = readPath && !remote ? readSessionWorkspace(readPath) : undefined;
  const indexedWorkspace = readSession?.workspace?.trim();
  const knownWorkspace = recordedWorkspace ?? indexedWorkspace;
  const sourceWorkspace = knownWorkspace
    ? normalizeWorkspacePath(knownWorkspace)
    : undefined;
  const workspace = options.workspace ?? sourceWorkspace ?? configuredWorkspace;
  // Choosing a destination must not weaken the caller's privacy policy. The
  // index and transcript may disagree about provenance, so both can add
  // redactions even though recorded metadata chooses the source identity.
  // Unlike ordinary configuration fallback, an unreadable source policy is
  // not permission to expose a full transcript without its protections.
  const sourceRedactions = new Set<string>();
  if (readPath && config.sanitization.enabled) {
    for (const source of new Set([callerWorkspace, configuredWorkspace, recordedWorkspace, indexedWorkspace])) {
      if (!source) continue;
      try {
        const patterns = await loadSourceRedactions(source);
        if (compileExtraPatterns(patterns).length !== patterns.length) throw new Error("Invalid source pattern");
        for (const pattern of patterns) sourceRedactions.add(pattern);
      } catch (err) {
        throw new Error(`Cannot apply the source redaction policy for ${source}. Refusing to export the session.`, { cause: err });
      }
    }
  }
  const requestConfig = config;
  const sourceConfig = sourceWorkspace && sourceWorkspace !== configuredWorkspace
    ? await loadConfig({}, { cwd: sourceWorkspace })
    : config;
  if (!options.workspace && sourceWorkspace) {
    config = sourceConfig;
  }
  // Selecting another project's context never drops caller redactions. A
  // deliberate external read keeps both caller and source protections.
  config = {
    ...config,
    sanitization: {
      ...config.sanitization,
      extraPatterns: [...new Set([
        ...requestConfig.sanitization.extraPatterns,
        ...sourceConfig.sanitization.extraPatterns,
        ...sourceRedactions,
      ])],
    },
  };
  const template = options.read && options.template;
  const embeddingSignal = template ? createEmbeddingDeadline(config) : undefined;
  const sources = await loadMergedPlaybookWithSources(config, { cwd: workspace,
    ...(template ? { semanticBlocks: {
      applies: (bullet, loaded) => bulletAppliesToWorkspace(bullet, workspace, loaded),
      signal: embeddingSignal,
      prepareSourcePolicy: async (candidates, loaded) => {
        // Keep one rule snapshot for privacy, suppression and final examples.
        // Even a rule later suppressed can protect text in this transcript.
        // Resolve that complete union before any embedding or session export.
        const sanitization = await resolveRuleSanitization(candidates, config, {
          workspace, repoRoot: loaded.repoRoot,
        });
        config = { ...config, sanitization };
        return sanitization;
      },
    } } : {}),
  });
  const playbook = {
    ...sources.playbook,
    bullets: sources.playbook.bullets.filter((bullet) => bulletAppliesToWorkspace(bullet, workspace, sources)),
  };
  const inventoryWorkspace = options.workspace ?? sourceWorkspace;
  for (const group of inventory?.groups ?? []) {
    for (const session of group.sessions) {
      if (inventoryWorkspace && !sessionInWorkspace(session, inventoryWorkspace)) continue;
      totalConversations++;
      totalMessages += session.messageCount || 0;
    }
  }

  // Use getActiveBullets for consistent filtering (includes maturity check)
  const playbookRules = getActiveBullets(playbook).length;
  const onboardingRatio = totalConversations > 0 ? (playbookRules / totalConversations) * 100 : 0;
  const needsOnboarding = playbookRules < 20;

  let recommendation: string;
  if (!availability.canContinue || availability.fallbackMode === "playbook-only") {
    recommendation = "Install cass first to enable historical session analysis";
  } else if (playbookRules === 0) {
    recommendation = "Your playbook is empty! Run `cm onboard guided` to start extracting rules";
  } else if (playbookRules < 10) {
    recommendation = "Your playbook has few rules. Run `cm onboard guided` to add more";
  } else if (playbookRules < 50) {
    recommendation = "Consider running `cm onboard sample` to find more patterns";
  } else {
    recommendation = "Your playbook looks healthy. Use `cm context` for task-specific rules";
  }

  const status = {
    cassAvailable: cassReady,
    totalConversations,
    totalMessages,
    playbookRules,
    needsOnboarding,
    onboardingRatio,
    recommendation,
    ...(degraded ? { degraded } : {}),
  };
  return { status, inventory, config, playbook, ruleSources: sources,
    blockWarnings: sources.blockWarnings, embeddingSignal, workspace, sourceWorkspace, readSession };
}

interface SampleOptions {
  inventory?: SessionInventory;
  limit?: number;
  includeProcessed?: boolean;
  workspace?: string;
  agent?: string;
  days?: number;
  fillGaps?: boolean;
  gapAnalysis?: PlaybookGapAnalysis;
  onProgress?: (event: { current: number; total: number; message: string }) => void;
}

async function sampleDiverseSessions(config: Config, options: SampleOptions = {}): Promise<{
  sessions: SessionSample[];
  totalFound: number;
  filtered: number;
  searchTruncated: boolean;
  remoteSessionsSkipped: number;
  warnings: string[];
  historyIssues?: string[];
}> {
  const limit = options.limit ?? 10;
  const days = options.days ?? 90;

  // Use gap-targeted queries if fillGaps is true and we have gap analysis
  let queries: string[];
  if (options.fillGaps && options.gapAnalysis) {
    queries = getGapSearchQueries(options.gapAnalysis);
    // Fall back to default queries if no gaps
    if (queries.length === 0) {
      queries = ["fix bug error", "implement feature", "refactor", "test", "documentation"];
    }
  } else {
    queries = [
      "fix bug error",
      "implement feature",
      "refactor",
      "test",
      "documentation",
      "authentication",
      "database",
      "API",
      "performance",
      "debugging",
    ];
  }

  const sessions: Map<string, SessionSample> = new Map();
  const processed = new Set(options.includeProcessed ? [] : (await loadOnboardState())
    .processedSessions.map((session) => normalizeSessionPath(session.path)));
  const excluded = new Set<string>();
  const remoteSessions = new Set<string>();
  let searchTruncated = false;
  const historyIssues = new Set<string>();

  const totalQueries = queries.length;
  let queriesCompleted = 0;

  if (typeof options.onProgress === "function") {
    try {
      options.onProgress({ current: 0, total: totalQueries, message: "Sampling sessions..." });
    } catch {
      // Best-effort
    }
  }

  // Run in batches to avoid spawning too many processes/SSH connections at once
  const BATCH_SIZE = 3;
  // Remote searches cap a response at five hits. Keep offsets aligned across
  // hosts; local-only searches can inspect more hits per subprocess.
  const pageSize = config.remoteCass?.enabled ? 5 : Math.min(50, Math.max(5, limit, processed.size));
  const maxPages = 10;
  const pending = queries.map((query) => ({ query, offset: 0, seenPages: new Set<string>() }));
  while (pending.length > 0 && sessions.size < limit * 2) {
    const batch = pending.splice(0, BATCH_SIZE);
    const pages = await Promise.all(batch.map(async ({ query, offset }) => {
      const searchOpts: CassSearchOptions = {
        limit: pageSize, offset, days, workspace: options.workspace, agent: options.agent,
      };
      const result = await safeCassSearchWithDegraded(query, searchOpts, config.cassPath, config);
      if (result.degraded?.message) historyIssues.add(result.degraded.message);
      for (const issue of result.remoteDegraded ?? []) historyIssues.add(issue.message);
      return result.hits;
    }).map(request => request.catch(err => {
      historyIssues.add(err instanceof Error ? err.message : String(err));
      return [];
    })));
    for (const [index, hits] of pages.entries()) {
      const cursor = batch[index];
      for (const hit of hits) {
        const remoteOrigin = hit.origin?.kind === "remote" ? hit.origin : undefined;
        let reference: string;
        try {
          if (remoteOrigin) {
            const target = remoteOrigin.sshTarget?.trim();
            // Imported origins may have only a display label or an obsolete
            // target. Remote workspace membership uses indexed strings only;
            // a same-spelled local file cannot establish a remote project.
            if (!target || !config.remoteCass.enabled
              || !config.remoteCass.hosts.some(host => host.host.trim() === target)
              || (options.workspace && hit.workspace?.trim() !== options.workspace)) {
              remoteSessions.add(cassSessionKey(hit));
              continue;
            }
          }
          reference = cassSessionReference(hit);
        } catch (err) {
          if (remoteOrigin) remoteSessions.add(cassSessionKey(hit));
          historyIssues.add(err instanceof Error ? err.message : String(err));
          continue;
        }
        const key = normalizeSessionPath(reference);
        if (!key || isCmSubprocessTranscriptPath(remoteOrigin ? hit.source_path : key, config.cliSubprocessCwd)
          || containsCmSubprocessPayload(hit.snippet) || containsCmSubprocessPayload(hit.title ?? "")) continue;
        if (!remoteOrigin && options.workspace && !sessionInWorkspace({
          path: hit.source_path, agent: hit.agent, workspace: hit.workspace,
        }, options.workspace)) continue;
        if (processed.has(key)) {
          excluded.add(key);
          continue;
        }
        if (sessions.has(key)) continue;
        const session: SessionSample = {
          path: reference,
          origin: remoteOrigin ?? { kind: "local" },
          ...(remoteOrigin ? { sourcePath: hit.source_path } : {}),
          agent: hit.agent,
          workspace: remoteOrigin ? hit.workspace ?? "" : readSessionWorkspace(hit.source_path) ?? hit.workspace ?? "",
          snippet: hit.snippet,
          score: hit.score ?? 0,
        };
        if (options.gapAnalysis) {
          const gap = scoreSessionForGaps(hit.snippet, options.gapAnalysis);
          session.gapScore = gap.score;
          session.matchedCategories = gap.matchedCategories;
          session.gapReason = gap.reason;
        }
        sessions.set(key, session);
      }
      if (hits.length >= pageSize) {
        const fingerprint = JSON.stringify(hits.map((hit) => [cassSessionKey(hit), hit.line_number, hit.timestamp]));
        if (cursor.offset + pageSize >= maxPages * pageSize || cursor.seenPages.has(fingerprint)) {
          searchTruncated = true;
        } else {
          cursor.seenPages.add(fingerprint);
          cursor.offset += pageSize;
          pending.push(cursor);
        }
      }
    }

    queriesCompleted += batch.length;
    if (typeof options.onProgress === "function") {
      try {
        options.onProgress({
          current: Math.min(queriesCompleted, totalQueries),
          total: totalQueries,
          message: `Sampling sessions (${sessions.size} found)...`,
        });
      } catch {
        // Best-effort
      }
    }
  }

  // Keyword searches can miss entire sessions. Complete a short sample with
  // recent eligible sessions from the local inventory already read for status.
  if (sessions.size < limit && options.inventory) {
    let groups = options.inventory.groups;
    if (days > 365) {
      const wider = await cassTimeline(days, options.inventory.cassPath, undefined, {
        timeoutSeconds: Math.min(config.cassTimelineTimeoutSeconds, ONBOARD_STATUS_TIMELINE_TIMEOUT_SECONDS),
      });
      if (!wider.error) groups = wider.groups;
    }
    const cutoff = Date.now() - days * 86_400_000;
    const agent = canonicalAgentName(options.agent);
    for (const group of [...groups].sort((a, b) => b.date.localeCompare(a.date))) {
      if (sessions.size >= limit) break;
      for (const row of group.sessions) {
        if (sessions.size >= limit) break;
        if (agent && canonicalAgentName(row.agent) !== agent) continue;
        const activity = Date.parse(row.endTime || row.startTime || group.date);
        if (!Number.isFinite(activity) || activity < cutoff) continue;
        const key = normalizeSessionPath(row.path);
        if (!key || sessions.has(key) || isCmSubprocessTranscriptPath(key, config.cliSubprocessCwd)) continue;
        if (options.workspace && !sessionInWorkspace(row, options.workspace)) continue;
        if (processed.has(key)) {
          excluded.add(key);
          continue;
        }
        sessions.set(key, {
          path: row.path,
          origin: { kind: "local" },
          agent: row.agent,
          workspace: readSessionWorkspace(row.path) ?? row.workspace ?? "",
          snippet: "",
          score: 0,
        });
      }
    }
  }
  const allSessions = Array.from(sessions.values());

  // Sort by gap score if available (higher scores first)
  if (options.fillGaps && options.gapAnalysis) {
    allSessions.sort((a, b) => (b.gapScore ?? 0) - (a.gapScore ?? 0));
  }

  // Return up to limit sessions
  return {
    sessions: allSessions.slice(0, limit),
    totalFound: sessions.size + excluded.size,
    filtered: excluded.size,
    searchTruncated: searchTruncated || pending.length > 0,
    remoteSessionsSkipped: remoteSessions.size,
    warnings: remoteSessions.size ? [
      `Withheld ${remoteSessions.size} remote session candidate(s): an enabled SSH target and, when --workspace is set, an exact indexed workspace match are required. Remote paths are never read as local files. Check remoteCass or run onboarding on the source host.`,
    ] : [],
    ...(historyIssues.size ? { historyIssues: [...historyIssues] } : {}),
  };
}

async function exportSessionForAgent(sessionPath: string, config: Config): Promise<string | null> {
  try {
    return await cassExport(sessionPath, "text", config.cassPath, config);
  } catch {
    return null;
  }
}

/**
 * Generate a suggested focus message based on gaps and detected topics
 */
function generateSuggestedFocus(
  gapAnalysis: PlaybookGapAnalysis,
  topicHints: RuleCategory[],
): string {
  const parts: string[] = [];

  // Check for overlap between detected topics and gaps
  const criticalOverlap = topicHints.filter((t) => gapAnalysis.gaps.critical.includes(t));
  const underrepOverlap = topicHints.filter((t) => gapAnalysis.gaps.underrepresented.includes(t));

  if (criticalOverlap.length > 0) {
    parts.push(
      `This session may contain ${criticalOverlap.join(", ")} patterns - you have NO rules in these areas!`,
    );
  }

  if (underrepOverlap.length > 0) {
    parts.push(
      `Look for ${underrepOverlap.join(", ")} insights - these categories need more rules.`,
    );
  }

  if (parts.length === 0) {
    // No gap overlap, give general guidance based on topics
    if (topicHints.length > 0) {
      parts.push(
        `Focus on extracting ${topicHints.slice(0, 2).join(" and ")} patterns from this session.`,
      );
    } else {
      parts.push("Look for debugging strategies, workflow insights, or tool-specific knowledge.");
    }
  }

  // Add general gaps if we have room
  if (gapAnalysis.gaps.critical.length > 0 && criticalOverlap.length === 0) {
    parts.push(
      `Also note: you have NO rules for ${gapAnalysis.gaps.critical.slice(0, 3).join(", ")}.`,
    );
  }

  return parts.join(" ");
}

function getExtractionPrompt(): string {
  return `
# Session Analysis Instructions

You are analyzing a coding session to extract reusable rules for the playbook.

## What to Look For

1. **Patterns that led to success**
   - What approaches worked well?
   - What debugging strategies helped?
   - What architectural decisions paid off?

2. **Patterns that caused problems**
   - What mistakes were made?
   - What approaches failed?
   - What should be avoided?

3. **Workflow insights**
   - How was work prioritized?
   - How were tasks coordinated?
   - What communication patterns helped?

4. **Tool-specific knowledge**
   - CLI quirks or gotchas
   - API format surprises
   - Configuration patterns

## Rule Formulation Guidelines

- Write rules as **imperative statements** ("Always...", "Never...", "When X, do Y")
- Be **specific** enough to be actionable
- Include **context** about when the rule applies
- For anti-patterns, prefix with "AVOID:" or "PITFALL:"

## Applicability and Storage

- Preserve language, framework, or task restrictions with \`scope\` and the exact \`scopeKey\`.
- Named scopes are \`language\`, \`framework\`, and \`task\`; each requires a nonempty selector of at most 1000 characters. Do not turn a specific lesson into global advice.
- Omit both fields for the existing default: global when adding normally, or workspace when adding with \`--repo\`.
- \`--repo\` chooses the destination playbook. Named rules stored there remain limited to that repository as well as their selector.
- Explicit \`workspace\` scope requires \`--repo\`. Do not include a workspace path in a batch entry.
- Set \`antiPattern: true\` when extracting a pitfall so its interpretation is preserved.

## Categories to Use

${RULE_CATEGORIES.map((c) => `- ${c}`).join("\n")}

## Example Rules

${EXAMPLE_RULES.map((e) => `- [${e.category}] "${e.rule}"`).join("\n")}

## After Analysis

**Recommended (batch add):** Create a JSON array and add all rules at once:

\`\`\`bash
# Create rules.json with extracted rules:
# [{"content": "Rule 1...", "category": "debugging"}, {"content": "Rule 2...", "category": "testing"}]
# Named applicability example:
# ${JSON.stringify(SCOPED_EXAMPLE_RULES[0])}

cm playbook add --file rules.json --session /path/to/session.jsonl --check
\`\`\`

**Alternative (single add):** Add rules one at a time:

\`\`\`bash
cm playbook add "Your rule content" --category "category" --session /path/to/session.jsonl --check
\`\`\`

The \`--check\` flag validates rules before adding (similarity, quality, category match).
`.trim();
}

function getGuidedOnboardingText(cli: string, status: OnboardStatus, workspace: string): string {
  return `
# Agent-Native Onboarding Guide

${chalk.bold("Current Status:")}
${status.cassAvailable ? chalk.green(`${icon("success")} cass available`) : chalk.red(`${icon("failure")} cass not available`)}
${chalk.cyan(`Playbook rules: ${status.playbookRules}`)}
${chalk.cyan(`Project context: ${workspace}`)}

Run the commands below from this project directory to keep using its configuration and rules.

${chalk.bold.yellow(status.recommendation)}

---

## How This Works

Instead of using expensive LLM APIs, **you** (the coding agent) do the reflection work.
This is "free" since you're already being paid for via Claude Max/GPT Pro.

## Step-by-Step Process

### Step 1: Sample Sessions
\`\`\`bash
${cli} onboard sample --json
\`\`\`
This returns diverse sessions from your cass history to analyze.

### Step 2: Read a Session
\`\`\`bash
${cli} onboard read <session-path>
\`\`\`
This exports the session content for you to analyze.

### Step 3: Extract Rules
Read the session content and identify reusable patterns.
Use the extraction prompt (\`${cli} onboard prompt\`) for guidance.

### Step 4: Add Rules
\`\`\`bash
${cli} playbook add "Your rule content" --category "category" --session /path/to/session.jsonl
\`\`\`

### Step 5: Repeat
Use the path from Step 2 for each rule. When a session yields no rules, use
\`${cli} onboard mark-done /path/to/session.jsonl\` to record it. Process 10-20
diverse sessions for a good initial playbook.

---

## Quick Commands

| Command | Purpose |
|---------|---------|
| \`${cli} onboard status\` | Check onboarding status |
| \`${cli} onboard sample\` | Get sessions to analyze |
| \`${cli} onboard read <path>\` | Read a session |
| \`${cli} onboard prompt\` | Get extraction instructions |
| \`${cli} playbook add "..." --category "..."\` | Add a rule |
| \`${cli} playbook list\` | View all rules |

## Categories

${RULE_CATEGORIES.map((c) => `- \`${c}\``).join("\n")}

## Example Rules

${EXAMPLE_RULES.map((e) => `- **${e.category}**: "${e.rule}"`).join("\n")}
`.trim();
}

function getGuidedOnboardingJson(cli: string, status: OnboardStatus, workspace: string): OnboardJsonOutput {
  return {
    status,
    workspace,
    step: "guided",
    categories: [...RULE_CATEGORIES],
    examples: EXAMPLE_RULES,
    extractionPrompt: `Project context: ${workspace}. Run the commands below from this project directory.\n\n${getExtractionPrompt()}`,
  };
}

export async function onboardCommand(
  options: {
    json?: boolean;
    status?: boolean;
    sample?: boolean;
    read?: string;
    prompt?: boolean;
    guided?: boolean;
    limit?: number;
    markDone?: string;
    reset?: boolean;
    yes?: boolean;
    includeProcessed?: boolean;
    workspace?: string;
    agent?: string;
    days?: number;
    fillGaps?: boolean;
    gaps?: boolean;
    template?: boolean;
  } = {},
): Promise<void> {
  const startedAtMs = Date.now();
  const cli = getCliName();

  // Handle --reset first (destructive operation)
  if (options.reset) {
    const canPrompt = Boolean(!options.json && process.stdin.isTTY && process.stdout.isTTY);

    if (!options.yes) {
      if (canPrompt) {
        // Interactive confirmation
        const readline = await import("node:readline");
        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        const answer = await new Promise<string>((resolve) => {
          rl.question(
            chalk.yellow("Reset onboarding progress? This cannot be undone. [y/N] "),
            resolve,
          );
        });
        rl.close();
        if (answer.toLowerCase() !== "y") {
          console.log(chalk.dim("Cancelled."));
          return;
        }
      } else {
        reportError("Confirmation required to reset onboarding progress", {
          code: ErrorCode.MISSING_REQUIRED,
          hint: "Re-run with --yes",
          details: { missing: "confirmation" },
          json: options.json,
          command: "onboard:reset",
          startedAtMs,
        });
        return;
      }
    }
    await resetOnboardState();
    if (options.json) {
      printJsonResult("onboard:reset", { message: "Onboarding progress reset" }, { startedAtMs });
    } else {
      console.log(chalk.green(`${icon("success")} Onboarding progress reset`));
    }
    return;
  }

  const workspaceCheck = validateNonEmptyString(options.workspace, "workspace", {
    allowUndefined: true,
  });
  if (!workspaceCheck.ok) {
    const action = options.markDone !== undefined ? "mark-done"
      : options.read !== undefined ? (options.template ? "read-template" : "read")
      : options.sample ? "sample" : options.gaps ? "gaps" : options.status ? "status"
      : options.prompt ? "prompt" : "guided";
    reportError(workspaceCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: workspaceCheck.details,
      json: options.json,
      command: `onboard:${action}`,
      startedAtMs,
    });
    return;
  }
  const selectedWorkspace = workspaceCheck.value === undefined
    ? undefined
    : normalizeWorkspacePath(workspaceCheck.value);

  // Handle --mark-done
  if (options.markDone !== undefined) {
    const sessionPathCheck = validateNonEmptyString(options.markDone, "mark-done", { trim: true });
    if (!sessionPathCheck.ok) {
      reportError(sessionPathCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: sessionPathCheck.details,
        hint: `Example: ${cli} onboard mark-done <path> --json`,
        json: options.json,
        command: "onboard:mark-done",
        startedAtMs,
      });
      return;
    }
    let sessionPath: string;
    try {
      sessionPath = normalizeSessionPath(sessionPathCheck.value);
    } catch (err) {
      reportError(err instanceof Error ? err : String(err), {
        code: ErrorCode.INVALID_INPUT, json: options.json, command: "onboard:mark-done", startedAtMs,
      });
      return;
    }
    const state = await markSessionProcessed(sessionPath, 0, { skipped: true });
    const entry = getProcessedSession(state, sessionPath)!;

    // Remote learning shares one ledger across local workspaces. Record an
    // explicit skip there so a later discovery run cannot learn it again.
    const logPath = expandPath(parseRemoteSessionReference(sessionPath)
      ? getRemoteProcessedLogPath() : getProcessedLogPath(selectedWorkspace));
    await withLock(logPath, async () => {
      const processedLog = new ProcessedLog(logPath);
      await processedLog.load({ budget: { remainingBytes: PROCESSED_LOG_RECOVERY_MAX_BYTES } });
      // Existing reflection records own their retry cursor, deferred extraction,
      // destination binding and pending feedback, even before learning finishes.
      if (!processedLog.get(sessionPath)) {
        await processedLog.append({ sessionPath, processedAt: now(), deltasGenerated: 0 }, { skipLock: true });
      }
    });

    if (options.json) {
      printJsonResult(
        "onboard:mark-done",
        {
          message: "Session marked as processed",
          sessionPath,
          rulesExtracted: entry.rulesExtracted,
          skipped: Boolean(entry.skipped),
        },
        { startedAtMs },
      );
    } else {
      console.log(chalk.green(`${icon("success")} Marked as processed: ${sessionPath}`));
      console.log(chalk.dim(entry.skipped
        ? "  (0 rules extracted - session skipped)"
        : `  (${entry.rulesExtracted} rules extracted)`));
    }
    return;
  }

  let readPath: string | undefined;
  if (options.read !== undefined) {
    const readCheck = validateNonEmptyString(options.read, "read", { trim: true });
    if (!readCheck.ok) {
      reportError(readCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: readCheck.details,
        hint: `Example: ${cli} onboard read <path> --json`,
        json: options.json,
        command: options.template ? "onboard:read-template" : "onboard:read",
        startedAtMs,
      });
      return;
    }
    try {
      // Validate remote references before any inventory or local source read.
      parseRemoteSessionReference(readCheck.value);
      readPath = readCheck.value;
    } catch (err) {
      reportError(err instanceof Error ? err : String(err), {
        code: ErrorCode.INVALID_INPUT, json: options.json,
        command: options.template ? "onboard:read-template" : "onboard:read", startedAtMs,
      });
      return;
    }
  }

  const { status, inventory, config, playbook, ruleSources, blockWarnings, embeddingSignal,
    workspace, sourceWorkspace, readSession } = await loadOnboardContext({
    workspace: selectedWorkspace,
    read: readPath,
    template: options.template,
  });
  const progress = await getOnboardProgress();

  // Load gap analysis if needed
  const gapAnalysis = analyzePlaybookGaps(playbook);

  // Gap analysis standalone view
  if (options.gaps) {
    if (options.json) {
      printJsonResult("onboard:gaps", { workspace, status, progress, gapAnalysis }, { startedAtMs });
    } else {
      const maxWidth = Math.min(getOutputStyle().width, 84);
      console.log(chalk.bold("PLAYBOOK GAP ANALYSIS"));
      console.log(chalk.dim(formatRule("─", { maxWidth })));
      console.log(chalk.dim(`Total rules: ${gapAnalysis.totalRules}`));
      console.log("");

      // Show critical gaps
      if (gapAnalysis.gaps.critical.length > 0) {
        console.log(chalk.red.bold("CRITICAL (0 rules):"));
        for (const cat of gapAnalysis.gaps.critical) {
          console.log(chalk.red(`  ${icon("failure")} ${cat}`));
        }
        console.log("");
      }

      // Show underrepresented
      if (gapAnalysis.gaps.underrepresented.length > 0) {
        console.log(chalk.yellow.bold("UNDERREPRESENTED (1-2 rules):"));
        for (const cat of gapAnalysis.gaps.underrepresented) {
          const count = gapAnalysis.byCategory[cat].count;
          console.log(chalk.yellow(`  ${iconPrefix("warning")}${cat} (${count} rules)`));
        }
        console.log("");
      }

      // Show well-covered
      if (gapAnalysis.wellCovered.length > 0) {
        console.log(chalk.green.bold("WELL-COVERED (11+ rules):"));
        for (const cat of gapAnalysis.wellCovered) {
          const count = gapAnalysis.byCategory[cat].count;
          console.log(chalk.green(`  ${icon("success")} ${cat} (${count} rules)`));
        }
        console.log("");
      }

      // Show category breakdown
      console.log(chalk.bold("CATEGORY BREAKDOWN:"));
      for (const cat of RULE_CATEGORIES) {
        const analysis = gapAnalysis.byCategory[cat];
        const bar =
          "█".repeat(Math.min(20, analysis.count)) + "░".repeat(Math.max(0, 20 - analysis.count));
        const statusColor =
          analysis.status === "critical"
            ? chalk.red
            : analysis.status === "underrepresented"
              ? chalk.yellow
              : analysis.status === "adequate"
                ? chalk.blue
                : chalk.green;
        console.log(`  ${cat.padEnd(15)} ${statusColor(bar)} ${analysis.count}`);
      }

      console.log("");
      console.log(chalk.yellow(gapAnalysis.suggestions));
      console.log(
        chalk.dim(`\nTo sample sessions that fill gaps: ${cli} onboard sample --fill-gaps`),
      );
    }
    return;
  }

  // Status check
  if (options.status) {
    if (options.json) {
      printJsonResult("onboard:status", { workspace, status, progress, gapAnalysis }, { startedAtMs });
    } else {
      const maxWidth = Math.min(getOutputStyle().width, 84);
      console.log(chalk.bold("ONBOARDING STATUS"));
      console.log(chalk.dim(formatRule("─", { maxWidth })));
      console.log(
        formatKv(
          [
            { key: "cass available", value: status.cassAvailable ? "yes" : "no" },
            { key: "Playbook rules", value: String(status.playbookRules) },
            { key: "Needs onboarding", value: status.needsOnboarding ? "yes" : "no" },
          ],
          { indent: "  ", width: maxWidth },
        ),
      );
      if (status.degraded?.cass.message) {
        console.log(chalk.yellow(`  ${iconPrefix("warning")}${status.degraded.cass.message}`));
      }

      // Show progress if we have any
      if (progress.hasStarted) {
        console.log("");
        console.log(chalk.bold("PROGRESS"));
        console.log(chalk.dim(formatRule("─", { maxWidth })));
        console.log(
          formatKv(
            [
              { key: "Sessions analyzed", value: String(progress.sessionsProcessed) },
              { key: "Rules extracted", value: String(progress.rulesExtracted) },
              {
                key: "Started",
                value: progress.startedAt ? formatRelativeTime(progress.startedAt) : "never",
              },
              {
                key: "Last activity",
                value: progress.lastActivity ? formatRelativeTime(progress.lastActivity) : "never",
              },
            ],
            { indent: "  ", width: maxWidth },
          ),
        );
      }

      // Show gap summary
      if (gapAnalysis.gaps.critical.length > 0 || gapAnalysis.gaps.underrepresented.length > 0) {
        console.log("");
        console.log(chalk.bold("GAPS"));
        console.log(chalk.dim(formatRule("─", { maxWidth })));
        if (gapAnalysis.gaps.critical.length > 0) {
          console.log(chalk.red(`  Critical: ${gapAnalysis.gaps.critical.join(", ")}`));
        }
        if (gapAnalysis.gaps.underrepresented.length > 0) {
          console.log(chalk.yellow(`  Low: ${gapAnalysis.gaps.underrepresented.join(", ")}`));
        }
      }

      console.log("");
      console.log(chalk.yellow(status.recommendation));
    }
    return;
  }

  // Sample sessions
  if (options.sample) {
    const limitCheck = validatePositiveInt(options.limit, "limit", {
      min: 1,
      allowUndefined: true,
    });
    if (!limitCheck.ok) {
      reportError(limitCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: limitCheck.details,
        hint: `Example: ${cli} onboard sample --limit 5 --json`,
        json: options.json,
        command: "onboard:sample",
        startedAtMs,
      });
      return;
    }

    const daysCheck = validatePositiveInt(options.days, "days", { min: 1, allowUndefined: true });
    if (!daysCheck.ok) {
      reportError(daysCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: daysCheck.details,
        hint: `Example: ${cli} onboard sample --days 14 --json`,
        json: options.json,
        command: "onboard:sample",
        startedAtMs,
      });
      return;
    }

    const agentCheck = validateNonEmptyString(options.agent, "agent", { allowUndefined: true });
    if (!agentCheck.ok) {
      reportError(agentCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: agentCheck.details,
        hint: `Example: ${cli} onboard sample --agent claude --json`,
        json: options.json,
        command: "onboard:sample",
        startedAtMs,
      });
      return;
    }

    const progressFormat = options.json ? "json" : "text";
    const sampleProgressRef: { current: ProgressReporter | null } = { current: null };
    const { sessions, totalFound, filtered, searchTruncated, remoteSessionsSkipped, warnings, historyIssues } = await sampleDiverseSessions(config, {
      inventory,
      limit: limitCheck.value,
      includeProcessed: options.includeProcessed,
      workspace: selectedWorkspace,
      agent: agentCheck.value,
      days: daysCheck.value,
      fillGaps: options.fillGaps,
      gapAnalysis: options.fillGaps ? gapAnalysis : undefined,
      onProgress: (event) => {
        if (!sampleProgressRef.current) {
          sampleProgressRef.current = createProgress({
            message: event.message,
            total: event.total,
            showEta: true,
            format: progressFormat,
            stream: process.stderr,
          });
        }
        sampleProgressRef.current.update(event.current, event.message);
      },
    });

    sampleProgressRef.current?.complete("Sampling complete");
    sampleProgressRef.current = null;

    if (options.json) {
      printJsonResult(
        "onboard:sample",
        {
          workspace,
          status,
          progress,
          step: "sample",
          sessions,
          totalFound,
          filtered,
          sessionsRemaining: totalFound - filtered,
          searchTruncated,
          remoteSessionsSkipped,
          warnings,
          ...(historyIssues ? { historyIssues } : {}),
          gapAnalysis: options.fillGaps ? gapAnalysis : undefined,
        },
        { startedAtMs },
      );
    } else {
      const title = options.fillGaps
        ? "SAMPLED SESSIONS FOR GAP-FILLING"
        : "SAMPLED SESSIONS FOR ANALYSIS";
      console.log(chalk.bold(title));
      for (const issue of historyIssues ?? []) console.log(chalk.yellow(issue));
      if (options.fillGaps) {
        const priorityCategories = gapAnalysis.gaps.critical
          .concat(gapAnalysis.gaps.underrepresented)
          .slice(0, 3);
        if (priorityCategories.length > 0) {
          console.log(chalk.dim(`(prioritized for: ${priorityCategories.join(", ")})`));
        } else {
          console.log(chalk.dim("(no gaps to fill - using diverse sampling)"));
        }
      }
      if (filtered > 0) {
        console.log(chalk.dim(`(${filtered} already-processed sessions filtered out)`));
      }
      for (const warning of warnings) console.log(chalk.yellow(warning));
      console.log("");

      if (sessions.length === 0) {
        console.log(chalk.yellow(searchTruncated
          ? "No unprocessed sessions in the sampled search pages. Narrow the search by workspace, agent, or days."
          : "No unprocessed sessions found."));
        if (progress.sessionsProcessed > 0) {
          console.log(chalk.dim(`You've analyzed ${progress.sessionsProcessed} sessions so far.`));
          console.log(
            chalk.dim(`Use --include-processed to see all sessions, or --reset to start over.`),
          );
        }
      } else {
        for (const s of sessions) {
          console.log(
            chalk.cyan(`${agentIconPrefix(s.agent)}[${s.agent}] ${s.workspace ? path.basename(s.workspace) : "unknown"}`),
          );
          console.log(chalk.dim(`  ${s.path}`));
          if (s.origin?.kind === "remote") console.log(chalk.dim(`  Source: ${s.origin.host} (${s.sourcePath})`));
          if (options.fillGaps && s.gapScore !== undefined && s.gapScore > 0) {
            const cats = s.matchedCategories?.join(", ") || "";
            console.log(chalk.magenta(`  Gap score: ${s.gapScore} (${cats})`));
          }
          if (s.snippet) console.log(chalk.gray(`  "${s.snippet.slice(0, 80)}..."`));
          console.log("");
        }
        console.log(chalk.dim(`\nTo read a session: ${cli} onboard read <path>`));
      }
    }
    return;
  }

  // Read session
  if (readPath !== undefined) {
    const remote = parseRemoteSessionReference(readPath);
    const progressFormat = options.json ? "json" : "text";
    const exportProgress = createProgress({
      message: "Exporting session...",
      format: progressFormat,
      stream: process.stderr,
    });
    exportProgress.update(0, "Exporting session...");
    const content = await exportSessionForAgent(readPath, config);
    if (!content) {
      exportProgress.fail("Failed to export session");
      // A remote read must never report success with an empty transcript or
      // suggest that the caller can proceed after a failed host/export check.
      if (remote) {
        reportError("Failed to read remote session", {
          code: ErrorCode.SESSION_NOT_FOUND,
          details: { sessionPath: readPath },
          hint: "Check remoteCass.enabled, the configured SSH target, and cass on that host.",
          json: options.json, command: options.template ? "onboard:read-template" : "onboard:read", startedAtMs,
        });
        return;
      }
    } else {
      exportProgress.complete("Session exported");
    }

    // Template mode: provide rich contextual output for agent extraction
    if (options.template) {
      if (!content) {
        reportError("Failed to read session", {
          code: ErrorCode.SESSION_NOT_FOUND,
          details: { sessionPath: readPath },
          json: options.json,
          command: options.template ? "onboard:read-template" : "onboard:read",
          startedAtMs,
        });
        return;
      }

      // Prefer the inventory's actual message count; a text export's line
      // count is only a fallback estimate, since messages may span lines.
      const lines = content.split("\n");
      const knownMessageCount = readSession?.messageCount;
      const messageCount = typeof knownMessageCount === "number" && knownMessageCount > 0
        ? knownMessageCount
        : lines.filter((l) => l.trim().length > 0).length;

      // Detect topics from session content (first ~5000 chars)
      const contentSnippet = content.slice(0, 5000);
      const topicHints = detectCategories(contentSnippet);

      // Find related rules using semantic search (if enabled)
      let relatedMatches: Array<{ bullet: PlaybookBullet; similarity: number }> = [];
      let relatedRulesMode: "semantic" | "keyword" = "keyword";
      const activeBullets = getActiveBullets(playbook);
      // Unset `semanticSearchEnabled` means "automatic" (#75) — resolve it,
      // and only pay for the probe when there is something to compare against.
      if (activeBullets.length > 0 && (await resolveSemanticEnabled(config)).enabled) {
        const relatedProgress = createProgress({
          message: "Searching for related rules...",
          format: progressFormat,
          stream: process.stderr,
        });
        relatedProgress.update(0, "Searching for related rules...");
        try {
          const matches = await findSimilarBulletsSemantic(contentSnippet, activeBullets, 5, {
            model: config.embeddingModel,
            config,
            workspace,
            repoRoot: ruleSources.repoRoot,
            signal: embeddingSignal,
          });
          relatedMatches = matches
            .filter((m) => m.similarity >= 0.3)
            .map((m) => ({
              bullet: m.bullet,
              similarity: Math.round(m.similarity * 100) / 100,
            }));
          // A successful semantic search with no matches is authoritative.
          relatedRulesMode = "semantic";
          relatedProgress.complete(`Found ${relatedMatches.length} related rule(s)`);
        } catch (error) {
          if (error instanceof RulePrivacyError) {
            relatedProgress.fail("Related-rule source policy could not be verified");
            throw error;
          }
          relatedProgress.complete("Using keyword search for related rules");
        }
      }
      if (relatedRulesMode === "keyword") {
        // The zero-setup workflow still needs to show existing rules so an
        // agent does not relearn them merely because embeddings are absent.
        // The playbook was already filtered for the selected workspace.
        relatedMatches = scoreBulletsKeyword(activeBullets, extractKeywords(contentSnippet, Infinity), config)
          .filter((bullet) => bullet.relevanceScore > 0 && bullet.relevanceScore >= config.minRelevanceScore)
          .slice(0, 5)
          .map((bullet) => ({
            bullet,
            similarity: Math.round(bullet.relevanceScore * 10) / 100,
          }));
      }
      const policy = { ...config.sanitization,
        extraPatterns: config.sanitization.enabled ? compileExtraPatterns(config.sanitization.extraPatterns) : [] };
      const { relatedRules, withheldRelatedRules } = projectRelatedRules(relatedMatches, ruleSources,
        text => sanitize(text, policy));

      // Generate suggested focus based on gaps and topics
      const suggestedFocus = generateSuggestedFocus(gapAnalysis, topicHints);

      const sessionWorkspace = sourceWorkspace ?? null;
      const workspaceName = sessionWorkspace ? path.basename(sessionWorkspace) : "unknown";
      const hintedAgent = canonicalAgentName(readSession?.agent);
      const agent = hintedAgent && hintedAgent !== "unknown" ? hintedAgent : extractAgentFromPath(readPath);

      const templateOutput = {
        metadata: {
          path: readPath,
          ...(remote ? { remote } : {}),
          agent,
          workspace: sessionWorkspace,
          workspaceName,
          messageCount,
          messageCountApproximate: !(typeof knownMessageCount === "number" && knownMessageCount > 0),
          topicHints,
        },
        context: {
          workspace,
          relatedRulesMode,
          relatedRules,
          withheldRelatedRules,
          ...(blockWarnings.length > 0 ? { warnings: blockWarnings.map(warning => sanitize(warning, policy)) } : {}),
          playbookGaps: {
            critical: gapAnalysis.gaps.critical,
            underrepresented: gapAnalysis.gaps.underrepresented,
          },
          suggestedFocus,
        },
        extractionFormat: {
          schema: {
            content: "string", category: "string", antiPattern: "boolean (optional)",
            scope: "global | workspace | language | framework | task (optional)",
            scopeKey: "string (required for language, framework, or task)",
          },
          applicability: "Omit scope and scopeKey for the destination default (global, or workspace with --repo). Named selectors must be nonempty and at most 1000 characters. Workspace scope requires --repo; workspace paths are not accepted in batch entries.",
          categories: [...RULE_CATEGORIES],
          examples: EXAMPLE_RULES,
          scopedExamples: SCOPED_EXAMPLE_RULES,
        },
        sessionContent: content,
      };

      if (options.json) {
        printJsonResult("onboard:read-template", templateOutput, { startedAtMs });
      } else {
        console.log(chalk.bold("SESSION ANALYSIS TEMPLATE"));
        console.log(chalk.dim(formatRule("─", { maxWidth: 60 })));
        console.log("");

        // Metadata
        console.log(chalk.bold("METADATA"));
        console.log(`  Path: ${options.read}`);
        console.log(`  Workspace: ${workspaceName}`);
        console.log(`  Project context: ${workspace}`);
        console.log(`  Messages: ~${messageCount}`);
        if (topicHints.length > 0) {
          console.log(`  Topics: ${topicHints.join(", ")}`);
        }
        console.log("");

        // Context
        console.log(chalk.bold("CONTEXT"));
        if (gapAnalysis.gaps.critical.length > 0) {
          console.log(chalk.red(`  Critical gaps: ${gapAnalysis.gaps.critical.join(", ")}`));
        }
        if (gapAnalysis.gaps.underrepresented.length > 0) {
          console.log(
            chalk.yellow(`  Low coverage: ${gapAnalysis.gaps.underrepresented.join(", ")}`),
          );
        }
        if (relatedRules.length > 0) {
          console.log(chalk.cyan("  Related rules:"));
          for (const r of relatedRules.slice(0, 3)) {
            console.log(chalk.dim(`    ${relatedRuleHeading(r)}`));
            console.log(
              chalk.dim(
                `    • "${r.content}" (${Math.round(r.similarity * 100)}%)`,
              ),
            );
          }
        }
        if (withheldRelatedRules > 0) {
          console.log(chalk.yellow(`  Withheld ${withheldRelatedRules} related rules whose exact instructions or applicability are unavailable or protected by source privacy.`));
        }
        console.log("");

        // Suggested focus
        console.log(chalk.bold("SUGGESTED FOCUS"));
        console.log(chalk.yellow(`  ${suggestedFocus}`));
        console.log("");

        // Session content
        console.log(chalk.bold("SESSION CONTENT"));
        console.log(chalk.dim("─".repeat(60)));
        console.log(content);
        console.log(chalk.dim("─".repeat(60)));
        console.log("");

        // Instructions
        console.log(chalk.bold("EXTRACTION INSTRUCTIONS"));
        console.log(chalk.dim("After analyzing, add rules using:"));
        console.log(chalk.cyan(`  ${cli} playbook add "Your rule" --category "category" --session /path/to/session.jsonl`));
        console.log(chalk.dim(`Or batch add via: ${cli} playbook add --file rules.json --session /path/to/session.jsonl`));
      }
      return;
    }

    // Standard read (non-template)
    if (options.json) {
      printJsonResult(
        "onboard:read",
        {
          workspace,
          status,
          step: "read",
          sessionPath: readPath,
          ...(remote ? { remote } : {}),
          sessionContent: content,
          extractionPrompt: getExtractionPrompt(),
        },
        { startedAtMs },
      );
    } else {
      if (content) {
        console.log(chalk.bold(`SESSION: ${options.read}`));
        console.log(chalk.dim("─".repeat(60)));
        console.log(content);
        console.log(chalk.dim("─".repeat(60)));
        console.log("");
        console.log(chalk.yellow("Now analyze this session and extract rules using:"));
        console.log(chalk.cyan(`  ${cli} playbook add "Your rule" --category "category" --session /path/to/session.jsonl`));
        console.log("");
        console.log(chalk.dim(`For extraction guidance: ${cli} onboard prompt`));
        console.log(chalk.dim(`For rich context: ${cli} onboard read <path> --template`));
      } else {
        console.error(chalk.red(`Failed to read session: ${options.read}`));
      }
    }
    return;
  }

  // Show extraction prompt
  if (options.prompt) {
    if (options.json) {
      printJsonResult(
        "onboard:prompt",
        {
          status,
          step: "prompt",
          extractionPrompt: getExtractionPrompt(),
          categories: [...RULE_CATEGORIES],
          examples: EXAMPLE_RULES,
        },
        { startedAtMs },
      );
    } else {
      console.log(getExtractionPrompt());
    }
    return;
  }

  // Guided mode (default)
  if (options.json) {
    printJsonResult("onboard:guided", getGuidedOnboardingJson(cli, status, workspace), { startedAtMs });
  } else {
    const colored = getGuidedOnboardingText(cli, status, workspace)
      .replace(/^# (.+)$/gm, chalk.bold.blue("# $1"))
      .replace(/^## (.+)$/gm, chalk.bold.cyan("## $1"))
      .replace(/^### (.+)$/gm, chalk.bold("### $1"))
      .replace(/\*\*([^*]+)\*\*/g, chalk.bold("$1"));
    console.log(colored);
  }
}
