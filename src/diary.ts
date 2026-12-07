import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { cassExport, cassExportRecordSnapshot, cassSessionKey, formatSessionRecords, safeCassSearch } from "./cass.js";
import { extractDiary, generateSearchQueries } from "./llm.js";
import { withLock } from "./lock.js";
import { compileExtraPatterns, sanitize, verifySanitization } from "./sanitize.js";
import { containsCmSubprocessPayload, isCmSubprocessTranscriptPath } from "./subprocess-tag.js";
import { normalizeWorkspacePath } from "./workspace.js";
import {
  CassHit,
  type Config,
  type DiaryEntry,
  DiaryEntrySchema,
  type RelatedSession,
  RelatedSessionSchema,
  SanitizationConfig,
  type SessionStatus,
  SessionStatusEnum,
} from "./types.js";
import {
  atomicWrite,
  canonicalAgentName,
  ensureDir,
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
  warn,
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

/** Remote provenance comes from the authorized source, never a local path lookup. */
async function exportDiarySource(
  sessionPath: string,
  config: Config,
  hint?: SessionMetadataHint,
): Promise<{ sessionPath: string; sanitizedContent: string; metadata?: SessionMetadataHint }> {
  const remote = parseRemoteSessionReference(sessionPath.trim());
  if (remote) {
    const reference = formatRemoteSessionReference(remote.host, remote.sessionPath);
    const snapshot = await cassExportRecordSnapshot(
      reference, config.cassPath, undefined, config.cassExportTimeoutSeconds, config,
    );
    if (!snapshot.records?.length || snapshot.malformedLines > 0) {
      throw new Error(`Failed to export complete remote session records: ${reference}`);
    }
    const sanitizedContent = formatSessionRecords(snapshot.records, config, { includeToolEvidence: true });
    if (!sanitizedContent.trim()) throw new Error(`Remote session content is empty: ${reference}`);
    return {
      sessionPath: reference,
      sanitizedContent,
      metadata: {
        agent: snapshot.metadata?.agent ?? extractAgentFromPath(remote.sessionPath),
        ...(snapshot.metadata?.workspace ? {
          workspace: formatRemoteSessionReference(remote.host, snapshot.metadata.workspace),
        } : {}),
      },
    };
  }
  const sanitizedContent = await cassExport(sessionPath, "markdown", config.cassPath, config, undefined, "learning");
  if (!sanitizedContent) throw new Error(`Failed to export session: ${sessionPath}`);
  return { sessionPath, sanitizedContent, metadata: hint };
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
  const source = await exportDiarySource(sessionPath, config, hint);
  const diary = buildFastDiary(source.sessionPath, source.sanitizedContent, source.metadata);
  await saveDiary(diary, config);
  return diary;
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
    if (options.persist !== false) await saveDiary(diary, config);
    return diary;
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

  const anchorText = [...diary.keyLearnings, ...diary.challenges].join(" ");
  diary.searchAnchors = extractKeywords(anchorText);

  // 4. Enrich (Cross-Agent)
  const enrichedDiary = await enrichWithRelatedSessions(diary, config);

  // 5. Save
  if (options.persist !== false) await saveDiary(enrichedDiary, config);

  return enrichedDiary;
}

export async function generateDiary(
  sessionPath: string,
  config: Config,
  hint?: SessionMetadataHint,
): Promise<DiaryEntry> {
  const source = await exportDiarySource(sessionPath, config, hint);
  return generateDiaryFromContent(source.sessionPath, source.sanitizedContent, config, source.metadata);
}

// --- Persistence ---

export async function saveDiary(diary: DiaryEntry, config: Config): Promise<void> {
  const diaryPath = path.join(expandPath(config.diaryDir), `${diary.id}.json`);
  await atomicWrite(diaryPath, JSON.stringify(diary, null, 2));
  log(`Saved diary to ${diaryPath}`);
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
    const files = await fs.readdir(expanded);

    // Sort files by mtime to get most recent first
    const fileStats = await Promise.all(
      files
        .filter((f) => f.endsWith(".json"))
        .map(async (f) => {
          try {
            const stats = await fs.stat(path.join(expanded, f));
            return { name: f, mtime: stats.mtimeMs };
          } catch {
            return null;
          }
        }),
    );

    const sortedFiles = fileStats
      .filter((f): f is { name: string; mtime: number } => f !== null)
      .sort((a, b) => b.mtime - a.mtime)
      .map((f) => f.name);

    for (const file of sortedFiles) {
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
