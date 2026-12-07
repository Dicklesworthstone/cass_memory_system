/**
 * Tests for `cm playbook scrub` (#77): removing feedback events and source
 * references by session path, with rescoring and backups.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { playbookCommand } from "../src/commands/playbook.js";
import { undoCommand } from "../src/commands/undo.js";
import { applyOutcomeFeedback, prepareOutcome } from "../src/outcome.js";
import {
  applyFeedbackInversion, getActiveBullets, loadPlaybook, reconcileFeedbackInversions,
  savePlaybook, scrubFeedbackFromSessions, sessionPathMatcher,
} from "../src/playbook.js";
import {
  cmSubprocessPathFragments,
  DEFAULT_CLI_SUBPROCESS_CWD,
  resolveCliSubprocessCwd,
  slugifyProjectDir,
} from "../src/subprocess-tag.js";
import type { FeedbackEvent } from "../src/types.js";
import { createTestBullet, createTestConfig, createTestPlaybook } from "./helpers/factories.js";
import { withTempGitRepo } from "./helpers/git.js";
import { withTempCassHome } from "./helpers/temp.js";

const NOW = new Date().toISOString();
const POLLUTED = "/home/u/.claude/projects/-home-u--cass-memory-llm-subprocess-cwd/abc.jsonl";
const GENUINE = "/home/u/.claude/projects/-home-u-work-app/def.jsonl";

function ev(type: "helpful" | "harmful", sessionPath?: string): FeedbackEvent {
  return { type, timestamp: NOW, ...(sessionPath ? { sessionPath } : {}) } as FeedbackEvent;
}

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: any[]) => logs.push(args.map(String).join(" "));
  console.error = (...args: any[]) => errors.push(args.map(String).join(" "));
  return {
    logs,
    errors,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

/** Run with cwd outside any git repo, so only the temp global playbook is a target. */
async function inDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const original = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(original);
  }
}

describe("sessionPathMatcher", () => {
  it("matches plain patterns as substrings", () => {
    const m = sessionPathMatcher("llm-subprocess-cwd");
    expect(m(POLLUTED)).toBe(true);
    expect(m(GENUINE)).toBe(false);
  });

  it("matches '*' patterns as whole-path globs", () => {
    const m = sessionPathMatcher("*/-home-u-work-app/*.jsonl");
    expect(m(GENUINE)).toBe(true);
    expect(m(POLLUTED)).toBe(false);
    expect(sessionPathMatcher("work-app*")(GENUINE)).toBe(false); // anchored
  });

  it("escapes regex metacharacters and normalises Windows separators", () => {
    expect(sessionPathMatcher("C:\\Users\\me\\proj (1)\\*")("C:/Users/me/proj (1)/x.jsonl")).toBe(
      true,
    );
    expect(sessionPathMatcher("a.b")("axb")).toBe(false);
  });
});

describe("scrubFeedbackFromSessions", () => {
  const config = createTestConfig();
  const matches = sessionPathMatcher("llm-subprocess-cwd");

  it("removes matching events, recounts, and re-derives maturity", () => {
    const mixed = createTestBullet({
      id: "mixed",
      maturity: "proven",
      helpfulCount: 12,
      feedbackEvents: [
        ...Array.from({ length: 10 }, () => ev("helpful", POLLUTED)),
        ev("helpful", GENUINE),
        ev("harmful", GENUINE),
      ],
      harmfulCount: 1,
    });
    const untouched = createTestBullet({ id: "clean", feedbackEvents: [ev("helpful", GENUINE)] });
    const playbook = createTestPlaybook([mixed, untouched]);

    const result = scrubFeedbackFromSessions(playbook, matches, config);

    expect(result.bulletsTouched).toBe(1);
    expect(result.eventsRemoved).toBe(10);
    expect(result.bullets.map((b) => b.id)).toEqual(["mixed"]);
    const after = playbook.bullets.find((b) => b.id === "mixed")!;
    expect(after.feedbackEvents).toHaveLength(2);
    expect(after.helpfulCount).toBe(1);
    expect(after.harmfulCount).toBe(1);
    expect(after.maturity).toBe("candidate"); // 2 events < minFeedbackForActive
    const report = result.bullets[0];
    expect(report.maturity).toEqual({ before: "proven", after: "candidate" });
    expect(report.effectiveScore.after).toBeLessThan(report.effectiveScore.before);
    expect(report.noRemainingFeedback).toBe(false);
    // Clean bullet unchanged
    expect(playbook.bullets.find((b) => b.id === "clean")!.feedbackEvents).toHaveLength(1);
  });

  it("reports bullets left with no feedback or no sources without removing them", () => {
    const onlyPolluted = createTestBullet({
      id: "orphan",
      sourceSessions: [POLLUTED],
      feedbackEvents: [ev("helpful", POLLUTED), ev("helpful", POLLUTED)],
      helpfulCount: 2,
    });
    const playbook = createTestPlaybook([onlyPolluted]);
    const result = scrubFeedbackFromSessions(playbook, matches, config);

    expect(playbook.bullets).toHaveLength(1);
    expect(playbook.bullets[0].deprecated).toBe(false);
    expect(result.sourcesRemoved).toBe(1);
    expect(result.bullets[0].noRemainingFeedback).toBe(true);
    expect(result.bullets[0].noRemainingSources).toBe(true);
    expect(playbook.bullets[0].helpfulCount).toBe(0);
  });

  it("keeps events without a sessionPath and leaves pinned maturity alone", () => {
    const pinned = createTestBullet({
      id: "pinned",
      pinned: true,
      maturity: "proven",
      feedbackEvents: [ev("helpful"), ev("helpful", POLLUTED)],
    });
    const playbook = createTestPlaybook([pinned]);
    scrubFeedbackFromSessions(playbook, matches, config);
    expect(playbook.bullets[0].feedbackEvents).toHaveLength(1);
    expect(playbook.bullets[0].maturity).toBe("proven");
  });

  it("never promotes a bullet whose stored maturity lagged its events", () => {
    const stale = createTestBullet({
      id: "stale",
      maturity: "established",
      feedbackEvents: [
        ...Array.from({ length: 20 }, () => ev("helpful", GENUINE)),
        ev("helpful", POLLUTED),
      ],
    });
    const playbook = createTestPlaybook([stale]);
    scrubFeedbackFromSessions(playbook, matches, config);
    expect(playbook.bullets[0].maturity).toBe("established");
  });

  it("is a no-op on an empty playbook", () => {
    const result = scrubFeedbackFromSessions(createTestPlaybook([]), matches, config);
    expect(result).toEqual({ bulletsTouched: 0, eventsRemoved: 0, sourcesRemoved: 0, bullets: [] });
  });

  it("withdraws a warning based on scrubbed harm without promoting its retired source", () => {
    const rule = createTestBullet({
      id: "b-polluted-harm", harmfulCount: 3,
      feedbackEvents: [ev("harmful", POLLUTED), ev("harmful", `${GENUINE}-1`), ev("harmful", `${GENUINE}-2`)],
    });
    const playbook = createTestPlaybook([rule]);
    const inversion = applyFeedbackInversion(playbook, rule, config)!;
    expect(getActiveBullets(playbook).map(bullet => bullet.id)).toEqual([inversion.antiPatternId]);

    const result = scrubFeedbackFromSessions(playbook, matches, config);
    expect(result.withdrawnInverseIds).toEqual([inversion.antiPatternId]);
    expect(rule).toMatchObject({ harmfulCount: 2, state: "retired", maturity: "deprecated", deprecated: true });
    expect(rule.replacedBy).toBeUndefined();
    expect(getActiveBullets(playbook)).toEqual([]);
    expect(playbook.bullets[1]).toMatchObject({ state: "retired", deprecated: true, replacedBy: rule.id });
    expect(scrubFeedbackFromSessions(playbook, matches, config).eventsRemoved).toBe(0);
    // Neither a later import reconciliation nor aging can promote scrubbed advice.
    expect(reconcileFeedbackInversions(playbook, config)).toEqual([]);
    expect(rule.deprecated).toBe(true);
  });

  it.each(["content", "category", "tags", "decay", "pinned", "feedback", "manual retirement"])(
    "preserves a warning with independent %s after scrubbing its original evidence", mode => {
      const rule = createTestBullet({
        id: "b-edited-warning-source", harmfulCount: 3,
        feedbackEvents: [ev("harmful", POLLUTED), ev("harmful", `${GENUINE}-1`), ev("harmful", `${GENUINE}-2`)],
      });
      const playbook = createTestPlaybook([rule]);
      applyFeedbackInversion(playbook, rule, config);
      const warning = playbook.bullets[1];
      if (mode === "content") warning.content += " after reviewing the stack trace";
      if (mode === "category") warning.category = "security";
      if (mode === "tags") warning.tags.push("reviewed");
      if (mode === "decay") warning.confidenceDecayHalfLifeDays = 7;
      if (mode === "pinned") warning.pinned = true;
      if (mode === "feedback") {
        warning.feedbackEvents.push(ev("helpful", GENUINE));
        warning.helpfulCount = 1;
      }
      if (mode === "manual retirement") {
        warning.deprecated = true;
        warning.state = "retired";
        warning.deprecationReason = "Superseded after review";
      }
      const expectedWarning = structuredClone(warning);
      const result = scrubFeedbackFromSessions(playbook, matches, config);
      expect(result.withdrawnInverseIds).toBeUndefined();
      expect(warning).toEqual(expectedWarning);
      expect(rule).toMatchObject({ deprecated: true, state: "retired", replacedBy: warning.id, harmfulCount: 2 });
    },
  );
});

describe("cm playbook scrub (command)", () => {
  function pollutedPlaybook(subprocessPath: string) {
    return createTestPlaybook([
      createTestBullet({
        id: "b-polluted",
        sourceSessions: [subprocessPath],
        feedbackEvents: [ev("helpful", subprocessPath), ev("helpful", subprocessPath)],
        helpfulCount: 2,
      }),
      createTestBullet({
        id: "b-genuine",
        feedbackEvents: [ev("helpful", GENUINE)],
        helpfulCount: 1,
      }),
    ]);
  }

  it("keeps scrubbed feedback retracted when an outcome is replayed or reclassified", async () => {
    await withTempCassHome(async env => {
      await inDir(env.home, async () => {
        const config = createTestConfig({ playbookPath: env.playbookPath });
        const key = (digit: string) => `te1:${digit.repeat(64)}`;
        await savePlaybook(createTestPlaybook([createTestBullet({ id: "b-evidence1" })]), config.playbookPath);
        const record = await prepareOutcome({
          sessionId: POLLUTED, workspace: env.home, outcome: "success", rulesUsed: ["b-evidence1"],
          autoGraded: true, transcriptEvidence: [{ ruleId: "b-evidence1", recordKeys: [key("1")] }],
        }, config);
        expect((await applyOutcomeFeedback(record, config)).applied).toBe(1);

        const capture = captureConsole();
        try {
          await playbookCommand("scrub", [], { json: true, fromSessions: ["llm-subprocess-cwd"] });
        } finally {
          capture.restore();
        }
        const output = JSON.parse(capture.logs.join("\n"));
        expect(output.success).toBe(true);
        expect(output.data.eventsRemoved).toBe(1);
        expect((await loadPlaybook(config.playbookPath)).bullets[0].retractedFeedbackKeys).toContain(key("1"));

        expect((await applyOutcomeFeedback(record, config)).applied).toBe(0);
        expect((await applyOutcomeFeedback({ ...record, id: "reclassified-after-scrub", outcome: "failure" }, config)).applied).toBe(0);
        const scrubbed = (await loadPlaybook(config.playbookPath)).bullets[0];
        expect(scrubbed.feedbackEvents).toEqual([]);
        expect([scrubbed.helpfulCount, scrubbed.harmfulCount]).toEqual([0, 0]);
        const fresh = await prepareOutcome({
          sessionId: POLLUTED, workspace: env.home, outcome: "success", rulesUsed: ["b-evidence1"],
          autoGraded: true, transcriptEvidence: [{ ruleId: "b-evidence1", recordKeys: [key("2")] }],
        }, config);
        expect((await applyOutcomeFeedback(fresh, config)).applied).toBe(1);
        expect((await loadPlaybook(config.playbookPath)).bullets[0].feedbackEvents[0].transcriptEvidenceKeys)
          .toEqual([key("2")]);
      });
    });
  });

  it("errors when no pattern is given", async () => {
    await withTempCassHome(async (env) => {
      await inDir(env.home, async () => {
        const capture = captureConsole();
        try {
          await playbookCommand("scrub", [], { json: true });
        } finally {
          capture.restore();
        }
        const payload = JSON.parse(capture.logs.join("\n") || capture.errors.join("\n"));
        expect(payload.success).toBe(false);
      });
    });
  });

  it("--dry-run reports but writes nothing", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.playbookPath, yaml.stringify(pollutedPlaybook(POLLUTED)));
      const before = await readFile(env.playbookPath, "utf-8");
      await inDir(env.home, async () => {
        const capture = captureConsole();
        try {
          await playbookCommand("scrub", [], {
            json: true,
            dryRun: true,
            fromSessions: ["llm-subprocess-cwd"],
          });
        } finally {
          capture.restore();
        }
        const payload = JSON.parse(capture.logs.join("\n"));
        expect(payload.success).toBe(true);
        expect(payload.data.dryRun).toBe(true);
        expect(payload.data.eventsRemoved).toBe(2);
        expect(payload.data.noRemainingFeedback).toEqual(["b-polluted"]);
        expect(payload.data.playbooks[0].backupPath).toBeNull();
      });
      expect(await readFile(env.playbookPath, "utf-8")).toBe(before);
    });
  });

  it("applies, backs up first, and --deprecate-orphans deprecates only orphans", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.playbookPath, yaml.stringify(pollutedPlaybook(POLLUTED)));
      const original = await readFile(env.playbookPath, "utf-8");
      await inDir(env.home, async () => {
        const capture = captureConsole();
        try {
          await playbookCommand("scrub", [], {
            json: true,
            fromSessions: ["*llm-subprocess-cwd*"],
            deprecateOrphans: true,
          });
        } finally {
          capture.restore();
        }
        const payload = JSON.parse(capture.logs.join("\n"));
        expect(payload.data.deprecated).toEqual(["b-polluted"]);
        const backupPath = payload.data.playbooks[0].backupPath as string;
        expect(backupPath).toContain(".backup.");
        expect(await readFile(backupPath, "utf-8")).toBe(original);
      });

      const saved = yaml.parse(await readFile(env.playbookPath, "utf-8"));
      const polluted = saved.bullets.find((b: any) => b.id === "b-polluted");
      const genuine = saved.bullets.find((b: any) => b.id === "b-genuine");
      expect(polluted.feedbackEvents).toHaveLength(0);
      expect(polluted.deprecated).toBe(true);
      expect(genuine.deprecated).toBe(false);
      expect(genuine.feedbackEvents).toHaveLength(1);
    });
  });

  it("--cm-subprocess-calls matches the configured subprocess transcript folder", async () => {
    await withTempCassHome(async (env) => {
      // With HOME pointing at the temp env, the default cwd resolves under it.
      const cwd = resolveCliSubprocessCwd(DEFAULT_CLI_SUBPROCESS_CWD)!;
      expect(cmSubprocessPathFragments()).toEqual([`/${slugifyProjectDir(cwd)}/`]);
      const transcript = path.join(env.home, ".claude", "projects", slugifyProjectDir(cwd), "x.jsonl");
      await writeFile(env.playbookPath, yaml.stringify(pollutedPlaybook(transcript)));
      await inDir(env.home, async () => {
        const capture = captureConsole();
        try {
          await playbookCommand("scrub", [], { json: true, cmSubprocessCalls: true });
        } finally {
          capture.restore();
        }
        const payload = JSON.parse(capture.logs.join("\n"));
        expect(payload.data.eventsRemoved).toBe(2);
        expect(payload.data.bulletsTouched).toBe(1);
      });
      const files = await readdir(path.dirname(env.playbookPath));
      expect(files.some((f) => f.includes(".backup."))).toBe(true);
    });
  });
});

describe("cm playbook scrub / conflicts human output", () => {
  function captureAll() {
    const lines: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: any[]) => lines.push(a.map(String).join(" "));
    console.error = (...a: any[]) => lines.push(a.map(String).join(" "));
    return {
      text: () => lines.join("\n"),
      restore: () => {
        console.log = origLog;
        console.error = origErr;
      },
    };
  }

  it("scrub dry-run lists changed bullets and orphans with next steps", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.playbookPath,
        yaml.stringify(
          createTestPlaybook([
            createTestBullet({
              id: "b-orphan",
              sourceSessions: [POLLUTED],
              feedbackEvents: [ev("helpful", POLLUTED)],
              helpfulCount: 1,
            }),
          ]),
        ),
      );
      await inDir(env.home, async () => {
        const cap = captureAll();
        try {
          await playbookCommand("scrub", [], { dryRun: true, fromSessions: ["llm-subprocess-cwd"] });
        } finally {
          cap.restore();
        }
        const out = cap.text();
        expect(out).toContain("dry run");
        expect(out).toContain("b-orphan");
        expect(out).toContain("no genuine support left");
        expect(out).toContain("--deprecate-orphans");
        expect(out).toContain("Re-run without --dry-run");
      });
    });
  });

  it("scrub with --deprecate-orphans reports what it deprecated; no playbook prints a notice", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.playbookPath,
        yaml.stringify(
          createTestPlaybook([
            createTestBullet({ id: "b-o", sourceSessions: [POLLUTED], feedbackEvents: [ev("helpful", POLLUTED)] }),
          ]),
        ),
      );
      await inDir(env.home, async () => {
        const cap = captureAll();
        try {
          await playbookCommand("scrub", [], { fromSessions: ["llm-subprocess-cwd"], deprecateOrphans: true });
        } finally {
          cap.restore();
        }
        expect(cap.text()).toContain("Deprecated 1");
        expect(cap.text()).toContain("Backup:");
      });
    });
  });

  it("conflicts prints pairs with a suggestion, and a clean message when there are none", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(
        env.playbookPath,
        yaml.stringify(
          createTestPlaybook([
            createTestBullet({ id: "b-y", content: "Always commit generated lockfiles", category: "git" }),
            createTestBullet({ id: "b-n", content: "Never commit generated lockfiles", category: "git" }),
          ]),
        ),
      );
      await inDir(env.home, async () => {
        let cap = captureAll();
        try {
          await playbookCommand("conflicts", [], {});
        } finally {
          cap.restore();
        }
        expect(cap.text()).toContain("PLAYBOOK CONFLICTS (1)");
        expect(cap.text()).toContain("Equal support");

        cap = captureAll();
        try {
          await playbookCommand("conflicts", [], { category: "security" });
        } finally {
          cap.restore();
        }
        expect(cap.text()).toContain("No direct rule conflicts detected");
      });
    });
  });
});

describe("rule maintenance uses source privacy and exact occurrences", () => {
  it("protects remove, restore, hard delete and scrub reports before shortening rule text or removing provenance", async () => {
    await withTempCassHome(async env => {
      await withTempGitRepo(async source => {
        await mkdir(path.join(source, ".cass"));
        await writeFile(path.join(source, ".cass", "config.json"),
          JSON.stringify({ sanitization: { extraPatterns: ["PRIVATE_[A-Z]+_END"] } }));
        const session = path.join(env.home, "polluted-session.jsonl");
        await writeFile(session, JSON.stringify({ cwd: source }) + "\n");
        const secret = "PRIVATE_" + "X".repeat(120) + "_END";
        const rule = createTestBullet({ id: "private-rule", content: "Handle " + secret,
          category: "Category " + secret, sourceSessions: [session] });
        const raw = yaml.stringify(createTestPlaybook([rule]));
        const output = async (fn: () => Promise<unknown>) => {
          const capture = captureConsole();
          try { await fn(); } finally { capture.restore(); }
          const text = capture.logs.join("\n");
          expect(text + capture.errors.join("\n")).not.toContain("PRIVATE_");
          return text;
        };
        await inDir(env.home, async () => {
          await writeFile(env.playbookPath, raw);
          const remove = (flags: Parameters<typeof playbookCommand>[2]) =>
            output(() => playbookCommand("remove", [rule.id], flags));
          const undo = (flags: Parameters<typeof undoCommand>[1]) =>
            output(() => undoCommand(rule.id, flags));
          const scrub = (dryRun: boolean) => output(() => playbookCommand("scrub", [], {
            fromSessions: ["polluted-session"], dryRun, json: true,
          }));
          const preview = JSON.parse(await remove({ dryRun: true, json: true, reason: secret })).data.plan;
          expect(preview.preview).toContain("[REDACTED]");
          expect(preview.category).toContain("[REDACTED]");
          expect(JSON.parse(await scrub(true)).data.playbooks[0].bullets[0].preview).toContain("[REDACTED]");
          expect(await readFile(env.playbookPath, "utf8")).toBe(raw);
          await remove({ reason: secret });
          expect((await loadPlaybook(env.playbookPath)).bullets[0].deprecationReason).toBe(secret);
          expect(JSON.parse(await undo({ dryRun: true, json: true })).data.plan.preview).toContain("[REDACTED]");
          expect(JSON.parse(await undo({ json: true })).data.before.deprecationReason).toBe("[REDACTED]");
          expect((await loadPlaybook(env.playbookPath)).bullets[0].content).toBe(rule.content);
          expect(await undo({ hard: true, dryRun: true })).toContain("[REDACTED]");
          expect(JSON.parse(await undo({ hard: true, yes: true, json: true })).data.preview).toContain("[REDACTED]");
          await writeFile(env.playbookPath, raw);
          expect(JSON.parse(await remove({ hard: true, yes: true, json: true })).data.preview).toContain("[REDACTED]");
          await writeFile(env.playbookPath, raw);
          expect(JSON.parse(await scrub(false)).data.playbooks[0].bullets[0].preview).toContain("[REDACTED]");
          const saved = (await loadPlaybook(env.playbookPath)).bullets[0];
          expect(saved.sourceSessions).toEqual([]);
          expect(saved.content).toBe(rule.content);
        });
      });
    });
  });

  it("retires only the orphan in a legacy playbook with a duplicate rule ID", async () => {
    await withTempCassHome(async env => {
      const id = "legacy-shared";
      const original = yaml.stringify(createTestPlaybook([
        createTestBullet({ id, content: "Keep supported advice", sourceSessions: [GENUINE] }),
        createTestBullet({ id, content: "Retire the polluted advice", sourceSessions: [POLLUTED] }),
      ]));
      await writeFile(env.playbookPath, original);
      await inDir(env.home, async () => {
        for (const dryRun of [true, false]) {
          const capture = captureConsole();
          try {
            await playbookCommand("scrub", [], {
              dryRun, deprecateOrphans: true, fromSessions: ["llm-subprocess-cwd"], json: true,
            });
          } finally { capture.restore(); }
          const result = JSON.parse(capture.logs.join("\n")).data;
          expect(result.deprecated).toEqual([id]);
          expect(result.playbooks[0].bullets).toMatchObject([
            { id, preview: "Retire the polluted advice", maturity: { after: "deprecated" } },
          ]);
          if (dryRun) expect(await readFile(env.playbookPath, "utf8")).toBe(original);
        }
        const [supported, orphan] = (await loadPlaybook(env.playbookPath)).bullets;
        expect(supported.deprecated).toBe(false);
        expect(supported.sourceSessions).toEqual([GENUINE]);
        expect(orphan.deprecated).toBe(true);
        expect(orphan.sourceSessions).toEqual([]);
      });
    });
  });
});
