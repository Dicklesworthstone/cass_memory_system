import path from "node:path";
import { clauseConflict, directivesDisagree, splitDirectiveClauses, type ConflictEvidence, type DirectiveClause, type ParsedDirective } from "./directives.js";
export { directivesDisagree, splitDirectiveClauses, type ConflictEvidence } from "./directives.js";
import { addBullet, appendValidationHistory, applyFeedbackInversion, createFeedbackAppender, deprecateBullet, findBullet, getActiveBullets, isAntiPattern, isFeedbackRetired, type MergedPlaybookWithSources, ruleWorkspace, snapshotRuleDefinition } from "./playbook.js";
import { checkForDemotion, checkForPromotion, getDecayedCounts, SCORE_FEEDBACK_DEPRECATION_REASON } from "./scoring.js";
import { cosineSimilarity, type SemanticDedupIndex } from "./semantic.js";
import type {
  Config,
  CurationResult,
  DecisionLogEntry,
  FeedbackEvent,
  InversionReport,
  NewBulletData,
  Playbook,
  PlaybookBullet,
  PlaybookDelta,
  RuleValidationRecord,
} from "./types.js";
import {
  extractAgentFromPath,
  hashContent,
  jaccardSimilarity,
  jaccardSimilaritySets,
  ruleTextKey,
  log,
  now,
  parseRemoteSessionReference,
  tokenize,
} from "./utils.js";
import { canonicalWorkspacePath, normalizeWorkspacePath, ruleScopeKey, sameRuleInterpretation, sameRuleScope, workspaceMatches } from "./workspace.js";

/** Evidence belongs to the instruction that earned it, including draft observations. */
export function hasRuleEvidence(bullet: PlaybookBullet): boolean {
  return bullet.state === "active" || bullet.maturity !== "candidate" || bullet.pinned ||
    !!bullet.lastValidatedAt || bullet.feedbackEvents.length > 0 || bullet.helpfulCount > 0 ||
    bullet.harmfulCount > 0 || !!bullet.feedbackInversion || !!bullet.retractedFeedbackKeys?.length ||
    !!bullet.validationHistory?.some(record => record.evidence.length > 0);
}

/** Retirement must not rely on a successor disputed in this curation batch. */
export function disputedSuccessorIds(deltas: readonly PlaybookDelta[]): Set<string> {
  return new Set(deltas.flatMap(delta =>
    delta.type === "harmful" || delta.type === "deprecate" ? [delta.bulletId] : []));
}

/** IDs may repeat in a legacy playbook. A proposal cannot name one occurrence. */
export function ambiguousRuleIds(playbook: Playbook): Set<string> {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const bullet of playbook.bullets) {
    if (seen.has(bullet.id)) ambiguous.add(bullet.id);
    seen.add(bullet.id);
  }
  return ambiguous;
}

function sameValidationDefinition(a: NewBulletData, b: RuleValidationRecord["rule"], targetWorkspace?: string): boolean {
  const definition = snapshotRuleDefinition(a);
  const withOwner = (rule: RuleValidationRecord["rule"]) => ({ ...rule,
    workspace: rule.scope === "workspace" ? rule.workspace?.trim() || targetWorkspace : rule.workspace });
  return definition.content === b.content && definition.kind === b.kind && definition.type === b.type &&
    definition.isNegative === b.isNegative && sameRuleScope(withOwner(definition), withOwner(b));
}

/** Current independent support must describe the exact instruction being activated. */
function qualifiedRuleValidation(
  record: RuleValidationRecord | undefined,
  definition: NewBulletData,
  options: { targetWorkspace?: string } = {},
): record is RuleValidationRecord {
  if (!record || record.method !== "history" || record.verdict !== "ACCEPT" ||
      record.suggestedState !== "active" || record.historyIssues?.length ||
      !record.sourceSession.trim() ||
      (record.rule.scope !== "global" && record.rule.scope !== "workspace" && !record.rule.scopeKey?.trim()) ||
      !sameValidationDefinition(definition, record.rule, options.targetWorkspace)) return false;

  const sessionKey = (sessionPath: string, host?: string) => {
    if (host) return JSON.stringify(["remote", host, sessionPath]);
    try {
      const remote = parseRemoteSessionReference(sessionPath);
      return remote ? JSON.stringify(["remote", remote.host, remote.sessionPath]) : normalizeWorkspacePath(sessionPath);
    } catch {
      return undefined; // Malformed remote provenance cannot authorize retirement.
    }
  };
  const proposingSession = sessionKey(record.sourceSession);
  if (!proposingSession) return false;
  const independent = new Set<string>();
  for (const evidence of record.evidence) {
    if (!evidence.supports || !evidence.sessionPath.trim() || !evidence.snippet.trim()) return false;
    const host = evidence.origin?.kind === "remote"
      ? evidence.origin.sshTarget ?? evidence.origin.host : evidence.host;
    const identity = sessionKey(evidence.sessionPath, host);
    // These are transcript addresses, not credentials; equality enforces independent evidence.
    if (!identity || identity === proposingSession) return false; // ubs:ignore[javascript.ctcompare.unsafe_secret_compare]
    independent.add(identity);
  }
  return independent.size >= 5;
}

/** Only this operation's trusted, exact observation can authorize destructive succession. */
export function qualifiedSuccessorValidation(
  record: RuleValidationRecord | undefined,
  definition: NewBulletData,
  sources: readonly PlaybookBullet[],
  options: { targetWorkspace?: string } = {},
): record is RuleValidationRecord {
  if (!qualifiedRuleValidation(record, definition, options) ||
      sources.length === 0 || record.replacedRules?.length !== sources.length) return false;
  const expected = new Map(record.replacedRules.map(source => [source.id, source.rule]));
  return expected.size === sources.length && new Set(sources.map(source => source.id)).size === sources.length &&
    sources.every(source => expected.has(source.id) &&
      sameValidationDefinition(source, expected.get(source.id)!, options.targetWorkspace));
}

/** Establish the successor before callers retire sources, without transferring earned feedback. */
export function establishValidatedSuccessor(
  targetPlaybook: Playbook,
  definition: NewBulletData,
  sources: readonly PlaybookBullet[],
  record: RuleValidationRecord | undefined,
  config: Config,
  options: { targetWorkspace?: string; sourceAgentsBySession?: ReadonlyMap<string, string>; reason?: string;
    disputedSuccessors?: ReadonlySet<string>; ambiguousIds?: ReadonlySet<string>; shadowedIds?: ReadonlySet<string> } = {},
): PlaybookBullet | undefined {
  if (!qualifiedSuccessorValidation(record, definition, sources, options)) return undefined;
  const matches = targetPlaybook.bullets.filter(bullet => sameValidationDefinition(bullet, record.rule, options.targetWorkspace));
  if (matches.some(bullet => options.disputedSuccessors?.has(bullet.id))) return undefined;
  // replacedBy stores an ID. In a repository a same-ID rule in its own
  // playbook wins lookup, even when the global definition is an exact match.
  let successor = matches.find(bullet => !options.shadowedIds?.has(bullet.id) &&
    !bullet.deprecated && bullet.maturity !== "deprecated" && bullet.state !== "retired");
  if (successor && (options.ambiguousIds ?? ambiguousRuleIds(targetPlaybook)).has(successor.id)) return undefined;
  // A retired or shadowed exact match cannot be revived or cloned to bypass the guard.
  if (!successor && matches.length > 0) return undefined;
  if (!successor) {
    successor = addBullet(targetPlaybook, {
      content: definition.content, category: definition.category,
      kind: definition.kind, type: definition.type, isNegative: definition.isNegative,
      scope: definition.scope, scopeKey: definition.scopeKey, workspace: definition.workspace,
      tags: definition.tags, searchPointer: definition.searchPointer,
    }, record.sourceSession, config.scoring.decayHalfLifeDays,
    options.sourceAgentsBySession?.get(record.sourceSession));
  }
  successor.sourceSessions = [...new Set([
    ...successor.sourceSessions, record.sourceSession, ...sources.flatMap(source => source.sourceSessions),
  ])];
  successor.sourceAgents = [...new Set([
    ...successor.sourceAgents,
    options.sourceAgentsBySession?.get(record.sourceSession) ?? extractAgentFromPath(record.sourceSession),
    ...sources.flatMap(source => source.sourceAgents),
  ])];
  successor.tags = [...new Set([...successor.tags, ...(definition.tags ?? []), ...sources.flatMap(source => source.tags)])];
  appendValidationHistory(successor, [...sources.flatMap(source => source.validationHistory ?? []), record]);
  successor.state = "active";
  successor.lastValidatedAt = record.validatedAt;
  successor.updatedAt = now();
  if (options.reason?.trim()) successor.reasoning = options.reason.trim();
  return successor;
}

function findSimilarBulletFromMeta(
  newTokens: Set<string>,
  metaList: ConflictMeta[],
  threshold: number,
  newClauses: DirectiveClause[],
): PlaybookBullet | undefined {
  let bestDeprecated: PlaybookBullet | undefined;

  for (const meta of metaList) {
    const b = meta.bullet;
    // "Mock the database in unit tests" and "Never mock the database in unit
    // tests" share 6 of 7 tokens; word overlap alone would merge them.
    if (directivesDisagree(newClauses, meta.clauses)) continue;
    const isDeprecated =
      Boolean(b.deprecated) || b.maturity === "deprecated" || b.state === "retired";

    // Fast skip based on size difference
    // Jaccard = intersection / union.
    // Max intersection = min(A, B). Min union = max(A, B).
    // Max Jaccard = min(A, B) / max(A, B).
    const sizeA = newTokens.size;
    const sizeB = meta.tokens.size;
    // Exact text has already been checked. Empty token sets give no evidence
    // that two different instructions should reinforce the same rule.
    if (sizeA === 0 || sizeB === 0) continue;

    const maxPossible = Math.min(sizeA, sizeB) / Math.max(sizeA, sizeB);
    if (maxPossible < threshold) continue;

    const sim = jaccardSimilaritySets(newTokens, meta.tokens);
    if (sim >= threshold) {
      if (!isDeprecated) {
        return b; // Return active match immediately (priority)
      }
      if (!bestDeprecated) {
        bestDeprecated = b; // Save deprecated match as fallback
      }
    }
  }

  return bestDeprecated;
}

/** Validate a merge before creating replacements or retiring any source. */
export function validateMergeSources(
  bullets: PlaybookBullet[],
  mergedContent: string,
  options: { allowImplicitWorkspace?: boolean } = {},
): string | null {
  if (bullets.length < 2 || new Set(bullets.map((b) => b.id)).size !== bullets.length) {
    return "A merge requires at least two distinct source rules";
  }
  if (!mergedContent.trim()) return "Merged content must not be empty";
  if (bullets.some((b) => b.deprecated || b.maturity === "deprecated" || b.state === "retired")) {
    return "A merge cannot retire or revive already inactive source rules";
  }
  const first = bullets[0];
  if (bullets.some((b) => !sameRuleScope(first, b, options))) {
    return "A merge requires source rules with the same applicability";
  }
  if (bullets.some((b) => !sameRuleInterpretation(first, b))) {
    return "A merge cannot combine rules and anti-patterns";
  }
  const replacement = splitDirectiveClauses(mergedContent);
  const clauses = bullets.map((b) => splitDirectiveClauses(b.content));
  for (let i = 0; i < clauses.length; i++) {
    if (clauseConflict(clauses[i], replacement, { guard: true })) return "Merged content directly opposes a source rule";
    for (let j = i + 1; j < clauses.length; j++) {
      if (clauseConflict(clauses[i], clauses[j], { guard: true })) return "Opposing source rules require review before merging";
    }
  }
  return null;
}

// Optimized metadata structure for conflict detection (and token-based dedup)
export interface ConflictMeta {
  bullet: PlaybookBullet;
  tokens: Set<string>;
  clauses: DirectiveClause[];
  reportClauses: DirectiveClause[];
}

export function computeConflictMeta(bullet: PlaybookBullet): ConflictMeta {
  const clauses = splitDirectiveClauses(bullet.content);
  return {
    bullet,
    tokens: new Set(tokenize(bullet.content)),
    clauses,
    reportClauses: isAntiPattern(bullet) ? splitDirectiveClauses(bullet.content, { pitfall: true }) : clauses,
  };
}

type ConflictScope = Partial<Pick<PlaybookBullet, "scope" | "scopeKey" | "workspace">>;
type ConflictRule = ConflictScope & Partial<Pick<PlaybookBullet, "type" | "kind" | "isNegative">>;

/** Scope metadata is part of applicability, independently of the rule's words. */
function createScopeMatcher(): (a: ConflictScope, b: ConflictScope) => boolean {
  const canonicalPaths = new Map<string, string>();
  const workspacePairs = new Map<string, boolean>();
  const canonical = (workspace: string): string => {
    let resolved = canonicalPaths.get(workspace);
    if (resolved === undefined) {
      resolved = canonicalWorkspacePath(workspace);
      canonicalPaths.set(workspace, resolved);
    }
    return resolved;
  };
  const within = (child: string, parent: string): boolean => {
    const relative = path.relative(parent, child);
    return relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };

  return (a, b) => {
    const aScope = a.scope ?? "global";
    const bScope = b.scope ?? "global";
    const aWorkspace = a.workspace?.trim();
    const bWorkspace = b.workspace?.trim();
    // A missing workspace may be implicit in a repo playbook. Its provenance
    // is unavailable here, so do not invent a scope for a confirmed match.
    if ((aScope === "workspace" && !aWorkspace) || (bScope === "workspace" && !bWorkspace)) {
      return false;
    }
    if (aScope !== bScope || aScope === "global") return true;
    if (aScope !== "workspace") {
      const aKey = a.scopeKey?.trim();
      const bKey = b.scopeKey?.trim();
      return !aKey || !bKey || aKey === bKey;
    }

    const aPath = canonical(aWorkspace!);
    const bPath = canonical(bWorkspace!);
    if (aPath === bPath) return true;
    // Most distinct projects are disjoint. Reject them without pairwise
    // filesystem work or storing an O(n^2) cache of negative comparisons.
    if (!within(aPath, bPath) && !within(bPath, aPath)) return false;
    const key = JSON.stringify([aPath, bPath].sort());
    const cached = workspacePairs.get(key);
    if (cached !== undefined) return cached;
    // Ancestor scopes can overlap, except across an independent nested repo.
    const overlaps = workspaceMatches(aWorkspace!, bWorkspace!) || workspaceMatches(bWorkspace!, aWorkspace!);
    if (workspacePairs.size >= 1024) workspacePairs.clear();
    workspacePairs.set(key, overlaps);
    return overlaps;
  };
}

export function detectConflicts(
  newContent: string,
  existingBullets: PlaybookBullet[],
  newRule: ConflictRule = {},
): { id: string; content: string; reason: string; evidence: ConflictEvidence }[] {
  const meta = existingBullets.map(computeConflictMeta);
  return detectConflictsWithMeta(newContent, meta, newRule);
}

export function detectConflictsWithMeta(
  newContent: string,
  existingMeta: ConflictMeta[],
  newRule: ConflictRule = {},
): { id: string; content: string; reason: string; evidence: ConflictEvidence }[] {
  const conflicts: { id: string; content: string; reason: string; evidence: ConflictEvidence }[] = [];
  const newClauses = splitDirectiveClauses(newContent, { pitfall: isAntiPattern(newRule) });
  if (newClauses.length === 0) return conflicts;
  const scopesOverlap = createScopeMatcher();

  for (const m of existingMeta) {
    // Skip deprecated/retired bullets - consistent with isDeprecated helper
    if (m.bullet.deprecated || m.bullet.maturity === "deprecated" || m.bullet.state === "retired")
      continue;
    const match = clauseConflict(newClauses, m.reportClauses);
    if (match && scopesOverlap(newRule, m.bullet)) {
      conflicts.push({ id: m.bullet.id, content: m.bullet.content, ...match });
    }
  }

  return conflicts;
}

export interface BulletConflictPair {
  a: { id: string; content: string };
  b: { id: string; content: string };
  reason: string;
  evidence: ConflictEvidence;
}

/**
 * Directly opposing pairs among active bullets, each pair reported once.
 * Index by actor/action/object head and compare only opposite polarities. This
 * avoids all-pairs topic scans on large, mostly compatible playbooks. Dense
 * genuinely conflicting groups still require work proportional to the output.
 */
export function findBulletConflicts(
  bullets: PlaybookBullet[],
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
): BulletConflictPair[] {
  const active = bullets
    .filter((b) => !(b.deprecated || b.maturity === "deprecated" || b.state === "retired"))
    .map((bullet) => {
      const workspace = ruleWorkspace(bullet, sources);
      return computeConflictMeta(workspace && workspace !== bullet.workspace ? { ...bullet, workspace } : bullet);
    });
  const pairs: BulletConflictPair[] = [];
  const scopesOverlap = createScopeMatcher();
  const index = new Map<string, { positive: Set<number>; negative: Set<number> }>();
  const key = (d: ParsedDirective) => {
    const object = d.object.split(/\s+(?:with|without|before|after|for|from|to|in|on|during|at|using)\b/, 1)[0];
    return `${d.actor}\0${d.verb}\0${object.split(" ").at(-1)}`;
  };
  // A conflict report never matches a contextual object, so it is not indexed.
  const indexed = (d: ParsedDirective | null): d is ParsedDirective => d !== null && !d.contextualObject;
  for (let i = 0; i < active.length; i++) {
    for (const clause of active[i].reportClauses) {
      const d = clause.directive;
      if (!indexed(d)) continue;
      const k = key(d);
      let group = index.get(k);
      if (!group) {
        group = { positive: new Set(), negative: new Set() };
        index.set(k, group);
      }
      (d.negative ? group.negative : group.positive).add(i);
    }
  }
  for (let i = 0; i < active.length; i++) {
    const candidates = new Set<number>();
    for (const clause of active[i].reportClauses) {
      const d = clause.directive;
      if (!indexed(d)) continue;
      const group = index.get(key(d))!;
      for (const j of d.negative ? group.positive : group.negative) {
        if (j > i) candidates.add(j);
      }
    }
    for (const j of [...candidates].sort((a, b) => a - b)) {
      if (!scopesOverlap(active[i].bullet, active[j].bullet)) continue;
      const match = clauseConflict(active[i].reportClauses, active[j].reportClauses);
      if (!match) continue;
      pairs.push({
        a: { id: active[i].bullet.id, content: active[i].bullet.content },
        b: { id: active[j].bullet.id, content: active[j].bullet.content },
        ...match,
      });
    }
  }
  return pairs;
}

// --- Helper: Decision Logging ---

function logDecision(
  decisionLog: DecisionLogEntry[],
  phase: DecisionLogEntry["phase"],
  action: DecisionLogEntry["action"],
  reason: string,
  options?: { bulletId?: string; content?: string; details?: Record<string, unknown> },
): void {
  decisionLog.push({
    timestamp: now(),
    phase,
    action,
    reason,
    bulletId: options?.bulletId,
    content: options?.content,
    details: options?.details,
  });
}

// --- Main Curator ---

/**
 * Most similar active bullet by embedding, at or above the index threshold.
 * Bullets without an embedding in the index are skipped.
 *
 * Sentence embeddings barely register negation ("Always commit lockfiles" and
 * "Never commit lockfiles" sit close together), so a candidate whose
 * directives disagree with the new rule (any negating clause on one side
 * only, or a clause-level conflict) is never treated as a duplicate:
 * reinforcing it would credit the opposite advice.
 */
function findSemanticDuplicateFromMeta(
  content: string,
  metaList: ConflictMeta[],
  index: SemanticDedupIndex,
): { bullet: PlaybookBullet; similarity: number } | undefined {
  const query = index.embeddings.get(hashContent(content));
  if (!query) return undefined;
  const clauses = splitDirectiveClauses(content);
  let best: { bullet: PlaybookBullet; similarity: number } | undefined;
  for (const meta of metaList) {
    const b = meta.bullet;
    if (b.deprecated || b.maturity === "deprecated" || b.state === "retired") continue;
    if (directivesDisagree(clauses, meta.clauses)) continue;
    const vector = index.embeddings.get(hashContent(b.content));
    if (!vector) continue;
    const similarity = cosineSimilarity(query, vector);
    if (similarity >= index.threshold && (!best || similarity > best.similarity)) {
      best = { bullet: b, similarity };
    }
  }
  return best;
}

/** Source attribution is created by reflection orchestration, never accepted from model deltas. */
export interface FeedbackAttribution {
  bySession: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  byDelta?: ReadonlyMap<PlaybookDelta, readonly string[]>;
  /** Includes already graded records when extraction resumed after feedback. */
  creationByDelta?: ReadonlyMap<PlaybookDelta, readonly string[]>;
  /** Includes all curation phases and target playbooks for each completed session. */
  judgedRules?: ReadonlyMap<string, ReadonlySet<string>>;
}

type FeedbackDelta = Extract<PlaybookDelta, { type: "helpful" | "harmful" }>;

function feedbackEvidenceFor(bulletId: string, delta: PlaybookDelta, attribution?: FeedbackAttribution): readonly string[] | undefined {
  return attribution?.byDelta?.get(delta) ??
    ("sourceSession" in delta && delta.sourceSession
      ? attribution?.bySession.get(delta.sourceSession)?.get(bulletId) : undefined);
}

function feedbackAlreadyRecordedForSession(bullet: PlaybookBullet, delta: FeedbackDelta): boolean {
  return bullet.feedbackEvents.some(event => event.type === delta.type &&
    !!event.sessionPath && !!delta.sourceSession && event.sessionPath === delta.sourceSession);
}

/** Check the curator's receipt semantics without consuming evidence or changing the rule. */
export function wouldAppendFeedback(bullet: PlaybookBullet, delta: FeedbackDelta, attribution?: FeedbackAttribution): boolean {
  const keys = feedbackEvidenceFor(bullet.id, delta, attribution);
  if (keys === undefined) return !feedbackAlreadyRecordedForSession(bullet, delta);
  return createFeedbackAppender(bullet, { preview: true })({
    type: delta.type, timestamp: now(), sessionPath: delta.sourceSession,
    transcriptEvidenceKeys: [...keys],
  });
}

export function curatePlaybook(
  targetPlaybook: Playbook,
  deltas: PlaybookDelta[],
  config: Config,
  contextPlaybook?: Playbook,
  options: {
    /** Embeddings for reworded-duplicate detection (see buildSemanticDedupIndex). */
    semanticIndex?: SemanticDedupIndex;
    /** Only a known repo target can give pathless workspace rules one owner. */
    allowImplicitWorkspace?: boolean;
    /** Actual repository owner used to bind portable rules to validation receipts. */
    targetWorkspace?: string;
    /** Includes ID collisions with stored occurrences hidden from this session. */
    ambiguousIds?: ReadonlySet<string>;
    /** IDs owned by an overriding layer when resolving stored replacement links. */
    shadowedIds?: ReadonlySet<string>;
    /** Only reflection batches whose additions passed the system validator set this. */
    useValidatedState?: boolean;
    feedbackAttribution?: FeedbackAttribution;
    /** Agent identity from each source diary, independent of the model's proposed rule. */
    sourceAgentsBySession?: ReadonlyMap<string, string>;
    /** Grounded validator output supplied by orchestration, never model-authored deltas. */
    validationRecords?: ReadonlyMap<PlaybookDelta, RuleValidationRecord>;
  } = {},
): CurationResult {
  // Use context playbook (merged) for dedup checks if available, otherwise target
  const referencePlaybook = contextPlaybook || targetPlaybook;

  // Optimization: Pre-compute maps for O(1) lookups and conflict detection.
  // This map tracks content hashes from BOTH the reference playbook AND newly added bullets in this batch.
  const bulletContentMap = new Map<string, PlaybookBullet[]>();
  const indexedHashes = new Map<PlaybookBullet, string>();
  const conflictMeta: ConflictMeta[] = [];
  const metadataByBullet = new Map<PlaybookBullet, ConflictMeta>();
  const ambiguousIds = options.ambiguousIds ?? ambiguousRuleIds(targetPlaybook);
  const targetById = new Map(targetPlaybook.bullets.map(bullet => [bullet.id, bullet]));
  const scopeKeys = new Map<PlaybookBullet, string | undefined>();
  const scopeKeyFor = (bullet: PlaybookBullet): string | undefined => {
    if (!scopeKeys.has(bullet)) scopeKeys.set(bullet, ruleScopeKey(bullet));
    return scopeKeys.get(bullet);
  };
  const inScope = (bullet: PlaybookBullet, incomingKey: string | undefined): boolean => {
    const existingKey = scopeKeyFor(bullet);
    if (existingKey === undefined || incomingKey === undefined) {
      // Portable repo rules have no absolute workspace. Their shared owner is
      // established only for the target layer, never an arbitrary merged layer.
      return options.allowImplicitWorkspace === true && existingKey === undefined && incomingKey === undefined
        && targetById.has(bullet.id);
    }
    return existingKey === incomingKey;
  };
  const indexBullet = (bullet: PlaybookBullet): void => {
    const oldHash = indexedHashes.get(bullet);
    if (oldHash !== undefined) {
      const remaining = (bulletContentMap.get(oldHash) ?? []).filter((b) => b !== bullet);
      if (remaining.length > 0) bulletContentMap.set(oldHash, remaining);
      else bulletContentMap.delete(oldHash);
    }
    const hash = ruleTextKey(bullet.content);
    const bucket = bulletContentMap.get(hash) ?? [];
    bucket.push(bullet);
    bulletContentMap.set(hash, bucket);
    indexedHashes.set(bullet, hash);
    const next = computeConflictMeta(bullet);
    const previous = metadataByBullet.get(bullet);
    if (previous) Object.assign(previous, next);
    else {
      conflictMeta.push(next);
      metadataByBullet.set(bullet, next);
    }
  };
  // A merged context can shadow an id with a different rule from another
  // layer. Writes and feedback must use the target's actual object/content.
  if (referencePlaybook !== targetPlaybook) {
    for (const bullet of referencePlaybook.bullets) {
      const effective = targetById.get(bullet.id) ?? bullet;
      if (!metadataByBullet.has(effective)) indexBullet(effective);
    }
  }
  for (const bullet of targetPlaybook.bullets) {
    if (!metadataByBullet.has(bullet)) indexBullet(bullet);
  }

  const decisionLog: DecisionLogEntry[] = [];
  const rejectAmbiguous = (id: string, phase: DecisionLogEntry["phase"]) => {
    if (!ambiguousIds.has(id)) return false;
    logDecision(decisionLog, phase, "rejected", "Ambiguous bullet ID; multiple stored rules share this target", { bulletId: id });
    return true;
  };

  const result: CurationResult = {
    playbook: targetPlaybook, // Mutating target
    applied: 0,
    skipped: 0,
    conflicts: [],
    promotions: [],
    inversions: [],
    pruned: 0,
    decisionLog,
  };

  const judgedRules = new Map<string, Set<string>>();
  const feedbackTargets = new Set<string>();
  const editedRuleIds = new Set(deltas.flatMap(delta =>
    delta.type === "replace" ? [delta.bulletId] : delta.type === "merge" ? delta.bulletIds : []));
  // Reusing one of these rules as a replacement before its later change is
  // applied could leave both the original and the successor retired.
  const disputedSuccessors = disputedSuccessorIds(deltas);
  const newHarmfulEvidence = new Set<string>();
  for (const delta of deltas) {
    if (delta.type !== "helpful" && delta.type !== "harmful") continue;
    feedbackTargets.add(delta.bulletId);
    const session = delta.sourceSession ?? "";
    const rules = judgedRules.get(session) ?? new Set<string>();
    rules.add(delta.bulletId);
    judgedRules.set(session, rules);
  }
  const evidenceFor = (bulletId: string, delta: PlaybookDelta): readonly string[] | undefined =>
    feedbackEvidenceFor(bulletId, delta, options.feedbackAttribution);
  const appendFeedback = (bullet: PlaybookBullet, event: FeedbackEvent, delta: PlaybookDelta): boolean => {
    const keys = evidenceFor(bullet.id, delta);
    if (keys === undefined) {
      // Historical or inferred feedback without original record attribution
      // keeps its session-level deduplication; never invent source evidence.
      bullet.feedbackEvents.push(event);
      return true;
    }
    return createFeedbackAppender(bullet)({
      ...event, transcriptEvidenceKeys: [...keys],
    });
  };

  const reinforceDuplicate = (
    bullet: PlaybookBullet,
    delta: Extract<PlaybookDelta, { type: "add" }>,
    match: "exact" | "similar" | "semantic",
    details?: Record<string, unknown>,
  ): boolean => {
    const sourceSession = delta.sourceSession || undefined;
    const record = options.validationRecords?.get(delta);
    const recordedValidation = record ? appendValidationHistory(bullet, [record]) > 0 : false;
    const activated = bullet.state === "draft" && match === "exact" && options.useValidatedState === true &&
      delta.bullet.state === "active" && !disputedSuccessors.has(bullet.id) &&
      qualifiedRuleValidation(record, bullet, { targetWorkspace: options.targetWorkspace }) &&
      sameValidationDefinition(delta.bullet, record.rule, options.targetWorkspace);
    if (activated) {
      bullet.state = "active";
      bullet.lastValidatedAt = record.validatedAt;
      logDecision(decisionLog, "promotion", "accepted", "Draft activated by independent validation of its exact definition", {
        bulletId: bullet.id, content: bullet.content.slice(0, 100),
        details: { from: "draft", to: "active", validatedAt: record.validatedAt },
      });
    }
    if (recordedValidation || activated) bullet.updatedAt = now();
    if (judgedRules.get(sourceSession ?? "")?.has(bullet.id) ||
        options.feedbackAttribution?.judgedRules?.get(sourceSession ?? "")?.has(bullet.id)) {
      logDecision(decisionLog, "dedup", "skipped", "Rule-specific feedback takes precedence over duplicate reinforcement", {
        bulletId: bullet.id, content: delta.bullet.content.slice(0, 100), details,
      });
      return recordedValidation || activated;
    }
    // Original record keys distinguish new occurrences from a replay. Without
    // them, retain the conservative session-level check against both the
    // stored feedback and source provenance.
    const sourceAlreadyKnown = sourceSession !== undefined && bullet.sourceSessions.includes(sourceSession);
    const keyed = evidenceFor(bullet.id, delta) !== undefined;
    const alreadyObserved = !keyed && (sourceAlreadyKnown || (sourceSession !== undefined && bullet.feedbackEvents.some(
      event => event.type === "helpful" && event.sessionPath === sourceSession,
    )));
    if (!alreadyObserved && !appendFeedback(bullet, {
      type: "helpful",
      timestamp: now(),
      sessionPath: sourceSession,
      context: match === "exact" ? "Reinforced by exact duplicate insight" : "Reinforced by similar insight",
    }, delta)) {
      logDecision(decisionLog, "dedup", "skipped", "Duplicate insight's transcript evidence was already consumed or retracted", {
        bulletId: bullet.id, content: delta.bullet.content.slice(0, 100), details,
      });
      return recordedValidation || activated;
    }
    const addedProvenance = sourceSession !== undefined && !sourceAlreadyKnown;
    if (addedProvenance) {
      bullet.sourceSessions.push(sourceSession);
      const agent = options.sourceAgentsBySession?.get(sourceSession) ?? extractAgentFromPath(sourceSession);
      if (!bullet.sourceAgents.includes(agent)) bullet.sourceAgents.push(agent);
    }

    if (alreadyObserved) {
      if (addedProvenance) bullet.updatedAt = now();
      logDecision(decisionLog, "dedup", addedProvenance ? "modified" : "skipped",
        addedProvenance ? "Recorded source provenance for previously observed insight"
          : "Duplicate insight already observed in this session", {
          bulletId: bullet.id,
          content: delta.bullet.content.slice(0, 100),
          details,
        });
      return addedProvenance || recordedValidation || activated;
    }

    bullet.helpfulCount++;
    bullet.updatedAt = now();
    logDecision(decisionLog, "dedup", "modified", `Reinforced existing ${match} duplicate`, {
      bulletId: bullet.id,
      content: delta.bullet.content.slice(0, 100),
      details,
    });
    return true;
  };

  // Retirement must see newly earned evidence, including reinforcement from
  // an addition that matches a draft. Consolidation must also see final edits
  // and feedback: a harmful/retired replacement cannot retire healthy sources.
  const orderedDeltas = [
    ...deltas.filter(delta => delta.type !== "merge" && delta.type !== "deprecate"),
    ...deltas.filter(delta => delta.type === "deprecate"),
    ...deltas.filter(delta => delta.type === "merge"),
  ];
  for (const delta of orderedDeltas) {
    let applied = false;
    if (delta.type === "merge"
      ? delta.bulletIds.some(id => rejectAmbiguous(id, "add"))
      : "bulletId" in delta && rejectAmbiguous(delta.bulletId,
        delta.type === "deprecate" ? "demotion" : delta.type === "replace" ? "add" : "feedback")) {
      result.skipped++;
      continue;
    }

    switch (delta.type) {
      case "add": {
        if (!delta.bullet?.content || !delta.bullet?.category) {
          logDecision(decisionLog, "add", "rejected", "Missing required content or category", {
            content: delta.bullet?.content?.slice(0, 100),
          });
          break;
        }

        const content = delta.bullet.content;
        const hash = ruleTextKey(content);
        const incomingScope = ruleScopeKey(delta.bullet);
        const matchesIncoming = (bullet: PlaybookBullet): boolean => inScope(bullet, incomingScope)
          && sameRuleInterpretation(bullet, delta.bullet);

        // Conflict detection (warnings only)
        // Checks against reference AND newly added bullets (via updated conflictMeta)
        // Use optimized version with pre-computed meta
        const newTokens = tokenize(content);
        const newTokenSet = new Set(newTokens);

        // Note: detectConflictsWithMeta re-tokenizes internally if we pass string.
        // But we need newTokenSet for dedup anyway.
        // We can't easily pass Set to detectConflictsWithMeta without changing its signature or logic duplication.
        // For now, letting it re-tokenize is fine (it's fast), or we can refactor.
        // To be safe and minimal diff, we'll let it re-tokenize or just pass string.
        const conflicts = detectConflictsWithMeta(content, conflictMeta, delta.bullet);

        for (const c of conflicts) {
          result.conflicts.push({
            newBulletContent: content,
            conflictingBulletId: c.id,
            conflictingContent: c.content,
            reason: c.reason,
          });
          logDecision(decisionLog, "conflict", "skipped", c.reason, {
            content: content.slice(0, 100),
            bulletId: c.id,
            details: { conflictingContent: c.content.slice(0, 100) },
          });
        }

        // 1. Exact duplicate check (O(1) using map)
        const exactCandidates = (bulletContentMap.get(hash) ?? []).filter(matchesIncoming);
        const exactMatch = exactCandidates.find((b) => !b.deprecated && b.maturity !== "deprecated" && b.state !== "retired")
          ?? exactCandidates[0];

        if (exactMatch) {
          if (rejectAmbiguous(exactMatch.id, "dedup")) break;
          const isDeprecated =
            Boolean(exactMatch.deprecated) ||
            exactMatch.maturity === "deprecated" ||
            exactMatch.state === "retired";

          if (isDeprecated) {
            logDecision(
              decisionLog,
              "dedup",
              "skipped",
              "Exact duplicate exists but is deprecated",
              {
                content: content.slice(0, 100),
                bulletId: exactMatch.id,
              },
            );
            break;
          }

          // Try to find it in the target playbook (the one we are writing to)
          const targetBullet = targetById.get(exactMatch.id);

          if (targetBullet) {
            applied = reinforceDuplicate(targetBullet, delta, "exact");
          } else {
            // It exists in the context (other layer) but not target. Skip to avoid duplication.
            logDecision(
              decisionLog,
              "dedup",
              "skipped",
              "Exact duplicate exists in other playbook layer",
              {
                content: content.slice(0, 100),
                bulletId: exactMatch.id,
              },
            );
          }
          break;
        }

        // 2. Semantic duplicate check (Optimized)
        // Uses pre-computed tokens from conflictMeta (which includes newly added bullets)
        const sameScopeMeta = conflictMeta.filter((meta) => matchesIncoming(meta.bullet));
        const lexicalSimilar = findSimilarBulletFromMeta(
          newTokenSet,
          sameScopeMeta,
          config.dedupSimilarityThreshold,
          splitDirectiveClauses(content),
        );
        // Word overlap misses rewordings ("Run tests before you push" vs
        // "Always execute the test suite prior to pushing"); embeddings catch them.
        const semanticMatch =
          !lexicalSimilar && options.semanticIndex
            ? findSemanticDuplicateFromMeta(content, sameScopeMeta, options.semanticIndex)
            : undefined;
        const similar = lexicalSimilar ?? semanticMatch?.bullet;

        if (similar) {
          if (rejectAmbiguous(similar.id, "dedup")) break;
          const similarIsDeprecated =
            Boolean(similar.deprecated) ||
            similar.maturity === "deprecated" ||
            similar.state === "retired";

          // Never reinforce deprecated/blocked bullets; treat as a skip to prevent zombie rules.
          if (similarIsDeprecated) {
            logDecision(
              decisionLog,
              "dedup",
              "skipped",
              "Similar bullet exists but is deprecated; skipping to avoid resurrecting blocked content",
              {
                content: content.slice(0, 100),
                bulletId: similar.id,
                details: { similarTo: similar.content.slice(0, 100) },
              },
            );
            break;
          }

          const targetSimilar = targetById.get(similar.id);
          if (targetSimilar) {
            const targetIsDeprecated =
              Boolean(targetSimilar.deprecated) ||
              targetSimilar.maturity === "deprecated" ||
              targetSimilar.state === "retired";

            if (targetIsDeprecated) {
              logDecision(
                decisionLog,
                "dedup",
                "skipped",
                "Similar bullet exists but is deprecated in target; not reinforcing",
                {
                  bulletId: targetSimilar.id,
                  content: content.slice(0, 100),
                  details: { similarTo: similar.content.slice(0, 100) },
                },
              );
              break;
            }

            applied = reinforceDuplicate(targetSimilar, delta, semanticMatch ? "semantic" : "similar", {
              similarTo: similar.content.slice(0, 100),
              similarity: semanticMatch ? Math.round(semanticMatch.similarity * 1000) / 1000
                : config.dedupSimilarityThreshold,
            });
          } else {
            logDecision(
              decisionLog,
              "dedup",
              "skipped",
              "Similar bullet exists in repo playbook (or just added)",
              {
                content: content.slice(0, 100),
                details: { similarTo: similar.content.slice(0, 100) },
              },
            );
          }
          break;
        }

        // 3. Add new (to TARGET)
        // Preserve safe, schema-validated metadata from the delta where possible.
        const newBullet = addBullet(
          targetPlaybook,
          {
            id: delta.bullet.id,
            content,
            category: delta.bullet.category,
            tags: delta.bullet.tags,
            kind: delta.bullet.kind,
            type: delta.bullet.type,
            isNegative: delta.bullet.isNegative,
            scope: delta.bullet.scope,
            scopeKey: delta.bullet.scopeKey,
            workspace: delta.bullet.workspace,
            searchPointer: delta.bullet.searchPointer,
          },
          delta.sourceSession,
          config.scoring.decayHalfLifeDays,
          options.sourceAgentsBySession?.get(delta.sourceSession),
        );
        // The proposing records must not earn this rule its first vote when
        // another ledger replays the transcript or this batch repeats an add.
        const creation = options.feedbackAttribution?.creationByDelta?.get(delta) ??
          options.feedbackAttribution?.byDelta?.get(delta);
        if (creation?.length) newBullet.creationEvidenceKeys = [...new Set(creation)];
        if (options.useValidatedState && delta.bullet.state === "active") {
          newBullet.state = "active";
          newBullet.lastValidatedAt = newBullet.createdAt;
        }
        const validationRecord = options.validationRecords?.get(delta);
        if (validationRecord) appendValidationHistory(newBullet, [validationRecord]);

        if (typeof delta.reason === "string" && delta.reason.trim()) {
          newBullet.reasoning = delta.reason.trim();
        }

        // Update caches to catch duplicates later in this batch
        targetById.set(newBullet.id, newBullet);
        indexBullet(newBullet);

        applied = true;
        logDecision(decisionLog, "add", "accepted", "New bullet added to playbook", {
          bulletId: newBullet.id,
          content: content.slice(0, 100),
          details: { category: delta.bullet.category, tags: delta.bullet.tags },
        });
        break;
      }

      case "helpful": {
        const bullet = findBullet(targetPlaybook, delta.bulletId);
        if (!bullet) {
          logDecision(
            decisionLog,
            "feedback",
            "rejected",
            "Bullet not found for helpful feedback",
            {
              bulletId: delta.bulletId,
            },
          );
          break;
        }

        // Idempotency check
        const alreadyRecorded = evidenceFor(bullet.id, delta) === undefined && feedbackAlreadyRecordedForSession(bullet, delta);

        if (alreadyRecorded) {
          logDecision(
            decisionLog,
            "feedback",
            "skipped",
            "Helpful feedback already recorded for this session",
            {
              bulletId: delta.bulletId,
            },
          );
          break;
        }

        if (!appendFeedback(bullet, {
          type: "helpful",
          timestamp: now(),
          sessionPath: delta.sourceSession,
          context: delta.context,
        }, delta)) {
          logDecision(decisionLog, "feedback", "skipped", "Transcript evidence was already consumed or retracted", {
            bulletId: bullet.id,
          });
          break;
        }
        bullet.helpfulCount++;
        bullet.lastValidatedAt = now();
        bullet.updatedAt = now();
        applied = true;
        logDecision(decisionLog, "feedback", "accepted", "Helpful feedback recorded", {
          bulletId: delta.bulletId,
          content: bullet.content.slice(0, 100),
          details: { helpfulCount: bullet.helpfulCount, context: delta.context },
        });
        break;
      }

      case "harmful": {
        const bullet = findBullet(targetPlaybook, delta.bulletId);
        if (!bullet) {
          logDecision(
            decisionLog,
            "feedback",
            "rejected",
            "Bullet not found for harmful feedback",
            {
              bulletId: delta.bulletId,
            },
          );
          break;
        }

        // Idempotency check
        const alreadyRecorded = evidenceFor(bullet.id, delta) === undefined && feedbackAlreadyRecordedForSession(bullet, delta);

        if (alreadyRecorded) {
          logDecision(
            decisionLog,
            "feedback",
            "skipped",
            "Harmful feedback already recorded for this session",
            {
              bulletId: delta.bulletId,
            },
          );
          break;
        }

        if (!appendFeedback(bullet, {
          type: "harmful",
          timestamp: now(),
          sessionPath: delta.sourceSession,
          reason: delta.reason,
          context: delta.context,
        }, delta)) {
          logDecision(decisionLog, "feedback", "skipped", "Transcript evidence was already consumed or retracted", {
            bulletId: bullet.id,
          });
          break;
        }
        bullet.harmfulCount++;
        bullet.updatedAt = now();
        newHarmfulEvidence.add(bullet.id);
        applied = true;
        logDecision(decisionLog, "feedback", "accepted", "Harmful feedback recorded", {
          bulletId: delta.bulletId,
          content: bullet.content.slice(0, 100),
          details: { harmfulCount: bullet.harmfulCount, reason: delta.reason },
        });
        break;
      }

      case "replace": {
        const bullet = findBullet(targetPlaybook, delta.bulletId);
        if (!bullet) {
          logDecision(decisionLog, "add", "rejected", "Bullet not found for replacement", {
            bulletId: delta.bulletId,
          });
          break;
        }
        const oldContent = bullet.content;
        // Feedback and validation belong to the original instruction. Reversing
        // it in place would credit the opposite advice with the same history.
        // Consider feedback later in this batch too, independent of delta order.
        const hasEvidence = hasRuleEvidence(bullet) || feedbackTargets.has(bullet.id);
        if (hasEvidence) {
          // A reused successor must survive existing feedback before it can
          // replace useful guidance, just as in the merge path below.
          applyCurationLifecycle(targetPlaybook, config, result, newHarmfulEvidence, ambiguousIds);
          for (const current of targetPlaybook.bullets) {
            if (!metadataByBullet.has(current)) {
              targetById.set(current.id, current);
              indexBullet(current);
            }
          }
        }
        let rejection: string | undefined;
        if (!delta.newContent.trim()) rejection = "Replacement content must not be empty";
        else if (bullet.deprecated || bullet.maturity === "deprecated" || bullet.state === "retired") {
          rejection = "Cannot rewrite the historical instruction of a retired rule";
        } else if (hasEvidence && directivesDisagree(splitDirectiveClauses(oldContent), splitDirectiveClauses(delta.newContent))) {
          rejection = "Replacement changes the original directive; propose a separate rule to collect independent evidence";
        }
        if (rejection) {
          logDecision(decisionLog, "add", "rejected", rejection, {
            bulletId: bullet.id, content: delta.newContent.slice(0, 100),
            details: { previousContent: oldContent.slice(0, 100) },
          });
          break;
        }
        if (oldContent === delta.newContent) {
          logDecision(decisionLog, "add", "skipped", "Replacement instruction is unchanged", { bulletId: bullet.id });
          break;
        }
        if (hasEvidence) {
          const definition: NewBulletData = {
            ...snapshotRuleDefinition(bullet), content: delta.newContent,
            category: bullet.category, tags: bullet.tags,
          };
          const successor = establishValidatedSuccessor(targetPlaybook, definition, [bullet],
            options.validationRecords?.get(delta), config, {
              disputedSuccessors, ambiguousIds, shadowedIds: options.shadowedIds,
              targetWorkspace: options.targetWorkspace,
              sourceAgentsBySession: options.sourceAgentsBySession,
              reason: delta.reason,
            });
          if (!successor) {
            logDecision(decisionLog, "add", "rejected",
              "Replacement requires independent validation of the exact successor and its source, with an active, unambiguous successor that is neither disputed nor shadowed", {
                bulletId: bullet.id, content: delta.newContent.slice(0, 100),
                details: { previousContent: oldContent.slice(0, 100) },
              });
            break;
          }
          targetById.set(successor.id, successor);
          indexBullet(successor);
          deprecateBullet(targetPlaybook, bullet.id, `Replaced by validated rule ${successor.id}`, successor.id);
          applied = true;
          logDecision(decisionLog, "add", "modified", "Validated successor retained; original instruction and evidence preserved", {
            bulletId: successor.id, content: successor.content.slice(0, 100),
            details: { replaced: bullet.id, previousContent: oldContent.slice(0, 100) },
          });
          break;
        }
        const observation = options.validationRecords?.get(delta);
        // Bind approval to the original draft before changing it in place.
        const qualified = qualifiedSuccessorValidation(observation, {
          ...snapshotRuleDefinition(bullet), content: delta.newContent, category: bullet.category,
        }, [bullet], { targetWorkspace: options.targetWorkspace });
        bullet.content = delta.newContent;
        if (observation) {
          appendValidationHistory(bullet, [observation]);
          if (observation.sourceSession.trim()) {
            bullet.sourceSessions = [...new Set([...bullet.sourceSessions, observation.sourceSession])];
            bullet.sourceAgents = [...new Set([...bullet.sourceAgents,
              options.sourceAgentsBySession?.get(observation.sourceSession) ?? extractAgentFromPath(observation.sourceSession),
            ])];
          }
          if (qualified) {
            bullet.state = "active";
            bullet.lastValidatedAt = observation.validatedAt;
          }
        }
        if (delta.reason?.trim()) bullet.reasoning = delta.reason.trim();
        bullet.updatedAt = now();
        indexBullet(bullet);
        applied = true;
        logDecision(decisionLog, "add", "modified", "Bullet content replaced", {
          bulletId: delta.bulletId,
          content: delta.newContent.slice(0, 100),
          details: { previousContent: oldContent.slice(0, 100) },
        });
        break;
      }

      case "deprecate": {
        const bullet = findBullet(targetPlaybook, delta.bulletId);
        if (!bullet) {
          logDecision(decisionLog, "demotion", "rejected", "Failed to deprecate bullet", {
            bulletId: delta.bulletId,
          });
          break;
        }
        if (bullet.deprecated || bullet.maturity === "deprecated" || bullet.state === "retired") {
          logDecision(decisionLog, "demotion", "skipped", "Already retired; original retirement history preserved", {
            bulletId: bullet.id,
          });
          break;
        }

        // A reflector's deprecate proposal is not an independent verdict.
        // Without this guard it bypasses the validated replace/merge paths,
        // including by inventing a successor ID for a proven or pinned rule.
        // Explicit user removal calls deprecateBullet directly and remains
        // available; harmful feedback still drives the lifecycle below.
        let rejection: string | undefined;
        if (delta.replacedBy !== undefined) {
          rejection = "A successor requires independently validated replace or merge; deprecate cannot assign replacedBy";
        } else if (bullet.state !== "draft" || bullet.source !== "learned" ||
          hasRuleEvidence(bullet) || feedbackTargets.has(bullet.id)) {
          rejection = "Automatic deprecate may discard only an unproven learned draft; preserve this rule for validated succession or explicit removal";
        } else if (editedRuleIds.has(bullet.id)) {
          rejection = "Rule is also being replaced or merged in this batch; preserve its current instruction";
        }
        if (rejection) {
          logDecision(decisionLog, "demotion", "rejected", rejection, {
            bulletId: bullet.id, content: bullet.content.slice(0, 100),
          });
          break;
        }

        deprecateBullet(targetPlaybook, bullet.id, delta.reason);
        applied = true;
        logDecision(decisionLog, "demotion", "accepted", "Unproven learned draft deprecated", {
          bulletId: bullet.id, details: { reason: delta.reason },
        });
        break;
      }

      case "merge": {
        applyCurationLifecycle(targetPlaybook, config, result, newHarmfulEvidence, ambiguousIds);
        for (const bullet of targetPlaybook.bullets) {
          if (!metadataByBullet.has(bullet)) {
            targetById.set(bullet.id, bullet);
            indexBullet(bullet);
          }
        }
        // Only merge if all bullets exist in target
        const bulletsToMerge = delta.bulletIds
          .map((id) => findBullet(targetPlaybook, id))
          .filter((b) => b !== undefined) as PlaybookBullet[];

        if (bulletsToMerge.length !== delta.bulletIds.length || bulletsToMerge.length < 2) {
          logDecision(
            decisionLog,
            "add",
            "rejected",
            "Cannot merge: missing bullets or insufficient count",
            {
              details: { requested: delta.bulletIds.length, found: bulletsToMerge.length },
            },
          );
          break;
        }
        const invalid = validateMergeSources(bulletsToMerge, delta.mergedContent, { allowImplicitWorkspace: options.allowImplicitWorkspace });
        if (invalid) {
          logDecision(decisionLog, "add", "rejected", invalid, { details: { sourceIds: delta.bulletIds } });
          break;
        }

        const source = bulletsToMerge[0];
        const definition: NewBulletData = {
          ...snapshotRuleDefinition(source), content: delta.mergedContent,
          category: source.category, tags: [...new Set(bulletsToMerge.flatMap(bullet => bullet.tags))],
        };
        const merged = establishValidatedSuccessor(targetPlaybook, definition, bulletsToMerge,
          options.validationRecords?.get(delta), config, {
            disputedSuccessors, ambiguousIds, shadowedIds: options.shadowedIds,
            targetWorkspace: options.targetWorkspace,
            sourceAgentsBySession: options.sourceAgentsBySession,
            reason: delta.reason,
          });
        if (!merged) {
          logDecision(decisionLog, "add", "rejected",
            "Merge requires independent validation of the exact successor and all source instructions, with no disputed or retired successor", {
              content: delta.mergedContent.slice(0, 100), details: { sourceIds: delta.bulletIds },
            });
          break;
        }
        targetById.set(merged.id, merged);
        indexBullet(merged);

        // A replacement must be active in the target before any source can be
        // retired. An existing source can itself be the surviving replacement.
        for (const bullet of bulletsToMerge) {
          if (bullet.id !== merged.id) deprecateBullet(targetPlaybook, bullet.id, `Merged into ${merged.id}`, merged.id);
        }

        applied = true;
        logDecision(decisionLog, "add", "accepted", "Bullets merged into new combined bullet", {
          bulletId: merged.id,
          content: delta.mergedContent.slice(0, 100),
          details: { mergedFrom: delta.bulletIds },
        });
        break;
      }
    }

    if (applied) result.applied++;
    else result.skipped++;
  }

  applyCurationLifecycle(targetPlaybook, config, result, newHarmfulEvidence, ambiguousIds);
  return result;
}

function applyCurationLifecycle(
  targetPlaybook: Playbook,
  config: Config,
  result: CurationResult,
  newHarmfulEvidence: ReadonlySet<string>,
  ambiguousIds: ReadonlySet<string>,
): void {
  const decisionLog = result.decisionLog ?? (result.decisionLog = []);
  // --- Post-Processing on TARGET ---

  // 1. Anti-Pattern Inversion (must run BEFORE auto-deprecation)
  const inversions: InversionReport[] = [];
  const invertedBulletIds = new Set<string>();

  // Use the retrieval lifecycle predicate: any retirement marker must keep a
  // rule retired, including legacy/imported entries with inconsistent flags.
  // The filtered array also lets inversion safely append new warnings.
  for (const bullet of [...targetPlaybook.bullets].filter(bullet =>
    (!bullet.deprecated && bullet.maturity !== "deprecated" && bullet.state !== "retired") ||
    (newHarmfulEvidence.has(bullet.id) && isFeedbackRetired(bullet)))) {
    if (bullet.pinned || ambiguousIds.has(bullet.id)) continue;

    const { decayedHarmful, decayedHelpful } = getDecayedCounts(bullet, config);
    const pruneThreshold = config.pruneHarmfulThreshold ?? 3;
    // Use epsilon for floating point comparison robustness
    const epsilon = 0.01;

    if (decayedHarmful >= pruneThreshold - epsilon && decayedHarmful > decayedHelpful * 2) {
      if (isAntiPattern(bullet)) {
        deprecateBullet(
          targetPlaybook,
          bullet.id,
          "Negative rule marked harmful (likely incorrect restriction)",
        );
        result.pruned++;
        logDecision(
          decisionLog,
          "inversion",
          "rejected",
          "Negative rule deprecated (not inverted) due to harmful feedback",
          {
            bulletId: bullet.id,
            content: bullet.content.slice(0, 100),
            details: { decayedHarmful, decayedHelpful },
          },
        );
      } else {
        const inversion = applyFeedbackInversion(targetPlaybook, bullet, config, {
          newHarmfulEvidence: newHarmfulEvidence.has(bullet.id),
        });
        if (!inversion) continue;
        invertedBulletIds.add(bullet.id);
        inversions.push(inversion);

        logDecision(
          decisionLog,
          "inversion",
          "accepted",
          "Positive rule inverted to anti-pattern due to harmful feedback",
          {
            bulletId: bullet.id,
            content: bullet.content.slice(0, 100),
            details: { antiPatternId: inversion.antiPatternId, decayedHarmful, decayedHelpful },
          },
        );
      }
    }
  }
  result.inversions.push(...inversions);

  // 2. Promotions & Demotions (after inversion so we don't double-deprecate)
  for (const bullet of getActiveBullets(targetPlaybook)) {
    if (invertedBulletIds.has(bullet.id) || ambiguousIds.has(bullet.id)) continue;

    const oldMaturity = bullet.maturity;
    const promoted = checkForPromotion(bullet, config);

    if (promoted !== oldMaturity) {
      bullet.maturity = promoted;
      result.promotions.push({
        bulletId: bullet.id,
        from: oldMaturity,
        to: promoted,
        reason: `Auto-promoted based on feedback`,
      });

      logDecision(
        decisionLog,
        "promotion",
        "accepted",
        `Maturity promoted from ${oldMaturity} to ${promoted}`,
        {
          bulletId: bullet.id,
          content: bullet.content.slice(0, 100),
          details: { from: oldMaturity, to: promoted },
        },
      );
    }

    const demotionCheck = checkForDemotion(bullet, config);
    if (demotionCheck === "auto-deprecate") {
      deprecateBullet(targetPlaybook, bullet.id, SCORE_FEEDBACK_DEPRECATION_REASON);
      result.pruned++;
      logDecision(
        decisionLog,
        "demotion",
        "accepted",
        "Bullet auto-deprecated due to negative effective score",
        {
          bulletId: bullet.id,
          content: bullet.content.slice(0, 100),
        },
      );
    } else if (demotionCheck !== bullet.maturity) {
      const prevMaturity = bullet.maturity;
      bullet.maturity = demotionCheck;
      logDecision(
        decisionLog,
        "demotion",
        "accepted",
        `Maturity demoted from ${prevMaturity} to ${demotionCheck}`,
        {
          bulletId: bullet.id,
          content: bullet.content.slice(0, 100),
          details: { from: prevMaturity, to: demotionCheck },
        },
      );
    }
  }

}
