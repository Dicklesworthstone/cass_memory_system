import { z } from "zod";
import path from "node:path";
import { CONFIG_INPUT_LIMITS, PLAYBOOK_INPUT_LIMITS, TRUSTED_PLAYBOOK_INPUT_CEILING } from "./input-limits.js";
import { DEFAULT_CLI_SUBPROCESS_CWD, isValidCliSubprocessCwd } from "./subprocess-tag.js";

// ============================================================================
// ENUMS & CONSTANTS
// ============================================================================

export const DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS = 30;

export const HarmfulReasonEnum = z.enum([
  "caused_bug",
  "wasted_time",
  "contradicted_requirements",
  "wrong_context",
  "outdated",
  "other",
]);
export type HarmfulReason = z.infer<typeof HarmfulReasonEnum>;
export const HarmfulReasonSchema = HarmfulReasonEnum;

export const SessionStatusEnum = z.enum(["success", "failure", "mixed", "unknown"]);
export type SessionStatus = z.infer<typeof SessionStatusEnum>;

export const BulletScopeEnum = z.enum(["global", "workspace", "language", "framework", "task"]);
export type BulletScope = z.infer<typeof BulletScopeEnum>;

export const BulletTypeEnum = z.enum(["rule", "anti-pattern"]);
export type BulletType = z.infer<typeof BulletTypeEnum>;

export const BulletKindEnum = z.enum([
  "project_convention",
  "stack_pattern",
  "workflow_rule",
  "anti_pattern",
]);
export type BulletKind = z.infer<typeof BulletKindEnum>;

export const BulletSourceEnum = z.enum(["learned", "community", "manual", "custom"]);
export type BulletSource = z.infer<typeof BulletSourceEnum>;

export const BulletStateEnum = z.enum(["draft", "active", "retired"]);
export type BulletState = z.infer<typeof BulletStateEnum>;

export const BulletMaturityEnum = z.enum(["candidate", "established", "proven", "deprecated"]);
export type BulletMaturity = z.infer<typeof BulletMaturityEnum>;

export const LLMProviderEnum = z.enum([
  "openai",
  "anthropic",
  "google",
  "ollama",
  "bedrock",
  "cli",
]);
export type LLMProvider = z.infer<typeof LLMProviderEnum>;

// ============================================================================
// FEEDBACK EVENT
// ============================================================================

const TranscriptEvidenceKeySchema = z.string().regex(/^te1:[0-9a-f]{64}$/);

export const FeedbackEventSchema = z.object({
  type: z.enum(["helpful", "harmful"]),
  timestamp: z.string(),
  sessionPath: z.string().optional(),
  // Local source policy for a feedback note, independent of rule ownership
  // and of whether the caller supplied a transcript.
  sourceWorkspace: z.string().min(1).optional(),
  reason: HarmfulReasonEnum.optional(),
  context: z.string().optional(),
  decayedValue: z.number().optional(),
  // Stable identity for replaying a persisted outcome after partial failure.
  outcomeId: z.string().optional(),
  // Explicit feedback submissions keep their identity through retries,
  // imports and retractions independently of their delivery timestamp.
  feedbackRequestId: z.string().regex(/^fr1:[0-9a-f]{64}$/).optional(),
  // Source records consumed by automatic transcript grading, independently
  // of the outcome UUID, processing workspace, or inferred verdict.
  transcriptEvidenceKeys: z.array(TranscriptEvidenceKeySchema).min(1).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).optional(),
});
export type FeedbackEvent = z.infer<typeof FeedbackEventSchema>;

// ============================================================================
// PLAYBOOK BULLET
// ============================================================================

export const CassHitOriginSchema = z.object({
  kind: z.enum(["local", "remote"]),
  host: z.string().min(1).optional(),
  /** Configured SSH target; host may be a human-readable display label. */
  sshTarget: z.string().min(1).optional(),
});
export type CassHitOrigin = z.infer<typeof CassHitOriginSchema>;

export const ValidationEvidenceSchema = z.object({
  sessionPath: z.string(),
  lineNumber: z.number().optional(),
  host: z.string().optional(),
  origin: CassHitOriginSchema.optional(),
  sourceId: z.string().optional(),
  conversationId: z.number().int().positive().optional(),
  workspace: z.string().optional(),
  snippet: z.string(),
  supports: z.boolean(),
  confidence: z.number(),
});
export type ValidationEvidence = z.infer<typeof ValidationEvidenceSchema>;

/** The exact instruction and applicability evaluated by the validator. */
export const RuleDefinitionSchema = z.object({
  content: z.string(),
  scope: BulletScopeEnum,
  scopeKey: z.string().optional(),
  workspace: z.string().optional(),
  kind: BulletKindEnum,
  type: BulletTypeEnum,
  isNegative: z.boolean(),
});
export type RuleDefinition = z.infer<typeof RuleDefinitionSchema>;

/** A historical observation, never an additional helpful vote or promotion. */
export const RuleValidationRecordSchema = z.object({
  validatedAt: z.string(),
  sourceSession: z.string(),
  sourceDiaryId: z.string(),
  sourceWorkspace: z.string().optional(),
  rule: RuleDefinitionSchema,
  // Frozen actual sources whose retirement was evaluated with this successor.
  replacedRules: z.array(z.object({ id: z.string(), rule: RuleDefinitionSchema }))
    .max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).optional(),
  method: z.enum(["history", "disabled", "skipped"]),
  verdict: z.enum(["ACCEPT", "REJECT", "REFINE", "ACCEPT_WITH_CAUTION"]).optional(),
  confidence: z.number().min(0).max(1).optional(),
  suggestedState: z.enum(["draft", "active"]),
  reason: z.string(),
  // The validator supplies at most twenty excerpts, each with two possible polarities.
  evidence: z.array(ValidationEvidenceSchema).max(40),
  historyIssues: z.array(z.string()).optional(),
});
export type RuleValidationRecord = z.infer<typeof RuleValidationRecordSchema>;

export const PlaybookBulletSchema = z.object({
  id: z.string(),
  scope: BulletScopeEnum.default("global"),
  scopeKey: z.string().optional(),
  workspace: z.string().optional(),
  category: z.string(),
  content: z.string(),
  source: BulletSourceEnum.default("learned"),
  searchPointer: z.string().optional(),
  type: BulletTypeEnum.default("rule"),
  isNegative: z.boolean().default(false),
  kind: BulletKindEnum.default("stack_pattern"),
  state: BulletStateEnum.default("draft"),
  maturity: BulletMaturityEnum.default("candidate"),
  promotedAt: z.string().optional(),
  helpfulCount: z.number().default(0),
  harmfulCount: z.number().default(0),
  feedbackEvents: z.array(FeedbackEventSchema).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).default([]),
  // Records that originated this lesson are provenance, never independent votes.
  creationEvidenceKeys: z.array(TranscriptEvidenceKeySchema).min(1).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).optional(),
  // Opaque identities of deliberately undone feedback and its supporting records.
  retractedFeedbackKeys: z.array(z.string().regex(/^(?:fe1|te1):[0-9a-f]{64}$/))
    .max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).optional(),
  lastValidatedAt: z.string().optional(),
  // Missing values inherit scoring.decayHalfLifeDays. A load-time default
  // would turn that inheritance into an explicit per-rule override.
  confidenceDecayHalfLifeDays: z.number().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  pinned: z.boolean().default(false),
  pinnedReason: z.string().optional(),
  deprecated: z.boolean().default(false),
  replacedBy: z.string().optional(),
  // A generated warning depends on these exact source instructions and
  // harmful observations. Corrections can withdraw it without guessing from
  // prose or transferring confidence to a different instruction.
  feedbackInversion: z.object({
    sourceId: z.string(),
    sourceDefinitionHash: z.string().regex(/^[0-9a-f]{64}$/),
    warningDefinitionHash: z.string().regex(/^[0-9a-f]{64}$/),
    evidenceKeys: z.array(z.string().regex(/^fe1:[0-9a-f]{64}$/))
      .max(PLAYBOOK_INPUT_LIMITS.maxArrayLength),
    harmfulEventCount: z.number().int().nonnegative(),
  }).optional(),
  deprecationReason: z.string().optional(),
  sourceSessions: z.array(z.string()).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).default([]),
  sourceAgents: z.array(z.string()).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).default([]),
  reasoning: z.string().optional(),
  validationHistory: z.array(RuleValidationRecordSchema).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).optional(),
  tags: z.array(z.string()).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).default([]),
  embedding: z.array(z.number()).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).optional(),
  effectiveScore: z.number().optional(),
  deprecatedAt: z.string().optional(),
});
export type PlaybookBullet = z.infer<typeof PlaybookBulletSchema>;

// ============================================================================
// NEW BULLET DATA
// ============================================================================

export const NewBulletDataSchema = PlaybookBulletSchema.partial().extend({
  content: z.string(),
  category: z.string(),
});
export type NewBulletData = z.infer<typeof NewBulletDataSchema>;

// ============================================================================
// PLAYBOOK DELTA
// ============================================================================

export const AddDeltaSchema = z.object({
  type: z.literal("add"),
  bullet: NewBulletDataSchema,
  reason: z.string(),
  sourceSession: z.string(),
});

export const HelpfulDeltaSchema = z.object({
  type: z.literal("helpful"),
  bulletId: z.string(),
  sourceSession: z.string().optional(),
  context: z.string().optional(),
});

export const HarmfulDeltaSchema = z.object({
  type: z.literal("harmful"),
  bulletId: z.string(),
  sourceSession: z.string().optional(),
  reason: HarmfulReasonEnum.optional(),
  context: z.string().optional(),
});

export const ReplaceDeltaSchema = z.object({
  type: z.literal("replace"),
  bulletId: z.string(),
  newContent: z.string(),
  reason: z.string().optional(),
});

export const DeprecateDeltaSchema = z.object({
  type: z.literal("deprecate"),
  bulletId: z.string(),
  reason: z.string(),
  replacedBy: z.string().optional(),
});

export const MergeDeltaSchema = z.object({
  type: z.literal("merge"),
  bulletIds: z.array(z.string()).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength),
  mergedContent: z.string(),
  reason: z.string().optional(),
});

export const PlaybookDeltaSchema = z.discriminatedUnion("type", [
  AddDeltaSchema,
  HelpfulDeltaSchema,
  HarmfulDeltaSchema,
  ReplaceDeltaSchema,
  DeprecateDeltaSchema,
  MergeDeltaSchema,
]);
export type PlaybookDelta = z.infer<typeof PlaybookDeltaSchema>;

// ============================================================================
// DEPRECATED PATTERN
// ============================================================================

export const DeprecatedPatternSchema = z.object({
  pattern: z.string(),
  deprecatedAt: z.string(),
  reason: z.string(),
  replacement: z.string().optional(),
});
export type DeprecatedPattern = z.infer<typeof DeprecatedPatternSchema>;

// ============================================================================
// TRAUMA (PROJECT HOT STOVE)
// ============================================================================

export const TraumaSeverityEnum = z.enum(["CRITICAL", "FATAL"]);
export type TraumaSeverity = z.infer<typeof TraumaSeverityEnum>;

export const TraumaScopeEnum = z.enum(["global", "project"]);
export type TraumaScope = z.infer<typeof TraumaScopeEnum>;

export const TraumaStatusEnum = z.enum(["active", "healed"]);
export type TraumaStatus = z.infer<typeof TraumaStatusEnum>;

export const TraumaEntrySchema = z.object({
  id: z.string(),
  severity: TraumaSeverityEnum,
  pattern: z.string(), // Regex string
  scope: TraumaScopeEnum,
  projectPath: z.string().optional(), // Required if scope is project
  status: TraumaStatusEnum,
  trigger_event: z.object({
    session_path: z.string(),
    timestamp: z.string(),
    human_message: z.string().optional(),
  }),
  created_at: z.string(),
});
export type TraumaEntry = z.infer<typeof TraumaEntrySchema>;

// ============================================================================
// PLAYBOOK METADATA & SCHEMA
// ============================================================================

export const PlaybookMetadataSchema = z.object({
  createdAt: z.string(),
  lastReflection: z.string().optional(),
  totalReflections: z.number().default(0),
  totalSessionsProcessed: z.number().default(0),
});
export type PlaybookMetadata = z.infer<typeof PlaybookMetadataSchema>;

export const PlaybookSchema = z.object({
  schema_version: z.number().default(2),
  name: z.string().default("playbook"),
  description: z.string().default("Auto-generated by cass-memory"),
  metadata: PlaybookMetadataSchema,
  deprecatedPatterns: z.array(DeprecatedPatternSchema).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).default([]),
  bullets: z.array(PlaybookBulletSchema).max(PLAYBOOK_INPUT_LIMITS.maxArrayLength).default([]),
});
export type Playbook = z.infer<typeof PlaybookSchema>;

// ============================================================================
// EMBEDDING CACHE
// ============================================================================

export const EmbeddingCacheEntrySchema = z.object({
  contentHash: z.string(),
  embedding: z.array(z.number().finite()),
  computedAt: z.string(),
});
export type EmbeddingCacheEntry = z.infer<typeof EmbeddingCacheEntrySchema>;

export const EmbeddingCacheSchema = z.object({
  version: z.string(),
  model: z.string(),
  runtimeId: z.string().regex(/^[a-f0-9]{64}$/),
  dimensions: z.number().int().positive().optional(),
  bullets: z.record(z.string(), EmbeddingCacheEntrySchema).default({}),
});
export type EmbeddingCache = z.infer<typeof EmbeddingCacheSchema>;

// ============================================================================
// RELATED SESSION
// ============================================================================

export const RelatedSessionSchema = z.object({
  sessionPath: z.string(),
  agent: z.string(),
  origin: CassHitOriginSchema.optional(),
  relevanceScore: z.number(),
  snippet: z.string(),
});
export type RelatedSession = z.infer<typeof RelatedSessionSchema>;

// ============================================================================
// DIARY ENTRY
// ============================================================================

export const MAX_HISTORY_POLICY_WORKSPACES = 128;

export const DiaryEntrySchema = z.object({
  id: z.string(),
  sessionPath: z.string(),
  timestamp: z.string(),
  agent: z.string(),
  workspace: z.string().optional(),
  duration: z.number().nullish(), // number | null | undefined — some OpenAI-compatible providers emit `duration: null`
  status: SessionStatusEnum,
  statusSource: z.enum(["heuristic", "model", "agent"]).optional(),
  accomplishments: z.array(z.string()).default([]),
  decisions: z.array(z.string()).default([]),
  challenges: z.array(z.string()).default([]),
  preferences: z.array(z.string()).default([]),
  keyLearnings: z.array(z.string()).default([]),
  relatedSessions: z.array(RelatedSessionSchema).default([]),
  tags: z.array(z.string()).default([]),
  searchAnchors: z.array(z.string()).default([]),
  /** Private source addresses retained after transcripts move or disappear. */
  sourcePolicyWorkspaces: z.array(z.string().min(1).max(4096)
    .refine(value => path.isAbsolute(value) && !value.includes("\0")))
    .max(MAX_HISTORY_POLICY_WORKSPACES).optional(),
  /** Identity and integrity of an immutable agent-authored observation. */
  recording: z.object({
    version: z.literal(1),
    inputHash: z.string().regex(/^[a-f0-9]{64}$/),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict().optional(),
});
export type DiaryEntry = z.infer<typeof DiaryEntrySchema>;

// ============================================================================
// CONFIGURATION
// ============================================================================

export const SanitizationConfigSchema = z.object({
  enabled: z.boolean().default(true),
  extraPatterns: z.array(z.string()).max(CONFIG_INPUT_LIMITS.maxArrayLength).default([]),
  auditLog: z.boolean().default(false),
  auditLevel: z.enum(["off", "info", "debug"]).default("info"),
});
export type SanitizationConfig = z.infer<typeof SanitizationConfigSchema>;

export const ScoringConfigSectionSchema = z.object({
  decayHalfLifeDays: z.number().default(90),
  harmfulMultiplier: z.number().default(4),
  minFeedbackForActive: z.number().default(3),
  minHelpfulForProven: z.number().default(10),
  maxHarmfulRatioForProven: z.number().default(0.1),
});
export type ScoringConfigSection = z.infer<typeof ScoringConfigSectionSchema>;

export const BudgetConfigSchema = z.object({
  // Defaults must cover at least one full reflect batch out of the box.
  // The old 0.10/day default was below the cost of a single 5-session batch
  // (~$0.70 observed), so the first `cm reflect` died mid-batch (#66).
  dailyLimit: z.number().default(1.0),
  monthlyLimit: z.number().default(20.0),
  warningThreshold: z.number().default(80),
  currency: z.string().default("USD"),
});
export type BudgetConfig = z.infer<typeof BudgetConfigSchema>;

// ============================================================================
// CROSS-AGENT PRIVACY SETTINGS
// ============================================================================

export const CrossAgentConfigSchema = z.object({
  /**
   * Master toggle for cross-agent enrichment features.
   * When false, the system will not pull in sessions from other agents for enrichment.
   */
  enabled: z.boolean().default(false),
  /**
   * Explicit user consent flag. We require this in addition to `enabled`
   * so operators can distinguish "enabled by config edit" from "explicitly consented".
   */
  consentGiven: z.boolean().default(false),
  /** ISO timestamp of when consent was granted (if any). */
  consentDate: z.string().nullable().optional(),
  /**
   * Allowlist of agent names (e.g., ["claude","cursor"]).
   * Empty means "no allowlist restriction" (all agents are allowed) when enabled.
   */
  agents: z.array(z.string()).max(CONFIG_INPUT_LIMITS.maxArrayLength).default([]),
  /** Explicit exclusions also apply when the allowlist is unrestricted. */
  deniedAgents: z.array(z.string().trim().min(1)).max(CONFIG_INPUT_LIMITS.maxArrayLength).optional(),
  /** When true, writes audit events when cross-agent enrichment occurs. */
  auditLog: z.boolean().default(true),
});
export type CrossAgentConfig = z.infer<typeof CrossAgentConfigSchema>;

// ============================================================================
// REMOTE CASS (OPTIONAL) — SSH-BASED REMOTE HISTORY
// ============================================================================

export const RemoteWorkspaceMappingSchema = z.object({
  /** Literal source-host root. Never expand it using the local HOME or filesystem. */
  remote: z.string().trim().min(1).refine(
    value => value.startsWith("/") && !value.includes("\\") && !value.includes("\0") &&
      !value.split("/").some(part => part === "." || part === ".."),
    "Expected an absolute POSIX remote workspace without traversal segments",
  ).transform(value => path.posix.normalize(value).replace(/\/$/, "") || "/"),
  /** Every source directory below remote learns into this explicit local destination. */
  local: z.string().trim().min(1).refine(
    value => !value.includes("\0") &&
      (path.isAbsolute(value) || value === "~" || value.startsWith("~/")),
    "Expected an absolute local destination workspace or ~/path",
  ),
});

export const RemoteCassLearningSchema = z.object({
  /** History access alone never authorizes automatic learning. */
  enabled: z.boolean().default(false),
  workspaceMappings: z.array(RemoteWorkspaceMappingSchema)
    .max(CONFIG_INPUT_LIMITS.maxArrayLength).default([]),
}).refine(
  learning => new Set(learning.workspaceMappings.map(mapping => mapping.remote)).size ===
    learning.workspaceMappings.length,
  "Each remote workspace root may have only one destination mapping",
).refine(
  learning => !learning.enabled || learning.workspaceMappings.length > 0,
  "Automatic remote learning requires at least one explicit workspace mapping",
);

export const RemoteCassHostSchema = z.object({
  /**
   * SSH target (typically a Host alias from ~/.ssh/config).
   * Examples: "workstation", "buildbox", "user@host".
   */
  host: z.string().min(1),
  /** Optional display label (defaults to host). */
  label: z.string().min(1).optional(),
  /** Explicit opt-in and source-to-destination ownership for automatic reflection. */
  learning: RemoteCassLearningSchema.optional(),
});
export type RemoteCassHost = z.infer<typeof RemoteCassHostSchema>;

export const RemoteCassConfigSchema = z
  .object({
    /** Master toggle (no surprise network calls). */
    enabled: z.boolean().default(false),
    /** Remote hosts to query via SSH for cass history. */
    hosts: z.array(RemoteCassHostSchema).max(CONFIG_INPUT_LIMITS.maxArrayLength).default([]),
  })
  .prefault({});
export type RemoteCassConfig = z.infer<typeof RemoteCassConfigSchema>;

// Bounded-concurrency / admission control for `cm serve` CASS-backed MCP calls.
// A single shared `cm serve` instance can be hit by several MCP clients at once;
// concurrent CASS-backed tool calls (cm_context, memory_search, memory_reflect)
// contend on one `cassPath` and can block each other past client timeouts while a
// resumable CASS backfill is running. These knobs bound how many run at once and
// how new calls queue, returning a retryable "busy" error instead of hanging. (#61)
export const ServeConfigSchema = z
  .object({
    // Max CASS-backed MCP tool calls allowed to run at once. <= 0 disables the
    // limiter entirely (unbounded, legacy behavior).
    maxConcurrentCassCalls: z.number().int().default(2),
    // Max calls that may wait for a slot before new calls are rejected with a
    // retryable busy error. 0 = unbounded queue (only the concurrency cap applies).
    maxQueuedCassCalls: z.number().int().nonnegative().default(32),
    // Max time (ms) a call may wait for a slot before it is rejected with a
    // retryable busy error. 0 = wait indefinitely.
    cassQueueTimeoutMs: z.number().int().nonnegative().default(20000),
  })
  .prefault({});
export type ServeConfig = z.infer<typeof ServeConfigSchema>;

/**
 * Baked-in default Anthropic model for fresh installs.
 *
 * Keep this a CURRENT model id. The previous default, the dated snapshot
 * "claude-sonnet-4-20250514", was retired upstream (June 2026) — every fresh
 * `cm init` then shipped a config whose very first `cm reflect` failed with a
 * swallowed 404 (#66). "claude-sonnet-5" is a rolling alias (no date suffix),
 * so it tracks the current Sonnet release instead of pinning a snapshot that
 * will retire.
 */
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5";

/** Only independently selected global configuration may authorize these budgets. */
export const PlaybookLimitsSchema = z.object({
  maxBytes: z.number().int().positive().max(TRUSTED_PLAYBOOK_INPUT_CEILING.maxBytes)
    .default(PLAYBOOK_INPUT_LIMITS.maxBytes),
  maxNodes: z.number().int().positive().max(TRUSTED_PLAYBOOK_INPUT_CEILING.maxNodes)
    .default(PLAYBOOK_INPUT_LIMITS.maxNodes),
  maxArrayLength: z.number().int().positive().max(TRUSTED_PLAYBOOK_INPUT_CEILING.maxArrayLength)
    .default(PLAYBOOK_INPUT_LIMITS.maxArrayLength),
}).strict();

export const ConfigSchema = z.object({
  schema_version: z.number().default(1),
  llm: z
    .object({
      provider: z.string().default("anthropic"),
      model: z.string().default(DEFAULT_ANTHROPIC_MODEL),
      // Per-operation LLM timeout in ms (e.g. for `cm reflect`'s extractDiary call).
      // Migrated to top-level `llmTimeoutMs` by loadConfig(). See #53.
      timeoutMs: z.number().int().positive().optional(),
      // Total timeout ceiling across all retries, in ms. Migrated to `llmTotalTimeoutMs`.
      totalTimeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
  provider: LLMProviderEnum.default("anthropic"),
  // Resolve an omitted model after the provider is known. CLI tools should use
  // their own configured model rather than inherit an Anthropic API model.
  model: z.string().optional(),
  // Resolved LLM timeouts (per-operation / total across retries) in ms. Optional;
  // when unset the LLM layer falls back to env vars then hardcoded defaults. These
  // are populated from `llm.timeoutMs` / `llm.totalTimeoutMs` by the config loader.
  llmTimeoutMs: z.number().int().positive().optional(),
  llmTotalTimeoutMs: z.number().int().positive().optional(),
  cassPath: z.string().default("cass"),
  // Wall-clock budget (seconds) for the `cass search` that fills `cm context`
  // history snippets. Env override: CM_CASS_HISTORY_TIMEOUT_SECONDS (#78).
  cassHistoryTimeoutSeconds: z.number().int().positive().default(20),
  // Maximum duration of each transcript export or expansion before local fallback.
  cassExportTimeoutSeconds: z.number().int().positive().max(2147483).default(DEFAULT_CASS_EXPORT_TIMEOUT_SECONDS),
  // Wall-clock budget (seconds) for `cass timeline` session discovery in
  // `cm reflect`. Env override: CM_CASS_TIMELINE_TIMEOUT_SECONDS (#78).
  cassTimelineTimeoutSeconds: z.number().int().positive().default(120),
  remoteCass: RemoteCassConfigSchema.prefault({}),
  playbookPath: z.string().default("~/.cass-memory/playbook.yaml"),
  playbookLimits: PlaybookLimitsSchema.prefault({}),
  diaryDir: z.string().default("~/.cass-memory/diary"),
  scoring: ScoringConfigSectionSchema.prefault({}),
  maxReflectorIterations: z.number().default(3),
  autoReflect: z.boolean().default(false),
  // Session type filtering: exclude internal/auto-generated sessions from reflection
  // Patterns are matched against session paths (case-insensitive substring match)
  sessionExcludePatterns: z.array(z.string()).max(CONFIG_INPUT_LIMITS.maxArrayLength).default([
    "prompt_suggestion", // Claude Code internal prompt suggestions
    "prompt-suggestion", // Alternative naming
    "auto_complete", // Autocomplete sessions
    "auto-complete",
    "inline_completion", // Inline completion sessions
    "inline-completion",
    "/subagents/agent-a", // Claude Code subagent internal sessions (agent-a* pattern)
    "/subagents/workflows/", // Claude Code workflow-subagent transcripts (large internal logs that flood reflect batches, #66)
    // Transcripts of cm's own `claude -p` / codex / gemini calls (#76). Listed
    // here for discoverability, but session discovery ALSO excludes them
    // unconditionally — an existing config file that pins its own
    // sessionExcludePatterns must not be able to re-open the self-grading loop,
    // and neither must `sessionIncludeAll`. The unconditional check derives the
    // real slug from `cliSubprocessCwd`, so it stays correct if that is moved;
    // this literal only covers the default location.
    "-cass-memory-llm-subprocess-cwd/",
  ]),
  // Set to true to include all sessions (ignore exclusion patterns)
  sessionIncludeAll: z.boolean().default(false),
  // Bounded retry for sessions whose reflection fails (#85). A failing session
  // is retried on later runs (after fresh sessions) until it has failed this
  // many times in a row; after that it is only retried once the cooldown has
  // passed, and the cooldown doubles with every further failure (max 30 days).
  sessionRetryMaxFailures: z.number().int().positive().default(3),
  sessionRetryCooldownHours: z.number().positive().default(24),
  // One invocation learns this many rendered source characters per session,
  // stopping at a whole-record boundary. An oversized first record is kept
  // intact and covered by bounded reflector requests. --force revisits all
  // records explicitly; ordinary invocations resume the durable backlog.
  reflectSessionMaxChars: z.number().int().min(10_000).max(2_000_000).default(200_000),
  // Project-aware reflection (#81).
  //  - "off" (default): the reflector is not told the session's workspace.
  //  - "scoped": the reflector sees the session's project and may tag a rule
  //    `scope: workspace`; such rules are stored in the global playbook with
  //    `workspace` set to the project root, so `cm context` offers them only
  //    inside that project (including its subdirectories and worktrees).
  //  - "repo": like "scoped", but a project that already has a `.cass/`
  //    directory receives its project rules in `.cass/playbook.yaml`.
  // In every mode a `scope: workspace` rule is pinned to the session's
  // project root (or made global when the project is unknown), never left
  // with a missing/LLM-invented workspace that would hide it everywhere.
  projectRuleRouting: z.enum(["off", "scoped", "repo"]).default("off"),
  // Diary input window (#88). A session longer than `diaryMaxInputChars` is cut
  // to its head (60%) and tail (40%) before the diary LLM call. Up to
  // `diaryMiddleScanChars` more characters are then filled with lines from the
  // dropped middle that carry error/correction signals (errors, failures,
  // "actually", "no, …", reverts, the user turn after an error), found by a
  // plain text scan with no extra LLM call. 0 disables the middle scan.
  diaryMaxInputChars: z.number().int().min(10_000).max(2_000_000).default(50_000),
  diaryMiddleScanChars: z.number().int().min(0).max(200_000).default(8_000),
  dedupSimilarityThreshold: z.number().default(0.85),
  // Embedding cosine similarity at which the curator treats a new rule as a
  // rewording of an existing one and reinforces it instead of adding it.
  // Used only when semantic search is enabled (explicitly or automatically).
  // Calibrated on all-MiniLM-L6-v2 (bd-q3c9): related-but-distinct rules
  // peaked at 0.65 and 0.75 caught about half of genuine rewordings; 0.9
  // caught almost none. Opposite directives score 0.88-0.98, so the
  // curator's negation guard, not this threshold, keeps them apart.
  semanticDedupThreshold: z.number().min(0).max(1).default(0.75),
  pruneHarmfulThreshold: z.number().default(3),
  defaultDecayHalfLife: z.number().default(90),
  // Retrieval sizing (#89). A 50-bullet default produced ~15k-token context
  // payloads with no recall gain over 10; agents pay for every token.
  maxBulletsInContext: z.number().default(10),
  // Approximate token budget (~4 chars/token) for the rules + anti-patterns
  // in one `cm context` result. Ranked bullets are taken in order until the
  // next one would exceed it (the top bullet is always kept). 0 disables.
  contextTokenBudget: z.number().int().min(0).default(4000),
  // Drop bullets whose relevance is below this fraction of the best match's
  // relevance for the same query: the long tail of one-keyword overlaps is
  // noise that crowds out the rules that actually answer the task. 0 disables.
  minRelativeRelevance: z.number().min(0).max(1).default(0.2),
  // How far a bullet's feedback track record can move its ranking, as a
  // bounded multiplier in [1 - w, 1 + w] damped while marks are few (#89).
  // Relevance decides what is retrieved; feedback only reorders it. 0 ignores
  // feedback for ranking entirely.
  feedbackWeight: z.number().min(0).max(0.9).default(0.1),
  maxHistoryInContext: z.number().default(10),
  sessionLookbackDays: z.number().default(7),
  // How far back `cm context` searches cass for history snippets (`--days`
  // overrides). Separate from sessionLookbackDays, which scopes reflection
  // discovery: a week is right for "what is new to learn from", far too short
  // for "has anyone solved this before" (#89).
  historyLookbackDays: z.number().int().min(1).default(90),
  validationLookbackDays: z.number().default(90),
  relatedSessionsDays: z.number().int().min(1).default(30),
  minRelevanceScore: z.number().default(0.1),
  maxRelatedSessions: z.number().int().min(0).default(5),
  validationEnabled: z.boolean().default(true),
  crossAgent: CrossAgentConfigSchema.prefault({}),
  // Tri-state on purpose (#75): `true`/`false` are explicit and always win;
  // unset means "automatic" — semantic search runs when the configured
  // embedding backend is already ready offline (local model cached, or the
  // Ollama daemon reachable) and stays keyword-only otherwise. Resolve it via
  // `resolveSemanticEnabled()` in semantic.ts, never by truthiness.
  semanticSearchEnabled: z.boolean().optional(),
  semanticWeight: z.number().min(0).max(1).default(0.6),
  embeddingBackend: z.enum(["xenova", "ollama"]).default("xenova"),
  embeddingModel: z.string().default("Xenova/all-MiniLM-L6-v2"),
  verbose: z.boolean().default(false),
  jsonOutput: z.boolean().default(false),
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  ollamaBaseUrl: z.string().default("http://localhost:11434"),
  // Opt-in escape hatch for OpenAI strict structured-outputs mode.
  // The reflect/audit/validate Zod schemas are written to be strict-compliant
  // (`.nullable()` not `.optional()`, `.strict()` on every object, no
  // unsupported constructs) so strict mode SHOULD work on api.openai.com and
  // OpenAI-compatible gateways. In practice some gateways (and occasionally
  // gpt-4o-mini itself, see #47) return invalid JSON with strict on. Flip
  // this to `true` to disable structured outputs and fall back to plain JSON
  // mode. Default false to preserve the strict-schema-validation guarantees
  // that issue #44 fixed; only flip when you've confirmed strict-mode is the
  // failure surface.
  disableStructuredOutputs: z.boolean().default(false),
  sanitization: SanitizationConfigSchema.prefault({}),
  budget: BudgetConfigSchema.prefault({}),
  serve: ServeConfigSchema.prefault({}),
  cliCommand: z.string().min(1).max(256).optional(),
  // Working directory for cm's own LLM subprocesses on `provider: cli` (#76).
  // Agent CLIs name their per-project transcript folder after the cwd, so
  // running in one cm-owned directory keeps every transcript cm generates in a
  // single deterministic location that session discovery excludes. Defaults to
  // `~/.cass-memory/llm-subprocess-cwd`; set to "" to inherit cm's own cwd
  // (pre-0.2.15 behaviour — the prompt payload marker still tags the call).
  // Must be absolute or `~`-rooted: a relative path would resolve against
  // whatever directory cm was launched from, so the transcript slug it produces
  // would differ between a cron run and an interactive run and the exclusion
  // would quietly stop matching.
  cliSubprocessCwd: z
    .string()
    .max(4096)
    .refine(isValidCliSubprocessCwd, {
      message:
        'cliSubprocessCwd must be an absolute path, a ~-rooted path, or "" to inherit cm\'s working directory',
    })
    .default(DEFAULT_CLI_SUBPROCESS_CWD),
}).transform((config) => ({
  ...config,
  model: config.model ?? (config.provider === "cli" ? "default" : DEFAULT_ANTHROPIC_MODEL),
}));
export type Config = z.infer<typeof ConfigSchema>;

// ============================================================================
// CASS INTEGRATION TYPES
// ============================================================================

export const CassSearchHitSchema = z
  .object({
    source_path: z.string(),
    line_number: z.number(),
    agent: z.string(),
    workspace: z.string().optional(),
    title: z.string().optional(),
    snippet: z.string(),
    score: z.number().optional(),
    created_at: z.union([z.string(), z.number()]).nullable().optional(),
    origin: CassHitOriginSchema.optional(),
    // Search line numbers address indexed messages. Retain their archive
    // identity so a follow-up cannot select a different conversation or host.
    source_id: z.string().nullish(),
    conversation_id: z.number().nullish(),
  })
  .transform((data) => ({
    ...data,
    sessionPath: data.source_path,
    timestamp: data.created_at ? String(data.created_at) : undefined,
  }));
export type CassSearchHit = z.infer<typeof CassSearchHitSchema>;

export const CassHitSchema = CassSearchHitSchema;
export type CassHit = CassSearchHit;

export const CassSearchResultSchema = z.object({
  query: z.string(),
  hits: z.array(CassSearchHitSchema),
  totalCount: z.number(),
});
export type CassSearchResult = z.infer<typeof CassSearchResultSchema>;

export const CassSearchOptionsSchema = z.object({
  limit: z.number().default(20),
  days: z.number().optional(),
  agent: z.string().optional(),
  workspace: z.string().optional(),
});
export type CassSearchOptions = z.infer<typeof CassSearchOptionsSchema>;

// Missing exports needed by cass.ts
export interface CassTimelineGroup {
  date: string;
  sessions: Array<{
    path: string;
    agent: string;
    workspace?: string;
    messageCount: number;
    startTime: string;
    endTime: string;
  }>;
}

export interface CassTimelineResult {
  groups: CassTimelineGroup[];
  /** Set when the `cass timeline` call itself failed (timeout, crash, bad JSON). */
  error?: string;
  /** True when the failure was cm's own deadline killing `cass timeline`. */
  timedOut?: boolean;
}

// ============================================================================
// CONTEXT OUTPUT
// ============================================================================

export const ScoredBulletSchema = PlaybookBulletSchema.extend({
  relevanceScore: z.number(),
  effectiveScore: z.number(),
  lastHelpful: z.string().optional(),
  finalScore: z.number().optional(),
});
export type ScoredBullet = z.infer<typeof ScoredBulletSchema>;

/**
 * A bullet as `cm context` returns it: what an agent needs to act on the rule
 * and give feedback on it, without the full feedback-event log, source-session
 * list or embedding (those made each bullet ~1.2k chars, #89). The complete
 * record is one `cm playbook get <id>` away.
 */
export const ContextBulletSchema = z.object({
  id: z.string(),
  scope: BulletScopeEnum,
  scopeKey: z.string().optional(),
  workspace: z.string().optional(),
  category: z.string(),
  content: z.string(),
  type: BulletTypeEnum,
  isNegative: z.boolean(),
  kind: BulletKindEnum,
  state: BulletStateEnum,
  maturity: BulletMaturityEnum,
  pinned: z.boolean().optional(),
  tags: z.array(z.string()),
  helpfulCount: z.number(),
  harmfulCount: z.number(),
  searchPointer: z.string().optional(),
  relevanceScore: z.number(),
  effectiveScore: z.number(),
  finalScore: z.number().optional(),
  lastHelpful: z.string().optional(),
  reasoning: z.string().optional(),
});
export type ContextBullet = z.infer<typeof ContextBulletSchema>;

export const DegradedCassReasonSchema = z.enum([
  "NOT_FOUND",
  "INDEX_MISSING",
  "FTS_TABLE_MISSING",
  "TIMEOUT",
  "OTHER",
]);
export type DegradedCassReason = z.infer<typeof DegradedCassReasonSchema>;

export const DegradedCassSchema = z.object({
  available: z.boolean(),
  reason: DegradedCassReasonSchema,
  message: z.string().optional(),
  suggestedFix: z.array(z.string()).optional(),
});
export type DegradedCass = z.infer<typeof DegradedCassSchema>;

export const DegradedSummarySchema = z
  .object({
    cass: DegradedCassSchema.optional(),
    remoteCass: z.array(DegradedCassSchema.extend({ host: z.string() })).optional(),
    semantic: z.unknown().optional(),
    llm: z.unknown().optional(),
  })
  .partial();
export type DegradedSummary = z.infer<typeof DegradedSummarySchema>;

export const HistoryPolicyWorkspacesSchema = z.array(z.union([
  z.string().min(1).max(4096).refine(value => !value.includes("\0")),
  z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
])).max(MAX_HISTORY_POLICY_WORKSPACES);

export const ContextResultSchema = z.object({
  task: z.string(),
  relevantBullets: z.array(ContextBulletSchema),
  antiPatterns: z.array(ContextBulletSchema),
  historySnippets: z.array(CassSearchHitSchema.and(z.object({
    /** Every local policy consulted for this hit. Null means safe limits were exceeded. */
    historyPolicyWorkspaces: HistoryPolicyWorkspacesSchema.nullable().optional(),
  }))),
  diary: z.object({
    hits: z.array(z.object({
      kind: z.literal("diary").optional(),
      storageKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      diaryPolicyWorkspaces: HistoryPolicyWorkspacesSchema.nullable().optional(),
      diaryId: z.string(), agent: z.string(), timestamp: z.string(), status: SessionStatusEnum,
      section: z.enum(["keyLearnings", "decisions", "challenges", "accomplishments", "preferences"]),
      snippet: z.string(), score: z.number(),
    })),
    partial: z.boolean(),
    unavailable: z.boolean().optional(),
  }).optional(),
  deprecatedWarnings: z.array(z.string()),
  suggestedCassQueries: z.array(z.string()),
  degraded: DegradedSummarySchema.optional(),
  formattedPrompt: z.string().optional(),
  /**
   * Which scoring mode was actually used ("semantic" = embeddings+keyword,
   * "keyword" = keyword-only). Always set, so callers can detect silent
   * fallback from semantic → keyword via `jq '.data.semanticMode'`.
   */
  semanticMode: z.enum(["semantic", "keyword"]).optional(),
  /**
   * If semantic search was requested but unavailable, this explains why
   * (e.g. WASM runtime initialization failed, Ollama unreachable, model
   * missing). Present iff `semanticMode === "keyword"` and the user had
   * `semanticSearchEnabled: true`.
   */
  semanticError: z.string().optional(),
  /**
   * Why semantic search did not run when the user never asked for it
   * explicitly (`semanticSearchEnabled` unset and the backend is not ready
   * offline yet). Present iff `semanticMode === "keyword"` and the posture is
   * automatic; never set alongside `semanticError`.
   */
  semanticNotice: z.string().optional(),
  traumaWarning: z
    .object({
      pattern: z.string(),
      reason: z.string(),
      reference: z.string(),
    })
    .optional(),
  /**
   * How the returned bullets were chosen from the scored candidates: how many
   * fell below the relevance floors, the count limit, or the token budget.
   * Lets an agent tell "nothing relevant" from "budget too small".
   */
  /** Pairs of returned bullets that appear to contradict each other. */
  conflicts: z.array(z.object({ ids: z.array(z.string()), reason: z.string() })).optional(),
  retrieval: z
    .object({
      candidates: z.number(),
      returned: z.number(),
      droppedByRelevance: z.number(),
      droppedByLimit: z.number(),
      droppedByTokenBudget: z.number(),
      tokenBudget: z.number(),
      estimatedTokens: z.number(),
    })
    .optional(),
});
export type ContextResult = z.infer<typeof ContextResultSchema>;

// ============================================================================
// DOCTOR OUTPUT
// ============================================================================

export const DoctorCheckStatusSchema = z.enum(["pass", "warn", "fail"]);
export type DoctorCheckStatus = z.infer<typeof DoctorCheckStatusSchema>;

export const DoctorOverallStatusSchema = z.enum(["healthy", "degraded", "unhealthy"]);
export type DoctorOverallStatus = z.infer<typeof DoctorOverallStatusSchema>;

export const DoctorCheckSchema = z.object({
  category: z.string(),
  item: z.string(),
  status: DoctorCheckStatusSchema,
  message: z.string(),
  details: z.unknown().optional(),
});
export type DoctorCheck = z.infer<typeof DoctorCheckSchema>;

export const DoctorFixableIssueSchema = z.object({
  id: z.string(),
  description: z.string(),
  category: z.string(),
  severity: z.enum(["warn", "fail"]),
  safety: z.enum(["safe", "cautious", "manual"]),
  howToFix: z.array(z.string()).optional(),
});
export type DoctorFixableIssue = z.infer<typeof DoctorFixableIssueSchema>;

export const DoctorRecommendedActionSchema = z.object({
  label: z.string(),
  command: z.string().optional(),
  reason: z.string(),
  urgency: z.enum(["high", "medium", "low"]),
});
export type DoctorRecommendedAction = z.infer<typeof DoctorRecommendedActionSchema>;

export const DoctorFixPlanSchema = z.object({
  enabled: z.boolean(),
  dryRun: z.boolean(),
  interactive: z.boolean(),
  force: z.boolean(),
  wouldApply: z.array(z.string()),
  wouldSkip: z.array(z.object({ id: z.string(), reason: z.string() })),
});
export type DoctorFixPlan = z.infer<typeof DoctorFixPlanSchema>;

export const DoctorFixResultSchema = z.object({
  id: z.string(),
  success: z.boolean(),
  message: z.string(),
});
export type DoctorFixResult = z.infer<typeof DoctorFixResultSchema>;

export const DoctorResultSchema = z.object({
  version: z.string(),
  generatedAt: z.string(),
  overallStatus: DoctorOverallStatusSchema,
  checks: z.array(DoctorCheckSchema),
  fixableIssues: z.array(DoctorFixableIssueSchema),
  recommendedActions: z.array(DoctorRecommendedActionSchema),
  fixPlan: DoctorFixPlanSchema.optional(),
  fixResults: z.array(DoctorFixResultSchema).optional(),
  selfTest: z.array(DoctorCheckSchema).optional(),
});
export type DoctorResult = z.infer<typeof DoctorResultSchema>;

// ============================================================================
// VALIDATION TYPES
// ============================================================================

export const EvidenceGateResultSchema = z.object({
  passed: z.boolean(),
  reason: z.string(),
  suggestedState: z.enum(["draft", "active", "retired"]).optional(),
  historyIssues: z.array(z.string()).optional(),
  sessionCount: z.number(),
  successCount: z.number(),
  failureCount: z.number(),
});
export type EvidenceGateResult = z.infer<typeof EvidenceGateResultSchema>;

export const ValidationResultSchema = z.object({
  delta: PlaybookDeltaSchema.optional(),
  valid: z.boolean(),
  // Fixed: Added ACCEPT_WITH_CAUTION to align with usage
  verdict: z.enum(["ACCEPT", "REJECT", "REFINE", "ACCEPT_WITH_CAUTION"]),
  confidence: z.number().min(0).max(1),
  reason: z.string(),
  evidence: z.array(z.string()),
  refinedRule: z.string().optional(),
  approved: z.boolean().optional(),
  supportingEvidence: z.array(ValidationEvidenceSchema).default([]),
  contradictingEvidence: z.array(ValidationEvidenceSchema).default([]),
});
export type ValidationResult = z.infer<typeof ValidationResultSchema>;

// ============================================================================
// OUTCOME RECORDS AND PROCESSED LOG
// ============================================================================

export const TranscriptRuleEvidenceSchema = z.object({
  ruleId: z.string().min(1),
  recordKeys: z.array(TranscriptEvidenceKeySchema).min(1),
});
export type TranscriptRuleEvidence = z.infer<typeof TranscriptRuleEvidenceSchema>;

const OutcomeInputObjectSchema = z.object({
  sessionId: z.string().min(1),
  outcome: z.enum(["success", "failure", "partial", "mixed"]),
  rulesUsed: z.array(z.string().min(1)).optional(),
  workspace: z.string().min(1).optional(),
  notes: z.string().optional(),
  durationSec: z.number().nonnegative().optional(),
  task: z.string().optional(),
  errorCount: z.number().nonnegative().optional(),
  hadRetries: z.boolean().optional(),
  sentiment: z.enum(["positive", "negative", "neutral"]).optional(),
  autoGraded: z.boolean().optional(),
  // Only the transcript reflection path opts in. Context-enriched manual
  // outcomes may also be autoGraded but have no source-record evidence.
  transcriptEvidence: z.array(TranscriptRuleEvidenceSchema).optional(),
});

function validateTranscriptEvidence(
  value: z.infer<typeof OutcomeInputObjectSchema>,
  context: z.RefinementCtx,
): void {
  if (value.transcriptEvidence === undefined) return;
  if (value.autoGraded !== true) {
    context.addIssue({ code: "custom", path: ["transcriptEvidence"], message: "Transcript evidence requires automatic grading" });
  }
  const rules = new Set(value.rulesUsed ?? []);
  const seen = new Set<string>();
  for (const [index, entry] of value.transcriptEvidence.entries()) {
    if (!rules.has(entry.ruleId) || seen.has(entry.ruleId)) {
      context.addIssue({
        code: "custom", path: ["transcriptEvidence", index, "ruleId"],
        message: "Transcript evidence must name each recorded rule at most once",
      });
    }
    if (new Set(entry.recordKeys).size !== entry.recordKeys.length) {
      context.addIssue({
        code: "custom", path: ["transcriptEvidence", index, "recordKeys"],
        message: "Transcript evidence keys must be unique within a rule",
      });
    }
    seen.add(entry.ruleId);
  }
}

export const OutcomeInputSchema = OutcomeInputObjectSchema.superRefine(validateTranscriptEvidence);
export const OutcomeRecordSchema = OutcomeInputObjectSchema.extend({
  id: z.string().min(1).optional(),
  requestDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  recordedAt: z.string().min(1),
  path: z.string().min(1),
  // A workspace ledger can contain work for several configured global books.
  // Keep each event's preparing owner through compaction and partial retries.
  globalPlaybookPath: z.string().min(1).max(4096).optional(),
  // Freeze ownership at recording time. Null means the ID was unresolved;
  // a later rule with the same ID must not inherit that session's feedback.
  ruleTargets: z.array(z.object({
    ruleId: z.string().min(1),
    playbookPath: z.string().min(1).nullable(),
    // A briefing or accepted outcome freezes the instruction as well as its
    // owner. Null is an explicitly missing definition; omission is legacy.
    definitionHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  })).optional(),
}).superRefine(validateTranscriptEvidence);

// A remote transcript is learned into one explicitly selected local project.
// Persist both ends so cwd/config changes cannot silently move a continuation.
export const RemoteReflectionBindingSchema = z.object({
  sourceWorkspace: z.string().min(1),
  destinationWorkspace: z.string().min(1),
  globalPlaybookPath: z.string().min(1),
  repoPlaybookPath: z.string().min(1).nullable(),
  projectRoot: z.string().min(1),
  projectRuleRouting: z.enum(["off", "scoped", "repo"]),
}).strict();

const DeferredReflectionSchema = z.object({
  reason: z.literal("llm-disabled"),
  // Extraction and feedback have independent boundaries while no model runs.
  // Hash the complete consumed prefix so catch-up cannot regrade rewritten
  // source merely because its final record happens to be unchanged.
  feedbackRecordCount: z.number().int().nonnegative().optional(),
  feedbackPrefixHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  feedbackTextHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().refine(value => value.feedbackRecordCount !== undefined
  ? value.feedbackPrefixHash !== undefined && value.feedbackTextHash === undefined
  : value.feedbackTextHash !== undefined && value.feedbackPrefixHash === undefined,
{ message: "Deferred reflection requires a complete record or text feedback boundary" });

export const ProcessedEntrySchema = z.object({
  sessionPath: z.string(),
  processedAt: z.string(),
  diaryId: z.string().optional(),
  deltasGenerated: z.number().default(0),
  // --- Incremental reflection (#85) ---
  // Number of exported session records already reflected (the watermark). A
  // session that grows is re-reflected from this record on, so earlier turns
  // (and their helpful/harmful feedback) are never counted twice. Entries
  // without it (older logs, `onboard mark-done`) are never re-reflected.
  recordCount: z.number().int().nonnegative().optional(),
  // Full record count observed with this boundary. A larger value keeps an
  // unchanged, partially reflected transcript eligible for the next run.
  totalRecordCount: z.number().int().nonnegative().optional(),
  // Discovery hints for durable backlogs that have aged out of cass's timeline.
  // Original transcript metadata is rechecked before transmitting or grading.
  sourceAgent: z.string().optional(),
  sourceWorkspace: z.string().optional(),
  remoteReflection: RemoteReflectionBindingSchema.optional(),
  // Exact consumed-prefix identity, independent of JSON object-key order.
  // Legacy entries without this field retain their last-record boundary.
  recordPrefixHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  // Legacy hash of the last reflected record; retained for persisted ledgers.
  lastRecordHash: z.string().optional(),
  // Only explicit disabled-extraction runs set this marker. Historical
  // zero-delta completions retain their meaning and are never guessed at.
  deferredReflection: DeferredReflectionSchema.optional(),
  // Growth signals observed when the entry was written: cass timeline's
  // message_count / ended_at and the session file size.
  messageCount: z.number().nonnegative().optional(),
  endedAt: z.string().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  // --- Bounded retry (#85) ---
  // "failed": the last attempt failed. The session is retried by later runs
  // (after fresh sessions) until `failures` reaches the configured limit, then
  // only after a cooldown, so sessions that always fail cannot starve batches.
  status: z.enum(["processed", "failed"]).optional(),
  failures: z.number().int().nonnegative().optional(),
  lastFailureAt: z.string().optional(),
  lastError: z.string().optional(),
  // Prepared outcomes remain durable until their log records and feedback
  // have both been persisted. Recovery never re-runs session reflection.
  pendingOutcomes: z.array(OutcomeRecordSchema).optional(),
});
export type ProcessedEntry = z.infer<typeof ProcessedEntrySchema>;

// ============================================================================
// REPORTS
// ============================================================================

export const ConflictReportSchema = z.object({
  newBulletContent: z.string(),
  conflictingBulletId: z.string(),
  conflictingContent: z.string(),
  reason: z.string(),
});
export type ConflictReport = z.infer<typeof ConflictReportSchema>;

export const PromotionReportSchema = z.object({
  bulletId: z.string(),
  from: BulletMaturityEnum,
  to: BulletMaturityEnum,
  reason: z.string().optional(),
});
export type PromotionReport = z.infer<typeof PromotionReportSchema>;

export const InversionReportSchema = z.object({
  originalId: z.string(),
  originalContent: z.string(),
  antiPatternId: z.string(),
  antiPatternContent: z.string(),
  bulletId: z.string().optional(),
  reason: z.string().optional(),
});
export type InversionReport = z.infer<typeof InversionReportSchema>;

// Decision log entry for tracking why curation decisions were made
export const DecisionLogEntrySchema = z.object({
  timestamp: z.string(),
  phase: z.enum(["add", "feedback", "promotion", "demotion", "inversion", "conflict", "dedup"]),
  action: z.enum(["accepted", "rejected", "skipped", "modified"]),
  bulletId: z.string().optional(),
  content: z.string().optional(),
  reason: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type DecisionLogEntry = z.infer<typeof DecisionLogEntrySchema>;

export const CurationResultSchema = z.object({
  playbook: PlaybookSchema,
  applied: z.number(),
  skipped: z.number(),
  conflicts: z.array(ConflictReportSchema),
  promotions: z.array(PromotionReportSchema),
  inversions: z.array(InversionReportSchema),
  pruned: z.number(),
  decisionLog: z.array(DecisionLogEntrySchema).optional(),
});
export type CurationResult = z.infer<typeof CurationResultSchema>;

// ============================================================================
// SEARCH PLAN
// ============================================================================

export const SearchPlanSchema = z.object({
  queries: z.array(z.string()).max(5),
  keywords: z.array(z.string()),
});
export type SearchPlan = z.infer<typeof SearchPlanSchema>;

// ============================================================================
// STATS
// ============================================================================

export const PlaybookStatsSchema = z.object({
  total: z.number(),
  byScope: z.object({
    global: z.number(),
    workspace: z.number(),
  }),
  byMaturity: z.object({
    candidate: z.number(),
    established: z.number(),
    proven: z.number(),
    deprecated: z.number(),
  }),
  byType: z.object({
    rule: z.number(),
    antiPattern: z.number(),
  }),
  scoreDistribution: z.object({
    excellent: z.number(),
    good: z.number(),
    neutral: z.number(),
    atRisk: z.number(),
  }),
});
export type PlaybookStats = z.infer<typeof PlaybookStatsSchema>;

export const ReflectionStatsSchema = z.object({
  sessionsProcessed: z.number(),
  diariesGenerated: z.number(),
  deltasProposed: z.number(),
  deltasApplied: z.number(),
  deltasRejected: z.number(),
  bulletsAdded: z.number(),
  bulletsMerged: z.number(),
  bulletsDeprecated: z.number(),
  duration: z.number(),
  timestamp: z.string(),
});
export type ReflectionStats = z.infer<typeof ReflectionStatsSchema>;

// ============================================================================
// COMMAND RESULT & ERROR TYPES
// ============================================================================

export const CommandResultSchema = z.object({
  success: z.boolean(),
  message: z.string().optional(),
  data: z.unknown().optional(),
  error: z.string().optional(),
});
export type CommandResult = z.infer<typeof CommandResultSchema>;

// ============================================================================
// ERROR CODES
// ============================================================================

/**
 * Standard error codes for programmatic error handling.
 * Use ErrorCode.X for autocomplete-friendly access.
 * Use CMErrorCodeEnum for Zod schema validation.
 */
export const ErrorCode = {
  // Input validation errors (4xx-like)
  INVALID_INPUT: "INVALID_INPUT",
  MISSING_REQUIRED: "MISSING_REQUIRED",
  MISSING_API_KEY: "MISSING_API_KEY",
  BULLET_NOT_FOUND: "BULLET_NOT_FOUND",
  TRAUMA_NOT_FOUND: "TRAUMA_NOT_FOUND",
  SESSION_NOT_FOUND: "SESSION_NOT_FOUND",
  PLAYBOOK_NOT_FOUND: "PLAYBOOK_NOT_FOUND",
  PLAYBOOK_CORRUPT: "PLAYBOOK_CORRUPT",
  CONFIG_INVALID: "CONFIG_INVALID",

  // External service errors (5xx-like)
  NETWORK_ERROR: "NETWORK_ERROR",
  CASS_NOT_FOUND: "CASS_NOT_FOUND",
  CASS_INDEX_STALE: "CASS_INDEX_STALE",
  CASS_SEARCH_FAILED: "CASS_SEARCH_FAILED",
  SEMANTIC_SEARCH_UNAVAILABLE: "SEMANTIC_SEARCH_UNAVAILABLE",
  LLM_API_ERROR: "LLM_API_ERROR",
  LLM_RATE_LIMITED: "LLM_RATE_LIMITED",
  LLM_BUDGET_EXCEEDED: "LLM_BUDGET_EXCEEDED",

  // File system errors
  FILE_NOT_FOUND: "FILE_NOT_FOUND",
  FILE_PERMISSION_DENIED: "FILE_PERMISSION_DENIED",
  FILE_WRITE_FAILED: "FILE_WRITE_FAILED",
  LOCK_ACQUISITION_FAILED: "LOCK_ACQUISITION_FAILED",
  ALREADY_EXISTS: "ALREADY_EXISTS",

  // Operational errors
  SANITIZATION_FAILED: "SANITIZATION_FAILED",
  VALIDATION_FAILED: "VALIDATION_FAILED",
  REFLECTION_FAILED: "REFLECTION_FAILED",
  AUDIT_FAILED: "AUDIT_FAILED",

  // Generic fallbacks
  INTERNAL_ERROR: "INTERNAL_ERROR",
  UNKNOWN_ERROR: "UNKNOWN_ERROR",
} as const;
export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

// Zod enum for schema validation (mirrors ErrorCode)
export const CMErrorCodeEnum = z.enum([
  "INVALID_INPUT",
  "MISSING_REQUIRED",
  "MISSING_API_KEY",
  "BULLET_NOT_FOUND",
  "TRAUMA_NOT_FOUND",
  "SESSION_NOT_FOUND",
  "PLAYBOOK_NOT_FOUND",
  "PLAYBOOK_CORRUPT",
  "CONFIG_INVALID",
  "NETWORK_ERROR",
  "CASS_NOT_FOUND",
  "CASS_INDEX_STALE",
  "CASS_SEARCH_FAILED",
  "SEMANTIC_SEARCH_UNAVAILABLE",
  "LLM_API_ERROR",
  "LLM_RATE_LIMITED",
  "LLM_BUDGET_EXCEEDED",
  "FILE_NOT_FOUND",
  "FILE_PERMISSION_DENIED",
  "FILE_WRITE_FAILED",
  "LOCK_ACQUISITION_FAILED",
  "ALREADY_EXISTS",
  "SANITIZATION_FAILED",
  "VALIDATION_FAILED",
  "REFLECTION_FAILED",
  "AUDIT_FAILED",
  "INTERNAL_ERROR",
  "UNKNOWN_ERROR",
]);
export type CMErrorCode = z.infer<typeof CMErrorCodeEnum>;

export const CMErrorSchema = z.object({
  code: CMErrorCodeEnum,
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  recoverable: z.boolean().default(true),
});
export type CMError = z.infer<typeof CMErrorSchema>;

export const AuditViolationSchema = z.object({
  bulletId: z.string(),
  bulletContent: z.string(),
  sessionPath: z.string(),
  evidence: z.string(),
  severity: z.enum(["low", "medium", "high"]),
  timestamp: z.string().optional(),
});
export type AuditViolation = z.infer<typeof AuditViolationSchema>;

export const AuditResultSchema = z.object({
  violations: z.array(AuditViolationSchema),
  stats: z.object({
    sessionsDiscovered: z.number().optional(),
    sessionsFailed: z.number().optional(),
    sessionsSkipped: z.number().optional(),
    sessionsScanned: z.number(),
    rulesChecked: z.number(),
    violationsFound: z.number(),
    bySeverity: z.object({
      high: z.number(),
      medium: z.number(),
      low: z.number(),
    }),
  }),
  scannedAt: z.string(),
});
export type AuditResult = z.infer<typeof AuditResultSchema>;

// Process exit codes live in utils.ts (ERROR_CATEGORY_EXIT_CODES) and are
// published by `cm robot-docs exit-codes`.

export const Schemas = {
  FeedbackEvent: FeedbackEventSchema,
  PlaybookBullet: PlaybookBulletSchema,
  NewBulletData: NewBulletDataSchema,
  PlaybookDelta: PlaybookDeltaSchema,
  Playbook: PlaybookSchema,
  DiaryEntry: DiaryEntrySchema,
  Config: ConfigSchema,
  ContextResult: ContextResultSchema,
  ValidationResult: ValidationResultSchema,
  SearchPlan: SearchPlanSchema,
  PlaybookStats: PlaybookStatsSchema,
  ReflectionStats: ReflectionStatsSchema,
  CommandResult: CommandResultSchema,
  AuditResult: AuditResultSchema,
} as const;
