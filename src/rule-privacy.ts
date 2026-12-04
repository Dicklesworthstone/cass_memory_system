import path from "node:path";
import { readSessionWorkspace } from "./cass.js";
import { getDefaultConfig, getSanitizeConfig, loadSourceRedactions } from "./config.js";
import { findDiariesBySessions, loadDiary } from "./diary.js";
import { compileExtraPatterns, sanitize } from "./sanitize.js";
import type { Config, DiaryEntry, Playbook, PlaybookBullet, RuleValidationRecord } from "./types.js";
import { expandPath } from "./utils.js";

export class RulePrivacyError extends Error {
  constructor() {
    super("Rule memory unavailable: source sanitization policy could not be verified");
  }
}

/** Privacy inputs also used by embedding operations with a partial runtime config. */
export type RulePrivacyConfig = Partial<Pick<Config, "sanitization" | "diaryDir">>;

export function isRemoteValidationEvidence(evidence: RuleValidationRecord["evidence"][number]): boolean {
  return evidence.origin?.kind === "remote" || (!evidence.origin && Boolean(evidence.host)) ||
    /^cass-remote:/i.test(evidence.sessionPath.trim());
}

/** Resolve all known source diaries in one batch, before limiting any displayed evidence. */
export async function loadRuleSourceDiaries(
  bullets: readonly PlaybookBullet[],
  config: RulePrivacyConfig,
): Promise<Map<string, DiaryEntry>> {
  const sourceDiaries = new Map<string, DiaryEntry>();
  const references = new Set<string>();
  for (const bullet of bullets) {
    for (const session of bullet.sourceSessions) references.add(session);
    for (const event of bullet.feedbackEvents) {
      if (event.sessionPath) references.add(event.sessionPath);
    }
    for (const record of bullet.validationHistory ?? []) {
      references.add(record.sourceSession);
      for (const evidence of record.evidence) {
        if (!isRemoteValidationEvidence(evidence)) references.add(evidence.sessionPath);
      }
    }
  }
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

interface RulePrivacyOptions {
  workspace?: string;
  repoRoot?: string | null;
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
      for (const event of bullet.feedbackEvents) addSession(event.sessionPath);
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
      addSession(diary.sessionPath);
      for (const related of diary.relatedSessions) {
        if (related.origin?.kind !== "remote") addSession(related.sessionPath);
      }
    }
    for (const source of workspaces) {
      for (const pattern of await loadSourceRedactions(source)) patterns.add(pattern);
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
  return {
    ...playbook,
    name: redact(playbook.name),
    description: redact(playbook.description),
    deprecatedPatterns: playbook.deprecatedPatterns.map(pattern => ({
      ...pattern,
      pattern: redact(pattern.pattern),
      reason: redact(pattern.reason),
      ...(pattern.replacement !== undefined ? { replacement: redact(pattern.replacement) } : {}),
    })),
    bullets: playbook.bullets.map(bullet => {
      const { validationHistory: _history, embedding: _embedding, ...details } = bullet;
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
          ...event,
          ...(event.context !== undefined ? { context: redact(event.context) } : {}),
          ...(event.sessionPath !== undefined ? { sessionPath: redact(event.sessionPath) } : {}),
        })),
      };
    }),
  };
}
