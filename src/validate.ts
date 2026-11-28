import { type CassRunner, safeCassSearch } from "./cass.js";
import { type LLMIO, runValidator, type ValidatorResult } from "./llm.js";
import { containsCmSubprocessPayload, isCmSubprocessTranscriptPath } from "./subprocess-tag.js";
import {
  type CassHit,
  type Config,
  type DecisionLogEntry,
  type EvidenceGateResult,
  type PlaybookDelta,
  type ValidationResult,
} from "./types.js";
import { extractKeywords, log, now } from "./utils.js";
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

/** Use a remote host's own path namespace; only local evidence can resolve local aliases. */
function sessionKey(hit: CassHit): string {
  return hit.origin?.kind === "remote"
    ? JSON.stringify(["remote", hit.origin.host, hit.source_path])
    : normalizeWorkspacePath(hit.source_path);
}

export async function collectValidationEvidence(
  content: string,
  config: Config,
  runner?: CassRunner,
  proposal?: Extract<PlaybookDelta, { type: "add" }>,
): Promise<{ gate: EvidenceGateResult; hits: CassHit[] }> {
  const keywords = extractKeywords(content);
  const projectScoped = proposal?.bullet.scope === "workspace";
  const workspace = projectScoped ? proposal.bullet.workspace?.trim() : undefined;
  if (!keywords.length || (projectScoped && !workspace)) {
    return { gate: assessEvidence([], !keywords.length
      ? "No meaningful keywords found for evidence search. Proposing as draft."
      : "Workspace unknown. Proposing as draft."), hits: [] };
  }

  // Workspace identity is defined by the local checkout. An identical absolute
  // path on a remote host does not establish it as the same project.
  const searchConfig = workspace && config.remoteCass?.enabled
    ? { ...config, remoteCass: { ...config.remoteCass, enabled: false } } : config;
  const hits = await safeCassSearch(
    keywords.join(" "),
    { limit: 20, days: config.validationLookbackDays, workspace },
    config.cassPath, searchConfig, runner,
  );

  const excluded = new Set<string>();
  if (proposal?.sourceSession?.trim()) excluded.add(normalizeWorkspacePath(proposal.sourceSession));
  // One marked snippet identifies the whole cm-generated transcript. Its
  // other hits can contain convincing success/failure language copied from
  // the same prompt, even when those snippets omit the marker.
  for (const hit of hits) {
    if (hit.source_path.trim() && (containsCmSubprocessPayload(hit.snippet) ||
        isCmSubprocessTranscriptPath(hit.source_path, config.cliSubprocessCwd))) {
      excluded.add(sessionKey(hit));
    }
  }
  const evidence = hits.filter(hit =>
    hit.source_path.trim() && !excluded.has(sessionKey(hit)) &&
    (!workspace || (hit.origin?.kind !== "remote" && !!hit.workspace && workspaceMatches(workspace, hit.workspace))),
  ).slice(0, 20);
  return { gate: assessEvidence(evidence), hits: evidence };
}

export async function evidenceCountGate(content: string, config: Config, runner?: CassRunner): Promise<EvidenceGateResult> {
  return (await collectValidationEvidence(content, config, runner)).gate;
}

function assessEvidence(hits: CassHit[], emptyReason = "No historical evidence found. Proposing as draft."): EvidenceGateResult {
  const sessions = new Set<string>();
  const successSessions = new Set<string>();
  const failureSessions = new Set<string>();

  for (const hit of hits) {
    const sessionPath = sessionKey(hit);
    sessions.add(sessionPath);

    const snippet = hit.snippet;
    // Use word-boundary aware patterns to reduce false positives
    if (matchesPatterns(snippet, SUCCESS_PATTERNS)) successSessions.add(sessionPath);
    if (matchesPatterns(snippet, FAILURE_PATTERNS)) failureSessions.add(sessionPath);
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

  if (successCount >= 5 && failureCount === 0) {
    return {
      passed: true,
      reason: `Strong success signal (${successCount} sessions). Auto-accepting.`,
      suggestedState: "active",
      sessionCount,
      successCount,
      failureCount,
    };
  }

  if (failureCount >= 3 && successCount === 0) {
    return {
      passed: false,
      reason: `Strong failure signal (${failureCount} sessions). Auto-rejecting.`,
      suggestedState: "draft",
      sessionCount,
      successCount,
      failureCount,
    };
  }

  return {
    passed: true,
    reason: "Evidence found but ambiguous. Proceeding to LLM validation.",
    suggestedState: "draft",
    sessionCount,
    successCount,
    failureCount,
  };
}

// --- Format Evidence for LLM ---

export function formatValidationEvidence(hits: CassHit[]): string {
  return hits
    .map(
      (h) => `
Session: ${h.source_path}${h.origin?.kind === "remote" ? ` [${h.origin.host}]` : ""}
Snippet: "${h.snippet}"
Relevance: ${h.score}
`,
    )
    .join("\n---\n");
}

// --- Main Validator ---

export async function validateDelta(
  delta: PlaybookDelta,
  config: Config,
  runner?: CassRunner,
  io?: LLMIO,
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

  if (!config.validationEnabled) {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "skipped",
      reason: "Validation disabled in config",
      content: delta.bullet.content?.slice(0, 100),
    });
    return { valid: true, decisionLog };
  }

  const content = delta.bullet.content || "";
  if (content.length < 15) {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "skipped",
      reason: `Content too short (${content.length} chars < 15)`,
      content: content.slice(0, 100),
    });
    return { valid: true, decisionLog };
  }

  // 1. Run Gate
  const { gate, hits } = await collectValidationEvidence(content, config, runner, delta);

  if (!gate.passed) {
    log(`Rule rejected by evidence gate: ${gate.reason}`);
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "rejected",
      reason: gate.reason,
      content: content.slice(0, 100),
      details: {
        sessionCount: gate.sessionCount,
        successCount: gate.successCount,
        failureCount: gate.failureCount,
      },
    });
    return { valid: false, gate, decisionLog };
  }

  if (gate.suggestedState === "active") {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "accepted",
      reason: `Auto-accepted by evidence gate: ${gate.reason}`,
      content: content.slice(0, 100),
      details: {
        sessionCount: gate.sessionCount,
        successCount: gate.successCount,
        failureCount: gate.failureCount,
      },
    });
    return {
      valid: true,
      gate,
      result: {
        valid: true,
        verdict: "ACCEPT",
        confidence: 1.0,
        reason: gate.reason,
        evidence: [],
        approved: true,
        supportingEvidence: [],
        contradictingEvidence: [],
      },
      decisionLog,
    };
  }

  // Optimize: If gate suggests "draft" but found no corroborating success
  // signal (successCount === 0), skip LLM validation and accept as a draft
  // immediately. The LLM validator judges a rule purely on historical
  // corroboration, so an uncorroborated novel lesson would be REJECTED rather
  // than drafted — contradicting the documented "candidates until proven"
  // design. This covers both "no history" (sessionCount === 0) AND the common
  // "near-noise hits with no success language" case (sessionCount > 0 &&
  // successCount === 0); a plain sessionCount === 0 check missed the latter,
  // since a cass keyword search almost always returns *some* sessions (#54,
  // finding A). The strong-failure case (failureCount >= 3 && successCount ===
  // 0) is already rejected upstream by the gate (!gate.passed), so this only
  // widens the *draft* path — a bullet that DID accumulate successes
  // (successCount > 0) still flows through to LLM validation as before. This
  // is provider-independent (it changes validation for all providers).
  if (gate.suggestedState === "draft" && gate.successCount === 0) {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "accepted",
      reason: `Accepted as draft (novel/uncorroborated, no success signal): ${gate.reason}`,
      content: content.slice(0, 100),
    });
    return {
      valid: true,
      gate,
      decisionLog,
    };
  }

  // 2. Run LLM
  const formattedEvidence = formatValidationEvidence(hits);

  const rawResult = await runValidator(content, formattedEvidence, config, io);
  const result = normalizeValidatorVerdict(rawResult);

  const finalVerdict = result.verdict as "ACCEPT" | "REJECT" | "ACCEPT_WITH_CAUTION" | "REFINE";

  // Map object array to string array for 'evidence' field (legacy/schema compatibility)
  const evidenceStrings = result.evidence.map((e) => e.snippet);

  // Map object array to ValidationEvidence[] for supporting/contradicting
  const supporting = result.evidence
    .filter((e) => e.supports)
    .map((e) => ({
      sessionPath: e.sessionPath,
      snippet: e.snippet,
      supports: true,
      confidence: 1.0, // Default confidence
    }));

  const contradicting = result.evidence
    .filter((e) => !e.supports)
    .map((e) => ({
      sessionPath: e.sessionPath,
      snippet: e.snippet,
      supports: false,
      confidence: 1.0,
    }));

  // Log LLM validation decision
  decisionLog.push({
    timestamp: now(),
    phase: "add",
    action: result.valid ? "accepted" : "rejected",
    reason: `LLM validation: ${finalVerdict} - ${result.reason}`,
    content: content.slice(0, 100),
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
