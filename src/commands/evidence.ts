import { parseHistoryHit, readHistoryEvidence, resolveHistoryPolicyWorkspaces } from "../history-evidence.js";
import { ErrorCode } from "../types.js";
import { getCliName, printJsonResult, readStdinText, reportError } from "../utils.js";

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
  const hint = `Pipe '${cli} context "<task>" --json' or '${cli} why <rule-id> --json' to '${cli} evidence'.`;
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
    reportError("Expected a JSON context or why result on stdin (up to 16 MiB).", { ...output, code: ErrorCode.INVALID_INPUT, hint });
    return;
  }
  const hits = input?.command === "why" ? input.data?.history?.hits
    : input?.command === "context" ? input.data?.historySnippets : undefined;
  if (input?.success !== true || !Array.isArray(hits)) {
    reportError("Expected a successful context or why result containing archive history.", { ...output, code: ErrorCode.INVALID_INPUT, hint });
    return;
  }
  if (ordinal > hits.length) {
    if (!hits.length && input.command === "context" && input.data.diary?.hits?.length) {
      reportError("The result contains local diary summaries without original message coordinates.", {
        ...output, code: ErrorCode.INVALID_INPUT,
        hint: `Run '${cli} context "<task>" --history-source cass --json' with an available archive and select a history hit.`,
      });
      return;
    }
    reportError(`History hit ${ordinal} is unavailable. The result contains ${hits.length} history hit(s).`, {
      ...output, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  const hit = parseHistoryHit(hits[ordinal - 1], input.command);
  if (!hit) {
    reportError("The selected hit has incomplete or inconsistent archive coordinates.", { ...output, code: ErrorCode.INVALID_INPUT, hint });
    return;
  }
  let contextPolicyWorkspaces: string[];
  try {
    contextPolicyWorkspaces = resolveHistoryPolicyWorkspaces(hit.historyPolicyWorkspaces, {
      workspace: flags.workspace, policyWorkspaces: flags.policyWorkspace,
    });
  } catch (error) {
    reportError(error instanceof Error ? error.message : "Invalid history policy provenance.", {
      ...output, code: ErrorCode.INVALID_INPUT,
      hint: "Repeat the search or supply protected source directories with --policy-workspace.",
    });
    return;
  }
  const result = await readHistoryEvidence({
    sessionPath: hit.path, lineNumber: hit.lineNumber, sourceId: hit.sourceId,
    conversationId: hit.conversationId, origin: hit.origin, sourceWorkspace: hit.workspace,
    workspace: flags.workspace, contextPolicyWorkspaces,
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
