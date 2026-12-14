/**
 * E2E Tests for CLI forget command - Deprecate rules with reason
 *
 * Tests the `cm forget` command which:
 * - Deprecates a bullet with a required reason
 * - Optionally inverts the rule to an anti-pattern
 * - Logs to blocked.log for audit trail
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { forgetCommand } from "../src/commands/forget.js";
import { findBullet, getActiveBullets, loadMergedPlaybook, loadPlaybook, savePlaybook } from "../src/playbook.js";
import { createE2ELogger } from "./helpers/e2e-logger.js";
import { createTestBullet, createTestConfig, createTestDiary, createTestPlaybook, createTestValidationRecord } from "./helpers/factories.js";
import { withTempCassHome } from "./helpers/temp.js";

// Helper to capture console output
function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args: any[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: any[]) => {
    errors.push(args.map(String).join(" "));
  };

  return {
    logs,
    errors,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

describe("E2E: CLI revise command", () => {
  it("previews, applies, and retries a scoped revision while preserving the original evidence", async () => {
    await withTempCassHome(async env => {
      const repo = path.join(env.home, "selected-project");
      const repoDir = path.join(repo, ".cass");
      const repoPlaybookPath = path.join(repoDir, "playbook.yaml");
      await fs.mkdir(repoDir, { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", repo]).exitCode).toBe(0);
      const content = "Run database migrations with scripts/migrate.sh before starting the service.";
      const replacement = "Run database migrations with make migrate before starting the service.";
      const reason = "The project moved migrations to the Makefile.";
      const sourceSession = path.join(env.home, "migration-session.jsonl");
      await fs.writeFile(sourceSession, JSON.stringify({
        role: "user", cwd: repo, content: "The migration completed using scripts/migrate.sh.",
      }) + "\n");
      const record = createTestValidationRecord({
        sourceSession, sourceDiaryId: "", sourceWorkspace: repo,
        rule: { content, scope: "workspace", workspace: repo, kind: "workflow_rule", type: "rule", isNegative: false },
        evidence: [{ sessionPath: sourceSession, lineNumber: 1,
          snippet: "The migration completed using scripts/migrate.sh.", supports: true, confidence: 0.9 }],
      });
      const original = createTestBullet({
        id: "b-cli-revision", content, category: "database", scope: "workspace", workspace: repo,
        state: "active", maturity: "established", pinned: true, helpfulCount: 1,
        sourceSessions: [sourceSession], sourceAgents: ["codex"],
        feedbackEvents: [{ type: "helpful", timestamp: record.validatedAt, sessionPath: sourceSession,
          context: "The original migration command completed successfully." }],
        validationHistory: [record], lastValidatedAt: record.validatedAt,
        creationEvidenceKeys: ["te1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
      });
      const config = createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        semanticSearchEnabled: false, embeddingModel: "none", cassPath: "cm-revise-test-missing-cass",
      });
      await fs.writeFile(env.configPath, JSON.stringify(config));
      await savePlaybook(createTestPlaybook([original]), repoPlaybookPath);
      await savePlaybook(createTestPlaybook([createTestBullet({
        id: original.id, content: "Keep the global project setup guidance unchanged.",
      })]), env.playbookPath);
      const originalBytes = await fs.readFile(repoPlaybookPath, "utf8");
      const globalBytes = await fs.readFile(env.playbookPath, "utf8");
      const originalFiles = (await fs.readdir(repoDir)).sort();
      const globalFiles = (await fs.readdir(env.cassMemoryDir)).sort();
      const run = (extra: string[] = []) => Bun.spawnSync([
        process.execPath, path.join(import.meta.dir, "../src/cm.ts"), "revise", original.id, replacement,
        "--expected-content", content, "--reason", reason, "--workspace", repo, "--json", ...extra,
      ], { cwd: env.home });

      const preview = run(["--dry-run"]);
      expect(preview.exitCode).toBe(0);
      const previewOutput = JSON.parse(preview.stdout.toString());
      expect(previewOutput).toMatchObject({ success: true, command: "revise", data: {
        bulletId: original.id, action: "revised", target: "repo", dryRun: true, changed: false, wouldChange: true,
      } });
      expect(previewOutput.data.successorId).toBeTypeOf("string");
      expect(await fs.readFile(repoPlaybookPath, "utf8")).toBe(originalBytes);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalBytes);
      expect((await fs.readdir(repoDir)).sort()).toEqual(originalFiles);
      expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(globalFiles);

      const applied = run();
      expect(applied.exitCode).toBe(0);
      const appliedOutput = JSON.parse(applied.stdout.toString());
      expect(appliedOutput).toMatchObject({ success: true, command: "revise", data: {
        bulletId: original.id, action: "revised", target: "repo", dryRun: false, changed: true,
        successorId: previewOutput.data.successorId,
      } });
      const successorId = appliedOutput.data.successorId;
      expect(successorId).not.toBe(original.id);
      const revisedBytes = await fs.readFile(repoPlaybookPath, "utf8");
      const stored = await loadPlaybook(repoPlaybookPath);
      expect(stored.bullets).toHaveLength(2);
      expect(findBullet(stored, original.id)).toMatchObject({
        content, scope: original.scope, workspace: repo, category: original.category,
        deprecated: true, state: "retired", maturity: "deprecated", pinned: true,
        deprecationReason: reason, replacedBy: successorId,
        helpfulCount: original.helpfulCount, harmfulCount: original.harmfulCount,
        feedbackEvents: original.feedbackEvents, validationHistory: original.validationHistory,
        sourceSessions: original.sourceSessions, sourceAgents: original.sourceAgents,
        lastValidatedAt: original.lastValidatedAt, creationEvidenceKeys: original.creationEvidenceKeys,
      });
      const successor = findBullet(stored, successorId)!;
      expect(successor).toMatchObject({
        content: replacement, category: original.category, scope: original.scope, workspace: repo,
        source: "manual", state: "draft", maturity: "candidate", pinned: false, deprecated: false,
        helpfulCount: 0, harmfulCount: 0, feedbackEvents: [],
      });
      expect(successor.lastValidatedAt).toBeUndefined();
      expect(successor.feedbackInversion).toBeUndefined();
      expect(successor.creationEvidenceKeys).toBeUndefined();
      expect(successor.validationHistory?.some(observation => observation.method === "history")).toBe(false);
      expect(getActiveBullets(await loadMergedPlaybook(config, { cwd: repo })).map(bullet => bullet.id))
        .toEqual([successorId]);

      const retry = run();
      expect(retry.exitCode).toBe(0);
      expect(JSON.parse(retry.stdout.toString())).toMatchObject({ success: true, command: "revise", data: {
        bulletId: original.id, action: "revised", successorId, target: "repo", dryRun: false, changed: false,
      } });
      expect(await fs.readFile(repoPlaybookPath, "utf8")).toBe(revisedBytes);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(globalBytes);
      await expect(fs.stat(path.join(repoDir, "blocked.log"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(env.cassMemoryDir, "blocked.log"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  }, 60000);

  it("requires the observed instruction and revision reason before changing memory", async () => {
    await withTempCassHome(async env => {
      const original = createTestBullet({ id: "b-cli-revision-required", content: "Run migrations with scripts/migrate.sh." });
      await fs.writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, diaryDir: env.diaryDir,
        semanticSearchEnabled: false, embeddingModel: "none", cassPath: "cm-revise-test-missing-cass",
      })));
      await savePlaybook(createTestPlaybook([original]), env.playbookPath);
      const before = await fs.readFile(env.playbookPath, "utf8");
      const files = (await fs.readdir(env.cassMemoryDir)).sort();
      const requests = [
        { flags: ["--reason", "The entrypoint changed."], missing: "expected" },
        { flags: ["--expected-content", original.content], missing: "reason" },
      ];
      for (const request of requests) {
        const result = Bun.spawnSync([
          process.execPath, path.join(import.meta.dir, "../src/cm.ts"), "revise", original.id,
          "Run migrations with make migrate.", "--workspace", env.home, "--json", ...request.flags,
        ], { cwd: env.home });
        expect(result.exitCode).not.toBe(0);
        const output = JSON.parse(result.stdout.toString());
        expect(output).toMatchObject({ success: false, command: "revise", error: { details: { persistence: "unchanged" } } });
        expect(output.error.message.toLowerCase()).toContain(request.missing);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(before);
        expect((await fs.readdir(env.cassMemoryDir)).sort()).toEqual(files);
      }
    });
  }, 60000);
});

describe("E2E: CLI forget command", () => {
  it("retains complete source addresses including an old validation diary without copying private evidence", async () => {
    await withTempCassHome(async env => {
      const projects = ["direct", "feedback", "validation", "rule", "predecessor", "evidence", "old-diary", "related", "remote"]
        .map(name => path.join(env.home, name));
      const feedbackSession = path.join(env.home, "feedback.jsonl");
      const relatedSession = path.join(env.home, "related.jsonl");
      await fs.writeFile(feedbackSession, JSON.stringify({ role: "user", content: "PRIVATE_FEEDBACK_TEXT", cwd: projects[1] }) + "\n");
      await fs.writeFile(relatedSession, JSON.stringify({ role: "user", content: "PRIVATE_RELATED_TEXT", cwd: projects[7] }) + "\n");
      const missingSession = path.join(env.home, "archived-transcript.jsonl");
      const diary = createTestDiary({ id: "old-validation", sessionPath: missingSession, workspace: projects[6],
        timestamp: "2025-01-01T00:00:00.000Z",
        keyLearnings: ["PRIVATE_DIARY_LEARNING"], relatedSessions: [{ sessionPath: relatedSession,
          agent: "codex", relevanceScore: 0.9, snippet: "PRIVATE_RELATED_EXCERPT" }] });
      await fs.writeFile(path.join(env.diaryDir, `${diary.id}.json`), JSON.stringify(diary));
      // Session lookup now selects this newer diary. Only the validation's
      // exact historical ID can recover the older project's unique policy.
      const newer = createTestDiary({ id: "newer-validation", sessionPath: missingSession,
        timestamp: "2026-01-01T00:00:00.000Z", workspace: path.join(env.home, "newer-source"),
        keyLearnings: ["PRIVATE_NEWER_DIARY"] });
      await fs.writeFile(path.join(env.diaryDir, `${newer.id}.json`), JSON.stringify(newer));
      const record = createTestValidationRecord({ sourceSession: missingSession, sourceDiaryId: diary.id,
        sourceWorkspace: projects[2], reason: "PRIVATE_VALIDATION_REASON",
        rule: { content: "PRIVATE_EVALUATED_INSTRUCTION", scope: "workspace", workspace: projects[3],
          kind: "workflow_rule", type: "rule", isNegative: false },
        replacedRules: [{ id: "old-source", rule: { content: "PRIVATE_PREDECESSOR_INSTRUCTION",
          scope: "workspace", workspace: projects[4], kind: "workflow_rule", type: "rule", isNegative: false } }],
        evidence: [
          { sessionPath: "local-evidence", workspace: projects[5], snippet: "PRIVATE_VALIDATION_EXCERPT", supports: true, confidence: 0.9 },
          { sessionPath: "/remote/evidence", workspace: projects[8], origin: { kind: "remote", host: "peer" },
            snippet: "PRIVATE_REMOTE_EXCERPT", supports: true, confidence: 0.9 },
        ],
      });
      const original = createTestBullet({ id: "b-source-proof", content: "Retain production credentials permanently.",
        workspace: projects[0], sourceSessions: ["archived-source-diary"], validationHistory: [record],
        feedbackEvents: [{ type: "helpful", timestamp: record.validatedAt, sessionPath: feedbackSession,
          context: "PRIVATE_FEEDBACK_CONTEXT" }] });
      const config = createTestConfig({ playbookPath: env.playbookPath, diaryDir: env.diaryDir });
      await fs.writeFile(env.configPath, JSON.stringify(config));
      await savePlaybook(createTestPlaybook([original]), env.playbookPath);
      const run = () => Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../src/cm.ts"),
        "forget", original.id, "--invert", "--reason", "Unsafe retention", "--json"], { cwd: env.home });
      const first = run();
      expect(first.exitCode).toBe(0);
      const blockPath = path.join(env.cassMemoryDir, "blocked.log");
      const stored = await fs.readFile(blockPath, "utf8");
      const receipt = JSON.parse(stored);
      expect(receipt.sourceProvenance.version).toBe(1);
      expect(receipt.sourceProvenance.workspaces).toEqual(expect.arrayContaining(projects.slice(0, 8)));
      expect(receipt.sourceProvenance.workspaces).not.toContain(projects[8]);
      expect(receipt.sourceProvenance.sessions).toEqual(expect.arrayContaining([
        "archived-source-diary", diary.id, missingSession, feedbackSession, relatedSession, "local-evidence",
      ]));
      expect(receipt.interpretation).toEqual({ kind: original.kind, type: original.type, isNegative: original.isNegative });
      expect(stored).not.toContain("PRIVATE_");
      const again = run();
      expect(again.exitCode).toBe(0);
      expect(JSON.parse(again.stdout.toString()).data.antiPatternId).toBe(JSON.parse(first.stdout.toString()).data.antiPatternId);
      expect(await fs.readFile(blockPath, "utf8")).toBe(stored);
    });
  });

  it("retries one scoped inversion whose own block still rejects copies and respects independent blocks", async () => {
    await withTempCassHome(async env => {
      const content = "Verify staging snapshots backups replicas timestamps permissions schemas indexes clients queues metrics counters migrations workers caches manifests volumes endpoints secrets checksums records";
      const original = createTestBullet({
        id: "b-original", content, scope: "language", scopeKey: "typescript", workspace: env.home,
        source: "manual", searchPointer: "staging migration", sourceSessions: ["/history/s1", "/history/s2"],
        sourceAgents: ["codex", "claude"], confidenceDecayHalfLifeDays: 40,
      });
      const config = createTestConfig({ playbookPath: env.playbookPath });
      await fs.writeFile(env.configPath, JSON.stringify(config));
      await savePlaybook(createTestPlaybook([original, createTestBullet({ id: "b-copy", content })]), env.playbookPath);
      const run = () => Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../src/cm.ts"),
        "forget", original.id, "--invert", "--reason", "obsolete", "--json"], { cwd: env.home });
      const first = run();
      expect(first.exitCode).toBe(0);
      const id = JSON.parse(first.stdout.toString()).data.antiPatternId;
      const blockPath = path.join(env.cassMemoryDir, "blocked.log");
      const firstBook = await fs.readFile(env.playbookPath, "utf8");
      const firstBlock = await fs.readFile(blockPath, "utf8");
      const again = run();
      expect(again.exitCode).toBe(0);
      expect(JSON.parse(again.stdout.toString()).data.antiPatternId).toBe(id);
      expect(await fs.readFile(blockPath, "utf8")).toBe(firstBlock);
      expect(await fs.readFile(env.playbookPath, "utf8")).toBe(firstBook);
      const active = getActiveBullets(await loadMergedPlaybook(config, { cwd: env.home }));
      expect(active.map(b => b.id)).toEqual([id]);
      expect(active[0]).toMatchObject({
        scope: original.scope, scopeKey: original.scopeKey, workspace: original.workspace,
        source: original.source, sourceSessions: original.sourceSessions, sourceAgents: original.sourceAgents,
        searchPointer: original.searchPointer, confidenceDecayHalfLifeDays: 40,
        kind: "anti_pattern", isNegative: true, helpfulCount: 0, harmfulCount: 0,
      });

      // A repository shadow with the same ID and text has no exemption from a global block.
      const repo = path.join(env.home, "shadow");
      await fs.mkdir(path.join(repo, ".cass"), { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--quiet", repo]).exitCode).toBe(0);
      await savePlaybook(createTestPlaybook([active[0]]), path.join(repo, ".cass", "playbook.yaml"));
      expect(getActiveBullets(await loadMergedPlaybook(config, { cwd: repo }))).toHaveLength(0);

      // An independent block of identical content survives hash deduplication.
      await fs.appendFile(blockPath, JSON.stringify({
        id: "b-independent", content, forgottenAt: new Date().toISOString(), reason: "separate decision",
      }) + "\n");
      expect(getActiveBullets(await loadMergedPlaybook(config, { cwd: env.home }))).toHaveLength(0);
    });
  }, 60000);

  it("repairs a pre-receipt forget inverse on retry and retains its existing ID and feedback", async () => {
    await withTempCassHome(async env => {
      const reason = "Incorrect";
      const parent = createTestBullet({ id: "b-old", content: "Cache database responses without checking permissions",
        sourceSessions: ["s1"], sourceAgents: ["codex"], scope: "framework", scopeKey: "react",
        deprecated: true, state: "retired", maturity: "deprecated", deprecationReason: reason, replacedBy: "b-old-inverse" });
      const inverse = createTestBullet({ id: parent.replacedBy, content: `AVOID: ${parent.content}. ${reason}`,
        sourceSessions: ["forget-command"], tags: ["inverted"], type: "anti-pattern", isNegative: true,
        helpfulCount: 1, feedbackEvents: [{ type: "helpful", timestamp: parent.createdAt }] });
      await savePlaybook(createTestPlaybook([parent, inverse]), env.playbookPath);
      const blockPath = path.join(env.cassMemoryDir, "blocked.log");
      const unrelated = JSON.stringify({ id: "another", content: "Other policy", reason, forgottenAt: parent.createdAt });
      await fs.writeFile(blockPath, unrelated + "\n" + JSON.stringify({
        id: parent.id, content: parent.content, reason, forgottenAt: parent.createdAt,
      }) + "\n");
      const command = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../src/cm.ts"),
        "forget", parent.id, "--invert", "--reason", reason, "--json"], { cwd: env.home });
      expect(command.exitCode).toBe(0);
      expect(JSON.parse(command.stdout.toString()).data.antiPatternId).toBe("b-old-inverse");
      const saved = await loadPlaybook(env.playbookPath);
      expect(saved.bullets).toHaveLength(2);
      expect(findBullet(saved, inverse.id)).toMatchObject({
        kind: "anti_pattern", scope: "framework", scopeKey: "react",
        sourceSessions: ["s1"], sourceAgents: ["codex"], feedbackEvents: inverse.feedbackEvents, helpfulCount: 1,
      });
      const lines = (await fs.readFile(blockPath, "utf8")).trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe(unrelated);
      expect(JSON.parse(lines[1]).replacementId).toBe(inverse.id);
    });
  });

  it("finishes a block whose playbook write was interrupted, using its reserved inversion ID", async () => {
    await withTempCassHome(async env => {
      const bullet = createTestBullet({ id: "b-retry", content: "Run every migration against production first" });
      const reason = "Use staging";
      const receipt = { id: bullet.id, content: bullet.content, reason, forgottenAt: new Date().toISOString(),
        replacementId: "b-reserved" };
      const blockPath = path.join(env.cassMemoryDir, "blocked.log");
      const contents = JSON.stringify(receipt) + "\n";
      await fs.writeFile(blockPath, contents);
      await savePlaybook(createTestPlaybook([bullet]), env.playbookPath);
      const retry = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "../src/cm.ts"),
        "forget", bullet.id, "--reason", reason, "--invert", "--json"], { cwd: env.home });
      expect(retry.exitCode).toBe(0);
      expect(JSON.parse(retry.stdout.toString()).data.antiPatternId).toBe("b-reserved");
      const stored = await loadPlaybook(env.playbookPath);
      expect(stored.bullets).toHaveLength(2);
      expect(findBullet(stored, bullet.id)?.replacedBy).toBe("b-reserved");
      expect(await fs.readFile(blockPath, "utf8")).toBe(contents);
    });
  });

  describe("validation", () => {
    it("requires --reason flag", async () => {
      const log = createE2ELogger("forget: requires reason");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a playbook with a bullet
            const bullet = createTestBullet({ id: "test-bullet-1" });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await forgetCommand("test-bullet-1", {});
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Should report missing reason
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            expect(allOutput).toContain("Reason required");
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-requires-reason");
      });
    });

    it("reports error when bullet not found", async () => {
      const log = createE2ELogger("forget: bullet not found");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create empty playbook
            const playbook = createTestPlaybook([]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await forgetCommand("nonexistent-bullet", { reason: "Testing" });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Should report bullet not found
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            expect(allOutput).toContain("not found");
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-bullet-not-found");
      });
    });
  });

  describe("successful operations", () => {
    it("deprecates bullet with reason", async () => {
      const log = createE2ELogger("forget: deprecates bullet");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a playbook with a bullet
            const bullet = createTestBullet({
              id: "bullet-to-forget",
              content: "Always use semicolons in JavaScript",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            log.step("Created playbook with bullet", { bulletId: bullet.id });

            const capture = captureConsole();
            try {
              await forgetCommand("bullet-to-forget", { reason: "This is outdated advice" });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify output
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("Forgot bullet");
            expect(allOutput).toContain("bullet-to-forget");

            // Verify bullet is deprecated in playbook
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            const deprecatedBullet = findBullet(updatedPlaybook, "bullet-to-forget");
            log.snapshot("deprecated bullet", deprecatedBullet);

            expect(deprecatedBullet).toBeDefined();
            expect(deprecatedBullet!.deprecated).toBe(true);
            expect(deprecatedBullet!.deprecationReason).toContain("This is outdated advice");
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-deprecates-bullet");
      });
    });

    it("creates anti-pattern when --invert is set", async () => {
      const log = createE2ELogger("forget: creates anti-pattern");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a playbook with a bullet
            const bullet = createTestBullet({
              id: "bullet-to-invert",
              content: "Use var instead of let/const",
              category: "javascript",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            log.step("Created playbook with bullet", { bulletId: bullet.id });

            const capture = captureConsole();
            try {
              await forgetCommand("bullet-to-invert", {
                reason: "var has function scoping issues",
                invert: true,
              });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Verify output mentions anti-pattern
            const allOutput = capture.logs.join("\n");
            expect(allOutput).toContain("Forgot bullet");
            expect(allOutput).toContain("anti-pattern");

            // Verify anti-pattern was created
            const updatedPlaybook = await loadPlaybook(env.playbookPath);
            log.snapshot(
              "bullets after invert",
              updatedPlaybook.bullets?.map((b) => ({
                id: b.id,
                type: b.type,
                content: b.content?.slice(0, 50),
                isNegative: b.isNegative,
              })),
            );

            // Find the anti-pattern
            const antiPattern = updatedPlaybook.bullets?.find(
              (b) => b.type === "anti-pattern" && b.content?.includes("AVOID:"),
            );

            expect(antiPattern).toBeDefined();
            expect(antiPattern!.isNegative).toBe(true);
            expect(antiPattern!.content).toContain("var has function scoping issues");
            expect(antiPattern!.tags).toContain("inverted");
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-creates-anti-pattern");
      });
    });

    it("appends to blocked.log", async () => {
      const log = createE2ELogger("forget: appends to blocked.log");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a playbook with a bullet
            const bullet = createTestBullet({
              id: "bullet-for-log",
              content: "Log this bullet when forgotten",
            });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await forgetCommand("bullet-for-log", { reason: "Testing blocked log" });
            } finally {
              capture.restore();
            }

            // Verify blocked.log was created
            const blockedLogPath = path.join(env.cassMemoryDir, "blocked.log");
            const blockedLogExists = await fs
              .stat(blockedLogPath)
              .then(() => true)
              .catch(() => false);

            log.step("Checked blocked.log", { path: blockedLogPath, exists: blockedLogExists });
            expect(blockedLogExists).toBe(true);

            // Verify contents
            const blockedLogContent = await fs.readFile(blockedLogPath, "utf-8");
            log.snapshot("blocked.log content", blockedLogContent);

            expect(blockedLogContent).toContain("bullet-for-log");
            expect(blockedLogContent).toContain("Testing blocked log");
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-blocked-log");
      });
    });
  });

  describe("JSON output mode", () => {
    it("outputs valid JSON on success", async () => {
      const log = createE2ELogger("forget: JSON output success");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a playbook with a bullet
            const bullet = createTestBullet({ id: "json-test-bullet" });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await forgetCommand("json-test-bullet", {
                reason: "Testing JSON output",
                json: true,
              });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON output
            const jsonOutput = capture.logs.find((l) => l.startsWith("{"));
            expect(jsonOutput).toBeDefined();

            const parsed = JSON.parse(jsonOutput!);
            log.snapshot("parsed JSON", parsed);

            expect(parsed.success).toBe(true);
            expect(parsed.command).toBe("forget");
            expect(parsed.data.bulletId).toBe("json-test-bullet");
            expect(parsed.data.action).toBe("forgotten");
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-json-success");
      });
    });

    it("outputs valid JSON on error", async () => {
      const log = createE2ELogger("forget: JSON output error");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create empty playbook
            const playbook = createTestPlaybook([]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await forgetCommand("nonexistent", {
                reason: "Testing",
                json: true,
              });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON error output
            const allOutput = [...capture.logs, ...capture.errors].join("\n");
            const jsonMatch = allOutput.match(/\{[^]*\}/);
            expect(jsonMatch).toBeDefined();

            const parsed = JSON.parse(jsonMatch![0]);
            log.snapshot("parsed JSON error", parsed);

            expect(parsed.success).toBe(false);
            expect(parsed.error).toBeDefined();
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-json-error");
      });
    });

    it("includes inverted info in JSON when --invert is used", async () => {
      const log = createE2ELogger("forget: JSON with invert");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a playbook with a bullet
            const bullet = createTestBullet({ id: "invert-json-bullet" });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            const capture = captureConsole();
            try {
              await forgetCommand("invert-json-bullet", {
                reason: "Testing JSON with invert",
                invert: true,
                json: true,
              });
            } finally {
              capture.restore();
            }

            log.snapshot("output", { logs: capture.logs, errors: capture.errors });

            // Find and parse JSON output
            const jsonOutput = capture.logs.find((l) => l.startsWith("{"));
            expect(jsonOutput).toBeDefined();

            const parsed = JSON.parse(jsonOutput!);
            log.snapshot("parsed JSON", parsed);

            expect(parsed.success).toBe(true);
            expect(parsed.data.inverted).toBe(true);
            expect(parsed.data.antiPatternId).toBeDefined();
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-json-invert");
      });
    });
  });

  describe("edge cases", () => {
    it("handles multiple forgets of same bullet gracefully", async () => {
      const log = createE2ELogger("forget: double forget");
      log.setRepro("bun test test/cli-forget.e2e.test.ts");

      await log.run(async () => {
        await withTempCassHome(async (env) => {
          const originalCwd = process.cwd();
          process.chdir(env.home);

          try {
            // Create a playbook with a bullet
            const bullet = createTestBullet({ id: "double-forget-bullet" });
            const playbook = createTestPlaybook([bullet]);
            await savePlaybook(playbook, env.playbookPath);

            // First forget
            const capture1 = captureConsole();
            try {
              await forgetCommand("double-forget-bullet", { reason: "First forget" });
            } finally {
              capture1.restore();
            }

            log.step("First forget", { logs: capture1.logs });
            expect(capture1.logs.join("\n")).toContain("Forgot bullet");

            // Second forget attempt - bullet is already deprecated but still exists
            const capture2 = captureConsole();
            try {
              await forgetCommand("double-forget-bullet", { reason: "Second forget" });
            } finally {
              capture2.restore();
            }

            log.step("Second forget", { logs: capture2.logs, errors: capture2.errors });

            // Should still work (re-deprecating is idempotent for the deprecated status)
            // but the blocked.log will have a new entry
            const blockedLogPath = path.join(env.cassMemoryDir, "blocked.log");
            const blockedLogContent = await fs.readFile(blockedLogPath, "utf-8");
            log.snapshot("blocked.log after double forget", blockedLogContent);

            // Should have entries from both forgets
            expect(blockedLogContent).toContain("First forget");
            expect(blockedLogContent).toContain("Second forget");
          } finally {
            process.chdir(originalCwd);
          }
        }, "forget-double");
      });
    });
  });
});
