/**
 * E2E-ish tests for `cm similar`.
 *
 * Keyword cases and local Ollama stubs keep these deterministic without model downloads.
 */
import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { generateSimilarResults, similarCommand } from "../src/commands/similar.js";
import { withTempGitRepo } from "./helpers/git.js";
import { withTempCassHome } from "./helpers/temp.js";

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

function createTestPlaybook(bullets: any[] = []) {
  const now = new Date().toISOString();
  return {
    schema_version: 2,
    name: "test-playbook",
    description: "Test playbook for similar command",
    metadata: {
      createdAt: now,
      totalReflections: 0,
      totalSessionsProcessed: 0,
    },
    bullets,
    deprecatedPatterns: [],
  };
}

function createBullet(
  overrides: Partial<{ id: string; content: string; category: string; scope: string }> = {},
) {
  const now = new Date().toISOString();
  return {
    id: overrides.id || `b-${Math.random().toString(36).slice(2)}`,
    content: overrides.content || "Test bullet content",
    category: overrides.category || "testing",
    scope: overrides.scope || "global",
    state: "active",
    maturity: "candidate",
    helpfulCount: 0,
    harmfulCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

describe("generateSimilarResults input validation", () => {
  it("throws error for empty query", async () => {
    await expect(generateSimilarResults("")).rejects.toThrow("Query is required");
    await expect(generateSimilarResults("   ")).rejects.toThrow("Query is required");
  });

  it("throws error for invalid limit (non-integer)", async () => {
    await expect(generateSimilarResults("test", { limit: 1.5 })).rejects.toThrow(
      "--limit must be an integer >= 1",
    );
    await expect(generateSimilarResults("test", { limit: NaN })).rejects.toThrow(
      "--limit must be an integer >= 1",
    );
    await expect(generateSimilarResults("test", { limit: Infinity })).rejects.toThrow(
      "--limit must be an integer >= 1",
    );
  });

  it("throws error for invalid limit (less than 1)", async () => {
    await expect(generateSimilarResults("test", { limit: 0 })).rejects.toThrow(
      "--limit must be an integer >= 1",
    );
    await expect(generateSimilarResults("test", { limit: -1 })).rejects.toThrow(
      "--limit must be an integer >= 1",
    );
  });

  it("throws error for invalid threshold (non-number)", async () => {
    await expect(generateSimilarResults("test", { threshold: NaN })).rejects.toThrow(
      "--threshold must be between 0 and 1",
    );
    await expect(generateSimilarResults("test", { threshold: Infinity })).rejects.toThrow(
      "--threshold must be between 0 and 1",
    );
  });

  it("throws error for threshold out of range", async () => {
    await expect(generateSimilarResults("test", { threshold: -0.1 })).rejects.toThrow(
      "--threshold must be between 0 and 1",
    );
    await expect(generateSimilarResults("test", { threshold: 1.1 })).rejects.toThrow(
      "--threshold must be between 0 and 1",
    );
  });

  it("throws error for invalid scope", async () => {
    await expect(generateSimilarResults("test", { scope: "invalid" as any })).rejects.toThrow(
      'Invalid --scope "invalid"',
    );
  });

  it("rejects invalid workspace and named applicability selectors", async () => {
    for (const key of ["workspace", "language", "framework", "taskType"] as const) {
      await expect(generateSimilarResults("authentication", { [key]: "   " })).rejects.toThrow(key);
      await expect(generateSimilarResults("authentication", { [key]: 42 } as any)).rejects.toThrow(key);
    }
  });
});

describe("E2E: CLI similar command", () => {
  it("withholds ambiguous IDs before scope filtering and explains empty results", async () => {
    await withTempCassHome(async env => {
      const query = "Review database migrations";
      const rules = [
        { ...createBullet({ id: "b-duplicate", content: query, scope: "language" }), scopeKey: "rust" },
        { ...createBullet({ id: "b-duplicate", content: query, scope: "language" }), scopeKey: "python" },
      ];
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook(rules)));
      const flags = { language: "python", workspace: env.home };
      const result = await generateSimilarResults(query, flags);
      expect(result.results).toEqual([]);
      expect(result.warnings?.join(" ")).toContain("1 ambiguous rule ID");
      const capture = captureConsole();
      try {
        await similarCommand(query, flags);
      } finally {
        capture.restore();
      }
      expect(capture.logs.join("\n")).toContain("Assign distinct IDs");
      expect(capture.logs.join("\n")).not.toContain("b-duplicate");
      expect((await generateSimilarResults(query, { ...flags, language: "go" })).warnings).toBeUndefined();

      // After correcting the stored identity, retrieval needs no cache reset.
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([rules[0], { ...rules[1], id: "b-python" }])));
      const repaired = await generateSimilarResults(query, flags);
      expect(repaired.results.map(rule => rule.id)).toEqual(["b-python"]);
      expect(repaired.warnings).toBeUndefined();
    });
  });

  it("retrieves concise reordered queries offline and honors lexical thresholds", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({
          id: "b-token",
          content: "Refresh authentication credentials before their expiry to keep the current session alive",
          category: "security",
        }),
        createBullet({
          id: "b-audit",
          content: "Record authentication events in an audit trail for each new login",
          category: "security",
        }),
        createBullet({
          id: "b-db",
          content: "Use connection pooling and close idle database clients after each transaction",
          category: "database",
        }),
      ])));

      const query = "authentication refresh";
      const result = await generateSimilarResults(query);
      expect(result.mode).toBe("keyword");
      expect(result.results.map((r) => r.id)).toEqual(["b-token"]);
      expect(result.results[0].similarity).toBeGreaterThanOrEqual(0.7);
      expect(result.results[0].similarity).toBeLessThanOrEqual(1);

      const broader = await generateSimilarResults(query, { threshold: 0.1 });
      expect(broader.results.map((r) => r.id)).toEqual(["b-token", "b-audit"]);
      expect(broader.results[0].similarity).toBeGreaterThan(broader.results[1].similarity);
      expect((await generateSimilarResults(query, { threshold: 0 })).results.map((r) => r.id))
        .toEqual(["b-token", "b-audit"]);
      expect((await generateSimilarResults("kubernetes probes", { threshold: 0 })).results).toEqual([]);
    });
  });

  it("matches inflected words and tags while keeping exact content discoverable", async () => {
    await withTempCassHome(async (env) => {
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-index", content: "Create database indexes concurrently to avoid locking live tables" }),
        { ...createBullet({ id: "b-tag", content: "Bound concurrency to avoid saturating the scheduler" }), tags: ["rate-limits"] },
        createBullet({ id: "b-exact", content: "Always use" }),
      ])));

      expect((await generateSimilarResults("database index")).results[0]?.id).toBe("b-index");
      expect((await generateSimilarResults("rate-limits")).results[0]?.id).toBe("b-tag");
      const exact = await generateSimilarResults("  ALWAYS USE  ", { threshold: 1 });
      expect(exact.results.map((r) => r.id)).toEqual(["b-exact"]);
      expect(exact.results[0].similarity).toBe(1);
    });
  });

  it("uses the requested project's rules and config, and excludes foreign and unowned workspace rules", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (launchRepo) => {
        await withTempGitRepo(async (requestedRepo) => {
          const query = "Refresh authentication credentials before expiry";
          await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
          await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
            createBullet({ id: "b-global", content: query }),
            {
              ...createBullet({ id: "b-current", content: query, scope: "workspace" }),
              workspace: requestedRepo,
              harmfulCount: 1,
              feedbackEvents: [{ type: "harmful", timestamp: new Date().toISOString() }],
            },
            { ...createBullet({ id: "b-foreign", content: query, scope: "workspace" }), workspace: launchRepo },
            createBullet({ id: "b-unowned", content: query, scope: "workspace" }),
          ])));
          for (const repo of [launchRepo, requestedRepo]) await mkdir(path.join(repo, ".cass"));
          await writeFile(path.join(launchRepo, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
            createBullet({ id: "b-launch", content: query, scope: "workspace" }),
          ])));
          await writeFile(path.join(requestedRepo, ".cass/config.json"), JSON.stringify({
            scoring: { minFeedbackForActive: 3, minHelpfulForProven: 10, harmfulMultiplier: 9 },
          }));
          await writeFile(path.join(requestedRepo, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
            createBullet({ id: "b-portable", content: query, scope: "workspace" }),
          ])));
          const nested = path.join(requestedRepo, "src");
          await mkdir(nested);
          const originalCwd = process.cwd();
          try {
            process.chdir(launchRepo);
            const requested = await generateSimilarResults(query, { workspace: nested, limit: 10 });
            expect(requested.results.map((r) => r.id).sort()).toEqual(["b-current", "b-global", "b-portable"]);
            expect(requested.results.find((r) => r.id === "b-current")?.effectiveScore).toBeCloseTo(-4.5, 2);
            expect((await generateSimilarResults(query, { workspace: nested, scope: "workspace" })).results
              .map((r) => r.id).sort()).toEqual(["b-current", "b-portable"]);

            process.chdir(nested);
            const implicit = await generateSimilarResults(query, { limit: 10 });
            const relative = await generateSimilarResults(query, { workspace: ".", limit: 10 });
            expect(implicit.results.map((r) => r.id)).toEqual(requested.results.map((r) => r.id));
            expect(relative.results.map((r) => r.id)).toEqual(requested.results.map((r) => r.id));
          } finally {
            process.chdir(originalCwd);
          }
        });
      });
    });
  });

  it("shares main-worktree rules and honors local overrides without leaking into nested projects", async () => {
    await withTempCassHome(async (env) => {
      await withTempGitRepo(async (repo) => {
        const query = "Validate database migrations before deployment";
        await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createBullet({ id: "b-global", content: query }),
          { ...createBullet({ id: "b-main", content: query, scope: "workspace" }), workspace: repo },
        ])));
        await mkdir(path.join(repo, ".cass"));
        await writeFile(path.join(repo, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
          createBullet({ id: "b-repo", content: query, scope: "workspace" }),
        ])));
        const worktree = path.join(env.home, "linked");
        execFileSync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: repo, stdio: "pipe" });
        const shared = await generateSimilarResults(query, { workspace: worktree });
        expect(shared.results.map((r) => r.id).sort()).toEqual(["b-global", "b-main", "b-repo"]);

        await mkdir(path.join(worktree, ".cass"));
        await writeFile(path.join(worktree, ".cass/playbook.yaml"), yaml.stringify(createTestPlaybook([
          createBullet({ id: "b-local", content: query, scope: "workspace" }),
        ])));
        const local = await generateSimilarResults(query, { workspace: worktree });
        expect(local.results.map((r) => r.id).sort()).toEqual(["b-global", "b-local", "b-main"]);

        const nested = path.join(repo, "vendor");
        await mkdir(nested);
        execFileSync("git", ["init"], { cwd: nested, stdio: "pipe" });
        const foreign = await generateSimilarResults(query, { workspace: nested });
        expect(foreign.results.map((r) => r.id)).toEqual(["b-global"]);
      });
    });
  });

  it("filters named scopes before retrieval and labels pitfalls in JSON and human output", async () => {
    await withTempCassHome(async (env) => {
      const content = "Validate database migrations before deployment";
      await writeFile(env.configPath, JSON.stringify({ semanticSearchEnabled: false }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
        createBullet({ id: "b-global", content }),
        { ...createBullet({ id: "b-python", content, scope: "language" }), scopeKey: "python" },
        { ...createBullet({ id: "b-typescript", content, scope: "language" }), scopeKey: "typescript" },
        { ...createBullet({ id: "b-review", content, scope: "task" }), scopeKey: "review" },
        { ...createBullet({ id: "b-deploy", content, scope: "task" }), scopeKey: "deploy" },
        { ...createBullet({ id: "b-django", content, scope: "framework" }), scopeKey: "django" },
        { ...createBullet({ id: "b-rails", content, scope: "framework" }), scopeKey: "rails" },
        { ...createBullet({ id: "b-pitfall", content }), isNegative: true },
        { ...createBullet({ id: "b-retired", content }), state: "retired", deprecated: true },
      ])));

      const result = await generateSimilarResults(content, {
        language: "python", framework: "django", taskType: "review", limit: 20,
      });
      expect(result.results.map((r) => r.id).sort())
        .toEqual(["b-django", "b-global", "b-pitfall", "b-python", "b-review"]);
      expect(result.results.find((r) => r.id === "b-python")?.scopeKey).toBe("python");
      expect(result.results.find((r) => r.id === "b-pitfall")?.type).toBe("anti-pattern");
      expect(result.results.find((r) => r.id === "b-pitfall")?.isNegative).toBe(true);

      const capture = captureConsole();
      try {
        await similarCommand(content, { language: "python", framework: "django", taskType: "review", limit: 20 });
      } finally {
        capture.restore();
      }
      expect(capture.logs.join("\n")).toContain("pitfall");
      expect(capture.logs.join("\n")).toContain("framework: django");
      expect(capture.logs.join("\n")).toContain("language: python");
      expect(capture.logs.join("\n")).toContain("task: review");
    });
  });

  it("returns relevant bullets in keyword mode (semanticSearchEnabled default false)", async () => {
    await withTempCassHome(async (env) => {
      const query = "handle jwt authentication errors";

      const playbook = createTestPlaybook([
        createBullet({
          id: "b-jwt",
          content: "Handle jwt authentication errors gracefully",
          category: "security",
        }),
        createBullet({
          id: "b-db",
          content: "Use connection pooling for database connections",
          category: "database",
        }),
      ]);

      await writeFile(env.playbookPath, yaml.stringify(playbook));

      const result = await generateSimilarResults(query, { limit: 5 });

      expect(result.mode).toBe("keyword");
      expect(result.results.length).toBeGreaterThan(0);
      expect(result.results[0].id).toBe("b-jwt");
    });
  });

  it("forces keyword mode when embeddingModel is 'none' (even if semanticSearchEnabled is true)", async () => {
    await withTempCassHome(async (env) => {
      const query = "handle jwt authentication errors";

      await writeFile(
        env.configPath,
        JSON.stringify({ semanticSearchEnabled: true, embeddingModel: "none" }, null, 2),
      );

      const playbook = createTestPlaybook([
        createBullet({
          id: "b-jwt",
          content: "Handle jwt authentication errors gracefully",
          category: "security",
        }),
      ]);

      await writeFile(env.playbookPath, yaml.stringify(playbook));

      const result = await generateSimilarResults(query, { limit: 5 });
      expect(result.mode).toBe("keyword");
      expect(result.results[0].id).toBe("b-jwt");
    });
  });

  it("falls back when corpus embeddings fail and resumes semantic search after recovery", async () => {
    await withTempCassHome(async (env) => {
      const query = "authentication refresh";
      let repaired = false;
      let corpusRequests = 0;
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          if (new URL(request.url).pathname !== "/api/embed") {
            return new Response("not found", { status: 404 });
          }
          const { input } = await request.json() as { input: string | string[] };
          const texts = Array.isArray(input) ? input : [input];
          if (texts.every((text) => text === query)) {
            return Response.json({ embeddings: texts.map(() => [1, 0]) });
          }
          corpusRequests++;
          if (!repaired) {
            return new Response("corpus unavailable", { status: 503 });
          }
          return Response.json({
            embeddings: texts.map((text) => text.includes("authentication") ? [1, 0] : [0, 1]),
          });
        },
      });
      try {
        await writeFile(env.configPath, JSON.stringify({
          semanticSearchEnabled: true,
          embeddingBackend: "ollama",
          ollamaBaseUrl: `http://127.0.0.1:${server.port}`,
        }));
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          {
            ...createBullet({ id: "b-jwt", content: "Refresh authentication credentials before their expiry to keep the current session alive" }),
            embedding: [0, 1],
          },
          {
            ...createBullet({ id: "b-other", content: "Use database connection pooling" }),
            embedding: [1, 0],
          },
        ])));

        const failed = await generateSimilarResults(query);
        expect(failed.mode).toBe("keyword");
        expect(failed.results.map((result) => result.id)).toEqual(["b-jwt"]);
        expect(corpusRequests).toBeGreaterThan(0);
        const failedRequests = corpusRequests;

        repaired = true;
        const recovered = await generateSimilarResults(query);
        expect(recovered.mode).toBe("semantic");
        expect(recovered.results.map((result) => result.id)).toEqual(["b-jwt"]);
        expect(recovered.results[0].similarity).toBeCloseTo(1);
        expect(corpusRequests).toBeGreaterThan(failedRequests);
      } finally {
        server.stop(true);
      }
    });
  });

  it("ranks missing embeddings lexically alongside indexed rules before applying the limit", async () => {
    await withTempCassHome(async (env) => {
      const query = "Rotate authentication credentials";
      const near = "Renew expired access tokens";
      const synonym = "Cycle the signing keys";
      const orthogonal = "Rotate authentication credentials before each deployment";
      const exact = query.toUpperCase();
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const { input } = await request.json() as { input: string | string[] };
          if (input === query) return Response.json({ embeddings: [[1, 0]] });
          if (!Array.isArray(input)) return new Response("provider offline", { status: 503 });
          return Response.json({
            embeddings: input.map((text) => {
              if (text === synonym) return [1, 0];
              if (text === near) return [4, 3];
              if (text === orthogonal) return [0, 1];
              return [];
            }),
          });
        },
      });
      try {
        await writeFile(env.configPath, JSON.stringify({
          semanticSearchEnabled: true,
          embeddingBackend: "ollama",
          ollamaBaseUrl: `http://127.0.0.1:${server.port}`,
        }));
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createBullet({ id: "b-a", content: synonym }),
          createBullet({ id: "b-b", content: near }),
          createBullet({ id: "b-c", content: orthogonal }),
          createBullet({ id: "b-z", content: exact }),
          createBullet({ id: "b-keyword", content: "Cache application sessions after credentials expire" }),
          createBullet({ id: "b-unrelated", content: "Print a receipt for each invoice" }),
        ])));

        const partial = await generateSimilarResults(query);
        expect(partial.results.map((r) => r.id)).toEqual(["b-z", "b-a", "b-b"]);
        expect(partial.mode).toBe("hybrid");
        expect(partial.results[0].similarity).toBe(1);
        expect(partial.results[2].similarity).toBeCloseTo(0.8);

        const limited = await generateSimilarResults(query, { threshold: 1, limit: 1 });
        expect(limited.results.map((r) => r.id)).toEqual(["b-z"]);
        const all = await generateSimilarResults(query, { threshold: 0 });
        expect(all.results.map((r) => r.id)).toEqual(["b-z", "b-a", "b-b", "b-keyword", "b-c"]);
        expect(all.results[3].similarity).toBeGreaterThan(0);
        expect(all.results[4].similarity).toBe(0);
      } finally {
        server.stop(true);
      }
    });
  });

  it("keeps valid semantic results below the threshold empty instead of using keyword matches", async () => {
    await withTempCassHome(async (env) => {
      const query = "handle jwt authentication errors";
      let corpusRequests = 0;
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          if (new URL(request.url).pathname !== "/api/embed") {
            return new Response("not found", { status: 404 });
          }
          const { input } = await request.json() as { input: string | string[] };
          const texts = Array.isArray(input) ? input : [input];
          return Response.json({
            embeddings: texts.map((text) => {
              if (text === query) return [1, 0];
              corpusRequests++;
              return [0, 1];
            }),
          });
        },
      });
      try {
        await writeFile(env.configPath, JSON.stringify({
          semanticSearchEnabled: true,
          embeddingBackend: "ollama",
          ollamaBaseUrl: `http://127.0.0.1:${server.port}`,
        }));
        await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([
          createBullet({ id: "b-jwt", content: "Handle jwt authentication errors gracefully" }),
        ])));

        const noMatch = await generateSimilarResults(query, { threshold: 0.7 });
        expect(noMatch.mode).toBe("semantic");
        expect(noMatch.results).toEqual([]);
        expect(corpusRequests).toBeGreaterThan(0);

        const unfiltered = await generateSimilarResults(query, { threshold: 0 });
        expect(unfiltered.mode).toBe("semantic");
        expect(unfiltered.results.map((result) => result.id)).toEqual(["b-jwt"]);
        expect(unfiltered.results[0].similarity).toBe(0);
      } finally {
        server.stop(true);
      }
    });
  });

  it("respects --scope filtering", async () => {
    await withTempCassHome(async (env) => {
      const query = "handle jwt authentication errors gracefully";

      const playbook = createTestPlaybook([
        createBullet({
          id: "b-global",
          content: query,
          category: "security",
          scope: "global",
        }),
        createBullet({
          id: "b-workspace",
          content: query,
          category: "security",
          scope: "workspace",
        }),
      ]);

      await writeFile(env.playbookPath, yaml.stringify(playbook));

      const result = await generateSimilarResults(query, { scope: "global", limit: 10 });
      expect(result.results.map((r) => r.id)).toEqual(["b-global"]);
    });
  });

  it("prints JSON with mode + results when --json is set", async () => {
    await withTempCassHome(async (env) => {
      const query = "handle jwt authentication errors";
      const playbook = createTestPlaybook([
        createBullet({
          id: "b-jwt",
          content: "Handle jwt authentication errors gracefully",
          category: "security",
        }),
      ]);
      await writeFile(env.playbookPath, yaml.stringify(playbook));

      const consoleCapture = captureConsole();
      try {
        await similarCommand(query, { json: true, limit: 5, scope: "all" });
      } finally {
        consoleCapture.restore();
      }

      expect(consoleCapture.errors.length).toBe(0);
      expect(consoleCapture.logs.length).toBeGreaterThan(0);

      const payload = JSON.parse(consoleCapture.logs.join("\n")) as any;
      const parsed = payload.data;
      expect(payload.success).toBe(true);
      expect(parsed.query).toBe(query);
      expect(parsed.mode).toBe("keyword");
      expect(Array.isArray(parsed.results)).toBe(true);
      expect(parsed.results[0].id).toBe("b-jwt");
    });
  });

  it("prints JSON when --format json is set (even without --json)", async () => {
    await withTempCassHome(async (env) => {
      const query = "handle jwt authentication errors";
      const playbook = createTestPlaybook([
        createBullet({
          id: "b-jwt",
          content: "Handle jwt authentication errors gracefully",
          category: "security",
        }),
      ]);
      await writeFile(env.playbookPath, yaml.stringify(playbook));

      const consoleCapture = captureConsole();
      try {
        await similarCommand(query, { format: "json", limit: 5, scope: "all" });
      } finally {
        consoleCapture.restore();
      }

      expect(consoleCapture.errors.length).toBe(0);
      expect(consoleCapture.logs.length).toBeGreaterThan(0);

      const payload = JSON.parse(consoleCapture.logs.join("\n")) as any;
      const parsed = payload.data;
      expect(payload.success).toBe(true);
      expect(parsed.query).toBe(query);
      expect(parsed.mode).toBe("keyword");
      expect(Array.isArray(parsed.results)).toBe(true);
      expect(parsed.results[0].id).toBe("b-jwt");
    });
  });

  it("prints human-readable output with matches when --json is not set", async () => {
    await withTempCassHome(async (env) => {
      const query = "handle jwt authentication errors";
      const playbook = createTestPlaybook([
        createBullet({
          id: "b-jwt",
          content: "Handle jwt authentication errors gracefully",
          category: "security",
        }),
      ]);
      await writeFile(env.playbookPath, yaml.stringify(playbook));

      const consoleCapture = captureConsole();
      try {
        await similarCommand(query, { limit: 5, scope: "all" });
      } finally {
        consoleCapture.restore();
      }

      const output = consoleCapture.logs.join("\n");
      expect(output).toContain("SIMILAR");
      expect(output).toContain("Query:");
      expect(output).toContain("Matches");
      expect(output).toContain("b-jwt");
      expect(output).toContain("sim");
      expect(output).toContain("score");
    });
  });

  it("prints 'No matches found' in human-readable mode when no results", async () => {
    await withTempCassHome(async (env) => {
      const query = "xyz completely unrelated query";
      const playbook = createTestPlaybook([
        createBullet({ id: "b-other", content: "Something entirely different", category: "other" }),
      ]);
      await writeFile(env.playbookPath, yaml.stringify(playbook));

      const consoleCapture = captureConsole();
      try {
        await similarCommand(query, { limit: 5, threshold: 0.9 });
      } finally {
        consoleCapture.restore();
      }

      const output = consoleCapture.logs.join("\n");
      expect(output).toContain("No matches found");
      expect(output).toContain("Try lowering the threshold");
    });
  });

  it("handles similarCommand errors gracefully and reports them", async () => {
    const consoleCapture = captureConsole();
    try {
      await similarCommand("", { json: true });
    } finally {
      consoleCapture.restore();
    }

    const output = consoleCapture.logs.join("\n");
    const parsed = JSON.parse(output) as any;
    expect(parsed.success).toBe(false);
    expect(parsed.error.message).toContain("Query is required");
  });

  it("reports invalid applicability filters as user input errors", async () => {
    const capture = captureConsole();
    try {
      await similarCommand("authentication", { workspace: " ", json: true });
    } finally {
      capture.restore();
    }
    const parsed = JSON.parse(capture.logs.join("\n"));
    expect(parsed.success).toBe(false);
    expect(parsed.error.code).toBe("INVALID_INPUT");
    expect(parsed.error.message).toContain("workspace");
  });
});

describe("similar read-time privacy", () => {
  it("refreshes source redactions before truncating previews and preserves exact-query ranking", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify({
        semanticSearchEnabled: false,
        sanitization: { enabled: true, extraPatterns: [], auditLog: false, auditLevel: "off" },
      }));
      const source = path.join(env.home, "SIMILAR_PRIVATE_PROJECT_END");
      await mkdir(path.join(source, ".git"), { recursive: true });
      await mkdir(path.join(source, ".cass"), { recursive: true });
      const policyPath = path.join(source, ".cass", "config.json");
      await writeFile(policyPath, JSON.stringify({ sanitization: { extraPatterns: [] } }));
      const sessionPath = path.join(env.home, "similar-source.jsonl");
      await writeFile(sessionPath, JSON.stringify({ type: "session_meta", payload: { cwd: source } }) + "\n");
      const privateText = "SIMILAR_PRIVATE_" + "X".repeat(180) + "_END";
      const content = "Review " + privateText + " migrations before deployment";
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([{
        ...createBullet({ id: "b-similar-private", content, category: privateText }),
        scope: "framework", scopeKey: privateText, workspace: source, sourceSessions: [sessionPath],
      }])));
      const stored = await readFile(env.playbookPath, "utf8");
      const before = await generateSimilarResults(content, { workspace: env.home, threshold: 1 });
      expect(before.results[0].content).toBe(content);
      await writeFile(policyPath, JSON.stringify({
        sanitization: { extraPatterns: ["SIMILAR_PRIVATE_[A-Z]+_END"] },
      }));
      const after = await generateSimilarResults(content, { workspace: env.home, threshold: 1 });
      expect(after.results.map(item => item.id)).toEqual(before.results.map(item => item.id));
      expect(after.results[0].similarity).toBe(1);
      expect(after.results[0].effectiveScore).toBe(before.results[0].effectiveScore);
      expect(after.results[0]).toMatchObject({
        content: "Review [REDACTED] migrations before deployment",
        category: "[REDACTED]", scopeKey: "[REDACTED]", workspace: path.join(env.home, "[REDACTED]"),
        preview: "Review [REDACTED] migrations before deployment",
      });
      expect(after.query).toBe(after.results[0].content);
      expect(JSON.stringify(after)).not.toContain("SIMILAR_PRIVATE_");
      const capture = captureConsole();
      try {
        await similarCommand(content, { workspace: env.home, threshold: 1, json: true });
        expect(capture.logs.join("")).toContain("b-similar-private");
        expect(capture.logs.join("")).not.toContain("SIMILAR_PRIVATE_");
      } finally {
        capture.restore();
      }
      expect(await readFile(env.playbookPath, "utf8")).toBe(stored);
      await writeFile(policyPath, "malformed PRIVATE_SOURCE_POLICY");
      await expect(generateSimilarResults(content, { workspace: env.home, threshold: 1 }))
        .rejects.toThrow("source sanitization policy could not be verified");
    });
  });

  it("fails closed for an invalid current policy even if no rules match", async () => {
    await withTempCassHome(async env => {
      await writeFile(env.configPath, JSON.stringify({
        semanticSearchEnabled: false, sanitization: { enabled: true, extraPatterns: ["["] },
      }));
      await writeFile(env.playbookPath, yaml.stringify(createTestPlaybook([])));
      await expect(generateSimilarResults("a private task", { workspace: env.home }))
        .rejects.toThrow("source sanitization policy could not be verified");
    });
  });
});
