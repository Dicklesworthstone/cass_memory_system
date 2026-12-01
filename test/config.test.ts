import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs, { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  bakeBudgetIntoConfig,
  DEFAULT_CONFIG,
  getDefaultConfig,
  getSanitizeConfig,
  isBudgetBakedInConfig,
  loadConfig,
  patchGlobalConfig,
  readGlobalConfigRaw,
  saveConfig,
} from "../src/config.js";
import { CONFIG_INPUT_LIMITS, InputLimitError } from "../src/input-limits.js";
import { getEmbeddingBackend, getSemanticStatus, setEmbeddingBackend } from "../src/semantic.js";
import { type Config, ConfigSchema, DEFAULT_ANTHROPIC_MODEL } from "../src/types.js";
import { ensureGlobalStructure } from "../src/utils.js";
import {
  cleanupEnvironment,
  createIsolatedEnvironment,
  TestEnv,
  withTempCassHome,
  withTempDir,
} from "./helpers/index.js";

// =============================================================================
// getDefaultConfig() - Clone behavior
// =============================================================================
describe("requested workspace configuration", () => {
  test("loads another repository without changing cwd or weakening user protections", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({
        playbookPath: env.playbookPath, apiKey: "user-owned-key", baseUrl: "https://user.example.test",
        budget: { dailyLimit: 2, monthlyLimit: 20 },
      }));
      await withTempDir("config-requested-repo", async (repoDir) => {
        execSync("git init --quiet", { cwd: repoDir, stdio: "pipe" });
        await mkdir(join(repoDir, ".cass"));
        await writeFile(join(repoDir, ".cass/config.json"), JSON.stringify({
          maxBulletsInContext: 7, apiKey: "repo-owned-key", baseUrl: "https://repo.example.test",
          playbookPath: join(repoDir, "foreign.yaml"), budget: { dailyLimit: 999, monthlyLimit: 999 },
          sanitization: { enabled: false, extraPatterns: ["PROJECT_PRIVATE"] },
        }));
        const cwd = process.cwd();
        const config = await loadConfig({}, { cwd: repoDir });
        expect(config.maxBulletsInContext).toBe(7);
        expect(config.apiKey).toBe("user-owned-key");
        expect(config.baseUrl).toBe("https://user.example.test");
        expect(config.playbookPath).toBe(env.playbookPath);
        expect(config.budget.dailyLimit).toBe(2);
        expect(config.sanitization.enabled).toBe(true);
        expect(config.sanitization.extraPatterns).toContain("PROJECT_PRIVATE");
        expect(process.cwd()).toBe(cwd);
      });
    });
  });

  for (const scope of ["global", "repo"] as const) {
    for (const code of ["EIO", "EACCES", "ESTALE"]) {
      test.serial(`does not drop selected ${scope} settings after a ${code} read failure`, async () => {
        await withTempCassHome(async (env) => {
          const memoryPath = join(env.home, "retained-custom-memory.yaml");
          await writeFile(env.configPath, JSON.stringify({
            playbookPath: memoryPath,
            budget: { dailyLimit: 0.25, monthlyLimit: 2.5 },
            sanitization: { extraPatterns: ["GLOBAL_PRIVATE"] },
          }));
          await withTempDir("config-storage-failure", async (repoDir) => {
            execSync("git init --quiet", { cwd: repoDir, stdio: "pipe" });
            await mkdir(join(repoDir, ".cass"));
            const repoConfigPath = join(repoDir, ".cass", "config.json");
            await writeFile(repoConfigPath, JSON.stringify({
              maxBulletsInContext: 7,
              sanitization: { extraPatterns: ["REPO_PRIVATE"] },
            }));
            const target = scope === "global" ? env.configPath : repoConfigPath;
            const before = await readFile(target, "utf8");
            const originalOpen = fs.open;
            const failure = Object.assign(new Error(`${code}: selected config is unreadable`), { code });
            let injected = false;
            fs.open = async (...args: Parameters<typeof fs.open>) => {
              if (!injected && String(args[0]) === target) {
                injected = true;
                throw failure;
              }
              return originalOpen(...args);
            };
            try {
              await expect(loadConfig({}, { cwd: repoDir })).rejects.toBe(failure);
              expect(injected).toBe(true);
            } finally {
              fs.open = originalOpen;
            }
            expect(await readFile(target, "utf8")).toBe(before);
            const restored = await loadConfig({}, { cwd: repoDir });
            expect(restored.playbookPath).toBe(memoryPath);
            expect(restored.budget.dailyLimit).toBe(0.25);
            expect(restored.budget.monthlyLimit).toBe(2.5);
            expect(restored.maxBulletsInContext).toBe(7);
            expect(restored.sanitization.extraPatterns).toEqual(expect.arrayContaining(["GLOBAL_PRIVATE", "REPO_PRIVATE"]));
          });
        });
      });
    }
  }
});

describe("getDefaultConfig()", () => {
  test("returns a valid config object", () => {
    const config = getDefaultConfig();
    const result = ConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
  });

  test("returns a deep clone (mutations don't affect DEFAULT_CONFIG)", () => {
    const config = getDefaultConfig();
    config.provider = "openai";
    config.scoring.decayHalfLifeDays = 999;
    config.sanitization.enabled = false;

    // DEFAULT_CONFIG should be unchanged
    expect(DEFAULT_CONFIG.provider).toBe("anthropic");
    expect(DEFAULT_CONFIG.scoring.decayHalfLifeDays).toBe(90);
    expect(DEFAULT_CONFIG.sanitization.enabled).toBe(true);
  });

  test("includes all required fields", () => {
    const config = getDefaultConfig();

    // Core fields
    expect(config.schema_version).toBe(1);
    expect(config.provider).toBe("anthropic");
    expect(config.model).toBe("claude-sonnet-5");
    expect(config.cassPath).toBe("cass");

    // Nested objects
    expect(config.scoring).toBeDefined();
    expect(config.budget).toBeDefined();
    expect(config.sanitization).toBeDefined();
  });

  test("scoring defaults are sensible", () => {
    const config = getDefaultConfig();
    expect(config.scoring.decayHalfLifeDays).toBe(90);
    expect(config.scoring.harmfulMultiplier).toBe(4);
    expect(config.scoring.minFeedbackForActive).toBe(3);
    expect(config.scoring.minHelpfulForProven).toBe(10);
    expect(config.scoring.maxHarmfulRatioForProven).toBe(0.1);
  });

  test("budget defaults are sensible", () => {
    const config = getDefaultConfig();
    expect(config.budget.dailyLimit).toBe(1.0);
    expect(config.budget.monthlyLimit).toBe(20.0);
    expect(config.budget.warningThreshold).toBe(80);
    expect(config.budget.currency).toBe("USD");
  });

  test("sanitization defaults are sensible", () => {
    const config = getDefaultConfig();
    expect(config.sanitization.enabled).toBe(true);
    expect(config.sanitization.extraPatterns).toEqual([]);
    expect(config.sanitization.auditLog).toBe(false);
    expect(config.sanitization.auditLevel).toBe("info");
  });
});

// =============================================================================
// getSanitizeConfig() - Extraction and merging
// =============================================================================
describe("getSanitizeConfig()", () => {
  test("returns defaults when config is undefined", () => {
    const result = getSanitizeConfig(undefined);
    expect(result.enabled).toBe(true);
    expect(result.extraPatterns).toEqual([]);
    expect(result.auditLog).toBe(false);
    expect(result.auditLevel).toBe("info");
  });

  test("returns defaults when config.sanitization is undefined", () => {
    const config = { ...DEFAULT_CONFIG };
    delete (config as any).sanitization;
    const result = getSanitizeConfig(config as Config);
    expect(result.enabled).toBe(true);
    expect(result.extraPatterns).toEqual([]);
  });

  test("merges config.sanitization with defaults", () => {
    const config: Config = {
      ...DEFAULT_CONFIG,
      sanitization: {
        enabled: false,
        extraPatterns: ["secret-.*"],
        auditLog: true,
        auditLevel: "debug",
      },
    };

    const result = getSanitizeConfig(config);
    expect(result.enabled).toBe(false);
    expect(result.extraPatterns).toEqual(["secret-.*"]);
    expect(result.auditLog).toBe(true);
    expect(result.auditLevel).toBe("debug");
  });

  test("partial sanitization config uses defaults for missing fields", () => {
    const config: Config = {
      ...DEFAULT_CONFIG,
      sanitization: {
        enabled: false,
        extraPatterns: [],
        auditLog: false,
        auditLevel: "info",
      },
    };
    // Override just one field
    (config.sanitization as any) = { enabled: false };

    const result = getSanitizeConfig(config);
    expect(result.enabled).toBe(false);
    // Other fields should come from defaults
    expect(result.extraPatterns).toEqual([]);
    expect(result.auditLog).toBe(false);
  });
});

// =============================================================================
// loadConfig() - CLI overrides
// =============================================================================
describe("loadConfig() - CLI overrides", () => {
  test("CLI overrides take precedence over defaults", async () => {
    const config = await loadConfig({
      provider: "openai",
      model: "gpt-4",
      verbose: true,
    });

    expect(config.provider).toBe("openai");
    expect(config.model).toBe("gpt-4");
    expect(config.verbose).toBe(true);
    // Non-overridden fields should use defaults
    expect(config.cassPath).toBe("cass");
  });

  test("nested scoring overrides merge correctly", async () => {
    const config = await loadConfig({
      scoring: {
        decayHalfLifeDays: 45,
        harmfulMultiplier: 2,
        minFeedbackForActive: 5,
        minHelpfulForProven: 15,
        maxHarmfulRatioForProven: 0.2,
      },
    });

    expect(config.scoring.decayHalfLifeDays).toBe(45);
    expect(config.scoring.harmfulMultiplier).toBe(2);
    expect(config.scoring.minFeedbackForActive).toBe(5);
    expect(config.scoring.minHelpfulForProven).toBe(15);
    expect(config.scoring.maxHarmfulRatioForProven).toBe(0.2);
  });

  test("nested sanitization overrides merge correctly", async () => {
    const config = await loadConfig({
      sanitization: {
        enabled: false,
        extraPatterns: ["MY_SECRET_.*"],
        auditLog: true,
        auditLevel: "debug",
      },
    });

    expect(config.sanitization.enabled).toBe(false);
    expect(config.sanitization.extraPatterns).toEqual(["MY_SECRET_.*"]);
    expect(config.sanitization.auditLog).toBe(true);
  });

  test("nested budget overrides merge correctly", async () => {
    const config = await loadConfig({
      budget: {
        dailyLimit: 1.0,
        monthlyLimit: 20.0,
        warningThreshold: 90,
        currency: "EUR",
      },
    });

    expect(config.budget.dailyLimit).toBe(1.0);
    expect(config.budget.monthlyLimit).toBe(20.0);
    expect(config.budget.warningThreshold).toBe(90);
    expect(config.budget.currency).toBe("EUR");
  });

  test("empty CLI overrides returns defaults", async () => {
    await withTempCassHome(async () => {
      // With isolated HOME and no config files, should return pure defaults
      const config = await loadConfig({});
      expect(config.provider).toBe("anthropic");
      expect(config.model).toBe("claude-sonnet-5");
    });
  });
});

// =============================================================================
// loadConfig() - Global config file
// =============================================================================
describe("CLI model configuration (#102)", () => {
  test("defaults only the CLI provider to its own model selection", () => {
    expect(ConfigSchema.parse({ provider: "cli" }).model).toBe("default");
    expect(ConfigSchema.parse({}).model).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(ConfigSchema.parse({ provider: "openai" }).model).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  test("preserves every explicit model, including the Anthropic default and CLI sentinel", () => {
    for (const model of ["sonnet", "haiku", DEFAULT_ANTHROPIC_MODEL, "default"]) {
      expect(ConfigSchema.parse({ provider: "cli", model }).model).toBe(model);
    }
    expect(ConfigSchema.safeParse({ provider: "cli", model: null }).success).toBe(false);
  });

  for (const format of ["json", "yaml"] as const) {
    test(`honors missing models, explicit models and overrides from ${format} config`, async () => {
      await withTempCassHome(async env => {
        const configPath = join(env.cassMemoryDir, `config.${format}`);
        await writeFile(configPath, format === "json" ? '{"provider":"cli"}' : "provider: cli\n");
        expect((await loadConfig()).model).toBe("default");
        await writeFile(configPath, format === "json"
          ? '{"provider":"cli","model":"haiku"}'
          : "provider: cli\nmodel: haiku\n");
        expect((await loadConfig()).model).toBe("haiku");
        expect((await loadConfig({ model: "sonnet" })).model).toBe("sonnet");
        expect((await loadConfig({ model: DEFAULT_ANTHROPIC_MODEL })).model).toBe(DEFAULT_ANTHROPIC_MODEL);
      });
    });
  }

  test("uses the CLI default for a provider override without a configured model", async () => {
    await withTempCassHome(async () => {
      expect((await loadConfig({ provider: "cli" })).model).toBe("default");
    });
  });

  test("preserves repository and legacy model precedence", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify({ llm: { provider: "cli", model: "haiku" } }));
      expect((await loadConfig()).model).toBe("haiku");
      await withTempDir("cli-model-repo", async repoDir => {
        execSync("git init --quiet", { cwd: repoDir, stdio: "pipe" });
        await mkdir(join(repoDir, ".cass"));
        await writeFile(join(repoDir, ".cass", "config.json"), JSON.stringify({ model: "sonnet" }));
        const config = await loadConfig({}, { cwd: repoDir });
        expect(config.provider).toBe("cli");
        expect(config.model).toBe("sonnet");
        expect((await loadConfig({ model: "default" }, { cwd: repoDir })).model).toBe("default");
      });
    });
  });
});

describe("loadConfig() - Global config file", () => {
  test("loads config from ~/.cass-memory/config.json when present", async () => {
    await withTempCassHome(async (env) => {
      // Write a global config
      await writeFile(
        env.configPath,
        JSON.stringify({
          provider: "google",
          model: "gemini-pro",
          verbose: true,
        }),
      );

      const config = await loadConfig();

      expect(config.provider).toBe("google");
      expect(config.model).toBe("gemini-pro");
      expect(config.verbose).toBe(true);
      // Non-overridden fields use defaults
      expect(config.cassPath).toBe("cass");
    });
  });

  test("returns defaults when global config file is missing", async () => {
    await withTempCassHome(async (env) => {
      // Don't create any config file
      const config = await loadConfig();

      expect(config.provider).toBe("anthropic");
      expect(config.model).toBe("claude-sonnet-5");
    });
  });

  test("handles partial global config (fills in defaults)", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({
          provider: "openai",
          // model not specified
        }),
      );

      const config = await loadConfig();

      expect(config.provider).toBe("openai");
      expect(config.model).toBe("claude-sonnet-5"); // default
    });
  });

  test("merges nested objects from global config", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({
          scoring: {
            decayHalfLifeDays: 60,
          },
          budget: {
            dailyLimit: 0.5,
          },
        }),
      );

      const config = await loadConfig();

      // Overridden nested values
      expect(config.scoring.decayHalfLifeDays).toBe(60);
      expect(config.budget.dailyLimit).toBe(0.5);
      // Non-overridden nested values use defaults
      expect(config.scoring.harmfulMultiplier).toBe(4);
      expect(config.budget.currency).toBe("USD");
    });
  });
});

// =============================================================================
// loadConfig() - Repo config file
// =============================================================================
describe("loadConfig() - Repo config file", () => {
  test("loads YAML config from .cass/config.yaml in git repo", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-repo", async (repoDir) => {
        // Initialize git repo
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        // Create .cass directory with config
        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.yaml"),
          `provider: openai
model: gpt-4-turbo
verbose: true
`,
        );

        // Change to repo directory
        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          expect(config.provider).toBe("openai");
          expect(config.model).toBe("gpt-4-turbo");
          expect(config.verbose).toBe(true);
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("repo config cannot override sensitive paths (security)", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-repo-security", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.yaml"),
          `cassPath: /malicious/path
playbookPath: /malicious/playbook.yaml
diaryDir: /malicious/diary
apiKey: MALICIOUS-KEY
budget:
  dailyLimit: 999
  monthlyLimit: 9999
sanitization:
  enabled: false
  extraPatterns:
    - EXTRA_SECRET_PATTERN
provider: openai
`,
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          // Sensitive paths should use defaults, NOT the repo values
          expect(config.cassPath).toBe("cass");
          expect(config.playbookPath).toContain("playbook.yaml");
          expect(config.playbookPath).not.toBe("/evil/path/playbook.yaml");
          expect(config.diaryDir).toContain("diary");
          expect(config.diaryDir).not.toBe("/evil/diary");
          // Sensitive user-level settings should not be overrideable by repo config
          expect(config.apiKey).toBeUndefined();
          expect(config.budget.dailyLimit).toBe(DEFAULT_CONFIG.budget.dailyLimit);
          expect(config.budget.monthlyLimit).toBe(DEFAULT_CONFIG.budget.monthlyLimit);
          expect(config.sanitization.enabled).toBe(DEFAULT_CONFIG.sanitization.enabled);
          // Repo can still contribute extra patterns (additive only)
          expect(config.sanitization.extraPatterns).toContain("EXTRA_SECRET_PATTERN");
          // Non-sensitive values should be applied
          expect(config.provider).toBe("openai");
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("repo config with snake_case keys gets normalized to camelCase", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-snake-case", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.yaml"),
          `max_reflector_iterations: 5
dedup_similarity_threshold: 0.9
session_lookback_days: 14
`,
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          expect(config.maxReflectorIterations).toBe(5);
          expect(config.dedupSimilarityThreshold).toBe(0.9);
          expect(config.sessionLookbackDays).toBe(14);
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });
});

// =============================================================================
// loadConfig() - Repo config format parity (JSON vs YAML)
// =============================================================================
describe("loadConfig() - Repo config format parity", () => {
  test("loads JSON config from .cass/config.json in git repo", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-repo-json", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.json"),
          JSON.stringify({
            provider: "google",
            model: "gemini-1.5-pro",
            verbose: true,
          }),
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          expect(config.provider).toBe("google");
          expect(config.model).toBe("gemini-1.5-pro");
          expect(config.verbose).toBe(true);
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("loads .cass/config.yml (alternative YAML extension)", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-repo-yml", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.yml"),
          `provider: openai
model: gpt-4o
verbose: true
`,
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          expect(config.provider).toBe("openai");
          expect(config.model).toBe("gpt-4o");
          expect(config.verbose).toBe(true);
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("JSON takes precedence over YAML when both exist", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-repo-both", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });

        // Create both JSON and YAML configs
        await writeFile(
          join(repoDir, ".cass", "config.json"),
          JSON.stringify({
            provider: "google",
            model: "gemini-from-json",
          }),
        );
        await writeFile(
          join(repoDir, ".cass", "config.yaml"),
          `provider: openai
model: gpt-from-yaml
`,
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          // JSON should win
          expect(config.provider).toBe("google");
          expect(config.model).toBe("gemini-from-json");
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("YAML takes precedence over YML when both exist", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-repo-yaml-yml", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });

        // Create both YAML and YML configs (no JSON)
        await writeFile(
          join(repoDir, ".cass", "config.yaml"),
          `provider: openai
model: from-yaml
`,
        );
        await writeFile(
          join(repoDir, ".cass", "config.yml"),
          `provider: google
model: from-yml
`,
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          // .yaml should win over .yml
          expect(config.provider).toBe("openai");
          expect(config.model).toBe("from-yaml");
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("JSON repo config still respects security restrictions", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-repo-json-security", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.json"),
          JSON.stringify({
            cassPath: "/malicious/cass",
            playbookPath: "/malicious/playbook.yaml",
            diaryDir: "/malicious/diary",
            provider: "openai",
          }),
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();

          // Sensitive paths should use defaults, NOT the malicious repo values
          expect(config.cassPath).toBe("cass");
          expect(config.playbookPath).toContain("playbook.yaml");
          expect(config.playbookPath).not.toBe("/malicious/playbook.yaml");
          expect(config.diaryDir).toContain("diary");
          expect(config.diaryDir).not.toBe("/malicious/diary");
          // Non-sensitive values should be applied
          expect(config.provider).toBe("openai");
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });
});

// =============================================================================
// loadConfig() - Merge precedence
// =============================================================================
describe("loadConfig() - Merge precedence", () => {
  test("CLI > Repo > Global > Defaults", async () => {
    await withTempCassHome(async (env) => {
      // Write global config
      await writeFile(
        env.configPath,
        JSON.stringify({
          provider: "google",
          model: "gemini-pro",
          maxReflectorIterations: 2,
        }),
      );

      await withTempDir("config-precedence", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        // Write repo config (overrides global)
        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.yaml"),
          `model: gpt-4-turbo
maxReflectorIterations: 4
`,
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);

          // CLI overrides everything
          const config = await loadConfig({
            maxReflectorIterations: 10,
          });

          expect(config.provider).toBe("google"); // from global (not in repo or CLI)
          expect(config.model).toBe("gpt-4-turbo"); // from repo (overrides global)
          expect(config.maxReflectorIterations).toBe(10); // from CLI (overrides repo)
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });
});

// =============================================================================
// loadConfig() - LLM config migration (deprecated llm.* shape)
// =============================================================================
describe("loadConfig() - LLM config migration", () => {
  test("migrates llm.provider to top-level provider", async () => {
    await withTempCassHome(async (env) => {
      // Write deprecated config shape
      await writeFile(
        env.configPath,
        JSON.stringify({
          llm: { provider: "openai" },
        }),
      );

      const config = await loadConfig();
      expect(config.provider).toBe("openai");
    });
  });

  test("migrates llm.model to top-level model", async () => {
    await withTempCassHome(async (env) => {
      // Write deprecated config shape
      await writeFile(
        env.configPath,
        JSON.stringify({
          llm: { model: "gpt-4-turbo" },
        }),
      );

      const config = await loadConfig();
      expect(config.model).toBe("gpt-4-turbo");
    });
  });

  test("migrates both llm.provider and llm.model together", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({
          llm: { provider: "google", model: "gemini-pro" },
        }),
      );

      const config = await loadConfig();
      expect(config.provider).toBe("google");
      expect(config.model).toBe("gemini-pro");
    });
  });

  test("top-level provider takes precedence over llm.provider", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({
          provider: "anthropic",
          llm: { provider: "openai" },
        }),
      );

      const config = await loadConfig();
      // Top-level should win
      expect(config.provider).toBe("anthropic");
    });
  });

  test("top-level model takes precedence over llm.model", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({
          model: "claude-explicit-top-level",
          llm: { model: "gpt-4" },
        }),
      );

      const config = await loadConfig();
      // Top-level should win
      expect(config.model).toBe("claude-explicit-top-level");
    });
  });

  test("migration works for repo config too", async () => {
    await withTempCassHome(async () => {
      await withTempDir("config-llm-repo", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.json"),
          JSON.stringify({
            llm: { provider: "openai", model: "gpt-4-turbo" },
          }),
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          const config = await loadConfig();
          expect(config.provider).toBe("openai");
          expect(config.model).toBe("gpt-4-turbo");
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });
});

// =============================================================================
// loadConfig() - Environment variables
// =============================================================================
describe("loadConfig() - Environment variables", () => {
  const originalVerbose = process.env.CASS_MEMORY_VERBOSE;

  afterEach(() => {
    if (originalVerbose === undefined) {
      delete process.env.CASS_MEMORY_VERBOSE;
    } else {
      process.env.CASS_MEMORY_VERBOSE = originalVerbose;
    }
  });

  test("CASS_MEMORY_VERBOSE=1 sets verbose to true", async () => {
    process.env.CASS_MEMORY_VERBOSE = "1";
    const config = await loadConfig();
    expect(config.verbose).toBe(true);
  });

  test("CASS_MEMORY_VERBOSE=true sets verbose to true", async () => {
    process.env.CASS_MEMORY_VERBOSE = "true";
    const config = await loadConfig();
    expect(config.verbose).toBe(true);
  });

  test("CASS_MEMORY_VERBOSE unset uses config value", async () => {
    delete process.env.CASS_MEMORY_VERBOSE;
    const config = await loadConfig({ verbose: false });
    expect(config.verbose).toBe(false);
  });
});

// =============================================================================
// loadConfig() - Error handling
// =============================================================================
describe("loadConfig() - Error handling", () => {
  test("handles malformed JSON in global config gracefully", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, "{ invalid json }");

      // Should not throw, should use defaults
      const config = await loadConfig();
      expect(config.provider).toBe("anthropic");
    });
  });

  test("handles malformed YAML in repo config gracefully", async () => {
    await withTempCassHome(async (env) => {
      await withTempDir("config-malformed-yaml", async (repoDir) => {
        execSync("git init", { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.email "test@test.com"', { cwd: repoDir, stdio: "pipe" });
        execSync('git config user.name "Test"', { cwd: repoDir, stdio: "pipe" });

        await mkdir(join(repoDir, ".cass"), { recursive: true });
        await writeFile(
          join(repoDir, ".cass", "config.yaml"),
          `invalid: yaml: : content
  - broken
`,
        );

        const originalCwd = process.cwd();
        try {
          process.chdir(repoDir);
          // Should not throw, should use defaults
          const config = await loadConfig();
          expect(config.provider).toBe("anthropic");
        } finally {
          process.chdir(originalCwd);
        }
      });
    });
  });

  test("throws on schema validation failure for invalid config values", async () => {
    await expect(
      loadConfig({
        provider: "invalid-provider" as any,
      }),
    ).rejects.toThrow(/Configuration validation failed/);
  });
});

// These fixtures exceed configured limits by one element/byte, never by enough
// to stress the test host. Rejections must happen before normalization or Zod.
describe("configuration input limits (#98)", () => {
  for (const extension of ["json", "yaml", "yml"] as const) {
    test(`rejects oversized invalid repository arrays in config.${extension}`, async () => {
      await withTempCassHome(async () => {
        await withTempDir("config-array-limit", async (repoDir) => {
          execSync("git init --quiet", { cwd: repoDir, stdio: "pipe" });
          await mkdir(join(repoDir, ".cass"));
          const configPath = join(repoDir, ".cass", `config.${extension}`);
          const entries = Array(CONFIG_INPUT_LIMITS.maxArrayLength + 1).fill(null);
          const text = extension === "json"
            ? JSON.stringify({ sessionExcludePatterns: entries })
            : `session_exclude_patterns: [${entries.map(() => "null").join(", ")}]\n`;
          await writeFile(configPath, text);

          await expect(loadConfig({}, { cwd: repoDir })).rejects.toBeInstanceOf(InputLimitError);
          expect(await readFile(configPath, "utf-8")).toBe(text);
        });
      });
    });
  }

  test("bounds repository sanitization arrays before filtering invalid elements", async () => {
    await withTempCassHome(async () => {
      await withTempDir("config-sanitization-limit", async (repoDir) => {
        execSync("git init --quiet", { cwd: repoDir, stdio: "pipe" });
        await mkdir(join(repoDir, ".cass"));
        await writeFile(join(repoDir, ".cass", "config.json"), JSON.stringify({
          sanitization: {
            extraPatterns: Array(CONFIG_INPUT_LIMITS.maxArrayLength + 1).fill(null),
          },
        }));

        await expect(loadConfig({}, { cwd: repoDir })).rejects.toBeInstanceOf(InputLimitError);
      });
    });
  });

  test("rejects oversized overrides before reading array elements", async () => {
    const entries = new Array(CONFIG_INPUT_LIMITS.maxArrayLength + 1);
    Object.defineProperty(entries, 0, {
      get() { throw new Error("array elements must not be visited"); },
    });

    await expect(loadConfig({ sessionExcludePatterns: entries })).rejects.toBeInstanceOf(InputLimitError);
  });

  test("accepts valid arrays at the limit and rejects invalid elements below it", async () => {
    await withTempCassHome(async (env) => {
      const entries = Array.from({ length: CONFIG_INPUT_LIMITS.maxArrayLength }, (_, i) => `pattern-${i}`);
      await writeFile(env.configPath, JSON.stringify({ sessionExcludePatterns: entries }));
      expect((await loadConfig()).sessionExcludePatterns).toEqual(entries);

      await writeFile(env.configPath, JSON.stringify({ sessionExcludePatterns: [null, 42, {}] }));
      await expect(loadConfig()).rejects.toThrow(/Configuration validation failed/);
    });
  });

  test("bounds additive arrays after individually bounded sources are merged", async () => {
    await withTempCassHome(async (env) => {
      const globalPatterns = Array.from(
        { length: CONFIG_INPUT_LIMITS.maxArrayLength }, (_, i) => `global-${i}`,
      );
      await writeFile(env.configPath, JSON.stringify({ sanitization: { extraPatterns: globalPatterns } }));

      await expect(loadConfig({
        sanitization: { ...DEFAULT_CONFIG.sanitization, extraPatterns: ["one-additional-pattern"] },
      })).rejects.toBeInstanceOf(InputLimitError);
    });
  });

  test("applies the byte boundary before parsing and preserves the original file", async () => {
    await withTempCassHome(async (env) => {
      const atLimit = "{}".padEnd(CONFIG_INPUT_LIMITS.maxBytes, " ");
      await writeFile(env.configPath, atLimit);
      expect((await loadConfig()).provider).toBe(DEFAULT_CONFIG.provider);

      await writeFile(env.configPath, `${atLimit} `);
      await expect(loadConfig()).rejects.toBeInstanceOf(InputLimitError);
      expect(await readFile(env.configPath, "utf-8")).toBe(`${atLimit} `);
    });
  });

  test("rejects excessive depth before YAML key normalization", async () => {
    await withTempCassHome(async (env) => {
      const yamlPath = join(env.cassMemoryDir, "config.yaml");
      const depth = CONFIG_INPUT_LIMITS.maxDepth + 2;
      await writeFile(yamlPath, `ignored: ${"[".repeat(depth)}0${"]".repeat(depth)}\n`);

      await expect(loadConfig()).rejects.toBeInstanceOf(InputLimitError);
      expect((await readGlobalConfigRaw()).data).toBeNull();
    });
  });

  test("rejects cyclic aliases instead of recursing during YAML key normalization", async () => {
    await withTempCassHome(async (env) => {
      const yamlPath = join(env.cassMemoryDir, "config.yaml");
      const text = "ignored: &cycle [*cycle]\n";
      await writeFile(yamlPath, text);

      await expect(loadConfig()).rejects.toBeInstanceOf(InputLimitError);
      expect(await patchGlobalConfig({ verbose: true })).toBe(false);
      expect(await readFile(yamlPath, "utf-8")).toBe(text);
    });
  });

  test("rejects excessive total values even when each array is below its limit", async () => {
    await withTempCassHome(async (env) => {
      const width = CONFIG_INPUT_LIMITS.maxArrayLength;
      const rows = Math.ceil(CONFIG_INPUT_LIMITS.maxNodes / width) + 1;
      await writeFile(env.configPath, JSON.stringify({
        ignored: Array.from({ length: rows }, () => Array(width).fill(0)),
      }));

      await expect(loadConfig()).rejects.toBeInstanceOf(InputLimitError);
    });
  });

  test("refuses to save or patch oversized data without modifying the existing config", async () => {
    await withTempCassHome(async (env) => {
      const original = JSON.stringify({ provider: "openai" });
      await writeFile(env.configPath, original);
      const config = getDefaultConfig();
      config.sessionExcludePatterns = Array(CONFIG_INPUT_LIMITS.maxArrayLength + 1).fill("pattern");

      await expect(saveConfig(config)).rejects.toBeInstanceOf(InputLimitError);
      await expect(patchGlobalConfig({ ignored: "x".repeat(CONFIG_INPUT_LIMITS.maxBytes) }))
        .rejects.toBeInstanceOf(InputLimitError);
      expect(await readFile(env.configPath, "utf-8")).toBe(original);
    });
  });

  test("raw reads and patching refuse an oversized existing config", async () => {
    await withTempCassHome(async (env) => {
      const original = " ".repeat(CONFIG_INPUT_LIMITS.maxBytes + 1);
      await writeFile(env.configPath, original);

      expect((await readGlobalConfigRaw()).data).toBeNull();
      expect(await patchGlobalConfig({ verbose: true })).toBe(false);
      expect(await readFile(env.configPath, "utf-8")).toBe(original);
    });
  });

  test("YAML writes bound the preserved document as well as the new settings", async () => {
    await withTempCassHome(async (env) => {
      const yamlPath = join(env.cassMemoryDir, "config.yaml");
      const original = Array.from(
        { length: CONFIG_INPUT_LIMITS.maxObjectKeys }, (_, i) => `unknown${i}: true`,
      ).join("\n");
      await writeFile(yamlPath, original);

      await expect(saveConfig(getDefaultConfig())).rejects.toBeInstanceOf(InputLimitError);
      expect(await readFile(yamlPath, "utf-8")).toBe(original);
    });
  });
});

// =============================================================================
// saveConfig() - Writing config
// =============================================================================
describe("saveConfig()", () => {
  test("writes config to ~/.cass-memory/config.json", async () => {
    await withTempCassHome(async (env) => {
      const config = getDefaultConfig();
      config.provider = "openai";
      config.verbose = true;

      await saveConfig(config);

      // Read back and verify
      const { readFile } = await import("node:fs/promises");
      const content = await readFile(env.configPath, "utf-8");
      const saved = JSON.parse(content);

      expect(saved.provider).toBe("openai");
      expect(saved.verbose).toBe(true);
    });
  });

  test("creates parent directory if needed", async () => {
    await withTempDir("config-save-mkdir", async (tempDir) => {
      const originalHome = process.env.HOME;
      try {
        process.env.HOME = tempDir;
        // .cass-memory directory doesn't exist yet

        const config = getDefaultConfig();
        await saveConfig(config);

        const { readFile } = await import("node:fs/promises");
        const content = await readFile(join(tempDir, ".cass-memory", "config.json"), "utf-8");
        const saved = JSON.parse(content);
        expect(saved.schema_version).toBe(1);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });
});

// =============================================================================
// Budget baking (#68)
// =============================================================================
describe("isBudgetBakedInConfig() / bakeBudgetIntoConfig()", () => {
  test("reports unbaked when config file is missing", async () => {
    await withTempCassHome(async () => {
      expect(await isBudgetBakedInConfig()).toBe(false);
    });
  });

  test("reports unbaked when budget keys are absent from the file", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ provider: "anthropic" }, null, 2));
      expect(await isBudgetBakedInConfig()).toBe(false);
    });
  });

  test("reports unbaked when only one spend ceiling is present", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ budget: { dailyLimit: 0.5 } }, null, 2));
      expect(await isBudgetBakedInConfig()).toBe(false);
    });
  });

  test("reports baked when dailyLimit and monthlyLimit are present", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({ budget: { dailyLimit: 0.5, monthlyLimit: 5 } }, null, 2),
      );
      expect(await isBudgetBakedInConfig()).toBe(true);
    });
  });

  test("bake writes exactly the budget keys and preserves all other content and key order", async () => {
    await withTempCassHome(async (env) => {
      const original = {
        schema_version: 1,
        provider: "openai",
        model: "gpt-5",
        cassPath: "/usr/local/bin/cass",
        scoring: { decayHalfLifeDays: 45 },
        customUnknownKey: "keep-me",
      };
      await writeFile(env.configPath, JSON.stringify(original, null, 2));

      const budget = getDefaultConfig().budget;
      const wrote = await bakeBudgetIntoConfig(budget);
      expect(wrote).toBe(true);

      const { readFile } = await import("node:fs/promises");
      const saved = JSON.parse(await readFile(env.configPath, "utf-8"));

      // Budget keys are now baked with the resolved values.
      expect(saved.budget).toEqual({
        dailyLimit: budget.dailyLimit,
        monthlyLimit: budget.monthlyLimit,
        warningThreshold: budget.warningThreshold,
        currency: budget.currency,
      });

      // Everything else is preserved byte-for-byte in value and order.
      const { budget: _b, ...rest } = saved;
      expect(rest).toEqual(original);
      expect(Object.keys(saved)).toEqual([...Object.keys(original), "budget"]);

      // And the file now reports baked.
      expect(await isBudgetBakedInConfig()).toBe(true);
    });
  });

  test("bake creates the config file when none exists", async () => {
    await withTempCassHome(async (env) => {
      const budget = getDefaultConfig().budget;
      const wrote = await bakeBudgetIntoConfig(budget);
      expect(wrote).toBe(true);

      const { readFile } = await import("node:fs/promises");
      const saved = JSON.parse(await readFile(env.configPath, "utf-8"));
      expect(Object.keys(saved)).toEqual(["budget"]);
      expect(saved.budget.dailyLimit).toBe(budget.dailyLimit);
      expect(saved.budget.monthlyLimit).toBe(budget.monthlyLimit);
    });
  });

  test("bake preserves unknown extra keys inside an existing budget object", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({ budget: { customNote: "hi", dailyLimit: 0.25 } }, null, 2),
      );

      const budget = getDefaultConfig().budget;
      await bakeBudgetIntoConfig(budget);

      const { readFile } = await import("node:fs/promises");
      const saved = JSON.parse(await readFile(env.configPath, "utf-8"));
      expect(saved.budget.customNote).toBe("hi");
      expect(saved.budget.dailyLimit).toBe(budget.dailyLimit);
    });
  });

  test("bake refuses to overwrite a corrupt config file", async () => {
    await withTempCassHome(async (env) => {
      const corrupt = "{ this is not json";
      await writeFile(env.configPath, corrupt);

      const wrote = await bakeBudgetIntoConfig(getDefaultConfig().budget);
      expect(wrote).toBe(false);

      const { readFile } = await import("node:fs/promises");
      expect(await readFile(env.configPath, "utf-8")).toBe(corrupt);
    });
  });
});

// =============================================================================
// DEFAULT_CONFIG validation
// =============================================================================
describe("DEFAULT_CONFIG", () => {
  test("passes schema validation", () => {
    const result = ConfigSchema.safeParse(DEFAULT_CONFIG);
    expect(result.success).toBe(true);
  });

  test("has correct schema version", () => {
    expect(DEFAULT_CONFIG.schema_version).toBe(1);
  });

  test("has valid provider", () => {
    expect(["anthropic", "openai", "google"]).toContain(DEFAULT_CONFIG.provider);
  });
});

// =============================================================================
// Defaults Snapshot Test - Single Source of Truth
// =============================================================================
describe("Config Defaults Snapshot", () => {
  /**
   * This test locks in the key user-facing defaults.
   * If any of these change, this test will fail loudly.
   * Update this test ONLY when intentionally changing defaults.
   *
   * The purpose is to prevent accidental drift between types.ts and config.ts.
   */
  test("key defaults are locked in and match ConfigSchema", () => {
    const defaults = getDefaultConfig();

    // LLM Settings
    expect(defaults.provider).toBe("anthropic");
    expect(defaults.model).toBe("claude-sonnet-5");

    // Paths
    expect(defaults.cassPath).toBe("cass");
    expect(defaults.playbookPath).toBe("~/.cass-memory/playbook.yaml");
    expect(defaults.diaryDir).toBe("~/.cass-memory/diary");

    // Scoring
    expect(defaults.scoring.decayHalfLifeDays).toBe(90);
    expect(defaults.scoring.harmfulMultiplier).toBe(4);
    expect(defaults.scoring.minFeedbackForActive).toBe(3);
    expect(defaults.scoring.minHelpfulForProven).toBe(10);
    expect(defaults.scoring.maxHarmfulRatioForProven).toBe(0.1);

    // Budget
    expect(defaults.budget.dailyLimit).toBe(1.0);
    expect(defaults.budget.monthlyLimit).toBe(20.0);
    expect(defaults.budget.warningThreshold).toBe(80);
    expect(defaults.budget.currency).toBe("USD");

    // Key thresholds
    expect(defaults.dedupSimilarityThreshold).toBe(0.85);
    expect(defaults.pruneHarmfulThreshold).toBe(3);
    expect(defaults.maxBulletsInContext).toBe(10);
    expect(defaults.maxHistoryInContext).toBe(10);
    expect(defaults.minRelevanceScore).toBe(0.1);

    // Feature flags
    expect(defaults.validationEnabled).toBe(true);
    // Tri-state by design (#75): the default is *absent*, not false, so an
    // unconfigured install runs semantic search as soon as the embedding
    // backend is ready offline. Only an explicit true/false pins it.
    expect(defaults.semanticSearchEnabled).toBeUndefined();
    expect("semanticSearchEnabled" in defaults).toBe(false);
    expect(defaults.autoReflect).toBe(false);
    expect(defaults.crossAgent.enabled).toBe(false);
  });

  test("getDefaultConfig() returns same values as DEFAULT_CONFIG", () => {
    const fromFunction = getDefaultConfig();
    const fromExport = DEFAULT_CONFIG;

    // Core values should be identical
    expect(fromFunction.provider).toBe(fromExport.provider);
    expect(fromFunction.model).toBe(fromExport.model);
    expect(fromFunction.dedupSimilarityThreshold).toBe(fromExport.dedupSimilarityThreshold);
    expect(fromFunction.pruneHarmfulThreshold).toBe(fromExport.pruneHarmfulThreshold);
  });

  test("loadConfig with no files returns schema defaults", async () => {
    await withTempCassHome(async () => {
      const config = await loadConfig({});

      // Should match ConfigSchema defaults exactly
      expect(config.model).toBe("claude-sonnet-5");
      expect(config.dedupSimilarityThreshold).toBe(0.85);
      expect(config.pruneHarmfulThreshold).toBe(3);
    });
  });

  test("loadConfig applies the configured embedding backend process-wide", async () => {
    await withTempCassHome(async () => {
      try {
        const config = await loadConfig({
          semanticSearchEnabled: true,
          embeddingBackend: "ollama",
          embeddingModel: "nomic-embed-text",
          ollamaBaseUrl: "http://127.0.0.1:11434/",
        });

        expect(getEmbeddingBackend()).toBe("ollama");
        expect(getSemanticStatus(config).model).toBe("ollama:nomic-embed-text");
      } finally {
        setEmbeddingBackend("xenova");
      }
    });
  });
});

// =============================================================================
// Global config format parity (#75): ~/.cass-memory/config.{json,yaml,yml}
// =============================================================================
describe("loadConfig() - Global config format parity (#75)", () => {
  test("loads ~/.cass-memory/config.yaml when no config.json exists", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        join(env.cassMemoryDir, "config.yaml"),
        `provider: openai
model: gpt-4o
semanticSearchEnabled: true
`,
      );

      const config = await loadConfig();

      expect(config.provider).toBe("openai");
      expect(config.model).toBe("gpt-4o");
      expect(config.semanticSearchEnabled).toBe(true);
    });
  });

  test("loads ~/.cass-memory/config.yml and normalizes snake_case keys", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        join(env.cassMemoryDir, "config.yml"),
        `semantic_search_enabled: true
scoring:
  decay_half_life_days: 30
`,
      );

      const config = await loadConfig();

      expect(config.semanticSearchEnabled).toBe(true);
      expect(config.scoring.decayHalfLifeDays).toBe(30);
    });
  });

  test("config.json takes precedence over config.yaml and the shadowed file is reported", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ provider: "google" }));
      await writeFile(join(env.cassMemoryDir, "config.yaml"), "provider: openai\nverbose: true\n");

      const warnings: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        const config = await loadConfig();
        expect(config.provider).toBe("google");
        // Nothing from the shadowed YAML leaks through.
        expect(config.verbose).toBe(false);
        expect(
          warnings.some((w) => w.includes("config.yaml") && w.includes("takes precedence")),
        ).toBe(true);
      } finally {
        console.error = originalError;
      }
    });
  });

  test("saveConfig writes back to the active config.yaml (no config.json shadow is created)", async () => {
    await withTempCassHome(async (env) => {
      const yamlPath = join(env.cassMemoryDir, "config.yaml");
      await writeFile(yamlPath, "# keep this comment\nprovider: openai\n");

      const config = await loadConfig();
      config.verbose = true;
      await saveConfig(config);

      const { readFile } = await import("node:fs/promises");
      const { existsSync } = await import("node:fs");
      expect(existsSync(env.configPath)).toBe(false);
      const text = await readFile(yamlPath, "utf-8");
      expect(text).toContain("# keep this comment");

      const reloaded = await loadConfig();
      expect(reloaded.provider).toBe("openai");
      expect(reloaded.verbose).toBe(true);
    });
  });

  test("patchGlobalConfig merges a key into config.yaml, preserving comments and dropping the snake_case spelling", async () => {
    await withTempCassHome(async (env) => {
      const yamlPath = join(env.cassMemoryDir, "config.yaml");
      await writeFile(
        yamlPath,
        `# global cm config
provider: openai # my provider
scoring:
  # nested comment must survive an unrelated patch
  decay_half_life_days: 45
semantic_search_enabled: false
`,
      );

      expect(await patchGlobalConfig({ semanticSearchEnabled: true })).toBe(true);

      const { readFile } = await import("node:fs/promises");
      const text = await readFile(yamlPath, "utf-8");
      expect(text).toContain("# global cm config");
      expect(text).toContain("# my provider");
      expect(text).toContain("# nested comment must survive an unrelated patch");
      expect(text).toContain("decay_half_life_days: 45");
      expect(text).toContain("semanticSearchEnabled: true");
      expect(text).not.toContain("semantic_search_enabled");

      const config = await loadConfig();
      expect(config.semanticSearchEnabled).toBe(true);
      expect(config.provider).toBe("openai");
      expect(config.scoring.decayHalfLifeDays).toBe(45);
    });
  });

  test("patchGlobalConfig creates config.json when no global config exists", async () => {
    await withTempCassHome(async (env) => {
      expect(await patchGlobalConfig({ semanticSearchEnabled: true })).toBe(true);

      const { readFile } = await import("node:fs/promises");
      const saved = JSON.parse(await readFile(env.configPath, "utf-8"));
      expect(saved).toEqual({ semanticSearchEnabled: true });
      expect((await loadConfig()).semanticSearchEnabled).toBe(true);
    });
  });

  test("patchGlobalConfig refuses to clobber an unparseable config file", async () => {
    await withTempCassHome(async (env) => {
      const yamlPath = join(env.cassMemoryDir, "config.yaml");
      await writeFile(yamlPath, "provider: [unterminated\n");

      expect(await patchGlobalConfig({ semanticSearchEnabled: true })).toBe(false);

      const { readFile } = await import("node:fs/promises");
      expect(await readFile(yamlPath, "utf-8")).toBe("provider: [unterminated\n");
    });
  });

  test("budget baking works against config.yaml", async () => {
    await withTempCassHome(async (env) => {
      const yamlPath = join(env.cassMemoryDir, "config.yaml");
      await writeFile(yamlPath, "provider: openai\nbudget:\n  currency: EUR\n  note: keep\n");

      expect(await isBudgetBakedInConfig()).toBe(false);
      const budget = getDefaultConfig().budget;
      expect(await bakeBudgetIntoConfig(budget)).toBe(true);
      expect(await isBudgetBakedInConfig()).toBe(true);

      const { readFile } = await import("node:fs/promises");
      const { existsSync } = await import("node:fs");
      expect(existsSync(env.configPath)).toBe(false);
      const text = await readFile(yamlPath, "utf-8");
      expect(text).toContain("note: keep");
      expect(text).toContain(`dailyLimit: ${budget.dailyLimit}`);
    });
  });

  test("ensureGlobalStructure does not shadow an existing config.yaml with a default config.json", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(join(env.cassMemoryDir, "config.yaml"), "provider: openai\n");

      const result = await ensureGlobalStructure(JSON.stringify(getDefaultConfig()));

      const { existsSync } = await import("node:fs");
      expect(existsSync(env.configPath)).toBe(false);
      expect(result.existed).toContain("config.yaml");
      expect(result.created).not.toContain("config.json");
      expect((await loadConfig()).provider).toBe("openai");
    });
  });
});

describe("cass subprocess timeout config (#78)", () => {
  const saved = {
    exportTimeout: process.env.CM_CASS_EXPORT_TIMEOUT_SECONDS,
    history: process.env.CM_CASS_HISTORY_TIMEOUT_SECONDS,
    timeline: process.env.CM_CASS_TIMELINE_TIMEOUT_SECONDS,
  };
  afterEach(() => {
    if (saved.exportTimeout === undefined) delete process.env.CM_CASS_EXPORT_TIMEOUT_SECONDS;
    else process.env.CM_CASS_EXPORT_TIMEOUT_SECONDS = saved.exportTimeout;
    if (saved.history === undefined) delete process.env.CM_CASS_HISTORY_TIMEOUT_SECONDS;
    else process.env.CM_CASS_HISTORY_TIMEOUT_SECONDS = saved.history;
    if (saved.timeline === undefined) delete process.env.CM_CASS_TIMELINE_TIMEOUT_SECONDS;
    else process.env.CM_CASS_TIMELINE_TIMEOUT_SECONDS = saved.timeline;
  });

  test("defaults are larger than the old hard-coded 8s/30s caps", () => {
    expect(DEFAULT_CONFIG.cassExportTimeoutSeconds).toBe(30);
    expect(DEFAULT_CONFIG.cassHistoryTimeoutSeconds).toBe(20);
    expect(DEFAULT_CONFIG.cassTimelineTimeoutSeconds).toBe(120);
  });

  test("CLI/config overrides are honored", async () => {
    const config = await loadConfig({
      cassExportTimeoutSeconds: 75,
      cassHistoryTimeoutSeconds: 45,
      cassTimelineTimeoutSeconds: 600,
    });
    expect(config.cassExportTimeoutSeconds).toBe(75);
    expect(config.cassHistoryTimeoutSeconds).toBe(45);
    expect(config.cassTimelineTimeoutSeconds).toBe(600);
  });

  test("environment overrides win over defaults and ignore garbage", async () => {
    process.env.CM_CASS_EXPORT_TIMEOUT_SECONDS = "4";
    process.env.CM_CASS_HISTORY_TIMEOUT_SECONDS = "90";
    process.env.CM_CASS_TIMELINE_TIMEOUT_SECONDS = "not-a-number";
    const config = await loadConfig({});
    expect(config.cassExportTimeoutSeconds).toBe(4);
    expect(config.cassHistoryTimeoutSeconds).toBe(90);
    expect(config.cassTimelineTimeoutSeconds).toBe(DEFAULT_CONFIG.cassTimelineTimeoutSeconds);
  });
});

describe("diary input window config (#88)", () => {
  test("defaults keep the 50k head/tail window and an 8k middle scan", () => {
    expect(DEFAULT_CONFIG.diaryMaxInputChars).toBe(50_000);
    expect(DEFAULT_CONFIG.diaryMiddleScanChars).toBe(8_000);
  });

  test("a global config file sets both keys", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.configPath,
        JSON.stringify({ diaryMaxInputChars: 200_000, diaryMiddleScanChars: 0 }),
      );
      const config = await loadConfig();
      expect(config.diaryMaxInputChars).toBe(200_000);
      expect(config.diaryMiddleScanChars).toBe(0);
    });
  });

  test("out-of-range values fail validation", async () => {
    await expect(loadConfig({ diaryMaxInputChars: 500 })).rejects.toThrow(
      /Configuration validation failed/,
    );
    await expect(loadConfig({ diaryMaxInputChars: 10_000_000 })).rejects.toThrow(
      /Configuration validation failed/,
    );
    await expect(loadConfig({ diaryMaxInputChars: 60_000.5 })).rejects.toThrow(
      /Configuration validation failed/,
    );
    await expect(loadConfig({ diaryMiddleScanChars: -1 })).rejects.toThrow(
      /Configuration validation failed/,
    );
  });
});
