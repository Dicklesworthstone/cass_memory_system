import { DEFAULT_CLI_SUBPROCESS_CWD } from "../../src/subprocess-tag.js";
import {
  type Config,
  type DiaryEntry,
  type FeedbackEvent,
  type Playbook,
  type PlaybookBullet,
  PlaybookBulletSchema,
  type RuleValidationRecord,
} from "../../src/types.js";
import { generateBulletId, generateDiaryId, now } from "../../src/utils.js";

/**
 * Helper to create an ISO timestamp for N days ago.
 */
export function daysAgo(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date.toISOString();
}

export function createTestValidationRecord(overrides: Partial<RuleValidationRecord> = {}): RuleValidationRecord {
  return {
    validatedAt: "2026-01-15T12:00:00.000Z",
    sourceSession: "/sessions/proposing.jsonl",
    sourceDiaryId: "diary-source",
    rule: { content: "Verify migration boundaries before retrying database writes.",
      scope: "global", kind: "workflow_rule", type: "rule", isNegative: false },
    method: "history",
    verdict: "ACCEPT_WITH_CAUTION",
    confidence: 0.7,
    suggestedState: "draft",
    reason: "One independent session supports the exact instruction.",
    evidence: [{ sessionPath: "/sessions/independent.jsonl", lineNumber: 42,
      snippet: "Verified transaction boundaries before retrying; the migration completed successfully.",
      supports: true, confidence: 1 }],
    ...overrides,
  };
}

export function createTestConfig(overrides: Partial<Config> = {}): Config {
  const defaults: Config = {
    schema_version: 1,
    provider: "anthropic",
    model: "claude-3-5-sonnet-20241022",
    cassPath: "cass",
    cassHistoryTimeoutSeconds: 20,
    cassExportTimeoutSeconds: 30,
    cassTimelineTimeoutSeconds: 120,
    remoteCass: {
      enabled: false,
      hosts: [],
    },
    playbookPath: "/tmp/playbook.yaml",
    playbookLimits: { maxBytes: 16 * 1024 * 1024, maxNodes: 200_000, maxArrayLength: 10_000 },
    diaryDir: "/tmp/diary",
    maxReflectorIterations: 3,
    autoReflect: false,
    sessionExcludePatterns: [
      "prompt_suggestion",
      "prompt-suggestion",
      "auto_complete",
      "auto-complete",
      "inline_completion",
      "inline-completion",
      "/subagents/agent-a",
    ],
    sessionIncludeAll: false,
    sessionRetryMaxFailures: 3,
    sessionRetryCooldownHours: 24,
    reflectSessionMaxChars: 200_000,
    projectRuleRouting: "off",
    diaryMaxInputChars: 50_000,
    diaryMiddleScanChars: 8_000,
    cliSubprocessCwd: DEFAULT_CLI_SUBPROCESS_CWD,
    dedupSimilarityThreshold: 0.85,
    semanticDedupThreshold: 0.75,
    pruneHarmfulThreshold: 3,
    defaultDecayHalfLife: 90,
    maxBulletsInContext: 10,
    historyLookbackDays: 90,
    contextTokenBudget: 4000,
    minRelativeRelevance: 0.2,
    feedbackWeight: 0.1,
    maxHistoryInContext: 10,
    sessionLookbackDays: 7,
    validationLookbackDays: 90,
    relatedSessionsDays: 30,
    minRelevanceScore: 0.1,
    maxRelatedSessions: 5,
    validationEnabled: true,
    crossAgent: {
      enabled: false,
      consentGiven: false,
      consentDate: null,
      agents: [],
      auditLog: true,
    },
    semanticSearchEnabled: false,
    semanticWeight: 0.6,
    embeddingBackend: "xenova",
    embeddingModel: "Xenova/all-MiniLM-L6-v2",
    verbose: false,
    jsonOutput: false,
    ollamaBaseUrl: "http://localhost:11434",
    baseUrl: undefined,
    disableStructuredOutputs: false,
    sanitization: {
      enabled: true,
      extraPatterns: [],
      auditLog: false,
      auditLevel: "info",
    },
    budget: {
      dailyLimit: 1.0,
      monthlyLimit: 10.0,
      warningThreshold: 80,
      currency: "USD",
    },
    scoring: {
      decayHalfLifeDays: 90,
      harmfulMultiplier: 4,
      minFeedbackForActive: 3,
      minHelpfulForProven: 10,
      maxHarmfulRatioForProven: 0.1,
    },
    serve: {
      maxConcurrentCassCalls: 2,
      maxQueuedCassCalls: 32,
      cassQueueTimeoutMs: 20000,
    },
  };

  return {
    ...defaults,
    ...overrides,
    crossAgent: {
      ...defaults.crossAgent,
      ...(overrides.crossAgent || {}),
    },
    sanitization: {
      ...defaults.sanitization,
      ...(overrides.sanitization || {}),
    },
    budget: {
      ...defaults.budget,
      ...(overrides.budget || {}),
    },
    scoring: {
      ...defaults.scoring,
      ...(overrides.scoring || {}),
    },
  };
}

export function createTestBullet(overrides: Partial<PlaybookBullet> = {}): PlaybookBullet {
  return {
    id: generateBulletId(),
    content: "Test content",
    category: "testing",
    kind: "workflow_rule",
    type: "rule",
    isNegative: false,
    scope: "global",
    state: "draft",
    maturity: "candidate",
    helpfulCount: 0,
    harmfulCount: 0,
    feedbackEvents: [],
    tags: [],
    sourceSessions: [],
    sourceAgents: [],
    createdAt: now(),
    updatedAt: now(),
    deprecated: false,
    pinned: false,
    confidenceDecayHalfLifeDays: 90,
    ...overrides,
    source: overrides.source ?? "learned",
  };
}

export const createBullet = (overrides: Partial<PlaybookBullet> = {}): PlaybookBullet => {
  return {
    id: "b-test-" + Math.random().toString(36).slice(2, 8),
    content: "Test bullet content",
    category: "general",
    kind: "workflow_rule",
    type: "rule",
    isNegative: false,
    scope: "global",
    state: "active",
    maturity: "candidate",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    helpfulCount: 0,
    harmfulCount: 0,
    feedbackEvents: [],
    confidenceDecayHalfLifeDays: 90,
    deprecated: false,
    pinned: false,
    tags: [],
    sourceSessions: [],
    sourceAgents: [],
    ...overrides,
    source: overrides.source ?? "learned",
  };
};

export function createTestDiary(overrides: Partial<DiaryEntry> = {}): DiaryEntry {
  const sessionPath = overrides.sessionPath || "/tmp/session.jsonl";
  return {
    id: generateDiaryId(sessionPath),
    sessionPath,
    timestamp: now(),
    agent: "claude",
    status: "success",
    accomplishments: [],
    decisions: [],
    challenges: [],
    preferences: [],
    keyLearnings: [],
    tags: [],
    searchAnchors: [],
    relatedSessions: [],
    ...overrides,
  };
}

export function createTestPlaybook(bullets: PlaybookBullet[] = []): Playbook {
  return {
    schema_version: 2,
    name: "test-playbook",
    description: "Test playbook",
    metadata: {
      createdAt: now(),
      totalReflections: 0,
      totalSessionsProcessed: 0,
    },
    deprecatedPatterns: [],
    bullets,
  };
}

export function createTestFeedbackEvent(
  type: "helpful" | "harmful",
  overrides: Partial<Omit<FeedbackEvent, "type">> | number = {},
): FeedbackEvent {
  // Handle legacy daysAgo signature if number passed
  if (typeof overrides === "number") {
    const date = new Date();
    date.setDate(date.getDate() - overrides);
    return {
      type,
      timestamp: date.toISOString(),
      sessionPath: "/tmp/session.jsonl",
    };
  }

  const now = new Date().toISOString();
  return {
    type,
    timestamp: overrides.timestamp ?? now,
    sessionPath: overrides.sessionPath ?? "/tmp/session.jsonl",
    context: overrides.context,
    reason: overrides.reason,
    decayedValue: overrides.decayedValue,
    ...overrides,
  };
}

export function createFeedbackEvent(
  type: "helpful" | "harmful",
  overrides: Partial<FeedbackEvent> = {},
): FeedbackEvent {
  return {
    type,
    timestamp: overrides.timestamp ?? now(),
    sessionPath: overrides.sessionPath ?? "/tmp/session.jsonl",
    ...overrides,
  };
}
