import { createHash } from "node:crypto";
import path from "node:path";
import { readHistoryEvidence } from "../history-evidence.js";
import { CassSearchHitSchema, ErrorCode, HistoryPolicyWorkspacesSchema, MAX_HISTORY_POLICY_WORKSPACES } from "../types.js";
import { expandPath, getCliName, printJsonResult, readStdinText, reportError } from "../utils.js";
import { resolveWorkspaceFilter } from "./context.js";

interface EvidenceFlags {
  hit?: number;
  contextLines?: number;
  maxChars?: number;
  workspace?: string;
  policyWorkspace?: string[];
  json?: boolean;
}

export async function evidenceCommand(flags: EvidenceFlags): Promise<void> {
  const startedAtMs = Date.now();
  const output = { command: "evidence", json: flags.json, startedAtMs };
  const cli = getCliName();
  const hint = `Pipe a successful '${cli} context "<task>" --json' result to '${cli} evidence'.`;
  const ordinal = flags.hit ?? 1;
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
    reportError("--hit must be a positive integer.", { ...output, code: ErrorCode.INVALID_INPUT });
    return;
  }
  let input;
  try {
    if (process.stdin.isTTY) throw new Error();
    // A cold upstream history search may take several seconds before writing.
    input = JSON.parse(await readStdinText({ maxBytes: 16 * 1024 * 1024 }));
  } catch {
    reportError("Expected a JSON context result on stdin (up to 16 MiB).", { ...output, code: ErrorCode.INVALID_INPUT, hint });
    return;
  }
  const hits = input?.data?.historySnippets;
  if (input?.success !== true || input.command !== "context" || !Array.isArray(hits)) {
    reportError("Expected a successful context result containing historySnippets.", { ...output, code: ErrorCode.INVALID_INPUT, hint });
    return;
  }
  if (ordinal > hits.length) {
    reportError(`History hit ${ordinal} is unavailable. The result contains ${hits.length} history hit(s).`, {
      ...output, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  const hit = CassSearchHitSchema.safeParse(hits[ordinal - 1]);
  if (!hit.success) {
    reportError("The selected history hit has invalid archive coordinates.", { ...output, code: ErrorCode.INVALID_INPUT, hint });
    return;
  }
  const { source_path, line_number, source_id, conversation_id, origin, workspace } = hit.data;
  if (!origin || !source_id || !Number.isSafeInteger(conversation_id) || !conversation_id || conversation_id < 1) {
    reportError("The hit lacks its original archive identity. Update cass and rerun the context search.", {
      ...output, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  const bindings = hits[ordinal - 1].historyPolicyWorkspaces;
  if (!Array.isArray(bindings) || !bindings.length || bindings.length > MAX_HISTORY_POLICY_WORKSPACES ||
      (flags.policyWorkspace?.length ?? 0) > MAX_HISTORY_POLICY_WORKSPACES) {
    reportError("Missing or oversized history policy provenance. Rerun context with the current CLI and fewer rules.", {
      ...output, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  const parsed = HistoryPolicyWorkspacesSchema.safeParse(bindings);
  if (!parsed.success || parsed.data.some(binding => typeof binding === "string" && !path.isAbsolute(binding))) {
    reportError("The context contains an invalid policy address.", { ...output, code: ErrorCode.INVALID_INPUT });
    return;
  }
  const contextPolicyWorkspaces = new Set<string>();
  const candidates = new Map<string, string>();
  if (parsed.data.some(binding => typeof binding !== "string")) {
    for (const directory of [process.cwd(), flags.workspace, ...(flags.policyWorkspace ?? [])]) {
      if (!directory) continue;
      // A rule can record a symlink spelling while context resolved the same
      // project to its physical path. Keep the spelling that was protected.
      for (const candidate of [path.resolve(expandPath(directory)), resolveWorkspaceFilter(directory)]) {
        if (candidate) candidates.set(createHash("sha256").update(candidate).digest("hex"), candidate);
      }
    }
  }
  for (const binding of parsed.data) {
    const source = typeof binding === "string" ? binding : candidates.get(binding.sha256);
    if (!source) {
      reportError("A protected source policy is unresolved. Supply its directory with --policy-workspace.", {
        ...output, code: ErrorCode.INVALID_INPUT,
      });
      return;
    }
    contextPolicyWorkspaces.add(source);
  }
  const result = await readHistoryEvidence({
    sessionPath: source_path, lineNumber: line_number, sourceId: source_id ?? undefined,
    conversationId: conversation_id ?? undefined, origin, sourceWorkspace: workspace,
    workspace: flags.workspace, contextPolicyWorkspaces: [...contextPolicyWorkspaces],
    contextLines: flags.contextLines, maxChars: flags.maxChars,
  });
  if (!result.success) {
    const { reason, message, retryable, suggestedFix } = result.degraded;
    reportError(message, {
      ...output, code: reason, retryable, details: { reason }, recovery: suggestedFix,
    });
    return;
  }
  if (flags.json) {
    printJsonResult("evidence", result, { startedAtMs });
    return;
  }
  console.log(`${result.sessionPath} · conversation ${result.conversationId} · message ${result.lineNumber}`);
  for (const message of result.messages) {
    console.log(`\n${message.isTarget ? "> " : ""}${message.messageIndex} · ${message.role}\n${message.content}${message.truncated ? "…" : ""}`);
  }
  if (result.omittedMessages > 0) console.log(`\n${result.omittedMessages} neighboring message(s) omitted.`);
}
