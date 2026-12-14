import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import { safeCassSearchWithDegraded } from "../cass.js";
import { findBulletConflicts } from "../curate.js";
import { searchDiaries } from "../diary.js";
import { getSanitizeConfig, loadConfig } from "../config.js";
import { captureHistoryPolicyWorkspaces } from "../history-evidence.js";
import { createRuleRedactor, redactConflictForDisplay, resolveRuleSanitization, RulePrivacyError } from "../rule-privacy.js";
import { withLock } from "../lock.js";
import {
  agentIconPrefix,
  formatRule,
  formatTipPrefix,
  getOutputStyle,
  iconPrefix,
  wrapText,
} from "../output.js";
import { feedbackDefinitionHash, formatRuleScope, getActiveBullets, groupRulesAndPitfalls, isAntiPattern, loadMergedPlaybookWithSources, type MergedPlaybookWithSources, ruleWorkspace } from "../playbook.js";
import { createProgress, type ProgressReporter } from "../progress.js";
import { sanitize, sanitizeWithBoundaries } from "../sanitize.js";
import { getEffectiveScore, getFeedbackMultiplier } from "../scoring.js";
import {
  cosineSimilarity,
  createEmbeddingDeadline,
  isValidEmbedding,
  prepareQueryEmbeddings,
  resolveSemanticEnabled,
} from "../semantic.js";
import { findContextTrauma } from "../trauma.js";
import { workspaceMatches } from "../workspace.js";
import {
  type CassSearchHit,
  type Config,
  type ContextBullet,
  type ContextResult,
  ErrorCode,
  type PlaybookBullet,
  type ScoredBullet,
} from "../types.js";
import {
  atomicWrite,
  cassSearchCommand,
  checkDeprecatedPatterns,
  ensureDir,
  expandPath,
  extractBulletReasoning,
  extractKeywords,
  fileExists,
  formatLastHelpful,
  generateSuggestedQueries,
  getCliName,
  isJsonOutput,
  isToonOutput,
  normalizeSearchPointer,
  printStructuredResult,
  readStdinText,
  reportError,
  resolveGlobalDir,
  resolveRepoDir,
  scoreLexicalRelevance,
  truncateWithIndicator,
  validateNonEmptyString,
  validateOneOf,
  validatePositiveInt,
  warn,
} from "../utils.js";

const MAX_CASS_HISTORY_QUERY_TERMS = 8;
// Fallback only; the effective budget is config.cassHistoryTimeoutSeconds (#78).
const DEFAULT_CASS_HISTORY_TIMEOUT_SECONDS = 20;
const PATHOLOGICAL_CASS_QUERY_TOKEN = /^(?:bd|br)-[a-z0-9]+(?:[.-][a-z0-9]+)+$/i;

/**
 * Resolve the effective workspace path for filtering workspace-scoped bullets.
 *
 * Workspace-scoped bullets store their `workspace` field as an absolute path
 * and are matched with `bulletAppliesToWorkspace`. To make repo-local rules visible:
 *  - default to the current working directory when no workspace is provided, so
 *    running `cm context` inside a repo surfaces that repo's rules; and
 *  - canonicalize any provided value (expand `~`, resolve `.`/relative paths and
 *    symlinks) to an absolute path so the documented `--workspace .` matches.
 *
 * Returns the canonicalized absolute path, or `undefined` only if even cwd
 * cannot be resolved (which should never happen in practice).
 */
export function resolveWorkspaceFilter(workspace?: string): string | undefined {
  const raw =
    typeof workspace === "string" && workspace.trim() !== "" ? workspace.trim() : process.cwd();
  // Expand ~ first, then resolve relative segments against cwd.
  const expanded = expandPath(raw);
  let resolved: string;
  try {
    resolved = path.resolve(expanded);
  } catch {
    return undefined;
  }
  // Best-effort symlink canonicalization so a symlinked repo path still matches
  // a stored real path (and vice versa). Falls back to the resolved path when
  // the directory does not exist yet.
  try {
    return fsSync.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Should a bullet be offered in `effectiveWorkspace`?
 *
 * Non-workspace scopes always apply. A `scope: workspace` bullet applies when
 * the working directory is its workspace or below it, with linked git
 * worktrees mapped onto the main worktree (#81). A workspace-scoped bullet
 * from the repo playbook may omit `workspace` (so the file stays portable
 * across clones); it is scoped to the repository that playbook belongs to.
 */
export function bulletAppliesToWorkspace(
  bullet: PlaybookBullet,
  effectiveWorkspace: string | undefined,
  repo?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): boolean {
  if (bullet.scope !== "workspace") return true;
  if (!effectiveWorkspace) return false;
  const scopeDir = ruleWorkspace(bullet, repo);
  if (!scopeDir) return false;
  return workspaceMatches(scopeDir, effectiveWorkspace);
}

/** Explicit applicability selectors; omitted selectors leave that scope open. */
export interface NamedScopeFilters {
  language?: string;
  framework?: string;
  taskType?: string;
}

export function parseNamedScopeFilters(input: NamedScopeFilters): NamedScopeFilters {
  const filters: NamedScopeFilters = {};
  for (const key of ["language", "framework", "taskType"] as const) {
    const checked = validateNonEmptyString(input[key], key, { allowUndefined: true, trim: true });
    if (!checked.ok) throw new Error(checked.message);
    if (checked.value !== undefined) filters[key] = checked.value;
  }
  return filters;
}

export function bulletAppliesToNamedScopes(bullet: PlaybookBullet, filters: NamedScopeFilters): boolean {
  const selector = bullet.scope === "language" ? filters.language
    : bullet.scope === "framework" ? filters.framework
    : bullet.scope === "task" ? filters.taskType
    : undefined;
  return selector === undefined || bullet.scopeKey?.trim() === selector;
}

/**
 * ReDoS-safe matcher for deprecated patterns.
 * Supports both literal substring patterns and regex-like patterns.
 */
function safeDeprecatedPatternMatcher(pattern: string): (text: string) => boolean {
  if (!pattern) return () => false;

  const wrappedRegex = pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2;
  const looksLikeRegex = /\\/.test(pattern) || /[()[\]|?*+^$]/.test(pattern);
  const body = wrappedRegex ? pattern.slice(1, -1) : pattern;

  if (!wrappedRegex && !looksLikeRegex) {
    const needle = pattern.toLowerCase();
    return (text: string) => text.toLowerCase().includes(needle);
  }

  // ReDoS protection
  if (body.length > 256) {
    warn(`[context] Skipped excessively long deprecated pattern regex: ${pattern}`);
    return () => false;
  }
  if (/\([^)]*[*+][^)]*\)[*+?]/.test(body)) {
    warn(`[context] Skipped potentially unsafe deprecated pattern regex: ${pattern}`);
    return () => false;
  }

  try {
    const regex = new RegExp(body, "i");
    return (text: string) => regex.test(text);
  } catch {
    warn(`[context] Invalid deprecated pattern regex: ${pattern}`);
    return () => false;
  }
}

// ============================================================================
// buildContextResult - Assemble final ContextResult output
// ============================================================================

/**
 * Project a scored bullet onto what `cm context` returns (see ContextBulletSchema):
 * no feedback-event log, source-session list or embedding.
 */
export function toContextBullet(
  b: ScoredBullet,
  redact: (text: string) => string = text => text,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): ContextBullet {
  const negative = isAntiPattern(b);
  const workspace = ruleWorkspace(b, sources) ?? b.workspace;
  return {
    id: b.id,
    scope: b.scope,
    ...(b.scopeKey ? { scopeKey: redact(b.scopeKey) } : {}),
    ...(workspace ? { workspace: redact(workspace) } : {}),
    category: redact(b.category),
    content: redact(b.content),
    type: negative ? "anti-pattern" : "rule",
    isNegative: negative,
    kind: b.kind,
    state: b.state,
    maturity: b.maturity,
    ...(b.pinned ? { pinned: true } : {}),
    tags: (b.tags ?? []).map(redact),
    helpfulCount: b.helpfulCount ?? 0,
    harmfulCount: b.harmfulCount ?? 0,
    ...(b.searchPointer ? { searchPointer: redact(b.searchPointer) } : {}),
    relevanceScore: roundScore(b.relevanceScore),
    effectiveScore: roundScore(b.effectiveScore),
    ...(b.finalScore !== undefined ? { finalScore: roundScore(b.finalScore) } : {}),
    lastHelpful: formatLastHelpful(b),
    reasoning: extractBulletReasoning(b, redact),
  };
}

/** Apply source policy only to the display projection, keeping identities and ranking intact. */
function redactContextResult(result: ContextResult, redact: (text: string) => string): ContextResult {
  const redactDegraded = <T extends { message?: string; suggestedFix?: string[] }>(value: T): T => ({
    ...value,
    ...(value.message !== undefined ? { message: redact(value.message) } : {}),
    ...(value.suggestedFix ? { suggestedFix: value.suggestedFix.map(redact) } : {}),
  });
  return {
    ...result,
    task: redact(result.task),
    deprecatedWarnings: result.deprecatedWarnings.map(redact),
    suggestedCassQueries: result.suggestedCassQueries.map(redact),
    ...(result.conflicts ? { conflicts: result.conflicts.map(conflict => ({
      ...conflict, reason: redact(conflict.reason),
    })) } : {}),
    ...(result.semanticError !== undefined ? { semanticError: redact(result.semanticError) } : {}),
    ...(result.semanticNotice !== undefined ? { semanticNotice: redact(result.semanticNotice) } : {}),
    ...(result.formattedPrompt !== undefined ? { formattedPrompt: redact(result.formattedPrompt) } : {}),
    ...(result.traumaWarning ? { traumaWarning: {
      pattern: redact(result.traumaWarning.pattern),
      reason: redact(result.traumaWarning.reason),
      reference: redact(result.traumaWarning.reference),
    } } : {}),
    ...(result.degraded ? { degraded: {
      ...result.degraded,
      ...(result.degraded.cass ? { cass: redactDegraded(result.degraded.cass) } : {}),
      ...(result.degraded.remoteCass ? { remoteCass: result.degraded.remoteCass.map(redactDegraded) } : {}),
    } } : {}),
  };
}

function roundScore(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

/** ~4 chars per token, the same estimate `--stats` uses. */
function estimateTokensOf(value: unknown): number {
  return Math.ceil(JSON.stringify(value).length / 4);
}

export interface ContextSelectionOptions {
  maxBullets: number;
  /** Absolute relevance floor (config.minRelevanceScore). */
  minRelevance: number;
  /** Relative floor as a fraction of the best relevance (config.minRelativeRelevance). */
  minRelativeRelevance: number;
  /** Approximate token budget for the selected bullets; 0 = unlimited. */
  tokenBudget: number;
}

export interface ContextSelectionStats {
  candidates: number;
  returned: number;
  droppedByRelevance: number;
  droppedByLimit: number;
  droppedByTokenBudget: number;
  tokenBudget: number;
  estimatedTokens: number;
}

/**
 * Choose which ranked bullets go into a context result (#89).
 *
 * `scored` must already be sorted best-first. Bullets below the absolute
 * relevance floor, or below `minRelativeRelevance` × the best bullet's
 * relevance, are dropped; then at most `maxBullets` are kept, in rank order,
 * while their compact projection fits the token budget. The top bullet is
 * always kept even if it alone exceeds the budget, so a tiny budget degrades
 * to "the single best rule" rather than to nothing.
 */
export function selectContextBullets(
  scored: ScoredBullet[],
  options: ContextSelectionOptions,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): { selected: ScoredBullet[]; stats: ContextSelectionStats } {
  const maxBullets =
    Number.isFinite(options.maxBullets) && options.maxBullets >= 0 ? options.maxBullets : 10;
  const tokenBudget =
    Number.isFinite(options.tokenBudget) && options.tokenBudget > 0 ? options.tokenBudget : 0;
  const minRelevance = Number.isFinite(options.minRelevance) ? options.minRelevance : 0;
  const relative = Number.isFinite(options.minRelativeRelevance)
    ? Math.min(1, Math.max(0, options.minRelativeRelevance))
    : 0;

  const aboveFloor = scored.filter((b) => (b.relevanceScore ?? 0) >= minRelevance);
  const bestRelevance = aboveFloor.reduce((max, b) => Math.max(max, b.relevanceScore ?? 0), 0);
  const relevant = aboveFloor.filter(
    (b) => (b.relevanceScore ?? 0) >= bestRelevance * relative,
  );

  const capped = relevant.slice(0, maxBullets);
  const selected: ScoredBullet[] = [];
  let estimatedTokens = 0;
  let droppedByTokenBudget = 0;
  for (const b of capped) {
    const cost = estimateTokensOf(toContextBullet(b, undefined, sources));
    if (tokenBudget > 0 && selected.length > 0 && estimatedTokens + cost > tokenBudget) {
      droppedByTokenBudget = capped.length - selected.length;
      break;
    }
    selected.push(b);
    estimatedTokens += cost;
  }

  return {
    selected,
    stats: {
      candidates: scored.length,
      returned: selected.length,
      droppedByRelevance: scored.length - relevant.length,
      droppedByLimit: relevant.length - capped.length,
      droppedByTokenBudget,
      tokenBudget,
      estimatedTokens,
    },
  };
}

/**
 * Contradicting pairs among the bullets being returned together, so an agent
 * is told when it is handed opposing advice instead of silently picking one.
 */
export function conflictsAmong(
  bullets: ScoredBullet[],
  sources?: MergedPlaybookWithSources,
  redact: (text: string) => string = text => text,
): NonNullable<ContextResult["conflicts"]> {
  return findBulletConflicts(bullets, sources).map(pair => ({
    ids: [pair.a.id, pair.b.id],
    reason: redactConflictForDisplay(pair, redact).reason,
  }));
}

function conflictWarning(c: { ids: string[]; reason: string }): string {
  const cli = getCliName();
  return `Rules ${c.ids[0]} and ${c.ids[1]} may contradict each other (${c.reason}). Follow the one that fits this task; resolve with '${cli} playbook conflicts'.`;
}

/**
 * Build the final ContextResult from gathered components.
 */
export function buildContextResult(
  task: string,
  rules: ScoredBullet[],
  antiPatterns: ScoredBullet[],
  history: CassSearchHit[],
  warnings: string[],
  suggestedQueries: string[],
  limits: { maxBullets: number; maxHistory: number },
  redact: (text: string) => string = text => text,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): ContextResult {
  // Apply size limits
  const maxBullets =
    Number.isFinite(limits.maxBullets) && limits.maxBullets >= 0 ? limits.maxBullets : 10;
  const maxHistory =
    Number.isFinite(limits.maxHistory) && limits.maxHistory >= 0 ? limits.maxHistory : 10;

  const relevantBullets = rules.slice(0, maxBullets).map(bullet => toContextBullet(bullet, redact, sources));
  const transformedAntiPatterns = antiPatterns.slice(0, maxBullets).map(bullet => toContextBullet(bullet, redact, sources));

  // Transform history snippets - simplify structure, truncate long snippets
  const historySnippets = history.slice(0, maxHistory).map((h) => ({
    ...h,
    snippet: truncateWithIndicator(redact(h.snippet).trim().replace(/\n/g, " "), 300),
    ...(h.title !== undefined ? { title: redact(h.title) } : {}),
  }));

  return {
    task,
    relevantBullets,
    antiPatterns: transformedAntiPatterns,
    historySnippets,
    deprecatedWarnings: warnings,
    suggestedCassQueries: suggestedQueries,
  };
}

function isSafeCassHistoryKeyword(token: string): boolean {
  const normalized = token.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (/^\p{N}+$/u.test(normalized)) {
    return false;
  }
  if (PATHOLOGICAL_CASS_QUERY_TOKEN.test(normalized)) {
    return false;
  }
  if (/[./\\]/.test(normalized)) {
    return false;
  }
  return true;
}

export function buildCassHistoryQuery(
  task: string,
  maxTerms = MAX_CASS_HISTORY_QUERY_TERMS,
): string {
  const keywords = extractKeywords(task)
    .filter(isSafeCassHistoryKeyword)
    .slice(0, Math.max(1, maxTerms));

  if (keywords.length === 0) {
    return "";
  }

  if (keywords.length === 1) {
    return keywords[0];
  }

  return keywords.join(" OR ");
}

export interface ContextFlags extends NamedScopeFilters {
  json?: boolean;
  limit?: number;
  top?: number;
  minScore?: number;
  history?: number;
  historySource?: "auto" | "cass" | "diary";
  days?: number;
  workspace?: string;
  format?: "json" | "markdown" | "toon";
  stats?: boolean;
  logContext?: boolean;
  session?: string;
  /** Approximate token budget for returned bullets; overrides config.contextTokenBudget. 0 = unlimited. */
  maxTokens?: number;
}

export interface ContextComputation {
  result: ContextResult;
  rules: ContextBullet[];
  antiPatterns: ContextBullet[];
  cassHits: CassSearchHit[];
  warnings: string[];
  suggestedQueries: string[];
  /** True when a history limit of 0 skipped the cass search. */
  historySkipped: boolean;
}

export type ContextProgressEvent =
  | {
      phase: "semantic_embeddings";
      kind: "start" | "progress" | "done";
      current: number;
      total: number;
      reused: number;
      computed: number;
      skipped: number;
      message: string;
    }
  | { phase: "cass_search"; kind: "start" | "done"; message: string };

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

export interface ScoreBulletsMeta {
  /** Mode actually used: "semantic" when query+bullet embeddings were loaded, else "keyword". */
  semanticMode: "semantic" | "keyword";
  /** If the user asked for semantic but we fell back, this holds the underlying error message. */
  semanticError?: string;
  /**
   * Why semantic search never ran in *automatic* mode (`semanticSearchEnabled`
   * unset, backend not ready offline). Mutually exclusive with
   * `semanticError`, which only ever describes a failure of a run we attempted.
   */
  semanticNotice?: string;
}

export async function scoreBulletsEnhanced(
  bullets: PlaybookBullet[],
  task: string,
  keywords: string[],
  config: Config,
  options: {
    json?: boolean;
    workspace?: string;
    repoRoot?: string | null;
    signal?: AbortSignal;
    queryEmbedding?: number[];
    skipEmbeddingLoad?: boolean;
    onSemanticProgress?: (event: {
      phase: "start" | "progress" | "done";
      current: number;
      total: number;
      reused: number;
      computed: number;
      skipped: number;
      message: string;
    }) => void;
    /** Optional out-param: receives which scoring mode ran + why it degraded. */
    meta?: ScoreBulletsMeta;
  } = {},
): Promise<ScoredBullet[]> {
  if (options.meta) {
    options.meta.semanticMode = "keyword";
    delete options.meta.semanticError;
    delete options.meta.semanticNotice;
  }
  if (bullets.length === 0) {
    return [];
  }

  const embeddingModel =
    typeof config.embeddingModel === "string" && config.embeddingModel.trim() !== ""
      ? config.embeddingModel.trim()
      : undefined;
  // Never read `semanticSearchEnabled` by truthiness: unset means "automatic"
  // (#75), which only the resolver can settle (it probes backend readiness).
  const semanticStatus = await resolveSemanticEnabled(config, { signal: options.signal });
  const semanticEnabled = semanticStatus.enabled;

  const semanticWeight = clamp01(
    typeof config.semanticWeight === "number" ? config.semanticWeight : 0.6,
  );

  let queryEmbedding: number[] | null = null;
  let semanticError: string | undefined;
  let comparableEmbeddings = 0;
  const useSemantic = semanticEnabled && semanticWeight > 0;
  if (useSemantic) {
    try {
      queryEmbedding = await prepareQueryEmbeddings(task, bullets, {
        model: embeddingModel, config, queryEmbedding: options.queryEmbedding,
        ensureEmbeddings: !options.skipEmbeddingLoad, onProgress: options.onSemanticProgress,
        workspace: options.workspace, repoRoot: options.repoRoot, signal: options.signal,
      });
      comparableEmbeddings = bullets.filter((bullet) =>
        isValidEmbedding(bullet.embedding, queryEmbedding!.length),
      ).length;
      if (comparableEmbeddings === 0) {
        throw new Error(
          `No usable rule embeddings match the query embedding (${queryEmbedding.length} dimensions)`,
        );
      }
    } catch (err: any) {
      if (err instanceof RulePrivacyError) throw err;
      // Best-effort: ensure any pending progress UI is finalized to avoid stray spinners/logs.
      try {
        options.onSemanticProgress?.({
          phase: "done",
          current: bullets.length,
          total: bullets.length,
          reused: 0,
          computed: 0,
          skipped: bullets.length,
          message: "Semantic embeddings unavailable; using keyword-only scoring",
        });
      } catch {
        // ignore
      }
      queryEmbedding = null;
      semanticError = err?.message ? String(err.message) : String(err);
      // ALWAYS warn (not just in human output). Silent fallback hid a
      // major runtime regression in v0.2.5 (standalone binary WASM init
      // failures). Stderr warnings don't pollute JSON stdout.
      warn(
        `[context] Semantic search unavailable; using keyword-only scoring. ${semanticError || ""}`.trim(),
      );
    }
  }

  // Record which mode we actually ran.
  if (options.meta) {
    const ran =
      useSemantic && queryEmbedding && comparableEmbeddings > 0
        ? ("semantic" as const)
        : ("keyword" as const);
    options.meta.semanticMode = ran;
    if (useSemantic && ran === "keyword") {
      options.meta.semanticError =
        semanticError || "Semantic search requested but no query embedding produced";
    } else if (semanticStatus.posture === "auto-off") {
      // Nobody asked for semantic search, so this is not an error — but it
      // must still be visible, or "keyword-only" looks like a deliberate
      // choice the user never made (#75).
      options.meta.semanticNotice = semanticStatus.enableHint
        ? `${semanticStatus.reason}. ${semanticStatus.enableHint}`
        : semanticStatus.reason;
    }
  }

  const keywordScores = scoreLexicalRelevance(bullets, keywords);
  const scored: ScoredBullet[] = bullets.map((b) => {
    const keywordScore = keywordScores.get(b.id) ?? 0;

    const hasSemantic =
      useSemantic &&
      queryEmbedding !== null &&
      isValidEmbedding(b.embedding, queryEmbedding.length);

    const semanticSimilarity = hasSemantic
      ? Math.max(0, cosineSimilarity(queryEmbedding!, b.embedding!))
      : 0;
    const semanticScore = semanticSimilarity * 10;

    const w = hasSemantic ? semanticWeight : 0;
    const relevanceScore = keywordScore * (1 - w) + semanticScore * w;
    return {
      ...b,
      relevanceScore,
      effectiveScore: getEffectiveScore(b, config),
      // Relevance decides what is retrieved; the track record only reorders
      // it within a bounded band (#89).
      finalScore: relevanceScore * getFeedbackMultiplier(b, config),
    };
  });

  return sortScoredBullets(scored);
}

/**
 * Keyword-only scoring (no embeddings), for paths that must not touch the
 * semantic backend. Same scale and ranking rule as `scoreBulletsEnhanced`.
 */
export function scoreBulletsKeyword(
  bullets: PlaybookBullet[],
  keywords: string[],
  config: Config,
): ScoredBullet[] {
  const keywordScores = scoreLexicalRelevance(bullets, keywords);
  return sortScoredBullets(
    bullets.map((b) => {
      const relevanceScore = keywordScores.get(b.id) ?? 0;
      return {
        ...b,
        relevanceScore,
        effectiveScore: getEffectiveScore(b, config),
        finalScore: relevanceScore * getFeedbackMultiplier(b, config),
      };
    }),
  );
}

/** finalScore descending; relevance, then id, as deterministic tie-breakers. */
function sortScoredBullets(scored: ScoredBullet[]): ScoredBullet[] {
  return scored.sort((a, b) => {
    const scoreDiff = (b.finalScore ?? 0) - (a.finalScore ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    const relDiff = (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0);
    if (relDiff !== 0) return relDiff;
    return a.id.localeCompare(b.id);
  });
}

export function parseContextFilters(flags: ContextFlags): NamedScopeFilters & Pick<ContextFlags, "minScore" | "historySource"> {
  const source = validateOneOf(flags.historySource, "historySource", ["auto", "cass", "diary"] as const, {
    allowUndefined: true, caseInsensitive: true,
  });
  if (!source.ok) throw new Error(source.message);
  if (flags.minScore !== undefined &&
      (!Number.isFinite(flags.minScore) || flags.minScore < 0 || flags.minScore > 10)) {
    throw new Error("--min-score must be a finite number between 0 and 10.");
  }
  return { ...parseNamedScopeFilters(flags), minScore: flags.minScore, historySource: source.value };
}

function contextSelectionOptions(
  config: Config,
  flags: Pick<ContextFlags, "limit" | "top" | "maxTokens" | "minScore">,
): ContextSelectionOptions {
  return {
    maxBullets: flags.limit ?? flags.top ?? config.maxBulletsInContext,
    minRelevance: flags.minScore ?? config.minRelevanceScore,
    minRelativeRelevance: config.minRelativeRelevance,
    tokenBudget: flags.maxTokens ?? config.contextTokenBudget,
  };
}

async function lookupTraumaWarning(
  task: string,
  workspace: string | undefined,
  warnings: string[],
  config: Config,
): Promise<ContextResult["traumaWarning"]> {
  const traumaWarnings: string[] = [];
  const sanitizeConfig = getSanitizeConfig(config);
  try {
    const match = await findContextTrauma(task, workspace, traumaWarnings);
    // Match the original pattern, then sanitize details before returning them
    // to an agent or the CLI's early stderr warning.
    if (match) return {
      pattern: sanitize(match.pattern, sanitizeConfig),
      reason: sanitize(
        match.trigger_event.human_message || "You previously caused a catastrophe with this pattern.",
        sanitizeConfig,
      ),
      reference: sanitize(match.trigger_event.session_path, sanitizeConfig),
    };
  } catch (error) {
    traumaWarnings.push(`Could not check active trauma warnings: ${error instanceof Error ? error.message : "lookup failed"}`);
  } finally {
    warnings.push(...traumaWarnings.map(warning => sanitize(warning, sanitizeConfig)));
  }
  return undefined;
}

/**
 * Programmatic context builder (no console output).
 */
export async function generateContextResult(
  task: string,
  flags: ContextFlags,
  options: {
    /** Preserve complete CLI input for privacy matching while ranking the normalized task. */
    originalTask?: string;
    /** Preserve the complete selector for privacy matching before normalization. */
    originalWorkspace?: string;
    /** Prompt hooks must finish locally without probing or invoking an embedding backend. */
    promptHook?: boolean;
    /** Cancel embedding work without losing deterministic rules or local history. */
    signal?: AbortSignal;
    onProgress?: (event: ContextProgressEvent) => void;
    onTraumaWarning?: (warning: NonNullable<ContextResult["traumaWarning"]>) => void;
  } = {},
): Promise<ContextComputation> {
  const filters = parseContextFilters(flags);
  const privacyTask = options.originalTask ?? task;
  const privacyWorkspace = options.originalWorkspace ?? flags.workspace;

  // Default workspace to cwd and canonicalize so repo-local (workspace-scoped)
  // rules surface automatically, and `--workspace .`/relative paths match the
  // absolute paths stored on bullets.
  const effectiveWorkspace = resolveWorkspaceFilter(flags.workspace);
  const warnings: string[] = [];
  const config = await loadConfig({}, { cwd: effectiveWorkspace });
  const traumaWarning = await lookupTraumaWarning(task, effectiveWorkspace, warnings, config);
  if (traumaWarning) options.onTraumaWarning?.(traumaWarning);

  // The repo playbook comes from the workspace being asked about, not from
  // wherever this process happens to run (matters for `cm serve`, #81).
  const applies = (bullet: PlaybookBullet, sources: MergedPlaybookWithSources) =>
    bulletAppliesToWorkspace(bullet, effectiveWorkspace, sources) && bulletAppliesToNamedScopes(bullet, filters);
  // Prompt hooks have a deliberately local, lexical-only retrieval budget.
  const retrievalConfig = options.promptHook ? { ...config, semanticSearchEnabled: false } : config;
  const embeddingSignal = createEmbeddingDeadline(retrievalConfig, options.signal);
  const sources = await loadMergedPlaybookWithSources(
    retrievalConfig,
    { cwd: effectiveWorkspace,
      ...((flags.limit ?? flags.top ?? config.maxBulletsInContext) > 0
        ? { semanticBlocks: { applies, signal: embeddingSignal } } : {}),
    },
  );
  warnings.push(...sources.blockWarnings);
  const playbook = sources.playbook;

  const keywords = extractKeywords(task, Infinity);

  const activeBullets = getActiveBullets(playbook).filter(bullet => applies(bullet, sources));

  const selectionOptions = contextSelectionOptions(config, flags);
  if (options.promptHook) selectionOptions.maxBullets = Math.max(0, Math.min(selectionOptions.maxBullets, 5));
  const scoringMeta: ScoreBulletsMeta = { semanticMode: "keyword" };
  const scoredBullets = selectionOptions.maxBullets === 0 ? [] : options.promptHook
    ? scoreBulletsKeyword(activeBullets, keywords, config)
    : await scoreBulletsEnhanced(activeBullets, privacyTask, keywords, config, {
    json: flags.json,
    workspace: effectiveWorkspace,
    repoRoot: sources.repoRoot,
    meta: scoringMeta,
    signal: embeddingSignal,
    onSemanticProgress: options.onProgress
      ? (event) =>
          options.onProgress?.({
            phase: "semantic_embeddings",
            kind: event.phase,
            current: event.current,
            total: event.total,
            reused: event.reused,
            computed: event.computed,
            skipped: event.skipped,
            message: event.message,
          })
      : undefined,
  });

  const { selected: topBullets, stats: selectionStats } = selectContextBullets(
    scoredBullets,
    selectionOptions,
    sources,
  );
  if (selectionOptions.maxBullets === 0) {
    selectionStats.candidates = activeBullets.length;
    selectionStats.droppedByLimit = activeBullets.length;
  }

  const policyWorkspaces = new Map<string, string>([[process.cwd(), process.cwd()]]);
  if (effectiveWorkspace) policyWorkspaces.set(effectiveWorkspace, effectiveWorkspace);
  const hitPolicies = new Map<CassSearchHit, { addresses: Map<string, string>; redact: (value: string) => string }>();
  const policy = await resolveRuleSanitization(topBullets, config, {
    workspace: effectiveWorkspace,
    repoRoot: sources.repoRoot,
    policyWorkspaces,
  });
  const redact = (text: string) => sanitize(text, policy);
  const { rules, antiPatterns } = groupRulesAndPitfalls(topBullets);

  let cassHits: CassSearchHit[] = [];
  let degraded: ContextResult["degraded"] | undefined;

  // A history limit of 0 asks for rules only. Skip the cass search, and its
  // availability probe, instead of running it and discarding the hits: on a
  // large archive the search dominates the runtime.
  const historyLimit = flags.history ?? config.maxHistoryInContext;
  const historySkipped = historyLimit === 0;
  if (!historySkipped && flags.historySource !== "diary") {
    // The same query goes to every configured archive. Apply the current
    // policies to the complete task before tokenization changes its spelling.
    const publicTask = sanitizeWithBoundaries(privacyTask, [], policy, "search").text;
    const cassQuery = buildCassHistoryQuery(publicTask);
    options.onProgress?.({ phase: "cass_search", kind: "start", message: "Searching history..." });
    const cassResult = await safeCassSearchWithDegraded(
      cassQuery,
      {
        limit: historyLimit,
        onHitPolicy: (hit, addresses, redact) => hitPolicies.set(hit, { addresses, redact }),
        days: flags.days ?? config.historyLookbackDays,
        // Local history uses the same physical path as rules. SSH keeps the
        // operator's selector in the remote archive's namespace. Retain the
        // complete original spelling for privacy checks before normalization.
        workspace: flags.workspace,
        localWorkspace: flags.workspace ? effectiveWorkspace : undefined,
        originalSearchValues: privacyWorkspace === undefined ? [] : [privacyWorkspace],
        timeout: config.cassHistoryTimeoutSeconds ?? DEFAULT_CASS_HISTORY_TIMEOUT_SECONDS,
      },
      config.cassPath,
      { ...config, sanitization: policy },
    );
    options.onProgress?.({ phase: "cass_search", kind: "done", message: "History search complete" });
    cassHits = cassResult.hits.slice(0, historyLimit);
    if (cassResult.degraded || cassResult.remoteDegraded) {
      degraded = {
        cass: cassResult.degraded,
        remoteCass: cassResult.remoteDegraded,
      };
    }
  }

  // Never substitute summaries for an empty but successful search or an
  // incomplete privacy check. Leave original message coordinates untouched.
  let diary: ContextResult["diary"];
  const offline = degraded?.cass && !degraded.cass.available && cassHits.length === 0 &&
    ["NOT_FOUND", "INDEX_MISSING", "FTS_TABLE_MISSING", "TIMEOUT"].includes(degraded.cass.reason);
  if (!historySkipped && (flags.historySource === "diary" || (flags.historySource !== "cass" && offline))) {
    try {
      if (!effectiveWorkspace) throw new Error("Missing local workspace");
      const { hits, partial } = await searchDiaries(privacyTask, { ...config, sanitization: policy }, {
        workspace: effectiveWorkspace, limit: historyLimit, days: flags.days ?? config.historyLookbackDays,
        policyWorkspaces,
      });
      // Search cursors are bound to the complete retrieval request. A context
      // briefing uses its own combined rule-source policies, so callers start
      // a dedicated memory_search request when they need paginated discovery.
      diary = { hits, partial };
      if (diary.partial) warnings.push("Diary search covered only part of the local session summaries.");
    } catch {
      diary = { hits: [], partial: true, unavailable: true };
      warnings.push("Local diary search unavailable. Check diary storage and source privacy settings.");
    }
  }
  const historyWarnings = checkDeprecatedPatterns(cassHits, playbook.deprecatedPatterns);
  warnings.push(...historyWarnings);
  const conflicts = conflictsAmong(topBullets, sources, redact);
  warnings.push(...conflicts.map(conflictWarning));

  for (const pattern of playbook.deprecatedPatterns) {
    // Use safeDeprecatedPatternMatcher for ReDoS-safe regex matching
    const matches = safeDeprecatedPatternMatcher(pattern.pattern);
    if (matches(task)) {
      const reason = pattern.reason ? ` (Reason: ${pattern.reason})` : "";
      const replacement = pattern.replacement ? ` - use ${pattern.replacement} instead` : "";
      warnings.push(`Task matches deprecated pattern "${pattern.pattern}"${replacement}${reason}`);
    }
  }

  // Keep suggestedCassQueries semantically pure: only search queries, no remediation
  // Remediation commands (cm doctor, cass health, etc.) are in degraded.cass.suggestedFix
  // The top rules' search pointers lead straight to the sessions that taught
  // them, so they come first; task-derived queries fill the rest.
  const pointerQueries = topBullets
    .map((b) => normalizeSearchPointer(redact(b.searchPointer ?? "")))
    .filter((q) => q !== "")
    .slice(0, 2)
    .map((q) => cassSearchCommand(q, config.historyLookbackDays));
  const suggestedQueries = Array.from(
    new Set([...pointerQueries, ...generateSuggestedQueries(redact(privacyTask), extractKeywords(redact(privacyTask), Infinity), { maxSuggestions: 5 })]),
  ).slice(0, 6);

  const result = buildContextResult(
    privacyTask,
    rules,
    antiPatterns,
    cassHits,
    warnings,
    suggestedQueries,
    {
      maxBullets: selectionOptions.maxBullets,
      maxHistory: historyLimit,
    },
    redact,
    sources,
  );
  if (degraded) {
    result.degraded = degraded;
  }
  if (diary) result.diary = diary;
  for (const [index, snippet] of result.historySnippets.entries()) {
    const hitPolicy = hitPolicies.get(cassHits[index]);
    const protect = hitPolicy?.redact ?? redact;
    snippet.historyPolicyWorkspaces = captureHistoryPolicyWorkspaces(
      [...policyWorkspaces, ...(hitPolicy?.addresses ?? [])], protect,
    );
  }
  result.retrieval = selectionStats;
  if (traumaWarning) result.traumaWarning = traumaWarning;
  if (conflicts.length > 0) result.conflicts = conflicts;

  // Surface which mode actually ran + why we degraded (if applicable).
  // This makes silent semantic-search fallback visible to agents consuming
  // JSON/TOON output (e.g. `cm context ... --json | jq '.data.semanticMode'`).
  result.semanticMode = scoringMeta.semanticMode;
  if (scoringMeta.semanticError) {
    result.semanticError = scoringMeta.semanticError;
  } else if (scoringMeta.semanticNotice) {
    result.semanticNotice = scoringMeta.semanticNotice;
  }

  const displayed = redactContextResult(result, redact);
  // Match the CLI's existing whitespace normalization after source privacy
  // has seen the complete value, including anchors at its outer boundaries.
  if (options.originalTask !== undefined) displayed.task = displayed.task.trim();

  const shouldLog = flags.logContext ??
    (process.env.CASS_CONTEXT_LOG === "1" || process.env.CASS_CONTEXT_LOG === "true");

  if (shouldLog) {
    const ruleIds = rules.map(rule => rule.id);
    await appendContextLog({
      task: displayed.task,
      ruleIds,
      ruleTargets: rules.map(rule => ({
        ruleId: rule.id,
        definitionHash: feedbackDefinitionHash(rule),
        playbookPath: sources.repoRoot && sources.repoBulletIds.has(rule.id)
          ? path.join(sources.repoRoot, ".cass", "playbook.yaml")
          : path.resolve(expandPath(config.playbookPath)),
      })),
      antiPatternIds: antiPatterns.map((r) => r.id),
      workspace: effectiveWorkspace,
      session: flags.session,
    }, config, sources.repoRoot);
  }

  return {
    result: displayed,
    rules: displayed.relevantBullets,
    antiPatterns: displayed.antiPatterns,
    cassHits: cassHits.map(hit => ({
      ...hit,
      snippet: redact(hit.snippet),
      ...(hit.title !== undefined ? { title: redact(hit.title) } : {}),
    })),
    warnings: displayed.deprecatedWarnings,
    suggestedQueries: displayed.suggestedCassQueries,
    historySkipped,
  };
}

async function appendContextLog(entry: {
  task: string;
  ruleIds: string[];
  ruleTargets: Array<{ ruleId: string; playbookPath: string; definitionHash: string }>;
  antiPatternIds: string[];
  workspace?: string;
  session?: string;
}, config: Config, repoRoot: string | null) {
  try {
    // Resolve log path: prefer repo-local .cass/ if available
    const repoDir = repoRoot ? path.join(repoRoot, ".cass") : await resolveRepoDir(entry.workspace);
    const useRepoLog = repoDir ? await fileExists(repoDir) : false;
    const repoLog = useRepoLog ? path.join(repoDir!, "context-log.jsonl") : null;

    const logPath = repoLog ? repoLog : path.join(resolveGlobalDir(), "context-log.jsonl");

    await ensureDir(path.dirname(logPath));

    // Sanitize content before logging
    const sanitizeConfig = getSanitizeConfig(config);
    const safeTask = sanitize(entry.task, sanitizeConfig);

    const payload = {
      ...entry,
      task: safeTask,
      timestamp: new Date().toISOString(),
      source: "context",
    };

    // Use withLock to prevent race conditions during concurrent appends
    await withLock(logPath, async () => {
      await fs.appendFile(logPath, JSON.stringify(payload) + "\n", "utf-8");
    });
  } catch {
    // Best-effort logging; never block context generation
  }
}

/**
 * Graceful degradation when cass is unavailable - provide playbook-only context.
 */
export async function contextWithoutCass(
  task: string,
  config: Config,
  options: NamedScopeFilters & { workspace?: string; maxBullets?: number; minScore?: number; reason?: string } = {},
): Promise<ContextResult> {
  const { workspace, maxBullets, reason } = options;
  const filters = parseContextFilters(options);
  const effectiveWorkspace = resolveWorkspaceFilter(workspace);
  const warnings = ["Context generated without historical data (cass unavailable)"];
  // Preserve safety warnings even if the playbook itself also fails to load.
  const traumaWarning = await lookupTraumaWarning(task, effectiveWorkspace, warnings, config);

  warn(`cass unavailable - showing playbook only${reason ? ` (${reason})` : ""}`);

  try {
    // Mirror generateContextResult: default workspace to cwd and canonicalize
    // so workspace-scoped rules surface in the cass-unavailable fallback too.
    const applies = (bullet: PlaybookBullet, sources: MergedPlaybookWithSources) =>
      bulletAppliesToWorkspace(bullet, effectiveWorkspace, sources) && bulletAppliesToNamedScopes(bullet, filters);
    const sources = await loadMergedPlaybookWithSources(config, { cwd: effectiveWorkspace,
      ...((maxBullets ?? config.maxBulletsInContext) > 0 ? { semanticBlocks: { applies } } : {}),
    });
    warnings.push(...sources.blockWarnings);
    const playbook = sources.playbook;
    const keywords = extractKeywords(task, Infinity);

    const activeBullets = getActiveBullets(playbook).filter(bullet => applies(bullet, sources));

    const scoredBullets = scoreBulletsKeyword(activeBullets, keywords, config);
    const { selected: topBullets, stats: selectionStats } = selectContextBullets(
      scoredBullets,
      contextSelectionOptions(config, { limit: maxBullets, minScore: filters.minScore }),
      sources,
    );

    const { rules, antiPatterns } = groupRulesAndPitfalls(topBullets);

    const redact = await createRuleRedactor(topBullets, config, {
      workspace: effectiveWorkspace,
      repoRoot: sources.repoRoot,
    });
    const conflicts = conflictsAmong(topBullets, sources, redact);
    warnings.push(...conflicts.map(conflictWarning));
    for (const pattern of playbook.deprecatedPatterns) {
      // Use safeDeprecatedPatternMatcher for ReDoS-safe regex matching
      const matches = safeDeprecatedPatternMatcher(pattern.pattern);
      if (matches(task)) {
        const reasonSuffix = pattern.reason ? ` (Reason: ${pattern.reason})` : "";
        const replacement = pattern.replacement ? ` - use ${pattern.replacement} instead` : "";
        warnings.push(
          `Task matches deprecated pattern "${pattern.pattern}"${replacement}${reasonSuffix}`,
        );
      }
    }

    return redactContextResult({
      task,
      relevantBullets: rules.map(bullet => toContextBullet(bullet, redact, sources)),
      antiPatterns: antiPatterns.map(bullet => toContextBullet(bullet, redact, sources)),
      historySnippets: [],
      deprecatedWarnings: warnings,
      suggestedCassQueries: [],
      retrieval: selectionStats,
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(traumaWarning ? { traumaWarning } : {}),
    }, redact);
  } catch (err) {
    if (err instanceof RulePrivacyError) throw err;
    // A failed playbook read does not disable the caller's or selected
    // project's policy. Parser errors can contain private source text.
    const redact = await createRuleRedactor([], config, { workspace: effectiveWorkspace });
    warn("Playbook also unavailable; returning context without rules");
    return redactContextResult({
      task,
      relevantBullets: [],
      antiPatterns: [],
      historySnippets: [],
      deprecatedWarnings: [...warnings, "Context unavailable - both cass and playbook failed to load"],
      suggestedCassQueries: [],
      ...(traumaWarning ? { traumaWarning } : {}),
    }, redact);
  }
}

// Legacy export wrapper
export async function getContext(task: string, flags: ContextFlags = {}) {
  const { result, rules, antiPatterns, cassHits, warnings, suggestedQueries } =
    await generateContextResult(task, flags);
  return { result, rules, antiPatterns, cassHits, warnings, suggestedQueries };
}

export async function contextCommand(task: string | undefined, flags: ContextFlags) {
  const startedAtMs = Date.now();
  const command = "context";
  const cli = getCliName();
  const wantsJsonForErrors = isJsonOutput(flags);

  // `echo "fix CORS" | cm context --json` and `cm context - --json`: the task
  // comes from stdin when it is not given (or is "-") and stdin is piped.
  if ((task === undefined || task.trim() === "" || task === "-") && !process.stdin.isTTY) {
    try {
      task = await readStdinText({ firstByteTimeoutMs: 2000 });
    } catch {
      task = "";
    }
  }

  const taskCheck = validateNonEmptyString(task, "task", { trim: true });
  if (!taskCheck.ok) {
    reportError(taskCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: taskCheck.details,
      hint: `Example: ${cli} context "fix the login bug" --json`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }
  const normalizedTask = taskCheck.value;

  const limitCheck = validatePositiveInt(flags.limit, "limit", { min: 0, allowUndefined: true });
  if (!limitCheck.ok) {
    reportError(limitCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: limitCheck.details,
      hint: `Example: ${cli} context "<task>" --limit 10 --json`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  const topCheck = validatePositiveInt(flags.top, "top", { min: 0, allowUndefined: true });
  if (!topCheck.ok) {
    reportError(topCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: topCheck.details,
      hint: `Example: ${cli} context "<task>" --limit 10 --json`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  if (topCheck.value !== undefined) {
    if (limitCheck.value !== undefined) {
      warn("[context] Ignoring deprecated --top because --limit was also provided.");
    } else {
      warn("[context] --top is deprecated; use --limit.");
    }
  }

  const historyCheck = validatePositiveInt(flags.history, "history", {
    min: 0,
    allowUndefined: true,
  });
  if (!historyCheck.ok) {
    reportError(historyCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: historyCheck.details,
      hint: `Example: ${cli} context "<task>" --history 3 --json`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  const daysCheck = validatePositiveInt(flags.days, "days", { min: 1, allowUndefined: true });
  if (!daysCheck.ok) {
    reportError(daysCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: daysCheck.details,
      hint: `Example: ${cli} context "<task>" --days 30 --json`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  const maxTokensCheck = validatePositiveInt(flags.maxTokens, "max-tokens", {
    min: 0,
    allowUndefined: true,
  });
  if (!maxTokensCheck.ok) {
    reportError(maxTokensCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: maxTokensCheck.details,
      hint: `Example: ${cli} context "<task>" --max-tokens 2000 --json (0 = unlimited)`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  const formatCheck = validateOneOf(flags.format, "format", ["json", "markdown", "toon"] as const, {
    allowUndefined: true,
    caseInsensitive: true,
  });
  if (!formatCheck.ok) {
    reportError(formatCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: formatCheck.details,
      hint: `Valid formats: json, markdown, toon`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  const workspaceCheck = validateNonEmptyString(flags.workspace, "workspace", {
    allowUndefined: true,
  });
  if (!workspaceCheck.ok) {
    reportError(workspaceCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: workspaceCheck.details,
      hint: `Example: ${cli} context "<task>" --workspace . --json`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  const sessionCheck = validateNonEmptyString(flags.session, "session", { allowUndefined: true });
  if (!sessionCheck.ok) {
    reportError(sessionCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: sessionCheck.details,
      hint: `Example: ${cli} context "<task>" --session <id> --log-context --json`,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  let filters: ReturnType<typeof parseContextFilters>;
  try {
    filters = parseContextFilters(flags);
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.INVALID_INPUT,
      json: wantsJsonForErrors,
      format: flags.format,
      command,
      startedAtMs,
    });
    return;
  }

  const normalizedFlags: ContextFlags = {
    ...flags,
    ...filters,
    ...((limitCheck.value ?? topCheck.value) !== undefined
      ? { limit: limitCheck.value ?? topCheck.value }
      : {}),
    ...(historyCheck.value !== undefined ? { history: historyCheck.value } : {}),
    ...(daysCheck.value !== undefined ? { days: daysCheck.value } : {}),
    ...(maxTokensCheck.value !== undefined ? { maxTokens: maxTokensCheck.value } : {}),
    ...(formatCheck.value !== undefined ? { format: formatCheck.value } : {}),
    ...(workspaceCheck.value !== undefined ? { workspace: workspaceCheck.value } : {}),
    ...(sessionCheck.value !== undefined ? { session: sessionCheck.value } : {}),
  };

  const wantsJson = isJsonOutput(normalizedFlags);
  const wantsToon = isToonOutput(normalizedFlags);
  const wantsMarkdown = normalizedFlags.format === "markdown";
  const progressFormat = wantsJson || wantsToon ? "json" : "text";
  const embeddingsProgressRef: { current: ProgressReporter | null } = { current: null };
  const cassProgressRef: { current: ProgressReporter | null } = { current: null };

  try {
    const { result, rules, antiPatterns, cassHits, warnings, suggestedQueries, historySkipped } =
      await generateContextResult(normalizedTask, normalizedFlags, {
        originalTask: task,
        originalWorkspace: flags.workspace,
        onTraumaWarning: (warning) => {
          // Emit before retrieval work, including for JSON/TOON callers.
          // The shared builder includes the same sanitized warning in data.
          const mark = iconPrefix("warning").trim();
          const marks = mark ? mark.repeat(3) : "";
          const banner = marks
            ? `${marks} CRITICAL WARNING: VISCERAL SAFETY INTERVENTION ${marks}`
            : "CRITICAL WARNING: VISCERAL SAFETY INTERVENTION";
          console.error(chalk.bgRed.white.bold(`\n${banner}`));
          console.error(
            chalk.red.bold("You are inquiring about a pattern that has previously caused TRAUMA."),
          );
          console.error(chalk.red(`Pattern: ${warning.pattern}`));
          console.error(chalk.red(`Reason:  ${warning.reason}`));
          console.error(chalk.red(`Ref:     ${warning.reference}`));
          console.error(chalk.bgRed.white.bold("DO NOT PROCEED WITHOUT EXTREME CAUTION.\n"));
        },
        onProgress: (event) => {
          if (event.phase === "semantic_embeddings") {
            if (event.total <= 0) return;

            if (!embeddingsProgressRef.current && event.kind === "start") {
              embeddingsProgressRef.current = createProgress({
                message: event.message,
                total: event.total,
                showEta: true,
                format: progressFormat,
                stream: process.stderr,
              });
            }

            embeddingsProgressRef.current?.update(event.current, event.message);

            if (event.kind === "done") {
              const counts = `(${event.computed} computed, ${event.reused} cached, ${event.skipped} skipped)`;
              embeddingsProgressRef.current?.complete(
                event.message ? `${event.message} ${counts}` : counts,
              );
              embeddingsProgressRef.current = null;
            }
            return;
          }

          if (event.phase === "cass_search") {
            if (event.kind === "start") {
              cassProgressRef.current = createProgress({
                message: event.message,
                format: progressFormat,
                stream: process.stderr,
              });
              cassProgressRef.current.update(0, event.message);
              return;
            }
            cassProgressRef.current?.complete(event.message);
            cassProgressRef.current = null;
          }
        },
      });

    if (wantsJson || wantsToon) {
      printStructuredResult(command, result, normalizedFlags, { startedAtMs });
      return;
    }

    const maxWidth = Math.min(getOutputStyle().width, 84);
    const divider = chalk.dim(formatRule("─", { maxWidth }));

    if (wantsMarkdown) {
      const snippetWidth = 300;
      console.log(`# Context for: ${result.task}\n`);

      console.log(`## Playbook rules (${rules.length})\n`);
      if (rules.length === 0) {
        console.log(`(No relevant playbook rules found)\n`);
      } else {
        for (const b of rules) {
          const relevance = Number.isFinite(b.relevanceScore) ? b.relevanceScore.toFixed(1) : "n/a";
          const confidence = Number.isFinite(b.effectiveScore)
            ? b.effectiveScore.toFixed(1)
            : "n/a";
          console.log(
            `- **${b.id}** (${b.category}/${b.kind}, ${formatRuleScope(b)}, ${b.state}, relevance ${relevance}, confidence ${confidence}): ${b.content.trim()}`,
          );
        }
        console.log("");
      }

      console.log(`## Pitfalls (${antiPatterns.length})\n`);
      if (antiPatterns.length === 0) {
        console.log(`(No pitfalls detected)\n`);
      } else {
        for (const b of antiPatterns) {
          console.log(`- **${b.id}** (${b.category}/${b.kind}, ${formatRuleScope(b)}, ${b.state}): ${b.content.trim()}`);
        }
        console.log("");
      }

      console.log(`## History (${cassHits.length})\n`);
      if (historySkipped) {
        console.log(`(History search skipped: history limit is 0)\n`);
      } else if (result.diary) {
        console.log(result.degraded?.cass
          ? `Archive unavailable (${result.degraded.cass.reason}).\n`
          : "Archive search skipped. Only local summaries were requested.\n");
        console.log(`## Local diary summaries (${result.diary.hits.length})\n`);
        if (result.diary.unavailable) console.log("Local summaries unavailable.");
        else if (!result.diary.hits.length) console.log("No matching local summaries found.");
        for (const hit of result.diary.hits) {
          console.log(`- **${hit.agent}** (${hit.diaryId}, ${hit.timestamp}, ${hit.status}, ${hit.section}) — ${hit.snippet.replace(/\s+/g, " ")}`);
        }
        console.log("");
      } else if (cassHits.length === 0) {
        console.log(`(No relevant history found)\n`);
      } else {
        const shown = Math.min(cassHits.length, 3);
        for (const h of cassHits.slice(0, shown)) {
          const agent = h.agent || "unknown";
          const host = h.origin?.kind === "remote" && h.origin.host ? ` (${h.origin.host})` : "";
          const snippet = truncateWithIndicator(
            h.snippet.trim().replace(/\s+/g, " "),
            snippetWidth,
          );
          console.log(`- **${agent}${host}** \`${h.source_path}\`: "${snippet}"`);
        }
        if (cassHits.length > shown) {
          console.log(`- … and ${cassHits.length - shown} more`);
        }
        console.log(`\nPipe JSON context output to \`${cli} evidence --hit N\` to read a history hit (1-based).`);
        console.log("");
      }

      if (warnings.length > 0) {
        console.log(`## Warnings (${warnings.length})\n`);
        for (const w of warnings) console.log(`- ${w}`);
        console.log("");
      }

      if (suggestedQueries.length > 0) {
        console.log(`## Suggested searches\n`);
        for (const q of suggestedQueries) console.log(`- ${q}`);
        console.log("");
      }
      return;
    }

    // Human Output (premium, width-aware)
    console.log(chalk.bold(`CONTEXT FOR: ${result.task}`));
    console.log(divider);

    // Loud, one-line banner when semantic search was requested but we fell
    // back to keyword-only. Silent fallback hid a binary-build regression
    // for an entire release cycle — never again.
    if (result.semanticError) {
      console.log(
        chalk.yellow(
          `${iconPrefix("warning")}Semantic search unavailable; using keyword-only scoring.`,
        ),
      );
      console.log(chalk.yellow(`  Reason: ${result.semanticError}`));
      console.log(
        chalk.yellow(
          `  Fix:    set "embeddingBackend": "ollama" in ~/.cass-memory/config.json, ` +
            `or build from source (install.sh --from-source), ` +
            `or disable: semanticSearchEnabled: false`,
        ),
      );
      console.log("");
    } else if (result.semanticNotice) {
      // Automatic mode, backend not ready: informational, not a failure.
      console.log(chalk.dim(`${iconPrefix("tip")}Keyword-only search. ${result.semanticNotice}`));
      console.log("");
    }

    if (result.degraded?.cass && !result.degraded.cass.available) {
      const cass = result.degraded.cass;
      const suggested = Array.isArray(cass.suggestedFix) ? cass.suggestedFix.filter(Boolean) : [];
      const primaryHint = suggested[0] || `${cli} doctor`;
      const remoteOnlyNote = cassHits.length > 0 ? " (showing remote history only)" : "";
      console.log(
        chalk.yellow(
          `${iconPrefix("warning")}Local history unavailable (cass: ${cass.reason})${remoteOnlyNote}.`,
        ),
      );
      console.log(chalk.yellow(`  Next: ${primaryHint}`));
      console.log("");
    }

    // Playbook rules
    if (rules.length > 0) {
      console.log(chalk.bold(`PLAYBOOK RULES (${rules.length})`));
      console.log(divider);
      const contentWidth = Math.max(24, maxWidth - 2);

      for (const b of rules) {
        const relevance = Number.isFinite(b.relevanceScore) ? b.relevanceScore.toFixed(1) : "n/a";
        const confidence = Number.isFinite(b.effectiveScore) ? b.effectiveScore.toFixed(1) : "n/a";
        const maturity = b.maturity ? ` • ${b.maturity}` : "";
        console.log(
          chalk.bold(`[${b.id}]`) +
            chalk.dim(
              ` ${b.category}/${b.kind} • ${formatRuleScope(b)} • ${b.state} • relevance ${relevance} • confidence ${confidence}${maturity}`,
            ),
        );
        for (const line of wrapText(b.content, contentWidth)) {
          console.log(`  ${line}`);
        }
        console.log("");
      }
    } else {
      console.log(chalk.bold("PLAYBOOK RULES (0)"));
      console.log(divider);
      console.log(chalk.gray("(No relevant playbook rules found)"));
      console.log(
        chalk.gray(
          `  ${formatTipPrefix()}Run '${cli} reflect' to start learning from your agent sessions.`,
        ),
      );
      console.log("");
    }

    // Pitfalls
    if (antiPatterns.length > 0) {
      console.log(
        chalk.yellow.bold(`${iconPrefix("warning")}PITFALLS TO AVOID (${antiPatterns.length})`),
      );
      console.log(divider);
      const contentWidth = Math.max(24, maxWidth - 4);
      for (const b of antiPatterns) {
        console.log(chalk.yellow(`- [${b.id}] • ${formatRuleScope(b)} • ${b.state}`));
        for (const line of wrapText(b.content, contentWidth)) {
          console.log(chalk.yellow(`  ${line}`));
        }
      }
      console.log("");
    }

    // History (explicit truncation)
    if (result.diary) {
      console.log(chalk.bold(`LOCAL DIARY SUMMARIES (${result.diary.hits.length})`));
      console.log(divider);
      if (result.diary.unavailable) console.log(chalk.yellow("Local summaries unavailable."));
      else if (!result.diary.hits.length) console.log(chalk.gray("No matching local summaries found."));
      for (const hit of result.diary.hits) {
        console.log(chalk.bold(hit.agent) + chalk.dim(` • ${hit.diaryId} • ${hit.timestamp} • ${hit.status} • ${hit.section}`));
        for (const line of wrapText(hit.snippet.replace(/\s+/g, " "), Math.max(24, maxWidth - 4))) {
          console.log(`  ${line}`);
        }
      }
      console.log("");
    } else if (cassHits.length > 0) {
      const total = cassHits.length;
      const shown = Math.min(total, 3);
      const showing = total > shown ? ` (showing ${shown} of ${total})` : "";
      console.log(chalk.bold(`HISTORY${showing}`));
      console.log(divider);

      const snippetWidth = Math.max(24, maxWidth - 4);
      cassHits.slice(0, shown).forEach((h, i) => {
        const agent = h.agent || "unknown";
        const agentLabel = `${agentIconPrefix(agent)}${agent}`;
        const isRemote = h.origin?.kind === "remote";
        const hostLabel = isRemote && h.origin?.host ? ` [${h.origin.host}]` : "";

        // Remote hits get dimmer styling
        const headerStyle = isRemote ? chalk.dim : chalk.bold;
        const snippetStyle = isRemote ? chalk.dim : chalk.gray;
        const pathStyle = isRemote ? chalk.dim : chalk.dim;

        console.log(
          headerStyle(`${i + 1}. ${agentLabel}${hostLabel}`) + pathStyle(` • ${h.source_path}`),
        );
        const snippet = h.snippet.trim().replace(/\s+/g, " ");
        for (const line of wrapText(`"${snippet}"`, snippetWidth)) {
          console.log(snippetStyle(`  ${line}`));
        }
        console.log("");
      });
      console.log(chalk.dim(`Pipe JSON context output to '${cli} evidence --hit N' to read a numbered hit.\n`));
    } else if (historySkipped) {
      console.log(chalk.bold("HISTORY (0)"));
      console.log(divider);
      console.log(chalk.gray("(History search skipped: history limit is 0)"));
      console.log("");
    } else if (!result.degraded?.cass || result.degraded.cass.available) {
      console.log(chalk.bold("HISTORY (0)"));
      console.log(divider);
      console.log(chalk.gray("(No relevant history found)"));
      console.log(
        chalk.gray(
          `  ${formatTipPrefix()}Use Claude Code, Cursor, Codex, or PI to build session history.`,
        ),
      );
      console.log("");
    }

    // Warnings
    if (warnings.length > 0) {
      console.log(chalk.yellow.bold(`${iconPrefix("warning")}WARNINGS (${warnings.length})`));
      console.log(divider);
      warnings.forEach((w) => console.log(chalk.yellow(`- ${w}`)));
      console.log("");
    }

    // Suggested searches
    if (suggestedQueries.length > 0) {
      console.log(chalk.bold("SUGGESTED SEARCHES"));
      console.log(divider);
      suggestedQueries.forEach((q) => console.log(`- ${q}`));
    }
  } catch (err: any) {
    const message = err?.message || String(err);
    embeddingsProgressRef.current?.fail(message);
    cassProgressRef.current?.fail(message);
    throw err;
  }
}
