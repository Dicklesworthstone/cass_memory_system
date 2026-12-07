import { describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { diaryCommand } from "../src/commands/diary.js";
import {
  formatRawSession,
  generateDiaryFromContent,
  inferOutcome,
  selectCrossAgentRelated,
} from "../src/diary.js";
import type { CassHit } from "../src/types.js";
import { CM_SUBPROCESS_PAYLOAD_BEGIN } from "../src/subprocess-tag.js";
import { DEFAULT_CROSS_AGENT_ALLOWLIST, formatRemoteSessionReference } from "../src/utils.js";
import { createTestConfig, withTempCassHome, withTempDir } from "./helpers/index.js";

describe("Fast Diary Extraction", () => {
  describe("inferOutcome", () => {
    test("returns failure for content with error patterns", () => {
      expect(inferOutcome("Error: Failed to compile")).toBe("failure");
      expect(inferOutcome("The build failed with errors")).toBe("failure");
      expect(inferOutcome("TypeError: undefined is not a function")).toBe("failure");
      expect(inferOutcome("Traceback (most recent call last)")).toBe("failure");
      expect(inferOutcome("SyntaxError: Unexpected token")).toBe("failure");
    });

    test("returns success for content with success patterns", () => {
      expect(inferOutcome("Build completed successfully")).toBe("success");
      expect(inferOutcome("All tests passed")).toBe("success");
      expect(inferOutcome("Fixed the bug in the login flow")).toBe("success");
      expect(inferOutcome("The feature works correctly now")).toBe("success");
      expect(inferOutcome("Issue resolved")).toBe("success");
    });

    test("returns mixed for content with both patterns", () => {
      expect(inferOutcome("Error: Failed to compile but then it was fixed")).toBe("mixed");
      expect(inferOutcome("Had some errors but successfully resolved them")).toBe("mixed");
      expect(inferOutcome("TypeError occurred, but all tests pass now")).toBe("mixed");
    });

    test("keeps neutral content ungraded until an outcome is observed", () => {
      expect(inferOutcome("Working on the feature")).toBe("unknown");
      expect(inferOutcome("Added new functionality to the app")).toBe("unknown");
      expect(inferOutcome("Refactored the code")).toBe("unknown");
    });

    test("handles empty content", () => {
      expect(inferOutcome("")).toBe("unknown");
    });

    test("is case insensitive", () => {
      expect(inferOutcome("ERROR: something went wrong")).toBe("failure");
      expect(inferOutcome("error: something went wrong")).toBe("failure");
      expect(inferOutcome("SUCCESSFULLY completed")).toBe("success");
      expect(inferOutcome("Successfully completed")).toBe("success");
    });

    test("detects specific error types", () => {
      expect(inferOutcome("Cannot find module 'react'")).toBe("failure");
      expect(inferOutcome("Module not found")).toBe("failure");
      expect(inferOutcome("null reference exception")).toBe("failure");
      expect(inferOutcome("RuntimeError: stack overflow")).toBe("failure");
    });

    test("detects specific success patterns", () => {
      expect(inferOutcome("Build successful")).toBe("success");
      expect(inferOutcome("All tests pass")).toBe("success");
      expect(inferOutcome("It works now")).toBe("success");
      expect(inferOutcome("Done with the implementation")).toBe("success");
    });
  });

  describe("generateDiaryFromContent", () => {
    test("throws when content is empty after sanitization", async () => {
      await withTempDir("diary-empty", async (tmp) => {
        const config = createTestConfig({ diaryDir: tmp });
        await expect(generateDiaryFromContent("/tmp/session.jsonl", "   ", config)).rejects.toThrow(
          "Session content is empty after sanitization",
        );
      });
    });

    describe("agent provenance (#73)", () => {
      const content =
        "**user**: Please fix the failing build.\n\n**assistant**: Done, the build passes now.";

      async function withFastDiary<T>(
        fn: (config: ReturnType<typeof createTestConfig>) => Promise<T>,
      ): Promise<T> {
        const prev = process.env.CASS_MEMORY_LLM;
        process.env.CASS_MEMORY_LLM = "none";
        try {
          return await withTempDir("diary-agent", async (tmp) =>
            fn(createTestConfig({ diaryDir: tmp })),
          );
        } finally {
          if (prev === undefined) delete process.env.CASS_MEMORY_LLM;
          else process.env.CASS_MEMORY_LLM = prev;
        }
      }

      test("infers omp from an OMP session path when cass gave no hint", async () => {
        await withFastDiary(async (config) => {
          const diary = await generateDiaryFromContent(
            "/Users/u/.omp/agent/sessions/--Users-u-repo--/2026-09-01T10-00-00.jsonl",
            content,
            config,
          );
          expect(diary.agent).toBe("omp");
        });
      });

      test("prefers the cass-provided agent over path inference", async () => {
        await withFastDiary(async (config) => {
          const diary = await generateDiaryFromContent(
            "/tmp/exported/session.jsonl",
            content,
            config,
            { agent: "omp" },
          );
          expect(diary.agent).toBe("omp");
        });
      });

      test("canonicalizes the cass-provided agent (claude_code -> claude)", async () => {
        await withFastDiary(async (config) => {
          const diary = await generateDiaryFromContent(
            "/Users/u/.claude/projects/p/s.jsonl",
            content,
            config,
            { agent: "claude_code" },
          );
          expect(diary.agent).toBe("claude");
        });
      });

      test("falls back to path inference when the cass hint is unknown or empty", async () => {
        await withFastDiary(async (config) => {
          const fromUnknown = await generateDiaryFromContent(
            "C:\\Users\\u\\.omp\\agent\\sessions\\ws\\s.jsonl",
            content,
            config,
            { agent: "unknown" },
          );
          expect(fromUnknown.agent).toBe("omp");

          const fromEmpty = await generateDiaryFromContent(
            "/Users/u/.codex/sessions/s.jsonl",
            content,
            config,
            { agent: "  " },
          );
          expect(fromEmpty.agent).toBe("codex");

          const nothing = await generateDiaryFromContent("/tmp/nowhere/s.jsonl", content, config);
          expect(nothing.agent).toBe("unknown");
        });
      });

      test("keeps cass's codebuff attribution for the shared Codebuff/Freebuff store (#69)", async () => {
        await withFastDiary(async (config) => {
          const chat = "/home/u/.config/manicode/projects/app/chats/1/chat-messages.json";
          const hinted = await generateDiaryFromContent(chat, content, config, {
            agent: "codebuff",
          });
          expect(hinted.agent).toBe("codebuff");
          // Passed directly (no cass hint): the default store path says the same.
          const fromPath = await generateDiaryFromContent(chat, content, config);
          expect(fromPath.agent).toBe("codebuff");
        });
      });

      test("records the cass-provided workspace", async () => {
        await withFastDiary(async (config) => {
          const diary = await generateDiaryFromContent(
            "/tmp/exported/session.jsonl",
            content,
            config,
            { agent: "omp", workspace: "/Users/u/repo" },
          );
          expect(diary.workspace).toBe("/Users/u/repo");
        });
      });
    });
  });

  describe("formatRawSession", () => {
    test("returns markdown content unchanged", () => {
      const content = "# Title\n\nSome content.";
      expect(formatRawSession(content, ".md")).toBe(content);
      expect(formatRawSession(content, "md")).toBe(content);
    });

    test("formats jsonl messages and flags parse errors", () => {
      const lines = [
        JSON.stringify({ role: "user", content: "Hello" }),
        JSON.stringify({ role: "assistant", content: "Hi there" }),
        "{not:json}",
      ].join("\n");
      const formatted = formatRawSession(lines, ".jsonl");
      expect(formatted).toContain("**user**: Hello");
      expect(formatted).toContain("**assistant**: Hi there");
      expect(formatted).toContain("[PARSE ERROR]");
    });

    test("formats jsonl messages with array content blocks", () => {
      const lines = [
        JSON.stringify({
          role: "user",
          content: [
            { type: "text", text: "Hello" },
            { type: "text", text: "World" },
          ],
        }),
        JSON.stringify({ role: "assistant", content: [{ text: "Ack" }] }),
      ].join("\n");
      const formatted = formatRawSession(lines, ".jsonl");
      expect(formatted).toContain("**user**: Hello\nWorld");
      expect(formatted).toContain("**assistant**: Ack");
    });

    test("skips Codex CLI session_meta entries", () => {
      const lines = [
        JSON.stringify({ type: "session_meta", session_id: "abc123", timestamp: 1234567890 }),
        JSON.stringify({ role: "user", content: "Hello" }),
        JSON.stringify({ role: "assistant", content: "Hi" }),
      ].join("\n");
      const formatted = formatRawSession(lines, ".jsonl");
      expect(formatted).not.toContain("session_meta");
      expect(formatted).not.toContain("abc123");
      expect(formatted).toContain("**user**: Hello");
      expect(formatted).toContain("**assistant**: Hi");
    });

    test("formats Codex CLI response_item with payload.message", () => {
      const lines = [
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: "I'll help with that" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ text: "Thanks" }] },
        }),
      ].join("\n");
      const formatted = formatRawSession(lines, ".jsonl");
      expect(formatted).toContain("**assistant**: I'll help with that");
      expect(formatted).toContain("**user**: Thanks");
    });

    test("skips response_item entries without message payload", () => {
      const lines = [
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call", name: "read_file" },
        }),
        JSON.stringify({ role: "user", content: "Hello" }),
      ].join("\n");
      const formatted = formatRawSession(lines, ".jsonl");
      expect(formatted).not.toContain("function_call");
      expect(formatted).not.toContain("read_file");
      expect(formatted).toContain("**user**: Hello");
    });

    test("handles nested content property with array value", () => {
      // Test the recursion fix: when an object has content as an array
      const lines = [
        JSON.stringify({
          role: "assistant",
          content: { content: [{ text: "Nested" }, { text: "Content" }] },
        }),
      ].join("\n");
      const formatted = formatRawSession(lines, ".jsonl");
      expect(formatted).toContain("**assistant**: Nested\nContent");
    });

    test("formats json messages from supported containers", () => {
      const payload = JSON.stringify({
        messages: [
          { role: "system", content: "System note" },
          { role: "user", content: "Do work" },
        ],
      });
      const formatted = formatRawSession(payload, ".json");
      expect(formatted).toContain("**system**: System note");
      expect(formatted).toContain("**user**: Do work");
    });

    test("formats json messages with array content blocks", () => {
      const payload = JSON.stringify({
        messages: [
          { role: "user", content: [{ type: "text", text: "Run tests" }] },
          { role: "assistant", content: [{ text: "Running..." }, { text: "Done" }] },
        ],
      });
      const formatted = formatRawSession(payload, ".json");
      expect(formatted).toContain("**user**: Run tests");
      expect(formatted).toContain("**assistant**: Running...\nDone");
    });

    test("returns warning for unrecognized json structure", () => {
      const payload = JSON.stringify({ foo: "bar" });
      const formatted = formatRawSession(payload, ".json");
      expect(formatted).toContain("WARNING: Unrecognized JSON structure");
    });

    test("returns parse error for invalid json", () => {
      const formatted = formatRawSession("{not valid json", ".json");
      expect(formatted).toContain("[PARSE ERROR: Invalid JSON]");
    });
  });

  describe("diaryCommand --raw", () => {
    test("uses raw file content and sanitizes secrets", async () => {
      const originalLLM = process.env.CASS_MEMORY_LLM;
      process.env.CASS_MEMORY_LLM = "none";

      try {
        await withTempCassHome(async (env) => {
          const sessionPath = path.join(env.home, "session.jsonl");
          const secret = "sk-test-12345678901234567890"; // ubs:ignore[js.security.hardcoded-secrets] Synthetic credential required to verify redaction.
          const sessionLines = [
            JSON.stringify({ role: "user", content: `Please fix the bug. apiKey=${secret}` }),
            JSON.stringify({ role: "assistant", content: "Working on it." }),
          ].join("\n");

          await writeFile(sessionPath, sessionLines, "utf-8");

          await diaryCommand(sessionPath, { raw: true, save: true, json: true });

          const diaryFiles = (await readdir(env.diaryDir)).filter((f) => f.endsWith(".json"));
          expect(diaryFiles.length).toBe(1);

          const diaryRaw = await readFile(path.join(env.diaryDir, diaryFiles[0]!), "utf-8");
          const diary = JSON.parse(diaryRaw);

          expect(diary.accomplishments[0]).toContain("[API_KEY]");
          expect(diary.accomplishments[0]).not.toContain(secret);
        });
      } finally {
        if (originalLLM === undefined) {
          delete process.env.CASS_MEMORY_LLM;
        } else {
          process.env.CASS_MEMORY_LLM = originalLLM;
        }
      }
    });
  });
});

describe("selectCrossAgentRelated (cross-agent enrichment allowlist)", () => {
  // Shaped like cass's own search hits; cass names the shared Codebuff/Freebuff
  // (Manicode) store `codebuff` (#69).
  const hit = (agent: string, n: number): CassHit => ({
    source_path: `/s/${agent}-${n}.jsonl`,
    sessionPath: `/s/${agent}-${n}.jsonl`,
    line_number: n,
    agent,
    snippet: `snippet ${n}`,
    score: 0.5,
    timestamp: undefined,
  });
  const hits = [hit("codebuff", 1), hit("claude_code", 2), hit("codex", 3)];

  test("keeps the best snippet per host and path while excluding the source and cm-generated sessions", () => {
    const local = hit("claude_code", 1);
    const remote: CassHit = { ...local, origin: { kind: "remote", host: "work" } };
    const tagged = { ...local, source_path: "/sessions/cm" };
    const selected = selectCrossAgentRelated([local, remote, { ...remote, score: 0.9, snippet: "best" },
      tagged, { ...tagged, snippet: CM_SUBPROCESS_PAYLOAD_BEGIN }], "codex", ["claude"],
      { sessionPath: local.source_path });
    expect(selected).toEqual([{
      sessionPath: local.source_path, agent: local.agent, relevanceScore: 0.9, snippet: "best",
      origin: { kind: "remote", host: "work" },
    }]);
  });

  test("excludes only the canonical remote source while retaining the same path on other machines", () => {
    const local = hit("claude_code", 1);
    const remote: CassHit = { ...local, origin: { kind: "remote", host: "Shared label", sshTarget: "peer-a" } };
    const other: CassHit = { ...remote, origin: { kind: "remote", host: "Shared label", sshTarget: "peer-b" } };
    const selected = selectCrossAgentRelated([remote, local, other], "codex", ["claude"], {
      sessionPath: `  ${formatRemoteSessionReference("peer-a", local.source_path)}  `,
    });
    expect(selected.map(session => session.origin?.sshTarget ?? "local")).toEqual(["local", "peer-b"]);
    expect(selected.every(session => session.sessionPath === local.source_path)).toBe(true);
  });

  test("the default opt-in allowlist admits codebuff sessions (#69)", () => {
    const related = selectCrossAgentRelated(hits, "codex", [...DEFAULT_CROSS_AGENT_ALLOWLIST]);
    expect(related.map((r) => r.agent)).toEqual(["codebuff", "claude_code"]);
  });

  test("an allowlist saved before #69 (freebuff, no codebuff) still excludes them", () => {
    const savedEarlier = ["claude", "cursor", "codex", "aider", "pi_agent", "freebuff"];
    const related = selectCrossAgentRelated(hits, "codex", savedEarlier);
    expect(related.map((r) => r.agent)).toEqual(["claude_code"]);
  });

  test("an empty allowlist admits every other agent; the diary's own agent never", () => {
    expect(selectCrossAgentRelated(hits, "codebuff", []).map((r) => r.agent)).toEqual([
      "claude_code",
      "codex",
    ]);
  });

  test("explicit denials apply to unrestricted and finite allowlists, including aliases and remote hits", () => {
    const remote = { ...hit("claude-code", 4), origin: { kind: "remote" as const, host: "peer" } };
    const candidates = [...hits, remote];
    for (const allowlist of [[], ["claude", "codebuff", "codex"]]) {
      const related = selectCrossAgentRelated(candidates, "codex", allowlist, {
        deniedAgents: [" CLAUDE_CODE "],
      });
      expect(related.map((session) => session.agent)).toEqual(["codebuff"]);
    }
  });

  test("denying the shared Manicode store excludes both Codebuff aliases without matching unrelated agents", () => {
    const related = selectCrossAgentRelated(
      [hit("codebuff", 1), hit("manicode", 2), hit("code-buff", 3), hit("cursor", 4)],
      "claude", [], { deniedAgents: ["code-buff"] },
    );
    expect(related.map((session) => session.agent)).toEqual(["cursor"]);
  });
});
