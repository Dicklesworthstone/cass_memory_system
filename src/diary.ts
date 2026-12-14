import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  type CassRecordSnapshot, cassExportRecordSnapshot, cassSessionKey, extractSessionAgent,
  formatSessionRecords, parseLocalSessionSnapshot, readSessionWorkspace, safeCassSearch, sessionExportWorkspaces,
} from "./cass.js";
import { getSanitizeConfig, loadConfig, loadSourceRedactions } from "./config.js";
import { captureHistoryPolicyWorkspaces, resolveHistoryPolicyWorkspaces } from "./history-evidence.js";
import { assertInputLimits, assertTextSize, readBoundedFile } from "./input-limits.js";
import { extractDiary, generateSearchQueries } from "./llm.js";
import { withLock } from "./lock.js";
import { compileExtraPatterns, sanitize, verifySanitization, type SanitizationConfig as DisplayPolicy } from "./sanitize.js";
import { containsCmSubprocessPayload, isCmSubprocessTranscriptPath } from "./subprocess-tag.js";
import { normalizeWorkspacePath, resolveCheckoutRoot, withFreshWorkspaceCache } from "./workspace.js";
import {
  CassHit,
  type Config,
  type DiaryEntry,
  DiaryEntrySchema,
  HistoryPolicyWorkspacesSchema,
  MAX_HISTORY_POLICY_WORKSPACES,
  type RelatedSession,
  RelatedSessionSchema,
  SanitizationConfig,
  type SessionStatus,
  SessionStatusEnum,
} from "./types.js";
import {
  atomicWrite,
  canonicalAgentName,
  canonicalStoragePath,
  ensureDir,
  ensureDurableDirectory,
  expandPath,
  extractAgentFromPath,
  extractKeywords,
  formatRemoteSessionReference,
  generateDiaryId,
  hashContent,
  log,
  error as logError,
  now,
  parseRemoteSessionReference,
  resolveGlobalDir,
  resolveRepoDir,
  scoreLexicalRelevance,
  truncate,
  warn,
  withoutRawDiagnostics,
} from "./utils.js";

// --- Helpers ---

function normalizeAgentName(agent: string | undefined): string {
  return canonicalAgentName(agent);
}

async function appendCrossAgentAuditLog(
  diary: DiaryEntry,
  related: RelatedSession[],
  config: Config,
): Promise<void> {
  try {
    if (config.crossAgent?.auditLog === false) return;

    // Use resolveRepoDir to check for repo context
    const repoDir = await resolveRepoDir();
    const repoLog = repoDir ? path.join(repoDir, "privacy-audit.jsonl") : null;

    // Fall back to global log if not in repo or repo-level logging disabled (policy)
    const logPath = repoLog ? repoLog : path.join(resolveGlobalDir(), "privacy-audit.jsonl");

    await ensureDir(path.dirname(logPath));

    const relatedAgents = Array.from(
      new Set(related.map((r) => normalizeAgentName(r.agent)).filter(Boolean)),
    ).sort();

    const payload = {
      timestamp: now(),
      event: "cross_agent_enrichment",
      sourceAgent: normalizeAgentName(diary.agent),
      sourceSessionHash: hashContent(diary.sessionPath),
      relatedSessionCount: related.length,
      relatedAgents,
      allowlistAgents: (config.crossAgent?.agents || []).map(normalizeAgentName).filter(Boolean),
      deniedAgents: (config.crossAgent?.deniedAgents || []).map(normalizeAgentName).filter(Boolean),
    };

    // Use withLock to safely append to audit log
    await withLock(logPath, async () => {
      await fs.appendFile(logPath, JSON.stringify(payload) + "\n", "utf-8");
    });
  } catch {
    // Best-effort: privacy auditing must never break diary generation.
  }
}

export function formatRawSession(content: string, ext: string): string {
  const normalizedExt = (ext.startsWith(".") ? ext : `.${ext}`).toLowerCase();

  const coerceRawContent = (value: unknown): string | null => {
    if (!value) return null;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      const parts = value.map((v) => coerceRawContent(v)).filter((v): v is string => Boolean(v));
      return parts.length ? parts.join("\n") : null;
    }
    if (typeof value === "object") {
      const maybeText = value as {
        text?: unknown;
        content?: unknown;
        message?: unknown;
        value?: unknown;
      };
      if (typeof maybeText.text === "string") return maybeText.text;
      // Recurse into content if it's an array (e.g., Claude multi-block format)
      if (Array.isArray(maybeText.content)) return coerceRawContent(maybeText.content);
      if (typeof maybeText.content === "string") return maybeText.content;
      if (typeof maybeText.message === "string") return maybeText.message;
      if (typeof maybeText.value === "string") return maybeText.value;
    }
    return null;
  };

  const formatEntry = (entry: any): string | null => {
    if (!entry) return null;

    // Codex CLI: skip metadata entries
    if (entry.type === "session_meta") return null;

    // Codex CLI: response_item with message payload
    if (entry.type === "response_item" && entry.payload) {
      const payload = entry.payload;
      if (payload?.type === "message") {
        const role = payload.role || "[unknown]";
        const payloadContent = coerceRawContent(payload.content);
        return `**${role}**: ${payloadContent ?? "[empty]"}`;
      }
      return null;
    }

    const role = entry.role || entry.type || entry.agent || "[unknown]";
    const msgContent = coerceRawContent(
      entry.content ?? entry.text ?? entry.message ?? entry.value,
    );
    return `**${role}**: ${msgContent ?? "[empty]"}`;
  };

  if (normalizedExt === ".md" || normalizedExt === ".markdown") {
    return content;
  }

  if (normalizedExt === ".jsonl") {
    if (!content.trim()) return "";
    return content
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          const json = JSON.parse(line);
          return formatEntry(json);
        } catch {
          return `[PARSE ERROR] ${line}`;
        }
      })
      .filter((line): line is string => Boolean(line))
      .join("\n\n");
  }

  if (normalizedExt === ".json") {
    if (!content.trim()) return "";
    try {
      const json = JSON.parse(content);
      let messages: any[] = [];

      if (Array.isArray(json)) {
        messages = json;
      } else if (json.messages && Array.isArray(json.messages)) {
        messages = json.messages;
      } else if (json.conversation && Array.isArray(json.conversation)) {
        messages = json.conversation;
      } else if (json.turns && Array.isArray(json.turns)) {
        messages = json.turns;
      } else {
        return `WARNING: Unrecognized JSON structure (.${ext})\n${content}`;
      }

      if (messages.length === 0) return "";

      return messages
        .map((msg) => formatEntry(msg))
        .filter((line): line is string => Boolean(line))
        .join("\n\n");
    } catch {
      return `[PARSE ERROR: Invalid JSON] ${content}`;
    }
  }

  return `WARNING: Unsupported session format (.${normalizedExt.replace(".", "")})\n${content}`;
}

/**
 * Provenance hints the caller already knows about a session, typically the
 * agent/workspace cass reported when it discovered the session.
 */
export interface SessionMetadataHint {
  agent?: string;
  workspace?: string;
}

interface DiaryGenerationOptions extends SessionMetadataHint {
  /** Reflection previews use the generated diary without replacing durable session evidence. */
  persist?: boolean;
}

/**
 * Resolve the diary's `agent`/`workspace` for a session.
 *
 * The cass-provided agent is authoritative when present (cass ran the real
 * connector that parsed the file); path inference is only a lower-confidence
 * fallback for sessions passed directly (`--session <path>`, `cm diary`)
 * where no cass metadata is available (#73).
 */
function extractSessionMetadata(
  sessionPath: string,
  hint?: SessionMetadataHint,
): { agent: string; workspace?: string } {
  const hinted = canonicalAgentName(hint?.agent);
  const agent = hinted && hinted !== "unknown" ? hinted : extractAgentFromPath(sessionPath);
  const workspace = hint?.workspace?.trim() || undefined;
  return workspace ? { agent, workspace } : { agent };
}

/**
 * The cass hits a diary may cite as related sessions: other agents only, and
 * only agents on the consented allowlist (empty = every agent), minus explicit
 * denials. Agent names
 * are compared as cm slugs, so cass's `claude_code` matches `claude`.
 * @public - Exported for testing
 */
export function selectCrossAgentRelated(
  hits: CassHit[],
  diaryAgent: string | undefined,
  allowlistAgents: string[] | undefined,
  options: { sessionPath?: string; maxSessions?: number; cliSubprocessCwd?: string; deniedAgents?: string[] } = {},
): RelatedSession[] {
  const allowlist = new Set((allowlistAgents || []).map(normalizeAgentName).filter(Boolean));
  const denied = new Set((options.deniedAgents || []).map(normalizeAgentName).filter(Boolean));
  const own = normalizeAgentName(diaryAgent);
  const excluded = new Set<string>();
  if (options.sessionPath) {
    const remote = parseRemoteSessionReference(options.sessionPath.trim());
    excluded.add(remote
      ? JSON.stringify(["remote", remote.host, remote.sessionPath])
      : normalizeWorkspacePath(options.sessionPath));
  }
  const best = new Map<string, CassHit>();
  for (const hit of hits) {
    if (!hit.source_path.trim()) continue;
    const key = cassSessionKey(hit);
    if (containsCmSubprocessPayload(hit.snippet) || containsCmSubprocessPayload(hit.title ?? "") ||
        isCmSubprocessTranscriptPath(hit.source_path, options.cliSubprocessCwd)) {
      excluded.add(key);
      best.delete(key);
      continue;
    }
    const agent = normalizeAgentName(hit.agent);
    if (excluded.has(key) || !agent || agent === "unknown" || agent === own || denied.has(agent) ||
        (allowlist.size > 0 && !allowlist.has(agent))) continue;
    const previous = best.get(key);
    if (!previous || (hit.score ?? 0) > (previous.score ?? 0)) best.set(key, hit);
  }
  return [...best.values()]
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) ||
      Number(a.origin?.kind === "remote") - Number(b.origin?.kind === "remote"))
    .slice(0, options.maxSessions)
    .map(hit => ({
      sessionPath: hit.source_path,
      agent: hit.agent,
      relevanceScore: hit.score ?? 0,
      snippet: hit.snippet,
      ...(hit.origin ? { origin: hit.origin } : {}),
    }));
}

async function enrichWithRelatedSessions(diary: DiaryEntry, config: Config): Promise<DiaryEntry> {
  const cross = config.crossAgent;
  if (!cross?.enabled || !cross.consentGiven || config.maxRelatedSessions === 0) return diary;

  // 1. Build keyword set from diary content
  const textContent = [...diary.keyLearnings, ...diary.challenges, ...diary.accomplishments].join(
    " ",
  );

  const keywords = extractKeywords(textContent);
  if (keywords.length === 0) return diary;

  // Each cass hit is a message. Page past same-agent hits and duplicates to
  // fill a diary with distinct sessions. SSH caps each host at five per page.
  const query = keywords.slice(0, 5).join(" "); // Top 5 keywords
  const pageSize = config.remoteCass?.enabled ? 5 : Math.min(50, Math.max(10, config.maxRelatedSessions));
  const pages = Math.min(10, Math.ceil(config.maxRelatedSessions / pageSize) + 2);
  const hits: CassHit[] = [];
  const seenPages = new Set<string>();
  let related: RelatedSession[] = [];
  for (let page = 0; page < pages; page++) {
    const batch = await safeCassSearch(query, {
      limit: pageSize, offset: page * pageSize, days: config.relatedSessionsDays,
    }, config.cassPath, config);
    if (!batch.length) break;
    const fingerprint = JSON.stringify(batch.map(hit => [hit.origin, hit.source_path, hit.line_number]));
    if (seenPages.has(fingerprint)) break;
    seenPages.add(fingerprint);
    hits.push(...batch);
    related = selectCrossAgentRelated(hits, diary.agent, cross.agents, {
      sessionPath: diary.sessionPath, cliSubprocessCwd: config.cliSubprocessCwd,
      maxSessions: config.maxRelatedSessions, deniedAgents: cross.deniedAgents,
    });
    if (related.length >= config.maxRelatedSessions || batch.length < pageSize) break;
  }

  // 4. Attach to diary
  await appendCrossAgentAuditLog(diary, related, config);
  if (related.length > 0) {
    diary.relatedSessions = related;
  }

  return diary;
}

// --- Fast Extraction (No LLM) ---

/**
 * Infer session outcome from session content without LLM.
 * Looks for error patterns, success indicators, etc.
 * @public - Exported for testing
 */
export function inferOutcome(content: string): SessionStatus {
  const errorPatterns = [
    /\berror[s]?\b/i,
    /\bfailed\b/i,
    /\bexception\b/i,
    /\btraceback\b/i,
    /cannot\s+find/i,
    /not\s+found/i,
    /\bundefined\b/i,
    /null\s+reference/i,
    /syntax\s*error/i,
    /type\s*error/i,
    /runtime\s*error/i,
    /\bcrash/i,
  ];

  const successPatterns = [
    /successfully/i,
    /completed/i,
    /done/i,
    /fixed/i,
    /works\s+(now|correctly)/i,
    /resolved/i,
    /passed/i,
    /all\s+tests\s+pass/i,
    /build\s+successful/i,
  ];

  const hasErrors = errorPatterns.some((p) => p.test(content));
  const hasSuccess = successPatterns.some((p) => p.test(content));

  if (hasErrors && hasSuccess) return "mixed";
  if (hasErrors) return "failure";
  if (hasSuccess) return "success";

  return "unknown";
}

/**
 * Extract file paths mentioned in session content.
 */
function extractFilePaths(content: string): string[] {
  const patterns = [
    // Common file patterns
    /[\w./\\-]+\.(ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|hpp|md|json|yaml|yml|toml|txt|css|scss|html)/gi,
    // src/ or test/ paths - generalized to be less opinionated but still useful
    // Matches path-like strings containing a slash
    /[\w.-]+[/\\][\w./\\-]+\.\w+/gi,
  ];

  const matches = new Set<string>();
  for (const pattern of patterns) {
    const found = content.match(pattern) || [];
    for (const f of found) {
      // Clean up and normalize
      const cleaned = f.replace(/^['"]+|['"]+$/g, "").replace(/\\+/g, "/");
      if (cleaned.length > 3 && cleaned.length < 200) {
        matches.add(cleaned);
      }
    }
  }

  return [...matches].slice(0, 20); // Limit to 20 files
}

/**
 * Extract first user message as task description.
 */
function extractFirstUserMessage(content: string): string | undefined {
  // Look for user message patterns
  const patterns = [
    // Structured exports delimit records with bracketed speaker or tool labels.
    /(?:^|\n)\[(?:user|human)\][ \t]+(.+?)(?=\r?\n\[[^\]\r\n]+\][ \t]|$)/is,
    /\*\*user\*\*:\s*(.+?)(?=\n\n|\n\*\*|$)/is,
    /\*\*human\*\*:\s*(.+?)(?=\n\n|\n\*\*|$)/is,
    /user:\s*(.+?)(?=\n\n|assistant:|$)/is,
  ];

  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (match && match[1]) {
      const task = match[1].trim().slice(0, 500);
      if (task.length > 10) return task;
    }
  }

  return undefined;
}

/**
 * Generate a brief summary from content without LLM.
 * Extracts key information from the session.
 */
function generateQuickSummary(content: string, task?: string): string {
  if (task && task.length > 20) {
    return `Session: ${task.slice(0, 200)}`;
  }

  // Extract first meaningful line
  const lines = content.split("\n").filter((l) => l.trim().length > 20);
  if (lines.length > 0) {
    return lines[0].slice(0, 200);
  }

  return "Coding session";
}

export interface DiarySourceOptions {
  raw?: boolean;
  metadata?: SessionMetadataHint;
  /** Additional local policy sources, such as an explicitly selected project. */
  policyWorkspaces?: readonly string[];
  /** CLI project settings are selected only after complete provenance is known. */
  selectConfig?: (metadata: SessionMetadataHint) => Promise<Config>;
}

const DIARY_SOURCE_MAX_BYTES = 50 * 1024 * 1024;

/** The raw command also accepts conversation/turns containers and JSON objects. */
function rawDiarySnapshot(content: string, sessionPath: string): CassRecordSnapshot {
  const extension = path.extname(sessionPath).toLowerCase();
  if (extension !== ".json" && extension !== ".jsonl") {
    // Archived JSON transcripts need the same privacy checks regardless of
    // their filename. Plain text can also contain structural metadata lines;
    // retain their provenance without discarding the surrounding conversation.
    let wholeJson = false;
    try {
      const parsed: unknown = JSON.parse(content);
      wholeJson = parsed !== null && typeof parsed === "object";
    } catch {
      // JSONL and ordinary text are handled below.
    }
    if (wholeJson) return rawDiarySnapshot(content, `${sessionPath}.json`);
    const lines = parseLocalSessionSnapshot(content, `${sessionPath}.jsonl`);
    if (lines.malformedLines === 0) return lines;
    if (/^\s*(?:\{|\[\s*(?:\{|\]))/u.test(content)) {
      throw new Error("Incomplete structured diary source; repair the transcript before generating a diary");
    }
    const [workspace, ...alternates] = sessionExportWorkspaces(lines);
    const agent = extractSessionAgent(lines.records ?? []);
    return { records: null, malformedLines: 0,
      ...(workspace || agent ? { metadata: { ...(workspace ? { workspace } : {}), ...(agent ? { agent } : {}) } } : {}),
      ...(alternates.length ? { additionalEnvelopeWorkspaces: alternates } : {}),
    };
  }
  const snapshot = parseLocalSessionSnapshot(content, sessionPath);
  if (snapshot.malformedLines > 0) {
    throw new Error("Incomplete JSONL diary source; repair every malformed record before generating a diary");
  }
  if (extension !== ".json" || snapshot.records !== null) return snapshot;
  let parsed: unknown;
  try { parsed = JSON.parse(content); }
  catch { throw new Error("Incomplete JSON diary source; repair the transcript before generating a diary"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a structured JSON diary source");
  }
  const envelope = parsed as Record<string, unknown>;
  const metadata = envelope._meta;
  if (envelope.truncated === true || (metadata && typeof metadata === "object" &&
      (metadata as Record<string, unknown>).truncated === true)) {
    throw new Error("Incomplete JSON diary source; truncated exports cannot establish source privacy");
  }
  const records: unknown[] = [envelope];
  for (const key of ["messages", "conversation", "turns"]) {
    const messages = envelope[key];
    if (messages === undefined) continue;
    if (!Array.isArray(messages) || !messages.every(record =>
      record !== null && typeof record === "object" && !Array.isArray(record))) {
      throw new Error("Incomplete JSON diary source; expected structured conversation records");
    }
    records.push(...messages);
  }
  return { records, malformedLines: 0 };
}

function diarySourceWorkspace(workspaces: string[]): string | undefined {
  if (workspaces.length === 0) return undefined;
  const roots = new Set(workspaces.map(resolveCheckoutRoot));
  if (roots.size > 1) {
    throw new Error("Diary transcript contains conflicting source projects; separate their evidence before generating a diary");
  }
  // Preserve the most specific recorded directory within the one source
  // checkout. The caller and an explicit selection never invent provenance.
  return workspaces.reduce((selected, workspace) => workspace.length > selected.length ? workspace : selected);
}

/**
 * Resolve every source policy from the complete image used for extraction.
 * Remote provenance comes only from the authorized export, never a local path.
 */
export async function prepareDiarySource(
  sessionPath: string,
  config: Config,
  options: DiarySourceOptions = {},
): Promise<{ sessionPath: string; sanitizedContent: string; metadata: SessionMetadataHint; config: Config }> {
  const remote = parseRemoteSessionReference(sessionPath.trim());
  const localWorkspaces = new Set<string>();
  const policyWorkspaces = new Set([normalizeWorkspacePath(process.cwd())]);
  for (const workspace of options.policyWorkspaces ?? []) {
    if (parseRemoteSessionReference(workspace)) throw new Error("Diary policy workspaces must be local directories");
    policyWorkspaces.add(normalizeWorkspacePath(workspace));
  }
  let rawContent: string | undefined;
  let localSnapshot: CassRecordSnapshot | undefined;
  let snapshot: CassRecordSnapshot;
  let metadata: SessionMetadataHint;
  let reference = sessionPath;
  if (remote) {
    if (options.raw) throw new Error("Remote sessions require an authorized cass export; omit --raw");
    reference = formatRemoteSessionReference(remote.host, remote.sessionPath);
    snapshot = await cassExportRecordSnapshot(
      reference, config.cassPath, undefined, config.cassExportTimeoutSeconds, config,
    );
    if (!snapshot.records?.length || snapshot.malformedLines > 0) {
      throw new Error(`Failed to export complete remote session records: ${reference}`);
    }
    let remoteWorkspace: string | undefined;
    for (const marker of sessionExportWorkspaces(snapshot)) {
      if (!path.posix.isAbsolute(marker) || marker.includes("\0") || marker.split("/").includes("..")) {
        throw new Error("Remote diary source has invalid workspace provenance");
      }
      const workspace = path.posix.normalize(marker).replace(/\/$/, "") || "/";
      if (remoteWorkspace && remoteWorkspace !== workspace && remoteWorkspace !== "/" && workspace !== "/" &&
          !workspace.startsWith(`${remoteWorkspace}/`) && !remoteWorkspace.startsWith(`${workspace}/`)) {
        throw new Error("Remote diary transcript contains conflicting source projects");
      }
      if (!remoteWorkspace || workspace.length > remoteWorkspace.length) remoteWorkspace = workspace;
    }
    metadata = {
      agent: snapshot.metadata?.agent ?? extractAgentFromPath(remote.sessionPath),
      ...(remoteWorkspace ? {
        workspace: formatRemoteSessionReference(remote.host, remoteWorkspace),
      } : {}),
    };
  } else {
    try {
      rawContent = await readBoundedFile(expandPath(sessionPath), DIARY_SOURCE_MAX_BYTES);
      localSnapshot = rawDiarySnapshot(rawContent, sessionPath);
    } catch (error: any) {
      // Indexed archives may outlive their original file. An unreadable or
      // malformed existing source is never permission to ignore its policy.
      if (options.raw || error?.code !== "ENOENT") throw error;
    }
    if (options.raw && rawContent === undefined) throw new Error("Diary source is unavailable");
    snapshot = options.raw ? localSnapshot! : await cassExportRecordSnapshot(
      sessionPath, config.cassPath, undefined, config.cassExportTimeoutSeconds, config,
      { localSnapshot: localSnapshot ?? { records: null, malformedLines: 0 } },
    );
    if (snapshot.malformedLines > 0) throw new Error("Incomplete diary export; repair the transcript before generating a diary");
    const structured = [".json", ".jsonl"].includes(path.extname(sessionPath).toLowerCase());
    if (structured && !snapshot.records) throw new Error("Failed to read a complete structured diary source");
    for (const source of [localSnapshot, snapshot]) {
      if (source) for (const workspace of sessionExportWorkspaces(source)) {
        localWorkspaces.add(normalizeWorkspacePath(workspace));
      }
    }
    if (options.metadata?.workspace) {
      if (parseRemoteSessionReference(options.metadata.workspace)) throw new Error("Local diary provenance cannot name a remote workspace");
      localWorkspaces.add(normalizeWorkspacePath(options.metadata.workspace));
    }
    metadata = {
      agent: options.metadata?.agent ?? localSnapshot?.metadata?.agent ?? extractSessionAgent(localSnapshot?.records ?? [])
        ?? snapshot.metadata?.agent ?? extractSessionAgent(snapshot.records ?? []),
      workspace: diarySourceWorkspace([...localWorkspaces]),
    };
    for (const workspace of localWorkspaces) policyWorkspaces.add(workspace);
  }

  let sourcePatterns: string[];
  try {
    sourcePatterns = (await Promise.all([...policyWorkspaces].map(workspace => loadSourceRedactions(workspace)))).flat();
  } catch {
    throw new Error("Cannot resolve privacy policy for every diary workspace; repair its configuration before retrying");
  }
  const selected = await options.selectConfig?.(metadata) ?? config;
  const policies = [getSanitizeConfig(config), getSanitizeConfig(selected)];
  const patterns = [...new Set([...policies.flatMap(policy => policy.extraPatterns), ...sourcePatterns]
    .map(pattern => pattern.trim()).filter(Boolean))];
  const compiled = compileExtraPatterns(patterns);
  if (compiled.length !== patterns.length) throw new Error("Invalid diary source redaction pattern; repair the policy before retrying");
  const effectiveConfig: Config = { ...selected, sanitization: {
    ...selected.sanitization,
    enabled: policies.some(policy => policy.enabled),
    extraPatterns: patterns,
  } };
  let sanitizedContent: string;
  if (options.raw || !snapshot.records) {
    if (rawContent === undefined) throw new Error("Diary source is unavailable");
    const ext = path.extname(sessionPath).toLowerCase();
    const formatted = [".jsonl", ".json", ".md", ".markdown"].includes(ext)
      ? formatRawSession(rawContent, ext) : rawContent;
    sanitizedContent = sanitize(formatted, { ...getSanitizeConfig(effectiveConfig), extraPatterns: compiled }, "learning");
  } else {
    sanitizedContent = formatSessionRecords(snapshot.records, effectiveConfig, { includeToolEvidence: true });
  }
  if (!sanitizedContent.trim()) throw new Error(`Session content is empty after sanitization: ${reference}`);
  return { sessionPath: reference, sanitizedContent, metadata, config: effectiveConfig };
}

/**
 * Generate diary entry WITHOUT LLM (fast extraction).
 * Uses heuristics to extract key information from session content.
 *
 * Use this for:
 * - Quick session processing
 * - Offline/local-only mode
 * - Reducing LLM costs
 * - Initial processing before full LLM extraction
 */
export async function generateDiaryFast(
  sessionPath: string,
  config: Config,
  hint?: SessionMetadataHint,
): Promise<DiaryEntry> {
  const source = await prepareDiarySource(sessionPath, config, { metadata: hint });
  const diary = buildFastDiary(source.sessionPath, source.sanitizedContent, source.metadata);
  return saveDiary(diary, source.config);
}

// --- Main Generator ---

function buildFastDiary(
  sessionPath: string,
  sanitizedContent: string,
  hint?: SessionMetadataHint,
): DiaryEntry {
  log(`Generating diary (fast mode) for ${sessionPath}...`);

  // 1. Extract Metadata
  const metadata = extractSessionMetadata(sessionPath, hint);

  // 2. Fast Extraction (no LLM)
  const task = extractFirstUserMessage(sanitizedContent);
  const outcome = inferOutcome(sanitizedContent);
  const filesChanged = extractFilePaths(sanitizedContent);
  const summary = generateQuickSummary(sanitizedContent, task);

  // 3. Assemble Entry
  const diary: DiaryEntry = {
    id: generateDiaryId(sessionPath, sanitizedContent), // Use content for deterministic ID
    sessionPath,
    timestamp: now(),
    agent: metadata.agent,
    workspace: metadata.workspace,
    status: outcome,
    statusSource: "heuristic",
    accomplishments: task ? [task.slice(0, 200)] : [],
    decisions: [],
    challenges: [],
    preferences: [],
    keyLearnings: summary ? [summary] : [],
    tags: filesChanged.slice(0, 5).map((f) => path.basename(f)),
    searchAnchors: extractKeywords(summary + " " + (task || "")),
    relatedSessions: [],
  };

  return diary;
}

const LenientDiaryExtractionSchema = DiaryEntrySchema.omit({
  id: true,
  sessionPath: true,
  timestamp: true,
  agent: true,
  statusSource: true,
  relatedSessions: true,
  searchAnchors: true,
  sourcePolicyWorkspaces: true,
  recording: true,
});

/**
 * The diary fields in the form OpenAI strict structured outputs accept (#44):
 * every property required, no defaults, no extra keys; exactly the keys
 * PROMPTS.diary asks for.
 * The lenient schema's optional and defaulted fields left only `status` in
 * `required`, and OpenAI rejected every diary request with HTTP 400.
 */
export const StrictDiaryExtractionSchema = z
  .object({
    status: SessionStatusEnum,
    accomplishments: z.array(z.string()),
    decisions: z.array(z.string()),
    challenges: z.array(z.string()),
    preferences: z.array(z.string()),
    keyLearnings: z.array(z.string()),
    tags: z.array(z.string()),
  })
  .strict();

/** What the diary takes from the LLM, whichever schema produced it. */
export interface DiaryExtraction {
  duration?: number | null;
  status: SessionStatus;
  accomplishments: string[];
  decisions: string[];
  challenges: string[];
  preferences: string[];
  keyLearnings: string[];
  tags: string[];
}

/**
 * The LLM-facing diary schema for this config: the strict one only where strict
 * json_schema is sent (provider openai without the JSON-mode fallback, #47).
 * Elsewhere, the CLI provider above all, the model may omit fields (#54), so
 * the lenient schema with its defaults stays.
 */
export function diaryExtractionSchema(
  config: Pick<Config, "provider" | "disableStructuredOutputs">,
): z.ZodType<DiaryExtraction> {
  if (config.provider === "openai" && !config.disableStructuredOutputs) {
    return StrictDiaryExtractionSchema;
  }
  return LenientDiaryExtractionSchema;
}

export async function generateDiaryFromContent(
  sessionPath: string,
  sanitizedContent: string,
  config: Config,
  options: DiaryGenerationOptions = {},
): Promise<DiaryEntry> {
  if (!sanitizedContent || sanitizedContent.trim().length === 0) {
    throw new Error(`Session content is empty after sanitization: ${sessionPath}`);
  }

  // Fast path when LLMs are disabled or unavailable
  if (process.env.CASS_MEMORY_LLM === "none") {
    const diary = buildFastDiary(sessionPath, sanitizedContent, options);
    return options.persist === false ? sanitizeDiaryContent(diary, config) : saveDiary(diary, config);
  }

  log(`Generating diary for ${sessionPath}...`);

  const verification = verifySanitization(sanitizedContent);
  if (verification.containsPotentialSecrets) {
    warn(
      `[Diary] Potential secrets detected after sanitization in ${sessionPath}: ${verification.warnings.join(", ")}`,
    );
  }

  // 1. Extract Metadata
  const metadata = extractSessionMetadata(sessionPath, options);

  // 2. LLM Extraction
  // `agent` is derived from the session path by extractSessionMetadata() and
  // always overwritten on the assembled diary below — so we omit it from the
  // LLM-facing schema rather than requiring the model to emit it. The CLI
  // provider can't force structured output (it has no equivalent to
  // generateObject's tool-schema enforcement), and PROMPTS.diary's schema block
  // never asks for `agent`, so a required `agent` field made every CLI diary
  // extraction fail Zod validation with `path:["agent"], "Required"` (#54).
  // Same class of fix as the `duration: null` injection in #53.
  // Resolve the schema for each provider attempt, including runtime failover
  // from a permissive provider to OpenAI's strict output contract.
  const extracted = await extractDiary(
    diaryExtractionSchema,
    sanitizedContent,
    { ...metadata, sessionPath },
    config,
  );

  // 3. Assemble Entry
  const diary: DiaryEntry = {
    id: generateDiaryId(sessionPath, sanitizedContent), // Use content for deterministic ID
    sessionPath,
    timestamp: now(),
    agent: metadata.agent,
    workspace: metadata.workspace,
    // Normalize null -> undefined: the schema now accepts `duration: null` from
    // OpenAI-compatible providers (#53), but downstream consumers expect number|undefined.
    duration: extracted.duration ?? undefined,
    status: extracted.status,
    statusSource: "model",
    accomplishments: extracted.accomplishments || [],
    decisions: extracted.decisions || [],
    challenges: extracted.challenges || [],
    preferences: extracted.preferences || [],
    keyLearnings: extracted.keyLearnings || [],
    tags: extracted.tags || [],
    searchAnchors: [],
    relatedSessions: [],
  };

  const safeDiary = sanitizeDiaryContent(diary, config);
  const anchorText = [...safeDiary.keyLearnings, ...safeDiary.challenges].join(" ");
  safeDiary.searchAnchors = extractKeywords(anchorText);

  // 4. Enrich (Cross-Agent)
  const enrichedDiary = await enrichWithRelatedSessions(safeDiary, config);

  // 5. Save
  return options.persist === false ? sanitizeDiaryContent(enrichedDiary, config) : saveDiary(enrichedDiary, config);
}

export async function generateDiary(
  sessionPath: string,
  config: Config,
  hint?: SessionMetadataHint,
): Promise<DiaryEntry> {
  const source = await prepareDiarySource(sessionPath, config, { metadata: hint });
  return generateDiaryFromContent(source.sessionPath, source.sanitizedContent, source.config, source.metadata);
}

// --- Persistence ---

/** Keep source identities intact for later policy lookup; redact derived text. */
function sanitizeDiaryContent(diary: DiaryEntry, config: Config): DiaryEntry {
  const sanitization = getSanitizeConfig(config);
  const compiled = compileExtraPatterns(sanitization.extraPatterns);
  const redact = (text: string) => sanitize(text, { ...sanitization, extraPatterns: compiled }, "learning");
  return redactDiaryContent(diary, redact);
}

function redactDiaryContent(diary: DiaryEntry, redact: (text: string) => string): DiaryEntry {
  return {
    ...diary,
    accomplishments: diary.accomplishments.map(redact),
    decisions: diary.decisions.map(redact),
    challenges: diary.challenges.map(redact),
    preferences: diary.preferences.map(redact),
    keyLearnings: diary.keyLearnings.map(redact),
    tags: diary.tags.map(redact),
    searchAnchors: diary.searchAnchors.map(redact),
    relatedSessions: diary.relatedSessions.map(related => ({ ...related, snippet: redact(related.snippet) })),
  };
}

export async function saveDiary(diary: DiaryEntry, config: Config): Promise<DiaryEntry> {
  const safeDiary = sanitizeDiaryContent(diary, config);
  const diaryPath = path.join(expandPath(config.diaryDir), `${safeDiary.id}.json`);
  await atomicWrite(diaryPath, JSON.stringify(safeDiary, null, 2));
  log(`Saved diary to ${diaryPath}`);
  return safeDiary;
}

export const DIARY_RECORD_LIMITS = Object.freeze({
  maxBytes: 128 * 1024,
  maxTotalChars: 40_000,
  maxItemsPerSection: 100,
  maxItemChars: 4000,
  maxAgentChars: 128,
  maxTags: 32,
  maxTagChars: 128,
});

type DiaryRecordErrorCode = "INVALID_INPUT" | "WORKSPACE_MISMATCH" | "SOURCE_POLICY_UNAVAILABLE"
  | "IDENTITY_MISMATCH" | "READ_FAILED" | "WRITE_FAILED";

export class DiaryRecordError extends Error {
  constructor(
    readonly code: DiaryRecordErrorCode,
    message: string,
    readonly persistence: "unchanged" | "unknown" = "unchanged",
  ) {
    super(message);
    this.name = "DiaryRecordError";
  }
}

const diaryRecordText = (max: number) => z.string().min(1).max(max)
  .refine(value => value.trim().length > 0 && !value.includes("\0"));
const diaryRecordSection = z.array(diaryRecordText(DIARY_RECORD_LIMITS.maxItemChars))
  .max(DIARY_RECORD_LIMITS.maxItemsPerSection).default([]);
const DiaryRecordInputSchema = z.object({
  agent: diaryRecordText(DIARY_RECORD_LIMITS.maxAgentChars).default("unknown"),
  status: SessionStatusEnum.default("unknown"),
  accomplishments: diaryRecordSection,
  decisions: diaryRecordSection,
  challenges: diaryRecordSection,
  preferences: diaryRecordSection,
  keyLearnings: diaryRecordSection,
  tags: z.array(diaryRecordText(DIARY_RECORD_LIMITS.maxTagChars)).max(DIARY_RECORD_LIMITS.maxTags).default([]),
}).strict().superRefine((value, context) => {
  if (!DIARY_SECTIONS.some(section => value[section].length > 0)) {
    context.addIssue({ code: "custom", message: "A diary needs at least one narrative observation" });
  }
  if (Object.values(value).flat().reduce((sum, text) => sum + text.length, 0) > DIARY_RECORD_LIMITS.maxTotalChars) {
    context.addIssue({ code: "custom", message: "Diary text exceeds the total character budget" });
  }
});
const DiaryRecordOptionsSchema = z.object({
  session: diaryRecordText(4096),
  workspace: diaryRecordText(4096).optional(),
  dryRun: z.boolean().default(false),
}).strict();

export interface RecordDiaryOptions {
  session: string;
  workspace?: string;
  dryRun?: boolean;
}

export interface RecordDiaryResult {
  success: true;
  action: "created" | "existing" | "preview";
  dryRun: boolean;
  diaryId: string;
  diary: DiaryDisplayEntry;
}

/** Resolve only local provenance and policy; recording never exports or extracts a transcript. */
async function prepareDiaryRecording(flags: z.infer<typeof DiaryRecordOptionsSchema>, retained: readonly string[] = []) {
  let workspace: string;
  let sessionPath: string;
  try {
    for (const value of [flags.workspace, flags.session]) {
      if (value && (/^[a-z][a-z\d+.-]*:\/\//i.test(value.trim()) || parseRemoteSessionReference(value.trim()) ||
          (path.win32.isAbsolute(value) && !path.isAbsolute(value)))) throw new Error();
    }
    workspace = normalizeWorkspacePath(flags.workspace ?? process.cwd());
    if (!(await fs.stat(workspace)).isDirectory()) throw new Error();
    sessionPath = normalizeWorkspacePath(canonicalStoragePath(path.resolve(workspace, expandPath(flags.session.trim()))));
  } catch {
    throw new DiaryRecordError("INVALID_INPUT", "Use an existing local workspace and an explicit local session path.");
  }
  const root = resolveCheckoutRoot(workspace);
  let recorded: string[] = [];
  try {
    const raw = await readBoundedFile(sessionPath, DIARY_SOURCE_MAX_BYTES, { privateFile: true });
    recorded = sessionExportWorkspaces(rawDiarySnapshot(raw, sessionPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new DiaryRecordError("READ_FAILED", "The local session metadata could not be read completely and safely.");
    }
  }
  if (recorded.some(source => !path.isAbsolute(source) || resolveCheckoutRoot(source) !== root)) {
    throw new DiaryRecordError("WORKSPACE_MISMATCH", "Recorded session metadata belongs to a different local checkout.");
  }
  const sources = [...new Set([process.cwd(), workspace, root, ...recorded, ...retained].map(normalizeWorkspacePath))];
  if (sources.length > MAX_HISTORY_POLICY_WORKSPACES || sources.some(source => source.length > 4096)) {
    throw new DiaryRecordError("SOURCE_POLICY_UNAVAILABLE", "The diary has too many source policy addresses to retain safely.");
  }
  try {
    const config = await loadConfig({}, { cwd: workspace });
    const probe = DiaryEntrySchema.parse({ id: "recording", sessionPath, workspace: root,
      timestamp: now(), agent: "unknown", status: "unknown", sourcePolicyWorkspaces: sources });
    const addresses = new Map(sources.map(source => [source, source]));
    const policy = await createDiaryPolicyResolver(config, workspace).policyFor(probe, addresses);
    const sourcePolicyWorkspaces = [...new Set([...sources, ...addresses.values()])].sort();
    if (sourcePolicyWorkspaces.length > MAX_HISTORY_POLICY_WORKSPACES) throw new Error();
    return { workspace, root, sessionPath, config, policy, sourcePolicyWorkspaces };
  } catch {
    throw new DiaryRecordError("SOURCE_POLICY_UNAVAILABLE", "The complete current source privacy policy could not be verified.");
  }
}

function recordedDiaryHash(diary: DiaryEntry): string {
  return createHash("sha256").update(JSON.stringify([
    diary.id, diary.sessionPath, diary.timestamp, diary.agent, diary.workspace ?? null, diary.duration ?? null,
    diary.status, diary.statusSource ?? null, ...DIARY_SECTIONS.map(section => diary[section]),
    diary.tags, diary.searchAnchors, diary.relatedSessions, diary.sourcePolicyWorkspaces ?? [],
  ])).digest("hex");
}

/** Save an agent's complete observations without promoting them to rules or evidence. */
export async function recordDiary(input: unknown, options: RecordDiaryOptions): Promise<RecordDiaryResult> {
  let fields: z.infer<typeof DiaryRecordInputSchema>;
  let flags: z.infer<typeof DiaryRecordOptionsSchema>;
  let suppliedAgent: string;
  try {
    assertInputLimits(input, { maxBytes: DIARY_RECORD_LIMITS.maxBytes, maxArrayLength: 100,
      maxObjectKeys: 8, maxDepth: 2, maxNodes: 1024 }, "diary input");
    fields = DiaryRecordInputSchema.parse(input);
    assertTextSize(JSON.stringify(input), DIARY_RECORD_LIMITS.maxBytes, "diary input");
    flags = DiaryRecordOptionsSchema.parse(options);
    suppliedAgent = fields.agent;
    fields.agent = canonicalAgentName(fields.agent);
  } catch {
    throw new DiaryRecordError("INVALID_INPUT", "Use bounded agent/status fields and narrative string arrays; include at least one observation and an explicit session path.");
  }

  return withoutRawDiagnostics(() => withFreshWorkspaceCache(async () => {
    const initial = await prepareDiaryRecording(flags);
    const inputHash = createHash("sha256").update(JSON.stringify([1, initial.root, initial.sessionPath, fields])).digest("hex");
    const id = `diary-agent-${inputHash.slice(0, 32)}-${inputHash.slice(32)}`;
    const storagePath = (config: Config) => canonicalStoragePath(path.join(expandPath(config.diaryDir), `${id}.json`));
    let target: string;
    try { target = storagePath(initial.config); }
    catch { throw new DiaryRecordError("WRITE_FAILED", "The diary storage directory could not be resolved safely."); }

    const perform = async (): Promise<RecordDiaryResult> => {
      let previous: DiaryEntry | undefined;
      try {
        previous = DiaryEntrySchema.parse(JSON.parse(await readBoundedFile(target, DIARY_READ_MAX_BYTES, { privateFile: true })));
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw new DiaryRecordError("READ_FAILED", "The existing saved diary cannot be read safely; it was not replaced.");
        }
      }
      if (previous && (previous.id !== id || previous.sessionPath !== initial.sessionPath ||
          previous.workspace !== initial.root || previous.statusSource !== "agent" ||
          !previous.recording || previous.recording.inputHash !== inputHash ||
          previous.recording.contentHash !== recordedDiaryHash(previous) || previous.relatedSessions.length > 0)) {
        throw new DiaryRecordError("IDENTITY_MISMATCH", "The saved observation does not match this recording; it was not replaced.");
      }
      // Recheck provenance and privacy after acquiring the write lock, and
      // retain original caller policies when a retry comes from elsewhere.
      const current = await prepareDiaryRecording(flags, previous?.sourcePolicyWorkspaces);
      if (current.root !== initial.root || current.sessionPath !== initial.sessionPath || storagePath(current.config) !== target) {
        throw new DiaryRecordError("IDENTITY_MISMATCH", "The selected source or diary storage changed; repeat the recording request.");
      }
      const clean = (text: string) => sanitize(text, current.policy);
      const cleanLearning = (text: string) => sanitize(text, current.policy, "learning");
      if ([id, flags.workspace, current.workspace, current.root, flags.session, current.sessionPath, suppliedAgent, fields.agent]
        .some(value => value !== undefined && cleanLearning(value) !== value)) {
        throw new DiaryRecordError("SOURCE_POLICY_UNAVAILABLE", "The recording's source or agent identifiers are protected by source privacy.");
      }

      let diary = previous;
      if (!diary) {
        diary = redactDiaryContent({ ...fields, id, sessionPath: current.sessionPath, workspace: current.root,
          timestamp: now(), statusSource: "agent", relatedSessions: [], searchAnchors: [],
          sourcePolicyWorkspaces: current.sourcePolicyWorkspaces }, cleanLearning);
        diary.searchAnchors = extractKeywords(DIARY_SECTIONS.flatMap(section => diary![section]).join(" "), 32)
          .map(term => cleanLearning(truncate(term, DIARY_RECORD_LIMITS.maxTagChars)));
        diary.recording = { version: 1, inputHash, contentHash: recordedDiaryHash(diary) };
      }
      const { sourcePolicyWorkspaces: _addresses, recording: _recording, ...visible } = redactDiaryContent(diary, clean);
      const display: DiaryDisplayEntry = {
        ...visible, id: clean(diary.id), sessionPath: clean(diary.sessionPath), workspace: clean(diary.workspace!),
        agent: clean(diary.agent), timestamp: clean(diary.timestamp), status: clean(diary.status),
        statusSource: clean(diary.statusSource!),
      };
      const characters = [...DIARY_SECTIONS, "tags", "searchAnchors"]
        .reduce((sum, section) => sum + display[section as typeof DIARY_SECTIONS[number] | "tags" | "searchAnchors"]
          .reduce((count, text) => count + text.length, 0), 0);
      const serialized = JSON.stringify(diary, null, 2);
      if (characters > DIARY_READ_MAX_CHARS || Buffer.byteLength(serialized) > DIARY_READ_MAX_BYTES) {
        throw new DiaryRecordError("INVALID_INPUT", "The recorded diary exceeds its bounded storage or display budget after sanitization.");
      }
      // Construct the complete safe response before publication. Any failure
      // after publication begins is explicitly uncertain and safe to retry.
      const result: RecordDiaryResult = { success: true, action: previous ? "existing" : flags.dryRun ? "preview" : "created",
        dryRun: flags.dryRun, diaryId: id, diary: display };
      if (!previous && !flags.dryRun) {
        try { await atomicWrite(target, serialized); }
        catch { throw new DiaryRecordError("WRITE_FAILED", "The diary write could not be confirmed; retry the same recording to recover its exact ID.", "unknown"); }
      } else if (previous && !flags.dryRun) {
        try {
          // A prior rename may have succeeded before its directory flush.
          // Confirm durability without replacing bytes or changing timestamp.
          const file = await fs.open(target, "r");
          try { await file.sync(); } finally { await file.close(); }
          await ensureDurableDirectory(path.dirname(target));
        } catch {
          throw new DiaryRecordError("WRITE_FAILED", "The saved diary's durability could not be confirmed; retry the same recording.", "unknown");
        }
      }
      return result;
    };
    if (flags.dryRun) return perform();
    try { return await withLock(target, perform); }
    catch (error) {
      if (error instanceof DiaryRecordError) throw error;
      throw new DiaryRecordError("WRITE_FAILED", "The diary recording could not be confirmed; retry the same request.", "unknown");
    }
  }));
}

/**
 * Locate a diary entry by session path.
 *
 * Returns the first diary whose sessionPath matches the provided path
 * (after resolving local paths or canonicalizing remote references). Returns null if none found or
 * if the diary directory is missing/unreadable.
 */
export async function findDiaryBySession(
  sessionPath: string,
  diaryDir: string,
): Promise<DiaryEntry | null> {
  return (await findDiariesBySessions([sessionPath], diaryDir)).get(sessionPath) ?? null;
}

/** Resolve a request's provenance together, reading each ledger and fallback directory once. */
export async function findDiariesBySessions(
  sessionPaths: readonly string[],
  diaryDir: string,
): Promise<Map<string, DiaryEntry>> {
  const result = new Map<string, DiaryEntry>();
  if (sessionPaths.length === 0) return result;
  try {
    const base = path.resolve(expandPath(diaryDir));
    const identity = (sessionPath: string, relativeTo: string): string | undefined => {
      try {
        const ref = sessionPath.trim();
        if (!ref) return undefined;
        const remote = parseRemoteSessionReference(ref);
        return remote ? formatRemoteSessionReference(remote.host, remote.sessionPath)
          : path.resolve(relativeTo, expandPath(ref));
      } catch {
        // A malformed remote reference must never become a local pathname.
        return undefined;
      }
    };
    const targets = new Map<string, string>();
    for (const sessionPath of sessionPaths) {
      const target = identity(sessionPath, base);
      if (target) targets.set(sessionPath, target);
    }
    const uniqueTargets = new Set(targets.values());
    const found = new Map<string, DiaryEntry>();
    if (uniqueTargets.size === 0) return result;

    // Optimization: Check processed logs (global AND workspaces) to avoid scanning thousands of files
    try {
      const { getProcessedLogPath, ProcessedLog } = await import("./tracking.js");
      const globalLogPath = getProcessedLogPath();
      const reflectionsDir = path.dirname(globalLogPath);
      const files = await fs.readdir(reflectionsDir).catch(() => [] as string[]);
      const logs = [globalLogPath, ...files
        .filter(file => file.endsWith(".processed.log") && file !== "global.processed.log")
        .map(file => path.join(reflectionsDir, file))];
      const indexed = new Map<string, string | undefined>();
      for (const logPath of logs) {
        const ledger = new ProcessedLog(logPath);
        await ledger.load();
        for (const target of uniqueTargets) {
          if (indexed.has(target)) continue;
          const entry = ledger.get(target);
          if (entry) indexed.set(target, entry.diaryId);
        }
        if (indexed.size === uniqueTargets.size) break;
      }
      const loadedIds = new Map<string, DiaryEntry | null>();
      for (const [target, id] of indexed) {
        if (!id || /[/\\]/.test(id)) continue;
        if (!loadedIds.has(id)) {
          const filename = id.endsWith(".json") ? id : `${id}.json`;
          loadedIds.set(id, await loadDiary(path.join(base, filename), { diaryDir } as Config));
        }
        const diary = loadedIds.get(id);
        // A stale/mismatched index is not evidence that this diary belongs to the rule.
        if (diary && identity(diary.sessionPath, process.cwd()) === target) found.set(target, diary);
      }
    } catch {
      // Ignore index errors, fall back to scan
    }

    if (found.size < uniqueTargets.size) {
      for (const diary of await loadAllDiaries(diaryDir, 10000)) {
        const target = identity(diary.sessionPath, process.cwd());
        if (target && uniqueTargets.has(target) && !found.has(target)) found.set(target, diary);
        if (found.size === uniqueTargets.size) break;
      }
    }
    for (const [source, target] of targets) {
      const diary = found.get(target);
      if (diary) result.set(source, diary);
    }
  } catch (err: any) {
    warn(`Failed to find source diaries: ${err.message}`);
  }
  return result;
}

export async function loadDiary(idOrPath: string, config: Config): Promise<DiaryEntry | null> {
  let fullPath = idOrPath;
  const looksLikePath =
    idOrPath.endsWith(".json") ||
    idOrPath.includes("/") ||
    idOrPath.includes("\\") ||
    path.isAbsolute(idOrPath) ||
    path.win32.isAbsolute(idOrPath);

  if (!looksLikePath) {
    fullPath = path.join(expandPath(config.diaryDir), `${idOrPath}.json`);
  }

  if (!(await fs.stat(fullPath).catch(() => null))) return null;

  try {
    const content = await fs.readFile(fullPath, "utf-8");
    const json = JSON.parse(content);
    return DiaryEntrySchema.parse(json);
  } catch (err: any) {
    logError(`Failed to load diary ${fullPath}: ${err.message}`);
    return null;
  }
}

/** Resolve all local policies once per request. A diary can combine evidence
 * from its recorded project, a moved transcript, and related sessions. */
export function createDiaryPolicyResolver(config: Config, workspace?: string) {
  const sanitization = getSanitizeConfig(config);
  const failure = "Diary resource unavailable: source sanitization policy could not be verified";
  const compile = (raw: Array<string | RegExp>) => {
    const patterns = [...new Set(raw.map(p => typeof p === "string" ? p.trim() : p))].filter(Boolean);
    const compiled = compileExtraPatterns(patterns);
    if (compiled.length !== patterns.length) throw new Error(failure);
    return compiled;
  };
  const current = sanitization.enabled ? compile(sanitization.extraPatterns ?? []) : [];
  const sourcePolicies = new Map<string, { patterns: RegExp[]; addresses: Map<string, string> }>();
  const sessionWorkspaces = new Map<string, string | undefined>();
  const recordedWorkspace = (session: string) => {
    if (parseRemoteSessionReference(session)) return undefined;
    const localPath = expandPath(session);
    if (!path.isAbsolute(localPath)) return undefined;
    if (!sessionWorkspaces.has(localPath)) sessionWorkspaces.set(localPath, readSessionWorkspace(localPath));
    return sessionWorkspaces.get(localPath);
  };
  const policyFor = async (
    diary: DiaryEntry,
    addresses?: Map<string, string>,
    contextPolicyWorkspaces: readonly string[] = [],
  ): Promise<DisplayPolicy> => {
    if (!sanitization.enabled) return sanitization;
    const sources = new Set([process.cwd(), workspace, diary.workspace, recordedWorkspace(diary.sessionPath),
      ...(diary.sourcePolicyWorkspaces ?? []), ...contextPolicyWorkspaces]);
    for (const related of diary.relatedSessions) {
      if (related.origin?.kind !== "remote") sources.add(recordedWorkspace(related.sessionPath));
    }
    const patterns = [...current];
    for (const source of sources) {
      if (!source || parseRemoteSessionReference(source)) continue;
      try {
        let cached = sourcePolicies.get(source);
        if (!cached) {
          const sourceAddresses = new Map<string, string>();
          const patterns = compile(await loadSourceRedactions(source, sourceAddresses));
          cached = { patterns, addresses: sourceAddresses };
          sourcePolicies.set(source, cached);
        }
        patterns.push(...cached.patterns);
        for (const [supplied, physical] of cached.addresses) addresses?.set(supplied, physical);
      } catch {
        throw new Error(failure);
      }
    }
    return { ...sanitization, extraPatterns: patterns };
  };
  return { recordedWorkspace, policyFor };
}

// Bound concurrent filesystem calls even on large, long-lived diary stores.
async function recentDiaryFiles(directory: string) {
  const names = (await fs.readdir(directory)).filter(name => name.endsWith(".json"));
  const files: { name: string; mtime: number; size: number }[] = [];
  for (let start = 0; start < names.length; start += 32) {
    await Promise.all(names.slice(start, start + 32).map(async name => {
      const stats = await fs.stat(path.join(directory, name)).catch(() => null);
      if (stats?.isFile()) files.push({ name, mtime: stats.mtimeMs, size: stats.size });
    }));
  }
  return files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
}

const DIARY_SECTIONS = ["keyLearnings", "decisions", "challenges", "accomplishments", "preferences"] as const;

export interface DiaryHit {
  kind: "diary";
  diaryId: string;
  storageKey: string;
  diaryPolicyWorkspaces: Array<string | { sha256: string }> | null;
  timestamp: string;
  agent: string;
  status: SessionStatus;
  section: typeof DIARY_SECTIONS[number];
  snippet: string;
  score: number;
}

export const DIARY_READ_MAX_CHARS = 50_000;
const DIARY_READ_MAX_BYTES = 512 * 1024;
const DIARY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/;
const diaryStorageKey = (name: string) => createHash("sha256").update(name).digest("hex");

export type DiaryDisplayEntry = Omit<DiaryEntry, "status" | "statusSource" | "sourcePolicyWorkspaces" | "recording"> & {
  status: string;
  statusSource?: string;
};

type DiaryReadFailure = "INVALID_INPUT" | "NOT_FOUND" | "READ_FAILED" | "IDENTITY_MISMATCH" | "AMBIGUOUS_ID"
  | "WORKSPACE_MISMATCH" | "SOURCE_POLICY_UNAVAILABLE";

export type DiaryReadResult = {
  success: true;
  kind: "diary_summary";
  diary: DiaryDisplayEntry;
  truncated: boolean;
  truncation: {
    maxChars: number;
    totalChars: number;
    returnedChars: number;
    omittedItems: number;
    truncatedFields: string[];
  };
} | {
  success: false;
  degraded: { reason: DiaryReadFailure; message: string; suggestedFix: string[]; retryable: false };
};

function diaryReadFailure(reason: DiaryReadFailure): DiaryReadResult {
  const messages: Record<DiaryReadFailure, string> = {
    INVALID_INPUT: "Use an exact diary ID, a local workspace, and maxChars from 1 to 50000.",
    NOT_FOUND: "The requested saved diary was not found.",
    READ_FAILED: "The saved diary could not be read safely or is not a valid bounded summary.",
    IDENTITY_MISMATCH: "The saved diary does not match the requested observation. Repeat the diary search.",
    AMBIGUOUS_ID: "Several saved summaries use this diary ID. Repeat the diary search and pass its complete hit.",
    WORKSPACE_MISMATCH: "The saved diary does not belong unambiguously to the selected local checkout.",
    SOURCE_POLICY_UNAVAILABLE: "The diary's complete source privacy policy or requested selectors could not be verified safely.",
  };
  return { success: false, degraded: {
    reason, message: messages[reason], retryable: false,
    suggestedFix: ["Repeat the diary search in its original workspace and pass the complete returned hit.",
      "Provide the original source directories when a protected hit needs policy workspaces.",
      "Check diary storage and source sanitization configuration if the summary remains unavailable."],
  } };
}

/** A saved summary is local working memory, never an original archive message. */
export async function readDiaryEntry(
  diaryId: string,
  config: Config,
  options: {
    workspace: string;
    maxChars?: number;
    sessionPath?: string;
    timestamp?: string;
    storageKey?: string;
    /** Presence selects saved-hit reopening; missing or unresolvable provenance fails closed. */
    policyBindings?: unknown;
    /** Resolve opaque source-policy hashes without exposing those directories in a hit. */
    policyWorkspaces?: readonly string[];
  },
): Promise<DiaryReadResult> {
  const validSelector = (value: unknown, max = 4096): value is string =>
    typeof value === "string" && value.trim().length > 0 && value.length <= max && !value.includes("\0");
  if (typeof diaryId !== "string" || !DIARY_ID.test(diaryId) ||
      !options || typeof options !== "object" || Array.isArray(options) ||
      !validSelector(options.workspace) ||
      (options.policyWorkspaces !== undefined && (!Array.isArray(options.policyWorkspaces) ||
        options.policyWorkspaces.length > MAX_HISTORY_POLICY_WORKSPACES ||
        !options.policyWorkspaces.every(value => validSelector(value) &&
          !/^[a-z][a-z\d+.-]*:\/\//i.test(value.trim()) && !parseRemoteSessionReference(value)))) ||
      (options.storageKey !== undefined && (typeof options.storageKey !== "string" || !/^[a-f0-9]{64}$/.test(options.storageKey))) ||
      (options.sessionPath !== undefined && !validSelector(options.sessionPath)) ||
      (options.timestamp !== undefined && (!validSelector(options.timestamp, 64) || !Number.isFinite(Date.parse(options.timestamp))))) {
    return diaryReadFailure("INVALID_INPUT");
  }
  const maxChars = options.maxChars === undefined ? 20_000 : options.maxChars;
  if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > DIARY_READ_MAX_CHARS) {
    return diaryReadFailure("INVALID_INPUT");
  }
  let workspace: string;
  try {
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(options.workspace.trim()) ||
        parseRemoteSessionReference(options.workspace) ||
        (options.sessionPath !== undefined && parseRemoteSessionReference(options.sessionPath))) {
      return diaryReadFailure("INVALID_INPUT");
    }
    workspace = path.resolve(expandPath(options.workspace.trim()));
  } catch {
    return diaryReadFailure("INVALID_INPUT");
  }
  let policyBindings: z.infer<typeof HistoryPolicyWorkspacesSchema> | undefined;
  if (Object.hasOwn(options, "policyBindings")) {
    if (!Array.isArray(options.policyBindings) || !options.policyBindings.length ||
        options.policyBindings.length > MAX_HISTORY_POLICY_WORKSPACES) {
      return diaryReadFailure("SOURCE_POLICY_UNAVAILABLE");
    }
    const parsed = HistoryPolicyWorkspacesSchema.safeParse(options.policyBindings);
    if (!parsed.success || parsed.data.some(binding => typeof binding === "string" && !path.isAbsolute(binding))) {
      return diaryReadFailure("SOURCE_POLICY_UNAVAILABLE");
    }
    policyBindings = parsed.data;
  } else if (options.policyWorkspaces !== undefined) {
    return diaryReadFailure("INVALID_INPUT");
  }

  let diary: DiaryEntry;
  try {
    const directory = expandPath(config.diaryDir);
    let filename = `${diaryId}.json`;
    if (options.storageKey !== undefined) {
      // Opaque keys identify only basenames already in this configured store.
      // An old hit can reopen in a large store without scanning every summary.
      const matches = (await fs.readdir(directory)).filter(name => name.endsWith(".json") && diaryStorageKey(name) === options.storageKey);
      if (!matches.length) return diaryReadFailure("NOT_FOUND");
      if (matches.length !== 1) return diaryReadFailure("AMBIGUOUS_ID");
      filename = matches[0];
    }
    let raw: string | undefined;
    try {
      raw = await readBoundedFile(path.join(directory, filename), DIARY_READ_MAX_BYTES, { privateFile: true });
    } catch (error) {
      if (options.storageKey !== undefined || (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    if (raw !== undefined) {
      diary = DiaryEntrySchema.parse(JSON.parse(raw));
    } else {
      // Legacy imports may use timestamp filenames. Only an absent canonical
      // file permits a bounded exact-ID scan; never pick an arbitrary duplicate.
      const names = (await fs.readdir(directory)).filter(name => name.endsWith(".json"));
      if (names.length > 512) return diaryReadFailure("READ_FAILED");
      let remainingBytes = 8 * 1024 * 1024;
      let match: DiaryEntry | undefined;
      for (const name of names) {
        const content = await readBoundedFile(path.join(directory, name), Math.min(remainingBytes, DIARY_READ_MAX_BYTES), { privateFile: true });
        remainingBytes -= Buffer.byteLength(content);
        let candidate: unknown;
        try { candidate = JSON.parse(content); } catch { continue; }
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || (candidate as { id?: unknown }).id !== diaryId) continue;
        const parsed = DiaryEntrySchema.safeParse(candidate);
        if (!parsed.success) return diaryReadFailure("READ_FAILED");
        if (match) return diaryReadFailure("AMBIGUOUS_ID");
        match = parsed.data;
      }
      if (!match) return diaryReadFailure("NOT_FOUND");
      diary = match;
    }
  } catch (error) {
    return diaryReadFailure((error as NodeJS.ErrnoException)?.code === "ENOENT" ? "NOT_FOUND" : "READ_FAILED");
  }
  if (diary.id !== diaryId || (options.sessionPath !== undefined && diary.sessionPath !== options.sessionPath) ||
      (options.timestamp !== undefined && diary.timestamp !== options.timestamp)) {
    return diaryReadFailure("IDENTITY_MISMATCH");
  }
  if (!validSelector(diary.sessionPath) || !validSelector(diary.timestamp, 64) ||
      !Number.isFinite(Date.parse(diary.timestamp)) || !validSelector(diary.agent, 128) ||
      (diary.workspace !== undefined && !validSelector(diary.workspace)) || diary.relatedSessions.length > 128) {
    return diaryReadFailure("READ_FAILED");
  }

  let clean: (value: string) => string;
  try {
    if (parseRemoteSessionReference(diary.sessionPath)) return diaryReadFailure("WORKSPACE_MISMATCH");
    const { recordedWorkspace, policyFor } = createDiaryPolicyResolver(config, workspace);
    const owners = [diary.workspace, recordedWorkspace(diary.sessionPath)].filter((value): value is string => !!value);
    const root = resolveCheckoutRoot(workspace);
    if (!owners.length || owners.some(owner => !path.isAbsolute(owner) || resolveCheckoutRoot(owner) !== root)) {
      return diaryReadFailure("WORKSPACE_MISMATCH");
    }
    let contextPolicyWorkspaces: string[] = [];
    if (policyBindings) {
      // The bounded saved diary supplies its own source directories without
      // publishing them in search hits. Other original callers and rule sources
      // still require explicit directories when their opaque bindings cannot resolve.
      const knownSources = new Set([...(options.policyWorkspaces ?? []), ...owners, ...(diary.sourcePolicyWorkspaces ?? [])]);
      for (const related of diary.relatedSessions) {
        if (related.origin?.kind === "remote") continue;
        const source = recordedWorkspace(related.sessionPath);
        if (source) knownSources.add(source);
      }
      contextPolicyWorkspaces = resolveHistoryPolicyWorkspaces(policyBindings, {
        workspace, policyWorkspaces: [...knownSources],
      });
    }
    const policy = await policyFor(diary, undefined, contextPolicyWorkspaces);
    clean = value => sanitize(value, policy);
    // Match raw identities before display redaction. A masked selector must
    // never silently choose a different diary, source, or caller workspace.
    const selectors = [diaryId, options.workspace, workspace, options.sessionPath, options.timestamp];
    if (selectors.some(value => value !== undefined && clean(value) !== value)) {
      return diaryReadFailure("SOURCE_POLICY_UNAVAILABLE");
    }
  } catch {
    return diaryReadFailure("SOURCE_POLICY_UNAVAILABLE");
  }

  // Sanitize each complete field before spending the output budget: a policy
  // may match across the point where the displayed observation is shortened.
  const narrativeFields = [...DIARY_SECTIONS, "tags", "searchAnchors"] as const;
  const narratives = Object.fromEntries(
    narrativeFields.map(section => [section, diary[section].map(clean)]),
  ) as Pick<DiaryEntry, typeof DIARY_SECTIONS[number] | "tags" | "searchAnchors">;
  const related = diary.relatedSessions.map(entry => ({
    ...entry, sessionPath: clean(entry.sessionPath), agent: clean(entry.agent), snippet: clean(entry.snippet),
    ...(entry.origin ? { origin: {
      ...entry.origin,
      ...(entry.origin.host !== undefined ? { host: clean(entry.origin.host) } : {}),
      ...(entry.origin.sshTarget !== undefined ? { sshTarget: clean(entry.origin.sshTarget) } : {}),
    } } : {}),
  }));
  const relatedText = (entry: RelatedSession) => [entry.sessionPath, entry.agent, entry.snippet,
    entry.origin?.host ?? "", entry.origin?.sshTarget ?? ""];
  const totalChars = Object.values(narratives).flat().reduce((sum, value) => sum + value.length, 0)
    + related.reduce((sum, entry) => sum + relatedText(entry).reduce((n, value) => n + value.length, 0), 0);
  let remaining = maxChars;
  let omittedItems = 0;
  const truncatedFields = new Set<string>();
  const prefix = (value: string, limit: number) => {
    let end = Math.min(value.length, limit);
    if (end > 0 && end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]) && /[\uDC00-\uDFFF]/.test(value[end])) end--;
    return value.slice(0, end);
  };
  const take = (values: string[], field: string): string[] => {
    const kept: string[] = [];
    for (const value of values) {
      if (kept.length >= 1000 || (remaining === 0 && value.length > 0)) {
        omittedItems++;
        truncatedFields.add(field);
        continue;
      }
      const text = prefix(value, remaining);
      if (text.length < value.length) truncatedFields.add(field);
      remaining -= text.length;
      kept.push(text);
    }
    return kept;
  };
  // Keep lessons and decisions before routine activity and auxiliary tags.
  const keyLearnings = take(narratives.keyLearnings, "keyLearnings");
  const decisions = take(narratives.decisions, "decisions");
  const challenges = take(narratives.challenges, "challenges");
  const preferences = take(narratives.preferences, "preferences");
  const accomplishments = take(narratives.accomplishments, "accomplishments");
  const tags = take(narratives.tags, "tags");
  const searchAnchors = take(narratives.searchAnchors, "searchAnchors");
  const relatedSessions: RelatedSession[] = [];
  for (const entry of related) {
    const identityChars = relatedText(entry).reduce((sum, value) => sum + value.length, 0) - entry.snippet.length;
    if (identityChars > remaining || (identityChars === remaining && entry.snippet.length > 0)) {
      omittedItems++;
      truncatedFields.add("relatedSessions");
      continue;
    }
    remaining -= identityChars;
    const snippet = prefix(entry.snippet, remaining);
    if (snippet.length < entry.snippet.length) truncatedFields.add("relatedSessions");
    remaining -= snippet.length;
    relatedSessions.push({ ...entry, snippet });
  }
  const { sourcePolicyWorkspaces: _policyAddresses, recording: _recording, ...displayDiary } = diary;
  return {
    success: true, kind: "diary_summary",
    diary: {
      ...displayDiary, id: clean(diary.id), sessionPath: clean(diary.sessionPath), timestamp: clean(diary.timestamp),
      agent: clean(diary.agent), status: clean(diary.status),
      ...(diary.workspace !== undefined ? { workspace: clean(diary.workspace) } : {}),
      ...(diary.statusSource !== undefined ? { statusSource: clean(diary.statusSource) } : {}),
      keyLearnings, decisions, challenges, preferences, accomplishments, tags, searchAnchors, relatedSessions,
    },
    truncated: truncatedFields.size > 0,
    truncation: { maxChars, totalChars, returnedChars: maxChars - remaining, omittedItems,
      truncatedFields: [...truncatedFields] },
  };
}

const DiarySearchBoundarySchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  mtime: z.number().finite(),
}).strict();
const diarySearchCursorFields = {
  version: z.literal(1),
  request: z.string().regex(/^[a-f0-9]{64}$/),
  cutoff: z.number().finite().nullable(),
  last: DiarySearchBoundarySchema,
};
const DiarySearchCursorSchema = z.discriminatedUnion("mode", [
  z.object({ ...diarySearchCursorFields, mode: z.literal("after") }).strict(),
  z.object({
    ...diarySearchCursorFields, mode: z.literal("window"),
    first: DiarySearchBoundarySchema,
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    offset: z.number().int().min(1).max(512),
  }).strict(),
]);
type DiarySearchCursor = z.infer<typeof DiarySearchCursorSchema>;

function parseDiarySearchCursor(value: unknown): DiarySearchCursor {
  try {
    if (typeof value !== "string" || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const decoded = Buffer.from(value, "base64url");
    if (decoded.toString("base64url") !== value) throw new Error();
    return DiarySearchCursorSchema.parse(JSON.parse(decoded.toString("utf8")));
  } catch {
    throw new Error("Invalid diary search cursor. Restart the search without a cursor.");
  }
}

export interface DiarySearchResult {
  hits: DiaryHit[];
  partial: boolean;
  /** Opaque continuation for the same query, checkout, storage, and options. */
  nextCursor?: string;
}

/** Rank saved observations, never treating them as playbook rules or original
 * archive messages. Only the requested physical checkout can supply results.
 * Ranking and session deduplication apply within each bounded scan window.
 * Continue every returned cursor, including a page without hits. Changed
 * windows require a fresh search; current source privacy is reapplied on every
 * request before a saved window's result offset can be used. */
export async function searchDiaries(
  query: string,
  config: Config,
  options: {
    workspace: string;
    limit: number;
    days?: number;
    agent?: string;
    cursor?: string;
    /** Source addresses already consulted when the caller assembled config.sanitization. */
    policyWorkspaces?: ReadonlyMap<string, string>;
  },
): Promise<DiarySearchResult> {
  const cursor = options.cursor === undefined ? undefined : parseDiarySearchCursor(options.cursor);
  const keywords = extractKeywords(query, Infinity);
  const empty = { hits: [], partial: false };
  if (!keywords.length || options.limit <= 0 || !options.workspace) {
    if (cursor) throw new Error("Diary search cursor does not match this query, workspace, or options. Restart the search without a cursor.");
    return empty;
  }
  const directory = path.resolve(expandPath(config.diaryDir));
  const root = resolveCheckoutRoot(options.workspace);
  const agent = options.agent && canonicalAgentName(options.agent);
  const cutoff = cursor ? cursor.cutoff : options.days === undefined ? null : Date.now() - options.days * 86400000;
  const request = createHash("sha256").update(JSON.stringify({
    query: query.trim(), workspace: path.resolve(expandPath(options.workspace)), root,
    directory, caller: process.cwd(), limit: options.limit, days: options.days ?? null, agent: agent || null, cutoff,
    policyWorkspaces: [...(options.policyWorkspaces ?? [])].sort(([a], [b]) => a.localeCompare(b)),
  })).digest("hex");
  if (cursor && (cursor.request !== request || (options.days === undefined) !== (cutoff === null))) {
    throw new Error("Diary search cursor does not match this query, workspace, or options. Restart the search without a cursor.");
  }
  const staleCursor = () => new Error("Diary search cursor is stale because saved summaries or source policies changed. Restart the search without a cursor.");
  const files = await recentDiaryFiles(directory).catch(error => {
    if (error.code === "ENOENT") return [];
    throw new Error("Local diary storage is unavailable");
  });
  if (!files.length) {
    if (cursor) throw staleCursor();
    return empty;
  }
  const boundary = (file: typeof files[number]) => ({ key: diaryStorageKey(file.name), mtime: file.mtime });
  const locate = (target: z.infer<typeof DiarySearchBoundarySchema>) => {
    const index = files.findIndex(file => file.mtime === target.mtime && diaryStorageKey(file.name) === target.key);
    if (index < 0) throw staleCursor();
    return index;
  };
  let start = 0;
  let stop = Math.min(files.length, 512);
  if (cursor) {
    const last = locate(cursor.last);
    start = cursor.mode === "window" ? locate(cursor.first) : last + 1;
    stop = cursor.mode === "window" ? last + 1 : Math.min(files.length, start + 512);
    if ((start > last && cursor.mode === "window") || stop - start > 512) throw staleCursor();
  }
  const { recordedWorkspace, policyFor } = createDiaryPolicyResolver(config, options.workspace);
  const candidates: Array<{
    id: string; content: string; session: string; time: number; hit: Omit<DiaryHit, "snippet" | "score">;
  }> = [];
  // Bound the working set independently of the number of results requested.
  let remaining = 8 * 1024 * 1024;
  let partial = false;
  let scannedThrough = start;
  const scanned = createHash("sha256");
  for (let index = start; index < stop; index++) {
    const file = files[index];
    // A file can contribute at most 500 candidates. Stop before beginning a
    // summary that cannot fit; its remaining sections must not be lost.
    if (candidates.length > 9500) break;
    if (file.size <= 512 * 1024 && file.size > remaining) break;
    scannedThrough = index + 1;
    scanned.update(JSON.stringify([file.name, file.mtime, file.size]));
    const maxBytes = Math.min(remaining, 512 * 1024);
    if (file.size > maxBytes) { partial = true; continue; }
    let diary: DiaryEntry;
    let readCompleted = false;
    try {
      const raw = await readBoundedFile(path.join(directory, file.name), maxBytes, { privateFile: true });
      readCompleted = true;
      remaining -= Buffer.byteLength(raw);
      scanned.update(createHash("sha256").update(raw).digest("hex"));
      diary = DiaryEntrySchema.parse(JSON.parse(raw));
    } catch {
      // A bad file must not expose paths, parse diagnostics, or private values.
      // A failed read may already have spent its entire bounded allowance.
      if (!readCompleted) remaining -= maxBytes;
      partial = true;
      continue;
    }
    if (!DIARY_ID.test(diary.id)) { partial = true; continue; }
    const time = Date.parse(diary.timestamp);
    if (!Number.isFinite(time) || (cutoff !== null && time < cutoff) || (agent && canonicalAgentName(diary.agent) !== agent)) continue;
    if (!diary.sessionPath.trim() || parseRemoteSessionReference(diary.sessionPath)) continue;
    const recorded = recordedWorkspace(diary.sessionPath);
    const owners = [diary.workspace, recorded].filter((value): value is string => !!value);
    if (!owners.length || owners.some(owner => !path.isAbsolute(owner) || resolveCheckoutRoot(owner) !== root)) continue;
    if (diary.relatedSessions.length > 128) { partial = true; continue; }
    // Redact complete entries before matching, ranking, and excerpting them.
    // A private term must not even influence which diary is returned.
    const addresses = new Map<string, string>([
      [process.cwd(), process.cwd()], [options.workspace, path.resolve(expandPath(options.workspace))],
    ]);
    const policy = await policyFor(diary, addresses);
    const clean = (text: string) => sanitize(text, policy);
    const identity = { kind: "diary" as const, diaryId: clean(diary.id), storageKey: diaryStorageKey(file.name), timestamp: clean(diary.timestamp),
      // Diary discovery never exposes local paths, including policy addresses.
      diaryPolicyWorkspaces: captureHistoryPolicyWorkspaces([...(options.policyWorkspaces ?? []), ...addresses], () => "[REDACTED]"),
      agent: clean(diary.agent), status: diary.status };
    const session = path.resolve(root, expandPath(diary.sessionPath));
    // Hash shared identity once per summary, rather than expanding every
    // policy binding into the fingerprint for each of its candidate lines.
    scanned.update(JSON.stringify([session, identity]));
    for (const section of DIARY_SECTIONS) {
      if (diary[section].length > 100) partial = true;
      for (const line of diary[section].slice(0, 100)) {
        const content = clean(line).trim();
        if (content) {
          scanned.update(JSON.stringify([section, content]));
          candidates.push({ id: String(candidates.length), content, time, session, hit: { ...identity, section } });
        }
      }
    }
  }
  const scores = scoreLexicalRelevance(candidates, keywords);
  const ranked = candidates.map(row => ({ ...row, score: scores.get(row.id) ?? 0 }))
    .filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score || b.time - a.time);
  // Recompute the complete bounded window before honoring an offset. Changes
  // to content, ownership, policy bindings, or redacted ranking invalidate it.
  const fingerprint = scanned.digest("hex");
  if (cursor?.mode === "window" && (scannedThrough !== stop || cursor.fingerprint !== fingerprint)) throw staleCursor();
  const windowHits: DiaryHit[] = [];
  const seen = new Set<string>();
  for (const { hit, score, session, content } of ranked) {
    if (seen.has(session)) continue;
    seen.add(session);
    const lower = content.toLowerCase();
    const match = keywords.slice(0, 10).map(word => lower.indexOf(word)).find(index => index >= 0) ?? 0;
    const start = Math.max(0, match - 120);
    const snippet = truncate(start ? "…" + content.slice(start) : content, 480);
    windowHits.push({ ...hit, score, snippet });
  }
  const offset = cursor?.mode === "window" ? cursor.offset : 0;
  if (offset >= windowHits.length && cursor?.mode === "window") throw staleCursor();
  const hits = windowHits.slice(offset, offset + options.limit);
  let next: DiarySearchCursor | undefined;
  const last = files[scannedThrough - 1];
  if (offset + hits.length < windowHits.length) {
    next = { version: 1, mode: "window", request, cutoff, first: boundary(files[start]), last: boundary(last),
      fingerprint, offset: offset + hits.length };
  } else if (scannedThrough < files.length) {
    next = { version: 1, mode: "after", request, cutoff, last: boundary(last) };
  }
  const nextCursor = next ? Buffer.from(JSON.stringify(next)).toString("base64url") : undefined;
  return { hits, partial: partial || nextCursor !== undefined, ...(nextCursor ? { nextCursor } : {}) };
}

/**
 * Load all diary entries from a directory.
 *
 * @param diaryDir - Path to the diary directory
 * @param limit - Maximum number of entries to load (default: 100)
 * @returns Array of diary entries sorted by timestamp (most recent first)
 */
export async function loadAllDiaries(diaryDir: string, limit = 100): Promise<DiaryEntry[]> {
  const expanded = expandPath(diaryDir);
  const entries: DiaryEntry[] = [];

  try {
    for (const { name: file } of await recentDiaryFiles(expanded)) {
      if (entries.length >= limit) break;

      try {
        const fullPath = path.join(expanded, file);
        const content = await fs.readFile(fullPath, "utf-8");
        const json = JSON.parse(content);
        const diary = DiaryEntrySchema.parse(json);
        entries.push(diary);
      } catch (err: any) {
        warn(`[Diary] Skipped invalid diary file ${file}: ${err.message}`);
      }
    }

    // Double-check sort by internal timestamp in case mtime was touched
    entries.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    return entries;
  } catch (err: any) {
    if (err.code === "ENOENT") {
      return [];
    }
    warn(`Failed to load diaries from ${expanded}: ${err.message}`);
    return [];
  }
}
