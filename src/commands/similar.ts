import chalk from "chalk";
import { loadConfig } from "../config.js";
import { formatRule, formatTipPrefix, getOutputStyle, wrapText } from "../output.js";
import { getActiveBullets, isAntiPattern, loadMergedPlaybookWithSources, type MergedPlaybookWithSources } from "../playbook.js";
import { getEffectiveScore } from "../scoring.js";
import { createRuleRedactor, RulePrivacyError } from "../rule-privacy.js";
import {
  createEmbeddingDeadline,
  findSimilarBulletsSemantic,
  formatSemanticModeMessage,
  resolveSemanticEnabled,
} from "../semantic.js";
import { ErrorCode, type PlaybookBullet } from "../types.js";
import {
  bulletAppliesToNamedScopes,
  bulletAppliesToWorkspace,
  parseNamedScopeFilters,
  resolveWorkspaceFilter,
  type NamedScopeFilters,
} from "./context.js";
import {
  extractKeywords,
  getCliName,
  isJsonOutput,
  isToonOutput,
  printStructuredResult,
  reportError,
  scoreLexicalRelevance,
  truncate,
  validateNonEmptyString,
  validateOneOf,
  warn,
} from "../utils.js";

export type SimilarScope = "global" | "workspace" | "all";

export interface SimilarFlags extends NamedScopeFilters {
  limit?: number;
  threshold?: number;
  scope?: SimilarScope;
  workspace?: string;
  json?: boolean;
  format?: "json" | "toon";
  stats?: boolean;
}

export interface SimilarResultItem {
  id: string;
  similarity: number;
  content: string;
  category: string;
  scope: string;
  scopeKey?: string;
  workspace?: string;
  type: "rule" | "anti-pattern";
  isNegative: boolean;
  effectiveScore: number;
  preview: string;
}

export interface SimilarResult {
  query: string;
  mode: "semantic" | "keyword" | "hybrid";
  results: SimilarResultItem[];
  warnings?: string[];
}

function isValidScope(value: string): value is SimilarScope {
  return value === "global" || value === "workspace" || value === "all";
}

class SimilarInputError extends Error {}

export async function generateSimilarResults(
  query: string,
  flags: SimilarFlags = {},
): Promise<SimilarResult> {
  const queryCheck = validateNonEmptyString(query, "query");
  if (!queryCheck.ok) {
    throw new SimilarInputError("Query is required");
  }
  const cleaned = queryCheck.value;

  const providedLimit = flags.limit;
  if (providedLimit !== undefined) {
    if (
      typeof providedLimit !== "number" ||
      !Number.isFinite(providedLimit) ||
      !Number.isInteger(providedLimit)
    ) {
      throw new SimilarInputError("--limit must be an integer >= 1");
    }
    if (providedLimit < 1) {
      throw new SimilarInputError("--limit must be an integer >= 1");
    }
  }
  const limit = providedLimit ?? 5;

  const providedThreshold = flags.threshold;
  if (providedThreshold !== undefined) {
    if (typeof providedThreshold !== "number" || !Number.isFinite(providedThreshold)) {
      throw new SimilarInputError("--threshold must be between 0 and 1");
    }
  }
  const threshold = providedThreshold ?? 0.7;

  if (threshold < 0 || threshold > 1) {
    throw new SimilarInputError("--threshold must be between 0 and 1");
  }

  const scopeRaw = typeof flags.scope === "string" ? flags.scope.trim() : "";
  const scope = (scopeRaw ? scopeRaw.toLowerCase() : "all") as string;
  if (!isValidScope(scope) || (flags.scope !== undefined && !scopeRaw)) {
    throw new SimilarInputError(`Invalid --scope "${String(flags.scope)}" (expected: global|workspace|all)`);
  }

  const workspaceCheck = validateNonEmptyString(flags.workspace, "workspace", { allowUndefined: true });
  if (!workspaceCheck.ok) throw new SimilarInputError(workspaceCheck.message);
  let namedScopes: NamedScopeFilters;
  try {
    namedScopes = parseNamedScopeFilters(flags);
  } catch (err) {
    throw new SimilarInputError(err instanceof Error ? err.message : String(err));
  }
  const workspace = resolveWorkspaceFilter(workspaceCheck.value);
  const config = await loadConfig({}, { cwd: workspace });

  // Match the context command's project ownership rules before scoring. In
  // particular, a repo's portable rules belong to that repo, while a global
  // playbook can also contain workspace rules learned in unrelated projects.
  const applies = (bullet: PlaybookBullet, sources: MergedPlaybookWithSources) =>
    (scope === "all" || bullet.scope === scope) && bulletAppliesToWorkspace(bullet, workspace, sources)
      && bulletAppliesToNamedScopes(bullet, namedScopes);
  const embeddingSignal = createEmbeddingDeadline(config);
  const sources = await loadMergedPlaybookWithSources(config, { cwd: workspace,
    semanticBlocks: { applies, signal: embeddingSignal } });
  const applicable = getActiveBullets(sources.playbook).filter(bullet => applies(bullet, sources));
  const bullets = Array.from(new Map(applicable.map((bullet) => [bullet.id, bullet])).values());

  let keywordCandidates = bullets;
  let mode: SimilarResult["mode"] = "keyword";
  let matches: Array<{ bullet: PlaybookBullet; similarity: number }> = [];

  const embeddingModel =
    typeof config.embeddingModel === "string" && config.embeddingModel.trim() !== ""
      ? config.embeddingModel.trim()
      : undefined;
  // Unset `semanticSearchEnabled` means "automatic" (#75) — ask the resolver,
  // never the raw flag.
  const semanticEnabled = (await resolveSemanticEnabled(config, { signal: embeddingSignal })).enabled;

  if (semanticEnabled && bullets.length > 0) {
    try {
      matches = await findSimilarBulletsSemantic(query, bullets, bullets.length, {
        threshold,
        model: embeddingModel,
        config,
        signal: embeddingSignal,
        workspace,
        repoRoot: sources.repoRoot,
      });
      // Hydration clears stale vectors and only attaches vectors compatible with
      // this query. Indexed rules keep their cosine score, even below threshold.
      keywordCandidates = bullets.filter((bullet) => !bullet.embedding);
      mode = keywordCandidates.length ? "hybrid" : "semantic";
    } catch (err: any) {
      if (err instanceof RulePrivacyError) throw err;
      // Caller decides whether to display warnings; we fall back silently here.
      warn(
        `[similar] Semantic search failed: ${err.message || String(err)}. Falling back to keyword search.`,
      );
      matches = [];
      mode = "keyword";
    }
  }

  if (keywordCandidates.length > 0) {
    // Set overlap (Jaccard) measures duplicate wording, so a useful two-word
    // query could never clear 0.7 against a twelve-word rule. Use the same
    // query-normalized lexical relevance as context, on a 0..1 scale here.
    // Only the applicable corpus participates in document-frequency scoring.
    const scores = scoreLexicalRelevance(bullets, extractKeywords(cleaned, Infinity));
    const normalizedQuery = cleaned.toLowerCase();
    const isExact = (bullet: PlaybookBullet) => bullet.content.trim().toLowerCase() === normalizedQuery;
    for (const bullet of keywordCandidates) {
      const similarity = isExact(bullet) ? 1 : (scores.get(bullet.id) ?? 0) / 10;
      if (similarity > 0 && similarity >= threshold) matches.push({ bullet, similarity });
    }
    matches.sort((a, b) =>
      b.similarity - a.similarity ||
      Number(isExact(b.bullet)) - Number(isExact(a.bullet)) ||
      a.bullet.id.localeCompare(b.bullet.id),
    );
  }

  const selected = matches.slice(0, limit);
  const redact = await createRuleRedactor(selected.map(match => match.bullet), config, {
    workspace, repoRoot: sources.repoRoot,
  });
  const results: SimilarResultItem[] = selected.map(({ bullet, similarity }) => {
    const effectiveScore = getEffectiveScore(bullet, config);
    const content = redact(bullet.content);
    return {
      id: bullet.id,
      similarity,
      content,
      category: redact(bullet.category),
      scope: bullet.scope,
      ...(bullet.scopeKey ? { scopeKey: redact(bullet.scopeKey) } : {}),
      ...(bullet.workspace ? { workspace: redact(bullet.workspace) } : {}),
      type: isAntiPattern(bullet) ? "anti-pattern" : "rule",
      isNegative: isAntiPattern(bullet),
      effectiveScore,
      preview: truncate(content.trim().replace(/\s+/g, " "), 120),
    };
  });

  return { query: redact(query).trim(), mode, results,
    ...(sources.blockWarnings.length > 0 ? { warnings: sources.blockWarnings.map(redact) } : {}) };
}

export async function similarCommand(query: string, flags: SimilarFlags): Promise<void> {
  const startedAtMs = Date.now();
  const command = "similar";
  try {
    const formatCheck = validateOneOf(flags.format, "format", ["json", "toon"] as const, {
      allowUndefined: true,
      caseInsensitive: true,
    });
    if (!formatCheck.ok) {
      reportError(formatCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: formatCheck.details,
        hint: "Valid formats: json, toon",
        json: flags.json,
        format: flags.format,
        command,
        startedAtMs,
      });
      return;
    }

    const normalizedFlags: SimilarFlags = {
      ...flags,
      ...(formatCheck.value !== undefined ? { format: formatCheck.value } : {}),
    };

    const result = await generateSimilarResults(query, normalizedFlags);

    const wantsJson = isJsonOutput(normalizedFlags);
    const wantsToon = isToonOutput(normalizedFlags);
    if (wantsJson || wantsToon) {
      printStructuredResult(command, result, normalizedFlags, { startedAtMs });
      return;
    }

    const config = await loadConfig({}, { cwd: resolveWorkspaceFilter(normalizedFlags.workspace) });
    // Memoized inside the resolver, so this re-uses the probe from
    // generateSimilarResults rather than repeating it.
    const semanticStatus = await resolveSemanticEnabled(config);
    const style = getOutputStyle();
    const modeMessage = result.mode === "hybrid"
      ? `Using semantic search (${semanticStatus.model}) and keyword search for rules without embeddings`
      : formatSemanticModeMessage(result.mode, semanticStatus);

    const maxWidth = Math.min(style.width, 84);
    const divider = chalk.dim(formatRule("─", { maxWidth }));

    console.log(chalk.bold("SIMILAR"));
    console.log(divider);
    console.log(chalk.dim(`Query: ${result.query}`));
    console.log((result.mode === "semantic" ? chalk.green : chalk.yellow)(modeMessage));
    console.log("");

    if (result.results.length === 0) {
      console.log(chalk.gray("No matches found."));
      console.log(
        chalk.gray(
          `${formatTipPrefix()}Try lowering the threshold: ${getCliName()} similar "<query>" --threshold 0.5`,
        ),
      );
      return;
    }

    console.log(chalk.bold(`Matches (${result.results.length})`));
    console.log(divider);
    console.log("");

    for (let i = 0; i < result.results.length; i++) {
      const r = result.results[i];
      const sim = r.similarity.toFixed(2);
      const score = r.effectiveScore.toFixed(1);
      console.log(
        chalk.bold(`${i + 1}. [${r.id}]`) +
          chalk.dim(` • sim ${sim} • score ${score} • ${r.category}/${r.scope}`) +
          (r.isNegative ? chalk.yellow(" • pitfall to avoid") : ""),
      );

      const contentWidth = Math.max(24, maxWidth - 4);
      for (const line of wrapText(r.preview, contentWidth)) {
        console.log(`  ${line}`);
      }
      console.log("");
    }

    const cli = getCliName();
    console.log(
      chalk.gray(`${formatTipPrefix()}Use '${cli} playbook get <id>' to see full details.`),
    );
  } catch (err: any) {
    const message = err?.message || String(err);
    const code = err instanceof SimilarInputError ? ErrorCode.INVALID_INPUT : ErrorCode.INTERNAL_ERROR;
    reportError(err instanceof Error ? err : message, {
      code,
      details: { query },
      json: flags.json,
      format: flags.format,
      command,
      startedAtMs,
    });
  }
}
