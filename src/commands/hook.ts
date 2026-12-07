// src/commands/hook.ts
// Auto-reflection: a Claude Code SessionEnd hook that reflects each finished
// session in the background, so the playbook grows without anyone running
// `cm reflect` by hand.

import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import { loadConfig } from "../config.js";
import { withLock } from "../lock.js";
import { generateContextResult } from "./context.js";
import { MAX_PROMPT_CONTEXT_CHARS, PROMPT_CONTEXT_START, PROMPT_CONTEXT_END } from "../sanitize.js";
import { icon } from "../output.js";
import {
  CM_SUBPROCESS_ENV_VALUE,
  CM_SUBPROCESS_ENV_VAR,
  containsCmSubprocessPayload,
  isCmSubprocessTranscriptPath,
} from "../subprocess-tag.js";
import { ErrorCode, type ProcessedEntry } from "../types.js";
import { getProcessedLogPath, ProcessedLog, PROCESSED_LOG_RECOVERY_MAX_BYTES } from "../tracking.js";
import { normalizeWorkspacePath } from "../workspace.js";
import { resolveUserClaudeDir } from "./guard.js";
import {
  atomicWrite,
  ensureDir,
  expandPath,
  fileExists,
  getCliName,
  printJsonResult,
  readStdinText,
  reportError,
  resolveGitRoot,
  resolveGlobalDir,
} from "../utils.js";

/** The legacy command suffix, retained when recognizing installations made before ownership markers. */
export const SESSION_END_HOOK_ARGS = "hook session-end";
/** Stable attribution in each provider's documented hook metadata. */
export const SESSION_END_HOOK_NAME = "cass-memory-reflect";
export const SESSION_END_HOOK_STATUS = "cass-memory: reflecting finished session";
const PROMPT_HOOK_NAME = "cass-memory-context";
const PROMPT_HOOK_STATUS = "cass-memory: retrieving relevant playbook rules";
type HookEvent = "SessionEnd" | "UserPromptSubmit" | "BeforeAgent";

function promptEvent(agent: HookAgent): HookEvent {
  return agent === "claude" ? "UserPromptSubmit" : "BeforeAgent";
}
/** Set in the background reflect's environment; a nested SessionEnd seeing it does nothing. */
export const HOOK_ACTIVE_ENV = "CM_HOOK_ACTIVE";

export type HookScope = "project" | "user";

/**
 * Agents whose CLI has a SessionEnd hook that pipes `{transcript_path, cwd}`
 * JSON on stdin and lives under `hooks.SessionEnd` in a settings.json
 * (Claude Code: `.claude/`, Gemini CLI: `.gemini/`). Codex has no session-end
 * event (only per-turn Stop), so it is not offered here; its wrappers can call
 * `cm hook session-end --transcript <path>`.
 */
export const HOOK_AGENTS = {
  claude: { dir: ".claude", label: "Claude Code" },
  gemini: { dir: ".gemini", label: "Gemini CLI" },
} as const;
export type HookAgent = keyof typeof HOOK_AGENTS;

export function parseHookAgent(value: string | undefined): HookAgent | null {
  const v = (value ?? "claude").trim().toLowerCase();
  return v in HOOK_AGENTS ? (v as HookAgent) : null;
}

export interface HookFlags {
  json?: boolean;
  /** Explicitly select user-level settings (the default). */
  global?: boolean;
  /** Explicitly select shared project settings, which can be committed for teammates. */
  project?: boolean;
  /** Manage prompt-time rule retrieval independently from session-end reflection. */
  context?: boolean;
  /** Which agent's settings to edit: claude (default) or gemini. */
  agent?: string;
  /** Override the command the hook runs (default: resolved cm invocation). */
  command?: string;
  /** session-end: transcript path when not invoked by Claude Code (no stdin payload). */
  transcript?: string;
  /** session-end: run reflect in the foreground instead of detaching (debugging, other agents). */
  wait?: boolean;
}

/** Shell-quote one argument for a POSIX `sh -c` hook command. */
function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * The argv that re-invokes this cm: the compiled binary itself, or
 * `bun <script>` when running from source.
 */
export function selfInvocation(): string[] {
  const exec = process.execPath;
  const isBunRuntime = /^bun(?:\.exe)?$/i.test(path.basename(exec));
  const script = process.argv[1];
  if (isBunRuntime && script && !script.startsWith("/$bunfs/")) return [exec, path.resolve(script)];
  return [exec];
}

/**
 * Command line written into settings.json. Prefers a bare `cm` when it is on
 * PATH (survives upgrades and reinstalls), else the absolute invocation.
 */
export function defaultHookCommand(args = SESSION_END_HOOK_ARGS): string {
  const onPath = typeof Bun !== "undefined" ? Bun.which("cm") : null;
  const argv = onPath ? ["cm"] : selfInvocation();
  return `${argv.map(shellQuote).join(" ")} ${args}`;
}

export async function resolveSettingsPath(
  scope: HookScope,
  agent: HookAgent = "claude",
): Promise<string | null> {
  const dir = HOOK_AGENTS[agent].dir;
  // expandPath honours HOME (os.homedir() is cached at startup under Bun).
  if (scope === "user") {
    return agent === "claude"
      ? path.join(resolveUserClaudeDir(), "settings.json")
      : expandPath(`~/${dir}/settings.json`);
  }
  const root = await resolveGitRoot();
  return path.join(root ?? process.cwd(), dir, "settings.json");
}

/** Recognize only the simple argv forms older cm versions wrote, never quoted
 * mentions, shell substitutions, or compound commands owned by another tool.
 */
function isLegacyCmHookCommand(command: string): boolean {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (char === "\\") {
      const next = command[++i];
      if (next === undefined || next === "\n" || next === "\r") return false;
      if (quote === '"' && !'$`"\\'.includes(next)) word += "\\";
      word += next;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "$" || char === "`") return false;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === " " || char === "\t") {
      if (started) {
        words.push(word);
        if (words.length > 4) return false;
        word = "";
        started = false;
      }
    } else if (!/[A-Za-z0-9_./:=@%+-]/.test(char)) {
      return false;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) return false;
  if (started) words.push(word);
  const basename = (value: string) => path.basename(value.replace(/\\/g, "/"));
  if (words.length === 3) {
    return /^(?:cm|cass-memory(?:-(?:linux|macos|windows)-(?:x64|arm64))?)(?:\.exe)?$/i.test(basename(words[0])) &&
      words[1] === "hook" && words[2] === "session-end";
  }
  return words.length === 4 && /^bun(?:\.exe)?$/i.test(basename(words[0])) &&
    /^(?:cm|cass-memory)\.(?:ts|js|mjs|cjs)$/i.test(basename(words[1])) &&
    words[2] === "hook" && words[3] === "session-end";
}

function isCmHookCommand(hook: unknown, event: HookEvent): hook is Record<string, unknown> & { command: string } {
  if (!hook || typeof hook !== "object") return false;
  const entry = hook as Record<string, unknown>;
  if (entry.type !== "command" || typeof entry.command !== "string") return false;
  if (event !== "SessionEnd") return entry.name === PROMPT_HOOK_NAME || entry.statusMessage === PROMPT_HOOK_STATUS;
  return entry.name === SESSION_END_HOOK_NAME || entry.statusMessage === SESSION_END_HOOK_STATUS ||
    isLegacyCmHookCommand(entry.command);
}

function isCmHookEntry(entry: unknown, event: HookEvent): entry is Record<string, unknown> & { hooks: unknown[] } {
  if (!entry || typeof entry !== "object") return false;
  const hooks = (entry as Record<string, unknown>).hooks;
  return Array.isArray(hooks) && hooks.some(hook => isCmHookCommand(hook, event));
}

async function readSettings(settingsPath: string): Promise<Record<string, any>> {
  if (!(await fileExists(settingsPath))) return {};
  const raw = await fs.readFile(settingsPath, "utf-8");
  if (raw.trim() === "") return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${settingsPath} is not a JSON object`);
  }
  return parsed;
}

/**
 * Add (or replace) cm's SessionEnd entry in a settings object, leaving every
 * other hook untouched. Returns whether an entry already existed.
 */
export function upsertSessionEndHook(
  settings: Record<string, any>,
  command: string,
  agent: HookAgent = "claude",
): boolean {
  return upsertHook(settings, command, agent, "SessionEnd");
}

function upsertHook(settings: Record<string, any>, command: string, agent: HookAgent, event: HookEvent): boolean {
  if (settings.hooks === undefined) settings.hooks = {};
  if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks) ||
      (settings.hooks[event] !== undefined && !Array.isArray(settings.hooks[event]))) {
    throw new Error(`Invalid hooks.${event} settings`);
  }
  const existing: unknown[] = Array.isArray(settings.hooks[event])
    ? settings.hooks[event]
    : [];
  const had = existing.some(entry => isCmHookEntry(entry, event));
  // Use documented provider fields; attribution must survive a custom --command.
  const replacement = agent === "gemini"
    ? { name: event === "SessionEnd" ? SESSION_END_HOOK_NAME : PROMPT_HOOK_NAME, type: "command", command }
    : { statusMessage: event === "SessionEnd" ? SESSION_END_HOOK_STATUS : PROMPT_HOOK_STATUS, type: "command", command };
  const defaults = event === "SessionEnd" ? {} : { timeout: agent === "claude" ? 5 : 5000 };
  settings.hooks[event] = had
    ? existing.map((entry) => isCmHookEntry(entry, event)
      ? {
          ...entry,
          hooks: entry.hooks.map((hook) => isCmHookCommand(hook, event)
            ? { ...defaults, ...hook, ...replacement }
            : hook),
        }
      : entry)
    : [...existing, { hooks: [{ ...defaults, ...replacement }] }];
  return had;
}

/** Remove cm's SessionEnd entry. Returns whether one was removed. */
export function removeSessionEndHook(settings: Record<string, any>): boolean {
  return removeHook(settings, "SessionEnd");
}

function removeHook(settings: Record<string, any>, event: HookEvent): boolean {
  const existing: unknown[] = Array.isArray(settings?.hooks?.[event])
    ? settings.hooks[event]
    : [];
  let removed = false;
  const kept = existing.flatMap((entry) => {
    if (!isCmHookEntry(entry, event)) return [entry];
    removed = true;
    const hooks = entry.hooks.filter((hook) => !isCmHookCommand(hook, event));
    return hooks.length > 0 ? [{ ...entry, hooks }] : [];
  });
  if (!removed) return false;
  if (kept.length > 0) settings.hooks[event] = kept;
  else delete settings.hooks[event];
  if (settings.hooks && Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return true;
}

export function hookLogPath(): string {
  return path.join(resolveGlobalDir(), "hooks.log");
}

async function appendHookLog(line: string): Promise<void> {
  try {
    const logPath = hookLogPath();
    await ensureDir(path.dirname(logPath));
    await fs.appendFile(logPath, `${new Date().toISOString()} ${line}\n`, "utf-8");
  } catch {
    // Never let logging break a hook.
  }
}

export interface SessionEndDecision {
  action: "reflect" | "skip";
  reason: string;
  transcriptPath?: string;
  cwd?: string;
}

/**
 * Decide what a SessionEnd payload should trigger. Pure apart from the
 * existence check, so the loop guards are testable:
 * - inside a background reflect (HOOK_ACTIVE_ENV) -> skip
 * - inside a session cm started as its LLM (CM_SUBPROCESS_ENV_VAR) -> skip
 * - transcript written by one of cm's own LLM subprocesses -> skip (#76)
 * - no transcript path, or the file does not exist -> skip
 */
export async function decideSessionEnd(
  payload: { transcript_path?: unknown; cwd?: unknown },
  options: { env?: NodeJS.ProcessEnv; cliSubprocessCwd?: string } = {},
): Promise<SessionEndDecision> {
  const env = options.env ?? process.env;
  if (env[HOOK_ACTIVE_ENV]) {
    return { action: "skip", reason: "nested session inside a cm background reflect" };
  }
  // A session cm itself started as its LLM (provider "cli": claude -p, gemini,
  // codex). The hook inherits that process's env, so this works for every
  // agent, including Gemini, whose transcript folders are hashed rather than
  // slugged and so escape the path check below.
  if (env[CM_SUBPROCESS_ENV_VAR] === CM_SUBPROCESS_ENV_VALUE) {
    return { action: "skip", reason: "session is a cm LLM subprocess call" };
  }
  const transcript =
    typeof payload.transcript_path === "string" ? payload.transcript_path.trim() : "";
  if (!transcript) return { action: "skip", reason: "no transcript_path in hook payload" };
  const transcriptPath = path.resolve(expandPath(transcript));
  if (isCmSubprocessTranscriptPath(transcriptPath, options.cliSubprocessCwd)) {
    return { action: "skip", reason: "transcript is a cm LLM subprocess call", transcriptPath };
  }
  if (!(await fileExists(transcriptPath))) {
    return { action: "skip", reason: "transcript file not found", transcriptPath };
  }
  const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : undefined;
  return { action: "reflect", reason: "session ended", transcriptPath, cwd };
}

async function readHookPayload(maxBytes?: number): Promise<Record<string, unknown>> {
  if (process.stdin.isTTY) return {};
  try {
    const raw = (await readStdinText({ maxBytes })).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

interface HookReflectionPass {
  exitCode: number;
  stdout: string | null;
}

export interface SessionDrainResult {
  exitCode: number;
  drainStatus: "complete" | "pending" | "failed";
  passes: number;
  stopReason?: string;
  pendingRecords?: number;
}

async function readCommittedSession(transcript: string, cwd = process.cwd()): Promise<ProcessedEntry | undefined> {
  // Hooks invoke explicit local reflection without a --workspace ledger filter.
  const ledger = new ProcessedLog(path.resolve(cwd, getProcessedLogPath()));
  await ledger.load({ budget: { remainingBytes: PROCESSED_LOG_RECOVERY_MAX_BYTES }, strictRecovery: true });
  const current = ledger.get(transcript);
  if (current) return current;
  const aliases = [...ledger.getSessionPaths()].filter(address => normalizeWorkspacePath(address) === transcript);
  if (aliases.length > 1) throw new Error("Multiple historical transcript aliases need reconciliation before automatic reflection");
  return aliases.length ? ledger.get(aliases[0]!) : undefined;
}

/** Resume normal bounded commits, never replaying already acknowledged records. */
export async function drainSessionReflection(
  transcriptPath: string,
  runPass: () => Promise<HookReflectionPass>,
  readCommitted?: () => Promise<ProcessedEntry | undefined>,
): Promise<SessionDrainResult> {
  const transcript = normalizeWorkspacePath(transcriptPath);
  const readCursor = readCommitted ?? (() => readCommittedSession(transcript));
  let passes = 0;
  let observedTotal: number | undefined;
  let recoveryRetry = true;
  const stop = (stopReason: string, drainStatus: "pending" | "failed" = "pending", exitCode = 1): SessionDrainResult =>
    ({ exitCode, drainStatus, passes, stopReason });
  try {
    const initial = await readCursor();
    let previousRecords = initial?.recordCount ?? 0;
    let previousFeedbackRecords = initial?.deferredReflection?.feedbackRecordCount ?? previousRecords;
    for (;;) {
      passes++;
      const pass = await runPass();
      if (pass.exitCode !== 0) return stop(`Reflection child exited with status ${pass.exitCode}; saved progress remains retryable`, "failed", pass.exitCode);
      if (pass.stdout === null) return stop("Reflection result exceeded the hook output limit", "failed");
      let result: any;
      try { result = JSON.parse(pass.stdout); }
      catch { return stop("Reflection did not return a valid JSON result", "failed"); }
      const data = result?.data;
      if (result?.success !== true || result?.command !== "reflect" ||
          !Array.isArray(data?.errors) || data.errors.length > 0 ||
          !Number.isSafeInteger(data?.sessionsProcessed) || data.sessionsProcessed < 0 ||
          (data.pendingSessions !== undefined && !Array.isArray(data.pendingSessions)) ||
          (data.deferredSessions !== undefined && !Array.isArray(data.deferredSessions))) {
        return stop("Reflection did not report a successful result; inspect the preceding log", "failed");
      }
      const pending = (data.pendingSessions ?? []).filter((entry: any) =>
        typeof entry?.sessionPath === "string" && normalizeWorkspacePath(entry.sessionPath) === transcript);
      const deferred = (data.deferredSessions ?? []).filter((entry: any) =>
        typeof entry?.sessionPath === "string" && normalizeWorkspacePath(entry.sessionPath) === transcript);
      if (pending.length > 1 || deferred.length > 1) return stop("Reflection returned conflicting transcript boundaries", "failed");
      const committed = await readCursor();
      if (committed?.status === "failed") return stop("Reflection left a failed durable session entry", "failed");
      const count = committed?.recordCount;
      const total = committed?.totalRecordCount;
      const recovered = Array.isArray(data.recoveredCommits) && data.recoveredCommits.length > 0;
      const feedbackCount = committed?.deferredReflection?.feedbackRecordCount;
      if (recovered && data.sessionsProcessed === 0 && (count === undefined || count <= previousRecords) &&
          (feedbackCount === undefined || feedbackCount <= previousFeedbackRecords)) {
        // Recovery can belong to another source. Observe this transcript once
        // before accepting either its old extraction or old feedback boundary.
        if (recoveryRetry) { recoveryRetry = false; continue; }
        return stop("Commit recovery did not advance the requested transcript");
      }
      const waiting = deferred[0];
      if (waiting && (waiting.reason !== "llm-disabled" || typeof waiting.blocked !== "boolean")) {
        return stop("Reflection returned an invalid deferred source state", "failed");
      }
      if (waiting?.blocked) {
        const feedback = committed?.deferredReflection;
        if (!feedback || (waiting.reflectedRecords !== undefined && waiting.reflectedRecords !== count) ||
            (waiting.feedbackRecords !== undefined && waiting.feedbackRecords !== feedback.feedbackRecordCount)) {
          return stop("Deferred reflection result does not match the durable transcript boundary", "failed");
        }
        const reason = "LLM reflection is disabled; feedback is saved. Enable LLM reflection and run again to learn the deferred source";
        if (feedback.feedbackTextHash) return stop(reason);
        const consumed = feedback.feedbackRecordCount;
        if (count === undefined || total === undefined || consumed === undefined ||
            !Number.isSafeInteger(consumed) || consumed < count || consumed > total) {
          return stop("Deferred reflection has an invalid durable feedback boundary", "failed");
        }
        // Drain only new feedback up to the first observed end. Extraction
        // stays pending while the LLM is disabled; never spin on that cursor.
        observedTotal ??= total;
        if (consumed >= observedTotal || consumed <= previousFeedbackRecords) {
          return { ...stop(reason), pendingRecords: total - count };
        }
        previousFeedbackRecords = consumed;
        continue;
      }
      if (!pending.length) {
        // A successful exit alone is not completion: a budget block or a
        // recovered unrelated transaction may precede this source's first commit.
        if (committed && !committed.deferredReflection && (total === undefined || (count !== undefined && count >= total))) {
          return { exitCode: 0, drainStatus: "complete", passes };
        }
        return stop("No complete durable transcript boundary was confirmed");
      }
      const boundary = pending[0];
      if (!Number.isSafeInteger(boundary.processedRecords) || boundary.processedRecords < 0 ||
          !Number.isSafeInteger(boundary.totalRecords) || boundary.totalRecords <= boundary.processedRecords ||
          boundary.pendingRecords !== boundary.totalRecords - boundary.processedRecords ||
          count === undefined || total === undefined || count < boundary.processedRecords || total < boundary.totalRecords) {
        return stop("Reflection result does not match the durable transcript boundary", "failed");
      }
      // Freeze the first observed end. Concurrent append must not turn a
      // finished-session hook into an unbounded live transcript follower.
      observedTotal ??= boundary.totalRecords;
      if (count >= observedTotal!) {
        return count >= total
          ? { exitCode: 0, drainStatus: "complete", passes }
          : { ...stop("Transcript grew during reflection; later records remain pending"), pendingRecords: total - count };
      }
      if (count <= previousRecords) {
        return { ...stop("Reflection made no committed record progress"), pendingRecords: total - count };
      }
      previousRecords = count;
    }
  } catch (error) {
    return stop(error instanceof Error ? error.message : String(error), "failed");
  }
}

const MAX_HOOK_RESULT_BYTES = 4 * 1024 * 1024;

async function runHookReflectionPass(argv: string[], cwd: string, logFd: number): Promise<HookReflectionPass> {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env: { ...process.env, [HOOK_ACTIVE_ENV]: "1" }, stdio: ["ignore", "pipe", logFd],
    });
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let outputFailed = false;
    child.stdout!.on("data", (chunk: Buffer) => {
      try { fsSync.writeFileSync(logFd, chunk); } catch { outputFailed = true; }
      capturedBytes += chunk.length;
      if (capturedBytes <= MAX_HOOK_RESULT_BYTES) chunks.push(chunk);
      else { outputFailed = true; chunks.length = 0; }
    });
    child.on("error", (error) => {
      void appendHookLog(`session-end reflect spawn failed: ${error.message}`);
      resolve({ exitCode: 1, stdout: null });
    });
    child.on("close", (code) => resolve({
      exitCode: code ?? 1, stdout: outputFailed ? null : Buffer.concat(chunks).toString("utf8"),
    }));
  });
}

/** Provider response only. Never echo, log, persist or send the user's prompt to a backend. */
export async function promptContext(payload: Record<string, unknown>) {
  const event = payload.hook_event_name;
  if ((event !== "UserPromptSubmit" && event !== "BeforeAgent") ||
      process.env[HOOK_ACTIVE_ENV] || process.env[CM_SUBPROCESS_ENV_VAR] === CM_SUBPROCESS_ENV_VALUE ||
      typeof payload.prompt !== "string" || !payload.prompt.trim() ||
      containsCmSubprocessPayload(payload.prompt) ||
      typeof payload.cwd !== "string" || !path.isAbsolute(payload.cwd)) return {};
  const { result } = await generateContextResult(payload.prompt.trim(), {
    history: 0, logContext: false, workspace: payload.cwd,
  }, { originalTask: payload.prompt, promptHook: true });
  const lines: string[] = [];
  if (result.traumaWarning) {
    lines.push(`Warning: ${result.traumaWarning.reason} (pattern: ${result.traumaWarning.pattern})`);
  }
  lines.push(...result.deprecatedWarnings.map(warning => `Warning: ${warning}`));
  for (const bullet of [...result.relevantBullets, ...result.antiPatterns]) {
    if (bullet.relevanceScore <= 0) continue;
    const named = bullet.scope !== "global" && bullet.scope !== "workspace";
    if (named && !bullet.scopeKey) continue;
    const scope = named ? ` (${bullet.scope}: ${bullet.scopeKey})` : "";
    lines.push(`${bullet.isNegative ? "Pitfall" : "Rule"}${scope} [${bullet.id}]: ${bullet.content}`);
  }
  let context = PROMPT_CONTEXT_START;
  for (const line of lines) {
    // Keep complete instructions and their applicability together.
    if (!line.includes(PROMPT_CONTEXT_START) && !line.includes(PROMPT_CONTEXT_END) &&
        context.length + line.length + PROMPT_CONTEXT_END.length + 2 <= MAX_PROMPT_CONTEXT_CHARS) context += `\n${line}`;
  }
  if (context === PROMPT_CONTEXT_START) return {};
  return { hookSpecificOutput: {
    ...(event === "UserPromptSubmit" ? { hookEventName: event } : {}),
    additionalContext: context + "\n" + PROMPT_CONTEXT_END,
  } };
}

/**
 * `cm hook session-end`: the hook body. Always exits 0 and prints nothing on
 * stdout unless --json, so it can never disrupt the agent that is shutting down.
 */
async function sessionEnd(flags: HookFlags, startedAtMs: number): Promise<void> {
  const payload = flags.transcript ? { transcript_path: flags.transcript } : await readHookPayload();
  let cliSubprocessCwd: string | undefined;
  try {
    cliSubprocessCwd = (await loadConfig()).cliSubprocessCwd;
  } catch {
    cliSubprocessCwd = undefined;
  }
  const decision = await decideSessionEnd(payload, { cliSubprocessCwd });

  if (decision.action === "skip") {
    await appendHookLog(`session-end skip: ${decision.reason}${decision.transcriptPath ? ` (${decision.transcriptPath})` : ""}`);
    if (flags.json) printJsonResult("hook", { ...decision }, { startedAtMs });
    return;
  }

  const transcript = normalizeWorkspacePath(decision.transcriptPath!);
  const cwd = decision.cwd && fsSync.existsSync(decision.cwd) ? decision.cwd : process.cwd();
  await appendHookLog(`session-end ${flags.wait ? "reflect" : "start worker"}: ${decision.transcriptPath} (cwd ${cwd})`);

  const logPath = hookLogPath();
  await ensureDir(path.dirname(logPath));
  const logFd = fsSync.openSync(logPath, "a");
  try {
    if (flags.wait) {
      const argv = [...selfInvocation(), "reflect", "--session", transcript, "--json"];
      const result = await drainSessionReflection(transcript, () => runHookReflectionPass(argv, cwd, logFd),
        () => readCommittedSession(transcript, cwd));
      await appendHookLog(`session-end ${result.drainStatus}: ${transcript} after ${result.passes} pass(es)${result.stopReason ? ` (${result.stopReason})` : ""}`);
      if (flags.json) printJsonResult("hook", { ...decision, ...result }, { startedAtMs });
      return;
    }
    // The detached worker stays alive across bounded reflect invocations.
    // --wait makes it the foreground branch above, so it cannot detach again.
    // Only its actual reflect children inherit HOOK_ACTIVE_ENV: setting it on
    // this worker would make the existing SessionEnd recursion guard skip it.
    const argv = [...selfInvocation(), "hook", "session-end", "--transcript", transcript, "--wait", "--json"];
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: { ...process.env },
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.on("error", (err) => void appendHookLog(`session-end spawn failed: ${err.message}`));
    child.unref();
    if (flags.json) printJsonResult("hook", { ...decision, pid: child.pid }, { startedAtMs });
  } finally {
    fsSync.closeSync(logFd);
  }
}

function reportBadAgent(flags: HookFlags, startedAtMs: number): void {
  reportError(`Unknown --agent '${flags.agent}'`, {
    code: ErrorCode.INVALID_INPUT,
    hint: `Supported: ${Object.keys(HOOK_AGENTS).join(", ")}`,
    json: flags.json,
    command: "hook",
    startedAtMs,
  });
}

async function install(flags: HookFlags, startedAtMs: number): Promise<void> {
  const agent = parseHookAgent(flags.agent);
  if (!agent) return reportBadAgent(flags, startedAtMs);
  const scope: HookScope = flags.project ? "project" : "user";
  const settingsPath = (await resolveSettingsPath(scope, agent))!;
  const event = flags.context ? promptEvent(agent) : "SessionEnd";
  const args = flags.context ? "hook prompt-context" : SESSION_END_HOOK_ARGS;
  // Shared settings must not contain the installing user's absolute executable path.
  const hookCommand = flags.command?.trim() || (scope === "project"
    ? `cm ${args}`
    : defaultHookCommand(args));
  const cli = getCliName();

  let replaced: boolean;
  await ensureDir(path.dirname(settingsPath));
  try {
    replaced = await withLock(settingsPath, async () => {
      const settings = await readSettings(settingsPath);
      const existed = upsertHook(settings, hookCommand, agent, event);
      await atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      return existed;
    });
  } catch (err: any) {
    reportError(`Could not update ${settingsPath}`, {
      code: ErrorCode.CONFIG_INVALID,
      details: { path: settingsPath, error: err?.message ?? String(err) },
      hint: `Fix the JSON, or add this under hooks.${event} by hand: ${JSON.stringify({ hooks: [{ type: "command", command: hookCommand }] })}`,
      json: flags.json,
      command: "hook",
      startedAtMs,
    });
    return;
  }

  const result = {
    installed: true,
    replaced,
    agent,
    scope,
    event,
    shared: scope === "project",
    settingsPath,
    hookCommand,
    logPath: hookLogPath(),
  };
  if (flags.json) {
    printJsonResult("hook", result, { startedAtMs });
    return;
  }
  console.log(
    chalk.green(
      `${icon("success")} ${replaced ? "Updated" : "Installed"} ${flags.context ? event : "SessionEnd auto-reflect"} hook in ${settingsPath}`,
    ),
  );
  console.log(chalk.gray(`  Runs: ${hookCommand}`));
  const label = HOOK_AGENTS[agent].label;
  const agentFlag = agent === "claude" ? "" : ` --agent ${agent}`;
  if (flags.context) {
    console.log(chalk.gray("  Submitted prompts retrieve applicable playbook guidance locally."));
  } else {
    console.log(chalk.gray(`  Each finished ${label} session ${scope === "user" ? "for your user across projects" : "in this project"} is reflected in the background.`));
    console.log(chalk.gray("  Reflection sends session content to your configured LLM provider and uses your LLM budget."));
  }
  if (scope === "project") {
    console.log(chalk.yellow("  Shared project settings: committing this file enables the hook for teammates who use it."));
  }
  console.log(
    chalk.gray(`  ${flags.context ? "" : `Log: ${result.logPath}   `}Remove: ${cli} hook uninstall${flags.context ? " --context" : ""}${agentFlag}${scope === "project" ? " --project" : ""}`),
  );
  console.log(chalk.yellow(`  Restart ${label} for the hook to take effect.`));
}

async function uninstall(flags: HookFlags, startedAtMs: number): Promise<void> {
  const agent = parseHookAgent(flags.agent);
  if (!agent) return reportBadAgent(flags, startedAtMs);
  const scope: HookScope = flags.project ? "project" : "user";
  const settingsPath = (await resolveSettingsPath(scope, agent))!;
  const event = flags.context ? promptEvent(agent) : "SessionEnd";
  let removed = false;
  if (await fileExists(settingsPath)) {
    try {
      removed = await withLock(settingsPath, async () => {
        const settings = await readSettings(settingsPath);
        if (!removeHook(settings, event)) return false;
        await atomicWrite(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
        return true;
      });
    } catch (err: any) {
      reportError(`Could not update ${settingsPath}`, {
        code: ErrorCode.CONFIG_INVALID,
        details: { path: settingsPath, error: err?.message ?? String(err) },
        json: flags.json,
        command: "hook",
        startedAtMs,
      });
      return;
    }
  }
  if (flags.json) {
    printJsonResult("hook", { removed, agent, scope, event, settingsPath }, { startedAtMs });
    return;
  }
  console.log(
    removed
      ? chalk.green(`${icon("success")} Removed the ${flags.context ? event : "auto-reflect"} hook from ${settingsPath}`)
      : chalk.gray(`No cm ${flags.context ? event : "auto-reflect"} hook in ${settingsPath}`),
  );
}

export interface AutoReflectScopeStatus {
  agent: HookAgent;
  scope: HookScope;
  settingsPath: string;
  shared: boolean;
  installed: boolean;
  promptContext: boolean;
  hookCommand?: string;
  error?: string;
}

/** Where cm's SessionEnd auto-reflect hook is installed (each agent, project and user scope). */
export async function getAutoReflectStatus(): Promise<{
  autoReflect: boolean;
  scopes: AutoReflectScopeStatus[];
}> {
  const scopes: AutoReflectScopeStatus[] = [];
  for (const agent of Object.keys(HOOK_AGENTS) as HookAgent[]) {
    for (const scope of ["project", "user"] as HookScope[]) {
      const settingsPath = (await resolveSettingsPath(scope, agent))!;
      const entry: AutoReflectScopeStatus = {
        agent,
        scope,
        settingsPath,
        shared: scope === "project",
        installed: false,
        promptContext: false,
      };
      try {
        const settings = await readSettings(settingsPath);
        const found = (Array.isArray(settings?.hooks?.SessionEnd) ? settings.hooks.SessionEnd : []).find(
          (group: unknown) => isCmHookEntry(group, "SessionEnd"),
        );
        entry.installed = Boolean(found);
        const command = found?.hooks?.find((hook: unknown) => isCmHookCommand(hook, "SessionEnd"))?.command;
        if (command) entry.hookCommand = command;
        const event = promptEvent(agent);
        entry.promptContext = Array.isArray(settings?.hooks?.[event]) &&
          settings.hooks[event].some((group: unknown) => isCmHookEntry(group, event));
      } catch (err: any) {
        entry.error = err?.message ?? String(err);
      }
      scopes.push(entry);
    }
  }
  return { autoReflect: scopes.some((e) => e.installed), scopes };
}

async function status(flags: HookFlags, startedAtMs: number): Promise<void> {
  const result = { ...(await getAutoReflectStatus()), logPath: hookLogPath() };
  if (flags.json) {
    printJsonResult("hook", result, { startedAtMs });
    return;
  }
  for (const e of result.scopes) {
    const mark = e.installed ? chalk.green("installed") : chalk.gray("not installed");
    console.log(
      `${e.agent.padEnd(7)} ${e.scope.padEnd(8)} ${mark} (reflection)  prompt context: ${e.promptContext ? "installed" : "not installed"}  ${chalk.gray(e.settingsPath)}${e.error ? chalk.red(` (${e.error})`) : ""}`,
    );
    if (e.installed && e.shared) {
      const agentFlag = e.agent === "claude" ? "" : ` --agent ${e.agent}`;
      console.log(chalk.yellow(`  Shared project hook. Remove it with: ${getCliName()} hook uninstall${agentFlag} --project`));
    }
  }
  if (!result.autoReflect) {
    console.log(
      chalk.gray(
        `\nEnable: ${getCliName()} hook install [--agent gemini]   (default: your user, across projects; --project shares it with the project)`,
      ),
    );
  }
}

export async function hookCommand(
  action: "install" | "uninstall" | "status" | "session-end" | "prompt-context",
  flags: HookFlags = {},
): Promise<void> {
  const startedAtMs = Date.now();
  try {
    if (action === "prompt-context") {
      console.log(JSON.stringify(await promptContext(await readHookPayload(128 * 1024))));
      return;
    }
    if ((action === "install" || action === "uninstall") && flags.global && flags.project) {
      reportError("--global and --project cannot be used together", {
        code: ErrorCode.INVALID_INPUT,
        hint: "User settings are the default; use --project only for shared project settings.",
        json: flags.json,
        command: "hook",
        startedAtMs,
      });
      return;
    }
    if (action === "install") return await install(flags, startedAtMs);
    if (action === "uninstall") return await uninstall(flags, startedAtMs);
    if (action === "status") return await status(flags, startedAtMs);
    return await sessionEnd(flags, startedAtMs);
  } catch (err: any) {
    if (action === "prompt-context") {
      // Both providers accept an empty JSON response. A failed memory read
      // must neither block the turn nor echo an error containing source text.
      console.log("{}");
      return;
    }
    if (action === "session-end") {
      // A hook must never fail the agent's shutdown.
      await appendHookLog(`session-end error: ${err?.message ?? String(err)}`);
      return;
    }
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.INTERNAL_ERROR,
      json: flags.json,
      command: "hook",
      startedAtMs,
    });
  }
}
