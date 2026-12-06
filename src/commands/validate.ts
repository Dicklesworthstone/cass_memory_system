import chalk from "chalk";
import type { CassRunner } from "../cass.js";
import { getSanitizeConfig, loadConfig } from "../config.js";
import { type LLMIO, type ValidatorResult, runValidator } from "../llm.js";
import { sanitize } from "../sanitize.js";
import type { SessionStatus } from "../types.js";
import { printJsonResult } from "../utils.js";
import { collectValidationEvidence, formatValidationEvidence, groundValidatorVerdict, hasValidationOutcomeSignal } from "../validate.js";

type ValidateOptions = {
  json?: boolean;
};

type ValidateDeps = {
  io?: LLMIO;
  cassRunner?: CassRunner;
};

interface ValidationOutput {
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

  const config = await loadConfig();
  const displayedRule = sanitize(proposedRule, getSanitizeConfig(config));

  // Step 1: collect independent history and observed outcomes. Outcome counts
  // do not tell us whether the proposed instruction was followed or correct.
  const { gate, hits } = await collectValidationEvidence(proposedRule, config, deps.cassRunner);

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

  const rawResult = await runValidator(proposedRule, formattedEvidence, config, deps.io);
  const { result: llmResult, suggestedState } = groundValidatorVerdict(rawResult, hits);

  const output: ValidationOutput = {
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
