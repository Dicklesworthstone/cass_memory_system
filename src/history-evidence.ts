import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  CASS_MESSAGE_CONTEXT_MAX,
  CassMessageReadError,
  cassExpandMessages,
  handleCassUnavailable,
  readSessionWorkspace,
  type CassExpandedMessage,
  type CassMessageReadFailure,
  type CassRunner,
} from "./cass.js";
import { getSanitizeConfig, loadConfig, loadSourceRedactions } from "./config.js";
import { compileExtraPatterns, sanitize, type SanitizationConfig } from "./sanitize.js";
import {
  type CassHitOrigin,
  CassHitOriginSchema,
  CassSearchHitSchema,
  type Config,
  DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS,
  HistoryPolicyWorkspacesSchema,
  MAX_HISTORY_POLICY_WORKSPACES,
} from "./types.js";
import { expandPath, formatRemoteSessionReference, parseRemoteSessionReference } from "./utils.js";

export const HISTORY_EVIDENCE_MAX_CHARS = 50_000;

const archiveHit = z.object({
  path: z.string().min(1),
  lineNumber: z.number().int().positive(),
  sourceId: z.string().min(1),
  conversationId: z.number().int().positive(),
  origin: CassHitOriginSchema,
  workspace: z.string().optional(),
});

/** Normalize saved CLI and MCP hits without combining coordinates from
 * different formats. A displayed explanation must identify exactly the
 * message that will be opened, including when read in another checkout. */
export function parseHistoryHit(value: unknown, command?: "context" | "why") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const hit = value as Record<string, unknown>;
  const legacy = ["source_path", "line_number", "source_id", "conversation_id"].some(key => Object.hasOwn(hit, key));
  if ((command === "context" && !legacy) || (command === "why" && legacy)) return undefined;
  let coordinates: unknown = hit;
  if (legacy) {
    if (["path", "lineNumber", "sourceId", "conversationId"].some(key => Object.hasOwn(hit, key))) return undefined;
    const parsed = CassSearchHitSchema.safeParse(hit);
    if (!parsed.success) return undefined;
    const source = parsed.data;
    coordinates = {
      path: source.source_path, lineNumber: source.line_number,
      sourceId: source.source_id, conversationId: source.conversation_id,
      origin: source.origin, workspace: source.workspace,
    };
  }
  const parsed = archiveHit.safeParse(coordinates);
  if (!parsed.success) return undefined;
  const { path, lineNumber } = parsed.data;
  if ((command === "why" || Object.hasOwn(hit, "sessionPath")) && hit.sessionPath !== path) return undefined;
  if ((command === "why" || Object.hasOwn(hit, "line")) && hit.line !== lineNumber) return undefined;
  return { ...parsed.data, historyPolicyWorkspaces: hit.historyPolicyWorkspaces };
}

/** Retain every consulted local policy without exposing protected directory names. */
export function captureHistoryPolicyWorkspaces(
  addresses: Iterable<readonly [string, string]>,
  redact: (value: string) => string,
): Array<string | { sha256: string }> | null {
  const hidden = new Map<string, boolean>();
  for (const [supplied, physical] of addresses) {
    hidden.set(physical, Boolean(hidden.get(physical)) || redact(supplied) !== supplied || redact(physical) !== physical);
  }
  if (hidden.size > MAX_HISTORY_POLICY_WORKSPACES) return null;
  return [...hidden].map(([source, protectedPath]) => protectedPath
    ? { sha256: createHash("sha256").update(source).digest("hex") } : source);
}

/** Resolve a saved hit's policy addresses before any archive content can be read. */
export function resolveHistoryPolicyWorkspaces(
  bindings: unknown,
  options: { workspace?: string; policyWorkspaces?: readonly string[] } = {},
): string[] {
  const supplied = options.policyWorkspaces === undefined ? [] : options.policyWorkspaces;
  if (!Array.isArray(bindings) || !bindings.length || bindings.length > MAX_HISTORY_POLICY_WORKSPACES ||
      !Array.isArray(supplied) || supplied.length > MAX_HISTORY_POLICY_WORKSPACES ||
      !supplied.every(value => typeof value === "string" && value.trim() && !value.includes("\0"))) {
    throw new Error("Missing or oversized history policy provenance. Repeat the search with the current CLI and fewer rules.");
  }
  const parsed = HistoryPolicyWorkspacesSchema.safeParse(bindings);
  if (!parsed.success || parsed.data.some(binding => typeof binding === "string" && !path.isAbsolute(binding))) {
    throw new Error("The search hit contains an invalid policy address.");
  }
  const candidates = new Map<string, string>();
  if (parsed.data.some(binding => typeof binding !== "string")) {
    for (const directory of [process.cwd(), options.workspace, ...supplied]) {
      if (!directory) continue;
      if (typeof directory !== "string" || directory.includes("\0")) {
        throw new Error("A supplied policy directory is invalid.");
      }
      const lexical = path.resolve(expandPath(directory));
      let physical = path.resolve(expandPath(directory.trim()));
      try {
        physical = realpathSync(physical);
      } catch {
        // Retain the absolute address when this directory is unavailable.
      }
      for (const candidate of [lexical, physical]) {
        candidates.set(createHash("sha256").update(candidate).digest("hex"), candidate);
      }
    }
  }
  const workspaces = new Set<string>();
  for (const binding of parsed.data) {
    const source = typeof binding === "string" ? binding : candidates.get(binding.sha256);
    if (!source) throw new Error("A protected source policy is unresolved. Supply its directory as a policy workspace.");
    workspaces.add(source);
  }
  return [...workspaces];
}

export interface HistoryEvidenceInput {
  sessionPath: string;
  /** The canonical one-based message index returned as a search hit's line_number. */
  lineNumber: number;
  /** Number of actual neighboring messages on each side, including sparse indices. */
  contextLines?: number;
  sourceId?: string;
  conversationId?: number;
  origin?: CassHitOrigin;
  workspace?: string;
  /** Additional local policies from a validated context envelope. Never select executables or SSH configuration. */
  contextPolicyWorkspaces?: readonly string[];
  sourceWorkspace?: string;
  maxChars?: number;
}

export type HistoryEvidenceFailure = CassMessageReadFailure | "REMOTE_UNSUPPORTED" | "SOURCE_POLICY_UNAVAILABLE";

export type HistoryEvidenceResult = {
  success: true;
  sessionPath: string;
  origin: CassHitOrigin;
  sourceId: string;
  conversationId: number;
  coordinateSpace: "message_index";
  lineNumber: number;
  contextLines: number;
  messages: Array<CassExpandedMessage & { truncated: boolean }>;
  range: { startMessageIndex: number; endMessageIndex: number };
  truncated: boolean;
  omittedMessages: number;
} | {
  success: false;
  degraded: {
    reason: HistoryEvidenceFailure;
    message: string;
    suggestedFix: string[];
    retryable: boolean;
  };
};

const FAILURES: Record<HistoryEvidenceFailure, { message: string; suggestedFix: string[]; retryable?: boolean }> = {
  INVALID_INPUT: {
    message: "The history evidence request has invalid coordinates or limits.",
    suggestedFix: ["Use a memory_search hit's path, lineNumber, sourceId, conversationId and origin.", "Use contextLines from 0 to 100 and maxChars from 1 to 50000."],
  },
  REMOTE_UNSUPPORTED: {
    message: "This remote reference does not identify a supported SSH archive.",
    suggestedFix: ["Pass the search hit's origin.sshTarget or a canonical cass-remote:// reference.", "Do not substitute a display label or a matching local path."],
  },
  REMOTE_NOT_CONFIGURED: {
    message: "The remote SSH source is not enabled in this caller's configuration.",
    suggestedFix: ["Enable remoteCass and add the exact SSH target to your user-level remoteCass.hosts allowlist."],
  },
  SOURCE_POLICY_UNAVAILABLE: {
    message: "The complete source redaction policy could not be loaded safely.",
    suggestedFix: ["Check the caller and source repositories' sanitization configuration and file permissions, then retry."],
  },
  CASS_UNAVAILABLE: {
    message: "The cass executable is unavailable.",
    suggestedFix: ["Install cass and verify the configured cassPath."],
  },
  UPGRADE_REQUIRED: {
    message: "This cass installation does not support canonical archive message reads.",
    suggestedFix: ["Upgrade cass to a version supporting expand --message-index, --source and --conversation-id, then repeat the search and read."],
  },
  READ_FAILED: {
    message: "Cass could not read the requested archived evidence.",
    suggestedFix: ["Run cass health and repeat memory_search before retrying the returned coordinates."],
    retryable: true,
  },
  NOT_FOUND: {
    message: "The requested archived conversation or message was not found.",
    suggestedFix: ["Refresh the cass index and repeat memory_search; use the new hit's exact coordinates."],
  },
  AMBIGUOUS_SESSION: {
    message: "The path identifies more than one archived conversation.",
    suggestedFix: ["Repeat memory_search and include the hit's sourceId and conversationId in memory_read."],
  },
  TIMEOUT: {
    message: "The bounded cass evidence read timed out.",
    suggestedFix: ["Retry with fewer contextLines and check cass health."],
    retryable: true,
  },
  OUTPUT_LIMIT: {
    message: "The archived message window exceeds the evidence read input limit.",
    suggestedFix: ["Retry with fewer contextLines."],
  },
  INVALID_RESPONSE: {
    message: "Cass returned evidence whose archive identity or message coordinates could not be verified.",
    suggestedFix: ["Upgrade cass and repeat memory_search; include the returned sourceId and conversationId."],
  },
};

function failure(reason: HistoryEvidenceFailure): HistoryEvidenceResult {
  const details = FAILURES[reason];
  return {
    success: false,
    degraded: { reason, message: details.message, suggestedFix: [...details.suggestedFix], retryable: details.retryable === true },
  };
}

/** Keep the output budget in UTF-16 characters without leaving a broken surrogate pair. */
function boundedPrefix(text: string, limit: number): string {
  let end = Math.min(text.length, limit);
  if (end > 0 && end < text.length) {
    const last = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  }
  return text.slice(0, end);
}

/**
 * Follow a local or configured SSH hit into complete decoded archive messages. Policies are
 * combined before sanitization, and only sanitized messages enter the output budget.
 */
export async function readHistoryEvidence(
  input: HistoryEvidenceInput,
  config?: Config,
  runner?: CassRunner,
): Promise<HistoryEvidenceResult> {
  if (!input || typeof input !== "object") return failure("INVALID_INPUT");
  const origin = input.origin;
  if (origin !== undefined && (!origin || typeof origin !== "object" ||
    !["local", "remote"].includes(origin.kind) ||
    [origin.host, origin.sshTarget].some(value => value !== undefined &&
      (typeof value !== "string" || !value.trim() || value.includes("\0"))))) {
    return failure("INVALID_INPUT");
  }
  if (input.sourceId !== undefined && (typeof input.sourceId !== "string" ||
    !input.sourceId || input.sourceId !== input.sourceId.trim() || input.sourceId.includes("\0"))) {
    return failure("INVALID_INPUT");
  }
  if (typeof input.sessionPath !== "string" || !input.sessionPath.trim() || input.sessionPath.includes("\0")) {
    return failure("INVALID_INPUT");
  }
  let remote: ReturnType<typeof parseRemoteSessionReference>;
  try {
    remote = parseRemoteSessionReference(input.sessionPath.trim());
    if (remote && (origin?.kind === "local" ||
      (origin?.sshTarget !== undefined && origin.sshTarget !== remote.host))) return failure("INVALID_INPUT");
    if (!remote && origin?.kind === "remote") {
      if (!origin.sshTarget) return failure("REMOTE_UNSUPPORTED");
      remote = parseRemoteSessionReference(formatRemoteSessionReference(origin.sshTarget, input.sessionPath));
    }
  } catch {
    return failure("INVALID_INPUT");
  }
  if (!remote && input.sourceId !== undefined && input.sourceId !== "local") return failure("REMOTE_UNSUPPORTED");
  const absolutePath = path.isAbsolute(input.sessionPath);
  const localDrivePath = absolutePath && /^[a-z]:[\\/]/i.test(input.sessionPath);
  if (!remote && !localDrivePath && (/^[a-z][a-z\d+.-]*:\/\//i.test(input.sessionPath) ||
    (!absolutePath && /^[^/\\]+:.+/.test(input.sessionPath)))) {
    return failure("REMOTE_UNSUPPORTED");
  }
  const contextLines = input.contextLines === undefined ? 5 : input.contextLines;
  const maxChars = input.maxChars === undefined ? 20_000 : input.maxChars;
  if (!Number.isSafeInteger(input.lineNumber) || input.lineNumber < 1 ||
    !Number.isSafeInteger(contextLines) || contextLines < 0 || contextLines > CASS_MESSAGE_CONTEXT_MAX ||
    !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > HISTORY_EVIDENCE_MAX_CHARS ||
    (input.conversationId !== undefined && (!Number.isSafeInteger(input.conversationId) || input.conversationId < 1)) ||
    [input.workspace, input.sourceWorkspace].some(value =>
      value !== undefined && (typeof value !== "string" || !value.trim() || value.includes("\0")))) {
    return failure("INVALID_INPUT");
  }

  if (input.workspace && /^cass-remote:/i.test(input.workspace.trim())) return failure("INVALID_INPUT");
  // Retain the archive's lexical key. An SSH identity never becomes a local path.
  const sessionPath = remote
    ? formatRemoteSessionReference(remote.host, remote.sessionPath) : expandPath(input.sessionPath);
  let resolvedConfig: Config;
  let sanitization: SanitizationConfig;
  try {
    const callerWorkspace = process.cwd();
    const workspace = input.workspace ? path.resolve(expandPath(input.workspace)) : callerWorkspace;
    resolvedConfig = config ?? await loadConfig({}, { cwd: workspace });
    if (remote && (!resolvedConfig.remoteCass.enabled ||
      !resolvedConfig.remoteCass.hosts.some(host => host.host.trim() === remote.host))) return failure("REMOTE_NOT_CONFIGURED");
    sanitization = getSanitizeConfig(resolvedConfig);
    if (sanitization.enabled !== false) {
      const currentPatterns = sanitization.extraPatterns ?? [];
      if (!Array.isArray(currentPatterns) || !currentPatterns.every(pattern => typeof pattern === "string")) {
        return failure("SOURCE_POLICY_UNAVAILABLE");
      }
      const patterns = new Set(currentPatterns.map(pattern => pattern.trim()).filter(Boolean));
      // Metadata is a local filesystem lookup, independent of the lexical key
      // used to identify this session in the archive.
      const recordedWorkspace = remote ? undefined : readSessionWorkspace(path.resolve(sessionPath));
      const sourceWorkspaces = new Set([callerWorkspace, workspace, ...(input.contextPolicyWorkspaces ?? []),
        ...(remote ? [] : [input.sourceWorkspace, recordedWorkspace])]);
      for (const sourceWorkspace of sourceWorkspaces) {
        if (!sourceWorkspace) continue;
        for (const pattern of await loadSourceRedactions(sourceWorkspace)) patterns.add(pattern);
      }
      const extraPatterns = [...patterns];
      if (compileExtraPatterns(extraPatterns).length !== extraPatterns.length) {
        return failure("SOURCE_POLICY_UNAVAILABLE");
      }
      sanitization = { ...sanitization, extraPatterns };
    }
  } catch {
    return failure("SOURCE_POLICY_UNAVAILABLE");
  }

  const readMessages = (cassPath: string) => cassExpandMessages({
      sessionPath,
      messageIndex: input.lineNumber,
      contextMessages: contextLines,
      sourceId: input.sourceId ?? "local",
      conversationId: input.conversationId,
    }, cassPath, runner, Math.min(
      resolvedConfig.cassExportTimeoutSeconds,
      DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS,
    ), resolvedConfig);
  let window: Awaited<ReturnType<typeof cassExpandMessages>>;
  try {
    window = await readMessages(resolvedConfig.cassPath);
  } catch (error) {
    if (remote) {
      const result = failure(error instanceof CassMessageReadError ? error.reason : "READ_FAILED");
      if (!result.success && result.degraded.reason === "CASS_UNAVAILABLE") {
        result.degraded.message = "The SSH executable is unavailable.";
        result.degraded.suggestedFix = ["Install OpenSSH and ensure ssh is available on PATH."];
      }
      return result;
    }
    if (!(error instanceof CassMessageReadError) || error.reason !== "CASS_UNAVAILABLE") {
      return failure(error instanceof CassMessageReadError ? error.reason : "READ_FAILED");
    }
    // Search discovers common cass installations too. Retry only a missing
    // executable; archive identity, timeout and policy failures are terminal.
    try {
      const availability = await handleCassUnavailable({ cassPath: resolvedConfig.cassPath }, runner);
      if (availability.fallbackMode !== "none" || !availability.resolvedCassPath) return failure("CASS_UNAVAILABLE");
      window = await readMessages(availability.resolvedCassPath);
    } catch (retryError) {
      return failure(retryError instanceof CassMessageReadError ? retryError.reason : "READ_FAILED");
    }
  }

  // A custom policy may span any part of a message, including beyond the output
  // budget. Decode and sanitize each complete message before selecting its prefix.
  const messages = window.messages.map(message => ({
    ...message,
    role: sanitize(message.role, sanitization),
    content: sanitize(message.content, sanitization),
  }));
  const targetIndex = messages.findIndex(message => message.isTarget);
  const priority = messages.map((_, index) => index).sort((left, right) =>
    Math.abs(left - targetIndex) - Math.abs(right - targetIndex) || left - right);
  const retained = new Map<number, CassExpandedMessage & { truncated: boolean }>();
  let remaining = maxChars;
  for (const index of priority) {
    const message = messages[index];
    if (!message.isTarget && remaining === 0 && message.content.length > 0) continue;
    const content = boundedPrefix(message.content, remaining);
    const role = boundedPrefix(message.role, 64);
    remaining -= content.length;
    retained.set(index, { ...message, role, content, truncated: content.length < message.content.length || role.length < message.role.length });
  }
  const selected = [...retained.entries()].sort(([left], [right]) => left - right).map(([, message]) => message);
  const omittedMessages = messages.length - selected.length;
  return {
    success: true,
    sessionPath,
    origin: remote ? {
      kind: "remote",
      host: resolvedConfig.remoteCass.hosts.find(host => host.host.trim() === remote.host)?.label || remote.host,
      sshTarget: remote.host,
    } : { kind: "local" },
    sourceId: window.sourceId,
    conversationId: window.conversationId,
    coordinateSpace: "message_index",
    lineNumber: input.lineNumber,
    contextLines,
    messages: selected,
    range: { startMessageIndex: selected[0].messageIndex, endMessageIndex: selected[selected.length - 1].messageIndex },
    truncated: omittedMessages > 0 || selected.some(message => message.truncated),
    omittedMessages,
  };
}
