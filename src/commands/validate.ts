import chalk from "chalk";
import type { CassRunner } from "../cass.js";
import { getSanitizeConfig, loadConfig } from "../config.js";
import { getValidatorInputIssue, type LLMIO, type ValidatorResult, runValidator, VALIDATOR_SCOPE_KEY_CHARS } from "../llm.js";
import { resolveRuleSanitization } from "../rule-privacy.js";
import { sanitize } from "../sanitize.js";
import { BulletScopeEnum, type RuleDefinition, type SessionStatus } from "../types.js";
import { printJsonResult } from "../utils.js";
import { collectValidationEvidence, formatValidationEvidence, groundValidatorVerdict, hasValidationOutcomeSignal } from "../validate.js";
import { normalizeWorkspacePath } from "../workspace.js";

type ValidateOptions = {
  json?: boolean;
  scope?: string;
  scopeKey?: string;
  workspace?: string;
  antiPattern?: boolean;
};

type ValidateDeps = {
  io?: LLMIO;
  cassRunner?: CassRunner;
};

interface ValidationOutput extends Omit<RuleDefinition, "content"> {
  proposedRule: string;
  verdict: "ACCEPT" | "REJECT" | "ACCEPT_WITH_CAUTION";
  confidence: number;
  reason: string;
  suggestedState: "draft" | "active";
  refinedRule?: string | null;
  citations: ValidatorResult["evidence"];
  historyIssues?: string[];
  evidence: Array<{ session: string; snippet: string; outcome?: string; diaryStatus?: SessionStatus; host?: string }>;
}

export async function validateCommand(
  proposedRule: string,
  options: ValidateOptions = {},
  deps: ValidateDeps = {},
): Promise<void> {
  const startedAtMs = Date.now();
  const command = "validate";
  if (!proposedRule || proposedRule.trim().length === 0) {
    throw new Error("Proposed rule text is required");
  }

  const parsedScope = BulletScopeEnum.safeParse(options.scope ?? (options.workspace === undefined ? "global" : "workspace"));
  if (!parsedScope.success) throw new Error("Scope must be global, workspace, language, framework, or task");
  const scope = parsedScope.data;
  const namedScope = scope !== "global" && scope !== "workspace";
  const scopeKey = options.scopeKey?.trim();
  if (namedScope && (!scopeKey || scopeKey.length > VALIDATOR_SCOPE_KEY_CHARS)) {
    throw new Error(`A ${scope} rule requires --scope-key with 1 to ${VALIDATOR_SCOPE_KEY_CHARS} characters`);
  }
  if (!namedScope && options.scopeKey !== undefined) {
    throw new Error("--scope-key requires language, framework, or task scope");
  }
  const requestedWorkspace = options.workspace?.trim();
  if (scope === "workspace" && !requestedWorkspace) {
    throw new Error("Workspace scope requires --workspace with a directory path");
  }
  if (scope !== "workspace" && options.workspace !== undefined) {
    throw new Error("--workspace requires workspace scope");
  }
  const workspace = requestedWorkspace ? normalizeWorkspacePath(requestedWorkspace) : undefined;
  const loadedConfig = await loadConfig({}, { cwd: workspace });
  const sanitization = await resolveRuleSanitization([], loadedConfig, { workspace });
  const config = { ...loadedConfig, sanitization };
  const policy = getSanitizeConfig(config);
  const redact = (value: string) => sanitize(value, policy);
  const interpretation = options.antiPattern
    ? { kind: "anti_pattern", type: "anti-pattern", isNegative: true } as const
    : { kind: "workflow_rule", type: "rule", isNegative: false } as const;
  const applicability = { scope, ...interpretation,
    ...(namedScope ? { scopeKey } : {}), ...(workspace ? { workspace } : {}) };
  // Check the operator's complete spelling before canonicalization can erase
  // protected path segments. The model and archive then share one identity.
  const inputIssue = getValidatorInputIssue(proposedRule, config, {
    ...applicability, scopeKey: options.scopeKey, workspace: options.workspace,
  })
    ?? getValidatorInputIssue(proposedRule, config, applicability);
  const displayedRule = redact(proposedRule);
  const displaySelector = (original: string, resolved: string) =>
    redact(original) === original ? redact(resolved) : "[REDACTED]";
  const displayedApplicability = { ...applicability,
    ...(scopeKey ? { scopeKey: displaySelector(options.scopeKey ?? scopeKey, scopeKey) } : {}),
    ...(workspace ? { workspace: displaySelector(options.workspace ?? workspace, workspace) } : {}) };
  if (inputIssue) {
    return printResult({ ...displayedApplicability, proposedRule: displayedRule,
      verdict: "ACCEPT_WITH_CAUTION", confidence: 0, reason: inputIssue,
      suggestedState: "draft", citations: [], evidence: [] }, options, { command, startedAtMs });
  }

  // Step 1: collect independent history and observed outcomes. Outcome counts
  // do not tell us whether the proposed instruction was followed or correct.
  const { gate, hits } = await collectValidationEvidence(proposedRule, config, deps.cassRunner, {
    type: "add", sourceSession: "", reason: "Manual rule validation",
    bullet: { content: proposedRule, category: "general", ...applicability },
  });

  const evidence = hits.map((h) => ({
    session: h.source_path,
    snippet: h.snippet,
    outcome: classifyOutcome(h.snippet),
    ...(h.diaryStatus ? { diaryStatus: h.diaryStatus } : {}),
    ...(h.origin?.kind === "remote" ? { host: h.origin.host } : {}),
  }));

  // Keep novel lessons as candidates when history is absent or uninformative,
  // consistently with reflection. Failure-only history still needs judgment.
  if (gate.historyIssues?.length || !hasValidationOutcomeSignal(gate)) {
    const output: ValidationOutput = {
      ...displayedApplicability,
      proposedRule: displayedRule,
      verdict: "ACCEPT_WITH_CAUTION",
      confidence: 0.6,
      reason: gate.reason,
      suggestedState: "draft",
      citations: [],
      ...(gate.historyIssues?.length ? { historyIssues: gate.historyIssues } : {}),
      evidence,
    };
    return printResult(output, options, { command, startedAtMs });
  }

  // Judge the same bounded evidence that produced the gate decision.
  const formattedEvidence = formatValidationEvidence(hits);

  const rawResult = await runValidator(proposedRule, formattedEvidence, config, deps.io, applicability);
  const { result: llmResult, suggestedState } = groundValidatorVerdict(rawResult, hits);

  const output: ValidationOutput = {
    ...displayedApplicability,
    proposedRule: displayedRule,
    verdict: llmResult.verdict as ValidationOutput["verdict"],
    confidence: llmResult.confidence,
    reason: llmResult.reason,
    suggestedState,
    refinedRule: llmResult.suggestedRefinement,
    citations: llmResult.evidence,
    evidence,
  };

  return printResult(output, options, { command, startedAtMs });
}

function classifyOutcome(snippet: string): string {
  const lower = snippet.toLowerCase();
  if (
    lower.includes("fixed") ||
    lower.includes("resolved") ||
    lower.includes("completed") ||
    lower.includes("works now") ||
    lower.includes("success")
  ) {
    return "success";
  }
  if (
    lower.includes("failed") ||
    lower.includes("error") ||
    lower.includes("broken") ||
    lower.includes("regression")
  ) {
    return "failure";
  }
  return "unknown";
}

function printResult(
  result: ValidationOutput,
  options: ValidateOptions,
  meta: { command: string; startedAtMs: number },
) {
  if (options.json) {
    printJsonResult(meta.command, result, { startedAtMs: meta.startedAtMs });
    return;
  }

  const verdictColor =
    result.verdict === "ACCEPT"
      ? chalk.green
      : result.verdict === "REJECT"
        ? chalk.red
        : chalk.yellow;

  console.log(chalk.bold("\nValidation Result"));
  console.log(`Rule: ${result.proposedRule}`);
  const selector = result.scope === "workspace" ? result.workspace : result.scopeKey;
  console.log(`Scope: ${result.scope}${selector ? ` (${selector})` : ""}`);
  console.log(`Meaning: ${result.isNegative || result.type === "anti-pattern" || result.kind === "anti_pattern" ? "Pitfall to avoid" : "Instruction to follow"}`);
  console.log(
    `Verdict: ${verdictColor(result.verdict)} (confidence ${result.confidence.toFixed(2)})`,
  );
  console.log(`Reason: ${result.reason}`);
  if (result.verdict !== "REJECT") console.log(`Suggested state: ${result.suggestedState}`);

  if (result.refinedRule) {
    console.log(chalk.bold("\nRefined Rule:"));
    console.log(result.refinedRule);
  }

  if (result.citations.length > 0) {
    console.log(chalk.bold("\nCited evidence:"));
    for (const citation of result.citations) {
      const host = citation.host ? ` [${citation.host}]` : "";
      const line = citation.lineNumber === undefined ? "" : `:${citation.lineNumber}`;
      console.log(`- ${citation.supports ? "Supports" : "Contradicts"}: ${citation.sessionPath}${line}${host}: ${citation.snippet}`);
    }
  } else if (result.evidence.length > 0) {
    console.log(chalk.bold("\nEvidence (cass):"));
    result.evidence.slice(0, 5).forEach((e) => {
      const host = e.host ? ` [${e.host}]` : "";
      const diary = e.diaryStatus ? `, diary: ${e.diaryStatus}` : "";
      console.log(`- ${e.session}${host}: ${e.snippet.slice(0, 140)}... (${e.outcome}${diary})`);
    });
  }
}
