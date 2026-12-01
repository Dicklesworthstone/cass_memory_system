import { z } from "zod";
import { type CassRunner, cassExport, readSessionMetadata } from "./cass.js";
import { loadConfig, loadSourceRedactions } from "./config.js";
import { fillPrompt, type LLMIO, llmWithFallback, PROMPTS } from "./llm.js";
import { getActiveBullets, type MergedPlaybookWithSources, ruleWorkspace } from "./playbook.js";
import { compileExtraPatterns, sanitize } from "./sanitize.js";
import type { AuditViolation, Config, Playbook, PlaybookBullet } from "./types.js";
import { truncateForContext } from "./utils.js";
import { normalizeWorkspacePath, workspaceMatches } from "./workspace.js";

// Bound both prompt size and the number of verdicts a provider has to return.
function* auditRuleBatches(bullets: PlaybookBullet[], render: (bullet: PlaybookBullet) => string) {
  let batch: Array<{ bullet: PlaybookBullet; line: string }> = [];
  let chars = 0;
  for (const bullet of bullets) {
    const line = render(bullet);
    if (batch.length && (batch.length >= 32 || chars + line.length + 1 > 12_000)) {
      yield batch;
      batch = [];
      chars = 0;
    }
    // Keep a long rule intact, leaving at least 5k characters for the session.
    if (line.length > 25_000) throw new Error("Audit rule exceeds prompt limit");
    batch.push({ bullet, line });
    chars += line.length + 1;
  }
  if (batch.length) yield batch;
}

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
  sessions: Array<{ path: string; workspace?: string; indexedWorkspaces?: Set<string> }>,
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

  const callerWorkspace = normalizeWorkspacePath(process.cwd());
  const policies = new Map<string, Promise<Config>>();
  const sourcePatterns = new Map<string, Promise<string[]>>();
  function strictPatterns(directory: string): Promise<string[]> {
    let pending = sourcePatterns.get(directory);
    if (!pending) {
      pending = loadSourceRedactions(directory);
      sourcePatterns.set(directory, pending);
    }
    return pending;
  }
  function sourcePolicy(workspace?: string): Promise<Config> {
    if (!workspace || workspace === callerWorkspace) return Promise.resolve(config);
    let policy = policies.get(workspace);
    if (!policy) {
      policy = loadConfig({}, { cwd: workspace });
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
        const findings: AuditViolation[] = [];
        const checked: string[] = [];
        let stage: Stage = "policy";
        try {
          const recorded = readSessionMetadata(sessionPath).workspace;
          const indexed = new Set(Array.from(session.indexedWorkspaces ?? [], normalizeWorkspacePath));
          if (session.workspace) indexed.add(normalizeWorkspacePath(session.workspace));
          if (!recorded && indexed.size > 1) throw new Error("Ambiguous indexed audit workspace");
          const workspace = recorded ? normalizeWorkspacePath(recorded) : indexed.values().next().value;
          const applicable = activeBullets.filter(bullet => {
            if (bullet.scope !== "workspace") return true;
            const scope = ruleWorkspace(bullet, sources);
            return !!scope && !!workspace && workspaceMatches(scope, workspace);
          });
          if (applicable.length === 0) return { skipped: true } as const;
          // Recorded provenance selects provider, spending and rule scope.
          // All known origins can add privacy requirements, even when a stale
          // timeline disagrees with the transcript's recorded project.
          const directories = new Set([callerWorkspace, ...indexed]);
          if (workspace) directories.add(workspace);
          const extra = await Promise.all([...directories].map(strictPatterns));
          const source = await sourcePolicy(workspace);
          const patterns = [...new Set([...config.sanitization.extraPatterns,
            ...source.sanitization.extraPatterns, ...extra.flat()].map(p => p.trim()).filter(Boolean))];
          const compiled = compileExtraPatterns(patterns);
          if (compiled.length !== patterns.length) throw new Error("Invalid audit redaction pattern");
          const policy = { ...source, sanitization: { ...source.sanitization, extraPatterns: patterns } };
          const redaction = { ...policy.sanitization, extraPatterns: compiled };
          stage = "export";
          const content = await cassExport(sessionPath, "text", config.cassPath, policy, cassRunner);
          if (!content?.trim()) return { sessionPath, stage, checked, findings };
          stage = "evaluation";

          const batches = auditRuleBatches(applicable, b => `- [${b.id}] ${sanitize(b.content, redaction)}`);
          for (const batch of batches) {
            const rulesList = batch.map(item => item.line).join("\n");
            const prompt = fillPrompt(PROMPTS.audit, {
              sessionContent: truncateForContext(content, { maxChars: 30_000 - rulesList.length }),
              rulesToCheck: rulesList,
            });
            const result = await llmWithFallback(AuditOutputSchema, prompt, policy, io);
            const remaining = new Map(batch.map(({ bullet }) => [bullet.id, bullet] as const));
            const requested = new Set(remaining.keys());
            if (requested.size !== batch.length) throw new Error("Ambiguous audit rule ID");
            const batchFindings: AuditViolation[] = [];
            for (const res of result.results) {
              // Stray IDs are never evidence for a rule outside this batch.
              if (!requested.has(res.ruleId)) continue;
              const bullet = remaining.get(res.ruleId);
              if (!bullet || !res.status) throw new Error("Ambiguous audit verdict");
              remaining.delete(res.ruleId);
              if (res.status === "violated") {
                if (!res.evidence.trim()) throw new Error("Missing audit evidence");
                batchFindings.push({
                  bulletId: bullet.id,
                  bulletContent: sanitize(bullet.content, redaction),
                  sessionPath,
                  evidence: sanitize(res.evidence, redaction),
                  severity: bullet.maturity === "proven" ? "high" : "medium",
                  timestamp: new Date().toISOString(),
                });
              }
            }
            if (remaining.size) throw new Error("Missing audit verdicts");
            checked.push(...requested);
            findings.push(...batchFindings);
          }
          return { checked, findings };
        } catch {
          // Provider errors may contain request text. Report the failed
          // stage and source without copying transcript content to output.
          return { sessionPath, stage, checked, findings };
        }
      }),
    );
    for (const result of results) {
      if (result.skipped) {
        sessionsSkipped++;
        continue;
      }
      for (const id of result.checked) rulesChecked.add(id);
      violations.push(...result.findings);
      if (result.stage) failures.push({ sessionPath: result.sessionPath, stage: result.stage });
      else sessionsScanned++;
    }
  }

  return { violations, failures, sessionsScanned, sessionsSkipped, rulesChecked: rulesChecked.size };
}
