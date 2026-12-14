import { createHash, randomUUID } from "node:crypto";
import { copyFile, open, stat } from "node:fs/promises";
import path from "node:path";
import chalk from "chalk";
import yaml from "yaml";
import { z } from "zod";
import { loadConfig, resolvePlaybookStoragePath, resolveTrustedPlaybookPolicy } from "../config.js";
import {
  assertInputLimits,
  assertTextSize,
  formatValidationIssues,
  parseJsonInput,
  parseYamlInput,
  PLAYBOOK_INPUT_LIMITS,
  readBoundedFile,
} from "../input-limits.js";
import {
  type BulletConflictPair,
  directivesDisagree,
  findBulletConflicts,
  splitDirectiveClauses,
} from "../curate.js";
import { withLock } from "../lock.js";
import { VALIDATOR_SCOPE_KEY_CHARS } from "../llm.js";
import { markSessionProcessed, normalizeSessionPath } from "../onboard-state.js";
import {
  formatKv,
  formatRule,
  formatTipPrefix,
  getOutputStyle,
  icon,
  iconPrefix,
  wrapText,
} from "../output.js";
import {
  addBullet,
  applyFeedbackInversion,
  archiveRetiredPlaybook,
  createEmptyPlaybook,
  createRuleBlockFilter,
  deprecateBullet,
  feedbackDefinitionHash,
  findBullet,
  getActiveBullets,
  isAntiPattern,
  linkImportedFeedbackInversion,
  loadMergedPlaybookWithSources,
  loadPlaybook,
  loadRuleBlockDecisions,
  mergeFeedbackExclusions,
  mergeImportedBullet,
  normalizeImportedFeedback,
  omitPrivateValidationHistory,
  reconcileFeedbackInversions,
  recoverTrustedPlaybookLimits,
  repairPlaybookEmbeddings,
  resolveRepoPlaybookPath,
  ruleBlockDecisionKey,
  type ScrubResult,
  savePlaybook,
  snapshotRuleDefinition,
  scrubFeedbackFromSessions,
  sessionPathMatcher,
} from "../playbook.js";
import { createProgress, type ProgressReporter } from "../progress.js";
import { createRuleRedactor, projectPlaybookForExport, redactConflictForDisplay, redactPlaybookForDisplay, RuleExportPrivacyError, snapshotRuleSourceProvenance } from "../rule-privacy.js";
import {
  formatValidationResult,
  hasIssues,
  type ValidationResult,
  validateRule,
} from "../rule-validation.js";
import { getConfidenceDecayPolicy, getDecayedCounts, getEffectiveScore, updateFeedbackMaturity } from "../scoring.js";
import { resolveSemanticEnabled } from "../semantic.js";
import { isCmSubprocessTranscriptPath } from "../subprocess-tag.js";
import {
  ErrorCode,
  Playbook,
  type PlaybookBullet,
  PlaybookBulletSchema,
  PlaybookSchema,
} from "../types.js";
import {
  confirmDangerousAction,
  ensureDurableDirectory,
  expandPath,
  fileExists,
  getCliName,
  ruleTextKey,
  isJsonOutput,
  jaccardSimilarity,
  tokenize,
  isToonOutput,
  now,
  parseRemoteSessionReference,
  printJsonResult,
  printStructuredResult,
  readStdinText,
  reportError,
  shellEscapeForUserCommand,
  truncate,
  validateOneOf,
} from "../utils.js";
import { normalizeWorkspacePath, ruleScopeKey, sameRuleInterpretation, sameRuleScope, withFreshWorkspaceCache, type RuleScope } from "../workspace.js";

/** Very short rules ("Use Node 18" / "Use Node 20") only merge on exact text. */
const MIN_TOKENS_FOR_SIMILAR_MERGE = 4;
const MAX_IMPORT_DIAGNOSTICS = 20;

function reportAmbiguousBullet(
  id: string,
  targetPath: string,
  options: { json?: boolean; command: string; startedAtMs: number },
): void {
  reportError(`Multiple rules in ${targetPath} have ID ${id}; the requested change is ambiguous`, {
    ...options,
    code: ErrorCode.PLAYBOOK_CORRUPT,
    details: { bulletId: id, path: targetPath },
    hint: "Give each rule a distinct ID in the target playbook, then retry.",
  });
}

// Helper function to format a bullet for detailed display
function formatBulletDetails(
  bullet: PlaybookBullet,
  effectiveScore: number,
  decayedCounts: { decayedHelpful: number; decayedHarmful: number },
  decay: ReturnType<typeof getConfidenceDecayPolicy>,
): string {
  const style = getOutputStyle();
  const cli = getCliName();
  const maxWidth = Math.min(style.width, 84);
  const divider = chalk.dim(formatRule("─", { maxWidth }));
  const wrapWidth = Math.max(24, maxWidth - 4);

  const lines: string[] = [];

  const category = bullet.category || "uncategorized";
  const maturity = bullet.maturity || "candidate";
  const kind = bullet.kind || "workflow_rule";
  const scope = bullet.scope || "global";
  const state = bullet.state || "active";

  const createdAt = bullet.createdAt || "";
  const updatedAt = bullet.updatedAt || "";
  const createdMs = Date.parse(createdAt);
  const ageDays = Number.isFinite(createdMs)
    ? Math.floor((Date.now() - createdMs) / 86_400_000)
    : null;

  lines.push(chalk.bold(`BULLET: ${bullet.id}`));
  lines.push(divider);
  lines.push("");

  lines.push(chalk.bold("Content:"));
  lines.push(divider);
  for (const line of wrapText(bullet.content.trim().replace(/\s+/g, " "), wrapWidth)) {
    lines.push(`  ${line}`);
  }
  lines.push("");

  lines.push(chalk.bold("Details"));
  lines.push(divider);
  lines.push(
    formatKv(
      [
        { key: "Category", value: category },
        { key: "Kind", value: kind },
        { key: "Maturity", value: maturity },
        { key: "Scope", value: scope },
        { key: "State", value: state },
        ...(createdAt
          ? [
              {
                key: "Created",
                value: ageDays === null ? createdAt : `${createdAt} (${ageDays} days ago)`,
              },
            ]
          : []),
        ...(updatedAt ? [{ key: "Updated", value: updatedAt }] : []),
      ],
      { indent: "  ", width: maxWidth },
    ),
  );
  lines.push("");

  lines.push(chalk.bold("Scores:"));
  lines.push(divider);
  const rawScore = (bullet.helpfulCount || 0) - (bullet.harmfulCount || 0) * 4;
  lines.push(
    formatKv(
      [
        { key: "Effective", value: `${effectiveScore.toFixed(2)} (decay)` },
        { key: "Half-life", value: `${decay.halfLifeDays} days (${decay.mode})` },
        { key: "Raw", value: String(rawScore) },
        {
          key: "Helpful",
          value: `${bullet.helpfulCount || 0} (decayed ${decayedCounts.decayedHelpful.toFixed(2)})`,
        },
        {
          key: "Harmful",
          value: `${bullet.harmfulCount || 0} (decayed ${decayedCounts.decayedHarmful.toFixed(2)})`,
        },
      ],
      { indent: "  ", width: maxWidth },
    ),
  );

  if (bullet.sourceSessions && bullet.sourceSessions.length > 0) {
    lines.push("");
    lines.push(chalk.bold(`Source sessions (${bullet.sourceSessions.length})`));
    lines.push(divider);
    for (const session of bullet.sourceSessions.slice(0, 8)) {
      lines.push(`  - ${session}`);
    }
    if (bullet.sourceSessions.length > 8) {
      lines.push(chalk.dim(`  … (${bullet.sourceSessions.length - 8} more)`));
    }
  }

  if (bullet.sourceAgents && bullet.sourceAgents.length > 0) {
    lines.push("");
    lines.push(chalk.bold("Source agents"));
    lines.push(divider);
    lines.push(`  ${bullet.sourceAgents.join(", ")}`);
  }

  if (bullet.tags && bullet.tags.length > 0) {
    lines.push("");
    lines.push(chalk.bold("Tags"));
    lines.push(divider);
    lines.push(`  ${bullet.tags.join(", ")}`);
  }

  if (bullet.deprecated) {
    lines.push("");
    lines.push(chalk.red.bold("Status: DEPRECATED"));
    if (bullet.deprecationReason) lines.push(`Reason: ${bullet.deprecationReason}`);
    if (bullet.deprecatedAt) lines.push(`Deprecated at: ${bullet.deprecatedAt}`);
  }

  if (bullet.pinned) {
    lines.push("");
    lines.push(chalk.blue.bold(`${iconPrefix("pin")}PINNED`));
  }

  lines.push("");
  lines.push(chalk.gray(`${formatTipPrefix()}See provenance: ${cli} why ${bullet.id}`));

  return lines.join("\n");
}

// Find similar bullet IDs for suggestions
function findSimilarIds(bullets: PlaybookBullet[], targetId: string, maxSuggestions = 3): string[] {
  const similar: Array<{ id: string; score: number }> = [];
  const targetLower = targetId.toLowerCase();

  for (const bullet of bullets) {
    const idLower = bullet.id.toLowerCase();
    // Simple substring match
    if (idLower.includes(targetLower) || targetLower.includes(idLower)) {
      similar.push({ id: bullet.id, score: 2 });
    } else if (idLower.startsWith(targetLower.slice(0, 3))) {
      // Prefix match
      similar.push({ id: bullet.id, score: 1 });
    }
  }

  return similar
    .sort((a, b) => b.score - a.score)
    .slice(0, maxSuggestions)
    .map((s) => s.id);
}

// Strip non-portable fields from bullet for export
function prepareBulletForExport(bullet: PlaybookBullet): Partial<PlaybookBullet> {
  // Create a copy without source session paths (not portable)
  const exported: Partial<PlaybookBullet> = omitPrivateValidationHistory(bullet);
  delete exported.sourceSessions; // Not portable between systems
  delete exported.sourceAgents; // Not portable/privacy sensitive
  return exported;
}

// Detect file format from content or extension
function detectFormat(content: string, filePath?: string): "yaml" | "json" {
  if (filePath?.endsWith(".json")) return "json";
  if (filePath?.endsWith(".yaml") || filePath?.endsWith(".yml")) return "yaml";

  // Try to detect from content
  const trimmed = content.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "json";
  return "yaml";
}

/**
 * Schema for batch add input
 */
const BatchRuleFields = {
  content: z.string().min(1),
  category: z.string().optional(),
  antiPattern: z.boolean().optional(),
  scope: z.enum(["global", "workspace", "language", "framework", "task"]).optional(),
  scopeKey: z.string().trim().min(1).max(VALIDATOR_SCOPE_KEY_CHARS).optional(),
  // Workspace ownership comes from the destination repository, not an
  // untrusted path in a batch. Use --repo for workspace-scoped extractions.
  workspace: z.never().optional(),
};

function checkManualRuleScope(rule: { scope?: PlaybookBullet["scope"]; scopeKey?: string }, context: z.RefinementCtx): void {
  const named = rule.scope === "language" || rule.scope === "framework" || rule.scope === "task";
  if (named && rule.scopeKey === undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["scopeKey"],
      message: `scopeKey is required for ${rule.scope} scope` });
  } else if (!named && rule.scopeKey !== undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["scopeKey"],
      message: "scopeKey requires a language, framework, or task scope" });
  }
}

const BatchRuleSchema = z.object(BatchRuleFields).superRefine(checkManualRuleScope);

type BatchRule = z.infer<typeof BatchRuleSchema>;

interface BatchAddResult {
  success: boolean;
  added: Array<{ id: string; content: string; category: string; scope: PlaybookBullet["scope"]; scopeKey?: string; validation?: ValidationResult }>;
  skipped: Array<{ content: string; reason: string; validation?: ValidationResult }>;
  failed: Array<{ content: string; error: string }>;
  summary: { total: number; succeeded: number; skipped: number; failed: number };
}

// Distinguish receipts issued here from historical rules already included in
// a session's pre-receipt count. Replaying those rules must not credit them again.
const ONBOARD_ID_PREFIX = "b-onboard-";

function extractionKey(category: string, content: string, antiPattern: boolean, applicability: RuleScope): string {
  // This index covers one physical playbook, so two implicit workspace scopes
  // have the same owner. Keep every named scope and selector independent.
  return JSON.stringify([category, content, antiPattern, ruleScopeKey(applicability) ?? "implicit-workspace"]);
}

function manualRuleKind(antiPattern: boolean) {
  return antiPattern
    ? { kind: "anti_pattern", type: "anti-pattern", isNegative: true } as const
    : { kind: "workflow_rule", type: "rule", isNegative: false } as const;
}

function indexSessionExtractions(
  playbook: Playbook, sourceSession: string,
): Map<string, PlaybookBullet> {
  const existing = new Map<string, PlaybookBullet>();
  if (sourceSession === "manual-cli") return existing;
  for (const bullet of playbook.bullets) {
    if (!bullet.sourceSessions.includes(sourceSession)) continue;
    const expected = manualRuleKind(bullet.isNegative);
    if (bullet.kind === expected.kind && bullet.type === expected.type) {
      existing.set(extractionKey(bullet.category, bullet.content, bullet.isNegative, bullet), bullet);
    }
  }
  return existing;
}

/** Similarity is meaningful only within the instruction's applicability and polarity. */
function validationPeers(playbook: Playbook, proposal: RuleScope & ReturnType<typeof manualRuleKind>): Playbook {
  return { ...playbook, bullets: playbook.bullets.filter(bullet =>
    sameRuleScope(bullet, proposal, { allowImplicitWorkspace: true }) && sameRuleInterpretation(bullet, proposal)) };
}

export const LEARN_RULES_LIMITS = Object.freeze({
  maxLessons: 100,
  maxBytes: 256 * 1024,
  maxContentChars: 20_000,
  maxCategoryChars: 128,
  maxTags: 32,
  maxTagChars: 128,
});

const MANUAL_LESSON_REASON = "Agent-authored manual lesson; historical validation was not requested";

const LearnRuleSchema = z.object({
  ...BatchRuleFields,
  content: z.string().min(1).max(LEARN_RULES_LIMITS.maxContentChars)
    .refine(value => value.trim().length > 0, "content must not be blank"),
  category: z.string().min(1).max(LEARN_RULES_LIMITS.maxCategoryChars)
    .refine(value => value.trim().length > 0, "category must not be blank").optional(),
  tags: z.array(z.string().min(1).max(LEARN_RULES_LIMITS.maxTagChars)
    .refine(value => value.trim().length > 0, "tags must not be blank"))
    .max(LEARN_RULES_LIMITS.maxTags).optional(),
  scopeKey: z.string().min(1).max(VALIDATOR_SCOPE_KEY_CHARS)
    .refine(value => value.trim().length > 0, "scopeKey must not be blank").optional(),
}).strict().superRefine(checkManualRuleScope);

const LearnLocalPathSchema = z.string().min(1).max(4096)
  .refine(value => value.trim().length > 0 && !value.includes("\0"), "Expected a non-empty local path");
const LearnRulesOptionsSchema = z.object({
  workspace: LearnLocalPathSchema.optional(),
  target: z.enum(["repo", "global"]).default("repo"),
  session: LearnLocalPathSchema.optional(),
  strict: z.boolean().default(false),
  dryRun: z.boolean().default(false),
}).strict();

export interface LearnRulesOptions {
  workspace?: string;
  target?: "repo" | "global";
  session?: string;
  strict?: boolean;
  dryRun?: boolean;
}

export interface LearnedRuleResult {
  index: number;
  id: string;
  content: string;
  category: string;
  tags: string[];
  antiPattern: boolean;
  scope: PlaybookBullet["scope"];
  scopeKey?: string;
  workspace?: string;
  retired?: boolean;
  validation?: ValidationResult;
}

export interface LearnRulesResult {
  success: boolean;
  target: "repo" | "global";
  targetPath: string;
  dryRun: boolean;
  added: LearnedRuleResult[];
  existing: LearnedRuleResult[];
  failed: Array<{ index: number; error: string; validation?: ValidationResult }>;
  summary: { total: number; added: number; existing: number; failed: number };
}

/**
 * Store lessons already extracted by an agent, without another model call.
 * This uses the CLI's rule schema, quality checks and locked playbook writes,
 * while repeated submissions are observations of the same stored instruction,
 * never additional helpful votes. The input cannot set IDs, trust or evidence.
 */
export async function learnRules(lessons: unknown[], options: LearnRulesOptions = {}): Promise<LearnRulesResult> {
  if (!Array.isArray(lessons) || lessons.length === 0 || lessons.length > LEARN_RULES_LIMITS.maxLessons) {
    throw new Error(`lessons must contain 1 to ${LEARN_RULES_LIMITS.maxLessons} rules`);
  }
  assertInputLimits(lessons, {
    maxBytes: LEARN_RULES_LIMITS.maxBytes, maxArrayLength: LEARN_RULES_LIMITS.maxLessons,
    maxObjectKeys: 32, maxDepth: 5, maxNodes: 5000,
  }, "lessons");
  assertTextSize(JSON.stringify(lessons), LEARN_RULES_LIMITS.maxBytes, "lessons");
  const checkedOptions = LearnRulesOptionsSchema.safeParse(options);
  if (!checkedOptions.success) throw new Error("Invalid lesson options: expected workspace, target, session, strict and dryRun");
  const flags = checkedOptions.data;
  // Validate every entry before touching storage. Per-item failures permit
  // unrelated valid lessons to be saved, without echoing unknown field names.
  const checked = lessons.map(lesson => LearnRuleSchema.safeParse(lesson));
  const invalid = checked.flatMap((entry, index) => entry.success ? [] : [{ index,
    error: entry.error.issues.some(issue => issue.code === "unrecognized_keys")
      ? "Unrecognized lesson field; use content, category, tags, antiPattern, scope and scopeKey"
      : formatValidationIssues(entry.error),
  }]);

  return withFreshWorkspaceCache(async () => {
    if (flags.workspace && (/^[a-z][a-z\d+.-]*:\/\//i.test(flags.workspace.trim()) || parseRemoteSessionReference(flags.workspace.trim()))) {
      throw new Error("workspace must be an existing local directory");
    }
    const workspaceSelector = flags.workspace ?? process.cwd();
    const workspace = normalizeWorkspacePath(workspaceSelector);
    try {
      if (!(await stat(workspace)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new Error("workspace must be an existing local directory");
    }
    if (flags.session && parseRemoteSessionReference(flags.session.trim())) {
      throw new Error("Remote source sessions require memory_reflect with destinationWorkspace so their source policy can be verified");
    }
    if (flags.session && /^[a-z][a-z\d+.-]*:\/\//i.test(flags.session.trim())) {
      throw new Error("session must be a local transcript path");
    }
    const sourceSession = flags.session
      ? normalizeSessionPath(path.resolve(workspace, expandPath(flags.session.trim()))) : "manual-agent";
    const config = await loadConfig({}, { cwd: workspace });
    const selectedRepoPath = await resolveRepoPlaybookPath({ cwd: workspace });
    if (flags.target === "repo" && !selectedRepoPath) {
      throw new Error("Repository lessons require a Git workspace; select target global for a portable rule");
    }
    const globalPath = await resolvePlaybookStoragePath(config.playbookPath);
    const repoPath = selectedRepoPath ? await resolvePlaybookStoragePath(selectedRepoPath) : null;
    if (repoPath === globalPath) throw new Error("Global and repository playbook paths must differ");
    const targetPath = flags.target === "repo" ? repoPath! : globalPath;
    // A .cass directory alias changes storage and lock paths, not the
    // repository that owns implicit workspace scope and forget decisions.
    const repoDir = selectedRepoPath ? path.dirname(selectedRepoPath) : null;
    const repoRoot = repoDir ? path.dirname(repoDir) : null;
    const privacyProbe = addBullet(createEmptyPlaybook(), {
      content: "Manual lesson provenance", category: "general", source: "manual",
    }, sourceSession, config.scoring.decayHalfLifeDays);
    const policyWorkspaces = new Map<string, string>();
    const redactInput = await createRuleRedactor([privacyProbe], config, { workspace, repoRoot, policyWorkspaces });
    // Disabling redaction must not discard the origin of an instruction. Its
    // source policy can be enabled after the transcript has been archived.
    const unredactedSources = config.sanitization.enabled ? [] : [
      ...(await snapshotRuleSourceProvenance([privacyProbe], config)).workspaces,
      ...(repoRoot ? [repoRoot] : []),
    ].map(normalizeWorkspacePath);
    const sourceWorkspaces = [...new Set([workspace, ...policyWorkspaces.values(), ...unredactedSources])];
    // Check both operator spelling and resolved identity. Normalization must
    // not erase a protected segment or a boundary-sensitive source pattern.
    const sourceSelectors = [flags.workspace, workspace, flags.session, flags.session ? sourceSession : undefined];
    if (sourceSelectors
      .some(value => value !== undefined && redactInput(value) !== value)) {
      throw new Error("Lesson workspace or session is protected by source privacy; use an unprotected local selector");
    }
    const privacyInputs = [...sourceSelectors, ...checked.flatMap(entry => entry.success ? [
      entry.data.content, entry.data.category ?? "general", ...(entry.data.tags ?? []),
      entry.data.scopeKey, entry.data.scopeKey?.trim(),
    ] : [])].filter((value): value is string => value !== undefined);

    const perform = async (): Promise<LearnRulesResult> => {
      const result: LearnRulesResult = {
        success: false, target: flags.target, targetPath: redactInput(targetPath), dryRun: flags.dryRun,
        added: [], existing: [], failed: invalid.map(failure => ({ ...failure, error: redactInput(failure.error) })),
        summary: { total: lessons.length, added: 0, existing: 0, failed: 0 },
      };
      const playbook = await loadPlaybook(targetPath, { untrusted: flags.target === "repo" });
      const decisions = await loadRuleBlockDecisions(repoDir);
      const isBlocked = createRuleBlockFilter(decisions);
      const displayBullets: PlaybookBullet[] = [privacyProbe];
      const scopeOf = (rule: RuleScope): RuleScope => rule.scope === "workspace" && flags.target === "repo"
        ? { ...rule, workspace: rule.workspace?.trim() || repoRoot! } : rule;
      const describe = (bullet: PlaybookBullet, index: number): LearnedRuleResult => ({
        index, id: bullet.id, content: bullet.content, category: bullet.category,
        tags: [...bullet.tags], antiPattern: isAntiPattern(bullet), scope: bullet.scope,
        ...(bullet.scopeKey ? { scopeKey: bullet.scopeKey } : {}),
        ...(bullet.scope === "workspace" ? { workspace: scopeOf(bullet).workspace } : {}),
      });

      for (let index = 0; index < checked.length; index++) {
        const entry = checked[index];
        if (!entry.success) continue;
        const lesson = entry.data;
        const scope = lesson.scope ?? (flags.target === "repo" ? "workspace" : "global");
        if (scope === "workspace" && flags.target !== "repo") {
          result.failed.push({ index, error: "Workspace scope requires target repo" });
          continue;
        }
        const scopeKey = lesson.scopeKey?.trim();
        if (lesson.scopeKey && (redactInput(lesson.scopeKey) !== lesson.scopeKey || redactInput(scopeKey!) !== scopeKey)) {
          result.failed.push({ index, error: "The scope selector is protected by source privacy; use a non-sensitive exact selector" });
          continue;
        }
        const sanitizeText = (value: string) => redactInput(redactInput(value).trim());
        const proposal = {
          content: sanitizeText(lesson.content), category: sanitizeText(lesson.category ?? "general"),
          tags: [...new Set((lesson.tags ?? []).map(sanitizeText))],
          scope, ...(scopeKey ? { scopeKey } : {}),
          ...manualRuleKind(lesson.antiPattern ?? false), source: "manual" as const,
        };
        if (isBlocked({ ...proposal, content: lesson.content }, flags.target === "repo") ||
            isBlocked(proposal, flags.target === "repo")) {
          result.failed.push({ index, error: "This instruction is blocked by a prior forget decision" });
          continue;
        }
        const identityDigest = createHash("sha256").update(JSON.stringify([
          targetPath, ruleScopeKey(scopeOf(proposal)), proposal.isNegative, lesson.content.trim(),
        ])).digest("hex");
        // Separate digest chunks so ordinary secret redaction does not mistake
        // an opaque rule ID for a contiguous credential. Retain all 256 bits.
        const plannedId = `b-manual-${identityDigest.slice(0, 32)}-${identityDigest.slice(32)}`;
        // An older receipt still identifies this submission even if current
        // privacy changes its text. Never recreate it under the new spelling.
        const legacyId = `b-manual-${identityDigest}`;
        const identityMatches = playbook.bullets.filter(bullet => bullet.id === plannedId || bullet.id === legacyId);
        if (identityMatches.length && !identityMatches.every(bullet =>
          bullet.source === "manual" && bullet.validationHistory?.some(record =>
            record.method === "skipped" && record.reason === MANUAL_LESSON_REASON &&
            JSON.stringify(record.rule) === JSON.stringify(snapshotRuleDefinition(bullet))))) {
          result.failed.push({ index, error: "This lesson's stored instruction changed; review the existing rule instead of replaying it" });
          continue;
        }
        const matches = identityMatches.length ? identityMatches : playbook.bullets.filter(bullet =>
          sameRuleScope(scopeOf(bullet), scopeOf(proposal)) &&
          isAntiPattern(bullet) === proposal.isNegative &&
          (bullet.content === lesson.content.trim() || bullet.content === proposal.content));
        if (matches.length > 0) {
          const retired = (bullet: PlaybookBullet) => bullet.deprecated || bullet.state === "retired" || bullet.maturity === "deprecated";
          matches.sort((a, b) => Number(retired(a)) - Number(retired(b)) || a.id.localeCompare(b.id));
          const previous = matches[0];
          if (playbook.bullets.filter(bullet => bullet.id === previous.id).length !== 1) {
            result.failed.push({ index, error: "The matching rule has an ambiguous ID; repair duplicate IDs before learning it" });
            continue;
          }
          result.existing.push({ ...describe(previous, index), retired: retired(previous) });
          displayBullets.push(...matches);
          continue;
        }
        const validation = await validateRule(proposal.content, proposal.category, validationPeers(playbook, proposal), {
          skipSimilarity: true,
        });
        if (flags.strict && hasIssues(validation)) {
          result.failed.push({ index, error: "Lesson quality validation failed in strict mode", validation });
          continue;
        }
        const bullet = addBullet(playbook, { ...proposal, id: plannedId }, sourceSession, config.scoring.decayHalfLifeDays);
        // This is explicit agent-authored advice, not historical validation.
        // Retain the source policy even without a transcript, so later reads
        // from another project cannot drop the submitting project's privacy.
        bullet.validationHistory = sourceWorkspaces.map(sourceWorkspace => ({
          validatedAt: bullet.createdAt, sourceSession, sourceDiaryId: "", sourceWorkspace,
          rule: snapshotRuleDefinition(bullet), method: "skipped", suggestedState: "draft",
          reason: MANUAL_LESSON_REASON, evidence: [],
        }));
        result.added.push({ ...describe(bullet, index), validation });
        displayBullets.push(bullet);
      }

      // A writer may wait on the lock while a source tightens its privacy.
      // Recheck complete input before persisting, including boundary-sensitive
      // patterns that would disappear after trimming. Keep the selected owner
      // fixed and refresh only privacy; retrying can safely prepare new text.
      const refreshedConfig = { ...config, sanitization: (await loadConfig({}, { cwd: workspace })).sanitization };
      const refreshedPolicyWorkspaces = new Map<string, string>();
      const refreshedInput = await createRuleRedactor([privacyProbe], refreshedConfig, {
        workspace, repoRoot, policyWorkspaces: refreshedPolicyWorkspaces,
      });
      const refreshedUnredactedSources = refreshedConfig.sanitization.enabled ? [] : [
        ...(await snapshotRuleSourceProvenance([privacyProbe], refreshedConfig)).workspaces,
        ...(repoRoot ? [repoRoot] : []),
      ].map(normalizeWorkspacePath);
      const refreshedSources = new Set([workspace, ...refreshedPolicyWorkspaces.values(), ...refreshedUnredactedSources]);
      if (sourceWorkspaces.length !== refreshedSources.size || sourceWorkspaces.some(source => !refreshedSources.has(source)) ||
        privacyInputs.some(value => refreshedInput(value) !== redactInput(value) ||
        refreshedInput(redactInput(value).trim()) !== redactInput(redactInput(value).trim()))) {
        throw new Error("Source privacy changed while preparing these lessons; retry before saving");
      }

      // Resolve policies for every returned pre-existing rule before writing.
      // An unavailable original policy cannot turn a duplicate acknowledgement
      // into a disclosure or leave an unacknowledged partially saved batch.
      const redact = await createRuleRedactor(displayBullets, refreshedConfig, { workspace, repoRoot });
      if ([...result.added, ...result.existing].some(row => redact(row.id) !== row.id)) {
        // An acknowledgement must retain its exact addressable identity. A
        // masked ID cannot be used safely, and the raw ID may be protected.
        throw new Error("A lesson rule ID is protected by source privacy; review its identity before retrying");
      }
      result.targetPath = redact(targetPath);
      const protectValidation = (validation: ValidationResult): ValidationResult => ({
        ...validation, warnings: validation.warnings.map(warning => ({ ...warning, message: redact(warning.message) })),
      });
      for (const row of [...result.added, ...result.existing]) {
        row.content = redact(row.content);
        row.category = redact(row.category);
        row.tags = row.tags.map(redact);
        if (row.scopeKey) row.scopeKey = redact(row.scopeKey);
        if (row.workspace) row.workspace = redact(row.workspace);
        if (row.validation) row.validation = protectValidation(row.validation);
      }
      result.failed = result.failed.map(failure => ({ ...failure, error: redact(failure.error),
        ...(failure.validation ? { validation: protectValidation(failure.validation) } : {}),
      }));
      if (!flags.dryRun && result.added.length > 0 &&
        ruleBlockDecisionKey(decisions) !== ruleBlockDecisionKey(await loadRuleBlockDecisions(repoDir))) {
        throw new Error("Forget decisions changed while preparing these lessons; retry before saving");
      }
      if (result.added.length > 0 || result.existing.length > 0) {
        // The original lock authorizes only the original physical owner.
        // Re-resolve configuration, aliases and worktree selection after all
        // preparation, without reusing this request's earlier checkout cache.
        await withFreshWorkspaceCache(async () => {
          if (normalizeWorkspacePath(workspaceSelector) !== workspace) {
            throw new Error("Lesson destination changed while preparing these lessons; retry before saving");
          }
          const currentConfig = await loadConfig({}, { cwd: workspace });
          const currentRepoSelection = await resolveRepoPlaybookPath({ cwd: workspace });
          const currentGlobalPath = await resolvePlaybookStoragePath(currentConfig.playbookPath);
          const currentRepoPath = currentRepoSelection ? await resolvePlaybookStoragePath(currentRepoSelection) : null;
          if (currentGlobalPath !== globalPath || currentRepoPath !== repoPath) {
            throw new Error("Lesson destination changed while preparing these lessons; retry before saving");
          }
        });
      }
      if (!flags.dryRun && result.added.length > 0) {
        await savePlaybook(playbook, targetPath, { untrusted: flags.target === "repo" });
      } else if (!flags.dryRun && result.existing.length > 0) {
        // A previous atomic rename may have succeeded before its directory
        // flush failed. A retry acknowledges durability without rewriting or
        // reinforcing the instruction.
        const handle = await open(targetPath, "r+");
        try { await handle.sync(); } finally { await handle.close(); }
        await ensureDurableDirectory(path.dirname(targetPath));
      }
      result.failed.sort((a, b) => a.index - b.index);
      result.summary = { total: lessons.length, added: result.added.length,
        existing: result.existing.length, failed: result.failed.length };
      result.success = result.failed.length === 0;
      return result;
    };
    // Previews must not create a playbook, its directory, or a lock directory.
    return flags.dryRun || invalid.length === lessons.length ? perform() : withLock(targetPath, perform);
  });
}

async function handleBatchAdd(
  config: Awaited<ReturnType<typeof loadConfig>>,
  flags: { file?: string; category?: string; antiPattern?: boolean; check?: boolean; strict?: boolean; repo?: boolean },
  targetPath: string,
  defaultScope: "global" | "workspace",
  sourceSession: string,
): Promise<BatchAddResult> {
  const result: BatchAddResult = {
    success: false,
    added: [],
    skipped: [],
    failed: [],
    summary: { total: 0, succeeded: 0, skipped: 0, failed: 0 },
  };

  // Read input
  let rawInput: string;
  try {
    if (flags.file === "-") {
      rawInput = await readStdinText({ maxBytes: PLAYBOOK_INPUT_LIMITS.maxBytes });
    } else {
      // Read from file
      rawInput = await readBoundedFile(expandPath(flags.file!), PLAYBOOK_INPUT_LIMITS.maxBytes);
    }
  } catch (err: any) {
    result.failed.push({
      content: `[file: ${flags.file}]`,
      error: `Failed to read input: ${err.message}`,
    });
    result.summary.total = 1;
    result.summary.failed = 1;
    return result;
  }

  // Parse JSON
  let rules: unknown[];
  try {
    const parsed = parseJsonInput(rawInput, PLAYBOOK_INPUT_LIMITS, flags.file || "batch input");
    if (!Array.isArray(parsed)) {
      throw new Error("Input must be a JSON array");
    }
    rules = parsed;
  } catch (err: any) {
    result.failed.push({
      content: "[input]",
      error: `Invalid JSON: ${err.message}`,
    });
    result.summary.total = 1;
    result.summary.failed = 1;
    return result;
  }

  if (rules.length === 0) {
    result.success = true;
    return result;
  }

  result.summary.total = rules.length;

  // The similarity half of --check embeds, so it must respect the same
  // posture as every other semantic path (#75) — otherwise --check would
  // download the model behind the back of a user who opted out. Resolved once
  // for the whole batch.
  const semanticEnabled = flags.check ? (await resolveSemanticEnabled(config)).enabled : false;
  const ruleSchema = BatchRuleSchema.refine(rule => rule.scope !== "workspace" || flags.repo === true, {
    path: ["scope"], message: "Workspace scope requires --repo so its owning repository is known",
  });

  // Process rules within a single lock
  await withLock(targetPath, async () => {
    const { loadPlaybook } = await import("../playbook.js");
    const playbook = await loadPlaybook(targetPath);
    const existing = indexSessionExtractions(playbook, sourceSession);
    const creditedIds = new Set<string>();

    for (let i = 0; i < rules.length; i++) {
      const raw = rules[i];

      // Validate schema
      const validated = ruleSchema.safeParse(raw);
      if (!validated.success) {
        if (result.failed.length < MAX_IMPORT_DIAGNOSTICS) {
          const content =
            typeof raw === "object" && raw !== null && "content" in raw &&
            typeof (raw as any).content === "string"
              ? (raw as any).content.slice(0, 50)
              : `[item ${i}]`;
          result.failed.push({
            content,
            error: formatValidationIssues(validated.error),
          });
        }
        continue;
      }

      const rule = validated.data;

      // Use per-rule category or fall back to flag category or "general"
      const category = rule.category || flags.category || "general";
      const antiPattern = rule.antiPattern ?? flags.antiPattern ?? false;
      const applicability = { scope: rule.scope ?? defaultScope,
        ...(rule.scopeKey === undefined ? {} : { scopeKey: rule.scopeKey }) };
      const proposal = { ...applicability, ...manualRuleKind(antiPattern) };
      const key = extractionKey(category, rule.content, antiPattern, applicability);
      const previous = existing.get(key);
      if (previous) {
        result.skipped.push({
          content: rule.content.slice(0, 50), reason: "Already extracted from this session",
        });
        result.summary.skipped++;
        if (previous.id.startsWith(ONBOARD_ID_PREFIX)) creditedIds.add(previous.id);
        continue;
      }

      // Validate if --check flag is set
      let validation: ValidationResult | undefined;
      if (flags.check) {
        validation = await validateRule(rule.content, category, validationPeers(playbook, proposal), {
          skipSimilarity: !semanticEnabled,
          model: config.embeddingModel,
          config,
        });

        // In strict mode, skip rules with issues
        if (flags.strict && hasIssues(validation)) {
          result.skipped.push({
            content: rule.content.slice(0, 50),
            reason: "Validation failed in strict mode",
            validation,
          });
          result.summary.skipped++;
          continue;
        }
      }

      try {
        const bullet = addBullet(
          playbook,
          {
            id: sourceSession === "manual-cli" ? undefined : ONBOARD_ID_PREFIX + randomUUID(),
            content: rule.content,
            category,
            ...proposal,
          },
          sourceSession,
          config.scoring.decayHalfLifeDays,
        );

        if (sourceSession !== "manual-cli") {
          existing.set(key, bullet);
          creditedIds.add(bullet.id);
        }
        result.added.push({
          id: bullet.id,
          content: rule.content,
          category,
          ...applicability,
          validation,
        });
        result.summary.succeeded++;
      } catch (err: any) {
        if (result.failed.length < MAX_IMPORT_DIAGNOSTICS) {
          result.failed.push({
            content: rule.content.slice(0, 50),
            error: (err.message || "Unknown error").slice(0, 1000),
          });
        }
      }
    }

    // Save if any were added
    if (result.added.length > 0) {
      await savePlaybook(playbook, targetPath);
    }
    if (creditedIds.size) await markSessionProcessed(sourceSession, [...creditedIds]);
  });

  result.summary.failed = result.summary.total - result.summary.succeeded - result.summary.skipped;
  result.success = result.summary.failed === 0;

  return result;
}

export async function playbookCommand(
  action: "list" | "add" | "remove" | "get" | "decay" | "export" | "import" | "scrub" | "conflicts" | "repair" | "archive",
  args: string[],
  flags: {
    category?: string;
    antiPattern?: boolean;
    json?: boolean;
    format?: "json" | "toon";
    stats?: boolean;
    hard?: boolean;
    yes?: boolean;
    dryRun?: boolean;
    reason?: string;
    all?: boolean;
    replace?: boolean;
    file?: string;
    session?: string;
    check?: boolean;
    strict?: boolean;
    repo?: boolean;
    global?: boolean;
    fromSessions?: string[];
    cmSubprocessCalls?: boolean;
    deprecateOrphans?: boolean;
    stripEmbeddings?: boolean;
    recoverLimits?: boolean;
    retired?: boolean;
  },
) {
  const startedAtMs = Date.now();
  const command = `playbook:${action}`;
  // Explicit file repair must also work when unrelated configuration is broken.
  if (action === "repair") {
    await handleRepair(flags, command, startedAtMs);
    return;
  }
  if (action === "archive") {
    await handleArchive(flags, command, startedAtMs);
    return;
  }
  const config = await loadConfig();

  if (action === "scrub") {
    await handleScrub(config, flags, command, startedAtMs);
    return;
  }

  if (action === "conflicts") {
    await handleConflicts(config, flags, command, startedAtMs);
    return;
  }

  if (action === "decay") {
    const id = args[0]?.trim();
    const value = args[1]?.trim();
    if (!id || !value) {
      reportError("Rule ID and a positive half-life in days or 'inherit' are required", {
        code: ErrorCode.MISSING_REQUIRED,
        details: { usage: "cm playbook decay <id> <days|inherit> [--repo|--global]" },
        json: flags.json, command, startedAtMs,
      });
      return;
    }
    const days = value === "inherit" ? undefined : Number(value);
    if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
      reportError("Half-life must be a finite positive number of days or 'inherit'", {
        code: ErrorCode.INVALID_INPUT,
        details: { halfLife: value },
        json: flags.json, command, startedAtMs,
      });
      return;
    }
    if (flags.repo && flags.global) {
      reportError("Choose either --repo or --global for the rule's playbook", {
        code: ErrorCode.INVALID_INPUT, json: flags.json, command, startedAtMs,
      });
      return;
    }

    const repoPath = flags.global ? null : await resolveRepoPlaybookPath();
    if (flags.repo && !repoPath) {
      reportError("Not in a git repository. Cannot select a repo playbook.", {
        code: ErrorCode.CONFIG_INVALID, json: flags.json, command, startedAtMs,
      });
      return;
    }
    let targetPath = flags.repo && repoPath ? repoPath : config.playbookPath;
    if (!flags.repo && repoPath && await fileExists(repoPath)) {
      const repo = await loadPlaybook(repoPath);
      if (repo.bullets.some(bullet => bullet.id === id)) targetPath = repoPath;
    }
    const target = targetPath === repoPath ? "repo" : "global";

    // Freeze the selected owner before taking its lock. If its rule disappears
    // meanwhile, report that fact instead of changing a shadowed global rule.
    await withLock(targetPath, async () => {
      const playbook = await loadPlaybook(targetPath);
      const matches = playbook.bullets.filter(bullet => bullet.id === id);
      if (matches.length > 1) {
        reportAmbiguousBullet(id, targetPath, { json: flags.json, command, startedAtMs });
        return;
      }
      const bullet = matches[0];
      if (!bullet) {
        reportError(`Bullet '${id}' not found in the selected ${target} playbook`, {
          code: ErrorCode.BULLET_NOT_FOUND,
          details: { bulletId: id, target, path: targetPath },
          json: flags.json, command, startedAtMs,
        });
        return;
      }

      const previousDecay = getConfidenceDecayPolicy(bullet, config);
      const changed = bullet.confidenceDecayHalfLifeDays !== days;
      if (changed) {
        if (days === undefined) delete bullet.confidenceDecayHalfLifeDays;
        else bullet.confidenceDecayHalfLifeDays = days;
        bullet.updatedAt = now();
        // Recalculate current trust without reviving a retired rule or altering
        // any of the feedback events that support its history.
        if (!bullet.deprecated && bullet.maturity !== "deprecated" && bullet.state !== "retired") {
          updateFeedbackMaturity(bullet, config);
        }
        await savePlaybook(playbook, targetPath);
      }
      const decay = getConfidenceDecayPolicy(bullet, config);
      if (flags.json) {
        printJsonResult(command, {
          bulletId: id, target, targetPath, changed, previousDecay, decay,
          maturity: bullet.maturity,
          effectiveScore: getEffectiveScore(bullet, config),
        }, { startedAtMs });
      } else {
        console.log(`${icon("success")} ${id}: confidence half-life ${decay.halfLifeDays} days (${decay.mode})`);
      }
    });
    return;
  }

  if (action === "export") {
    const progressFormat = flags.json ? "json" : "text";
    const exportProgress = createProgress({
      message: "Exporting playbook...",
      format: progressFormat,
      stream: process.stderr,
    });
    exportProgress.update(0, "Exporting playbook...");
    try {
      const sources = await loadMergedPlaybookWithSources(config);
      const selected = flags.all ? sources.playbook.bullets : getActiveBullets(sources.playbook);
      // Source policies must be resolved before portability strips provenance.
      const playbook = await projectPlaybookForExport({ ...sources.playbook, bullets: selected }, config, {
        repoRoot: sources.repoRoot, portable: true,
      });
      const exportedBullets = playbook.bullets.map(prepareBulletForExport);
      const exportData = {
        schema_version: playbook.schema_version,
        name: playbook.name || "exported-playbook",
        description: playbook.description || "Exported from cass-memory",
        metadata: {
          ...playbook.metadata,
          exportedAt: now(),
          exportedBulletCount: exportedBullets.length,
        },
        deprecatedPatterns: playbook.deprecatedPatterns,
        bullets: exportedBullets,
      };

      exportProgress.complete(`Export ready (${exportedBullets.length} bullets)`);
      if (flags.json) {
        printJsonResult(command, exportData, { startedAtMs });
      } else {
        console.log(yaml.stringify(exportData));
      }
    } catch (err) {
      exportProgress.fail("Export stopped before publishing memory");
      reportError(err instanceof Error ? err : String(err), {
        code: err instanceof RuleExportPrivacyError ? ErrorCode.VALIDATION_FAILED : ErrorCode.INTERNAL_ERROR,
        json: flags.json, command, startedAtMs,
      });
    }
    return;
  }

  if (action === "import") {
    const filePath = args[0];
    if (!filePath) {
      reportError("File path required for import", {
        code: ErrorCode.MISSING_REQUIRED,
        details: { missing: "filePath", usage: "cm playbook import <file>" },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    const repoPath = flags.repo ? await resolveRepoPlaybookPath() : null;
    if (flags.repo && !repoPath) {
      reportError("Not in a git repository. Cannot import to repo playbook.", {
        code: ErrorCode.CONFIG_INVALID,
        hint: "Run inside a git repo or omit --repo",
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }
    const targetPath = repoPath ?? config.playbookPath;

    const progressFormat = flags.json ? "json" : "text";
    const expandedFilePath = expandPath(filePath);

    // Check file exists
    if (!(await fileExists(expandedFilePath))) {
      reportError(`File not found: ${expandedFilePath}`, {
        code: ErrorCode.FILE_NOT_FOUND,
        details: { path: expandedFilePath },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    // Read and parse file
    let format: "yaml" | "json" | undefined;
    let importedData: any;
    try {
      const content = await readBoundedFile(expandedFilePath, PLAYBOOK_INPUT_LIMITS.maxBytes);
      format = detectFormat(content, expandedFilePath);
      if (format === "json") {
        importedData = parseJsonInput(content, PLAYBOOK_INPUT_LIMITS, expandedFilePath);
      } else {
        importedData = parseYamlInput(content, PLAYBOOK_INPUT_LIMITS, expandedFilePath);
      }
    } catch (err: any) {
      const message = err?.message || String(err);
      reportError(`Parse error: ${message}`, {
        code: ErrorCode.INVALID_INPUT,
        details: { format, path: filePath },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    // Allow importing files that contain a standard cm JSON envelope (e.g. playbook export --json output).
    if (
      importedData &&
      typeof importedData === "object" &&
      !Array.isArray(importedData) &&
      "success" in importedData &&
      "data" in importedData
    ) {
      importedData = (importedData as any).data;
    }

    // Validate imported bullets
    const importedBullets: PlaybookBullet[] = [];
    const validationErrors: string[] = [];
    let validationFailureCount = 0;

    const bulletsArray = importedData?.bullets || importedData;
    if (!Array.isArray(bulletsArray)) {
      reportError("Invalid format: expected bullets array", {
        code: ErrorCode.INVALID_INPUT,
        details: { expected: "array", path: filePath },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    const patterns = PlaybookSchema.shape.deprecatedPatterns.safeParse(importedData?.deprecatedPatterns);
    if (!patterns.success) {
      reportError("Invalid deprecated patterns in imported playbook", {
        code: ErrorCode.VALIDATION_FAILED,
        details: { path: filePath, errors: formatValidationIssues(patterns.error) },
        json: flags.json, command, startedAtMs,
      });
      return;
    }

    const validateProgress = createProgress({
      message: "Validating imported bullets...",
      total: bulletsArray.length,
      showEta: true,
      format: progressFormat,
      stream: process.stderr,
    });
    validateProgress.update(0, "Validating imported bullets...");

    for (let i = 0; i < bulletsArray.length; i++) {
      validateProgress.update(i + 1, "Validating imported bullets...");
      try {
        // Add required fields if missing
        const bullet = {
          ...bulletsArray[i],
          createdAt: bulletsArray[i].createdAt || now(),
          updatedAt: bulletsArray[i].updatedAt || now(),
          helpfulCount: bulletsArray[i].helpfulCount ?? 0,
          harmfulCount: bulletsArray[i].harmfulCount ?? 0,
          feedbackEvents: bulletsArray[i].feedbackEvents || [],
          tags: bulletsArray[i].tags || [],
          sourceSessions: bulletsArray[i].sourceSessions || [],
          sourceAgents: bulletsArray[i].sourceAgents || [],
          deprecated: bulletsArray[i].deprecated ?? false,
          pinned: bulletsArray[i].pinned ?? false,
        };
        const validated = PlaybookBulletSchema.parse(bullet);
        importedBullets.push(validated);
      } catch (err: any) {
        validationFailureCount++;
        if (validationErrors.length < MAX_IMPORT_DIAGNOSTICS) {
          const message = err instanceof z.ZodError
            ? formatValidationIssues(err)
            : String(err.message || err).slice(0, 1000);
          validationErrors.push(`Bullet ${i}: ${message}`);
        }
      }
    }

    validateProgress.complete("Validation complete");

    if (validationFailureCount > 0 && importedBullets.length === 0) {
      reportError("All bullets failed validation", {
        code: ErrorCode.VALIDATION_FAILED,
        details: { errors: validationErrors, failed: validationFailureCount, path: filePath },
        json: flags.json,
        command,
        startedAtMs,
      });
      if (!flags.json) {
        validationErrors.forEach((e) => console.error(`  - ${e}`));
      }
      return;
    }

    const mergeProgress = createProgress({
      message: "Importing playbook...",
      total: importedBullets.length,
      showEta: true,
      format: progressFormat,
      stream: process.stderr,
    });
    mergeProgress.update(0, "Merging bullets...");
    let added = 0;
    let skipped = 0;
    let updated = 0;
    let merged = 0;
    let feedbackMerged = 0;
    const mergedInto: Array<{ importedId: string; existingId: string; how: "exact" | "similar" }> =
      [];
    let conflicts: Array<{
      importedId: string;
      existingId: string;
      reason: string;
      /** Clause a is the imported rule; clause b is the existing rule. */
      evidence: BulletConflictPair["evidence"];
    }> = [];

    // Merge with existing playbook. Beyond ids, rules are matched by content
    // (exact, or word overlap >= dedupSimilarityThreshold) so a teammate's
    // copy of a rule under another id merges its track record into ours
    // instead of becoming a duplicate.
    await withLock(targetPath, async () => {
      const existingPlaybook = await loadPlaybook(targetPath);
      const existingIds = new Set<string>();
      const duplicateIds = new Set<string>();
      const rejectAmbiguousTarget = (id: string): boolean => {
        if (!duplicateIds.has(id)) return false;
        mergeProgress.fail("Import stopped before saving");
        reportAmbiguousBullet(id, targetPath, { json: flags.json, command, startedAtMs });
        return true;
      };
      const isActive = (b: PlaybookBullet) =>
        !(b.deprecated || b.maturity === "deprecated" || b.state === "retired");
      // Lifecycle links and validation receipts bind exact rule IDs. Collapsing
      // either endpoint into a same-text rule would orphan retirement history
      // or prevent a later feedback correction from withdrawing its warning.
      // Inspect both sides before merging so file order and partial imports
      // cannot change which identities survive.
      const identityBoundIds = new Set<string>();
      const transferredInversions = new Set<string>();
      for (const bullets of [existingPlaybook.bullets, importedBullets]) {
        for (const bullet of bullets) {
          if (bullet.replacedBy) {
            identityBoundIds.add(bullet.id);
            identityBoundIds.add(bullet.replacedBy);
            if (bullet.deprecationReason === `Inverted to anti-pattern: ${bullet.replacedBy}`) {
              transferredInversions.add(feedbackDefinitionHash(bullet));
            }
          }
          if (bullet.feedbackInversion) {
            identityBoundIds.add(bullet.id);
            identityBoundIds.add(bullet.feedbackInversion.sourceId);
            if (isActive(bullet)) transferredInversions.add(bullet.feedbackInversion.sourceDefinitionHash);
          }
          for (const record of bullet.validationHistory ?? []) {
            for (const replaced of record.replacedRules ?? []) {
              identityBoundIds.add(bullet.id);
              identityBoundIds.add(replaced.id);
            }
          }
        }
      }
      const byHash = new Map<string, PlaybookBullet[]>();
      const indexBullet = (bullet: PlaybookBullet): void => {
        if (!isActive(bullet)) return;
        const hash = ruleTextKey(bullet.content);
        const bucket = byHash.get(hash) ?? [];
        bucket.push(bullet);
        byHash.set(hash, bucket);
      };
      const compatibleRule = (a: PlaybookBullet, b: PlaybookBullet): boolean => sameRuleInterpretation(a, b) && sameRuleScope(a, b, {
        // --repo explicitly binds portable rules to this repository. A global
        // import cannot infer which repository an omitted workspace meant.
        allowImplicitWorkspace: Boolean(flags.repo),
      });
      const canMergeContent = (a: PlaybookBullet, b: PlaybookBullet): boolean =>
        !identityBoundIds.has(a.id) && !identityBoundIds.has(b.id) && compatibleRule(a, b);
      for (const b of existingPlaybook.bullets) {
        if (existingIds.has(b.id)) duplicateIds.add(b.id);
        existingIds.add(b.id);
        indexBullet(b);
      }
      const threshold =
        typeof config.dedupSimilarityThreshold === "number" ? config.dedupSimilarityThreshold : 0.85;
      const newlyAdded: PlaybookBullet[] = [];
      const mergedInversions: Array<{ source: PlaybookBullet; imported: PlaybookBullet }> = [];
      const newHarmfulEvidence = new Set<PlaybookBullet>();

      for (let i = 0; i < importedBullets.length; i++) {
        const bullet = importedBullets[i];
        if (rejectAmbiguousTarget(bullet.id)) return;
        const sameId = existingIds.has(bullet.id)
          ? existingPlaybook.bullets.find((b) => b.id === bullet.id)
          : undefined;
        // A replacement keeps the rule's identity and its consumed records.
        if (flags.replace && sameId) mergeFeedbackExclusions(bullet, sameId);
        normalizeImportedFeedback(bullet, config);
        if (sameId) {
          if (flags.replace) {
            const idx = existingPlaybook.bullets.indexOf(sameId);
            const oldHash = ruleTextKey(sameId.content);
            const remaining = (byHash.get(oldHash) ?? []).filter((b) => b.id !== sameId.id);
            if (remaining.length > 0) byHash.set(oldHash, remaining);
            else byHash.delete(oldHash);
            existingPlaybook.bullets[idx] = bullet;
            indexBullet(bullet);
            newlyAdded.push(bullet);
            updated++;
          } else if (ruleTextKey(sameId.content) === ruleTextKey(bullet.content) && compatibleRule(sameId, bullet)) {
            const fresh = mergeImportedBullet(sameId, bullet, config);
            feedbackMerged += fresh;
            // A newly independent harmful observation against this rule's ID
            // can cross the inversion threshold, just like a local mark.
            if (fresh && sameId.feedbackEvents.slice(-fresh).some(event => event.type === "harmful")) {
              newHarmfulEvidence.add(sameId);
            }
            if (bullet.replacedBy && !sameId.replacedBy) mergedInversions.push({ source: sameId, imported: bullet });
            merged++;
          } else {
            skipped++;
          }
        } else if (!isActive(bullet)) {
          existingPlaybook.bullets.push(bullet);
          existingIds.add(bullet.id);
          added++;
        } else {
          const exact = byHash.get(ruleTextKey(bullet.content))?.find((b) => canMergeContent(b, bullet));
          const similar =
            exact ??
            (tokenize(bullet.content).length >= MIN_TOKENS_FOR_SIMILAR_MERGE
              ? existingPlaybook.bullets.find(
                  (b) =>
                    isActive(b) &&
                    canMergeContent(b, bullet) &&
                    tokenize(b.content).length >= MIN_TOKENS_FOR_SIMILAR_MERGE &&
                    jaccardSimilarity(b.content, bullet.content) >= threshold &&
                    // "Mock X" and "Never mock X" overlap almost entirely.
                    !directivesDisagree(
                      splitDirectiveClauses(b.content),
                      splitDirectiveClauses(bullet.content),
                    ),
                )
              : undefined);
          if (similar) {
            if (rejectAmbiguousTarget(similar.id)) return;
            feedbackMerged += mergeImportedBullet(similar, bullet, config);
            mergedInto.push({
              importedId: bullet.id,
              existingId: similar.id,
              how: exact ? "exact" : "similar",
            });
            merged++;
          } else {
            existingPlaybook.bullets.push(bullet);
            existingIds.add(bullet.id);
            indexBullet(bullet);
            newlyAdded.push(bullet);
            added++;
          }
        }
        mergeProgress.update(i + 1, "Merging bullets...");
      }

      // The warning may occur before or after its source in either file.
      if (mergedInversions.length) {
        const warnings = new Map(existingPlaybook.bullets.filter(rule => rule.feedbackInversion).map(rule => [rule.id, rule]));
        for (const { source, imported } of mergedInversions) {
          const warning = warnings.get(imported.replacedBy!);
          if (warning && !duplicateIds.has(warning.id)) linkImportedFeedbackInversion(source, imported, warning, config);
        }
      }

      // Corrections imported from another agent withdraw derived warnings in
      // the same saved image, before those warnings can re-enter retrieval.
      reconcileFeedbackInversions(existingPlaybook, config);
      const generatedWarnings: Array<{ sourceId: string; warningId: string }> = [];
      for (const rule of newHarmfulEvidence) {
        // A partial transfer might bring the source before its reserved
        // replacement. Only mint a warning when no transferred link owns it.
        if (!transferredInversions.has(feedbackDefinitionHash(rule))) {
          const inversion = applyFeedbackInversion(existingPlaybook, rule, config, { newHarmfulEvidence: true });
          if (inversion) generatedWarnings.push({ sourceId: rule.id, warningId: inversion.antiPatternId });
        }
      }

      // Contradictions between what was just imported and what was already there.
      const addedIds = new Set(newlyAdded.map((b) => b.id));
      const sources = repoPath
        ? { repoRoot: path.dirname(path.dirname(repoPath)), repoBulletIds: existingIds }
        : undefined;
      conflicts = findBulletConflicts(existingPlaybook.bullets, sources)
        .filter((p) => addedIds.has(p.a.id) !== addedIds.has(p.b.id))
        .map((p) =>
          addedIds.has(p.a.id)
            ? { importedId: p.a.id, existingId: p.b.id, reason: p.reason, evidence: p.evidence }
            : {
                importedId: p.b.id,
                existingId: p.a.id,
                reason: p.reason,
                evidence: {
                  ...p.evidence,
                  aClause: p.evidence.bClause,
                  bClause: p.evidence.aClause,
                },
              },
        );

      // Match the global/repo merge policy: retain the existing warning for
      // each exact pattern, and add previously unknown warnings in file order.
      const knownPatterns = new Set(existingPlaybook.deprecatedPatterns.map(entry => entry.pattern));
      let deprecatedPatternsAdded = 0;
      for (const entry of patterns.data) {
        if (knownPatterns.has(entry.pattern)) continue;
        existingPlaybook.deprecatedPatterns.push(entry);
        knownPatterns.add(entry.pattern);
        deprecatedPatternsAdded++;
      }
      mergeProgress.update(importedBullets.length, "Saving playbook...");
      await savePlaybook(existingPlaybook, targetPath);
      mergeProgress.complete(
        `Import complete (${added} added, ${merged} merged, ${updated} updated, ${skipped} skipped)`,
      );

      if (flags.json) {
        printJsonResult(
          command,
          {
            file: filePath,
            target: targetPath,
            added,
            merged,
            feedbackEventsMerged: feedbackMerged,
            ...(generatedWarnings.length ? { generatedWarnings } : {}),
            deprecatedPatternsAdded,
            mergedInto,
            skipped,
            updated,
            conflicts,
            validationFailureCount,
            validationWarnings: validationErrors.length > 0 ? validationErrors : undefined,
          },
          { startedAtMs },
        );
      } else {
        console.log(chalk.green(`${icon("success")} Imported playbook from ${filePath}`));
        console.log(chalk.dim(`  Target: ${targetPath}`));
        console.log(`  - ${chalk.green(added)} bullets added`);
        if (deprecatedPatternsAdded > 0) console.log(`  - ${deprecatedPatternsAdded} deprecation warnings added`);
        for (const { sourceId, warningId } of generatedWarnings) {
          console.log(`  - Created warning ${warningId} from shared harmful feedback on ${sourceId}`);
        }
        if (merged > 0) {
          console.log(
            `  - ${chalk.cyan(merged)} bullets merged into existing rules (${feedbackMerged} feedback events combined)`,
          );
        }
        console.log(`  - ${chalk.yellow(skipped)} bullets skipped (already exist)`);
        if (conflicts.length > 0) {
          console.log(
            chalk.yellow(
              `  - ${conflicts.length} imported rule(s) may contradict existing ones; review: ${getCliName()} playbook conflicts`,
            ),
          );
        }
        if (updated > 0) {
          console.log(`  - ${chalk.blue(updated)} bullets updated`);
        }
        if (validationFailureCount > 0) {
          console.log(chalk.yellow(`  - ${validationFailureCount} bullets failed validation`));
        }
      }
    });
    return;
  }

  if (action === "get") {
    const id = args[0];
    if (!id) {
      reportError("Bullet ID required for get", {
        code: ErrorCode.MISSING_REQUIRED,
        details: { missing: "bulletId", usage: "cm playbook get <bulletId>" },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    const sources = await loadMergedPlaybookWithSources(config);
    const playbook = sources.playbook;
    const bullet = findBullet(playbook, id);

    if (!bullet) {
      const allBullets = playbook.bullets || [];
      const similar = findSimilarIds(allBullets, id);
      const hint = similar.length > 0 ? `Did you mean: ${similar.join(", ")}?` : undefined;

      reportError(`Bullet '${id}' not found`, {
        code: ErrorCode.BULLET_NOT_FOUND,
        hint,
        details: { bulletId: id, suggestions: similar.length > 0 ? similar : undefined },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    const effectiveScore = getEffectiveScore(bullet, config);
    const decayedCounts = getDecayedCounts(bullet, config);
    const decay = getConfidenceDecayPolicy(bullet, config);
    const redact = await createRuleRedactor([bullet], config, { repoRoot: sources.repoRoot });
    const displayed = redactPlaybookForDisplay({ ...playbook, bullets: [bullet] }, redact).bullets[0];

    if (flags.json) {
      const ageMs = Date.now() - new Date(bullet.createdAt).getTime();
      const ageDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));

      // Detailed archive excerpts are available through why's source-aware
      // sanitization, not incidental full-rule serialization.
      printJsonResult(
        command,
        {
          bullet: {
            ...displayed,
            effectiveScore,
            decayedHelpful: decayedCounts.decayedHelpful,
            decayedHarmful: decayedCounts.decayedHarmful,
            ageDays,
            decay,
          },
        },
        { startedAtMs },
      );
    } else {
      console.log(formatBulletDetails(displayed, effectiveScore, decayedCounts, decay));
    }
    return;
  }

  if (action === "list") {
    const formatCheck = validateOneOf(flags.format, "format", ["json", "toon"] as const, {
      allowUndefined: true,
      caseInsensitive: true,
    });
    if (!formatCheck.ok) {
      reportError(formatCheck.message, {
        code: ErrorCode.INVALID_INPUT,
        details: formatCheck.details,
        hint: "Valid formats: json, toon",
        json: flags.json,
        format: flags.format,
        command,
        startedAtMs,
      });
      return;
    }
    const normalizedFlags = {
      ...flags,
      ...(formatCheck.value !== undefined ? { format: formatCheck.value } : {}),
    };

    const sources = await loadMergedPlaybookWithSources(config);
    const playbook = sources.playbook;
    let bullets = getActiveBullets(playbook);

    if (flags.category) {
      bullets = bullets.filter((b: any) => b.category === flags.category);
    }
    const redact = await createRuleRedactor(bullets, config, { repoRoot: sources.repoRoot });
    bullets = redactPlaybookForDisplay({ ...playbook, bullets }, redact).bullets;

    const wantsJson = isJsonOutput(normalizedFlags);
    const wantsToon = isToonOutput(normalizedFlags);
    if (wantsJson || wantsToon) {
      printStructuredResult(command, { bullets }, normalizedFlags, { startedAtMs });
    } else {
      const style = getOutputStyle();
      const cli = getCliName();
      const maxWidth = Math.min(style.width, 84);
      const divider = chalk.dim(formatRule("─", { maxWidth }));
      const wrapWidth = Math.max(24, maxWidth - 6);

      console.log(chalk.bold(`PLAYBOOK RULES (${bullets.length}):`));
      console.log(divider);

      if (bullets.length === 0) {
        console.log(chalk.dim("(No active rules found)"));
        console.log(
          chalk.gray(
            `${formatTipPrefix()}Try '${cli} reflect' to learn rules from sessions, or '${cli} playbook add "..."'.`,
          ),
        );
        return;
      }

      for (const b of bullets) {
        const score = getEffectiveScore(b, config);
        const scoreColor = score >= 5 ? chalk.green : score >= 0 ? chalk.white : chalk.red;
        const scoreLabel = Number.isFinite(score) ? scoreColor(score.toFixed(1)) : chalk.dim("n/a");

        const pinnedLabel = b.pinned ? chalk.blue(` ${iconPrefix("pin")}PINNED`) : "";
        const meta = chalk.dim(
          ` ${b.category}/${b.scope} • ${b.kind} • ${b.maturity} • score ${scoreLabel}`,
        );
        console.log(chalk.bold(`[${b.id}]`) + meta + pinnedLabel);

        const preview = String(b.content || "")
          .trim()
          .replace(/\s+/g, " ");
        const wrapped = wrapText(preview, wrapWidth);
        for (const line of wrapped.slice(0, 2)) {
          console.log(chalk.gray(`  ${line}`));
        }
        if (wrapped.length > 2) {
          console.log(chalk.dim("  …"));
        }
      }

      console.log("");
      console.log(
        chalk.gray(`${formatTipPrefix()}Use '${cli} playbook get <id>' for full details.`),
      );
    }
    return;
  }

  if (action === "add") {
    const sessionPath = normalizeSessionPath(flags.session ?? "");
    if (flags.session !== undefined && !sessionPath) {
      reportError("Session path must be non-empty", {
        code: ErrorCode.INVALID_INPUT,
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }
    const sourceSession = sessionPath || "manual-cli";
    const content = args[0];
    if (!flags.file && !content) {
      reportError("Content required for add", {
        code: ErrorCode.MISSING_REQUIRED,
        details: { missing: "content", usage: "cm playbook add <content>" },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    const repoPath = flags.repo ? await resolveRepoPlaybookPath() : null;
    if (flags.repo && !repoPath) {
      reportError("Not in a git repository. Cannot add to repo playbook.", {
        code: ErrorCode.CONFIG_INVALID,
        hint: "Run inside a git repo or omit --repo",
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }
    const targetPath = repoPath ?? config.playbookPath;
    const scope = flags.repo ? "workspace" : "global";

    if (flags.file) {
      const result = await handleBatchAdd(config, flags, targetPath, scope, sourceSession);

      if (flags.json) {
        // Include target info in JSON output
        const jsonResult = {
          ...result,
          target: flags.repo ? "repo" : "global",
          targetPath,
        };
        printJsonResult(command, jsonResult, { startedAtMs });
      } else {
        const targetLabel = flags.repo
          ? chalk.cyan("(repo playbook)")
          : chalk.dim("(global playbook)");
        console.log(chalk.bold(`BATCH ADD RESULTS ${targetLabel}`));
        console.log("");
        if (result.added.length > 0) {
          console.log(chalk.green(`${icon("success")} Added ${result.added.length} rules:`));
          for (const r of result.added) {
            console.log(chalk.dim(`  ${r.id}: ${truncate(r.content, 60)}`));
          }
        }
        if (result.skipped.length > 0) {
          console.log("");
          console.log(
            chalk.yellow(`${icon("skipped")} Skipped ${result.skipped.length} rules:`),
          );
          for (const r of result.skipped) {
            console.log(chalk.dim(`  "${truncate(r.content, 40)}": ${r.reason}`));
          }
        }
        if (result.failed.length > 0) {
          console.log("");
          const examples = result.summary.failed > result.failed.length
            ? ` (showing first ${result.failed.length})` : "";
          console.log(chalk.red(`${icon("failure")} Failed ${result.summary.failed} rules${examples}:`));
          for (const r of result.failed) {
            console.log(chalk.dim(`  "${truncate(r.content, 40)}": ${r.error}`));
          }
        }
        console.log("");
        const parts = [`${result.summary.succeeded} added`];
        if (result.summary.skipped > 0) parts.push(`${result.summary.skipped} skipped`);
        if (result.summary.failed > 0) parts.push(`${result.summary.failed} failed`);
        console.log(chalk.dim(`Summary: ${parts.join(", ")} (${result.summary.total} total)`));
      }
      return;
    }

    await withLock(targetPath, async () => {
      const { loadPlaybook } = await import("../playbook.js");
      const playbook = await loadPlaybook(targetPath);
      const category = flags.category || "general";
      const proposal = { scope, ...manualRuleKind(flags.antiPattern ?? false) } as const;
      const previous = indexSessionExtractions(playbook, sourceSession)
        .get(extractionKey(category, content, flags.antiPattern ?? false, proposal));
      if (sessionPath && previous) {
        if (previous.id.startsWith(ONBOARD_ID_PREFIX)) {
          await markSessionProcessed(sessionPath, [previous.id]);
        }
        if (flags.json) {
          printJsonResult(command, {
            bullet: omitPrivateValidationHistory(previous), alreadyAdded: true,
            target: flags.repo ? "repo" : "global", targetPath,
          }, { startedAtMs });
        } else {
          console.log(chalk.dim(`Already extracted from this session: ${previous.id}`));
        }
        return;
      }

      // Validate if --check flag is set
      let validation: ValidationResult | undefined;
      if (flags.check) {
        validation = await validateRule(content, category, validationPeers(playbook, proposal), {
          // Same posture gate as the batch path above (#75).
          skipSimilarity: !(await resolveSemanticEnabled(config)).enabled,
          model: config.embeddingModel,
          config,
        });

        // In strict mode, fail on warnings
        if (flags.strict && hasIssues(validation)) {
          reportError("Validation failed in strict mode", {
            code: ErrorCode.VALIDATION_FAILED,
            details: { validation },
            recovery: [
              "Fix the issues reported below and re-run.",
              "Or omit --strict to add anyway.",
            ],
            json: flags.json,
            command,
            startedAtMs,
          });
          if (!flags.json) {
            console.log(chalk.red("Validation failed (--strict mode):"));
            console.log(formatValidationResult(validation));
          }
          return;
        }
      }

      const bullet = addBullet(
        playbook,
        {
          id: sessionPath ? ONBOARD_ID_PREFIX + randomUUID() : undefined,
          content,
          category,
          ...proposal,
        },
        sourceSession,
        config.scoring.decayHalfLifeDays,
      );

      await savePlaybook(playbook, targetPath);

      if (sessionPath) {
        await markSessionProcessed(sessionPath, [bullet.id]);
      }

      if (flags.json) {
        const result: Record<string, unknown> = {
          bullet,
          target: flags.repo ? "repo" : "global",
          targetPath,
        };
        if (validation) result.validation = validation;
        printJsonResult(command, result, { startedAtMs });
      } else {
        if (validation) {
          console.log(chalk.bold("Validation:"));
          console.log(formatValidationResult(validation));
          console.log("");
        }
        const targetLabel = flags.repo ? chalk.cyan(" to repo playbook") : "";
        console.log(chalk.green(`${icon("success")} Added bullet ${bullet.id}${targetLabel}`));
      }
    });
    return;
  }

  if (action === "remove") {
    const id = args[0];
    if (!id) {
      reportError("ID required for remove", {
        code: ErrorCode.MISSING_REQUIRED,
        details: { missing: "bulletId", usage: "cm playbook remove <bulletId>" },
        json: flags.json,
        command,
        startedAtMs,
      });
      return;
    }

    // Determine target first (read-only check)
    const repoPath = await resolveRepoPlaybookPath();

    let savePath = config.playbookPath;
    let checkPlaybook = await loadPlaybook(config.playbookPath);

    if (repoPath && (await fileExists(repoPath))) {
      try {
        const repoPlaybook = await loadPlaybook(repoPath);
        // Prefer repo-level bullets when present (repo rules take precedence).
        if (findBullet(repoPlaybook, id)) {
          savePath = repoPath;
          checkPlaybook = repoPlaybook;
        }
      } catch (err: any) {
        const message = err?.message || String(err);
        reportError(err instanceof Error ? err : message, {
          code: ErrorCode.PLAYBOOK_CORRUPT,
          details: { path: repoPath },
          json: flags.json,
          command,
          startedAtMs,
        });
        return;
      }
    }

    const removalCandidate = (book: Playbook, missingMessage: string): PlaybookBullet | undefined => {
      const matches = book.bullets.filter((b) => b.id === id);
      if (matches.length > 1) {
        reportAmbiguousBullet(id, savePath, { json: flags.json, command, startedAtMs });
        return;
      }
      if (!matches.length) {
        reportError(missingMessage, {
          code: ErrorCode.BULLET_NOT_FOUND,
          details: { bulletId: id },
          json: flags.json,
          command,
          startedAtMs,
        });
      }
      return matches[0];
    };
    const candidate = removalCandidate(checkPlaybook, `Bullet ${id} not found`);
    if (!candidate) return;
    const privacy = { repoRoot: repoPath && path.dirname(path.dirname(repoPath)) };
    const selector = /^[A-Za-z0-9_-]+$/.test(id) ? id : shellEscapeForUserCommand(id);
    const previewContent = (content: string) => truncate(content.trim().replace(/\s+/g, " "), 100);

    if (flags.dryRun) {
      const redact = await createRuleRedactor([candidate], config, privacy);
      const preview = previewContent(redact(candidate.content));
      const category = redact(candidate.category);
      const reason = flags.reason && redact(flags.reason) === flags.reason
        ? ` --reason ${shellEscapeForUserCommand(flags.reason)}` : "";
      const cli = getCliName();
      const actionType = flags.hard ? "delete" : "deprecate";
      const plan = {
        dryRun: true,
        action: actionType,
        bulletId: id,
        path: savePath,
        preview,
        category,
        helpfulCount: candidate?.helpfulCount,
        harmfulCount: candidate?.harmfulCount,
        wouldChange: flags.hard
          ? "Bullet would be permanently removed from playbook"
          : "Bullet would be marked as deprecated (can be restored with cm undo)",
        applyCommand: flags.hard
          ? `${cli} playbook remove ${selector} --hard --yes`
          : `${cli} playbook remove ${selector}${reason}`,
      };

      if (flags.json) {
        printJsonResult(command, { plan }, { startedAtMs });
      } else {
        console.log(chalk.bold.yellow("DRY RUN - No changes will be made"));
        console.log(chalk.gray("─".repeat(50)));
        console.log();
        console.log(`Action: ${chalk.bold(actionType.toUpperCase())} bullet`);
        console.log(`Bullet ID: ${chalk.cyan(id)}`);
        console.log(`File: ${chalk.gray(savePath)}`);
        console.log(`Preview: ${chalk.cyan(`"${preview}"`)}`);
        if (category) {
          console.log(`Category: ${chalk.cyan(category)}`);
        }
        console.log(
          `Feedback: ${candidate?.helpfulCount || 0}+ / ${candidate?.harmfulCount || 0}-`,
        );
        console.log();
        console.log(chalk.yellow(`Would: ${plan.wouldChange}`));
        console.log();
        console.log(chalk.gray(`To apply: ${plan.applyCommand}`));
      }
      return;
    }

    if (flags.hard) {
      const redact = await createRuleRedactor([candidate], config, privacy);
      const preview = previewContent(redact(candidate.content));
      const confirmed = await confirmDangerousAction({
        action: `Permanently delete bullet ${id}`,
        details: [
          `File: ${savePath}`,
          preview ? `Preview: "${preview}"` : undefined,
          `Tip: Use --yes to confirm in non-interactive mode`,
        ].filter(Boolean) as string[],
        confirmPhrase: "DELETE",
        yes: flags.yes,
        json: flags.json,
      });

      if (!confirmed) {
        const cli = getCliName();
        reportError("Confirmation required for --hard deletion", {
          code: ErrorCode.MISSING_REQUIRED,
          hint: `${cli} playbook remove ${selector} --hard --yes`,
          recovery: [
            `Re-run with: ${cli} playbook remove ${selector} --hard --yes`,
            "Or omit --hard to deprecate instead.",
          ],
          details: { bulletId: id },
          json: flags.json,
          command,
          startedAtMs,
        });
        return;
      }
    }

    // Acquire lock on the target file
    await withLock(savePath, async () => {
      // Reload inside lock
      const playbook = await loadPlaybook(savePath);
      const bullet = removalCandidate(playbook, `Bullet ${id} disappeared during lock acquisition`);
      if (!bullet) return;

      if (feedbackDefinitionHash(bullet) !== feedbackDefinitionHash(candidate)) {
        reportError("The selected rule changed during removal. Review it and retry.", {
          code: ErrorCode.VALIDATION_FAILED, details: { bulletId: id }, json: flags.json, command, startedAtMs,
        });
        return;
      }
      if (flags.hard) {
        const redact = await createRuleRedactor([bullet], config, privacy);
        const bulletPreview = previewContent(redact(bullet.content));
        playbook.bullets.splice(playbook.bullets.indexOf(bullet), 1);
        await savePlaybook(playbook, savePath);

        if (flags.json) {
          printJsonResult(
            command,
            { id, action: "deleted", path: savePath, preview: bulletPreview },
            { startedAtMs },
          );
        } else {
          console.log(chalk.green(`${icon("success")} Deleted bullet ${id}`));
          console.log(chalk.gray(`  File: ${savePath}`));
          console.log(chalk.gray(`  Preview: "${bulletPreview}"`));
        }
        return;
      } else {
        deprecateBullet(playbook, id, flags.reason || "Removed via CLI");
      }

      await savePlaybook(playbook, savePath);

      if (flags.json) {
        printJsonResult(
          command,
          { id, action: flags.hard ? "deleted" : "deprecated" },
          { startedAtMs },
        );
      } else {
        console.log(
          chalk.green(`${icon("success")} ${flags.hard ? "Deleted" : "Deprecated"} bullet ${id}`),
        );
      }
    });
  }
}

// --- scrub (#77) ---

interface ScrubTargetReport extends ScrubResult {
  path: string;
  scope: "global" | "repo";
  backupPath: string | null;
  deprecated: string[];
}

async function handleScrub(
  config: Awaited<ReturnType<typeof loadConfig>>,
  flags: {
    json?: boolean;
    dryRun?: boolean;
    fromSessions?: string[];
    cmSubprocessCalls?: boolean;
    deprecateOrphans?: boolean;
  },
  command: string,
  startedAtMs: number,
): Promise<void> {
  const cli = getCliName();
  const patterns = (flags.fromSessions ?? []).map((p) => p.trim()).filter((p) => p !== "");
  if (patterns.length === 0 && !flags.cmSubprocessCalls) {
    reportError("Nothing to scrub: pass --from-sessions <pattern> and/or --cm-subprocess-calls", {
      code: ErrorCode.MISSING_REQUIRED,
      hint: `${cli} playbook scrub --cm-subprocess-calls --dry-run --json`,
      details: { usage: "cm playbook scrub (--from-sessions <pattern>... | --cm-subprocess-calls)" },
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const matchers = patterns.map(sessionPathMatcher);
  if (flags.cmSubprocessCalls) {
    matchers.push((p) => isCmSubprocessTranscriptPath(p, config.cliSubprocessCwd));
  }
  const matches = (p: string) => matchers.some((m) => m(p));

  const targets: Array<{ path: string; scope: "global" | "repo" }> = [];
  const globalPath = expandPath(config.playbookPath);
  if (await fileExists(globalPath)) targets.push({ path: globalPath, scope: "global" });
  const repoPath = await resolveRepoPlaybookPath();
  if (repoPath && repoPath !== globalPath && (await fileExists(repoPath))) {
    targets.push({ path: repoPath, scope: "repo" });
  }

  const reports: ScrubTargetReport[] = [];
  try {
    for (const target of targets) {
      const report = await withLock(target.path, async () => {
        const playbook = await loadPlaybook(target.path);
        // Only the affected rules contribute to this report. Resolve their
        // original provenance before writing, even when the scrub removed it.
        const originals: PlaybookBullet[] = [];
        const scrub = scrubFeedbackFromSessions(playbook, matches, config, {
          deprecateOrphans: flags.deprecateOrphans,
          onMatch: bullet => originals.push(bullet),
        });
        if (originals.length) {
          const redact = await createRuleRedactor(originals, config, {
            repoRoot: repoPath && path.dirname(path.dirname(repoPath)),
          });
          for (const [index, report] of scrub.bullets.entries()) {
            report.preview = truncate(redact(originals[index].content).trim().replace(/\s+/g, " "), 100);
          }
        }

        let backupPath: string | null = null;
        if (!flags.dryRun && scrub.bulletsTouched > 0) {
          const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
          backupPath = `${target.path}.backup.${timestamp}`;
          await copyFile(target.path, backupPath);
          await savePlaybook(playbook, target.path);
        }
        return { ...scrub, path: target.path, scope: target.scope, backupPath, deprecated: scrub.deprecated ?? [] };
      });
      reports.push(report);
    }
  } catch (err: any) {
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.PLAYBOOK_CORRUPT,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const all = reports.flatMap((r) => r.bullets);
  const noRemainingFeedback = all.filter((b) => b.noRemainingFeedback).map((b) => b.id);
  const noRemainingSources = all.filter((b) => b.noRemainingSources).map((b) => b.id);
  const summary = {
    dryRun: Boolean(flags.dryRun),
    patterns,
    cmSubprocessCalls: Boolean(flags.cmSubprocessCalls),
    bulletsTouched: reports.reduce((n, r) => n + r.bulletsTouched, 0),
    eventsRemoved: reports.reduce((n, r) => n + r.eventsRemoved, 0),
    sourcesRemoved: reports.reduce((n, r) => n + r.sourcesRemoved, 0),
    validationRecordsRemoved: reports.reduce((n, r) => n + (r.validationRecordsRemoved ?? 0), 0),
    // Candidates for removal: reported, never deleted implicitly.
    noRemainingFeedback,
    noRemainingSources,
    deprecated: reports.flatMap((r) => r.deprecated),
    withdrawnInverseIds: reports.flatMap((r) => r.withdrawnInverseIds ?? []),
    playbooks: reports,
  };

  if (flags.json) {
    printJsonResult(command, summary, { startedAtMs });
    return;
  }

  const style = getOutputStyle();
  console.log(
    chalk.bold(flags.dryRun ? "PLAYBOOK SCRUB (dry run - no changes written)" : "PLAYBOOK SCRUB"),
  );
  console.log(chalk.gray(formatRule("─", { maxWidth: style.width })));
  if (targets.length === 0) {
    console.log(chalk.gray("No playbook files found."));
    return;
  }
  for (const r of reports) {
    console.log(
      `${r.scope === "repo" ? "Repo" : "Global"} playbook ${chalk.gray(r.path)}: ` +
        `${r.eventsRemoved} feedback event(s) and ${r.sourcesRemoved} source session(s) removed from ${r.bulletsTouched} bullet(s)`,
    );
    if (r.backupPath) console.log(chalk.gray(`  Backup: ${r.backupPath}`));
    if (r.validationRecordsRemoved) {
      console.log(chalk.gray(`  Removed ${r.validationRecordsRemoved} validation record(s) citing those sessions.`));
    }
    if (r.withdrawnInverseIds?.length) {
      console.log(chalk.gray(`  Withdrew derived warnings: ${r.withdrawnInverseIds.join(" ")}`));
    }
    for (const b of r.bullets) {
      const maturity =
        b.maturity.before === b.maturity.after
          ? b.maturity.after
          : `${b.maturity.before} -> ${b.maturity.after}`;
      console.log(
        `  ${chalk.cyan(b.id)} -${b.removedEvents} events, ` +
          `${b.helpfulCount.before}+/${b.harmfulCount.before}- -> ${b.helpfulCount.after}+/${b.harmfulCount.after}-, ${maturity}`,
      );
    }
  }
  if (noRemainingFeedback.length > 0 || noRemainingSources.length > 0) {
    console.log();
    const orphans = Array.from(new Set([...noRemainingFeedback, ...noRemainingSources]));
    console.log(
      chalk.yellow(
        `${orphans.length} bullet(s) have no genuine support left (no remaining feedback or sources):`,
      ),
    );
    console.log(`  ${orphans.join(" ")}`);
    if (summary.deprecated.length > 0) {
      console.log(chalk.green(`  Deprecated ${summary.deprecated.length} (--deprecate-orphans).`));
    } else {
      console.log(
        chalk.gray(
          `  Review with '${cli} playbook get <id>'; remove with '${cli} playbook remove <id>' or re-run with --deprecate-orphans.`,
        ),
      );
    }
  }
  if (flags.dryRun && summary.bulletsTouched > 0) {
    console.log();
    console.log(chalk.gray("Re-run without --dry-run to apply (playbooks are backed up first)."));
  }
}

async function handleArchive(
  flags: { retired?: boolean; file?: string; repo?: boolean; dryRun?: boolean; json?: boolean },
  command: string,
  startedAtMs: number,
): Promise<void> {
  const errorOptions = { json: flags.json, command, startedAtMs };
  if (!flags.retired) {
    reportError("Choose archival explicitly with --retired", {
      ...errorOptions, code: ErrorCode.MISSING_REQUIRED,
      hint: `${getCliName()} playbook archive --retired --dry-run --json`,
    });
    return;
  }
  if (flags.repo) {
    reportError("Retired-rule archival is available only for the independently trusted global playbook", {
      ...errorOptions, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  if (flags.file !== undefined &&
      (!flags.file.trim() || flags.file === "-" || /^(?:[a-z][a-z\d+.-]*:\/\/|file:)/i.test(flags.file))) {
    reportError("--file must name the configured trusted local playbook, not stdin or a URL", {
      ...errorOptions, code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  try {
    const targetPath = flags.file ?? (await resolveTrustedPlaybookPolicy()).path;
    const result = await archiveRetiredPlaybook(targetPath, { dryRun: flags.dryRun });
    if (isJsonOutput(flags) || isToonOutput(flags)) {
      printStructuredResult(command, result, flags, {
        startedAtMs,
        effect: result.changed,
        reason: result.dryRun ? "Dry run: no files changed"
          : result.changed ? undefined : "No unpinned retired rules found",
      });
      return;
    }
    console.log(chalk.bold(result.dryRun ? "RETIRED RULE ARCHIVE (dry run - no files changed)" : "RETIRED RULE ARCHIVE"));
    console.log(`Playbook: ${result.path}`);
    console.log(`${result.archivedBulletCount} retired rules ${result.dryRun ? "would leave" : "removed from"} active state; ${result.retainedBulletCount} rules retained, including ${result.protectedRetiredBulletCount} pinned retired rules.`);
    console.log(`Size: ${result.originalBytes} -> ${result.activeBytes} bytes.`);
    if (result.wouldChange) {
      console.log(result.dryRun
        ? "A complete original snapshot would preserve all rules, feedback and metadata before replacement. Archives are never automatically deleted."
        : "The verified archive preserves the complete original playbook, including all rules, feedback and metadata. Archives are never automatically deleted.");
    }
    if (result.archivePath) console.log(`Verified original archive: ${result.archivePath}`);
    if (result.dryRun && result.wouldChange) {
      console.log("Re-run without --dry-run to create the verified original archive and atomically replace active state.");
    } else if (!result.wouldChange) {
      console.log("No unpinned retired rules found; no files changed.");
    }
  } catch (error) {
    reportError(error, {
      ...errorOptions,
      recovery: [
        "Keep the original playbook and every reported archive; errors distinguish verified originals from incomplete copies.",
        `Run ${getCliName()} reflect to finish pending transactions and deliver queued feedback before archiving.`,
        `Use --dry-run to preview. If remaining active state exceeds its limits, preview ${getCliName()} playbook repair --recover-limits --dry-run.`,
      ],
    });
  }
}

async function handleRepair(
  flags: { stripEmbeddings?: boolean; recoverLimits?: boolean; file?: string; repo?: boolean; dryRun?: boolean; json?: boolean },
  command: string,
  startedAtMs: number,
): Promise<void> {
  const errorOptions = { json: flags.json, command, startedAtMs };
  if (!flags.stripEmbeddings && !flags.recoverLimits) {
    reportError("Choose the repair explicitly with --strip-embeddings or --recover-limits", {
      ...errorOptions,
      code: ErrorCode.MISSING_REQUIRED,
      hint: `${getCliName()} playbook repair --recover-limits --dry-run --json`,
    });
    return;
  }
  if (flags.stripEmbeddings && flags.recoverLimits) {
    reportError("Choose one repair operation at a time: --strip-embeddings or --recover-limits", {
      ...errorOptions,
      code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  if (flags.recoverLimits && flags.repo) {
    reportError("Repository input ceilings cannot be raised; --recover-limits is only for the trusted global playbook", {
      ...errorOptions,
      code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  if (flags.file !== undefined && flags.repo) {
    reportError("Use either --file or --repo to select one playbook", {
      ...errorOptions,
      code: ErrorCode.INVALID_INPUT,
    });
    return;
  }
  if (flags.file !== undefined &&
      (!flags.file.trim() || flags.file === "-" || /^(?:[a-z][a-z\d+.-]*:\/\/|file:)/i.test(flags.file))) {
    reportError("--file must name a trusted local file, not stdin or a URL", {
      ...errorOptions,
      code: ErrorCode.INVALID_INPUT,
    });
    return;
  }

  try {
    let targetPath: string;
    if (flags.file !== undefined) {
      targetPath = flags.file;
    } else if (flags.repo) {
      const repoPath = await resolveRepoPlaybookPath();
      if (!repoPath) {
        reportError("No repository found; use --file to name the trusted local playbook", {
          ...errorOptions,
          code: ErrorCode.INVALID_INPUT,
        });
        return;
      }
      targetPath = repoPath;
    } else if (flags.recoverLimits) {
      // Ignore repository configuration when authorizing an increased budget.
      targetPath = (await resolveTrustedPlaybookPolicy()).path;
    } else {
      targetPath = (await loadConfig()).playbookPath;
    }

    if (flags.recoverLimits) {
      const result = await recoverTrustedPlaybookLimits(targetPath, { dryRun: flags.dryRun });
      if (isJsonOutput(flags) || isToonOutput(flags)) {
        printStructuredResult(command, result, flags, {
          startedAtMs,
          effect: result.changed,
          reason: result.dryRun ? "Dry run: no files changed"
            : result.changed ? undefined : "Current trusted limits already fit this playbook",
        });
        return;
      }
      console.log(chalk.bold(result.dryRun ? "PLAYBOOK LIMIT RECOVERY (dry run - no files changed)" : "PLAYBOOK LIMIT RECOVERY"));
      console.log(`Playbook: ${result.path}`);
      console.log(`Verified: ${result.bulletCount} bullets; ${result.usage.expandedValues} expanded values; ${result.originalBytes} bytes.`);
      console.log(`Trusted limits: ${result.proposedLimits.maxNodes} values, ${result.proposedLimits.maxBytes} bytes, ${result.proposedLimits.maxArrayLength} elements per array.`);
      console.log(`Configuration: ${result.configPath}`);
      console.log("All playbook bytes, rules, identifiers, feedback and metadata are unchanged.");
      if (result.backupPath) console.log(`Configuration backup: ${result.backupPath}`);
      if (result.dryRun && result.wouldChange) {
        console.log("Re-run without --dry-run to save these bounded trusted limits with a verified configuration backup.");
      } else if (!result.wouldChange) {
        console.log("Current trusted limits already fit this playbook; no files changed.");
      }
      return;
    }

    const result = await repairPlaybookEmbeddings(targetPath, { dryRun: flags.dryRun });
    if (isJsonOutput(flags) || isToonOutput(flags)) {
      printStructuredResult(command, result, flags, {
        startedAtMs,
        effect: result.changed,
        reason: result.dryRun ? "Dry run: no files changed" : result.changed ? undefined : "No inline embeddings found",
      });
      return;
    }
    console.log(chalk.bold(result.dryRun ? "PLAYBOOK REPAIR (dry run - no files changed)" : "PLAYBOOK REPAIR"));
    console.log(`Playbook: ${result.path}`);
    console.log(`${result.bulletCount} bullets preserved; ${result.embeddingsRemoved} derived inline embeddings ${result.dryRun ? "would be removed" : "removed"}.`);
    console.log(`Size: ${result.originalBytes} -> ${result.repairedBytes} bytes (${result.bytesSaved} bytes saved).`);
    console.log("Verified: all non-embedding fields preserved; repaired file passes its selected input limits.");
    if (result.backupPath) console.log(`Backup: ${result.backupPath}`);
    if (result.dryRun && result.wouldChange) {
      console.log("Re-run without --dry-run to apply with a verified backup and atomic replacement.");
    } else if (!result.wouldChange) {
      console.log("No inline embeddings found; no files changed.");
    }
  } catch (err) {
    reportError(err, {
      ...errorOptions,
      recovery: [
        "Keep the original playbook and any reported backup; repair does not discard learned state.",
        "Check that this is a trusted local, regular playbook file and stop other writers before retrying.",
        `Use --dry-run to preview. For a trusted global playbook over ordinary limits, run ${getCliName()} playbook repair --recover-limits --dry-run.`,
      ],
    });
  }
}

// --- conflicts ---

async function handleConflicts(
  config: Awaited<ReturnType<typeof loadConfig>>,
  flags: { json?: boolean; category?: string },
  command: string,
  startedAtMs: number,
): Promise<void> {
  const cli = getCliName();
  let sources: Awaited<ReturnType<typeof loadMergedPlaybookWithSources>>;
  let bullets: PlaybookBullet[];
  try {
    sources = await loadMergedPlaybookWithSources(config);
    bullets = getActiveBullets(sources.playbook);
  } catch (err: any) {
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.PLAYBOOK_CORRUPT,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
  if (flags.category) bullets = bullets.filter((b) => b.category === flags.category);
  const pairs = findBulletConflicts(bullets, sources);
  const displayedIds = new Set(pairs.flatMap(pair => [pair.a.id, pair.b.id]));
  const redact = await createRuleRedactor(bullets.filter(bullet => displayedIds.has(bullet.id)), config, {
    repoRoot: sources.repoRoot,
  });
  const byId = new Map(bullets.map((b) => [b.id, b]));
  const describe = (id: string) => {
    const b = byId.get(id)!;
    return {
      id,
      content: redact(b.content),
      category: redact(b.category),
      maturity: b.maturity,
      pinned: Boolean(b.pinned),
      helpfulCount: b.helpfulCount ?? 0,
      harmfulCount: b.harmfulCount ?? 0,
      effectiveScore: Math.round(getEffectiveScore(b, config) * 1000) / 1000,
    };
  };

  const conflicts = pairs.map(pair => redactConflictForDisplay(pair, redact)).map((p) => {
    const a = describe(p.a.id);
    const b = describe(p.b.id);
    // Suggest keeping the better-supported rule; pinned always wins. No suggestion on a tie.
    const score = (x: typeof a) => (x.pinned ? Number.POSITIVE_INFINITY : x.effectiveScore);
    const weaker = score(a) === score(b) ? null : score(a) < score(b) ? a : b;
    return {
      a,
      b,
      reason: p.reason,
      evidence: p.evidence,
      ...(weaker
        ? {
            suggestion: `Review scope first. If both rules apply to the same situation, consider keeping ${weaker === a ? b.id : a.id} (better supported) and retire ${weaker.id}: ${cli} playbook remove ${weaker.id} --reason "Contradicts ${weaker === a ? b.id : a.id}"`,
          }
        : {
            suggestion: `Equal support: review scope and decide which applies, or rewrite them with explicit conditions`,
          }),
    };
  });

  if (flags.json) {
    printJsonResult(
      command,
      { bulletsChecked: bullets.length, count: conflicts.length, conflicts },
      { startedAtMs },
    );
    return;
  }

  const style = getOutputStyle();
  console.log(chalk.bold(`PLAYBOOK CONFLICTS (${conflicts.length})`));
  console.log(chalk.gray(formatRule("─", { maxWidth: style.width })));
  if (conflicts.length === 0) {
    console.log(chalk.green(`No direct rule conflicts detected among ${bullets.length} active bullet(s).`));
    return;
  }
  console.log(chalk.gray("Directly opposing instructions detected; review each pair in context before changing rules."));
  const width = Math.max(40, style.width - 6);
  for (const c of conflicts) {
    console.log(chalk.yellow(c.reason));
    for (const side of [c.a, c.b]) {
      const lines = wrapText(side.content, width);
      console.log(
        `  ${chalk.cyan(side.id)} ${chalk.gray(`(${side.maturity}, score ${side.effectiveScore}${side.pinned ? ", pinned" : ""})`)}`,
      );
      for (const line of lines) console.log(`    ${line}`);
    }
    console.log(chalk.gray(`  ${c.suggestion}`));
    console.log();
  }
}

