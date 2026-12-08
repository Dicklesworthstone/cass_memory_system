import chalk from "chalk";
import { loadConfig } from "../config.js";
import { getUsageStats, recoverUsage } from "../cost.js";
import { formatTipPrefix, iconPrefix } from "../output.js";
import { ErrorCode } from "../types.js";
import { getCliName, printJsonResult, reportError } from "../utils.js";

export interface UsageOptions {
  json?: boolean;
  recover?: boolean;
  reconcile?: string;
  pendingId?: string;
}

export async function usageCommand(options: UsageOptions = {}): Promise<void> {
  const startedAtMs = Date.now();
  const command = "usage";
  const hasReconciliation = options.reconcile !== undefined;
  const amount = typeof options.reconcile === "string" ? Number(options.reconcile) : undefined;
  const invalid = options.recover && hasReconciliation
    ? "Use either --recover or --reconcile, not both."
    : hasReconciliation !== (options.pendingId !== undefined)
      ? "--reconcile and the exact --pending-id shown by usage --json must be supplied together."
      : hasReconciliation && (typeof options.reconcile !== "string"
        || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(options.reconcile.trim())
        || !Number.isFinite(amount) || amount! < 0)
        ? "--reconcile must be a finite, non-negative USD amount; use 0 only after verifying no additional cost is owed."
        : options.pendingId !== undefined && !/^[a-f0-9]{64}$/.test(options.pendingId)
          ? "--pending-id must match the complete ID shown by usage --json."
          : undefined;
  if (invalid) {
    reportError(invalid, { json: options.json, command, code: ErrorCode.INVALID_INPUT, startedAtMs });
    return;
  }
  try {
    const config = await loadConfig();
    const recovery = options.recover || hasReconciliation
      ? await recoverUsage(config, hasReconciliation ? { reconcile: amount, pendingId: options.pendingId } : {})
      : undefined;
    const stats = await getUsageStats(config);

    if (options.json) {
      printJsonResult(command, { ...stats, ...(recovery ? { recovery } : {}) }, { startedAtMs });
      return;
    }

    // Human-readable output
    console.log(chalk.bold(`\n${iconPrefix("chart")}LLM Usage Statistics\n`));
    if (stats.timeZone && stats.timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone) {
      console.log(`Budget time zone: ${stats.timeZone}`);
    }
    if (recovery) {
      console.log(`Recovered ${recovery.chargesRecovered} charge(s) and ${recovery.admissionsRecovered} completed request(s).`);
      if (recovery.reconciliation) {
        const resolution = recovery.reconciliation;
        console.log(`${resolution.alreadyRecorded ? "Previously recorded" : "Recorded"} additional cost: $${resolution.cost}.`);
      }
    }
    if (stats.accounting.status !== "settled") {
      console.log(chalk.yellow(`Accounting: ${stats.accounting.status}`));
      if (stats.accounting.message) console.log(stats.accounting.message);
      for (const pending of stats.accounting.pending) {
        const detail = pending.recoverable ? "recoverable" : "requires verified additional cost";
        console.log(`Pending ${pending.kind}: ${pending.id} (${detail})`);
      }
      console.log(`Inspect: ${getCliName()} usage --json`);
    }
    if (stats.today === null || stats.month === null || stats.total === null) {
      console.log("Today:    unavailable\nMonth:    unavailable\nAll-time: unavailable");
      return;
    }
    if (stats.accounting.status !== "settled") {
      console.log("Recorded spend below may omit additional cost from pending work.");
    }

    // Today's usage
    const todayPercent =
      stats.dailyLimit > 0 ? ((stats.today / stats.dailyLimit) * 100).toFixed(1) : "N/A";
    const todayColor =
      stats.dailyLimit > 0 && stats.today >= stats.dailyLimit * 0.8 ? chalk.yellow : chalk.green;
    console.log(
      `Today:    ${todayColor(`$${stats.today.toFixed(4)}`)} / $${stats.dailyLimit.toFixed(2)} (${todayPercent}%)`,
    );

    // Monthly usage
    const monthPercent =
      stats.monthlyLimit > 0 ? ((stats.month / stats.monthlyLimit) * 100).toFixed(1) : "N/A";
    const monthColor =
      stats.monthlyLimit > 0 && stats.month >= stats.monthlyLimit * 0.8
        ? chalk.yellow
        : chalk.green;
    console.log(
      `Month:    ${monthColor(`$${stats.month.toFixed(4)}`)} / $${stats.monthlyLimit.toFixed(2)} (${monthPercent}%)`,
    );

    // All-time total
    console.log(`All-time: ${chalk.blue(`$${stats.total.toFixed(4)}`)}`);

    // Budget warnings
    if (stats.dailyLimit > 0 && stats.today >= stats.dailyLimit) {
      console.log(
        chalk.red(
          `\n${iconPrefix("warning")}Daily budget limit reached! LLM operations will be blocked.`,
        ),
      );
    } else if (stats.monthlyLimit > 0 && stats.month >= stats.monthlyLimit) {
      console.log(
        chalk.red(
          `\n${iconPrefix("warning")}Monthly budget limit reached! LLM operations will be blocked.`,
        ),
      );
    }

    // Usage progress bars
    console.log(chalk.bold("\nBudget Progress\n"));
    console.log(`Daily:   ${renderProgressBar(stats.today, stats.dailyLimit)}`);
    console.log(`Monthly: ${renderProgressBar(stats.month, stats.monthlyLimit)}`);

    console.log(
      chalk.gray(
        `\n${formatTipPrefix()}Configure limits in ~/.cass-memory/config.json under 'budget'`,
      ),
    );
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      json: options.json,
      command,
      startedAtMs,
    });
  }
}

function renderProgressBar(current: number, limit: number, width: number = 30): string {
  if (limit <= 0) return chalk.gray("(no limit set)");

  const ratio = Math.min(current / limit, 1);
  const filled = Math.round(ratio * width);
  const empty = width - filled;

  const bar = "█".repeat(filled) + "░".repeat(empty);

  if (ratio >= 1) return chalk.red(bar);
  if (ratio >= 0.8) return chalk.yellow(bar);
  return chalk.green(bar);
}
