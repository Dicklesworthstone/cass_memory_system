import chalk from "chalk";
import { loadConfig } from "../config.js";
import {
  applyOutcomeFeedback,
  detectSentiment,
  loadOutcomes,
  type OutcomeInput,
  type OutcomeRecord,
  type OutcomeStatus,
  prepareOutcome,
  persistOutcomeRecord,
  type Sentiment,
  scoreImplicitFeedback,
} from "../outcome.js";
import { icon } from "../output.js";
import { type Config, ErrorCode } from "../types.js";
import {
  buildJsonErrorPayload,
  canonicalStoragePath,
  getCliName,
  printHumanErrorPayload,
  printJson,
  printJsonResult,
  reportError,
  validateNonEmptyString,
  validateOneOf,
  validatePositiveInt,
} from "../utils.js";
import { normalizeWorkspacePath } from "../workspace.js";

// Re-export for backward compat if needed
export { detectSentiment, scoreImplicitFeedback } from "../outcome.js";

export async function outcomeCommand(flags: {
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
    prepared = await prepareOutcome(input, config);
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
        { feedbackRecorded: false, rulesProvided: prepared.rulesUsed ?? [] },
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
  let recordedOutcome: OutcomeRecord;
  try {
    recordedOutcome = await persistOutcomeRecord(prepared, config);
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
  const result = await applyOutcomeFeedback([recordedOutcome], config, workspace);

  // 5. Report
  if (flags.json) {
    printJsonResult(
      command,
      {
        applied: result.applied,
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

async function applyWorkspaceOutcomes(outcomes: OutcomeRecord[], config: Config, workspace: string) {
  const groups = new Map<string, OutcomeRecord[]>();
  for (const outcome of outcomes) {
    const owner = normalizeWorkspacePath(outcome.workspace ?? workspace);
    const group = groups.get(owner);
    if (group) group.push(outcome);
    else groups.set(owner, [outcome]);
  }

  const result = { applied: 0, missing: [] as string[] };
  for (const [owner, records] of groups) {
    // A shared log may contain outcomes from worktrees with different policy.
    // Keep the caller's designated global playbook while loading that policy.
    const scopedConfig = await loadConfig({ playbookPath: config.playbookPath }, { cwd: owner });
    const applied = await applyOutcomeFeedback(records, scopedConfig, owner);
    result.applied += applied.applied;
    result.missing.push(...applied.missing);
  }
  return result;
}

export async function applyOutcomeLogCommand(flags: {
  session?: string;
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
  const candidates = await loadOutcomes(config, limitCheck.value ?? 50, workspace, sessionCheck.value);

  if (sessionCheck.value !== undefined && candidates.length === 0) {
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

  const selected: OutcomeRecord[] = [];
  const skipped = new Map<string, {
    playbookPath: string; outcomes: number; outcomeIds: string[]; sessions: string[];
  }>();
  for (const outcome of candidates) {
    if (!outcome.globalPlaybookPath
      || canonicalStoragePath(outcome.globalPlaybookPath) === config.playbookPath) {
      // Legacy records retain the existing target validation and workspace
      // fallback. Explicit provenance can only narrow the selected authority.
      selected.push(outcome);
      continue;
    }
    let group = skipped.get(outcome.globalPlaybookPath);
    if (!group) {
      group = { playbookPath: outcome.globalPlaybookPath, outcomes: 0, outcomeIds: [], sessions: [] };
      skipped.set(outcome.globalPlaybookPath, group);
    }
    group.outcomes++;
    if (outcome.id) group.outcomeIds.push(outcome.id);
    if (!group.sessions.includes(outcome.sessionId)) group.sessions.push(outcome.sessionId);
  }

  const result = await applyWorkspaceOutcomes(selected, config, workspace);
  const skippedOwners = [...skipped.values()];
  const outcomesSkipped = candidates.length - selected.length;
  const data = {
    ...result,
    ...(sessionCheck.value === undefined ? { totalOutcomes: candidates.length } : { session: sessionCheck.value }),
    playbookPath: config.playbookPath,
    outcomesSelected: selected.length,
    outcomesSkipped,
    skippedOwners,
  };
  const warnings = skippedOwners.map(group =>
    `Skipped ${group.outcomes} outcome(s) recorded for global playbook ${group.playbookPath}`);
  // An explicit selection deliberately leaves other owners for a separate
  // replay. Default replay must not silently claim that all work succeeded.
  const failure = outcomesSkipped > 0 && (selected.length === 0 || playbookCheck.value === undefined)
    ? buildJsonErrorPayload(
        selected.length === 0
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
  const description = sessionCheck.value === undefined
    ? `${selected.length} outcomes`
    : `session ${sessionCheck.value}`;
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
