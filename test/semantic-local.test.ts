import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { batchEmbed, embedText, isModelCached, resetSemanticResolutionCache } from "../src/semantic.js";
import { localEmbeddingTransport, type LocalEmbeddingChild } from "../src/semantic-local.js";
import { getActiveLocks, withLock } from "../src/lock.js";
import { scoreBulletsEnhanced, type ScoreBulletsMeta } from "../src/commands/context.js";
import { createTestBullet, createTestConfig } from "./helpers/factories.js";
import { withTempCassHome } from "./helpers/temp.js";

const originalSpawn = localEmbeddingTransport.spawn;
const children: LocalEmbeddingChild[] = [];

function fixtureWorker(body: string, receive: (message: any) => void,
  onMessage?: (message: any, child: LocalEmbeddingChild) => void): LocalEmbeddingChild {
  const source = `
    import { spyOn } from "bun:test";
    import * as transformers from "@huggingface/transformers";
    import { runLocalEmbeddingWorker } from "./src/semantic-local.ts";
    ${body}
    await runLocalEmbeddingWorker();
  `;
  const child = Bun.spawn([process.execPath, "--eval", source], {
    cwd: path.join(import.meta.dir, ".."),
    env: process.env,
    stdin: "ignore", stdout: "ignore", stderr: "ignore", serialization: "advanced",
    ipc(message, child) { receive(message); onMessage?.(message, child); },
  });
  children.push(child);
  return child;
}

const healthyPipeline = `
  spyOn(transformers, "pipeline").mockImplementation(async (_task, model, options) => {
    process.send({ fixture: "load", model, localOnly: options.local_files_only === true,
      device: options.device, dtype: options.dtype });
    const pipeline = async texts => {
      const count = Array.isArray(texts) ? texts.length : 1;
      return { data: Array.from({ length: count }, () => [1, 0]).flat(), dims: [count, 2] };
    };
    pipeline.dispose = async () => process.send({ fixture: "disposed", model });
    return pipeline;
  });
`;

afterEach(async () => {
  await localEmbeddingTransport.close();
  localEmbeddingTransport.spawn = originalSpawn;
  resetSemanticResolutionCache();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
});

describe("isolated local embeddings", () => {
  test("a completed one-shot caller exits with an idle model child and clean JSON stdout", async () => {
    await withTempCassHome(async () => {
      const worker = `
        import { spyOn } from "bun:test";
        import * as transformers from "@huggingface/transformers";
        import { runLocalEmbeddingWorker } from "./src/semantic-local.ts";
        ${healthyPipeline}
        await runLocalEmbeddingWorker();
      `;
      const parent = Bun.spawnSync([process.execPath, "--eval", `
        import { localEmbeddingTransport } from "./src/semantic-local.ts";
        import { embedText } from "./src/semantic.ts";
        localEmbeddingTransport.spawn = (_exe, _args, receive) => Bun.spawn([process.execPath, "--eval", ${JSON.stringify(worker)}], {
          stdin: "ignore", stdout: "ignore", stderr: "ignore", ipc: receive, env: process.env,
        });
        const vector = await embedText("authentication query", { config: { semanticSearchEnabled: true, embeddingModel: "exit-fixture" } });
        console.log(JSON.stringify({ vector }));
      `], { cwd: path.join(import.meta.dir, ".."), env: process.env,
        stdout: "pipe", stderr: "pipe", timeout: 3_000 });
      expect(parent.exitCode, parent.stderr.toString()).toBe(0);
      expect(JSON.parse(parent.stdout.toString())).toEqual({ vector: [1, 0] });
    });
  });

  test("already cancelled input never starts a model or acquires its lock", async () => {
    await withTempCassHome(async () => {
      let spawns = 0;
      localEmbeddingTransport.spawn = () => { spawns++; throw new Error("must not spawn"); };
      const controller = new AbortController();
      controller.abort(new Error("caller cancelled"));
      const options = { config: createTestConfig({ semanticSearchEnabled: true }), signal: controller.signal };
      await expect(embedText("authentication token refresh", options)).rejects.toThrow("caller cancelled");
      await expect(batchEmbed(["authentication token refresh"], 32, options)).rejects.toThrow("caller cancelled");
      expect(spawns).toBe(0);
      expect(getActiveLocks()).toHaveLength(0);
    });
  });

  test("shutdown cancels an active lock waiter before it can start a child", async () => {
    await withTempCassHome(async env => {
      const lock = path.join(env.cassMemoryDir, "embeddings", "model_loading");
      let release!: () => void;
      let acquired!: () => void;
      const held = new Promise<void>(resolve => { acquired = resolve; });
      const owner = withLock(lock, async () => {
        acquired();
        await new Promise<void>(resolve => { release = resolve; });
      });
      await held;
      let spawns = 0;
      localEmbeddingTransport.spawn = () => { spawns++; throw new Error("shutdown must prevent spawning"); };
      const waiting = localEmbeddingTransport.request({ operation: "load", model: "waiting-model" },
        { signal: AbortSignal.timeout(3_000) }).then(() => "loaded", error => error.message);
      try {
        await new Promise(resolve => setTimeout(resolve, 20));
        await localEmbeddingTransport.close();
        expect(await waiting).toContain("shutting down");
        expect(spawns).toBe(0);
        expect(getActiveLocks()).toEqual([`${lock}.lock.d`]);
      } finally { release(); await owner; }
      expect(getActiveLocks()).toHaveLength(0);
    });
  });

  test("kills and reaps synchronous model loading before releasing its lock, then retries successfully", async () => {
    await withTempCassHome(async env => {
      const controller = new AbortController();
      let spawns = 0;
      let responsive = false;
      let lockObserved = false;
      const modelLock = path.join(env.home, ".cass-memory", "embeddings", "model_loading.lock.d");
      localEmbeddingTransport.spawn = (_exe, _args, receive) => ++spawns === 1 ? fixtureWorker(`
        spyOn(transformers, "pipeline").mockImplementation(async () => {
          process.send({ fixture: "blocked" });
          while (true) {}
        });
      `, receive, message => {
        if (message.fixture !== "blocked") return;
        lockObserved = existsSync(modelLock);
        setTimeout(() => { responsive = true; controller.abort(new Error("stop loading")); }, 10);
      }) : fixtureWorker(healthyPipeline, receive);
      const config = createTestConfig({ embeddingModel: "fixture-model", semanticSearchEnabled: true });
      await expect(embedText("authentication timeout", { config, signal: controller.signal })).rejects.toThrow("stop loading");
      expect(responsive).toBe(true);
      expect(lockObserved).toBe(true);
      expect(children[0].signalCode).toBe("SIGKILL");
      expect(existsSync(modelLock)).toBe(false);
      expect(getActiveLocks()).toHaveLength(0);
      expect(await embedText("authentication timeout", { config })).toEqual([1, 0]);
      expect(spawns).toBe(2);
      expect(localEmbeddingTransport.isReady("fixture-model")).toBe(true);
    });
  });

  test("a synchronous inference stall returns useful keyword rules after cancellation", async () => {
    await withTempCassHome(async () => {
      const controller = new AbortController();
      localEmbeddingTransport.spawn = (_exe, _args, receive) => fixtureWorker(`
        spyOn(transformers, "pipeline").mockImplementation(async () => async () => {
          process.send({ fixture: "inference" });
          while (true) {}
        });
      `, receive, message => {
        if (message.fixture === "inference") setTimeout(() => controller.abort(new Error("inference deadline")), 10);
      });
      const bullets = [
        createTestBullet({ id: "auth-rule", content: "Check authentication token expiry before retrying login", tags: ["authentication"] }),
        createTestBullet({ id: "css-rule", content: "Use a grid layout for dashboard cards", tags: ["css"] }),
      ];
      const meta: ScoreBulletsMeta = { semanticMode: "keyword" };
      const ranked = await scoreBulletsEnhanced(bullets, "authentication token expiry", ["authentication", "token", "expiry"],
        createTestConfig({ embeddingModel: "fixture-inference", semanticSearchEnabled: true }), { signal: controller.signal, meta });
      expect(meta.semanticMode).toBe("keyword");
      expect(meta.semanticError).toContain("inference deadline");
      expect(ranked[0].id).toBe("auth-rule");
      expect(ranked[0].relevanceScore).toBeGreaterThan(ranked[1].relevanceScore);
      expect(children[0].signalCode).toBe("SIGKILL");
      expect(bullets.every(bullet => bullet.embedding === undefined)).toBe(true);
    });
  });

  test("cancelling a queued request leaves the active client running and never sends its text", async () => {
    await withTempCassHome(async () => {
      const observed: string[] = [];
      let release: (() => void) | undefined;
      let started!: () => void;
      const loading = new Promise<void>(resolve => { started = resolve; });
      localEmbeddingTransport.spawn = (_exe, _args, receive) => fixtureWorker(`
        let resume;
        process.on("message", message => { if (message.release) resume?.(); });
        spyOn(transformers, "pipeline").mockImplementation(async (_task, model) => {
          process.send({ fixture: "load", model });
          if (model === "active-model") await new Promise(resolve => { resume = resolve; });
          return async texts => ({ data: [1, 0], dims: [1, 2] });
        });
      `, receive, (message, child) => {
        if (message.fixture !== "load") return;
        observed.push(message.model);
        if (message.model === "active-model") { release = () => child.send({ release: true }); started(); }
      });
      const active = embedText("active text", { config: createTestConfig({ embeddingModel: "active-model", semanticSearchEnabled: true }) });
      await loading;
      const cancel = new AbortController();
      const queued = localEmbeddingTransport.request({ operation: "embed", model: "cancelled-model",
        texts: "must never reach inference" }, { signal: cancel.signal });
      cancel.abort(new Error("cancel queued"));
      await expect(queued).rejects.toThrow("cancel queued");
      expect(children[0].killed).toBe(false);
      release!();
      expect(await active).toEqual([1, 0]);
      expect(observed).toEqual(["active-model"]);
    });
  });

  test("local readiness has a short deadline and a failed worker can be probed again", async () => {
    await withTempCassHome(async () => {
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
      let probes = 0;
      const timeout = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
        originalTimeout(ms === 3_000 && ++probes === 1 ? 400 : ms));
      let spawns = 0;
      localEmbeddingTransport.spawn = (_exe, _args, receive) => ++spawns === 1 ? fixtureWorker(`
        spyOn(transformers, "pipeline").mockImplementation(async () => { while (true) {} });
      `, receive) : fixtureWorker(healthyPipeline, receive);
      try {
        expect(await isModelCached("probe-fixture")).toBe(false);
        expect(timeout.mock.calls.some(([ms]) => ms === 3_000)).toBe(true);
        expect(children[0].signalCode).toBe("SIGKILL");
        expect(await isModelCached("probe-fixture")).toBe(true);
        expect(spawns).toBe(2);
      } finally { timeout.mockRestore(); }
    });
  });

  test("bounds queued clients and cancelling them does not terminate the admitted operation", async () => {
    await withTempCassHome(async () => {
      let started!: () => void;
      const loading = new Promise<void>(resolve => { started = resolve; });
      let release!: () => void;
      localEmbeddingTransport.spawn = (_exe, _args, receive) => fixtureWorker(`
        let resume;
        process.on("message", message => { if (message.release) resume?.(); });
        spyOn(transformers, "pipeline").mockImplementation(async () => {
          process.send({ fixture: "started" });
          await new Promise(resolve => { resume = resolve; });
          return { dispose: async () => {} };
        });
      `, receive, (message, child) => {
        if (message.fixture === "started") { release = () => child.send({ release: true }); started(); }
      });
      const admitted = localEmbeddingTransport.request({ operation: "load", model: "queue-model" },
        { signal: AbortSignal.timeout(3_000) });
      await loading;
      const controller = new AbortController();
      const queued = Array.from({ length: 31 }, (_, index) => localEmbeddingTransport.request({
        operation: "probe", model: `queued-${index}`,
      }, { signal: controller.signal }).then(() => "ran", error => error.message));
      await expect(localEmbeddingTransport.request({ operation: "probe", model: "overflow" },
        { signal: controller.signal })).rejects.toThrow("busy");
      controller.abort(new Error("queue withdrawn"));
      expect(await Promise.all(queued)).toEqual(Array(31).fill("queue withdrawn"));
      expect(children[0].killed).toBe(false);
      release();
      expect(await admitted).toBe(true);
    });
  });

  test("automatic local requests use offline-only loading and reuse a live model", async () => {
    await withTempCassHome(async () => {
      const loads: Array<{ localOnly: boolean; device: string; dtype: string }> = [];
      let disposed = 0;
      let spawns = 0;
      localEmbeddingTransport.spawn = (_exe, _args, receive) => {
        spawns++;
        return fixtureWorker(healthyPipeline, receive, message => {
          if (message.fixture === "load") loads.push(message);
          if (message.fixture === "disposed") disposed++;
        });
      };
      const config = createTestConfig({ embeddingModel: "offline-fixture", semanticSearchEnabled: undefined });
      expect(await isModelCached("offline-fixture")).toBe(true);
      expect(await embedText("first query", { config })).toEqual([1, 0]);
      expect(await embedText("second query", { config })).toEqual([1, 0]);
      expect(await isModelCached("offline-fixture")).toBe(true);
      expect(loads).toHaveLength(2);
      expect(loads.every(load => load.localOnly && load.device === "wasm" && load.dtype === "q8")).toBe(true);
      expect(disposed).toBe(1);
      expect(spawns).toBe(1);
    });
  });
});
