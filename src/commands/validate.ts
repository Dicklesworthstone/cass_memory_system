import chalk from "chalk";
import type { CassRunner } from "../cass.js";
import { loadConfig } from "../config.js";
import { type LLMIO, runValidator } from "../llm.js";
import { printJsonResult } from "../utils.js";
import { collectValidationEvidence, formatValidationEvidence } from "../validate.js";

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
  refinedRule?: string | null;
  evidence: Array<{ session: string; snippet: string; outcome?: string; host?: string }>;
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

  // Step 1: evidence-count gate (cheap heuristic)
  const { gate, hits } = await collectValidationEvidence(proposedRule, config, deps.cassRunner);

  const evidence = hits.map((h) => ({
    session: h.source_path,
    snippet: h.snippet,
    outcome: classifyOutcome(h.snippet),
    ...(h.origin?.kind === "remote" ? { host: h.origin.host } : {}),
  }));

  // Strong failure -> auto reject
  if (!gate.passed && gate.failureCount !== undefined) {
    const output: ValidationOutput = {
      proposedRule,
      verdict: "REJECT",
      confidence: 0.9,
      reason: gate.reason,
      evidence,
    };
    return printResult(output, options, { command, startedAtMs });
  }

  // Strong success -> auto accept
  if (gate.suggestedState === "active" && gate.successCount !== undefined) {
    const output: ValidationOutput = {
      proposedRule,
      verdict: "ACCEPT",
      confidence: 0.95,
      reason: gate.reason,
      evidence,
    };
    return printResult(output, options, { command, startedAtMs });
  }

  // No evidence -> accept as draft without LLM (avoid unnecessary calls/rejections)
  if (gate.suggestedState === "draft" && gate.sessionCount === 0) {
    const output: ValidationOutput = {
      proposedRule,
      verdict: "ACCEPT_WITH_CAUTION",
      confidence: 0.6,
      reason: gate.reason,
      evidence: [],
    };
    return printResult(output, options, { command, startedAtMs });
  }

  // Judge the same bounded evidence that produced the gate decision.
  const formattedEvidence = formatValidationEvidence(hits);

  const llmResult = await runValidator(proposedRule, formattedEvidence, config, deps.io);

  const verdict = llmResult.verdict === "REFINE" ? "ACCEPT_WITH_CAUTION" : llmResult.verdict;

  const confidence =
    verdict === "ACCEPT_WITH_CAUTION"
      ? Math.max(0, Math.min(1, (llmResult.confidence || 0.7) * 0.8))
      : llmResult.confidence || 0.7;

  const output: ValidationOutput = {
    proposedRule,
    verdict: verdict === "REJECT" ? "REJECT" : (verdict as ValidationOutput["verdict"]),
    confidence,
    reason: llmResult.reason,
    refinedRule: llmResult.suggestedRefinement,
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

  if (result.refinedRule) {
    console.log(chalk.bold("\nRefined Rule:"));
    console.log(result.refinedRule);
  }

  if (result.evidence.length > 0) {
    console.log(chalk.bold("\nEvidence (cass):"));
    result.evidence.slice(0, 5).forEach((e) => {
      const host = e.host ? ` [${e.host}]` : "";
      console.log(`- ${e.session}${host}: ${e.snippet.slice(0, 140)}... (${e.outcome})`);
    });
  }
}
