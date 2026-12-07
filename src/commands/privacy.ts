import chalk from "chalk";
import { type CassRunner, cassAvailable, cassTimeline } from "../cass.js";
import { getDefaultConfig, readGlobalConfigRaw, saveConfig } from "../config.js";
import { formatValidationIssues } from "../input-limits.js";
import { withLock } from "../lock.js";
import { icon } from "../output.js";
import { type Config, ConfigSchema, ErrorCode } from "../types.js";
import {
  canonicalAgentName,
  DEFAULT_CROSS_AGENT_ALLOWLIST,
  ensureGlobalStructure,
  getCliName,
  now,
  printJsonResult,
  reportError,
  resolveGlobalConfigFile,
  validatePositiveInt,
} from "../utils.js";

function normalizeAgentName(agent: string): string {
  return canonicalAgentName(agent);
}

function migrateDeprecatedLlmConfig(raw: Partial<Config>): Partial<Config> {
  const llm = (raw as any)?.llm;
  if (!llm || typeof llm !== "object") return raw;

  const out: any = { ...(raw as any) };
  // Preserve any canonical provider/model already set. Otherwise, migrate from llm.*.
  if (typeof out.provider !== "string" && typeof (llm as any).provider === "string") {
    out.provider = (llm as any).provider;
  }
  if (typeof out.model !== "string" && typeof (llm as any).model === "string") {
    out.model = (llm as any).model;
  }

  // Drop deprecated llm block to avoid reintroducing it when we save.
  delete out.llm;
  return out;
}

async function loadGlobalConfigEnsuringInit(): Promise<Config> {
  const defaultConfig = getDefaultConfig();

  // Ensure base directories + config exist. (Idempotent; does not overwrite,
  // and does not shadow an existing config.yaml with a default config.json.)
  await ensureGlobalStructure(JSON.stringify(defaultConfig, null, 2));

  const { file, data } = await readGlobalConfigRaw();
  if (!file.exists) {
    // Should not happen (ensureGlobalStructure should create it), but be defensive.
    return defaultConfig;
  }
  if (data === null) {
    throw new Error(`Invalid global config: ${file.path} could not be parsed`);
  }

  const raw = migrateDeprecatedLlmConfig(data as Partial<Config>);

  const merged: unknown = {
    ...defaultConfig,
    // Resolve the model default after the configured provider is known (#102).
    model: undefined,
    ...raw,
    sanitization: {
      ...defaultConfig.sanitization,
      ...(raw.sanitization || {}),
    },
    scoring: {
      ...defaultConfig.scoring,
      ...(raw.scoring || {}),
    },
    budget: {
      ...defaultConfig.budget,
      ...(raw.budget || {}),
    },
    crossAgent: {
      ...defaultConfig.crossAgent,
      ...(raw.crossAgent || {}),
    },
  };

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    throw new Error(`Invalid global config: ${formatValidationIssues(parsed.error)}`);
  }

  return parsed.data;
}

async function getCassAgentCounts(
  days: number,
  cassPath: string,
  runner?: CassRunner,
): Promise<Record<string, number> | null> {
  const available = runner
    ? cassAvailable(cassPath, { quiet: true }, runner)
    : cassAvailable(cassPath, { quiet: true });
  if (!available) return null;

  const timeline = runner
    ? await cassTimeline(days, cassPath, runner)
    : await cassTimeline(days, cassPath);
  const counts: Record<string, number> = {};

  for (const group of timeline.groups) {
    for (const session of group.sessions) {
      const agent = normalizeAgentName(session.agent || "unknown");
      counts[agent] = (counts[agent] || 0) + 1;
    }
  }

  return counts;
}

function formatAgentList(list: string[]): string {
  if (!list.length) return "(all agents)";
  return list.join(", ");
}

export async function privacyCommand(
  action: "status" | "enable" | "disable" | "allow" | "deny",
  args: string[],
  flags: { json?: boolean; days?: number } = {},
  deps: { cassRunner?: CassRunner } = {},
): Promise<void> {
  const startedAtMs = Date.now();
  const command = `privacy:${action}`;
  // Initial load for status check (no lock needed for status)
  let config = await loadGlobalConfigEnsuringInit();
  const runner = deps.cassRunner;
  const cli = getCliName();
  const globalConfigPath = (await resolveGlobalConfigFile()).path;
  const daysCheck = validatePositiveInt(flags.days, "days", { min: 1, allowUndefined: true });
  if (!daysCheck.ok) {
    reportError(daysCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: daysCheck.details,
      hint: `Example: ${cli} privacy status --days 30 --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
  const days = daysCheck.value ?? 365;

  switch (action) {
    case "status": {
      const counts = await getCassAgentCounts(days, config.cassPath, runner);
      const cassIsAvailable = runner
        ? cassAvailable(config.cassPath, { quiet: true }, runner)
        : cassAvailable(config.cassPath, { quiet: true });
      const result = {
        crossAgent: config.crossAgent,
        cass: {
          available: cassIsAvailable,
          timelineDays: days,
          sessionCountsByAgent: counts,
        },
        notes: {
          enable: `${cli} privacy enable [agents...]`,
          disable: `${cli} privacy disable`,
          allow: `${cli} privacy allow <agent>`,
          deny: `${cli} privacy deny <agent>`,
        },
      };

      if (flags.json) {
        printJsonResult(command, result, { startedAtMs });
        return;
      }

      console.log(chalk.bold("\nPrivacy Status"));
      console.log(chalk.gray("═".repeat(50)));
      console.log(
        `Cross-agent enrichment: ${config.crossAgent.enabled ? chalk.green("ENABLED") : chalk.yellow("DISABLED")}`,
      );
      console.log(
        `Consent given: ${config.crossAgent.consentGiven ? chalk.green("yes") : chalk.yellow("no")}`,
      );
      console.log(`Consent date: ${config.crossAgent.consentDate || "none"}`);
      console.log(
        `Allowlist: ${formatAgentList((config.crossAgent.agents || []).map(normalizeAgentName))}`,
      );
      console.log(
        `Denied agents: ${(config.crossAgent.deniedAgents || []).map(normalizeAgentName).join(", ") || "(none)"}`,
      );
      console.log(
        `Audit log: ${config.crossAgent.auditLog === false ? chalk.yellow("off") : chalk.green("on")}`,
      );

      if (counts) {
        console.log(chalk.bold(`\nAgents seen in cass timeline (last ${days} days):`));
        const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
        if (entries.length === 0) {
          console.log(chalk.gray("  (no sessions found)"));
        } else {
          for (const [agent, count] of entries) {
            console.log(`  - ${agent}: ${count} session(s)`);
          }
        }
      } else {
        console.log(
          chalk.yellow("\n(cass not available; cannot compute per-agent session counts)"),
        );
      }

      console.log(chalk.dim(`\nTo enable: ${cli} privacy enable`));
      console.log(chalk.dim(`To disable: ${cli} privacy disable\n`));
      return;
    }

    case "enable": {
      const requested = args.map(normalizeAgentName);
      if (requested.some((agent) => !agent)) {
        reportError("Agent names must not be empty", {
          code: ErrorCode.INVALID_INPUT,
          hint: `Example: ${cli} privacy enable claude cursor --json`,
          json: flags.json,
          command,
          startedAtMs,
        });
        return;
      }
      await withLock(globalConfigPath, async () => {
        // Reload config inside lock to ensure atomic update
        config = await loadGlobalConfigEnsuringInit();

        const discoveredCounts = await getCassAgentCounts(days, config.cassPath, runner);
        const discoveredAgents = discoveredCounts ? Object.keys(discoveredCounts) : [];
        // Naming agents explicitly grants access to those agents. A bare
        // enable retains prior denials when inventory/defaults are refreshed.
        const denied = new Set((config.crossAgent.deniedAgents || []).map(normalizeAgentName));
        for (const agent of requested) denied.delete(agent);

        const candidates =
          requested.length > 0
            ? Array.from(new Set(requested)).sort()
            : discoveredAgents.length > 0
              ? discoveredAgents.sort()
              : [...DEFAULT_CROSS_AGENT_ALLOWLIST];
        const allowlist = candidates.filter((agent) => !denied.has(agent));

        config.crossAgent = {
          ...config.crossAgent,
          // [] ordinarily means every agent. Do not convert a fully denied
          // inventory into unrestricted access while enabling enrichment.
          enabled: allowlist.length > 0,
          consentGiven: true,
          consentDate: config.crossAgent.consentDate || now(),
          agents: allowlist,
          ...(config.crossAgent.deniedAgents !== undefined ? { deniedAgents: [...denied].sort() } : {}),
        };

        await saveConfig(config);

        if (flags.json) {
          printJsonResult(command, { crossAgent: config.crossAgent }, { startedAtMs });
        } else {
          if (config.crossAgent.enabled) {
            console.log(chalk.green(`${icon("success")} Cross-agent enrichment enabled`));
            console.log(`  Allowlist: ${formatAgentList(allowlist)}`);
          } else {
            console.log(chalk.yellow("Cross-agent enrichment remains disabled: all selected agents are denied."));
          }
          if (denied.size) console.log(`  Denied agents: ${[...denied].sort().join(", ")}`);
        }
      });
      return;
    }

    case "disable": {
      await withLock(globalConfigPath, async () => {
        config = await loadGlobalConfigEnsuringInit();
        config.crossAgent = { ...config.crossAgent, enabled: false };
        await saveConfig(config);

        if (flags.json) {
          printJsonResult(command, { crossAgent: config.crossAgent }, { startedAtMs });
        } else {
          console.log(chalk.green(`${icon("success")} Cross-agent enrichment disabled`));
        }
      });
      return;
    }

    case "allow": {
      const agent = args[0]?.trim();
      if (!agent) {
        reportError("privacy allow requires <agent>", {
          code: ErrorCode.MISSING_REQUIRED,
          hint: `Example: ${cli} privacy allow cursor --json`,
          details: { missing: "agent" },
          json: flags.json,
          command,
          startedAtMs,
        });
        return;
      }

      await withLock(globalConfigPath, async () => {
        config = await loadGlobalConfigEnsuringInit();
        const normalized = normalizeAgentName(agent);
        const next = Array.from(
          new Set([...(config.crossAgent.agents || []).map(normalizeAgentName), normalized]),
        ).sort();

        config.crossAgent = {
          ...config.crossAgent,
          agents: next,
          ...(config.crossAgent.deniedAgents !== undefined ? {
            deniedAgents: [...new Set(config.crossAgent.deniedAgents.map(normalizeAgentName))]
              .filter((denied) => denied !== normalized).sort(),
          } : {}),
        };
        await saveConfig(config);

        if (flags.json) {
          printJsonResult(command, { crossAgent: config.crossAgent }, { startedAtMs });
        } else {
          console.log(chalk.green(`${icon("success")} Allowed agent '${normalized}'`));
          console.log(`  Allowlist: ${formatAgentList(next)}`);
        }
      });
      return;
    }

    case "deny": {
      const agent = args[0]?.trim();
      if (!agent) {
        reportError("privacy deny requires <agent>", {
          code: ErrorCode.MISSING_REQUIRED,
          hint: `Example: ${cli} privacy deny cursor --json`,
          details: { missing: "agent" },
          json: flags.json,
          command,
          startedAtMs,
        });
        return;
      }

      await withLock(globalConfigPath, async () => {
        config = await loadGlobalConfigEnsuringInit();
        const normalized = normalizeAgentName(agent);
        const hadAllowlist = config.crossAgent.agents.length > 0;
        const next = (config.crossAgent.agents || [])
          .map(normalizeAgentName)
          .filter((a) => a && a !== normalized)
          .sort();
        const denied = [...new Set([
          ...(config.crossAgent.deniedAgents || []).map(normalizeAgentName), normalized,
        ])].sort();

        config.crossAgent = {
          ...config.crossAgent,
          agents: next,
          deniedAgents: denied,
          // An exhausted explicit allowlist must never become "all agents".
          enabled: hadAllowlist && next.length === 0 ? false : config.crossAgent.enabled,
        };
        await saveConfig(config);

        if (flags.json) {
          printJsonResult(command, { crossAgent: config.crossAgent }, { startedAtMs });
        } else {
          console.log(
            chalk.green(`${icon("success")} Removed agent '${normalized}' from enrichment (persisted denial)`),
          );
          console.log(`  Allowlist: ${hadAllowlist && next.length === 0 ? "(empty; enrichment disabled)" : formatAgentList(next)}`);
          console.log(`  Denied agents: ${denied.join(", ")}`);
        }
      });
      return;
    }
  }
}
