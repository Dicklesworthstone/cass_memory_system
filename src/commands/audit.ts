import chalk from "chalk";
import { auditSessions } from "../audit.js";
import { type CassRunner, cassTimeline, extractSessionWorkspace } from "../cass.js";
import { loadConfig } from "../config.js";
import { configuredProviderAvailable, type LLMIO, resolveEffectiveLLMConfig } from "../llm.js";
import { iconPrefix } from "../output.js";
import { scanForTraumas } from "../trauma.js";
import { type AuditResult, ErrorCode } from "../types.js";
import { getCliName, printJsonResult, reportError, validateNonEmptyString, validatePositiveInt, withoutRawDiagnostics } from "../utils.js";
import { normalizeWorkspacePath } from "../workspace.js";

export async function auditCommand(
  flags: { days?: number; json?: boolean; trauma?: boolean; workspace?: string },
  deps: { io?: LLMIO; cassRunner?: CassRunner } = {},
) {
  const startedAtMs = Date.now();
  const command = "audit";
  try {
    const cli = getCliName();
    const daysCheck = validatePositiveInt(flags.days, "days", { min: 1, allowUndefined: true });
    if (!daysCheck.ok) {
      reportError(daysCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: daysCheck.details,
        hint: `Example: ${cli} audit --days 30 --json`,
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    const days = daysCheck.value ?? 7;
    const workspaceCheck = validateNonEmptyString(flags.workspace, "workspace", { allowUndefined: true });
    if (!workspaceCheck.ok) {
      reportError(workspaceCheck.message, { code: ErrorCode.INVALID_INPUT, details: workspaceCheck.details,
        json: flags.json, command, startedAtMs });
      return;
    }
    const workspace = workspaceCheck.value ? normalizeWorkspacePath(workspaceCheck.value) : undefined;
    const config = await withoutRawDiagnostics(() => loadConfig({}, { cwd: workspace }));

    // === TRAUMA SCAN MODE ===
    if (flags.trauma) {
      if (!flags.json) {
        console.log(
          chalk.bold.red(
            `\n${iconPrefix("warning")}Project Hot Stove: Scanning for past catastrophes...`,
          ),
        );
      }

      const candidates = await withoutRawDiagnostics(() => scanForTraumas(config, days, deps.cassRunner, workspace));

      if (flags.json) {
        printJsonResult(command, { candidates }, { startedAtMs });
        return;
      }

      if (candidates.length === 0) {
        console.log(chalk.green("No potential traumas found (or maybe you hid them well)."));
        return;
      }

      console.log(chalk.yellow(`Found ${candidates.length} candidate traumas:`));
      for (const c of candidates) {
        console.log(chalk.red(`\n[TRAUMA CANDIDATE]`));
        console.log(`  Pattern: ${chalk.bold(c.description)}`);
        console.log(`  Session: ${c.sessionPath}`);
        console.log(`  Evidence: ${chalk.white.bgRed(c.evidence)}`);
        // Show limited context
        const preview = c.context.length > 200 ? c.context.slice(0, 200) + "..." : c.context;
        console.log(`  Context:  "${preview.replace(/\n/g, " ")}"`);
      }
      console.log(
        chalk.bold(
          `\nTo convert a candidate into a scar, use: ${cli} trauma add "<pattern>" --severity CRITICAL --message "..."`,
        ),
      );
      console.log(chalk.gray(`Tip: bulk import with: ${cli} trauma import <file>`));
      return;
    }

    const cassRunner = deps.cassRunner;
    const missingProvider = "Audit requires LLM access. Configure a local CLI tool, Ollama, Bedrock credentials, or an API provider for the audited project.";

    // Get recent sessions
    const timeline = await withoutRawDiagnostics(() => cassTimeline(days, config.cassPath, cassRunner, {
      timeoutSeconds: config.cassTimelineTimeoutSeconds,
    }));

    if (timeline.error !== undefined) {
      if (!configuredProviderAvailable(resolveEffectiveLLMConfig(config))) {
        reportError(missingProvider, { code: ErrorCode.MISSING_API_KEY, json: flags.json, command, startedAtMs });
        return;
      }
      reportError(timeline.timedOut ? "Session discovery timed out." : "Could not read the session timeline.", {
        code: ErrorCode.AUDIT_FAILED, json: flags.json, command, startedAtMs,
      });
      return;
    }
    const sessions = new Map<string, { path: string; indexedWorkspaces: Set<string> }>();
    for (const group of timeline.groups) {
      for (const session of group.sessions) {
        if (typeof session.path !== "string" || !session.path.trim()) continue;
        let item = sessions.get(session.path);
        if (!item) {
          item = { path: session.path, indexedWorkspaces: new Set() };
          sessions.set(session.path, item);
        }
        const workspace = extractSessionWorkspace([session]);
        if (workspace) item.indexedWorkspaces.add(workspace);
      }
    }

    if (sessions.size === 0) {
      if (flags.json) {
        printJsonResult(
          command,
          {
            violations: [],
            stats: {
              sessionsDiscovered: 0,
              sessionsScanned: 0,
              sessionsFailed: 0,
              sessionsSkipped: 0,
              rulesChecked: 0,
              violationsFound: 0,
              bySeverity: { high: 0, medium: 0, low: 0 },
            },
            scannedAt: new Date().toISOString(),
          },
          { startedAtMs },
        );
      } else {
        console.log(chalk.yellow(`No sessions found in the last ${days} days.`));
      }
      return;
    }

    // Scan
    const { violations, failures, sessionsScanned, sessionsSkipped, rulesChecked } = await auditSessions(
      [...sessions.values()],
      null,
      config,
      deps.io,
      cassRunner,
      undefined,
      workspace,
    );

    // Stats
    const stats = {
      sessionsDiscovered: sessions.size,
      sessionsScanned,
      sessionsSkipped,
      sessionsFailed: failures.length,
      rulesChecked,
      violationsFound: violations.length,
      bySeverity: {
        high: violations.filter((v) => v.severity === "high").length,
        medium: violations.filter((v) => v.severity === "medium").length,
        low: violations.filter((v) => v.severity === "low").length,
      },
    };

    const result: AuditResult = {
      violations,
      stats,
      scannedAt: new Date().toISOString(),
    };

    if (failures.length) {
      const unavailable = !sessionsScanned && failures.every(failure => failure.stage === "provider");
      const limited = failures.some(failure => failure.stage === "limit");
      const message = unavailable ? missingProvider : `Audit incomplete: ${failures.length} of ${sessions.size} sessions failed.` +
        (limited ? " The per-session evaluation limit was reached; findings from completed transcript windows are retained." : "");
      if (!flags.json) {
        for (const failure of failures) console.error(`  ${failure.stage} failed: ${failure.sessionPath}`);
      }
      reportError(message, {
        code: unavailable ? ErrorCode.MISSING_API_KEY : ErrorCode.AUDIT_FAILED, json: flags.json, command, startedAtMs,
        details: { ...result, failures },
      });
      if (flags.json) return;
    }
    if (flags.json) {
      printJsonResult(command, result, { startedAtMs });
    } else {
      console.log(chalk.bold(`AUDIT RESULTS (last ${days} days)`));
      console.log(`Sessions scanned: ${stats.sessionsScanned}`);
      if (sessionsSkipped) console.log(`Sessions skipped: ${sessionsSkipped}`);
      console.log(`Violations found: ${stats.violationsFound}`);
      console.log("");

      violations.forEach((v) => {
        const color =
          v.severity === "high" ? chalk.red : v.severity === "medium" ? chalk.yellow : chalk.blue;
        console.log(color(`[${v.severity.toUpperCase()}] Rule ${v.bulletId}`));
        console.log(`  ${v.bulletContent}`);
        console.log(chalk.gray(`  Session: ${v.sessionPath}`));
        console.log(chalk.gray(`  Evidence: ${v.evidence}`));
        console.log("");
      });
    }
  } catch {
    reportError("Audit could not complete session discovery or verify source policy.", {
      code: ErrorCode.AUDIT_FAILED,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
}
