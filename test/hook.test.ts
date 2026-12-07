/**
 * Tests for `cm hook` -- SessionEnd auto-reflection.
 */
import { describe, expect, it } from "bun:test";
import { appendFile, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import yaml from "yaml";
import {
  decideSessionEnd,
  drainSessionReflection,
  HOOK_ACTIVE_ENV,
  hookCommand,
  promptContext,
  removeSessionEndHook,
  resolveSettingsPath,
  SESSION_END_HOOK_ARGS,
  SESSION_END_HOOK_NAME,
  SESSION_END_HOOK_STATUS,
  upsertSessionEndHook,
} from "../src/commands/hook.js";
import { resolveCliSubprocessCwd, slugifyProjectDir } from "../src/subprocess-tag.js";
import { withTempCassHome, type TestEnv } from "./helpers/temp.js";
import { createTestBullet, createTestConfig, createTestPlaybook } from "./helpers/factories.js";
import { ProcessedLog } from "../src/tracking.js";
import type { ProcessedEntry } from "../src/types.js";

const CMD = `cm ${SESSION_END_HOOK_ARGS}`;

describe("prompt-time playbook retrieval", () => {
  for (const [agent, event, timeout] of [
    ["claude", "UserPromptSubmit", 5],
    ["gemini", "BeforeAgent", 5000],
  ] as const) {
    it(`manages ${event} independently, preserving shared matcher groups and reflection`, async () => {
      await withTempCassHome(async env => {
        await inDir(env.home, async () => {
          const settings = (await resolveSettingsPath("project", agent))!;
          const sibling = { type: "command", command: "check-prompt" };
          await mkdir(path.dirname(settings), { recursive: true });
          await writeFile(settings, JSON.stringify({ hooks: {
            [event]: [{ hooks: [sibling] }], SessionEnd: [{ hooks: [{ type: "command", command: CMD }] }],
          } }));
          const flags = { project: true, context: true, agent };
          expect((await runHookJson("install", flags)).data.hookCommand).toBe("cm hook prompt-context");
          let saved = JSON.parse(await readFile(settings, "utf8"));
          const owned = saved.hooks[event][1].hooks[0];
          expect(owned.timeout).toBe(timeout);
          saved.hooks[event] = [{ matcher: "custom", hooks: [sibling, owned] }];
          await writeFile(settings, JSON.stringify(saved));
          expect((await runHookJson("install", { ...flags, command: "custom-adapter" })).data.replaced).toBe(true);
          const status = (await runHookJson("status")).data.scopes.find((s: any) => s.scope === "project" && s.agent === agent);
          expect(status).toMatchObject({ installed: true, promptContext: true });
          expect((await runHookJson("uninstall", flags)).data.removed).toBe(true);
          saved = JSON.parse(await readFile(settings, "utf8"));
          expect(saved.hooks[event]).toEqual([{ matcher: "custom", hooks: [sibling] }]);
          expect(saved.hooks.SessionEnd[0].hooks[0].command).toBe(CMD);
        });
      });
    });
  }

  it("uses the payload workspace, redacts learned rules and labels pitfalls without persisting prompts", async () => {
    await withTempCassHome(async env => {
      const workspace = path.join(env.home, "service");
      const other = path.join(env.home, "other-project");
      execFileSync("git", ["init", "-q", workspace]);
      await mkdir(path.join(workspace, ".cass"), { recursive: true });
      execFileSync("git", ["init", "-q", other]);
      await mkdir(path.join(other, ".cass"), { recursive: true });
      await writeFile(path.join(other, ".cass/config.json"), JSON.stringify({ sanitization: { extraPatterns: ["HIDDEN_REGION"] } }));
      const backendProbe = path.join(env.home, "backend-probed");
      const cassPath = path.join(env.home, "cass");
      await writeFile(cassPath, `#!/bin/sh\ntouch "${backendProbe}"\nexit 1\n`, { mode: 0o755 });
      await writeFile(env.configPath, JSON.stringify(createTestConfig({
        playbookPath: env.playbookPath, semanticSearchEnabled: true, cassPath, minRelativeRelevance: 0,
      })));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-named", workspace: other, scope: "language", scopeKey: "rust",
          content: "Run migration checks for HIDDEN_REGION." }),
        createTestBullet({ id: "b-foreign", scope: "workspace", workspace: other, content: "Unrelated project's migration." }),
      ])));
      await writeFile(path.join(workspace, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-portable", scope: "workspace", isNegative: true, content: "Skipping migration backups." }),
      ])));
      const payload = { cwd: workspace, prompt: "PRIVATE_PROMPT: review migration", session_id: "abc" };
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/cm.ts"), "hook", "prompt-context"], {
        cwd: other, stdin: new Blob([JSON.stringify({ ...payload, hook_event_name: "UserPromptSubmit" })]),
        env: { ...process.env, CASS_CONTEXT_LOG: "1" }, stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code).toBe(0);
      expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
      const briefing = JSON.parse(out).hookSpecificOutput.additionalContext;
      expect(briefing).toContain("Rule (language: rust) [b-named]");
      expect(briefing).toContain("[REDACTED]");
      expect(briefing).toContain("Pitfall [b-portable]");
      expect(out + err).not.toMatch(/PRIVATE_PROMPT|b-foreign|HIDDEN_REGION/);
      const gemini = await promptContext({ ...payload, hook_event_name: "BeforeAgent" });
      expect(gemini).toEqual({ hookSpecificOutput: { additionalContext: briefing } });
      expect(existsSync(backendProbe)).toBe(false);
      expect(existsSync(path.join(workspace, ".cass/context-log.jsonl"))).toBe(false);
      expect(existsSync(path.join(env.cassMemoryDir, "context-log.jsonl"))).toBe(false);
      expect(existsSync(path.join(env.cassMemoryDir, "hooks.log"))).toBe(false);
    });
  });

  it("leaves irrelevant prompts, oversized instructions, and nested cm invocations alone", async () => {
    await withTempCassHome(async env => {
      const input = { hook_event_name: "BeforeAgent", cwd: env.home, prompt: "migration" };
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-long", content: "migration ".repeat(450) }),
      ])));
      expect(await promptContext(input)).toEqual({});
      expect(await promptContext({ ...input, prompt: "volcanology" })).toEqual({});
      expect(await promptContext({ ...input, hook_event_name: "SessionEnd" })).toEqual({});
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createTestBullet({ id: "b-known", content: "Check migration state." }),
      ])));
      const previous = process.env[HOOK_ACTIVE_ENV];
      process.env[HOOK_ACTIVE_ENV] = "1";
      try {
        expect(await promptContext(input)).toEqual({});
      } finally {
        if (previous === undefined) delete process.env[HOOK_ACTIVE_ENV];
        else process.env[HOOK_ACTIVE_ENV] = previous;
      }
    });
  });
});

function captureConsole() {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: any[]) => logs.push(args.map(String).join(" "));
  console.error = () => {};
  return {
    logs,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

async function inDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const original = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(original);
  }
}

async function runHookJson(
  action: Parameters<typeof hookCommand>[0],
  flags: Parameters<typeof hookCommand>[1] = {},
) {
  const capture = captureConsole();
  try {
    await hookCommand(action, { ...flags, json: true });
  } finally {
    capture.restore();
  }
  return JSON.parse(capture.logs.join("\n"));
}

describe("upsertSessionEndHook / removeSessionEndHook", () => {
  it("adds the hook to empty settings", () => {
    const settings: Record<string, any> = {};
    expect(upsertSessionEndHook(settings, CMD)).toBe(false);
    expect(settings.hooks.SessionEnd).toEqual([{
      hooks: [{ type: "command", command: CMD, statusMessage: SESSION_END_HOOK_STATUS }],
    }]);
  });

  it("is idempotent and preserves other hooks", () => {
    const other = { hooks: [{ type: "command", command: "notify-send done" }] };
    const settings: Record<string, any> = {
      model: "x",
      hooks: { SessionEnd: [other], PreToolUse: [{ matcher: "Bash", hooks: [] }] },
    };
    upsertSessionEndHook(settings, CMD);
    expect(upsertSessionEndHook(settings, `/abs/cm ${SESSION_END_HOOK_ARGS}`)).toBe(true);
    expect(settings.hooks.SessionEnd).toHaveLength(2);
    expect(settings.hooks.SessionEnd[0]).toEqual(other);
    expect(settings.hooks.SessionEnd[1].hooks[0].command).toBe(`/abs/cm ${SESSION_END_HOOK_ARGS}`);
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.model).toBe("x");
  });

  it("removes only cm's entry and cleans up empty containers", () => {
    const other = { hooks: [{ type: "command", command: "notify-send done" }] };
    const settings: Record<string, any> = { hooks: { SessionEnd: [other] } };
    upsertSessionEndHook(settings, CMD);
    expect(removeSessionEndHook(settings)).toBe(true);
    expect(settings.hooks.SessionEnd).toEqual([other]);
    const onlyCm: Record<string, any> = {};
    upsertSessionEndHook(onlyCm, CMD);
    expect(removeSessionEndHook(onlyCm)).toBe(true);
    expect(onlyCm).toEqual({});
    expect(removeSessionEndHook({})).toBe(false);
  });

  it("updates only owned commands while preserving matcher groups and sibling hooks", () => {
    const first = { type: "command", command: "notify-send before" };
    const last = { type: "command", command: "notify-send after", timeout: 20 };
    const settings: Record<string, any> = {
      hooks: {
        SessionEnd: [{
          matcher: "logout",
          sequential: true,
          hooks: [first, { type: "command", command: CMD, timeout: 30 }, last],
        }],
      },
    };
    const updated = `/new/cm ${SESSION_END_HOOK_ARGS}`;
    expect(upsertSessionEndHook(settings, updated)).toBe(true);
    expect(settings.hooks.SessionEnd).toEqual([{
      matcher: "logout",
      sequential: true,
      hooks: [first, { type: "command", command: updated, timeout: 30, statusMessage: SESSION_END_HOOK_STATUS }, last],
    }]);
    expect(removeSessionEndHook(settings)).toBe(true);
    expect(settings.hooks.SessionEnd).toEqual([{
      matcher: "logout",
      sequential: true,
      hooks: [first, last],
    }]);
    expect(removeSessionEndHook(settings)).toBe(false);
  });

  it("preserves distinct matcher scopes when updating multiple owned commands", () => {
    const settings: Record<string, any> = {
      hooks: {
        SessionEnd: [
          { matcher: "logout", hooks: [{ type: "command", command: CMD }] },
          { matcher: "clear", hooks: [{ type: "command", command: CMD, timeout: 15 }] },
        ],
      },
    };
    expect(upsertSessionEndHook(settings, CMD, "gemini")).toBe(true);
    expect(settings.hooks.SessionEnd.map((entry: any) => entry.matcher)).toEqual(["logout", "clear"]);
    expect(settings.hooks.SessionEnd[1].hooks[0]).toEqual({
      type: "command", command: CMD, timeout: 15, name: "cass-memory-reflect",
    });
    expect(removeSessionEndHook(settings)).toBe(true);
    expect(settings).toEqual({});
  });

  for (const command of [
    CMD,
    "/usr/local/bin/cass-memory hook session-end",
    "'/opt/My'\\''s tools/cm' hook session-end",
    "'/opt/My tools/bun' '/work/My project/src/cm.ts' hook session-end",
    '"/opt/My tools/cm" hook session-end',
    "'/downloads/cass-memory-linux-x64' hook session-end",
  ]) {
    it(`recognizes a legacy generated invocation: ${command}`, () => {
      const settings: Record<string, any> = {
        hooks: { SessionEnd: [{ hooks: [{ type: "command", command }] }] },
      };
      expect(removeSessionEndHook(settings)).toBe(true);
      expect(settings).toEqual({});
    });
  }

  for (const command of [
    "notify-send 'hook session-end completed'",
    "printf '%s' 'cm hook session-end'",
    "'cm hook session-end'",
    "unrelated-tool hook session-end",
    "cm hook session-end-other",
    "cm hook session-end && notify-send finished",
    "cm\nhook session-end",
    "/tools/{first,second}/cm hook session-end",
    "/tools/*/cm hook session-end",
    "/opt/company/reflect-wrapper",
    "bun '/unfinished/cm.ts hook session-end",
  ]) {
    it(`preserves unowned commands without interpreting mentioned hook text: ${command}`, () => {
      const unrelated = { type: "command", command };
      const settings: Record<string, any> = {
        hooks: { SessionEnd: [{ matcher: "exit", hooks: [unrelated] }] },
      };
      expect(removeSessionEndHook(settings)).toBe(false);
      expect(upsertSessionEndHook(settings, CMD)).toBe(false);
      expect(settings.hooks.SessionEnd[0]).toEqual({ matcher: "exit", hooks: [unrelated] });
      expect(removeSessionEndHook(settings)).toBe(true);
      expect(settings.hooks.SessionEnd).toEqual([{ matcher: "exit", hooks: [unrelated] }]);
    });
  }
});

describe("decideSessionEnd", () => {
  it("reflects an existing transcript", async () => {
    await withTempCassHome(async (env) => {
      const t = path.join(env.home, "s.jsonl");
      await writeFile(t, "{}\n");
      const d = await decideSessionEnd({ transcript_path: t, cwd: env.home }, { env: {} });
      expect(d.action).toBe("reflect");
      expect(d.transcriptPath).toBe(t);
      expect(d.cwd).toBe(env.home);
    });
  });

  it("skips inside a background reflect (loop guard)", async () => {
    const d = await decideSessionEnd(
      { transcript_path: "/tmp/x.jsonl" },
      { env: { [HOOK_ACTIVE_ENV]: "1" } },
    );
    expect(d.action).toBe("skip");
  });

  it("skips cm's own LLM subprocess transcripts", async () => {
    await withTempCassHome(async (env) => {
      const slug = slugifyProjectDir(resolveCliSubprocessCwd()!);
      const dir = path.join(env.home, ".claude", "projects", slug);
      await mkdir(dir, { recursive: true });
      const t = path.join(dir, "s.jsonl");
      await writeFile(t, "{}\n");
      const d = await decideSessionEnd({ transcript_path: t }, { env: {} });
      expect(d.action).toBe("skip");
      expect(d.reason).toContain("subprocess");
    });
  });

  it("skips missing or absent transcripts", async () => {
    expect((await decideSessionEnd({}, { env: {} })).action).toBe("skip");
    expect((await decideSessionEnd({ transcript_path: 42 }, { env: {} })).action).toBe("skip");
    expect(
      (await decideSessionEnd({ transcript_path: "/nonexistent/s.jsonl" }, { env: {} })).action,
    ).toBe("skip");
  });
});

describe("cm hook install / status / uninstall", () => {
  it("round-trips through explicit shared project settings without touching other keys", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "proj");
      const settingsPath = path.join(project, ".claude", "settings.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }));

      await inDir(project, async () => {
        let capture = captureConsole();
        try {
          await hookCommand("install", { json: true, project: true, command: CMD });
        } finally {
          capture.restore();
        }
        const installed = JSON.parse(capture.logs.join("\n"));
        expect(installed.data.installed).toBe(true);
        expect(installed.data.scope).toBe("project");
        expect(installed.data.shared).toBe(true);
        expect(await readFile(installed.data.settingsPath, "utf-8")).toContain(CMD);

        capture = captureConsole();
        try {
          await hookCommand("status", { json: true });
        } finally {
          capture.restore();
        }
        expect(JSON.parse(capture.logs.join("\n")).data.autoReflect).toBe(true);

        capture = captureConsole();
        try {
          await hookCommand("uninstall", { json: true, project: true });
        } finally {
          capture.restore();
        }
        expect(JSON.parse(capture.logs.join("\n")).data.removed).toBe(true);
      });

      const after = JSON.parse(await readFile(settingsPath, "utf-8"));
      expect(after).toEqual({ permissions: { allow: ["Bash(ls)"] } });
    });
  });

  it("refuses to overwrite an unparseable settings file", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "proj2");
      const settingsPath = path.join(env.home, ".claude", "settings.json");
      await mkdir(project, { recursive: true });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "{ // comments are not JSON\n}");
      await inDir(project, async () => {
        const capture = captureConsole();
        try {
          await hookCommand("install", { json: true, command: CMD });
        } finally {
          capture.restore();
        }
      });
      expect(await readFile(settingsPath, "utf-8")).toBe("{ // comments are not JSON\n}");
    });
  });

  it("session-end never throws, even with nothing to do", async () => {
    await withTempCassHome(async () => {
      const capture = captureConsole();
      try {
        await hookCommand("session-end", { json: true, transcript: "/nonexistent/s.jsonl" });
      } finally {
        capture.restore();
      }
      expect(JSON.parse(capture.logs.join("\n")).data.action).toBe("skip");
    });
  });
});

describe("cm hook private defaults and explicit shared settings", () => {
  for (const agent of ["claude", "gemini"] as const) {
    it(`keeps ${agent} project settings unchanged when installing and uninstalling by default`, async () => {
      await withTempCassHome(async (env) => {
        const project = path.join(env.home, `project-${agent}`);
        const projectSettings = path.join(project, `.${agent}`, "settings.json");
        const userSettings = path.join(env.home, `.${agent}`, "settings.json");
        const existingProject = JSON.stringify({
          hooks: { SessionEnd: [{ hooks: [{ type: "command", command: CMD }] }] },
          permissions: { allow: ["Bash(ls)"] },
        }, null, 4);
        const existingUser = { theme: "dark", hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "notify-send done" }] }] } };
        await mkdir(path.dirname(projectSettings), { recursive: true });
        await mkdir(path.dirname(userSettings), { recursive: true });
        await writeFile(projectSettings, existingProject);
        await writeFile(userSettings, JSON.stringify(existingUser));
        await inDir(project, async () => {
          const installed = await runHookJson("install", { agent, command: CMD });
          expect(installed.data.scope).toBe("user");
          expect(installed.data.shared).toBe(false);
          expect(installed.data.settingsPath).toBe(userSettings);
          expect(await readFile(projectSettings, "utf-8")).toBe(existingProject);

          const status = (await runHookJson("status")).data;
          expect(status.scopes.find((s: any) => s.agent === agent && s.scope === "user").installed).toBe(true);
          expect(status.scopes.find((s: any) => s.agent === agent && s.scope === "project")).toMatchObject({ installed: true, shared: true });

          expect((await runHookJson("uninstall", { agent })).data.removed).toBe(true);
          expect(JSON.parse(await readFile(userSettings, "utf-8"))).toEqual(existingUser);
          expect(await readFile(projectSettings, "utf-8")).toBe(existingProject);

          expect((await runHookJson("uninstall", { agent, project: true })).data.removed).toBe(true);
          expect(JSON.parse(await readFile(projectSettings, "utf-8"))).toEqual({ permissions: { allow: ["Bash(ls)"] } });
          expect(JSON.parse(await readFile(userSettings, "utf-8"))).toEqual(existingUser);
        });
      });
    });

    it(`keeps a custom ${agent} command identifiable through reinstall, status and uninstall`, async () => {
      await withTempCassHome(async (env) => {
        const settingsPath = path.join(env.home, `.${agent}`, "settings.json");
        const unrelated = {
          type: "command", command: "notify-send 'hook session-end completed'", timeout: 10,
        };
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [unrelated] }] } }));
        const firstCommand = "/opt/company/reflect-wrapper";
        const nextCommand = "/opt/company/new-reflect-wrapper --background";
        const first = await runHookJson("install", { agent, command: firstCommand });
        expect(first.data.replaced).toBe(false);
        const second = await runHookJson("install", { agent, command: nextCommand });
        expect(second.data.replaced).toBe(true);

        const saved = JSON.parse(await readFile(settingsPath, "utf-8"));
        expect(saved.hooks.SessionEnd).toHaveLength(2);
        expect(saved.hooks.SessionEnd[0].hooks).toEqual([unrelated]);
        expect(saved.hooks.SessionEnd[1].hooks).toEqual([agent === "gemini"
          ? { type: "command", command: nextCommand, name: SESSION_END_HOOK_NAME }
          : { type: "command", command: nextCommand, statusMessage: SESSION_END_HOOK_STATUS }]);
        const status = (await runHookJson("status")).data;
        expect(status.scopes.find((scope: any) => scope.agent === agent && scope.scope === "user"))
          .toMatchObject({ installed: true, hookCommand: nextCommand });
        expect((await runHookJson("uninstall", { agent })).data.removed).toBe(true);
        expect(JSON.parse(await readFile(settingsPath, "utf-8"))).toEqual({ hooks: { SessionEnd: [{ hooks: [unrelated] }] } });
        expect((await runHookJson("status")).data.scopes.find((scope: any) => scope.agent === agent && scope.scope === "user").installed).toBe(false);
      });
    });
  }

  it("rejects contradictory scope flags before either settings file is changed", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "project-conflict");
      const paths = [path.join(project, ".claude", "settings.json"), path.join(env.home, ".claude", "settings.json")];
      const before = JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command: CMD }] }] } });
      for (const settingsPath of paths) {
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, before);
      }
      await inDir(project, async () => {
        for (const action of ["install", "uninstall"] as const) {
          const result = await runHookJson(action, { project: true, global: true, command: CMD });
          expect(result.success).toBe(false);
          expect(result.error.message).toContain("--global and --project");
          for (const settingsPath of paths) expect(await readFile(settingsPath, "utf-8")).toBe(before);
        }
      });
    });
  });

  it("uses CLAUDE_CONFIG_DIR consistently for install, status and uninstall", async () => {
    await withTempCassHome(async (env) => {
      const previous = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = "~/custom-claude";
      try {
        const expected = path.join(env.home, "custom-claude", "settings.json");
        expect(await resolveSettingsPath("user", "claude")).toBe(expected);
        const install = await runHookJson("install", { command: CMD });
        expect(install.data.settingsPath).toBe(expected);
        const status = (await runHookJson("status")).data;
        expect(status.scopes.find((s: any) => s.agent === "claude" && s.scope === "user")).toMatchObject({ installed: true, settingsPath: expected });
        const uninstall = await runHookJson("uninstall");
        expect(uninstall.data.settingsPath).toBe(expected);
        expect(uninstall.data.removed).toBe(true);
      } finally {
        if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = previous;
      }
    });
  });

  it("writes a portable command only after explicit CLI --project selection", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "project-cli");
      await mkdir(project, { recursive: true });
      const child = Bun.spawn([
        process.execPath,
        path.join(import.meta.dir, "../src/cm.ts"),
        "hook", "install", "--project", "--json",
      ], { cwd: project, env: process.env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      const result = JSON.parse(stdout).data;
      expect(result.scope).toBe("project");
      expect(result.shared).toBe(true);
      expect(result.hookCommand).toBe(CMD);
      expect(result.settingsPath).toBe(path.join(project, ".claude", "settings.json"));
    });
  });

  it("discloses shared installations and how to remove older project hooks", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "project-disclosure");
      await mkdir(project, { recursive: true });
      await inDir(project, async () => {
        const capture = captureConsole();
        try {
          await hookCommand("install", { project: true, command: CMD });
          await hookCommand("status");
        } finally {
          capture.restore();
        }
        const output = capture.logs.join("\n");
        expect(output).toContain("committing this file enables the hook for teammates");
        expect(output).toContain("configured LLM provider");
        expect(output).toContain("hook uninstall --project");
      });
    });
  });
});

describe("cm hook human output and edge cases", () => {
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

  it("install, status and uninstall print what they did", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "proj-h");
      await mkdir(project, { recursive: true });
      await inDir(project, async () => {
        const cap = captureAll();
        try {
          await hookCommand("install", { command: CMD });
          await hookCommand("install", { command: CMD }); // second time: "Updated"
          await hookCommand("status", {});
          await hookCommand("uninstall", {});
          await hookCommand("uninstall", {}); // nothing left
          await hookCommand("status", {});
        } finally {
          cap.restore();
        }
        const out = cap.text();
        expect(out).toContain("Installed SessionEnd auto-reflect hook");
        expect(out).toContain("Updated SessionEnd auto-reflect hook");
        expect(out).toMatch(/user\s+installed/);
        expect(out).toContain("for your user across projects");
        expect(out).toContain("configured LLM provider");
        expect(out).toContain("Removed the auto-reflect hook");
        expect(out).toContain("No cm auto-reflect hook");
        expect(out).toContain("hook install");
      });
    });
  });

  it("--global targets the user settings file", async () => {
    await withTempCassHome(async (env) => {
      const cap = captureConsole();
      try {
        await hookCommand("install", { json: true, global: true, command: CMD });
      } finally {
        cap.restore();
      }
      const data = JSON.parse(cap.logs.join("\n")).data;
      expect(data.scope).toBe("user");
      expect(data.settingsPath).toBe(path.join(env.home, ".claude", "settings.json"));
    });
  });

  it("uninstall refuses to touch an unparseable settings file", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "proj-bad");
      const settingsPath = path.join(env.home, ".claude", "settings.json");
      await mkdir(project, { recursive: true });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, "not json");
      await inDir(project, async () => {
        const cap = captureConsole();
        try {
          await hookCommand("uninstall", { json: true });
        } finally {
          cap.restore();
        }
      });
      expect(await readFile(settingsPath, "utf-8")).toBe("not json");
    });
  });

  it("session-end skips a nested run and logs why", async () => {
    await withTempCassHome(async (env) => {
      const t = path.join(env.home, "s.jsonl");
      await writeFile(t, "{}\n");
      const prev = process.env[HOOK_ACTIVE_ENV];
      process.env[HOOK_ACTIVE_ENV] = "1";
      try {
        await hookCommand("session-end", { transcript: t });
      } finally {
        if (prev === undefined) delete process.env[HOOK_ACTIVE_ENV];
        else process.env[HOOK_ACTIVE_ENV] = prev;
      }
      const { hookLogPath } = await import("../src/commands/hook.js");
      expect(await readFile(hookLogPath(), "utf-8")).toContain("session-end skip: nested session");
    });
  });
});

describe("selfInvocation / defaultHookCommand", () => {
  it("re-invokes this cm and ends with the hook subcommand", async () => {
    const { selfInvocation, defaultHookCommand } = await import("../src/commands/hook.js");
    const argv = selfInvocation();
    expect(argv.length).toBeGreaterThanOrEqual(1);
    expect(defaultHookCommand().endsWith(SESSION_END_HOOK_ARGS)).toBe(true);
  });
});

describe("cm hook --agent gemini", () => {
  it("installs into user .gemini/settings.json with a named entry and shows in status", async () => {
    await withTempCassHome(async (env) => {
      const project = path.join(env.home, "proj-gem");
      await mkdir(project, { recursive: true });
      await inDir(project, async () => {
        let capture = captureConsole();
        try {
          await hookCommand("install", { json: true, agent: "gemini", command: CMD });
        } finally {
          capture.restore();
        }
        const data = JSON.parse(capture.logs.join("\n")).data;
        expect(data.agent).toBe("gemini");
        expect(data.scope).toBe("user");
        expect(data.shared).toBe(false);
        expect(data.settingsPath).toBe(path.join(env.home, ".gemini", "settings.json"));
        const saved = JSON.parse(await readFile(data.settingsPath, "utf-8"));
        expect(saved.hooks.SessionEnd[0].hooks[0]).toEqual({
          name: "cass-memory-reflect",
          type: "command",
          command: CMD,
        });

        capture = captureConsole();
        try {
          await hookCommand("status", { json: true });
        } finally {
          capture.restore();
        }
        const status = JSON.parse(capture.logs.join("\n")).data;
        expect(status.scopes.find((s: any) => s.agent === "gemini" && s.scope === "user").installed).toBe(true);
        expect(status.scopes.find((s: any) => s.agent === "gemini" && s.scope === "project").installed).toBe(false);
      });
    });
  });

  it("rejects an unknown agent", async () => {
    await withTempCassHome(async (env) => {
      await inDir(env.home, async () => {
        const capture = captureConsole();
        try {
          await hookCommand("install", { json: true, agent: "codex" });
        } finally {
          capture.restore();
        }
        expect(JSON.parse(capture.logs.join("\n")).success).toBe(false);
      });
    });
  });

  it("session-end skips sessions cm started as its own LLM (any agent)", async () => {
    const { CM_SUBPROCESS_ENV_VAR, CM_SUBPROCESS_ENV_VALUE } = await import("../src/subprocess-tag.js");
    const d = await decideSessionEnd(
      { transcript_path: "/home/u/.gemini/tmp/abc123/chats/session.json" },
      { env: { [CM_SUBPROCESS_ENV_VAR]: CM_SUBPROCESS_ENV_VALUE } },
    );
    expect(d.action).toBe("skip");
    expect(d.reason).toContain("subprocess");
  });
});

describe("finished-session hook continuation", () => {
  async function setupTranscript(env: TestEnv, count = 5) {
    await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
      createTestBullet({ id: "b-hook001", content: "Verify each completed source window before acknowledging it.",
        helpfulCount: 0, feedbackEvents: [] }),
    ])));
    await writeFile(env.configPath, JSON.stringify(createTestConfig({
      playbookPath: env.playbookPath, diaryDir: env.diaryDir,
      cassPath: path.join(env.home, "missing-cass"), validationEnabled: false,
      semanticSearchEnabled: false, reflectSessionMaxChars: 10_000,
    })));
    const transcript = path.join(env.home, "finished session.jsonl");
    const records = Array.from({ length: count }, (_, index) => ({
      role: index === count - 1 ? "assistant" : "user",
      content: `Record ${index}: Review the evidence carefully. ${"Explain this verification step. ".repeat(140)}` +
        (index === count - 1 ? "\n// [cass: helpful b-hook001] - the final source window was verified" : ""),
    }));
    await writeFile(transcript, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    return transcript;
  }

  async function runSessionEnd(
    env: TestEnv, args: string[], payload?: object, overrides: Record<string, string | undefined> = {},
  ) {
    const child = Bun.spawn([
      process.execPath, path.join(import.meta.dir, "../src/cm.ts"), "hook", "session-end", ...args, "--json",
    ], {
      cwd: env.home,
      env: {
        ...process.env, HOME: env.home, USERPROFILE: env.home, CASS_MEMORY_HOME: env.cassMemoryDir,
        CASS_MEMORY_LLM: "none", CM_REFLECTOR_STUBS: '[{"deltas":[]}]',
        CM_HOOK_ACTIVE: undefined, CASS_MEMORY_LLM_SUBPROCESS: undefined,
        NO_COLOR: "1", FORCE_COLOR: "0", ...overrides,
      },
      stdin: payload ? new Blob([JSON.stringify(payload)]) : "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { result: JSON.parse(stdout), stderr, code };
  }

  async function readEntry(env: TestEnv, transcript: string) {
    const ledger = new ProcessedLog(path.join(env.cassMemoryDir, "reflections/global.processed.log"));
    await ledger.load();
    return ledger.get(transcript);
  }

  it("commits every bounded window of a finished transcript without manual reflection", async () => {
    await withTempCassHome(async (env) => {
      const transcript = await setupTranscript(env);
      const { result, stderr, code } = await runSessionEnd(env, ["--transcript", transcript, "--wait"]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(result.data).toMatchObject({ exitCode: 0, drainStatus: "complete", passes: 3 });
      expect(await readEntry(env, transcript)).toMatchObject({ recordCount: 5, totalRecordCount: 5 });
      const learned = yaml.parse(await readFile(env.playbookPath, "utf8"));
      expect(learned.bullets[0].helpfulCount).toBe(1);

      const repeated = await runSessionEnd(env, ["--transcript", transcript, "--wait"]);
      expect(repeated.result.data).toMatchObject({ exitCode: 0, drainStatus: "complete", passes: 1 });
      const afterReplay = yaml.parse(await readFile(env.playbookPath, "utf8"));
      expect(afterReplay.bullets[0].feedbackEvents).toEqual(learned.bullets[0].feedbackEvents);
    });
  });

  it("detaches once and drains a spaced symlink using the payload workspace configuration", async () => {
    await withTempCassHome(async env => {
      const transcript = await setupTranscript(env, 3);
      const alias = path.join(env.home, "linked finished session.jsonl");
      await symlink(transcript, alias);
      const workspace = path.join(env.home, "hook project");
      execFileSync("git", ["init", "-q", workspace]);
      await mkdir(path.join(workspace, ".cass"), { recursive: true });
      await writeFile(path.join(workspace, ".cass/config.json"), JSON.stringify({ reflectSessionMaxChars: 10_000 }));
      const globalConfig = JSON.parse(await readFile(env.configPath, "utf8"));
      await writeFile(env.configPath, JSON.stringify({ ...globalConfig, reflectSessionMaxChars: 100_000 }));
      const { result, code } = await runSessionEnd(env, [], { transcript_path: alias, cwd: workspace });
      expect(code).toBe(0);
      expect(result.data.pid).toBeGreaterThan(0);
      const logPath = path.join(env.cassMemoryDir, "hooks.log");
      const deadline = Date.now() + 4000;
      let log = "";
      while (Date.now() < deadline) {
        log = await readFile(logPath, "utf8");
        if (log.includes("session-end complete:")) break;
        await Bun.sleep(25);
      }
      expect(log).toContain(`session-end complete: ${transcript} after 2 pass(es)`);
      expect(log.match(/session-end start worker:/g)).toHaveLength(1);
      expect(log).not.toContain("session-end skip: nested session");
      expect(await readEntry(env, transcript)).toMatchObject({ recordCount: 3, totalRecordCount: 3, sourceWorkspace: workspace });
      expect(await readEntry(env, alias)).toBeUndefined();
    });
  });

  for (const previouslyComplete of [false, true]) {
    it(`reports an exhausted budget without retrying or disrupting agent shutdown${previouslyComplete ? " after a completed transcript grows" : ""}`, async () => {
      await withTempCassHome(async env => {
        const transcript = await setupTranscript(env, 3);
        if (previouslyComplete) {
          const completed = await runSessionEnd(env, ["--transcript", transcript, "--wait"]);
          expect(completed.result.data.drainStatus).toBe("complete");
          await appendFile(transcript, JSON.stringify({ role: "user", content: "New source evidence arrived after the previous completed reflection. Review these subsequent changes carefully." }) + "\n");
        }
        let providerCalls = 0;
        const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
          providerCalls++;
          return new Response("Unexpected provider call", { status: 500 });
        } });
        try {
          const config = JSON.parse(await readFile(env.configPath, "utf8"));
          await writeFile(env.configPath, JSON.stringify({ ...config, baseUrl: provider.url.toString(), apiKey: "fixture-credential-never-transmitted" }));
          const costDir = path.join(env.cassMemoryDir, "cost");
          await mkdir(costDir, { recursive: true });
          const timestamp = new Date().toISOString();
          await writeFile(path.join(costDir, "total.json"), JSON.stringify({
            timeZone: "UTC", allTime: 50, lastUpdated: timestamp,
            currentDay: { day: timestamp.slice(0, 10), cost: 50 },
            currentMonth: { month: timestamp.slice(0, 7), cost: 50 },
          }));
          const { result, code } = await runSessionEnd(env, ["--transcript", transcript, "--wait"], undefined, {
            CASS_MEMORY_LLM: undefined, CM_REFLECTOR_STUBS: undefined,
          });
          expect(code).toBe(0);
          expect(result.data).toMatchObject({ drainStatus: "failed", passes: 1 });
          expect(result.data.exitCode).not.toBe(0);
          expect(providerCalls).toBe(0);
          expect(await readEntry(env, transcript)).toMatchObject({ status: "failed" });
          if (previouslyComplete) expect((await readEntry(env, transcript))?.recordCount).toBe(3);
          const log = await readFile(path.join(env.cassMemoryDir, "hooks.log"), "utf8");
          expect(log).toContain("Daily budget exceeded");
          expect(log).toContain("session-end failed:");
        } finally { provider.stop(true); }
      });
    });
  }
});

describe("finished-session drain stop conditions", () => {
  const transcript = "/sessions/finished session.jsonl";
  const entry = (recordCount: number, totalRecordCount: number): ProcessedEntry => ({
    sessionPath: transcript, processedAt: "2026-01-01T00:00:00Z", deltasGenerated: 0, recordCount, totalRecordCount,
  });
  const pending = (processedRecords: number, totalRecords: number, sessionPath = transcript) => ({
    sessionPath, processedRecords, totalRecords, pendingRecords: totalRecords - processedRecords,
  });
  const output = (data: object = {}) => JSON.stringify({
    success: true, command: "reflect", data: { sessionsProcessed: 1, errors: [], ...data },
  });

  it("drains bounded feedback while disabled and stops pending at the observed end", async () => {
    let cursor: ProcessedEntry | undefined;
    let calls = 0;
    const result = await drainSessionReflection(transcript, async () => {
      if (++calls > 3) throw new Error("Deferred extraction must not spin");
      cursor = { ...entry(0, calls === 1 ? 3 : 5), deferredReflection: {
        reason: "llm-disabled", feedbackRecordCount: calls, feedbackPrefixHash: "a".repeat(64),
      } };
      return { exitCode: 0, stdout: output({ sessionsProcessed: 0,
        pendingSessions: [pending(0, cursor.totalRecordCount!)],
        deferredSessions: [{ sessionPath: transcript, reason: "llm-disabled", blocked: true,
          reflectedRecords: 0, feedbackRecords: calls }],
      }) };
    }, async () => cursor);
    expect(result).toMatchObject({ drainStatus: "pending", passes: 3, pendingRecords: 5 });
    expect(result.stopReason).toContain("Enable LLM reflection");
    expect(cursor?.recordCount).toBe(0);
    expect(calls).toBe(3);
  });

  it("does not spin when all feedback is saved or text-only extraction remains deferred", async () => {
    for (const cursor of [
      { ...entry(0, 3), deferredReflection: { reason: "llm-disabled" as const,
        feedbackRecordCount: 3, feedbackPrefixHash: "a".repeat(64) } },
      { sessionPath: transcript, processedAt: "2026-01-01T00:00:00Z", deltasGenerated: 0,
        deferredReflection: { reason: "llm-disabled" as const, feedbackTextHash: "a".repeat(64) } },
    ]) {
      let calls = 0;
      const result = await drainSessionReflection(transcript, async () => {
        if (++calls > 1) throw new Error("Unchanged deferred source must not be retried");
        return { exitCode: 0, stdout: output({ sessionsProcessed: 0,
          deferredSessions: [{ sessionPath: transcript, reason: "llm-disabled", blocked: true }],
        }) };
      }, async () => cursor);
      expect(result).toMatchObject({ drainStatus: "pending", passes: 1 });
      expect(result.stopReason).toContain("Enable LLM reflection");
    }
  });

  it("drains extraction once enabled without demanding feedback progress", async () => {
    let calls = 0;
    let cursor: ProcessedEntry = { ...entry(0, 3), deferredReflection: {
      reason: "llm-disabled", feedbackRecordCount: 3, feedbackPrefixHash: "a".repeat(64),
    } };
    const result = await drainSessionReflection(transcript, async () => {
      if (++calls > 3) throw new Error("Completed extraction must not be retried");
      cursor = { ...entry(calls, 3), ...(calls < 3 ? { deferredReflection: cursor.deferredReflection } : {}) };
      return { exitCode: 0, stdout: output(calls < 3 ? {
        pendingSessions: [pending(calls, 3)],
        deferredSessions: [{ sessionPath: transcript, reason: "llm-disabled", blocked: false,
          reflectedRecords: calls, feedbackRecords: 3 }],
      } : {}) };
    }, async () => cursor);
    expect(result).toEqual({ exitCode: 0, drainStatus: "complete", passes: 3 });
  });

  it("rejects a deferred result whose feedback boundary was not committed", async () => {
    const result = await drainSessionReflection(transcript, async () => ({
      exitCode: 0, stdout: output({ sessionsProcessed: 0,
        deferredSessions: [{ sessionPath: transcript, reason: "llm-disabled", blocked: true,
          reflectedRecords: 0, feedbackRecords: 3 }],
      }),
    }), async () => ({ ...entry(0, 3), deferredReflection: {
      reason: "llm-disabled", feedbackRecordCount: 2, feedbackPrefixHash: "a".repeat(64),
    } }));
    expect(result).toMatchObject({ drainStatus: "failed", passes: 1 });
    expect(result.stopReason).toContain("does not match the durable");
  });

  it("checks newly appended feedback after recovering an unrelated commit", async () => {
    let calls = 0;
    let cursor: ProcessedEntry = { ...entry(0, 3), deferredReflection: {
      reason: "llm-disabled", feedbackRecordCount: 3, feedbackPrefixHash: "a".repeat(64),
    } };
    const result = await drainSessionReflection(transcript, async () => {
      if (++calls > 2) throw new Error("Disabled extraction must stop after catching up feedback");
      if (calls === 2) cursor = { ...entry(0, 4), deferredReflection: {
        reason: "llm-disabled", feedbackRecordCount: 4, feedbackPrefixHash: "b".repeat(64),
      } };
      return { exitCode: 0, stdout: output({ sessionsProcessed: 0,
        ...(calls === 1 ? { recoveredCommits: [{ id: "unrelated", sessionsProcessed: 1 }] } : {}),
        pendingSessions: [pending(0, cursor.totalRecordCount!)],
        deferredSessions: [{ sessionPath: transcript, reason: "llm-disabled", blocked: true,
          reflectedRecords: 0, feedbackRecords: cursor.deferredReflection!.feedbackRecordCount }],
      }) };
    }, async () => cursor);
    expect(result).toMatchObject({ drainStatus: "pending", passes: 2, pendingRecords: 4 });
    expect(result.stopReason).toContain("Enable LLM reflection");
  });

  it("stops at an unchanged committed boundary instead of repeatedly spending on the same window", async () => {
    let calls = 0;
    const result = await drainSessionReflection(transcript, async () => {
      if (++calls > 1) throw new Error("Unexpected retry of an unchanged source");
      return { exitCode: 0, stdout: output({ pendingSessions: [pending(2, 5)] }) };
    }, async () => entry(2, 5));
    expect(result).toMatchObject({ exitCode: 1, drainStatus: "pending", passes: 1, pendingRecords: 3 });
    expect(result.stopReason).toContain("no committed record progress");
    expect(calls).toBe(1);
  });

  it("ignores other pending transcripts and accepts concurrent durable advancement of its own source", async () => {
    for (const includeOwnBoundary of [false, true]) {
      let reads = 0;
      const result = await drainSessionReflection(transcript, async () => ({
        exitCode: 0,
        stdout: output({ pendingSessions: [pending(1, 99, "/sessions/unrelated.jsonl"),
          ...(includeOwnBoundary ? [pending(3, 5)] : [])] }),
      }), async () => ++reads === 1 ? entry(2, 5) : entry(5, 5));
      expect(result).toEqual({ exitCode: 0, drainStatus: "complete", passes: 1 });
    }
  });

  it("does not acknowledge an uncommitted or absent cursor based on successful child output", async () => {
    const uncommitted = await drainSessionReflection(transcript, async () => ({
      exitCode: 0, stdout: output({ pendingSessions: [pending(3, 5)] }),
    }), async () => entry(2, 5));
    expect(uncommitted.drainStatus).toBe("failed");
    expect(uncommitted.stopReason).toContain("does not match the durable");
    const absent = await drainSessionReflection(transcript, async () => ({
      exitCode: 0, stdout: output({ sessionsProcessed: 0 }),
    }), async () => undefined);
    expect(absent).toMatchObject({ exitCode: 1, drainStatus: "pending", passes: 1 });
  });

  it("bounds work to the first observed end when another process keeps appending", async () => {
    let cursor: ProcessedEntry | undefined;
    let calls = 0;
    const result = await drainSessionReflection(transcript, async () => {
      calls++;
      if (calls > 3) throw new Error("Unexpected live transcript following");
      cursor = entry(calls * 2, calls === 1 ? 5 : calls * 2 + 2);
      return { exitCode: 0, stdout: output({ pendingSessions: [pending(cursor.recordCount!, cursor.totalRecordCount!)] }) };
    }, async () => cursor);
    expect(result).toMatchObject({ drainStatus: "pending", passes: 3, pendingRecords: 2 });
    expect(result.stopReason).toContain("grew during reflection");
    expect(calls).toBe(3);
  });

  it("allows one recovery-only pass before processing the requested source", async () => {
    for (const previous of [undefined, entry(3, 3)]) {
      let calls = 0;
      let cursor: ProcessedEntry | undefined = previous;
      const result = await drainSessionReflection(transcript, async () => {
        calls++;
        if (calls === 1) return { exitCode: 0, stdout: output({ sessionsProcessed: 0, recoveredCommits: [{ id: "interrupted", sessionsProcessed: 1 }] }) };
        cursor = entry(5, 5);
        return { exitCode: 0, stdout: output() };
      }, async () => cursor);
      expect(result).toEqual({ exitCode: 0, drainStatus: "complete", passes: 2 });
    }
  });

  it("does not loop through repeated unrelated commit recovery", async () => {
    let calls = 0;
    const result = await drainSessionReflection(transcript, async () => {
      if (++calls > 2) throw new Error("Unexpected repeated recovery");
      return { exitCode: 0, stdout: output({ sessionsProcessed: 0, recoveredCommits: [{ id: `unrelated-${calls}`, sessionsProcessed: 1 }] }) };
    }, async () => undefined);
    expect(result).toMatchObject({ exitCode: 1, drainStatus: "pending", passes: 2 });
    expect(calls).toBe(2);
  });

  for (const [name, pass] of [
    ["nonzero child status", { exitCode: 7, stdout: output() }],
    ["invalid JSON", { exitCode: 0, stdout: "not JSON" }],
    ["oversized output", { exitCode: 0, stdout: null }],
    ["reported failure", { exitCode: 0, stdout: JSON.stringify({ success: false, command: "reflect", data: { sessionsProcessed: 0, errors: ["Budget blocked"] } }) }],
  ] as const) {
    it(`stops immediately after ${name}`, async () => {
      let calls = 0;
      const result = await drainSessionReflection(transcript, async () => {
        calls++;
        return pass;
      }, async () => undefined);
      expect(result.drainStatus).toBe("failed");
      expect(result.exitCode).not.toBe(0);
      expect(result.passes).toBe(1);
      expect(calls).toBe(1);
    });
  }
});
