import { describe, expect, it, spyOn } from "bun:test";
import {
  compileExtraPatterns,
  isSemanticallyBlocked,
  SECRET_PATTERNS,
  sanitize,
  sanitizeWithBoundaries,
  verifySanitization,
} from "../src/sanitize.js";

// =============================================================================
// SECRET_PATTERNS
// =============================================================================
describe("sanitizeWithBoundaries", () => {
  it("maps records through full-context redaction without exposing a secret suffix", () => {
    const text = "Before SECRET_START private\nmaterial SECRET_END after.";
    const start = text.indexOf("SECRET_START");
    const end = text.indexOf("SECRET_END") + "SECRET_END".length;
    const config = { enabled: true, extraPatterns: [/SECRET_START[\s\S]*?SECRET_END/g] };
    const result = sanitizeWithBoundaries(text, [0, start, start + 7, end - 3, end, text.length], config);
    expect(result.text).toBe("Before [REDACTED] after.");
    expect(result.text).toBe(sanitize(text, config));
    expect(result.boundaries).toEqual([0, start, start + 10, start + 10, start + 10, result.text.length]);
    expect(result.text.slice(result.boundaries[2])).toBe(" after.");
  });

  it("retains end-of-source replacements and empty record boundaries", () => {
    const result = sanitizeWithBoundaries("abc", [0, 0, 3, 3], { enabled: true, extraPatterns: [/$/g] });
    expect(result).toEqual({ text: "abc[REDACTED]", boundaries: [0, 0, 13, 13] });
    expect(sanitizeWithBoundaries("abc", [0, 3], { enabled: false })).toEqual({ text: "abc", boundaries: [0, 3] });
  });

  it.each([{ boundaries: [-1] }, { boundaries: [4] }, { boundaries: [2, 1] }, { boundaries: [0.5] }])("rejects invalid source boundaries %j", ({ boundaries }) => {
    expect(() => sanitizeWithBoundaries("abc", boundaries)).toThrow("ordered offsets");
  });
});

describe("SECRET_PATTERNS", () => {
  it("is an array", () => {
    expect(Array.isArray(SECRET_PATTERNS)).toBe(true);
  });

  it("contains pattern/replacement pairs", () => {
    for (const entry of SECRET_PATTERNS) {
      expect(entry.pattern).toBeInstanceOf(RegExp);
      expect(typeof entry.replacement).toBe("string");
    }
  });

  it("has at least 5 patterns", () => {
    expect(SECRET_PATTERNS.length).toBeGreaterThanOrEqual(5);
  });
});

// =============================================================================
// sanitize
// =============================================================================
describe("sanitize", () => {
  const enabledConfig = { enabled: true };
  const disabledConfig = { enabled: false };

  describe("basic behavior", () => {
    it("returns original text when disabled", () => {
      const text = "AKIA1234567890123456 secret";
      const result = sanitize(text, disabledConfig);
      expect(result).toBe(text);
    });

    it("sanitizes text when enabled", () => {
      const text = "My key is AKIA1234567890123456";
      const result = sanitize(text, enabledConfig);
      expect(result).not.toContain("AKIA1234567890123456");
      expect(result).toContain("[AWS_ACCESS_KEY]");
    });

    it("returns empty string unchanged", () => {
      expect(sanitize("", enabledConfig)).toBe("");
    });

    it("returns text without secrets unchanged", () => {
      const text = "This is a normal message without secrets.";
      expect(sanitize(text, enabledConfig)).toBe(text);
    });
  });

  describe("AWS credentials", () => {
    it("redacts AWS access key ID", () => {
      const text = "Access key: AKIA1234567890ABCDEF";
      const result = sanitize(text, enabledConfig);
      expect(result).toBe("Access key: [AWS_ACCESS_KEY]");
    });

    it("redacts AWS secret key", () => {
      const text = "Secret: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[AWS_SECRET_KEY]");
    });

    it("redacts multiple AWS keys", () => {
      const text = "Key1: AKIA1111111111111111, Key2: AKIA2222222222222222";
      const result = sanitize(text, enabledConfig);
      expect(result).not.toContain("AKIA1111111111111111");
      expect(result).not.toContain("AKIA2222222222222222");
    });
  });

  describe("Bearer tokens", () => {
    it("redacts Bearer token", () => {
      const text = "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[BEARER_TOKEN]");
      expect(result).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    });

    it("redacts Bearer token with padding", () => {
      const text = "Authorization: Bearer abc123def456ghi789+/=";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[BEARER_TOKEN]");
    });

    it("does not flag 'Bearer of bad news' as a token (false positive)", () => {
      const text = "Bearer of bad news";
      const result = sanitize(text, enabledConfig);
      expect(result).toBe("Bearer of bad news");
      expect(result).not.toContain("[BEARER_TOKEN]");
    });

    it("does not flag short strings after Bearer", () => {
      const text = "Bearer shorttoken";
      const result = sanitize(text, enabledConfig);
      expect(result).toBe("Bearer shorttoken");
    });
  });

  describe("API keys and tokens", () => {
    it("redacts api_key format", () => {
      const text = 'api_key="sk_test_1234567890abcdefghij"';
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[API_KEY]");
    });

    it("redacts api-key format", () => {
      const text = "api-key: abcdefghijklmnopqrstuvwxyz";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[API_KEY]");
    });

    it("redacts token format", () => {
      const text = 'token: "abcdefghijklmnopqrstuvwxyz"';
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[TOKEN]");
    });
  });

  describe("private keys", () => {
    it("redacts RSA private key", () => {
      const text = `-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyf8n
-----END RSA PRIVATE KEY-----`;
      const result = sanitize(text, enabledConfig);
      expect(result).toBe("[PRIVATE_KEY]");
    });

    it("redacts generic private key", () => {
      const text = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk
-----END PRIVATE KEY-----`;
      const result = sanitize(text, enabledConfig);
      expect(result).toBe("[PRIVATE_KEY]");
    });

    it("redacts EC private key", () => {
      const text = `-----BEGIN EC PRIVATE KEY-----
MHQCAQEEIBJn
-----END EC PRIVATE KEY-----`;
      const result = sanitize(text, enabledConfig);
      expect(result).toBe("[PRIVATE_KEY]");
    });

    it("redacts OPENSSH private key", () => {
      const text = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAA
-----END OPENSSH PRIVATE KEY-----`;
      const result = sanitize(text, enabledConfig);
      expect(result).toBe("[PRIVATE_KEY]");
    });
  });

  describe("GitHub tokens", () => {
    it("redacts GitHub personal access token (ghp_)", () => {
      // ghp_ requires exactly 36 alphanumeric chars
      const text = "GitHub PAT ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[GITHUB_PAT]");
      expect(result).not.toContain("ghp_ABCDEF");
    });

    it("redacts fine-grained GitHub PAT (github_pat_)", () => {
      // github_pat_ requires 22+ alphanumeric chars (including underscores)
      const text = "github_pat_11ABCDEFGHIJKLMNOP_1234567890";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[GITHUB_PAT]");
    });
  });

  describe("Slack tokens", () => {
    // Build token patterns dynamically to avoid triggering GitHub secret scanners
    const slackPrefix = (t: string) => `xox${t}`;

    it("redacts bot token pattern", () => {
      const text = `Slack bot: ${slackPrefix("b")}-1234567890-abc`;
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[SLACK_TOKEN]");
    });

    it("redacts user token pattern", () => {
      const text = `User: ${slackPrefix("p")}-9876543210`;
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[SLACK_TOKEN]");
    });

    it("redacts session token pattern", () => {
      const text = `Session: ${slackPrefix("s")}-abcdef123`;
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[SLACK_TOKEN]");
    });

    it("redacts app token pattern", () => {
      const text = `App: ${slackPrefix("a")}-xyz789`;
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[SLACK_TOKEN]");
    });

    it("redacts refresh token pattern", () => {
      const text = `Refresh: ${slackPrefix("r")}-refresh123`;
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[SLACK_TOKEN]");
    });
  });

  describe("database URLs", () => {
    it("redacts PostgreSQL URL credentials", () => {
      const text = "DATABASE_URL=postgres://user:supersecret@localhost:5432/db";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[USER]:[PASS]@");
      expect(result).not.toContain("supersecret");
    });

    it("redacts MySQL URL credentials", () => {
      const text = "mysql://admin:password123@db.example.com/mydb";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[USER]:[PASS]@");
      expect(result).not.toContain("password123");
    });

    it("redacts MongoDB URL credentials", () => {
      const text = "mongodb://root:secret@localhost:27017/test";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[USER]:[PASS]@");
      expect(result).not.toContain("secret");
    });

    it("redacts Redis URL credentials", () => {
      const text = "redis://default:mypassword@cache.example.com:6379";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[USER]:[PASS]@");
    });
  });

  describe("password patterns", () => {
    it("redacts password in quotes", () => {
      const text = 'password: "mysecretpassword"';
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[CREDENTIAL_REDACTED]");
      expect(result).not.toContain("mysecretpassword");
    });

    it("redacts password with single quotes", () => {
      const text = "password='verysecret12'";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[CREDENTIAL_REDACTED]");
    });
  });

  describe("extra patterns", () => {
    it("applies extra patterns when provided", () => {
      const text = "Custom secret: ABC-123-XYZ";
      const config = {
        enabled: true,
        extraPatterns: [/ABC-\d+-XYZ/g],
      };
      const result = sanitize(text, config);
      // Extra patterns use the generic [REDACTED] placeholder
      expect(result).toContain("[REDACTED]");
      expect(result).not.toContain("ABC-123-XYZ");
    });

    it("handles multiple extra patterns", () => {
      const text = "First: SECRET1 Second: SECRET2";
      const config = {
        enabled: true,
        extraPatterns: [/SECRET1/g, /SECRET2/g],
      };
      const result = sanitize(text, config);
      expect(result).not.toContain("SECRET1");
      expect(result).not.toContain("SECRET2");
    });
  });

  describe("overlapping privacy policies", () => {
    it("keeps a source policy effective when a caller policy matches its prefix", () => {
      const text = "Before REDTAG:SOURCE_CONFIDENTIAL after";
      for (const extraPatterns of [
        ["REDTAG", "REDTAG:[A-Z_]+"],
        ["REDTAG:[A-Z_]+", "REDTAG"],
      ]) {
        expect(sanitize(text, { enabled: true, extraPatterns })).toBe("Before [REDACTED] after");
      }
    });

    it("redacts the complete union of transitively overlapping matches", () => {
      const patterns = ["BETA:GAMMA", "ALPHA:BETA", "GAMMA:DELTA"];
      for (const extraPatterns of [patterns, [...patterns].reverse()]) {
        expect(sanitize("Before ALPHA:BETA:GAMMA:DELTA after", { enabled: true, extraPatterns }))
          .toBe("Before [REDACTED] after");
      }
    });

    it("evaluates contextual source patterns before another policy removes their context", () => {
      expect(sanitize("REDTAG:SOURCE_CONFIDENTIAL", {
        enabled: true, extraPatterns: [/REDTAG/g, /(?<=REDTAG:)[A-Z_]+/g],
      })).toBe("[REDACTED]:[REDACTED]");
    });

    it("keeps source patterns effective when built-in redaction matches their anchor", () => {
      expect(sanitize(`Before Bearer ${"Q".repeat(24)}:SOURCE_CONFIDENTIAL after`, {
        enabled: true, extraPatterns: ["Bearer Q{24}:SOURCE_CONFIDENTIAL"],
      })).toBe("Before [REDACTED] after");
    });

    it("preserves credential syntax when built-in secret patterns overlap", () => {
      const values = ["A".repeat(40), "B".repeat(40), "C".repeat(40)];
      const original = JSON.stringify({
        api_key: values[0], password: values[1], token: values[2],
        url: "postgres://user:password123@localhost/db", safe: "Keep this text",
      });
      const sanitized = sanitize(original, enabledConfig);
      for (const value of values) expect(sanitized).not.toContain(value);
      const parsed = JSON.parse(sanitized);
      expect(Object.keys(parsed)).toEqual(["api_key", "password", "token", "url", "safe"]);
      for (const key of ["api_key", "password", "token"]) {
        expect(parsed[key]).toMatch(/^\[(AWS_SECRET_KEY|API_KEY|TOKEN|CREDENTIAL_REDACTED)\]$/);
      }
      expect(parsed.url).toBe("postgres://[USER]:[PASS]@localhost/db");
      expect(parsed.safe).toBe("Keep this text");
    });

    it("matches repeated secrets regardless of regex state and handles zero-width matches", () => {
      const pattern = /REDTAG:[A-Z_]+/g;
      pattern.lastIndex = 20;
      for (let i = 0; i < 2; i++) {
        expect(sanitize("REDTAG:FIRST REDTAG:SECOND", { enabled: true, extraPatterns: [pattern] }))
          .toBe("[REDACTED] [REDACTED]");
      }
      expect(sanitize("🟢PUBLIC", { enabled: true, extraPatterns: [/(?=PUBLIC)/u] }))
        .toBe("🟢[REDACTED]PUBLIC");
    });
  });

  describe("audit logging", () => {
    it("reports debug match counts without exposing a valid literal redaction pattern", () => {
      const stdout = spyOn(console, "log").mockImplementation(() => {});
      const stderr = spyOn(console, "error").mockImplementation(() => {});
      try {
        const privateValue = "PRIVATE_AUDIT_LITERAL";
        const text = `${privateValue} and ${privateValue}`;
        expect(sanitize(text, {
          enabled: true, extraPatterns: [privateValue], auditLog: true, auditLevel: "debug",
        })).toBe("[REDACTED] and [REDACTED]");
        const diagnostics = [...stdout.mock.calls, ...stderr.mock.calls].flat().join(" ");
        expect(diagnostics).toContain("replaced 2 matches");
        expect(diagnostics).toContain("custom pattern 1: 2");
        expect(diagnostics).not.toContain(privateValue);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
    });

    it("accepts auditLog option without throwing", () => {
      const text = "AKIA1234567890123456";
      const config = { enabled: true, auditLog: true };
      expect(() => sanitize(text, config)).not.toThrow();
    });

    it("accepts auditLevel debug without throwing", () => {
      const text = "AKIA1234567890123456";
      const config = { enabled: true, auditLog: true, auditLevel: "debug" as const };
      expect(() => sanitize(text, config)).not.toThrow();
    });
  });

  describe("edge cases", () => {
    it("handles text with multiple secret types", () => {
      // Use obviously fake patterns
      const text = `
        AWS: AKIA1234567890ABCDEF
        GitHub PAT ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234
        DB: postgres://user:pass@localhost/db
      `;
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("[AWS_ACCESS_KEY]");
      expect(result).toContain("[GITHUB_PAT]");
      expect(result).toContain("[USER]:[PASS]@");
    });

    it("preserves non-secret text around secrets", () => {
      const text = "Before AKIA1234567890123456 After";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("Before");
      expect(result).toContain("After");
      expect(result).toContain("[AWS_ACCESS_KEY]");
    });

    it("handles unicode text", () => {
      const text = "Secret 密码: AKIA1234567890123456 🔐";
      const result = sanitize(text, enabledConfig);
      expect(result).toContain("密码");
      expect(result).toContain("🔐");
      expect(result).toContain("[AWS_ACCESS_KEY]");
    });
  });
});

// =============================================================================
// compileExtraPatterns
// =============================================================================
describe("compileExtraPatterns", () => {
  it.each([
    ["invalid string", "PRIVATE_PATTERN_LITERAL[", "Invalid regex pattern"],
    ["unsafe string", "(PRIVATE_PATTERN_LITERAL+)+", "Skipped potentially unsafe regex pattern"],
    ["unsafe RegExp", /(PRIVATE_PATTERN_LITERAL+)+/, "Skipped potentially unsafe regex pattern"],
    ["oversized RegExp", new RegExp("PRIVATE_PATTERN_LITERAL".repeat(20)), "Skipped potentially unsafe regex pattern"],
  ] as const)("identifies an %s setting without exposing its protected literal", (_name, pattern, reason) => {
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      const compiled = compileExtraPatterns(["valid", pattern, /also-safe/]);
      expect(compiled.map(value => value.source)).toEqual(["valid", "also-safe"]);
      const diagnostics = stderr.mock.calls.flat().join(" ");
      expect(diagnostics).toContain(reason);
      expect(diagnostics).toContain("extraPatterns[1]");
      expect(diagnostics).not.toContain("PRIVATE_PATTERN_LITERAL");
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps direct RegExp sanitization diagnostics private while applying safe patterns", () => {
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(sanitize("SAFE_VALUE", {
        enabled: true, extraPatterns: [/SAFE_VALUE/, /(PRIVATE_PATTERN_LITERAL+)+/],
      })).toBe("[REDACTED]");
      const diagnostics = stderr.mock.calls.flat().join(" ");
      expect(diagnostics).toContain("Skipped potentially unsafe regex pattern at extraPatterns[1]");
      expect(diagnostics).not.toContain("PRIVATE_PATTERN_LITERAL");
    } finally {
      stderr.mockRestore();
    }
  });

  it("returns empty array for undefined input", () => {
    const result = compileExtraPatterns(undefined);
    expect(result).toEqual([]);
  });

  it("returns empty array for empty array input", () => {
    const result = compileExtraPatterns([]);
    expect(result).toEqual([]);
  });

  it("compiles string patterns to RegExp", () => {
    const result = compileExtraPatterns(["test"]);
    expect(result).toHaveLength(1);
    expect(result[0]).toBeInstanceOf(RegExp);
    expect(result[0].test("test")).toBe(true);
  });

  it("passes through RegExp patterns", () => {
    const pattern = /custom-pattern/gi;
    const result = compileExtraPatterns([pattern]);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(pattern);
  });

  it("handles mixed string and RegExp patterns", () => {
    const result = compileExtraPatterns(["string-pattern", /regex-pattern/gi]);
    expect(result).toHaveLength(2);
    expect(result[0]).toBeInstanceOf(RegExp);
    expect(result[1]).toBeInstanceOf(RegExp);
  });

  it("adds global and case-insensitive flags to string patterns", () => {
    const result = compileExtraPatterns(["test"]);
    expect(result[0].flags).toContain("g");
    expect(result[0].flags).toContain("i");
  });

  it("skips invalid regex patterns", () => {
    const result = compileExtraPatterns(["valid", "[[invalid", "also-valid"]);
    expect(result).toHaveLength(2);
  });

  it("skips excessively long patterns (>256 chars)", () => {
    const longPattern = "a".repeat(300);
    const result = compileExtraPatterns([longPattern, "short"]);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe("short");
  });

  it("skips empty patterns", () => {
    const result = compileExtraPatterns(["", "valid"]);
    expect(result).toHaveLength(1);
  });

  it("skips whitespace-only patterns after trim", () => {
    const result = compileExtraPatterns(["   ", "valid"]);
    expect(result).toHaveLength(1);
  });

  it("skips potential ReDoS patterns", () => {
    // Pattern with nested quantifiers like (.+)+
    const result = compileExtraPatterns(["(.+)+", "safe-pattern"]);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe("safe-pattern");
  });

  it("skips patterns with (.*)+", () => {
    const result = compileExtraPatterns(["(.*)+", "valid"]);
    expect(result).toHaveLength(1);
  });

  it("allows patterns without nested quantifiers", () => {
    const result = compileExtraPatterns(["normal.*pattern", "word+"]);
    expect(result).toHaveLength(2);
  });

  it("handles special regex characters in string patterns", () => {
    // String patterns are compiled as regex, so special chars need escaping
    const result = compileExtraPatterns(["file\\.txt"]);
    expect(result).toHaveLength(1);
    expect(result[0].test("file.txt")).toBe(true);
  });

  it("skips pre-compiled RegExp objects with ReDoS patterns", () => {
    // Even pre-compiled RegExp objects should be validated
    const dangerous = /(.+)+/;
    const safe = /safe-pattern/;
    const result = compileExtraPatterns([dangerous, safe]);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe("safe-pattern");
  });

  it("skips pre-compiled RegExp with excessively long source", () => {
    const longPattern = new RegExp("a".repeat(300));
    const short = /short/;
    const result = compileExtraPatterns([longPattern, short]);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe("short");
  });

  it("allows pre-compiled RegExp objects with safe patterns", () => {
    const safe1 = /pattern1/gi;
    const safe2 = /pattern2/i;
    const result = compileExtraPatterns([safe1, safe2]);
    expect(result).toHaveLength(2);
  });
});

// =============================================================================
// isSemanticallyBlocked
// =============================================================================
describe("isSemanticallyBlocked", () => {
  it.each([
    ["direct prohibition", "Use cached authentication tokens for requests to the production service", "Never use cached authentication tokens for requests to the production service"],
    ["opposite advice", "Use cached authentication tokens for requests to the production service", "Do not use cached authentication tokens for requests to the production service"],
    ["different thresholds", "Retry failed production deployment requests up to 5 times", "Retry failed production deployment requests up to 3 times"],
    ["opposing action verbs", "Accept unsigned application requests across production deployment pipelines containing archived worker payloads and retained diagnostic events.", "Reject unsigned application requests across production deployment pipelines containing archived worker payloads and retained diagnostic events."],
    ["mixed-direction exact bans", "Use the production deployment authentication tokens in testing. Never use the production deployment authentication tokens in production.", "Never use the production deployment authentication tokens in testing. Never use the production deployment authentication tokens in production."],
    ["case-sensitive code", "Set the application header to `X-Token` before every production service request", "Set the application header to `x-token` before every production service request"],
    ["different conditions", "Use cached authentication tokens for requests to the production service without expiry", "Use cached authentication tokens for requests to the production service with expiry"],
    ["qualified conditions", "Use cached authentication tokens when sending encrypted application requests to the production payment service without expiry", "Use cached authentication tokens when sending encrypted application requests to the production payment service with expiry"],
  ])("preserves %s when checking a forget decision", (_description, forgotten, candidate) => {
    expect(isSemanticallyBlocked(candidate, [forgotten])).toBe(false);
    expect(isSemanticallyBlocked(forgotten, [forgotten])).toBe(true);
  });

  it("matches exact content (case/whitespace normalized)", () => {
    const blocked = ["Always validate user input before processing"];
    expect(isSemanticallyBlocked("always   validate user input before processing", blocked)).toBe(
      true,
    );
  });

  it("returns false for unrelated content", () => {
    const blocked = ["Never use var"];
    expect(isSemanticallyBlocked("Prefer const for variables", blocked)).toBe(false);
  });
});

// =============================================================================
// verifySanitization
// =============================================================================
describe("verifySanitization", () => {
  it("returns no warnings for clean text", () => {
    const result = verifySanitization("This is a normal message with no secrets.");
    expect(result.containsPotentialSecrets).toBe(false);
    expect(result.warnings).toHaveLength(0);
  });

  it("detects potential key patterns", () => {
    const result = verifySanitization("api_key=ABCDEFGHIJ1234567890ABCD");
    expect(result.containsPotentialSecrets).toBe(true);
    expect(result.warnings.some((w) => w.includes("Potential Key"))).toBe(true);
  });

  it("detects potential token patterns", () => {
    const result = verifySanitization("auth_token=ABCDEFGHIJ1234567890ABCD");
    expect(result.containsPotentialSecrets).toBe(true);
    expect(result.warnings.some((w) => w.includes("Potential Token"))).toBe(true);
  });

  it("detects long base64 strings", () => {
    // 60 chars of base64
    const longBase64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz12345678==";
    const result = verifySanitization(`data: ${longBase64}`);
    expect(result.containsPotentialSecrets).toBe(true);
    expect(result.warnings.some((w) => w.includes("Long Base64"))).toBe(true);
  });

  it("can detect multiple issues in one text", () => {
    const text = "key = XXXXXXXXXXXXXXXXXXXXXXXXXXXX and token = YYYYYYYYYYYYYYYYYYYYYYYY";
    const result = verifySanitization(text);
    expect(result.containsPotentialSecrets).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});
