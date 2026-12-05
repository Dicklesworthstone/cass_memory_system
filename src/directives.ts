import { STOP_WORDS, stemToken, tokenize } from "./utils.js";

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

export interface DirectiveClause {
  text: string;
  literals: string[];
  polarity: ClausePolarity;
  exception: boolean;
  topic: Set<string>;
  directive: ParsedDirective | null;
}

export interface ParsedDirective {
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

function parseDirective(clause: string, pitfall?: "behavior" | "continuation"): ParsedDirective | null {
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
  if (pitfall && !negative && !avoid) {
    // An affirmative pitfall names behavior to avoid. An explicit prohibition
    // already says what to avoid. Apply the role before normalizing "disable"
    // so a warning against disabling a check doesn't become advice to disable it.
    // Later affirmative clauses may instead describe the remedy. Likewise a
    // prerequisite ("only if") is not a directive to perform its action.
    if (pitfall === "continuation" || conditions.some(c => /^only (?:if|when)\b/.test(c))) return null;
    negative = true;
    universal = true;
  }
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
export function splitDirectiveClauses(content: string, options: { pitfall?: boolean } = {}): DirectiveClause[] {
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
  let firstClause = true;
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
      const pitfall = options.pitfall ? (firstClause ? "behavior" : "continuation") : undefined;
      const directive = unclosed ? null : parseDirective(clause, pitfall);
      if (clause) firstClause = false;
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

const OPPOSING_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  accept: ["reject"], allow: ["block"], include: ["exclude"], enable: ["disable"],
  retain: ["delete", "remove"], keep: ["delete", "remove"], create: ["delete"],
  add: ["remove"], store: ["delete"], start: ["stop"],
};

function actionsOppose(a: string, b: string): boolean {
  return OPPOSING_ACTIONS[a]?.includes(b) === true || OPPOSING_ACTIONS[b]?.includes(a) === true;
}

/**
 * Whether two rules point opposite ways: a negating clause on one side only,
 * or a clause-level conflict. Such rules are never duplicates, however
 * similar their words or embeddings (opposite directives score 0.88-0.98
 * cosine on all-MiniLM-L6-v2).
 */
export function directivesDisagree(
  a: DirectiveClause[], b: DirectiveClause[], options: { semantic?: boolean } = {},
): boolean {
  if (a.some(c => c.literals.length) || b.some(c => c.literals.length)) {
    const left = a.flatMap(c => c.literals);
    const right = b.flatMap(c => c.literals);
    if (left.length !== right.length || left.some((literal, i) => literal !== right[i])) return true;
  }
  const aNeg = a.some((c) => c.polarity === "negative");
  const bNeg = b.some((c) => c.polarity === "negative");
  if (aNeg !== bNeg || clauseConflict(a, b, { guard: true }) !== null) return true;
  if (options.semantic) {
    const leadingAction = (clause: DirectiveClause) => clause.directive?.verb
      ?? actionVerb(/^(?:(?:always|never)\s+)?([a-z]+)\b/i.exec(clause.text)?.[1].toLowerCase() ?? "");
    for (const left of a) for (const right of b) {
      // Compound prose may be too ambiguous for full conflict reporting but
      // its explicit leading accept/reject still forbids treating it as a copy.
      const av = leadingAction(left);
      const bv = leadingAction(right);
      if (av && bv && actionsOppose(av, bv)) return true;
    }
    // Similarity cannot erase a condition, even when wording or actions
    // differ. Plain extra prose such as a trailing "Nightly." is not itself
    // a new condition; retain only clauses carrying an actual restriction.
    const applicabilityShape = (clauses: DirectiveClause[]) => clauses.map(clause => ({
      negative: clause.polarity === "negative", exception: clause.exception,
      condition: clause.directive?.condition ?? null,
      qualifier: /\b(?:if|when|unless|except|with|without|before|after|only|until|during|once|while|in|for|on|at|to|from|using)\b.*$/i
        .exec(clause.directive?.object ?? clause.text)?.[0].toLowerCase().replace(/\s+/g, " ") ?? "",
    })).filter(clause => clause.negative || clause.exception || clause.condition || clause.qualifier);
    const overlappingContext = (left: string, right: string) => {
      if (left === right) return true;
      const [base, extended] = left.length <= right.length ? [left, right] : [right, left];
      // A bare generic descriptor such as "in TypeScript code" still names
      // the same context. Do not accept arbitrary prefixes: extra adjectives,
      // restrictions, alternatives or negation can narrow its applicability.
      if (!/^(?:in|for|on|at|to|from|using)\b/.test(base) || !extended.startsWith(`${base} `)) return false;
      const added = extended.slice(base.length + 1);
      return /^(?:(?:source )?code|codebase|environment)s?$/.test(added);
    };
    const left = applicabilityShape(a);
    const right = applicabilityShape(b);
    if (left.length !== right.length || left.some((clause, index) =>
      clause.negative !== right[index].negative || clause.exception !== right[index].exception
      || clause.condition !== right[index].condition || !overlappingContext(clause.qualifier, right[index].qualifier))) return true;
  }
  // The evidence needed to *merge* is stronger than the evidence needed to
  // abstain from reporting a conflict. Preserve uncertain polarity/exception
  // differences and differently qualified versions of the same action.
  for (const ca of a) {
    for (const cb of b) {
      const da = ca.directive;
      const db = cb.directive;
      // Two affirmative instructions can prescribe opposite operations on
      // the same object. Keep their evidence independent even when the only
      // changed word is the verb. A verb in a rationale or another actor's
      // instruction does not establish this relationship.
      if (da && db && da.actor === db.actor && da.object === db.object &&
          da.negative === db.negative && actionsOppose(da.verb, db.verb)) return true;
      if (!sameTopic(ca.topic, cb.topic)) continue;
      if (ca.exception !== cb.exception || (ca.polarity === "negative") !== (cb.polarity === "negative")) return true;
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
export function clauseConflict(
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
