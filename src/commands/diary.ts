// src/commands/diary.ts
// Diary generation command - Generate a structured diary from a coding session

import fs from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import { loadConfig } from "../config.js";
import { DIARY_RECORD_LIMITS, DiaryRecordError, generateDiaryFromContent, prepareDiarySource, readDiaryEntry, recordDiary } from "../diary.js";
import { parseJsonInput, readBoundedFile } from "../input-limits.js";
import { iconPrefix } from "../output.js";
import { ErrorCode } from "../types.js";
import { expandPath, formatRemoteSessionReference, parseRemoteSessionReference, printJsonResult, readStdinText, reportError } from "../utils.js";
import { normalizeWorkspacePath } from "../workspace.js";

export interface DiaryCommandOptions {
  /** Output format: json or human-readable */
  json?: boolean;
  /** Save to diary directory instead of printing */
  save?: boolean;
  /** Skip cass export, use raw file */
  raw?: boolean;
  /** Select project extraction settings without replacing recorded source identity */
  workspace?: string;
}

/** Save an agent's structured handoff without exporting or summarizing its transcript. */
export async function diaryRecordCommand(
  options: { file?: string; session?: string; workspace?: string; dryRun?: boolean; json?: boolean } = {},
): Promise<void> {
  const startedAtMs = Date.now();
  const output = { command: "diary record", json: options.json, startedAtMs };
  if (typeof options.file !== "string" || !options.file.trim()
      || typeof options.session !== "string" || !options.session.trim()) {
    reportError("Provide --file <json-or-> and --session <local-path> to record a structured handoff.", {
      ...output, code: ErrorCode.MISSING_REQUIRED,
    });
    return;
  }

  let raw: string;
  try {
    raw = options.file === "-"
      ? await readStdinText({ maxBytes: DIARY_RECORD_LIMITS.maxBytes })
      : await readBoundedFile(expandPath(options.file), DIARY_RECORD_LIMITS.maxBytes);
  } catch {
    reportError(`Could not read the diary input. Use a regular JSON file or --file - with at most ${DIARY_RECORD_LIMITS.maxBytes} UTF-8 bytes.`, {
      ...output, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }

  let input: unknown;
  try {
    input = parseJsonInput(raw, {
      maxBytes: DIARY_RECORD_LIMITS.maxBytes,
      maxArrayLength: DIARY_RECORD_LIMITS.maxItemsPerSection,
      maxObjectKeys: 8,
      maxDepth: 2,
      maxNodes: 1024,
    }, "diary record input");
  } catch {
    // Parser and filesystem exceptions can contain private handoff text or paths.
    reportError("Diary input must be a bounded JSON object containing agent, status, accomplishments, decisions, challenges, preferences, keyLearnings or tags.", {
      ...output, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }

  try {
    const result = await recordDiary(input, {
      session: options.session, workspace: options.workspace, dryRun: options.dryRun,
    });
    if (options.json) {
      printJsonResult(output.command, result, { startedAtMs });
      return;
    }
    const label = result.action === "preview" ? "Diary preview" : result.action === "existing" ? "Existing diary" : "Recorded diary";
    console.log(chalk.bold(`${label}: ${result.diaryId}`));
    console.log(`${result.diary.agent} · ${result.diary.timestamp} · ${result.diary.status}`);
    console.log(result.dryRun
      ? "Preview only; no memory was written."
      : `Run 'cm diary show ${result.diaryId}' from the selected workspace to reopen this handoff.`);
  } catch (error) {
    if (error instanceof DiaryRecordError) {
      reportError(error.message, { ...output, code: error.code });
      return;
    }
    reportError("The diary recording could not be confirmed. Check the selected workspace and source privacy settings, then retry the same handoff and session.", {
      ...output, code: ErrorCode.FILE_WRITE_FAILED,
    });
  }
}

/** Reopen saved observations without re-exporting or regenerating a session. */
export async function diaryShowCommand(
  diaryId: string,
  options: { workspace?: string; maxChars?: number; storageKey?: string; json?: boolean } = {},
): Promise<void> {
  const startedAtMs = Date.now();
  const output = { command: "diary show", json: options.json, startedAtMs };
  try {
    const workspace = options.workspace ?? process.cwd();
    const config = await loadConfig({}, { cwd: workspace });
    const result = await readDiaryEntry(diaryId, config, {
      workspace, maxChars: options.maxChars, storageKey: options.storageKey,
    });
    if (!result.success) {
      reportError(result.degraded.message, {
        ...output, code: result.degraded.reason, retryable: false, recovery: result.degraded.suggestedFix,
      });
      return;
    }
    if (options.json) {
      printJsonResult(output.command, result, { startedAtMs });
      return;
    }
    const diary = result.diary;
    console.log(chalk.bold(`Saved diary summary: ${diary.id}`));
    console.log(`${diary.agent} · ${diary.timestamp} · ${diary.status}`);
    const sections = [
      ["Key learnings", diary.keyLearnings], ["Decisions", diary.decisions],
      ["Challenges", diary.challenges], ["Preferences", diary.preferences],
      ["Accomplishments", diary.accomplishments], ["Tags", diary.tags],
      ["Search anchors", diary.searchAnchors],
    ] as const;
    for (const [label, entries] of sections) {
      if (!entries.length) continue;
      console.log(`\n${label}:`);
      for (const entry of entries) console.log(`  • ${entry}`);
    }
    if (diary.relatedSessions.length) {
      console.log("\nRelated session summaries:");
      for (const related of diary.relatedSessions) console.log(`  • ${related.agent}: ${related.snippet}`);
    }
    if (result.truncated) {
      console.log(`\nSummary truncated to ${result.truncation.returnedChars} of ${result.truncation.totalChars} characters. Increase --max-chars to read more.`);
    }
  } catch {
    reportError("Saved diary unavailable: the local configuration or source policy could not be loaded.", {
      ...output, code: ErrorCode.CONFIG_INVALID,
    });
  }
}

/**
 * Main entry point for the 'cass-memory diary' command.
 *
 * @param sessionPath - Path to the session file to generate diary from
 * @param options - Command options
 *
 * @example
 * cass-memory diary ~/.claude/projects/.../session.jsonl
 * cass-memory diary ./session.jsonl --json
 * cass-memory diary ./session.jsonl --save
 */
export async function diaryCommand(
  sessionPath: string,
  options: DiaryCommandOptions = {},
): Promise<void> {
  const startedAtMs = Date.now();
  const command = "diary";
  try {
    const validatedPath = await validateSessionPath(sessionPath);
    if (!validatedPath) {
      reportError(`Session file not found: ${sessionPath}`, {
        code: ErrorCode.FILE_NOT_FOUND,
        details: { path: sessionPath },
        json: options.json,
        command,
        startedAtMs,
      });
      return;
    }
    const remote = parseRemoteSessionReference(validatedPath);
    if (remote && options.raw) {
      throw new Error("Remote sessions require an authorized cass export; omit --raw");
    }
    if (options.workspace && parseRemoteSessionReference(options.workspace)) {
      throw new Error("Select a local policy directory with --workspace, not a remote source reference");
    }
    const callerWorkspace = normalizeWorkspacePath(process.cwd());
    const selectedWorkspace = options.workspace?.trim() ? normalizeWorkspacePath(options.workspace) : undefined;
    const callerConfig = await loadConfig({}, { cwd: callerWorkspace });
    const source = await prepareDiarySource(validatedPath, callerConfig, {
      raw: options.raw,
      policyWorkspaces: selectedWorkspace ? [selectedWorkspace] : [],
      selectConfig: async (metadata) => {
        // Select project settings only from the verified whole source. Remote
        // working directories remain provenance on their own machine.
        const sourceWorkspace = remote ? undefined : metadata.workspace;
        const sourceConfig = sourceWorkspace && sourceWorkspace !== callerWorkspace
          ? await loadConfig({}, { cwd: sourceWorkspace }) : callerConfig;
        const selectedConfig = !selectedWorkspace || selectedWorkspace === sourceWorkspace
          ? sourceConfig : selectedWorkspace === callerWorkspace
            ? callerConfig : await loadConfig({}, { cwd: selectedWorkspace });
        return { ...selectedConfig, sanitization: {
          ...selectedConfig.sanitization,
          enabled: [callerConfig, sourceConfig, selectedConfig].some(config => config.sanitization.enabled),
          extraPatterns: [...new Set([
            ...callerConfig.sanitization.extraPatterns,
            ...sourceConfig.sanitization.extraPatterns,
            ...selectedConfig.sanitization.extraPatterns,
          ])],
        } };
      },
    });
    const diary = await generateDiaryFromContent(
      source.sessionPath, source.sanitizedContent, source.config, source.metadata,
    );

    // Handle output
    await handleDiaryOutput(diary, options, source.config, { command, startedAtMs });
  } catch (err: any) {
    const message = err?.message || String(err);
    reportError(`Failed to generate diary: ${message}`, {
      code: ErrorCode.REFLECTION_FAILED,
      details: { sessionPath },
      json: options.json,
      command,
      startedAtMs,
    });
  }
}

/**
 * Validate a local session path or a canonical remote reference.
 *
 * @param sessionPath - Path to validate (can be relative or use ~)
 * @returns Expanded absolute path if valid, null if not found
 */
export async function validateSessionPath(sessionPath: string): Promise<string | null> {
  // Handle empty or missing path
  if (!sessionPath || sessionPath.trim() === "") {
    return null;
  }
  const remote = parseRemoteSessionReference(sessionPath.trim());
  if (remote) return formatRemoteSessionReference(remote.host, remote.sessionPath);

  const expanded = path.resolve(expandPath(sessionPath));

  try {
    const stat = await fs.stat(expanded);
    if (!stat.isFile()) {
      return null;
    }
    return expanded;
  } catch {
    return null;
  }
}

/**
 * Handle diary output - either print to console or save to file.
 *
 * @param diary - The generated diary entry
 * @param options - Command options controlling output format
 * @param config - Configuration including diary directory
 */
export async function handleDiaryOutput(
  diary: import("../types.js").DiaryEntry,
  options: DiaryCommandOptions,
  config: import("../types.js").Config,
  meta: { command: string; startedAtMs: number },
): Promise<void> {
  const savedPath = config.diaryDir
    ? path.join(expandPath(config.diaryDir), `${diary.id}.json`)
    : null;

  if (options.json) {
    printJsonResult(meta.command, { diary, savedTo: savedPath }, { startedAtMs: meta.startedAtMs });
    return;
  }

  if (options.save) {
    const location = savedPath || "(unknown path)";
    console.log(chalk.dim(`${iconPrefix("folder")}Saved diary ${diary.id} to: ${location}`));
    return;
  }

  // Human-readable output
  console.log(chalk.bold.blue(`\n${iconPrefix("diary")}Diary: ${diary.id}\n`));
  console.log(chalk.dim(`Session: ${diary.sessionPath}`));
  console.log(chalk.dim(`Agent: ${diary.agent}`));
  console.log(chalk.dim(`Workspace: ${diary.workspace}`));
  console.log(chalk.dim(`Timestamp: ${diary.timestamp}`));

  const statusColor =
    diary.status === "success"
      ? chalk.green
      : diary.status === "failure"
        ? chalk.red
        : chalk.yellow;
  console.log(`Status: ${statusColor(diary.status)}\n`);

  if (diary.accomplishments.length > 0) {
    console.log(chalk.green.bold(`${iconPrefix("check")}Accomplishments:`));
    diary.accomplishments.forEach((a) => console.log(`  • ${a}`));
    console.log();
  }

  if (diary.decisions.length > 0) {
    console.log(chalk.blue.bold(`${iconPrefix("target")}Decisions:`));
    diary.decisions.forEach((d) => console.log(`  • ${d}`));
    console.log();
  }

  if (diary.challenges.length > 0) {
    console.log(chalk.yellow.bold(`${iconPrefix("warning")}Challenges:`));
    diary.challenges.forEach((c) => console.log(`  • ${c}`));
    console.log();
  }

  if (diary.keyLearnings.length > 0) {
    console.log(chalk.magenta.bold(`${iconPrefix("tip")}Key Learnings:`));
    diary.keyLearnings.forEach((l) => console.log(`  • ${l}`));
    console.log();
  }

  if (diary.preferences.length > 0) {
    console.log(chalk.cyan.bold(`${iconPrefix("palette")}Preferences:`));
    diary.preferences.forEach((p) => console.log(`  • ${p}`));
    console.log();
  }

  if (diary.tags.length > 0) {
    console.log(chalk.dim(`Tags: ${diary.tags.join(", ")}`));
  }

  if (diary.relatedSessions.length > 0) {
    console.log(chalk.dim(`\nRelated Sessions: ${diary.relatedSessions.length} found`));
    diary.relatedSessions.slice(0, 3).forEach((r) => {
      console.log(chalk.dim(`  • ${r.agent}: ${r.snippet.slice(0, 50)}...`));
    });
  }

  // Note about saving
  if (savedPath) {
    console.log(chalk.dim(`\n${iconPrefix("folder")}Saved to: ${savedPath}`));
  }
}
