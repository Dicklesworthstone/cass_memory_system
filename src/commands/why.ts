/**
 * why command - Show bullet origin evidence
 *
 * Answers "Why was this rule learned?" by showing original reasoning,
 * source sessions, evidence quotes, and feedback history.
 */

import path from "node:path";
import chalk from "chalk";
import { loadConfig } from "../config.js";
import { captureHistoryPolicyWorkspaces } from "../history-evidence.js";
import { isRemoteValidationEvidence, loadRuleSourceDiaries, resolveRuleSanitization } from "../rule-privacy.js";
import {
  formatKv,
  formatRule,
  formatTipPrefix,
  getOutputStyle,
  icon,
  wrapText,
} from "../output.js";
import {
  isAntiPattern,
  formatRuleScope,
  loadMergedPlaybookWithSources,
  type MergedPlaybookWithSources,
  ruleWorkspace,
  validationMatchesRule,
} from "../playbook.js";
import { getEffectiveScore } from "../scoring.js";
import { compileExtraPatterns, sanitize } from "../sanitize.js";
import {
  type Config,
  type CassHitOrigin,
  type CassSearchHit,
  type DiaryEntry,
  ErrorCode,
  type ErrorCodeType,
  type PlaybookBullet,
  type RuleDefinition,
  type RuleValidationRecord,
} from "../types.js";
import { safeCassSearchWithDegraded } from "../cass.js";
import {
  cassSearchCommand,
  getCliName,
  normalizeSearchPointer,
  printJsonResult,
  reportError,
  truncate,
} from "../utils.js";
import { buildCassHistoryQuery, bulletAppliesToWorkspace, resolveWorkspaceFilter } from "./context.js";

export interface WhyFlags {
  verbose?: boolean;
  json?: boolean;
  workspace?: string;
  /** Search cass history for evidence (default true; `--no-history` skips it). */
  history?: boolean;
}

interface WhyHistory {
  /** What was searched: the rule's search pointer, or its own content when it has none. */
  query: string;
  source: "searchPointer" | "content";
  command: string;
  hits: Array<{
    sessionPath: string;
    line: number;
    /** Archive coordinates accepted by memory_read, alongside why's display fields. */
    path: string;
    lineNumber: number;
    historyPolicyWorkspaces: ReturnType<typeof captureHistoryPolicyWorkspaces>;
    agent: string;
    timestamp?: string;
    snippet: string;
    origin?: CassHitOrigin;
    sourceId?: string;
    conversationId?: number;
    workspace?: string;
  }>;
  /** Why history could not be searched (cass missing, index missing, timeout). */
  unavailable?: string;
}

interface WhyResult {
  bullet: RuleDefinition & {
    id: string;
    category: string;
    state: PlaybookBullet["state"];
    deprecated: boolean;
    deprecationReason?: string;
    replacedBy?: string;
    maturity: string;
    score: number;
    createdAt: string;
    daysAgo: number;
  };
  reasoning: string | null;
  sourceSessions: Array<{
    path: string;
    date: string | null;
    snippet: string | null;
  }>;
  evidence: string[];
  diaryEntries: Array<{
    date: string;
    content: string;
  }>;
  feedbackHistory: Array<{
    type: "helpful" | "harmful";
    timestamp: string;
    sessionPath?: string;
    reason?: string;
    context?: string;
  }>;
  currentStatus: {
    helpfulCount: number;
    harmfulCount: number;
    effectiveness: string;
  };
  history?: WhyHistory;
  validationHistory?: {
    total: number;
    omitted: number;
    records: Array<RuleValidationRecord & { matchesCurrentRule: boolean }>;
  };
}

class WhyPolicyError extends Error {
  constructor() {
    super("Rule explanation unavailable: source sanitization policy could not be verified");
  }
}

/** Preserve the explanation command's stable policy-error contract. */
async function explanationSanitization(
  bullet: PlaybookBullet,
  config: Config,
  diaries: Iterable<DiaryEntry>,
  policyWorkspaces: Map<string, string>,
  workspace?: string,
  repoRoot?: string | null,
) {
  try {
    return await resolveRuleSanitization([bullet], config, { diaries, workspace, repoRoot, policyWorkspaces });
  } catch {
    throw new WhyPolicyError();
  }
}

/**
 * Run the rule's search pointer (written by the reflector as "the cass query
 * that finds the evidence for this rule") against history. Falls back to the
 * rule's own keywords so older rules without a pointer still get evidence.
 */
async function searchHistoryEvidence(
  bullet: PlaybookBullet,
  config: Config,
  limit: number,
  workspace: string | undefined,
  redact: (text: string) => string,
  policyWorkspaces: ReadonlyMap<string, string>,
): Promise<WhyHistory | undefined> {
  const pointer = redact(normalizeSearchPointer(redact(bullet.searchPointer ?? "")));
  const source: WhyHistory["source"] = pointer ? "searchPointer" : "content";
  const query = pointer || redact(bullet.content);
  const cassQuery = buildCassHistoryQuery(query);
  if (!cassQuery) return undefined;
  const days = config.validationLookbackDays;
  // A path can occur in multiple conversations and SSH archives. Bind policy
  // to the exact hit before ranking and preserve it if the source later moves.
  const hitPolicies = new Map<CassSearchHit, { addresses: Map<string, string>; protect: (value: string) => string }>();
  const result = await safeCassSearchWithDegraded(
    cassQuery,
    {
      limit, days, workspace, timeout: config.cassHistoryTimeoutSeconds,
      onHitPolicy: (hit, addresses, protect) => hitPolicies.set(hit, { addresses, protect }),
    },
    config.cassPath,
    config,
  );
  return {
    query,
    source,
    command: cassSearchCommand(cassQuery, days, workspace && redact(workspace)),
    hits: result.hits.slice(0, limit).map((h) => {
      const policy = hitPolicies.get(h);
      return {
        sessionPath: h.source_path,
        line: h.line_number,
        path: h.source_path,
        lineNumber: h.line_number,
        historyPolicyWorkspaces: policy
          ? captureHistoryPolicyWorkspaces([...policyWorkspaces, ...policy.addresses], policy.protect)
          : null,
        agent: h.agent,
        ...(h.timestamp ? { timestamp: h.timestamp } : {}),
        ...(h.origin ? { origin: h.origin } : {}),
        ...(h.source_id != null ? { sourceId: h.source_id } : {}),
        ...(h.conversation_id != null ? { conversationId: h.conversation_id } : {}),
        // Protected local directories are already bound by digest above.
        ...(h.workspace && policy?.protect(h.workspace) === h.workspace ? { workspace: h.workspace } : {}),
        snippet: truncate(redact(h.snippet).replace(/\s+/g, " ").trim(), 240),
      };
    }),
    ...(result.degraded
      ? { unavailable: redact(result.degraded.message || result.degraded.reason) }
      : {}),
  };
}

function daysSince(dateStr: string): number {
  const date = new Date(dateStr);
  const now = new Date();
  return Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24));
}

function getEffectiveness(score: number, helpfulCount: number): string {
  if (score >= 10 && helpfulCount >= 10) return "Very high";
  if (score >= 5 && helpfulCount >= 5) return "High";
  if (score >= 1) return "Moderate";
  if (score >= 0) return "Low";
  return "Negative";
}

export async function whyCommand(bulletId: string, flags: WhyFlags = {}): Promise<void> {
  const startedAtMs = Date.now();
  const command = "why";

  const needle = (bulletId || "").trim();
  if (!needle) {
    reportError("Bullet ID is required", {
      code: ErrorCode.MISSING_REQUIRED,
      details: { missing: "bulletId", usage: "cm why <bulletId>" },
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const { resolved, config, workspace, sources } = await lookupWhyBullet(needle, flags.workspace);
  if ("error" in resolved) {
    reportError(resolved.error, {
      code: resolved.code,
      ...(resolved.hint ? { hint: resolved.hint } : {}),
      details: resolved.details,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
  const bullet = resolved.bullet;

  let result: WhyResult;
  try {
    result = await buildWhyResult(bullet, config, flags.verbose, flags.history !== false, workspace, sources);
  } catch (error) {
    if (!(error instanceof WhyPolicyError)) throw error;
    reportError(error.message, { code: ErrorCode.CONFIG_INVALID, json: flags.json, command, startedAtMs });
    return;
  }

  if (flags.json) {
    printJsonResult(command, result, { startedAtMs });
  } else {
    printWhyResult(result, flags.verbose);
  }
}

/** Resolve a rule in the same repository that supplied it to the client. */
export async function lookupWhyBullet(needle: string, selectedWorkspace?: string) {
  const workspace = selectedWorkspace ? resolveWorkspaceFilter(selectedWorkspace) : undefined;
  const config = await loadConfig({}, { cwd: workspace });
  const sources = await loadMergedPlaybookWithSources(config, { cwd: workspace });
  const bullets = workspace
    ? sources.playbook.bullets.filter((b) => bulletAppliesToWorkspace(b, workspace, sources))
    : sources.playbook.bullets;
  return { config, workspace, sources, resolved: resolveWhyBullet(bullets, needle) };
}

/**
 * Find a bullet by exact id, else by a unique id prefix/substring (best match
 * class wins). Shared by `cm why` and the MCP `cm_why` tool.
 */
export function resolveWhyBullet(
  bullets: PlaybookBullet[],
  needle: string,
):
  | { bullet: PlaybookBullet }
  | { error: string; code: ErrorCodeType; hint?: string; details: Record<string, unknown> } {
  const exact = bullets.filter((b) => b.id === needle);
  if (exact.length === 1) return { bullet: exact[0] };
  const lower = needle.toLowerCase();
  const scored = bullets
    .map((b) => {
      const idLower = b.id.toLowerCase();
      const score =
        idLower === lower ? 3 : idLower.startsWith(lower) ? 2 : idLower.includes(lower) ? 1 : 0;
      return score > 0 ? { bullet: b, score } : null;
    })
    .filter((x): x is { bullet: PlaybookBullet; score: number } => x !== null);
  if (scored.length === 0) {
    return {
      error: `Bullet not found: ${needle}`,
      code: ErrorCode.BULLET_NOT_FOUND,
      details: { bulletId: needle },
    };
  }
  const bestScore = Math.max(...scored.map((c) => c.score));
  const best = scored.filter((c) => c.score === bestScore).map((c) => c.bullet);
  if (best.length === 1) return { bullet: best[0] };
  const ids = best.map((b) => b.id);
  return {
    error: `Ambiguous bullet id: ${needle}`,
    code: ErrorCode.INVALID_INPUT,
    hint: `Matches: ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? ` … (+${ids.length - 8} more)` : ""}`,
    details: { bulletId: needle, matchCount: ids.length, matches: ids.slice(0, 50) },
  };
}

export async function buildWhyResult(
  bullet: PlaybookBullet,
  config: Config,
  verbose?: boolean,
  includeHistory = true,
  workspace?: string,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): Promise<WhyResult> {
  const score = getEffectiveScore(bullet, config);
  const sourceSessions = bullet.sourceSessions || [];
  const feedback = [...(bullet.feedbackEvents || [])]
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, verbose ? 20 : 8);

  // Resolve all provenance before applying the display limit: a hidden source
  // can still have contributed private text to the rule or its reasoning.
  const sourceDiaries = await loadRuleSourceDiaries([bullet], config);
  const policyWorkspaces = new Map<string, string>([[process.cwd(), process.cwd()]]);
  if (workspace) policyWorkspaces.set(workspace, workspace);
  const sanitization = await explanationSanitization(
    bullet, config, sourceDiaries.values(), policyWorkspaces, workspace, sources?.repoRoot,
  );
  const policy = { ...sanitization, extraPatterns: compileExtraPatterns(sanitization.extraPatterns) };
  const redact = (text: string) => sanitize(text, policy);
  const sessionDetails: WhyResult["sourceSessions"] = [];
  const linkedDiaries = new Map<string, DiaryEntry>();
  for (const sessionPath of sourceSessions.slice(0, verbose ? 10 : 5)) {
    const diary = sourceDiaries.get(sessionPath);
    if (diary) linkedDiaries.set(diary.id, diary);
    const snippet = diary?.keyLearnings?.[0] || diary?.accomplishments?.[0];
    sessionDetails.push({
      path: sessionPath,
      date: diary?.timestamp?.slice(0, 10) || null,
      snippet: snippet ? redact(snippet) : null,
    });
  }

  // A nearby timestamp alone does not tie a diary to the rule.
  const diaryEntries = [...linkedDiaries.values()].slice(0, 5).map((d) => ({
    date: d.timestamp.slice(0, 10),
    content: redact(d.keyLearnings?.[0] || d.accomplishments?.[0] || "Session recorded"),
  }));

  // Feedback history
  const feedbackHistory = feedback
    .map((e) => ({
      type: e.type,
      timestamp: e.timestamp,
      sessionPath: e.sessionPath,
      reason: e.reason ? redact(e.reason) : undefined,
      context: e.context ? redact(e.context) : undefined,
    }));

  // Extract evidence from bullet tags/reasoning
  const evidence: string[] = [];
  const reasoning = bullet.reasoning ? redact(bullet.reasoning) : null;
  if (reasoning) {
    // Extract quoted phrases from reasoning
    const quotes = reasoning.match(/"[^"]+"/g) || [];
    evidence.push(...quotes.map((q) => q.replace(/"/g, "")));
  }

  const history = includeHistory
    ? await searchHistoryEvidence(bullet, { ...config, sanitization }, verbose ? 10 : 5, workspace, redact, policyWorkspaces)
    : undefined;
  const savedValidation = [...(bullet.validationHistory ?? [])]
    .sort((a, b) => b.validatedAt.localeCompare(a.validatedAt));
  // Historical definitions keep the exact markers used for matching, even
  // when two variants both describe a pitfall. Only project known fields.
  const displayDefinition = (rule: RuleDefinition): RuleDefinition => ({
    content: redact(rule.content),
    scope: rule.scope,
    ...(rule.scopeKey !== undefined ? { scopeKey: redact(rule.scopeKey) } : {}),
    ...(rule.workspace !== undefined ? { workspace: redact(rule.workspace) } : {}),
    kind: rule.kind,
    type: rule.type,
    isNegative: rule.isNegative,
  });
  const records = savedValidation.slice(0, verbose ? 20 : 10).map(record => ({
    ...record,
    // Compute against the actual instruction before two different secrets can both become [REDACTED].
    matchesCurrentRule: validationMatchesRule(record, bullet, sources),
    rule: displayDefinition(record.rule),
    ...(record.replacedRules ? { replacedRules: record.replacedRules.map(replaced => ({
      ...replaced,
      rule: displayDefinition(replaced.rule),
    })) } : {}),
    reason: redact(record.reason),
    evidence: record.evidence.map(evidence => ({ ...evidence, snippet: redact(evidence.snippet) })),
    ...(record.historyIssues ? { historyIssues: record.historyIssues.map(redact) } : {}),
  }));

  // Match context retrieval, including legacy records with only one
  // pitfall or retirement marker set.
  const negative = isAntiPattern(bullet);
  const retired = bullet.deprecated || bullet.maturity === "deprecated" || bullet.state === "retired";
  return {
    ...(history ? { history } : {}),
    ...(savedValidation.length > 0 ? { validationHistory: {
      total: savedValidation.length, omitted: savedValidation.length - records.length, records,
    } } : {}),
    bullet: {
      id: bullet.id,
      ...displayDefinition({ ...bullet, workspace: ruleWorkspace(bullet, sources) }),
      type: negative ? "anti-pattern" : "rule",
      isNegative: negative,
      state: retired ? "retired" : bullet.state,
      deprecated: retired,
      ...(retired && bullet.deprecationReason ? { deprecationReason: redact(bullet.deprecationReason) } : {}),
      ...(retired && bullet.replacedBy ? { replacedBy: bullet.replacedBy } : {}),
      category: redact(bullet.category || "uncategorized"),
      maturity: bullet.maturity || "candidate",
      score: Number(score.toFixed(2)),
      createdAt: bullet.createdAt,
      daysAgo: daysSince(bullet.createdAt),
    },
    reasoning,
    sourceSessions: sessionDetails,
    evidence,
    diaryEntries,
    feedbackHistory,
    currentStatus: {
      helpfulCount: bullet.helpfulCount || 0,
      harmfulCount: bullet.harmfulCount || 0,
      effectiveness: getEffectiveness(score, bullet.helpfulCount || 0),
    },
  };
}

function definitionLabel(rule: RuleDefinition): string {
  const role = isAntiPattern(rule) ? "Pitfall to avoid" : "Rule";
  return `${role} (${formatRuleScope(rule)})`;
}

function printWhyResult(result: WhyResult, verbose?: boolean): void {
  const style = getOutputStyle();
  const cli = getCliName();
  const maxWidth = Math.min(style.width, 84);
  const divider = chalk.dim(formatRule("─", { maxWidth }));
  const wrapWidth = Math.max(24, maxWidth - 4);

  const scoreColor =
    result.bullet.score >= 5 ? chalk.green : result.bullet.score >= 0 ? chalk.white : chalk.red;

  console.log(chalk.bold("WHY"));
  console.log(divider);
  console.log(
    chalk.bold(`[${result.bullet.id}]`) +
      chalk.dim(
        ` ${result.bullet.category} • ${result.bullet.maturity} • score ${scoreColor(
          result.bullet.score.toFixed(1),
        )}`,
      ),
  );
  console.log("");

  console.log(chalk.bold("Summary"));
  console.log(divider);
  console.log(
    formatKv(
      [
        {
          key: "Created",
          value: `${result.bullet.createdAt.slice(0, 10)} (${result.bullet.daysAgo} days ago)`,
        },
        {
          key: "Feedback",
          value: `${result.currentStatus.helpfulCount} helpful / ${result.currentStatus.harmfulCount} harmful • ${result.currentStatus.effectiveness}`,
        },
      ],
      { indent: "  ", width: maxWidth },
    ),
  );
  console.log("");

  const { bullet } = result;
  console.log(chalk.bold(`${definitionLabel(bullet)} • ${bullet.state}`));
  console.log(divider);
  if (bullet.deprecated) {
    console.log(chalk.yellow("  Historical entry only. This guidance has been retired."));
    if (bullet.deprecationReason) console.log(`  Reason: ${bullet.deprecationReason}`);
    if (bullet.replacedBy) console.log(`  Replaced by: ${bullet.replacedBy}`);
  }
  for (const line of wrapText(result.bullet.content, wrapWidth)) {
    console.log(`  ${line}`);
  }
  console.log("");

  console.log(chalk.bold("Reasoning"));
  console.log(divider);
  if (result.reasoning) {
    const reasoningText = verbose ? result.reasoning : truncate(result.reasoning, 400);
    for (const line of wrapText(reasoningText, wrapWidth)) {
      console.log(chalk.gray(`  ${line}`));
    }
  } else {
    console.log(chalk.dim("  (No original reasoning recorded)"));
  }
  console.log("");

  console.log(chalk.bold(`Sources (${result.sourceSessions.length})`));
  console.log(divider);
  if (result.sourceSessions.length === 0) {
    console.log(chalk.dim("  (No source sessions recorded)"));
  } else {
    for (let i = 0; i < result.sourceSessions.length; i++) {
      const s = result.sourceSessions[i];
      const pathShort = s.path.split(/[\\/]/).slice(-2).join("/");
      console.log(`  ${i + 1}. ${chalk.blue(pathShort)}${s.date ? chalk.dim(` • ${s.date}`) : ""}`);
      if (s.snippet) {
        for (const line of wrapText(`"${truncate(s.snippet, 140)}"`, wrapWidth - 2)) {
          console.log(chalk.dim(`     ${line}`));
        }
      }
    }
  }
  console.log("");

  if (result.evidence.length > 0) {
    console.log(chalk.bold("Evidence"));
    console.log(divider);
    for (const e of result.evidence) {
      for (const line of wrapText(`• ${truncate(e, 180)}`, wrapWidth)) {
        console.log(chalk.green(`  ${line}`));
      }
    }
    console.log("");
  }

  if (result.history) {
    const h = result.history;
    const label = h.source === "searchPointer" ? "search pointer" : "rule text";
    console.log(chalk.bold(`History evidence (${h.hits.length}, from ${label})`));
    console.log(divider);
    if (h.unavailable) {
      console.log(chalk.yellow(`  History unavailable: ${h.unavailable}`));
    } else if (h.hits.length === 0) {
      console.log(chalk.dim("  No matching sessions in cass history."));
    }
    for (const [index, hit] of h.hits.entries()) {
      console.log(chalk.cyan(`  ${index + 1}. ${hit.sessionPath}:${hit.line}`) + chalk.dim(` (${hit.agent})`));
      for (const line of wrapText(truncate(hit.snippet, 200), wrapWidth - 2)) {
        console.log(chalk.dim(`    ${line}`));
      }
    }
    console.log(chalk.gray(`  ${h.command}`));
    if (h.hits.some(hit => hit.sourceId && hit.conversationId && hit.historyPolicyWorkspaces)) {
      console.log(chalk.dim(`  Pipe JSON from '${cli} why' to '${cli} evidence --hit N' to read a numbered message.`));
    }
    console.log("");
  }

  if (result.validationHistory) {
    const validation = result.validationHistory;
    console.log(chalk.bold(`Validation history (${validation.records.length} of ${validation.total})`));
    console.log(divider);
    for (const record of validation.records) {
      const verdict = record.verdict ?? (record.method === "disabled" ? "DISABLED" : "SKIPPED");
      const definition = record.matchesCurrentRule ? "Current instruction" : "Earlier or different instruction";
      const confidence = record.confidence === undefined ? "" : ` • confidence ${Math.round(record.confidence * 100)}%`;
      console.log(chalk.cyan(`  ${record.validatedAt} • ${verdict} • ${record.method}${confidence}`));
      console.log(chalk.dim(`    ${definition} • ${definitionLabel(record.rule)} • suggested ${record.suggestedState}`));
      if (!record.matchesCurrentRule || verbose) {
        for (const line of wrapText(truncate(record.rule.content, verbose ? 600 : 240), wrapWidth - 2)) {
          console.log(chalk.gray(`    Evaluated: ${line}`));
        }
      }
      for (const line of wrapText(truncate(record.reason, verbose ? 600 : 300), wrapWidth - 2)) {
        console.log(`    ${line}`);
      }
      console.log(chalk.dim(`    Proposed from ${record.sourceSession} (diary ${record.sourceDiaryId})`));
      for (const evidence of record.evidence) {
        const target = evidence.origin?.sshTarget ?? evidence.origin?.host ?? evidence.host;
        const host = isRemoteValidationEvidence(evidence) && target ? ` [${target}]` : "";
        const line = evidence.lineNumber === undefined ? "" : `:${evidence.lineNumber}`;
        const polarity = evidence.supports ? "Supports" : "Contradicts";
        console.log(chalk.cyan(`    ${polarity}${host}: ${evidence.sessionPath}${line}`));
        for (const excerpt of wrapText(truncate(evidence.snippet, verbose ? 1000 : 300), wrapWidth - 4)) {
          console.log(chalk.gray(`      ${excerpt}`));
        }
      }
      for (const issue of record.historyIssues ?? []) {
        for (const line of wrapText(truncate(issue, verbose ? 600 : 240), wrapWidth - 2)) {
          console.log(chalk.yellow(`    History limitation: ${line}`));
        }
      }
    }
    if (validation.omitted > 0) console.log(chalk.dim(`  ${validation.omitted} older validation record(s) omitted.`));
    console.log("");
  }

  if (result.diaryEntries.length > 0) {
    console.log(chalk.bold("Related diary entries"));
    console.log(divider);
    for (const d of result.diaryEntries) {
      for (const line of wrapText(`${d.date}: ${truncate(d.content, 200)}`, wrapWidth)) {
        console.log(chalk.dim(`  ${line}`));
      }
    }
    console.log("");
  }

  if (result.feedbackHistory.length > 0) {
    console.log(
      chalk.bold(
        `Feedback history (${result.currentStatus.helpfulCount} helpful, ${result.currentStatus.harmfulCount} harmful)`,
      ),
    );
    console.log(divider);

    for (const f of result.feedbackHistory.slice(0, verbose ? 10 : 5)) {
      const badge =
        f.type === "helpful" ? chalk.green(icon("success")) : chalk.red(icon("failure"));
      const session = f.sessionPath ? ` • ${path.basename(f.sessionPath)}` : "";
      const detail =
        f.type === "harmful"
          ? f.reason && f.context
            ? `${f.reason}: ${truncate(f.context, 80)}`
            : f.reason
              ? f.reason
              : f.context
                ? truncate(f.context, 80)
                : ""
          : f.context
            ? truncate(f.context, 80)
            : "";
      const suffix = detail ? ` • ${detail}` : "";
      console.log(`  ${f.timestamp.slice(0, 10)} ${badge} ${f.type}${session}${suffix}`);
    }
    if (result.feedbackHistory.length > (verbose ? 10 : 5)) {
      console.log(chalk.dim(`  … (${result.feedbackHistory.length - (verbose ? 10 : 5)} more)`));
    }
    console.log("");
  }

  console.log(
    chalk.gray(
      `${formatTipPrefix()}Next: '${cli} playbook get ${bullet.id}'` +
        (bullet.deprecated ? "" : ` or '${cli} mark ${bullet.id} --helpful|--harmful --reason "..."'`),
    ),
  );
}
