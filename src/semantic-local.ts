import path from "node:path";
import { fileURLToPath } from "node:url";
import { withLock } from "./lock.js";
import { resolveGlobalDir } from "./utils.js";
import { ensureOnnxWasmRuntime, getTransformersCacheDir, isColdTransformersStoreEmpty } from "./wasm-runtime.js";
import type { ModelLoadProgress, ProgressCallback } from "./semantic.js";

const MAX_QUEUED_OPERATIONS = 32;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_TENSOR_VALUES = 2 * 1024 * 1024;
export const LOCAL_EMBEDDING_WORKER_FLAG = "--internal-local-embeddings";
export type LocalEmbeddingChild = Bun.Subprocess<"ignore", "ignore", "ignore">;

export type LocalEmbeddingRequest = {
  operation: "load" | "probe" | "embed";
  model: string;
  localOnly?: boolean;
  texts?: string | string[];
};

interface LocalRequestOptions {
  signal: AbortSignal;
  progress?: ProgressCallback;
}

interface PendingRequest {
  request: LocalEmbeddingRequest;
  options: LocalRequestOptions;
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
  queuedAbort: () => void;
}

/**
 * A child process is an interruption boundary for synchronous ONNX/WASM.
 * The parent owns all file locks and reaps a cancelled child before letting
 * the operation return. Successful requests reuse its loaded model; idle
 * children do not keep a one-shot command alive.
 */
class LocalEmbeddingProcess {
  private child: LocalEmbeddingChild | undefined;
  private response: { child: LocalEmbeddingChild; message: (value: any) => void; exit: () => void } | undefined;
  private environment = "";
  private loadedModel: string | undefined;
  private sequence = 0;
  private active = false;
  private activeDone: Promise<void> = Promise.resolve();
  private shutdown = new AbortController();
  private readonly queue: PendingRequest[] = [];

  constructor() {
    process.once("exit", () => this.child?.kill("SIGKILL"));
  }

  private identity(): string {
    return JSON.stringify([process.cwd(), process.env.HOME, process.env.USERPROFILE,
      process.env.CASS_MEMORY_HOME, getTransformersCacheDir()]);
  }

  isReady(model: string): boolean {
    return this.loadedModel === model && this.environment === this.identity()
      && !!this.child && this.child.exitCode === null && !this.child.killed;
  }

  request(request: LocalEmbeddingRequest, options: LocalRequestOptions): Promise<any> {
    options = { ...options, signal: AbortSignal.any([options.signal, this.shutdown.signal]) };
    options.signal.throwIfAborted();
    if (Buffer.byteLength(JSON.stringify(request), "utf8") > MAX_MESSAGE_BYTES) {
      return Promise.reject(new Error("Local embedding input exceeds the bounded worker message size"));
    }
    if (this.queue.length + Number(this.active) >= MAX_QUEUED_OPERATIONS) {
      return Promise.reject(new Error("Local embedding worker is busy; using keyword retrieval"));
    }
    return new Promise((resolve, reject) => {
      const job: PendingRequest = { request, options, resolve, reject, queuedAbort: () => {} };
      job.queuedAbort = () => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        options.signal.removeEventListener("abort", job.queuedAbort);
        reject(options.signal.reason);
      };
      options.signal.addEventListener("abort", job.queuedAbort, { once: true });
      this.queue.push(job);
      this.advance();
    });
  }

  private advance(): void {
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) return;
    this.active = true;
    job.options.signal.removeEventListener("abort", job.queuedAbort);
    this.activeDone = this.perform(job).then(job.resolve, job.reject).then(() => {
      this.active = false;
      this.advance();
    });
  }

  async stopChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.loadedModel = undefined;
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await child.exited;
  }

  async close(): Promise<void> {
    const pending = this.activeDone;
    this.shutdown.abort(new Error("Local embedding worker is shutting down"));
    for (const job of this.queue.splice(0)) {
      job.options.signal.removeEventListener("abort", job.queuedAbort);
      job.reject(new Error("Local embedding worker is shutting down"));
    }
    await this.stopChild();
    await pending;
    this.shutdown = new AbortController();
  }

  private async perform(job: PendingRequest): Promise<any> {
    const { request, options } = job;
    options.signal.throwIfAborted();
    const identity = this.identity();
    if (this.environment !== identity) await this.stopChild();
    options.signal.throwIfAborted();
    const run = async () => {
      options.signal.throwIfAborted();
      if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null || this.child.killed) {
        // Source execution uses the small worker entrypoint. The compiled
        // executable dispatches the same bundled module without disk code.
        const compiled = import.meta.path.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/i.test(import.meta.path);
        const args = compiled ? [LOCAL_EMBEDDING_WORKER_FLAG]
          : [fileURLToPath(new URL("./semantic-local.ts", import.meta.url))];
        const spawned = localEmbeddingTransport.spawn(process.execPath, args, message => {
          if (this.response?.child === spawned) this.response.message(message);
        });
        this.child = spawned;
        void spawned.exited.then(() => {
          if (this.child === spawned) {
            this.child = undefined;
            this.loadedModel = undefined;
          }
          if (this.response?.child === spawned) this.response.exit();
        });
        this.environment = identity;
        this.loadedModel = undefined;
      }
      const child = this.child;
      if (request.operation !== "probe" && this.loadedModel !== request.model) this.loadedModel = undefined;
      child.ref();
      const id = ++this.sequence;
      try {
        const result = await new Promise<any>((resolve, reject) => {
          let failure: unknown;
          let settled = false;
          const finish = (error?: unknown, value?: unknown) => {
            if (settled) return;
            settled = true;
            if (this.response?.child === child) this.response = undefined;
            options.signal.removeEventListener("abort", onAbort);
            if (error !== undefined) reject(error);
            else resolve(value);
          };
          const onAbort = () => {
            failure = options.signal.reason ?? new Error("Local embedding request aborted");
            this.loadedModel = undefined;
            // Wait for exit: releasing a download lock before the child has
            // actually stopped could let another process race its writes.
            child.kill("SIGKILL");
          };
          const onError = (error: unknown) => { failure = error; child.kill("SIGKILL"); };
          const onClose = () => {
            if (this.child === child) {
              this.child = undefined;
              this.loadedModel = undefined;
            }
            finish(failure ?? new Error("Local embedding worker exited before completing the request"));
          };
          const onMessage = (message: any) => {
            if (!message || message.id !== id || failure !== undefined) return;
            if (message.progress) {
              try { options.progress?.(message.progress as ModelLoadProgress); } catch { /* display only */ }
              return;
            }
            if (message.error !== undefined) {
              if (request.operation !== "probe") this.loadedModel = undefined;
              finish(new Error(typeof message.error === "string" ? message.error.slice(0, 8192) : "Local embedding worker failed"));
            } else if (message.done === true) finish(undefined, message.value);
          };
          this.response = { child, message: onMessage, exit: onClose };
          options.signal.addEventListener("abort", onAbort, { once: true });
          if (options.signal.aborted) onAbort();
          else {
            try { child.send({ id, ...request }); } catch (error) { onError(error); }
          }
        });
        options.signal.throwIfAborted();
        if (request.operation !== "probe") this.loadedModel = request.model;
        return result;
      } finally {
        child.unref();
      }
    };
    if (request.operation === "probe" || this.isReady(request.model)) return run();
    // The worker does not hold locks. Killing it therefore cannot strand a
    // live-parent PID lock, and the lock is released only after IPC closes.
    return withLock(path.join(resolveGlobalDir(), "embeddings", "model_loading"), run, {
      staleLockThresholdMs: 600_000, signal: options.signal,
    });
  }
}

const localProcess = new LocalEmbeddingProcess();

/** Transport seam for deterministic provider/termination tests; production never reassigns it. */
export const localEmbeddingTransport = {
  spawn: (executable: string, args: string[], receive: (message: any) => void): LocalEmbeddingChild => Bun.spawn([executable, ...args], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", serialization: "advanced", env: process.env,
    ipc: message => receive(message),
  }),
  request: (request: LocalEmbeddingRequest, options: LocalRequestOptions): Promise<any> => localProcess.request(request, options),
  isReady: (model: string): boolean => localProcess.isReady(model),
  close: (): Promise<void> => localProcess.close(),
};

let localModel: { model: string; promise: Promise<any>; ready: boolean } | undefined;

/** Provider lifecycle, executed only inside the isolated process. */
export async function getLocalEmbedder(model: string, options: {
  localOnly?: boolean; progressCallback?: ProgressCallback;
} = {}): Promise<any> {
  if (localModel?.model === model) return localModel.promise;
  const load = async () => {
    const { pipeline } = await import("@huggingface/transformers");
    await ensureOnnxWasmRuntime();
    const settings = { device: "wasm" as const, dtype: "q8" as const,
      progress_callback: options.progressCallback };
    try {
      return await pipeline("feature-extraction", model, { ...settings,
        ...(options.localOnly ? { local_files_only: true } : {}) });
    } catch (error: any) {
      const message = error?.message ?? "";
      if (!options.localOnly && /fetch|network|ENOTFOUND|ECONNREFUSED/.test(message)) {
        return pipeline("feature-extraction", model, { ...settings, local_files_only: true });
      }
      throw error;
    }
  };
  const previous = localModel;
  const entry = { model, promise: load(), ready: false };
  localModel = entry;
  entry.promise.then(async () => {
    entry.ready = true;
    if (previous?.ready) {
      try { await (await previous.promise).dispose?.(); } catch { /* replaced session */ }
    }
  }, () => { if (localModel === entry) localModel = undefined; });
  return entry.promise;
}

export async function isLocalModelCached(model: string, defaultModel: string): Promise<boolean> {
  if (localModel?.model === model && localModel.ready) return true;
  try {
    if (model === defaultModel && await isColdTransformersStoreEmpty()) return false;
    const { pipeline } = await import("@huggingface/transformers");
    await ensureOnnxWasmRuntime();
    const candidate = await pipeline("feature-extraction", model, {
      device: "wasm", dtype: "q8", local_files_only: true,
    });
    await candidate.dispose();
    return true;
  } catch { return false; }
}

/** Internal IPC protocol: no task text, diagnostics or vectors go to stdout. */
export async function runLocalEmbeddingWorker(): Promise<void> {
  if (typeof process.send !== "function") throw new Error("Local embedding worker requires a parent IPC channel");
  const send = (message: unknown) => { if (process.connected) process.send!(message); };
  process.on("disconnect", () => process.exit(0));
  let busy = false;
  process.on("message", async (message: any) => {
    if (!message || !Number.isSafeInteger(message.id) || typeof message.model !== "string") return;
    const { id } = message;
    if (busy) { send({ id, error: "Local embedding worker already has an active operation" }); return; }
    busy = true;
    try {
      if (Buffer.byteLength(JSON.stringify(message), "utf8") > MAX_MESSAGE_BYTES) throw new Error("Local embedding worker input is too large");
      if (message.operation === "probe") {
        send({ id, done: true, value: await isLocalModelCached(message.model, "Xenova/all-MiniLM-L6-v2") });
      } else if (message.operation === "load" || message.operation === "embed") {
        const embedder = await getLocalEmbedder(message.model, {
          localOnly: message.localOnly === true,
          progressCallback: progress => send({ id, progress: {
            status: progress.status, progress: progress.progress,
          } }),
        });
        if (message.operation === "load") send({ id, done: true, value: true });
        else {
          const texts = message.texts;
          if (typeof texts !== "string" && (!Array.isArray(texts) || texts.some(text => typeof text !== "string"))) {
            throw new Error("Local embedding worker expected text inputs");
          }
          const tensor = await embedder(texts, { pooling: "mean", normalize: true });
          if (!tensor?.data || !Array.isArray(tensor.dims) || tensor.data.length > MAX_TENSOR_VALUES) {
            throw new Error("Local embedding worker received an invalid or oversized tensor");
          }
          send({ id, done: true, value: { data: Array.from(tensor.data), dims: tensor.dims } });
        }
      } else throw new Error("Unknown local embedding operation");
    } catch (error) {
      send({ id, error: (error instanceof Error ? error.message : "Local embedding operation failed").slice(0, 8192) });
    } finally { busy = false; }
  });
}

if (import.meta.main) await runLocalEmbeddingWorker();
