import { z } from "zod";
import { getSanitizeConfig } from "./config.js";
import { type LLMIO, REFLECTOR_PLAYBOOK_CHARS, runReflector, splitReflectorSessionContent, usesJsonModeFallback } from "./llm.js";
import { extractRuleIdsFromTranscript } from "./outcome.js";
import { getActiveBullets, isAntiPattern } from "./playbook.js";
import { loadRuleSourceDiaries, resolveRuleSanitization, RulePrivacyError } from "./rule-privacy.js";
import { compileExtraPatterns, sanitize } from "./sanitize.js";
import {
  BulletKindEnum,
  BulletScopeEnum,
  BulletTypeEnum,
  type CassHit,
  type Config,
  type DecisionLogEntry,
  type DiaryEntry,
  HarmfulReasonEnum,
  type Playbook,
  type PlaybookBullet,
  type PlaybookDelta,
} from "./types.js";
import { extractKeywords, log, now, ruleTextKey, scoreLexicalRelevance } from "./utils.js";
import { ruleInterpretationKey, ruleScopeKey } from "./workspace.js";

// --- Helper: Summarize Playbook for Prompt ---

export function formatBulletsForPrompt(bullets: PlaybookBullet[], diary?: DiaryEntry): string {
  return selectBulletsForPrompt(bullets, diary).text;
}

function selectBulletsForPrompt(bullets: PlaybookBullet[], diary?: DiaryEntry) {
  const included = new Set<PlaybookBullet>();
  if (bullets.length === 0) return { text: "(Playbook is empty)", included };
  const active = getActiveBullets({ bullets });
  if (active.length === 0) return { text: "(Playbook contains no current rules)", included };

  const rows = active.map((bullet, index) => {
    const icon = bullet.maturity === "proven" ? "★" : bullet.maturity === "established" ? "●" : "○";
    const selector = bullet.scope === "workspace" ? bullet.workspace : bullet.scopeKey;
    const scope = `${bullet.scope}${selector ? `:${selector}` : ""}`;
    const header = `### ${bullet.category || "uncategorized"}\n`;
    const role = isAntiPattern(bullet) ? "Pitfall to avoid: " : "";
    const line = `- [${bullet.id}] ${icon} ${role}${bullet.content} (${bullet.helpfulCount}+ / ${bullet.harmfulCount}-; scope=${scope})\n`;
    return { bullet, index, header, line };
  });
  const headers = new Set(rows.map(row => row.header));
  const fullLength = rows.reduce((n, row) => n + row.line.length, 0)
    + [...headers].reduce((n, header) => n + header.length + 1, 0);
  const partial = fullLength > REFLECTOR_PLAYBOOK_CHARS;
  const note = partial ? "(Selected rules from a larger playbook.)\n\n" : "";
  let remaining = REFLECTOR_PLAYBOOK_CHARS - note.length;
  let candidates = rows;

  if (partial) {
    // Keep complete rules, including scope and ID. A head/tail slice can
    // hide every relevant rule in the middle or split a directive in half.
    candidates = rows.filter(row => row.header.length + 1 + row.line.length <= remaining);
    if (diary) {
      const query = [...diary.keyLearnings, ...diary.decisions, ...diary.challenges,
        ...diary.preferences, ...diary.accomplishments, ...diary.tags, ...diary.searchAnchors].join(" ");
      const mentioned = new Set(extractRuleIdsFromTranscript(query));
      // Rank occurrences independently, including legacy entries that share an ID.
      const scores = scoreLexicalRelevance(candidates.map(({ bullet, index }) => ({
        id: String(index), content: bullet.content, tags: [bullet.category, ...bullet.tags],
      })), extractKeywords(query));
      candidates.sort((a, b) =>
        Number(mentioned.has(b.bullet.id.toLowerCase())) - Number(mentioned.has(a.bullet.id.toLowerCase()))
        || (scores.get(String(b.index)) ?? 0) - (scores.get(String(a.index)) ?? 0)
        || a.index - b.index);
    }
  }

  const groups = new Map<string, string[]>();
  for (const { bullet, header, line } of candidates) {
    const group = groups.get(header);
    const cost = line.length + (group ? 0 : header.length + 1);
    if (cost > remaining) continue;
    remaining -= cost;
    included.add(bullet);
    if (group) group.push(line);
    else groups.set(header, [line]);
  }
  const text = groups.size === 0 ? "(Playbook contains rules, but none fit in the reflection prompt.)"
    : note + [...groups].map(([header, lines]) => header + lines.join("") + "\n").join("");
  return { text, included };
}

// --- Helper: Summarize Diary for Prompt ---

export function formatDiaryForPrompt(diary: DiaryEntry): string {
  const lines = [];
  lines.push(`## Session Overview`);
  lines.push(`- Path: ${diary.sessionPath}`);
  lines.push(`- Agent: ${diary.agent}`);
  lines.push(`- Workspace: ${diary.workspace || "unknown"}`);
  lines.push(`- Status: ${diary.status}`);
  lines.push(`- Timestamp: ${diary.timestamp}`);

  if (diary.accomplishments && diary.accomplishments.length > 0) {
    lines.push(`\n## Accomplishments`);
    diary.accomplishments.forEach((a) => lines.push(`- ${a}`));
  }

  if (diary.decisions && diary.decisions.length > 0) {
    lines.push(`\n## Decisions Made`);
    diary.decisions.forEach((d) => lines.push(`- ${d}`));
  }

  if (diary.challenges && diary.challenges.length > 0) {
    lines.push(`\n## Challenges Encountered`);
    diary.challenges.forEach((c) => lines.push(`- ${c}`));
  }

  if (diary.keyLearnings && diary.keyLearnings.length > 0) {
    lines.push(`\n## Key Learnings`);
    diary.keyLearnings.forEach((k) => lines.push(`- ${k}`));
  }

  if (diary.preferences && diary.preferences.length > 0) {
    lines.push(`\n## User Preferences`);
    diary.preferences.forEach((p) => lines.push(`- ${p}`));
  }

  return lines.join("\n");
}

// --- Helper: Context Gathering ---

async function getCassHistoryForDiary(diary: DiaryEntry, config: Config): Promise<string> {
  if (!diary.relatedSessions || diary.relatedSessions.length === 0) {
    return "(No related history found)";
  }

  // Format top 3 related sessions
  return diary.relatedSessions
    .slice(0, 3)
    .map(
      (s) => `
Session: ${s.sessionPath}${s.origin?.kind === "remote" ? ` (remote host: ${s.origin.host ?? "unknown"})` : ""}
Agent: ${s.agent}
Snippet: ${s.snippet}
---`,
    )
    .join("\n");
}

export function formatCassHistory(hits: CassHit[]): string {
  if (!hits || hits.length === 0) {
    return "RELATED HISTORY FROM OTHER AGENTS:\n\n(None found)";
  }
  return (
    "RELATED HISTORY FROM OTHER AGENTS:\n\n" +
    hits
      .map(
        (h) => `
Session: ${h.source_path || (h as any).sessionPath}
Agent: ${h.agent || "unknown"}
Snippet: "${h.snippet}"
---`,
      )
      .join("\n")
  );
}

// --- Helper: Deduplication ---

export function hashDelta(delta: PlaybookDelta): string {
  if (delta.type === "add") {
    // Category differences shouldn't allow duplicate rule content to re-enter the system.
    // Applicability is part of identity: identical advice learned for two
    // projects must survive until each project receives its own rule.
    const scope = ruleScopeKey(delta.bullet) ?? JSON.stringify(["workspace", "unresolved", delta.sourceSession]);
    const interpretation = ruleInterpretationKey(delta.bullet);
    return `add:${scope}:${interpretation}:${ruleTextKey(delta.bullet.content)}`;
  }
  if (delta.type === "replace") {
    return `replace:${delta.bulletId}:${ruleTextKey(delta.newContent)}`;
  }

  // Only types with bulletId fall through here
  if ("bulletId" in delta) {
    return `${delta.type}:${delta.bulletId}`;
  }

  // Merge delta handling
  if (delta.type === "merge") {
    return `merge:${[...delta.bulletIds].sort().join(",")}`;
  }

  // Fallback for unexpected types
  return JSON.stringify(delta);
}

/**
 * Rule texts proposed so far in this reflection (new, replacement, and merged
 * wording). Later passes are shown them: without that, each pass re-derives
 * the same insights in new words, and only exact repeats are removed (#96).
 */
export function proposedRuleTexts(deltas: readonly PlaybookDelta[]): string[] {
  const texts = deltas.flatMap((delta) =>
    delta.type === "add" ? [delta.bullet.content]
      : delta.type === "replace" ? [delta.newContent]
        : delta.type === "merge" ? [delta.mergedContent]
          : []);
  return Array.from(new Set(texts.filter((text) => typeof text === "string" && text.trim() !== "")));
}

export function deduplicateDeltas(
  newDeltas: PlaybookDelta[],
  existing: PlaybookDelta[],
): PlaybookDelta[] {
  const seen = new Set(existing.map(hashDelta));
  return newDeltas.filter((d) => {
    const h = hashDelta(d);
    if (seen.has(h)) return false;
    seen.add(h);
    return true;
  });
}

// --- Main Reflector ---

// OpenAI strict-mode requirements (issue #44):
//   - every property in each object must appear in the `required` array
//   - optional fields must use a null union (`.nullable()`, not `.optional()`)
//   - every object must set `additionalProperties: false` (via `.strict()`)
//   - discriminated unions translate to `anyOf` and each variant must comply
// The internal `PlaybookBullet` model has ~30 tracking fields (timestamps,
// counters, embeddings, …) that are filled in by `addBullet()` at persistence
// time, not by the LLM. We therefore expose a minimal, strict-compliant
// LLM-facing schema here and let the downstream code enrich it. Field list
// mirrors what curate.ts consumes from `delta.bullet`.
const LLMNewBulletSchema = z
  .object({
    content: z.string(),
    category: z.string(),
    kind: BulletKindEnum.nullable(),
    type: BulletTypeEnum.nullable(),
    isNegative: z.boolean().nullable(),
    scope: BulletScopeEnum.nullable(),
    scopeKey: z.string().nullable(),
    workspace: z.string().nullable(),
    searchPointer: z.string().nullable(),
    tags: z.array(z.string()).nullable(),
  })
  .strict();

const LLMAddDeltaSchema = z
  .object({
    type: z.literal("add"),
    bullet: LLMNewBulletSchema,
    reason: z.string(),
    evidence: z.array(z.string()),
  })
  .strict();

const LLMHelpfulDeltaSchema = z
  .object({
    type: z.literal("helpful"),
    bulletId: z.string(),
    context: z.string().nullable(),
    evidence: z.array(z.string()),
  })
  .strict();

const LLMHarmfulDeltaSchema = z
  .object({
    type: z.literal("harmful"),
    bulletId: z.string(),
    reason: HarmfulReasonEnum.nullable(),
    context: z.string().nullable(),
    evidence: z.array(z.string()),
  })
  .strict();

const LLMReplaceDeltaSchema = z
  .object({
    type: z.literal("replace"),
    bulletId: z.string(),
    newContent: z.string(),
    reason: z.string().nullable(),
  })
  .strict();

const LLMDeprecateDeltaSchema = z
  .object({
    type: z.literal("deprecate"),
    bulletId: z.string(),
    reason: z.string(),
    replacedBy: z.string().nullable(),
  })
  .strict();

const LLMMergeDeltaSchema = z
  .object({
    type: z.literal("merge"),
    bulletIds: z.array(z.string()),
    mergedContent: z.string(),
    reason: z.string().nullable(),
  })
  .strict();

// z.union, not z.discriminatedUnion: zod 4 emits `oneOf` for discriminated
// unions, which OpenAI strict structured outputs reject; plain unions emit
// `anyOf`, which every provider accepts. Each variant's `type` literal is
// distinct, so parsing is unchanged.
const LLMPlaybookDeltaSchema = z.union([
  LLMAddDeltaSchema,
  LLMHelpfulDeltaSchema,
  LLMHarmfulDeltaSchema,
  LLMReplaceDeltaSchema,
  LLMDeprecateDeltaSchema,
  LLMMergeDeltaSchema,
]);

// Provenance belongs to CM, not to the model. Leaving sourceSession out of
// the native output contract also removes three nullable parameters: the
// reflector has 14 union-typed properties, below Anthropic's limit of 16
// (#103), while retaining OpenAI's all-properties-required contract (#44).
const ReflectorOutputSchema = z
  .object({
    deltas: z.array(LLMPlaybookDeltaSchema),
  })
  .strict();

// Prompt-only providers can still echo a sourceSession from the diary or
// an earlier prompt. Accept that one system-owned field when supplied, but
// never require or trust it (#104). Keep every other field and unknown-key
// check strict; malformed rule content must still fail validation.
const IgnoredSourceSessionSchema = z.string().nullable().optional();
const ReflectorOutputWithProvenanceSchema = ReflectorOutputSchema.extend({
  deltas: z.array(z.union([
    LLMAddDeltaSchema.extend({ sourceSession: IgnoredSourceSessionSchema }),
    LLMHelpfulDeltaSchema.extend({ sourceSession: IgnoredSourceSessionSchema }),
    LLMHarmfulDeltaSchema.extend({ sourceSession: IgnoredSourceSessionSchema }),
    LLMReplaceDeltaSchema,
    LLMDeprecateDeltaSchema,
    LLMMergeDeltaSchema,
  ])),
});

type LLMReflectorDelta = z.infer<typeof LLMPlaybookDeltaSchema>;

/**
 * Normalize an LLM-produced delta (strict schema with nullable fields) to a
 * domain `PlaybookDelta`. Null LLM values collapse to `undefined` so they
 * stop being serialized and match the domain's `.optional()` contract.
 * Provenance for additions and feedback always comes from the diary being
 * reflected on, regardless of any sourceSession echoed by a CLI provider.
 */
function normalizeLLMDelta(d: LLMReflectorDelta, sessionPath: string): PlaybookDelta {
  switch (d.type) {
    case "add":
      return {
        type: "add",
        bullet: {
          content: d.bullet.content,
          category: d.bullet.category,
          ...(d.bullet.kind !== null ? { kind: d.bullet.kind } : {}),
          ...(d.bullet.type !== null ? { type: d.bullet.type } : {}),
          ...(d.bullet.isNegative !== null ? { isNegative: d.bullet.isNegative } : {}),
          ...(d.bullet.scope !== null ? { scope: d.bullet.scope } : {}),
          ...(d.bullet.scopeKey !== null ? { scopeKey: d.bullet.scopeKey } : {}),
          ...(d.bullet.workspace !== null ? { workspace: d.bullet.workspace } : {}),
          ...(d.bullet.searchPointer !== null ? { searchPointer: d.bullet.searchPointer } : {}),
          ...(d.bullet.tags !== null ? { tags: d.bullet.tags } : {}),
        },
        reason: d.reason,
        // Provenance is authoritative: a rule's source is ALWAYS the diary
        // being reflected on, never a value the LLM supplied. The reflector
        // prompt omits sourceSession, but a CLI model can still echo or
        // hallucinate a path. It must not write a fabricated source into the
        // rule's provenance (see issue #58). Always overwrite with sessionPath.
        sourceSession: sessionPath,
      };
    case "helpful":
      return {
        type: "helpful",
        bulletId: d.bulletId,
        sourceSession: sessionPath,
        ...(d.context !== null ? { context: d.context } : {}),
      };
    case "harmful":
      return {
        type: "harmful",
        bulletId: d.bulletId,
        sourceSession: sessionPath,
        ...(d.reason !== null ? { reason: d.reason } : {}),
        ...(d.context !== null ? { context: d.context } : {}),
      };
    case "replace":
      return {
        type: "replace",
        bulletId: d.bulletId,
        newContent: d.newContent,
        ...(d.reason !== null ? { reason: d.reason } : {}),
      };
    case "deprecate":
      return {
        type: "deprecate",
        bulletId: d.bulletId,
        reason: d.reason,
        ...(d.replacedBy !== null ? { replacedBy: d.replacedBy } : {}),
      };
    case "merge":
      return {
        type: "merge",
        bulletIds: d.bulletIds,
        mergedContent: d.mergedContent,
        ...(d.reason !== null ? { reason: d.reason } : {}),
      };
  }
}

// Early exit logic
export function shouldExitEarly(
  iteration: number,
  deltasThisIteration: number,
  totalDeltas: number,
  config: Config,
): boolean {
  if (deltasThisIteration === 0) return true;
  if (totalDeltas >= 50) return true;
  const maxIterations = config.maxReflectorIterations ?? 3;
  if (iteration >= maxIterations - 1) return true;
  return false;
}

export interface ReflectionSourceQuote {
  quote: string;
  /** A quotation is evidence only in the provider part where it was returned. */
  sourcePart: number;
}

export interface ReflectionResult {
  deltas: PlaybookDelta[];
  decisionLog: DecisionLogEntry[];
  /** Exact current-source quotations, verified by CM rather than trusted from the model. */
  sourceEvidence?: ReadonlyMap<PlaybookDelta, readonly ReflectionSourceQuote[]>;
  /** Contiguous source parts before the final provider privacy pass. */
  sourceChunks?: readonly string[];
  sourceMode?: "single" | "chunked";
  /** Includes source-rule policies applied before the provider saw these quotations. */
  sourceSanitization?: Config["sanitization"];
  /** Do not replace an unverified rule-specific judgment with a generic session vote. */
  unverifiedFeedbackIds?: readonly string[];
  /** No extraction ran; feedback may still be committed without acknowledging source learning. */
  skipped?: "llm-disabled";
  /**
   * Error that interrupted reflection, including failures after a successful
   * pass. Earlier proposals remain in deltas for inspection, but an incomplete
   * session must not be committed or marked processed.
   */
  failure?: string;
}

function verifiedSourceQuotes(value: unknown, source: string | undefined): string[] {
  if (!source || !Array.isArray(value) || value.length === 0 ||
      !value.every(quote => typeof quote === "string" && quote.trim().length > 0 && source.includes(quote))) return [];
  return [...new Set(value as string[])];
}

function retainModelEvidence(
  delta: PlaybookDelta,
  quotes: unknown,
  source: string | undefined,
  evidence: Map<PlaybookDelta, readonly ReflectionSourceQuote[]>,
  unverified: Set<string>,
  decisionLog: DecisionLogEntry[],
  sourcePart: number,
): boolean {
  if (delta.type !== "add" && delta.type !== "helpful" && delta.type !== "harmful") return true;
  const verified = verifiedSourceQuotes(quotes, source);
  if (delta.type !== "add" && verified.length === 0) {
    unverified.add(delta.bulletId);
    decisionLog.push({
      timestamp: now(), phase: "feedback", action: "rejected", bulletId: delta.bulletId,
      reason: "Ignored model feedback without exact quotations from the current source part.",
    });
    return false;
  }
  // Even an empty array is authoritative: a novel draft can still be useful,
  // but its resemblance to an old instruction is not evidence of another use.
  evidence.set(delta, verified.map(quote => ({ quote, sourcePart })));
  return true;
}

function deduplicateWithEvidence(
  proposed: PlaybookDelta[],
  existing: PlaybookDelta[],
  evidence: Map<PlaybookDelta, readonly ReflectionSourceQuote[]>,
): PlaybookDelta[] {
  const byHash = new Map(existing.map(delta => [hashDelta(delta), delta]));
  const unique: PlaybookDelta[] = [];
  for (const delta of proposed) {
    const hash = hashDelta(delta);
    const previous = byHash.get(hash);
    if (previous) {
      const quotes = evidence.get(delta);
      if (quotes) {
        const uniqueQuotes = new Map([...(evidence.get(previous) ?? []), ...quotes]
          .map(witness => [JSON.stringify([witness.sourcePart, witness.quote]), witness]));
        evidence.set(previous, [...uniqueQuotes.values()]);
      }
      evidence.delete(delta);
    } else {
      byHash.set(hash, delta);
      unique.push(delta);
    }
  }
  return unique;
}

/** Intentional no-LLM mode, distinct from a provider that was tried and failed. */
export function isReflectionDisabled(io?: LLMIO): boolean {
  if (io || process.env.CASS_MEMORY_LLM !== "none") return false;
  // Subprocess fixtures supply actual reflector output even in no-LLM mode.
  // Invalid fixtures fall through to the same disabled path as the reflector.
  try {
    const stubs = JSON.parse(process.env.CM_REFLECTOR_STUBS ?? "null");
    return !Array.isArray(stubs) || !stubs.every(entry => Array.isArray(entry?.deltas));
  } catch {
    return true;
  }
}

export async function reflectOnSession(
  diary: DiaryEntry,
  playbook: Playbook,
  config: Config,
  io?: LLMIO,
  sessionContent?: string,
): Promise<ReflectionResult> {
  log(`Reflecting on diary ${diary.id}...`);

  // Stubbed flow for subprocess E2E tests: CM_REFLECTOR_STUBS contains an array
  // of { deltas } objects. This is only checked when `io` is NOT provided,
  // since unit/integration tests should pass a mock LLMIO directly.
  if (!io) {
    const stubEnv = process.env.CM_REFLECTOR_STUBS;
    if (stubEnv) {
      try {
        const stubIterations: { deltas: Array<PlaybookDelta & { evidence?: unknown }> }[] = JSON.parse(stubEnv);
        const collected: PlaybookDelta[] = [];
        const sourceEvidence = new Map<PlaybookDelta, readonly ReflectionSourceQuote[]>();
        const unverifiedFeedbackIds = new Set<string>();
        const decisionLog: DecisionLogEntry[] = [];
        const source = sessionContent === undefined ? undefined : sanitize(sessionContent, getSanitizeConfig(config));

        for (const iteration of stubIterations) {
          const injected: PlaybookDelta[] = [];
          for (const { evidence, ...raw } of iteration.deltas) {
            const delta = raw.type === "add" || raw.type === "helpful" || raw.type === "harmful"
              ? { ...raw, sourceSession: diary.sessionPath } : raw;
            if (retainModelEvidence(delta, evidence, source, sourceEvidence, unverifiedFeedbackIds, decisionLog, 0)) injected.push(delta);
          }
          collected.push(...deduplicateWithEvidence(injected, collected, sourceEvidence));
        }

        return {
          deltas: collected, decisionLog, sourceEvidence, sourceSanitization: config.sanitization,
          sourceChunks: sessionContent === undefined ? [] : [sessionContent], sourceMode: "single",
          unverifiedFeedbackIds: [...unverifiedFeedbackIds],
        };
      } catch (err) {
        log(
          `Failed to parse CM_REFLECTOR_STUBS: ${err instanceof Error ? err.message : String(err)}`,
        );
        // fall through to real flow
      }
    }
  }

  const allDeltas: PlaybookDelta[] = [];
  const decisionLog: DecisionLogEntry[] = [];
  const sourceEvidence = new Map<PlaybookDelta, readonly ReflectionSourceQuote[]>();
  const unverifiedFeedbackIds = new Set<string>();

  // LLM-free mode (CASS_MEMORY_LLM=none, mirrored from the diary fast path):
  // there is nothing to reflect with, and that is a configured choice, not a
  // failure. Injected io (tests) still runs so shims keep working.
  if (!io && process.env.CASS_MEMORY_LLM === "none") {
    decisionLog.push({
      timestamp: now(),
      phase: "add",
      action: "skipped",
      reason: "LLM disabled (CASS_MEMORY_LLM=none); no reflection performed",
      details: { llmDisabled: true },
    });
    return { deltas: allDeltas, decisionLog, skipped: "llm-disabled" };
  }

  // Resolve per attempt: availability and runtime failover can switch between
  // native structured output and a prompt-only CLI or JSON-mode backend.
  const outputSchema = (providerConfig: Config) =>
    providerConfig.provider === "cli" || usesJsonModeFallback(providerConfig.provider, providerConfig.disableStructuredOutputs)
      ? ReflectorOutputWithProvenanceSchema
      : ReflectorOutputSchema;

  let failure: string | undefined;
  let inputConfig = config;
  let inputDiary = diary;
  let existingBullets: string;
  const protectedRuleIds = new Set<string>();
  try {
    const diaries = getSanitizeConfig(config).enabled
      ? [...(await loadRuleSourceDiaries(playbook.bullets, config)).values(), diary] : [];
    const sanitization = await resolveRuleSanitization(playbook.bullets, config, { diaries });
    inputConfig = { ...config, sanitization };
    const policy = { ...sanitization, extraPatterns: sanitization.enabled ? compileExtraPatterns(sanitization.extraPatterns) : [] };
    const redact = (text: string) => sanitize(text, policy);
    // A masked instruction or selector is a different rule. Withhold it from
    // model judgments without changing the exact stored definition or ID.
    // If legacy occurrences share an ID, protect every occurrence of that ID.
    for (const bullet of playbook.bullets) {
      if ([bullet.id, bullet.content, bullet.category, bullet.scope, bullet.scopeKey,
        bullet.workspace, bullet.kind, bullet.type].some(value =>
        typeof value === "string" && redact(value) !== value)) protectedRuleIds.add(bullet.id);
    }
    const inputBullets = playbook.bullets.filter(bullet => !protectedRuleIds.has(bullet.id));
    inputDiary = {
      ...diary,
      sessionPath: redact(diary.sessionPath),
      agent: redact(diary.agent),
      ...(diary.workspace !== undefined ? { workspace: redact(diary.workspace) } : {}),
      accomplishments: diary.accomplishments.map(redact),
      decisions: diary.decisions.map(redact),
      challenges: diary.challenges.map(redact),
      preferences: diary.preferences.map(redact),
      keyLearnings: diary.keyLearnings.map(redact),
      tags: diary.tags.map(redact),
      searchAnchors: diary.searchAnchors.map(redact),
      relatedSessions: diary.relatedSessions.map(related => ({
        ...related, sessionPath: redact(related.sessionPath), agent: redact(related.agent),
        snippet: redact(related.snippet),
        ...(related.origin ? { origin: {
          ...related.origin,
          ...(related.origin.host ? { host: redact(related.origin.host) } : {}),
        } } : {}),
      })),
    };
    // A policy can match only the rendered context (for example a bracketed
    // ID, or a category followed by a directive). The provider must not see
    // a masked interpretation that still authorizes edits to its raw rule.
    const rendered = selectBulletsForPrompt(inputBullets, inputDiary);
    existingBullets = rendered.text;
    if (redact(rendered.text) !== rendered.text) {
      for (const bullet of inputBullets) protectedRuleIds.add(bullet.id);
      existingBullets = "(Playbook is empty)";
    }
    if (protectedRuleIds.size > 0) decisionLog.push({
      timestamp: now(), phase: "add", action: "skipped",
      reason: "Withheld protected rule definitions from reflection; their exact instructions cannot be evaluated under the current source policies.",
      details: { protectedRules: protectedRuleIds.size },
    });
    // A real ID can still appear in the transcript or related history when
    // its current instruction didn't fit in the playbook prompt. Such an ID
    // does not authorize a grade or edit. Track occurrences so a partial
    // selection of legacy rules sharing an ID can't authorize either one.
    for (const bullet of inputBullets) {
      if (!rendered.included.has(bullet)) protectedRuleIds.add(bullet.id);
    }
  } catch {
    return { deltas: allDeltas, decisionLog, failure: new RulePrivacyError().message };
  }
  const cassHistory = await getCassHistoryForDiary(inputDiary, inputConfig);

  const maxIterations = config.maxReflectorIterations ?? 3;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    return { deltas: allDeltas, decisionLog, failure: "maxReflectorIterations must be a positive integer" };
  }
  let chunks: Array<string | undefined>;
  try {
    chunks = sessionContent?.trim() ? splitReflectorSessionContent(sessionContent, inputConfig) : [undefined];
  } catch (err) {
    return { deltas: allDeltas, decisionLog, failure: err instanceof Error ? err.message : String(err) };
  }

  sourceCoverage: for (const [chunkIndex, chunk] of chunks.entries()) {
    const sourceWindow = chunk === undefined ? undefined : { index: chunkIndex, total: chunks.length };
    const label = chunks.length > 1 ? `Source part ${chunkIndex + 1}/${chunks.length}: ` : "";
    const chunkStart = allDeltas.length;
    for (let i = 0; i < maxIterations; i++) {
      log(`${label}Reflection iteration ${i + 1}/${maxIterations}`);

      try {
        const output = await runReflector(
          outputSchema,
          inputDiary,
          existingBullets,
          cassHistory,
          i,
          inputConfig,
          io,
          proposedRuleTexts(allDeltas),
          chunk,
          sourceWindow,
        );

        // `output.deltas` are strict-mode LLM deltas (see issue #44) — null
        // fields must be collapsed to `undefined` before curation. Additions
        // and feedback get sourceSession from the diary, overriding any
        // provenance a prompt-only provider may have supplied.
        const proposedDeltas = output.deltas.map(raw => ({ raw, delta: normalizeLLMDelta(raw, diary.sessionPath) }));
        // A transcript/model can still mention a withheld ID. Do not turn a
        // judgment made without its complete definition into a stored edit.
        for (const { delta } of proposedDeltas) {
          if ((delta.type === "helpful" || delta.type === "harmful") && protectedRuleIds.has(delta.bulletId)) {
            unverifiedFeedbackIds.add(delta.bulletId);
          }
        }
        const allowed = proposedDeltas.filter(({ delta }) => delta.type === "add" ||
          (delta.type === "merge" ? delta.bulletIds.every(id => !protectedRuleIds.has(id))
            : !protectedRuleIds.has(delta.bulletId)));
        if (allowed.length !== proposedDeltas.length) decisionLog.push({
          timestamp: now(), phase: "add", action: "rejected",
          reason: "Ignored model changes to rules whose complete definitions were withheld from the prompt.",
          details: { rejectedDeltas: proposedDeltas.length - allowed.length },
        });

        // Match the provider's actual source rendering, including its second
        // privacy pass. The diary, history, and earlier chunks have no authority
        // to establish that the claimed behavior occurred in this part.
        const source = chunk === undefined ? undefined : sanitize(chunk, getSanitizeConfig(inputConfig));
        const validDeltas = allowed.filter(({ raw, delta }) => retainModelEvidence(
          delta, "evidence" in raw ? raw.evidence : undefined, source,
          sourceEvidence, unverifiedFeedbackIds, decisionLog, chunkIndex,
        )).map(({ delta }) => delta);
        const uniqueDeltas = deduplicateWithEvidence(validDeltas, allDeltas, sourceEvidence);
        const duplicatesRemoved = validDeltas.length - uniqueDeltas.length;

        decisionLog.push({
          timestamp: now(),
          phase: "add",
          action: uniqueDeltas.length > 0 ? "accepted" : "skipped",
          reason: `${label}Iteration ${i + 1}: ${uniqueDeltas.length} unique deltas (${duplicatesRemoved} duplicates removed)`,
          details: {
            iteration: i + 1,
            ...(sourceWindow ? { sourcePart: chunkIndex + 1, sourceParts: chunks.length } : {}),
            generatedCount: proposedDeltas.length,
            uniqueCount: uniqueDeltas.length,
            duplicatesRemoved,
          },
        });

        allDeltas.push(...uniqueDeltas);

        // Rejected feedback is not an empty extraction response: allow the
        // remaining bounded passes to recover independent lessons. An empty
        // response or safety limit ends only this part's extra passes.
        const chunkDeltas = allDeltas.length - chunkStart;
        if (shouldExitEarly(i, proposedDeltas.length, chunkDeltas, config)) {
          const reason = proposedDeltas.length === 0 ? "no deltas"
            : chunkDeltas >= 50 ? `reached ${chunkDeltas} total deltas`
              : `reached ${maxIterations} iterations`;
          decisionLog.push({
            timestamp: now(),
            phase: "add",
            action: "skipped",
            reason: `${label}Early exit at iteration ${i + 1}: ${reason}`,
            details: {
              iteration: i + 1, totalDeltas: allDeltas.length,
              ...(sourceWindow ? { sourcePart: chunkIndex + 1, sourceParts: chunks.length } : {}),
            },
          });
          log(`${label}Ending reflection passes.`);
          break;
        }
      } catch (err) {
        decisionLog.push({
          timestamp: now(),
          phase: "add",
          action: "rejected",
          reason: `${label}Iteration ${i + 1} failed: ${err instanceof Error ? err.message : String(err)}`,
          details: {
            iteration: i + 1, error: String(err),
            ...(sourceWindow ? { sourcePart: chunkIndex + 1, sourceParts: chunks.length } : {}),
          },
        });
        log(`${label}Reflection iteration ${i + 1} failed: ${err}`);
        failure = err instanceof Error ? err.message : String(err);
        break sourceCoverage;
      }
    }
  }

  return {
    deltas: allDeltas, decisionLog, sourceEvidence, sourceSanitization: inputConfig.sanitization,
    sourceChunks: chunks.filter((chunk): chunk is string => chunk !== undefined), sourceMode: "chunked",
    unverifiedFeedbackIds: [...unverifiedFeedbackIds], ...(failure === undefined ? {} : { failure }),
  };
}
