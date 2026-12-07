// src/commands/diary.ts
// Diary generation command - Generate a structured diary from a coding session

import fs from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import { readSessionMetadata, type SessionMetadata } from "../cass.js";
import { getSanitizeConfig, loadConfig } from "../config.js";
import { formatRawSession, generateDiary, generateDiaryFromContent } from "../diary.js";
import { iconPrefix } from "../output.js";
import { compileExtraPatterns, sanitize } from "../sanitize.js";
import { ErrorCode } from "../types.js";
import { expandPath, formatRemoteSessionReference, parseRemoteSessionReference, printJsonResult, reportError } from "../utils.js";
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
    // Archived transcripts usually live outside the project they describe.
    // Read provenance before selecting project policy or exporting content.
    // Remote workspace metadata belongs to another machine. Only caller and
    // explicitly selected local policy can protect a remote diary export.
    const recorded: SessionMetadata = remote ? {} : readSessionMetadata(validatedPath);
    const callerWorkspace = normalizeWorkspacePath(process.cwd());
    const sourceWorkspace = recorded.workspace ? normalizeWorkspacePath(recorded.workspace) : undefined;
    const selectedWorkspace = options.workspace?.trim() ? normalizeWorkspacePath(options.workspace) : undefined;
    const callerConfig = await loadConfig({}, { cwd: callerWorkspace });
    const sourceConfig = sourceWorkspace && sourceWorkspace !== callerWorkspace
      ? await loadConfig({}, { cwd: sourceWorkspace })
      : callerConfig;
    const selectedConfig = !selectedWorkspace || selectedWorkspace === sourceWorkspace
      ? sourceConfig
      : selectedWorkspace === callerWorkspace
        ? callerConfig
        : await loadConfig({}, { cwd: selectedWorkspace });
    // An explicit destination controls extraction policy, never provenance.
    // Keep every applicable project's additive redactions at both the raw
    // and cass-export boundaries; loadConfig still owns the trust policy.
    const config = {
      ...selectedConfig,
      sanitization: {
        ...selectedConfig.sanitization,
        extraPatterns: [...new Set([
          ...callerConfig.sanitization.extraPatterns,
          ...sourceConfig.sanitization.extraPatterns,
          ...selectedConfig.sanitization.extraPatterns,
        ])],
      },
    };
    const metadata = { agent: recorded.agent, workspace: sourceWorkspace };

    // Generate the diary
    let diary: import("../types.js").DiaryEntry;
    if (options.raw) {
      const rawContent = await fs.readFile(validatedPath, "utf-8");
      const ext = path.extname(validatedPath).toLowerCase();
      const shouldFormat =
        ext === ".jsonl" || ext === ".json" || ext === ".md" || ext === ".markdown";
      const formatted = shouldFormat ? formatRawSession(rawContent, ext) : rawContent;

      const sanitizeConfig = getSanitizeConfig(config);
      const compiledConfig = {
        ...sanitizeConfig,
        extraPatterns: compileExtraPatterns(sanitizeConfig.extraPatterns),
      };
      const sanitized = sanitize(formatted, compiledConfig, "learning");

      diary = await generateDiaryFromContent(validatedPath, sanitized, config, metadata);
    } else {
      diary = await generateDiary(validatedPath, config, metadata);
    }

    // Handle output
    await handleDiaryOutput(diary, options, config, { command, startedAtMs });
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
