import path from "node:path";
import type { BulletConflictPair } from "./curate.js";
import { readSessionWorkspace } from "./cass.js";
import { getDefaultConfig, getSanitizeConfig, loadSourceRedactions } from "./config.js";
import { findDiariesBySessions, loadDiary } from "./diary.js";
import { compileExtraPatterns, sanitize } from "./sanitize.js";
import type { Config, DiaryEntry, FeedbackEvent, Playbook, PlaybookBullet, RuleValidationRecord } from "./types.js";
import { DeprecatedPatternSchema, FeedbackEventSchema, PlaybookBulletSchema, PlaybookMetadataSchema, PlaybookSchema } from "./types.js";
import { expandPath } from "./utils.js";

export class RulePrivacyError extends Error {
  constructor() {
    super("Rule memory unavailable: source sanitization policy could not be verified");
  }
}

/** Privacy inputs also used by embedding operations with a partial runtime config. */
export type RulePrivacyConfig = Partial<Pick<Config, "sanitization" | "diaryDir">>;

export class RuleExportPrivacyError extends Error {
  constructor() {
    super("Cannot export an importable playbook: required redaction would change a rule definition or feedback identity. Use cm project --format agents.md or --format claude.md for sanitized instructions.");
  }
}

export function isRemoteValidationEvidence(evidence: RuleValidationRecord["evidence"][number]): boolean {
  return evidence.origin?.kind === "remote" || (!evidence.origin && Boolean(evidence.host)) ||
    /^cass-remote:/i.test(evidence.sessionPath.trim());
}

/** Source addresses only: no instruction text, private excerpts or feedback notes. */
export interface RuleSourceProvenance {
  version: 1;
  workspaces: string[];
  sessions: string[];
}

function directRuleSources(bullets: readonly PlaybookBullet[]): RuleSourceProvenance {
  const workspaces = new Set<string>();
  const sessions = new Set<string>();
  const workspace = (value?: string) => { if (value) workspaces.add(value); };
  const session = (value?: string) => { if (value) sessions.add(value); };
  for (const bullet of bullets) {
    workspace(bullet.workspace);
    for (const source of bullet.sourceSessions) session(source);
    for (const event of bullet.feedbackEvents) {
      workspace(event.sourceWorkspace);
      session(event.sessionPath);
    }
    for (const record of bullet.validationHistory ?? []) {
      session(record.sourceSession);
      session(record.sourceDiaryId);
      if (!/^cass-remote:/i.test(record.sourceSession.trim())) workspace(record.sourceWorkspace);
      if (record.rule.scope === "workspace") workspace(record.rule.workspace);
      for (const replaced of record.replacedRules ?? []) {
        if (replaced.rule.scope === "workspace") workspace(replaced.rule.workspace);
      }
      for (const evidence of record.evidence) {
        if (isRemoteValidationEvidence(evidence)) continue;
        workspace(evidence.workspace);
        session(evidence.sessionPath);
      }
    }
  }
  return { version: 1, workspaces: [...workspaces], sessions: [...sessions] };
}

/** Resolve all known source diaries in one batch, before limiting any displayed evidence. */
export async function loadRuleSourceDiaries(
  bullets: readonly PlaybookBullet[],
  config: RulePrivacyConfig,
): Promise<Map<string, DiaryEntry>> {
  const sourceDiaries = new Map<string, DiaryEntry>();
  const references = new Set(directRuleSources(bullets).sessions);
  if (references.size === 0) return sourceDiaries;

  const sessionRefs: string[] = [];
  const defaults = getDefaultConfig();
  const diaryConfig = { ...defaults, diaryDir: config.diaryDir ?? defaults.diaryDir };
  const diaryDir = path.resolve(expandPath(diaryConfig.diaryDir));
  for (const sessionPath of references) {
    let diary: DiaryEntry | null = null;
    const ref = sessionPath.trim();
    // Remote identities must never authorize a coincident local diary path.
    if (ref && !/^cass-remote:/i.test(ref)) {
      const looksLikeId = !ref.includes("/") && !ref.includes("\\");
      if (looksLikeId) {
        const filename = ref.endsWith(".json") ? ref : ref + ".json";
        diary = await loadDiary(path.join(diaryDir, filename), diaryConfig);
      } else {
        const resolved = path.resolve(expandPath(ref));
        const rel = path.relative(diaryDir, resolved);
        const isDiaryFile = resolved.endsWith(".json") && rel !== "" &&
          !rel.startsWith("..") && !path.isAbsolute(rel);
        if (isDiaryFile) diary = await loadDiary(resolved, diaryConfig);
      }
    }
    if (diary) sourceDiaries.set(sessionPath, diary);
    else sessionRefs.push(sessionPath);
  }
  for (const [ref, diary] of await findDiariesBySessions(sessionRefs, diaryConfig.diaryDir)) {
    sourceDiaries.set(ref, diary);
  }
  return sourceDiaries;
}

/** Keep known source projects after a forgotten rule or its diaries are archived. */
export async function snapshotRuleSourceProvenance(
  bullets: readonly PlaybookBullet[], config: RulePrivacyConfig, diaries?: Iterable<DiaryEntry>,
): Promise<RuleSourceProvenance> {
  const direct = directRuleSources(bullets);
  const workspaces = new Set([process.cwd(), ...direct.workspaces]);
  const sessions = new Set(direct.sessions);
  for (const diary of diaries ?? (await loadRuleSourceDiaries(bullets, config)).values()) {
    if (!/^cass-remote:/i.test(diary.sessionPath.trim()) && diary.workspace) workspaces.add(diary.workspace);
    for (const sourceWorkspace of diary.sourcePolicyWorkspaces ?? []) workspaces.add(sourceWorkspace);
    sessions.add(diary.sessionPath);
    for (const related of diary.relatedSessions) {
      if (related.origin?.kind !== "remote") sessions.add(related.sessionPath);
    }
  }
  for (const source of sessions) {
    if (!source || /^cass-remote:/i.test(source.trim())) continue;
    const expanded = expandPath(source);
    if (!path.isAbsolute(expanded)) continue;
    const workspace = readSessionWorkspace(path.resolve(expanded));
    if (workspace) workspaces.add(workspace);
  }
  return { version: 1, workspaces: [...workspaces], sessions: [...sessions] };
}

interface RulePrivacyOptions {
  workspace?: string;
  repoRoot?: string | null;
  /** Retain policy provenance for a later read, including workspaces with no current extra patterns. */
  policyWorkspaces?: Map<string, string>;
  /** Reuse evidence already loaded for a detailed explanation. */
  diaries?: Iterable<DiaryEntry>;
}

/**
 * A derived rule can mix several projects. Their current policies protect the
 * complete projection, even when a source is absent from the displayed evidence.
 * Everything is scoped to one request so a long-lived server sees policy edits.
 */
export async function resolveRuleSanitization(
  bullets: readonly PlaybookBullet[],
  config: RulePrivacyConfig,
  options: RulePrivacyOptions = {},
) {
  const sanitization = getSanitizeConfig(config);
  if (!sanitization.enabled) return sanitization;
  try {
    const patterns = new Set(sanitization.extraPatterns.map(pattern => pattern.trim()).filter(Boolean));
    const workspaces = new Set<string>([process.cwd()]);
    const addWorkspace = (source?: string | null) => {
      if (source && !/^cass-remote:/i.test(source.trim())) workspaces.add(source);
    };
    addWorkspace(options.workspace);
    addWorkspace(options.repoRoot);
    const seenSessions = new Set<string>();
    const addSession = (session?: string) => {
      if (!session || /^cass-remote:/i.test(session.trim())) return;
      const expanded = expandPath(session);
      if (!path.isAbsolute(expanded)) return;
      const local = path.resolve(expanded);
      if (seenSessions.has(local)) return;
      seenSessions.add(local);
      addWorkspace(readSessionWorkspace(local));
    };

    for (const bullet of bullets) {
      addWorkspace(bullet.workspace);
      for (const session of bullet.sourceSessions) addSession(session);
      for (const event of bullet.feedbackEvents) {
        addWorkspace(event.sourceWorkspace);
        addSession(event.sessionPath);
      }
      for (const record of bullet.validationHistory ?? []) {
        addSession(record.sourceSession);
        if (!/^cass-remote:/i.test(record.sourceSession.trim())) addWorkspace(record.sourceWorkspace);
        if (record.rule.scope === "workspace") addWorkspace(record.rule.workspace);
        for (const replaced of record.replacedRules ?? []) {
          if (replaced.rule.scope === "workspace") addWorkspace(replaced.rule.workspace);
        }
        for (const evidence of record.evidence) {
          if (isRemoteValidationEvidence(evidence)) continue;
          addWorkspace(evidence.workspace);
          addSession(evidence.sessionPath);
        }
      }
    }
    const diaries = options.diaries ?? (await loadRuleSourceDiaries(bullets, config)).values();
    for (const diary of diaries) {
      // Old remote diaries can carry bare remote workspaces: never inspect
      // those as local directories merely because their spelling is absolute.
      if (!/^cass-remote:/i.test(diary.sessionPath.trim())) addWorkspace(diary.workspace);
      for (const sourceWorkspace of diary.sourcePolicyWorkspaces ?? []) addWorkspace(sourceWorkspace);
      addSession(diary.sessionPath);
      for (const related of diary.relatedSessions) {
        if (related.origin?.kind !== "remote") addSession(related.sessionPath);
      }
    }
    for (const source of workspaces) {
      for (const pattern of await loadSourceRedactions(source, options.policyWorkspaces)) patterns.add(pattern);
    }
    const extraPatterns = [...patterns];
    if (compileExtraPatterns(extraPatterns).length !== extraPatterns.length) throw new RulePrivacyError();
    return { ...sanitization, extraPatterns };
  } catch {
    // Malformed config contents and private source paths are not safe diagnostics.
    throw new RulePrivacyError();
  }
}

export async function createRuleRedactor(
  bullets: readonly PlaybookBullet[],
  config: RulePrivacyConfig,
  options: RulePrivacyOptions = {},
): Promise<(text: string) => string> {
  const sanitization = await resolveRuleSanitization(bullets, config, options);
  if (!sanitization.enabled) return text => text;
  const policy = { ...sanitization, extraPatterns: compileExtraPatterns(sanitization.extraPatterns) };
  return text => sanitize(text, policy);
}

/** Detect conflicts on complete instructions, then protect every derived excerpt. */
export function redactConflictForDisplay(
  conflict: BulletConflictPair,
  redact: (text: string) => string,
): BulletConflictPair {
  const aContent = redact(conflict.a.content);
  const bContent = redact(conflict.b.content);
  // Conflict analysis normalizes text and extracts clauses. A pattern that
  // protected a complete instruction need not match its transformed pieces
  // (whitespace, quoting, anchored patterns, or a boundary-spanning secret).
  // Keep the original finding, but never reconstruct private prose from it.
  const protectedSource = aContent !== conflict.a.content || bContent !== conflict.b.content;
  const evidenceText = (text: string) => protectedSource ? "[REDACTED]" : redact(text);
  return {
    a: { id: conflict.a.id, content: aContent },
    b: { id: conflict.b.id, content: bContent },
    reason: protectedSource
      ? "Direct instruction conflict; protected source evidence omitted; review applicability"
      : redact(conflict.reason),
    evidence: {
      kind: conflict.evidence.kind,
      aClause: evidenceText(conflict.evidence.aClause),
      bClause: evidenceText(conflict.evidence.bClause),
      action: evidenceText(conflict.evidence.action),
      condition: conflict.evidence.condition === null ? null : evidenceText(conflict.evidence.condition),
    },
  };
}

/** The feedback workspace is local policy provenance, never part of a receipt's identity. */
function withoutFeedbackWorkspace(event: FeedbackEvent): FeedbackEvent {
  const { sourceWorkspace: _source, ...publicEvent } = event;
  return publicEvent;
}

/**
 * Publishing is another memory read. Resolve policies from the original
 * provenance before dropping private fields, and never edit the stored rules.
 * Importable exports must retain exact definitions and receipt identities:
 * redacting those in place would transfer confidence to different advice or
 * break a later withdrawal of harmful feedback.
 */
export async function projectPlaybookForExport(
  playbook: Playbook,
  config: Config,
  options: RulePrivacyOptions & { structured?: boolean; portable?: boolean } = {},
): Promise<Playbook> {
  const sanitization = await resolveRuleSanitization(playbook.bullets, config, options);
  const extraPatterns = sanitization.enabled ? compileExtraPatterns(sanitization.extraPatterns) : [];
  const policy = { ...sanitization, extraPatterns };
  const redact = (text: string) => sanitization.enabled ? sanitize(text, policy) : text;
  const sourcePatternMatches = (text: string) => extraPatterns.some(pattern =>
    new RegExp(pattern.source, pattern.flags).test(text));
  type FieldPath = readonly (string | number)[];
  const isCanonicalDigest = (value: string, fieldPath?: FieldPath): boolean => {
    if (!fieldPath) return false;
    const [field, index, property, item] = fieldPath;
    if (fieldPath.length === 2 && field === "creationEvidenceKeys" && typeof index === "number") {
      return /^te1:[0-9a-f]{64}$/.test(value);
    }
    if (fieldPath.length === 2 && field === "retractedFeedbackKeys" && typeof index === "number") {
      return /^(?:fe1|te1):[0-9a-f]{64}$/.test(value);
    }
    if (field === "feedbackInversion") {
      if (fieldPath.length === 2 && (index === "sourceDefinitionHash" || index === "warningDefinitionHash")) {
        return /^[0-9a-f]{64}$/.test(value);
      }
      if (fieldPath.length === 3 && index === "evidenceKeys" && typeof property === "number") {
        return /^fe1:[0-9a-f]{64}$/.test(value);
      }
    }
    if (field === "feedbackEvents" && typeof index === "number") {
      if (fieldPath.length === 3 && property === "feedbackRequestId") return /^fr1:[0-9a-f]{64}$/.test(value);
      if (fieldPath.length === 4 && property === "transcriptEvidenceKeys" && typeof item === "number") {
        return /^te1:[0-9a-f]{64}$/.test(value);
      }
    }
    return false;
  };
  const assertUnchanged = (value: unknown, includeKeys = false, fieldPath?: FieldPath): void => {
    if (typeof value === "string") {
      // Credential heuristics also match SHA256 tails. Only typed, canonical
      // receipt digests may skip those heuristics; every current source
      // pattern still applies, and extension fields retain the full check.
      if (isCanonicalDigest(value, fieldPath)) {
        if (sourcePatternMatches(value)) throw new RuleExportPrivacyError();
      } else if (redact(value) !== value) throw new RuleExportPrivacyError();
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => assertUnchanged(item, includeKeys, fieldPath && [...fieldPath, index]));
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (includeKeys) assertUnchanged(key);
        const itemPath = fieldPath && [...fieldPath, key];
        if (typeof item === "string") {
          // Some credential detectors need the property name as context.
          // Inspect each pair without rewriting the structured document.
          const pair = JSON.stringify({ [key]: item });
          const changed = isCanonicalDigest(item, itemPath)
            ? sourcePatternMatches(pair) : redact(pair) !== pair;
          if (changed) throw new RuleExportPrivacyError();
        }
        assertUnchanged(item, includeKeys, itemPath);
      }
    }
  };
  const structured = options.structured !== false;
  // Storage preserves extensions from older/newer producers. Their meaning
  // may include identity or lifecycle state, so preserve them only when the
  // current policy permits their exact keys and values to be published.
  const { name: _name, description: _description, bullets: _bullets,
    deprecatedPatterns: _patterns, ...preservedPlaybook } = playbook;
  if (structured) assertUnchanged(preservedPlaybook, true);
  const identityBoundIds = new Set<string>();
  for (const bullet of playbook.bullets) {
    if (bullet.replacedBy) {
      identityBoundIds.add(bullet.id);
      identityBoundIds.add(bullet.replacedBy);
    }
    if (bullet.feedbackInversion) {
      identityBoundIds.add(bullet.id);
      identityBoundIds.add(bullet.feedbackInversion.sourceId);
    }
  }
  const bullets = playbook.bullets.map(bullet => {
    // IDs remain usable for feedback, even in rendered agent instructions.
    assertUnchanged(bullet.id);
    // Vectors may have been computed before a source policy changed. They are
    // a derived cache, not portable memory or an instruction to publish.
    const { validationHistory: _history, embedding: _embedding, ...publicFields } = bullet;
    if (options.portable) publicFields.feedbackEvents = bullet.feedbackEvents.map(withoutFeedbackWorkspace);
    if (structured) {
      // Only these descriptive fields may change. In particular retirement
      // reasons contain functional markers used to restore corrected memory.
      const { category: _category, searchPointer: _search, reasoning: _reasoning,
        pinnedReason: _pin, tags: _tags, sourceAgents: _agents, ...preservedRule } = publicFields;
      if (options.portable) preservedRule.sourceSessions = [];
      assertUnchanged(preservedRule, true, []);
      // Inversion receipts hash category (and warning tags) as well as the
      // instruction. Keep both endpoints recognizable after a team import.
      if (identityBoundIds.has(bullet.id)) assertUnchanged([bullet.category, bullet.tags]);
    }
    return {
      ...publicFields,
      content: redact(bullet.content),
      category: redact(bullet.category),
      ...(bullet.scopeKey === undefined ? {} : { scopeKey: redact(bullet.scopeKey) }),
      ...(bullet.searchPointer === undefined ? {} : { searchPointer: redact(bullet.searchPointer) }),
      ...(bullet.reasoning === undefined ? {} : { reasoning: redact(bullet.reasoning) }),
      ...(bullet.pinnedReason === undefined ? {} : { pinnedReason: redact(bullet.pinnedReason) }),
      ...(bullet.deprecationReason === undefined ? {} : { deprecationReason: redact(bullet.deprecationReason) }),
      tags: bullet.tags.map(redact),
      sourceAgents: bullet.sourceAgents.map(redact),
      sourceSessions: [...bullet.sourceSessions],
      feedbackEvents: publicFields.feedbackEvents.map(event => ({
        ...event,
        ...(event.context === undefined ? {} : { context: redact(event.context) }),
      })),
    };
  });
  const deprecatedPatterns = playbook.deprecatedPatterns.map(pattern => {
    const { reason: _reason, replacement: _replacement, ...preservedPattern } = pattern;
    if (structured) assertUnchanged(preservedPattern, true);
    return {
      ...pattern,
      pattern: redact(pattern.pattern),
      reason: redact(pattern.reason),
      ...(pattern.replacement === undefined ? {} : { replacement: redact(pattern.replacement) }),
    };
  });
  return {
    ...playbook,
    name: redact(playbook.name),
    description: redact(playbook.description),
    metadata: { ...playbook.metadata },
    deprecatedPatterns,
    bullets,
  };
}

/**
 * A read-only display projection, never a replacement for stored or transferred
 * memory. Keep rule/relationship/receipt identities intact so feedback still
 * addresses the original rules; redact complete prose fields before encoding.
 * Validation excerpts remain available through the source-aware why command;
 * untracked inline vectors may encode text from an obsolete privacy policy.
 */
export function redactPlaybookForDisplay(
  playbook: Playbook,
  redact: (text: string) => string,
): Playbook {
  // Storage retains extensions from other producers. A read-only display has
  // no contract for their meaning or privacy, so publish only known fields.
  // Select schema keys without reparsing: configured storage limits may be
  // larger than the schema defaults, and receipt identities must stay exact.
  const knownFields = <T extends object>(value: T, schema: { shape: Record<string, unknown> }): T =>
    Object.fromEntries(Object.keys(schema.shape)
      .filter(key => Object.prototype.hasOwnProperty.call(value, key))
      .map(key => [key, (value as Record<string, unknown>)[key]])) as T;
  return {
    ...knownFields(playbook, PlaybookSchema),
    name: redact(playbook.name),
    description: redact(playbook.description),
    metadata: knownFields(playbook.metadata, PlaybookMetadataSchema),
    deprecatedPatterns: playbook.deprecatedPatterns.map(pattern => ({
      ...knownFields(pattern, DeprecatedPatternSchema),
      pattern: redact(pattern.pattern),
      reason: redact(pattern.reason),
      ...(pattern.replacement !== undefined ? { replacement: redact(pattern.replacement) } : {}),
    })),
    bullets: playbook.bullets.map(bullet => {
      const { validationHistory: _history, embedding: _embedding, ...details } = knownFields(bullet, PlaybookBulletSchema);
      return {
        ...details,
        content: redact(bullet.content),
        category: redact(bullet.category),
        ...(bullet.scopeKey !== undefined ? { scopeKey: redact(bullet.scopeKey) } : {}),
        ...(bullet.workspace !== undefined ? { workspace: redact(bullet.workspace) } : {}),
        ...(bullet.searchPointer !== undefined ? { searchPointer: redact(bullet.searchPointer) } : {}),
        ...(bullet.pinnedReason !== undefined ? { pinnedReason: redact(bullet.pinnedReason) } : {}),
        ...(bullet.deprecationReason !== undefined ? { deprecationReason: redact(bullet.deprecationReason) } : {}),
        ...(bullet.reasoning !== undefined ? { reasoning: redact(bullet.reasoning) } : {}),
        sourceSessions: bullet.sourceSessions.map(redact),
        sourceAgents: bullet.sourceAgents.map(redact),
        tags: bullet.tags.map(redact),
        feedbackEvents: bullet.feedbackEvents.map(event => ({
          ...withoutFeedbackWorkspace(knownFields(event, FeedbackEventSchema)),
          ...(event.context !== undefined ? { context: redact(event.context) } : {}),
          ...(event.sessionPath !== undefined ? { sessionPath: redact(event.sessionPath) } : {}),
        })),
      };
    }),
  };
}
