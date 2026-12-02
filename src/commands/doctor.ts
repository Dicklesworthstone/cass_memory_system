import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import chalk from "chalk";
import yaml from "yaml";
import { cassAvailable, cassNeedsIndex, cassSearch, cassStats, safeCassSearch } from "../cass.js";
import {
  DEFAULT_CONFIG,
  loadConfig,
  patchGlobalConfig,
  resolvePlaybookInputLimits,
  resolveTrustedPlaybookPolicy,
} from "../config.js";
import {
  CONFIG_INPUT_LIMITS,
  InputLimitError,
  measureInputUsage,
  parseJsonInput,
  parseYamlInput,
  PLAYBOOK_INPUT_LIMITS,
  readBoundedFile,
} from "../input-limits.js";
import {
  getAvailableProviders,
  isCliAvailable,
  isLLMAvailable,
  resolveCliCommand,
  resolveOllamaBaseUrl,
  validateApiKey,
} from "../llm.js";
import { withLock } from "../lock.js";
import { formatCheckStatusBadge, formatSafetyBadge, icon, iconPrefix } from "../output.js";
import { findBulletConflicts } from "../curate.js";
import { createEmptyPlaybook, getRetiredPlaybookArchiveCounts, loadMergedPlaybookWithSources, loadPlaybook, savePlaybook } from "../playbook.js";
import { isCmSubprocessTranscriptPath } from "../subprocess-tag.js";
import { GUARD_SCRIPT_NAME, type GuardScope, inspectGuardHooks, resolveUserClaudeDir } from "./guard.js";
import { getAutoReflectStatus, HOOK_AGENTS, type HookAgent } from "./hook.js";
import { createProgress, type ProgressReporter } from "../progress.js";
import { compileExtraPatterns, SECRET_PATTERNS } from "../sanitize.js";
import {
  resetSemanticResolutionCache,
  resolveSemanticEnabled,
  warmupEmbeddings,
} from "../semantic.js";
import { loadTraumas } from "../trauma.js";
import { type Config, ErrorCode, type Playbook } from "../types.js";
import {
  atomicWrite,
  checkAbort,
  ensureRepoStructure,
  expandPath,
  fileExists,
  getCliName,
  getVersion,
  handlePermissionError,
  isJsonOutput,
  isPermissionError,
  isToonOutput,
  error as logError,
  printStructuredResult,
  type ResolvedConfigFile,
  reportError,
  resolveGlobalConfigFile,
  resolveGlobalDir,
  resolveRepoDir,
  validateOneOf,
} from "../utils.js";

type CheckStatus = "pass" | "warn" | "fail";
type OverallStatus = "healthy" | "degraded" | "unhealthy";
type PatternMatch = { pattern: string; sample: string; replacement: string; suggestion?: string };
type ActionUrgency = "high" | "medium" | "low";

/**
 * Represents an issue that can be automatically fixed.
 */
export interface FixableIssue {
  /** Unique identifier for the issue */
  id: string;
  /** Human-readable description of the issue */
  description: string;
  /** Category of the issue (e.g., "storage", "config") */
  category: string;
  /** Severity: warn = degraded but functional, fail = blocking */
  severity: "warn" | "fail";
  /** Function to apply the fix */
  fix: () => Promise<void>;
  /** Safety level for auto-apply decisions */
  safety: "safe" | "cautious" | "manual";
  /** Explicit operator commands for fixes that must never be auto-applied. */
  howToFix?: string[];
}

/**
 * Result of applying fixes.
 */
export interface FixResult {
  id: string;
  success: boolean;
  message: string;
}

/**
 * Options for applyFixes function.
 */
export interface ApplyFixesOptions {
  /** If true, prompt user for confirmation */
  interactive?: boolean;
  /** If true, only show what would be fixed without applying */
  dryRun?: boolean;
  /** If true, apply even cautious fixes without prompting */
  force?: boolean;
  /** If true, suppress console output (JSON-safe) */
  quiet?: boolean;
}

export interface HealthCheck {
  category: string;
  item: string;
  status: CheckStatus;
  message: string;
  details?: unknown;
}

type FixableIssueSummary = {
  id: string;
  description: string;
  category: string;
  severity: "warn" | "fail";
  safety: "safe" | "cautious" | "manual";
  howToFix?: string[];
};

type RecommendedAction = {
  label: string;
  command?: string;
  reason: string;
  urgency: ActionUrgency;
};

type FixPlan = {
  enabled: boolean;
  dryRun: boolean;
  interactive: boolean;
  force: boolean;
  wouldApply: string[];
  wouldSkip: Array<{ id: string; reason: string }>;
};

type ConfigFileValidation = { valid: true } | { valid: false; error: string; limitExceeded?: boolean };

/**
 * Syntax-level validation of a config file in its own format (JSON or YAML).
 * Schema validation happens separately via loadConfig().
 */
async function validateConfigFile(file: ResolvedConfigFile): Promise<ConfigFileValidation> {
  try {
    const raw = await readBoundedFile(file.path, CONFIG_INPUT_LIMITS.maxBytes);
    const parsed: unknown = file.format === "yaml"
      ? parseYamlInput(raw, CONFIG_INPUT_LIMITS, file.path)
      : parseJsonInput(raw, CONFIG_INPUT_LIMITS, file.path);
    // An empty YAML file parses to null and is treated as "no overrides".
    if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
      return { valid: false, error: "top-level value must be an object" };
    }
    return { valid: true };
  } catch (err: any) {
    return {
      valid: false,
      error: err?.message || String(err),
      limitExceeded: err instanceof InputLimitError,
    };
  }
}

async function validateGuardParseable(
  guardPath: string,
): Promise<{ ok: boolean; reason?: string }> {
  // Prefer python3 (installer uses #!/usr/bin/env python3), fall back to python.
  const { spawnSync } = await import("node:child_process");
  for (const interp of ["python3", "python"]) {
    const r = spawnSync(
      interp,
      ["-c", `import ast,sys; ast.parse(open(sys.argv[1],encoding='utf-8').read())`, guardPath],
      { encoding: "utf-8", timeout: 5000 },
    );
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") {
      continue; // Try next interpreter.
    }
    if (r.status === 0) {
      return { ok: true };
    }
    const stderr = (r.stderr || "").trim();
    const firstLine = stderr.split("\n").pop() || "unknown parse error";
    return { ok: false, reason: firstLine };
  }
  // No Python available — cannot verify. Treat as ok so this check never
  // fails on a Python-less host; the presence check above already passed.
  return { ok: true };
}

async function getPlaybookSchemaVersion(
  playbookPath: string,
  options: { untrusted?: boolean } = {},
): Promise<{ version: number | null; playbook?: Playbook; error?: string; limitExceeded?: boolean }> {
  try {
    const playbook = await loadPlaybook(playbookPath, options);
    return { version: playbook.schema_version, playbook };
  } catch (err: any) {
    return { version: null, error: err?.message || String(err), limitExceeded: err instanceof InputLimitError };
  }
}

function playbookRepairPreviewCommand(filePath: string): string {
  const quotedPath = `'${filePath.replace(/'/g, "'\\''")}'`;
  return `${getCliName()} playbook repair --strip-embeddings --file ${quotedPath} --dry-run`;
}

async function playbookLimitRecoveryPreviewCommand(filePath: string): Promise<string | undefined> {
  try {
    const policy = await resolveTrustedPlaybookPolicy();
    if (!policy.trusted || path.resolve(expandPath(filePath)) !== policy.path) return undefined;
    const quotedPath = `'${filePath.replace(/'/g, "'\\''")}'`;
    return `${getCliName()} playbook repair --recover-limits --file ${quotedPath} --dry-run`;
  } catch {
    // Broken configuration is diagnosed separately and cannot confer trust.
    return undefined;
  }
}

async function doctorGlobalPlaybookPath(): Promise<string> {
  try {
    return (await resolveTrustedPlaybookPolicy()).path;
  } catch {
    return path.join(resolveGlobalDir(), "playbook.yaml");
  }
}

async function checkPlaybookSize(filePath: string): Promise<HealthCheck | null> {
  try {
    const limits = await resolvePlaybookInputLimits(filePath);
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size < limits.maxBytes * 0.9) return null;
    const oversized = stat.size > limits.maxBytes;
    const repairPreviewCommand = playbookRepairPreviewCommand(filePath);
    const limitRecoveryPreviewCommand = await playbookLimitRecoveryPreviewCommand(filePath);
    return {
      category: "Playbook",
      item: "Playbook size",
      status: oversized ? "fail" : "warn",
      message: `${stat.size} bytes ${oversized ? "exceeds" : "is near"} the ${limits.maxBytes}-byte input limit. ` +
        (limitRecoveryPreviewCommand
          ? `Preview bounded trusted-local recovery: ${limitRecoveryPreviewCommand}`
          : `If this is a trusted legacy playbook with inline embeddings, preview recovery: ${repairPreviewCommand}`),
      details: {
        path: filePath,
        sizeBytes: stat.size,
        maxBytes: limits.maxBytes,
        repairPreviewCommand,
        ...(limitRecoveryPreviewCommand ? { limitRecoveryPreviewCommand } : {}),
      },
    };
  } catch {
    // Missing/inaccessible files are reported by the existing storage/load checks.
    return null;
  }
}

/** Reuse the successful schema load; capacity diagnostics must not reparse YAML. */
async function checkPlaybookCapacity(
  filePath: string,
  playbook: Playbook,
  options: { untrusted?: boolean } = {},
): Promise<HealthCheck | null> {
  const limits = await resolvePlaybookInputLimits(filePath, options);
  const usage = measureInputUsage(playbook, limits, filePath);
  const pressures: Array<{ resource: "maxNodes" | "maxArrayLength" | "maxBytes"; used: number; limit: number }> = [];
  if (usage.nodes >= limits.maxNodes * 0.9) {
    pressures.push({ resource: "maxNodes", used: usage.nodes, limit: limits.maxNodes });
  }
  if (usage.maxArrayLength >= limits.maxArrayLength * 0.9) {
    pressures.push({ resource: "maxArrayLength", used: usage.maxArrayLength, limit: limits.maxArrayLength });
  }
  if (usage.expandedTextBytes >= limits.maxBytes * 0.9) {
    pressures.push({ resource: "maxBytes", used: usage.expandedTextBytes, limit: limits.maxBytes });
  }
  if (pressures.length === 0) return null;

  const trustedLocal = !options.untrusted && limits !== PLAYBOOK_INPUT_LIMITS;
  const { eligibleBulletCount: retiredArchivableBulletCount } = getRetiredPlaybookArchiveCounts(playbook);
  const limitRecoveryPreviewCommand = trustedLocal
    ? await playbookLimitRecoveryPreviewCommand(filePath) : undefined;
  const quotedPath = `'${filePath.replace(/'/g, "'\\''")}'`;
  const archivePreviewCommand = trustedLocal && retiredArchivableBulletCount > 0
    ? `${getCliName()} playbook archive --retired --file ${quotedPath} --dry-run` : undefined;
  const summary = pressures.map(pressure => {
    const label = pressure.resource === "maxNodes" ? "expanded values"
      : pressure.resource === "maxArrayLength" ? "largest array length" : "expanded text bytes";
    return `${label}: ${pressure.used}/${pressure.limit} (${Math.round(pressure.used / pressure.limit * 100)}%)`;
  }).join("; ");
  return {
    category: "Playbook",
    item: "Playbook capacity",
    status: "warn",
    message: `Playbook is near its selected resource limits (${summary}). `
      + (trustedLocal
        ? "Review local playbookLimits before further reflection. "
          + (archivePreviewCommand ? `Preview archiving ${retiredArchivableBulletCount} unpinned retired rule(s): ${archivePreviewCommand}. ` : "")
          + "Doctor does not archive rules or change limits automatically."
        : "Review this repository playbook before adding more state; repository parsing limits remain fixed."),
    details: {
      path: filePath,
      trustedLocal,
      usage,
      limits,
      warningThreshold: 0.9,
      pressures,
      ...(trustedLocal ? { retiredArchivableBulletCount } : {}),
      ...(limitRecoveryPreviewCommand ? { limitRecoveryPreviewCommand } : {}),
      ...(archivePreviewCommand ? { archivePreviewCommand } : {}),
    },
  };
}

function computeOverallStatus(checks: HealthCheck[]): OverallStatus {
  let overallStatus: OverallStatus = "healthy";
  for (const check of checks) {
    overallStatus = nextOverallStatus(overallStatus, check.status);
  }
  return overallStatus;
}

function summarizeFixableIssue(issue: FixableIssue): FixableIssueSummary {
  const cli = getCliName();
  const howToFix = issue.howToFix ?? (
    issue.safety === "cautious"
      ? [`${cli} doctor --fix --force --no-interactive`]
      : issue.safety === "manual"
        ? undefined
        : [`${cli} doctor --fix --no-interactive`]);

  return {
    id: issue.id,
    description: issue.description,
    category: issue.category,
    severity: issue.severity,
    safety: issue.safety,
    howToFix,
  };
}

function buildFixPlan(
  issues: FixableIssueSummary[],
  options: { fix: boolean; dryRun: boolean; interactive: boolean; force: boolean },
): FixPlan {
  if (!options.fix && !options.dryRun) {
    return {
      enabled: false,
      dryRun: options.dryRun,
      interactive: options.interactive,
      force: options.force,
      wouldApply: [],
      wouldSkip: [],
    };
  }

  const wouldApply: string[] = [];
  const wouldSkip: Array<{ id: string; reason: string }> = [];

  for (const issue of issues) {
    if (issue.safety === "manual") {
      wouldSkip.push({ id: issue.id, reason: "manual fix required" });
      continue;
    }
    if (issue.safety === "cautious" && !options.force) {
      wouldSkip.push({ id: issue.id, reason: "requires --force" });
      continue;
    }
    wouldApply.push(issue.id);
  }

  return {
    enabled: true,
    dryRun: options.dryRun,
    interactive: options.interactive,
    force: options.force,
    wouldApply,
    wouldSkip,
  };
}

function uniqRecommendedActions(actions: RecommendedAction[]): RecommendedAction[] {
  const seen = new Set<string>();
  const out: RecommendedAction[] = [];
  for (const a of actions) {
    const key = `${a.label}::${a.command || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

function buildRecommendedActions(params: {
  overallStatus: OverallStatus;
  checks: HealthCheck[];
  fixableIssues: FixableIssueSummary[];
  options: { fix: boolean; dryRun: boolean; force: boolean };
}): RecommendedAction[] {
  const cli = getCliName();
  const actions: RecommendedAction[] = [];

  for (const check of params.checks) {
    const details = check.details as {
      repairPreviewCommand?: string;
      limitRecoveryPreviewCommand?: string;
      archivePreviewCommand?: string;
    } | undefined;
    if (details?.archivePreviewCommand) {
      actions.push({
        label: "Preview a lossless archive of unpinned retired rules",
        command: details.archivePreviewCommand,
        reason: "An explicit archive preserves a verified complete original snapshot before moving unpinned retired/deprecated rules out of active storage. Candidate rules, pinned rules, and feedback history are preserved. Doctor never performs this operation automatically.",
        urgency: check.status === "fail" ? "high" : "medium",
      });
    }
    if (details?.limitRecoveryPreviewCommand) {
      actions.push({
        label: "Preview bounded trusted-local playbook limit recovery",
        command: details.limitRecoveryPreviewCommand,
        reason: "Validates the entire trusted global playbook under fixed recovery ceilings and proposes local configuration limits when needed for loading. Applying it leaves every playbook byte unchanged. Doctor never raises parsing limits automatically.",
        urgency: check.status === "fail" ? "high" : "medium",
      });
    }
    if (details?.repairPreviewCommand) {
      actions.push({
        label: "Preview removal of derived inline playbook embeddings",
        command: details.repairPreviewCommand,
        reason: "For a trusted local playbook, this verifies preservation and normal input limits. Re-run without --dry-run to apply with a verified backup. Doctor does not apply this migration automatically.",
        urgency: check.status === "fail" ? "high" : "medium",
      });
    }
  }

  const cassCheck = params.checks.find((c) => c.item === "cass");
  if (cassCheck?.status === "fail") {
    actions.push({
      label: "Install cass (enables history)",
      command: "cargo install coding-agent-search",
      reason: "cass is required for cross-agent history snippets and validation evidence.",
      urgency: "high",
    });
  } else if (cassCheck?.status === "warn") {
    actions.push({
      label: "Rebuild the cass lexical index",
      command: "cass index --full",
      reason:
        "cass binary is present but its lexical index is unavailable, so history search is degraded.",
      urgency: "medium",
    });
    actions.push({
      label: "If recovery needs a source build: install rustup + nightly first",
      command: "rustup toolchain install nightly",
      reason:
        "cass's .cargo/config.toml unconditionally passes the nightly-only '-Z threads' rustflag, so building cass from source requires a rustup-managed nightly toolchain. A non-rustup Rust (e.g. Homebrew) fails before compilation with \"the option `Z` is only accepted on the nightly compiler\".",
      urgency: "low",
    });
  }

  const globalStorage = params.checks.find(
    (c) => c.category === "Global Storage (~/.cass-memory)" && c.item === "Structure",
  );
  if (globalStorage?.status === "warn") {
    actions.push({
      label: "Initialize global storage",
      command: `${cli} init`,
      reason: "Global config/playbook/diary is required for normal operation.",
      urgency: "high",
    });
  }

  const llmCheck = params.checks.find((c) => c.category === "LLM Configuration");
  if (llmCheck?.status === "warn") {
    actions.push({
      label: "Configure an LLM API key (optional)",
      command:
        'export ANTHROPIC_API_KEY="..."  # or OPENAI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / OLLAMA_BASE_URL / install claude CLI',
      reason:
        "Enables AI-powered reflection. The CLI works fully without it. For local LLMs, use Ollama. If you have Claude Code or similar installed, set provider to 'cli'.",
      urgency: "low",
    });
  }

  const semanticCheck = params.checks.find(
    (c) => c.category === "Semantic Search" && c.item === "Status",
  );
  if (semanticCheck?.status === "warn") {
    const semanticDetails = semanticCheck.details as
      | { configPath?: string; posture?: string }
      | undefined;
    const configPath = semanticDetails?.configPath ?? "~/.cass-memory/config.json";
    const why =
      semanticDetails?.posture === "explicit-off"
        ? `Search is keyword-only because "semanticSearchEnabled": false is set in ${configPath}.`
        : `Search is keyword-only until the embedding backend can run offline; with the key unset it ` +
          `switches on by itself as soon as it can.`;
    actions.push({
      label: "Enable semantic search (optional, recommended)",
      command: `${cli} doctor --fix`,
      reason:
        `${why} The fix verifies the embedding backend first (the local model is a one-time ~23 MB ` +
        `download) and only then writes "semanticSearchEnabled": true to ${configPath}, pinning it on; ` +
        `you can also set it there by hand.`,
      urgency: "low",
    });
  }

  const conflictCheck = params.checks.find(
    (c) => c.category === "Memory Quality" && c.item === "Conflicting rules",
  );
  if (conflictCheck?.status === "warn") {
    actions.push({
      label: "Review opposing rule instructions",
      command: `${cli} playbook conflicts`,
      reason: "Directly opposing instructions were detected. Check their scope before changing either rule.",
      urgency: "medium",
    });
  }

  const pollutionCheck = params.checks.find(
    (c) => c.category === "Memory Quality" && c.item === "Self-generated feedback",
  );
  if (pollutionCheck?.status === "warn") {
    actions.push({
      label: "Remove feedback learned from cm's own LLM calls",
      command: `${cli} playbook scrub --cm-subprocess-calls --dry-run`,
      reason:
        "Those events inflate rules that no real session supported; drop --dry-run to apply (playbooks are backed up first).",
      urgency: "medium",
    });
  }

  const autoReflectCheck = params.checks.find(
    (c) => c.category === "Memory Quality" && c.item === "Auto-reflection",
  );
  if (autoReflectCheck && (autoReflectCheck.details as any)?.installed === false) {
    const missing: string[] = (autoReflectCheck.details as any)?.missingAgents ?? ["claude"];
    actions.push({
      label: "Learn from every finished session automatically (optional)",
      command: missing
        .map((a) => `${cli} hook install${a === "claude" ? "" : ` --agent ${a}`}`)
        .join(" && "),
      reason: "Installs a SessionEnd hook that runs reflect on each finished session in the background.",
      urgency: "low",
    });
  }

  const repoCheck = params.checks.find(
    (c) => c.category === "Repo .cass/ Structure" && c.item === "Structure",
  );
  if (repoCheck?.status === "warn") {
    actions.push({
      label: "Initialize repo-level memory (optional)",
      command: `${cli} init --repo`,
      reason: "Repo-level playbook/blocked list enables shared project memory.",
      urgency: "low",
    });
  }

  if (params.fixableIssues.length > 0 && !params.options.fix) {
    actions.push({
      label: "Apply safe auto-fixes",
      command: `${cli} doctor --fix --no-interactive`,
      reason: "Fixes missing files/dirs and other safe issues.",
      urgency: params.overallStatus === "healthy" ? "low" : "medium",
    });
  }

  if (params.options.fix && params.options.dryRun) {
    actions.push({
      label: "Apply fixes for real (after reviewing the plan)",
      command: params.options.force
        ? `${cli} doctor --fix --force --no-interactive`
        : `${cli} doctor --fix --no-interactive`,
      reason: "Dry-run mode does not modify files.",
      urgency: "medium",
    });
  }

  const byUrgency: Record<ActionUrgency, number> = { high: 0, medium: 1, low: 2 };
  return uniqRecommendedActions(actions).sort(
    (a, b) => byUrgency[a.urgency] - byUrgency[b.urgency],
  );
}

async function computeDoctorChecks(
  config: Config,
  options: { configLoadError?: unknown } = {},
): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];

  // 1) cass integration — distinguish three states:
  //    a) CASS binary missing
  //    b) binary present but lexical index unavailable
  //    c) binary present and healthy
  const cassOk = cassAvailable(config.cassPath);
  if (!cassOk) {
    checks.push({
      category: "Cass Integration",
      item: "cass",
      status: "fail",
      message: "CASS binary missing (cass CLI not found)",
    });
  } else {
    const indexUnavailable = cassNeedsIndex(config.cassPath);
    checks.push({
      category: "Cass Integration",
      item: "cass",
      status: indexUnavailable ? "warn" : "pass",
      message: indexUnavailable
        ? "cass binary present, but lexical index unavailable (history search degraded)"
        : "cass CLI found",
      details: await cassStats(config.cassPath),
    });
  }

  // 2) Global Storage
  const globalDir = resolveGlobalDir();
  const globalPlaybookPath = await doctorGlobalPlaybookPath();
  const globalPlaybookExists = await fileExists(globalPlaybookPath);
  // The global config may be config.json, config.yaml or config.yml (#75).
  const globalConfigFile = await resolveGlobalConfigFile();
  const globalConfigExists = globalConfigFile.exists;
  const globalConfigName = path.basename(globalConfigFile.path);
  const globalDiaryExists = await fileExists(path.join(globalDir, "diary"));

  const missingGlobal: string[] = [];
  if (!globalPlaybookExists) missingGlobal.push("playbook.yaml");
  if (!globalConfigExists) missingGlobal.push("config.json");
  if (!globalDiaryExists) missingGlobal.push("diary/");

  checks.push({
    category: "Global Storage (~/.cass-memory)",
    item: "Structure",
    status: missingGlobal.length === 0 ? "pass" : "warn",
    message:
      missingGlobal.length === 0
        ? "All global files found"
        : `Missing: ${missingGlobal.join(", ")}`,
  });

  // 2.5) Global config validity
  const globalConfigPath = globalConfigFile.path;
  const globalConfigFormat = globalConfigFile.format.toUpperCase();
  if (globalConfigExists) {
    if (options.configLoadError) {
      const message =
        options.configLoadError instanceof Error
          ? options.configLoadError.message
          : String(options.configLoadError);
      checks.push({
        category: "Configuration",
        item: globalConfigName,
        status: "fail",
        message: `Config validation failed: ${message}`,
        details: { path: globalConfigPath },
      });
    } else {
      const validation = await validateConfigFile(globalConfigFile);
      checks.push({
        category: "Configuration",
        item: globalConfigName,
        status: validation.valid ? "pass" : "fail",
        message: validation.valid
          ? `Global ${globalConfigName} is valid ${globalConfigFormat}`
          : `Global ${globalConfigName} is invalid ${globalConfigFormat}: ${validation.error}`,
        details: validation.valid
          ? { path: globalConfigPath }
          : { path: globalConfigPath, error: validation.error },
      });
    }

    // A second config file next to the active one is silently ignored by the
    // loader (JSON wins) — the exact confusion behind #75, so surface it.
    for (const ignored of globalConfigFile.shadowed) {
      checks.push({
        category: "Configuration",
        item: path.basename(ignored),
        status: "warn",
        message: `Ignored: ${globalConfigName} in the same directory takes precedence. Merge it into ${globalConfigName} or remove it.`,
        details: { path: ignored, activeConfig: globalConfigPath },
      });
    }
  }

  // 2.6) Global playbook schema version
  if (globalPlaybookExists) {
    const schema = await getPlaybookSchemaVersion(globalPlaybookPath);
    if (typeof schema.error === "string") {
      checks.push({
        category: "Playbook",
        item: "Global playbook.yaml",
        status: "fail",
        message: schema.limitExceeded
          ? `Playbook exceeds an input limit: ${schema.error}`
          : `Playbook is invalid: ${schema.error}`,
        details: {
          path: globalPlaybookPath,
          ...(schema.limitExceeded ? { repairPreviewCommand: playbookRepairPreviewCommand(globalPlaybookPath) } : {}),
          ...(schema.limitExceeded ? { limitRecoveryPreviewCommand: await playbookLimitRecoveryPreviewCommand(globalPlaybookPath) } : {}),
        },
      });
    } else if ((schema.version ?? 2) < 2) {
      checks.push({
        category: "Playbook",
        item: "Global playbook.yaml",
        status: "warn",
        message: `Outdated schema_version=${schema.version}. Run \`${getCliName()} doctor --fix\` to migrate.`,
        details: { path: globalPlaybookPath, schemaVersion: schema.version },
      });
    } else {
      checks.push({
        category: "Playbook",
        item: "Global playbook.yaml",
        status: "pass",
        message: `Schema version ${schema.version}`,
        details: { path: globalPlaybookPath, schemaVersion: schema.version },
      });
    }
    if (schema.playbook) {
      const capacity = await checkPlaybookCapacity(globalPlaybookPath, schema.playbook);
      if (capacity) checks.push(capacity);
    }
  }

  // 3) LLM config (optional - system works without it via graceful degradation)
  const availableProviders = getAvailableProviders(config);
  // Ollama and Bedrock are available when explicitly configured even without
  // standard env vars — Ollama defaults to localhost, Bedrock uses IAM roles.
  const usesImplicitAuth = config.provider === "ollama" || config.provider === "bedrock";
  const configuredProviderAvailable = config.provider === "cli"
    ? isCliAvailable(config.cliCommand)
    : isLLMAvailable(config.provider) || !!config.apiKey?.trim() || usesImplicitAuth;

  let llmMessage: string;
  let llmStatus: CheckStatus = "warn";

  if (configuredProviderAvailable) {
    llmStatus = "pass";
    if (config.provider === "ollama") {
      const baseUrl = resolveOllamaBaseUrl(config.ollamaBaseUrl);
      llmMessage = `Provider: ollama (${baseUrl})`;
    } else {
      llmMessage = `Provider: ${config.provider} (ready)`;
    }
  } else if (config.provider === "cli") {
    llmMessage = "Provider: cli — CLI executable not found. Configure cliCommand or install the selected tool; requests remain on the explicit CLI provider.";
  } else if (config.baseUrl?.trim()) {
    llmMessage = `Provider: ${config.provider} — credentials missing for the configured custom endpoint. Configure this provider's credentials; requests remain on that endpoint.`;
  } else if (availableProviders.length > 0) {
    llmStatus = "pass";
    llmMessage = `Provider: ${config.provider} not configured, but ${availableProviders.join(", ")} available (will auto-fallback)`;
  } else {
    llmMessage = `No API keys set (optional - set ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, OLLAMA_BASE_URL, AWS credentials, or install a CLI tool like claude/codex/gemini for AI-powered reflection)`;
  }

  checks.push({
    category: "LLM Configuration",
    item: "Provider",
    status: llmStatus,
    message: llmMessage,
    details: { configuredProvider: config.provider, availableProviders },
  });

  // 3.5) Semantic search posture (#75). `semanticSearchEnabled` is tri-state:
  // true/false are explicit and always win, unset means "on as soon as the
  // configured backend can embed offline". Report which of those five states
  // this machine is actually in, and name the file that controls it.
  {
    const semantic = await resolveSemanticEnabled(config);
    const semanticDetails = {
      semanticSearchEnabled: config.semanticSearchEnabled,
      posture: semantic.posture,
      embeddingBackend: config.embeddingBackend,
      embeddingModel: config.embeddingModel,
      configPath: globalConfigPath,
    };
    if (semantic.posture === "auto-on") {
      checks.push({
        category: "Semantic Search",
        item: "Status",
        status: "pass",
        message:
          `Enabled automatically — ${config.embeddingBackend} backend is ready offline ` +
          `(model ${semantic.model}). Set semanticSearchEnabled: false to force keyword-only.`,
        details: semanticDetails,
      });
    } else if (semantic.enabled) {
      checks.push({
        category: "Semantic Search",
        item: "Status",
        status: "pass",
        message: `Enabled explicitly in config (${config.embeddingBackend} backend, model ${semantic.model})`,
        details: semanticDetails,
      });
    } else if (semantic.posture === "model-none") {
      // Explicitly opted out via embeddingModel: "none" — respected, not nagged.
      checks.push({
        category: "Semantic Search",
        item: "Status",
        status: "pass",
        message: "Disabled explicitly (embeddingModel: none)",
        details: semanticDetails,
      });
    } else if (semantic.posture === "explicit-off") {
      checks.push({
        category: "Semantic Search",
        item: "Status",
        status: "warn",
        message:
          `Disabled by semanticSearchEnabled: false — context/similar use keyword-only search. ` +
          `Remove that key to let it turn on automatically once the backend is ready. ${semantic.enableHint}`,
        details: semanticDetails,
      });
    } else {
      checks.push({
        category: "Semantic Search",
        item: "Status",
        status: "warn",
        message:
          `Automatic, but not active yet — context/similar use keyword-only search until the ` +
          `${config.embeddingBackend} backend is ready. ${semantic.enableHint}`,
        details: semanticDetails,
      });
    }
  }

  // 4) Repo-level .cass/ structure (if in a git repo)
  const cassDir = await resolveRepoDir();
  if (cassDir) {
    const repoPlaybookExists = await fileExists(path.join(cassDir, "playbook.yaml"));
    const repoBlockedExists = await fileExists(path.join(cassDir, "blocked.log"));

    const hasStructure = repoPlaybookExists || repoBlockedExists;
    const isComplete = repoPlaybookExists && repoBlockedExists;

    let status: CheckStatus = "pass";
    let message = "";

    if (!hasStructure) {
      status = "warn";
      message = `Not initialized. Run \`${getCliName()} init --repo\` to enable project-level memory.`;
    } else if (!isComplete) {
      status = "warn";
      const missing: string[] = [];
      if (!repoPlaybookExists) missing.push("playbook.yaml");
      if (!repoBlockedExists) missing.push("blocked.log");
      message = `Partial setup. Missing: ${missing.join(", ")}. Run \`${getCliName()} init --repo --force\` to complete.`;
    } else {
      message = "Complete (.cass/playbook.yaml and .cass/blocked.log present)";
    }

    checks.push({
      category: "Repo .cass/ Structure",
      item: "Structure",
      status,
      message,
      details: {
        cassDir,
        playbookExists: repoPlaybookExists,
        blockedLogExists: repoBlockedExists,
      },
    });

    if (repoPlaybookExists) {
      const repoPlaybookPath = path.join(cassDir, "playbook.yaml");
      const schema = await getPlaybookSchemaVersion(repoPlaybookPath, { untrusted: true });
      if (typeof schema.error === "string") {
        checks.push({
          category: "Playbook",
          item: "Repo .cass/playbook.yaml",
          status: "fail",
          message: schema.limitExceeded
            ? `Playbook exceeds an input limit: ${schema.error}`
            : `Playbook is invalid: ${schema.error}`,
          details: {
            path: repoPlaybookPath,
            ...(schema.limitExceeded ? { repairPreviewCommand: playbookRepairPreviewCommand(repoPlaybookPath) } : {}),
          },
        });
      } else if ((schema.version ?? 2) < 2) {
        checks.push({
          category: "Playbook",
          item: "Repo .cass/playbook.yaml",
          status: "warn",
          message: `Outdated schema_version=${schema.version}. Run \`${getCliName()} doctor --fix\` to migrate.`,
          details: { path: repoPlaybookPath, schemaVersion: schema.version },
        });
      } else {
        checks.push({
          category: "Playbook",
          item: "Repo .cass/playbook.yaml",
          status: "pass",
          message: `Schema version ${schema.version}`,
          details: { path: repoPlaybookPath, schemaVersion: schema.version },
        });
      }
      if (schema.playbook) {
        const capacity = await checkPlaybookCapacity(repoPlaybookPath, schema.playbook, { untrusted: true });
        if (capacity) checks.push(capacity);
      }
    }
  } else {
    checks.push({
      category: "Repo .cass/ Structure",
      item: "Availability",
      status: "warn",
      message: "Not in a git repository. Repo-level memory not available.",
    });
  }

  // 5) Sanitization breadth (detect over-broad regexes)
  if (!config.sanitization?.enabled) {
    checks.push({
      category: "Sanitization Pattern Health",
      item: "Pattern Health",
      status: "warn",
      message: "Sanitization disabled; breadth checks skipped",
    });
  } else {
    const benignSamples = [
      "The tokenizer splits text into tokens",
      "Bearer of bad news",
      "This is a password-protected file",
      "The API key concept is important",
    ];

    const builtInResult = testPatternBreadth(SECRET_PATTERNS, benignSamples);
    const extraPatterns = compileExtraPatterns(config.sanitization.extraPatterns);
    const extraResult = testPatternBreadth(
      extraPatterns.map((p) => ({ pattern: p, replacement: "[REDACTED_CUSTOM]" })),
      benignSamples,
    );

    const totalMatches = builtInResult.matches.length + extraResult.matches.length;
    const totalTested = builtInResult.tested + extraResult.tested;
    const falsePositiveRate = totalTested > 0 ? totalMatches / totalTested : 0;

    checks.push({
      category: "Sanitization Pattern Health",
      item: "Pattern Health",
      status: totalMatches > 0 ? "warn" : "pass",
      message:
        totalMatches > 0
          ? `Potential broad patterns detected (${totalMatches} benign hits, ~${(falsePositiveRate * 100).toFixed(1)}% est. FP)`
          : "All patterns passed benign breadth checks",
      details: {
        benignSamples,
        builtInMatches: builtInResult.matches,
        extraMatches: extraResult.matches,
        falsePositiveRate,
      },
    });
  }

  // 6) Trauma System (Project Hot Stove)
  try {
    const traumas = await loadTraumas();
    checks.push({
      category: "Trauma System",
      item: "Database",
      status: "pass",
      message: `Loaded ${traumas.length} trauma patterns`,
      details: { count: traumas.length },
    });
  } catch (e) {
    checks.push({
      category: "Trauma System",
      item: "Database",
      status: "warn",
      message: `Failed to load trauma database: ${e instanceof Error ? e.message : String(e)}`,
    });
  }

  checks.push(...(await computeGuardChecks(process.cwd())));

  // Stat only: do not relax readers or parse a legacy file during diagnostics.
  const playbookPaths = new Set([
    path.resolve(globalPlaybookPath),
    path.resolve(expandPath(config.playbookPath)),
    ...(cassDir ? [path.resolve(cassDir, "playbook.yaml")] : []),
  ]);
  for (const playbookPath of playbookPaths) {
    const sizeCheck = await checkPlaybookSize(playbookPath);
    if (sizeCheck) checks.push(sizeCheck);
  }

  // 7) Memory quality: things that quietly degrade what agents are told.
  checks.push(...(await computeMemoryQualityChecks(config)));

  return checks;
}

/**
 * Problems with an installed trauma_guard.py file, or null when it is fine.
 */
async function inspectGuardScript(
  guardPath: string,
  fixCommand: string,
): Promise<{ status: "fail" | "warn"; message: string } | null> {
  // File presence is not enough. Issue #45: the v0.2.4–v0.2.8 release
  // binaries wrote a trauma_guard.py whose emoji string literals had
  // been mangled into literal `\u{1f525}` backslash sequences. Python
  // rejects those with `SyntaxError: (unicode error) ... truncated
  // \uXXXX escape`, and because the hook is a non-blocking PreToolUse,
  // Claude Code kept running commands while silently printing the
  // traceback — doctor said "healthy" while the guard was doing nothing.
  // Catch that and similar future breakages by actually parsing the
  // installed file with `python3 -c "import ast; ast.parse(...)"`.
  const parseCheck = await validateGuardParseable(guardPath);
  if (!parseCheck.ok) {
    return {
      status: "fail",
      message:
        `Guard ${guardPath} does NOT parse as valid Python — ${parseCheck.reason}. ` +
        `Reinstall with '${fixCommand}'.`,
    };
  }
  // GH #82: guards installed before the fix read only
  // ~/.cass-memory/traumas.jsonl, so with CASS_MEMORY_HOME / XDG_DATA_HOME
  // set they allow every command while still parsing fine.
  let outdated = false;
  try {
    outdated = !(await fs.readFile(guardPath, "utf-8")).includes("def global_trauma_files");
  } catch {
    outdated = false;
  }
  if (outdated) {
    return {
      status: "warn",
      message:
        `Guard ${guardPath} is outdated: it ignores CASS_MEMORY_HOME / XDG_DATA_HOME and may miss global traumas. ` +
        `Refresh with '${fixCommand}'.`,
    };
  }
  return null;
}

/**
 * Trauma-guard health as Claude Code will actually see it from `projectDir`
 * (GH #93): every registered PreToolUse hook, user- or project-level, must
 * resolve to a script that exists here, or the user gets a hook error on
 * every Bash call and no protection.
 */
export async function computeGuardChecks(projectDir: string): Promise<HealthCheck[]> {
  const cli = getCliName();
  const checks: HealthCheck[] = [];
  const fixFor = (scope: GuardScope) =>
    `${cli} guard --install${scope === "user" ? " --user" : ""}`;
  const registrations = await inspectGuardHooks(projectDir);

  if (registrations.length === 0) {
    const projectClaude = path.join(projectDir, ".claude");
    if (!(await fileExists(projectClaude))) return checks;
    const projectScript = path.join(projectClaude, "hooks", GUARD_SCRIPT_NAME);
    const scriptPresent = await fileExists(projectScript);
    const scriptProblem = scriptPresent
      ? await inspectGuardScript(projectScript, fixFor("project"))
      : null;
    checks.push({
      category: "Trauma System",
      item: "Safety Guard",
      status: scriptProblem?.status ?? "warn",
      message:
        scriptProblem?.message ??
        (scriptPresent
          ? `${projectScript} exists, but no PreToolUse hook in the user or project settings runs it, so nothing is guarded. Run '${fixFor("project")}' (or '${fixFor("user")}' for every project).`
          : `Guard NOT installed (run '${fixFor("project")}' here, or '${fixFor("user")}' for every project)`),
    });
    return checks;
  }

  for (const reg of registrations) {
    const where = `${reg.scope}-level hook in ${reg.settingsPath}`;
    // cm guard writes settings.json only; a hook in settings.local.json was
    // added by hand and has to be edited there.
    const remedy =
      path.basename(reg.settingsPath) === "settings.json"
        ? `Run '${fixFor(reg.scope)}'`
        : `Edit that hook in ${reg.settingsPath} (cm guard manages settings.json only)`;
    const details = {
      scope: reg.scope,
      settingsPath: reg.settingsPath,
      command: reg.command,
      scriptPath: reg.scriptPath,
      scriptExists: reg.scriptExists,
      failOpen: reg.failOpen,
    };
    if (!reg.scriptExists) {
      const script = reg.scriptPath || "(no script path)";
      checks.push({
        category: "Trauma System",
        item: "Safety Guard",
        status: reg.failOpen ? "warn" : "fail",
        message: reg.failOpen
          ? `Guard is not active here: the ${where} runs ${script}, which does not exist; it exits quietly. ${remedy} to restore it.`
          : `The ${where} runs ${script}, which does not exist here, so every Bash call shows a hook error and nothing is guarded. ${remedy} to fix it.`,
        details,
      });
      continue;
    }
    const scriptProblem = await inspectGuardScript(reg.scriptPath, fixFor(reg.scope));
    if (scriptProblem) {
      checks.push({ category: "Trauma System", item: "Safety Guard", ...scriptProblem, details });
      continue;
    }
    checks.push({
      category: "Trauma System",
      item: "Safety Guard",
      status: reg.failOpen ? "pass" : "warn",
      message: reg.failOpen
        ? `Guard active (${where} → ${reg.scriptPath})`
        : `Guard active, but the ${where} errors in any checkout without ${reg.scriptPath} (other branches, new worktrees). ${remedy} to switch it to the fail-open form.`,
      details,
    });
  }
  return checks;
}

/**
 * Directly opposing instructions, feedback learned from cm's own LLM subprocess calls
 * (#76/#77), and whether finished sessions are reflected automatically.
 */
export async function computeMemoryQualityChecks(config: Config): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];
  const cli = getCliName();
  let sources: Awaited<ReturnType<typeof loadMergedPlaybookWithSources>>;
  try {
    sources = await loadMergedPlaybookWithSources(config);
  } catch {
    // Playbook problems are reported by the Playbook checks above.
    return checks;
  }
  const bullets = sources.playbook.bullets;
  const active = bullets.filter(
    (b) => !b.deprecated && b.maturity !== "deprecated" && b.state !== "retired",
  );

  const conflicts = findBulletConflicts(active, sources);
  checks.push({
    category: "Memory Quality",
    item: "Conflicting rules",
    status: conflicts.length > 0 ? "warn" : "pass",
    message:
      conflicts.length > 0
        ? `${conflicts.length} pair(s) have directly opposing instructions. Review their scope with '${cli} playbook conflicts' before changing either rule.`
        : `No direct rule conflicts detected among ${active.length} active rule(s)`,
    details: {
      count: conflicts.length,
      pairs: conflicts.slice(0, 10).map((c) => [c.a.id, c.b.id]),
      evidence: conflicts.slice(0, 10).map((c) => c.evidence),
      method: "conservative text matching; unsupported wording is not assessed",
    },
  });

  let pollutedEvents = 0;
  const pollutedBullets = new Set<string>();
  for (const b of bullets) {
    for (const e of b.feedbackEvents || []) {
      if (e.sessionPath && isCmSubprocessTranscriptPath(e.sessionPath, config.cliSubprocessCwd)) {
        pollutedEvents++;
        pollutedBullets.add(b.id);
      }
    }
    for (const s of b.sourceSessions || []) {
      if (isCmSubprocessTranscriptPath(s, config.cliSubprocessCwd)) pollutedBullets.add(b.id);
    }
  }
  checks.push({
    category: "Memory Quality",
    item: "Self-generated feedback",
    status: pollutedBullets.size > 0 ? "warn" : "pass",
    message:
      pollutedBullets.size > 0
        ? `${pollutedBullets.size} rule(s) carry feedback or sources from cm's own LLM subprocess transcripts (${pollutedEvents} event(s)). Preview the cleanup: '${cli} playbook scrub --cm-subprocess-calls --dry-run'.`
        : "No feedback from cm's own LLM subprocess transcripts",
    details: { bullets: pollutedBullets.size, events: pollutedEvents },
  });

  // Agents in use (project or user config dir present) that support the hook.
  const agentsInUse: HookAgent[] = [];
  for (const [agent, { dir }] of Object.entries(HOOK_AGENTS) as [HookAgent, { dir: string }][]) {
    const userDir = agent === "claude" ? resolveUserClaudeDir() : expandPath(`~/${dir}`);
    if ((await fileExists(dir)) || (await fileExists(userDir))) agentsInUse.push(agent);
  }
  if (agentsInUse.length > 0) {
    const hook = await getAutoReflectStatus();
    const missing = agentsInUse.filter(
      (agent) => !hook.scopes.some((s) => s.agent === agent && s.installed),
    );
    const installed = hook.scopes.filter((s) => s.installed).map((s) => `${s.agent}/${s.scope}`);
    checks.push({
      category: "Memory Quality",
      item: "Auto-reflection",
      // Opt-in (it spends LLM budget), so a missing hook is never a warning.
      status: "pass",
      message:
        missing.length === 0
          ? `SessionEnd auto-reflect hook installed (${installed.join(", ")})`
          : `Not installed for ${missing.map((a) => HOOK_AGENTS[a].label).join(", ")} (optional): those sessions are only learned from when '${cli} reflect' runs. Enable with ${missing.map((a) => `'${cli} hook install${a === "claude" ? "" : ` --agent ${a}`}'`).join(" / ")}.`,
      details: { installed: missing.length === 0, missingAgents: missing },
    });
  }

  return checks;
}

function nextOverallStatus(current: OverallStatus, status: CheckStatus): OverallStatus {
  if (status === "fail") return "unhealthy";
  if (status === "warn" && current !== "unhealthy") return "degraded";
  return current;
}

function testPatternBreadth(
  patterns: Array<{ pattern: RegExp; replacement: string }>,
  samples: string[],
): { matches: PatternMatch[]; tested: number } {
  const matches: PatternMatch[] = [];
  const tested = patterns.length * samples.length;

  for (const { pattern, replacement } of patterns) {
    for (const sample of samples) {
      pattern.lastIndex = 0;
      if (pattern.test(sample)) {
        const patternStr = pattern.toString();
        const suggestion = patternStr.includes("token")
          ? 'Consider anchoring token with delimiters, e.g. /token["\\s:=]+/i'
          : "Consider tightening with explicit delimiters around secrets";
        matches.push({ pattern: patternStr, sample, replacement, suggestion });
      }
    }
  }

  return { matches, tested };
}

/**
 * Run end-to-end smoke tests of core functionality.
 * Returns an array of HealthCheck results for integration into doctor command.
 */
export async function runSelfTest(
  config: Config,
  options: {
    onProgress?: (event: { current: number; total: number; message: string }) => void;
  } = {},
): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];
  const totalSteps = 5;
  let currentStep = 0;
  const step = (message: string) => {
    currentStep = Math.min(totalSteps, currentStep + 1);
    if (typeof options.onProgress !== "function") return;
    try {
      options.onProgress({ current: currentStep, total: totalSteps, message });
    } catch {
      // Best-effort progress only
    }
  };

  // 1. PLAYBOOK LOAD PERFORMANCE
  step("Self-test: Playbook load...");
  const playbookPath = expandPath(config.playbookPath);
  try {
    const start = Date.now();
    const playbook = await loadPlaybook(playbookPath);
    const loadTime = Date.now() - start;
    const bulletCount = playbook.bullets?.length ?? 0;

    if (loadTime > 500) {
      checks.push({
        category: "Self-Test",
        item: "Playbook Load",
        status: "warn",
        message: `Slow: ${loadTime}ms (consider optimization)`,
        details: { loadTime, bulletCount, path: playbookPath },
      });
    } else {
      checks.push({
        category: "Self-Test",
        item: "Playbook Load",
        status: "pass",
        message: `${loadTime}ms (${bulletCount} bullets)`,
        details: { loadTime, bulletCount, path: playbookPath },
      });
    }
  } catch (err: any) {
    checks.push({
      category: "Self-Test",
      item: "Playbook Load",
      status: "fail",
      message: `Failed: ${err.message}`,
      details: { error: err.message, path: playbookPath },
    });
  }

  // 2. CASS SEARCH LATENCY
  step("Self-test: Cass search...");
  const cassOk = cassAvailable(config.cassPath);
  if (cassOk) {
    const start = Date.now();
    try {
      // Use safeCassSearch which handles errors gracefully
      const results = await safeCassSearch(
        "self test query",
        { limit: 5 },
        config.cassPath,
        config,
      );
      const searchTime = Date.now() - start;

      if (searchTime > 5000) {
        checks.push({
          category: "Self-Test",
          item: "Cass Search",
          status: "fail",
          message: `Very slow: ${searchTime}ms`,
          details: { searchTime, resultCount: results.length },
        });
      } else if (searchTime > 2000) {
        checks.push({
          category: "Self-Test",
          item: "Cass Search",
          status: "warn",
          message: `Slow: ${searchTime}ms`,
          details: { searchTime, resultCount: results.length },
        });
      } else {
        checks.push({
          category: "Self-Test",
          item: "Cass Search",
          status: "pass",
          message: `${searchTime}ms`,
          details: { searchTime, resultCount: results.length },
        });
      }
    } catch (err: any) {
      checks.push({
        category: "Self-Test",
        item: "Cass Search",
        status: "fail",
        message: `Search failed: ${err.message}`,
        details: { error: err.message },
      });
    }
  } else {
    checks.push({
      category: "Self-Test",
      item: "Cass Search",
      status: "warn",
      message: "Skipped (cass not available)",
      details: { cassPath: config.cassPath },
    });
  }

  // 3. SANITIZATION PATTERN BREADTH
  step("Self-test: Sanitization...");
  const patternCount = SECRET_PATTERNS.length;
  const extraPatterns = config.sanitization?.extraPatterns || [];
  const compiledExtra = compileExtraPatterns(extraPatterns);
  const totalPatterns = patternCount + compiledExtra.length;

  if (!config.sanitization?.enabled) {
    checks.push({
      category: "Self-Test",
      item: "Sanitization",
      status: "warn",
      message: "Disabled",
      details: { enabled: false },
    });
  } else if (totalPatterns < 10) {
    checks.push({
      category: "Self-Test",
      item: "Sanitization",
      status: "warn",
      message: `Only ${totalPatterns} patterns (recommend ≥10)`,
      details: { builtIn: patternCount, custom: compiledExtra.length },
    });
  } else {
    checks.push({
      category: "Self-Test",
      item: "Sanitization",
      status: "pass",
      message: `${totalPatterns} patterns loaded`,
      details: { builtIn: patternCount, custom: compiledExtra.length },
    });
  }

  // 4. CONFIG VALIDATION
  step("Self-test: Config validation...");
  const configIssues: string[] = [];

  // Check for deprecated options
  const deprecated = ["maxContextBullets", "enableEmbeddings"];
  for (const opt of deprecated) {
    if ((config as any)[opt] !== undefined) {
      configIssues.push(`Deprecated option: ${opt}`);
    }
  }

  // Check paths are absolute or use tilde expansion
  const pathFields = ["playbookPath", "diaryDir", "cassPath"];
  for (const field of pathFields) {
    const value = (config as any)[field];
    if (value && typeof value === "string") {
      if (!value.startsWith("/") && !value.startsWith("~") && value !== "cass") {
        configIssues.push(`${field} should be absolute path`);
      }
    }
  }

  // Validate threshold values
  if (config.dedupSimilarityThreshold < 0 || config.dedupSimilarityThreshold > 1) {
    configIssues.push("dedupSimilarityThreshold should be 0-1");
  }
  if (config.pruneHarmfulThreshold < 0) {
    configIssues.push("pruneHarmfulThreshold should be non-negative");
  }

  if (configIssues.length > 0) {
    checks.push({
      category: "Self-Test",
      item: "Config Validation",
      status: "warn",
      message: `${configIssues.length} issue(s) found`,
      details: { issues: configIssues },
    });
  } else {
    checks.push({
      category: "Self-Test",
      item: "Config Validation",
      status: "pass",
      message: "Config valid",
      details: { schemaVersion: config.schema_version },
    });
  }

  // 5. LLM/EMBEDDING SYSTEM
  step("Self-test: LLM system...");
  // Check both environment variables AND config.apiKey for consistency with computeDoctorChecks()
  const availableProviders = getAvailableProviders();
  const currentProvider = config.provider;
  const hasCurrentProvider = availableProviders.includes(currentProvider);
  const hasConfigApiKey = !!config.apiKey;
  const providerUsesImplicitAuth =
    currentProvider === "ollama" || currentProvider === "bedrock" || currentProvider === "cli";
  const hasAnyApiKey = availableProviders.length > 0 || hasConfigApiKey || providerUsesImplicitAuth;

  if (!hasAnyApiKey) {
    // No API keys from env vars or config
    checks.push({
      category: "Self-Test",
      item: "LLM System",
      status: "fail",
      message: "No API keys configured (set an API key env var or install claude/codex/gemini CLI)",
      details: { availableProviders: [], currentProvider, keySource: "none" },
    });
  } else if (currentProvider === "ollama") {
    // Ollama uses a base URL, not an API key
    const baseUrl = resolveOllamaBaseUrl(config.ollamaBaseUrl);
    checks.push({
      category: "Self-Test",
      item: "LLM System",
      status: "pass",
      message: `${currentProvider} (${config.model}) @ ${baseUrl}`,
      details: {
        availableProviders,
        currentProvider,
        model: config.model,
        ollamaBaseUrl: baseUrl,
        semanticSearchEnabled: config.semanticSearchEnabled,
        embeddingModel: config.embeddingModel,
        keySource: "ollama",
      },
    });
  } else if (currentProvider === "bedrock") {
    // Bedrock uses AWS credential chain (env vars, profile, IAM role)
    const region = process.env.AWS_REGION || "us-east-1";
    checks.push({
      category: "Self-Test",
      item: "LLM System",
      status: "pass",
      message: `${currentProvider} (${config.model}) @ ${region}`,
      details: {
        availableProviders,
        currentProvider,
        model: config.model,
        region,
        semanticSearchEnabled: config.semanticSearchEnabled,
        embeddingModel: config.embeddingModel,
        keySource: "aws-credentials",
      },
    });
  } else if (currentProvider === "cli") {
    // CLI provider uses an installed tool's own auth
    const cliTool = resolveCliCommand(config.cliCommand) || "not found";
    checks.push({
      category: "Self-Test",
      item: "LLM System",
      status: cliTool !== "not found" ? "pass" : "warn",
      message:
        cliTool !== "not found"
          ? `cli (${cliTool})`
          : "cli provider configured but no CLI tool found on PATH",
      details: {
        availableProviders,
        currentProvider,
        cliTool,
        cliCommand: config.cliCommand,
        semanticSearchEnabled: config.semanticSearchEnabled,
        embeddingModel: config.embeddingModel,
        keySource: "cli",
      },
    });
  } else if (hasConfigApiKey) {
    // API key provided directly in config - this takes precedence
    checks.push({
      category: "Self-Test",
      item: "LLM System",
      status: "pass",
      message: `${currentProvider} (${config.model})`,
      details: {
        availableProviders,
        currentProvider,
        model: config.model,
        semanticSearchEnabled: config.semanticSearchEnabled,
        embeddingModel: config.embeddingModel,
        keySource: "config",
      },
    });
  } else if (!hasCurrentProvider) {
    // Env var keys available but not for configured provider
    checks.push({
      category: "Self-Test",
      item: "LLM System",
      status: "warn",
      message: `Current provider (${currentProvider}) not available, have: ${availableProviders.join(", ")}`,
      details: { availableProviders, currentProvider, keySource: "env" },
    });
  } else {
    // Check for API key validity (format check, not actual API call)
    try {
      validateApiKey(currentProvider);
      checks.push({
        category: "Self-Test",
        item: "LLM System",
        status: "pass",
        message: `${currentProvider} (${config.model})`,
        details: {
          availableProviders,
          currentProvider,
          model: config.model,
          semanticSearchEnabled: config.semanticSearchEnabled,
          embeddingModel: config.embeddingModel,
          keySource: "env",
        },
      });
    } catch (err: any) {
      checks.push({
        category: "Self-Test",
        item: "LLM System",
        status: "warn",
        message: `${currentProvider}: ${err.message}`,
        details: { availableProviders, currentProvider, error: err.message, keySource: "env" },
      });
    }
  }

  return checks;
}

// --- Fix Detection and Application ---

/**
 * Prompt user for yes/no confirmation.
 */
async function promptConfirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(`${question} (y/n): `, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
    });
  });
}

/**
 * Create fix for missing global directory.
 */
function createMissingGlobalDirFix(globalDir: string): FixableIssue {
  return {
    id: "missing-global-dir",
    description: `Create missing global directory: ${globalDir}`,
    category: "storage",
    severity: "fail",
    safety: "safe",
    fix: async () => {
      await fs.mkdir(globalDir, { recursive: true, mode: 0o700 });
    },
  };
}

/**
 * Create fix for missing global playbook.
 */
function createMissingPlaybookFix(playbookPath: string): FixableIssue {
  return {
    id: "missing-playbook",
    description: `Create empty playbook: ${playbookPath}`,
    category: "storage",
    severity: "warn",
    safety: "safe",
    fix: async () => {
      await withLock(playbookPath, async () => {
        // A diagnostic can become stale while waiting for approval or this
        // lock. Never replace state another writer has created meanwhile.
        if (await fileExists(playbookPath)) return;
        const emptyPlaybook: Playbook = createEmptyPlaybook();
        await savePlaybook(emptyPlaybook, playbookPath);
      });
    },
  };
}

function createPlaybookSchemaMigrationFix(
  playbookPath: string,
  scope: "global" | "repo",
): FixableIssue {
  return {
    id: `migrate-playbook-schema-${scope}`,
    description: `Migrate ${scope} playbook schema to v2: ${playbookPath}`,
    category: "storage",
    severity: "warn",
    safety: "safe",
    fix: async () => {
      const expanded = expandPath(playbookPath);
      await withLock(expanded, async () => {
        const playbook = await loadPlaybook(expanded);
        if ((playbook.schema_version ?? 2) >= 2) return;
        const backupPath = `${expanded}.backup.${Date.now()}`;
        try {
          await fs.copyFile(expanded, backupPath);
        } catch {
          // Best-effort backup of a bounded, successfully validated file.
        }
        playbook.schema_version = 2;
        await savePlaybook(playbook, expanded);
      });
    },
  };
}

/**
 * Create fix for missing diary directory.
 */
function createMissingDiaryDirFix(diaryDir: string): FixableIssue {
  return {
    id: "missing-diary-dir",
    description: `Create diary directory: ${diaryDir}`,
    category: "storage",
    severity: "warn",
    safety: "safe",
    fix: async () => {
      await fs.mkdir(diaryDir, { recursive: true, mode: 0o700 });
    },
  };
}

/**
 * Create fix for missing repo .cass directory.
 */
function createMissingRepoCassDirFix(cassDir: string): FixableIssue {
  return {
    id: "missing-repo-cass-dir",
    description: `Create repo .cass directory: ${cassDir}`,
    category: "storage",
    severity: "warn",
    safety: "safe",
    fix: async () => {
      await ensureRepoStructure(cassDir);
      // Create .gitignore to ignore diary but track playbook
      const gitignorePath = path.join(cassDir, ".gitignore");
      if (!(await fileExists(gitignorePath))) {
        const gitignore = `# Ignore diary (session-specific data)
diary/
# Ignore temporary files
*.tmp
`;
        await atomicWrite(gitignorePath, gitignore);
      }
    },
  };
}

/**
 * Create fix for invalid config - reset to defaults.
 */
function createResetConfigFix(configFile: ResolvedConfigFile): FixableIssue {
  const configPath = configFile.path;
  return {
    id: "reset-config",
    description: `Reset config to defaults (backup will be created): ${configPath}`,
    category: "config",
    severity: "fail",
    safety: "cautious",
    fix: async () => {
      // Create backup
      const exists = await fileExists(configPath);
      if (exists) {
        const validation = await validateConfigFile(configFile);
        if (!validation.valid && validation.limitExceeded) {
          throw new Error(`Refusing to reset config: ${validation.error}`);
        }
        const backupPath = `${configPath}.backup.${Date.now()}`;
        await fs.copyFile(expandPath(configPath), backupPath);
      }
      // Save default config in the file's own format
      await fs.mkdir(path.dirname(expandPath(configPath)), { recursive: true });
      const serialized =
        configFile.format === "yaml"
          ? yaml.stringify(DEFAULT_CONFIG)
          : JSON.stringify(DEFAULT_CONFIG, null, 2);
      await atomicWrite(expandPath(configPath), serialized);
    },
  };
}

/**
 * Create fix for semantic search being disabled (#75).
 *
 * Cautious on purpose: it verifies the configured embedding backend end to
 * end first (for the local backend this downloads the model on first use;
 * for Ollama it needs a reachable daemon with the model pulled) and only
 * flips `semanticSearchEnabled` when that check succeeds, so the fix can
 * never leave a user with "enabled" config and a broken backend.
 *
 * It writes `true` rather than leaving the key unset even when the automatic
 * posture would now turn semantic search on by itself: running `doctor --fix`
 * is an explicit request, and pinning it keeps the answer stable if the model
 * cache is later cleared.
 */
function createEnableSemanticSearchFix(config: Config, configPath: string): FixableIssue {
  const backendLabel =
    config.embeddingBackend === "ollama"
      ? `Ollama at ${config.ollamaBaseUrl}`
      : `local model ${config.embeddingModel}`;
  return {
    id: "enable-semantic-search",
    description: `Pin semantic search on in ${configPath} (verifies ${backendLabel} first; downloads it if needed)`,
    category: "config",
    severity: "warn",
    safety: "cautious",
    fix: async () => {
      const warmup = await warmupEmbeddings({ model: config.embeddingModel, config });
      if (!warmup.success) {
        throw new Error(
          `Embedding backend check failed (${backendLabel}); config left unchanged: ${warmup.error ?? "unknown error"}`,
        );
      }
      const written = await patchGlobalConfig({ semanticSearchEnabled: true });
      if (!written) {
        throw new Error(`Could not update ${configPath}: file is not a valid config object`);
      }
      // The warmup may have just populated the model cache, so any memoized
      // "backend not ready" answer from earlier in this process is now stale.
      resetSemanticResolutionCache();
    },
  };
}

/**
 * Create fix for missing repo blocked.log file.
 */
function createMissingBlockedLogFix(blockedPath: string): FixableIssue {
  return {
    id: "missing-blocked-log",
    description: `Create empty blocked.log: ${blockedPath}`,
    category: "storage",
    severity: "warn",
    safety: "safe",
    fix: async () => {
      await withLock(blockedPath, async () => {
        // Forgetting a rule may have created this log since diagnosis or
        // while this fix was waiting for the same writer lock.
        if (await fileExists(blockedPath)) return;
        await atomicWrite(blockedPath, "");
      });
    },
  };
}

/**
 * Detect fixable issues from health checks.
 */
export async function detectFixableIssues(
  options: { configLoadError?: unknown; config?: Config } = {},
): Promise<FixableIssue[]> {
  const issues: FixableIssue[] = [];

  // Check global directory
  const globalDir = resolveGlobalDir();
  const globalDirExists = await fileExists(globalDir);
  if (!globalDirExists) {
    issues.push(createMissingGlobalDirFix(globalDir));
  }

  // Check config validity (only if config file exists)
  const globalConfigFile = await resolveGlobalConfigFile();
  let configIsValid = !options.configLoadError;
  if (globalDirExists && globalConfigFile.exists) {
    const validation = await validateConfigFile(globalConfigFile);
    if (options.configLoadError || !validation.valid) {
      configIsValid = false;
      // Limits indicate that input needs to be reduced, not that it is
      // corrupt. A repo limit error must never trigger a global config reset.
      if (!(options.configLoadError instanceof InputLimitError) &&
          (validation.valid || !validation.limitExceeded)) {
        issues.push(createResetConfigFix(globalConfigFile));
      }
    }
  }

  // Semantic search not running — offer a verified one-shot enable (#75).
  // Covers both keyword-only postures: `semanticSearchEnabled: false`, and the
  // automatic default on a machine whose backend is not ready yet. Skipped
  // until the global directory exists (initialize first), when the config is
  // broken (reset first), and when the user opted out with
  // embeddingModel: "none" (posture "model-none").
  if (globalDirExists && configIsValid && options.config) {
    const semantic = await resolveSemanticEnabled(options.config);
    if (!semantic.enabled && semantic.posture !== "model-none") {
      issues.push(createEnableSemanticSearchFix(options.config, globalConfigFile.path));
    }
  }

  // Check global playbook
  const globalPlaybookPath = await doctorGlobalPlaybookPath();
  const globalPlaybookExists = await fileExists(globalPlaybookPath);
  if (globalDirExists && !globalPlaybookExists) {
    issues.push(createMissingPlaybookFix(globalPlaybookPath));
  }
  if (globalDirExists && globalPlaybookExists) {
    const schema = await getPlaybookSchemaVersion(globalPlaybookPath);
    if (schema.limitExceeded) {
      const preview = await playbookLimitRecoveryPreviewCommand(globalPlaybookPath);
      if (preview) {
        issues.push({
          id: "recover-trusted-playbook-limits",
          description: `Restore bounded loading without changing playbook bytes. Preview: ${preview}`,
          category: "playbook",
          severity: "fail",
          safety: "manual",
          howToFix: [preview, preview.replace(/ --dry-run$/, "")],
          fix: async () => {
            throw new Error("Raising trusted parsing limits requires the explicit playbook repair --recover-limits command");
          },
        });
      }
    }
    if ((schema.version ?? 2) < 2) {
      issues.push(createPlaybookSchemaMigrationFix(globalPlaybookPath, "global"));
    }
  }

  // Check global diary directory
  const globalDiaryDir = path.join(globalDir, "diary");
  const globalDiaryExists = await fileExists(globalDiaryDir);
  if (globalDirExists && !globalDiaryExists) {
    issues.push(createMissingDiaryDirFix(globalDiaryDir));
  }

  // Check repo-level .cass structure
  const cassDir = await resolveRepoDir();
  if (cassDir) {
    const repoCassDirExists = await fileExists(cassDir);
    if (!repoCassDirExists) {
      issues.push(createMissingRepoCassDirFix(cassDir));
    } else {
      // Check for repo playbook
      const repoPlaybookPath = path.join(cassDir, "playbook.yaml");
      const repoPlaybookExists = await fileExists(repoPlaybookPath);
      if (!repoPlaybookExists) {
        issues.push(createMissingPlaybookFix(repoPlaybookPath));
      } else {
        const schema = await getPlaybookSchemaVersion(repoPlaybookPath, { untrusted: true });
        if ((schema.version ?? 2) < 2) {
          issues.push(createPlaybookSchemaMigrationFix(repoPlaybookPath, "repo"));
        }
      }

      // Check for blocked.log
      const blockedPath = path.join(cassDir, "blocked.log");
      const blockedExists = await fileExists(blockedPath);
      if (!blockedExists) {
        issues.push(createMissingBlockedLogFix(blockedPath));
      }
    }
  }

  return issues;
}

/**
 * Apply fixes to detected issues.
 *
 * @param issues - Array of fixable issues to apply
 * @param options - Options controlling fix behavior
 * @returns Array of fix results
 *
 * @example
 * const issues = await detectFixableIssues();
 * const results = await applyFixes(issues, { interactive: true });
 */
export async function applyFixes(
  issues: FixableIssue[],
  options: ApplyFixesOptions = {},
): Promise<FixResult[]> {
  const { interactive = false, dryRun = false, force = false, quiet = false } = options;
  const results: FixResult[] = [];

  if (issues.length === 0) {
    if (!quiet) console.log(chalk.green("No fixable issues found."));
    return results;
  }

  // Group by safety level
  const safeIssues = issues.filter((i) => i.safety === "safe");
  const cautiousIssues = issues.filter((i) => i.safety === "cautious");
  const manualIssues = issues.filter((i) => i.safety === "manual");

  if (!quiet) console.log(chalk.bold(`\nFound ${issues.length} fixable issue(s):\n`));

  // List all issues
  if (!quiet) {
    issues.forEach((issue, i) => {
      const safetyIcon = formatSafetyBadge(issue.safety);
      const severityColor = issue.severity === "fail" ? chalk.red : chalk.yellow;
      console.log(
        `${i + 1}. ${safetyIcon} ${severityColor(`[${issue.severity}]`)} ${issue.description}`,
      );
    });
  }

  if (manualIssues.length > 0) {
    if (!quiet) {
      console.log(chalk.cyan(`\n${iconPrefix("note")}Manual fixes required (not auto-fixable):`));
      for (const issue of manualIssues) {
        console.log(chalk.cyan(`   - ${issue.description}`));
      }
    }
  }

  if (dryRun) {
    if (!quiet) console.log(chalk.yellow("\n[Dry run] No changes will be made."));
    return issues.map((i) => ({
      id: i.id,
      success: false,
      message: "Dry run - not applied",
    }));
  }

  // Determine which issues to fix
  const toFix: FixableIssue[] = [];

  // Safe issues: apply unless interactive mode asks not to
  if (safeIssues.length > 0) {
    if (interactive) {
      if (!quiet)
        console.log(
          chalk.green(`\n${iconPrefix("check")}${safeIssues.length} safe fix(es) available`),
        );
      const confirm = await promptConfirm("Apply safe fixes?");
      if (confirm) {
        toFix.push(...safeIssues);
      }
    } else {
      toFix.push(...safeIssues);
    }
  }

  // Cautious issues: require confirmation unless --force
  if (cautiousIssues.length > 0) {
    if (!quiet) {
      console.log(
        chalk.yellow(
          `\n${iconPrefix("warning")}${cautiousIssues.length} cautious fix(es) available (may modify data)`,
        ),
      );
    }
    if (force) {
      toFix.push(...cautiousIssues);
    } else if (interactive) {
      const confirm = await promptConfirm("Apply cautious fixes?");
      if (confirm) {
        toFix.push(...cautiousIssues);
      }
    } else {
      if (!quiet) {
        console.log(chalk.yellow("   Use --fix --force to apply cautious fixes non-interactively"));
      }
    }
  }

  if (toFix.length === 0) {
    if (!quiet) console.log(chalk.yellow("\nNo fixes will be applied."));
    return results;
  }

  if (!quiet) console.log(chalk.bold(`\nApplying ${toFix.length} fix(es)...\n`));

  // Apply fixes
  for (const issue of toFix) {
    // Check for abort between fixes
    try {
      checkAbort();
    } catch {
      if (!quiet) console.log(chalk.yellow("\nOperation cancelled."));
      break;
    }

    try {
      if (!quiet) console.log(`Fixing: ${issue.description}...`);
      const originalLog = console.log;
      if (quiet) console.log = () => {};
      try {
        await issue.fix();
      } finally {
        console.log = originalLog;
      }
      results.push({
        id: issue.id,
        success: true,
        message: "Fixed successfully",
      });
      if (!quiet) console.log(chalk.green(`  ${icon("success")} Fixed`));
    } catch (err: any) {
      if (isPermissionError(err)) {
        // Handle permission errors gracefully
        await handlePermissionError(err, issue.description.split(": ")[1] || "path");
      }
      results.push({
        id: issue.id,
        success: false,
        message: err.message,
      });
      if (!quiet) console.log(chalk.red(`  ${icon("failure")} Failed: ${err.message}`));
    }
  }

  // Summary
  const succeeded = results.filter((r) => r.success).length;
  const failed = results.filter((r) => !r.success).length;

  if (!quiet) {
    console.log(chalk.bold("\n--- Fix Summary ---"));
    console.log(chalk.green(`${icon("success")} ${succeeded} fix(es) applied successfully`));
    if (failed > 0) {
      console.log(chalk.red(`${icon("failure")} ${failed} fix(es) failed`));
    }
  }

  return results;
}

export async function doctorCommand(options: {
  json?: boolean;
  format?: "json" | "toon";
  fix?: boolean;
  dryRun?: boolean;
  force?: boolean;
  interactive?: boolean;
  selfTest?: boolean;
}): Promise<void> {
  const startedAtMs = Date.now();
  const command = "doctor";
  const formatCheck = validateOneOf(options.format, "format", ["json", "toon"] as const, {
    allowUndefined: true,
    caseInsensitive: true,
  });
  if (!formatCheck.ok) {
    reportError(formatCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: formatCheck.details,
      hint: "Valid formats: json, toon",
      json: options.json,
      format: options.format,
      command,
      startedAtMs,
    });
    return;
  }
  const normalizedOptions = {
    ...options,
    ...(formatCheck.value !== undefined ? { format: formatCheck.value } : {}),
  };
  try {
    let config: Config = DEFAULT_CONFIG;
    let configLoadError: unknown | undefined;
    try {
      config = await loadConfig();
    } catch (err) {
      configLoadError = err;
      config = DEFAULT_CONFIG;
    }
    const wantsJson = isJsonOutput(normalizedOptions);
    const wantsToon = isToonOutput(normalizedOptions);
    const wantsStructured = wantsJson || wantsToon;
    const interactive =
      !wantsStructured &&
      options.interactive !== false &&
      Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const force = Boolean(options.force);
    const dryRun = Boolean(options.dryRun);
    const selfTest = Boolean(options.selfTest);
    const fix = Boolean(options.fix);

    const generatedAt = new Date().toISOString();
    const version = getVersion();

    let checks = await computeDoctorChecks(config, { configLoadError });
    let overallStatus = computeOverallStatus(checks);

    let fixableIssues: FixableIssue[] = [];
    if (wantsStructured || fix || dryRun) {
      fixableIssues = await detectFixableIssues({ configLoadError, config });
    }
    let fixableIssueSummaries = fixableIssues.map(summarizeFixableIssue);
    const fixPlan = buildFixPlan(fixableIssueSummaries, { fix, dryRun, interactive, force });

    let fixResults: FixResult[] | undefined;
    if (fix && !dryRun && overallStatus !== "healthy") {
      fixResults = await applyFixes(fixableIssues, {
        interactive,
        dryRun: false,
        force,
        quiet: wantsStructured,
      });

      // Re-load config after fixes (especially important if config was invalid)
      try {
        config = await loadConfig();
        configLoadError = undefined;
      } catch (err) {
        configLoadError = err;
        config = DEFAULT_CONFIG;
      }

      // Recompute status after fixes.
      checks = await computeDoctorChecks(config, { configLoadError });
      overallStatus = computeOverallStatus(checks);
      if (wantsStructured) {
        fixableIssues = await detectFixableIssues({ configLoadError, config });
        fixableIssueSummaries = fixableIssues.map(summarizeFixableIssue);
      }
    }

    const recommendedActions = buildRecommendedActions({
      overallStatus,
      checks,
      fixableIssues: fixableIssueSummaries,
      options: { fix, dryRun, force },
    });

    if (wantsStructured) {
      const payload: any = {
        version,
        generatedAt,
        overallStatus,
        checks,
        fixableIssues: fixableIssueSummaries,
        recommendedActions,
      };
      if (fix || dryRun) {
        payload.fixPlan = fixPlan;
      }
      if (fixResults) {
        payload.fixResults = fixResults;
      }
      if (selfTest) {
        const selfTestProgressRef: { current: ProgressReporter | null } = { current: null };
        const selfTests = await runSelfTest(config, {
          onProgress: (event) => {
            if (!selfTestProgressRef.current) {
              selfTestProgressRef.current = createProgress({
                message: event.message,
                total: event.total,
                showEta: true,
                format: "json",
                stream: process.stderr,
              });
            }
            selfTestProgressRef.current.update(event.current, event.message);
          },
        });
        selfTestProgressRef.current?.complete("Self-test complete");
        payload.selfTest = selfTests;
      }
      printStructuredResult(command, payload, normalizedOptions, { startedAtMs });
      return;
    }

    console.log(chalk.bold(`\n${iconPrefix("hospital")}System Health Check\n`));
    for (const check of checks) {
      const label = `${check.category}: ${check.item}`;
      console.log(`${formatCheckStatusBadge(check.status)} ${chalk.bold(label)}: ${check.message}`);

      if (
        check.category === "Sanitization Pattern Health" &&
        check.item === "Pattern Health" &&
        check.details &&
        (check.details as any).builtInMatches
      ) {
        const details = check.details as {
          builtInMatches: PatternMatch[];
          extraMatches: PatternMatch[];
        };
        const allMatches = [...(details.builtInMatches || []), ...(details.extraMatches || [])];
        if (allMatches.length > 0) {
          console.log(chalk.yellow("  Potentially broad patterns:"));
          for (const m of allMatches) {
            console.log(
              chalk.yellow(
                `  - ${m.pattern} matched "${m.sample}" (replacement: ${m.replacement})`,
              ),
            );
            if (m.suggestion) {
              console.log(chalk.yellow(`    Suggestion: ${m.suggestion}`));
            }
          }
        }
      }
    }

    console.log("");
    if (overallStatus === "healthy") {
      const rocketSuffix = icon("rocket") ? ` ${icon("rocket")}` : "";
      console.log(chalk.green(`System is healthy! Ready to rock${rocketSuffix}`));
    } else if (overallStatus === "degraded") {
      console.log(chalk.yellow("System is running in degraded mode."));
    } else {
      console.log(chalk.red("System has critical issues."));
    }

    // Fix plan / apply
    if (dryRun) {
      console.log(chalk.bold(`\n${iconPrefix("fix")}Fix Plan (Dry Run)\n`));
      const issues = await detectFixableIssues({ configLoadError });
      await applyFixes(issues, { interactive: false, dryRun: true, force });
    } else if (fix && overallStatus !== "healthy") {
      console.log(chalk.bold(`\n${iconPrefix("fix")}Auto-Fix Mode\n`));
      const issues = await detectFixableIssues({ configLoadError });
      if (issues.length > 0) {
        await applyFixes(issues, { interactive, dryRun: false, force });
        console.log(chalk.cyan("\nRe-running health check to verify fixes...\n"));
        // Run doctor again to show updated status (non-recursive)
        await doctorCommand({ json: false, fix: false, selfTest });
        return;
      } else {
        console.log(chalk.yellow("No auto-fixable issues detected."));
        console.log(chalk.cyan("Some issues may require manual intervention."));
      }
    } else if (fix && overallStatus === "healthy") {
      console.log(chalk.green("\nSystem is healthy, no fixes needed."));
    }

    // 6) Run Self-Test (End-to-End Smoke Tests)
    if (selfTest) {
      console.log(chalk.bold(`\n${iconPrefix("test")}Running Self-Test...\n`));
      const selfTestProgressRef: { current: ProgressReporter | null } = { current: null };
      const selfTests = await runSelfTest(config, {
        onProgress: (event) => {
          if (!selfTestProgressRef.current) {
            selfTestProgressRef.current = createProgress({
              message: event.message,
              total: event.total,
              showEta: true,
              format: "text",
              stream: process.stderr,
            });
          }
          selfTestProgressRef.current.update(event.current, event.message);
        },
      });
      selfTestProgressRef.current?.complete("Self-test complete");
      for (const test of selfTests) {
        console.log(`${formatCheckStatusBadge(test.status)} ${test.item}: ${test.message}`);
      }
    }
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      json: normalizedOptions.json,
      format: normalizedOptions.format,
      command,
      startedAtMs,
    });
  }
}
