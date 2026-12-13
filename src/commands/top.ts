/**
 * top command - Show most effective playbook bullets
 *
 * Quick command to see which rules are most effective based on
 * current scores with decay applied.
 */

import chalk from "chalk";
import { loadConfig } from "../config.js";
import {
  formatMaturityIcon,
  formatRule,
  formatTipPrefix,
  getOutputStyle,
  wrapText,
} from "../output.js";
import { formatRuleScope, getActiveBullets, loadMergedPlaybookWithSources, ruleDisplayMetadata } from "../playbook.js";
import { createRuleRedactor } from "../rule-privacy.js";
import { getEffectiveScore } from "../scoring.js";
import { ErrorCode } from "../types.js";
import {
  formatLastHelpful,
  getCliName,
  printJsonResult,
  reportError,
  validateNonEmptyString,
  validateOneOf,
  validatePositiveInt,
} from "../utils.js";

export interface TopFlags {
  scope?: "global" | "workspace" | "all";
  category?: string;
  json?: boolean;
}

interface RankedBullet extends ReturnType<typeof ruleDisplayMetadata> {
  rank: number;
  id: string;
  score: number;
  content: string;
  category: string;
  maturity: string;
  feedback: { helpful: number; harmful: number };
  lastUsed: string;
}

export async function topCommand(count: number = 10, flags: TopFlags = {}): Promise<void> {
  const startedAtMs = Date.now();
  const command = "top";
  const cli = getCliName();

  const countCheck = validatePositiveInt(count, "count", { min: 1 });
  if (!countCheck.ok) {
    reportError(countCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: countCheck.details,
      hint: `Usage: ${cli} top [count] [--scope global|workspace|all] [--category <name>] [--json]`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }
  const validatedCount = countCheck.value;

  const scopeCheck = validateOneOf(flags.scope, "scope", ["global", "workspace", "all"] as const, {
    allowUndefined: true,
    caseInsensitive: true,
  });
  if (!scopeCheck.ok) {
    reportError(scopeCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: scopeCheck.details,
      hint: `Valid scopes: global, workspace, all`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const categoryCheck = validateNonEmptyString(flags.category, "category", {
    allowUndefined: true,
  });
  if (!categoryCheck.ok) {
    reportError(categoryCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: categoryCheck.details,
      hint: `Example: ${cli} top 10 --category security --json`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const normalizedFlags: TopFlags = {
    ...flags,
    ...(scopeCheck.value !== undefined ? { scope: scopeCheck.value } : {}),
    ...(categoryCheck.value !== undefined ? { category: categoryCheck.value } : {}),
  };

  const config = await loadConfig();
  const sources = await loadMergedPlaybookWithSources(config);
  const playbook = sources.playbook;

  let bullets = getActiveBullets(playbook);

  // Apply filters
  if (normalizedFlags.scope && normalizedFlags.scope !== "all") {
    bullets = bullets.filter((b) => b.scope === normalizedFlags.scope);
  }
  if (normalizedFlags.category) {
    const cat = normalizedFlags.category.toLowerCase();
    bullets = bullets.filter((b) => b.category?.toLowerCase() === cat);
  }

  // Calculate scores and rank
  const scored = bullets.map((b) => ({
    bullet: b,
    score: getEffectiveScore(b, config),
  }));

  // Sort by score descending
  scored.sort((a, b) => b.score - a.score);

  // Take top N
  const topN = scored.slice(0, validatedCount);
  const redact = await createRuleRedactor(topN.map(entry => entry.bullet), config, { repoRoot: sources.repoRoot });

  // Format output
  const ranked: RankedBullet[] = topN.map((s, i) => ({
    rank: i + 1,
    id: s.bullet.id,
    score: Number(s.score.toFixed(2)),
    content: redact(s.bullet.content),
    category: redact(s.bullet.category || "uncategorized"),
    ...ruleDisplayMetadata(s.bullet, redact, sources),
    maturity: s.bullet.maturity || "candidate",
    feedback: {
      helpful: s.bullet.helpfulCount || 0,
      harmful: s.bullet.harmfulCount || 0,
    },
    lastUsed: formatLastHelpful(s.bullet),
  }));

  if (flags.json) {
    printJsonResult(
      command,
      {
        count: ranked.length,
        filters: {
          scope: normalizedFlags.scope || "all",
          category: normalizedFlags.category ? redact(normalizedFlags.category) : null,
        },
        bullets: ranked,
      },
      { startedAtMs },
    );
    return;
  }

  // Human-readable output
  printTopBullets(ranked, {
    ...normalizedFlags,
    ...(normalizedFlags.category ? { category: redact(normalizedFlags.category) } : {}),
  });
}

function printTopBullets(bullets: RankedBullet[], flags: TopFlags): void {
  const style = getOutputStyle();
  const cli = getCliName();
  const maxWidth = Math.min(style.width, 84);
  const divider = chalk.dim(formatRule("─", { maxWidth }));
  const wrapWidth = Math.max(24, maxWidth - 6);

  if (bullets.length === 0) {
    console.log(chalk.yellow("No bullets found matching the criteria."));
    if (flags.scope || flags.category) {
      console.log(
        chalk.gray(`Filters: scope=${flags.scope || "all"}, category=${flags.category || "any"}`),
      );
    }
    return;
  }

  const filterDesc = [];
  if (flags.scope && flags.scope !== "all") filterDesc.push(`scope: ${flags.scope}`);
  if (flags.category) filterDesc.push(`category: ${flags.category}`);
  const filterStr = filterDesc.length > 0 ? ` • ${filterDesc.join(", ")}` : "";

  console.log(chalk.bold("TOP"));
  console.log(divider);
  console.log(chalk.dim(`Showing ${bullets.length} bullets${filterStr}`));
  console.log("");

  for (const b of bullets) {
    const maturityIcon = formatMaturityIcon(b.maturity);
    const maturityPrefix = maturityIcon ? `${maturityIcon} ` : "";
    const scoreColor =
      b.score >= 10
        ? chalk.green
        : b.score >= 5
          ? chalk.blue
          : b.score >= 0
            ? chalk.white
            : chalk.red;

    console.log(
      `${chalk.bold(`${b.rank}. [${b.id}]`)}${chalk.dim(
        ` • score ${scoreColor(b.score.toFixed(1))} • ${maturityPrefix}${b.maturity} • ${b.category}/${formatRuleScope(b)} • ${b.state}`,
      )}${b.isNegative ? chalk.yellow(" • pitfall to avoid") : ""}`,
    );

    for (const line of wrapText(b.content.trim().replace(/\s+/g, " "), wrapWidth)) {
      console.log(chalk.gray(`  ${line}`));
    }

    console.log(
      chalk.dim(
        `  Feedback: ${b.feedback.helpful}× helpful, ${b.feedback.harmful}× harmful • Last used: ${b.lastUsed}`,
      ),
    );
    console.log("");
  }

  console.log(
    chalk.gray(
      `${formatTipPrefix()}Use '${cli} playbook get <id>' to inspect, or '${cli} why <id>' for provenance.`,
    ),
  );
}
