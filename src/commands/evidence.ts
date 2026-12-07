import { createHash } from "node:crypto";
import path from "node:path";
import { readHistoryEvidence } from "../history-evidence.js";
import { CassSearchHitSchema, ErrorCode } from "../types.js";
import { getCliName, printJsonResult, readStdinText, reportError } from "../utils.js";
import { resolveWorkspaceFilter } from "./context.js";

interface EvidenceFlags {
  hit?: number;
  contextLines?: number;
  maxChars?: number;
  workspace?: string;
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
  const binding = input.data.historyWorkspace;
  let contextPolicyWorkspace: string | undefined;
  if (typeof binding === "string" && path.isAbsolute(binding)) {
    contextPolicyWorkspace = binding;
  } else if (binding !== undefined) {
    const candidate = resolveWorkspaceFilter(flags.workspace);
    if (!candidate || createHash("sha256").update(candidate).digest("hex") !== binding?.sha256) {
      reportError("The context workspace could not be resolved. Pass the original workspace to --workspace.", {
        ...output, code: ErrorCode.INVALID_INPUT,
      });
      return;
    }
    contextPolicyWorkspace = candidate;
  }
  const result = await readHistoryEvidence({
    sessionPath: source_path, lineNumber: line_number, sourceId: source_id ?? undefined,
    conversationId: conversation_id ?? undefined, origin, sourceWorkspace: workspace,
    workspace: flags.workspace, contextPolicyWorkspace, contextLines: flags.contextLines, maxChars: flags.maxChars,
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
