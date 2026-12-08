import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { NoObjectGeneratedError } from "ai";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { checkBudget, getUsageStats, recordCost, withBudgetAdmission, type CostEntry } from "../src/cost.js";
import {
  __resetAutoFallbackNoticeForTest,
  cliGenerateObject,
  fillPrompt,
  generateObjectSafe,
  getApiKey,
  getAvailableProviders,
  getModel,
  isLLMAvailable,
  LLM_RETRY_CONFIG,
  type LLMIO,
  type LLMProvider,
  llmWithFallback,
  llmWithRetry,
  usesJsonModeFallback,
  PROMPTS,
  resolveEffectiveLLMConfig,
  validateApiKey,
} from "../src/llm.js";
import { truncateForContext } from "../src/utils.js";
import { reflectOnSession } from "../src/reflect.js";
import { createTestConfig, createTestDiary, createTestPlaybook } from "./helpers/factories.js";
import { withTempDir } from "./helpers/temp.js";

// ============================================================================
// Test Setup - Environment Variable Management
// ============================================================================

interface EnvBackup {
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;
  OLLAMA_BASE_URL?: string;
  OLLAMA_HOST?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_PROFILE?: string;
  AWS_WEB_IDENTITY_TOKEN_FILE?: string;
  CASS_CLI_COMMAND?: string;
}

let envBackup: EnvBackup = {};

function saveEnv() {
  envBackup = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
    OLLAMA_HOST: process.env.OLLAMA_HOST,
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_PROFILE: process.env.AWS_PROFILE,
    AWS_WEB_IDENTITY_TOKEN_FILE: process.env.AWS_WEB_IDENTITY_TOKEN_FILE,
    CASS_CLI_COMMAND: process.env.CASS_CLI_COMMAND,
  };
}

function restoreEnv() {
  const keys: Array<keyof EnvBackup> = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "OLLAMA_BASE_URL",
    "OLLAMA_HOST",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_PROFILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "CASS_CLI_COMMAND",
  ];
  for (const key of keys) {
    const value = envBackup[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function clearAllApiKeys() {
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  delete process.env.OLLAMA_BASE_URL;
  delete process.env.OLLAMA_HOST;
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_PROFILE;
  delete process.env.AWS_WEB_IDENTITY_TOKEN_FILE;
  // The cli provider is auto-detected from claude/codex/gemini binaries on
  // PATH, so "no keys" tests were not hermetic on dev machines that have
  // those tools installed. Pointing CASS_CLI_COMMAND at a nonexistent binary
  // makes resolveCliCommand() return null (it validates via Bun.which).
  process.env.CASS_CLI_COMMAND = "cass-test-nonexistent-cli-binary";
}

// ============================================================================
// getApiKey() Tests
// ============================================================================

describe("getApiKey", () => {
  beforeEach(() => saveEnv());
  afterEach(() => restoreEnv());

  it("returns API key from environment for openai", () => {
    process.env.OPENAI_API_KEY = "sk-test-openai-key-12345";
    expect(getApiKey("openai")).toBe("sk-test-openai-key-12345");
  });

  it("returns API key from environment for anthropic", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key-12345";
    expect(getApiKey("anthropic")).toBe("sk-ant-test-key-12345");
  });

  it("returns API key from environment for google", () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "AIzaSyTest123";
    expect(getApiKey("google")).toBe("AIzaSyTest123");
  });

  it("normalizes provider name to lowercase", () => {
    process.env.OPENAI_API_KEY = "sk-test-key";
    expect(getApiKey("OpenAI")).toBe("sk-test-key");
    expect(getApiKey("OPENAI")).toBe("sk-test-key");
    expect(getApiKey("  openai  ")).toBe("sk-test-key");
  });

  it("trims whitespace from API key", () => {
    process.env.OPENAI_API_KEY = "  sk-test-key  ";
    expect(getApiKey("openai")).toBe("sk-test-key");
  });

  it("throws error for missing API key", () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(() => getApiKey("anthropic")).toThrow(
      "ANTHROPIC_API_KEY environment variable not found",
    );
  });

  it("throws error for empty API key", () => {
    process.env.OPENAI_API_KEY = "";
    expect(() => getApiKey("openai")).toThrow("OPENAI_API_KEY environment variable not found");
  });

  it("throws error for whitespace-only API key", () => {
    process.env.OPENAI_API_KEY = "   ";
    expect(() => getApiKey("openai")).toThrow("OPENAI_API_KEY environment variable not found");
  });

  it("throws error for unknown provider", () => {
    expect(() => getApiKey("unknown")).toThrow("Unknown LLM provider 'unknown'");
  });

  it("includes supported providers in unknown provider error", () => {
    expect(() => getApiKey("bedrock")).toThrow(
      "Supported providers: openai, anthropic, google, ollama",
    );
  });
});

// ============================================================================
// validateApiKey() Tests
// ============================================================================

describe("validateApiKey", () => {
  beforeEach(() => saveEnv());
  afterEach(() => restoreEnv());

  // We capture console.error to verify warnings (warn() uses console.error)
  let warnMessages: string[] = [];
  const originalError = console.error;

  beforeEach(() => {
    warnMessages = [];
    console.error = (...args: any[]) => warnMessages.push(args.join(" "));
  });

  afterEach(() => {
    console.error = originalError;
  });

  it("does not warn for valid OpenAI key format", () => {
    process.env.OPENAI_API_KEY = "sk-validkeyformat123456789012345678901234567890";
    validateApiKey("openai");
    expect(warnMessages.filter((m) => m.includes("does not start with")).length).toBe(0);
  });

  it("warns for OpenAI key with wrong prefix", () => {
    process.env.OPENAI_API_KEY = "wrong-prefix-key-12345678901234567890";
    validateApiKey("openai");
    expect(warnMessages.some((m) => m.includes("does not start with 'sk-'"))).toBe(true);
  });

  it("warns for Anthropic key with wrong prefix", () => {
    process.env.ANTHROPIC_API_KEY = "sk-wrong-anthropic-key-12345678901234567890";
    validateApiKey("anthropic");
    expect(warnMessages.some((m) => m.includes("does not start with 'sk-ant-'"))).toBe(true);
  });

  it("warns for Google key with wrong prefix", () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "wrong-google-key-12345678901234567890";
    validateApiKey("google");
    expect(warnMessages.some((m) => m.includes("does not start with 'AIza'"))).toBe(true);
  });

  it("warns for placeholder values in key", () => {
    // The placeholders checked are lowercase: "your_api_key", "xxx", "test", "demo", "placeholder"
    // Use a long key to avoid the "short key" warning interfering with test isolation if any
    process.env.OPENAI_API_KEY = "sk-test-key-here-very-long-string-to-avoid-short-warning";
    validateApiKey("openai");
    expect(warnMessages.some((m) => m.includes("placeholder"))).toBe(true);
  });

  it("warns for short API key", () => {
    process.env.OPENAI_API_KEY = "sk-short";
    validateApiKey("openai");
    expect(warnMessages.some((m) => m.includes("seems too short"))).toBe(true);
  });

  it("does nothing for unknown provider", () => {
    validateApiKey("unknown");
    expect(warnMessages.length).toBe(0);
  });

  it("does nothing when API key is not set", () => {
    delete process.env.OPENAI_API_KEY;
    validateApiKey("openai");
    expect(warnMessages.length).toBe(0);
  });
});

// ============================================================================
// isLLMAvailable() Tests
// ============================================================================

describe("isLLMAvailable", () => {
  beforeEach(() => saveEnv());
  afterEach(() => restoreEnv());

  it("returns true when OpenAI key is set", () => {
    process.env.OPENAI_API_KEY = "sk-test";
    expect(isLLMAvailable("openai")).toBe(true);
  });

  it("returns false when OpenAI key is not set", () => {
    delete process.env.OPENAI_API_KEY;
    expect(isLLMAvailable("openai")).toBe(false);
  });

  it("returns true when Anthropic key is set", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    expect(isLLMAvailable("anthropic")).toBe(true);
  });

  it("returns false when Anthropic key is not set", () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(isLLMAvailable("anthropic")).toBe(false);
  });

  it("returns true when Google key is set", () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "AIzaTest";
    expect(isLLMAvailable("google")).toBe(true);
  });

  it("returns false when Google key is not set", () => {
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    expect(isLLMAvailable("google")).toBe(false);
  });
});

// ============================================================================
// getAvailableProviders() Tests
// ============================================================================

describe("getAvailableProviders", () => {
  beforeEach(() => saveEnv());
  afterEach(() => restoreEnv());

  it("returns empty array when no keys are set", () => {
    clearAllApiKeys();
    expect(getAvailableProviders()).toEqual([]);
  });

  it("returns only providers with keys set", () => {
    clearAllApiKeys();
    process.env.OPENAI_API_KEY = "sk-test";
    expect(getAvailableProviders()).toEqual(["openai"]);
  });

  it("returns multiple providers when multiple keys are set", () => {
    clearAllApiKeys();
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const providers = getAvailableProviders();
    expect(providers).toContain("openai");
    expect(providers).toContain("anthropic");
    expect(providers).not.toContain("google");
  });

  it("returns all providers when all keys are set", () => {
    clearAllApiKeys();
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "AIzaTest";
    process.env.OLLAMA_BASE_URL = "http://localhost:11434";
    const providers = getAvailableProviders();
    expect(providers).toContain("openai");
    expect(providers).toContain("anthropic");
    expect(providers).toContain("google");
    expect(providers).toContain("ollama");
    expect(providers.length).toBe(4);
  });
});

// ============================================================================
// getModel() Tests
// ============================================================================

describe("getModel", () => {
  beforeEach(() => saveEnv());
  afterEach(() => restoreEnv());

  it("throws for missing API key", () => {
    clearAllApiKeys();
    expect(() => getModel({ provider: "openai", model: "gpt-4" })).toThrow();
  });

  it("accepts explicit apiKey parameter", () => {
    clearAllApiKeys();
    // This should not throw because we provide the key directly
    expect(() =>
      getModel({
        provider: "openai",
        model: "gpt-4",
        apiKey: "sk-explicit-key",
      }),
    ).not.toThrow();
  });

  it("throws for unsupported provider", () => {
    expect(() =>
      getModel({
        provider: "unsupported" as any,
        model: "model",
        apiKey: "key",
      }),
    ).toThrow("Unsupported provider");
  });

  it("creates OpenAI model when key is available", () => {
    process.env.OPENAI_API_KEY = "sk-test-key-12345678901234567890123456789012345678901234567890";
    const model = getModel({ provider: "openai", model: "gpt-4" });
    expect(model).toBeDefined();
  });

  it("creates Anthropic model when key is available", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-key-123456789012345678901234567890";
    const model = getModel({ provider: "anthropic", model: "claude-3-5-sonnet-20241022" });
    expect(model).toBeDefined();
  });

  it("creates Google model when key is available", () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "AIzaSyTest1234567890123456789012345678";
    const model = getModel({ provider: "google", model: "gemini-1.5-flash" });
    expect(model).toBeDefined();
  });

  // Since AI SDK 5 the default OpenAI call goes to the Responses API, which
  // most OpenAI-compatible gateways lack; cm pins Chat Completions.
  it("openai models use the Chat Completions API", () => {
    const model = getModel({ provider: "openai", model: "gpt-4o-mini", apiKey: "sk-test-key" }) as any;
    expect(String(model.provider)).toContain("chat");
  });
});

// ============================================================================
// usesJsonModeFallback() Tests (#47 / PR #59)
// ============================================================================

describe("usesJsonModeFallback", () => {
  it("is on for openai only when structured outputs are disabled", () => {
    expect(usesJsonModeFallback("openai", true)).toBe(true);
    expect(usesJsonModeFallback("openai", false)).toBe(false);
    expect(usesJsonModeFallback("openai", undefined)).toBe(false);
  });

  it("never applies to non-openai providers, even with the flag on", () => {
    for (const p of ["anthropic", "google", "ollama", "bedrock"]) {
      expect(usesJsonModeFallback(p, true)).toBe(false);
    }
  });
});

// ============================================================================
// generateObjectSafe mode threading (#47 / PR #59)
// ============================================================================

describe("generateObjectSafe with disableStructuredOutputs", () => {
  const schema = z.object({ test: z.string() });

  function capturingIO(captured: { options: any }): LLMIO {
    return {
      generateObject: async <T>(options: any) => {
        captured.options = options;
        return { object: { test: "ok" } as T };
      },
    };
  }

  it("uses JSON mode with the schema in the prompt when openai + flag on", async () => {
    const captured: { options: any } = { options: null };
    const config = createTestConfig({
      provider: "openai",
      model: "deepseek/deepseek-chat",
      baseUrl: "https://openrouter.ai/api/v1",
      disableStructuredOutputs: true,
    });

    const result = await generateObjectSafe(schema, "prompt", config, 3, capturingIO(captured));

    expect(result.test).toBe("ok");
    // No schema in the request -> the provider sends response_format json_object.
    expect(captured.options.output).toBe("no-schema");
    expect(captured.options.schema).toBeUndefined();
    expect(captured.options.prompt).toContain('"test"');
    expect(captured.options.prompt).toContain("JSON Schema");
  });

  it("still validates JSON-mode output with Zod (wrong shape fails, then retries)", async () => {
    let calls = 0;
    const io: LLMIO = {
      generateObject: async <T>() => {
        calls++;
        return { object: (calls === 1 ? { wrong: 1 } : { test: "fixed" }) as T };
      },
    };
    const config = createTestConfig({ provider: "openai", disableStructuredOutputs: true });
    const result = await generateObjectSafe(schema, "prompt", config, 3, io);
    expect(result.test).toBe("fixed");
    expect(calls).toBe(2);
  });

  it("sends the schema normally when the flag is off", async () => {
    const captured: { options: any } = { options: null };
    const config = createTestConfig({ provider: "openai", model: "gpt-4o-mini" });

    await generateObjectSafe(schema, "prompt", config, 3, capturingIO(captured));

    expect(captured.options.schema).toBe(schema);
    expect(captured.options.output).toBeUndefined();
  });

  it("ignores the flag for non-openai providers", async () => {
    const captured: { options: any } = { options: null };
    const config = createTestConfig({ disableStructuredOutputs: true }); // anthropic default

    await generateObjectSafe(schema, "prompt", config, 3, capturingIO(captured));

    expect(captured.options.schema).toBe(schema);
    expect(captured.options.output).toBeUndefined();
  });
});

describe("LLM usage accounting across failed outputs", () => {
  const schema = z.object({ value: z.string() });
  const usage = { inputTokens: 1000, outputTokens: 100 };
  const estimatedCallCost = 0.0035; // Existing gpt-4o estimate, not a provider invoice.
  const config = () => createTestConfig({
    provider: "openai",
    model: "gpt-4o",
    budget: { dailyLimit: 1, monthlyLimit: 20, warningThreshold: 80, currency: "USD" },
  });

  beforeEach(() => {
    saveEnv();
    clearAllApiKeys();
  });
  afterEach(() => restoreEnv());

  async function withUsageHome(run: (home: string) => Promise<void>): Promise<void> {
    await withTempDir("llm-usage", async (home) => {
      const previousHome = process.env.HOME;
      const previousMemoryHome = process.env.CASS_MEMORY_HOME;
      process.env.HOME = home;
      process.env.CASS_MEMORY_HOME = path.join(home, ".cass-memory");
      try {
        await run(home);
      } finally {
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        if (previousMemoryHome === undefined) delete process.env.CASS_MEMORY_HOME;
        else process.env.CASS_MEMORY_HOME = previousMemoryHome;
      }
    });
  }

  async function costRows(home: string): Promise<Array<Omit<CostEntry, "context">>> {
    const log = Bun.file(path.join(home, ".cass-memory", "cost", `monthly-${new Date().toISOString().slice(0, 7)}.jsonl`));
    return await log.exists() ? (await log.text()).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  }

  function invalidOutput(): NoObjectGeneratedError {
    return new NoObjectGeneratedError({
      message: "Invalid JSON output",
      text: '{"value":',
      response: { id: "response-fixture", modelId: "gpt-4o", timestamp: new Date(0), body: { privateMetadata: "response-body-sentinel" } },
      usage: {
        ...usage,
        totalTokens: 1100,
        inputTokenDetails: { noCacheTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 },
        outputTokenDetails: { textTokens: 100, reasoningTokens: 0 },
      },
      finishReason: "length",
    });
  }

  for (const jsonMode of [false, true]) {
    it(`records successful ${jsonMode ? "JSON-mode" : "structured"} output exactly once`, async () => {
      await withUsageHome(async (home) => {
        const settings = { ...config(), disableStructuredOutputs: jsonMode };
        let calls = 0;
        const io: LLMIO = { generateObject: async <T>() => {
          calls++;
          return { object: { value: "ok" } as T, usage };
        } };
        expect(await generateObjectSafe(schema, "private-prompt-sentinel", settings, 3, io)).toEqual({ value: "ok" });
        expect(calls).toBe(1);
        const rows = await costRows(home);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ provider: "openai", model: "gpt-4o", tokensIn: 1000, tokensOut: 100 });
        expect(rows[0].cost).toBeCloseTo(estimatedCallCost);
        expect(JSON.stringify(rows)).not.toContain("private-prompt-sentinel");
        expect((await getUsageStats(settings)).total).toBeCloseTo(estimatedCallCost);
      });
    });
  }

  it("accounts for invalid JSON-mode objects before checking the retry budget", async () => {
    await withUsageHome(async (home) => {
      const settings = config();
      settings.disableStructuredOutputs = true;
      settings.budget.dailyLimit = 0.001;
      let calls = 0;
      const io: LLMIO = { generateObject: async <T>() => {
        calls++;
        return { object: { value: 42 } as T, usage };
      } };
      await expect(generateObjectSafe(schema, "prompt", settings, 3, io)).rejects.toThrow("budget exceeded");
      expect(calls).toBe(1);
      expect(await costRows(home)).toHaveLength(1);
      expect((await getUsageStats(settings)).today).toBeCloseTo(estimatedCallCost);
      expect((await checkBudget(settings)).allowed).toBe(false);
    });
  });

  for (const wrapping of ["direct", "cause", "both"] as const) {
    it(`counts SDK error usage once with ${wrapping} error metadata, then counts the successful retry`, async () => {
      await withUsageHome(async (home) => {
        const settings = config();
        const providerError = invalidOutput();
        const error = wrapping === "direct" ? providerError
          : wrapping === "cause" ? new Error("Invalid JSON output", { cause: providerError })
          : Object.assign(new Error("Invalid JSON output", { cause: providerError }), { usage });
        let calls = 0;
        const io: LLMIO = { generateObject: async <T>() => {
          calls++;
          if (calls === 1) throw error;
          return { object: { value: "fixed" } as T, usage };
        } };
        expect(await generateObjectSafe(schema, "private-prompt-sentinel", settings, 3, io)).toEqual({ value: "fixed" });
        expect(calls).toBe(2);
        const rows = await costRows(home);
        expect(rows).toHaveLength(2);
        expect(rows.map(row => [row.tokensIn, row.tokensOut])).toEqual([[1000, 100], [1000, 100]]);
        expect((await getUsageStats(settings)).total).toBeCloseTo(estimatedCallCost * 2);
        expect(JSON.stringify(rows)).not.toContain("private-prompt-sentinel");
        expect(JSON.stringify(rows)).not.toContain("response-body-sentinel");
        expect(JSON.stringify(rows)).not.toContain("Invalid JSON output");
      });
    });
  }

  it("stops provider fallback after a failed request exhausts the budget", async () => {
    await withUsageHome(async (home) => {
      process.env.OPENAI_API_KEY = "sk-test-openai";
      process.env.ANTHROPIC_API_KEY = "sk-ant-test-anthropic";
      const settings = config();
      settings.budget.dailyLimit = 0.001;
      let calls = 0;
      const io: LLMIO = { generateObject: async <T>() => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("Provider temporarily unavailable"), { statusCode: 503, usage });
        return { object: { value: "unexpected fallback" } as T, usage };
      } };
      await expect(llmWithFallback(schema, "prompt", settings, io)).rejects.toThrow("budget exceeded");
      expect(calls).toBe(1);
      expect(await costRows(home)).toHaveLength(1);
    });
  });

  it("charges each actual failed request even if a provider rethrows the same error object", async () => {
    await withUsageHome(async (home) => {
      const settings = config();
      const error = invalidOutput();
      let calls = 0;
      const io: LLMIO = { generateObject: async () => { calls++; throw error; } };
      await expect(generateObjectSafe(schema, "prompt", settings, 3, io)).rejects.toThrow("Invalid JSON output");
      expect(calls).toBe(3);
      expect(await costRows(home)).toHaveLength(3);
      expect((await getUsageStats(settings)).total).toBeCloseTo(estimatedCallCost * 3);
    });
  });

  it("does not invent usage for errors with absent or invalid token counts", async () => {
    await withUsageHome(async (home) => {
      const settings = config();
      const cyclicError = Object.assign(new Error("Invalid JSON output"), {
        usage: { inputTokens: Number.NaN, outputTokens: -100 }, cause: undefined as unknown,
      });
      cyclicError.cause = cyclicError;
      let calls = 0;
      const io: LLMIO = { generateObject: async <T>() => {
        calls++;
        if (calls === 1) throw new Error("Invalid JSON output without usage");
        if (calls === 2) throw cyclicError;
        return { object: { value: "ok" } as T, usage };
      } };
      await generateObjectSafe(schema, "prompt", settings, 3, io);
      expect(calls).toBe(3);
      expect(await costRows(home)).toHaveLength(1);
      expect((await getUsageStats(settings)).total).toBeCloseTo(estimatedCallCost);
    });
  });

  it("retains a valid reported token count when the other count is missing or invalid", async () => {
    await withUsageHome(async (home) => {
      const settings = config();
      const error = Object.assign(new Error("Invalid JSON output"), { usage: { inputTokens: -1, outputTokens: 100 } });
      const io: LLMIO = { generateObject: async () => { throw error; } };
      await expect(generateObjectSafe(schema, "prompt", settings, 1, io)).rejects.toThrow("Invalid JSON output");
      const rows = await costRows(home);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tokensIn: 0, tokensOut: 100 });
      expect((await getUsageStats(settings)).total).toBeCloseTo(0.001);
    });
  });

  it("makes no provider request when the budget is already exhausted", async () => {
    await withUsageHome(async (home) => {
      const settings = config();
      settings.budget.dailyLimit = 0.001;
      await recordCost(settings, { provider: "openai", model: "gpt-4o", tokensIn: 1000, tokensOut: 100, context: "previous request" });
      let calls = 0;
      const io: LLMIO = { generateObject: async <T>() => { calls++; return { object: { value: "unexpected" } as T, usage }; } };
      await expect(generateObjectSafe(schema, "prompt", settings, 3, io)).rejects.toThrow("budget exceeded");
      expect(calls).toBe(0);
      expect(await costRows(home)).toHaveLength(1);
    });
  });

  for (const fallback of [false, true]) {
    it(`does not ${fallback ? "fall back to another provider" : "retry the model"} when usage persistence fails`, async () => {
      await withUsageHome(async (home) => {
        const settings = config();
        process.env.OPENAI_API_KEY = "sk-test-openai";
        process.env.ANTHROPIC_API_KEY = "sk-ant-test-anthropic";
        const logPath = path.join(home, ".cass-memory", "cost", `monthly-${new Date().toISOString().slice(0, 7)}.jsonl`);
        let calls = 0;
        const io: LLMIO = { generateObject: async <T>() => {
          calls++;
          // Failure arises after admission, while the provider is doing paid
          // work; a pre-existing bad ledger must now prevent the call itself.
          await fs.mkdir(logPath, { recursive: true });
          return { object: { value: "ok" } as T, usage };
        } };
        const result = fallback ? llmWithFallback(schema, "prompt", settings, io)
          : generateObjectSafe(schema, "prompt", settings, 3, io);
        await expect(result).rejects.toThrow("Failed to record LLM usage");
        expect(calls).toBe(1);
        await fs.rename(logPath, `${logPath}.repaired`);
        await expect(generateObjectSafe(schema, "next request", settings, 3, io)).rejects.toThrow("Unsettled usage accounting");
        expect(calls).toBe(1);
      });
    });
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }

  it("blocks provider admission when accounting is already unreadable", async () => {
    await withUsageHome(async (home) => {
      await fs.mkdir(path.join(home, ".cass-memory"), { recursive: true });
      await fs.writeFile(path.join(home, ".cass-memory", "cost"), "not a directory");
      let calls = 0;
      const io: LLMIO = { generateObject: async <T>() => { calls++; return { object: { value: "unexpected" } as T, usage }; } };
      await expect(generateObjectSafe(schema, "prompt", config(), 3, io)).rejects.toThrow("Unable to admit LLM request");
      expect(calls).toBe(0);
    });
  });

  for (const unbounded of ["absent", "unlimited"] as const) {
    it(`serializes a caller with ${unbounded} budget against a capped caller in the same cost home`, async () => {
      await withUsageHome(async (home) => {
        const firstSettings = config();
        if (unbounded === "absent") Reflect.deleteProperty(firstSettings, "budget");
        else firstSettings.budget = { ...firstSettings.budget, dailyLimit: 0, monthlyLimit: -1 };
        const capped = config();
        capped.budget.dailyLimit = estimatedCallCost;
        const entered = deferred<void>();
        const release = deferred<void>();
        const first = generateObjectSafe(schema, "unbounded request", firstSettings, 1, {
          generateObject: async <T>() => { entered.resolve(); await release.promise; return { object: { value: "ok" } as T, usage }; },
        });
        await entered.promise;
        let laterCalls = 0;
        const later = generateObjectSafe(schema, "capped request", capped, 3, {
          generateObject: async <T>() => { laterCalls++; return { object: { value: "unexpected" } as T, usage }; },
        });
        const rejected = later.catch(error => error);
        release.resolve();
        await first;
        expect((await rejected).message).toContain("budget exceeded");
        expect(laterCalls).toBe(0);
        expect(await costRows(home)).toHaveLength(1);
      });
    });
  }

  it("cancels a timed-out waiter without a late provider call or outer retry", async () => {
    await withUsageHome(async (home) => {
      const settings = config();
      const entered = deferred<void>();
      const release = deferred<void>();
      const first = generateObjectSafe(schema, "active request", settings, 1, {
        generateObject: async <T>() => { entered.resolve(); await release.promise; return { object: { value: "ok" } as T, usage }; },
      });
      await entered.promise;
      let providerCalls = 0;
      let wrapperCalls = 0;
      try {
        await expect(llmWithRetry(() => {
          wrapperCalls++;
          return generateObjectSafe(schema, "queued request", settings, 3, {
            generateObject: async <T>() => { providerCalls++; return { object: { value: "unexpected" } as T, usage }; },
          });
        }, "queued-timeout", { perOperationTimeoutMs: 20 })).rejects.toThrow("timed out");
      } finally {
        release.resolve();
        await first;
      }
      await withBudgetAdmission(settings, async () => undefined);
      expect(providerCalls).toBe(0);
      expect(wrapperCalls).toBe(1);
      expect(await costRows(home)).toHaveLength(1);
    });
  });

  it("holds admission until a timed-out provider settles and accounts its late response", async () => {
    await withUsageHome(async (home) => {
      const settings = config();
      settings.budget.dailyLimit = estimatedCallCost;
      const entered = deferred<void>();
      const release = deferred<void>();
      let calls = 0;
      let providerSignal: AbortSignal | undefined;
      const first = llmWithRetry(() => generateObjectSafe(schema, "slow request", settings, 3, {
        generateObject: async <T>(options: any) => {
          calls++;
          expect(options.maxRetries).toBe(0);
          providerSignal = options.abortSignal;
          entered.resolve();
          // Model work can outlive the SDK's cancellation signal.
          await release.promise;
          return { object: { value: "late response" } as T, usage };
        },
      }), "active-timeout", { perOperationTimeoutMs: 30 });
      const timedOut = first.catch(error => error);
      await entered.promise;
      expect((await timedOut).message).toContain("timed out");
      expect(providerSignal?.aborted).toBe(true);
      expect(await Bun.file(path.join(home, ".cass-memory", "cost", "admission.lock.d", "owner")).exists()).toBe(true);
      let laterCalls = 0;
      const later = generateObjectSafe(schema, "queued behind timed-out provider", settings, 1, {
        generateObject: async <T>() => { laterCalls++; return { object: { value: "unexpected" } as T, usage }; },
      });
      const rejected = later.catch(error => error);
      release.resolve();
      expect((await rejected).message).toContain("budget exceeded");
      expect(calls).toBe(1);
      expect(laterCalls).toBe(0);
      expect(await costRows(home)).toHaveLength(1);
      expect((await getUsageStats(settings)).today).toBeCloseTo(estimatedCallCost);
    });
  });

  it("does not start another schema retry after timeout during a previous schema retry", async () => {
    await withUsageHome(async (home) => {
      const settings = { ...config(), disableStructuredOutputs: true };
      const retryEntered = deferred<void>();
      const release = deferred<void>();
      let calls = 0;
      const run = llmWithRetry(() => generateObjectSafe(schema, "invalid responses", settings, 3, {
        generateObject: async <T>() => {
          calls++;
          if (calls === 2) { retryEntered.resolve(); await release.promise; }
          return { object: { value: 42 } as T, usage };
        },
      }), "schema-timeout", { perOperationTimeoutMs: 100 });
      const timedOut = run.catch(error => error);
      await retryEntered.promise;
      expect((await timedOut).message).toContain("timed out");
      release.resolve();
      await withBudgetAdmission(settings, async () => undefined);
      expect(calls).toBe(2);
      expect(await costRows(home)).toHaveLength(2);
      expect((await getUsageStats(settings)).total).toBeCloseTo(estimatedCallCost * 2);
    });
  });

  it("admits only two of eight concurrent processes at a shared daily/monthly cap", async () => {
    await withUsageHome(async (home) => {
      const workerPath = path.join(home, "budget-worker.ts");
      const gate = path.join(home, "gate");
      await fs.mkdir(gate);
      await fs.writeFile(workerPath, `
import fs from "node:fs/promises";
import path from "node:path";
import { z } from ${JSON.stringify(path.resolve(import.meta.dir, "../node_modules/zod/index.js"))};
import { generateObjectSafe } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/llm.ts"))};
import { createTestConfig } from ${JSON.stringify(path.resolve(import.meta.dir, "helpers/factories.ts"))};
const gate = process.argv[2];
const id = process.argv[3];
const wait = async (name: string) => {
  const deadline = Date.now() + 10000;
  while (!(await Bun.file(path.join(gate, name)).exists())) {
    if (Date.now() > deadline) throw new Error("fixture barrier expired");
    await Bun.sleep(5);
  }
};
await fs.writeFile(path.join(gate, "ready-" + id), "ready");
await wait("start");
const config = createTestConfig({ provider: "openai", model: "gpt-4o",
  budget: { dailyLimit: 0.005, monthlyLimit: 0.005, warningThreshold: 80, currency: "USD" } });
try {
  await generateObjectSafe(z.object({ value: z.string() }), "budget fixture", config, 1, {
    generateObject: async <T>() => {
      await fs.writeFile(path.join(gate, "entered-" + id), process.cwd());
      await wait("respond");
      return { object: { value: "ok" } as T, usage: { inputTokens: 1000, outputTokens: 0 } };
    },
  });
  console.log(JSON.stringify({ success: true }));
} catch (error) {
  console.log(JSON.stringify({ success: false, error: String(error) }));
}
`);
      const children = [];
      for (let i = 0; i < 8; i++) {
        const workspace = path.join(home, `workspace-${i}`);
        const git = Bun.spawnSync(["git", "init", "--quiet", workspace], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
        expect(git.exitCode).toBe(0);
        children.push(Bun.spawn([process.execPath, workerPath, gate, String(i)], {
          cwd: workspace, env: { ...process.env }, stdout: "pipe", stderr: "pipe",
        }));
      }
      const count = async (prefix: string) => (await fs.readdir(gate)).filter(name => name.startsWith(prefix)).length;
      const waitFor = async (predicate: () => Promise<boolean>) => {
        const deadline = Date.now() + 10_000;
        while (!(await predicate())) {
          if (Date.now() > deadline) throw new Error("worker fixture did not reach its barrier");
          await Bun.sleep(5);
        }
      };
      let admittedBeforeSettlement = 0;
      try {
        await waitFor(async () => await count("ready-") === 8);
        await fs.writeFile(path.join(gate, "start"), "start");
        await waitFor(async () => await count("entered-") > 0);
        // Keep the first actual provider promise unresolved while all other
        // processes contend. The pre-fix implementation admits more callers.
        const probeDeadline = Date.now() + 200;
        while (await count("entered-") < 2 && Date.now() < probeDeadline) await Bun.sleep(5);
        admittedBeforeSettlement = await count("entered-");
      } finally {
        await fs.writeFile(path.join(gate, "respond"), "respond");
      }
      const results = await Promise.all(children.map(async child => {
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
        ]);
        expect(code).toBe(0);
        expect(stderr).toBe("");
        return JSON.parse(stdout) as { success: boolean; error?: string };
      }));
      expect(admittedBeforeSettlement).toBe(1);
      expect(results.filter(result => result.success)).toHaveLength(2);
      expect(results.filter(result => !result.success).every(result => result.error?.includes("budget exceeded"))).toBe(true);
      expect(await costRows(home)).toHaveLength(2);
      const stats = await getUsageStats(config());
      expect(stats.today).toBeCloseTo(0.005);
      expect(stats.month).toBeCloseTo(0.005);
    });
  }, 20_000);
});

// ============================================================================
// resolveEffectiveLLMConfig() Tests — the auto-fallback chain that `cm doctor`
// advertises ("Provider: X not configured, but Y available (will auto-fallback)")
// must be honored by the generateObjectSafe() path used by `cm reflect` (#67).
// ============================================================================

describe("resolveEffectiveLLMConfig", () => {
  beforeEach(() => {
    saveEnv();
    __resetAutoFallbackNoticeForTest();
  });
  afterEach(() => restoreEnv());

  it("keeps the configured provider when its API key is set", () => {
    clearAllApiKeys();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const config = createTestConfig({ provider: "anthropic", model: "claude-sonnet-5" });
    const resolved = resolveEffectiveLLMConfig(config);
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-sonnet-5");
  });

  it("keeps the configured provider when an explicit apiKey override is present", () => {
    clearAllApiKeys();
    const config = createTestConfig({ provider: "anthropic", apiKey: "sk-ant-override" });
    const resolved = resolveEffectiveLLMConfig(config);
    expect(resolved.provider).toBe("anthropic");
  });

  it("keeps implicit-auth providers (ollama, bedrock) even without env vars", () => {
    clearAllApiKeys();
    for (const provider of ["ollama", "bedrock"] as const) {
      const config = createTestConfig({ provider, model: "anything" });
      const resolved = resolveEffectiveLLMConfig(config);
      expect(resolved.provider).toBe(provider);
      expect(resolved.model).toBe("anything");
    }
  });

  it("falls back to an available API provider when the configured one has no key", () => {
    clearAllApiKeys();
    process.env.OPENAI_API_KEY = "sk-test";
    const config = createTestConfig({ provider: "anthropic", model: "claude-sonnet-5" });
    const resolved = resolveEffectiveLLMConfig(config);
    expect(resolved.provider).toBe("openai");
    // Uses the fallback provider's known-good default model, not the
    // configured (anthropic) model id.
    expect(resolved.model).not.toBe("claude-sonnet-5");
  });

  it("falls back to the cli provider when only a CLI tool is available", () => {
    clearAllApiKeys();
    // "echo" exists on PATH everywhere the tests run, so resolveCliCommand()
    // treats it as an available CLI tool.
    process.env.CASS_CLI_COMMAND = "echo";
    const config = createTestConfig({ provider: "anthropic", model: "claude-sonnet-5" });
    const resolved = resolveEffectiveLLMConfig(config);
    expect(resolved.provider).toBe("cli");
  });

  it("returns the config unchanged when nothing is available", () => {
    clearAllApiKeys();
    const config = createTestConfig({ provider: "anthropic", model: "claude-sonnet-5" });
    const resolved = resolveEffectiveLLMConfig(config);
    expect(resolved.provider).toBe("anthropic");
    expect(resolved.model).toBe("claude-sonnet-5");
  });
});

// ============================================================================
// generateObjectSafe() retired-model handling (#66) — a 404/not_found_error
// must surface the provider error verbatim with an actionable hint instead of
// being swallowed into "Schema validation failed" retries.
// ============================================================================

describe("generateObjectSafe retired-model errors", () => {
  const schema = z.object({ test: z.string() });

  function throwingIO(err: any, calls: { count: number }): LLMIO {
    return {
      generateObject: async () => {
        calls.count++;
        throw err;
      },
    };
  }

  it("throws immediately with a hint on HTTP 404", async () => {
    const calls = { count: 0 };
    const err: any = new Error("Not Found: model: claude-sonnet-4-20250514");
    err.statusCode = 404;
    const config = createTestConfig({ provider: "anthropic", model: "claude-sonnet-4-20250514" });

    await expect(
      generateObjectSafe(schema, "prompt", config, 3, throwingIO(err, calls)),
    ).rejects.toThrow(/may have been retired/);
    // Hard error — no retry attempts burned on a request that can never succeed
    expect(calls.count).toBe(1);
  });

  it("throws immediately with a hint on a not_found_error body without a status code", async () => {
    const calls = { count: 0 };
    const err = new Error(
      '{"type":"error","error":{"type":"not_found_error","message":"model: claude-sonnet-4-20250514"}}',
    );
    const config = createTestConfig({ provider: "anthropic", model: "claude-sonnet-4-20250514" });

    const promise = generateObjectSafe(schema, "prompt", config, 3, throwingIO(err, calls));
    await expect(promise).rejects.toThrow(/not_found_error/);
    expect(calls.count).toBe(1);
  });

  it("mentions the configured model and config file in the hint", async () => {
    const calls = { count: 0 };
    const err: any = new Error("Not Found");
    err.statusCode = 404;
    const config = createTestConfig({ provider: "anthropic", model: "some-retired-model" });

    try {
      await generateObjectSafe(schema, "prompt", config, 3, throwingIO(err, calls));
      throw new Error("expected rejection");
    } catch (e: any) {
      expect(e.message).toContain("some-retired-model");
      expect(e.message).toContain("config.json");
    }
  });
});

// ============================================================================
// fillPrompt() Tests
// ============================================================================

describe("fillPrompt", () => {
  it("replaces single placeholder", () => {
    const template = "Hello {name}!";
    const result = fillPrompt(template, { name: "World" });
    expect(result).toBe("Hello World!");
  });

  it("replaces multiple different placeholders", () => {
    const template = "Hello {name}, you are {age} years old.";
    const result = fillPrompt(template, { name: "Alice", age: "30" });
    expect(result).toBe("Hello Alice, you are 30 years old.");
  });

  it("replaces repeated placeholders", () => {
    const template = "{word} {word} {word}";
    const result = fillPrompt(template, { word: "test" });
    expect(result).toBe("test test test");
  });

  it("leaves unknown placeholders unchanged", () => {
    const template = "Hello {name}, your {unknown} is ready.";
    const result = fillPrompt(template, { name: "Bob" });
    expect(result).toBe("Hello Bob, your {unknown} is ready.");
  });

  it("handles empty values", () => {
    const template = "Value: {value}";
    const result = fillPrompt(template, { value: "" });
    expect(result).toBe("Value: ");
  });

  it("handles empty template", () => {
    const result = fillPrompt("", { name: "test" });
    expect(result).toBe("");
  });

  it("handles empty values object", () => {
    const template = "No changes {here}";
    const result = fillPrompt(template, {});
    expect(result).toBe("No changes {here}");
  });

  it("handles multiline templates", () => {
    const template = `Line 1: {a}
Line 2: {b}
Line 3: {c}`;
    const result = fillPrompt(template, { a: "A", b: "B", c: "C" });
    expect(result).toBe(`Line 1: A
Line 2: B
Line 3: C`);
  });

  it("handles special regex characters in values", () => {
    const template = "Pattern: {pattern}";
    const result = fillPrompt(template, { pattern: ".*$^()[]" });
    expect(result).toBe("Pattern: .*$^()[]");
  });
});

// ============================================================================
// truncateForContext() Tests
// ============================================================================

describe("truncateForContext", () => {
  it("returns content unchanged when under limit", () => {
    const content = "Short content";
    const result = truncateForContext(content, { maxChars: 100 });
    expect(result).toBe(content);
  });

  it("returns content unchanged when at exact limit", () => {
    const content = "x".repeat(100);
    const result = truncateForContext(content, { maxChars: 100 });
    expect(result).toBe(content);
  });

  it("truncates content over limit with indicator", () => {
    const content = "x".repeat(1000);
    const result = truncateForContext(content, { maxChars: 200 });
    // The result should be smaller than original even with truncation indicator
    expect(result.length).toBeLessThan(1000);
    expect(result).toContain("truncated");
  });

  it("preserves beginning and end of content with middle strategy", () => {
    const content = "START" + "x".repeat(200) + "END";
    // With middle strategy (default), both start and end should be preserved
    const result = truncateForContext(content, { maxChars: 100, strategy: "middle" });
    expect(result).toContain("START");
    expect(result).toContain("END");
  });

  it("includes truncation marker", () => {
    const content = "x".repeat(500);
    const result = truncateForContext(content, { maxChars: 100 });
    expect(result).toContain("truncated");
  });

  it("uses default maxChars when not specified", () => {
    const shortContent = "x".repeat(100);
    const result = truncateForContext(shortContent);
    expect(result).toBe(shortContent);
  });

  it("handles very long content", () => {
    const content = "x".repeat(100000);
    const result = truncateForContext(content, { maxChars: 1000 });
    expect(result.length).toBeLessThan(2000);
    expect(result).toContain("truncated");
  });
});

// ============================================================================
// LLM_RETRY_CONFIG Tests
// ============================================================================

describe("LLM_RETRY_CONFIG", () => {
  it("has expected retry configuration", () => {
    expect(LLM_RETRY_CONFIG.maxRetries).toBe(3);
    expect(LLM_RETRY_CONFIG.baseDelayMs).toBe(1000);
    expect(LLM_RETRY_CONFIG.maxDelayMs).toBe(30000);
    // Total default raised to 120000 (#53) so a bumped per-op timeout isn't masked
    // by the total ceiling (must be >= maxRetries * perOp). Both are env-overridable
    // via CM_LLM_TOTAL_TIMEOUT_MS / CM_LLM_TIMEOUT_MS.
    expect(LLM_RETRY_CONFIG.totalTimeoutMs).toBe(120000);
    expect(LLM_RETRY_CONFIG.perOperationTimeoutMs).toBe(30000);
  });

  it("includes common retryable error codes", () => {
    expect(LLM_RETRY_CONFIG.retryableErrors).toContain("rate_limit_exceeded");
    expect(LLM_RETRY_CONFIG.retryableErrors).toContain("server_error");
    expect(LLM_RETRY_CONFIG.retryableErrors).toContain("timeout");
    expect(LLM_RETRY_CONFIG.retryableErrors).toContain("429");
    expect(LLM_RETRY_CONFIG.retryableErrors).toContain("500");
    expect(LLM_RETRY_CONFIG.retryableErrors).toContain("503");
  });
});

// ============================================================================
// llmWithRetry() Tests
// ============================================================================

describe("llmWithRetry", () => {
  let originalBaseDelay: number;

  beforeAll(() => {
    originalBaseDelay = LLM_RETRY_CONFIG.baseDelayMs;
    // Speed up tests by reducing delay
    LLM_RETRY_CONFIG.baseDelayMs = 10;
  });

  afterAll(() => {
    LLM_RETRY_CONFIG.baseDelayMs = originalBaseDelay;
  });

  it("returns result on first success", async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      return "success";
    };

    const result = await llmWithRetry(operation, "test-operation");
    expect(result).toBe("success");
    expect(callCount).toBe(1);
  });

  it("retries on retryable error and succeeds", async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      if (callCount < 2) {
        throw new Error("rate_limit_exceeded");
      }
      return "success after retry";
    };

    const result = await llmWithRetry(operation, "test-retry");
    expect(result).toBe("success after retry");
    expect(callCount).toBe(2);
  });

  it("throws immediately on non-retryable error", async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      throw new Error("invalid_api_key");
    };

    await expect(llmWithRetry(operation, "test-non-retryable")).rejects.toThrow("invalid_api_key");
    expect(callCount).toBe(1);
  });

  it("throws after max retries exhausted", async () => {
    let callCount = 0;
    const operation = async () => {
      callCount++;
      throw new Error("rate_limit_exceeded");
    };

    await expect(llmWithRetry(operation, "test-exhausted")).rejects.toThrow("rate_limit_exceeded");
    // Initial + 3 retries = 4 calls
    expect(callCount).toBe(4);
  });
});

// ============================================================================
// PROMPTS Tests
// ============================================================================

describe("PROMPTS", () => {
  it("has diary prompt template", () => {
    expect(PROMPTS.diary).toBeDefined();
    expect(PROMPTS.diary).toContain("{sessionPath}");
    expect(PROMPTS.diary).toContain("{agent}");
    expect(PROMPTS.diary).toContain("{content}");
  });

  it("has reflector prompt template", () => {
    expect(PROMPTS.reflector).toBeDefined();
    expect(PROMPTS.reflector).toContain("{existingBullets}");
    expect(PROMPTS.reflector).toContain("{diary}");
    expect(PROMPTS.reflector).toContain("{cassHistory}");
  });

  it("has validator prompt template", () => {
    expect(PROMPTS.validator).toBeDefined();
    expect(PROMPTS.validator).toContain("{proposedRule}");
    expect(PROMPTS.validator).toContain("{evidence}");
  });

  it("has context prompt template", () => {
    expect(PROMPTS.context).toBeDefined();
    expect(PROMPTS.context).toContain("{task}");
    expect(PROMPTS.context).toContain("{bullets}");
  });

  it("has audit prompt template", () => {
    expect(PROMPTS.audit).toBeDefined();
    expect(PROMPTS.audit).toContain("{sessionContent}");
    expect(PROMPTS.audit).toContain("{rulesToCheck}");
  });
});

// ============================================================================
// llmWithFallback() Tests
// ============================================================================

describe("llmWithFallback", () => {
  beforeEach(() => saveEnv());
  afterEach(() => restoreEnv());

  it("throws when no providers are available", async () => {
    clearAllApiKeys();
    const config = createTestConfig();
    const schema = z.object({ test: z.string() });

    await expect(llmWithFallback(schema, "test prompt", config)).rejects.toThrow(
      "No LLM providers available",
    );
  });

  it("includes setup instructions in no-provider error", async () => {
    clearAllApiKeys();
    const config = createTestConfig();
    const schema = z.object({ test: z.string() });

    await expect(llmWithFallback(schema, "test prompt", config)).rejects.toThrow(
      "OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, or OLLAMA_BASE_URL",
    );
  });
});

describe("runtime provider failover", () => {
  const schema = z.object({ value: z.string() }).strict();
  type RequestRecord = { url: string; headers: Headers; body: any; signal?: AbortSignal | null };

  beforeEach(() => {
    saveEnv();
    clearAllApiKeys();
    process.env.ANTHROPIC_API_KEY = "anthropic-fixture-credential";
    process.env.OPENAI_API_KEY = "openai-fixture-credential";
  });
  afterEach(() => restoreEnv());

  function unavailable() {
    return Response.json({ type: "error", error: { type: "overloaded_error", message: "Provider temporarily unavailable" } }, { status: 503 });
  }

  function openAIResponse(object: unknown) {
    return Response.json({
      id: "chatcmpl-fixture", object: "chat.completion", created: 1, model: "gpt-4o-mini",
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(object) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }

  async function withTransport(
    respond: (request: RequestRecord, calls: RequestRecord[]) => Response | Promise<Response>,
    run: (calls: RequestRecord[], home: string) => Promise<void>,
  ) {
    await withTempDir("llm-runtime-failover", async home => {
      const previousHome = process.env.CASS_MEMORY_HOME;
      const previousMode = process.env.CASS_MEMORY_LLM;
      const previousStubs = process.env.CM_REFLECTOR_STUBS;
      process.env.CASS_MEMORY_HOME = path.join(home, ".cass-memory");
      delete process.env.CASS_MEMORY_LLM;
      delete process.env.CM_REFLECTOR_STUBS;
      const calls: RequestRecord[] = [];
      const preconnect = globalThis.fetch.preconnect;
      const mockFetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = {
          url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
          signal: init?.signal,
        };
        calls.push(request);
        return respond(request, calls);
      }, { preconnect });
      const transport = spyOn(globalThis, "fetch").mockImplementation(mockFetch);
      try {
        await run(calls, home);
      } finally {
        transport.mockRestore();
        if (previousHome === undefined) delete process.env.CASS_MEMORY_HOME;
        else process.env.CASS_MEMORY_HOME = previousHome;
        if (previousMode === undefined) delete process.env.CASS_MEMORY_LLM;
        else process.env.CASS_MEMORY_LLM = previousMode;
        if (previousStubs === undefined) delete process.env.CM_REFLECTOR_STUBS;
        else process.env.CM_REFLECTOR_STUBS = previousStubs;
      }
    });
  }

  it("recovers generation through an alternate provider after a transient primary outage", async () => {
    await withTransport(request => request.url.startsWith("https://api.anthropic.com/")
      ? unavailable() : openAIResponse({ value: "alternate provider" }), async (calls, home) => {
      const config = createTestConfig({ provider: "anthropic", model: "selected-primary-model", apiKey: "primary-override-fixture" });
      expect(await generateObjectSafe(schema, "Extract a lesson", config, 1)).toEqual({ value: "alternate provider" });
      expect(calls).toHaveLength(2);
      expect(calls[0].body.model).toBe("selected-primary-model");
      expect(calls[0].headers.get("x-api-key")).toBe("primary-override-fixture");
      expect(calls[1].url).toBe("https://api.openai.com/v1/chat/completions");
      expect(calls[1].body.model).toBe("gpt-4o-mini");
      expect(calls[1].headers.get("authorization")).toBe("Bearer openai-fixture-credential");
      expect(config).toMatchObject({ provider: "anthropic", model: "selected-primary-model", apiKey: "primary-override-fixture" });
      const rows = (await fs.readFile(path.join(home, ".cass-memory", "cost", `monthly-${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8"))
        .trim().split("\n").map(line => JSON.parse(line));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: "openai", model: "gpt-4o-mini", tokensIn: 10, tokensOut: 5 });
      expect(rows[0].cost).toBeCloseTo(0.0000045, 10);
    });
  });

  it("keeps a configured private endpoint within its routing boundary", async () => {
    await withTransport(() => unavailable(), async calls => {
      const config = createTestConfig({ provider: "openai", model: "private-model", baseUrl: "https://private-provider.invalid/v1", apiKey: "private-fixture-credential" });
      await expect(llmWithFallback(schema, "Private lesson", config)).rejects.toThrow("Provider temporarily unavailable");
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("https://private-provider.invalid/v1/chat/completions");
      expect(calls[0].headers.get("authorization")).toBe("Bearer private-fixture-credential");
    });
  });

  it("does not treat an invalid structured response as a provider outage", async () => {
    await withTransport(() => openAIResponse({ value: 42 }), async calls => {
      const config = createTestConfig({ provider: "openai", model: "gpt-4o-mini" });
      await expect(llmWithFallback(schema, "Extract a lesson", config)).rejects.toThrow();
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    });
  });

  for (const entrypoint of ["generateObjectSafe", "llmWithFallback"] as const) {
    it(`${entrypoint} keeps an unavailable explicit CLI local despite cloud credentials`, async () => {
      await withTransport(() => openAIResponse({ value: "unexpected cloud request" }), async calls => {
        const config = createTestConfig({ provider: "cli", model: "default", cliCommand: "cass-nonexistent-explicit-cli" });
        expect(resolveEffectiveLLMConfig(config)).toBe(config);
        const result = entrypoint === "generateObjectSafe"
          ? generateObjectSafe(schema, "Private lesson", config, 1)
          : llmWithFallback(schema, "Private lesson", config);
        await expect(result).rejects.toThrow("No CLI");
        expect(calls).toHaveLength(0);
      });
    });

    it(`${entrypoint} keeps an explicit Ollama outage on its local endpoint`, async () => {
      await withTransport(() => unavailable(), async calls => {
        const config = createTestConfig({ provider: "ollama", model: "local-only-model", ollamaBaseUrl: "http://127.0.0.1:11434" });
        const result = entrypoint === "generateObjectSafe"
          ? generateObjectSafe(schema, "Private lesson", config, 1)
          : llmWithFallback(schema, "Private lesson", config);
        await expect(result).rejects.toThrow();
        expect(calls).toHaveLength(1);
        expect(new URL(calls[0].url).origin).toBe("http://127.0.0.1:11434");
      });
    });
  }

  it("preserves a private endpoint when its selected credentials are missing", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await withTransport(() => openAIResponse({ value: "unexpected cloud request" }), async calls => {
      const config = createTestConfig({ provider: "anthropic", baseUrl: "https://private-provider.invalid/v1" });
      expect(resolveEffectiveLLMConfig(config)).toBe(config);
      await expect(generateObjectSafe(schema, "Private lesson", config, 1)).rejects.toThrow("ANTHROPIC_API_KEY");
      expect(calls).toHaveLength(0);
    });
  });

  it("uses the alternate key when the primary override is blank", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await withTransport(() => openAIResponse({ value: "alternate" }), async calls => {
      const config = createTestConfig({ provider: "anthropic", apiKey: "   " });
      expect(await generateObjectSafe(schema, "Lesson", config, 1)).toEqual({ value: "alternate" });
      expect(calls).toHaveLength(1);
      expect(calls[0].headers.get("authorization")).toBe("Bearer openai-fixture-credential");
    });
  });

  for (const entrypoint of ["generateObjectSafe", "llmWithFallback"] as const) {
    for (const apiKey of ["   ", "  primary-override-fixture  "]) {
      it(`${entrypoint} normalizes primary credentials for ${apiKey.trim() ? "padded" : "blank"} overrides`, async () => {
        await withTransport(() => openAIResponse({ value: "primary" }), async calls => {
          const config = createTestConfig({ provider: "openai", model: "gpt-4o-mini", apiKey });
          const result = entrypoint === "generateObjectSafe"
            ? await generateObjectSafe(schema, "Lesson", config, 1)
            : await llmWithFallback(schema, "Lesson", config);
          expect(result).toEqual({ value: "primary" });
          expect(calls).toHaveLength(1);
          expect(calls[0].headers.get("authorization"))
            .toBe(`Bearer ${apiKey.trim() || "openai-fixture-credential"}`);
        });
      });
    }
  }

  it("treats whitespace-only primary environment credentials as unavailable", async () => {
    process.env.ANTHROPIC_API_KEY = "  \t ";
    await withTransport(() => openAIResponse({ value: "alternate" }), async calls => {
      expect(await generateObjectSafe(schema, "Lesson", createTestConfig({ provider: "anthropic" }), 1))
        .toEqual({ value: "alternate" });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    });
  });

  for (const status of [401, 413, 422]) {
    it(`does not retry or switch providers for HTTP${status} mentioning timeout503`, async () => {
      await withTransport(() => Response.json({
        type: "error", error: { type: "invalid_request_error", message: "Invalid input containing timeout503" },
      }, { status }), async calls => {
        const config = createTestConfig({ provider: "anthropic" });
        await expect(llmWithRetry(() => generateObjectSafe(schema, "Lesson", config, 3), "hard-input-error"))
          .rejects.toThrow("Invalid input containing timeout503");
        expect(calls).toHaveLength(1);
      });
    });
  }

  it("recovers from a network error nested in the fetch failure", async () => {
    await withTransport(request => {
      if (request.url.startsWith("https://api.anthropic.com/")) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("Connection reset"), { code: "ECONNRESET" }) });
      }
      return openAIResponse({ value: "alternate" });
    }, async calls => {
      expect(await generateObjectSafe(schema, "Lesson", createTestConfig({ provider: "anthropic" }), 1))
        .toEqual({ value: "alternate" });
      expect(calls).toHaveLength(2);
    });
  });

  it("repairs the alternate provider's output without returning to the failed primary", async () => {
    await withTransport((request, calls) => request.url.startsWith("https://api.anthropic.com/")
      ? unavailable() : openAIResponse({ value: calls.length === 2 ? 42 : "repaired" }), async calls => {
      expect(await generateObjectSafe(schema, "Lesson", createTestConfig({ provider: "anthropic" }), 3))
        .toEqual({ value: "repaired" });
      expect(calls.map(call => new URL(call.url).hostname)).toEqual(["api.anthropic.com", "api.openai.com", "api.openai.com"]);
      expect(JSON.stringify(calls[2].body.messages)).toContain("PREVIOUS ATTEMPT FAILED");
    });
  });

  it("does not restart the provider chain when schema diagnostics mention timeout503", async () => {
    const invalidSchema = z.object({ value: z.string().refine(() => false, "Invalid field timeout503") });
    await withTransport(() => openAIResponse({ value: "invalid" }), async calls => {
      const config = createTestConfig({ provider: "openai", model: "gpt-4o-mini", disableStructuredOutputs: true });
      await expect(llmWithRetry(() => generateObjectSafe(invalidSchema, "Lesson", config, 2), "invalid-output"))
        .rejects.toThrow("Invalid field timeout503");
      expect(calls).toHaveLength(2);
      expect(calls.every(call => new URL(call.url).hostname === "api.openai.com")).toBe(true);
    });
  });

  it("keeps the original total deadline while the alternate provider is pending", async () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "google-fixture-credential";
    await withTransport(async request => {
      if (request.url.startsWith("https://api.anthropic.com/")) return unavailable();
      return new Promise<Response>((_resolve, reject) => {
        const signal = request.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }, async calls => {
      const config = createTestConfig({ provider: "anthropic" });
      await expect(llmWithRetry(() => generateObjectSafe(schema, "Lesson", config, 3), "failover-deadline", {
        perOperationTimeoutMs: 2_000, totalTimeoutMs: 250,
      })).rejects.toThrow("failover-deadline total deadline timed out after 250ms");
      expect(calls).toHaveLength(2);
      expect(calls[0].signal).toBe(calls[1].signal);
      expect(calls[1].signal?.aborted).toBe(true);
      expect(calls.some(call => call.url.includes("googleapis.com"))).toBe(false);
    });
  });

  it("stops failover after usage persistence fails on the successful alternate", async () => {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "google-fixture-credential";
    let monthlyLog = "";
    await withTransport(async request => {
      if (request.url.startsWith("https://api.anthropic.com/")) return unavailable();
      await fs.mkdir(monthlyLog, { recursive: true });
      return openAIResponse({ value: "paid result" });
    }, async (calls, home) => {
      monthlyLog = path.join(home, ".cass-memory", "cost", `monthly-${new Date().toISOString().slice(0, 7)}.jsonl`);
      await expect(generateObjectSafe(schema, "Lesson", createTestConfig({ provider: "anthropic" }), 3))
        .rejects.toThrow("Failed to record LLM usage");
      expect(calls).toHaveLength(2);
      expect(calls.some(call => call.url.includes("googleapis.com"))).toBe(false);
    });
  });

  it("selects the strict diary schema for the provider that actually recovers the request", async () => {
    const { generateDiaryFromContent } = await import("../src/diary.js");
    const extraction = {
      status: "success", accomplishments: ["Added a regression"], decisions: [], challenges: [],
      preferences: [], keyLearnings: ["Validate the request schema"], tags: [],
    };
    await withTransport(request => request.url.startsWith("https://api.anthropic.com/")
      ? unavailable() : openAIResponse(extraction), async calls => {
      const config = createTestConfig({ provider: "anthropic", cassPath: "cass-runtime-test-unavailable", maxRelatedSessions: 0 });
      const diary = await generateDiaryFromContent("/sessions/lesson.jsonl", "The regression passed after correcting the request schema.", config, { persist: false });
      expect(diary.keyLearnings).toEqual(extraction.keyLearnings);
      expect(diary.sessionPath).toBe("/sessions/lesson.jsonl");
      expect(calls).toHaveLength(2);
      const nativeSchema = calls[1].body.response_format.json_schema.schema;
      expect(nativeSchema.required.toSorted()).toEqual(Object.keys(nativeSchema.properties).sort());
      expect(nativeSchema.additionalProperties).toBe(false);
    });
  });

  it("switches reflection to prompt-only schema while retaining authoritative provenance", async () => {
    const source = "Following b-helpful, the migration check caught a defect before deployment.";
    const output = { deltas: [{ type: "helpful", bulletId: "b-helpful", context: null,
      evidence: [source], sourceSession: "/forged.jsonl" }] };
    await withTransport(request => request.url.startsWith("https://api.anthropic.com/")
      ? unavailable() : openAIResponse(output), async calls => {
      const config = createTestConfig({ provider: "anthropic", disableStructuredOutputs: true, maxReflectorIterations: 1, cassPath: "cass-runtime-test-unavailable" });
      const diary = createTestDiary({ sessionPath: "/sessions/authoritative.jsonl" });
      const result = await reflectOnSession(diary, createTestPlaybook(), config, undefined, source);
      expect(result.failure).toBeUndefined();
      expect(result.deltas).toEqual([{ type: "helpful", bulletId: "b-helpful", sourceSession: diary.sessionPath }]);
      expect(calls).toHaveLength(2);
      const primarySchema = calls[0].body.output_config?.format?.schema ?? calls[0].body.tools?.[0]?.input_schema;
      expect(primarySchema).toBeDefined();
      expect(JSON.stringify(primarySchema)).not.toContain("sourceSession");
      expect(calls[1].body.response_format).toEqual({ type: "json_object" });
      expect(JSON.stringify(calls[1].body.messages)).toContain("sourceSession");
    });
  });

  it("uses a current Google fallback with its own key, schema, and cost estimate", async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "google-fixture-credential";
    await withTransport(request => request.url.startsWith("https://api.anthropic.com/")
      ? unavailable() : Response.json({
        candidates: [{ content: { role: "model", parts: [{ text: '{"value":"google alternate"}' }] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        modelVersion: "gemini-3.5-flash-lite", responseId: "google-fixture",
      }), async calls => {
      const config = createTestConfig({ provider: "anthropic", apiKey: "primary-override-fixture" });
      expect(await generateObjectSafe(schema, "Lesson", config, 1)).toEqual({ value: "google alternate" });
      expect(calls).toHaveLength(2);
      expect(calls[1].url).toContain("generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
      expect(calls[1].headers.get("x-goog-api-key")).toBe("google-fixture-credential");
      expect(calls[1].body.generationConfig.temperature).toBeUndefined();
      expect(calls[1].body.generationConfig.responseJsonSchema.properties.value).toMatchObject({ type: "string" });
      expect((await getUsageStats(config)).total).toBeCloseTo(0.0000155, 10);
    });
  });
});

// ============================================================================
// Integration Tests (require API keys - skipped if unavailable)
// ============================================================================

describe("LLM integration (skipped if no API keys)", () => {
  // Only API-key providers that getModel() can build via the AI SDK — the
  // "cli" provider is auto-detected from binaries on PATH and getModel()
  // intentionally throws for it (use cliGenerateObject() instead).
  const sdkProviders = () =>
    getAvailableProviders().filter(
      (p): p is "openai" | "anthropic" | "google" =>
        p === "openai" || p === "anthropic" || p === "google",
    );

  it.skipIf(sdkProviders().length === 0)("can create model for available provider", () => {
    const provider = sdkProviders()[0];
    const model = getModel({
      provider,
      model:
        provider === "openai"
          ? "gpt-4o-mini"
          : provider === "anthropic"
            ? "claude-3-5-sonnet-20241022"
            : "gemini-1.5-flash",
    });
    expect(model).toBeDefined();
  });
});

describe("CLI model selection (#102)", () => {
  const schema = z.object({ value: z.string() });

  beforeEach(() => {
    saveEnv();
    clearAllApiKeys();
  });
  afterEach(() => restoreEnv());

  async function makeCli(dir: string, name = "claude", failFirst = false) {
    const tool = path.join(dir, name);
    const logPath = path.join(dir, "calls.jsonl");
    await fs.writeFile(tool, `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
const first = !existsSync(${JSON.stringify(logPath)});
const prompt = await Bun.stdin.text();
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), prompt }) + "\\n");
console.log(${failFirst} && first ? "invalid JSON" : '{"value":"ok"}');
`, { mode: 0o755 });
    return {
      tool,
      calls: async () => (await fs.readFile(logPath, "utf8")).trim().split("\n")
        .map(line => JSON.parse(line) as { argv: string[]; prompt: string }),
    };
  }

  for (const name of ["claude", "claude.exe", "codex", "gemini", "custom-cm"]) {
    it(`passes the selected model to ${name} as a separate argument`, async () => {
      await withTempDir("cli-model-argv", async dir => {
        const cli = await makeCli(dir, name);
        const model = "reflection-model";
        const result = await cliGenerateObject(schema, "reflection prompt", cli.tool, 10_000, "", model);
        expect(result.object).toEqual({ value: "ok" });
        const calls = await cli.calls();
        const expectedFlags = name.startsWith("claude") ? ["-p", "--strict-mcp-config"] : [];
        expect(calls).toHaveLength(1);
        expect(calls[0].argv).toEqual([...expectedFlags, "--model", model]);
        expect(calls[0].prompt).toContain("reflection prompt");
      });
    });
  }

  for (const model of [undefined, "", "default"]) {
    it(`preserves the CLI default when model is ${JSON.stringify(model)}`, async () => {
      await withTempDir("cli-model-default", async dir => {
        const cli = await makeCli(dir);
        await cliGenerateObject(schema, "prompt", cli.tool, 10_000, "", model);
        expect((await cli.calls())[0].argv).toEqual(["-p", "--strict-mcp-config"]);
      });
    });
  }

  it("does not interpret shell syntax in the model argument", async () => {
    await withTempDir("cli-model-literal", async dir => {
      const cli = await makeCli(dir);
      const marker = path.join(dir, "model-was-executed");
      const model = `sonnet $(touch ${marker})`;
      await cliGenerateObject(schema, "prompt", cli.tool, 10_000, "", model);
      expect((await cli.calls())[0].argv).toEqual(["-p", "--strict-mcp-config", "--model", model]);
      expect(await Bun.file(marker).exists()).toBe(false);
    });
  });

  for (const entrypoint of ["generateObjectSafe", "llmWithFallback"] as const) {
    it(`${entrypoint} forwards the configured reflection model`, async () => {
      await withTempDir("cli-model-primary", async dir => {
        const cli = await makeCli(dir);
        process.env.CASS_CLI_COMMAND = cli.tool;
        const config = createTestConfig({
          provider: "cli", model: "haiku", cliCommand: cli.tool, cliSubprocessCwd: "",
        });
        const result = entrypoint === "generateObjectSafe"
          ? await generateObjectSafe(schema, "prompt", config, 1)
          : await llmWithFallback(schema, "prompt", config);
        expect(result).toEqual({ value: "ok" });
        expect((await cli.calls())[0].argv).toEqual(["-p", "--strict-mcp-config", "--model", "haiku"]);
      });
    });

    it(`${entrypoint} uses the CLI default on an automatic API-provider fallback`, async () => {
      await withTempDir("cli-model-fallback", async dir => {
        const cli = await makeCli(dir);
        process.env.CASS_CLI_COMMAND = cli.tool;
        const config = createTestConfig({ provider: "openai", model: "gpt-api-only", cliSubprocessCwd: "" });
        const result = entrypoint === "generateObjectSafe"
          ? await generateObjectSafe(schema, "prompt", config, 1)
          : await llmWithFallback(schema, "prompt", config);
        expect(result).toEqual({ value: "ok" });
        expect((await cli.calls())[0].argv).toEqual(["-p", "--strict-mcp-config"]);
      });
    });
  }

  it("retains the selected model when retrying invalid CLI output", async () => {
    await withTempDir("cli-model-retry", async dir => {
      const cli = await makeCli(dir, "claude", true);
      process.env.CASS_CLI_COMMAND = cli.tool;
      const config = createTestConfig({ provider: "cli", model: "sonnet", cliCommand: cli.tool, cliSubprocessCwd: "" });
      expect(await generateObjectSafe(schema, "prompt", config, 2)).toEqual({ value: "ok" });
      const calls = await cli.calls();
      expect(calls).toHaveLength(2);
      for (const call of calls) expect(call.argv).toEqual(["-p", "--strict-mcp-config", "--model", "sonnet"]);
      expect(calls[1].prompt).toContain("PREVIOUS ATTEMPT FAILED");
    });
  });

  it("keeps an explicit CLI command and model despite another available API provider", async () => {
    await withTempDir("cli-model-availability", async dir => {
      const cli = await makeCli(dir);
      process.env.OPENAI_API_KEY = "sk-test-unrelated-provider";
      const config = createTestConfig({ provider: "cli", model: "haiku", cliCommand: cli.tool });
      expect(resolveEffectiveLLMConfig(config)).toBe(config);
    });
  });
});

describe("CLI subprocess lifecycle", () => {
  const schema = z.object({ value: z.string() });

  beforeEach(() => {
    saveEnv();
    clearAllApiKeys();
  });
  afterEach(() => restoreEnv());

  async function makeCli(dir: string, body: string) {
    const tool = path.join(dir, "lifecycle-cli");
    const pidsFile = path.join(dir, "pids.txt");
    await fs.writeFile(tool, `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(pidsFile)}, process.pid + "\\n");
await Bun.stdin.text();
${body}
`, { mode: 0o755 });
    return {
      tool,
      pidsFile,
      pids: async () => (await fs.readFile(pidsFile, "utf8")).trim().split("\n").map(Number),
      cleanup: async () => {
        // Only these fixture processes are eligible for cleanup when a
        // regression leaves them alive; never target the test runner's group.
        const pids = await fs.readFile(pidsFile, "utf8").catch(() => "");
        for (const value of pids.trim().split("\n")) {
          const pid = Number(value);
          if (Number.isInteger(pid) && pid > 0) {
            try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
          }
        }
        await Bun.sleep(10);
      },
    };
  }

  async function isRunning(pid: number): Promise<boolean> {
    try {
      process.kill(pid, 0);
      // A wrapper's orphaned child may remain a zombie until the host's init
      // reaps it; it is no longer executing or consuming provider resources.
      if (process.platform === "linux") {
        const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
      }
      return true;
    } catch {
      return false;
    }
  }

  it("kills and reaps the owned CLI before an operation timeout returns", async () => {
    await withTempDir("cli-operation-abort", async dir => {
      const cli = await makeCli(dir, `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);`);
      const exitListeners = process.listenerCount("exit");
      try {
        await expect(llmWithRetry(
          () => cliGenerateObject(schema, "prompt", cli.tool, 5000, ""),
          "cli-operation-abort",
          { perOperationTimeoutMs: 500 },
        )).rejects.toThrow("cli-operation-abort timed out after 500ms");
        const pids = await cli.pids();
        expect(pids).toHaveLength(1);
        expect(await isRunning(pids[0])).toBe(false);
        expect(process.listenerCount("exit")).toBe(exitListeners);
      } finally {
        await cli.cleanup();
      }
    });
  });

  it("does not start another schema attempt after a CLI timeout", async () => {
    await withTempDir("cli-no-timeout-retry", async dir => {
      const cli = await makeCli(dir, "setInterval(() => {}, 1000);");
      try {
        await expect(generateObjectSafe(schema, "prompt", createTestConfig({
          provider: "cli", model: "default", cliCommand: cli.tool,
          cliSubprocessCwd: "", llmTimeoutMs: 500,
        }), 3)).rejects.toThrow("timed out");
        const pids = await cli.pids();
        expect(pids).toHaveLength(1);
        expect(await isRunning(pids[0])).toBe(false);
      } finally {
        await cli.cleanup();
      }
    });
  });

  if (process.platform !== "win32") {
    it("terminates a SIGTERM-ignoring child holding pipes after its wrapper exits", async () => {
      await withTempDir("cli-wrapper-descendant", async dir => {
        const pidsFile = path.join(dir, "pids.txt");
        const worker = `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(pidsFile)}, process.pid + "\\n");
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`;
        const cli = await makeCli(dir, `
Bun.spawn([process.execPath, "-e", ${JSON.stringify(worker)}], {
  stdin: "ignore", stdout: "inherit", stderr: "inherit",
});
process.exit(0);
`);
        try {
          await expect(cliGenerateObject(schema, "prompt", cli.tool, 500, "")).rejects.toThrow("timed out");
          const pids = await cli.pids();
          expect(pids).toHaveLength(2);
          for (const pid of pids) expect(await isRunning(pid)).toBe(false);
        } finally {
          await cli.cleanup();
        }
      });
    });

    it("stops the detached CLI group when its parent exits during generation", async () => {
      await withTempDir("cli-parent-exit", async dir => {
        const cli = await makeCli(dir, `process.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);`);
        const supervisor = path.join(dir, "supervisor.ts");
        await fs.writeFile(supervisor, `
import { cliGenerateObject } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "llm.ts"))};
import { z } from ${JSON.stringify(path.join(import.meta.dir, "..", "node_modules", "zod", "index.js"))};
process.on("SIGTERM", () => process.exit(143));
await cliGenerateObject(z.object({ value: z.string() }), "prompt", ${JSON.stringify(cli.tool)}, 10000, "");
`);
        const parent = Bun.spawn([process.execPath, supervisor], {
          stdin: "ignore", stdout: "ignore", stderr: "ignore",
        });
        try {
          const readyDeadline = Date.now() + 3000;
          while (!await Bun.file(cli.pidsFile).exists() && Date.now() < readyDeadline) await Bun.sleep(10);
          const pids = await cli.pids();
          expect(pids).toHaveLength(1);
          parent.kill("SIGTERM");
          await parent.exited;
          const exitDeadline = Date.now() + 1000;
          while (await isRunning(pids[0]) && Date.now() < exitDeadline) await Bun.sleep(10);
          expect(await isRunning(pids[0])).toBe(false);
        } finally {
          if (parent.exitCode === null) parent.kill("SIGKILL");
          await parent.exited;
          await cli.cleanup();
        }
      });
    });
  }

  for (const stream of ["stdout", "stderr"] as const) {
    it(`bounds ${stream} bytes while a CLI is still running and does not retry`, async () => {
      await withTempDir(`cli-bounded-${stream}`, async dir => {
        const cli = await makeCli(dir, `
import { writeSync } from "node:fs";
const bytes = Buffer.from("é".repeat(6 * 1024 * 1024));
let offset = 0;
while (offset < bytes.length) offset += writeSync(${stream === "stdout" ? 1 : 2}, bytes, offset);
setInterval(() => {}, 1000);
`);
        try {
          await expect(generateObjectSafe(schema, "prompt", createTestConfig({
            provider: "cli", model: "default", cliCommand: cli.tool,
            cliSubprocessCwd: "", llmTimeoutMs: 3000,
          }), 3)).rejects.toThrow(`${stream} exceeded the 10MiB output limit`);
          const pids = await cli.pids();
          expect(pids).toHaveLength(1);
          expect(await isRunning(pids[0])).toBe(false);
        } finally {
          await cli.cleanup();
        }
      });
    });
  }

  it("preserves UTF-8 split across reads and removes the parent exit guard after success", async () => {
    await withTempDir("cli-stream-utf8", async dir => {
      const cli = await makeCli(dir, `
import { writeSync } from "node:fs";
const bytes = Buffer.from(JSON.stringify({ value: "é 🦊" }));
for (let index = 0; index < bytes.length; index++) {
  writeSync(1, bytes, index, 1);
  await Bun.sleep(1);
}
writeSync(2, "Ordinary diagnostic output");
`);
      const exitListeners = process.listenerCount("exit");
      try {
        expect((await cliGenerateObject(schema, "prompt", cli.tool, 3000, "")).object).toEqual({ value: "é 🦊" });
        expect(process.listenerCount("exit")).toBe(exitListeners);
        for (const pid of await cli.pids()) expect(await isRunning(pid)).toBe(false);
      } finally {
        await cli.cleanup();
      }
    });
  });
});

describe("CLI JSON response framing", () => {
  const schema = z.object({
    deltas: z.array(z.object({
      type: z.literal("helpful"),
      bulletId: z.string(),
      context: z.string().nullable(),
    }).strict()),
  }).strict();
  const reply = {
    deltas: [{ type: "helpful" as const, bulletId: "b-framing", context: null }],
  };

  async function parseOutput<T>(output: string, outputSchema: z.ZodSchema<T>) {
    return withTempDir("cli-json-framing", async dir => {
      const tool = path.join(dir, "framing-cli");
      await fs.writeFile(tool, `#!${process.execPath}
await Bun.stdin.text();
process.stdout.write(${JSON.stringify(output)});
`, { mode: 0o755 });
      return (await cliGenerateObject(outputSchema, "Return the requested JSON", tool, 5000, "")).object;
    });
  }

  it("preserves a reflection reply followed by prose containing closing braces", async () => {
    const output = `Result:\n${JSON.stringify(reply)}\nFinished. The example ends with }.`;
    expect(await parseOutput(output, schema)).toEqual(reply);
  });

  it("ignores unrelated top-level JSON log records before the matching response", async () => {
    const output = '["wrapper ready"]\n{"value":"answer"}\nCompleted.';
    expect(await parseOutput(output, z.object({ value: z.string() }).strict())).toEqual({ value: "answer" });
  });

  it("preserves quoted braces, brackets, escaped quotes, backslashes, and backticks in fenced JSON", async () => {
    const response = {
      deltas: [{
        type: "helpful" as const,
        bulletId: "b-quoted",
        context: 'Keep { and [ inside "quoted \\ text"; code fences ```json and ``` are content.',
      }],
    };
    const output = `[ready]\n\`\`\`json\n${JSON.stringify(response, null, 2)}\n\`\`\`\nDone } ]`;
    expect(await parseOutput(output, schema)).toEqual(response);
  });

  it("keeps whole-output JSON authoritative even when its nested value matches the schema", async () => {
    await expect(parseOutput(JSON.stringify({ wrapper: reply }), schema))
      .rejects.toThrow("CLI output failed schema validation");
  });

  it("does not salvage a nested reply from a schema-invalid prose-wrapped object", async () => {
    await expect(parseOutput(`Result:\n${JSON.stringify({ wrapper: reply })}\nDone }`, schema))
      .rejects.toThrow("CLI output failed schema validation");
  });

  it("does not salvage a nested reply from a malformed outer JSON object", async () => {
    await expect(parseOutput(`Result:\n{"wrapper":${JSON.stringify(reply)},}`, schema))
      .rejects.toThrow("Failed to parse JSON");
  });

  it("does not salvage a nested reply from a truncated outer JSON object", async () => {
    await expect(parseOutput(`Result:\n{"wrapper":${JSON.stringify(reply)}`, schema))
      .rejects.toThrow("Failed to parse JSON");
  });

  it("rejects a truncated fenced response even after an earlier matching JSON record", async () => {
    const output = 'Result:\n{"deltas":[]}\n```json\n{"deltas":[';
    await expect(parseOutput(output, schema)).rejects.toThrow("Failed to parse JSON");
  });

  it("accepts complete JSON in a fence whose closing markdown marker was omitted", async () => {
    expect(await parseOutput(`\`\`\`json\n${JSON.stringify(reply)}`, schema)).toEqual(reply);
  });

  it("rejects a malformed enclosing array rather than extracting the object inside it", async () => {
    await expect(parseOutput(`Result:\n[${JSON.stringify(reply)}}`, schema))
      .rejects.toThrow("Failed to parse JSON");
  });

  it("rejects multiple schema-valid top-level replies instead of selecting one and losing rules", async () => {
    const output = `Result:\n{"deltas":[]}\n${JSON.stringify(reply)}`;
    await expect(parseOutput(output, schema)).rejects.toThrow("multiple JSON responses match the schema");
  });

  it("rejects ambiguous replies across separate markdown fences", async () => {
    const output = `\`\`\`json\n{"deltas":[]}\n\`\`\`\n\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``;
    await expect(parseOutput(output, schema)).rejects.toThrow("multiple JSON responses match the schema");
  });

  it.each(["before", "after"] as const)("rejects invalid deltas %s a schema-valid empty reply", async position => {
    const invalid = JSON.stringify({ deltas: [{ type: "helpful", context: null }] });
    const responses = position === "before" ? [invalid, '{"deltas":[]}'] : ['{"deltas":[]}', invalid];
    await expect(parseOutput(`Result:\n${responses.join("\n")}`, schema))
      .rejects.toThrow("deltas[0].bulletId:");
  });

  it("does not discard a response rejected only for an unknown root key", async () => {
    const invalid = { ...reply, unexpectedMetadata: "must not be treated as a log record" };
    await expect(parseOutput(`Result:\n{"deltas":[]}\n${JSON.stringify(invalid)}`, schema))
      .rejects.toThrow("unexpectedMetadata");
  });

  it.each(["plain", "json fence", "untagged fence"] as const)("rejects a malformed %s reply after an empty response", async framing => {
    const malformed = `${JSON.stringify(reply).slice(0, -1)},}`;
    const response = framing === "plain" ? malformed :
      `\`\`\`${framing === "json fence" ? "json" : ""}\n${malformed}\n\`\`\``;
    await expect(parseOutput(`Result:\n{"deltas":[]}\n${response}`, schema))
      .rejects.toThrow("Failed to parse JSON");
  });

  it("rejects a balanced malformed JSON array containing rules instead of selecting an earlier empty response", async () => {
    const malformed = `[${JSON.stringify(reply)},]`;
    await expect(parseOutput(`Result:\n{"deltas":[]}\n${malformed}`, schema))
      .rejects.toThrow("Failed to parse JSON");
  });

  it("keeps the invalid delta field in diagnostics when unrelated JSON logs surround it", async () => {
    const invalid = { deltas: [{ type: "helpful", context: null }] };
    const output = `{"event":"start"}\n${JSON.stringify(invalid)}\n{"event":"done"}`;
    await expect(parseOutput(output, schema)).rejects.toThrow("deltas[0].bulletId:");
  });

  it("retains fenced JSON scalar support without searching inside JSON strings", async () => {
    expect(await parseOutput('```json\n"literal { braces } and ```"\n```', z.string()))
      .toBe("literal { braces } and ```");
    expect(await parseOutput("```json\n42\n```", z.number())).toBe(42);
  });

  it("bounds candidate work even when the output contains many malformed log-like containers", async () => {
    const output = `${"[wrapper ready]\n".repeat(256)}${JSON.stringify(reply)}`;
    await expect(parseOutput(output, schema)).rejects.toThrow("128 JSON candidate limit");
  });
});

describe("cliGenerateObject schema hint", () => {
  it("gives the CLI tool the full nested JSON Schema, not just top-level names", async () => {
    const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { cliGenerateObject } = await import("../src/llm.js");
    const dir = mkdtempSync(path.join(os.tmpdir(), "cm-cli-"));
    const promptFile = path.join(dir, "prompt.txt");
    const tool = path.join(dir, "fake-llm");
    writeFileSync(
      tool,
      `#!/bin/sh\ncat > "${promptFile}"\necho '{"deltas":[{"kind":"add","rule":"r"}]}'\n`,
    );
    chmodSync(tool, 0o755);

    const schema = z.object({
      deltas: z.array(z.object({ kind: z.enum(["add", "drop"]), rule: z.string() })),
    });
    const result = await cliGenerateObject(schema, "extract rules", tool, 10_000, "");
    expect(result.object.deltas[0].kind).toBe("add");

    const prompt = readFileSync(promptFile, "utf-8");
    expect(prompt).toContain("JSON Schema");
    expect(prompt).toContain('"enum":["add","drop"]');
    expect(prompt).toContain('"rule"');
  });
});

describe("CLI reflection provenance (#104)", () => {
  let previousLlmMode: string | undefined;
  let previousReflectorStubs: string | undefined;

  beforeEach(() => {
    saveEnv();
    clearAllApiKeys();
    previousLlmMode = process.env.CASS_MEMORY_LLM;
    previousReflectorStubs = process.env.CM_REFLECTOR_STUBS;
    delete process.env.CASS_MEMORY_LLM;
    delete process.env.CM_REFLECTOR_STUBS;
  });
  afterEach(() => {
    restoreEnv();
    if (previousLlmMode === undefined) delete process.env.CASS_MEMORY_LLM;
    else process.env.CASS_MEMORY_LLM = previousLlmMode;
    if (previousReflectorStubs === undefined) delete process.env.CM_REFLECTOR_STUBS;
    else process.env.CM_REFLECTOR_STUBS = previousReflectorStubs;
  });

  const sourceQuotes = {
    add: "We validated database migrations against a copy before applying them.",
    helpful: "Following b-helpful, the migration check caught a defect before deployment.",
    harmful: "Following b-harmful in this project bypassed validation and caused the migration to fail.",
  };
  const sessionSource = Object.values(sourceQuotes).join("\n");

  function responseDeltas(sourceSession?: string | null) {
    const provenance = sourceSession === undefined ? {} : { sourceSession };
    return [
      {
        type: "add", reason: "Observed in the session", evidence: [sourceQuotes.add], ...provenance,
        bullet: {
          content: "Validate database migrations against a copy before applying them",
          category: "database", kind: null, type: null, isNegative: null,
          scope: null, scopeKey: null, workspace: null, searchPointer: null, tags: null,
        },
      },
      { type: "helpful", bulletId: "b-helpful", context: "The check caught a defect", evidence: [sourceQuotes.helpful], ...provenance },
      { type: "harmful", bulletId: "b-harmful", reason: "wrong_context", context: null, evidence: [sourceQuotes.harmful], ...provenance },
    ];
  }

  async function makeReflectorCli(dir: string, replies: unknown[]) {
    const tool = path.join(dir, "reflector-cli");
    const callsFile = path.join(dir, "calls.jsonl");
    await fs.writeFile(tool, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const callsFile = ${JSON.stringify(callsFile)};
const call = existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\\n").length : 0;
const prompt = await Bun.stdin.text();
appendFileSync(callsFile, JSON.stringify({ prompt }) + "\\n");
const replies = ${JSON.stringify(replies)};
console.log(JSON.stringify(replies[Math.min(call, replies.length - 1)]));
`, { mode: 0o755 });
    return {
      config: createTestConfig({
        provider: "cli", model: "default", cliCommand: tool, cliSubprocessCwd: "",
        maxReflectorIterations: 1,
      }),
      calls: async () => (await fs.readFile(callsFile, "utf8")).trim().split("\n")
        .map(line => JSON.parse(line) as { prompt: string }),
    };
  }

  for (const sourceSession of [undefined, null, "/sessions/forged.jsonl"]) {
    it(`accepts ${sourceSession === undefined ? "omitted" : JSON.stringify(sourceSession)} sourceSession without retries and assigns trusted provenance`, async () => {
      await withTempDir("cli-reflect-provenance", async dir => {
        const cli = await makeReflectorCli(dir, [{ deltas: responseDeltas(sourceSession) }]);
        const diary = createTestDiary({ sessionPath: "/sessions/actual.jsonl" });
        const result = await reflectOnSession(diary, createTestPlaybook(), cli.config, undefined, sessionSource);

        expect(result.failure).toBeUndefined();
        expect(result.deltas.map(delta => delta.type)).toEqual(["add", "helpful", "harmful"]);
        for (const delta of result.deltas) {
          expect("sourceSession" in delta && delta.sourceSession).toBe(diary.sessionPath);
        }
        expect(await cli.calls()).toHaveLength(1);
      });
    });
  }

  it("keeps earlier proposals when a later pass omits system-owned provenance", async () => {
    await withTempDir("cli-reflect-later-pass", async dir => {
      const deltas = responseDeltas();
      const cli = await makeReflectorCli(dir, [
        { deltas: [deltas[0]] },
        { deltas: deltas.slice(1) },
        { deltas: [] },
      ]);
      const diary = createTestDiary();
      const result = await reflectOnSession(diary, createTestPlaybook(), {
        ...cli.config, maxReflectorIterations: 3,
      }, undefined, sessionSource);

      expect(result.failure).toBeUndefined();
      expect(result.deltas.map(delta => delta.type)).toEqual(["add", "helpful", "harmful"]);
      expect(await cli.calls()).toHaveLength(3);
      expect(result.decisionLog.some(entry => entry.action === "rejected")).toBe(false);
    });
  });

  it("uses the CLI schema after an automatic provider fallback", async () => {
    await withTempDir("cli-reflect-provider-fallback", async dir => {
      const cli = await makeReflectorCli(dir, [{ deltas: responseDeltas("/sessions/forged.jsonl") }]);
      process.env.CASS_CLI_COMMAND = cli.config.cliCommand;
      const diary = createTestDiary();
      const result = await reflectOnSession(diary, createTestPlaybook(), {
        ...cli.config, provider: "anthropic", model: "api-only-model",
      }, undefined, sessionSource);

      expect(result.failure).toBeUndefined();
      expect(result.deltas).toHaveLength(3);
      for (const delta of result.deltas) {
        expect("sourceSession" in delta && delta.sourceSession).toBe(diary.sessionPath);
      }
      expect(await cli.calls()).toHaveLength(1);
    });
  });

  it("also tolerates missing or echoed provenance in OpenAI prompt-only JSON mode", async () => {
    const diary = createTestDiary();
    for (const sourceSession of [undefined, null, "/sessions/forged.jsonl"]) {
      let calls = 0;
      const result = await reflectOnSession(diary, createTestPlaybook(), createTestConfig({
        provider: "openai", disableStructuredOutputs: true, maxReflectorIterations: 1,
      }), {
        generateObject: async <T>(options: any) => {
          calls++;
          expect(options.schema).toBeUndefined();
          expect(options.output).toBe("no-schema");
          // monitoredGenerateObject validates this raw JSON-mode result.
          return { object: { deltas: responseDeltas(sourceSession) } as T };
        },
      }, sessionSource);

      expect(result.failure).toBeUndefined();
      expect(result.deltas).toHaveLength(3);
      for (const delta of result.deltas) {
        expect("sourceSession" in delta && delta.sourceSession).toBe(diary.sessionPath);
      }
      expect(calls).toBe(1);
    }
  });

  it("puts the latest failing delta path and field first in each CLI retry", async () => {
    await withTempDir("cli-reflector-retry-path", async dir => {
      const validDeltas = Array.from({ length: 8 }, (_, index) => ({
        type: "helpful", bulletId: `b-${index}`, context: null,
        evidence: [`Following b-${index}, the regression check identified the defect before deployment.`],
      }));
      const cli = await makeReflectorCli(dir, [
        { deltas: [...validDeltas.slice(0, 7), { type: "helpful", context: null, evidence: validDeltas[7].evidence }] },
        { deltas: [...validDeltas.slice(0, 7), { type: "helpful", bulletId: "b-7", evidence: validDeltas[7].evidence }] },
        { deltas: validDeltas },
      ]);
      const diary = createTestDiary();
      const result = await reflectOnSession(diary, createTestPlaybook(), cli.config, undefined,
        validDeltas.flatMap(delta => delta.evidence).join("\n"));
      expect(result.failure).toBeUndefined();
      expect(result.deltas).toEqual(validDeltas.map(delta => ({
        type: "helpful", bulletId: delta.bulletId, sourceSession: diary.sessionPath,
      })));

      const calls = await cli.calls();
      expect(calls).toHaveLength(3);
      const firstRetry = calls[1].prompt.slice(calls[1].prompt.indexOf("[PREVIOUS ATTEMPT FAILED"));
      const secondRetry = calls[2].prompt.slice(calls[2].prompt.indexOf("[PREVIOUS ATTEMPT FAILED"));
      expect(firstRetry.slice(0, 200)).toContain("deltas[7].bulletId:");
      expect(secondRetry.slice(0, 200)).toContain("deltas[7].context:");
      expect(secondRetry).not.toContain("deltas[7].bulletId:");
      for (const retry of [firstRetry, secondRetry]) {
        expect(retry).toContain("Correct the fields above");
        expect(retry).not.toContain("Raw JSON:");
        expect(retry).not.toContain("invalid_union");
      }
    });
  });

  it("diagnoses the matching add branch even when it has more errors than other variants", async () => {
    await withTempDir("cli-reflector-add-errors", async dir => {
      const cli = await makeReflectorCli(dir, [{ deltas: [{ type: "add", bullet: { content: 42 } }] }]);
      const result = await reflectOnSession(createTestDiary(), createTestPlaybook(), cli.config);

      expect(result.failure?.slice(0, 200)).toContain("deltas[0].bullet.content:");
      expect(result.failure).not.toContain("bulletId:");
      expect(result.deltas).toEqual([]);
      expect(await cli.calls()).toHaveLength(3);
    });
  });

  it("reports an unknown delta discriminator without inventing a matching variant", async () => {
    await withTempDir("cli-reflector-unknown-type", async dir => {
      const cli = await makeReflectorCli(dir, [{ deltas: [{ type: "invented" }] }]);
      const result = await reflectOnSession(createTestDiary(), createTestPlaybook(), cli.config);

      expect(result.failure?.slice(0, 200)).toContain("deltas[0].type: Expected one of:");
      for (const type of ["add", "helpful", "harmful", "replace", "deprecate", "merge"]) {
        expect(result.failure?.split("\n")[0]).toContain(type);
      }
      expect(result.deltas).toEqual([]);
      expect(await cli.calls()).toHaveLength(3);
    });
  });

  it("still rejects a reply missing semantic fields instead of silently applying its valid siblings", async () => {
    await withTempDir("cli-reflect-invalid-delta", async dir => {
      const cli = await makeReflectorCli(dir, [{
        deltas: [responseDeltas()[0], { type: "helpful", context: null, evidence: [sourceQuotes.helpful] }],
      }]);
      const result = await reflectOnSession(createTestDiary(), createTestPlaybook(), cli.config);

      expect(result.failure).toContain("CLI output failed schema validation");
      expect(result.failure).toContain("bulletId");
      expect(result.deltas).toEqual([]);
      expect(await cli.calls()).toHaveLength(3);
    });
  });

  it("continues rejecting unexpected delta fields", async () => {
    await withTempDir("cli-reflect-unexpected-field", async dir => {
      const cli = await makeReflectorCli(dir, [{
        deltas: [{ ...responseDeltas()[1], unexpectedMetadata: "must not be silently discarded" }],
      }]);
      const result = await reflectOnSession(createTestDiary(), createTestPlaybook(), cli.config);

      expect(result.failure).toContain("CLI output failed schema validation");
      expect(result.failure).toContain("unexpectedMetadata");
      expect(result.deltas).toEqual([]);
      expect(await cli.calls()).toHaveLength(3);
    });
  });
});

describe("LLM-facing schemas convert to provider-safe JSON Schema", () => {
  // OpenAI strict mode (#44) requires every property in `required` and
  // `additionalProperties: false` at every object level; the diary schema left
  // only `status` required, so every OpenAI-provider diary/reflect got HTTP 400.
  it("the diary schema sent with OpenAI strict structured outputs is strict-compliant", async () => {
    const { zodSchema } = await import("ai");
    const { diaryExtractionSchema } = await import("../src/diary.js");
    const openai = diaryExtractionSchema({ provider: "openai", disableStructuredOutputs: false });
    const json: any = zodSchema(openai).jsonSchema;
    const check = (node: any, where: string) => {
      if (node && typeof node === "object" && node.properties) {
        const props = Object.keys(node.properties).sort();
        expect([...(node.required ?? [])].sort(), where).toEqual(props);
        expect(node.additionalProperties, where).toBe(false);
        for (const [key, child] of Object.entries(node.properties)) check(child, `${where}.${key}`);
      }
      if (node?.items) check(node.items, `${where}[]`);
      for (const alt of node?.anyOf ?? []) check(alt, where);
    };
    check(json, "diary");
    expect(Object.keys(json.properties)).toContain("accomplishments");
    // The CLI provider and the JSON-mode fallback keep the lenient schema (#54).
    expect(diaryExtractionSchema({ provider: "cli", disableStructuredOutputs: false })).not.toBe(openai);
    expect(diaryExtractionSchema({ provider: "openai", disableStructuredOutputs: true })).not.toBe(openai);
  });

  it("the diary prompt asks for exactly the strict schema's keys", async () => {
    const { StrictDiaryExtractionSchema } = await import("../src/diary.js");
    const { PROMPTS } = await import("../src/llm.js");
    const block = PROMPTS.diary.slice(PROMPTS.diary.indexOf("Respond with JSON matching this schema:"));
    const prompted = [...block.matchAll(/^\s*"([A-Za-z]+)":/gm)].map((m) => m[1]).sort();
    expect(prompted).toEqual(Object.keys(StrictDiaryExtractionSchema.shape).sort());
  });

  it("a diary that auto-falls back to OpenAI also gets the strict schema", async () => {
    const { diaryExtractionSchema } = await import("../src/diary.js");
    const { resolveEffectiveLLMConfig } = await import("../src/llm.js");
    // Default config (anthropic) with only an OpenAI key: requests go to OpenAI.
    saveEnv();
    try {
      clearAllApiKeys();
      __resetAutoFallbackNoticeForTest();
      process.env.OPENAI_API_KEY = "sk-test-never-sent";
      const resolved = resolveEffectiveLLMConfig(createTestConfig({ provider: "anthropic" }));
      expect(resolved.provider).toBe("openai");
      expect(diaryExtractionSchema(resolved)).toBe(
        diaryExtractionSchema({ provider: "openai", disableStructuredOutputs: false }),
      );
    } finally {
      restoreEnv();
    }
  });

  // ai 4 + zod 3.25 silently sent an EMPTY schema to every provider; zod 4
  // emits `oneOf` for discriminated unions, which OpenAI strict mode rejects.
  it("the reflector output schema is complete and uses anyOf, not oneOf", async () => {
    const { zodSchema } = await import("ai");
    const { reflectOnSession } = await import("../src/reflect.js");
    const { createTestPlaybook } = await import("./helpers/factories.js");
    const seen: any[] = [];
    const io: LLMIO = {
      generateObject: async <T>(o: any) => {
        seen.push(o.schema);
        return { object: { deltas: [] } as T };
      },
    };
    const diary: any = {
      id: "d1",
      sessionPath: "/s.jsonl",
      timestamp: new Date().toISOString(),
      agent: "claude",
      status: "success",
      accomplishments: ["a"],
      decisions: [],
      challenges: [],
      preferences: [],
      keyLearnings: ["k"],
      tags: [],
      searchAnchors: [],
      relatedSessions: [],
    };
    await reflectOnSession(diary, createTestPlaybook([]), createTestConfig(), io);
    const json = JSON.stringify(zodSchema(seen[0]).jsonSchema);
    expect(json).not.toContain("oneOf");
    for (const t of ['"add"', '"helpful"', '"harmful"', '"replace"', '"deprecate"', '"merge"']) {
      expect(json).toContain(t);
    }
  });
});
