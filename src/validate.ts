import { type CassRunner, cassSessionKey, cassSessionReference, safeCassSearchWithDegraded } from "./cass.js";
import { getSanitizeConfig } from "./config.js";
import { findDiariesBySessions } from "./diary.js";
import { getValidatorInputIssue, type LLMIO, runValidator, VALIDATOR_EVIDENCE_CHARS, type ValidatorResult } from "./llm.js";
import { learningEvidenceSnippet, sanitize } from "./sanitize.js";
import { containsCmSubprocessPayload, isCmSubprocessTranscriptPath } from "./subprocess-tag.js";
import {
  type CassHit,
  type Config,
  type DecisionLogEntry,
  type EvidenceGateResult,
  type PlaybookDelta,
  type RuleValidationRecord,
  type SessionStatus,
  type ValidationResult,
} from "./types.js";
import { extractKeywords, now, parseRemoteSessionReference } from "./utils.js";
import { normalizeWorkspacePath, workspaceMatches } from "./workspace.js";

// --- Verdict Normalization ---

/**
 * Normalize LLM validator result to our internal verdict types.
 * Maps REFINE to ACCEPT_WITH_CAUTION with reduced confidence, and treats a
 * native ACCEPT_WITH_CAUTION as a non-rejecting (valid) verdict.
 *
 * `runValidator` sets `valid = (verdict === 'ACCEPT')`, so a model that
 * answers ACCEPT_WITH_CAUTION directly (an accept *variant* the validator
 * prompt explicitly offers) would otherwise keep `valid=false` and be dropped
 * during reflection — even though the standalone `cm validate` command treats
 * the same verdict as non-rejecting. That cross-path inconsistency silently
 * discarded cautiously-accepted rules (#54); rescue it here to match.
 */
export function normalizeValidatorVerdict(result: ValidatorResult): ValidatorResult {
  if (result.verdict === "REFINE") {
    return {
      ...result,
      verdict: "ACCEPT_WITH_CAUTION",
      valid: true,
      confidence: result.confidence * 0.8, // Reduce confidence for refined rules
    };
  }
  if (result.verdict === "ACCEPT_WITH_CAUTION") {
    return { ...result, valid: true };
  }
  return result;
}

// --- Pre-LLM Gate ---

// Word boundary patterns to avoid false positives like "fixed-width" or "error handling worked"
// These patterns match the words as standalone or at phrase boundaries
const SUCCESS_PATTERNS = [
  /\bfixed\s+(the|a|an|this|that|it)\b/i, // "fixed the bug" but not "fixed-width"
  /\bsuccessfully\b/i, // "successfully deployed"
  /\bsuccess\b(?!ful)/i, // "success" but not "successful" (needs context)
  /\bsolved\s+(the|a|an|this|that|it)\b/i, // "solved the issue"
  /\bworking\s+now\b/i, // "working now"
  /\bworks\s+(now|correctly|properly)\b/i, // "works correctly"
  /\bresolved\b/i, // "resolved"
];

const FAILURE_PATTERNS = [
  /\bfailed\s+(to|with)\b/i, // "failed to compile" but not "failed CI" (could be action)
  /\berror:/i, // "error:" prefix common in logs
  /\b(threw|throws)\s+.*error\b/i, // "threw an error"
  /\bbroken\b/i, // "broken"
  /\bcrash(ed|es|ing)?\b/i, // "crashed", "crashes"
  /\bbug\s+(in|found|caused)\b/i, // "bug in", "bug found"
  /\bdoesn't\s+work\b/i, // "doesn't work"
];

function matchesPatterns(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

type ValidationHit = CassHit & { diaryStatus?: SessionStatus };

export async function collectValidationEvidence(
  content: string,
  config: Config,
  runner?: CassRunner,
  proposal?: Extract<PlaybookDelta, { type: "add" }>,
  replacedRules?: RuleValidationRecord["replacedRules"],
): Promise<{ gate: EvidenceGateResult; hits: ValidationHit[] }> {
  const scope = proposal?.bullet.scope ?? "global";
  const scopeKey = proposal?.bullet.scopeKey?.trim();
  const workspace = scope === "workspace" ? proposal?.bullet.workspace?.trim() : undefined;
  // Tokenization and selector quoting can erase the delimiters that identify
  // protected text. Check the original rule before deriving any archive query.
  const issue = getValidatorInputIssue(content, config, { ...proposal?.bullet, scope, replacedRules });
  if (issue) return { gate: assessEvidence([], issue), hits: [] };

  const keywords = extractKeywords(content);
  if (!keywords.length) {
    return { gate: assessEvidence([], "No meaningful keywords found for evidence search. Proposing as draft."), hits: [] };
  }

  // Workspace identity is defined by the local checkout. An identical absolute
  // path on a remote host does not establish it as the same project.
  const searchConfig = workspace && config.remoteCass?.enabled
    ? { ...config, remoteCass: { ...config.remoteCass, enabled: false } } : config;
  // cass ranks messages. The first page can consist entirely of the proposing
  // transcript, or one long session with dozens of matches. Search a bounded
  // window for independent sessions; SSH limits each origin to five per page.
  // cass supports quoted phrases but does not consistently honor escaped
  // quotes. Keep selectors out of query syntax, preserving the exact identity
  // separately for the validator. This hint cannot establish applicability.
  const selectorHint = scope !== "global" && scope !== "workspace"
    ? scopeKey!.replace(/["\\\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  const query = [selectorHint ? `"${selectorHint}"` : "", ...keywords].filter(Boolean).join(" ");
  const pageSize = searchConfig.remoteCass?.enabled && searchConfig.remoteCass.hosts.length ? 5 : 20;
  const bySession = new Map<string, Map<string, CassHit>>();
  const excluded = new Set<string>();
  if (proposal?.sourceSession?.trim()) {
    // Reflection preserves SSH provenance in a host-qualified reference.
    // Match cassSessionKey's identity, not a local path made from that URI:
    // the proposing transcript can never corroborate its own lesson, while
    // an equal pathname on another machine remains independent evidence.
    const remote = parseRemoteSessionReference(proposal.sourceSession.trim());
    excluded.add(remote
      ? JSON.stringify(["remote", remote.host, remote.sessionPath])
      : normalizeWorkspacePath(proposal.sourceSession));
  }
  const seenPages = new Set<string>();
  let evidence: ValidationHit[] = [];
  const historyIssues: string[] = [];
  for (let page = 0; page < 8; page++) {
    const pageResult = await safeCassSearchWithDegraded(query, {
      limit: pageSize, offset: page * pageSize, days: config.validationLookbackDays, workspace,
    }, config.cassPath, searchConfig, runner);
    const { hits, degraded, remoteDegraded } = pageResult;
    if (degraded) historyIssues.push(`local: ${degraded.reason}`);
    for (const issue of remoteDegraded ?? []) historyIssues.push(`${issue.host}: ${issue.reason}`);
    if (!hits.length) break;
    const fingerprint = JSON.stringify(hits.map(hit => [hit.origin, hit.source_path, hit.line_number]));
    if (seenPages.has(fingerprint)) break;
    seenPages.add(fingerprint);
    for (const hit of hits) {
      if (!hit.source_path.trim()) continue;
      const key = cassSessionKey(hit);
      // A marker on a later page invalidates earlier excerpts from this session.
      if (containsCmSubprocessPayload(hit.snippet) || containsCmSubprocessPayload(hit.title ?? "") ||
          isCmSubprocessTranscriptPath(hit.source_path, config.cliSubprocessCwd)) {
        excluded.add(key);
        bySession.delete(key);
        continue;
      }
      const snippet = learningEvidenceSnippet(hit.snippet);
      if (excluded.has(key) || !snippet || snippet.length > VALIDATOR_EVIDENCE_CHARS ||
          (workspace && (hit.origin?.kind === "remote" || !hit.workspace || !workspaceMatches(workspace, hit.workspace)))) continue;
      const snippets = bySession.get(key) ?? new Map<string, CassHit>();
      if (!snippets.has(snippet)) snippets.set(snippet, { ...hit, snippet });
      bySession.set(key, snippets);
    }
    evidence = selectValidationEvidence(bySession);
    if (historyIssues.length > 0 || hits.length < pageSize || new Set(evidence.map(cassSessionKey)).size >= MAX_EVIDENCE_HITS) break;
  }
  let gate = assessEvidence(evidence);
  if (evidence.length && !historyIssues.length && !hasValidationOutcomeSignal(gate)) {
    // A matching message often describes the procedure while the result is
    // recorded elsewhere in that session. Look up its diary in one batch. A
    // remote path belongs to its SSH target, even when a local file shares it.
    const reference = (hit: CassHit) => hit.origin?.kind === "remote" ? cassSessionReference(hit) : cassSessionKey(hit);
    const references = [...new Set(evidence.map(reference))];
    const diaries = await findDiariesBySessions(references, config.diaryDir);
    evidence = evidence.map(hit => {
      const diary = diaries.get(reference(hit));
      // Legacy fast diaries called even an unfinished request successful and
      // did not identify their writer. That default cannot supply an outcome.
      if (!diary || diary.status === "unknown" || (diary.status === "success" && !diary.statusSource)) return hit;
      return { ...hit, diaryStatus: diary.status };
    });
    gate = assessEvidence(evidence);
  }
  if (historyIssues.length > 0) {
    gate.historyIssues = historyIssues;
    gate.reason = `History search incomplete (${historyIssues.join(", ")}). Retaining the proposed rule as a draft.`;
  }
  return { gate, hits: evidence };
}

export async function evidenceCountGate(content: string, config: Config, runner?: CassRunner): Promise<EvidenceGateResult> {
  return (await collectValidationEvidence(content, config, runner)).gate;
}

function assessEvidence(hits: ValidationHit[], emptyReason = "No historical evidence found. Proposing as draft."): EvidenceGateResult {
  const sessions = new Set<string>();
  const successSessions = new Set<string>();
  const failureSessions = new Set<string>();

  for (const hit of hits) {
    const sessionPath = cassSessionKey(hit);
    sessions.add(sessionPath);

    const snippet = hit.snippet;
    // Use word-boundary aware patterns to reduce false positives
    if (matchesPatterns(snippet, SUCCESS_PATTERNS) || hit.diaryStatus === "success" || hit.diaryStatus === "mixed") successSessions.add(sessionPath);
    if (matchesPatterns(snippet, FAILURE_PATTERNS) || hit.diaryStatus === "failure" || hit.diaryStatus === "mixed") failureSessions.add(sessionPath);
  }

  const sessionCount = sessions.size;
  // Count sessions (not individual hits) to avoid overweighting a single session with many matches.
  const successCount = successSessions.size;
  const failureCount = failureSessions.size;

  if (sessionCount === 0) {
    return {
      passed: true,
      reason: emptyReason,
      suggestedState: "draft",
      sessionCount,
      successCount,
      failureCount,
    };
  }

  // Search matches are not evidence that the proposed instruction was followed.
  // A successful session can support the opposite advice; a failure can be the
  // very reason a correct prohibition exists. Sentiment counts select whether
  // there is an outcome to investigate, never whether a rule is true or false.
  return {
    passed: true,
    reason: successCount === 0 && failureCount === 0
      ? "Historical matches have no outcome signal. Proposing as draft."
      : `Historical outcomes are ambiguous about the proposed rule (${successCount} successful, ${failureCount} failed sessions). Proceeding to LLM validation.`,
    suggestedState: "draft",
    sessionCount,
    successCount,
    failureCount,
  };
}

/** Neither success nor failure language proves support, but either warrants judgment. */
export function hasValidationOutcomeSignal(gate: EvidenceGateResult): boolean {
  return (gate.successCount ?? 0) > 0 || (gate.failureCount ?? 0) > 0;
}

// --- Format Evidence for LLM ---

const MAX_EVIDENCE_HITS = 20;
const EVIDENCE_SEPARATOR = "\n---\n";
const EVIDENCE_INSTRUCTIONS = `These are search matches, not proof that the proposed rule was followed.
Judge whether the actual instruction is supported or contradicted, including its
negation, conditions, and exceptions. A failed session can support a prohibition;
a successful session can support the opposite of the proposed rule.
A session diary's status only reports its overall outcome. It is not citable proof
that a particular instruction was followed or caused the outcome.
For each supporting or contradicting evidence entry, cite its evidence number
followed by the complete Snippet, for example "[1] exact snippet text".
Copy the Snippet exactly; do not invent citations or paraphrase them.

`;

function evidenceEntry(h: ValidationHit, number: number): string {
  return `
Evidence [${number}]
Session: ${h.source_path}${h.origin?.kind === "remote" ? ` [${h.origin.host}]` : ""}
Snippet: "${h.snippet}"
Session diary outcome: ${h.diaryStatus ?? "unknown"}
Relevance: ${h.score}
`;
}

export function formatValidationEvidence(hits: ValidationHit[]): string {
  return EVIDENCE_INSTRUCTIONS + hits.map((hit, i) => evidenceEntry(hit, i + 1)).join(EVIDENCE_SEPARATOR);
}

function selectValidationEvidence(bySession: Map<string, Map<string, CassHit>>): CassHit[] {
  // Allocate one excerpt per session before taking a second. Prefer messages
  // with an observable outcome, regardless of its polarity, within a session.
  const hasOutcome = (hit: CassHit) => matchesPatterns(hit.snippet, SUCCESS_PATTERNS) ||
    matchesPatterns(hit.snippet, FAILURE_PATTERNS);
  const groups = [...bySession.values()].map(snippets => [...snippets.values()].sort((a, b) =>
    Number(hasOutcome(b)) - Number(hasOutcome(a)) || (b.score ?? 0) - (a.score ?? 0)));
  const selected: CassHit[] = [];
  let remaining = VALIDATOR_EVIDENCE_CHARS - EVIDENCE_INSTRUCTIONS.length;
  for (let round = 0; groups.some(group => round < group.length); round++) {
    for (const group of groups) {
      const hit = group[round];
      if (!hit) continue;
      const cost = evidenceEntry(hit, selected.length + 1).length + (selected.length ? EVIDENCE_SEPARATOR.length : 0);
      if (cost > remaining) continue;
      selected.push(hit);
      remaining -= cost;
      if (selected.length === MAX_EVIDENCE_HITS) return selected;
    }
  }
  return selected;
}

/** Bind model citations to the evidence actually supplied, before granting trust. */
export function groundValidatorVerdict(
  rawResult: ValidatorResult,
  hits: CassHit[],
): { result: ValidatorResult; suggestedState: "draft" | "active" } {
  const result = normalizeValidatorVerdict(rawResult);
  const normalized = (text: string): string => text.trim().replace(/\s+/g, " ");
  const bySnippet = new Map<string, CassHit[]>();
  for (const hit of hits) {
    const snippet = normalized(hit.snippet);
    if (!snippet) continue;
    const matches = bySnippet.get(snippet) ?? [];
    matches.push(hit);
    bySnippet.set(snippet, matches);
  }

  const evidence: ValidatorResult["evidence"] = [];
  const seen = new Set<string>();
  const supporting = new Set<string>();
  const contradicting = new Set<string>();
  let ungrounded = 0;
  for (const citation of result.evidence) {
    const text = normalized(citation.snippet);
    const numbered = /^\[(\d+)\]\s+([\s\S]+)$/.exec(text);
    const quote = numbered ? numbered[2] : text;
    const unquoted = quote.startsWith('"') && quote.endsWith('"') ? quote.slice(1, -1) : quote;
    const candidates = bySnippet.get(quote) ?? bySnippet.get(unquoted) ?? [];
    const cited = numbered ? hits[Number(numbered[1]) - 1] : undefined;
    const matches = numbered ? candidates.filter(hit => hit === cited) : candidates;
    // Identical snippets in several sessions are ambiguous without an explicit
    // evidence number. One generic quote cannot become five independent votes.
    if (matches.length === 0 || (!numbered && new Set(matches.map(cassSessionKey)).size !== 1)) {
      ungrounded++;
      continue;
    }
    for (const hit of matches) {
      const session = cassSessionKey(hit);
      (citation.supports ? supporting : contradicting).add(session);
      const key = JSON.stringify([session, hit.snippet, citation.supports]);
      if (seen.has(key)) continue;
      seen.add(key);
      evidence.push({
        sessionPath: hit.source_path, snippet: hit.snippet, supports: citation.supports,
        lineNumber: hit.line_number,
        ...(hit.origin?.kind === "remote" ? { host: hit.origin.host } : {}),
        // Coordinates come only from the quoted archive hit, never the model.
        ...(hit.origin ? { origin: { ...hit.origin } } : {}),
        ...(hit.source_id != null ? { sourceId: hit.source_id } : {}),
        ...(typeof hit.conversation_id === "number" && Number.isSafeInteger(hit.conversation_id) && hit.conversation_id > 0
          ? { conversationId: hit.conversation_id } : {}),
        ...(hit.workspace !== undefined ? { workspace: hit.workspace } : {}),
      });
    }
  }

  // Keep the original five-independent-session bar, now based on citations
  // that the validator explicitly judged to support this instruction. A
  // proposed refinement was not the original search target and stays a draft.
  const active = result.verdict === "ACCEPT" && supporting.size >= 5 &&
    contradicting.size === 0 && ungrounded === 0 && !result.suggestedRefinement;
  const unsupportedAccept = result.verdict === "ACCEPT" &&
    (supporting.size === 0 || contradicting.size > 0 || ungrounded > 0);
  // Rejection loses the candidate; refinement rewrites its instruction.
  // Preserve the original when the model's rationale relies on invented
  // citations, even if it mixed those with legitimate excerpts.
  const unsupportedReject = result.verdict === "REJECT" && (contradicting.size === 0 || ungrounded > 0);
  const unsupportedRefinement = !!result.suggestedRefinement && (evidence.length === 0 || ungrounded > 0);
  const cautious = unsupportedAccept || unsupportedReject || unsupportedRefinement;
  const citationNote = ungrounded > 0
    ? `Ignored ${ungrounded} citation(s) that do not quote the supplied history.`
    : "";
  let draftNote = "";
  if (unsupportedReject && contradicting.size === 0) {
    draftNote = "Retained the original rule as a draft because the rejection cites no verifiable contradiction.";
  } else if (unsupportedReject || unsupportedRefinement) {
    draftNote = "Retained the original rule as a draft because the proposed change lacks fully grounded citations.";
  } else if (result.valid && !active) {
    draftNote = "Retained as a draft until independent evidence supports the exact instruction.";
  }
  return {
    result: {
      ...result,
      ...(cautious ? { valid: true, verdict: "ACCEPT_WITH_CAUTION" as const,
        confidence: Math.min(result.confidence, 0.6) } : {}),
      ...(unsupportedReject || unsupportedRefinement ? { suggestedRefinement: undefined } : {}),
      evidence,
      reason: [result.reason, citationNote, draftNote].filter(Boolean).join(" "),
    },
    suggestedState: active ? "active" : "draft",
  };
}

// --- Main Validator ---

export async function validateDelta(
  delta: PlaybookDelta,
  config: Config,
  runner?: CassRunner,
  io?: LLMIO,
  replacedRules?: RuleValidationRecord["replacedRules"],
): Promise<{
  valid: boolean;
  result?: ValidationResult;
  gate?: EvidenceGateResult;
  decisionLog?: DecisionLogEntry[];
}> {
  const decisionLog: DecisionLogEntry[] = [];

  if (delta.type !== "add") {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "skipped",
      reason: `Non-add delta type: ${delta.type}`,
      content: undefined,
    });
    return { valid: true, decisionLog };
  }

  const content = delta.bullet.content || "";
  const preview = sanitize(content, getSanitizeConfig(config)).slice(0, 100);
  if (!config.validationEnabled) {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "skipped",
      reason: "Validation disabled in config",
      content: preview,
    });
    return { valid: true, decisionLog };
  }

  if (content.length < 15) {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "skipped",
      reason: `Content too short (${content.length} chars < 15)`,
      content: preview,
    });
    return { valid: true, decisionLog };
  }

  // 1. Gather independent history. The gate never infers rule support from
  // session-level success/failure counts.
  const { gate, hits } = await collectValidationEvidence(content, config, runner, delta, replacedRules);

  // Novel lessons and uninformative search matches remain usable candidates
  // without paying an LLM to reject them for lack of corroboration (#54).
  // Failure-only history is informative too: the model must determine whether
  // it contradicts the proposed rule or supports a corrective prohibition.
  if (gate.historyIssues?.length || !hasValidationOutcomeSignal(gate)) {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "accepted",
      reason: gate.historyIssues?.length ? gate.reason : `Accepted as draft (novel/uncorroborated, no outcome signal): ${gate.reason}`,
      content: preview,
    });
    return {
      valid: true,
      gate,
      decisionLog,
    };
  }

  // 2. Run LLM
  const formattedEvidence = formatValidationEvidence(hits);

  const rawResult = await runValidator(content, formattedEvidence, config, io, {
    scope: delta.bullet.scope ?? "global", scopeKey: delta.bullet.scopeKey, workspace: delta.bullet.workspace,
    kind: delta.bullet.kind, type: delta.bullet.type, isNegative: delta.bullet.isNegative,
    replacedRules,
  });
  const grounded = groundValidatorVerdict(rawResult, hits);
  const result = grounded.result;
  gate.suggestedState = grounded.suggestedState;

  const finalVerdict = result.verdict as "ACCEPT" | "REJECT" | "ACCEPT_WITH_CAUTION" | "REFINE";

  // Map object array to string array for 'evidence' field (legacy/schema compatibility)
  const evidenceStrings = result.evidence.map((e) => e.snippet);

  // Map object array to ValidationEvidence[] for supporting/contradicting
  const supporting = result.evidence
    .filter((e) => e.supports)
    .map((e) => ({
      ...e,
      supports: true,
      confidence: 1.0, // Default confidence
    }));

  const contradicting = result.evidence
    .filter((e) => !e.supports)
    .map((e) => ({
      ...e,
      supports: false,
      confidence: 1.0,
    }));

  // Log LLM validation decision
  decisionLog.push({
    timestamp: now(),
    phase: "add",
    action: result.valid ? "accepted" : "rejected",
    reason: `LLM validation: ${finalVerdict} - ${result.reason}`,
    content: preview,
    details: {
      verdict: finalVerdict,
      confidence: result.confidence,
      supportingCount: supporting.length,
      contradictingCount: contradicting.length,
    },
  });

  return {
    valid: result.valid,
    result: {
      ...result, // Spread raw props
      verdict: finalVerdict, // Override verdict if normalized
      evidence: evidenceStrings, // Override evidence with string[]
      refinedRule: result.suggestedRefinement, // Map suggestedRefinement -> refinedRule
      approved: result.valid,
      supportingEvidence: supporting,
      contradictingEvidence: contradicting,
    },
    gate,
    decisionLog,
  };
}
