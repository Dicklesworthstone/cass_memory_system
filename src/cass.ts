import { execFile, spawn, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import { readBoundedFile } from "./input-limits.js";
import path from "node:path";
import { promisify } from "node:util";
import { getSanitizeConfig, loadConfig, loadSourceRedactions } from "./config.js";
import { compileExtraPatterns, sanitize, sanitizeWithBoundaries } from "./sanitize.js";
import { containsCmSubprocessPayload, isCmSubprocessTranscriptPath } from "./subprocess-tag.js";
import { normalizeWorkspacePath, workspaceMatches } from "./workspace.js";
import {
  type CassHit,
  CassHitSchema,
  type CassTimelineGroup,
  type CassTimelineResult,
  type Config,
  DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS,
  type RemoteCassHost,
  RemoteCassLearningSchema,
  RemoteWorkspaceMappingSchema,
} from "./types.js";
import { canonicalAgentName, error, expandPath, formatRemoteSessionReference, log, parseRemoteSessionReference, validatePositiveInt, warn } from "./utils.js";

const execFileAsync = promisify(execFile);

// --- Constants ---

export const CASS_EXIT_CODES = {
  SUCCESS: 0,
  USAGE_ERROR: 2,
  INDEX_MISSING: 3,
  NOT_FOUND: 4,
  IDEMPOTENCY_MISMATCH: 5,
  UNKNOWN: 9,
  TIMEOUT: 10,
} as const;

export type CassFallbackMode = "none" | "playbook-only";

export interface CassRunner {
  execFile: (
    file: string,
    args: string[],
    options?: { maxBuffer?: number; timeout?: number; killSignal?: NodeJS.Signals },
  ) => Promise<{ stdout: string; stderr: string }>;
  spawnSync: (
    file: string,
    args: string[],
    options?: {
      stdio?: any;
      timeout?: number;
      encoding?: BufferEncoding | "buffer";
      maxBuffer?: number;
    },
  ) => {
    status: number | null;
    stdout?: string | Buffer;
    stderr?: string | Buffer;
    error?: any;
  };
  spawn: typeof spawn;
}

const DEFAULT_CASS_RUNNER: CassRunner = {
  execFile: async (file, args, options) => {
    const result = await execFileAsync(file, args, options);
    return {
      stdout:
        typeof (result as any)?.stdout === "string"
          ? (result as any).stdout
          : String((result as any)?.stdout ?? ""),
      stderr:
        typeof (result as any)?.stderr === "string"
          ? (result as any).stderr
          : String((result as any)?.stderr ?? ""),
    };
  },
  spawnSync: (file, args, options) => spawnSync(file, args, options as any) as any,
  spawn,
};

export interface CassAvailabilityResult {
  canContinue: boolean;
  fallbackMode: CassFallbackMode;
  message: string;
  resolvedCassPath?: string;
}

export type CassDegradedReason =
  "NOT_FOUND" | "INDEX_MISSING" | "FTS_TABLE_MISSING" | "TIMEOUT" | "OTHER";

export interface CassDegradedInfo {
  /** Whether cass-powered history is available for this operation. */
  available: boolean;
  reason: CassDegradedReason;
  message: string;
  suggestedFix?: string[];
}

export interface SafeCassSearchResult {
  hits: CassHit[];
  degraded?: CassDegradedInfo;
  resolvedCassPath?: string;
  /**
   * Optional per-host degraded info for SSH-based remote cass queries.
   * Present only when remote cass is enabled and one or more hosts fail.
   */
  remoteDegraded?: Array<CassDegradedInfo & { host: string }>;
}

// --- Helpers ---

interface SessionRenderOptions {
  /** Include executed tool inputs/results for reflection, not automatic rule attribution. */
  includeToolEvidence?: boolean;
}

const MAX_SESSION_CONTENT_DEPTH = 32;
const NON_TEXT_CONTENT_TYPES = new Set([
  "reasoning", "thinking", "redacted_thinking", "reasoning_text",
  "image", "input_image", "image_url", "audio", "input_audio", "output_audio", "file",
]);
const TOOL_CONTENT_TYPES = new Set([
  "tool", "tool_use", "tool_result", "function_call", "function_call_output",
  "custom_tool_call", "custom_tool_call_output", "local_shell_call",
]);
const NON_TEXT_DATA_URL = /^data:(?:image|audio|video|application)\/[^,]*;base64,/i;
const PRIVATE_TOOL_FIELDS = new Set([
  "env", "environment", "thinking", "thoughts", "thoughtSignature", "thought_signature",
  "encrypted_content", "encrypted_function_args", "signature",
  "inlineData", "inline_data", "fileData", "file_data", "image_url", "audio_url",
]);

/** Select tool data, never the surrounding record's credentials, reasoning or media. */
function textToolData(value: unknown, depth = 0): unknown {
  if (depth > MAX_SESSION_CONTENT_DEPTH) return "[nested tool data omitted]";
  if (typeof value === "string") {
    return NON_TEXT_DATA_URL.test(value)
      ? "[non-text tool data omitted]" : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => textToolData(item, depth + 1)).filter(item => item !== undefined);
  const record = value as Record<string, unknown>;
  if (record.thought === true || (typeof record.type === "string" && NON_TEXT_CONTENT_TYPES.has(record.type))) {
    return undefined;
  }
  return Object.fromEntries(Object.entries(record)
    .filter(([key]) => !PRIVATE_TOOL_FIELDS.has(key))
    .map(([key, item]) => [key, textToolData(item, depth + 1)])
    .filter(([, item]) => item !== undefined));
}

function renderToolData(value: unknown): string {
  if (typeof value === "string" && /^[\s]*[\[{]/.test(value)) {
    // Codex stores function arguments as a JSON string. Inspect its fields
    // before rendering just as we do for Claude/Gemini's object arguments.
    try { value = JSON.parse(value); } catch { /* Preserve malformed input as evidence. */ }
  }
  const selected = textToolData(value);
  return typeof selected === "string" ? selected : JSON.stringify(selected) ?? "";
}

function toolLabel(kind: "call" | "result", name: unknown, id?: unknown, failed = false): string {
  const label = typeof name === "string" && name ? ` ${name}` : "";
  const identifier = typeof id === "string" && id ? ` (${id})` : "";
  return `[tool ${kind}${label}${identifier}${failed ? " error" : ""}]`;
}

function renderToolOutput(value: unknown, options: SessionRenderOptions, depth: number): string {
  if (depth > MAX_SESSION_CONTENT_DEPTH) return "[nested tool data omitted]";
  if (Array.isArray(value)) {
    return value.map(item => renderToolOutput(item, options, depth + 1)).filter(Boolean).join("\n");
  }
  // JSON strings are common tool responses too. Apply the same field policy
  // as arguments rather than bypassing it through the plain-text branch.
  const content = coerceContent(value, options, depth + 1);
  return renderToolData(content ?? value);
}

function formatToolEntry(entry: any, options: SessionRenderOptions, depth: number): string | null {
  if (!options.includeToolEvidence || !entry || typeof entry !== "object") return null;
  if (entry.type === "tool_use" || entry.type === "function_call" || entry.type === "custom_tool_call") {
    return `${toolLabel("call", entry.name ?? entry.tool, entry.call_id ?? entry.id)} ${renderToolData(entry.arguments ?? entry.input)}`.trimEnd();
  }
  if (entry.type === "local_shell_call" && entry.action?.type === "exec") {
    return `${toolLabel("call", "local_shell", entry.call_id ?? entry.id)} ${renderToolData(entry.action)}`;
  }
  if (entry.type === "tool_result" || entry.type === "function_call_output" || entry.type === "custom_tool_call_output") {
    const output = entry.output ?? entry.content;
    const content = renderToolOutput(output, options, depth + 1);
    return `${toolLabel("result", entry.name ?? entry.tool, entry.call_id ?? entry.tool_use_id, entry.is_error === true)} ${content}`.trimEnd();
  }
  // Gemini's PartListUnion stores function calls/responses alongside text.
  if (entry.functionCall) {
    const call = entry.functionCall;
    return `${toolLabel("call", call.name, call.id)} ${renderToolData(call.args)}`.trimEnd();
  }
  if (entry.functionResponse) {
    const result = entry.functionResponse;
    return `${toolLabel("result", result.name, result.id)} ${renderToolData(result.response)}`.trimEnd();
  }
  return null;
}

function coerceContent(raw: any, options: SessionRenderOptions = {}, depth = 0): string | null {
  if (depth > MAX_SESSION_CONTENT_DEPTH) return null;
  if (!raw) return null;
  if (typeof raw === "string") return NON_TEXT_DATA_URL.test(raw) ? null : raw;

  if (Array.isArray(raw)) {
    const parts = raw.map((p) => coerceContent(p, options, depth + 1)).filter((v): v is string => Boolean(v));
    return parts.length ? parts.join("\n") : null;
  }

  if (typeof raw === "object") {
    if (raw.thought === true || NON_TEXT_CONTENT_TYPES.has(raw.type)) return null;
    if (!options.includeToolEvidence && (TOOL_CONTENT_TYPES.has(raw.type) || raw.functionCall || raw.functionResponse)) return null;
    const tool = formatToolEntry(raw, options, depth);
    if (tool) return tool;
    if (typeof raw.text === "string") return raw.text;
    // Recurse into content if it's an array (e.g., Claude multi-block format)
    if (Array.isArray(raw.content)) return coerceContent(raw.content, options, depth + 1);
    if (typeof raw.content === "string") return raw.content;
    if (typeof raw.message === "string") return raw.message;
    // Codex CLI: content blocks have type: "input_text" or "output_text" with text field
    if (raw.type === "input_text" || raw.type === "output_text") {
      return typeof raw.text === "string" ? raw.text : null;
    }
  }

  return null;
}

export function formatSessionEntry(entry: any, options: SessionRenderOptions): string | null {
  if (entry?.thought === true || NON_TEXT_CONTENT_TYPES.has(entry?.type)) return null;
  if (!options.includeToolEvidence && (TOOL_CONTENT_TYPES.has(entry?.type) || entry?.role === "tool"
      || entry?.role === "function" || entry?.message?.role === "tool" || entry?.functionCall || entry?.functionResponse)) return null;
  // Handle Codex CLI format: { type: "response_item", payload: { type: "message", role: "user", content: [...] } }
  if (entry?.type === "response_item" && entry?.payload) {
    const payload = entry.payload;
    if (payload?.type === "message" && payload?.role && payload?.content) {
      if (!options.includeToolEvidence && (payload.role === "tool" || payload.role === "function")) return null;
      const content = coerceContent(payload.content, options);
      if (content) {
        return `[${payload.role}] ${content}`;
      }
    }
    return formatToolEntry(payload, options, 0);
  }

  // Handle session_meta entries (Codex CLI)
  if (entry?.type === "session_meta") {
    return null; // Skip metadata entries
  }

  const tool = formatToolEntry(entry, options, 0);
  if (tool) return tool;

  // Standard/Claude messages, plus Gemini's adjacent ToolCallRecord list.
  const content = coerceContent(entry?.content ?? entry?.text ?? entry?.message ?? entry, options);
  const parts = content ? [content] : [];
  if (options.includeToolEvidence && Array.isArray(entry?.toolCalls)) {
    for (const call of entry.toolCalls) {
      if (!call || typeof call !== "object" || typeof call.name !== "string") continue;
      parts.push(`${toolLabel("call", call.name, call.id)} ${renderToolData(call.args)}`.trimEnd());
      if (call.result !== undefined && call.result !== null) {
        const result = renderToolOutput(call.result, options, 0);
        parts.push(`${toolLabel("result", call.name, call.id, call.status === "error")} ${result}`.trimEnd());
      }
    }
  }
  if (parts.length === 0) return null;
  const speaker = entry?.role || entry?.type || entry?.agent;
  const joined = parts.join("\n");
  return speaker ? `[${speaker}] ${joined}` : joined;
}

function joinMessages(entries: any[], options: SessionRenderOptions = {}): string | null {
  const parts = entries.map((e) => formatSessionEntry(e, options)).filter((v): v is string => Boolean(v));
  return parts.length ? parts.join("\n") : null;
}

/** The request can precede a processed watermark or match a project's redactions. */
export function isCmSubprocessSession(records: readonly unknown[], sessionPath: string, configuredCwd?: string): boolean {
  const sourcePath = parseRemoteSessionReference(sessionPath.trim())?.sessionPath ?? sessionPath;
  return isCmSubprocessTranscriptPath(sourcePath, configuredCwd) ||
    records.some(record => containsCmSubprocessPayload(formatSessionEntry(record, {}) ?? ""));
}

function parseCassJsonOutput(stdout: string): unknown {
  // 1) Happy path JSON.parse
  try {
    return JSON.parse(stdout);
  } catch (parseErr) {
    const tryParseJson = (text: string): unknown | null => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    };

    const looksLikeJsonStart = (text: string): boolean => {
      const t = text.trimStart();
      if (!t) return false;
      const first = t[0];
      if (first !== "[" && first !== "{") return false;

      // Skip common log prefixes like "[INFO]" / "[WARN]" where the next character is a letter.
      const next = t.slice(1).trimStart()[0];
      if (!next) return false;

      if (first === "[") {
        if (next === "{" || next === "[" || next === "]" || next === '"') return true;
        if (next === "-" || (next >= "0" && next <= "9")) return true;
        if (next === "t" || next === "f" || next === "n") return true;
        return false;
      }

      // "{...}" must start with a string key or be empty.
      return next === '"' || next === "}";
    };

    const extractJsonValue = (text: string, start: number): string | null => {
      const startChar = text[start];
      if (startChar !== "[" && startChar !== "{") return null;

      let depth = 0;
      let inString = false;
      let escaping = false;

      for (let i = start; i < text.length; i++) {
        const ch = text[i];

        if (inString) {
          if (escaping) {
            escaping = false;
            continue;
          }
          if (ch === "\\") {
            escaping = true;
            continue;
          }
          if (ch === '"') {
            inString = false;
            continue;
          }
          continue;
        }

        if (ch === '"') {
          inString = true;
          continue;
        }

        if (ch === "[" || ch === "{") {
          depth++;
          continue;
        }
        if (ch === "]" || ch === "}") {
          depth--;
          if (depth === 0) return text.slice(start, i + 1);
        }
      }

      return null;
    };

    const lines = stdout.split("\n");

    // 2) Leading logs then a JSON array/object (common case)
    const jsonStartLine = lines.findIndex((line) => looksLikeJsonStart(line));
    if (jsonStartLine !== -1) {
      const candidate = lines.slice(jsonStartLine).join("\n");
      const parsed = tryParseJson(candidate);
      if (parsed !== null) return parsed;
    }

    // 3) NDJSON / line-delimited objects/arrays (ignore non-JSON lines)
    const parsedLines: unknown[] = [];
    for (const line of lines) {
      if (!looksLikeJsonStart(line)) continue;
      const parsed = tryParseJson(line.trim());
      if (parsed === null) continue;
      if (Array.isArray(parsed)) parsedLines.push(...parsed);
      else parsedLines.push(parsed);
    }
    if (parsedLines.length > 0) return parsedLines;

    // 4) Inline prefixes like "[INFO] ... [{...}]" (extract first full JSON value)
    let attempts = 0;
    const maxAttempts = 50;
    for (let i = 0; i < stdout.length && attempts < maxAttempts; i++) {
      const ch = stdout[i];
      if (ch !== "[" && ch !== "{") continue;
      if (!looksLikeJsonStart(stdout.slice(i, i + 48))) continue;

      const extracted = extractJsonValue(stdout, i);
      if (!extracted) continue;

      const parsed = tryParseJson(extracted);
      attempts++;
      if (parsed !== null) return parsed;
    }

    throw parseErr;
  }
}

// --- Health & Availability ---

export function cassAvailable(
  cassPath = "cass",
  opts: { quiet?: boolean } = {},
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): boolean {
  const resolved = expandPath(cassPath);
  try {
    // Add timeout to prevent hanging if the binary is unresponsive.
    const result = runner.spawnSync(resolved, ["--version"], { stdio: "pipe", timeout: 2000 });

    if (result.error) {
      const code = (result.error as any)?.code;
      // Treat missing binary quietly when requested.
      if (!opts.quiet && code !== "ENOENT") {
        warn(`cassAvailable spawn error: ${String(result.error)}`);
      }
      return false;
    }
    if (result.status !== 0) {
      if (!opts.quiet) {
        warn(
          `cassAvailable non-zero status: ${result.status} ${result.stderr?.toString()?.trim() || ""}`.trim(),
        );
      }
      return false;
    }
    return true;
  } catch (e) {
    if (!opts.quiet) warn(`cassAvailable exception: ${String(e)}`);
    return false;
  }
}

/**
 * Gracefully handle cass being unavailable.
 * Tries configured and common paths; returns fallback guidance.
 */
export async function handleCassUnavailable(
  options: { cassPath?: string; searchCommonPaths?: boolean } = {},
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<CassAvailabilityResult> {
  const configuredPath = options.cassPath || process.env.CASS_PATH || "cass";
  const common =
    options.searchCommonPaths === false
      ? []
      : ["/usr/local/bin/cass", "~/.cargo/bin/cass", "~/.local/bin/cass"];

  const candidates = Array.from(new Set([configuredPath, ...common])).map(expandPath);

  for (const candidate of candidates) {
    if (cassAvailable(candidate, { quiet: true }, runner)) {
      const message =
        candidate === configuredPath
          ? `cass available at ${candidate}`
          : `cass found at ${candidate}. Set CASS_PATH=${candidate} or update config.cassPath.`;
      return {
        canContinue: true,
        fallbackMode: "none",
        message,
        resolvedCassPath: candidate,
      };
    }
  }

  const installMessage = [
    "cass binary not found. Falling back to playbook-only mode (history disabled).",
    "Install via `cargo install coding-agent-search` or download a release binary:",
    "https://github.com/Dicklesworthstone/coding_agent_session_search",
    "Then set CASS_PATH or config.cassPath.",
  ].join(" ");

  return {
    canContinue: true,
    fallbackMode: "playbook-only",
    message: installMessage,
  };
}

export function cassNeedsIndex(
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): boolean {
  const resolved = expandPath(cassPath);
  try {
    const result = runner.spawnSync(resolved, ["health"], { stdio: "pipe", timeout: 2000 });
    return result.status !== 0;
  } catch (err: any) {
    return true;
  }
}

// --- Indexing ---

export async function cassIndex(
  cassPath = "cass",
  options: { full?: boolean; incremental?: boolean } = {},
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<void> {
  const resolved = expandPath(cassPath);
  const args = ["index"];
  if (options.full) args.push("--full");
  if (options.incremental) args.push("--incremental");

  return new Promise((resolve, reject) => {
    const proc = runner.spawn(resolved, args, { stdio: "inherit" });
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`cass index failed with code ${code}`));
    });
    proc.on("error", (err) => reject(err));
  });
}

// --- Search ---

/** A remote transcript path belongs to its host. Resolve local aliases only for local hits. */
export function cassSessionKey(hit: CassHit): string {
  return hit.origin?.kind === "remote"
    ? JSON.stringify(["remote", hit.origin.sshTarget ?? hit.origin.host, hit.source_path])
    : normalizeWorkspacePath(hit.source_path);
}

/** A copyable reference that cannot confuse equal transcript paths on different machines. */
export function cassSessionReference(hit: CassHit): string {
  if (hit.origin?.kind !== "remote") return hit.source_path;
  const host = hit.origin.sshTarget;
  if (!host) throw new Error("Remote session is missing its configured SSH target; a display label cannot identify the source machine");
  return formatRemoteSessionReference(host, hit.source_path);
}

export interface CassSearchOptions {
  /** Physical caller path for local archive lookup. SSH searches retain the operator's own filter. */
  localWorkspace?: string;
  /** Report the actual local source policy consulted for each accepted hit, before its raw transcript can move. */
  onHitPolicy?: (hit: CassHit, addresses: Map<string, string>, redact: (value: string) => string) => void;
  /** Original input values for privacy checks before a caller normalized its search arguments. */
  originalSearchValues?: string[];
  limit?: number;
  offset?: number;
  days?: number;
  agent?: string | string[];
  workspace?: string;
  fields?: string[];
  timeout?: number;
  /**
   * Attempt a search even when cass appears unavailable.
   * Useful for test stubs or degraded environments where cass availability checks are flaky.
   */
  force?: boolean;
}

function parseCassSearchHits(stdout: string): CassHit[] {
  const parsed = parseCassJsonOutput(stdout);
  if (Array.isArray(parsed)) return parsed.map(hit => CassHitSchema.parse(hit));
  if (parsed && typeof parsed === "object" && "hits" in parsed && Array.isArray(parsed.hits)) {
    return parsed.hits.map(hit => CassHitSchema.parse(hit));
  }
  return [CassHitSchema.parse(parsed)];
}

export async function cassSearch(
  query: string,
  options: CassSearchOptions = {},
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<CassHit[]> {
  const resolved = expandPath(cassPath);
  const args = buildCassSearchArgs(query, options);

  try {
    const { stdout } = await runner.execFile(resolved, args, {
      maxBuffer: 50 * 1024 * 1024,
      timeout: (options.timeout || 30) * 1000,
    });

    return parseCassSearchHits(stdout);
  } catch (err: any) {
    if (err.code === CASS_EXIT_CODES.NOT_FOUND) return [];
    if (err instanceof SyntaxError) {
      error(`Failed to parse cass output: ${err.message}`);
    }
    throw err;
  }
}

function shellEscapePosix(arg: string): string {
  // Safe single-quote escaping for POSIX shells: ' -> '"'"'
  return "'" + arg.replace(/'/g, "'\"'\"'") + "'";
}

function shellEscapeForUserCommand(arg: string): string {
  // These strings are meant to be copy/pasted by humans (not executed by the program).
  // Quote conservatively to avoid glob expansion and shell metacharacter surprises.
  if (process.platform === "win32") {
    // PowerShell single-quote escaping: ' -> ''
    return `'${arg.replace(/'/g, "''")}'`;
  }
  return shellEscapePosix(arg);
}

function buildCassSearchArgs(query: string, options: CassSearchOptions = {}): string[] {
  const args = ["search"];

  if (options.limit) args.push("--limit", options.limit.toString());
  if (options.offset) args.push("--offset", options.offset.toString());
  if (options.days) args.push("--days", options.days.toString());

  if (options.agent) {
    const agents = Array.isArray(options.agent) ? options.agent : [options.agent];
    agents.forEach((a) => args.push("--agent", a));
  }

  if (options.workspace) args.push("--workspace", options.workspace);
  if (options.fields) args.push("--fields", options.fields.join(","));

  args.push("--robot");
  args.push("--");
  args.push(query);

  return args;
}

function coerceRemoteHostLabel(host: Config["remoteCass"]["hosts"][number]): string {
  const label =
    typeof host.label === "string" && host.label.trim() ? host.label.trim() : host.host.trim();
  return label || host.host;
}

function validateSshTarget(host: string): string {
  const sshTarget = host.trim();
  if (!sshTarget) {
    throw new Error("Invalid remoteCass host: empty ssh target");
  }
  if (sshTarget.startsWith("-")) {
    throw new Error(`Invalid remoteCass host '${sshTarget}': ssh target must not start with '-'`);
  }
  if (/\s/.test(sshTarget)) {
    throw new Error(
      `Invalid remoteCass host '${sshTarget}': ssh target must not contain whitespace`,
    );
  }
  if (/[^a-zA-Z0-9@._:%\-:[\]]/.test(sshTarget)) {
    throw new Error(
      `Invalid remoteCass host '${sshTarget}': ssh target contains unsafe characters`,
    );
  }
  return sshTarget;
}

/** Resolve authority from the user's enabled host allowlist, never a display label. */
function remoteSessionArgs(
  reference: { host: string; sessionPath: string },
  command: string[],
  config: Config,
): string[] {
  if (!config.remoteCass.enabled || !config.remoteCass.hosts.some(host => host.host.trim() === reference.host)) {
    throw new Error(`Remote session host '${reference.host}' is not enabled in config.remoteCass.hosts`);
  }
  const target = validateSshTarget(reference.host);
  const remoteCommand = ["cass", ...command, "--", reference.sessionPath].map(shellEscapePosix).join(" ");
  return ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", target, remoteCommand];
}

/** Remote directories are lexical source-host provenance, never local paths. */
function remoteWorkspacePath(host: string, workspace: string): string | undefined {
  const reference = parseRemoteSessionReference(workspace.trim());
  if (reference && reference.host !== host) {
    throw new Error(`Remote workspace belongs to '${reference.host}', not '${host}'`);
  }
  const parsed = RemoteWorkspaceMappingSchema.shape.remote.safeParse(reference?.sessionPath ?? workspace);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Resolve automatic learning permission separately from remote history access.
 * The most specific source root wins; its explicit local destination receives
 * every descendant. A remote suffix never selects an arbitrary local repo.
 */
export function resolveRemoteLearningDestination(
  sessionReference: string,
  sourceWorkspace: string,
  config: Config,
): string | undefined {
  const reference = parseRemoteSessionReference(sessionReference.trim());
  if (!reference || !config.remoteCass.enabled) return undefined;
  const hosts = config.remoteCass.hosts.filter(host => host.host.trim() === reference.host);
  if (hosts.length > 1) throw new Error(`Remote host '${reference.host}' has ambiguous learning configuration`);
  const host = hosts[0];
  if (!host || host.learning?.enabled !== true) return undefined;
  validateSshTarget(host.host);
  const learning = RemoteCassLearningSchema.parse(host.learning);
  const source = remoteWorkspacePath(reference.host, sourceWorkspace);
  if (!source) return undefined;
  const matches = learning.workspaceMappings.filter(mapping =>
    source === mapping.remote || source.startsWith(mapping.remote === "/" ? "/" : `${mapping.remote}/`));
  matches.sort((a, b) => b.remote.length - a.remote.length);
  return matches[0] ? normalizeWorkspacePath(matches[0].local) : undefined;
}

async function sshCassSearch(
  host: Config["remoteCass"]["hosts"][number],
  query: string,
  options: CassSearchOptions,
  runner: CassRunner,
): Promise<CassHit[]> {
  const sshTarget = validateSshTarget(host.host);

  const commandArgs = ["cass", ...buildCassSearchArgs(query, options)];
  const remoteCommand = commandArgs.map(shellEscapePosix).join(" ");
  const sshArgs = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", sshTarget, remoteCommand];

  const timeoutSeconds = options.timeout || 15;
  const { stdout } = await runner.execFile("ssh", sshArgs, {
    maxBuffer: 50 * 1024 * 1024,
    timeout: timeoutSeconds * 1000,
  });

  const rawHits = parseCassJsonOutput(stdout);

  let hitsArray: unknown[];
  if (Array.isArray(rawHits)) {
    hitsArray = rawHits;
  } else if (rawHits && typeof rawHits === "object" && Array.isArray((rawHits as any).hits)) {
    hitsArray = (rawHits as any).hits;
  } else {
    hitsArray = rawHits ? [rawHits] : [];
  }

  const hostLabel = coerceRemoteHostLabel(host);
  return hitsArray.map((h: any) => ({
    ...CassHitSchema.parse(h),
    origin: { kind: "remote", host: hostLabel, sshTarget },
  }));
}

// --- Safe Wrapper ---

function normalizeCassErrorMessage(err: unknown): string {
  if (!err) return "Unknown error";
  if (err instanceof Error) return err.message || err.name;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function classifyCassSearchError(err: any, query: string): CassDegradedInfo {
  const rawMessage = normalizeCassErrorMessage(err);
  const msg = rawMessage.split("\n")[0]?.trim() || rawMessage;
  const code = err?.code;
  const lower = `${msg}`.toLowerCase();

  if (
    code === CASS_EXIT_CODES.INDEX_MISSING ||
    lower.includes("index missing") ||
    lower.includes("needs index")
  ) {
    return {
      available: false,
      reason: "INDEX_MISSING",
      message: "cass index is missing; history is disabled until indexed.",
      suggestedFix: ["cass index", "cass health"],
    };
  }

  if (
    code === CASS_EXIT_CODES.TIMEOUT ||
    code === "ETIMEDOUT" ||
    err?.killed === true ||
    lower.includes("timeout") ||
    lower.includes("timed out")
  ) {
    return {
      available: false,
      reason: "TIMEOUT",
      message: "cass search timed out; history may be incomplete.",
      suggestedFix: ['cass search "<query>" --robot --limit 5 --days 7', "cass health"],
    };
  }

  if (code === CASS_EXIT_CODES.NOT_FOUND || code === "ENOENT") {
    return {
      available: false,
      reason: "NOT_FOUND",
      message: "cass binary not found; falling back to playbook-only mode (history disabled).",
      suggestedFix: ["cargo install coding-agent-search", "cass index"],
    };
  }

  // Handle FTS table errors (e.g., "no such table: fts_messages")
  if (lower.includes("no such table") && lower.includes("fts")) {
    return {
      available: false,
      reason: "FTS_TABLE_MISSING",
      message: "cass FTS table is missing; run 'cass doctor --fix' to recreate it.",
      suggestedFix: ["cass doctor --fix", "cass health"],
    };
  }

  return {
    available: false,
    reason: "OTHER",
    message: msg ? `cass search failed: ${msg}` : "cass search failed",
    suggestedFix: ["cass doctor --fix", "cm doctor", "cass health"],
  };
}

function classifyRemoteCassSearchFailure(
  err: unknown,
  sshTarget: string,
  label: string,
  query: string,
  options: CassSearchOptions,
): CassDegradedInfo {
  const rawMessage = normalizeCassErrorMessage(err);
  const stderr = typeof (err as any)?.stderr === "string" ? (err as any).stderr : "";
  const msg = rawMessage.split("\n")[0]?.trim() || rawMessage;
  const lower = `${msg}\n${stderr}`.toLowerCase();
  const code = (err as any)?.code;
  const display = label && label !== sshTarget ? `${label} (${sshTarget})` : sshTarget;
  const quotedSshTarget = shellEscapeForUserCommand(sshTarget);

  if (lower.includes("invalid remotecass host")) {
    return {
      available: false,
      reason: "OTHER",
      message: `remote(${display}): invalid ssh target; check config.remoteCass.hosts.`,
      suggestedFix: [
        "Edit config.remoteCass.hosts to a valid ssh target (no whitespace, must not start with '-', only safe hostname/user characters)",
      ],
    };
  }

  if (
    code === 255 ||
    lower.includes("could not resolve hostname") ||
    lower.includes("connection refused") ||
    lower.includes("no route to host") ||
    lower.includes("permission denied") ||
    lower.includes("connection timed out") ||
    lower.includes("operation timed out")
  ) {
    return {
      available: false,
      reason: "OTHER",
      message: `ssh to ${display} failed; remote history unavailable.`,
      suggestedFix: [`ssh ${quotedSshTarget} true`, `ssh ${quotedSshTarget} cass health`],
    };
  }

  if (
    code === 127 ||
    lower.includes("command not found") ||
    lower.includes("cass: not found") ||
    lower.includes("cass: command not found")
  ) {
    return {
      available: false,
      reason: "NOT_FOUND",
      message: `cass not found on ${display}; remote history disabled for this host.`,
      suggestedFix: [
        `ssh ${quotedSshTarget} cargo install coding-agent-search`,
        `ssh ${quotedSshTarget} cass index --full`,
      ],
    };
  }

  const base = classifyCassSearchError(err as any, query);
  if (base.reason === "TIMEOUT") {
    return {
      available: false,
      reason: "TIMEOUT",
      message: `remote(${display}): ${base.message}`,
      suggestedFix: [
        `ssh ${quotedSshTarget} cass search "<query>" --robot --limit ${Math.max(1, Math.min(5, options.limit || 5))} --days ${Math.max(1, Math.min(30, options.days || 7))}`,
        `ssh ${quotedSshTarget} cass health`,
      ],
    };
  }

  if (base.reason === "INDEX_MISSING") {
    return {
      available: false,
      reason: "INDEX_MISSING",
      message: `remote(${display}): ${base.message}`,
      suggestedFix: [
        `ssh ${quotedSshTarget} cass index --full`,
        `ssh ${quotedSshTarget} cass health`,
      ],
    };
  }

  if (base.reason === "NOT_FOUND") {
    return {
      available: false,
      reason: "NOT_FOUND",
      message: `remote(${display}): ${base.message}`,
      suggestedFix: [
        `ssh ${quotedSshTarget} cargo install coding-agent-search`,
        `ssh ${quotedSshTarget} cass index --full`,
      ],
    };
  }

  return {
    available: false,
    reason: "OTHER",
    message: `remote(${display}): ${base.message}`,
    suggestedFix: [`ssh ${quotedSshTarget} cass health`],
  };
}

export async function safeCassSearchWithDegraded(
  query: string,
  options: CassSearchOptions = {},
  cassPath = "cass",
  config?: Config,
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<SafeCassSearchResult> {
  if (!query || !query.trim()) {
    return { hits: [] };
  }

  const force = options.force || process.env.CM_FORCE_CASS_SEARCH === "1";
  const availability = await handleCassUnavailable({ cassPath }, runner);

  const activeConfig = config || (await loadConfig());
  const sanitizeConfig = getSanitizeConfig(activeConfig);

  // Pre-compile patterns for performance (avoid recompilation per hit)
  const compiledConfig = {
    ...sanitizeConfig,
    extraPatterns: compileExtraPatterns(sanitizeConfig.extraPatterns),
  };

  // Start remote searches before the local search, including in degraded mode.
  const remoteSearchPromises: Array<
    Promise<{ host: string; label: string; hits: CassHit[]; error?: unknown }>
  > = [];
  const remoteEnabled =
    activeConfig.remoteCass?.enabled && activeConfig.remoteCass.hosts?.length > 0;
  const remoteSearchOptions: CassSearchOptions = {
    ...options,
    limit: Math.min(options.limit || 10, 5), // Cap remote results
    timeout: Math.min(options.timeout || 15, 15),
  };

  // Do not rewrite structured FTS queries or remove an applicability filter:
  // both can broaden the search. Keep the original local lookup and withhold
  // a protected request in full from every configured SSH archive.
  const agents = typeof options.agent === "string" ? [options.agent] : options.agent ?? [];
  const searchValues = [query, options.workspace, ...agents, ...(options.fields ?? []),
    ...(options.originalSearchValues ?? [])];
  const privateRequest = compiledConfig.enabled && (
    compiledConfig.extraPatterns.length !== sanitizeConfig.extraPatterns.length ||
    searchValues.some(value => value !== undefined && sanitize(value, compiledConfig) !== value)
  );
  if (remoteEnabled && !privateRequest) {
    for (const hostConfig of activeConfig.remoteCass.hosts) {
      const label = coerceRemoteHostLabel(hostConfig);
      remoteSearchPromises.push(
        sshCassSearch(hostConfig, query, remoteSearchOptions, runner)
          .then((hits) => ({ host: hostConfig.host, label, hits, error: undefined }))
          .catch((err) => ({ host: hostConfig.host, label, hits: [], error: err })),
      );
    }
  }

  let localHits: CassHit[] = [];
  let degraded: CassDegradedInfo | undefined;
  const expandedCassPath = expandPath(cassPath);
  const resolvedCassPath = availability.resolvedCassPath || expandedCassPath;
  if (!force && availability.fallbackMode !== "none") {
    degraded = {
      available: false,
      reason: "NOT_FOUND",
      message: availability.message,
      suggestedFix: ["cargo install coding-agent-search", "cass index"],
    };
  } else {
    const localOptions = options.localWorkspace ? { ...options, workspace: options.localWorkspace } : options;
    try {
      localHits = await cassSearch(query, localOptions, resolvedCassPath, runner);
    } catch (err) {
      degraded = classifyCassSearchError(err, query);
      if (privateRequest && degraded.reason === "OTHER") {
        degraded.message = "Local history search failed for a protected request.";
      }
      if (degraded.reason === "TIMEOUT") {
        degraded.suggestedFix = [
          `cass search "<query>" --robot --limit ${Math.max(1, Math.min(5, options.limit || 5))} --days ${Math.max(1, Math.min(30, options.days || 7))}`,
          "cass health",
        ];
      }
      // Forced searches may recover usable stdout even after a non-zero exit.
      if (force) {
        try {
          const alt = runner.spawnSync(resolvedCassPath, buildCassSearchArgs(query, localOptions), {
            encoding: "utf-8",
            maxBuffer: 50 * 1024 * 1024,
            timeout: (options.timeout || 30) * 1000,
          });
          if (alt.error) throw alt.error;
          const output = alt.stdout?.toString("utf-8");
          if (output?.trim()) localHits = parseCassSearchHits(output);
        } catch (fallbackErr) {
          log(privateRequest ? "Local history fallback failed for a protected request."
            : `cass search force fallback failed: ${String(fallbackErr)}`, true);
        }
      }
    }
  }

  const remoteResults = await Promise.all(remoteSearchPromises);
  const remoteDegraded = remoteResults.filter((r) => r.error).map((r) => ({
    host: r.host,
    ...classifyRemoteCassSearchFailure(r.error, r.host, r.label, query, remoteSearchOptions),
  }));
  if (remoteEnabled && privateRequest) {
    for (const { host } of activeConfig.remoteCass.hosts) {
      remoteDegraded.push({ host, available: false, reason: "OTHER",
        message: "Remote search withheld by sanitization policy. The original search was limited to local history." });
    }
  }
  // Keep the whole merged page for callers that paginate each host. Context
  // and MCP apply the display limit after ranking. Stable sort preserves
  // local-first ties and each host's native order on equal scores.
  const hits: CassHit[] = [];
  const sessionWorkspaces = new Map<string, string | undefined>();
  const sourceAddresses = options.onHitPolicy ? new Map<string, string>() : undefined;
  const sourcePatterns = new Map<string, RegExp[] | null>();
  let withheld = 0;
  for (const hit of [...localHits, ...remoteResults.flatMap((r) => r.hits)]) {
    const origin = hit.origin ?? { kind: "local" as const };
    let policy = compiledConfig;
    const addresses = options.onHitPolicy ? new Map<string, string>() : undefined;
    if (origin.kind === "local" && compiledConfig.enabled) {
      // Recorded provenance may differ from an older index. Both sources can
      // add redactions. Remote pathnames never authorize local file reads.
      if (!sessionWorkspaces.has(hit.source_path)) {
        sessionWorkspaces.set(hit.source_path, path.isAbsolute(expandPath(hit.source_path))
          ? readSessionWorkspace(hit.source_path) : undefined);
      }
      const workspaces = new Set([extractSessionWorkspace([hit]), sessionWorkspaces.get(hit.source_path)]);
      let policyMissing = false;
      for (const workspace of workspaces) {
        if (!workspace) continue;
        if (!sourcePatterns.has(workspace)) {
          try {
            const source = await loadSourceRedactions(workspace, sourceAddresses);
            const patterns = compileExtraPatterns(source);
            sourcePatterns.set(workspace, patterns.length === source.length ? patterns : null);
          } catch {
            sourcePatterns.set(workspace, null);
          }
        }
        const extra = sourcePatterns.get(workspace);
        const supplied = path.resolve(expandPath(workspace));
        const resolved = sourceAddresses?.get(supplied);
        if (resolved) addresses?.set(supplied, resolved);
        if (!extra) {
          policyMissing = true;
          break;
        }
        if (extra.length) policy = { ...policy, extraPatterns: [...policy.extraPatterns, ...extra] };
      }
      if (policyMissing) {
        withheld++;
        continue;
      }
    }
    const sanitizedHit = {
      ...hit, origin,
      ...(hit.title !== undefined ? { title: sanitize(hit.title, policy) } : {}),
      snippet: sanitize(hit.snippet, policy),
    };
    hits.push(sanitizedHit);
    if (addresses) options.onHitPolicy?.(sanitizedHit, addresses, value => sanitize(value, policy));
  }
  if (withheld) {
    const message = `Withheld ${withheld} local history hit(s) whose source redaction policy could not be read or applied.`;
    degraded = degraded ? { ...degraded, message: `${degraded.message} ${message}` }
      : { available: true, reason: "OTHER", message };
  }
  hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) ||
    Number(a.origin?.kind === "remote") - Number(b.origin?.kind === "remote"));
  return {
    hits,
    degraded,
    resolvedCassPath: resolvedCassPath !== expandedCassPath ? resolvedCassPath : undefined,
    remoteDegraded: remoteDegraded.length > 0 ? remoteDegraded : undefined,
  };
}

export async function safeCassSearch(
  query: string,
  options: CassSearchOptions = {},
  cassPath = "cass",
  config?: Config,
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<CassHit[]> {
  const { hits } = await safeCassSearchWithDegraded(query, options, cassPath, config, runner);
  return hits;
}

// --- Export ---

function transcriptExecOptions(seconds = DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS) {
  return { timeout: seconds * 1000, killSignal: "SIGKILL" as const };
}

export async function cassExport(
  sessionPath: string,
  format: "markdown" | "json" | "text" = "markdown",
  cassPath = "cass",
  config?: Config,
  runner: CassRunner = DEFAULT_CASS_RUNNER,
  mode: "display" | "learning" = "display",
): Promise<string | null> {
  const resolvedCassPath = expandPath(cassPath);
  // Parse before the fallback boundary: malformed references must never be
  // reinterpreted as local paths, even when a similarly named file exists.
  const remote = parseRemoteSessionReference(sessionPath);

  try {
    const activeConfig = config ?? await loadConfig();
    const args = remote
      ? remoteSessionArgs(remote, ["export", "--format", format], activeConfig)
      : ["export", "--format", format, "--", sessionPath];
    const { stdout } = await runner.execFile(remote ? "ssh" : resolvedCassPath, args, {
      ...transcriptExecOptions(activeConfig.cassExportTimeoutSeconds),
      maxBuffer: 50 * 1024 * 1024,
    });

    // Detect if cass export returned mostly useless "=== UNKNOWN ===" content
    // This happens when cass doesn't understand the session format (e.g., Codex CLI)
    const unknownCount = (stdout.match(/=== UNKNOWN ===/g) || []).length;
    const totalLines = stdout.split("\n").filter((l) => l.trim()).length;
    const unknownRatio = totalLines > 0 ? unknownCount / totalLines : 0;

    // If more than 50% of lines are UNKNOWN, try direct parsing
    if (unknownRatio > 0.5 && unknownCount > 3) {
      if (remote) return null;
      log(
        `cass export returned ${unknownCount} UNKNOWN entries (${Math.round(unknownRatio * 100)}%). Trying direct parse...`,
        true,
      );
      const fallback = await handleSessionExportFailure(
        sessionPath,
        new Error("cass export returned mostly UNKNOWN content"),
        config,
        mode,
      );
      if (fallback !== null && fallback.trim().length > 0) {
        return fallback;
      }
    }

    const sanitizeConfig = getSanitizeConfig(activeConfig);
    const compiledConfig = {
      ...sanitizeConfig,
      extraPatterns: compileExtraPatterns(sanitizeConfig.extraPatterns),
    };
    return sanitize(stdout, compiledConfig, mode);
  } catch (err: any) {
    if (remote) {
      error(`Remote export failed: ${err.message}`);
      return null;
    }
    const fallback = await handleSessionExportFailure(sessionPath, err, config, mode);
    if (fallback !== null) return fallback;

    if (err.code === CASS_EXIT_CODES.NOT_FOUND) return null;
    error(`Export failed: ${err.message}`);
    return null;
  }
}

/**
 * Fallback parser when cass export fails. Attempts direct parsing of session
 * files (.jsonl, .json, .md) to salvage readable content.
 */
export async function handleSessionExportFailure(
  sessionPath: string,
  exportError: Error,
  config?: Config,
  mode: "display" | "learning" = "display",
): Promise<string | null> {
  if (parseRemoteSessionReference(sessionPath)) return null;
  log(
    `cass export failed for ${sessionPath}: ${exportError.message}. Attempting fallback parse...`,
    true,
  );

  try {
    const resolvedPath = expandPath(sessionPath);
    const fileContent = await readBoundedFile(resolvedPath, 10 * 1024 * 1024);
    const ext = path.extname(sessionPath).toLowerCase();
    const activeConfig = config || (await loadConfig());
    const sanitizeConfig = getSanitizeConfig(activeConfig);
    const compiledConfig = {
      ...sanitizeConfig,
      extraPatterns: compileExtraPatterns(sanitizeConfig.extraPatterns),
    };

    if (ext === ".jsonl") {
      const parsed = fileContent
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return line;
          }
        });
      const joined = joinMessages(parsed, { includeToolEvidence: true });
      return joined ? sanitize(joined, compiledConfig, mode) : null;
    }

    if (ext === ".json") {
      try {
        const parsed = JSON.parse(fileContent);
        const messages = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.messages)
            ? parsed.messages
            : null;
        const joined = messages ? joinMessages(messages, { includeToolEvidence: true }) : null;
        return joined ? sanitize(joined, compiledConfig, mode) : null;
      } catch (parseErr: any) {
        log(`Fallback JSON parse failed for ${sessionPath}: ${parseErr.message}`, true);
        return null;
      }
    }

    if (ext === ".md") {
      return sanitize(fileContent, compiledConfig, mode);
    }
  } catch (readErr: any) {
    log(`Fallback read failed for ${sessionPath}: ${readErr.message}`, true);
  }

  return null;
}

/** Largest complete structured session accepted from an exporter or local file. */
const SESSION_RECORDS_MAX_BYTES = 50 * 1024 * 1024;

function isSessionRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exportMatchesSession(envelope: Record<string, unknown> | undefined, matches: (claim: string) => boolean): boolean {
  if (!Array.isArray(envelope?.messages)) return true;
  return ["source_path", "session_path", "sessionPath", "path"].every(key => {
    const claim = envelope[key];
    return claim === undefined || (typeof claim === "string" && !!claim.trim() && matches(claim));
  });
}

function sameLocalTranscript(claim: string, requested: string): boolean {
  const source = path.resolve(expandPath(claim));
  const target = path.resolve(expandPath(requested));
  if (source === target) return true;
  // Only an existing file alias can override a disagreement in the paths.
  try { return fsSync.realpathSync(source) === fsSync.realpathSync(target); }
  catch { return false; }
}

function parseCompleteRecordExport(stdout: string): {
  records: unknown[];
  envelope?: Record<string, unknown>;
} | null {
  if (Buffer.byteLength(stdout, "utf8") > SESSION_RECORDS_MAX_BYTES) return null;
  // Unlike search hits, a snapshot establishes durable record offsets. Never
  // salvage individual JSON values from diagnostic noise or a broken container.
  const parsed: unknown = JSON.parse(stdout);
  const envelope = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined;
  const exportMetadata = envelope?._meta;
  if (envelope?.truncated === true ||
      (exportMetadata && typeof exportMetadata === "object" &&
       (exportMetadata as Record<string, unknown>).truncated === true)) return null;
  const records = Array.isArray(parsed) ? parsed
    : Array.isArray(envelope?.messages) ? envelope.messages
    : envelope && (typeof envelope.role === "string" || typeof envelope.type === "string") ? [envelope]
    : null;
  if (!records || !records.every(isSessionRecord)) return null;
  return { records, ...(envelope ? { envelope } : {}) };
}

/**
 * Export a session's structured records (`cass export --format json`), which
 * keep tool-call inputs that the text/markdown exports drop (#83).
 *
 * The records are returned UNSANITIZED: redaction can corrupt JSON, so the
 * caller must sanitize whatever strings it extracts before surfacing them.
 * If cass cannot export the session, a `.jsonl` / `.json` file is read
 * directly. Returns null when no records can be obtained.
 */
export async function cassExportRecords(
  sessionPath: string,
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
  timeoutSeconds = DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS,
  config?: Config,
): Promise<unknown[] | null> {
  const { records } = await cassExportRecordSnapshot(sessionPath, cassPath, runner, timeoutSeconds, config);
  return records;
}

export interface CassRecordSnapshot {
  records: unknown[] | null;
  malformedLines: number;
  /** Remote metadata is literal source-host provenance, never a local filesystem address. */
  metadata?: SessionMetadata;
  /** Alternate export-envelope markers retained for whole-transcript privacy checks. */
  additionalEnvelopeWorkspaces?: string[];
}

function localRecordSnapshot(snapshot: NonNullable<ReturnType<typeof parseCompleteRecordExport>>): CassRecordSnapshot {
  const [workspace, ...alternates] = new Set(recordWorkspaces([snapshot.envelope]));
  const agent = extractSessionAgent(snapshot.envelope ? [snapshot.envelope] : []);
  return { records: snapshot.records, malformedLines: 0,
    ...(workspace || agent ? { metadata: { ...(workspace ? { workspace } : {}), ...(agent ? { agent } : {}) } } : {}),
    ...(alternates.length ? { additionalEnvelopeWorkspaces: alternates } : {}) };
}

/** Parse one already-read local transcript without reopening its source. */
export function parseLocalSessionSnapshot(fileContent: string, sessionPath: string): CassRecordSnapshot {
  try {
    const ext = path.extname(sessionPath).toLowerCase();
    if (ext === ".jsonl") {
      const records: unknown[] = [];
      let malformedLines = 0;
      for (const line of fileContent.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const record: unknown = JSON.parse(trimmed);
          if (isSessionRecord(record)) records.push(record);
          else malformedLines++;
        } catch {
          malformedLines++;
        }
      }
      return { records: malformedLines > 0 && records.length === 0 ? null : records, malformedLines };
    }
    if (ext === ".json") {
      const snapshot = parseCompleteRecordExport(fileContent);
      if (snapshot) return localRecordSnapshot(snapshot);
    }
  } catch {
    // An incomplete structured source never becomes a partial snapshot.
  }
  return { records: null, malformedLines: 0 };
}

/** Record offsets are trustworthy only when every nonblank JSONL line parsed. */
export async function cassExportRecordSnapshot(
  sessionPath: string,
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
  timeoutSeconds = DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS,
  config?: Config,
  options: { localSnapshot?: CassRecordSnapshot } = {},
): Promise<CassRecordSnapshot> {
  // Parse outside the fallback boundary. A malformed reference must never
  // become a local pathname, including when such a file happens to exist.
  const remote = parseRemoteSessionReference(sessionPath.trim());
  if (remote) {
    // Structured remote reads require explicit caller policy. The configured
    // SSH target establishes the source machine; labels and export metadata
    // cannot authorize another host or a local file fallback.
    if (!config) return { records: null, malformedLines: 0 };
    try {
      const { stdout } = await runner.execFile(
        "ssh", remoteSessionArgs(remote, ["export", "--format", "json"], config),
        { ...transcriptExecOptions(timeoutSeconds), maxBuffer: SESSION_RECORDS_MAX_BYTES },
      );
      const snapshot = parseCompleteRecordExport(stdout);
      if (!snapshot) return { records: null, malformedLines: 0 };
      const { records, envelope } = snapshot;
      // An envelope can provide metadata omitted from its message list, but
      // it cannot silently substitute a different transcript or workspace.
      if (!exportMatchesSession(envelope, claim => claim === remote.sessionPath)) return { records: null, malformedLines: 0 };
      if (envelope && Array.isArray(envelope.messages)) {
        const envelopeWorkspace = extractSessionWorkspace([envelope]);
        const recordWorkspace = extractSessionWorkspace(records);
        if (envelopeWorkspace && recordWorkspace && envelopeWorkspace !== recordWorkspace) {
          return { records: null, malformedLines: 0 };
        }
        const envelopeAgent = extractSessionAgent([envelope]);
        const recordAgent = extractSessionAgent(records);
        if (envelopeAgent && recordAgent && envelopeAgent !== recordAgent) {
          return { records: null, malformedLines: 0 };
        }
      }
      const metadataRecords = envelope ? [envelope, ...records.slice(0, 500)] : records;
      const workspace = extractSessionWorkspace(metadataRecords);
      const agent = extractSessionAgent(metadataRecords);
      const additionalEnvelopeWorkspaces = [...new Set(recordWorkspaces([envelope]))]
        .filter(marker => marker !== workspace);
      return { records, malformedLines: 0, metadata: {
        ...(workspace ? { workspace } : {}), ...(agent ? { agent } : {}),
      }, ...(additionalEnvelopeWorkspaces.length ? { additionalEnvelopeWorkspaces } : {}) };
    } catch {
      return { records: null, malformedLines: 0 };
    }
  }
  try {
    const { stdout } = await runner.execFile(
      expandPath(cassPath),
      ["export", "--format", "json", "--", sessionPath],
      { ...transcriptExecOptions(timeoutSeconds), maxBuffer: SESSION_RECORDS_MAX_BYTES },
    );
    const snapshot = parseCompleteRecordExport(stdout);
    if (snapshot && exportMatchesSession(snapshot.envelope, claim => sameLocalTranscript(claim, sessionPath))) {
      return localRecordSnapshot(snapshot);
    }
  } catch {
    // Fall through to reading the file directly.
  }

  // A caller that already inspected a complete local source must render that
  // same image if the exporter fails, even if the file changes in the meantime.
  if (options.localSnapshot !== undefined) return options.localSnapshot;

  try {
    const resolvedPath = expandPath(sessionPath);
    const fileContent = await readBoundedFile(resolvedPath, SESSION_RECORDS_MAX_BYTES);
    return parseLocalSessionSnapshot(fileContent, resolvedPath);
  } catch {
    // Unreadable or unparseable: no records.
  }
  return { records: null, malformedLines: 0 };
}

// --- Expand ---

export const CASS_MESSAGE_CONTEXT_MAX = 100;
export const CASS_MESSAGE_WINDOW_MAX_BYTES = 40 * 1024 * 1024;

export interface CassMessageRequest {
  sessionPath: string;
  messageIndex: number;
  contextMessages?: number;
  sourceId?: string;
  conversationId?: number;
}

export interface CassExpandedMessage {
  messageIndex: number;
  messageId: number;
  role: string;
  content: string;
  isTarget: boolean;
}

export type CassMessageReadFailure = "INVALID_INPUT" | "CASS_UNAVAILABLE" | "UPGRADE_REQUIRED"
  | "READ_FAILED" | "NOT_FOUND" | "AMBIGUOUS_SESSION" | "TIMEOUT" | "OUTPUT_LIMIT" | "INVALID_RESPONSE"
  | "REMOTE_NOT_CONFIGURED";

/** A classified failure without cass stderr or transcript fragments in its message. */
export class CassMessageReadError extends Error {
  constructor(readonly reason: CassMessageReadFailure) {
    super(reason);
    this.name = "CassMessageReadError";
  }
}

/**
 * Read exact indexed messages, never physical file lines. Returned content is
 * decoded but UNSANITIZED: callers must redact complete messages before display.
 * Older cass versions and ambiguous identities fail; there is no file fallback.
 */
export async function cassExpandMessages(
  request: CassMessageRequest,
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
  timeoutSeconds = DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS,
  config?: Config,
): Promise<{ sourceId: string; conversationId: number; messages: CassExpandedMessage[] }> {
  const sourceId = request.sourceId ?? "local";
  const context = request.contextMessages ?? 5;
  const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  if (typeof request.sessionPath !== "string" || !request.sessionPath.trim() || request.sessionPath.includes("\0") ||
    !positive(request.messageIndex) || !Number.isSafeInteger(context) || context < 0 || context > CASS_MESSAGE_CONTEXT_MAX ||
    typeof sourceId !== "string" || !sourceId.trim() || sourceId !== sourceId.trim() || sourceId.includes("\0") ||
    (request.conversationId !== undefined && !positive(request.conversationId)) ||
    !positive(timeoutSeconds) || timeoutSeconds > DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS) {
    throw new CassMessageReadError("INVALID_INPUT");
  }
  let remote: ReturnType<typeof parseRemoteSessionReference>;
  try {
    remote = parseRemoteSessionReference(request.sessionPath.trim());
  } catch {
    throw new CassMessageReadError("INVALID_INPUT");
  }
  const command = ["expand", "--message-index", String(request.messageIndex), "-C", String(context), "--source", sourceId];
  if (request.conversationId !== undefined) command.push("--conversation-id", String(request.conversationId));
  command.push("--robot");
  let args: string[];
  if (remote) {
    try {
      args = remoteSessionArgs(remote, command, config ?? await loadConfig());
    } catch {
      throw new CassMessageReadError("REMOTE_NOT_CONFIGURED");
    }
  } else {
    args = [...command, "--", request.sessionPath];
  }
  let stdout: string;
  try {
    ({ stdout } = await runner.execFile(remote ? "ssh" : expandPath(cassPath), args, {
      ...transcriptExecOptions(timeoutSeconds), maxBuffer: CASS_MESSAGE_WINDOW_MAX_BYTES,
    }));
  } catch (err: any) {
    const diagnostic = `${err?.message ?? ""} ${err?.stderr ?? ""}`.toLowerCase();
    const reason: CassMessageReadFailure = err?.code === "ENOENT" ? "CASS_UNAVAILABLE"
      : err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "OUTPUT_LIMIT"
      : err?.code === "ETIMEDOUT" || err?.killed || err?.signal === "SIGKILL" ? "TIMEOUT"
      : /unexpected argument|unknown option|unrecognized option|unrecognised option/.test(diagnostic) ? "UPGRADE_REQUIRED"
      : /ambiguous.source|multiple archived conversations/.test(diagnostic) ? "AMBIGUOUS_SESSION"
      : err?.code === CASS_EXIT_CODES.NOT_FOUND || /line.not.found|no archived message|no archived conversation/.test(diagnostic) ? "NOT_FOUND"
      : "READ_FAILED";
    throw new CassMessageReadError(reason);
  }
  if (Buffer.byteLength(stdout, "utf8") > CASS_MESSAGE_WINDOW_MAX_BYTES) throw new CassMessageReadError("OUTPUT_LIMIT");

  let rows: unknown;
  try {
    rows = JSON.parse(stdout);
  } catch {
    throw new CassMessageReadError("INVALID_RESPONSE");
  }
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 2 * context + 1) {
    throw new CassMessageReadError("INVALID_RESPONSE");
  }
  const messages: CassExpandedMessage[] = [];
  const messageIds = new Set<number>();
  let conversationId = request.conversationId;
  let targetPosition = -1;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
      row.coordinate_space !== "message_index" || row.content_source !== "archive" ||
      row.source_id !== sourceId || !positive(row.conversation_id) ||
      !positive(row.message_index) || !positive(row.message_id) || row.line !== row.message_index ||
      typeof row.role !== "string" || typeof row.content !== "string" ||
      row.is_target !== (row.message_index === request.messageIndex) ||
      (row.highlighted !== undefined && row.highlighted !== row.is_target)) {
      throw new CassMessageReadError("INVALID_RESPONSE");
    }
    conversationId ??= row.conversation_id;
    if (row.conversation_id !== conversationId || messageIds.has(row.message_id) ||
      (messages.length > 0 && row.message_index <= messages[messages.length - 1].messageIndex)) {
      throw new CassMessageReadError("INVALID_RESPONSE");
    }
    messageIds.add(row.message_id);
    if (row.is_target) targetPosition = messages.length;
    messages.push({ messageIndex: row.message_index, messageId: row.message_id, role: row.role, content: row.content, isTarget: row.is_target });
  }
  if (targetPosition < 0 || targetPosition > context || messages.length - targetPosition - 1 > context || !positive(conversationId)) {
    throw new CassMessageReadError("INVALID_RESPONSE");
  }
  return { sourceId, conversationId, messages };
}

export async function cassExpand(
  sessionPath: string,
  lineNumber: number,
  contextLines = 3,
  cassPath = "cass",
  config?: Config,
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<string | null> {
  const remote = parseRemoteSessionReference(sessionPath);
  const args = [
    "expand",
    "-n",
    lineNumber.toString(),
    "-C",
    contextLines.toString(),
    "--robot",
    "--",
    sessionPath,
  ];
  const resolvedCassPath = expandPath(cassPath);

  try {
    const activeConfig = config ?? await loadConfig();
    const remoteArgs = remote
      ? remoteSessionArgs(remote, ["expand", "-n", String(lineNumber), "-C", String(contextLines), "--robot"], activeConfig)
      : args;
    const { stdout } = await runner.execFile(remote ? "ssh" : resolvedCassPath, remoteArgs, {
      ...transcriptExecOptions(activeConfig.cassExportTimeoutSeconds), maxBuffer: 50 * 1024 * 1024,
    });

    // Sanitize expanded output
    const sanitizeConfig = getSanitizeConfig(activeConfig);
    const compiledConfig = {
      ...sanitizeConfig,
      extraPatterns: compileExtraPatterns(sanitizeConfig.extraPatterns),
    };
    return sanitize(stdout, compiledConfig);
  } catch (err: any) {
    return null;
  }
}

// --- Stats & Timeline ---

export async function cassStats(
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<any | null> {
  const resolvedCassPath = expandPath(cassPath);
  try {
    const { stdout } = await runner.execFile(resolvedCassPath, ["stats", "--json"], {
      timeout: 30 * 1000,
    });
    const parsed = parseCassJsonOutput(stdout);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Normalize a cass timeline timestamp to an ISO-8601 string. cass emits epoch
 * milliseconds (numbers); older shapes used strings. Missing or unparseable
 * values become "" so callers can treat them as unknown.
 */
export function timelineTimeToIso(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return "";
    // Values below 1e11 cannot be epoch ms of any real session (that is 1973);
    // treat them as epoch seconds.
    const d = new Date(value < 1e11 ? value * 1000 : value);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString();
  }
  if (typeof value === "string") return value.trim();
  return "";
}

/** Default `cass timeline` budget when no config is supplied (#78). */
export const DEFAULT_CASS_TIMELINE_TIMEOUT_SECONDS = 120;

function normalizeTimelineSession(row: unknown): CassTimelineGroup["sessions"][number] {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid session in cass timeline");
  const s = row as Record<string, unknown>;
  const sessionPath = typeof s.path === "string" && s.path.trim() ? s.path : s.source_path;
  if (typeof sessionPath !== "string" || !sessionPath.trim()) throw new Error("Missing session path in cass timeline");
  const workspace = extractSessionWorkspace([s]) || (typeof s.workspace === "string" && s.workspace.trim());
  const count = s.messageCount ?? s.message_count;
  return {
    path: sessionPath,
    agent: typeof s.agent === "string" && s.agent ? s.agent : "unknown",
    ...(workspace ? { workspace } : {}),
    messageCount: typeof count === "number" ? count : 0,
    startTime: timelineTimeToIso(s.startTime || s.start_time || s.started_at || s.created_at),
    endTime: timelineTimeToIso(s.endTime || s.end_time || s.ended_at),
  };
}

export async function cassTimeline(
  days: number,
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
  options: { timeoutSeconds?: number } = {},
): Promise<CassTimelineResult> {
  const resolvedCassPath = expandPath(cassPath);
  const timeoutSeconds =
    options.timeoutSeconds && options.timeoutSeconds > 0
      ? options.timeoutSeconds
      : DEFAULT_CASS_TIMELINE_TIMEOUT_SECONDS;
  try {
    // cass timeline uses --since Nd format, not --days
    const { stdout } = await runner.execFile(
      resolvedCassPath,
      ["timeline", "--since", `${days}d`, "--json"],
      {
        maxBuffer: 50 * 1024 * 1024,
        timeout: timeoutSeconds * 1000,
      },
    );
    const parsed = parseCassJsonOutput(stdout);

    // Older archives signal an empty timeline with null, [] or {}.
    if (parsed === null || (typeof parsed === "object" && Object.keys(parsed).length === 0)) return { groups: [] };
    if (!parsed || typeof parsed !== "object" || !("groups" in parsed) ||
        !parsed.groups || typeof parsed.groups !== "object") throw new Error("Invalid cass timeline response");
    if (Array.isArray(parsed.groups)) {
      // Some archives use array groups with the same snake_case rows as
      // date-keyed timelines. Keep additional row metadata and group order.
      const groups = parsed.groups.map(group => {
        if (!Array.isArray(group?.sessions)) throw new Error("Invalid session group in cass timeline");
        return { ...group, sessions: group.sessions.map((s: Record<string, unknown>) => ({
          ...s, ...normalizeTimelineSession(s),
        })) };
      });
      return { ...parsed, groups };
    }
    // cass constructs date-keyed groups from a HashMap (#85).
    const groups = Object.entries(parsed.groups).map(([date, sessions]) => {
      if (!Array.isArray(sessions)) throw new Error("Invalid session group in cass timeline");
      return { date, sessions: sessions.map(normalizeTimelineSession) };
    });
    groups.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return { groups };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`[cass] Timeline query failed; session counts may be incomplete. ${message}`);
    // An archive that has never been indexed has nothing to discover; that is
    // an empty result, not a discovery failure (#78). Everything else
    // (timeouts, crashes, unparseable output) is reported so callers can tell
    // "could not look" from "nothing there".
    const code = (err as { code?: unknown } | null)?.code;
    if (code === CASS_EXIT_CODES.INDEX_MISSING || code === CASS_EXIT_CODES.NOT_FOUND) {
      return { groups: [] };
    }
    // execFile kills the child when the budget runs out and flags the error
    // with `killed` (it also kills on maxBuffer overflow, which has its own
    // code); report a timeout separately so callers can say "too slow"
    // rather than "broken" (#94).
    const timedOut =
      (err as { killed?: unknown } | null)?.killed === true &&
      code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
    return timedOut ? { groups: [], error: message, timedOut } : { groups: [], error: message };
  }
}

/** A session cass discovered, with the agent cass attributed it to. */
export interface DiscoveredSession {
  path: string;
  /** cass's agent slug for the session (e.g. `claude_code`, `omp`); may be "unknown". */
  agent: string;
  /** cass timeline `message_count`, when discovery came from the timeline (#85). */
  messageCount?: number;
  /** cass timeline `ended_at` as ISO-8601, when known (#85). */
  endedAt?: string;
  /** Session working directory, when cass reported one (search hits do, #81). */
  workspace?: string;
  /** Verified complete export size when remote timeline growth metadata is absent. */
  recordCount?: number;
}

/**
 * How a caller wants a discovered session treated (#85). "new" and "grown"
 * sessions fill the batch first (oldest first), then "retry" sessions whose
 * earlier attempt failed; "skip" drops the session.
 */
export type DiscoveryEligibility = "new" | "grown" | "retry" | "skip";

/** Bytes read from a transcript's head when looking for source metadata. */
const SESSION_METADATA_BYTES = 64 * 1024;

/**
 * Close a truncated root object/array immediately after its last complete
 * member. Only JSON.parse interprets keys and values. Commas in strings or
 * nested messages never establish a top-level field boundary.
 */
function completeJsonPrefix(partial: string): string | undefined {
  const head = partial.trimStart();
  const close = head[0] === "{" ? "}" : head[0] === "[" ? "]" : undefined;
  if (!close) return undefined;
  let depth = 0;
  let quoted = false;
  let lastComma = -1;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (quoted) {
      if (ch === "\\") i++; // The next character belongs to this escape.
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      if (--depth === 0) return head.slice(0, i + 1);
    } else if (ch === "," && depth === 1) {
      lastComma = i;
    }
  }
  return lastComma >= 0 ? head.slice(0, lastComma) + close : undefined;
}

export interface SessionMetadata {
  agent?: string;
  workspace?: string;
}

/** Read bounded provenance from the original file when an export omits metadata. */
export function readSessionMetadata(sessionPath: string): SessionMetadata {
  try {
    if (parseRemoteSessionReference(sessionPath)) return {};
    const fd = fsSync.openSync(expandPath(sessionPath), fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK);
    let head: string;
    let truncated: boolean;
    try {
      const stat = fsSync.fstatSync(fd);
      if (!stat.isFile()) return {};
      const buf = Buffer.alloc(SESSION_METADATA_BYTES);
      const n = fsSync.readSync(fd, buf, 0, buf.length, 0);
      head = buf.subarray(0, n).toString("utf-8");
      truncated = n < stat.size;
    } finally {
      fsSync.closeSync(fd);
    }
    let records: unknown[];
    if (path.extname(sessionPath).toLowerCase() === ".json") {
      // A JSON file may keep the cwd on its envelope, ahead of a large
      // messages array. Metadata beyond the bounded prefix remains unknown.
      const json = truncated ? completeJsonPrefix(head) : head;
      if (!json) return {};
      const parsed: unknown = JSON.parse(json);
      const messages = (parsed as { messages?: unknown } | null)?.messages;
      records = Array.isArray(parsed) ? parsed : [parsed, ...(Array.isArray(messages) ? messages : [])];
    } else {
      records = head
        .split("\n")
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    }
    const workspace = extractSessionWorkspace(records);
    const agent = extractSessionAgent(records);
    return { ...(workspace ? { workspace } : {}), ...(agent ? { agent } : {}) };
  } catch {
    return {};
  }
}

/** A workspace query uses the same bounded source metadata as diary generation. */
export function readSessionWorkspace(sessionPath: string): string | undefined {
  return readSessionMetadata(sessionPath).workspace;
}

/** Select audit sessions using recorded provenance, with an unambiguous index fallback. */
export function resolveAuditWorkspace(sessionPath: string, indexedWorkspaces: Iterable<string>, filter?: string) {
  const indexed = new Set<string>();
  // A directory on another host cannot select the same-named local playbook.
  if (parseRemoteSessionReference(sessionPath)) return filter ? null : { workspace: undefined, indexed, recorded: undefined };
  for (const value of indexedWorkspaces) {
    const absolute = extractSessionWorkspace([{ workspace: value }]);
    if (absolute) indexed.add(normalizeWorkspacePath(absolute));
  }
  const recorded = readSessionWorkspace(sessionPath);
  if (!recorded && indexed.size > 1) {
    if (filter && ![...indexed].some(value => workspaceMatches(filter, value))) return null;
    throw new Error("Ambiguous indexed audit workspace");
  }
  const workspace = recorded ? normalizeWorkspacePath(recorded) : indexed.values().next().value;
  if (filter && (!workspace || !workspaceMatches(filter, workspace))) return null;
  return { workspace, indexed, recorded };
}

/** Every record that can contribute learning evidence can also identify its source. */
export function sessionExportWorkspaces(snapshot: CassRecordSnapshot): string[] {
  const markers = new Set(snapshot.additionalEnvelopeWorkspaces);
  if (snapshot.metadata?.workspace) markers.add(snapshot.metadata.workspace);
  for (const marker of recordWorkspaces(snapshot.records ?? [])) markers.add(marker);
  return [...markers];
}

/** Audit local directories use canonical filesystem identities, not literal source-host paths. */
export function auditExportWorkspaces(snapshot: CassRecordSnapshot): string[] {
  return [...new Set(sessionExportWorkspaces(snapshot).map(normalizeWorkspacePath))];
}

/** A single project playbook may grade a transcript only if its markers agree. */
export function resolveAuditExportWorkspace(snapshot: CassRecordSnapshot, recorded?: string, filter?: string) {
  const directories = auditExportWorkspaces(snapshot);
  if (filter && directories.some(dir => !workspaceMatches(filter, dir))) return null;
  for (const dir of directories) {
    if (recorded && !workspaceMatches(recorded, dir) && !workspaceMatches(dir, recorded)) {
      throw new Error("Conflicting recorded audit workspaces");
    }
    if (!recorded || workspaceMatches(recorded, dir)) recorded = dir;
  }
  return { recorded, directories };
}

/** Recognize structural metadata only; transcript prose cannot establish agent identity. */
export function extractSessionAgent(records: unknown[]): string | undefined {
  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    const r = record as Record<string, any>;
    for (const candidate of [r.agent, r.meta?.agent, r.type === "session_meta" ? r.payload?.agent : undefined]) {
      if (typeof candidate !== "string") continue;
      const agent = canonicalAgentName(candidate);
      if (agent && !["unknown", "user", "assistant", "system", "tool"].includes(agent)) return agent;
    }
    if (r.type === "session_meta" && r.payload && typeof r.payload === "object") return "codex";
    if ((r.type === "user" || r.type === "assistant") && typeof r.sessionId === "string"
      && typeof r.cwd === "string" && r.message?.role === r.type) return "claude";
  }
  return undefined;
}

/** A project folder slug loses path separators and punctuation. Only recorded directories establish membership. */
export function sessionInWorkspace(session: DiscoveredSession, workspace: string): boolean {
  const indexed = extractSessionWorkspace([session]);
  if (indexed && !workspaceMatches(workspace, indexed)) return false;
  const recorded = readSessionWorkspace(session.path);
  return recorded ? workspaceMatches(workspace, recorded) : indexed !== undefined;
}

export async function findUnprocessedSessions(
  processed: Set<string>,
  options: {
    days?: number;
    maxSessions?: number;
    /** One agent or a comma-separated list (`claude,codex`); matched on canonical names. */
    agent?: string;
    /** Keep only sessions that ran in this directory (or below it). */
    workspace?: string;
    excludePatterns?: string[];
    includeAll?: boolean;
    /**
     * Working directory cm runs its own LLM subprocesses in (`config.cliSubprocessCwd`).
     * Transcripts under the matching agent-CLI project folder are cm's own
     * calls and are dropped unconditionally — see the #76 note below.
     */
    cliSubprocessCwd?: string;
    /** Budget for the `cass timeline` discovery call (`config.cassTimelineTimeoutSeconds`). */
    timelineTimeoutSeconds?: number;
    /**
     * Decides per session whether it is due (#85). When given it replaces the
     * plain `processed` set check, so a processed session that has grown, or a
     * failed one whose retry is due, can be selected again.
     */
    classify?: (session: DiscoveredSession) => DiscoveryEligibility;
    /** Durable source backlogs remain discoverable after the lookback window. */
    pendingSessions?: DiscoveredSession[];
  },
  cassPath = "cass",
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<DiscoveredSession[]> {
  const daysCheck = validatePositiveInt(options.days, "days", { min: 1, allowUndefined: true });
  const days = daysCheck.ok ? (daysCheck.value ?? 7) : 7;

  const maxSessionsCheck = validatePositiveInt(options.maxSessions, "maxSessions", {
    min: 1,
    allowUndefined: true,
  });
  const maxSessions = maxSessionsCheck.ok ? (maxSessionsCheck.value ?? 20) : 20;

  // Canonicalize both sides so `--agent claude` matches cass's `claude_code`.
  const agentSet = new Set(
    (typeof options.agent === "string" ? options.agent.split(",") : [])
      .map((a) => canonicalAgentName(a))
      .filter((a) => a !== ""),
  );
  const workspaceFilter =
    typeof options.workspace === "string" && options.workspace.trim()
      ? options.workspace.trim()
      : undefined;

  // Session type exclusion filtering
  const excludePatterns = options.excludePatterns ?? [];
  const includeAll = options.includeAll ?? false;

  // Apply the same admission rules while gathering fallback hits and while
  // selecting the final batch. Raw hits may all be processed, excluded, or
  // waiting for retry; none of those may hide new work in later queries.
  // Cache by path so workspace sniffing and the caller's classifier run once.
  const eligibilityByPath = new Map<string, DiscoveryEligibility>();
  const eligibilityFor = (session: DiscoveredSession): DiscoveryEligibility => {
    const cached = eligibilityByPath.get(session.path);
    if (cached !== undefined) return cached;
    // #76: cm's own subprocess transcripts stay excluded even when the user
    // requests includeAll or supplies a custom exclusion list.
    const excluded = isCmSubprocessTranscriptPath(session.path, options.cliSubprocessCwd) ||
      (agentSet.size > 0 && !agentSet.has(canonicalAgentName(session.agent))) ||
      (!!workspaceFilter && !sessionInWorkspace(session, workspaceFilter)) ||
      (!includeAll && excludePatterns.some(pattern => session.path.toLowerCase().includes(pattern.toLowerCase())));
    const eligibility = excluded ? "skip"
      : options.classify ? options.classify({ ...session, agent: session.agent || "unknown" })
      : processed.has(session.path) ? "skip" : "new";
    eligibilityByPath.set(session.path, eligibility);
    return eligibility;
  };

  // A known unfinished transcript does not need to grow or remain in cass's
  // recent timeline. Apply the ordinary agent, workspace and exclusion policy
  // to queued work too, and use the same final batch limit.
  const pendingSessions = options.pendingSessions ?? [];
  const pendingDue = pendingSessions.filter(session => {
    const eligibility = eligibilityFor(session);
    return eligibility === "new" || eligibility === "grown";
  });
  if (pendingDue.length >= maxSessions) return pendingDue.slice(0, maxSessions);

  // Try timeline first
  const timeline = await cassTimeline(days, cassPath, runner, {
    timeoutSeconds: options.timelineTimeoutSeconds,
  });
  const groups = timeline.groups || [];

  let allSessions: DiscoveredSession[] = [...pendingSessions];

  if (Array.isArray(groups) && groups.length > 0) {
    // Use timeline groups if available. Order oldest-first by start time
    // (#85): the `maxSessions` batch must be deterministic, and draining the
    // backlog from the old end reflects sessions before they age out of the
    // lookback window. Sessions without a usable time sort last, in cass's
    // (group-sorted) order.
    const timed = groups.flatMap((g) =>
      (g.sessions || []).map((s) => {
        const t = s.startTime ? Date.parse(s.startTime) : Number.NaN;
        const session: DiscoveredSession = { path: s.path, agent: s.agent };
        const workspace = extractSessionWorkspace([s]);
        if (workspace) session.workspace = workspace;
        if (typeof s.messageCount === "number" && s.messageCount > 0) {
          session.messageCount = s.messageCount;
        }
        if (s.endTime) session.endedAt = s.endTime;
        return {
          session,
          time: Number.isNaN(t) ? Number.POSITIVE_INFINITY : t,
        };
      }),
    );
    timed.sort((a, b) => {
      if (a.time !== b.time) return a.time < b.time ? -1 : 1;
      // Both untimed: keep cass's order (groups are already sorted by key and
      // Array#sort is stable). Same instant: break the tie by path.
      if (a.time === Number.POSITIVE_INFINITY) return 0;
      return a.session.path < b.session.path ? -1 : a.session.path > b.session.path ? 1 : 0;
    });
    allSessions.push(...timed.map((t) => t.session));
  } else {
    // Fallback: use broad search queries to discover recent sessions
    // This works around cass timeline returning empty groups
    const broadQueries = ["the", "and", "to", "is", "a", "for", "that", "in", "on", "with"];
    const seenPaths = new Set(pendingSessions.map(session => session.path));
    let dueCount = pendingDue.length;
    let discoveredFallbackHit = false;

    for (const query of broadQueries) {
      if (dueCount >= maxSessions) break;

      let hits: CassHit[];
      try {
        hits = await cassSearch(query, { limit: 50, days }, cassPath, runner);
      } catch {
        // Ignore search errors, try next query
        continue;
      }
      for (const hit of hits) {
        discoveredFallbackHit = true;
        if (seenPaths.has(hit.source_path)) continue;
        seenPaths.add(hit.source_path);
        const session: DiscoveredSession = { path: hit.source_path, agent: hit.agent };
        const workspace = extractSessionWorkspace([hit]);
        if (workspace) session.workspace = workspace;
        allSessions.push(session);
        // Keep classifier errors outside the search fallback catch: a broken
        // eligibility check must not look like a successful empty discovery.
        const eligibility = eligibilityFor(session);
        if (eligibility === "new" || eligibility === "grown") dueCount++;
      }
    }
    // Discovery that could not look is not the same as an archive with nothing
    // new (#78). Surface it so `cm reflect` reports an error instead of
    // silently succeeding with zero sessions night after night.
    if (timeline.error && !discoveredFallbackHit && !pendingSessions.some(session => eligibilityFor(session) !== "skip")) {
      throw new Error(
        `cass timeline failed (${timeline.error}) and the fallback search discovered no sessions`,
      );
    }
  }

  // Due sessions first (oldest first, as sorted above), then retries of
  // sessions that failed before. A handful of sessions that fail every time
  // must never take the whole batch from sessions that have not been tried.
  const due: DiscoveredSession[] = [];
  const retries: DiscoveredSession[] = [];
  const seen = new Set<string>();
  for (const session of allSessions) {
    if (seen.has(session.path)) continue;
    seen.add(session.path);
    const s = { ...session, agent: session.agent || "unknown" };
    const eligibility = eligibilityFor(s);
    if (eligibility === "new" || eligibility === "grown") due.push(s);
    else if (eligibility === "retry") retries.push(s);
  }
  return [...due, ...retries].slice(0, maxSessions);
}

export interface RemoteDiscoveredSession extends DiscoveredSession {
  /** Canonical source-host directory, kept separate from the learning destination. */
  workspace: string;
  destinationWorkspace: string;
}

export interface RemoteSessionDiscoveryResult {
  sessions: RemoteDiscoveredSession[];
  errors: Array<{ host: string; message: string }>;
}

interface RemoteTimelineSession extends DiscoveredSession {
  host: string;
  sourcePath: string;
  startTime: number;
}

const REMOTE_TIMELINE_MAX_BYTES = 50 * 1024 * 1024;
const REMOTE_METADATA_LOOKUPS_PER_PASS = 20;
const REMOTE_METADATA_LOOKUPS_PER_HOST = 5;

/** Read a complete SSH timeline. Failure never invokes local cass or source files. */
async function remoteTimelineSessions(
  host: RemoteCassHost,
  days: number,
  timeoutSeconds: number,
  runner: CassRunner,
): Promise<RemoteTimelineSession[]> {
  const target = validateSshTarget(host.host);
  const command = ["cass", "timeline", "--since", `${days}d`, "--json"].map(shellEscapePosix).join(" ");
  const { stdout } = await runner.execFile(
    "ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", target, command],
    { ...transcriptExecOptions(timeoutSeconds), maxBuffer: REMOTE_TIMELINE_MAX_BYTES },
  );
  if (Buffer.byteLength(stdout, "utf8") > REMOTE_TIMELINE_MAX_BYTES) {
    throw new Error("Remote timeline exceeded the 50 MiB output limit");
  }
  const parsed: unknown = JSON.parse(stdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Remote timeline must be a complete JSON object with groups");
  }
  const result = parsed as Record<string, unknown>;
  const metadata = result._meta as Record<string, unknown> | undefined;
  if (result.truncated === true || metadata?.truncated === true) {
    throw new Error("Remote timeline is truncated; discovery cannot acknowledge an incomplete archive");
  }
  let groups: unknown[];
  if (Array.isArray(result.groups)) {
    groups = result.groups.map(group => {
      if (!group || typeof group !== "object" || Array.isArray(group)) {
        throw new Error("Remote timeline contains a malformed group");
      }
      return (group as Record<string, unknown>).sessions;
    });
  } else if (result.groups && typeof result.groups === "object") {
    groups = Object.values(result.groups);
  } else {
    throw new Error("Remote timeline is missing its groups");
  }

  const sessions: RemoteTimelineSession[] = [];
  for (const group of groups) {
    if (!Array.isArray(group)) throw new Error("Remote timeline contains a malformed session list");
    for (const row of group) {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw new Error("Remote timeline contains a malformed session");
      }
      const entry = row as Record<string, unknown>;
      const sourcePath = entry.path ?? entry.source_path;
      if (typeof sourcePath !== "string" || !sourcePath.trim() || sourcePath.includes("\0") ||
          !path.posix.isAbsolute(sourcePath) || parseRemoteSessionReference(sourcePath) ||
          (entry.path !== undefined && entry.source_path !== undefined && entry.path !== entry.source_path)) {
        throw new Error("Remote timeline contains an invalid or conflicting source path");
      }
      const workspace = extractSessionWorkspace([entry]);
      const normalizedWorkspace = workspace ? remoteWorkspacePath(target, workspace) : undefined;
      if (workspace && !normalizedWorkspace) throw new Error(`Remote timeline has an invalid workspace for ${sourcePath}`);
      const messageCount = entry.messageCount ?? entry.message_count;
      if (messageCount !== undefined &&
          (typeof messageCount !== "number" || !Number.isSafeInteger(messageCount) || messageCount < 0)) {
        throw new Error(`Remote timeline has an invalid message count for ${sourcePath}`);
      }
      const start = Date.parse(timelineTimeToIso(entry.startTime ?? entry.start_time ?? entry.started_at ?? entry.created_at));
      const end = timelineTimeToIso(entry.endTime ?? entry.end_time ?? entry.ended_at);
      const endedAt = Number.isFinite(Date.parse(end)) ? end : undefined;
      sessions.push({
        path: formatRemoteSessionReference(target, sourcePath),
        sourcePath,
        host: target,
        agent: typeof entry.agent === "string" ? entry.agent : "unknown",
        startTime: Number.isFinite(start) ? start : Number.POSITIVE_INFINITY,
        ...(normalizedWorkspace ? { workspace: formatRemoteSessionReference(target, normalizedWorkspace) } : {}),
        ...(typeof messageCount === "number" ? { messageCount } : {}),
        ...(endedAt ? { endedAt } : {}),
      });
    }
  }
  if (result.total_sessions !== undefined &&
      (!Number.isSafeInteger(result.total_sessions) || result.total_sessions !== sessions.length)) {
    throw new Error("Remote timeline session count disagrees with its complete groups");
  }
  return sessions;
}

/**
 * Discover remote learning work only for individually opted-in hosts and mapped
 * source directories. Timeline metadata is a hint: reflection must re-export
 * and verify the source and frozen destination before publishing any progress.
 */
export async function findUnprocessedRemoteSessions(
  processed: Set<string>,
  options: Omit<Parameters<typeof findUnprocessedSessions>[1], "pendingSessions"> & {
    pendingSessions?: Array<DiscoveredSession & { destinationWorkspace?: string }>;
  },
  config: Config,
  runner: CassRunner = DEFAULT_CASS_RUNNER,
): Promise<RemoteSessionDiscoveryResult> {
  const errors: RemoteSessionDiscoveryResult["errors"] = [];
  if (!config.remoteCass.enabled) return { sessions: [], errors };
  const hosts = new Map<string, RemoteCassHost>();
  const rejectedHosts = new Set<string>();
  for (const host of config.remoteCass.hosts) {
    const target = host.host.trim();
    if (hosts.has(target) || rejectedHosts.has(target) ||
        config.remoteCass.hosts.filter(candidate => candidate.host.trim() === target).length > 1) {
      if (!rejectedHosts.has(target)) errors.push({ host: target, message: "Ambiguous remote host learning configuration" });
      rejectedHosts.add(target);
      hosts.delete(target);
      continue;
    }
    if (host.learning?.enabled !== true) continue;
    try {
      validateSshTarget(target);
      const learning = RemoteCassLearningSchema.parse(host.learning);
      if (learning.workspaceMappings.length > 0) hosts.set(target, { ...host, learning });
    } catch (err) {
      errors.push({ host: target, message: `Invalid remote learning configuration: ${normalizeCassErrorMessage(err)}` });
    }
  }
  if (hosts.size === 0) return { sessions: [], errors };
  const daysCheck = validatePositiveInt(options.days, "days", { min: 1, allowUndefined: true });
  const days = daysCheck.ok ? daysCheck.value ?? 7 : 7;
  const maxCheck = validatePositiveInt(options.maxSessions, "maxSessions", { min: 1, allowUndefined: true });
  const maxSessions = maxCheck.ok ? maxCheck.value ?? 20 : 20;
  const timeoutCheck = validatePositiveInt(options.timelineTimeoutSeconds ?? config.cassTimelineTimeoutSeconds,
    "timelineTimeoutSeconds", { min: 1, allowUndefined: true });
  const timeoutSeconds = timeoutCheck.ok ? timeoutCheck.value ?? DEFAULT_CASS_TIMELINE_TIMEOUT_SECONDS
    : DEFAULT_CASS_TIMELINE_TIMEOUT_SECONDS;
  const agentSet = new Set((options.agent ?? "").split(",").map(canonicalAgentName).filter(Boolean));
  const due: RemoteDiscoveredSession[] = [];
  const retries: RemoteDiscoveredSession[] = [];
  const seen = new Set<string>();
  const eligibilityFor = (session: DiscoveredSession, sourcePath: string): DiscoveryEligibility => {
    const agent = canonicalAgentName(session.agent);
    if (isCmSubprocessTranscriptPath(sourcePath, options.cliSubprocessCwd) ||
        (agentSet.size > 0 && agent && agent !== "unknown" && !agentSet.has(agent)) ||
        (!options.includeAll && (options.excludePatterns ?? []).some(pattern => sourcePath.toLowerCase().includes(pattern.toLowerCase())))) {
      return "skip";
    }
    return options.classify ? options.classify(session) : processed.has(session.path) ? "skip" : "new";
  };
  const admit = (session: RemoteDiscoveredSession, eligibility: DiscoveryEligibility): void => {
    if (agentSet.size > 0 && !agentSet.has(canonicalAgentName(session.agent))) return;
    if (options.workspace && !workspaceMatches(options.workspace, session.destinationWorkspace)) return;
    if (eligibility === "new" || eligibility === "grown") due.push(session);
    else if (eligibility === "retry") retries.push(session);
  };

  // Resume known source tails before newer timeline work. Current permission
  // and mappings still apply; a changed mapping cannot reassign pending work.
  for (const pending of options.pendingSessions ?? []) {
    let target = "unknown";
    try {
      const reference = parseRemoteSessionReference(pending.path.trim());
      if (!reference || !hosts.has(reference.host)) continue;
      target = reference.host;
      const sessionPath = formatRemoteSessionReference(target, reference.sessionPath);
      if (seen.has(sessionPath)) continue;
      seen.add(sessionPath);
      const workspace = pending.workspace ? remoteWorkspacePath(target, pending.workspace) : undefined;
      const destination = workspace ? resolveRemoteLearningDestination(sessionPath, workspace, config) : undefined;
      if (!workspace || !destination) throw new Error("Pending remote session no longer has a mapped source workspace");
      if (pending.destinationWorkspace && normalizeWorkspacePath(pending.destinationWorkspace) !== destination) {
        throw new Error("Pending remote session's frozen destination disagrees with the current workspace mapping");
      }
      const session: RemoteDiscoveredSession = {
        ...pending, path: sessionPath, workspace: formatRemoteSessionReference(target, workspace),
        destinationWorkspace: destination,
      };
      admit(session, eligibilityFor(session, reference.sessionPath));
    } catch (err) {
      errors.push({ host: target, message: `Pending remote discovery failed: ${normalizeCassErrorMessage(err)}` });
    }
  }
  if (due.length >= maxSessions) return { sessions: due.slice(0, maxSessions), errors };

  const timeline: RemoteTimelineSession[] = [];
  const queue = [...hosts.values()];
  let nextHost = 0;
  // A large configured fleet must not start unbounded SSH subprocesses.
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (;;) {
      const host = queue[nextHost++];
      if (!host) return;
      try {
        for (const session of await remoteTimelineSessions(host, days, timeoutSeconds, runner)) timeline.push(session);
      } catch (err) {
        errors.push({ host: host.host.trim(), message: `Remote timeline failed: ${normalizeCassErrorMessage(err)}` });
      }
    }
  }));
  const needsGrowthSnapshot = (session: DiscoveredSession): boolean =>
    processed.has(session.path) && session.messageCount === undefined && !session.endedAt;
  timeline.sort((a, b) => {
    // Rechecking old exports cannot consume all metadata capacity before a
    // never-processed source has a chance to establish its destination.
    const probes = Number(needsGrowthSnapshot(a)) - Number(needsGrowthSnapshot(b));
    if (probes !== 0) return probes;
    return a.startTime === b.startTime
      ? a.path < b.path ? -1 : a.path > b.path ? 1 : 0
      : a.startTime < b.startTime ? -1 : 1;
  });

  let metadataLookups = 0;
  const metadataLookupsByHost = new Map<string, number>();
  const reportedLimits = new Set<string>();
  for (const candidate of timeline) {
    if (due.length >= maxSessions) break;
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    const { host, sourcePath, startTime: _startTime, ...session } = candidate;
    // Eligibility can rule out an unchanged/retired session before downloading
    // an export merely to recover metadata missing from older cass timelines.
    const eligibility = eligibilityFor(session, sourcePath);
    if (eligibility === "skip") continue;
    try {
      let workspace = session.workspace ? remoteWorkspacePath(host, session.workspace) : undefined;
      const indexedAgent = canonicalAgentName(session.agent);
      let exportedMetadata = false;
      if (!workspace || needsGrowthSnapshot(session) ||
          (agentSet.size > 0 && (!indexedAgent || indexedAgent === "unknown"))) {
        const hostLookups = metadataLookupsByHost.get(host) ?? 0;
        if (metadataLookups >= REMOTE_METADATA_LOOKUPS_PER_PASS || hostLookups >= REMOTE_METADATA_LOOKUPS_PER_HOST) {
          if (!reportedLimits.has(host)) errors.push({ host, message:
            "Remote timeline lacks workspace, agent, or growth metadata and reached the bounded lookup limit (5 per host, 20 per pass); update cass or reflect the session explicitly with a destination workspace" });
          reportedLimits.add(host);
          continue;
        }
        metadataLookups++;
        metadataLookupsByHost.set(host, hostLookups + 1);
        const snapshot = await cassExportRecordSnapshot(session.path, config.cassPath, runner, config.cassExportTimeoutSeconds, config);
        if (!snapshot.records || snapshot.malformedLines > 0 || !snapshot.metadata?.workspace) {
          throw new Error(`Cannot establish source workspace from a complete export of ${session.path}`);
        }
        const exportedWorkspace = remoteWorkspacePath(host, snapshot.metadata.workspace);
        if (!exportedWorkspace) throw new Error(`Remote export has an invalid source workspace for ${session.path}`);
        if (workspace && workspace !== exportedWorkspace) {
          throw new Error(`Remote export disagrees with the indexed source workspace for ${session.path}`);
        }
        workspace = exportedWorkspace;
        session.recordCount = snapshot.records.length;
        exportedMetadata = true;
        if (snapshot.metadata.agent) {
          if (indexedAgent && indexedAgent !== "unknown" && indexedAgent !== canonicalAgentName(snapshot.metadata.agent)) {
            throw new Error(`Remote export disagrees with the indexed agent for ${session.path}`);
          }
          session.agent = snapshot.metadata.agent;
        }
        if (isCmSubprocessSession(snapshot.records, session.path, options.cliSubprocessCwd)) continue;
        if (agentSet.size > 0 && !agentSet.has(canonicalAgentName(session.agent))) continue;
      }
      const destinationWorkspace = resolveRemoteLearningDestination(session.path, workspace, config);
      if (!destinationWorkspace) continue;
      const resolved = { ...session, workspace: formatRemoteSessionReference(host, workspace), destinationWorkspace };
      // A completed source with no timeline growth signals is initially a
      // probe. Its verified record count can establish that it is unchanged.
      admit(resolved, exportedMetadata ? eligibilityFor(resolved, sourcePath) : eligibility);
    } catch (err) {
      errors.push({ host, message: `Remote session discovery failed: ${normalizeCassErrorMessage(err)}` });
    }
  }
  errors.sort((a, b) => a.host.localeCompare(b.host) || a.message.localeCompare(b.message));
  return { sessions: [...due, ...retries].slice(0, maxSessions), errors };
}

/**
 * Render exported session records (see `cassExportRecords`) as sanitized
 * transcript text, e.g. only the records added since the last reflection (#85).
 * Automatic attribution uses conversation alone; reflection opts into tool
 * evidence so commands, edits and failures remain available without treating
 * tool-returned rule listings as the agent's own feedback.
 * Returns "" when no record carries content allowed by that policy.
 */
export function formatSessionRecords(records: unknown[], config: Config, options: SessionRenderOptions = {}): string {
  const joined = joinMessages(records, options);
  if (!joined) return "";
  const sanitizeConfig = getSanitizeConfig(config);
  return sanitize(joined, {
    ...sanitizeConfig,
    extraPatterns: compileExtraPatterns(sanitizeConfig.extraPatterns),
  }, "learning");
}

/**
 * Keep one rendered part per original record, including empty metadata/tool
 * records. Privacy patterns see the full transcript before any record window
 * is selected, including patterns that cross a previous processing boundary.
 * Joining these parts reproduces formatSessionRecords without truncation.
 */
export function formatSessionRecordParts(
  records: readonly unknown[],
  config: Config,
  options: SessionRenderOptions = {},
): string[] {
  const parts: string[] = [];
  const boundaries: number[] = [];
  let length = 0;
  let hasContent = false;
  for (const record of records) {
    const rendered = formatSessionEntry(record, options);
    const part = rendered ? (hasContent ? "\n" : "") + rendered : "";
    parts.push(part);
    length += part.length;
    boundaries.push(length);
    if (rendered) hasContent = true;
  }
  const sanitization = getSanitizeConfig(config);
  const sanitized = sanitizeWithBoundaries(parts.join(""), boundaries, {
    ...sanitization,
    extraPatterns: compileExtraPatterns(sanitization.extraPatterns),
  }, "learning");
  let start = 0;
  return sanitized.boundaries.map(end => {
    const part = sanitized.text.slice(start, end);
    start = end;
    return part;
  });
}

/**
 * The working directory a session ran in, read from its records: Claude Code
 * stamps `cwd` on every message, Codex puts it in the `session_meta` payload.
 * Returns undefined when no record names an absolute directory (#81).
 */
export function extractSessionWorkspace(records: unknown[]): string | undefined {
  return recordWorkspaces(records.slice(0, 500)).next().value;
}

function* recordWorkspaces(records: readonly unknown[]): Generator<string, undefined> {
  for (const record of records) {
    const r = record as Record<string, any> | null;
    if (!r || typeof r !== "object") continue;
    const candidates = [r.cwd, r.workspace, r.payload?.cwd, r.meta?.cwd];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim() && (path.isAbsolute(c.trim()) || c.trim().startsWith("~"))) {
        yield c.trim();
      }
    }
  }
  return undefined;
}
