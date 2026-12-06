import { z } from "zod";
import { type CassRunner, cassExport, cassExportRecordSnapshot, extractSessionWorkspace, formatSessionRecords, resolveAuditWorkspace } from "./cass.js";
import { loadConfig, loadSourceRedactions } from "./config.js";
import { configuredProviderAvailable, fillPrompt, getValidationScopeIssue, type LLMIO, llmWithFallback, PROMPTS, resolveEffectiveLLMConfig } from "./llm.js";
import { getActiveBullets, isAntiPattern, loadMergedPlaybookWithSources, type MergedPlaybookWithSources, ruleWorkspace } from "./playbook.js";
import { resolveRuleSanitization } from "./rule-privacy.js";
import { compileExtraPatterns, sanitize } from "./sanitize.js";
import type { AuditViolation, Config, Playbook, PlaybookBullet } from "./types.js";
import { parseRemoteSessionReference, truncateForContext, withoutRawDiagnostics } from "./utils.js";
import { normalizeWorkspacePath, resolveCheckoutRoot, workspaceMatches } from "./workspace.js";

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

/** Match quotes against source text, allowing formatting-only whitespace differences. */
function normalizeAuditEvidence(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function groundAuditEvidence(evidence: string, original: string, supplied: string): string | undefined {
  const text = normalizeAuditEvidence(evidence);
  // A provider can wrap a verbatim quote, but cannot add its own explanation,
  // splice omitted transcript regions, or cite the rule definition as evidence.
  const quotes = text.startsWith('"') && text.endsWith('"')
    ? [text, text.slice(1, -1).trim()] : [text];
  return quotes.find(quote => quote.length > 0 && original.includes(quote) && supplied.includes(quote));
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
  playbook: Playbook | null,
  config: Config,
  io?: LLMIO,
  cassRunner?: CassRunner,
  sources?: Pick<MergedPlaybookWithSources, "repoRoot" | "repoBulletIds">,
  workspaceFilter?: string,
) {
  const violations: AuditViolation[] = [];
  type Stage = "policy" | "export" | "provider" | "evaluation";
  const failures: Array<{ sessionPath: string; stage: Stage }> = [];
  const rulesChecked = new Set<string>();
  let sessionsScanned = 0;
  let sessionsSkipped = 0;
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
  const contexts = new Map<string | undefined, ReturnType<typeof loadContext>>();
  const sourcePatterns = new Map<string, Promise<string[]>>();
  function strictPatterns(directory: string): Promise<string[]> {
    let pending = sourcePatterns.get(directory);
    if (!pending) {
      pending = loadSourceRedactions(directory).then(patterns => {
        if (compileExtraPatterns(patterns).length !== patterns.length) throw new Error("Invalid audit redaction pattern");
        return patterns;
      });
      sourcePatterns.set(directory, pending);
    }
    return pending;
  }
  async function loadContext(workspace?: string) {
    // Archived sessions can name a subdirectory that has since been removed.
    const cwd = workspace && resolveCheckoutRoot(workspace);
    const source = !workspace || workspace === (workspaceFilter ?? callerWorkspace)
      ? config : await loadConfig({}, { cwd });
    const snapshot = playbook ? { playbook, owners: sources }
      : await loadMergedPlaybookWithSources(source, { cwd, globalOnly: !workspace })
        .then(merged => ({ playbook: merged.playbook, owners: merged }));
    const owners = snapshot.owners;
    const applicable = getActiveBullets(snapshot.playbook).filter(bullet => {
      const scope = ruleWorkspace(bullet, owners);
      if (getValidationScopeIssue({ ...bullet, workspace: scope })) throw new Error("Audit rule applicability is incomplete");
      return bullet.scope !== "workspace" || (!!scope && !!workspace && workspaceMatches(scope, workspace));
    });
    if (new Set(applicable.map(bullet => bullet.id)).size !== applicable.length) throw new Error("Ambiguous audit rule ID");
    const rulePolicy = await resolveRuleSanitization(applicable, source, { repoRoot: owners?.repoRoot, workspace });
    return { source, applicable, owners, rulePolicy };
  }
  function contextFor(workspace?: string) {
    let context = contexts.get(workspace);
    if (!context) {
      context = loadContext(workspace);
      contexts.set(workspace, context);
    }
    return context;
  }

  // Simple concurrency batching
  for (let i = 0; i < sessions.length; i += CONCURRENCY) {
    const chunk = sessions.slice(i, i + CONCURRENCY);

    const results = await Promise.all(
      chunk.map((session, index) => withoutRawDiagnostics(async () => {
        const sessionPath = session.path;
        let displayPath = `[session ${i + index + 1}]`;
        const findings: AuditViolation[] = [];
        const checked: string[] = [];
        let stage: Stage = "policy";
        try {
          const reported = new Set(session.indexedWorkspaces);
          if (session.workspace) reported.add(session.workspace);
          const provenance = resolveAuditWorkspace(sessionPath, reported, workspaceFilter);
          if (!provenance) return { skipped: true } as const;
          // Verify known policies before touching transcript content. An export
          // can identify a project the timeline omitted or misattributed.
          let context = await contextFor(provenance.workspace);
          const directories = new Set([callerWorkspace, ...provenance.indexed]);
          if (provenance.workspace) directories.add(provenance.workspace);
          const extra = (await Promise.all([...directories].map(strictPatterns))).flat();
          stage = "export";
          const snapshot = await cassExportRecordSnapshot(sessionPath, config.cassPath, cassRunner,
            config.cassExportTimeoutSeconds, config);
          if (snapshot.malformedLines) throw new Error("Incomplete audit transcript");
          stage = "policy";
          if (!parseRemoteSessionReference(sessionPath)) {
            const exported = [snapshot.metadata?.workspace, extractSessionWorkspace(snapshot.records ?? [])]
              .filter((dir): dir is string => !!dir).map(normalizeWorkspacePath);
            if (workspaceFilter && exported.some(dir => !workspaceMatches(workspaceFilter, dir))) return { skipped: true } as const;
            let recorded = provenance.recorded;
            for (const dir of exported) {
              if (recorded && !workspaceMatches(recorded, dir) && !workspaceMatches(dir, recorded)) {
                throw new Error("Conflicting recorded audit workspaces");
              }
              extra.push(...await strictPatterns(dir));
              if (!recorded || workspaceMatches(recorded, dir)) recorded = dir;
            }
            if (recorded && recorded !== provenance.workspace) context = await contextFor(recorded);
          }
          const { source, owners, applicable, rulePolicy } = context;
          if (!applicable.length) return { skipped: true } as const;
          const patterns = [...new Set([...config.sanitization.extraPatterns,
            ...rulePolicy.extraPatterns, ...extra].map(p => p.trim()).filter(Boolean))];
          const compiled = compileExtraPatterns(patterns);
          if (compiled.length !== patterns.length) throw new Error("Invalid audit redaction pattern");
          const policy = { ...source, sanitization: { ...source.sanitization, extraPatterns: patterns } };
          const redaction = { ...policy.sanitization, extraPatterns: compiled };
          displayPath = sanitize(sessionPath, redaction);
          if (!configuredProviderAvailable(resolveEffectiveLLMConfig(source))) {
            return { sessionPath: displayPath, stage: "provider", checked, findings } as const;
          }
          stage = "export";
          const structured = snapshot.records && formatSessionRecords(snapshot.records, policy, { includeToolEvidence: true });
          const content = structured || await cassExport(sessionPath, "text", config.cassPath, policy, cassRunner, "learning");
          if (!content?.trim()) return { sessionPath: displayPath, stage, checked, findings };
          stage = "evaluation";

          const originalEvidence = normalizeAuditEvidence(content);
          // Validate every applicable definition before sending any transcript to a provider.
          const batches = Array.from(auditRuleBatches(applicable, bullet => {
            const scopeValue = bullet.scope === "workspace"
              ? ruleWorkspace(bullet, owners)
              : bullet.scope === "global" ? undefined : bullet.scopeKey!.trim();
            if (sanitize(bullet.id, redaction) !== bullet.id ||
                (scopeValue && sanitize(scopeValue, redaction) !== scopeValue)) {
              throw new Error("Audit rule identity or applicability contains protected text");
            }
            const applicability = bullet.scope === "workspace"
              ? { scope: bullet.scope, workspace: scopeValue }
              : bullet.scope === "global" ? { scope: bullet.scope }
              : { scope: bullet.scope, scopeKey: scopeValue };
            const definition = JSON.stringify({
              content: sanitize(bullet.content, redaction),
              semanticRole: isAntiPattern(bullet) ? "pitfall" : "instruction",
              applicability,
            }).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
            return "- [" + bullet.id + "] " + definition;
          }));
          for (const batch of batches) {
            const rulesList = batch.map(item => item.line).join("\n");
            const sessionContent = truncateForContext(content, { maxChars: 30_000 - rulesList.length });
            const suppliedEvidence = normalizeAuditEvidence(sessionContent);
            const prompt = fillPrompt(PROMPTS.audit, {
              sessionContent,
              rulesToCheck: rulesList,
            });
            const result = await llmWithFallback(AuditOutputSchema, prompt, policy, io);
            const remaining = new Map(batch.map(({ bullet }) => [bullet.id, bullet] as const));
            const requested = new Set(remaining.keys());
            const batchFindings: AuditViolation[] = [];
            for (const res of result.results) {
              // Stray IDs are never evidence for a rule outside this batch.
              if (!requested.has(res.ruleId)) continue;
              const bullet = remaining.get(res.ruleId);
              if (!bullet || !res.status) throw new Error("Ambiguous audit verdict");
              remaining.delete(res.ruleId);
              const evidence = res.status === "not_applicable" ? undefined
                : groundAuditEvidence(res.evidence, originalEvidence, suppliedEvidence);
              if (res.status !== "not_applicable" && evidence === undefined) {
                throw new Error("Audit verdict is not grounded in the supplied transcript");
              }
              if (res.status === "violated") {
                batchFindings.push({
                  bulletId: bullet.id,
                  bulletContent: sanitize(bullet.content, redaction),
                  sessionPath: displayPath,
                  evidence: sanitize(evidence!, redaction),
                  severity: bullet.maturity === "proven" ? "high" : "medium",
                  timestamp: new Date().toISOString(),
                });
              }
            }
            if (remaining.size) throw new Error("Missing audit verdicts");
            for (const id of requested) {
              checked.push(JSON.stringify([owners?.repoBulletIds.has(id) ? owners.repoRoot : null, id]));
            }
            findings.push(...batchFindings);
          }
          return { checked, findings };
        } catch {
          // Provider errors may contain request text. Report the failed
          // stage and source without copying transcript content to output.
          return { sessionPath: displayPath, stage, checked, findings };
        }
      })),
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
