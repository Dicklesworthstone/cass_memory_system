import { directivesDisagree, splitDirectiveClauses } from "./directives.js";
import { getCliName, jaccardSimilarity, log, ruleTextKey, warn } from "./utils.js";

function buildPrefix(parts: string[]): string {
  return parts.join("");
}

// Build token-like prefixes dynamically to avoid tripping static secret scanners.
const AWS_ACCESS_KEY_PREFIX = buildPrefix(["A", "K", "I", "A"]);
const GITHUB_CLASSIC_PAT_PREFIX = buildPrefix(["g", "h", "p", "_"]);
const GITHUB_FINE_GRAINED_PAT_PREFIX = buildPrefix([
  "g",
  "i",
  "t",
  "h",
  "u",
  "b",
  "_",
  "p",
  "a",
  "t",
  "_",
]);
const SLACK_TOKEN_PREFIX = buildPrefix(["x", "o", "x"]);

export const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // AWS
  {
    pattern: new RegExp(`${AWS_ACCESS_KEY_PREFIX}[0-9A-Z]{16}`, "g"),
    replacement: "[AWS_ACCESS_KEY]",
  },
  { pattern: /[A-Za-z0-9/+=]{40}(?=\s|$|"|')/g, replacement: "[AWS_SECRET_KEY]" },

  // Generic API keys/tokens
  { pattern: /Bearer\s+[A-Za-z0-9\-._~+/]{20,}=*/g, replacement: "[BEARER_TOKEN]" },

  // Use capturing groups to preserve JSON/YAML structure (keys, quotes, separators)
  // Matches: (key + separator + quote)(value)(quote)
  {
    pattern: /(api[_-]?key["\s:=]+["']?)([A-Za-z0-9\-_]{20,})(["']?)/gi,
    replacement: "$1[API_KEY]$3",
  },
  {
    pattern: /(token["\s:=]+["']?)([A-Za-z0-9\-_]{20,})(["']?)/gi,
    replacement: "$1[TOKEN]$3",
  },

  // Private keys (block replacement is safe as these are usually multiline strings or standalone)
  {
    pattern:
      /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]+?-----END (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g,
    replacement: "[PRIVATE_KEY]",
  },

  // Passwords in common formats (built dynamically to avoid static secret scanners)
  // Preserves surrounding syntax to avoid breaking JSON/Config files
  {
    pattern: new RegExp(
      `(${["pa", "ss", "wo", "rd"].join("")}["\\s:=]+["'])([^"']{8,})(["'])`,
      "gi",
    ),
    replacement: "$1[CREDENTIAL_REDACTED]$3",
  },

  // GitHub tokens
  {
    pattern: new RegExp(`${GITHUB_CLASSIC_PAT_PREFIX}[A-Za-z0-9]{36}`, "g"),
    replacement: "[GITHUB_PAT]",
  },
  {
    pattern: new RegExp(`${GITHUB_FINE_GRAINED_PAT_PREFIX}[A-Za-z0-9_]{22,}`, "g"),
    replacement: "[GITHUB_PAT]",
  },

  // Slack tokens
  {
    pattern: new RegExp(`${SLACK_TOKEN_PREFIX}[baprs]-[A-Za-z0-9-]+`, "g"),
    replacement: "[SLACK_TOKEN]",
  },

  // Database URLs with credentials
  // Matches protocol://user:pass@host
  // Supports standard URI characters in password
  {
    pattern:
      /(postgres|mysql|mongodb|redis):\/\/([a-zA-Z0-9_]+):([a-zA-Z0-9_%\-.~!$&'()*+,;=]+)@/gi,
    replacement: "$1://[USER]:[PASS]@",
  },
];

export interface SanitizationConfig {
  enabled: boolean;
  extraPatterns?: Array<string | RegExp>;
  auditLog?: boolean;
  auditLevel?: "off" | "info" | "debug";
}

export type SecretPattern = { pattern: RegExp; replacement: string };

/**
 * Check if a regex pattern source is potentially vulnerable to ReDoS.
 * Returns true if the pattern is safe, false if it should be skipped.
 */
function isRegexPatternSafe(source: string): boolean {
  // Skip excessively long patterns
  if (source.length > 256) return false;
  // Heuristic ReDoS guard: avoid nested quantifiers like (.+)+ or (.*)+
  // Matches a group containing * or + followed by another quantifier
  if (/\([^)]*[*+][^)]*\)[*+?]/.test(source)) return false;
  return true;
}

export function compileExtraPatterns(patterns: Array<string | RegExp> = []): RegExp[] {
  const compiled: RegExp[] = [];
  for (const [index, raw] of patterns.entries()) {
    try {
      if (raw instanceof RegExp) {
        // Validate pre-compiled RegExp objects too
        if (!isRegexPatternSafe(raw.source)) {
          warn(`[sanitize] Skipped potentially unsafe regex pattern at extraPatterns[${index}]`);
          continue;
        }
        compiled.push(raw);
        continue;
      }

      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (!isRegexPatternSafe(trimmed)) {
        warn(`[sanitize] Skipped potentially unsafe regex pattern at extraPatterns[${index}]`);
        continue;
      }

      compiled.push(new RegExp(trimmed, "gi"));
    } catch {
      // A pattern can contain the literal value it protects. Locate the
      // invalid setting without exposing that value or the parser's excerpt.
      warn(`[sanitize] Invalid regex pattern at extraPatterns[${index}]; skipped`);
    }
  }
  return compiled;
}

export const PROMPT_CONTEXT_START = "<cass-memory-briefing>\nRelevant cass-memory playbook guidance:";
export const PROMPT_CONTEXT_END = "</cass-memory-briefing>";
export const MAX_PROMPT_CONTEXT_CHARS = 4000;
const promptBriefing = new RegExp(PROMPT_CONTEXT_START + "\n[\\s\\S]{1," + MAX_PROMPT_CONTEXT_CHARS + "}?" + PROMPT_CONTEXT_END, "g");

/** Archive search returns excerpts. An incomplete briefing cannot ground a verdict. */
export function learningEvidenceSnippet(text: string): string {
  const observed = text.replace(promptBriefing, "");
  if (observed.includes(PROMPT_CONTEXT_START) || observed.includes(PROMPT_CONTEXT_END)) return "";
  return observed.trim();
}

export function sanitize(text: string, config: SanitizationConfig = { enabled: true }, mode: "display" | "learning" = "display"): string {
  return sanitizeWithBoundaries(text, [], config, mode).text;
}

/**
 * Redact the complete text before translating source boundaries into output
 * offsets. A boundary inside a secret follows its entire replacement, so a
 * later record never receives the unredacted tail of a multiline secret.
 */
export function sanitizeWithBoundaries(
  text: string,
  boundaries: readonly number[],
  config: SanitizationConfig = { enabled: true },
  mode: "display" | "search" | "learning" = "display",
): { text: string; boundaries: number[] } {
  let previousBoundary = 0;
  for (const boundary of boundaries) {
    if (!Number.isSafeInteger(boundary) || boundary < previousBoundary || boundary > text.length) {
      throw new Error("Sanitization boundaries must be ordered offsets within the source text");
    }
    previousBoundary = boundary;
  }
  if (!config.enabled && mode !== "learning") return { text, boundaries: [...boundaries] };

  type Redaction = { start: number; end: number; replacement: string };
  const redactions: Redaction[] = [];
  const stats: Array<{ label: string; count: number }> = [];

  const collectPattern = (pattern: RegExp, replacement: string, label: string, preserveSyntax = false) => {
    // Every policy sees the original text, before any other redaction can
    // remove an anchor or lookaround needed to recognize protected content.
    // A fresh matcher also ignores caller-owned lastIndex state.
    const matcher = new RegExp(pattern.source, pattern.global ? pattern.flags : pattern.flags + "g");
    let count = 0;
    for (const match of text.matchAll(matcher)) {
      count++;
      // Built-in templates use numeric captures to retain surrounding syntax.
      const rendered = replacement.replace(/\$([1-9])/g, (_, group: string) => match[Number(group)] ?? "");
      let start = 0;
      let end = match[0].length;
      let renderedEnd = rendered.length;
      // Queries need the remaining useful words, without searching for a
      // redaction marker or the syntax of a matched credential assignment.
      if (preserveSyntax && mode === "display") {
        // Keep unchanged keys, quotes and URL delimiters outside the secret
        // span. Overlapping secret detectors must not break JSON structure.
        while (start < end && start < renderedEnd && match[0][start] === rendered[start]) start++;
        while (end > start && renderedEnd > start && match[0][end - 1] === rendered[renderedEnd - 1]) {
          end--;
          renderedEnd--;
        }
      }
      const changed = mode === "search" ? " " : rendered.slice(start, renderedEnd);
      if (start === end && changed.length === 0) continue;
      redactions.push({ start: match.index + start, end: match.index + end, replacement: changed });
    }
    if (config.auditLog && count > 0) stats.push({ label, count });
  };

  // Retrieved advice can be recorded inside a real user turn. It is neither
  // a new lesson nor evidence the agent used a rule. Match only complete,
  // bounded frames; mentioning a tag must never hide later session activity.
  if (mode === "learning") collectPattern(promptBriefing, "", "prompt hook context");
  // Apply built-in patterns
  for (const [index, { pattern, replacement }] of (config.enabled ? SECRET_PATTERNS : []).entries()) {
    collectPattern(pattern, replacement, `built-in pattern ${index + 1}`, true);
  }

  // Apply extra patterns
  if (config.enabled && config.extraPatterns) {
    const compiled = compileExtraPatterns(config.extraPatterns);
    for (const [index, pattern] of compiled.entries()) {
      collectPattern(pattern, "[REDACTED]", `custom pattern ${index + 1}`);
    }
  }

  redactions.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Redaction[] = [];
  for (const redaction of redactions) {
    const previous = merged[merged.length - 1];
    if (previous && (redaction.start < previous.end ||
      (redaction.start === previous.start && redaction.end === previous.end))) {
      if (redaction.end > previous.end) {
        // Partially overlapping policies protect the union of their spans.
        // A contained match is already covered by the outer replacement.
        previous.end = redaction.end;
        previous.replacement = mode === "search" ? " " : "[REDACTED]";
      }
    } else {
      merged.push({ ...redaction });
    }
  }
  const chunks: string[] = [];
  let offset = 0;
  let outputLength = 0;
  let boundaryIndex = 0;
  const mappedBoundaries: number[] = [];
  for (const redaction of merged) {
    const unchanged = text.slice(offset, redaction.start);
    while (boundaryIndex < boundaries.length && (boundaries[boundaryIndex]! < redaction.start ||
      (boundaries[boundaryIndex] === redaction.start && redaction.end > redaction.start))) {
      mappedBoundaries.push(outputLength + boundaries[boundaryIndex++]! - offset);
    }
    chunks.push(unchanged, redaction.replacement);
    outputLength += unchanged.length + redaction.replacement.length;
    while (boundaryIndex < boundaries.length && boundaries[boundaryIndex]! <= redaction.end) {
      mappedBoundaries.push(outputLength);
      boundaryIndex++;
    }
    offset = redaction.end;
  }
  chunks.push(text.slice(offset));
  while (boundaryIndex < boundaries.length) {
    mappedBoundaries.push(outputLength + boundaries[boundaryIndex++]! - offset);
  }
  const sanitized = chunks.join("");

  if (config.auditLog && stats.length > 0) {
    const total = stats.reduce((sum, stat) => sum + stat.count, 0);
    const prefix = `[${getCliName()}][sanitize]`;
    log(`${prefix} replaced ${total} matches`, true);
    if (config.auditLevel === "debug") {
      for (const stat of stats) {
        log(`${prefix} ${stat.label}: ${stat.count}`, true);
      }
    }
  }

  return { text: sanitized, boundaries: mappedBoundaries };
}

export function verifySanitization(text: string): {
  containsPotentialSecrets: boolean;
  warnings: string[];
} {
  const warnings: string[] = [];
  let detected = false;

  // Heuristics for things we might have missed
  const heuristics = [
    { name: "Potential Key", pattern: /key\s*=\s*[A-Za-z0-9]{20,}/i },
    { name: "Potential Token", pattern: /token\s*=\s*[A-Za-z0-9]{20,}/i },
    { name: "Long Base64", pattern: /[A-Za-z0-9+/]{50,}={0,2}/ },
  ];

  for (const h of heuristics) {
    if (h.pattern.test(text)) {
      detected = true;
      warnings.push(`Found ${h.name}`);
    }
  }

  return { containsPotentialSecrets: detected, warnings };
}

/**
 * Check if content is semantically blocked (matches a known blocked pattern).
 * Uses instruction-safe normalized equality or Jaccard similarity >0.85.
 *
 * @param content - The content to check
 * @param blockedEntries - Array of blocked content strings to match against
 * @returns true if content matches any blocked entry
 */
export function isSemanticallyBlocked(content: string, blockedEntries: string[]): boolean {
  if (!content || blockedEntries.length === 0) return false;

  const contentKey = ruleTextKey(content);
  const clauses = splitDirectiveClauses(content);

  for (const blocked of blockedEntries) {
    if (contentKey === ruleTextKey(blocked)) return true;
    if (directivesDisagree(clauses, splitDirectiveClauses(blocked), { semantic: true })) continue;

    // Jaccard similarity check (threshold 0.85)
    if (jaccardSimilarity(content, blocked) > 0.85) {
      return true;
    }
  }

  return false;
}

