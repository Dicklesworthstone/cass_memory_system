import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import yaml from "yaml";
import {
  batchEmbed,
  buildSemanticDedupIndex,
  configureEmbeddingBackend,
  cosineSimilarity,
  createEmptyEmbeddingCache,
  DEFAULT_EMBEDDING_MODEL,
  embedText,
  findSimilarBulletsSemantic,
  findSemanticDuplicates,
  formatSemanticModeMessage,
  getEmbeddingBackend,
  getEmbeddingCachePath,
  getSemanticStatus,
  isValidEmbedding,
  isModelCached,
  loadOrComputeEmbeddingsForBullets,
  prepareQueryEmbeddings,
  type ModelLoadProgress,
  type ProgressCallback,
  type SemanticStatus,
  type SemanticConfigInput,
  setEmbeddingBackend,
  type WarmupResult,
  warmupEmbeddings,
} from "../src/semantic.js";
import { hashContent } from "../src/utils.js";
import { createTestBullet, createTestConfig, createTestDiary, createTestPlaybook, createTestValidationRecord } from "./helpers/factories.js";
import { withTempCassHome } from "./helpers/temp.js";

type EmbedRequest = { model: string; input: string | string[] };

async function withOllamaServer(
  respond: (request: EmbedRequest) => Response | Promise<Response>,
  run: (config: SemanticConfigInput) => Promise<void>,
): Promise<void> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/api/embed") {
        return new Response("not found", { status: 404 });
      }
      return respond(await request.json() as EmbedRequest);
    },
  });
  try {
    await run({
      semanticSearchEnabled: true,
      embeddingBackend: "ollama",
      embeddingModel: DEFAULT_EMBEDDING_MODEL,
      ollamaBaseUrl: `http://127.0.0.1:${server.port}`,
    });
  } finally {
    server.stop(true);
    setEmbeddingBackend("xenova");
  }
}

function embeddingResponse(request: EmbedRequest, vector: number[]): Response {
  const inputs = Array.isArray(request.input) ? request.input : [request.input];
  return Response.json({ embeddings: inputs.map(() => vector) });
}

async function writeSourcePolicy(home: string, name: string, patterns: string[]): Promise<string> {
  const workspace = path.join(home, name);
  await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
  await fs.mkdir(path.join(workspace, ".cass"), { recursive: true });
  await fs.writeFile(path.join(workspace, ".cass", "config.json"),
    JSON.stringify({ sanitization: { extraPatterns: patterns } }));
  return workspace;
}

describe("semantic: cosineSimilarity", () => {
  test("returns 1 for identical vectors", () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1);
  });

  test("returns 0 for orthogonal vectors", () => {
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0);
  });

  test("returns 0 for mismatched lengths", () => {
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
  });

  test("rejects unusable vectors and keeps cosine finite at numerical extremes", () => {
    for (const value of [undefined, null, [], [0, 0], [NaN, 1], [Infinity, 1], ["1", 2]]) {
      expect(isValidEmbedding(value)).toBe(false);
    }
    expect(isValidEmbedding([1, 0], 2)).toBe(true);
    expect(isValidEmbedding([1, 0], 3)).toBe(false);
    expect(cosineSimilarity([NaN, 1], [1, 0])).toBe(0);
    expect(cosineSimilarity([Infinity, 1], [1, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(cosineSimilarity([1e308, 1e308], [1e308, 1e308])).toBeCloseTo(1);
    expect(cosineSimilarity([1e-308, 1e-308], [-1e-308, -1e-308])).toBeCloseTo(-1);
  });
});

describe("semantic: embedding helpers (no model downloads)", () => {
  test("embedText returns [] when model is 'none'", async () => {
    expect(await embedText("hello world", { model: "none" })).toEqual([]);
  });

  test("batchEmbed returns [] vectors when model is 'none'", async () => {
    const result = await batchEmbed(["hello", "", "world"], 32, { model: "none" });
    expect(result).toEqual([[], [], []]);
  });

  test("configureEmbeddingBackend maps the default Xenova model to Ollama's official model name", () => {
    try {
      const config = {
        semanticSearchEnabled: true,
        embeddingBackend: "ollama" as const,
        embeddingModel: "Xenova/all-MiniLM-L6-v2",
        ollamaBaseUrl: "http://127.0.0.1:11434/",
      };

      configureEmbeddingBackend(config);

      expect(getEmbeddingBackend()).toBe("ollama");
      expect(getSemanticStatus(config).model).toBe("ollama:all-minilm");
    } finally {
      setEmbeddingBackend("xenova");
    }
  });

  test("configureEmbeddingBackend still normalizes custom Xenova model names", () => {
    try {
      const config = {
        semanticSearchEnabled: true,
        embeddingBackend: "ollama" as const,
        embeddingModel: "Xenova/custom-embedding-model",
      };

      configureEmbeddingBackend(config);

      expect(getSemanticStatus(config).model).toBe("ollama:custom-embedding-model");
    } finally {
      setEmbeddingBackend("xenova");
    }
  });

  test("Ollama embedding requests include a timeout signal", async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_input, init) => {
      signals.push(init?.signal);
      const request = JSON.parse(String(init?.body)) as {
        input: string | string[];
      };
      const inputs = Array.isArray(request.input) ? request.input : [request.input];
      return Response.json({
        embeddings: inputs.map(() => [1, 0]),
      });
    }) as typeof fetch);

    try {
      configureEmbeddingBackend({
        embeddingBackend: "ollama",
        embeddingModel: "all-minilm",
        ollamaBaseUrl: "http://127.0.0.1:11434",
      });

      expect(await embedText("single")).toEqual([1, 0]);
      expect(await batchEmbed(["first", "second"])).toEqual([
        [1, 0],
        [1, 0],
      ]);
      expect(signals).toHaveLength(2);
      expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      setEmbeddingBackend("xenova");
    }
  });
});

describe("semantic: provider output and request ownership", () => {
  test("validates local tensor shape and vector content before claiming embedding or warmup success", async () => {
    await withTempCassHome(async () => {
      // Isolate the pipeline substitute from other test files and keep native
      // model downloads out of this provider-contract regression.
      const child = Bun.spawnSync([process.execPath, "--eval", `
        import { spyOn } from "bun:test";
        import * as transformers from "@huggingface/transformers";
        const { embedText, batchEmbed, warmupEmbeddings } = await import("./src/semantic.ts");
        const { localEmbeddingTransport, getLocalEmbedder } = await import("./src/semantic-local.ts");
        localEmbeddingTransport.request = async request => {
          const embedder = await getLocalEmbedder(request.model, { localOnly: request.localOnly });
          return request.operation === "load" ? true : embedder(request.texts, { pooling: "mean", normalize: true });
        };
        const config = { embeddingBackend: "xenova", embeddingModel: "tensor-contract-fixture" };
        let tensor = { data: new Float32Array([1, 0]), dims: [1, 2] };
        let downloads = 0;
        globalThis.fetch = async () => { downloads++; throw new Error("model download forbidden"); };
        spyOn(transformers, "pipeline").mockImplementation(async () => async () => tensor);
        const validSingle = await embedText("query", { config });
        const validWarmup = (await warmupEmbeddings({ config, showProgress: false })).success;
        const invalidSingles = [
          { data: [], dims: [1, 0] },
          { data: [0, 0], dims: [1, 2] },
          { data: [Infinity, 1], dims: [1, 2] },
          { data: [1, 0], dims: [1, 3] },
          { data: [1, 0], dims: [2, 1] },
        ];
        const rejectedSingles = [], invalidWarmups = [];
        for (tensor of invalidSingles) {
          try { await embedText("query", { config }); rejectedSingles.push(false); }
          catch { rejectedSingles.push(true); }
          invalidWarmups.push((await warmupEmbeddings({ config, showProgress: false })).success);
        }
        tensor = { data: new Float32Array([1, 0, 0, 1]), dims: [2, 2] };
        const validBatch = await batchEmbed(["first", "second"], 32, { config });
        const invalidBatches = [
          { data: [1, 0, 0], dims: [2, 2] },
          { data: [1, 0, 0, 0], dims: [2, 2] },
          { data: [1, 0, NaN, 1], dims: [2, 2] },
          { data: [1, 0, 0, 1], dims: [2, 1, 2] },
        ];
        const rejectedBatches = [];
        for (tensor of invalidBatches) {
          try { await batchEmbed(["first", "second"], 32, { config }); rejectedBatches.push(false); }
          catch { rejectedBatches.push(true); }
        }
        console.log(JSON.stringify({ validSingle, validWarmup, validBatch, rejectedSingles, invalidWarmups, rejectedBatches, downloads }));
      `], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe" });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(JSON.parse(child.stdout.toString())).toEqual({
        validSingle: [1, 0],
        validWarmup: true,
        validBatch: [[1, 0], [0, 1]],
        rejectedSingles: [true, true, true, true, true],
        invalidWarmups: [false, false, false, false, false],
        rejectedBatches: [true, true, true, true],
        downloads: 0,
      });
    });
  });

  test.each([
    ["empty vector", '{"embeddings":[[]]}'],
    ["zero norm", '{"embeddings":[[0,0]]}'],
    ["nonnumeric coordinate", '{"embeddings":[["1",2]]}'],
    ["nonfinite coordinate", '{"embeddings":[[1e999,1]]}'],
    ["missing vector", '{"embeddings":[]}'],
  ])("rejects %s in single, batch and warmup responses", async (_name, payload) => {
    await withOllamaServer(
      () => new Response(payload, { headers: { "Content-Type": "application/json" } }),
      async config => {
        await expect(embedText("query", { config })).rejects.toThrow();
        await expect(batchEmbed(["rule"], 32, { config })).rejects.toThrow();
        const warmup = await warmupEmbeddings({ config });
        expect(warmup.success).toBe(false);
        expect(warmup.error).toBeTruthy();
      },
    );
  });

  test("validates dimensions across Ollama response chunks", async () => {
    let calls = 0;
    await withOllamaServer(
      request => embeddingResponse(request, ++calls === 1 ? [1, 0] : [1, 0, 0]),
      async config => {
        await expect(batchEmbed(Array.from({ length: 65 }, (_, i) => `rule ${i}`), 32, { config }))
          .rejects.toThrow("2 dimensions");
        expect(calls).toBe(2);
      },
    );
  });

  test("keeps every batch on its initial endpoint and model after global reconfiguration", async () => {
    const requestsA: EmbedRequest[] = [];
    const requestsB: EmbedRequest[] = [];
    await withOllamaServer(request => {
      requestsA.push(request);
      return embeddingResponse(request, [1, 0]);
    }, async configA => {
      await withOllamaServer(request => {
        requestsB.push(request);
        return embeddingResponse(request, [0, 1]);
      }, async configB => {
        configureEmbeddingBackend({ ...configA, embeddingModel: "model-a" });
        const result = await batchEmbed(Array.from({ length: 65 }, (_, i) => `rule ${i}`), 32, {
          onProgress: () => configureEmbeddingBackend({ ...configB, embeddingModel: "model-b" }),
        });
        expect(result).toHaveLength(65);
        expect(result.every(vector => vector[0] === 1 && vector[1] === 0)).toBe(true);
        expect(requestsA.map(request => request.model)).toEqual(["model-a", "model-a"]);
        expect(requestsB).toHaveLength(0);
      });
    });
  });

  test("per-text fallback retains the initial runtime when a batch changes global defaults", async () => {
    await withTempCassHome(async () => {
      const requests: EmbedRequest[] = [];
      let alternateRequests = 0;
      let alternate: SemanticConfigInput;
      await withOllamaServer(request => {
        requests.push(request);
        if (Array.isArray(request.input)) {
          configureEmbeddingBackend(alternate);
          return new Response("batch input too large", { status: 413 });
        }
        return embeddingResponse(request, [1, 0]);
      }, async config => {
        await withOllamaServer(request => {
          alternateRequests++;
          return embeddingResponse(request, [0, 1]);
        }, async other => {
          alternate = { ...other, embeddingModel: "other-model" };
          configureEmbeddingBackend(config);
          const bullets = [createTestBullet({ content: "First rule" }), createTestBullet({ content: "Second rule" })];
          const result = await loadOrComputeEmbeddingsForBullets(bullets);
          expect(result.stats).toEqual({ reused: 0, computed: 2, skipped: 0 });
          expect(bullets.map(bullet => bullet.embedding)).toEqual([[1, 0], [1, 0]]);
          expect(requests.map(request => request.model)).toEqual(["all-minilm", "all-minilm", "all-minilm"]);
          expect(alternateRequests).toBe(0);
          expect(result.cache.runtimeId).toBe(createEmptyEmbeddingCache(undefined, { config }).runtimeId);
        });
      });
    });
  });

  test("keeps completed chunks and stops requests on a provider outage", async () => {
    await withTempCassHome(async () => {
      let unavailable = true;
      const requests: Array<string | string[]> = [];
      const rules = Array.from({ length: 130 }, (_, i) => createTestBullet({ id: `b-${i}`, content: `rule ${i}` }));
      await withOllamaServer(request => {
        requests.push(request.input);
        if (unavailable && Array.isArray(request.input) && request.input.includes("rule 64")) {
          return new Response("provider offline", { status: 503 });
        }
        return embeddingResponse(request, [0, 1]);
      }, async config => {
        const partial = await loadOrComputeEmbeddingsForBullets(rules, { config });
        expect(partial.stats).toEqual({ reused: 0, computed: 64, skipped: 66 });
        expect(requests).toHaveLength(2);
        expect(rules.filter(b => b.embedding)).toHaveLength(64);
        unavailable = false;
        requests.length = 0;
        const complete = await loadOrComputeEmbeddingsForBullets(rules, { config });
        expect(complete.stats).toEqual({ reused: 64, computed: 66, skipped: 0 });
        expect(requests.flat()).toEqual(rules.slice(64).map(b => b.content));
      });
    });
  });

  test("retries malformed rows only and stops retrying when the provider fails", async () => {
    await withTempCassHome(async () => {
      const calls: Array<string | string[]> = [];
      await withOllamaServer(request => {
        calls.push(request.input);
        if (Array.isArray(request.input)) {
          return Response.json({ embeddings: [[1, 0], [], [0, 1], [], []] });
        }
        return request.input === "fixable"
          ? embeddingResponse(request, [1, 1])
          : new Response("rate limited", { status: 429 });
      }, async config => {
        const texts = ["first valid", "fixable", "other valid", "offline", "untouched"];
        const rules = texts.map(content => createTestBullet({ content }));
        const result = await loadOrComputeEmbeddingsForBullets(rules, { config });
        expect(calls).toEqual([texts, "fixable", "offline"]);
        expect(result.stats).toEqual({ reused: 0, computed: 3, skipped: 2 });
        expect(rules.map(b => b.embedding)).toEqual([[1, 0], [1, 1], [0, 1], undefined, undefined]);
      });
    });
  });

  for (const [name, envelope] of [
    ["null", null],
    ["boolean", true],
    ["number", 42],
    ["string", "model loading"],
    ["array", []],
    ["missing embeddings", {}],
    ["non-array embeddings", { embeddings: "unavailable" }],
    ["empty embeddings", { embeddings: [] }],
    ["wrong embedding count", { embeddings: [[1, 0], [0, 1]] }],
  ] as const) {
    test(`stops after one malformed ${name} envelope probe and preserves completed chunks for recovery`, async () => {
      await withTempCassHome(async () => {
        let malformed = true;
        const calls: Array<string | string[]> = [];
        const rules = Array.from({ length: 130 }, (_, index) => createTestBullet({ id: `b-envelope-${index}`, content: `rule ${index}` }));
        await withOllamaServer(request => {
          calls.push(request.input);
          const texts = Array.isArray(request.input) ? request.input : [request.input];
          if (malformed && texts.some(text => Number(text.slice("rule ".length)) >= 64)) {
            return Response.json(envelope);
          }
          return embeddingResponse(request, [1, 0]);
        }, async config => {
          const partial = await loadOrComputeEmbeddingsForBullets(rules, { config });
          expect(calls).toEqual([
            rules.slice(0, 64).map(rule => rule.content),
            rules.slice(64, 128).map(rule => rule.content),
            rules[64].content,
          ]);
          expect(partial.stats).toEqual({ reused: 0, computed: 64, skipped: 66 });
          expect(rules.filter(rule => isValidEmbedding(rule.embedding, 2))).toHaveLength(64);
          const persisted = JSON.parse(await fs.readFile(getEmbeddingCachePath({ config }), "utf8"));
          expect(Object.keys(persisted.bullets)).toHaveLength(64);

          malformed = false;
          calls.length = 0;
          const complete = await loadOrComputeEmbeddingsForBullets(rules, { config });
          expect(complete.stats).toEqual({ reused: 64, computed: 66, skipped: 0 });
          expect(calls.flat()).toEqual(rules.slice(64).map(rule => rule.content));
          expect(rules.every(rule => isValidEmbedding(rule.embedding, 2))).toBe(true);
        });
      });
    });
  }

  test("recovers a malformed batch envelope when individual inputs still return valid vectors", async () => {
    await withTempCassHome(async () => {
      const calls: Array<string | string[]> = [];
      const rules = [createTestBullet({ content: "First rule" }), createTestBullet({ content: "Second rule" })];
      await withOllamaServer(request => {
        calls.push(request.input);
        return Array.isArray(request.input) ? Response.json(null) : embeddingResponse(request, [1, 0]);
      }, async config => {
        const result = await loadOrComputeEmbeddingsForBullets(rules, { config });
        expect(calls).toEqual([rules.map(rule => rule.content), ...rules.map(rule => rule.content)]);
        expect(result.stats).toEqual({ reused: 0, computed: 2, skipped: 0 });
        expect(rules.every(rule => isValidEmbedding(rule.embedding, 2))).toBe(true);
      });
    });
  });

  test("one deadline owns query and corpus requests, including a stalled response body", async () => {
    await withTempCassHome(async () => {
      await withOllamaServer(request => {
        if (typeof request.input === "string") return embeddingResponse(request, [1, 0]);
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('{"embeddings":')); },
        }));
      }, async config => {
        const deadline = new AbortController();
        const realTimeout = AbortSignal.timeout.bind(AbortSignal);
        const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
          ms === 30_000 ? deadline.signal : realTimeout(ms));
        const realFetch = globalThis.fetch;
        const signals: Array<AbortSignal | null | undefined> = [];
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
          signals.push(init?.signal);
          const response = await realFetch(url, init);
          if (signals.length === 2) queueMicrotask(() => deadline.abort());
          return response;
        }) as typeof fetch);
        try {
          await expect(findSimilarBulletsSemantic("query", [createTestBullet()], 1, { config }))
            .rejects.toThrow();
          expect(signals).toEqual([deadline.signal, deadline.signal]);
          expect(timeoutSpy.mock.calls.filter(([ms]) => ms === 30_000)).toHaveLength(1);
        } finally {
          fetchSpy.mockRestore();
          timeoutSpy.mockRestore();
        }
      });
    });
  });
});

describe("semantic: source privacy at the provider boundary", () => {
  async function sourcePolicy(home: string, name: string, patterns: string[]) {
    const workspace = path.join(home, name);
    await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
    await fs.mkdir(path.join(workspace, ".cass"), { recursive: true });
    const policy = path.join(workspace, ".cass", "config.json");
    await fs.writeFile(policy, JSON.stringify({ sanitization: { extraPatterns: patterns } }));
    return { workspace, policy };
  }

  test("context, similar and MCP search send only current source-redacted text while retaining exact rule identities", async () => {
    const { contextCommand, generateContextResult } = await import("../src/commands/context.js");
    const { generateSimilarResults } = await import("../src/commands/similar.js");
    const { __test } = await import("../src/commands/serve.js");
    await withTempCassHome(async env => {
      const { workspace, policy } = await sourcePolicy(env.home, "retrieval-source", ["DELIVERY_PRIVATE"]);
      const session = path.join(env.home, "retrieval-source.jsonl");
      await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
      const bullet = createTestBullet({
        id: "b-provider-private", content: "Use DELIVERY_PRIVATE migration checkpoints", sourceSessions: [session],
      });
      const original = yaml.stringify(createTestPlaybook([bullet]));
      await fs.writeFile(env.playbookPath, original);
      const requests: Array<string | string[]> = [];
      await withOllamaServer(request => {
        requests.push(request.input);
        return embeddingResponse(request, [1, 0]);
      }, async runtime => {
        await fs.writeFile(env.configPath, JSON.stringify(createTestConfig({
          ...runtime, playbookPath: env.playbookPath, diaryDir: env.diaryDir,
          maxHistoryInContext: 0, minRelevanceScore: 0, minRelativeRelevance: 0,
        })));
        const context = () => generateContextResult(bullet.content, { workspace: env.home, history: 0 });
        const similar = () => generateSimilarResults(bullet.content, { workspace: env.home, threshold: 0 });
        const search = () => __test.routeRequest({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "memory_search", arguments: { query: bullet.content, scope: "playbook", workspace: env.home } },
        });
        const contextResult = await context();
        expect(contextResult.result.semanticMode).toBe("semantic");
        expect(contextResult.result.relevantBullets[0].id).toBe(bullet.id);
        const similarResult = await similar();
        expect(similarResult.mode).toBe("semantic");
        expect(similarResult.results[0].id).toBe(bullet.id);
        const searchResult = await search();
        expect("result" in searchResult).toBe(true);
        expect(JSON.stringify(searchResult)).toContain(bullet.id);
        expect(JSON.stringify([contextResult.result, similarResult, searchResult])).not.toContain("DELIVERY_PRIVATE");
        expect(requests.flat().length).toBeGreaterThanOrEqual(4);
        expect(requests.flat().every(text => text === "Use [REDACTED] migration checkpoints")).toBe(true);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);

        await fs.writeFile(policy, JSON.stringify({ sanitization: {
          extraPatterns: ["DELIVERY_PRIVATE", "^  QUERY_ONLY_PRIVATE  $"],
        } }));
        const padded = await generateSimilarResults("  QUERY_ONLY_PRIVATE  ", { workspace: env.home, threshold: 0 });
        expect(padded.query).toBe("[REDACTED]");
        expect(requests.at(-1)).toBe("[REDACTED]");

        const stdout = spyOn(console, "log").mockImplementation(() => {});
        try {
          for (const [originalTask, expected] of [
            ["  QUERY_ONLY_PRIVATE  ", "[REDACTED]"],
            ["  public migration query  ", "public migration query"],
          ]) {
            stdout.mockClear();
            await contextCommand(originalTask, { workspace: env.home, history: 0, json: true });
            const output = stdout.mock.calls.flat().join("\n");
            expect(JSON.parse(output).data.task).toBe(expected);
            expect(output).not.toContain("QUERY_ONLY_PRIVATE");
            expect(requests.at(-1)).toBe(expected);
          }
        } finally {
          stdout.mockRestore();
        }

        const sent = requests.length;
        await fs.writeFile(policy, "{");
        await expect(context()).rejects.toThrow("source sanitization policy could not be verified");
        await expect(similar()).rejects.toThrow("source sanitization policy could not be verified");
        const unavailable = await search();
        expect("error" in unavailable).toBe(true);
        expect(requests).toHaveLength(sent);
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      });
    });
  });

  test("redacts complete queries and corpus inputs before batches and individual retries", async () => {
    await withTempCassHome(async env => {
      const { workspace } = await sourcePolicy(env.home, "source", ["BETA_GAMMA", "SOURCE_PRIVATE  $"]);
      const session = path.join(env.home, "session.jsonl");
      await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: workspace } }) + "\n");
      const content = "  CALLER_PRIVATE ALPHA_BETA_GAMMA SOURCE_PRIVATE  ";
      const bullet = createTestBullet({ content, sourceSessions: [session] });
      const original = yaml.stringify(createTestPlaybook([bullet]));
      await fs.writeFile(env.playbookPath, original);
      const requests: Array<string | string[]> = [];
      await withOllamaServer(request => {
        requests.push(request.input);
        return Array.isArray(request.input)
          ? new Response("retry individually", { status: 413 })
          : embeddingResponse(request, [1, 0]);
      }, async runtime => {
        const config = createTestConfig({
          ...runtime, diaryDir: env.diaryDir,
          sanitization: { enabled: true, extraPatterns: ["^  CALLER_PRIVATE", "ALPHA_BETA"], auditLog: false, auditLevel: "off" },
        });
        expect(await prepareQueryEmbeddings(content, [bullet], { config })).toEqual([1, 0]);
        const safe = "[REDACTED] [REDACTED] [REDACTED]";
        expect(requests).toEqual([safe, [safe], safe]);
        expect(bullet.content).toBe(content);
        expect(bullet.sourceSessions).toEqual([session]);
        expect(bullet.embedding).toEqual([1, 0]);
        const cache = JSON.parse(await fs.readFile(getEmbeddingCachePath({ config }), "utf8"));
        expect(cache.bullets[bullet.id].contentHash).toBe(createHash("sha256").update(safe).digest("hex"));
        expect(await fs.readFile(env.playbookPath, "utf8")).toBe(original);
      });
    });
  });

  test("does not expose provider body excerpts from malformed successful responses", async () => {
    await withTempCassHome(async () => {
      await withOllamaServer(() => new Response("PRIVATE_PROVIDER_RESPONSE is not JSON"), async config => {
        for (const operation of [
          () => embedText("query", { config }),
          () => batchEmbed(["query"], 32, { config }),
          () => prepareQueryEmbeddings("query", [createTestBullet()], { config }),
        ]) {
          await expect(operation()).rejects.toThrow("Ollama embedding response is not valid JSON");
        }
      });
    });
  });

  test("resolves diary, feedback and validation source policies for the entire candidate corpus", async () => {
    await withTempCassHome(async env => {
      const diarySource = await sourcePolicy(env.home, "diary-source", ["DIARY_PRIVATE"]);
      const feedbackSource = await sourcePolicy(env.home, "feedback-source", ["FEEDBACK_PRIVATE"]);
      const evidenceSource = await sourcePolicy(env.home, "evidence-source", ["EVIDENCE_PRIVATE"]);
      const diary = createTestDiary({ id: "diary-embedding-source", workspace: diarySource.workspace });
      await fs.writeFile(path.join(env.diaryDir, diary.id + ".json"), JSON.stringify(diary));
      const session = path.join(env.home, "feedback.jsonl");
      await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: feedbackSource.workspace } }) + "\n");
      const content = "Review DIARY_PRIVATE FEEDBACK_PRIVATE EVIDENCE_PRIVATE migration boundaries";
      const bullets = [
        createTestBullet({ content, sourceSessions: [diary.id] }),
        createTestBullet({ content, feedbackEvents: [{ type: "helpful", timestamp: "2026-01-01T00:00:00Z", sessionPath: session }] }),
        createTestBullet({ content, validationHistory: [createTestValidationRecord({
          evidence: [{ sessionPath: "/sessions/independent.jsonl", workspace: evidenceSource.workspace,
            snippet: "The independent migration succeeded.", supports: true, confidence: 1 }],
        })] }),
      ];
      const requests: Array<string | string[]> = [];
      await withOllamaServer(request => {
        requests.push(request.input);
        return embeddingResponse(request, [1, 0]);
      }, async runtime => {
        const config = createTestConfig({ ...runtime, diaryDir: env.diaryDir });
        await findSimilarBulletsSemantic(content, bullets, 1, { config });
        const safe = "Review [REDACTED] [REDACTED] [REDACTED] migration boundaries";
        expect(requests).toEqual([safe, [safe, safe, safe]]);
        expect(bullets.every(bullet => bullet.content === content)).toBe(true);
      });
    });
  });

  test("refreshes source policies and invalidates old vectors without changing stored rule text", async () => {
    await withTempCassHome(async env => {
      const { workspace, policy } = await sourcePolicy(env.home, "changing-source", []);
      const content = "Review POLICY_PRIVATE migration boundaries";
      const bullet = createTestBullet({ content, workspace });
      const requests: Array<string | string[]> = [];
      await withOllamaServer(request => {
        requests.push(request.input);
        const texts = Array.isArray(request.input) ? request.input : [request.input];
        return Response.json({ embeddings: texts.map(text => text.includes("POLICY_PRIVATE") ? [1, 0] : [0, 1]) });
      }, async config => {
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.computed).toBe(1);
        expect(bullet.embedding).toEqual([1, 0]);
        await fs.writeFile(policy, JSON.stringify({ sanitization: { extraPatterns: ["POLICY_PRIVATE"] } }));
        const refreshed = await loadOrComputeEmbeddingsForBullets([bullet], { config });
        expect(refreshed.stats).toEqual({ reused: 0, computed: 1, skipped: 0 });
        expect(bullet.embedding).toEqual([0, 1]);
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.reused).toBe(1);
        expect(requests).toEqual([[content], ["Review [REDACTED] migration boundaries"]]);
        expect(bullet.content).toBe(content);
      });
    });
  });

  for (const [name, body] of [
    ["malformed", "{"],
    ["invalid expression", JSON.stringify({ sanitization: { extraPatterns: ["("] } })],
    ["unsafe expression", JSON.stringify({ sanitization: { extraPatterns: ["(a+)+$"] } })],
  ] as const) {
    test("makes no provider requests when a candidate source policy has an " + name, async () => {
      await withTempCassHome(async env => {
        const { workspace, policy } = await sourcePolicy(env.home, "invalid-source", []);
        await fs.writeFile(policy, body);
        const bullets = [createTestBullet(), createTestBullet({ workspace })];
        let requests = 0;
        await withOllamaServer(request => {
          requests++;
          return embeddingResponse(request, [1, 0]);
        }, async config => {
          await expect(prepareQueryEmbeddings("query", bullets, { config }))
            .rejects.toThrow("source sanitization policy could not be verified");
          await expect(loadOrComputeEmbeddingsForBullets(bullets, { config }))
            .rejects.toThrow("source sanitization policy could not be verified");
          await expect(buildSemanticDedupIndex(bullets, ["Check the migration boundaries"], config))
            .rejects.toThrow("source sanitization policy could not be verified");
          expect(requests).toBe(0);
          expect(await fs.stat(getEmbeddingCachePath({ config })).catch(() => null)).toBeNull();
        });
      });
    });
  }

  test("keeps invalid source-pattern literals out of provider failure diagnostics", async () => {
    await withTempCassHome(async env => {
      const { workspace } = await sourcePolicy(env.home, "private-pattern-source", ["PRIVATE_PATTERN_LITERAL["]);
      let requests = 0;
      const stderr = spyOn(console, "error").mockImplementation(() => {});
      try {
        await withOllamaServer(request => {
          requests++;
          return embeddingResponse(request, [1, 0]);
        }, async config => {
          await expect(prepareQueryEmbeddings("query", [createTestBullet({ workspace })], { config }))
            .rejects.toThrow("source sanitization policy could not be verified");
          expect(requests).toBe(0);
          expect(await fs.stat(getEmbeddingCachePath({ config })).catch(() => null)).toBeNull();
          const diagnostics = stderr.mock.calls.flat().join(" ");
          expect(diagnostics).toContain("Invalid regex pattern at extraPatterns[0]");
          expect(diagnostics).not.toContain("PRIVATE_PATTERN_LITERAL");
        });
      } finally {
        stderr.mockRestore();
      }
    });
  });

  test("honors explicit sanitization opt-out without reading malformed source policies", async () => {
    await withTempCassHome(async env => {
      const { workspace, policy } = await sourcePolicy(env.home, "disabled-source", []);
      await fs.writeFile(policy, "{");
      const bullet = createTestBullet({ content: "Keep PRIVATE_VALUE verbatim", workspace });
      const requests: Array<string | string[]> = [];
      await withOllamaServer(request => {
        requests.push(request.input);
        return embeddingResponse(request, [1, 0]);
      }, async runtime => {
        const config = createTestConfig({ ...runtime,
          sanitization: { enabled: false, extraPatterns: ["PRIVATE_VALUE"], auditLog: false, auditLevel: "off" },
        });
        await prepareQueryEmbeddings(bullet.content, [bullet], { config });
        expect(requests).toEqual([bullet.content, [bullet.content]]);
      });
    });
  });

  test("applies privacy to standalone embedding helpers and keeps masked rules out of automatic deduplication", async () => {
    await withTempCassHome(async env => {
      const requests: Array<string | string[]> = [];
      await withOllamaServer(request => {
        requests.push(request.input);
        return embeddingResponse(request, [1, 0]);
      }, async runtime => {
        const config = createTestConfig({ ...runtime, diaryDir: env.diaryDir,
          sanitization: { enabled: true, extraPatterns: ["PRIVATE_[AB]"], auditLog: false, auditLevel: "off" },
        });
        await embedText("Use PRIVATE_A for migrations", { config });
        await batchEmbed(["Use PRIVATE_A for migrations", "Use PRIVATE_B for migrations"], 32, { config });
        expect(requests).toEqual(["Use [REDACTED] for migrations",
          ["Use [REDACTED] for migrations", "Use [REDACTED] for migrations"]]);
        const existing = createTestBullet({ content: "Use PRIVATE_A for migrations" });
        const other = createTestBullet({ content: "Use PRIVATE_B for migrations" });
        expect(await findSemanticDuplicates([
          { ...existing, embedding: [1, 0] }, { ...other, embedding: [1, 0] },
        ], 0.85, { config, ensureEmbeddings: false })).toEqual([]);
        expect(await buildSemanticDedupIndex([existing], ["Use PRIVATE_B for migrations"], config)).toBeUndefined();
        const incoming = "Check transaction boundaries before migrations";
        const index = await buildSemanticDedupIndex([existing], [incoming], config);
        expect(index?.embeddings.has(hashContent(existing.content))).toBe(false);
        expect(index?.embeddings.get(hashContent(incoming))).toEqual([1, 0]);
        expect(requests.flat().join(" ")).not.toContain("PRIVATE_");
        expect(existing.embedding).toBeUndefined();
      });
    });
  });

  test("cache identity follows the exact provider input, including case and internal whitespace", async () => {
    await withTempCassHome(async () => {
      const requests: Array<string | string[]> = [];
      await withOllamaServer(request => {
        requests.push(request.input);
        return embeddingResponse(request, [1, 0]);
      }, async config => {
        const bullet = createTestBullet({ content: "Use Foo for migrations" });
        await loadOrComputeEmbeddingsForBullets([bullet], { config });
        bullet.content = "Use foo for migrations";
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.computed).toBe(1);
        bullet.content = "Use  foo for migrations";
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.computed).toBe(1);
        bullet.content = "  Use  foo for migrations  ";
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.reused).toBe(1);
        expect(requests).toEqual([["Use Foo for migrations"], ["Use foo for migrations"], ["Use  foo for migrations"]]);
      });
    });
  });
});

describe("semantic: cache provenance", () => {
  test("rejects a different runtime even when the caller reuses one explicit cache file", async () => {
    await withTempCassHome(async env => {
      const configA: SemanticConfigInput = { embeddingBackend: "xenova", embeddingModel: "none" };
      const configB: SemanticConfigInput = { embeddingBackend: "ollama", embeddingModel: "none" };
      const bullet = createTestBullet({ content: "A cached rule", embedding: [1, 0] });
      const cache = createEmptyEmbeddingCache(undefined, { config: configA });
      cache.bullets[bullet.id] = {
        contentHash: hashContent(bullet.content),
        embedding: [1, 0],
        computedAt: "2026-11-01T00:00:00.000Z",
      };
      const cachePath = path.join(env.cassMemoryDir, "explicit-cache.json");
      const original = JSON.stringify(cache);
      await fs.writeFile(cachePath, original);
      const result = await loadOrComputeEmbeddingsForBullets([bullet], { config: configB, cachePath });
      expect(result.stats).toEqual({ reused: 0, computed: 0, skipped: 1 });
      expect(bullet.embedding).toBeUndefined();
      expect(result.cache.runtimeId).not.toBe(cache.runtimeId);
      expect(await fs.readFile(cachePath, "utf8")).toBe(original);
    });
  });

  test("isolates concurrent project endpoints, reuses effective-model aliases, and preserves legacy files", async () => {
    await withTempCassHome(async env => {
      const requestsA: EmbedRequest[] = [];
      const requestsB: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requestsA.push(request);
        return embeddingResponse(request, [1, 0]);
      }, async configA => {
        await withOllamaServer(request => {
          requestsB.push(request);
          return embeddingResponse(request, [0, 1]);
        }, async configB => {
          const legacyPath = path.join(env.cassMemoryDir, "embeddings", "bullets.json");
          const legacyBytes = JSON.stringify({ version: "1.0", model: DEFAULT_EMBEDDING_MODEL, bullets: {} });
          await fs.mkdir(path.dirname(legacyPath), { recursive: true });
          await fs.writeFile(legacyPath, legacyBytes);
          const bulletA = createTestBullet({ id: "same-id", content: "Check the session evidence" });
          const bulletB = { ...bulletA };
          configureEmbeddingBackend(configB);
          const [firstA, firstB] = await Promise.all([
            loadOrComputeEmbeddingsForBullets([bulletA], { config: configA }),
            loadOrComputeEmbeddingsForBullets([bulletB], { config: configB }),
          ]);
          expect(bulletA.embedding).toEqual([1, 0]);
          expect(bulletB.embedding).toEqual([0, 1]);
          expect(firstA.cache.model).toBe("all-minilm");
          expect(firstA.cache.runtimeId).not.toBe(firstB.cache.runtimeId);
          expect(getEmbeddingCachePath({ config: configA })).not.toBe(getEmbeddingCachePath({ config: configB }));
          expect(getEmbeddingCachePath({ config: { ...configA, embeddingBackend: "xenova" } }))
            .not.toBe(getEmbeddingCachePath({ config: configA }));
          const alias = { ...configA, embeddingModel: "all-minilm", ollamaBaseUrl: `${configA.ollamaBaseUrl}/` };
          expect(getEmbeddingCachePath({ config: alias })).toBe(getEmbeddingCachePath({ config: configA }));
          expect((await loadOrComputeEmbeddingsForBullets([bulletA], { config: alias })).stats.reused).toBe(1);
          expect((await loadOrComputeEmbeddingsForBullets([bulletB], { config: configB })).stats.reused).toBe(1);
          expect(requestsA.map(request => request.model)).toEqual(["all-minilm"]);
          expect(requestsB.map(request => request.model)).toEqual(["all-minilm"]);
          expect(await fs.readFile(legacyPath, "utf8")).toBe(legacyBytes);
          expect(JSON.stringify(firstA.cache)).not.toContain(configA.ollamaBaseUrl!);

          // Reflection supplies project A explicitly after project B was loaded.
          const index = await buildSemanticDedupIndex([bulletA], ["Check supporting session evidence"], configA);
          expect(index?.embeddings.get(hashContent(bulletA.content))).toEqual([1, 0]);
          expect(index?.embeddings.get(hashContent("Check supporting session evidence"))).toEqual([1, 0]);
          expect(requestsB).toHaveLength(1);
        });
      });
    });
  });

  test("hashes case-sensitive endpoint credentials and model identities", () => {
    const config: SemanticConfigInput = {
      embeddingBackend: "ollama",
      embeddingModel: "private-model",
      ollamaBaseUrl: "https://user:Secret@example.test/tenant?token=SensitiveToken",
    };
    const cache = createEmptyEmbeddingCache(undefined, { config });
    expect(JSON.stringify(cache)).not.toContain("Secret");
    expect(getEmbeddingCachePath({ config })).not.toContain("SensitiveToken");
    expect(getEmbeddingCachePath({ config })).not.toBe(getEmbeddingCachePath({
      config: { ...config, ollamaBaseUrl: config.ollamaBaseUrl!.replace("Secret", "secret") },
    }));
    expect(getEmbeddingCachePath({ config })).not.toBe(getEmbeddingCachePath({
      config: { ...config, embeddingModel: "another-model" },
    }));
  });

  test("clears stale content vectors on failure while keeping compatible cached rules", async () => {
    await withTempCassHome(async () => {
      let failing = false;
      await withOllamaServer(request => failing
        ? new Response("temporarily unavailable", { status: 503 })
        : embeddingResponse(request, [1, 0]), async config => {
        const bullets = [createTestBullet({ content: "Original rule" }), createTestBullet({ content: "Retained rule" })];
        await loadOrComputeEmbeddingsForBullets(bullets, { config });
        bullets[0].content = "A different rule after editing";
        failing = true;
        const result = await loadOrComputeEmbeddingsForBullets(bullets, { config });
        expect(result.stats).toEqual({ reused: 1, computed: 0, skipped: 1 });
        expect(bullets[0].embedding).toBeUndefined();
        expect(bullets[1].embedding).toEqual([1, 0]);
        expect(result.cache.bullets[bullets[0].id]).toBeUndefined();
        const persisted = JSON.parse(await fs.readFile(getEmbeddingCachePath({ config }), "utf8"));
        expect(persisted.bullets[bullets[0].id]).toBeUndefined();
      });
    });
  });

  test("recomputes mismatched cache dimensions instead of pinning retrieval to stale vectors", async () => {
    await withTempCassHome(async () => {
      let vector = [1, 0];
      let calls = 0;
      await withOllamaServer(request => {
        calls++;
        return embeddingResponse(request, vector);
      }, async config => {
        const bullet = createTestBullet({ content: "Dimension-sensitive rule" });
        await loadOrComputeEmbeddingsForBullets([bullet], { config, expectedDimensions: 2 });
        vector = [1, 0, 0];
        const recovered = await loadOrComputeEmbeddingsForBullets([bullet], { config, expectedDimensions: 3 });
        expect(recovered.stats).toEqual({ reused: 0, computed: 1, skipped: 0 });
        expect(recovered.cache.dimensions).toBe(3);
        expect(bullet.embedding).toEqual([1, 0, 0]);
        expect(calls).toBe(2);
      });
    });
  });

  for (const failBeforeRecovery of [false, true]) {
    test(`learns fresh dimensions without a query after every cached rule changes${failBeforeRecovery ? " and the provider fails" : ""}`, async () => {
      await withTempCassHome(async () => {
        let vector = [1, 0];
        let failing = false;
        let calls = 0;
        await withOllamaServer(request => {
          calls++;
          return failing
            ? new Response("temporarily unavailable", { status: 503 })
            : embeddingResponse(request, vector);
        }, async config => {
          const bullet = createTestBullet({ content: "Original cached rule" });
          await loadOrComputeEmbeddingsForBullets([bullet], { config });
          bullet.content = "Updated rule after the embedding model changes";
          if (failBeforeRecovery) {
            failing = true;
            const unavailable = await loadOrComputeEmbeddingsForBullets([bullet], { config });
            expect(unavailable.stats).toEqual({ reused: 0, computed: 0, skipped: 1 });
            expect(bullet.embedding).toBeUndefined();
          }
          failing = false;
          vector = [1, 0, 0];
          const recovered = await loadOrComputeEmbeddingsForBullets([bullet], { config });
          expect(recovered.stats).toEqual({ reused: 0, computed: 1, skipped: 0 });
          expect(recovered.cache.dimensions).toBe(3);
          expect(bullet.embedding).toEqual([1, 0, 0]);
          const recoveryCalls = calls;
          const reused = await loadOrComputeEmbeddingsForBullets([bullet], { config });
          expect(reused.stats).toEqual({ reused: 1, computed: 0, skipped: 0 });
          expect(calls).toBe(recoveryCalls);
        });
      });
    });
  }

  test("dedup refreshes cached rules to the dimensions of current incoming vectors", async () => {
    await withTempCassHome(async () => {
      let vector = [1, 0];
      await withOllamaServer(request => embeddingResponse(request, vector), async config => {
        const existing = createTestBullet({ content: "Check session evidence before recording a rule" });
        const incoming = "Verify supporting session evidence before saving a learned rule";
        await loadOrComputeEmbeddingsForBullets([existing], { config });
        vector = [1, 0, 0];
        const index = await buildSemanticDedupIndex([existing], [incoming], config);
        expect(index?.embeddings.get(hashContent(existing.content))).toEqual([1, 0, 0]);
        expect(index?.embeddings.get(hashContent(incoming))).toEqual([1, 0, 0]);
        expect(Array.from(index!.embeddings.values()).every(value => isValidEmbedding(value, 3))).toBe(true);
        // Building the index owns clones; it must not change the caller's playbook.
        expect(existing.embedding).toEqual([1, 0]);
        const refreshed = { ...existing };
        const cached = await loadOrComputeEmbeddingsForBullets([refreshed], { config });
        expect(cached.stats).toEqual({ reused: 1, computed: 0, skipped: 0 });
        expect(refreshed.embedding).toEqual([1, 0, 0]);
      });
    });
  });

  test("distinguishes unavailable rule embeddings from a valid search with no matches", async () => {
    const bullet = createTestBullet({ content: "Use indexed retrieval", embedding: [0, 1] });
    const options = { queryEmbedding: [1, 0], ensureEmbeddings: false, threshold: 0.9 };
    expect(await findSimilarBulletsSemantic("query", [bullet], 5, options)).toEqual([]);
    bullet.embedding = [1, 0, 0];
    await expect(findSimilarBulletsSemantic("query", [bullet], 5, options)).rejects.toThrow("no rule embeddings");
    await expect(findSimilarBulletsSemantic("query", [bullet], 5, { ...options, queryEmbedding: [0, 0] }))
      .rejects.toThrow("invalid embedding");
    expect(await findSimilarBulletsSemantic("query", [], 5, options)).toEqual([]);
  });
});

describe("semantic: source-aware provider inputs", () => {
  test("protects the query and complete corpus with combined current source policies before trimming", async () => {
    await withTempCassHome(async env => {
      const workspace = await writeSourcePolicy(env.home, "rule-source", [
        "^CALLER-secret SOURCE-secret$", "^  PADDED-secret  $",
      ]);
      const transcriptWorkspace = await writeSourcePolicy(env.home, "transcript-source", ["TRANSCRIPT-secret"]);
      const session = path.join(env.home, "source-session.jsonl");
      await fs.writeFile(session, JSON.stringify({ type: "session_meta", payload: { cwd: transcriptWorkspace } }) + "\n");
      const bullets = [
        createTestBullet({ id: "b-whole", content: "CALLER-secret SOURCE-secret", workspace }),
        createTestBullet({ id: "b-padded", content: "  PADDED-secret  ", workspace }),
        createTestBullet({ id: "b-transcript", content: "Use TRANSCRIPT-secret", sourceSessions: [session] }),
      ];
      const definitions = structuredClone(bullets);
      const requests: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requests.push(request);
        return embeddingResponse(request, [1, 0]);
      }, async runtime => {
        const config = createTestConfig({ ...runtime, diaryDir: env.diaryDir,
          sanitization: { enabled: true, extraPatterns: ["CALLER-secret"], auditLog: false, auditLevel: "off" } });
        const matches = await findSimilarBulletsSemantic("CALLER-secret SOURCE-secret", bullets, 1, { config });
        expect(matches.map(match => match.bullet.id)).toEqual(["b-whole"]);
        expect(requests.map(request => request.input)).toEqual([
          "[REDACTED]", ["[REDACTED]", "[REDACTED]", "Use [REDACTED]"],
        ]);
        for (const [index, bullet] of bullets.entries()) {
          const { embedding: _embedding, ...unchanged } = bullet;
          expect(unchanged).toEqual(definitions[index]);
        }
      });
    });
  });

  test("protects direct single and batch APIs and honors an explicit sanitization opt-out", async () => {
    await withTempCassHome(async env => {
      const workspace = await writeSourcePolicy(env.home, "selected-project", ["PROJECT-secret"]);
      const requests: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requests.push(request);
        return embeddingResponse(request, [1, 0]);
      }, async config => {
        await embedText("Use PROJECT-secret", { config, workspace });
        await batchEmbed(["Use PROJECT-secret", "  PROJECT-secret  "], 32, { config, workspace });
        await fs.writeFile(path.join(workspace, ".cass", "config.json"), "{broken source policy");
        const disabled = createTestConfig({ ...config,
          sanitization: { enabled: false, extraPatterns: [], auditLog: false, auditLevel: "off" } });
        await embedText("Use PROJECT-secret", { config: disabled, workspace });
        expect(requests.map(request => request.input)).toEqual([
          "Use [REDACTED]", ["Use [REDACTED]", "[REDACTED]"], "Use PROJECT-secret",
        ]);
      });
    });
  });

  test("refreshes tightened source policies and only reuses vectors for the exact sanitized provider input", async () => {
    await withTempCassHome(async env => {
      const workspace = await writeSourcePolicy(env.home, "changing-source", []);
      const requests: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requests.push(request);
        return embeddingResponse(request, JSON.stringify(request.input).includes("[REDACTED]") ? [0, 1] : [1, 0]);
      }, async config => {
        const bullet = createTestBullet({ id: "b-refresh", content: "Use CASE-secret", workspace });
        const first = await loadOrComputeEmbeddingsForBullets([bullet], { config });
        expect(first.stats.computed).toBe(1);
        expect(bullet.embedding).toEqual([1, 0]);
        await writeSourcePolicy(env.home, "changing-source", ["CASE-secret"]);
        const protectedResult = await loadOrComputeEmbeddingsForBullets([bullet], { config });
        expect(protectedResult.stats).toEqual({ reused: 0, computed: 1, skipped: 0 });
        expect(bullet.embedding).toEqual([0, 1]);
        expect(bullet.content).toBe("Use CASE-secret");
        expect(protectedResult.cache.bullets[bullet.id].contentHash)
          .not.toBe(first.cache.bullets[bullet.id].contentHash);
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.reused).toBe(1);
        await writeSourcePolicy(env.home, "changing-source", ["CASE-secret", "UNRELATED-secret"]);
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.reused).toBe(1);

        // Case and interior whitespace can alter the provider's result, even
        // though lexical deduplication deliberately normalizes both.
        bullet.content = "use  CASE-secret";
        expect((await loadOrComputeEmbeddingsForBullets([bullet], { config })).stats.computed).toBe(1);
        expect(requests.map(request => request.input)).toEqual([
          ["Use CASE-secret"], ["Use [REDACTED]"], ["use  [REDACTED]"],
        ]);
      });
    });
  });

  test("does not share a rule vector between concurrent callers with different redaction policies", async () => {
    await withTempCassHome(async () => {
      const requests: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requests.push(request);
        return embeddingResponse(request, JSON.stringify(request.input).includes("[REDACTED]") ? [0, 1] : [1, 0]);
      }, async runtime => {
        const protectedConfig = createTestConfig({ ...runtime,
          sanitization: { enabled: true, extraPatterns: ["CALLER-secret"], auditLog: false, auditLevel: "off" } });
        const unrestrictedConfig = createTestConfig({ ...runtime,
          sanitization: { enabled: false, extraPatterns: [], auditLog: false, auditLevel: "off" } });
        const protectedBullet = createTestBullet({ id: "b-shared", content: "Use CALLER-secret" });
        const unrestrictedBullet = structuredClone(protectedBullet);
        const [protectedResult, unrestrictedResult] = await Promise.all([
          loadOrComputeEmbeddingsForBullets([protectedBullet], { config: protectedConfig }),
          loadOrComputeEmbeddingsForBullets([unrestrictedBullet], { config: unrestrictedConfig }),
        ]);
        expect(protectedResult.stats.computed).toBe(1);
        expect(unrestrictedResult.stats.computed).toBe(1);
        expect(protectedBullet.embedding).toEqual([0, 1]);
        expect(unrestrictedBullet.embedding).toEqual([1, 0]);
        expect(requests.map(request => request.input).flat().sort())
          .toEqual(["Use CALLER-secret", "Use [REDACTED]"].sort());
        expect(protectedBullet.content).toBe(unrestrictedBullet.content);
      });
    });
  });

  test("keeps individual retries sanitized after a provider rejects the corpus batch", async () => {
    await withTempCassHome(async env => {
      const workspace = await writeSourcePolicy(env.home, "retry-source", ["PRIVATE-[a-z]+"]);
      const bullets = [
        createTestBullet({ content: "Check PRIVATE-alpha", workspace }),
        createTestBullet({ content: "Check PRIVATE-beta", workspace }),
      ];
      const requests: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requests.push(request);
        return Array.isArray(request.input) ? new Response("batch rejected", { status: 400 })
          : embeddingResponse(request, [1, 0]);
      }, async config => {
        const result = await loadOrComputeEmbeddingsForBullets(bullets, { config });
        expect(result.stats).toEqual({ reused: 0, computed: 2, skipped: 0 });
        expect(requests.map(request => request.input)).toEqual([
          ["Check [REDACTED]", "Check [REDACTED]"], "Check [REDACTED]", "Check [REDACTED]",
        ]);
        expect(bullets.map(bullet => bullet.content)).toEqual(["Check PRIVATE-alpha", "Check PRIVATE-beta"]);
      });
    });
  });

  test("rejects unverifiable source policies before query, corpus, duplicate or proposal requests", async () => {
    await withTempCassHome(async env => {
      const workspace = await writeSourcePolicy(env.home, "invalid-source", []);
      const bullets = [
        createTestBullet({ id: "b-first", content: "Ordinary public guidance" }),
        createTestBullet({ id: "b-invalid", content: "Use PRIVATE-secret", workspace }),
      ];
      const requests: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requests.push(request);
        return embeddingResponse(request, [1, 0]);
      }, async config => {
        for (const invalid of ["{invalid JSON", JSON.stringify({ sanitization: { extraPatterns: ["(broken"] } })]) {
          await fs.writeFile(path.join(workspace, ".cass", "config.json"), invalid);
          await expect(prepareQueryEmbeddings("query", bullets, { config }))
            .rejects.toThrow("source sanitization policy could not be verified");
          await expect(loadOrComputeEmbeddingsForBullets(bullets, { config }))
            .rejects.toThrow("source sanitization policy could not be verified");
          await expect(findSemanticDuplicates(bullets, 0.85, { config }))
            .rejects.toThrow("source sanitization policy could not be verified");
          await expect(buildSemanticDedupIndex(bullets, ["A new public rule"], config))
            .rejects.toThrow("source sanitization policy could not be verified");
        }
        expect(requests).toEqual([]);
        expect(bullets.every(bullet => bullet.embedding === undefined)).toBe(true);
      });
    });
  });

  test("never lets redacted embeddings merge distinct private rules during curation", async () => {
    await withTempCassHome(async env => {
      const workspace = await writeSourcePolicy(env.home, "dedup-source", ["PRIVATE-[a-z]+"]);
      const privateRule = createTestBullet({ id: "b-private", content: "Use PRIVATE-alpha", workspace });
      const publicRule = createTestBullet({ id: "b-public", content: "Verify transaction boundaries", workspace });
      const definitions = structuredClone([privateRule, publicRule]);
      const proposals = ["Use PRIVATE-beta", "Check database transaction boundaries"];
      const requests: EmbedRequest[] = [];
      await withOllamaServer(request => {
        requests.push(request);
        return embeddingResponse(request, [1, 0]);
      }, async config => {
        const index = await buildSemanticDedupIndex([privateRule, publicRule], proposals, config);
        expect(index?.embeddings.get(hashContent(publicRule.content))).toEqual([1, 0]);
        expect(index?.embeddings.get(hashContent(proposals[1]))).toEqual([1, 0]);
        expect(index?.embeddings.has(hashContent(privateRule.content))).toBe(false);
        expect(index?.embeddings.has(hashContent(proposals[0]))).toBe(false);
        expect(requests.map(request => request.input)).toEqual([
          ["Check database transaction boundaries"], ["Verify transaction boundaries"],
        ]);
        expect([privateRule, publicRule]).toEqual(definitions);
        expect(await buildSemanticDedupIndex([privateRule], [proposals[0]], config)).toBeUndefined();
        expect(requests).toHaveLength(2);

        // Whitespace-normalized lookup keys cannot reintroduce a withheld
        // proposal through an unmasked existing spelling of that same key.
        await writeSourcePolicy(env.home, "dedup-source", ["^Use PRIVATE-alpha$"]);
        const twin = createTestBullet({ content: "Use  PRIVATE-alpha", workspace });
        const collision = await buildSemanticDedupIndex([twin],
          [privateRule.content, "Check independent public guidance"], config);
        expect(collision?.embeddings.has(hashContent(privateRule.content))).toBe(false);
        expect(collision?.embeddings.get(hashContent("Check independent public guidance"))).toEqual([1, 0]);
        expect(requests.slice(2).map(request => request.input)).toEqual([["Check independent public guidance"]]);
      });
    });
  });
});

describe("semantic: findSemanticDuplicates (deterministic)", () => {
  test("detects duplicates from precomputed embeddings", async () => {
    const bullets = [
      createTestBullet({ id: "b-1", content: "A", embedding: [1, 0] }),
      createTestBullet({ id: "b-2", content: "B", embedding: [1, 0] }),
      createTestBullet({ id: "b-3", content: "C", embedding: [0, 1] }),
    ];

    const dupes = await findSemanticDuplicates(bullets, 0.9, { ensureEmbeddings: false });
    expect(dupes).toHaveLength(1);
    expect(dupes[0].pair).toEqual(["b-1", "b-2"]);
    expect(dupes[0].similarity).toBeCloseTo(1);
  });
});

describe("semantic: progress callback types", () => {
  test("ModelLoadProgress has expected status values", () => {
    // Type test - verify the interface is correctly exported
    const initiateProgress: ModelLoadProgress = { status: "initiate" };
    const downloadProgress: ModelLoadProgress = { status: "download", name: "model.bin" };
    const progressProgress: ModelLoadProgress = { status: "progress", progress: 50 };
    const doneProgress: ModelLoadProgress = { status: "done" };
    const readyProgress: ModelLoadProgress = { status: "ready" };

    expect(initiateProgress.status).toBe("initiate");
    expect(downloadProgress.status).toBe("download");
    expect(progressProgress.progress).toBe(50);
    expect(doneProgress.status).toBe("done");
    expect(readyProgress.status).toBe("ready");
  });

  test("ProgressCallback type is correctly exported", () => {
    // Type test - verify callback signature
    const progressEvents: ModelLoadProgress[] = [];
    const callback: ProgressCallback = (progress) => {
      progressEvents.push(progress);
    };

    callback({ status: "initiate" });
    callback({ status: "progress", progress: 25 });
    callback({ status: "progress", progress: 50 });
    callback({ status: "progress", progress: 75 });
    callback({ status: "progress", progress: 100 });
    callback({ status: "ready" });

    expect(progressEvents).toHaveLength(6);
    expect(progressEvents[0].status).toBe("initiate");
    expect(progressEvents[progressEvents.length - 1].status).toBe("ready");
  });
});

describe("semantic: warmup types", () => {
  test("WarmupResult has expected shape", () => {
    // Type test - verify the interface is correctly exported
    const successResult: WarmupResult = { success: true, durationMs: 100 };
    const failureResult: WarmupResult = { success: false, durationMs: 50, error: "Network error" };

    expect(successResult.success).toBe(true);
    expect(successResult.durationMs).toBe(100);
    expect(successResult.error).toBeUndefined();

    expect(failureResult.success).toBe(false);
    expect(failureResult.durationMs).toBe(50);
    expect(failureResult.error).toBe("Network error");
  });

  test("warmupEmbeddings is exported as a function", () => {
    expect(typeof warmupEmbeddings).toBe("function");
  });

  test("isModelCached is exported as a function", () => {
    expect(typeof isModelCached).toBe("function");
  });
});

describe("semantic: getSemanticStatus", () => {
  test("returns disabled status when semanticSearchEnabled is false", () => {
    const status = getSemanticStatus({ semanticSearchEnabled: false });
    expect(status.enabled).toBe(false);
    expect(status.available).toBe(false);
    expect(status.reason).toContain("disabled");
    expect(status.enableHint).toBeDefined();
    expect(status.enableHint).toContain("semanticSearchEnabled");
  });

  test("enable hint names the file the global loader actually reads (#75)", () => {
    // The global loader reads ~/.cass-memory/config.json (YAML accepted too);
    // the old hint pointed only at config.yaml, which was ignored globally.
    const status = getSemanticStatus({ semanticSearchEnabled: false });
    expect(status.enableHint).toContain("~/.cass-memory/config.json");
    expect(status.enableHint).toContain("doctor --fix");
    expect(status.enableHint).not.toMatch(/in ~\/\.cass-memory\/config\.yaml\b/);
  });

  test("returns disabled status when embeddingModel is 'none'", () => {
    const status = getSemanticStatus({ semanticSearchEnabled: true, embeddingModel: "none" });
    expect(status.enabled).toBe(false);
    expect(status.available).toBe(false);
    expect(status.reason).toContain("none");
  });

  test("returns enabled status when semanticSearchEnabled is true", () => {
    const status = getSemanticStatus({ semanticSearchEnabled: true });
    expect(status.enabled).toBe(true);
    expect(status.available).toBe(true);
    expect(status.reason).toContain("enabled");
    expect(status.enableHint).toBeUndefined();
  });

  test("uses default model when embeddingModel not specified", () => {
    const status = getSemanticStatus({ semanticSearchEnabled: true });
    expect(status.model).toBe("Xenova/all-MiniLM-L6-v2");
  });

  test("uses custom model when specified", () => {
    const status = getSemanticStatus({
      semanticSearchEnabled: true,
      embeddingModel: "custom-model",
    });
    expect(status.model).toBe("custom-model");
  });
});

describe("semantic: formatSemanticModeMessage", () => {
  test("formats semantic mode message", () => {
    const status: SemanticStatus = {
      enabled: true,
      available: true,
      reason: "Semantic search enabled",
      model: "Xenova/all-MiniLM-L6-v2",
      posture: "explicit-on",
    };
    const message = formatSemanticModeMessage("semantic", status);
    expect(message).toContain("semantic search");
    expect(message).toContain("Xenova/all-MiniLM-L6-v2");
  });

  test("formats keyword mode with enable hint", () => {
    const status: SemanticStatus = {
      enabled: false,
      available: false,
      reason: "Semantic search is disabled in config",
      enableHint: "Set semanticSearchEnabled: true in ~/.cass-memory/config.json (or config.yaml)",
      model: "Xenova/all-MiniLM-L6-v2",
      posture: "explicit-off",
    };
    const message = formatSemanticModeMessage("keyword", status);
    expect(message).toContain("keyword search");
    expect(message).toContain("semanticSearchEnabled");
  });

  test("formats keyword mode for offline fallback", () => {
    const status: SemanticStatus = {
      enabled: true,
      available: false,
      reason: "Model not available",
      model: "Xenova/all-MiniLM-L6-v2",
      posture: "explicit-on",
    };
    const message = formatSemanticModeMessage("keyword", status);
    expect(message).toContain("keyword search");
    expect(message).toContain("offline");
  });
});
