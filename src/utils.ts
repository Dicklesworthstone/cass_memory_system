import { AsyncLocalStorage } from "node:async_hooks";
import { exec } from "node:child_process";
import crypto from "node:crypto";
import { realpathSync, writeSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import chalk from "chalk";
import { InputLimitError, parseYamlInput, PLAYBOOK_INPUT_LIMITS } from "./input-limits.js";
import { iconPrefix } from "./output.js";
import { type ContextResult, ErrorCode, type PlaybookDelta } from "./types.js";

const execAsync = promisify(exec);

// Import package.json for version (works in Bun runtime and compiled binaries)
import packageJson from "../package.json";

/**
 * Get the CLI version from package.json.
 * Single source of truth for version information.
 */
export function getVersion(): string {
  return packageJson.version || "0.0.0";
}

export function getCliName(): string {
  const envOverride = process.env.CASS_MEMORY_CLI_NAME?.trim();
  if (envOverride) return envOverride;

  const argv1 = process.argv[1] || "";
  const argv1Base = path.basename(argv1);
  if (argv1Base === "cm.ts" || argv1Base === "cm.js") return "cm";
  if (argv1Base === "cass-memory.ts" || argv1Base === "cass-memory.js") return "cass-memory";

  const argv0 = process.argv[0] || "";
  const argv0Base = path.basename(argv0);
  const cleaned = argv0Base.replace(/\.exe$/i, "");

  // When running as `bun run src/cm.ts`, argv0 is "bun" and argv1 is the script path.
  // When running as a compiled binary, argv0 is the binary path ("cm" or "cass-memory").
  if (cleaned && cleaned !== "bun" && cleaned !== "node") return cleaned;

  return "cm";
}

export async function confirmDangerousAction(options: {
  action: string;
  details?: string[];
  confirmPhrase?: string;
  yes?: boolean;
  json?: boolean;
}): Promise<boolean> {
  if (options.yes) return true;
  if (options.json) return false;
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;

  const phrase = options.confirmPhrase ?? "DELETE";

  console.error(chalk.red("\nDANGEROUS OPERATION"));
  console.error(chalk.red(options.action));
  for (const line of options.details || []) {
    console.error(chalk.gray(`  ${line}`));
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });

  const answer = await new Promise<string>((resolve) => {
    rl.question(chalk.yellow(`Type ${phrase} to confirm: `), resolve);
  });
  rl.close();

  return answer.trim() === phrase;
}

// --- Input Validation Types and Errors ---

/**
 * Error thrown when input validation fails.
 * Contains structured information about the validation failure.
 */
export class InputValidationError extends Error {
  /** The type of input that failed validation */
  readonly inputType: InputType;
  /** The value that failed validation */
  readonly invalidValue: string;
  /** What format was expected */
  readonly expectedFormat: string;
  /** Example of valid input */
  readonly example: string;

  constructor(
    inputType: InputType,
    invalidValue: string,
    expectedFormat: string,
    example: string,
    reason?: string,
  ) {
    const message = [
      `Invalid ${inputType}: ${reason || "validation failed"}`,
      `  Got: ${truncateForError(invalidValue)}`,
      `  Expected: ${expectedFormat}`,
      `  Example: ${example}`,
    ].join("\n");

    super(message);
    this.name = "InputValidationError";
    this.inputType = inputType;
    this.invalidValue = invalidValue;
    this.expectedFormat = expectedFormat;
    this.example = example;
  }
}

/** Supported input types for validation */
export type InputType = "bulletId" | "sessionPath" | "task" | "category";

/**
 * Truncate value for error messages (prevent huge error messages).
 */
function truncateForError(value: string, maxLen = 50): string {
  if (!value) return '""';
  if (value.length <= maxLen) return `"${value}"`;
  return `"${value.slice(0, maxLen)}..." (${value.length} chars)`;
}

/**
 * Remove control characters (except newlines and tabs) from text.
 * Control characters are U+0000-U+001F and U+007F-U+009F.
 */
function removeControlChars(text: string): string {
  // Keep \n (0x0A), \r (0x0D), and \t (0x09)
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "");
}

/**
 * Normalize unicode text using NFC normalization.
 * This ensures consistent comparison of strings with accents, etc.
 */
function normalizeUnicode(text: string): string {
  return text.normalize("NFC");
}

// Bullet ID pattern: b-{base36timestamp}-{random6chars}
// Example: b-m4k8z2x-abc123
const BULLET_ID_PATTERN = /^b-[a-z0-9]+-[a-z0-9]+$/;

// Category pattern: alphanumeric with hyphens/underscores, lowercase
const CATEGORY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

// Maximum lengths
const MAX_TASK_LENGTH = 500;
const MAX_CATEGORY_LENGTH = 50;
const MAX_PATH_LENGTH = 1024;

/**
 * Validate and sanitize user input to prevent errors and security issues.
 *
 * Applies type-specific validation rules and sanitization:
 * - bulletId: Must match `b-{timestamp}-{random}` pattern
 * - sessionPath: Valid file path, resolved to absolute
 * - task: Non-empty, max 500 chars, no control characters
 * - category: Lowercase alphanumeric with hyphens/underscores, max 50 chars
 *
 * Sanitization applied to all types:
 * - Trim whitespace
 * - Normalize unicode (NFC)
 * - Remove control characters (except newlines/tabs where appropriate)
 *
 * @param type - The type of input being validated
 * @param value - The input value to validate and sanitize
 * @returns Sanitized value on success
 * @throws {InputValidationError} With helpful error message if validation fails
 *
 * @example
 * // Validate bullet ID
 * validateAndSanitizeInput('bulletId', 'b-m4k8z2x-abc123');
 * // Returns: 'b-m4k8z2x-abc123'
 *
 * // Validate session path
 * validateAndSanitizeInput('sessionPath', '~/sessions/session.jsonl');
 * // Returns: '/home/user/sessions/session.jsonl'
 *
 * // Validate task
 * validateAndSanitizeInput('task', '  Fix auth timeout  ');
 * // Returns: 'Fix auth timeout'
 *
 * // Validate category
 * validateAndSanitizeInput('category', 'Error-Handling');
 * // Returns: 'error-handling'
 */
export function validateAndSanitizeInput(type: InputType, value: string): string {
  // Basic null/undefined check
  if (value === null || value === undefined) {
    throw new InputValidationError(
      type,
      String(value),
      "non-null string",
      getExampleForType(type),
      "value is null or undefined",
    );
  }

  // Basic sanitization for all types
  let sanitized = String(value).trim();
  sanitized = normalizeUnicode(sanitized);

  // Type-specific validation
  switch (type) {
    case "bulletId":
      return validateBulletId(sanitized);
    case "sessionPath":
      return validateSessionPath(sanitized);
    case "task":
      return validateTask(sanitized);
    case "category":
      return validateCategory(sanitized);
    default:
      throw new InputValidationError(
        type,
        sanitized,
        "valid input type",
        "bulletId, sessionPath, task, or category",
        `unknown input type: ${type}`,
      );
  }
}

/**
 * Validate bullet ID format.
 */
function validateBulletId(value: string): string {
  // Remove control chars but keep the structure
  const cleaned = removeControlChars(value);

  if (!cleaned) {
    throw new InputValidationError(
      "bulletId",
      value,
      "non-empty bullet ID in format b-{timestamp}-{random}",
      "b-m4k8z2x-abc123",
      "bullet ID is empty",
    );
  }

  // Check pattern
  if (!BULLET_ID_PATTERN.test(cleaned)) {
    throw new InputValidationError(
      "bulletId",
      value,
      "format: b-{base36-timestamp}-{random-chars}",
      "b-m4k8z2x-abc123",
      "bullet ID does not match expected pattern",
    );
  }

  return cleaned;
}

/**
 * Validate and resolve session path.
 */
function validateSessionPath(value: string): string {
  // Remove control chars
  const cleaned = removeControlChars(value);

  if (!cleaned) {
    throw new InputValidationError(
      "sessionPath",
      value,
      "valid file path",
      "~/.claude/sessions/session.jsonl",
      "path is empty",
    );
  }

  // Check length
  if (cleaned.length > MAX_PATH_LENGTH) {
    throw new InputValidationError(
      "sessionPath",
      value,
      `path under ${MAX_PATH_LENGTH} characters`,
      "~/.claude/sessions/session.jsonl",
      `path exceeds ${MAX_PATH_LENGTH} characters`,
    );
  }

  // Expand ~ to home directory
  const expanded = expandPath(cleaned);

  // Resolve to absolute path
  const absolute = path.resolve(expanded);

  // Check for path traversal attempts (after resolution)
  // This prevents things like /../../../etc/passwd
  const normalizedAbsolute = path.normalize(absolute);
  if (normalizedAbsolute !== absolute) {
    throw new InputValidationError(
      "sessionPath",
      value,
      "normalized absolute path without traversal",
      "~/.claude/sessions/session.jsonl",
      "path contains suspicious traversal sequences",
    );
  }

  // Check for valid extension (common session file types)
  const ext = path.extname(absolute).toLowerCase();
  const validExtensions = [".jsonl", ".json", ".md", ".txt", ".log"];
  if (ext && !validExtensions.includes(ext)) {
    throw new InputValidationError(
      "sessionPath",
      value,
      `file with extension: ${validExtensions.join(", ")}`,
      "~/.claude/sessions/session.jsonl",
      `unexpected file extension: ${ext}`,
    );
  }

  return absolute;
}

/**
 * Validate task description.
 */
function validateTask(value: string): string {
  // Remove control chars but keep newlines and tabs
  const cleaned = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "");

  if (!cleaned) {
    throw new InputValidationError(
      "task",
      value,
      "non-empty task description",
      "Fix authentication timeout bug",
      "task is empty",
    );
  }

  // Check length
  if (cleaned.length > MAX_TASK_LENGTH) {
    throw new InputValidationError(
      "task",
      value,
      `task under ${MAX_TASK_LENGTH} characters`,
      "Fix authentication timeout bug",
      `task exceeds ${MAX_TASK_LENGTH} characters (got ${cleaned.length})`,
    );
  }

  // Warn about very short tasks (but don't reject)
  // This is informational - the sanitized value is still returned

  return cleaned;
}

/**
 * Validate category name.
 */
function validateCategory(value: string): string {
  // Remove control chars
  const cleaned = removeControlChars(value);

  if (!cleaned) {
    throw new InputValidationError(
      "category",
      value,
      "non-empty category name",
      "error-handling",
      "category is empty",
    );
  }

  // Convert to lowercase for consistency
  const lowercased = cleaned.toLowerCase();

  // Check length
  if (lowercased.length > MAX_CATEGORY_LENGTH) {
    throw new InputValidationError(
      "category",
      value,
      `category under ${MAX_CATEGORY_LENGTH} characters`,
      "error-handling",
      `category exceeds ${MAX_CATEGORY_LENGTH} characters`,
    );
  }

  // Check pattern (alphanumeric start, then alphanumeric/hyphen/underscore)
  if (!CATEGORY_PATTERN.test(lowercased)) {
    throw new InputValidationError(
      "category",
      value,
      "lowercase alphanumeric with hyphens or underscores, starting with alphanumeric",
      "error-handling",
      "category contains invalid characters",
    );
  }

  return lowercased;
}

/**
 * Get example value for each input type.
 */
function getExampleForType(type: InputType): string {
  switch (type) {
    case "bulletId":
      return "b-m4k8z2x-abc123";
    case "sessionPath":
      return "~/.claude/sessions/session.jsonl";
    case "task":
      return "Fix authentication timeout bug";
    case "category":
      return "error-handling";
    default:
      return "valid input";
  }
}

// --- Permission Error Handling ---

/**
 * Error thrown when a file permission issue is detected.
 * Contains actionable guidance for resolution.
 */
export class PermissionError extends Error {
  /** The path that had the permission issue */
  readonly path: string;
  /** The operation that failed (read, write, execute) */
  readonly operation: "read" | "write" | "execute" | "delete" | "unknown";
  /** Current permissions in octal (e.g., "644") */
  readonly currentPermissions?: string;
  /** Suggested fix command */
  readonly suggestedFix: string;
  /** Original error code (EACCES, EPERM, etc.) */
  readonly errorCode: string;

  constructor(
    path: string,
    operation: "read" | "write" | "execute" | "delete" | "unknown",
    currentPermissions: string | undefined,
    suggestedFix: string,
    errorCode: string,
    originalMessage: string,
  ) {
    const permStr = currentPermissions ? ` (current: ${currentPermissions})` : "";
    const message = [
      `Permission denied: Cannot ${operation} ${path}${permStr}`,
      ``,
      `Error: ${originalMessage}`,
      ``,
      `To fix:`,
      `  ${suggestedFix}`,
    ].join("\n");

    super(message);
    this.name = "PermissionError";
    this.path = path;
    this.operation = operation;
    this.currentPermissions = currentPermissions;
    this.suggestedFix = suggestedFix;
    this.errorCode = errorCode;
  }
}

/**
 * Check if an error is a permission-related error.
 */
export function isPermissionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

/**
 * Detect the operation type from the error message.
 */
function detectOperation(error: Error): "read" | "write" | "execute" | "delete" | "unknown" {
  const msg = error.message.toLowerCase();
  if (msg.includes("open") && msg.includes("r")) return "read";
  if (
    msg.includes("write") ||
    msg.includes("open") ||
    msg.includes("mkdir") ||
    msg.includes("rename")
  )
    return "write";
  if (msg.includes("unlink") || msg.includes("rmdir")) return "delete";
  if (msg.includes("exec") || msg.includes("spawn")) return "execute";
  return "unknown";
}

/**
 * Format file mode as human-readable string.
 * @param mode - File mode from fs.stat
 * @returns String like "644" (rw-r--r--) or "755" (rwxr-xr-x)
 */
function formatMode(mode: number): string {
  // Extract permission bits (last 9 bits)
  const permBits = mode & 0o777;
  return permBits.toString(8).padStart(3, "0");
}

/**
 * Get current file/directory permissions if accessible.
 */
async function getPermissions(filePath: string): Promise<{ mode: string; owner: string } | null> {
  try {
    const stat = await fs.stat(filePath);
    return {
      mode: formatMode(stat.mode),
      owner: `uid:${stat.uid}`,
    };
  } catch {
    // Try parent directory if file doesn't exist
    try {
      const parentDir = path.dirname(filePath);
      const stat = await fs.stat(parentDir);
      return {
        mode: formatMode(stat.mode) + " (parent dir)",
        owner: `uid:${stat.uid}`,
      };
    } catch {
      return null;
    }
  }
}

/**
 * Generate a suggested fix command based on the operation and path.
 */
function generateSuggestedFix(
  operation: "read" | "write" | "execute" | "delete" | "unknown",
  filePath: string,
  isDirectory: boolean,
): string {
  const escapedPath = filePath.replace(/'/g, "'\\''");

  switch (operation) {
    case "read":
      return isDirectory
        ? `chmod 755 '${escapedPath}' # Allow directory access`
        : `chmod 644 '${escapedPath}' # Allow file read`;
    case "write":
    case "delete":
      return isDirectory
        ? `chmod 755 '${escapedPath}' # Allow directory write`
        : `chmod 644 '${escapedPath}' # Allow file write`;
    case "execute":
      return `chmod +x '${escapedPath}' # Allow execution`;
    default:
      return `chmod 644 '${escapedPath}' # Try granting read/write`;
  }
}

/**
 * Handle file permission errors with helpful guidance.
 *
 * Detects EACCES and EPERM errors, retrieves current permissions,
 * and throws an enhanced PermissionError with actionable fix suggestions.
 *
 * @param error - The original error that occurred
 * @param filePath - The path that was being accessed
 * @throws {PermissionError} Always throws with helpful information
 *
 * @example
 * try {
 *   await fs.readFile('/root/secret.txt');
 * } catch (error) {
 *   if (isPermissionError(error)) {
 *     await handlePermissionError(error as Error, '/root/secret.txt');
 *   }
 *   throw error;
 * }
 */
export async function handlePermissionError(error: Error, filePath: string): Promise<never> {
  const code = (error as NodeJS.ErrnoException).code || "UNKNOWN";
  const operation = detectOperation(error);

  // Get current permissions
  const perms = await getPermissions(filePath);
  const permStr = perms ? `${perms.mode} (owner: ${perms.owner})` : undefined;

  // Check if it's a directory
  let isDirectory = false;
  try {
    const stat = await fs.stat(filePath);
    isDirectory = stat.isDirectory();
  } catch {
    // Assume file if we can't stat
    isDirectory = filePath.endsWith("/") || !path.extname(filePath);
  }

  const suggestedFix = generateSuggestedFix(operation, filePath, isDirectory);

  throw new PermissionError(filePath, operation, permStr, suggestedFix, code, error.message);
}

/**
 * Synchronous version of handlePermissionError for use in sync contexts.
 * Uses cached/estimated permissions rather than async stat.
 */
export function handlePermissionErrorSync(error: Error, filePath: string): never {
  const code = (error as NodeJS.ErrnoException).code || "UNKNOWN";
  const operation = detectOperation(error);

  // Check if it's likely a directory
  const isDirectory = filePath.endsWith("/") || !path.extname(filePath);
  const suggestedFix = generateSuggestedFix(operation, filePath, isDirectory);

  throw new PermissionError(
    filePath,
    operation,
    undefined, // Can't get permissions synchronously without blocking
    suggestedFix,
    code,
    error.message,
  );
}

// --- Error Categorization ---

/**
 * Categories for classifying errors.
 * Used to determine appropriate exit codes, messaging, and retry behavior.
 */
export type ErrorCategory =
  | "user_input" // Invalid input from user (bad arguments, invalid IDs)
  | "configuration" // Config file issues (invalid YAML, missing required fields)
  | "filesystem" // File/directory issues (ENOENT, EACCES, disk full)
  | "network" // API/network failures (timeouts, connection refused)
  | "cass" // cass binary errors (not installed, index issues)
  | "llm" // LLM provider errors (rate limits, API errors)
  | "internal"; // Bugs in cass-memory (unexpected states)

/**
 * Map of error codes to their categories.
 */
const ERROR_CODE_CATEGORIES: Record<string, ErrorCategory> = {
  // Filesystem errors
  ENOENT: "filesystem",
  EACCES: "filesystem",
  EPERM: "filesystem",
  EEXIST: "filesystem",
  ENOTDIR: "filesystem",
  EISDIR: "filesystem",
  EMFILE: "filesystem",
  ENOSPC: "filesystem",
  EROFS: "filesystem",

  // Network errors
  ECONNREFUSED: "network",
  ECONNRESET: "network",
  ETIMEDOUT: "network",
  ENOTFOUND: "network",
  EAI_AGAIN: "network",
  EHOSTUNREACH: "network",
  EADDRINUSE: "network",
};

/**
 * Patterns in error messages that indicate specific categories.
 * Order matters - more specific patterns should come first.
 */
const ERROR_MESSAGE_PATTERNS: Array<{ pattern: RegExp; category: ErrorCategory }> = [
  // LLM errors
  { pattern: /rate[_\s]?limit/i, category: "llm" },
  { pattern: /api[_\s]?key/i, category: "llm" },
  { pattern: /token[_\s]?limit/i, category: "llm" },
  { pattern: /context[_\s]?(length|window)/i, category: "llm" },
  { pattern: /anthropic|openai|google.*ai/i, category: "llm" },
  { pattern: /model.*not.*found/i, category: "llm" },
  { pattern: /invalid.*model/i, category: "llm" },
  { pattern: /quota.*exceeded/i, category: "llm" },

  // Cass errors
  { pattern: /cass.*not.*found/i, category: "cass" },
  { pattern: /cass.*command/i, category: "cass" },
  { pattern: /cass.*index/i, category: "cass" },
  { pattern: /cass.*export/i, category: "cass" },
  { pattern: /session.*search/i, category: "cass" },

  // User input errors
  { pattern: /invalid.*bullet/i, category: "user_input" },
  { pattern: /invalid.*id/i, category: "user_input" },
  { pattern: /invalid.*path/i, category: "user_input" },
  { pattern: /invalid.*category/i, category: "user_input" },
  { pattern: /invalid.*input/i, category: "user_input" },
  { pattern: /validation.*failed/i, category: "user_input" },
  { pattern: /required.*parameter/i, category: "user_input" },
  { pattern: /missing.*argument/i, category: "user_input" },

  // Configuration errors
  { pattern: /config.*invalid/i, category: "configuration" },
  { pattern: /invalid.*config/i, category: "configuration" },
  { pattern: /yaml.*parse/i, category: "configuration" },
  { pattern: /json.*parse/i, category: "configuration" },
  { pattern: /schema.*validation/i, category: "configuration" },
  { pattern: /missing.*required.*field/i, category: "configuration" },

  // Network errors
  { pattern: /timeout/i, category: "network" },
  { pattern: /connection.*refused/i, category: "network" },
  { pattern: /fetch.*failed/i, category: "network" },
  { pattern: /network.*error/i, category: "network" },
  { pattern: /dns.*lookup/i, category: "network" },

  // Filesystem errors
  { pattern: /permission.*denied/i, category: "filesystem" },
  { pattern: /no.*such.*file/i, category: "filesystem" },
  { pattern: /file.*not.*found/i, category: "filesystem" },
  { pattern: /directory.*not.*found/i, category: "filesystem" },
  { pattern: /disk.*full/i, category: "filesystem" },
  { pattern: /read.*only.*file/i, category: "filesystem" },
];

/**
 * Map error categories to recommended exit codes.
 */
export const ERROR_CATEGORY_EXIT_CODES: Record<ErrorCategory, number> = {
  user_input: 2, // Like UNIX convention for usage errors
  configuration: 3,
  filesystem: 4,
  network: 5,
  cass: 6,
  llm: 7,
  internal: 1, // Generic error
};

/**
 * Categorize an error for appropriate handling and user messaging.
 *
 * Uses a multi-tier approach:
 * 1. Check if error is a known custom error type (InputValidationError, PermissionError)
 * 2. Check error code (ENOENT, EACCES, etc.)
 * 3. Check error name (e.g., ZodError for schema validation)
 * 4. Match error message against patterns
 * 5. Default to "internal" for unknown errors
 *
 * @param error - The error to categorize
 * @returns The error category
 *
 * @example
 * const category = categorizeError(error);
 * process.exit(ERROR_CATEGORY_EXIT_CODES[category]);
 *
 * @example
 * switch (categorizeError(error)) {
 *   case 'network':
 *     console.log('Check your internet connection');
 *     break;
 *   case 'llm':
 *     console.log('API error - check your API key');
 *     break;
 * }
 */
export function categorizeError(error: unknown): ErrorCategory {
  // Handle non-Error objects
  if (!(error instanceof Error)) {
    return "internal";
  }

  // Check for our custom error types
  if (error instanceof InputValidationError) {
    return "user_input";
  }
  if (error instanceof PermissionError) {
    return "filesystem";
  }

  // Check error code (Node.js system errors)
  const errorCode = (error as NodeJS.ErrnoException).code;
  if (errorCode && ERROR_CODE_CATEGORIES[errorCode]) {
    return ERROR_CODE_CATEGORIES[errorCode];
  }

  // Check error name for known types
  if (error.name === "ZodError") {
    return "configuration"; // Schema validation failed
  }
  if (error.name === "SyntaxError") {
    // Could be JSON/YAML parse error
    const msg = error.message.toLowerCase();
    if (msg.includes("json") || msg.includes("yaml") || msg.includes("unexpected token")) {
      return "configuration";
    }
  }
  if (error.name === "TypeError" || error.name === "ReferenceError") {
    return "internal"; // Likely a bug
  }
  if (error.name === "AbortError") {
    return "user_input"; // User cancelled
  }

  // Match error message against patterns
  const message = error.message || "";
  for (const { pattern, category } of ERROR_MESSAGE_PATTERNS) {
    if (pattern.test(message)) {
      return category;
    }
  }

  // Check for stack trace hints (cass-memory internal bugs)
  const stack = error.stack || "";
  if (stack.includes("cass-memory/src/") || stack.includes("cass_memory_system/src/")) {
    // Error originated from our code but wasn't caught specifically
    // Could be an edge case we haven't handled
    return "internal";
  }

  // Default to internal for unknown errors
  return "internal";
}

/**
 * Get a user-friendly description for an error category.
 */
export function getErrorCategoryDescription(category: ErrorCategory): string {
  switch (category) {
    case "user_input":
      return "Invalid input provided";
    case "configuration":
      return "Configuration error";
    case "filesystem":
      return "File system error";
    case "network":
      return "Network error";
    case "cass":
      return "Cass integration error";
    case "llm":
      return "LLM provider error";
    case "internal":
      return "Internal error";
  }
}

/**
 * Get recommended user action for an error category.
 */
export function getErrorCategoryAction(category: ErrorCategory): string {
  switch (category) {
    case "user_input":
      return "Check the command arguments and try again";
    case "configuration":
      return "Check your config files (~/.cass-memory/config.json or .cass/config.yaml)";
    case "filesystem":
      return "Check file permissions and available disk space";
    case "network":
      return "Check your internet connection and try again";
    case "cass":
      return "Install cass or set CASS_PATH: cargo install coding-agent-search";
    case "llm":
      return "Check your API key and rate limits";
    case "internal":
      return "This may be a bug. Please report at https://github.com/Dicklesworthstone/cass_memory_system/issues";
  }
}

/**
 * Determine if an error category should trigger retry behavior.
 */
export function shouldRetry(category: ErrorCategory): boolean {
  return category === "network" || category === "llm";
}

// --- Path Utilities ---

const REMOTE_SESSION_PREFIX = "cass-remote://";

/** A transcript reference keeps the configured SSH target separate from its remote pathname. */
export function formatRemoteSessionReference(host: string, sessionPath: string): string {
  const target = host.trim();
  if (!target || target.startsWith("-") || /[^a-zA-Z0-9@._:%\-:[\]]/.test(target)) {
    throw new Error("Invalid remote session host: expected a configured SSH target");
  }
  if (!sessionPath || sessionPath.includes("\0")) {
    throw new Error("Invalid remote session path: expected a non-empty pathname without NUL bytes");
  }
  return `${REMOTE_SESSION_PREFIX}${encodeURIComponent(target)}/${encodeURIComponent(sessionPath)}`;
}

/**
 * Decode only cm's remote-session scheme. Never resolve its path against the
 * local cwd or HOME; a malformed reference must not become a local filename.
 */
export function parseRemoteSessionReference(value: string): { host: string; sessionPath: string } | undefined {
  if (!/^cass-remote:/i.test(value)) return undefined;
  const match = /^cass-remote:\/\/([^/]+)\/([^/?#]+)$/i.exec(value);
  if (!match) throw new Error("Invalid remote session reference");
  let host: string;
  let sessionPath: string;
  try {
    host = decodeURIComponent(match[1]);
    sessionPath = decodeURIComponent(match[2]);
  } catch {
    throw new Error("Invalid remote session reference encoding");
  }
  formatRemoteSessionReference(host, sessionPath);
  return { host: host.trim(), sessionPath };
}

export function expandPath(p: string): string {
  if (!p) return "";
  if (p === "~") return process.env.HOME || os.homedir();

  if (p.startsWith("~/")) {
    const home = process.env.HOME || os.homedir();
    return path.join(home, p.slice(2));
  }

  if (p.startsWith("~")) {
    const home = process.env.HOME || os.homedir();
    return path.join(home, p.slice(1));
  }

  return p;
}

/**
 * Normalize a path for the current platform.
 * - Expands ~ to home directory
 * - Handles Windows drive letters and UNC paths even on Unix
 * - Resolves . and .. components where applicable
 * - Removes redundant separators
 * - Returns path using current platform separators
 */
export function normalizePlatformPath(p: string): string {
  if (!p) return "";

  let input = expandPath(p);

  const isUNC = input.startsWith("\\\\") || input.startsWith("//");
  const hasDriveLetter = /^[a-zA-Z]:/.test(input);

  // Normalize separators to forward slashes for internal processing
  input = input.replace(/\\/g, "/");

  if (isUNC) {
    // Preserve the UNC prefix (//server/share[/...])
    const stripped = input.replace(/^\/\//, "");
    const normalizedRest = stripped.split("/").filter(Boolean).join("/");
    const rebuilt = `//${normalizedRest}`;
    return process.platform === "win32" ? rebuilt.replace(/\//g, "\\") : rebuilt;
  }

  if (hasDriveLetter) {
    // Use win32 helpers to normalize drive-letter paths even on Unix
    const winNormalized = path.win32.normalize(input);
    const finalWin = path.win32.isAbsolute(winNormalized)
      ? winNormalized
      : path.win32.resolve(winNormalized);
    return process.platform === "win32" ? finalWin : finalWin.replace(/\\/g, "/");
  }

  // POSIX-style path: resolve against cwd and normalize
  const resolved = path.resolve(input);
  return path.normalize(resolved);
}

/**
 * Convert all path separators to forward slashes.
 * Useful for consistent storage/comparison across platforms.
 */
export function toForwardSlashes(p: string): string {
  if (!p) return "";
  return p.replace(/\\/g, "/");
}

/**
 * Convert path separators to the native platform separator.
 * On Windows: forward slashes → backslashes
 * On Unix: backslashes → forward slashes
 */
export function toNativeSeparators(p: string): string {
  if (!p) return "";
  if (path.sep === "\\") {
    // Windows: convert forward slashes to backslashes
    return p.replace(/\//g, "\\");
  } else {
    // Unix: convert backslashes to forward slashes
    return p.replace(/\\/g, "/");
  }
}

/**
 * Cross-platform check for absolute paths.
 * Recognizes:
 * - Unix absolute paths: /path/to/file
 * - Windows drive letters: C:\path, D:/path
 * - UNC paths: \\server\share, //server/share
 */
export function isAbsolutePath(p: string): boolean {
  if (!p) return false;

  // Unix absolute path
  if (p.startsWith("/")) return true;

  // Windows drive letter (C:, D:, etc.)
  if (/^[a-zA-Z]:/.test(p)) return true;

  // UNC path (\\server\share or //server/share)
  if (p.startsWith("\\\\") || p.startsWith("//")) return true;

  return false;
}

/**
 * Join path segments with tilde expansion on the first segment.
 * Uses platform-native separators.
 */
export function joinPath(...segments: string[]): string {
  if (segments.length === 0) return "";

  // Expand tilde on first segment only
  const first = expandPath(segments[0]);
  const rest = segments.slice(1);

  // Join and normalize
  return path.normalize(path.join(first, ...rest));
}

export async function ensureDir(dir: string): Promise<void> {
  const expanded = expandPath(dir);
  try {
    await fs.access(expanded);
  } catch {
    await fs.mkdir(expanded, { recursive: true });
  }
}

/**
 * Async existence check that respects ~ expansion.
 * Only a confirmed missing entry is absent. Permission and I/O failures must
 * not let callers initialize over learned state or route to another owner.
 */
export async function fileExists(filePath: string): Promise<boolean> {
  const expanded = expandPath(filePath);
  try {
    await fs.access(expanded);
    return true;
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    // access follows symlinks. A dangling link or a newly arrived entry is
    // not a missing file that a writer may safely replace with empty state.
    try {
      await fs.lstat(expanded);
    } catch (missing: any) {
      if (missing?.code === "ENOENT") return false;
      throw missing;
    }
    throw error;
  }
}

// --- Repository .cass/ Structure ---

/**
 * Resolve the .cass/ directory path for the current git repository.
 * Returns null if not in a git repository.
 *
 * @returns Absolute path to .cass/ directory, or null if not in a git repo
 *
 * @example
 * const cassDir = await resolveRepoDir();
 * if (cassDir) {
 *   console.log(`Repo .cass/ at: ${cassDir}`);
 * }
 */
/**
 * Returns the git repository root directory, or null if not in a git repo.
 */
export async function resolveGitRoot(cwd?: string): Promise<string | null> {
  try {
    const { stdout } = await execAsync(
      "git rev-parse --show-toplevel",
      cwd ? { cwd: expandPath(cwd) } : {},
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function resolveRepoDir(cwd?: string): Promise<string | null> {
  const gitRoot = await resolveGitRoot(cwd);
  return gitRoot ? path.join(gitRoot, ".cass") : null;
}

export function resolveGlobalDir(): string {
  // Priority:
  // 1. CASS_MEMORY_HOME env var (explicit override)
  // 2. XDG_DATA_HOME explicitly set → $XDG_DATA_HOME/cass-memory
  // 3. ~/.cass-memory (default, backward compatible)
  if (process.env.CASS_MEMORY_HOME) {
    return expandPath(process.env.CASS_MEMORY_HOME);
  }

  if (process.env.XDG_DATA_HOME) {
    return path.join(expandPath(process.env.XDG_DATA_HOME), "cass-memory");
  }

  return expandPath("~/.cass-memory");
}

// --- Config file discovery (global + repo) ---

/**
 * Config file names honored in a config directory (global `~/.cass-memory/`
 * and repo-level `.cass/`), in precedence order: JSON wins when more than
 * one exists, so behavior is deterministic (#75).
 */
export const CONFIG_FILENAMES = ["config.json", "config.yaml", "config.yml"] as const;

export type ConfigFileFormat = "json" | "yaml";

export interface ResolvedConfigFile {
  /** Absolute path of the active config file (may not exist yet). */
  path: string;
  /** Serialization format implied by the file extension. */
  format: ConfigFileFormat;
  /** Whether the active file currently exists on disk. */
  exists: boolean;
  /**
   * Other config files present in the same directory that are ignored
   * because a higher-precedence file exists (e.g. `config.yaml` when
   * `config.json` is also present). Used for diagnostics.
   */
  shadowed: string[];
}

export function configFileFormat(filePath: string): ConfigFileFormat {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".yaml" || ext === ".yml" ? "yaml" : "json";
}

/**
 * Resolve which config file is active in `dir`.
 *
 * Both the global directory and repo `.cass/` directories accept
 * `config.json`, `config.yaml`, or `config.yml`. When none exists the
 * result points at `config.json` (the file writers create) with
 * `exists: false`.
 */
export async function resolveConfigFileInDir(dir: string): Promise<ResolvedConfigFile> {
  const candidates = CONFIG_FILENAMES.map((name) => path.join(dir, name));
  const present = await Promise.all(candidates.map((p) => fileExists(p)));
  const activeIndex = present.findIndex(Boolean);
  if (activeIndex === -1) {
    return { path: candidates[0], format: "json", exists: false, shadowed: [] };
  }
  const active = candidates[activeIndex];
  const shadowed = candidates.filter((p, i) => i !== activeIndex && present[i]);
  return { path: active, format: configFileFormat(active), exists: true, shadowed };
}

/** Resolve the active global config file (`~/.cass-memory/config.{json,yaml,yml}`). */
export async function resolveGlobalConfigFile(): Promise<ResolvedConfigFile> {
  return resolveConfigFileInDir(resolveGlobalDir());
}

/** Initialize under the same lock used by writers, rechecking after admission. */
async function createStorageFileIfMissing(
  filePath: string,
  content: string,
  options: { playbook?: boolean } = {},
): Promise<boolean> {
  return withLock(filePath, async () => {
    if (await fileExists(filePath)) return false;
    if (options.playbook) {
      const { assertPlaybookWriteAllowed } = await import("./reflection-commit.js");
      await assertPlaybookWriteAllowed(filePath, parseYamlInput(content, PLAYBOOK_INPUT_LIMITS, filePath));
    }
    await atomicWrite(filePath, content);
    return true;
  });
}

export async function ensureGlobalStructure(
  defaultConfigStr?: string,
  defaultPlaybookStr?: string,
): Promise<{ created: string[]; existed: string[] }> {
  const globalDir = resolveGlobalDir();
  const created: string[] = [];
  const existed: string[] = [];

  await ensureDir(globalDir);

  // Subdirectories
  const subdirs = ["diary", "reflections", "embeddings", "cost"];
  for (const d of subdirs) {
    await ensureDir(path.join(globalDir, d));
  }

  // config.json (or an existing config.yaml/.yml, which must not be shadowed
  // by a freshly written default config.json — JSON takes precedence)
  const configFile = await resolveConfigFileInDir(globalDir);
  if (configFile.exists) {
    existed.push(path.basename(configFile.path));
  } else if (defaultConfigStr) {
    await atomicWrite(configFile.path, defaultConfigStr);
    created.push("config.json");
  }

  // playbook.yaml
  const playbookPath = path.join(globalDir, "playbook.yaml");
  if (await fileExists(playbookPath)) {
    existed.push("playbook.yaml");
  } else {
    const content =
      defaultPlaybookStr ||
      `# Global Playbook
schema_version: 2
name: global-playbook
description: Personal global playbook rules
metadata:
  createdAt: ${new Date().toISOString()}
  totalReflections: 0
  totalSessionsProcessed: 0
deprecatedPatterns: []
bullets: []
`;
    const initialized = await createStorageFileIfMissing(playbookPath, content, { playbook: true });
    (initialized ? created : existed).push("playbook.yaml");
  }

  // blocked.log - global blocklist
  const blockedPath = path.join(globalDir, "blocked.log");
  if (await fileExists(blockedPath)) {
    existed.push("blocked.log");
  } else {
    const initialized = await createStorageFileIfMissing(blockedPath, "");
    (initialized ? created : existed).push("blocked.log");
  }

  // usage.jsonl
  const usagePath = path.join(globalDir, "usage.jsonl");
  if (await fileExists(usagePath)) {
    existed.push("usage.jsonl");
  } else {
    const initialized = await createStorageFileIfMissing(usagePath, "");
    (initialized ? created : existed).push("usage.jsonl");
  }

  return { created, existed };
}

/**
 * Ensure the .cass/ repo-level directory structure exists.
 * Creates the directory and initializes required files if missing.
 *
 * Creates:
 * - .cass/playbook.yaml (empty playbook for project-specific rules)
 * - .cass/blocked.log (empty blocklist file)
 *
 * Does NOT create config.yaml by default (only created when project
 * needs to override global settings).
 *
 * @param cassDir - Absolute path to .cass/ directory (from resolveRepoDir)
 * @returns Object describing what was created
 *
 * @example
 * const cassDir = await resolveRepoDir();
 * if (cassDir) {
 *   const result = await ensureRepoStructure(cassDir);
 *   console.log(`Created: ${result.created.join(', ')}`);
 * }
 */
export async function ensureRepoStructure(cassDir: string): Promise<{
  created: string[];
  existed: string[];
}> {
  const created: string[] = [];
  const existed: string[] = [];

  // Ensure .cass/ directory exists
  await ensureDir(cassDir);

  // 1. playbook.yaml - Project-specific rules
  const playbookPath = path.join(cassDir, "playbook.yaml");
  if (await fileExists(playbookPath)) {
    existed.push("playbook.yaml");
  } else {
    const emptyPlaybook = `# Project-specific playbook rules
# These are merged with your global ~/.cass-memory/playbook.yaml
# Project rules take precedence over global rules
schema_version: 2
name: repo-playbook
description: Project-specific rules for this repository
metadata:
  createdAt: ${new Date().toISOString()}
  totalReflections: 0
  totalSessionsProcessed: 0
deprecatedPatterns: []
bullets: []
`;
    const initialized = await createStorageFileIfMissing(playbookPath, emptyPlaybook, { playbook: true });
    (initialized ? created : existed).push("playbook.yaml");
  }

  // 2. blocked.log - Project-specific blocked patterns (JSONL format)
  const blockedPath = path.join(cassDir, "blocked.log");
  if (await fileExists(blockedPath)) {
    existed.push("blocked.log");
  } else {
    // Create empty file (JSONL format - one JSON object per line)
    const initialized = await createStorageFileIfMissing(blockedPath, "");
    (initialized ? created : existed).push("blocked.log");
  }

  // Note: config.yaml is NOT created by default
  // It's only needed when project overrides global settings
  // .gitignore already excludes .cass/config.yaml for security

  return { created, existed };
}

export async function checkDiskSpace(dirPath: string): Promise<{ ok: boolean; free: string }> {
  try {
    const expanded = expandPath(dirPath);
    await ensureDir(expanded);

    // Use execFile with arguments to prevent command injection
    const { execFile: execFileCb } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFileCb);

    const { stdout } = await execFileAsync("df", ["-hP", expanded]);

    // Parse df output - last line, 4th column (Available space)
    const lines = stdout.trim().split("\n");
    if (lines.length < 2) {
      return { ok: true, free: "unknown" };
    }

    // Get last line (the filesystem info), split by whitespace
    const lastLine = lines[lines.length - 1];
    const columns = lastLine.split(/\s+/);

    // df -h format: Filesystem Size Used Avail Use% Mounted
    // Available is typically column 4 (index 3)
    const free = columns[3] || "unknown";
    return { ok: true, free };
  } catch (err: any) {
    warn(`[utils] checkDiskSpace failed: ${err.message}`);
    return { ok: true, free: "unknown" };
  }
}

// --- File Locking ---

export async function withLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const { withLock: lock } = await import("./lock.js");
  return lock(filePath, operation);
}

/** Resolve directory aliases without following the replaceable final component. */
export function canonicalStoragePath(filePath: string): string {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("Storage path must be a non-empty string");
  }
  const resolved = path.resolve(expandPath(filePath));
  const suffix = [path.basename(resolved)];
  let directory = path.dirname(resolved);
  for (;;) {
    try {
      return path.join(realpathSync(directory), ...suffix);
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
      const parent = path.dirname(directory);
      if (parent === directory) throw error;
      suffix.unshift(path.basename(directory));
      directory = parent;
    }
  }
}

/** Flush a replacement/creation's directory entry after its file is synced. */
export async function syncDirectory(directory: string): Promise<void> {
  // Node cannot open directories for FlushFileBuffers on Windows. The file
  // flush still happens before replacement there; do not suppress POSIX I/O
  // failures, which would otherwise acknowledge an undurable commit.
  if (process.platform === "win32") return;
  const handle = await fs.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Create and flush the directory chain before publishing durable state. */
export async function ensureDurableDirectory(directory: string): Promise<void> {
  const expanded = path.resolve(expandPath(directory));
  await fs.mkdir(expanded, { recursive: true });
  // A previous mkdir may have succeeded before its flush failed. Existing
  // directories therefore also need their ancestors flushed on a retry.
  for (let current = expanded;;) {
    await syncDirectory(current);
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export async function atomicWrite(filePath: string, content: string, mode?: number): Promise<void> {
  const expanded = typeof expandPath === "function" ? expandPath(filePath) : path.resolve(filePath);
  await ensureDurableDirectory(path.dirname(expanded));

  const tempPath = `${expanded}.tmp.${crypto.randomBytes(8).toString("hex")}`;
  const backupPath = `${expanded}.bak.${crypto.randomBytes(8).toString("hex")}`;

  try {
    const temporary = await fs.open(tempPath, "wx", 0o600);
    try {
      await temporary.writeFile(content, "utf-8");
      if (mode !== undefined) await temporary.chmod(mode);
      await temporary.sync();
    } finally {
      await temporary.close();
    }

    // POSIX rename replaces atomically, but Windows may fail when the destination exists.
    try {
      await fs.rename(tempPath, expanded);
      await syncDirectory(path.dirname(expanded));
      return;
    } catch (err: any) {
      const code = err?.code;
      const maybeWindowsReplaceIssue =
        process.platform === "win32" &&
        (code === "EEXIST" || code === "EPERM" || code === "EACCES");
      if (!maybeWindowsReplaceIssue) {
        throw err;
      }

      // Windows-safe replacement strategy:
      // 1) Rename existing destination to a unique backup path (best effort).
      // 2) Rename temp -> destination.
      // 3) Delete backup (best effort).
      let backedUp = false;
      try {
        await fs.rename(expanded, backupPath);
        backedUp = true;
      } catch (backupErr: any) {
        // If destination doesn't exist, we can still proceed.
        if (backupErr?.code !== "ENOENT") {
          throw backupErr;
        }
      }

      try {
        await fs.rename(tempPath, expanded);
        await syncDirectory(path.dirname(expanded));
      } catch (replaceErr: any) {
        // Best-effort rollback if we moved the original aside and destination wasn't created.
        if (backedUp) {
          try {
            // Only restore when the destination is missing; otherwise avoid clobbering.
            await fs.access(expanded);
          } catch {
            try {
              await fs.rename(backupPath, expanded);
            } catch {
              // If restore fails, leave backup for manual recovery.
            }
          }
        }
        throw replaceErr;
      }

      if (backedUp) {
        try {
          await fs.unlink(backupPath);
        } catch {
          // Best effort (leaving a backup is safer than failing the write).
        }
      }
      return;
    }
  } catch (err: any) {
    try {
      await fs.unlink(tempPath);
    } catch {}
    throw new Error(`Failed to atomic write to ${expanded}: ${err?.message || String(err)}`);
  }
}

// --- Content & Hashing ---

/** Fold prose case and whitespace for rule matching, preserving literal inline code. */
export function ruleTextKey(content: string): string {
  return content.replace(/`[^`]*(?:`|$)|[^`]+/g, part =>
    part.startsWith("`") ? part : part.toLowerCase().replace(/\s+/g, " "),
  ).trim();
}

export function hashContent(content: string): string {
  if (!content) return crypto.createHash("sha256").update("").digest("hex").substring(0, 16);

  const normalized = content.toLowerCase().replace(/\s+/g, " ").trim();

  return crypto.createHash("sha256").update(normalized).digest("hex").substring(0, 16);
}

// Alias for backward compatibility - some modules import as contentHash
export function contentHash(content: string): string {
  return hashContent(content);
}

// Separate writing systems that need dictionary word boundaries from adjacent
// code. This keeps "C++" intact even when it appears inside Japanese prose.
const DICTIONARY_SCRIPT_RUN = /([\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]+)/u;
const TECHNICAL_WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[._+\-]+[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*[+#]*/gu;
let wordSegmenter: Intl.Segmenter | undefined;

export function tokenize(text: string): string[] {
  if (!text) return [];
  const parts = text.toLowerCase().normalize("NFC").split(DICTIONARY_SCRIPT_RUN);
  const tokens: string[] = [];
  for (const [i, part] of parts.entries()) {
    if (i % 2 === 1) {
      wordSegmenter ??= new Intl.Segmenter("und", { granularity: "word" });
      for (const word of wordSegmenter.segment(part)) {
        // A single ideograph can be a complete word.
        if (word.isWordLike) tokens.push(word.segment);
      }
    } else {
      for (const word of part.match(TECHNICAL_WORD) ?? []) {
        if (word.length >= 2) tokens.push(word);
      }
    }
  }
  return tokens;
}

export function jaccardSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenize(a));
  const tokensB = new Set(tokenize(b));

  if (tokensA.size === 0 && tokensB.size === 0) {
    return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0;
  }
  if (tokensA.size === 0 || tokensB.size === 0) return 0.0;

  const intersection = new Set([...tokensA].filter((x) => tokensB.has(x)));
  const union = new Set([...tokensA, ...tokensB]);

  return intersection.size / union.size;
}

export function jaccardSimilaritySets(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1.0;
  if (a.size === 0 || b.size === 0) return 0.0;

  let intersectionSize = 0;
  // Iterate over smaller set for efficiency
  if (a.size < b.size) {
    for (const token of a) {
      if (b.has(token)) intersectionSize++;
    }
  } else {
    for (const token of b) {
      if (a.has(token)) intersectionSize++;
    }
  }

  const unionSize = a.size + b.size - intersectionSize;
  return intersectionSize / unionSize;
}

// --- ID Generation ---

export function generateBulletId(): string {
  const timestamp36 = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `b-${timestamp36}-${random}`;
}

export function generateDiaryId(sessionPath: string, content?: string): string {
  // Diary filenames identify exact source observations, not similar prose.
  // Preserve case and literal whitespace, and separate the path from content
  // structurally so neither can consume the other's delimiter.
  const input = content === undefined
    ? [sessionPath, Date.now(), process.hrtime.bigint().toString(), Math.random()]
    : [sessionPath, content];
  const hash = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16);
  return `diary-${hash}`;
}

// --- Date/Time ---

export function now(): string {
  return new Date().toISOString();
}

export function daysAgo(days: number): Date {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

/**
 * Return the whole number of days elapsed since the given ISO date or timestamp.
 * Negative if the date lies in the future.
 */
export function daysSince(dateLike: string | number | Date): number {
  const target = new Date(dateLike);
  const diffMs = Date.now() - target.getTime();
  return Math.floor(diffMs / (1000 * 60 * 60 * 24));
}

export function formatRelativeTime(isoDate: string): string {
  const date = new Date(isoDate);
  const diff = Date.now() - date.getTime();
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));

  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 30) {
    const weeks = Math.round(days / 7);
    return weeks === 1 ? "1 week ago" : `${weeks} weeks ago`;
  }
  if (days < 365) {
    const months = Math.round(days / 30);
    return months === 1 ? "1 month ago" : `${months} months ago`;
  }
  const years = Math.round(days / 365);
  return years === 1 ? "1 year ago" : `${years} years ago`;
}

// --- Text & NLP ---

export const STOP_WORDS: ReadonlySet<string> = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "could",
  "should",
  "can",
  "to",
  "of",
  "in",
  "for",
  "on",
  "with",
  "at",
  "by",
  "from",
  "as",
  "into",
  "through",
  "during",
  "before",
  "after",
  "and",
  "or",
  "but",
  "if",
  "when",
  "where",
  "why",
  "how",
  "this",
  "that",
  "these",
  "those",
  "what",
  "which",
  "who",
  "there",
  "here",
  "i",
  "you",
  "he",
  "she",
  "it",
  "we",
  "they",
  "me",
  "him",
  "her",
  "us",
  "them",
  // Remaining NLTK English stop words (standard list): pronouns, determiners,
  // prepositions and adverbs carry no topic and otherwise match unrelated
  // rules ("their", "out", "under", "too").
  "my", "myself", "our", "ours", "ourselves", "your", "yours", "yourself", "yourselves", "his", "himself", "hers", "herself", "its", "itself", "their", "theirs", "themselves", "whom", "am", "being", "having", "doing", "because", "until", "while", "about", "against", "between", "above", "below", "up", "down", "out", "off", "over", "under", "again", "further", "then", "once", "all", "any", "both", "each", "few", "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own", "same", "so", "than", "too", "very", "just", "don", "now",
  // Programming syntax keywords (purely syntactic, no semantic meaning)
  "const",
  "var",
  "let",
  "import",
  "export",
  "return",
  "null",
  "undefined",
  "true",
  "false",
  "async",
  "await",
  "new",
]);

export function extractKeywords(text: string, limit = 10): string[] {
  const tokens = tokenize(text);
  const keywords = tokens.filter((t) => !STOP_WORDS.has(t));

  const counts = new Map<string, number>();
  keywords.forEach((k) => counts.set(k, (counts.get(k) ?? 0) + 1));

  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k]) => k);
}

export function truncate(text: string, maxLen: number): string {
  if (!text) return "";
  if (text.length <= maxLen) return text;
  if (maxLen < 3) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 3) + "...";
}

/**
 * Truncate text to `maxLen` characters, appending an indicator *outside* the limit
 * so callers can show the full slice plus an explicit truncation marker.
 *
 * Example:
 * - truncate("abcdef", 4)            -> "a..."
 * - truncateWithIndicator("abcdef", 4) -> "abcd..."
 */
export function truncateWithIndicator(
  text: string,
  maxLen: number,
  indicator: string = "...",
): string {
  if (!text) return "";
  if (maxLen <= 0) return text.length > 0 ? indicator : "";
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + indicator;
}

/**
 * Truncation strategy for LLM context.
 * - "head": Keep the beginning (default)
 * - "tail": Keep the end
 * - "middle": Keep start and end, remove middle (best for preserving context)
 */
export type TruncateStrategy = "head" | "tail" | "middle";

export interface TruncateForContextOptions {
  /** Maximum characters (default: 4000, roughly 1000 tokens) */
  maxChars?: number;
  /** Maximum estimated tokens (overrides maxChars if set, uses ~4 chars/token) */
  maxTokens?: number;
  /** Truncation strategy (default: "middle") */
  strategy?: TruncateStrategy;
  /** Preserve code blocks when possible (default: true) */
  preserveCodeBlocks?: boolean;
  /** Marker to insert at truncation point (default: "\n\n[...truncated...]\n\n") */
  truncationMarker?: string;
}

/**
 * Truncate large content for LLM context windows.
 *
 * More sophisticated than simple truncation:
 * - Estimates token count (~4 chars per token)
 * - Supports different strategies (head, tail, middle)
 * - Tries to break at paragraph/sentence boundaries
 * - Can preserve start and end context (middle strategy)
 *
 * @param text - Content to truncate
 * @param options - Truncation options
 * @returns Truncated text within token/char limits
 *
 * @example
 * // Keep ~500 tokens, preserving start and end
 * truncateForContext(longDoc, { maxTokens: 500, strategy: "middle" });
 *
 * // Keep first 2000 chars
 * truncateForContext(longDoc, { maxChars: 2000, strategy: "head" });
 */
export function truncateForContext(text: string, options: TruncateForContextOptions = {}): string {
  if (!text) return "";

  const {
    maxChars: inputMaxChars,
    maxTokens,
    strategy = "middle",
    preserveCodeBlocks = true,
    truncationMarker = "\n\n[...truncated...]\n\n",
  } = options;

  // Calculate max chars from tokens if provided (approx 4 chars per token)
  const maxChars = maxTokens ? maxTokens * 4 : (inputMaxChars ?? 4000);

  // Already within limits
  if (text.length <= maxChars) return text;

  // Account for truncation marker in budget
  const markerLen = truncationMarker.length;
  const availableChars = maxChars - markerLen;

  if (availableChars <= 0) {
    return text.slice(0, maxChars);
  }

  switch (strategy) {
    case "head":
      return truncateHead(text, availableChars, preserveCodeBlocks) + truncationMarker.trim();

    case "tail":
      return truncationMarker.trim() + truncateTail(text, availableChars, preserveCodeBlocks);

    case "middle":
    default:
      return truncateMiddle(text, availableChars, truncationMarker, preserveCodeBlocks);
  }
}

/**
 * Truncate from the end, trying to break at paragraph/sentence boundary.
 */
function truncateHead(text: string, maxChars: number, preserveCodeBlocks: boolean): string {
  if (text.length <= maxChars) return text;

  let cutPoint = maxChars;

  // If we're in a code block, try to include the whole block or none
  if (preserveCodeBlocks) {
    const codeBlockEnd = text.lastIndexOf("```", cutPoint);
    const codeBlockStart = text.lastIndexOf("```", codeBlockEnd - 1);

    // If cut point is inside a code block, cut before it starts
    if (codeBlockStart !== -1 && codeBlockEnd > codeBlockStart) {
      const blockEndPos = text.indexOf("```", codeBlockEnd + 3);
      if (blockEndPos === -1 || blockEndPos > cutPoint) {
        // We're inside an unclosed code block, cut before it
        cutPoint = Math.min(cutPoint, codeBlockStart);
      }
    }
  }

  // Try to find a good break point (paragraph, sentence, word)
  const searchStart = Math.max(0, cutPoint - 200);
  const searchRegion = text.slice(searchStart, cutPoint);

  // Prefer paragraph break
  const paraBreak = searchRegion.lastIndexOf("\n\n");
  if (paraBreak !== -1 && paraBreak > searchRegion.length * 0.5) {
    return text.slice(0, searchStart + paraBreak).trimEnd();
  }

  // Then sentence break
  const sentenceMatch = searchRegion.match(/[.!?]\s+[A-Z]/g);
  if (sentenceMatch) {
    const lastSentence = searchRegion.lastIndexOf(sentenceMatch[sentenceMatch.length - 1]);
    if (lastSentence !== -1) {
      return text.slice(0, searchStart + lastSentence + 1).trimEnd();
    }
  }

  // Then word break
  const lastSpace = searchRegion.lastIndexOf(" ");
  if (lastSpace !== -1 && lastSpace > searchRegion.length * 0.7) {
    return text.slice(0, searchStart + lastSpace).trimEnd();
  }

  return text.slice(0, cutPoint).trimEnd();
}

/**
 * Truncate from the beginning, keeping the end.
 */
function truncateTail(text: string, maxChars: number, preserveCodeBlocks: boolean): string {
  if (text.length <= maxChars) return text;

  let cutPoint = text.length - maxChars;

  // If we're in a code block, try to start after it ends
  if (preserveCodeBlocks) {
    const searchEnd = Math.min(text.length, cutPoint + 200);
    const codeBlockEnd = text.indexOf("```", cutPoint);

    if (codeBlockEnd !== -1 && codeBlockEnd < searchEnd) {
      // Find the closing ``` and start after it
      const nextLine = text.indexOf("\n", codeBlockEnd + 3);
      if (nextLine !== -1) {
        cutPoint = nextLine + 1;
      }
    }
  }

  // Try to find a good break point
  const searchEnd = Math.min(text.length, cutPoint + 200);
  const searchRegion = text.slice(cutPoint, searchEnd);

  // Prefer paragraph break
  const paraBreak = searchRegion.indexOf("\n\n");
  if (paraBreak !== -1 && paraBreak < searchRegion.length * 0.5) {
    return text.slice(cutPoint + paraBreak + 2).trimStart();
  }

  // Then sentence break
  const sentenceMatch = searchRegion.match(/[.!?]\s+[A-Z]/);
  if (sentenceMatch && sentenceMatch.index !== undefined) {
    return text.slice(cutPoint + sentenceMatch.index + 2).trimStart();
  }

  // Then word break
  const firstSpace = searchRegion.indexOf(" ");
  if (firstSpace !== -1 && firstSpace < searchRegion.length * 0.3) {
    return text.slice(cutPoint + firstSpace + 1).trimStart();
  }

  return text.slice(cutPoint).trimStart();
}

/**
 * Keep beginning and end, remove middle content.
 * Best for preserving context in long documents.
 */
function truncateMiddle(
  text: string,
  availableChars: number,
  marker: string,
  preserveCodeBlocks: boolean,
): string {
  if (text.length <= availableChars) return text;

  // Split budget between head and tail (60/40 favoring beginning)
  // Note: availableChars already has marker length subtracted by caller
  const headBudget = Math.floor(availableChars * 0.6);
  const tailBudget = availableChars - headBudget;

  const headPart = truncateHead(text, headBudget, preserveCodeBlocks);
  const tailPart = truncateTail(text, tailBudget, preserveCodeBlocks);

  return headPart + marker + tailPart;
}

// --- Diary input window (#88) ---

/** Lines that report a failure: tool errors, failing tests, exceptions, reverts. */
const DIARY_ERROR_SIGNAL =
  /\b(?:errors?|failed|failures?|fails|failing|exception|traceback|panicked|panic|fatal|crash(?:ed|es)?|broken|revert(?:ed|ing)?|rolled back|exit (?:code|status) [1-9]\d*|not found|permission denied|timed? ?out)\b/i;

/** Wording that corrects a previous step or belief, from any speaker. */
const DIARY_CORRECTION_SIGNAL =
  /(?:^|[\s"'(\]])(?:no,|nope\b|wrong\b|incorrect\b|actually\b|mistaken?\b|that's not\b|that is not\b|doesn't work\b|does not work\b|didn't work\b|did not work\b|not working\b)/i;

/** Softer correction wording, too common in agent prose to count unless a user says it. */
const DIARY_USER_CORRECTION_SIGNAL =
  /(?:^|[\s"'(\]])(?:don't\b|do not\b|stop\b|undo\b|instead\b|should have\b|why did you\b)/i;

/**
 * A line that opens a new turn and carries its first text: `[user] …`
 * (cm's record formatter) or `**user**: …` / `**User:** …` (raw-session
 * fallback). Any speaker name counts.
 */
const DIARY_TURN_TAGGED = /^\s*(?:\[([A-Za-z_-]+)\]|\*\*([A-Za-z_-]+):?\*\*)/;

/**
 * A header-only line that opens a new turn, as cass writes them:
 * `=== USER ===` (`cass export --format text`, what `cm reflect` reads) and
 * `## 👤 User` (`--format markdown`, what `cm diary` reads). Only role names
 * count, so an ordinary markdown heading inside a turn keeps its speaker.
 */
const DIARY_TURN_HEADER =
  /^\s*(?:={2,}\s*([A-Za-z_-]+)\s*={2,}|#{1,6}\s+(?:[^\sA-Za-z]+\s+)?([A-Za-z_-]+):?)\s*$/;

const DIARY_ROLE_NAMES = new Set([
  "user",
  "human",
  "assistant",
  "system",
  "tool",
  "unknown",
  "developer",
  "model",
  "ai",
]);

/** Longest single excerpt taken from the middle; long lines are clipped. */
const DIARY_MIDDLE_LINE_MAX = 300;

export interface DiaryInputOptions {
  /** Head+tail budget for a long transcript (head gets 60%, tail 40%). */
  maxChars: number;
  /** Extra budget for signal lines pulled from the dropped middle. 0 disables. */
  middleScanChars: number;
}

/**
 * Pick the most informative lines from the part of a transcript that the
 * head/tail window drops: lines reporting errors or failures, lines that
 * correct a previous step ("no, …", "actually", "wrong", reverts), and the
 * first line of the user turn that follows an error. A user turn that carries
 * a signal ranks above the rest. Duplicate lines (a repeated compiler error,
 * say) are kept once. The picked lines come back in transcript order, each
 * clipped to DIARY_MIDDLE_LINE_MAX chars, together at most `budget` chars.
 */
export function scanTruncatedMiddle(middle: string, budget: number): string[] {
  if (budget <= 0 || !middle) return [];

  type Pick = { index: number; priority: number; text: string };
  const picks: Pick[] = [];
  const seen = new Set<string>();
  let speaker = "";
  let errorPending = false;
  // A header-only turn start (`=== USER ===`) leaves its first text line to
  // the next non-empty line.
  let headerOpened = false;

  const lines = middle.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;

    const header = DIARY_TURN_HEADER.exec(line);
    const headerRole = header ? (header[1] ?? header[2] ?? "").toLowerCase() : "";
    if (header && DIARY_ROLE_NAMES.has(headerRole)) {
      speaker = headerRole;
      headerOpened = true;
      continue;
    }

    const turn = DIARY_TURN_TAGGED.exec(line);
    const opensTurn = turn !== null || headerOpened;
    headerOpened = false;
    if (turn) speaker = (turn[1] ?? turn[2] ?? "").toLowerCase();
    const isUser = speaker === "user" || speaker === "human";

    const isError = DIARY_ERROR_SIGNAL.test(line);
    const isCorrection =
      DIARY_CORRECTION_SIGNAL.test(line) || (isUser && DIARY_USER_CORRECTION_SIGNAL.test(line));

    let priority = 0;
    if (isUser && (isCorrection || isError)) priority = 3;
    else if (isUser && opensTurn && errorPending) priority = 2;
    else if (isError || isCorrection) priority = 1;

    if (isError) errorPending = true;
    else if (opensTurn && isUser) errorPending = false;

    if (priority === 0) continue;

    const text = line.length > DIARY_MIDDLE_LINE_MAX ? `${line.slice(0, DIARY_MIDDLE_LINE_MAX - 1)}…` : line;
    const key = text.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    picks.push({ index: i, priority, text });
  }

  // Highest priority first, earlier lines first within a priority; then
  // restore transcript order for the chosen set.
  const ranked = [...picks].sort((a, b) => b.priority - a.priority || a.index - b.index);
  const chosen: Pick[] = [];
  let used = 0;
  for (const p of ranked) {
    const cost = p.text.length + 1; // + newline
    if (used + cost > budget) continue;
    chosen.push(p);
    used += cost;
  }
  chosen.sort((a, b) => a.index - b.index);
  return chosen.map((p) => p.text);
}

/**
 * Build the transcript text sent to the diary LLM call (#88).
 *
 * A transcript within `maxChars` is returned unchanged. A longer one keeps its
 * head (60% of `maxChars`) and tail (40%), and — unless `middleScanChars` is 0
 * — up to `middleScanChars` more characters of signal lines from the dropped
 * middle (see scanTruncatedMiddle), between clearly labelled markers.
 */
export function buildDiaryInput(text: string, options: DiaryInputOptions): string {
  if (!text) return "";
  const { maxChars, middleScanChars } = options;
  if (text.length <= maxChars) return text;

  const headPart = truncateHead(text, Math.floor(maxChars * 0.6), true);
  const tailPart = truncateTail(text, maxChars - Math.floor(maxChars * 0.6), true);
  // truncateHead returns a (right-trimmed) prefix and truncateTail a
  // (left-trimmed) suffix, so their lengths locate the dropped middle.
  const middleStart = headPart.length;
  const middleEnd = Math.max(middleStart, text.length - tailPart.length);
  const middle = text.slice(middleStart, middleEnd);

  const excerpts = scanTruncatedMiddle(middle, middleScanChars);
  if (excerpts.length === 0) {
    return `${headPart}\n\n[...truncated: ${middle.length} characters of the middle of this session omitted...]\n\n${tailPart}`;
  }
  return (
    `${headPart}\n\n` +
    `[...truncated: ${middle.length} characters of the middle of this session omitted. ` +
    `The ${excerpts.length} lines below are excerpts from that part, chosen because they report ` +
    `errors or corrections; they are not contiguous...]\n` +
    `${excerpts.join("\n")}\n` +
    `[...end of middle excerpts; the session continues below...]\n\n` +
    tailPart
  );
}

// --- Deprecated pattern detection ---

function buildDeprecatedMatcher(pattern: string): (text: string) => boolean {
  if (!pattern) return () => false;

  const wrappedRegex = pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2;
  const looksLikeRegex = /\\/.test(pattern) || /[()[\]|?*+^$]/.test(pattern);
  const body = wrappedRegex ? pattern.slice(1, -1) : pattern;

  if (!wrappedRegex && !looksLikeRegex) {
    const needle = pattern.toLowerCase();
    return (text: string) => text.toLowerCase().includes(needle);
  }

  // ReDoS protection
  if (body.length > 256) {
    warn(`[utils] Skipped excessively long deprecated pattern regex: ${pattern}`);
    return () => false;
  }
  if (/\([^)]*[*+][^)]*\)[*+?]/.test(body)) {
    warn(`[utils] Skipped potentially unsafe deprecated pattern regex: ${pattern}`);
    return () => false;
  }

  try {
    const regex = new RegExp(body, "i");
    return (text: string) => regex.test(text);
  } catch {
    warn(`[utils] Invalid deprecated pattern regex: ${pattern}`);
    return () => false;
  }
}

export function checkDeprecatedPatterns(
  history: Array<{ snippet?: string }> = [],
  deprecatedPatterns: Array<{ pattern: string; replacement?: string; reason?: string }> = [],
): string[] {
  if (!history.length || !deprecatedPatterns.length) return [];

  const warnings = new Set<string>();

  for (const deprecated of deprecatedPatterns) {
    if (!deprecated?.pattern) continue;

    const matches = buildDeprecatedMatcher(deprecated.pattern);

    for (const hit of history) {
      const snippet = hit?.snippet;
      if (!snippet) continue;

      if (matches(snippet)) {
        const reasonSuffix = deprecated.reason ? ` (Reason: ${deprecated.reason})` : "";
        const replacement = deprecated.replacement
          ? ` - use ${deprecated.replacement} instead`
          : "";
        warnings.add(`${deprecated.pattern} was deprecated${replacement}${reasonSuffix}`);
        break;
      }
    }
  }

  return Array.from(warnings);
}

// --- Scoring ---

/**
 * Light suffix stemmer for retrieval matching, so "deploying", "deployed" and
 * "deploys" all meet "deploy". Deliberately conservative: short tokens and
 * technical tokens (anything with digits or separators: `node.js`, `c++`,
 * `user_id`) pass through untouched, and the prefix fallback in
 * `scoreLexicalRelevance` absorbs what this misses ("caching" vs "cache").
 */
export function stemToken(token: string): string {
  if (token.length <= 4 || /[^a-z]/.test(token)) return token;
  if (token.endsWith("ies") && token.length > 5) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 6) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 5) return token.slice(0, -2);
  if (/(?:ss|sh|ch|x|z)es$/.test(token)) return token.slice(0, -2);
  if (token.endsWith("s") && !/(?:ss|us|is)$/.test(token)) return token.slice(0, -1);
  return token;
}

/** Minimum length of both tokens before a prefix relation counts as a partial match. */
const LEXICAL_PREFIX_MIN = 4;
/** A partial (prefix) match counts as this fraction of an exact occurrence. */
const LEXICAL_PARTIAL_WEIGHT = 0.5;
/** Tag terms count as this many occurrences: tags are curated, content is prose. */
const LEXICAL_TAG_WEIGHT = 2;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/**
 * Corpus-aware lexical relevance (BM25 over a bullet set), scored 0..10.
 *
 * The score of a document is the IDF-weighted share of the query it covers:
 * matching a term that few bullets contain is worth far more than matching
 * one that most bullets contain, and a term repeated in a long bullet counts
 * less than once in a short one. 10 means every query term matched (at
 * average length); terms absent from the whole corpus still count in the
 * denominator, so a bullet matching one of five query terms never scores as
 * if it matched them all.
 *
 * The 0..10 scale is shared with semantic similarity (cosine × 10) so the two
 * can be blended linearly in `cm context`.
 */
export function scoreLexicalRelevance(
  docs: ReadonlyArray<{ id: string; content: string; tags?: string[]; category?: string; scopeKey?: string }>,
  keywords: string[],
): Map<string, number> {
  const scores = new Map<string, number>();
  const candidates = Array.from(
    new Set(
      keywords
        .flatMap((k) => tokenize(String(k)))
        .map(stemToken)
        .filter((t) => t.length > 0),
    ),
  );
  if (docs.length === 0) return scores;
  if (candidates.length === 0) {
    for (const d of docs) scores.set(d.id, 0);
    return scores;
  }

  const indexed = docs.map((d) => {
    const tf = new Map<string, number>();
    const contentTokens = tokenize(d.content || "").map(stemToken);
    const labels = new Set([...(d.tags ?? []), d.category, d.scopeKey]);
    const tagTokens = [...labels].flatMap((t) => tokenize(t ?? "")).map(stemToken);
    for (const t of contentTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tagTokens) tf.set(t, (tf.get(t) ?? 0) + LEXICAL_TAG_WEIGHT);
    return { id: d.id, tf, len: contentTokens.length + tagTokens.length * LEXICAL_TAG_WEIGHT };
  });
  const n = indexed.length;
  const avgLen = Math.max(1, indexed.reduce((sum, d) => sum + d.len, 0) / n);

  // A task often begins with generic instructions and names the actual
  // component near the end. Choose the ten scoring terms *after* looking at
  // the applicable playbook, so a late, distinctive match can participate.
  // Keep the original frequency/order for ties and fill any remaining slots
  // with unmatched terms (which still penalize incomplete query coverage).
  const maxTerms = 10;
  let terms = candidates;
  if (candidates.length > maxTerms) {
    const frequencies = new Map(candidates.map(term => [term, 0]));
    for (const { tf } of indexed) {
      for (const term of tf.keys()) {
        const df = frequencies.get(term);
        if (df !== undefined) frequencies.set(term, df + 1);
      }
    }
    terms = candidates.sort((a, b) =>
      (frequencies.get(a) || n + 1) - (frequencies.get(b) || n + 1),
    ).slice(0, maxTerms);
  }

  // Per-term match weight per document: exact occurrences, else prefix matches at a discount.
  const termMatches = terms.map((term) =>
    indexed.map((d) => {
      const exact = d.tf.get(term);
      if (exact) return exact;
      if (term.length < LEXICAL_PREFIX_MIN) return 0;
      let partial = 0;
      for (const [tok, count] of d.tf) {
        if (tok.length < LEXICAL_PREFIX_MIN) continue;
        if (tok.startsWith(term) || term.startsWith(tok)) partial += count;
      }
      return partial * LEXICAL_PARTIAL_WEIGHT;
    }),
  );

  const idfs = termMatches.map((matches) => {
    const df = matches.filter((m) => m > 0).length;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  });
  const denominator = idfs.reduce((sum, idf) => sum + idf, 0);

  indexed.forEach((d, docIdx) => {
    let raw = 0;
    terms.forEach((_term, termIdx) => {
      const tf = termMatches[termIdx][docIdx];
      if (tf <= 0) return;
      const norm = tf + BM25_K1 * (1 - BM25_B + (BM25_B * d.len) / avgLen);
      raw += idfs[termIdx] * ((tf * (BM25_K1 + 1)) / norm);
    });
    const score = denominator > 0 ? Math.min(10, (10 * raw) / denominator) : 0;
    scores.set(d.id, Number.isFinite(score) ? score : 0);
  });

  return scores;
}

/**
 * Aliases for agent identifiers as emitted by cass (`claude_code`), by other
 * tools, or typed by users, mapped onto the canonical short slug cm stores in
 * diaries/bullets and accepts in `--agent` / `crossAgent.agents`.
 *
 * The canonical slugs follow the connector names of the shared agent-detection
 * vocabulary (claude, codex, cursor, aider, pi_agent, omp, gemini, ...).
 */
const AGENT_ALIASES: Record<string, string> = {
  claude_code: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  codex_cli: "codex",
  "codex-cli": "codex",
  "aider-cli": "aider",
  gemini_cli: "gemini",
  "gemini-cli": "gemini",
  "free-buff": "freebuff",
  // Codebuff and Freebuff share one session store, named after their old
  // branding (Manicode); cass reports it as `codebuff` (#69).
  "code-buff": "codebuff",
  manicode: "codebuff",
  "pi-agent": "pi_agent",
  piagent: "pi_agent",
  pi: "pi_agent",
  "oh-my-pi": "omp",
  oh_my_pi: "omp",
  ohmypi: "omp",
  "prime-agent": "prime_agent",
  primeagent: "prime_agent",
  "copilot-cli": "copilot_cli",
  "gh-copilot": "copilot_cli",
  github_copilot: "github-copilot",
  "open-code": "opencode",
  "open-claw": "openclaw",
  "open-hands": "openhands",
  "kimi-code": "kimi",
  kimi_code: "kimi",
  "kiro-cli": "kiro",
  "grok-cli": "grok",
  "hermes-agent": "hermes",
  "goose-ai": "goose",
  "devin-cli": "devin",
  "factory-droid": "factory",
  "amp-cli": "amp",
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  "chat-gpt": "chatgpt",
  "chatgpt-desktop": "chatgpt",
  "qwen-code": "qwen",
  "qwen-cli": "qwen",
  "muse-code": "muse",
  muse_code: "muse",
  "vibe-cli": "vibe",
};

/**
 * Normalize an agent identifier to cm's canonical slug: trimmed, lower-cased,
 * with known aliases folded (e.g. cass reports Claude Code sessions as
 * `claude_code`; cm stores and filters on `claude`). Returns "" for
 * empty/undefined input; unknown names pass through lower-cased.
 */
export function canonicalAgentName(agent: string | undefined | null): string {
  const key = (agent || "").trim().toLowerCase();
  if (!key) return "";
  return Object.hasOwn(AGENT_ALIASES, key) ? AGENT_ALIASES[key]! : key;
}

/**
 * Read all of stdin as UTF-8 text (for `-` / piped input).
 *
 * With `firstByteTimeoutMs`, give up and return "" if nothing arrives in that
 * time: a caller that merely inherited an open, silent pipe (agent harnesses,
 * CI) must get a prompt validation error, not a hang. Once data starts
 * flowing it is read to EOF, or rejected once `maxBytes` is exceeded.
 */
export async function readStdinText(
  options: { firstByteTimeoutMs?: number; maxBytes?: number } = {},
): Promise<string> {
  const stdin = process.stdin;
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
    };
    const onData = (chunk: Buffer | string) => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buffer.length;
      if (options.maxBytes !== undefined && totalBytes > options.maxBytes) {
        cleanup();
        stdin.pause();
        stdin.unref?.();
        reject(new InputLimitError("stdin", `maximum input size is ${options.maxBytes} bytes`));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf-8"));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    if (options.firstByteTimeoutMs !== undefined && options.firstByteTimeoutMs > 0) {
      timer = setTimeout(() => {
        cleanup();
        stdin.pause();
        stdin.unref?.();
        resolve("");
      }, options.firstByteTimeoutMs);
    }
  });
}

/**
 * Ordered path markers for each agent's on-disk session store. Matched
 * against a lower-cased path with separators normalized to "/" and a leading
 * "/" guaranteed, so both POSIX and Windows layouts match. More specific
 * markers must precede any prefix they share with another agent.
 */
const AGENT_PATH_MARKERS: ReadonlyArray<readonly [string, string]> = [
  // Codebuff and Freebuff write one shared store, ~/.config/manicode/projects/
  // <project>/chats/<id>/, with nothing that tells the two apps apart; cass
  // indexes it as `codebuff` (#69). First, because <project> is a directory
  // basename that may itself look like another agent's marker (e.g. ".claude").
  ["/.config/manicode/", "codebuff"],
  ["/.claude/", "claude"],
  ["/.claude-code/", "claude"],
  ["/.cursor/", "cursor"],
  ["/.codex/", "codex"],
  ["/.aider", "aider"], // ~/.aider/ and repo-local .aider.chat.history.md
  ["/.pi/agent/", "pi_agent"],
  ["/.prime/agent/", "prime_agent"],
  ["/.omp/", "omp"], // Oh My Pi: ~/.omp/agent/sessions, ~/.omp/profiles
  ["/omp/sessions/", "omp"], // $XDG_DATA_HOME/omp/sessions
  ["/.gemini/", "gemini"],
  ["/.kimi-code/", "kimi"],
  ["/.kimi/", "kimi"],
  ["/.kiro/", "kiro"],
  ["/.grok/", "grok"],
  ["/.hermes/", "hermes"],
  ["/.goose/", "goose"],
  ["/.local/share/goose/", "goose"],
  ["/.qwen/", "qwen"],
  ["/.vibe/", "vibe"],
  ["/.windsurf/", "windsurf"],
  ["/.openhands/", "openhands"],
  ["/.openclaw/", "openclaw"],
  ["/.amp/", "amp"],
  ["/.crush/", "crush"],
  ["/.continue/", "continue"],
  ["/.factory/", "factory"],
  ["/.devin/", "devin"],
  ["/.antigravity/", "antigravity"],
  ["/.clawdbot/", "clawdbot"],
  ["/.local/share/opencode/", "opencode"],
  ["/.config/opencode/", "opencode"],
  ["/.local/share/muse/", "muse"],
  ["/github.copilot-chat/", "github-copilot"],
  ["/.copilot/", "copilot_cli"],
  ["/shelley.db", "shelley"],
  // Fork- or version-specific Freebuff markers, kept for compatibility.
  ["/.freebuff/", "freebuff"],
  ["/.config/freebuff/", "freebuff"],
];

/**
 * Agents enabled by default when the user opts into cross-agent enrichment
 * (`cm init` prompt, `cm privacy enable` with no list and no cass inventory).
 * The list is copied into the config at opt-in time, so changing it never
 * widens an allowlist a user already has.
 *
 * `codebuff` admits the shared Codebuff/Freebuff store (cass cannot tell the
 * two apps apart, so it admits both); `freebuff` covers sessions attributed
 * by the legacy `.freebuff` path markers (#69).
 */
export const DEFAULT_CROSS_AGENT_ALLOWLIST: readonly string[] = [
  "claude",
  "cursor",
  "codex",
  "aider",
  "pi_agent",
  "codebuff",
  "freebuff",
];

/**
 * Infer the source agent from a session file path (lower-confidence fallback
 * for when cass has not told us which agent produced the session).
 * Recognizes every agent store cass indexes on both POSIX and Windows paths;
 * returns "unknown" when nothing matches.
 */
export function extractAgentFromPath(sessionPath: string): string {
  sessionPath = parseRemoteSessionReference(sessionPath)?.sessionPath ?? sessionPath;
  let normalized = sessionPath.replace(/\\/g, "/").toLowerCase();
  if (!normalized.startsWith("/")) normalized = `/${normalized}`;
  for (const [marker, agent] of AGENT_PATH_MARKERS) {
    if (normalized.includes(marker)) return agent;
  }
  return "unknown";
}

/**
 * Format the last helpful feedback timestamp for a bullet as human-readable relative time.
 * Used in context output to help users understand recency of validation.
 *
 * @param bullet - PlaybookBullet or object with helpfulEvents/feedbackEvents array
 * @returns Human-readable string like "2 days ago", "3 weeks ago", or "Never"
 *
 * @example
 * formatLastHelpful({ helpfulEvents: [{ timestamp: '2025-12-05T10:00:00Z' }] })
 * // Returns: "2 days ago" (if today is 2025-12-07)
 *
 * formatLastHelpful({ feedbackEvents: [{ type: 'helpful', timestamp: '2025-12-07T14:00:00Z' }] })
 * // Returns: "45 minutes ago"
 *
 * formatLastHelpful({})
 * // Returns: "Never"
 */
export function formatLastHelpful(bullet: {
  helpfulEvents?: Array<{ timestamp: string }>;
  feedbackEvents?: Array<{ type: string; timestamp: string }>;
}): string {
  // Storage preserves legacy evidence without imposing today's schema on its
  // unknown fields. Ignore unfamiliar shapes for display, and consider both
  // formats so a newly recorded mark is not hidden by older legacy events.
  const helpfulTimestamps: string[] = [];
  if (Array.isArray(bullet.helpfulEvents)) {
    for (const event of bullet.helpfulEvents) {
      if (event && typeof event.timestamp === "string") helpfulTimestamps.push(event.timestamp);
    }
  }
  if (Array.isArray(bullet.feedbackEvents)) {
    for (const event of bullet.feedbackEvents) {
      if (event?.type === "helpful" && typeof event.timestamp === "string") {
        helpfulTimestamps.push(event.timestamp);
      }
    }
  }

  if (helpfulTimestamps.length === 0) {
    return "Never";
  }

  // Find most recent helpful event
  const sortedTimestamps = helpfulTimestamps
    .map((ts) => new Date(ts).getTime())
    .filter((ts) => !isNaN(ts))
    .sort((a, b) => b - a); // Descending (most recent first)

  if (sortedTimestamps.length === 0) {
    return "Never";
  }

  const mostRecent = sortedTimestamps[0];
  const diff = Date.now() - mostRecent;

  // Convert to appropriate units
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const weeks = Math.floor(days / 7);
  const months = Math.floor(days / 30);
  const years = Math.floor(days / 365);

  // Format based on magnitude (always round down per spec)
  if (seconds < 60) {
    return "just now";
  }
  if (minutes < 60) {
    return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  }
  if (hours < 24) {
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  }
  if (days < 7) {
    return days === 1 ? "1 day ago" : `${days} days ago`;
  }
  if (weeks < 4) {
    return weeks === 1 ? "1 week ago" : `${weeks} weeks ago`;
  }
  if (months < 12) {
    return months === 1 ? "1 month ago" : `${months} months ago`;
  }
  return years === 1 ? "1 year ago" : `${years} years ago`;
}

// --- Search Suggestions ---

/**
 * Problem-oriented terms to include in search suggestions.
 * These help surface debugging and troubleshooting context.
 */
const PROBLEM_TERMS = ["error", "fix", "bug", "issue", "problem", "fail", "debug"];

export function shellEscapeForUserCommand(text: string): string {
  // These suggestions are meant to be copy/pasted. Never embed untrusted text
  // in double quotes where shells would interpret `$()` / backticks / `$var`.
  if (process.platform === "win32") {
    // PowerShell single-quote escaping: ' -> ''
    return `'${text.replace(/'/g, "''")}'`;
  }
  // POSIX shells: single-quote escape via: ' -> '"'"'
  return "'" + text.replace(/'/g, "'\"'\"'") + "'";
}

/**
 * Generate human-readable cass search suggestions for follow-up investigation.
 *
 * Creates 3-5 ready-to-run cass commands that the user can execute to dig deeper
 * if the provided context isn't sufficient.
 *
 * @param task - The original task description
 * @param keywords - Extracted keywords from the task
 * @param options - Optional configuration
 * @param options.preferredAgent - Agent to filter by (e.g., "claude")
 * @param options.maxSuggestions - Maximum number of suggestions (default: 5)
 * @returns Array of formatted cass command strings
 *
 * @example
 * generateSuggestedQueries("Fix authentication timeout bug", ["authentication", "timeout", "token"])
 * // Returns:
 * // [
 * //   "cass search 'authentication timeout' --days 30",
 * //   "cass search 'token error' --days 60",
 * //   "cass search 'authentication' --days 90",
 * //   ...
 * // ]
 */
/**
 * Turn a bullet's `searchPointer` into a plain cass query. The reflector's LLM
 * writes these freely, so strip a leading `cass search`, surrounding quotes
 * and any `--flags`; returns "" when nothing usable is left.
 */
export function normalizeSearchPointer(pointer: string | undefined | null): string {
  if (!pointer) return "";
  let q = pointer.trim();
  q = q.replace(/^cass\s+search\s+/i, "");
  q = q.replace(/\s--?[a-z][\w-]*(?:[ =](?!-)\S+)?/gi, " ");
  q = q.replace(/^["'`]+|["'`]+$/g, "").replace(/["'`]/g, " ");
  return q.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** A ready-to-run `cass search` command for a query (shell-escaped). */
export function cassSearchCommand(query: string, days: number, workspace?: string): string {
  const filter = workspace ? ` --workspace ${shellEscapeForUserCommand(workspace)}` : "";
  return `cass search ${shellEscapeForUserCommand(query)} --days ${days}${filter}`;
}

export function generateSuggestedQueries(
  task: string,
  keywords: string[],
  options: { preferredAgent?: string; maxSuggestions?: number } = {},
): string[] {
  const { preferredAgent, maxSuggestions = 5 } = options;
  const queries: string[] = [];
  const seenQueries = new Set<string>();

  // Helper to add query if not duplicate
  const addQuery = (query: string, days: number, agent?: string): void => {
    if (queries.length >= maxSuggestions) return;
    const cleaned = query.trim();
    if (!cleaned) return;

    const key = `${cleaned}-${days}-${agent || ""}`;

    if (!seenQueries.has(key)) {
      seenQueries.add(key);
      const quotedQuery = shellEscapeForUserCommand(cleaned);
      let cmd = `cass search ${quotedQuery} --days ${days}`;
      if (agent) cmd += ` --agent ${agent}`;
      queries.push(cmd);
    }
  };

  // 1. Multi-keyword phrase query (first 2-3 keywords combined)
  if (keywords.length >= 2) {
    const phrase = keywords.slice(0, 3).join(" ");
    addQuery(phrase, 30);
  }

  // 2. Single keyword with problem term (find error/fix patterns)
  if (keywords.length > 0) {
    const topKeyword = keywords[0];

    // Check if task already contains problem terms
    const taskLower = task.toLowerCase();
    const hasProblemTerm = PROBLEM_TERMS.some((term) => taskLower.includes(term));

    if (!hasProblemTerm) {
      // Add error-oriented query if task doesn't have problem terms
      addQuery(`${topKeyword} error`, 60);
    } else {
      // Task already has problem context, search for solutions
      addQuery(`${topKeyword} fix`, 60);
    }
  }

  // 3. Broad single keyword query with longer lookback
  if (keywords.length > 0) {
    addQuery(keywords[0], 90);
  }

  // 4. Second keyword with agent filter if available
  if (keywords.length > 1 && preferredAgent) {
    addQuery(keywords[1], 60, preferredAgent);
  }

  // 5. Keyword combination with medium lookback
  if (keywords.length >= 2) {
    const twoKeywords = keywords.slice(0, 2).join(" ");
    addQuery(twoKeywords, 60);
  }

  // 6. Third keyword or pattern with longer lookback if space
  if (keywords.length >= 3 && queries.length < maxSuggestions) {
    addQuery(keywords[2], 90);
  }

  return queries;
}

// --- Logging ---

// Archive tools, configuration parsers and model SDKs can include complete
// paths or transcript fragments in diagnostics. Audit reports its own staged
// errors. Isolate suppression to that async operation, even for concurrent callers.
const privateDiagnostics = new AsyncLocalStorage<boolean>();
export function withoutRawDiagnostics<T>(operation: () => T): T {
  return privateDiagnostics.run(true, operation);
}

export function log(msg: string, verbose = false): void {
  if (privateDiagnostics.getStore()) return;
  if (
    verbose ||
    process.env.CASS_MEMORY_VERBOSE === "true" ||
    process.env.CASS_MEMORY_VERBOSE === "1"
  ) {
    console.error(chalk.blue(`[${getCliName()}]`), msg);
  }
}

export function error(msg: string): void {
  if (privateDiagnostics.getStore()) return;
  console.error(chalk.red(`[${getCliName()}] ERROR:`), msg);
}

export function warn(msg: string): void {
  if (privateDiagnostics.getStore()) return;
  console.error(chalk.yellow(`[${getCliName()}] WARNING:`), msg);
}

export type JsonEnvelopeMetadata = {
  executionMs: number;
  version: string;
};

export type JsonErrorDetails = {
  message: string;
  code: string;
  exitCode: number;
  recovery: string[];
  cause?: string;
  docs?: string;
  hint?: string;
  retryable?: boolean;
  details?: unknown;
};

export type JsonSuccessPayload<T = unknown> = {
  success: true;
  command: string;
  timestamp: string;
  data: T;
  warnings?: string[];
  metadata: JsonEnvelopeMetadata;
  /** Soft success (command ran but had no effect). Omitted when true. */
  effect?: false;
  /** Required when effect is false. */
  reason?: string;
};

export type JsonErrorPayload = {
  success: false;
  command: string;
  timestamp: string;
  error: JsonErrorDetails;
  metadata: JsonEnvelopeMetadata;
};

export function isJsonOutput(options?: { json?: boolean; format?: string }): boolean {
  const format = typeof options?.format === "string" ? options.format.trim() : "";
  if (format) return format.toLowerCase() === "json";
  return Boolean(options?.json);
}

// Backs off without burning CPU when output is a non-blocking pipe reporting
// EAGAIN. A single shared buffer avoids per-call allocation.
const outputBackoffBuffer = new Int32Array(new SharedArrayBuffer(4));

/**
 * Write a string straight to an output descriptor synchronously, looping until every
 * byte is flushed to the OS.
 *
 * The runtime's async output streams (console.log / process.stdout.write)
 * buffer large payloads, and Bun can exit before those buffers drain —
 * truncating output mid-document at a non-deterministic offset (#50). A direct
 * descriptor write completes before this call returns, so no exit timing can
 * cut the payload short. Partial writes are resumed; EPIPE (reader closed, e.g.
 * `cm ... | head`) ends the write quietly.
 */
function writeOutputSync(fd: 1 | 2, text: string): void {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") {
        // Non-blocking pipe is full; wait briefly for the reader to drain it
        // instead of spinning or dropping bytes.
        Atomics.wait(outputBackoffBuffer, 0, 0, 1);
        continue;
      }
      if (code === "EPIPE") {
        return;
      }
      throw err;
    }
  }
}

function writeStdoutSyncDirect(text: string): void {
  writeOutputSync(1, text);
}

// The active stdout sink. Defaults to the synchronous descriptor writer; tests
// substitute a capturing sink because structured output bypasses console.log.
let stdoutSink: (text: string) => void = writeStdoutSyncDirect;

/**
 * Replace the stdout sink used by {@link writeStdoutSync}. Test-only seam;
 * pass null to restore the real synchronous writer.
 */
export function __setStdoutSinkForTests(sink: ((text: string) => void) | null): void {
  stdoutSink = sink ?? writeStdoutSyncDirect;
}

/** Write a complete string to stdout, guaranteeing a full flush (#50). */
export function writeStdoutSync(text: string): void {
  stdoutSink(text);
}

/** Write a complete diagnostic to stderr before an immediate process exit. */
export function writeStderrSync(text: string): void {
  writeOutputSync(2, text);
}

export function printJson(value: unknown): void {
  writeStdoutSync(`${JSON.stringify(value, null, 2)}\n`);
}

// ============================================================================
// TOON OUTPUT HELPERS
// ============================================================================

/**
 * Check if output format should be TOON.
 * Checks format option and CM_OUTPUT_FORMAT / TOON_DEFAULT_FORMAT env vars.
 *
 * @param options - Command options with optional json/format fields
 * @returns true if TOON output is requested
 */
export function isToonOutput(options?: { json?: boolean; format?: string }): boolean {
  const format = typeof options?.format === "string" ? options.format.trim().toLowerCase() : "";

  // Explicit --format flag takes highest precedence
  if (format === "toon") return true;
  // Any other explicit format (json, markdown, etc.) means not TOON.
  if (format) return false;

  // Explicit --json flag takes precedence over environment variables
  if (options?.json) return false;

  // Check environment variables (lowest precedence)
  const cmFormat = process.env.CM_OUTPUT_FORMAT?.toLowerCase();
  if (cmFormat === "toon") return true;

  const toonDefault = process.env.TOON_DEFAULT_FORMAT?.toLowerCase();
  if (toonDefault === "toon") return true;

  return false;
}

/**
 * Decide whether `pathOrCmd` is toon_rust (its binary is `toon` since v0.2.0, `tru` before).
 *
 * The name proves nothing either way: other CLIs install a `toon` too (e.g. npm
 * `@toon-format/cli`). So identify toon_rust by content: its `--help` carries the crate
 * description "TOON reference implementation in Rust", and older builds print
 * `tru <version>` / `toon_rust <version>` for `--version`. A bare `toon <version>` is not
 * accepted on its own, because another `toon` CLI could print exactly that.
 */
function isToonRustBinary(pathOrCmd: string): boolean {
  const { spawnSync } = require("child_process");
  // A candidate that hangs must not stall cm's output path.
  const probe = { encoding: "utf8", timeout: 5000 } as const;

  try {
    const help = spawnSync(pathOrCmd, ["--help"], probe);
    if (help.error) return false;
    const helpOut = `${help.stdout ?? ""}${help.stderr ?? ""}`.toLowerCase();
    if (helpOut.includes("reference implementation in rust")) return true;

    const ver = spawnSync(pathOrCmd, ["--version"], probe);
    if (ver.error) return false;
    const verOut = `${ver.stdout ?? ""}${ver.stderr ?? ""}`.trim().toLowerCase();
    return /^(tru|toon_rust)\s+[0-9]/.test(verOut);
  } catch {
    return false;
  }
}

/** Names toon_rust has shipped its binary under: `toon` (v0.2.0+), then `tru` (older installs). */
const TOON_RUST_BIN_NAMES = ["toon", "tru"] as const;

/**
 * Find the toon_rust binary for TOON encoding.
 * Checks TOON_TRU_BIN, TOON_BIN env vars, then `toon` / `tru` on PATH, then common locations.
 *
 * @returns Path/command for the toon_rust binary, or null if not found
 */
export function findToonRustBinary(): string | null {
  const fs = require("fs");

  const envCandidates = [
    { name: "TOON_TRU_BIN", value: process.env.TOON_TRU_BIN },
    { name: "TOON_BIN", value: process.env.TOON_BIN },
  ];

  // Check environment variables first (path or command)
  for (const { name, value } of envCandidates) {
    const candidate = value?.trim();
    if (!candidate) continue;
    if (isToonRustBinary(candidate)) {
      return candidate;
    }
    console.error(
      `[cm] Warning: ${name}=${JSON.stringify(candidate)} does not look like toon_rust (expected its toon or tru binary); ignoring`,
    );
  }

  // Check PATH
  for (const name of TOON_RUST_BIN_NAMES) {
    if (isToonRustBinary(name)) {
      return name;
    }
  }

  // Check common locations (for callers whose PATH is minimal, e.g. hooks)
  const commonDirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    path.join(os.homedir(), ".cargo", "bin"),
    "/data/tmp/cargo-target/release",
    "/data/tmp/cargo-target/debug",
  ];
  for (const dir of commonDirs) {
    for (const name of TOON_RUST_BIN_NAMES) {
      const p = path.join(dir, name);
      if (fs.existsSync(p) && isToonRustBinary(p)) {
        return p;
      }
    }
  }

  return null;
}

/**
 * Check if TOON encoding is available (toon_rust binary found).
 *
 * @returns true if the toon_rust binary is available
 */
export function isToonAvailable(): boolean {
  return findToonRustBinary() !== null;
}

function estimateTokensApprox(text: string): number {
  const chars = text.length;
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(Math.floor(chars / 4), words);
}

function shouldPrintToonStats(options?: { stats?: boolean }): boolean {
  if (options?.stats) return true;
  const raw = process.env.TOON_STATS?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * Print value as TOON format, with graceful fallback to JSON if toon_rust is unavailable.
 *
 * @param value - Value to encode and print
 * @param options - Optional settings
 */
export function printToon(
  value: unknown,
  options?: { fallbackToJson?: boolean; stats?: boolean },
): void {
  const toonBin = findToonRustBinary();

  if (!toonBin) {
    if (options?.fallbackToJson !== false) {
      // Graceful fallback to JSON
      console.error("[cm] Warning: toon_rust binary (toon) not found, falling back to JSON output");
      printJson(value);
      return;
    }
    throw new Error(
      "TOON encoding unavailable: toon_rust binary (toon) not found. Install via: brew install dicklesworthstone/tap/tru (installs `toon`)",
    );
  }

  const { spawnSync } = require("child_process");
  const jsonForEncode = JSON.stringify(value);
  const showStats = shouldPrintToonStats(options);
  const jsonPrintable = showStats ? JSON.stringify(value, null, 2) : "";

  const result = spawnSync(toonBin, ["--encode"], {
    input: jsonForEncode,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024, // 50MB buffer
  });

  // Check for spawn errors or non-zero exit status
  if (result.error || result.status !== 0) {
    const errorMsg = result.error?.message || result.stderr?.trim() || "unknown error";
    if (options?.fallbackToJson !== false) {
      console.error(`[cm] Warning: toon encode failed (${errorMsg}), falling back to JSON`);
      printJson(value);
      return;
    }
    throw new Error(`TOON encoding failed: ${errorMsg}`);
  }

  const toonOut = String(result.stdout ?? "");
  if (showStats) {
    const jsonTokens = estimateTokensApprox(jsonPrintable);
    const toonTokens = estimateTokensApprox(toonOut);
    const savings = jsonTokens > 0 ? Math.round(100 - (toonTokens * 100) / jsonTokens) : 0;
    console.error(
      `[stats] JSON: ${jsonTokens} tokens, TOON: ${toonTokens} tokens (${savings}% savings)`,
    );
  }
  writeStdoutSync(toonOut);
}

/**
 * Print result in the appropriate format (JSON or TOON) based on options.
 * Automatically selects format based on --format flag or environment variables.
 *
 * @param value - Value to output
 * @param options - Command options with format configuration
 */
export function printStructuredOutput(
  value: unknown,
  options?: { json?: boolean; format?: string; stats?: boolean },
): void {
  if (isToonOutput(options)) {
    printToon(value, { stats: options?.stats });
  } else {
    printJson(value);
  }
}

// ============================================================================
// INPUT VALIDATION HELPERS (CLI/Command Layer)
// ============================================================================

export type InputValidationOk<T> = { ok: true; value: T };
export type InputValidationErr = { ok: false; message: string; details?: Record<string, unknown> };
export type InputValidationResult<T> = InputValidationOk<T> | InputValidationErr;

function formatAllowedOptions(options: readonly string[]): string {
  return options.join(", ");
}

export function validateOneOf<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
  options: { allowUndefined: true; caseInsensitive?: boolean },
): InputValidationResult<T | undefined>;
export function validateOneOf<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
  options?: { allowUndefined?: false; caseInsensitive?: boolean },
): InputValidationResult<T>;
export function validateOneOf<T extends string>(
  value: unknown,
  name: string,
  allowed: readonly T[],
  options: { allowUndefined?: boolean; caseInsensitive?: boolean } = {},
): InputValidationResult<T | undefined> {
  if (value === undefined) {
    return options.allowUndefined
      ? { ok: true, value: undefined }
      : { ok: false, message: `${name} is required.` };
  }

  if (typeof value !== "string") {
    return {
      ok: false,
      message: `${name} must be one of: ${formatAllowedOptions(allowed)}.`,
      details: { field: name, received: value, allowed },
    };
  }

  const raw = value.trim();
  if (!raw) {
    return {
      ok: false,
      message: `${name} must be one of: ${formatAllowedOptions(allowed)}.`,
      details: { field: name, received: value, allowed },
    };
  }

  if (options.caseInsensitive) {
    const lower = raw.toLowerCase();
    const idx = allowed.findIndex((a) => a.toLowerCase() === lower);
    if (idx >= 0) return { ok: true, value: allowed[idx] };
  } else if (allowed.includes(raw as T)) {
    return { ok: true, value: raw as T };
  }

  return {
    ok: false,
    message: `${name} must be one of: ${formatAllowedOptions(allowed)}.`,
    details: { field: name, received: value, allowed },
  };
}

export function validateNonEmptyString(
  value: unknown,
  name: string,
  options: { allowUndefined: true; trim?: boolean },
): InputValidationResult<string | undefined>;
export function validateNonEmptyString(
  value: unknown,
  name: string,
  options?: { allowUndefined?: false; trim?: boolean },
): InputValidationResult<string>;
export function validateNonEmptyString(
  value: unknown,
  name: string,
  options: { allowUndefined?: boolean; trim?: boolean } = {},
): InputValidationResult<string | undefined> {
  if (value === undefined) {
    return options.allowUndefined
      ? { ok: true, value: undefined }
      : { ok: false, message: `${name} is required.` };
  }

  if (typeof value !== "string") {
    return {
      ok: false,
      message: `${name} must be a string.`,
      details: { field: name, received: value },
    };
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: `${name} must be a non-empty string.`,
      details: { field: name, received: value },
    };
  }

  return { ok: true, value: options.trim === false ? value : trimmed };
}

export function validatePositiveInt(
  value: unknown,
  name: string,
  options: { min?: number; max?: number; allowUndefined: true },
): InputValidationResult<number | undefined>;
export function validatePositiveInt(
  value: unknown,
  name: string,
  options?: { min?: number; max?: number; allowUndefined?: false },
): InputValidationResult<number>;
export function validatePositiveInt(
  value: unknown,
  name: string,
  options: { min?: number; max?: number; allowUndefined?: boolean } = {},
): InputValidationResult<number | undefined> {
  if (value === undefined) {
    return options.allowUndefined
      ? { ok: true, value: undefined }
      : { ok: false, message: `${name} is required.` };
  }

  const asNumber =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() && /^-?\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN;

  if (!Number.isFinite(asNumber) || !Number.isInteger(asNumber)) {
    return {
      ok: false,
      message: `${name} must be an integer.`,
      details: { field: name, received: value },
    };
  }

  const min = typeof options.min === "number" ? options.min : 1;
  if (asNumber < min) {
    return {
      ok: false,
      message: `${name} must be >= ${min}.`,
      details: { field: name, received: value, min },
    };
  }

  if (typeof options.max === "number" && asNumber > options.max) {
    return {
      ok: false,
      message: `${name} must be <= ${options.max}.`,
      details: { field: name, received: value, max: options.max },
    };
  }

  return { ok: true, value: asNumber };
}

export type PrintJsonErrorOptions = {
  code?: string;
  hint?: string;
  retryable?: boolean;
  details?: unknown;
  cause?: string;
  recovery?: string[];
  docs?: string;
  exitCode?: number;
  command?: string;
  startedAtMs?: number;
  timestamp?: string;
};

const CM_ERROR_CODE_CATEGORIES: Partial<Record<string, ErrorCategory>> = {
  // Input validation errors (4xx-like)
  [ErrorCode.INVALID_INPUT]: "user_input",
  [ErrorCode.MISSING_REQUIRED]: "user_input",
  [ErrorCode.MISSING_API_KEY]: "llm",
  [ErrorCode.BULLET_NOT_FOUND]: "user_input",
  [ErrorCode.SESSION_NOT_FOUND]: "user_input",

  // Config / playbook errors
  [ErrorCode.PLAYBOOK_NOT_FOUND]: "configuration",
  [ErrorCode.PLAYBOOK_CORRUPT]: "configuration",
  [ErrorCode.CONFIG_INVALID]: "configuration",

  // External service errors
  [ErrorCode.NETWORK_ERROR]: "network",
  [ErrorCode.CASS_NOT_FOUND]: "cass",
  [ErrorCode.CASS_INDEX_STALE]: "cass",
  [ErrorCode.CASS_SEARCH_FAILED]: "cass",
  [ErrorCode.SEMANTIC_SEARCH_UNAVAILABLE]: "configuration",
  [ErrorCode.LLM_API_ERROR]: "llm",
  [ErrorCode.LLM_RATE_LIMITED]: "llm",
  [ErrorCode.LLM_BUDGET_EXCEEDED]: "llm",

  // File system errors
  [ErrorCode.FILE_NOT_FOUND]: "filesystem",
  [ErrorCode.FILE_PERMISSION_DENIED]: "filesystem",
  [ErrorCode.FILE_WRITE_FAILED]: "filesystem",
  [ErrorCode.LOCK_ACQUISITION_FAILED]: "filesystem",
  [ErrorCode.ALREADY_EXISTS]: "user_input",

  // Operational errors
  [ErrorCode.SANITIZATION_FAILED]: "configuration",
  [ErrorCode.VALIDATION_FAILED]: "user_input",
  [ErrorCode.REFLECTION_FAILED]: "internal",
  [ErrorCode.AUDIT_FAILED]: "internal",

  // Generic fallbacks
  [ErrorCode.INTERNAL_ERROR]: "internal",
};

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function inferErrorCause(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const causeValue = (err as any).cause;
  if (!causeValue) return undefined;
  if (causeValue instanceof Error) return causeValue.message;
  if (typeof causeValue === "string") return causeValue;
  try {
    return JSON.stringify(causeValue);
  } catch {
    return String(causeValue);
  }
}

function defaultDocsForCode(code: string): string | undefined {
  switch (code) {
    case ErrorCode.NETWORK_ERROR:
    case ErrorCode.CASS_NOT_FOUND:
    case ErrorCode.CASS_INDEX_STALE:
    case ErrorCode.CASS_SEARCH_FAILED:
    case ErrorCode.SEMANTIC_SEARCH_UNAVAILABLE:
    case ErrorCode.MISSING_API_KEY:
    case ErrorCode.LLM_API_ERROR:
    case ErrorCode.LLM_RATE_LIMITED:
    case ErrorCode.LLM_BUDGET_EXCEEDED:
    case ErrorCode.CONFIG_INVALID:
    case ErrorCode.PLAYBOOK_NOT_FOUND:
    case ErrorCode.PLAYBOOK_CORRUPT:
      return "README.md#-troubleshooting";
    default:
      return undefined;
  }
}

function defaultRecoveryForCategory(category: ErrorCategory, cli: string): string[] {
  switch (category) {
    case "user_input":
      return [
        `Run '${cli} <command> --help' to see expected arguments and flags.`,
        "Fix the input and re-run the command.",
      ];
    case "configuration":
      return [
        `Run '${cli} doctor' to diagnose configuration issues.`,
        `Re-run '${cli} init' if this is a fresh install.`,
        "Fix the configuration and re-run the command.",
      ];
    case "filesystem":
      return [
        "Verify the referenced file paths exist and are readable/writable.",
        "Check permissions for the target directory.",
      ];
    case "network":
      return [
        "Check your network connection and retry.",
        "If the issue persists, try again later.",
      ];
    case "cass":
      return [
        "Ensure `cass` is installed and available on your PATH.",
        "Run `cass health` and `cass index` to verify cass is working.",
      ];
    case "llm":
      return [
        "Verify your LLM provider credentials are set (e.g. OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / OLLAMA_BASE_URL / AWS credentials for Bedrock), or install a CLI tool (claude/codex/gemini) and set provider to 'cli'.",
        "Retry the command, or disable LLM-dependent features if supported.",
      ];
    case "internal":
      return [
        `Re-run with '--verbose' to capture diagnostics.`,
        "If this persists, file a bug report with the command and the verbose output.",
      ];
    default:
      return [
        `Re-run with '--verbose' to capture diagnostics.`,
        "If this persists, file a bug report with the command and the verbose output.",
      ];
  }
}

function defaultRecoveryForCode(code: string, cli: string): string[] | undefined {
  switch (code) {
    case ErrorCode.MISSING_API_KEY:
      return [
        "Set credentials for your chosen provider (OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / OLLAMA_BASE_URL / AWS credentials for Bedrock), or install a CLI tool (claude/codex/gemini) and set provider to 'cli'.",
        "If supported, store the key in config and re-run the command.",
        "Or disable LLM-dependent features (for example, set CASS_MEMORY_LLM=none where supported).",
      ];
    case ErrorCode.BULLET_NOT_FOUND:
      return [
        `Run '${cli} playbook list' to see available rule IDs.`,
        `Use '${cli} similar "<query>"' to search for related rules.`,
        "Double-check the bullet id you provided (example: b-abc123).",
      ];
    case ErrorCode.SESSION_NOT_FOUND:
      return [
        "Verify the session path exists on disk.",
        "If using cass, run `cass search <query>` to locate the session path.",
      ];
    case ErrorCode.PLAYBOOK_NOT_FOUND:
      return [
        `Run '${cli} init' to create the default playbook.`,
        "Or set playbookPath in config.",
      ];
    case ErrorCode.PLAYBOOK_CORRUPT:
      return [
        `Run '${cli} doctor' to identify corruption and backups.`,
        "Restore a known-good playbook backup if available.",
      ];
    case ErrorCode.CONFIG_INVALID:
      return [
        `Run '${cli} doctor' to see exactly what is invalid.`,
        "Fix the config file and re-run the command.",
      ];
    case ErrorCode.CASS_NOT_FOUND:
      return [
        "Install `cass` and ensure it is on your PATH.",
        "Run `cass health` to confirm it works.",
        "If cass is installed elsewhere, set the path in config (cassPath) or your PATH.",
      ];
    case ErrorCode.CASS_INDEX_STALE:
      return ["Run `cass index` to rebuild the session index.", "Then re-run the command."];
    case ErrorCode.SEMANTIC_SEARCH_UNAVAILABLE:
      return [
        "Run a semantic-search command while online once to download/cache the embedding model.",
        "Check config: semanticSearchEnabled must not be false (unset means automatic) and embeddingModel must not be 'none'.",
        "Re-run the command, or use keyword-only mode if available.",
      ];
    case ErrorCode.LLM_RATE_LIMITED:
      return ["Wait briefly and retry.", "Reduce parallel requests if running multiple agents."];
    case ErrorCode.FILE_PERMISSION_DENIED:
      return [
        "Check file permissions for the path being accessed.",
        "Re-run with appropriate permissions.",
      ];
    case ErrorCode.LOCK_ACQUISITION_FAILED:
      return [
        "Another process may be editing the same file. Wait and retry.",
        "If the lock is stale, inspect the lock file and resolve manually.",
      ];
    default:
      return undefined;
  }
}

// An over-limit input is not a crash. The usual case is a global playbook that
// an older cm grew past the default budget, and cm has its own way out of that,
// so point there rather than at a bug report.
function inputLimitRecovery(err: unknown, cli: string): string[] | undefined {
  if (!(err instanceof InputLimitError)) return undefined;
  return [
    `Run '${cli} doctor' to see which file exceeded which limit.`,
    `If it is your global playbook, preview '${cli} playbook repair --recover-limits --dry-run'. It proposes playbookLimits for the global config and leaves the playbook unchanged.`,
    `To move retired rules out of the global playbook, preview '${cli} playbook archive --retired --dry-run'.`,
    "Repository, imported and shared inputs keep fixed limits; reduce or split those inputs.",
  ];
}

export function getExitCodeForError(err: unknown, code?: string): number {
  const category = (code ? CM_ERROR_CODE_CATEGORIES[code] : undefined) ?? categorizeError(err);
  return ERROR_CATEGORY_EXIT_CODES[category] ?? 1;
}

export function buildJsonErrorPayload(
  err: unknown,
  options: PrintJsonErrorOptions = {},
): JsonErrorPayload {
  const cli = getCliName();
  const message = getErrorMessage(err);
  const code = options.code ?? ErrorCode.UNKNOWN_ERROR;
  const category = CM_ERROR_CODE_CATEGORIES[code] ?? categorizeError(err);
  const exitCode = options.exitCode ?? ERROR_CATEGORY_EXIT_CODES[category] ?? 1;
  const recovery =
    (Array.isArray(options.recovery) && options.recovery.length > 0
      ? options.recovery
      : undefined) ??
    inputLimitRecovery(err, cli) ??
    defaultRecoveryForCode(code, cli) ??
    defaultRecoveryForCategory(category, cli);
  const docs = options.docs ?? defaultDocsForCode(code);
  const cause = options.cause ?? inferErrorCause(err);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const command = options.command ?? getCliName();
  const metadata: JsonEnvelopeMetadata = {
    executionMs:
      typeof options.startedAtMs === "number" && Number.isFinite(options.startedAtMs)
        ? Math.max(0, Date.now() - options.startedAtMs)
        : 0,
    version: getVersion(),
  };

  return {
    success: false,
    command,
    timestamp,
    error: {
      message,
      code,
      exitCode,
      recovery,
      ...(cause ? { cause } : {}),
      ...(docs ? { docs } : {}),
      ...(options.hint ? { hint: options.hint } : {}),
      ...(typeof options.retryable === "boolean" ? { retryable: options.retryable } : {}),
      ...(options.details !== undefined ? { details: options.details } : {}),
    },
    metadata,
  };
}

export function printJsonError(err: unknown, options: PrintJsonErrorOptions = {}): void {
  printJson(buildJsonErrorPayload(err, options));
}

export function printHumanErrorPayload(payload: JsonErrorPayload): void {
  const cliName = getCliName();
  console.error(`${chalk.red(`${cliName}: error:`)} ${payload.error.message}`);

  if (payload.error.cause) {
    console.error(chalk.gray(`Cause: ${payload.error.cause}`));
  }

  if (Array.isArray(payload.error.recovery) && payload.error.recovery.length > 0) {
    console.error(chalk.bold("Recovery:"));
    for (const step of payload.error.recovery) {
      console.error(`  - ${step}`);
    }
  }

  if (payload.error.docs) {
    console.error(chalk.gray(`Docs: ${payload.error.docs}`));
  }

  if (payload.error.hint) {
    console.error(chalk.gray(`Hint: ${payload.error.hint}`));
  }
}

export function reportError(
  err: unknown,
  options: PrintJsonErrorOptions & { json?: boolean; format?: string } = {},
): number {
  const payload = buildJsonErrorPayload(err, options);
  if (isJsonOutput(options) || isToonOutput(options)) {
    // Preserve requested structured output mode (JSON or TOON). Errors are rare; if TOON is
    // requested but toon_rust is unavailable, we gracefully fall back to JSON.
    printStructuredOutput(payload, options);
  } else {
    printHumanErrorPayload(payload);
  }
  process.exitCode = payload.error.exitCode;
  return payload.error.exitCode;
}

/**
 * Options for printJsonResult() to handle soft success cases.
 */
export interface JsonResultOptions {
  /** Whether the operation had its intended effect (default: true) */
  effect?: boolean;
  /** Reason explaining why effect is false (required when effect is false) */
  reason?: string;
  warnings?: string[];
  startedAtMs?: number;
  timestamp?: string;
}

/**
 * Print a success JSON response with consistent structure.
 *
 * All JSON responses include `success: true`. For "soft success" cases
 * (command ran but had no effect), set `effect: false` with a reason.
 *
 * @example
 * // Normal success
 * printJsonResult("mark", { bulletId, type, newState });
 * // → { "success": true, "command": "mark", "data": { ... }, "metadata": { ... } }
 *
 * @example
 * // Soft success (ran but no effect)
 * printJsonResult("outcome", { rulesProvided: ["b-123"] }, { effect: false, reason: "No signal strong enough" });
 * // → { "success": true, "command": "outcome", "effect": false, "reason": "...", "data": { ... } }
 */
export function printJsonResult<T>(
  command: string,
  data: T,
  options: JsonResultOptions = {},
): void {
  printJson(buildJsonSuccessPayload(command, data, options));
}

export function buildJsonSuccessPayload<T>(
  command: string,
  data: T,
  options: JsonResultOptions = {},
): JsonSuccessPayload<T> {
  const { effect = true, reason, warnings } = options;
  const timestamp = options.timestamp ?? new Date().toISOString();
  const metadata: JsonEnvelopeMetadata = {
    executionMs:
      typeof options.startedAtMs === "number" && Number.isFinite(options.startedAtMs)
        ? Math.max(0, Date.now() - options.startedAtMs)
        : 0,
    version: getVersion(),
  };

  return {
    success: true,
    command,
    timestamp,
    data,
    metadata,
    ...(Array.isArray(warnings) && warnings.length > 0 ? { warnings } : {}),
    ...(effect === false ? { effect: false as const, reason } : {}),
  };
}

export function printStructuredResult<T>(
  command: string,
  data: T,
  outputOptions?: { json?: boolean; format?: string; stats?: boolean },
  options: JsonResultOptions = {},
): void {
  const payload = buildJsonSuccessPayload(command, data, options);
  printStructuredOutput(payload, outputOptions);
}

// --- String Normalization ---

/**
 * Convert snake_case keys to camelCase.
 * Handles nested objects and arrays recursively.
 * Preserves Date, RegExp, and other special objects unchanged.
 *
 * Useful for normalizing YAML config files which typically use snake_case
 * to JavaScript conventions which use camelCase.
 *
 * @param obj - Object with snake_case keys (or primitive value)
 * @returns Object with camelCase keys (preserves primitives and special objects)
 *
 * @example
 * normalizeYamlKeys({ request_timeout: 30, max_tokens: 100 })
 * // Returns: { requestTimeout: 30, maxTokens: 100 }
 *
 * normalizeYamlKeys({ nested_obj: { inner_key: "value" } })
 * // Returns: { nestedObj: { innerKey: "value" } }
 */
export function normalizeYamlKeys<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => normalizeYamlKeys(item)) as T;
  }

  if (typeof obj === "object") {
    // Preserve special objects (Date, RegExp, Map, Set, etc.)
    if (obj instanceof Date || obj instanceof RegExp || obj instanceof Map || obj instanceof Set) {
      return obj;
    }

    // Only process plain objects
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null && proto !== Object.prototype) {
      return obj;
    }

    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      const camelKey = snakeToCamel(key);
      result[camelKey] = normalizeYamlKeys(value);
    }

    return result as T;
  }

  // Primitives pass through unchanged
  return obj;
}

/**
 * Convert a single snake_case string to camelCase.
 * Preserves leading underscores (convention for private fields).
 *
 * @param str - snake_case string
 * @returns camelCase string
 *
 * @example
 * snakeToCamel("api_key") // "apiKey"
 * snakeToCamel("max_tokens_limit") // "maxTokensLimit"
 * snakeToCamel("_private_field") // "_privateField" (preserves leading _)
 */
export function snakeToCamel(str: string): string {
  if (!str) return str;

  // Handle leading underscores by preserving them
  const leadingUnderscores = str.match(/^_+/)?.[0] || "";
  const rest = str.slice(leadingUnderscores.length);

  const converted = rest.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());

  return leadingUnderscores + converted;
}

/**
 * Convert camelCase keys to snake_case.
 * Inverse of normalizeYamlKeys - useful for writing configs back to YAML.
 * Preserves Date, RegExp, and other special objects unchanged.
 *
 * @param obj - Object with camelCase keys
 * @returns Object with snake_case keys
 *
 * @example
 * camelToSnakeKeys({ requestTimeout: 30, maxTokens: 100 })
 * // Returns: { request_timeout: 30, max_tokens: 100 }
 */
export function camelToSnakeKeys<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => camelToSnakeKeys(item)) as T;
  }

  if (typeof obj === "object") {
    // Preserve special objects (Date, RegExp, Map, Set, etc.)
    if (obj instanceof Date || obj instanceof RegExp || obj instanceof Map || obj instanceof Set) {
      return obj;
    }

    // Only process plain objects
    const proto = Object.getPrototypeOf(obj);
    if (proto !== null && proto !== Object.prototype) {
      return obj;
    }

    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      const snakeKey = camelToSnake(key);
      result[snakeKey] = camelToSnakeKeys(value);
    }

    return result as T;
  }

  return obj;
}

// Alias for backwards compatibility
export const denormalizeYamlKeys = camelToSnakeKeys;

/**
 * Convert a single camelCase string to snake_case.
 * Handles PascalCase correctly (no leading underscore).
 *
 * @example
 * camelToSnake("apiKey") // "api_key"
 * camelToSnake("ApiKey") // "api_key" (not "_api_key")
 * camelToSnake("getHTTPResponse") // "get_h_t_t_p_response"
 */
export function camelToSnake(str: string): string {
  if (!str) return str;

  return str.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`).replace(/^_/, ""); // Remove leading underscore from PascalCase
}

/**
 * Normalize line endings to Unix-style (LF).
 * Handles Windows (CRLF), old Mac (CR), and mixed line endings.
 *
 * Important for:
 * - Cross-platform config file consistency
 * - Git diff cleanliness
 * - Hash consistency across platforms
 *
 * @param text - Input text with potentially mixed line endings
 * @returns Text with all line endings normalized to LF (\n)
 *
 * @example
 * normalizeLineEndings("line1\r\nline2\rline3\n")
 * // Returns: "line1\nline2\nline3\n"
 */
export function normalizeLineEndings(text: string): string {
  if (!text) return text;

  // Replace CRLF first (Windows), then CR (old Mac)
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Normalize line endings to platform-specific style.
 * Use when writing files that should match local conventions.
 *
 * @param text - Input text
 * @param style - Target style: "lf" (Unix), "crlf" (Windows), or "auto" (detect from platform)
 * @returns Text with normalized line endings
 */
export function normalizeLineEndingsTo(
  text: string,
  style: "lf" | "crlf" | "auto" = "auto",
): string {
  if (!text) return text;

  // First normalize to LF
  const normalized = normalizeLineEndings(text);

  // Then convert to target style
  const targetStyle = style === "auto" ? (process.platform === "win32" ? "crlf" : "lf") : style;

  if (targetStyle === "crlf") {
    return normalized.replace(/\n/g, "\r\n");
  }

  return normalized;
}

// --- Context Formatting ---

/**
 * Format a ContextResult as human-readable markdown.
 * Produces portable markdown without ANSI colors for file output, pipes, etc.
 *
 * @param result - The structured ContextResult to format
 * @returns Formatted markdown string ready for display or file output
 *
 * @example
 * const md = formatContextMarkdown(result);
 * console.log(md); // or write to file
 */
export function formatContextMarkdown(result: ContextResult): string {
  const lines: string[] = [];

  // Header
  lines.push("═══════════════════════════════════════════════════════════════");
  lines.push(`CONTEXT FOR: ${result.task}`);
  lines.push("═══════════════════════════════════════════════════════════════");
  lines.push("");

  // Relevant Playbook Rules
  if (result.relevantBullets.length > 0) {
    lines.push(`## RELEVANT PLAYBOOK RULES (${result.relevantBullets.length})`);
    lines.push("");
    for (const bullet of result.relevantBullets) {
      const score = bullet.effectiveScore?.toFixed(1) ?? "N/A";
      lines.push(`**[${bullet.id}]** ${bullet.category}/${bullet.kind} (score: ${score})`);
      lines.push(`  ${truncateSnippet(bullet.content, 300)}`);
      lines.push("");
    }
  } else {
    lines.push("_(No relevant playbook rules found)_");
    lines.push("");
  }

  // Pitfalls to Avoid (Anti-patterns)
  if (result.antiPatterns.length > 0) {
    lines.push(`## ${iconPrefix("warning")}PITFALLS TO AVOID (${result.antiPatterns.length})`);
    lines.push("");
    for (const bullet of result.antiPatterns) {
      lines.push(`**[${bullet.id}]** ${truncateSnippet(bullet.content, 200)}`);
    }
    lines.push("");
  }

  // Historical Context
  if (result.historySnippets.length > 0) {
    lines.push(`## HISTORICAL CONTEXT (${result.historySnippets.length} sessions)`);
    lines.push("");
    // Show up to 5 history items
    const displayed = result.historySnippets.slice(0, 5);
    displayed.forEach((hit, idx) => {
      const agent = hit.agent || "unknown";
      const relTime = hit.timestamp ? formatRelativeTime(hit.timestamp) : "";
      lines.push(
        `${idx + 1}. ${hit.source_path}:${hit.line_number} (${agent}${relTime ? ", " + relTime : ""})`,
      );
      const snippet = truncateSnippet(hit.snippet.replace(/\n/g, " ").trim(), 150);
      lines.push(`   > ${snippet}`);
      lines.push("");
    });
  }

  // Deprecated Warnings
  if (result.deprecatedWarnings.length > 0) {
    lines.push(`## ${iconPrefix("warning")}WARNINGS`);
    lines.push("");
    for (const warning of result.deprecatedWarnings) {
      lines.push(`  • ${warning}`);
    }
    lines.push("");
  }

  // Suggested Searches
  if (result.suggestedCassQueries.length > 0) {
    lines.push("## DIG DEEPER");
    lines.push("");
    for (const query of result.suggestedCassQueries) {
      lines.push(`  ${query}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Truncate snippet text with ellipsis, preserving word boundaries when possible.
 */
function truncateSnippet(text: string, maxLen: number): string {
  if (!text) return "";
  if (text.length <= maxLen) return text;

  // Try to break at sentence boundary
  const sentenceEnd = text.search(/[.!?]/);
  if (sentenceEnd !== -1 && sentenceEnd < maxLen - 3) {
    return text.slice(0, sentenceEnd + 1);
  }

  // Fall back to word boundary truncation
  const truncated = text.slice(0, maxLen);
  const lastSpace = truncated.lastIndexOf(" ");

  if (lastSpace > maxLen * 0.7) {
    return truncated.slice(0, lastSpace) + "...";
  }

  return truncated.slice(0, maxLen - 3) + "...";
}

/**
 * Extended PlaybookBullet type that may include derivedFrom field.
 * Used for extracting reasoning from rule provenance data.
 */
interface BulletWithProvenance {
  reasoning?: string;
  derivedFrom?: {
    sessionPath?: string;
    timestamp?: string;
    keyEvidence?: string[];
    extractedBy?: string;
  };
  sourceSessions?: string[];
  sourceAgents?: string[];
  createdAt?: string;
}

/**
 * Extract reasoning/origin story for why a playbook bullet exists.
 * Provides context about HOW and WHY a rule was created, helping agents
 * understand the origin story and give more weight to the guidance.
 *
 * Priority order:
 * 1. bullet.reasoning (if explicitly set)
 * 2. bullet.derivedFrom.keyEvidence (if derived from session)
 * 3. Fallback: "From {agent} session on {date}" using session metadata
 * 4. Final fallback: "No reasoning available"
 *
 * @param bullet - PlaybookBullet with optional provenance fields
 * @returns Human-readable reasoning string (max 200 chars, truncated with ellipsis)
 *
 * @example
 * // With explicit reasoning
 * extractBulletReasoning({ reasoning: 'JWT expiry caused auth failures' })
 * // Returns: "JWT expiry caused auth failures"
 *
 * // With key evidence
 * extractBulletReasoning({ derivedFrom: { keyEvidence: ['Token refresh was too slow'] } })
 * // Returns: "Token refresh was too slow"
 *
 * // Fallback to session metadata
 * extractBulletReasoning({ sourceAgents: ['claude'], createdAt: '2025-11-15T10:00:00Z' })
 * // Returns: "From claude session on 11/15/2025"
 */
export function extractBulletReasoning(
  bullet: BulletWithProvenance,
  redact: (text: string) => string = text => text,
): string {
  const MAX_LENGTH = 200;
  const provenance = bullet.derivedFrom && typeof bullet.derivedFrom === "object" &&
    !Array.isArray(bullet.derivedFrom) ? bullet.derivedFrom : undefined;

  // 1. Check explicit reasoning field first
  if (bullet.reasoning && bullet.reasoning.trim()) {
    return truncateReasoning(redact(bullet.reasoning.trim()), MAX_LENGTH);
  }

  // 2. Check derivedFrom.keyEvidence
  if (Array.isArray(provenance?.keyEvidence) && provenance.keyEvidence.length > 0) {
    // Join evidence items, take first that fits
    const evidence = provenance.keyEvidence
      .filter((e) => typeof e === "string" && e.trim())
      .map((e) => e.trim());

    if (evidence.length > 0) {
      // If multiple pieces of evidence, join with semicolon
      const combined = evidence.join("; ");
      return truncateReasoning(redact(combined), MAX_LENGTH);
    }
  }

  // 3. Fallback to session metadata
  const agent = bullet.sourceAgents?.[0] ||
    (typeof provenance?.extractedBy === "string" ? provenance.extractedBy : undefined);
  const timestamp = (typeof provenance?.timestamp === "string" ? provenance.timestamp : undefined) ||
    bullet.createdAt;

  if (agent || timestamp) {
    const agentStr = agent || "unknown";
    const dateStr = timestamp ? formatDateShort(timestamp) : "unknown date";
    return redact(`From ${agentStr} session on ${dateStr}`);
  }

  // 4. Final fallback
  return "No reasoning available";
}

/**
 * Truncate reasoning text, preserving first sentence if possible.
 */
function truncateReasoning(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;

  // Try to preserve first sentence
  const sentenceEnd = text.search(/[.!?]/);
  if (sentenceEnd !== -1 && sentenceEnd < maxLen - 3) {
    return text.slice(0, sentenceEnd + 1);
  }

  // Fall back to word boundary truncation
  const truncated = text.slice(0, maxLen);
  const lastSpace = truncated.lastIndexOf(" ");

  if (lastSpace > maxLen * 0.7) {
    return truncated.slice(0, lastSpace) + "...";
  }

  return truncated.slice(0, maxLen - 3) + "...";
}

/**
 * Format a timestamp as a short date string for display.
 */
function formatDateShort(isoDate: string): string {
  try {
    const date = new Date(isoDate);
    if (isNaN(date.getTime())) return "unknown date";

    // Format as M/D/YYYY
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const year = date.getFullYear();
    return `${month}/${day}/${year}`;
  } catch {
    return "unknown date";
  }
}

// --- Inline Feedback Parsing ---

/**
 * Parsed inline feedback from session content.
 * Format: // [cass: helpful|harmful <bulletId>] - reason
 */
export interface InlineFeedback {
  type: "helpful" | "harmful";
  bulletId: string;
  reason?: string;
  lineNumber?: number;
}

/**
 * Regular expression to match inline feedback comments.
 * Matches patterns like:
 * - // [cass: helpful b-8f3a2c] - reason why it helped
 * - // [cass: harmful b-x7k9p1] - reason why it was wrong
 * - # [cass: helpful b-abc123] (Python/shell style)
 * - // [cass: helpful b-mn3ot59c-nny4gb] (full generated IDs contain an internal hyphen)
 * - Block comments: slash-star [cass: harmful b-xyz] star-slash
 */
const INLINE_FEEDBACK_REGEX =
  /(?:\/\/|#|\/\*)\s*\[cass:\s*(helpful|harmful)\s+(b-[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*)\](?:\s*[-:]?\s*(.+?))?(?:\s*\*\/)?$/gm;

/**
 * Parse inline feedback comments from session content.
 *
 * Agents can leave feedback in their code comments using the format:
 * // [cass: helpful b-xyz123] - reason why it helped
 * // [cass: harmful b-xyz123] - reason why it was wrong
 *
 * This function extracts all such feedback from a session's content,
 * which can then be applied during the reflection phase.
 *
 * @param content - The session content to parse (code, logs, etc.)
 * @returns Array of parsed feedback items
 *
 * @example
 * const content = `
 *   // [cass: helpful b-8f3a2c] - this rule saved debugging time
 *   function auth() {
 *     // [cass: harmful b-x7k9p1] - caching advice was wrong
 *   }
 * `;
 * const feedback = parseInlineFeedback(content);
 * // Returns:
 * // [
 * //   { type: "helpful", bulletId: "b-8f3a2c", reason: "this rule saved debugging time" },
 * //   { type: "harmful", bulletId: "b-x7k9p1", reason: "caching advice was wrong" }
 * // ]
 */
export function parseInlineFeedback(content: string): InlineFeedback[] {
  if (!content || typeof content !== "string") {
    return [];
  }

  const feedback: InlineFeedback[] = [];
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Reset regex for each line
    INLINE_FEEDBACK_REGEX.lastIndex = 0;
    const match = INLINE_FEEDBACK_REGEX.exec(line);

    if (match) {
      const [, type, bulletId, reason] = match;

      // Validate bullet ID format
      if (bulletId && /^b-[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/.test(bulletId)) {
        feedback.push({
          type: type as "helpful" | "harmful",
          bulletId,
          reason: reason?.trim() || undefined,
          lineNumber: i + 1,
        });
      }
    }
  }

  return feedback;
}

/**
 * Convert parsed inline feedback to playbook deltas.
 *
 * @param feedback - Array of parsed feedback items
 * @param sessionPath - Path to the source session for provenance
 * @returns Array of playbook deltas ready for curation
 */
export function inlineFeedbackToDeltas(
  feedback: InlineFeedback[],
  sessionPath: string,
): Array<Extract<PlaybookDelta, { type: "helpful" | "harmful" }>> {
  // The free-text reason goes in `context`; a harmful delta's `reason` is the
  // HarmfulReason enum, which inline comments do not carry ("other").
  return feedback.map(
    (f): Extract<PlaybookDelta, { type: "helpful" | "harmful" }> =>
      f.type === "harmful"
        ? {
            type: "harmful",
            bulletId: f.bulletId,
            sourceSession: sessionPath,
            reason: "other",
            ...(f.reason ? { context: f.reason } : {}),
          }
        : {
            type: "helpful",
            bulletId: f.bulletId,
            sourceSession: sessionPath,
            ...(f.reason ? { context: f.reason } : {}),
          },
  );
}
// --- Graceful Shutdown ---

let shutdownInProgress = false;
const shutdownHandlers: Array<() => void | Promise<void>> = [];
let globalAbortController = new AbortController();

export class AbortError extends Error {
  readonly reason: unknown;

  constructor(message = "Operation aborted", reason?: unknown) {
    super(message);
    this.name = "AbortError";
    this.reason = reason ?? message;
  }
}

export function isShutdownInProgress(): boolean {
  return shutdownInProgress;
}

export function onShutdown(handler: () => void | Promise<void>): () => void {
  shutdownHandlers.push(handler);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const idx = shutdownHandlers.indexOf(handler);
    if (idx !== -1) shutdownHandlers.splice(idx, 1);
  };
}

export function getAbortSignal(): AbortSignal {
  return globalAbortController.signal;
}

export function checkAbort(): void {
  if (globalAbortController.signal.aborted) {
    const reason = (globalAbortController.signal as any).reason;
    throw new AbortError(typeof reason === "string" ? reason : "Operation cancelled");
  }
}

export function isAborted(): boolean {
  return globalAbortController.signal.aborted;
}

export function requestAbort(reason?: string): void {
  const msg = typeof reason === "string" && reason.trim() ? reason : "Operation cancelled";
  globalAbortController.abort(msg);
}

export function resetAbort(): void {
  globalAbortController = new AbortController();
}

export function createTimeoutSignal(timeoutMs: number): AbortSignal {
  return AbortSignal.timeout(timeoutMs);
}

export function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  return AbortSignal.any(signals);
}

export async function withAbortCheck<T>(
  operation: () => Promise<T>,
  checkIntervalMs?: number,
): Promise<T> {
  checkAbort();
  // checkIntervalMs is deprecated/unused as we cannot interrupt promises externally
  const result = await operation();
  checkAbort();
  return result;
}

export async function withAbortableSequence<T, R>(
  items: T[],
  processor: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i++) {
    checkAbort();
    results.push(await processor(items[i], i));
  }
  return results;
}

let gracefulShutdownSetup = false;

export function setupGracefulShutdown(): void {
  if (gracefulShutdownSetup) return;
  gracefulShutdownSetup = true;

  const handleSignal = (signal: NodeJS.Signals) => {
    if (shutdownInProgress) return;
    shutdownInProgress = true;
    requestAbort(`Operation cancelled (${signal})`);

    void (async () => {
      for (const handler of [...shutdownHandlers]) {
        try {
          await handler();
        } catch {}
      }
      try {
        const { releaseAllLocks } = await import("./lock.js");
        await releaseAllLocks();
      } catch {}
      const code = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1;
      process.exit(code);
    })();
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
}
