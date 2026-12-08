import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkBudget, getUsageStats, recordCost, recoverUsage, withBudgetAdmission } from "../src/cost.js";
import { withLock } from "../src/lock.js";
import { now } from "../src/utils.js";
import { createTestConfig } from "./helpers/index.js";

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cass-cost-"));
  const originalHome = process.env.HOME;
  const originalMemoryHome = process.env.CASS_MEMORY_HOME;
  try {
    // Mock homedir for the test process
    process.env.HOME = dir;
    process.env.CASS_MEMORY_HOME = path.join(dir, ".cass-memory");
    await run(dir);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalMemoryHome === undefined) delete process.env.CASS_MEMORY_HOME;
    else process.env.CASS_MEMORY_HOME = originalMemoryHome;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("Cost Tracking & Optimization", () => {
  it("updates total.json correctly with daily/monthly/allTime stats", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig();

      await recordCost(config, {
        provider: "openai",
        model: "gpt-4o",
        tokensIn: 1000,
        tokensOut: 100,
        context: "test",
      });

      const costDir = path.join(dir, ".cass-memory", "cost");
      const totalPath = path.join(costDir, "total.json");

      const total = JSON.parse(await fs.readFile(totalPath, "utf-8"));

      expect(total.allTime).toBeGreaterThan(0);
      expect(total.currentDay).toBeDefined();
      expect(total.currentDay.cost).toBe(total.allTime);
      expect(total.currentMonth).toBeDefined();
      expect(total.currentMonth.cost).toBe(total.allTime);

      const today = new Date().toLocaleDateString("en-CA");
      expect(total.currentDay.day).toBe(today);
    });
  });

  it("accumulates costs across multiple calls", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig();

      // First call
      await recordCost(config, {
        provider: "openai",
        model: "gpt-4o",
        tokensIn: 1000,
        tokensOut: 100, // Cost X
        context: "test 1",
      });

      // Second call
      await recordCost(config, {
        provider: "openai",
        model: "gpt-4o",
        tokensIn: 1000,
        tokensOut: 100, // Cost X
        context: "test 2",
      });

      const costDir = path.join(dir, ".cass-memory", "cost");
      const totalPath = path.join(costDir, "total.json");
      const total = JSON.parse(await fs.readFile(totalPath, "utf-8"));

      // Should be roughly double the single cost
      // 1000 in, 100 out on gpt-4o (2.5/1M input, 10/1M output)
      // 1 call = (1000/1e6 * 2.5) + (100/1e6 * 10) = 0.0025 + 0.001 = 0.0035
      // 2 calls = 0.0070
      expect(total.allTime).toBeCloseTo(0.007, 5);
      expect(total.currentDay.cost).toBeCloseTo(0.007, 5);
    });
  });

  it("resets daily stats when day changes", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig();
      const costDir = path.join(dir, ".cass-memory", "cost");
      await fs.mkdir(costDir, { recursive: true });

      // Simulate yesterday's usage in total.json
      const yesterday = "2020-01-01";
      await fs.writeFile(
        path.join(costDir, "total.json"),
        JSON.stringify({
          allTime: 10.0,
          lastUpdated: "2020-01-01T12:00:00Z",
          currentDay: { day: yesterday, cost: 5.0 },
          currentMonth: { month: "2020-01", cost: 10.0 },
        }),
      );

      // Record cost today
      await recordCost(config, {
        provider: "openai",
        model: "gpt-4o",
        tokensIn: 1000,
        tokensOut: 100,
        context: "test",
      });

      const total = JSON.parse(await fs.readFile(path.join(costDir, "total.json"), "utf-8"));
      const today = new Date().toLocaleDateString("en-CA");

      expect(total.currentDay.day).toBe(today);
      expect(total.currentDay.cost).toBeLessThan(5.0); // Should be reset to just this op (~0.0035)
      expect(total.allTime).toBeGreaterThan(10.0); // Accumulates
    });
  });

  it("checkBudget reads from total.json without scanning logs", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig({
        budget: { dailyLimit: 1.0, monthlyLimit: 100.0, warningThreshold: 80, currency: "USD" },
      });

      const costDir = path.join(dir, ".cass-memory", "cost");
      await fs.mkdir(costDir, { recursive: true });

      // Create total.json indicating budget exceeded
      const today = new Date().toLocaleDateString("en-CA");
      await fs.writeFile(
        path.join(costDir, "total.json"),
        JSON.stringify({
          allTime: 50.0,
          lastUpdated: now(),
          currentDay: { day: today, cost: 2.0 }, // Exceeds 1.0 limit
          currentMonth: { month: today.slice(0, 7), cost: 5.0 },
        }),
      );

      const result = await checkBudget(config);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain("Daily budget exceeded");
    });
  });

  it("checkBudget allows operation if total.json is missing", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig({
        budget: { dailyLimit: 1.0, monthlyLimit: 100.0, warningThreshold: 80, currency: "USD" },
      });

      const result = await checkBudget(config);
      expect(result.allowed).toBe(true);
    });
  });

  it("checkBudget treats 0 limits as unlimited", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig({
        budget: { dailyLimit: 0, monthlyLimit: 0, warningThreshold: 80, currency: "USD" },
      });

      const costDir = path.join(dir, ".cass-memory", "cost");
      await fs.mkdir(costDir, { recursive: true });

      const today = new Date().toLocaleDateString("en-CA");
      await fs.writeFile(
        path.join(costDir, "total.json"),
        JSON.stringify({
          allTime: 999.0,
          lastUpdated: now(),
          currentDay: { day: today, cost: 999.0 },
          currentMonth: { month: today.slice(0, 7), cost: 999.0 },
        }),
      );

      const result = await checkBudget(config);
      expect(result.allowed).toBe(true);
    });
  });

  for (const contents of ["{broken", "null", "{}", '{"allTime":-1,"lastUpdated":"2026-01-01"}',
    '{"allTime":5,"lastUpdated":"yesterday"}',
    '{"allTime":0,"lastUpdated":"2026-01-01","currentDay":{"day":"2026-01-01","cost":"0"}}']) {
    it(`refuses spending and preserves malformed totals: ${contents}`, async () => {
      await withTempDir(async (dir) => {
        const config = createTestConfig();
        const costDir = path.join(dir, ".cass-memory", "cost");
        await fs.mkdir(costDir, { recursive: true });
        const totalPath = path.join(costDir, "total.json");
        await fs.writeFile(totalPath, contents);
        const budget = await checkBudget(config);
        expect(budget.allowed).toBe(false);
        expect(budget.reason).toContain("Budget accounting unavailable");
        await expect(recordCost(config, { provider: "openai", model: "gpt-4o", tokensIn: 1000,
          tokensOut: 0, context: "test" })).rejects.toThrow();
        expect(await fs.readFile(totalPath, "utf8")).toBe(contents);
      });
    });
  }

  it("does not treat an unreadable totals path or missing totals with logs as zero usage", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig();
      const costDir = path.join(dir, ".cass-memory", "cost");
      const totalPath = path.join(costDir, "total.json");
      await fs.mkdir(totalPath, { recursive: true });
      expect((await checkBudget(config)).allowed).toBe(false);
      await fs.rename(totalPath, path.join(costDir, "saved-unreadable-totals"));
      await fs.writeFile(path.join(costDir, "monthly-2026-01.jsonl"), '{"cost":10}\n');
      const budget = await checkBudget(config);
      expect(budget.allowed).toBe(false);
      expect(budget.reason).toContain("totals are missing but usage logs exist");
    });
  });

  it("serializes direct accounting writers without losing charges or leaving another writer's marker", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig();
      await Promise.all(Array.from({ length: 8 }, () => recordCost(config, {
        provider: "openai", model: "gpt-4o", tokensIn: 1000, tokensOut: 0, context: "concurrent accounting",
      })));
      const stats = await getUsageStats(config);
      expect(stats.today).toBeCloseTo(0.02);
      expect(stats.month).toBeCloseTo(0.02);
      expect(stats.total).toBeCloseTo(0.02);
      const costDir = path.join(dir, ".cass-memory", "cost");
      const rows = (await fs.readFile(path.join(costDir, `monthly-${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8")).trim().split("\n");
      expect(rows).toHaveLength(8);
      expect((await fs.readdir(costDir)).some(name => name.includes("pending"))).toBe(false);
    });
  });

  it("keeps a failed ledger transaction closed after the original write obstacle is repaired", async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig();
      const costDir = path.join(dir, ".cass-memory", "cost");
      const logPath = path.join(costDir, `monthly-${new Date().toISOString().slice(0, 7)}.jsonl`);
      // Seed valid totals before blocking the append itself.
      await recordCost(config, { provider: "openai", model: "gpt-4o", tokensIn: 0, tokensOut: 0, context: "seed" });
      await fs.rename(logPath, `${logPath}.saved`);
      await fs.mkdir(logPath);
      await expect(recordCost(config, { provider: "openai", model: "gpt-4o", tokensIn: 1000,
        tokensOut: 0, context: "charged request" })).rejects.toThrow();
      await fs.rename(logPath, `${logPath}.repaired`);
      const budget = await checkBudget(config);
      expect(budget.allowed).toBe(false);
      expect(budget.reason).toContain("accounting-pending.json");
      expect(await fs.readFile(path.join(costDir, "accounting-pending.json"), "utf8")).toContain("startedAt");
      expect((await getUsageStats(config)).accounting.status).toBe("recovery-required");
      expect(await recoverUsage(config)).toEqual({ chargesRecovered: 1, admissionsRecovered: 0 });
      expect((await getUsageStats(config)).total).toBeCloseTo(0.0025);
      expect((await checkBudget(config)).allowed).toBe(true);
      expect(await recoverUsage(config)).toEqual({ chargesRecovered: 0, admissionsRecovered: 0 });
    });
  });

  for (const heldLock of ["admission", "total.json"]) {
  it(`expires admission waiting on ${heldLock} without starting a late callback`, async () => {
    await withTempDir(async (dir) => {
      const config = createTestConfig();
      let entered!: () => void;
      let release!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const hold = new Promise<void>(resolve => { release = resolve; });
      const holder = withLock(path.join(dir, ".cass-memory", "cost", heldLock), async () => {
        entered();
        await hold;
      });
      await ready;
      let calls = 0;
      try {
        await expect(withBudgetAdmission(config, async () => { calls++; }, { timeoutMs: 20 }))
          .rejects.toThrow("admission timed out");
      } finally {
        release();
        await holder;
      }
      await withBudgetAdmission(config, async () => undefined);
      expect(calls).toBe(0);
    });
  });
  }
});

describe("interrupted usage recovery", () => {
  const charge = { provider: "openai", model: "gpt-4o", tokensIn: 1000, tokensOut: 0, context: "never persist this prompt" };
  const paths = (dir: string) => {
    const costDir = path.join(dir, ".cass-memory", "cost");
    return { costDir, total: path.join(costDir, "total.json"),
      accounting: path.join(costDir, "accounting-pending.json"),
      admission: path.join(costDir, "admission-pending.json"),
      log: path.join(costDir, `monthly-${new Date().toISOString().slice(0, 7)}.jsonl`) };
  };

  async function seed(dir: string) {
    const config = createTestConfig();
    await recordCost(config, { ...charge, tokensIn: 0 });
    return { config, ...paths(dir) };
  }

  async function leaveAppliedCharge(dir: string) {
    const fixture = await seed(dir);
    const unlink = fs.unlink.bind(fs);
    const interrupted = spyOn(fs, "unlink").mockImplementation(async file => {
      if (String(file) === fixture.accounting) throw new Error("interrupted journal cleanup");
      return unlink(file);
    });
    try {
      await expect(recordCost(fixture.config, charge)).rejects.toThrow("interrupted journal cleanup");
    } finally {
      interrupted.mockRestore();
    }
    return fixture;
  }

  for (const stage of ["partial append", "before total replacement", "after total replacement"] as const) {
    it(`settles a charge exactly once after ${stage}`, async () => {
      await withTempDir(async dir => {
        const fixture = await seed(dir);
        const before = await fs.readFile(fixture.total, "utf8");
        const prefix = await fs.readFile(fixture.log);
        const open = fs.open.bind(fs);
        const rename = fs.rename.bind(fs);
        const unlink = fs.unlink.bind(fs);
        let interrupted = false;
        const openSpy = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
          const file = await open(...args);
          if (stage === "partial append" && String(args[0]) === fixture.log && args[1] === "a+") {
            const writeFile = file.writeFile.bind(file);
            file.writeFile = async (data, options) => {
              interrupted = true;
              const bytes = Buffer.from(data as Uint8Array);
              await writeFile(bytes.subarray(0, Math.floor(bytes.length / 2)), options);
              throw new Error("interrupted partial append");
            };
          }
          return file;
        });
        const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
          if (stage === "before total replacement" && String(to) === fixture.total) {
            interrupted = true;
            throw new Error("interrupted total replacement");
          }
          return rename(from, to);
        });
        const unlinkSpy = spyOn(fs, "unlink").mockImplementation(async file => {
          if (stage === "after total replacement" && String(file) === fixture.accounting) {
            interrupted = true;
            throw new Error("interrupted journal cleanup");
          }
          return unlink(file);
        });
        try {
          await expect(recordCost(fixture.config, charge)).rejects.toThrow("interrupted");
        } finally {
          openSpy.mockRestore();
          renameSpy.mockRestore();
          unlinkSpy.mockRestore();
        }
        expect(interrupted).toBe(true);
        expect((await checkBudget(fixture.config)).allowed).toBe(false);
        const pending = await fs.readFile(fixture.accounting, "utf8");
        expect(pending).not.toContain(charge.context);
        const stats = await getUsageStats(fixture.config);
        expect(stats.accounting.status).toBe("recovery-required");
        expect(stats.total).toBe(stage === "after total replacement" ? 0.0025 : 0);
        if (stage !== "after total replacement") expect(await fs.readFile(fixture.total, "utf8")).toBe(before);

        expect((await recoverUsage(fixture.config)).chargesRecovered).toBe(1);
        expect((await recoverUsage(fixture.config)).chargesRecovered).toBe(0);
        const recovered = await fs.readFile(fixture.log);
        expect(recovered.subarray(0, prefix.length).equals(prefix)).toBe(true);
        const rows = recovered.toString().trim().split("\n").map(row => JSON.parse(row));
        expect(rows).toHaveLength(2);
        expect(rows.filter(row => row.cost > 0)).toHaveLength(1);
        expect(new Set(rows.map(row => row.chargeId)).size).toBe(2);
        expect(recovered.toString()).not.toContain(charge.context);
        expect(await getUsageStats(fixture.config)).toMatchObject({ today: 0.0025, month: 0.0025, total: 0.0025,
          accounting: { status: "settled", pending: [] } });
      });
    });
  }

  for (const damage of ["totals", "log prefix", "log suffix", "missing boundary", "noncanonical timestamp"] as const) {
    it(`keeps a pending charge closed when its ${damage} changed`, async () => {
      await withTempDir(async dir => {
        const fixture = await leaveAppliedCharge(dir);
        if (damage === "totals") {
          const total = JSON.parse(await fs.readFile(fixture.total, "utf8"));
          total.allTime += 1;
          await fs.writeFile(fixture.total, JSON.stringify(total));
        } else if (damage === "log prefix") {
          const log = await fs.readFile(fixture.log);
          log[1] = log[1] === 32 ? 33 : 32;
          await fs.writeFile(fixture.log, log);
        } else if (damage === "log suffix") {
          await fs.appendFile(fixture.log, '{"unrelated":true}\n');
        } else {
          const journal = JSON.parse(await fs.readFile(fixture.accounting, "utf8"));
          if (damage === "missing boundary") delete journal.log;
          else journal.entry.timestamp = "2026/12/07";
          await fs.writeFile(fixture.accounting, JSON.stringify(journal, null, 2));
        }
        const totalBefore = await fs.readFile(fixture.total);
        const logBefore = await fs.readFile(fixture.log);
        const pendingBefore = await fs.readFile(fixture.accounting);
        await expect(recoverUsage(fixture.config)).rejects.toThrow();
        expect(await fs.readFile(fixture.total)).toEqual(totalBefore);
        expect(await fs.readFile(fixture.log)).toEqual(logBefore);
        expect(await fs.readFile(fixture.accounting)).toEqual(pendingBefore);
        expect((await checkBudget(fixture.config)).allowed).toBe(false);
      });
    });
  }

  it("does not infer admission completion from multiple already recorded charges", async () => {
    await withTempDir(async dir => {
      const config = createTestConfig();
      await expect(withBudgetAdmission(config, async () => {
        await recordCost(config, charge);
        await recordCost(config, charge);
        throw new Error("interrupted before another provider request settled");
      })).rejects.toThrow("interrupted");
      expect(await recoverUsage(config)).toEqual({ chargesRecovered: 0, admissionsRecovered: 0 });
      const stats = await getUsageStats(config);
      expect(stats).toMatchObject({ total: 0.005, accounting: { status: "reconciliation-required" } });
      expect(stats.accounting.pending).toHaveLength(1);
      const pendingId = stats.accounting.pending[0].id;
      expect((await checkBudget(config)).allowed).toBe(false);
      for (const reconcile of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(recoverUsage(config, { reconcile, pendingId })).rejects.toThrow("finite non-negative");
      }
      await expect(recoverUsage(config, { reconcile: 0 })).rejects.toThrow("exact --pending-id");
      await expect(recoverUsage(config, { reconcile: 0, pendingId: "0".repeat(64) })).rejects.toThrow("no longer matches");
      expect((await getUsageStats(config)).total).toBe(0.005);
      const resolved = await recoverUsage(config, { reconcile: 0, pendingId });
      expect(resolved.reconciliation).toEqual({ pendingId, cost: 0, alreadyRecorded: false });
      expect((await recoverUsage(config, { reconcile: 0, pendingId })).reconciliation?.alreadyRecorded).toBe(true);
      expect((await getUsageStats(config)).total).toBe(0.005);
      expect((await checkBudget(config)).allowed).toBe(true);
      const rows = (await fs.readFile(paths(dir).log, "utf8")).trim().split("\n").map(row => JSON.parse(row));
      expect(rows).toHaveLength(3);
      expect(rows[2]).toMatchObject({ provider: "reconciliation", model: "manual", cost: 0 });
    });
  });

  it.each(["explicit retry", "plain recovery"] as const)(
    "replays a confirmed reconciliation once via %s after admission cleanup failed", async mode => {
    await withTempDir(async dir => {
      const fixture = await seed(dir);
      await expect(withBudgetAdmission(fixture.config, async () => { throw new Error("abandoned"); }))
        .rejects.toThrow("abandoned");
      const pendingId = (await getUsageStats(fixture.config)).accounting.pending[0].id;
      const unlink = fs.unlink.bind(fs);
      const interrupted = spyOn(fs, "unlink").mockImplementation(async file => {
        if (String(file) === fixture.admission) throw new Error("interrupted admission cleanup");
        return unlink(file);
      });
      try {
        await expect(recoverUsage(fixture.config, { reconcile: 0.25, pendingId })).rejects.toThrow("interrupted");
      } finally {
        interrupted.mockRestore();
      }
      expect((await getUsageStats(fixture.config)).total).toBe(0.25);
      await expect(recoverUsage(fixture.config, { reconcile: 0.5, pendingId })).rejects.toThrow("different reconciliation amount");
      const resumed = mode === "explicit retry"
        ? await recoverUsage(fixture.config, { reconcile: 0.25, pendingId })
        : await recoverUsage(fixture.config);
      expect(resumed.chargesRecovered).toBe(1);
      if (mode === "explicit retry") expect(resumed.reconciliation?.alreadyRecorded).toBe(true);
      else expect(resumed.reconciliation).toBeUndefined();
      await expect(recoverUsage(fixture.config, { reconcile: 0.5, pendingId })).rejects.toThrow("different amount");
      expect((await recoverUsage(fixture.config, { reconcile: 0.25, pendingId })).reconciliation?.alreadyRecorded).toBe(true);
      expect((await getUsageStats(fixture.config)).total).toBe(0.25);
      expect((await fs.readFile(fixture.log, "utf8")).trim().split("\n")).toHaveLength(2);

      await expect(withBudgetAdmission(fixture.config, async () => { throw new Error("new operation"); }))
        .rejects.toThrow("new operation");
      const newer = await fs.readFile(fixture.admission, "utf8");
      expect((await recoverUsage(fixture.config, { reconcile: 0.25, pendingId })).reconciliation?.alreadyRecorded).toBe(true);
      expect(await fs.readFile(fixture.admission, "utf8")).toBe(newer);
      expect((await checkBudget(fixture.config)).allowed).toBe(false);
    });
  });

  it("distinguishes identical legacy marker bytes by pending kind", async () => {
    await withTempDir(async dir => {
      const fixture = await seed(dir);
      const raw = JSON.stringify({ startedAt: now(), pid: process.pid });
      await fs.writeFile(fixture.accounting, raw);
      await fs.writeFile(fixture.admission, raw);
      const stats = await getUsageStats(fixture.config);
      const accountingId = stats.accounting.pending.find(item => item.kind === "accounting")!.id;
      const admissionId = stats.accounting.pending.find(item => item.kind === "admission")!.id;
      expect(accountingId).not.toBe(admissionId);
      expect(await recoverUsage(fixture.config)).toEqual({ chargesRecovered: 0, admissionsRecovered: 0 });
      await expect(recoverUsage(fixture.config, { reconcile: 0, pendingId: admissionId }))
        .rejects.toThrow("Resolve the pending accounting record");
      await recoverUsage(fixture.config, { reconcile: 0.25, pendingId: accountingId });
      expect(await fs.readFile(fixture.admission, "utf8")).toBe(raw);
      expect((await recoverUsage(fixture.config, { reconcile: 0.25, pendingId: accountingId })).reconciliation?.alreadyRecorded).toBe(true);
      expect((await getUsageStats(fixture.config)).accounting.pending[0].id).toBe(admissionId);
      await recoverUsage(fixture.config, { reconcile: 0.5, pendingId: admissionId });
      expect((await getUsageStats(fixture.config)).total).toBe(0.75);
      expect((await recoverUsage(fixture.config, { reconcile: 0.5, pendingId: admissionId })).reconciliation?.alreadyRecorded).toBe(true);
      const totals = JSON.parse(await fs.readFile(fixture.total, "utf8"));
      expect(Object.keys(totals.reconciliations)).toHaveLength(2);
      expect(totals.reconciliations[accountingId].kind).toBe("accounting");
      expect(totals.reconciliations[admissionId].kind).toBe("admission");
    });
  });

  it("recovers completed admission cleanup without an extra charge", async () => {
    await withTempDir(async dir => {
      const config = createTestConfig();
      const fixture = paths(dir);
      const unlink = fs.unlink.bind(fs);
      const interrupted = spyOn(fs, "unlink").mockImplementation(async file => {
        if (String(file) === fixture.admission) throw new Error("interrupted completion cleanup");
        return unlink(file);
      });
      try {
        await expect(withBudgetAdmission(config, async () => { await recordCost(config, charge); }))
          .rejects.toThrow("Failed to settle LLM budget admission");
      } finally {
        interrupted.mockRestore();
      }
      expect((await getUsageStats(config)).accounting.status).toBe("recovery-required");
      expect(JSON.parse(await fs.readFile(fixture.admission, "utf8")).phase).toBe("completed");
      expect(await recoverUsage(config)).toEqual({ chargesRecovered: 0, admissionsRecovered: 1 });
      expect((await getUsageStats(config)).total).toBe(0.0025);
      expect((await checkBudget(config)).allowed).toBe(true);
    });
  });

  for (const damage of ["missing", "malformed"] as const) {
    it(`reports unavailable usage and retains completed evidence when totals are ${damage}`, async () => {
      await withTempDir(async dir => {
        const config = createTestConfig();
        await withBudgetAdmission(config, async () => undefined);
        const fixture = paths(dir);
        const marker = JSON.stringify({ version: 1, type: "admission", id: "bb9ea268-aed8-4546-9a54-08dc54cb946c",
          startedAt: now(), pid: process.pid, phase: "completed" });
        await fs.writeFile(fixture.admission, marker);
        if (damage === "missing") await fs.rename(fixture.total, `${fixture.total}.saved`);
        else await fs.writeFile(fixture.total, "{broken");
        const stats = await getUsageStats(config);
        expect(stats).toMatchObject({ today: null, month: null, total: null, accounting: { status: "unavailable" } });
        await expect(recoverUsage(config)).rejects.toThrow();
        expect(await fs.readFile(fixture.admission, "utf8")).toBe(marker);
        expect((await checkBudget(config)).allowed).toBe(false);
        if (damage === "missing") await expect(fs.lstat(fixture.total)).rejects.toMatchObject({ code: "ENOENT" });
      });
    });
  }

  it("will not reconcile an unknown marker over a missing ledger even with an explicit zero", async () => {
    await withTempDir(async dir => {
      const fixture = paths(dir);
      await fs.mkdir(fixture.costDir, { recursive: true });
      const marker = JSON.stringify({ startedAt: now(), pid: process.pid });
      await fs.writeFile(fixture.admission, marker);
      const stats = await getUsageStats(createTestConfig());
      expect(stats.total).toBeNull();
      const pendingId = stats.accounting.pending[0].id;
      await expect(recoverUsage(createTestConfig(), { reconcile: 0, pendingId })).rejects.toThrow("totals are missing");
      expect(await fs.readFile(fixture.admission, "utf8")).toBe(marker);
      await expect(fs.lstat(fixture.total)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("waits for a live admission before acquiring the total lock", async () => {
    await withTempDir(async () => {
      const config = createTestConfig();
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const hold = new Promise<void>(resolve => { release = resolve; });
      const request = withBudgetAdmission(config, async () => {
        enter();
        await hold;
        await recordCost(config, charge);
      });
      await entered;
      let recovered = false;
      const recovery = recoverUsage(config).then(result => { recovered = true; return result; });
      try {
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(recovered).toBe(false);
      } finally {
        release();
      }
      await request;
      expect(await recovery).toEqual({ chargesRecovered: 0, admissionsRecovered: 0 });
      expect((await getUsageStats(config)).total).toBe(0.0025);
    });
  });

  it("recovers after a real killed writer without replaying its charge or guessing callback completion", async () => {
    await withTempDir(async dir => {
      const cwd = path.resolve(import.meta.dir, "..");
      const killed = Bun.spawnSync([process.execPath, "-e", `
        import fs from "node:fs/promises";
        import { recordCost, withBudgetAdmission } from "./src/cost.ts";
        const unlink = fs.unlink.bind(fs);
        fs.unlink = async file => {
          if (String(file).endsWith("/accounting-pending.json")) process.kill(process.pid, "SIGKILL");
          return unlink(file);
        };
        await withBudgetAdmission({}, () => recordCost({}, ${JSON.stringify(charge)}));
      `], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
      expect(killed.exitCode).not.toBe(0);
      const fixture = paths(dir);
      const journal = JSON.parse(await fs.readFile(fixture.accounting, "utf8"));
      expect(journal.log).toBeDefined();
      expect(await fs.readFile(fixture.total, "utf8")).toBe(journal.afterTotal);
      expect(JSON.parse(await fs.readFile(fixture.admission, "utf8")).phase).toBe("started");
      const restart = () => {
        const processResult = Bun.spawnSync([process.execPath, "-e", `
          import { recoverUsage, getUsageStats, checkBudget } from "./src/cost.ts";
          const recovered = await recoverUsage({});
          const pending = await getUsageStats({});
          const pendingId = pending.accounting.pending[0]?.id;
          const blocked = !(await checkBudget({})).allowed;
          let resolution;
          if (pendingId) {
            await recoverUsage({}, { reconcile: 0, pendingId });
            resolution = await recoverUsage({}, { reconcile: 0, pendingId });
          }
          console.log(JSON.stringify({ recovered, blocked, pending, resolution, final: await getUsageStats({}) }));
        `], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
        if (processResult.exitCode !== 0) throw new Error(processResult.stderr.toString());
        return JSON.parse(processResult.stdout.toString());
      };
      const first = restart();
      expect(first.recovered.chargesRecovered).toBe(1);
      expect(first.blocked).toBe(true);
      expect(first.pending.accounting.status).toBe("reconciliation-required");
      expect(first.resolution.reconciliation.alreadyRecorded).toBe(true);
      expect(first.final).toMatchObject({ total: 0.0025, accounting: { status: "settled", pending: [] } });
      expect(restart().recovered.chargesRecovered).toBe(0);
      const rows = (await fs.readFile(fixture.log, "utf8")).trim().split("\n").map(row => JSON.parse(row));
      expect(rows).toHaveLength(2);
      expect(rows.filter(row => row.cost > 0)).toHaveLength(1);
    });
  });
});

// cm releases up to December 2025 wrote total.json with only allTime and
// lastUpdated (budgets came from the monthly usage logs). Upgrading must keep
// such a ledger working without understating spend in the current period.
describe("totals written before daily and monthly sums", () => {
  const budget = (dailyLimit: number, monthlyLimit: number) =>
    createTestConfig({ budget: { dailyLimit, monthlyLimit, warningThreshold: 80, currency: "USD" } });
  const charge = { provider: "openai", model: "gpt-4o", tokensIn: 1000, tokensOut: 0, context: "test" };
  const logLine = (timestamp: string, cost: number) =>
    JSON.stringify({ provider: "anthropic", model: "claude-3", tokensIn: 10, tokensOut: 5, timestamp, cost }) + "\n";

  async function seedLedger(dir: string, total: string, logs: Record<string, string>): Promise<string> {
    const costDir = path.join(dir, ".cass-memory", "cost");
    await fs.mkdir(costDir, { recursive: true });
    await fs.writeFile(path.join(costDir, "total.json"), total);
    for (const [name, contents] of Object.entries(logs)) {
      await fs.writeFile(path.join(costDir, name), contents);
    }
    return costDir;
  }

  async function withClock<T>(iso: string, tz: string, run: () => Promise<T>): Promise<T> {
    const originalTz = process.env.TZ;
    process.env.TZ = tz;
    setSystemTime(new Date(iso));
    try {
      return await run();
    } finally {
      setSystemTime();
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  }

  it("keeps one shared budget across processes on opposite sides of the date line", async () => {
    await withTempDir(async () => {
      // These zones are 26 hours apart: the callers' local dates necessarily differ.
      const script = `
        import { recordCost, withBudgetAdmission, getUsageStats } from "./src/cost.ts";
        const config = { budget: { dailyLimit: 0.0025, monthlyLimit: 1 } };
        let calls = 0;
        try {
          await withBudgetAdmission(config, async () => {
            calls++;
            await recordCost(config, ${JSON.stringify(charge)});
          });
        } catch (error) {
          if (!String(error).includes("Daily budget exceeded")) throw error;
        }
        console.log(JSON.stringify({ calls, stats: await getUsageStats(config) }));
      `;
      const run = (zone: string) => {
        const proc = Bun.spawnSync([process.execPath, "-e", script], {
          cwd: path.resolve(import.meta.dir, ".."), env: { ...process.env, TZ: zone }, stdout: "pipe", stderr: "pipe",
        });
        if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
        return JSON.parse(proc.stdout.toString());
      };
      expect(run("Pacific/Kiritimati")).toMatchObject({ calls: 1, stats: { today: 0.0025, month: 0.0025, total: 0.0025 } });
      expect(run("Etc/GMT+12")).toMatchObject({ calls: 0, stats: {
        timeZone: "Pacific/Kiritimati", today: 0.0025, month: 0.0025, total: 0.0025,
      } });
    });
  });

  it("reports and resets both limits at the ledger's own midnight across a month boundary", async () => {
    await withTempDir(async () => {
      await withClock("2026-11-01T02:00:00Z", "America/New_York", () => recordCost(createTestConfig(), charge));
      await withClock("2026-11-01T03:59:59Z", "UTC", async () => {
        expect((await checkBudget(budget(0, 0.0025))).reason).toContain("Monthly budget exceeded");
        expect(await getUsageStats(budget(0, 0))).toMatchObject({ today: 0.0025, month: 0.0025, total: 0.0025 });
      });
      await withClock("2026-11-01T04:00:00Z", "Asia/Tokyo", async () => {
        expect(await checkBudget(budget(0.0025, 0.0025))).toEqual({ allowed: true });
        await recordCost(createTestConfig(), charge);
        expect(await getUsageStats(budget(0, 0))).toMatchObject({ today: 0.0025, month: 0.0025, total: 0.005 });
      });
    });
  });

  it("preserves charges when an unzoned ledger is first opened from a later calendar month", async () => {
    await withTempDir(async dir => {
      const lastUpdated = "2026-11-01T02:00:00Z";
      const legacy = JSON.stringify({ lastUpdated, allTime: 15, currentDay: { day: "2026-10-31", cost: 4 },
        currentMonth: { month: "2026-10", cost: 15 } });
      const costDir = await seedLedger(dir, legacy, { "monthly-2026-11.jsonl": logLine(lastUpdated, 3) });
      await withClock("2026-11-01T03:00:00Z", "UTC", async () => {
        expect((await checkBudget(budget(4, 100))).reason).toContain("Daily budget exceeded");
        expect(await getUsageStats(budget(0, 0))).toMatchObject({ today: 4, month: 15, total: 15 });
      });
      const saved = JSON.parse(await fs.readFile(path.join(costDir, "total.json"), "utf8"));
      expect(saved.timeZone).toBe("UTC");
      expect(saved.lastUpdated).toBe(lastUpdated);
      await withClock("2026-11-01T03:05:00Z", "America/New_York", async () => {
        expect((await checkBudget(budget(0, 15))).reason).toContain("Monthly budget exceeded");
      });
    });
  });

  it("does not replace an unusable persisted calendar with the current process's zone", async () => {
    await withTempDir(async dir => {
      const invalid = JSON.stringify({ allTime: 1, lastUpdated: now(), timeZone: "Invalid/Zone" });
      const costDir = await seedLedger(dir, invalid, {});
      expect((await checkBudget(budget(1, 1))).allowed).toBe(false);
      await expect(recordCost(createTestConfig(), charge)).rejects.toThrow();
      expect(await fs.readFile(path.join(costDir, "total.json"), "utf8")).toBe(invalid);
    });
  });

  it("leaves an ambiguous legacy ledger intact without logs and can bind it in its original calendar", async () => {
    await withTempDir(async dir => {
      const lastUpdated = "2026-11-01T02:00:00Z";
      const legacy = JSON.stringify({ lastUpdated, allTime: 3, currentDay: { day: "2026-10-31", cost: 2 },
        currentMonth: { month: "2026-10", cost: 3 } });
      const costDir = await seedLedger(dir, legacy, {});
      await withClock("2026-11-01T03:00:00Z", "UTC", async () => {
        expect((await checkBudget(budget(1, 1))).allowed).toBe(false);
        await expect(recordCost(createTestConfig(), charge)).rejects.toThrow("no usage log");
        expect(await fs.readFile(path.join(costDir, "total.json"), "utf8")).toBe(legacy);
      });
      await withClock("2026-11-01T03:00:00Z", "America/New_York", async () => {
        expect(await getUsageStats(budget(1, 1))).toMatchObject({ timeZone: "America/New_York", today: 2, month: 3, total: 3 });
      });
    });
  });

  it("accepts an old ledger last charged in an earlier month and keeps its all-time spend", async () => {
    await withTempDir(async (dir) => {
      const legacy = '{\n  "allTime": 0.00025,\n  "lastUpdated": "2025-12-08T02:06:36.881Z"\n}';
      const costDir = await seedLedger(dir, legacy, {
        "monthly-2025-12.jsonl": logLine("2025-12-08T02:06:36.874Z", 0.000125) +
          logLine("2025-12-08T02:06:36.881Z", 0.000125),
      });

      expect(await checkBudget(budget(1, 10))).toEqual({ allowed: true });
      const stats = await getUsageStats(budget(1, 10));
      expect([stats.today, stats.month, stats.total]).toEqual([0, 0, 0.00025]);

      await recordCost(createTestConfig(), charge);
      const total = JSON.parse(await fs.readFile(path.join(costDir, "total.json"), "utf-8"));
      const today = new Date().toLocaleDateString("en-CA");
      expect(total.allTime).toBeCloseTo(0.00275, 10);
      expect(total.currentDay).toEqual({ day: today, cost: 0.0025 });
      expect(total.currentMonth).toEqual({ month: today.slice(0, 7), cost: 0.0025 });
    });
  });

  it("rebuilds today's and this month's spend from the usage logs when the old ledger was charged today", async () => {
    await withTempDir(async (dir) => {
      await withClock("2026-10-15T12:30:00.000Z", "UTC", async () => {
        const costDir = await seedLedger(dir, '{"allTime":7,"lastUpdated":"2026-10-15T12:20:00.000Z"}', {
          "monthly-2026-09.jsonl": logLine("2026-09-20T12:00:00.000Z", 4),
          "monthly-2026-10.jsonl": logLine("2026-10-08T12:30:00.000Z", 1) + logLine("2026-10-15T12:20:00.000Z", 2),
        });

        expect(await checkBudget(budget(1.5, 100))).toEqual({
          allowed: false, reason: "Daily budget exceeded ($2.00 / $1.50)",
        });
        expect(await checkBudget(budget(0, 2.5))).toEqual({
          allowed: false, reason: "Monthly budget exceeded ($3.00 / $2.50)",
        });
        expect(await checkBudget(budget(2.5, 3.5))).toEqual({ allowed: true });
        const stats = await getUsageStats(budget(0, 0));
        expect([stats.today, stats.month, stats.total]).toEqual([2, 3, 7]);

        // The next charge persists the rebuilt sums instead of restarting them at 0.
        await recordCost(createTestConfig(), charge);
        const total = JSON.parse(await fs.readFile(path.join(costDir, "total.json"), "utf-8"));
        expect(total.allTime).toBeCloseTo(7.0025, 10);
        expect(total.currentDay.day).toBe("2026-10-15");
        expect(total.currentDay.cost).toBeCloseTo(2.0025, 10);
        expect(total.currentMonth.month).toBe("2026-10");
        expect(total.currentMonth.cost).toBeCloseTo(3.0025, 10);
      });
    });
  });

  it("charges only the month when the old ledger was last charged earlier this month", async () => {
    await withTempDir(async (dir) => {
      await withClock("2026-10-15T12:30:00.000Z", "UTC", async () => {
        await seedLedger(dir, '{"allTime":5,"lastUpdated":"2026-10-08T12:30:00.000Z"}', {
          "monthly-2026-10.jsonl": logLine("2026-10-08T12:30:00.000Z", 1),
        });
        expect(await checkBudget(budget(0.5, 100))).toEqual({ allowed: true });
        expect((await checkBudget(budget(0, 1))).reason).toBe("Monthly budget exceeded ($1.00 / $1.00)");
      });
    });
  });

  it("counts a local month's charges that were logged under the next UTC month", async () => {
    await withTempDir(async (dir) => {
      // 01:00Z on Nov 1 is still Oct 31 in New York, but was logged in the November file.
      await withClock("2026-11-01T02:00:00.000Z", "America/New_York", async () => {
        await seedLedger(dir, '{"allTime":3,"lastUpdated":"2026-11-01T01:00:00.000Z"}', {
          "monthly-2026-10.jsonl": logLine("2026-10-31T12:00:00.000Z", 1),
          "monthly-2026-11.jsonl": logLine("2026-11-01T01:00:00.000Z", 2),
        });
        const stats = await getUsageStats(budget(0, 0));
        expect([stats.today, stats.month]).toEqual([3, 3]);
      });
    });
  });

  for (const [label, logs, reason] of [
    ["no usage log covers the period", {}, "no usage log covers the current period"],
    ["a usage log entry is unreadable", { "monthly-2026-10.jsonl": '{"timestamp":"2026-10-15T12:20:00.000Z","cost":2\n' },
      "Invalid usage entry"],
  ] as const) {
    it(`keeps refusing an old ledger charged today when ${label}`, async () => {
      await withTempDir(async (dir) => {
        await withClock("2026-10-15T12:30:00.000Z", "UTC", async () => {
          const legacy = '{"allTime":7,"lastUpdated":"2026-10-15T12:20:00.000Z"}';
          const costDir = await seedLedger(dir, legacy, logs);
          const result = await checkBudget(budget(0, 0));
          expect(result.allowed).toBe(false);
          expect(result.reason).toContain(reason);
          await expect(recordCost(createTestConfig(), charge)).rejects.toThrow(reason);
          expect(await fs.readFile(path.join(costDir, "total.json"), "utf8")).toBe(legacy);
        });
      });
    });
  }
});
