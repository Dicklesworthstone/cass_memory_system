import chalk from "chalk";
import { loadConfig } from "../config.js";
import {
  applyOutcomeFeedback,
  detectSentiment,
  type OutcomeInput,
  type OutcomeRecord,
  type OutcomeStatus,
  prepareOutcome,
  persistOutcomeRecord,
  recordOutcome,
  replayOutcomeLog,
  type Sentiment,
  scoreImplicitFeedback,
} from "../outcome.js";
import { icon } from "../output.js";
import { ErrorCode } from "../types.js";
import {
  buildJsonErrorPayload,
  canonicalStoragePath,
  getCliName,
  printHumanErrorPayload,
  printJson,
  printJsonResult,
  reportError,
  shellEscapeForUserCommand,
  validateNonEmptyString,
  validateOneOf,
  validatePositiveInt,
} from "../utils.js";
import { normalizeWorkspacePath } from "../workspace.js";

// Re-export for backward compat if needed
export { detectSentiment, scoreImplicitFeedback } from "../outcome.js";

export async function outcomeCommand(flags: {
  requestId?: string;
  session?: string;
  status?: string;
  rules?: string;
  duration?: number;
  errors?: number;
  retries?: boolean;
  sentiment?: string;
  text?: string;
  workspace?: string;
  json?: boolean;
}) {
  const startedAtMs = Date.now();
  const command = "outcome";
  const cli = getCliName();

  const statusCheck = validateOneOf(
    flags.status,
    "status",
    ["success", "failure", "mixed", "partial"] as const,
    {
      caseInsensitive: true,
    },
  );
  if (!statusCheck.ok) {
    reportError(statusCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: statusCheck.details,
      hint: `Example: ${cli} outcome success b-abc123 --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const rulesCheck = validateNonEmptyString(flags.rules, "rules", { trim: true, allowUndefined: true });
  if (!rulesCheck.ok) {
    reportError(rulesCheck.message, {
      code: ErrorCode.MISSING_REQUIRED,
      details: rulesCheck.details,
      hint: `Example: ${cli} outcome success b-abc123,b-def456 --json`,
      json: flags.json,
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
      hint: `Example: ${cli} outcome success b-abc123 --session /path/to/session.jsonl --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const durationCheck = validatePositiveInt(flags.duration, "duration", {
    min: 0,
    allowUndefined: true,
  });
  if (!durationCheck.ok) {
    reportError(durationCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: durationCheck.details,
      hint: `Example: ${cli} outcome success b-abc123 --duration 600 --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const errorsCheck = validatePositiveInt(flags.errors, "errors", { min: 0, allowUndefined: true });
  if (!errorsCheck.ok) {
    reportError(errorsCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: errorsCheck.details,
      hint: `Example: ${cli} outcome failure b-abc123 --errors 3 --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const sentimentCheck = validateOneOf(
    flags.sentiment,
    "sentiment",
    ["positive", "negative", "neutral"] as const,
    {
      allowUndefined: true,
      caseInsensitive: true,
    },
  );
  if (!sentimentCheck.ok) {
    reportError(sentimentCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: sentimentCheck.details,
      hint: `Valid sentiments: positive, negative, neutral`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const textCheck = validateNonEmptyString(flags.text, "text", { allowUndefined: true });
  if (!textCheck.ok) {
    reportError(textCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: textCheck.details,
      hint: `Example: ${cli} outcome mixed b-abc123 --text "kept timing out" --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const workspaceCheck = validateNonEmptyString(flags.workspace, "workspace", { allowUndefined: true });
  if (!workspaceCheck.ok) {
    reportError(workspaceCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: workspaceCheck.details,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
  const workspace = normalizeWorkspacePath(workspaceCheck.value ?? process.cwd());

  const status = statusCheck.value as OutcomeStatus;

  const sentiment =
    sentimentCheck.value !== undefined
      ? (sentimentCheck.value as Sentiment)
      : detectSentiment(textCheck.value);

  // 1. Construct OutcomeInput
  const ruleIds = rulesCheck.value?.split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (ruleIds?.length === 0 || (!ruleIds && !sessionCheck.value)) {
    reportError("Provide rules or a --session with a logged briefing.", {
      code: ErrorCode.MISSING_REQUIRED,
      details: { field: "rules", received: rulesCheck.value },
      hint: `Example: ${cli} outcome success b-abc123,b-def456 --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const input: OutcomeInput = {
    sessionId: sessionCheck.value ?? "cli-manual",
    outcome: status,
    rulesUsed: ruleIds,
    durationSec: durationCheck.value,
    errorCount: errorsCheck.value,
    hadRetries: flags.retries,
    sentiment,
    notes: textCheck.value,
    workspace,
  };

  const config = await loadConfig({}, { cwd: workspace });
  let prepared: OutcomeRecord;
  try {
    prepared = flags.requestId === undefined
      ? await prepareOutcome(input, config)
      : await recordOutcome(input, config, flags.requestId);
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.VALIDATION_FAILED, json: flags.json, command, startedAtMs,
    });
    return;
  }
  // Grade the frozen briefing so shown-only rules receive the stricter automatic attribution policy.
  const scored = scoreImplicitFeedback(prepared);
  if (!scored || !prepared.rulesUsed?.length) {
    const reason = prepared.rulesUsed?.length
      ? "No implicit signal strong enough to record feedback"
      : "No rules in a logged briefing for this session and workspace";
    if (flags.json) {
      printJsonResult(
        command,
        { feedbackRecorded: false, rulesProvided: prepared.rulesUsed ?? [],
          ...(flags.requestId !== undefined ? { outcomeId: prepared.id } : {}) },
        {
          effect: false,
          reason,
          startedAtMs,
        },
      );
      return;
    }
    console.error(chalk.yellow(reason));
    return;
  }

  // 3. Record (Log)
  let recordedOutcome = prepared;
  try {
    if (flags.requestId === undefined) recordedOutcome = await persistOutcomeRecord(prepared, config);
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.FILE_WRITE_FAILED,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  // 4. Apply Feedback (Learn)
  // The persisted record supplies stable ownership and replay identity.
  let result: Awaited<ReturnType<typeof applyOutcomeFeedback>>;
  try {
    result = await applyOutcomeFeedback([recordedOutcome], config, workspace);
  } catch (err) {
    // A batch spanning playbooks may already have saved some marks. Replaying
    // the original durable event resumes without counting those marks twice.
    const outcomeId = recordedOutcome.id!;
    const playbook = recordedOutcome.globalPlaybookPath ?? canonicalStoragePath(config.playbookPath);
    const argv = ["outcome-apply", "--workspace", workspace, "--outcome-id", outcomeId, "--playbook", playbook];
    const replay = `${cli} outcome-apply --workspace ${shellEscapeForUserCommand(workspace)}`
      + ` --outcome-id ${shellEscapeForUserCommand(outcomeId)} --playbook ${shellEscapeForUserCommand(playbook)}`;
    reportError("Outcome recorded, but feedback application did not complete.", {
      code: ErrorCode.FILE_WRITE_FAILED, cause: err instanceof Error ? err.message : String(err),
      details: { recorded: true, outcomeId, path: recordedOutcome.path, feedback: { status: "pending" }, argv },
      recovery: ["Resolve the reported cause, then replay the stored event:", replay],
      json: flags.json, command, startedAtMs,
    });
    return;
  }

  // 5. Report
  if (flags.json) {
    printJsonResult(
      command,
      {
        applied: result.applied,
        outcomeId: recordedOutcome.id,
        missing: result.missing,
        type: scored.type,
        weight: scored.decayedValue,
        sentiment,
      },
      { startedAtMs },
    );
    return;
  }

  if (result.applied > 0) {
    console.log(
      chalk.green(
        `${icon("success")} Recorded implicit ${scored.type} feedback (${scored.decayedValue.toFixed(2)}) for ${result.applied} rule(s)`,
      ),
    );
  }

  if (result.missing.length > 0) {
    console.log(chalk.yellow(`Skipped missing rules: ${result.missing.join(", ")}`));
  }
}

export async function applyOutcomeLogCommand(flags: {
  session?: string;
  outcomeId?: string;
  limit?: number;
  workspace?: string;
  playbook?: string;
  json?: boolean;
}) {
  const startedAtMs = Date.now();
  const command = "outcome-apply";
  const cli = getCliName();

  const sessionCheck = validateNonEmptyString(flags.session, "session", { allowUndefined: true });
  if (!sessionCheck.ok) {
    reportError(sessionCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: sessionCheck.details,
      hint: `Example: ${cli} outcome-apply --session my-session-id --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const outcomeCheck = validateNonEmptyString(flags.outcomeId, "outcomeId", { allowUndefined: true });
  if (!outcomeCheck.ok) {
    reportError(outcomeCheck.message, {
      code: ErrorCode.INVALID_INPUT, details: outcomeCheck.details, json: flags.json, command, startedAtMs,
    });
    return;
  }

  const limitCheck = validatePositiveInt(flags.limit, "limit", { min: 1, allowUndefined: true });
  if (!limitCheck.ok) {
    reportError(limitCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: limitCheck.details,
      hint: `Example: ${cli} outcome-apply --limit 100 --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const workspaceCheck = validateNonEmptyString(flags.workspace, "workspace", { allowUndefined: true });
  if (!workspaceCheck.ok) {
    reportError(workspaceCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: workspaceCheck.details,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
  const playbookCheck = validateNonEmptyString(flags.playbook, "playbook", { allowUndefined: true });
  if (!playbookCheck.ok) {
    reportError(playbookCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: playbookCheck.details,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
  const workspace = normalizeWorkspacePath(workspaceCheck.value ?? process.cwd());
  // Only user configuration or this explicit CLI choice grants global write
  // authority. A repository's outcome log cannot choose arbitrary files.
  const config = await loadConfig(
    playbookCheck.value === undefined ? {} : { playbookPath: playbookCheck.value },
    { cwd: workspace },
  );
  config.playbookPath = canonicalStoragePath(config.playbookPath);
  const result = await replayOutcomeLog(config, {
    workspace, sessionId: sessionCheck.value, outcomeId: outcomeCheck.value, limit: limitCheck.value,
  });

  if (outcomeCheck.value !== undefined && result.totalOutcomes === 0) {
    reportError("The requested outcome was not found in this workspace's log.", {
      code: ErrorCode.VALIDATION_FAILED,
      details: { outcomeId: outcomeCheck.value, workspace, session: sessionCheck.value },
      json: flags.json, command, startedAtMs,
    });
    return;
  }

  if (sessionCheck.value !== undefined && result.totalOutcomes === 0) {
    if (flags.json) {
      printJsonResult(
        command,
        { session: sessionCheck.value, outcomesFound: 0, applied: 0, missing: [] },
        {
          effect: false,
          reason: `No outcomes found for session ${sessionCheck.value}`,
          startedAtMs,
        },
      );
    } else {
      console.error(chalk.yellow(`No outcomes found for session ${sessionCheck.value}`));
    }
    return;
  }

  const { skippedOwners, outcomesSkipped, outcomesSelected, totalOutcomes, ...replayed } = result;
  const data = {
    ...replayed,
    ...(outcomeCheck.value === undefined ? {} : { outcomeId: outcomeCheck.value }),
    ...(sessionCheck.value === undefined ? { totalOutcomes } : { session: sessionCheck.value }),
    playbookPath: config.playbookPath,
    outcomesSelected,
    outcomesSkipped,
    skippedOwners,
  };
  const warnings = skippedOwners.map(group =>
    `Skipped ${group.outcomes} outcome(s) recorded for global playbook ${group.playbookPath}`);
  // An explicit selection deliberately leaves other owners for a separate
  // replay. Default replay must not silently claim that all work succeeded.
  const failure = outcomesSkipped > 0 && (outcomesSelected === 0 || playbookCheck.value === undefined)
    ? buildJsonErrorPayload(
        outcomesSelected === 0
          ? "No recorded outcomes belong to the selected global playbook."
          : "Outcome replay left records for other global playbooks unapplied.",
        {
          code: ErrorCode.VALIDATION_FAILED,
          command,
          startedAtMs,
          details: { playbookPath: config.playbookPath, skippedOwners },
          recovery: [
            "Review the recorded global playbooks listed in skippedOwners.",
            `Select a known original playbook explicitly: ${cli} outcome-apply --workspace <project> --playbook <path>`,
            "Previously applied events can be replayed without counting their feedback twice.",
          ],
        },
      )
    : undefined;
  if (failure) process.exitCode = failure.error.exitCode;
  if (flags.json) {
    if (failure) printJson({ ...failure, data, warnings });
    else printJsonResult(command, data, { startedAtMs, warnings });
    return;
  }
  const description = outcomeCheck.value !== undefined ? `event ${outcomeCheck.value}`
    : sessionCheck.value !== undefined ? `session ${sessionCheck.value}` : `${outcomesSelected} outcomes`;
  console.log(
    chalk.green(
      `Applied outcome feedback for ${description}: ${result.applied} updates`,
    ),
  );
  if (result.missing.length > 0) {
    console.log(chalk.yellow(`Missing rules: ${result.missing.join(", ")}`));
  }
  for (const warning of warnings) console.error(chalk.yellow(warning));
  if (failure) printHumanErrorPayload(failure);
}
