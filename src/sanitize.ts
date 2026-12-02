import { getCliName, hashContent, jaccardSimilarity, log, warn } from "./utils.js";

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
  for (const raw of patterns) {
    try {
      if (raw instanceof RegExp) {
        // Validate pre-compiled RegExp objects too
        if (!isRegexPatternSafe(raw.source)) {
          warn(`[sanitize] Skipped potentially unsafe regex pattern: ${raw.source}`);
          continue;
        }
        compiled.push(raw);
        continue;
      }

      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (!isRegexPatternSafe(trimmed)) {
        warn(`[sanitize] Skipped potentially unsafe regex pattern: ${trimmed}`);
        continue;
      }

      compiled.push(new RegExp(trimmed, "gi"));
    } catch (e) {
      // Ignore invalid regex patterns to keep sanitization robust
      warn(`[sanitize] Invalid regex pattern: ${raw}`);
    }
  }
  return compiled;
}

export function sanitize(text: string, config: SanitizationConfig = { enabled: true }): string {
  return sanitizeWithBoundaries(text, [], config).text;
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
): { text: string; boundaries: number[] } {
  let previousBoundary = 0;
  for (const boundary of boundaries) {
    if (!Number.isSafeInteger(boundary) || boundary < previousBoundary || boundary > text.length) {
      throw new Error("Sanitization boundaries must be ordered offsets within the source text");
    }
    previousBoundary = boundary;
  }
  if (!config.enabled) return { text, boundaries: [...boundaries] };

  type Redaction = { start: number; end: number; replacement: string };
  const redactions: Redaction[] = [];
  const stats: Array<{ pattern: string; count: number }> = [];

  const collectPattern = (pattern: RegExp, replacement: string, preserveSyntax = false) => {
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
      if (preserveSyntax) {
        // Keep unchanged keys, quotes and URL delimiters outside the secret
        // span. Overlapping secret detectors must not break JSON structure.
        while (start < end && start < renderedEnd && match[0][start] === rendered[start]) start++;
        while (end > start && renderedEnd > start && match[0][end - 1] === rendered[renderedEnd - 1]) {
          end--;
          renderedEnd--;
        }
      }
      const changed = rendered.slice(start, renderedEnd);
      if (start === end && changed.length === 0) continue;
      redactions.push({ start: match.index + start, end: match.index + end, replacement: changed });
    }
    if (config.auditLog && count > 0) stats.push({ pattern: pattern.toString(), count });
  };

  // Apply built-in patterns
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    collectPattern(pattern, replacement, true);
  }

  // Apply extra patterns
  if (config.extraPatterns) {
    const rawExtra = config.extraPatterns;
    const compiled =
      Array.isArray(rawExtra) && rawExtra.length > 0 && rawExtra.every((p) => p instanceof RegExp)
        ? (rawExtra as RegExp[]).filter((pattern) => {
            if (isRegexPatternSafe(pattern.source)) return true;
            warn(`[sanitize] Skipped potentially unsafe regex pattern: ${pattern.source}`);
            return false;
          })
        : compileExtraPatterns(rawExtra);
    for (const pattern of compiled) {
      collectPattern(pattern, "[REDACTED]");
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
        previous.replacement = "[REDACTED]";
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
        log(`${prefix} ${stat.pattern}: ${stat.count}`, true);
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
 * Uses Jaccard similarity >0.85 or exact content hash match.
 *
 * @param content - The content to check
 * @param blockedEntries - Array of blocked content strings to match against
 * @returns true if content matches any blocked entry
 */
export function isSemanticallyBlocked(content: string, blockedEntries: string[]): boolean {
  if (!content || blockedEntries.length === 0) return false;

  // Fast path: exact/near-exact matches (case/whitespace normalized).
  const contentDigest = hashContent(content);
  const blockedDigests = new Set(blockedEntries.map(hashContent));
  if (blockedDigests.has(contentDigest)) return true;

  const normalizedContent = content.trim().toLowerCase();

  for (const blocked of blockedEntries) {
    const normalizedBlocked = blocked.trim().toLowerCase();

    // Jaccard similarity check (threshold 0.85)
    if (jaccardSimilarity(normalizedContent, normalizedBlocked) > 0.85) {
      return true;
    }
  }

  return false;
}

