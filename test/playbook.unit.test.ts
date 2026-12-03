import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addBullet,
  appendValidationHistory,
  createEmptyPlaybook,
  loadMergedPlaybook,
  loadPlaybook,
  mergeImportedBullet,
  removeFromBlockedLog,
  savePlaybook,
  scrubFeedbackFromSessions,
  sessionPathMatcher,
  snapshotRuleDefinition,
  validationMatchesRule,
} from "../src/playbook.js";
import { formatRemoteSessionReference } from "../src/utils.js";
import { createTestBullet, createTestConfig, createTestValidationRecord } from "./helpers/factories.js";

function tempFile(name: string) {
  return path.join(os.tmpdir(), `cm-playbook-${Date.now()}-${name}.yaml`);
}

describe("stored rule validation history", () => {
  test("round trips all grounded observations without granting feedback, and deduplicates import retries", async () => {
    const playbook = createEmptyPlaybook();
    const bullet = addBullet(playbook, { content: "Check transaction boundaries.", category: "database" }, "/sessions/proposal");
    const record = createTestValidationRecord({ rule: snapshotRuleDefinition(bullet),
      evidence: Array.from({ length: 40 }, (_, index) => ({
        sessionPath: `/remote/../sessions/${Math.floor(index / 2)}.jsonl`, lineNumber: 12,
        snippet: `Exact excerpt ${Math.floor(index / 2)}`, supports: index % 2 === 0, confidence: 1,
        origin: { kind: "remote", host: "Build server", sshTarget: "worker-a" },
        sourceId: "archive-a", conversationId: Math.floor(index / 2) + 1, workspace: "/project",
      })) });
    expect(appendValidationHistory(bullet, [record])).toBe(1);
    record.evidence[0].snippet = "Changed caller-owned input";
    expect(bullet.validationHistory![0].evidence[0].snippet).toBe("Exact excerpt 0");
    const file = tempFile("validation-history");
    await savePlaybook(playbook, file);
    const saved = (await loadPlaybook(file)).bullets[0];
    expect(saved.validationHistory).toEqual(bullet.validationHistory);
    const repeated = structuredClone(saved);
    repeated.validationHistory![0].validatedAt = "2026-02-15T12:00:00.000Z";
    expect(mergeImportedBullet(saved, repeated, createTestConfig())).toBe(0);
    expect(saved.validationHistory).toHaveLength(1);
    expect(saved.feedbackEvents).toEqual([]);
    expect(saved.helpfulCount).toBe(0);
    expect(saved.state).toBe("draft");
    expect(saved.maturity).toBe("candidate");
  });

  test("compares the evaluated instruction and owning project, not only the rule ID", () => {
    const bullet = createTestBullet({ scope: "workspace", workspace: undefined });
    const record = createTestValidationRecord({ rule: snapshotRuleDefinition({ ...bullet, workspace: "/project-a" }) });
    const sources = { repoRoot: "/project-a", repoBulletIds: new Set([bullet.id]) };
    expect(validationMatchesRule(record, bullet, sources)).toBe(true);
    expect(validationMatchesRule(record, bullet, { ...sources, repoRoot: "/project-b" })).toBe(false);
    expect(validationMatchesRule(record, { ...bullet, content: "Different instruction" }, sources)).toBe(false);
    expect(validationMatchesRule(record, { ...bullet, isNegative: true }, sources)).toBe(false);
    expect(validationMatchesRule(record, { ...bullet, kind: "project_convention" }, sources)).toBe(false);
    const language = createTestBullet({ scope: "language", scopeKey: "python" });
    const languageRecord = createTestValidationRecord({ rule: snapshotRuleDefinition(language) });
    expect(validationMatchesRule(languageRecord, { ...language, scopeKey: "typescript" })).toBe(false);
  });

  test("scrubs independent remote citations by host without changing votes or removing other hosts", () => {
    const playbook = createEmptyPlaybook();
    const bullet = addBullet(playbook, { content: "Check transaction boundaries.", category: "database" }, "/sessions/proposal");
    const evidence = createTestValidationRecord().evidence[0];
    const records = ["worker-a", "worker-b"].map(sshTarget => createTestValidationRecord({
      evidence: [{ ...evidence, origin: { kind: "remote", host: "Same label", sshTarget } }],
    }));
    appendValidationHistory(bullet, records);
    const result = scrubFeedbackFromSessions(playbook,
      sessionPathMatcher(formatRemoteSessionReference("worker-a", evidence.sessionPath)), createTestConfig());
    expect(result).toMatchObject({ bulletsTouched: 1, eventsRemoved: 0, sourcesRemoved: 0, validationRecordsRemoved: 1 });
    expect(bullet.validationHistory).toEqual([records[1]]);
    expect(bullet.helpfulCount).toBe(0);
    expect(bullet.feedbackEvents).toEqual([]);
    const second = scrubFeedbackFromSessions(playbook, sessionPathMatcher(records[1].sourceSession), createTestConfig());
    expect(second.validationRecordsRemoved).toBe(1);
    expect(bullet.validationHistory).toEqual([]);
  });
});

describe("playbook.ts CRUD and loading", () => {
  test("createEmptyPlaybook produces schema with metadata and no bullets", () => {
    const pb = createEmptyPlaybook("unit");
    expect(pb.name).toBe("unit");
    expect(pb.bullets.length).toBe(0);
    expect(pb.metadata.createdAt).toBeTruthy();
  });

  test("loadPlaybook returns empty playbook when file missing", async () => {
    const missing = tempFile("missing");
    const pb = await loadPlaybook(missing);
    expect(pb.bullets.length).toBe(0);
  });

  test("savePlaybook writes YAML and loadPlaybook reads it back", async () => {
    const target = tempFile("roundtrip");
    const pb = createEmptyPlaybook("roundtrip");
    pb.bullets.push(createTestBullet({ content: "Test rule", category: "testing" }));

    await savePlaybook(pb, target);
    const loaded = await loadPlaybook(target);

    expect(loaded.bullets.length).toBe(1);
    expect(loaded.bullets[0].content).toBe("Test rule");
  });

  test("addBullet appends new bullet with generated id", () => {
    const pb = createEmptyPlaybook("add");
    const added = addBullet(pb, { content: "Rule", category: "testing" }, "session-1", 90);
    expect(added.id).toBeTruthy();
    expect(pb.bullets.find((b) => b.id === added.id)).toBeTruthy();
  });

  test("loadMergedPlaybook merges repo playbook if present", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cm-merge-"));
    const originalCwd = process.cwd();
    try {
      // Initialize git repo so resolveRepoDir() can find it
      execSync("git init", { cwd: tmpDir, stdio: "pipe" });
      process.chdir(tmpDir);

      const globalPath = path.join(tmpDir, "global.yaml");
      const repoDir = path.join(tmpDir, ".cass");
      const repoPath = path.join(repoDir, "playbook.yaml");

      const globalPb = createEmptyPlaybook("global");
      globalPb.bullets.push(createTestBullet({ id: "g1", content: "Global rule", category: "g" }));
      await fs.writeFile(globalPath, (await import("yaml")).default.stringify(globalPb), "utf-8");

      await fs.mkdir(repoDir, { recursive: true });
      const repoPb = createEmptyPlaybook("repo");
      repoPb.bullets.push(createTestBullet({ id: "r1", content: "Repo rule", category: "r" }));
      await fs.writeFile(repoPath, (await import("yaml")).default.stringify(repoPb), "utf-8");

      const config = createTestConfig({ playbookPath: globalPath });

      const merged = await loadMergedPlaybook(config);
      expect(merged.bullets.find((b) => b.id === "g1")).toBeTruthy();
      const repoRule = merged.bullets.find((b) => b.content === "Repo rule");
      expect(repoRule).toBeTruthy();
    } finally {
      process.chdir(originalCwd);
    }
  });
});

describe("removeFromBlockedLog", () => {
  function tempBlockedLog(name: string) {
    return path.join(os.tmpdir(), `cm-blocked-${Date.now()}-${name}.log`);
  }

  test("returns false if file does not exist", async () => {
    const logPath = tempBlockedLog("missing");
    const result = await removeFromBlockedLog("b-123", logPath);
    expect(result).toBe(false);
  });

  test("removes matching entry and returns true", async () => {
    const logPath = tempBlockedLog("remove");
    const entries = [
      { id: "b-1", reason: "harmful", timestamp: "2025-01-01" },
      { id: "b-2", reason: "forgot", timestamp: "2025-01-02" },
      { id: "b-3", reason: "expired", timestamp: "2025-01-03" },
    ];
    await fs.writeFile(logPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const result = await removeFromBlockedLog("b-2", logPath);
    expect(result).toBe(true);

    const content = await fs.readFile(logPath, "utf-8");
    const remaining = content
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(remaining.length).toBe(2);
    expect(remaining.find((e: any) => e.id === "b-2")).toBeUndefined();
    expect(remaining.find((e: any) => e.id === "b-1")).toBeTruthy();
    expect(remaining.find((e: any) => e.id === "b-3")).toBeTruthy();
  });

  test("returns false if entry not found", async () => {
    const logPath = tempBlockedLog("notfound");
    const entries = [{ id: "b-1", reason: "test" }];
    await fs.writeFile(logPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const result = await removeFromBlockedLog("b-nonexistent", logPath);
    expect(result).toBe(false);

    // File should be unchanged
    const content = await fs.readFile(logPath, "utf-8");
    expect(content.trim().split("\n").length).toBe(1);
  });

  test("preserves malformed lines", async () => {
    const logPath = tempBlockedLog("malformed");
    const content =
      '{"id":"b-1","reason":"test"}\nmalformed garbage\n{"id":"b-2","reason":"test"}\n';
    await fs.writeFile(logPath, content);

    const result = await removeFromBlockedLog("b-1", logPath);
    expect(result).toBe(true);

    const newContent = await fs.readFile(logPath, "utf-8");
    expect(newContent).toContain("malformed garbage");
    expect(newContent).toContain("b-2");
    expect(newContent).not.toContain("b-1");
  });

  test("handles removing last entry (empty result)", async () => {
    const logPath = tempBlockedLog("lastentry");
    await fs.writeFile(logPath, '{"id":"b-only","reason":"test"}\n');

    const result = await removeFromBlockedLog("b-only", logPath);
    expect(result).toBe(true);

    const content = await fs.readFile(logPath, "utf-8");
    expect(content).toBe("");
  });
});
