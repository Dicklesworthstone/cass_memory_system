import chalk from "chalk";
import { lstat, readFile } from "node:fs/promises";
import { withLock } from "../lock.js";
import { loadConfig } from "../config.js";
import { icon } from "../output.js";
import { exportToAgentsMd, exportToClaudeMd, getActiveBullets, loadMergedPlaybookWithSources, omitPrivateValidationHistory } from "../playbook.js";
import { createRuleRedactor, projectPlaybookForExport, RuleExportPrivacyError } from "../rule-privacy.js";
import {
  bulletAppliesToNamedScopes, bulletAppliesToWorkspace, type NamedScopeFilters,
  parseNamedScopeFilters, resolveWorkspaceFilter,
} from "./context.js";
import { ErrorCode } from "../types.js";
import {
  atomicWrite,
  expandPath,
  fileExists,
  getCliName,
  printJsonResult,
  reportError,
  validateNonEmptyString,
  validateOneOf,
  validatePositiveInt,
  warn,
} from "../utils.js";

const sectionStart = "<!-- BEGIN cass-memory playbook -->";
const sectionEnd = "<!-- END cass-memory playbook -->";

class ProjectSectionError extends Error {}

/** A marker in a fenced example is documentation, not a section boundary. */
function insideFence(text: string): boolean {
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const [, run, rest] = match;
    if (!fence) {
      if (run[0] !== "`" || !rest.includes("`")) fence = run;
    } else if (run.startsWith(fence) && !rest.trim()) {
      fence = "";
    }
  }
  return Boolean(fence);
}

function updateSection(existing: string, generated: string): string {
  if (generated.includes(sectionStart) || generated.includes(sectionEnd)) {
    throw new ProjectSectionError("Generated instructions contain a reserved cass-memory section marker.");
  }
  const eol = existing.match(/\r?\n/)?.[0] ?? "\n";
  const block = [sectionStart, generated.trimEnd(), sectionEnd].join("\n").replace(/\r?\n/g, eol);
  const bom = existing.startsWith("\uFEFF") ? "\uFEFF" : "";
  const document = existing.slice(bom.length);
  const start = document.indexOf(sectionStart);
  const end = document.indexOf(sectionEnd);
  if (start === -1 && end === -1) {
    if (insideFence(document)) throw new ProjectSectionError("Cannot append a section inside an open Markdown fence.");
    const separator = !document ? "" : document.endsWith("\n") ? eol : eol + eol;
    return existing + separator + block + eol;
  }
  const standalone = (offset: number, marker: string) => {
    const after = document.slice(offset + marker.length);
    return (offset === 0 || document[offset - 1] === "\n") && (!after || /^\r?\n/.test(after));
  };
  if (start < 0 || end < start || document.lastIndexOf(sectionStart) !== start
    || document.lastIndexOf(sectionEnd) !== end || !standalone(start, sectionStart)
    || !standalone(end, sectionEnd) || insideFence(document.slice(0, start))) {
    throw new ProjectSectionError("Expected one ordered pair of standalone cass-memory section markers outside fenced examples.");
  }
  return bom + document.slice(0, start) + block + document.slice(end + sectionEnd.length);
}

async function writeSection(file: string, generated: string): Promise<number> {
  const target = expandPath(file);
  return withLock(target, async () => {
    const stat = await lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return undefined;
    });
    if (stat && !stat.isFile()) throw new ProjectSectionError("Section output must be a regular file.");
    const data = stat ? await readFile(target) : Buffer.alloc(0);
    let existing: string;
    try {
      existing = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
      throw new ProjectSectionError("Section output must contain valid UTF-8 text.");
    }
    const updated = updateSection(existing, generated);
    if (updated === existing) return 0;
    await atomicWrite(target, updated, stat && (stat.mode & 0o777));
    return Buffer.byteLength(updated);
  });
}

export async function projectCommand(flags: NamedScopeFilters & {
  workspace?: string;
  output?: string;
  force?: boolean;
  section?: boolean;
  format?: string;
  perCategory?: number;
  top?: number;
  showCounts?: boolean;
  json?: boolean;
}) {
  const startedAtMs = Date.now();
  const command = "project";
  const cli = getCliName();

  const allowedFormats = [
    "agents.md",
    "agents",
    "claude.md",
    "claude",
    "raw",
    "json",
    "yaml",
  ] as const;
  const formatCheck = validateOneOf(flags.format, "format", allowedFormats, {
    allowUndefined: true,
    caseInsensitive: true,
  });
  if (!formatCheck.ok) {
    reportError(formatCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: formatCheck.details,
      hint: `Valid formats: ${allowedFormats.join(", ")}`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const perCategoryCheck = validatePositiveInt(flags.perCategory, "per-category", {
    min: 1,
    allowUndefined: true,
  });
  if (!perCategoryCheck.ok) {
    reportError(perCategoryCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: perCategoryCheck.details,
      hint: `Example: ${cli} project --per-category 5 --format agents.md`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  const topCheck = validatePositiveInt(flags.top, "top", { min: 1, allowUndefined: true });
  if (!topCheck.ok) {
    reportError(topCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: topCheck.details,
      hint: `Example: ${cli} project --per-category 5 --format agents.md`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  if (topCheck.value !== undefined) {
    if (perCategoryCheck.value !== undefined) {
      warn("[project] Ignoring deprecated --top because --per-category was also provided.");
    } else {
      warn("[project] --top is deprecated; use --per-category.");
    }
  }

  const outputCheck = validateNonEmptyString(flags.output, "output", { allowUndefined: true });
  if (!outputCheck.ok) {
    reportError(outputCheck.message, {
      code: ErrorCode.INVALID_INPUT,
      details: outputCheck.details,
      hint: `Example: ${cli} project --output AGENTS.md`,
      json: flags.json,
      command,
      startedAtMs,
    });
    return;
  }

  if (flags.section && (!outputCheck.value || flags.force || ["raw", "json", "yaml"].includes(formatCheck.value ?? ""))) {
    reportError("--section requires --output and an agent instruction format, and cannot be combined with --force.", {
      code: ErrorCode.INVALID_INPUT, json: flags.json, command, startedAtMs,
    });
    return;
  }

  let namedScopes: NamedScopeFilters;
  const selectedWorkspace = validateNonEmptyString(flags.workspace, "workspace", { allowUndefined: true, trim: true });
  try {
    if (!selectedWorkspace.ok) throw new Error(selectedWorkspace.message);
    namedScopes = parseNamedScopeFilters(flags);
  } catch (err) {
    reportError(err instanceof Error ? err : String(err), {
      code: ErrorCode.INVALID_INPUT, json: flags.json, command, startedAtMs,
    });
    return;
  }

  try {
    const workspace = resolveWorkspaceFilter(selectedWorkspace.value);
    const config = await loadConfig({}, { cwd: workspace });
    const format = formatCheck.value;
    const rawFormat = format === "raw" || format === "json" || format === "yaml";
    const sources = await loadMergedPlaybookWithSources(config, { cwd: workspace,
      ...(!rawFormat ? { semanticBlocks: {
        applies: (bullet, loaded) => bulletAppliesToWorkspace(bullet, workspace, loaded)
          && bulletAppliesToNamedScopes(bullet, namedScopes),
      } } : {}),
    });
    // Unfiltered raw exports preserve the complete rule inventory. Private
    // validation excerpts remain available through source-aware why output.
    const filterWorkspace = !rawFormat || selectedWorkspace.value !== undefined;
    const selected = {
      ...sources.playbook,
      bullets: sources.playbook.bullets.filter((b) =>
        (!filterWorkspace || bulletAppliesToWorkspace(b, workspace, sources))
        && bulletAppliesToNamedScopes(b, namedScopes)),
    };
    // Agent instructions are a current-policy display. Resolve provenance
    // before removing private validation records, and redact fields only when
    // rendering so category grouping, ranking and feedback IDs stay exact.
    // Structured transfers retain exact definitions and receipts. Stop before
    // publication when the current policy would require changing their meaning.
    const redact = rawFormat ? undefined : await createRuleRedactor(getActiveBullets(selected), config, {
      workspace, repoRoot: sources.repoRoot,
    });
    const playbook = rawFormat
      ? await projectPlaybookForExport(selected, config, { workspace, repoRoot: sources.repoRoot })
      : { ...selected, bullets: selected.bullets.map(omitPrivateValidationHistory) };
    const showCounts = flags.showCounts !== false; // default true

    const topN = perCategoryCheck.value ?? topCheck.value;

    let output = "";

    switch (format) {
      case "raw":
      case "json":
        output = JSON.stringify(playbook, null, 2);
        break;
      case "yaml": {
        const yaml = await import("yaml");
        output = yaml.stringify(playbook);
        break;
      }
      case "claude.md":
      case "claude":
        output = exportToClaudeMd(playbook, config, {
          topN,
          showCounts,
          redact,
        });
        break;
      case "agents.md":
      case "agents":
      default:
        output = exportToAgentsMd(playbook, config, {
          section: flags.section,
          topN,
          showCounts,
          redact,
        });
        break;
    }

    if (outputCheck.value) {
      const outputPath = outputCheck.value;

      if (!flags.section && !flags.force && (await fileExists(outputPath))) {
        const quotedPath = JSON.stringify(outputPath);
        reportError(`Refusing to overwrite existing file: ${outputPath}`, {
          code: ErrorCode.ALREADY_EXISTS,
          hint: `Re-run with: ${cli} project --output ${quotedPath} --force`,
          details: { outputPath },
          json: flags.json,
          command,
          startedAtMs,
        });
        return;
      }

      let bytesWritten: number;
      if (flags.section) {
        bytesWritten = await writeSection(outputPath, output);
      } else {
        await atomicWrite(outputPath, output);
        bytesWritten = Buffer.byteLength(output);
      }
      if (flags.json) {
        printJsonResult(
          command,
          {
            outputPath,
            format: format ?? "agents.md",
            bytesWritten,
            ...(sources.blockWarnings.length > 0 ? { warnings: sources.blockWarnings } : {}),
          },
          { startedAtMs },
        );
      } else {
        console.log(chalk.green(`${icon("success")} Exported to ${outputPath}`));
      }
      return;
    }

    if (flags.json) {
      printJsonResult(command, { format: format ?? "agents.md", content: output,
        ...(sources.blockWarnings.length > 0 ? { warnings: sources.blockWarnings } : {}),
      }, { startedAtMs });
    } else {
      console.log(output);
    }
  } catch (err: any) {
    reportError(err instanceof Error ? err : String(err), {
      code: err instanceof ProjectSectionError ? ErrorCode.INVALID_INPUT
        : err instanceof RuleExportPrivacyError ? ErrorCode.VALIDATION_FAILED : ErrorCode.INTERNAL_ERROR,
      json: flags.json,
      command,
      startedAtMs,
    });
  }
}
