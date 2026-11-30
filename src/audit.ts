import { z } from "zod";
import { type CassRunner, cassExport, readSessionMetadata } from "./cass.js";
import { loadConfig } from "./config.js";
import { fillPrompt, type LLMIO, llmWithFallback, PROMPTS } from "./llm.js";
import { getActiveBullets, type MergedPlaybookWithSources, ruleWorkspace } from "./playbook.js";
import { compileExtraPatterns, sanitize } from "./sanitize.js";
import type { AuditViolation, Config, Playbook } from "./types.js";
import { truncateForContext, warn } from "./utils.js";
import { normalizeWorkspacePath, workspaceMatches } from "./workspace.js";

export async function scanSessionsForViolations(
  sessions: string[],
  playbook: Playbook,
  config: Config,
  io?: LLMIO,
  cassRunner?: CassRunner,
): Promise<AuditViolation[]> {
  return (await auditSessions(sessions.map(path => ({ path })), playbook, config, io, cassRunner)).violations;
}

export async function auditSessions(
  sessions: Array<{ path: string; workspace?: string }>,
  playbook: Playbook,
  config: Config,
  io?: LLMIO,
  cassRunner?: CassRunner,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
) {
  const violations: AuditViolation[] = [];
  type Stage = "policy" | "export" | "evaluation";
  const failures: Array<{ sessionPath: string; stage: Stage }> = [];
  const rulesChecked = new Set<string>();
  let sessionsScanned = 0;
  let sessionsSkipped = 0;
  // Use getActiveBullets for consistent filtering (includes maturity !== "deprecated")
  const activeBullets = getActiveBullets(playbook);

  const CONCURRENCY = 3;
  // OpenAI strict-mode schema requirements (issue #44):
  //   - every property must appear in the `required` array
  //   - optional fields must use a null union (`.nullable()`, not `.optional()`)
  //   - every object must set `additionalProperties: false` (via `.strict()`)
  // Violating any of these yields HTTP 400 on OpenAI-compatible gateways that
  // enforce the documented strict semantics.
  const AuditOutputSchema = z
    .object({
      results: z.array(
        z
          .object({
            ruleId: z.string(),
            status: z.enum(["followed", "violated", "not_applicable"]).nullable(),
            evidence: z.string(),
          })
          .strict(),
      ),
      summary: z.string().nullable(),
    })
    .strict();

  // Warn if rule count is high
  if (activeBullets.length > 100) {
    warn(
      `Audit running with ${activeBullets.length} rules. This may exceed context limits or degrade performance.`,
    );
  }

  const callerWorkspace = normalizeWorkspacePath(process.cwd());
  const policies = new Map<string, Promise<Config>>();
  function sourcePolicy(workspace?: string): Promise<Config> {
    if (!workspace || workspace === callerWorkspace) return Promise.resolve(config);
    let policy = policies.get(workspace);
    if (!policy) {
      policy = loadConfig({}, { cwd: workspace }).then(source => ({
        ...source,
        sanitization: {
          ...source.sanitization,
          extraPatterns: [...new Set([...config.sanitization.extraPatterns, ...source.sanitization.extraPatterns])],
        },
      }));
      policies.set(workspace, policy);
    }
    return policy;
  }

  // Simple concurrency batching
  for (let i = 0; i < sessions.length; i += CONCURRENCY) {
    const chunk = sessions.slice(i, i + CONCURRENCY);

    const results = await Promise.all(
      chunk.map(async (session) => {
        const sessionPath = session.path;
        let stage: Stage = "policy";
        try {
          const recordedWorkspace = readSessionMetadata(sessionPath).workspace || session.workspace;
          const workspace = recordedWorkspace ? normalizeWorkspacePath(recordedWorkspace) : undefined;
          const applicable = activeBullets.filter(bullet => {
            if (bullet.scope !== "workspace") return true;
            const scope = ruleWorkspace(bullet, sources);
            return !!scope && !!workspace && workspaceMatches(scope, workspace);
          });
          if (applicable.length === 0) return { skipped: true } as const;
          const policy = await sourcePolicy(workspace);
          const redaction = { ...policy.sanitization, extraPatterns: compileExtraPatterns(policy.sanitization.extraPatterns) };
          const rulesList = applicable.map(b => `- [${b.id}] ${sanitize(b.content, redaction)}`).join("\n");
          stage = "export";
          const content = await cassExport(sessionPath, "text", config.cassPath, policy, cassRunner);
          if (!content?.trim()) return { sessionPath, stage } as const;
          stage = "evaluation";

          // Truncate session content to ensure rules fit
          // Reserve 10k chars for rules + overhead if possible
          const maxContentChars = Math.max(5000, 30000 - rulesList.length);
          const safeContent = truncateForContext(content, { maxChars: maxContentChars });

          const prompt = fillPrompt(PROMPTS.audit, {
            sessionContent: safeContent,
            rulesToCheck: rulesList,
          });

          // Use fallback for resilience
          const result = await llmWithFallback(AuditOutputSchema, prompt, policy, io);

          const findings: AuditViolation[] = [];
          for (const res of result.results) {
            if (res.status === "violated") {
              const bullet = applicable.find((b) => b.id === res.ruleId);
              if (bullet) {
                findings.push({
                  bulletId: bullet.id,
                  bulletContent: sanitize(bullet.content, redaction),
                  sessionPath,
                  evidence: sanitize(res.evidence, redaction),
                  severity: bullet.maturity === "proven" ? "high" : "medium",
                  timestamp: new Date().toISOString(),
                });
              }
            }
          }
          return { findings, applicable };
        } catch {
          // Provider errors may contain request text. Report the failed
          // stage and source without copying transcript content to output.
          return { sessionPath, stage };
        }
      }),
    );
    for (const result of results) {
      if (result.skipped) {
        sessionsSkipped++;
      } else if (result.findings) {
        sessionsScanned++;
        for (const bullet of result.applicable) rulesChecked.add(bullet.id);
        violations.push(...result.findings);
      } else {
        failures.push({ sessionPath: result.sessionPath, stage: result.stage });
      }
    }
  }

  return { violations, failures, sessionsScanned, sessionsSkipped, rulesChecked: rulesChecked.size };
}
