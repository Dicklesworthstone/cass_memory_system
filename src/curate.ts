import path from "node:path";
import { addBullet, appendValidationHistory, applyFeedbackInversion, createFeedbackAppender, deprecateBullet, findBullet, getActiveBullets, isAntiPattern, isFeedbackRetired, type MergedPlaybookWithSources, ruleWorkspace, snapshotRuleDefinition, SCORE_FEEDBACK_DEPRECATION_REASON } from "./playbook.js";
import { checkForDemotion, checkForPromotion, getDecayedCounts } from "./scoring.js";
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
  STOP_WORDS,
  stemToken,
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

function sameValidationDefinition(a: NewBulletData, b: RuleValidationRecord["rule"], targetWorkspace?: string): boolean {
  const definition = snapshotRuleDefinition(a);
  const withOwner = (rule: RuleValidationRecord["rule"]) => ({ ...rule,
    workspace: rule.scope === "workspace" ? rule.workspace?.trim() || targetWorkspace : rule.workspace });
  return definition.content === b.content && definition.kind === b.kind && definition.type === b.type &&
    definition.isNegative === b.isNegative && sameRuleScope(withOwner(definition), withOwner(b));
}

/** Only this operation's trusted, exact observation can authorize destructive succession. */
export function qualifiedSuccessorValidation(
  record: RuleValidationRecord | undefined,
  definition: NewBulletData,
  sources: readonly PlaybookBullet[],
  options: { targetWorkspace?: string } = {},
): record is RuleValidationRecord {
  if (!record || record.method !== "history" || record.verdict !== "ACCEPT" ||
      record.suggestedState !== "active" || record.historyIssues?.length ||
      !record.sourceSession.trim() ||
      (record.rule.scope !== "global" && record.rule.scope !== "workspace" && !record.rule.scopeKey?.trim()) ||
      !sameValidationDefinition(definition, record.rule, options.targetWorkspace) ||
      sources.length === 0 || record.replacedRules?.length !== sources.length) return false;
  const expected = new Map(record.replacedRules.map(source => [source.id, source.rule]));
  if (expected.size !== sources.length || new Set(sources.map(source => source.id)).size !== sources.length ||
      sources.some(source => !expected.has(source.id) ||
        !sameValidationDefinition(source, expected.get(source.id)!, options.targetWorkspace))) return false;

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

/** Establish the successor before callers retire sources, without transferring earned feedback. */
export function establishValidatedSuccessor(
  targetPlaybook: Playbook,
  definition: NewBulletData,
  sources: readonly PlaybookBullet[],
  record: RuleValidationRecord | undefined,
  config: Config,
  options: { targetWorkspace?: string; sourceAgentsBySession?: ReadonlyMap<string, string>; reason?: string } = {},
): PlaybookBullet | undefined {
  if (!qualifiedSuccessorValidation(record, definition, sources, options)) return undefined;
  const matches = targetPlaybook.bullets.filter(bullet => sameValidationDefinition(bullet, record.rule, options.targetWorkspace));
  let successor = matches.find(bullet => !bullet.deprecated && bullet.maturity !== "deprecated" && bullet.state !== "retired");
  // Exact retired instructions must not be resurrected through a rewrite or merge.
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

// --- Helper: Conflict Detection ---
//
// Topic overlap is useful for protecting deduplication, but is not evidence of
// a contradiction (#95). Reporting requires parsed instructions with the same
// actor, action, object and overlapping conditions, and opposite polarity.
// This deliberately recognizes a limited grammar: an unparsed instruction is
// unknown, not a confirmed conflict and not proof that it is safe to merge.

const NEGATIVE_MARKERS = [
  "never",
  "dont",
  "don't",
  "do not",
  "does not",
  "must not",
  "should not",
  "shouldn't",
  "mustn't",
  "avoid",
  "forbid",
  "forbidden",
  "disable",
  "prevent",
  "stop",
  "skip",
  "no longer",
];
const POSITIVE_MARKERS = ["always", "must", "required", "ensure", "use", "enable", "prefer"];
const EXCEPTION_MARKERS = ["unless", "except", "only if", "only when", "except when"];

/** Directive and filler words that say how strongly, not what about. */
const DIRECTIVE_WORDS = new Set([
  "always",
  "never",
  "must",
  "should",
  "shall",
  "required",
  "require",
  "ensure",
  "use",
  "using",
  "used",
  "prefer",
  "enable",
  "disable",
  "avoid",
  "forbid",
  "forbidden",
  "prevent",
  "stop",
  "skip",
  "dont",
  "don",
  "do",
  "does",
  "not",
  "no",
  "longer",
  "unless",
  "except",
  "only",
  "when",
  "if",
  "make",
  "sure",
]);

/** Topic overlap protects deduplication only; it cannot establish a conflict. */
const DEDUP_GUARD_MIN_SHARED = 2;
const DEDUP_GUARD_MIN_OVERLAP = 0.5;

function hasMarker(text: string, markers: string[]): boolean {
  // Use word boundaries to avoid substring matches (e.g., "use" matching "user")
  const lower = text.toLowerCase();
  return markers.some((m) => new RegExp(`\\b${m}\\b`, "i").test(lower));
}

type ClausePolarity = "negative" | "positive" | "neutral";

interface DirectiveClause {
  text: string;
  literals: string[];
  polarity: ClausePolarity;
  exception: boolean;
  topic: Set<string>;
  directive: ParsedDirective | null;
}

interface ParsedDirective {
  actor: string;
  verb: string;
  object: string;
  negative: boolean;
  universal: boolean;
  condition: string | null;
  requiresAction: boolean;
  /**
   * The object refers back into its own rule ("use it", "skip these files").
   * Two such objects can have different antecedents, so they never establish
   * that two rules address the same thing in a conflict report.
   */
  contextualObject: boolean;
}

export interface ConflictEvidence {
  kind: "opposite-directives";
  aClause: string;
  bClause: string;
  action: string;
  condition: string | null;
}

// A bounded command vocabulary prevents descriptive prose ("The tests do not
// fail") from being mistaken for an imperative. Inflections apply to the verb
// only; retrieval stemming must never erase object qualifiers or identifiers.
// The list covers the commands coding-agent rules most often give or forbid
// (git, build and editing operations included): a missing verb silently hides
// a direct contradiction such as "always/never squash commits before merging".
const ACTION_VERBS = new Set([
  "accept", "add", "allow", "amend", "apply", "assume", "attribute", "block",
  "build", "cache", "call", "change", "check", "clone", "commit", "compare",
  "configure", "copy", "create", "delete", "deploy", "disable", "document",
  "drop", "edit", "emit", "enable", "encrypt", "enforce", "establish",
  "exclude", "execute", "export", "expose", "fetch", "format", "hardcode",
  "ignore", "import", "include", "inspect", "install", "keep", "kill", "load",
  "log", "merge", "mock", "modify", "move", "mutate", "omit", "overwrite",
  "pin", "preserve", "publish", "pull", "push", "read", "rebase", "rebuild",
  "record", "reject", "release", "rely", "remove", "rename", "reproduce",
  "require", "rerun", "reset", "restart", "retain", "retry", "reuse", "revert",
  "review", "run", "sanitize", "save", "set", "ship", "sign", "skip", "squash",
  "stage", "start", "stash", "stop", "store", "supply", "test", "treat",
  "trust", "update", "upgrade", "upload", "use", "validate", "verify", "wait",
  "write",
]);

function actionVerb(word: string): string | null {
  if (ACTION_VERBS.has(word)) return word;
  for (const verb of ACTION_VERBS) {
    if (
      word === `${verb}s` || word === `${verb}ing` ||
      (verb.endsWith("e") && word === `${verb.slice(0, -1)}ing`) ||
      word === `${verb}${verb.at(-1)}ing`
    ) return verb;
  }
  return null;
}

/** Keep order, negation, prepositions, numbers and code intact. */
function instructionText(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part) => part.startsWith("`") ? part : part.toLowerCase().replace(/\bthe\s+/g, ""))
    .join("")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function conditionText(text: string): string {
  return instructionText(text).replace(/^when\b/, "if");
}

// Pronouns and demonstratives take their meaning from the rule they appear
// in: "If a logger helper exists, use it" and "A worktree helper is broken;
// do not use it" name different things.
const CONTEXTUAL_OBJECT = /^(?:it|its|itself|they|them|their|theirs|themselves|this|these|those|such)\b/;

function parseDirective(clause: string): ParsedDirective | null {
  let text = instructionText(clause);
  const conditions: string[] = [];

  // A leading condition must have an unambiguous boundary. Never borrow its
  // negation ("If tests do not pass, ...") as the action's polarity.
  if (/^(?:if|when|unless|before|after|while|once|until|during|in|for)\b/.test(text)) {
    const comma = text.indexOf(",");
    if (comma < 0) return null;
    conditions.push(conditionText(text.slice(0, comma)));
    text = text.slice(comma + 1).trim();
  }

  // Ignore the rationale, not restrictions such as "without expiry". These
  // purpose constructions account for many unrelated negations in long rules.
  // The comma that usually introduces a rationale ("..., because CI rejects
  // it") belongs to the rationale; leaving it behind would reject the clause.
  text = text.split(/,?\s+(?:because|so that|in order to|to (?:avoid|prevent|improve|reduce|increase|keep|save)|for performance)\b/, 1)[0].trim();

  // Only-if/except/unless restrict applicability; they do not instruct the
  // opposite behavior in the exception. Preserve the marker in the condition.
  const only = text.startsWith("only ");
  if (only) text = text.slice(5);
  const suffix = /\s+(only if|only when|except(?: when| if)?|unless|if|when|while|until)\s+/.exec(text);
  if (suffix) {
    conditions.push(conditionText(`${only ? "only " : ""}${text.slice(suffix.index).trim()}`));
    text = text.slice(0, suffix.index).trim();
  } else if (only) {
    return null;
  }

  // Combinations, quotations and subordinate predicates are outside this
  // grammar. Guessing their scope would reintroduce the bag-of-words bug.
  if (!text || /[,;!?\n"“”()[\]{}]|\b(?:and|or|that|which|who|whether|why|how)\b/.test(text)) return null;

  let actor = "";
  let negative = false;
  let universal = false;
  const modal = /^(?:(.+?)\s+)?(must|should|shall)\s+/.exec(text);
  if (modal) {
    actor = modal[1] === "you" ? "" : (modal[1] ?? "");
    if (actor && !/^[a-z][a-z0-9 _-]*$/.test(actor)) return null;
    if (actor && actionVerb(actor.split(" ")[0])) return null;
    universal = modal[2] === "must" || modal[2] === "shall";
    text = text.slice(modal[0].length);
  }
  if (/^(?:always|never)\s+/.test(text)) {
    negative = text.startsWith("never ");
    universal = true;
    text = text.replace(/^(?:always|never)\s+/, "");
  } else {
    const negation = /^(?:do not|don't|dont|must not|mustn't|should not|shouldn't|shall not|not)\s+/.exec(text);
    if (negation) {
      negative = true;
      universal = true;
      text = text.slice(negation[0].length);
    }
  }

  const avoid = /^(?:avoid|forbid|prevent)[:\s]+/.exec(text);
  if (avoid) {
    negative = !negative;
    universal = true;
    text = text.slice(avoid[0].length);
    // Avoiding a named feature is directly opposed to enabling that feature.
    // Do not generalize this to arbitrary nouns or equate "use" with "enable".
    if (!actionVerb(text.split(" ")[0]) && /^[a-z -]+\b(?:validation|logging|caching|authentication|authorization|encryption)$/.test(text)) {
      text = `enable ${text}`;
    }
  }
  text = text.replace(/^use mocks? (?:for|of)\s+/, "mock ");
  const command = /^([a-z]+)\s+(.+)$/.exec(text);
  if (!command) return null;
  let verb = actionVerb(command[1]);
  if (!verb) return null;
  if (command[1] !== verb && !avoid) return null;
  // Only this explicit state inverse is normalized. "Skip tests" and "run
  // tests" need not mean exact opposites (e.g. skip a particular test phase).
  if (verb === "disable") {
    verb = "enable";
    negative = !negative;
  }
  return {
    actor, verb, object: command[2], negative, universal,
    condition: conditions.length > 0 ? conditions.join("; ") : null,
    // "Only do X if Y" is a prerequisite, not a requirement to do X. Never
    // infer an affirmative duty from it; not doing X can satisfy both rules.
    requiresAction: negative || !conditions.some((c) => /^only (?:if|when)\b/.test(c)),
    contextualObject: CONTEXTUAL_OBJECT.test(command[2]),
  };
}

/** Keep punctuation inside quotations/code/nested examples out of clause splitting. */
function protectedDirectiveSpans(content: string): { spans: [number, number][]; unclosed: boolean } {
  const spans: [number, number][] = [];
  const brackets: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (quote !== null) {
      if (char === "\\") { i++; continue; }
      if ((quote === "'" || quote === "’") && char === quote &&
          /\w/.test(content[i - 1] ?? "") && /\w/.test(content[i + 1] ?? "")) continue;
      if (char === quote) {
        quote = null;
        if (brackets.length === 0) spans.push([start, i + 1]);
      }
      continue;
    }
    if (char === "`" || char === '"' || char === "“" || char === "‘" ||
        (char === "'" && (i === 0 || !/\w/.test(content[i - 1])))) {
      if (brackets.length === 0) start = i;
      quote = char === "“" ? "”" : char === "‘" ? "’" : char;
    } else if ("([{".includes(char)) {
      if (brackets.length === 0) start = i;
      brackets.push(char === "(" ? ")" : char === "[" ? "]" : "}");
    } else if (brackets.length > 0 && char === brackets.at(-1)) {
      brackets.pop();
      if (brackets.length === 0) spans.push([start, i + 1]);
    }
  }
  const unclosed = quote !== null || brackets.length > 0;
  if (unclosed) spans.push([start, content.length]);
  return { spans, unclosed };
}

/** Split a rule into directive clauses: sentence ends, semicolons, and "but"/"however". */
export function splitDirectiveClauses(content: string): DirectiveClause[] {
  const { spans: protectedSpans, unclosed } = protectedDirectiveSpans(content);
  const fragments: { text: string; newSentence: boolean }[] = [];
  let start = 0;
  let newSentence = true;
  for (const match of content.matchAll(/[;!?\n]+|\.(?=\s|$)|\s[-\u2013\u2014]\s|\bbut\b|\bhowever\b/gi)) {
    const position = match.index!;
    if (protectedSpans.some(([from, to]) => position >= from && position < to)) continue;
    fragments.push({ text: content.slice(start, position), newSentence });
    newSentence = /[.!?\n]/.test(match[0]);
    start = position + match[0].length;
  }
  fragments.push({ text: content.slice(start), newSentence });

  let inheritedCondition: string | null = null;
  return fragments
    .map((fragment) => {
      const clause = fragment.text.trim();
      if (fragment.newSentence) inheritedCondition = null;
      const negative = hasMarker(clause, NEGATIVE_MARKERS);
      const positive = !negative && hasMarker(clause, POSITIVE_MARKERS);
      const topic = new Set(
        tokenize(clause)
          .filter((t) => !STOP_WORDS.has(t) && !DIRECTIVE_WORDS.has(t))
          .map(stemToken),
      );
      const directive = unclosed ? null : parseDirective(clause);
      if (directive) {
        if (directive.condition === null && inheritedCondition !== null) directive.condition = inheritedCondition;
        if (!directive.negative && /^only (?:if|when)\b/.test(directive.condition ?? "")) directive.requiresAction = false;
        inheritedCondition = directive.condition;
      } else {
        // Even an unsupported action can introduce a condition governing the
        // remaining clauses in its sentence.
        const prefix = /^(if|when|unless|before|after|while|once|until|during|in|for)\b[^,]*,/i.exec(clause);
        if (prefix) inheritedCondition = conditionText(prefix[0].slice(0, -1));
      }
      return {
        text: clause,
        literals: directiveLiterals(clause),
        polarity: negative ? "negative" : positive ? "positive" : "neutral",
        exception: hasMarker(clause, EXCEPTION_MARKERS),
        topic,
        directive,
      } as DirectiveClause;
    })
    .filter((c) => c.topic.size > 0 || c.directive !== null || c.literals.length > 0);
}

// Lexical overlap loses single digits and embeddings can place different
// commands, thresholds, or versions arbitrarily close together. Preserve
// these values in order, including code case and significant whitespace.
function directiveLiterals(text: string): string[] {
  const pattern = /`[^`]*(?:`|$)|(?:(?:at least|at most|less than|more than|greater than|fewer than|up to|[<>]=?)\s*)?[+-]?\d+(?:\.\d+)*(?:[a-zA-Z]+|%|\s+(?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|bytes?|[kmgt]i?b|ms)\b)?/gi;
  return Array.from(text.matchAll(pattern), ([value]) =>
    value.startsWith("`") ? value : value.toLowerCase().replace(/\s+/g, " "),
  );
}

function sameTopic(a: Set<string>, b: Set<string>): boolean {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared >= DEDUP_GUARD_MIN_SHARED && shared / Math.min(a.size, b.size) >= DEDUP_GUARD_MIN_OVERLAP;
}

/**
 * Whether two rules point opposite ways: a negating clause on one side only,
 * or a clause-level conflict. Such rules are never duplicates, however
 * similar their words or embeddings (opposite directives score 0.88-0.98
 * cosine on all-MiniLM-L6-v2).
 */
export function directivesDisagree(a: DirectiveClause[], b: DirectiveClause[]): boolean {
  if (a.some(c => c.literals.length) || b.some(c => c.literals.length)) {
    const left = a.flatMap(c => c.literals);
    const right = b.flatMap(c => c.literals);
    if (left.length !== right.length || left.some((literal, i) => literal !== right[i])) return true;
  }
  const aNeg = a.some((c) => c.polarity === "negative");
  const bNeg = b.some((c) => c.polarity === "negative");
  if (aNeg !== bNeg || clauseConflict(a, b, { guard: true }) !== null) return true;
  // The evidence needed to *merge* is stronger than the evidence needed to
  // abstain from reporting a conflict. Preserve uncertain polarity/exception
  // differences and differently qualified versions of the same action.
  for (const ca of a) {
    for (const cb of b) {
      if (!sameTopic(ca.topic, cb.topic)) continue;
      if (ca.exception !== cb.exception || (ca.polarity === "negative") !== (cb.polarity === "negative")) return true;
      const da = ca.directive;
      const db = cb.directive;
      if (da && db && da.verb === db.verb && da.actor === db.actor) {
        if (da.negative !== db.negative || da.condition !== db.condition) return true;
        const qualifiers = (object: string) => {
          const match = /\b(?:with|without|before|after|only)\b.*$/.exec(object);
          return (match?.[0] ?? "").replace(/\b(with|without) any\b/g, "$1");
        };
        if (qualifiers(da.object) !== qualifiers(db.object)) return true;
      }
    }
  }
  return false;
}

function opposingObjects(a: ParsedDirective, b: ParsedDirective): boolean {
  if (a.object === b.object) return true;
  const prohibition = a.negative ? a : b;
  const instruction = a.negative ? b : a;
  if (!prohibition.universal) return false;
  // A prohibition on committing a lockfile also covers committing it with a
  // dependency change. The other direction would incorrectly erase limits
  // such as "without expiry" from a prohibition.
  if (instruction.object.startsWith(`${prohibition.object} `) &&
      /^(?:with|without|before|after|for|to|in|on|during|at|using)\b/.test(instruction.object.slice(prohibition.object.length + 1))) return true;
  // A blanket prohibition on a bare plural object covers an adjective-qualified
  // subset: "never drop columns" / "drop unused columns". The reverse is not
  // true: "never delete production logs" allows deleting other logs.
  return /^[a-z]+s$/.test(prohibition.object) &&
    /^[a-z -]+$/.test(instruction.object) &&
    !/\b(?:with|without|before|after|for|from|to|in|on|of|at|by|not|no|only)\b/.test(instruction.object) &&
    instruction.object.endsWith(` ${prohibition.object}`);
}

function overlappingConditions(a: ParsedDirective, b: ParsedDirective): boolean {
  if (a.condition === b.condition) return true;
  // Exact matching is intentional. Different conditions might overlap, but
  // lexical similarity cannot prove that. An explicit universal instruction
  // does cover a scoped instruction, including an explicitly scoped opposite.
  return (a.condition === null && a.universal) || (b.condition === null && b.universal);
}

/**
 * First directly opposing clause pair between two rules, or null.
 *
 * A conflict report skips contextual objects ("use it"), whose antecedents can
 * differ between rules. Safety guards (deduplication, merge validation) pass
 * `guard` to keep matching them: a missed opposition there can silently merge
 * away a rule, while a false match only keeps two rules apart.
 */
function clauseConflict(
  a: DirectiveClause[],
  b: DirectiveClause[],
  { guard = false }: { guard?: boolean } = {},
): { reason: string; evidence: ConflictEvidence } | null {
  for (const ca of a) {
    const da = ca.directive;
    if (!da || (da.contextualObject && !guard)) continue;
    for (const cb of b) {
      const db = cb.directive;
      if (!db || (db.contextualObject && !guard) || !da.requiresAction || !db.requiresAction || da.negative === db.negative || da.verb !== db.verb || da.actor !== db.actor) continue;
      if (!opposingObjects(da, db) || !overlappingConditions(da, db)) continue;
      const action = `${da.verb} ${da.negative ? db.object : da.object}`;
      const condition = da.condition ?? db.condition;
      return {
        reason: `Direct instruction conflict: opposing guidance to ${action}${condition ? ` (${condition})` : ""}; review applicability`,
        evidence: { kind: "opposite-directives", aClause: ca.text, bClause: cb.text, action, condition },
      };
    }
  }
  return null;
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
}

export function computeConflictMeta(bullet: PlaybookBullet): ConflictMeta {
  return {
    bullet,
    tokens: new Set(tokenize(bullet.content)),
    clauses: splitDirectiveClauses(bullet.content),
  };
}

type ConflictScope = Partial<Pick<PlaybookBullet, "scope" | "scopeKey" | "workspace">>;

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
  newScope: ConflictScope = {},
): { id: string; content: string; reason: string; evidence: ConflictEvidence }[] {
  const meta = existingBullets.map(computeConflictMeta);
  return detectConflictsWithMeta(newContent, meta, newScope);
}

export function detectConflictsWithMeta(
  newContent: string,
  existingMeta: ConflictMeta[],
  newScope: ConflictScope = {},
): { id: string; content: string; reason: string; evidence: ConflictEvidence }[] {
  const conflicts: { id: string; content: string; reason: string; evidence: ConflictEvidence }[] = [];
  const newClauses = splitDirectiveClauses(newContent);
  if (newClauses.length === 0) return conflicts;
  const scopesOverlap = createScopeMatcher();

  for (const m of existingMeta) {
    // Skip deprecated/retired bullets - consistent with isDeprecated helper
    if (m.bullet.deprecated || m.bullet.maturity === "deprecated" || m.bullet.state === "retired")
      continue;
    const match = clauseConflict(newClauses, m.clauses);
    if (match && scopesOverlap(newScope, m.bullet)) {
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
    for (const clause of active[i].clauses) {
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
    for (const clause of active[i].clauses) {
      const d = clause.directive;
      if (!indexed(d)) continue;
      const group = index.get(key(d))!;
      for (const j of d.negative ? group.positive : group.negative) {
        if (j > i) candidates.add(j);
      }
    }
    for (const j of [...candidates].sort((a, b) => a - b)) {
      if (!scopesOverlap(active[i].bullet, active[j].bullet)) continue;
      const match = clauseConflict(active[i].clauses, active[j].clauses);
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
  return createFeedbackAppender([...bullet.feedbackEvents], bullet.retractedFeedbackKeys)({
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
  const indexedHashes = new Map<string, string>();
  const conflictMeta: ConflictMeta[] = [];
  const metadataById = new Map<string, ConflictMeta>();
  const targetBulletIds = new Set(targetPlaybook.bullets.map((b) => b.id));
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
        && targetBulletIds.has(bullet.id);
    }
    return existingKey === incomingKey;
  };
  const indexBullet = (bullet: PlaybookBullet): void => {
    const oldHash = indexedHashes.get(bullet.id);
    if (oldHash !== undefined) {
      const remaining = (bulletContentMap.get(oldHash) ?? []).filter((b) => b.id !== bullet.id);
      if (remaining.length > 0) bulletContentMap.set(oldHash, remaining);
      else bulletContentMap.delete(oldHash);
    }
    const hash = ruleTextKey(bullet.content);
    const bucket = bulletContentMap.get(hash) ?? [];
    bucket.push(bullet);
    bulletContentMap.set(hash, bucket);
    indexedHashes.set(bullet.id, hash);
    const next = computeConflictMeta(bullet);
    const previous = metadataById.get(bullet.id);
    if (previous) Object.assign(previous, next);
    else {
      conflictMeta.push(next);
      metadataById.set(bullet.id, next);
    }
  };
  for (const bullet of referencePlaybook.bullets) indexBullet(bullet);
  // A merged context can shadow an id with a different rule from another
  // layer. Writes and feedback must use the target's actual object/content.
  if (referencePlaybook !== targetPlaybook) {
    for (const bullet of targetPlaybook.bullets) indexBullet(bullet);
  }

  const decisionLog: DecisionLogEntry[] = [];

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
  const disputedSuccessors = new Set(deltas.flatMap(delta =>
    delta.type === "harmful" || delta.type === "deprecate" ? [delta.bulletId] : []));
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
    return createFeedbackAppender(bullet.feedbackEvents, bullet.retractedFeedbackKeys)({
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
    if (recordedValidation) bullet.updatedAt = now();
    if (judgedRules.get(sourceSession ?? "")?.has(bullet.id) ||
        options.feedbackAttribution?.judgedRules?.get(sourceSession ?? "")?.has(bullet.id)) {
      logDecision(decisionLog, "dedup", "skipped", "Rule-specific feedback takes precedence over duplicate reinforcement", {
        bulletId: bullet.id, content: delta.bullet.content.slice(0, 100), details,
      });
      return recordedValidation;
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
      return recordedValidation;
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
      return addedProvenance || recordedValidation;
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
          const targetBullet = findBullet(targetPlaybook, exactMatch.id);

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

          const targetSimilar = findBullet(targetPlaybook, similar.id);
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
        targetBulletIds.add(newBullet.id);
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
          applyCurationLifecycle(targetPlaybook, config, result, newHarmfulEvidence);
          for (const current of targetPlaybook.bullets) {
            if (!metadataById.has(current.id)) {
              targetBulletIds.add(current.id);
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
          if (targetPlaybook.bullets.some(candidate => disputedSuccessors.has(candidate.id) &&
              sameValidationDefinition(candidate, snapshotRuleDefinition(definition), options.targetWorkspace))) {
            logDecision(decisionLog, "add", "rejected",
              "Replacement successor receives harmful feedback or retirement in this batch; original preserved", {
                bulletId: bullet.id, content: delta.newContent.slice(0, 100),
              });
            break;
          }
          const successor = establishValidatedSuccessor(targetPlaybook, definition, [bullet],
            options.validationRecords?.get(delta), config, {
              targetWorkspace: options.targetWorkspace,
              sourceAgentsBySession: options.sourceAgentsBySession,
              reason: delta.reason,
            });
          if (!successor) {
            logDecision(decisionLog, "add", "rejected",
              "Replacement requires independent validation of the exact successor and its source; propose a separate rule until qualified", {
                bulletId: bullet.id, content: delta.newContent.slice(0, 100),
                details: { previousContent: oldContent.slice(0, 100) },
              });
            break;
          }
          targetBulletIds.add(successor.id);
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
        const candidates = targetPlaybook.bullets.filter(bullet => bullet.id === delta.bulletId);
        if (candidates.length > 1) {
          logDecision(decisionLog, "demotion", "rejected", "Ambiguous bullet ID; multiple rules share the retirement target", {
            bulletId: delta.bulletId,
          });
          break;
        }
        const bullet = candidates[0];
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
        applyCurationLifecycle(targetPlaybook, config, result, newHarmfulEvidence);
        for (const bullet of targetPlaybook.bullets) {
          if (!metadataById.has(bullet.id)) {
            targetBulletIds.add(bullet.id);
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
            targetWorkspace: options.targetWorkspace,
            sourceAgentsBySession: options.sourceAgentsBySession,
            reason: delta.reason,
          });
        if (!merged) {
          logDecision(decisionLog, "add", "rejected",
            "Merge requires independent validation of the exact successor and all source instructions; originals preserved", {
              content: delta.mergedContent.slice(0, 100), details: { sourceIds: delta.bulletIds },
            });
          break;
        }
        targetBulletIds.add(merged.id);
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

  applyCurationLifecycle(targetPlaybook, config, result, newHarmfulEvidence);
  return result;
}

function applyCurationLifecycle(
  targetPlaybook: Playbook,
  config: Config,
  result: CurationResult,
  newHarmfulEvidence: ReadonlySet<string> = new Set(),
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
    if (bullet.pinned) continue;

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
    if (invertedBulletIds.has(bullet.id)) continue;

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
