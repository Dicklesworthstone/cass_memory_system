/**
 * why command - Show bullet origin evidence
 *
 * Answers "Why was this rule learned?" by showing original reasoning,
 * source sessions, evidence quotes, and feedback history.
 */

import path from "node:path";
import chalk from "chalk";
import { getSanitizeConfig, loadConfig, loadSourceRedactions } from "../config.js";
import { findDiariesBySessions, loadDiary } from "../diary.js";
import {
  formatKv,
  formatRule,
  formatTipPrefix,
  getOutputStyle,
  icon,
  wrapText,
} from "../output.js";
import { loadMergedPlaybookWithSources, type MergedPlaybookWithSources, validationMatchesRule } from "../playbook.js";
import { getEffectiveScore } from "../scoring.js";
import { compileExtraPatterns, sanitize } from "../sanitize.js";
import {
  type Config,
  type CassHitOrigin,
  type DiaryEntry,
  ErrorCode,
  type ErrorCodeType,
  type PlaybookBullet,
  type RuleValidationRecord,
} from "../types.js";
import { readSessionWorkspace, safeCassSearchWithDegraded } from "../cass.js";
import {
  cassSearchCommand,
  expandPath,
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
  bullet: {
    id: string;
    content: string;
    category: string;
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

function isRemoteValidationEvidence(evidence: RuleValidationRecord["evidence"][number]): boolean {
  return evidence.origin?.kind === "remote" || (!evidence.origin && Boolean(evidence.host)) ||
    /^cass-remote:/i.test(evidence.sessionPath.trim());
}

/** A derived rule can mix several projects; every known source protects its complete explanation. */
async function explanationSanitization(
  bullet: PlaybookBullet,
  config: Config,
  diaries: Iterable<DiaryEntry>,
  feedback: PlaybookBullet["feedbackEvents"],
  workspace?: string,
) {
  const sanitization = getSanitizeConfig(config);
  if (!sanitization.enabled) return sanitization;
  try {
    const patterns = new Set(sanitization.extraPatterns.map(pattern => pattern.trim()).filter(Boolean));
    const workspaces = new Set<string>([process.cwd()]);
    const addWorkspace = (source?: string) => {
      // Host-qualified provenance never authorizes local filesystem access.
      if (source && !/^cass-remote:/i.test(source.trim())) workspaces.add(source);
    };
    addWorkspace(workspace);
    addWorkspace(bullet.workspace);
    const seenSessions = new Set<string>();
    const addSession = (session?: string) => {
      if (!session || /^cass-remote:/i.test(session.trim())) return;
      const local = expandPath(session);
      if (!path.isAbsolute(local) || seenSessions.has(local)) return;
      seenSessions.add(local);
      addWorkspace(readSessionWorkspace(local));
    };
    for (const source of bullet.sourceSessions) addSession(source);
    for (const entry of feedback) addSession(entry.sessionPath);
    for (const record of bullet.validationHistory ?? []) {
      addSession(record.sourceSession);
      if (!/^cass-remote:/i.test(record.sourceSession.trim())) addWorkspace(record.sourceWorkspace);
      if (record.rule.scope === "workspace") addWorkspace(record.rule.workspace);
      for (const replaced of record.replacedRules ?? []) {
        if (replaced.rule.scope === "workspace") addWorkspace(replaced.rule.workspace);
      }
      for (const evidence of record.evidence) {
        if (isRemoteValidationEvidence(evidence)) continue;
        addWorkspace(evidence.workspace);
        addSession(evidence.sessionPath);
      }
    }
    for (const diary of diaries) {
      // Older/imported remote diaries may carry a bare remote workspace.
      // Its absolute spelling is not permission to inspect a local checkout.
      if (!/^cass-remote:/i.test(diary.sessionPath.trim())) addWorkspace(diary.workspace);
      addSession(diary.sessionPath);
      for (const related of diary.relatedSessions) {
        if (related.origin?.kind !== "remote") addSession(related.sessionPath);
      }
    }
    // No cross-request cache: a long-lived MCP server must see tightened policies immediately.
    for (const source of workspaces) {
      for (const pattern of await loadSourceRedactions(source)) patterns.add(pattern);
    }
    const extraPatterns = [...patterns];
    if (compileExtraPatterns(extraPatterns).length !== extraPatterns.length) throw new WhyPolicyError();
    return { ...sanitization, extraPatterns };
  } catch {
    // Never include private paths, malformed config contents or regex patterns in the protocol error.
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
): Promise<WhyHistory | undefined> {
  const pointer = redact(normalizeSearchPointer(redact(bullet.searchPointer ?? "")));
  const source: WhyHistory["source"] = pointer ? "searchPointer" : "content";
  const query = pointer || redact(bullet.content);
  const cassQuery = buildCassHistoryQuery(query);
  if (!cassQuery) return undefined;
  const days = config.validationLookbackDays;
  const result = await safeCassSearchWithDegraded(
    cassQuery,
    { limit, days, workspace, timeout: config.cassHistoryTimeoutSeconds },
    config.cassPath,
    config,
  );
  return {
    query,
    source,
    command: cassSearchCommand(cassQuery, days, workspace),
    hits: result.hits.slice(0, limit).map((h) => ({
      sessionPath: h.source_path,
      line: h.line_number,
      agent: h.agent,
      ...(h.timestamp ? { timestamp: h.timestamp } : {}),
      ...(h.origin ? { origin: h.origin } : {}),
      ...(h.source_id != null ? { sourceId: h.source_id } : {}),
      ...(h.conversation_id != null ? { conversationId: h.conversation_id } : {}),
      ...(h.workspace ? { workspace: h.workspace } : {}),
      snippet: truncate(redact(h.snippet).replace(/\s+/g, " ").trim(), 240),
    })),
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
  const sourceDiaries = new Map<string, DiaryEntry>();
  const sessionRefs: string[] = [];
  const diaryDir = path.resolve(expandPath(config.diaryDir));
  const references = new Set([...sourceSessions, ...feedback.flatMap(event => event.sessionPath ? [event.sessionPath] : [])]);
  for (const record of bullet.validationHistory ?? []) {
    references.add(record.sourceSession);
    for (const evidence of record.evidence) {
      if (!isRemoteValidationEvidence(evidence)) references.add(evidence.sessionPath);
    }
  }
  for (const sessionPath of references) {
    // Look up diaries by session path. If the value is a diary id or direct
    // diary JSON file under diaryDir, load it directly.
    let diary: DiaryEntry | null = null;
    const ref = (sessionPath || "").trim();
    if (ref && !/^cass-remote:/i.test(ref)) {
      const looksLikeId = !ref.includes("/") && !ref.includes("\\");
      if (looksLikeId) {
        const filename = ref.endsWith(".json") ? ref : `${ref}.json`;
        diary = await loadDiary(path.join(diaryDir, filename), config);
      } else {
        const resolved = path.resolve(expandPath(ref));
        const rel = path.relative(diaryDir, resolved);
        const isDiaryFile =
          resolved.endsWith(".json") &&
          rel !== "" &&
          !rel.startsWith("..") &&
          !path.isAbsolute(rel);
        if (isDiaryFile) {
          diary = await loadDiary(resolved, config);
        }
      }
    }
    if (diary) sourceDiaries.set(sessionPath, diary);
    else sessionRefs.push(sessionPath);
  }
  for (const [ref, diary] of await findDiariesBySessions(sessionRefs, config.diaryDir)) sourceDiaries.set(ref, diary);
  const sanitization = await explanationSanitization(bullet, config, sourceDiaries.values(), feedback, workspace);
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
    ? await searchHistoryEvidence(bullet, { ...config, sanitization }, verbose ? 10 : 5, workspace, redact)
    : undefined;
  const savedValidation = [...(bullet.validationHistory ?? [])]
    .sort((a, b) => b.validatedAt.localeCompare(a.validatedAt));
  const records = savedValidation.slice(0, verbose ? 20 : 10).map(record => ({
    ...record,
    // Compute against the actual instruction before two different secrets can both become [REDACTED].
    matchesCurrentRule: validationMatchesRule(record, bullet, sources),
    rule: { ...record.rule, content: redact(record.rule.content),
      ...(record.rule.scopeKey !== undefined ? { scopeKey: redact(record.rule.scopeKey) } : {}) },
    ...(record.replacedRules ? { replacedRules: record.replacedRules.map(replaced => ({
      ...replaced,
      rule: { ...replaced.rule, content: redact(replaced.rule.content),
        ...(replaced.rule.scopeKey !== undefined ? { scopeKey: redact(replaced.rule.scopeKey) } : {}) },
    })) } : {}),
    reason: redact(record.reason),
    evidence: record.evidence.map(evidence => ({ ...evidence, snippet: redact(evidence.snippet) })),
    ...(record.historyIssues ? { historyIssues: record.historyIssues.map(redact) } : {}),
  }));

  return {
    ...(history ? { history } : {}),
    ...(savedValidation.length > 0 ? { validationHistory: {
      total: savedValidation.length, omitted: savedValidation.length - records.length, records,
    } } : {}),
    bullet: {
      id: bullet.id,
      content: redact(bullet.content),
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

  console.log(chalk.bold("Rule"));
  console.log(divider);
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
    for (const hit of h.hits) {
      console.log(chalk.cyan(`  ${hit.sessionPath}:${hit.line}`) + chalk.dim(` (${hit.agent})`));
      for (const line of wrapText(truncate(hit.snippet, 200), wrapWidth - 2)) {
        console.log(chalk.dim(`    ${line}`));
      }
    }
    console.log(chalk.gray(`  ${h.command}`));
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
      console.log(chalk.dim(`    ${definition} • suggested ${record.suggestedState}`));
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
      `${formatTipPrefix()}Next: '${cli} playbook get ${result.bullet.id}' or '${cli} mark ${result.bullet.id} --helpful|--harmful --reason "..."'`,
    ),
  );
}
