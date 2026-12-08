import chalk from "chalk";
import { bakeBudgetIntoConfig, isBudgetBakedInConfig, loadConfig } from "../config.js";
import { formatCostSummary, getUsageStats } from "../cost.js";
import { orchestrateReflection } from "../orchestrator.js";
import { formatKv, formatRule, getOutputStyle, icon, iconPrefix, wrapText } from "../output.js";
import { createProgress, type ProgressReporter } from "../progress.js";
import { ErrorCode, type PlaybookDelta } from "../types.js";
import {
  buildJsonErrorPayload,
  getCliName,
  parseRemoteSessionReference,
  printJson,
  printJsonResult,
  reportError,
  validateNonEmptyString,
  validatePositiveInt,
  warn,
} from "../utils.js";

type DeltaType = PlaybookDelta["type"];

function summarizeDeltas(deltas: PlaybookDelta[]): Record<DeltaType, number> {
  const counts: Record<DeltaType, number> = {
    add: 0,
    helpful: 0,
    harmful: 0,
    replace: 0,
    deprecate: 0,
    merge: 0,
  };

  for (const d of deltas) {
    counts[d.type] = (counts[d.type] ?? 0) + 1;
  }

  return counts;
}

function formatDeltaLine(delta: PlaybookDelta): string {
  switch (delta.type) {
    case "add":
      return `ADD  [${delta.bullet.category}] ${delta.bullet.content}`;
    case "replace":
      return `REPLACE  ${delta.bulletId} → ${delta.newContent}`;
    case "deprecate":
      return `DEPRECATE  ${delta.bulletId} (${delta.reason})`;
    case "helpful":
      return `HELPFUL  ${delta.bulletId}`;
    case "harmful":
      return `HARMFUL  ${delta.bulletId}${delta.reason ? ` (${delta.reason})` : ""}`;
    case "merge":
      return `MERGE  ${delta.bulletIds.join(", ")} → ${delta.mergedContent}`;
  }
}

// Internal exports for unit tests (kept small to avoid expanding public API surface).
export const __test = {
  summarizeDeltas,
  formatDeltaLine,
};

export async function reflectCommand(
  options: {
    days?: number;
    maxSessions?: number;
    agent?: string;
    workspace?: string;
    destinationWorkspace?: string;
    dryRun?: boolean;
    json?: boolean;
    session?: string;
    force?: boolean;
  } = {},
): Promise<void> {
  const startedAtMs = Date.now();
  const command = "reflect";
  const cli = getCliName();

  const daysCheck = validatePositiveInt(options.days, "days", { min: 1, allowUndefined: true });
  if (!daysCheck.ok) {
    reportError(daysCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: daysCheck.details,
      hint: `Example: ${cli} reflect --days 7 --json`,
      json: options.json,
      command,
      startedAtMs,
    });
    return;
  }

  const maxSessionsCheck = validatePositiveInt(options.maxSessions, "max-sessions", {
    min: 1,
    allowUndefined: true,
  });
  if (!maxSessionsCheck.ok) {
    reportError(maxSessionsCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: maxSessionsCheck.details,
      hint: `Example: ${cli} reflect --max-sessions 50 --json`,
      json: options.json,
      command,
      startedAtMs,
    });
    return;
  }

  const agentCheck = validateNonEmptyString(options.agent, "agent", { allowUndefined: true });
  if (!agentCheck.ok) {
    reportError(agentCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: agentCheck.details,
      hint: `Example: ${cli} reflect --agent claude --json`,
      json: options.json,
      command,
      startedAtMs,
    });
    return;
  }

  const workspaceCheck = validateNonEmptyString(options.workspace, "workspace", {
    allowUndefined: true,
  });
  if (!workspaceCheck.ok) {
    reportError(workspaceCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: workspaceCheck.details,
      hint: `Example: ${cli} reflect --workspace . --json`,
      json: options.json,
      command,
      startedAtMs,
    });
    return;
  }

  const sessionCheck = validateNonEmptyString(options.session, "session", { allowUndefined: true });
  if (!sessionCheck.ok) {
    reportError(sessionCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: sessionCheck.details,
      hint: `Example: ${cli} reflect --session <id> --json`,
      json: options.json,
      command,
      startedAtMs,
    });
    return;
  }

  if (options.force && !sessionCheck.value) {
    reportError("--force requires --session <path>", {
      code: ErrorCode.INVALID_INPUT,
      hint: `Example: ${cli} reflect --session <path> --force --json`,
      json: options.json,
      command,
      startedAtMs,
    });
    return;
  }

  const destinationCheck = validateNonEmptyString(options.destinationWorkspace, "destination-workspace", {
    allowUndefined: true,
  });
  if (!destinationCheck.ok) {
    reportError(destinationCheck.message, {
      code: ErrorCode.INVALID_INPUT, details: destinationCheck.details,
      json: options.json, command, startedAtMs,
    });
    return;
  }
  try {
    const remote = sessionCheck.value ? parseRemoteSessionReference(sessionCheck.value) : undefined;
    if (destinationCheck.value && !remote) throw new Error("--destination-workspace requires --session with a remote reference");
    if (remote && !destinationCheck.value) throw new Error("Remote reflection requires --destination-workspace <local-project>");
    if (remote && workspaceCheck.value) throw new Error("Use --destination-workspace for a remote session; --workspace filters automatic discovery");
    if (destinationCheck.value && parseRemoteSessionReference(destinationCheck.value)) {
      throw new Error("Reflection destination must be a local directory");
    }
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error), {
      code: ErrorCode.INVALID_INPUT, json: options.json, command, startedAtMs,
    });
    return;
  }

  const normalizedOptions = {
    ...options,
    ...(daysCheck.value !== undefined ? { days: daysCheck.value } : {}),
    ...(maxSessionsCheck.value !== undefined ? { maxSessions: maxSessionsCheck.value } : {}),
    ...(agentCheck.value !== undefined ? { agent: agentCheck.value } : {}),
    ...(workspaceCheck.value !== undefined ? { workspace: workspaceCheck.value } : {}),
    ...(sessionCheck.value !== undefined ? { session: sessionCheck.value } : {}),
    ...(destinationCheck.value !== undefined ? { destinationWorkspace: destinationCheck.value } : {}),
  };

  const config = await loadConfig({}, { cwd: workspaceCheck.value });
  const statsBefore = await getUsageStats(config);

  // #68: budget-default transparency. When the effective budget limits come
  // from code defaults (not present in the user's config file), say so up
  // front. Emitted as a warning on stderr so `--json` stdout stays clean.
  // The notice is one-shot in practice: after the first successful reflect
  // the resolved budget is baked into the config file below, so it never
  // fires again.
  const budgetBaked = await isBudgetBakedInConfig();
  if (!budgetBaked) {
    const b = config.budget;
    console.warn(
      chalk.yellow(
        `Note: reflect budget limits are code defaults ($${b.dailyLimit.toFixed(2)}/day, ` +
          `$${b.monthlyLimit.toFixed(2)}/month ${b.currency}) — they are not set in your config file. ` +
          `They will be saved to your config after the first successful reflect so future ` +
          `default changes never apply retroactively.`,
      ),
    );
  }

  const maxWidth = Math.min(getOutputStyle().width, 84);
  const divider = chalk.dim(formatRule("─", { maxWidth }));

  if (!normalizedOptions.json) {
    console.log(chalk.bold("REFLECT"));
    console.log(divider);
    console.log(chalk.dim(`Workspace: ${normalizedOptions.workspace || "global"}`));
    if (normalizedOptions.destinationWorkspace) console.log(chalk.dim(`Destination: ${normalizedOptions.destinationWorkspace}`));
    if (normalizedOptions.session) console.log(chalk.dim(`Session: ${normalizedOptions.session}`));
    if (normalizedOptions.dryRun)
      console.log(chalk.dim("Mode: dry-run (no changes will be written)"));
    console.log("");
  }

  const progressRef: { current: ProgressReporter | null } = { current: null };

  const result = await orchestrateReflection(config, {
    days: normalizedOptions.days,
    maxSessions: normalizedOptions.maxSessions,
    agent: normalizedOptions.agent,
    workspace: normalizedOptions.workspace,
    destinationWorkspace: normalizedOptions.destinationWorkspace,
    session: normalizedOptions.session,
    force: normalizedOptions.force === true,
    dryRun: normalizedOptions.dryRun,
    onProgress: (event) => {
      if (normalizedOptions.json) {
        if (event.phase === "discovery") {
          const total = event.totalSessions ?? 0;
          progressRef.current = createProgress({
            message: "Processing sessions...",
            total,
            showEta: true,
            format: "json",
            stream: process.stderr,
          });
          progressRef.current.update(0, `Found ${total} new session(s) to process.`);
          if (total === 0) {
            progressRef.current.complete("No new sessions to process");
            progressRef.current = null;
          }
          return;
        }

        if (!progressRef.current) return;

        if (event.phase === "session_skip") {
          progressRef.current.update(event.index, `Skipped (${event.reason})`);
          return;
        }
        if (event.phase === "session_done") {
          const suffix = event.deltasGenerated > 0 ? ` (${event.deltasGenerated} deltas)` : "";
          progressRef.current.update(event.index, `Processed${suffix}`);
          return;
        }
        if (event.phase === "session_error") {
          progressRef.current.update(event.index, `Error: ${event.error}`);
        }
        return;
      }

      if (event.phase === "discovery") {
        console.log(chalk.dim(`Found ${event.totalSessions} new session(s) to process.`));
        return;
      }
      if (event.phase === "session_skip") {
        console.log(
          chalk.dim(`• [${event.index}/${event.totalSessions}] skipped (${event.reason})`),
        );
        return;
      }
      if (event.phase === "session_done") {
        const suffix = event.deltasGenerated > 0 ? ` (${event.deltasGenerated} deltas)` : "";
        console.log(
          chalk.dim(
            `${icon("success")} [${event.index}/${event.totalSessions}] processed${suffix}`,
          ),
        );
        return;
      }
      if (event.phase === "session_error") {
        console.error(
          chalk.yellow(
            `${iconPrefix("warning")}[${event.index}/${event.totalSessions}] ${event.error}`,
          ),
        );
      }
    },
  });

  // A run can commit useful work from some sessions while others fail. Keep
  // those results, but never tell automation that the whole run succeeded.
  // The orchestrator's errors are processing failures; ordinary diagnostics
  // (e.g. the default-budget notice) do not enter this collection.
  const failure = result.errors.length > 0
    ? buildJsonErrorPayload("Reflection completed with errors.", {
        code: ErrorCode.REFLECTION_FAILED,
        command,
        startedAtMs,
        recovery: [
          "Review the reported errors and fix their causes.",
          "Re-run reflection; successfully processed sessions remain recorded.",
        ],
      })
    : undefined;
  if (failure) process.exitCode = failure.error.exitCode;

  const summary = {
    sessionsProcessed: result.sessionsProcessed,
    deltasGenerated: result.deltasGenerated,
    errors: result.errors,
    ...(result.pendingSessions ? { pendingSessions: result.pendingSessions } : {}),
    ...(result.deferredSessions ? { deferredSessions: result.deferredSessions } : {}),
    ...(result.failedSessions ? { failedSessions: result.failedSessions } : {}),
    ...(result.feedbackAbstentions ? { feedbackAbstentions: result.feedbackAbstentions } : {}),
    ...(result.recoveredCommits ? { recoveredCommits: result.recoveredCommits } : {}),
  };
  const learningBlocked = result.deferredSessions?.some(session => session.blocked) ?? false;
  const deferredNotice = learningBlocked
    ? `LLM reflection is disabled; source learning remains pending. Enable LLM reflection and run ${cli} reflect again to learn the deferred source.`
    : result.deferredSessions?.length
      ? `Run ${cli} reflect again to finish learning source whose feedback was already saved.` : undefined;
  const printResult = (data: Record<string, unknown>): void => {
    if (failure) {
      // Retain data.errors and the existing warnings for consumers that show
      // diagnostics, alongside the standard failure envelope and partial data.
      printJson({ ...failure, data, warnings: result.errors });
    } else {
      printJsonResult(command, data, { startedAtMs });
    }
  };

  if (result.feedbackAbstentions?.length && !normalizedOptions.json) {
    console.log(chalk.yellow(
      `Withheld ${result.feedbackAbstentions.length} model feedback judgment(s) without verifiable source quotations. `
      + "These judgments did not change rule confidence. Use --json to inspect feedbackAbstentions.",
    ));
  }

  if (result.errors.length > 0 && !normalizedOptions.json) {
    console.error(chalk.yellow.bold(`${iconPrefix("warning")}Errors (${result.errors.length})`));
    const shown = Math.min(5, result.errors.length);
    result.errors.slice(0, shown).forEach((e) => console.error(chalk.yellow(`- ${e}`)));
    if (result.errors.length > shown) {
      console.error(chalk.yellow(`- … and ${result.errors.length - shown} more`));
    }
    const uncommittedProposals = result.failedSessions?.reduce(
      (total, session) => total + session.proposedDeltas.length, 0,
    ) ?? 0;
    if (uncommittedProposals > 0) {
      console.error(chalk.yellow(
        `${uncommittedProposals} proposal(s) from incomplete sessions were not applied. Use --json to review failedSessions.`,
      ));
    }
    console.error("");
  }

  if (normalizedOptions.json && progressRef.current) {
    if (failure) progressRef.current.fail("Reflection completed with errors");
    else progressRef.current.complete(result.deferredSessions?.length ? "Reflection pass complete; learning remains pending" : "Reflection complete");
    progressRef.current = null;
  }

  // #68: bake the resolved budget limits into the config file on the first
  // successful reflect, so future changes to the code defaults never
  // retroactively raise (or lower) this user's spend ceiling. Dry runs are
  // excluded — they promise not to write anything. This is a targeted write
  // of only the budget keys; the rest of the config file is preserved as-is.
  if (!failure && !budgetBaked && !normalizedOptions.dryRun) {
    try {
      await bakeBudgetIntoConfig(config.budget);
    } catch (err: any) {
      warn(`Failed to save budget limits to config: ${err?.message ?? err}`);
    }
  }

  if (normalizedOptions.dryRun) {
    if (normalizedOptions.json) {
      printResult({ ...summary, deltas: result.dryRunDeltas ?? [] });
    } else {
      const deltas = result.dryRunDeltas || [];
      const byType = summarizeDeltas(deltas);

      console.log(chalk.bold(`${iconPrefix("note")}DRY RUN${failure ? " (completed with errors)" : ""}`));
      console.log(divider);
      console.log(
        formatKv(
          [
            { key: "Sessions processed", value: String(result.sessionsProcessed) },
            { key: "Proposed changes", value: String(deltas.length) },
            ...(result.pendingSessions?.length ? [{
              key: "Records remaining after this preview", value: String(result.pendingSessions.reduce((n, s) => n + s.pendingRecords, 0)),
            }] : []),
            ...(result.deferredSessions?.length ? [{ key: "Sessions awaiting extraction", value: String(result.deferredSessions.length) }] : []),
          ],
          { indent: "  ", width: maxWidth },
        ),
      );

      if (deferredNotice) console.log(chalk.yellow(`\n${deferredNotice}`));

      console.log("");
      console.log(chalk.bold("Proposed changes (by type):"));
      console.log(
        formatKv(
          [
            { key: "add", value: String(byType.add) },
            { key: "replace", value: String(byType.replace) },
            { key: "deprecate", value: String(byType.deprecate) },
            { key: "helpful", value: String(byType.helpful) },
            { key: "harmful", value: String(byType.harmful) },
            { key: "merge", value: String(byType.merge) },
          ],
          { indent: "  ", width: maxWidth },
        ),
      );

      if (deltas.length > 0) {
        const previewLimit = 10;
        const shown = Math.min(previewLimit, deltas.length);
        const showing = deltas.length > shown ? ` (showing ${shown} of ${deltas.length})` : "";

        console.log("");
        console.log(chalk.bold(`Preview${showing}`));
        console.log(divider);

        const lineWidth = Math.max(24, maxWidth - 2);
        for (const d of deltas.slice(0, shown)) {
          const line = formatDeltaLine(d);
          const wrapped = wrapText(line, lineWidth);
          if (wrapped.length === 0) continue;
          console.log(`- ${wrapped[0]}`);
          for (const extra of wrapped.slice(1)) {
            console.log(`  ${extra}`);
          }
        }

        console.log(chalk.gray(`\n${cli} reflect --dry-run --json  # full delta JSON`));
      } else {
        console.log("");
        console.log(chalk.gray("No changes proposed."));
      }
    }
    return;
  }

  if (normalizedOptions.json) {
    printResult({
      ...summary,
      global: result.globalResult,
      repo: result.repoResult,
      ...(result.projectResults ? { projects: result.projectResults } : {}),
      autoOutcome: result.autoOutcome,
    });
    return;
  }

  // CLI Output
  if (result.sessionsProcessed === 0 && result.errors.length === 0
    && !result.recoveredCommits?.length && !result.pendingSessions?.length && !result.deferredSessions?.length && !result.autoOutcome) {
    console.log(chalk.green("No new sessions to reflect on."));
  } else {
    console.log(failure
      ? chalk.yellow(`\n${iconPrefix("warning")}Reflection completed with errors.`)
      : result.deferredSessions?.length
        ? chalk.yellow(`\n${iconPrefix("warning")}Reflection pass complete; learning remains pending.`)
        : chalk.green(`\n${iconPrefix("check")}Reflection complete.`));
    console.log(
      formatKv(
        [
          { key: "Sessions processed", value: String(result.sessionsProcessed) },
          { key: "Deltas generated", value: String(result.deltasGenerated) },
          ...(result.deferredSessions?.length ? [{ key: "Sessions awaiting extraction", value: String(result.deferredSessions.length) }] : []),
          ...(result.pendingSessions?.length ? [
            { key: "Sessions with pending source", value: String(result.pendingSessions.length) },
            { key: "Records remaining", value: String(result.pendingSessions.reduce((n, s) => n + s.pendingRecords, 0)) },
          ] : []),
          ...(result.recoveredCommits?.length ? [
            { key: "Interrupted commits recovered", value: String(result.recoveredCommits.length) },
            { key: "Previously processed sessions", value: String(result.recoveredCommits.reduce(
              (count, commit) => count + commit.sessionsProcessed, 0,
            )) },
          ] : []),
        ],
        { indent: "  ", width: maxWidth },
      ),
    );
    console.log("");

    if (deferredNotice) {
      console.log(chalk.yellow(deferredNotice));
      console.log("");
    } else if (result.pendingSessions?.length) {
      console.log(chalk.gray(`Run ${cli} reflect again to continue pending records from their saved boundaries.`));
      console.log("");
    }

    if (result.recoveredCommits?.length) {
      console.log(chalk.green("Finished the interrupted commit without repeating session processing."));
      console.log(chalk.gray(`Run ${cli} reflect again to process new sessions.`));
      console.log("");
    }

    if (result.globalResult) {
      console.log(chalk.bold(`Global Updates:`));
      console.log(
        formatKv(
          [
            { key: "Applied", value: String(result.globalResult.applied) },
            { key: "Skipped", value: String(result.globalResult.skipped) },
            { key: "Inversions", value: String(result.globalResult.inversions.length) },
          ],
          { indent: "  ", width: maxWidth },
        ),
      );
      if (result.globalResult.inversions.length > 0) {
        console.log(
          chalk.yellow(`  Inverted ${result.globalResult.inversions.length} harmful rules.`),
        );
      }
      printConflictNote(result.globalResult.conflicts, cli);
    }

    if (result.repoResult) {
      console.log(chalk.bold(`Repo Updates:`));
      console.log(
        formatKv(
          [
            { key: "Applied", value: String(result.repoResult.applied) },
            { key: "Skipped", value: String(result.repoResult.skipped) },
            { key: "Inversions", value: String(result.repoResult.inversions.length) },
          ],
          { indent: "  ", width: maxWidth },
        ),
      );
      if (result.repoResult.inversions.length > 0) {
        console.log(
          chalk.yellow(`  Inverted ${result.repoResult.inversions.length} harmful rules.`),
        );
      }
      printConflictNote(result.repoResult.conflicts, cli);
    }

    if (result.autoOutcome) {
      const ao = result.autoOutcome;
      console.log("");
      console.log(chalk.bold(`Auto-Outcome Recording:`));
      console.log(
        formatKv(
          [
            { key: "Outcomes recorded", value: String(ao.outcomesRecorded) },
            { key: "Feedback applied", value: String(ao.feedbackApplied) },
            ...(ao.inlineFeedbackDeltas > 0
              ? [{ key: "Inline feedback", value: String(ao.inlineFeedbackDeltas) }]
              : []),
            ...(ao.missingRules.length > 0
              ? [{ key: "Missing rules", value: ao.missingRules.join(", ") }]
              : []),
          ],
          { indent: "  ", width: maxWidth },
        ),
      );
    }

    if (result.errors.length > 0) {
      console.log(chalk.gray(`\nNext: ${cli} doctor`));
    }
  }

  const statsAfter = await getUsageStats(config);
  const operationCost = statsAfter.accounting.status === "settled" && statsBefore.accounting.status === "settled"
    && statsAfter.today !== null && statsBefore.today !== null
    ? statsAfter.today - statsBefore.today : 0;
  if (operationCost > 0) {
    console.log(chalk.dim(formatCostSummary(operationCost, statsAfter)));
  }
}

function printConflictNote(
  conflicts: Array<{ conflictingBulletId: string; newBulletContent: string; reason: string }>,
  cli: string,
): void {
  if (conflicts.length === 0) return;
  console.log(
    chalk.yellow(
      `  ${conflicts.length} new rule(s) may contradict existing ones (e.g. ${conflicts[0].conflictingBulletId}: ${conflicts[0].reason}).`,
    ),
  );
  console.log(chalk.gray(`  Review: ${cli} playbook conflicts`));
}
