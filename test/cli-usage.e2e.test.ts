/**
 * E2E Tests for CLI usage command - LLM Cost Tracking Dashboard
 *
 * Tests the `cm usage` command for displaying:
 * - Daily/monthly/all-time usage statistics
 * - Budget limit progress and warnings
 * - Human-readable and JSON output formats
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { usageCommand } from "../src/commands/usage.js";

// --- Test Infrastructure ---

let tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dirPath = path.join(
    os.tmpdir(),
    `usage-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(dirPath, { recursive: true });
  tempDirs.push(dirPath);
  return dirPath;
}

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  tempDirs = [];
});

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;

  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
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

async function setupTestEnvironment(
  options: {
    dailyCost?: number;
    monthlyCost?: number;
    allTimeCost?: number;
    dailyLimit?: number;
    monthlyLimit?: number;
  } = {},
) {
  const dir = await createTempDir();
  const home = path.join(dir, "home");
  const cassMemoryDir = path.join(home, ".cass-memory");
  const costDir = path.join(cassMemoryDir, "cost");

  await mkdir(costDir, { recursive: true });

  // Create config with budget settings
  const config = {
    schema_version: 1,
    budget: {
      dailyLimit: options.dailyLimit ?? 0.1,
      monthlyLimit: options.monthlyLimit ?? 2.0,
    },
  };
  await writeFile(path.join(cassMemoryDir, "config.json"), JSON.stringify(config));

  // Cost totals use local calendar periods, matching the writer and reader.
  // One snapshot also keeps the fixture consistent across a day/month boundary.
  const date = new Date();
  const today = date.toLocaleDateString("en-CA");
  const month = today.slice(0, 7);

  const totalData = {
    allTime: options.allTimeCost ?? 0,
    lastUpdated: date.toISOString(),
    currentDay: {
      day: today,
      cost: options.dailyCost ?? 0,
    },
    currentMonth: {
      month: month,
      cost: options.monthlyCost ?? 0,
    },
  };
  await writeFile(path.join(costDir, "total.json"), JSON.stringify(totalData));

  return { dir, home, cassMemoryDir, costDir };
}

type UsageFixture = Awaited<ReturnType<typeof setupTestEnvironment>>;

async function runUsageProcess(fixture: UsageFixture, args: readonly string[]) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: fixture.dir,
    env: {
      ...process.env,
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      CASS_MEMORY_HOME: fixture.cassMemoryDir,
      CASS_MEMORY_LLM: "none",
      TZ: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      NO_COLOR: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

function runUsageCli(fixture: UsageFixture, args: readonly string[]) {
  return runUsageProcess(fixture, [path.resolve(import.meta.dir, "../src/cm.ts"), "usage", ...args]);
}

async function usageJson(fixture: UsageFixture, args: readonly string[] = []) {
  const result = await runUsageCli(fixture, [...args, "--json"]);
  const payload = JSON.parse(result.stdout);
  expect({ exitCode: result.exitCode, payload }).toMatchObject({
    exitCode: 0, payload: { success: true, command: "usage" },
  });
  return payload.data;
}

function runCostFixture(fixture: UsageFixture, operation: string) {
  const source = [
    'import fs from "node:fs/promises";',
    'import path from "node:path";',
    "const { recordCost, withBudgetAdmission } = await import(" +
      JSON.stringify(new URL("../src/cost.ts", import.meta.url).href) + ");",
    "const { loadConfig } = await import(" +
      JSON.stringify(new URL("../src/config.ts", import.meta.url).href) + ");",
    "const config = await loadConfig();",
    operation,
  ].join("\n");
  return runUsageProcess(fixture, ["-e", source]);
}

async function usageRows(costDir: string): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const name of await readdir(costDir)) {
    if (!/^monthly-\d{4}-\d{2}\.jsonl$/.test(name)) continue;
    const contents = await readFile(path.join(costDir, name), "utf8");
    rows.push(...contents.split("\n").filter(Boolean).map(line => JSON.parse(line)));
  }
  return rows;
}

// --- Test Suites ---

describe("E2E: CLI usage command", () => {
  describe("JSON Output", () => {
    it("outputs valid JSON when --json flag is set", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 0.5,
        allTimeCost: 1.25,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(() => JSON.parse(output)).not.toThrow();

        const payload = JSON.parse(output);
        expect(payload.success).toBe(true);
        expect(payload.command).toBe("usage");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("includes all expected usage fields in JSON", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 0.5,
        allTimeCost: 1.25,
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: true });
        } finally {
          capture.restore();
        }

        const payload = JSON.parse(capture.logs.join("\n"));
        const stats = payload.data;

        expect(stats).toHaveProperty("today");
        expect(stats).toHaveProperty("month");
        expect(stats).toHaveProperty("total");
        expect(stats).toHaveProperty("dailyLimit");
        expect(stats).toHaveProperty("monthlyLimit");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("returns correct usage values", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.0543,
        monthlyCost: 0.8765,
        allTimeCost: 3.2109,
        dailyLimit: 0.15,
        monthlyLimit: 5.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: true });
        } finally {
          capture.restore();
        }

        const payload = JSON.parse(capture.logs.join("\n"));
        const stats = payload.data;

        expect(stats.today).toBeCloseTo(0.0543, 4);
        expect(stats.month).toBeCloseTo(0.8765, 4);
        expect(stats.total).toBeCloseTo(3.2109, 4);
        expect(stats.dailyLimit).toBeCloseTo(0.15, 2);
        expect(stats.monthlyLimit).toBeCloseTo(5.0, 2);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Human-Readable Output", () => {
    it("displays usage statistics in human-readable format", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 0.5,
        allTimeCost: 1.25,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("LLM Usage Statistics");
        expect(output).toContain("Today:");
        expect(output).toContain("Month:");
        expect(output).toContain("All-time:");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("displays budget progress bars", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 0.5,
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("Budget Progress");
        expect(output).toContain("Daily:");
        expect(output).toContain("Monthly:");
        // Progress bars contain block characters
        expect(output).toMatch(/[█░]/);
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("displays percentage of budget used", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 1.0,
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        // Should show 50% for daily (0.05/0.10) and 50% for monthly (1.00/2.00)
        expect(output).toContain("50.0%");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("shows config tip", async () => {
      const { home } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("config.json");
        expect(output).toContain("budget");
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Budget Warnings", () => {
    it("shows warning when daily limit is reached", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.12, // Over the 0.10 limit
        monthlyCost: 0.5,
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("Daily budget limit reached");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("shows warning when monthly limit is reached", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 2.5, // Over the 2.00 limit
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("Monthly budget limit reached");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("no warning when within budget", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.02,
        monthlyCost: 0.5,
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).not.toContain("budget limit reached");
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Zero/No Limits", () => {
    it("handles zero daily limit gracefully", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 0.5,
        dailyLimit: 0,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        // Should show "no limit set" or N/A for percentage
        expect(output).toMatch(/no limit set|N\/A/);
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("handles zero monthly limit gracefully", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.05,
        monthlyCost: 0.5,
        dailyLimit: 0.1,
        monthlyLimit: 0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        // Should show "no limit set" for monthly progress bar
        expect(output).toMatch(/no limit set|N\/A/);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("No Cost Data", () => {
    it("handles missing cost file gracefully", async () => {
      const dir = await createTempDir();
      const home = path.join(dir, "home");
      const cassMemoryDir = path.join(home, ".cass-memory");

      await mkdir(cassMemoryDir, { recursive: true });

      // Create config but NO cost directory or file
      const config = {
        schema_version: 1,
        budget: {
          dailyLimit: 0.1,
          monthlyLimit: 2.0,
        },
      };
      await writeFile(path.join(cassMemoryDir, "config.json"), JSON.stringify(config));

      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: true });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        const payload = JSON.parse(output);

        // Should return zeros for all usage
        expect(payload.data.today).toBe(0);
        expect(payload.data.month).toBe(0);
        expect(payload.data.total).toBe(0);
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("shows zero usage in human-readable format when no cost data", async () => {
      const dir = await createTempDir();
      const home = path.join(dir, "home");
      const cassMemoryDir = path.join(home, ".cass-memory");

      await mkdir(cassMemoryDir, { recursive: true });

      const config = {
        schema_version: 1,
        budget: {
          dailyLimit: 0.1,
          monthlyLimit: 2.0,
        },
      };
      await writeFile(path.join(cassMemoryDir, "config.json"), JSON.stringify(config));

      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        // Should show $0.0000 for usage
        expect(output).toContain("$0.0000");
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Progress Bar Rendering", () => {
    it("shows green bar for low usage", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.02, // 20% of limit
        monthlyCost: 0.2, // 10% of limit
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        // The output contains ANSI color codes
        // Just verify the progress bars are rendered
        const output = capture.logs.join("\n");
        expect(output).toContain("█");
        expect(output).toContain("░");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("shows yellow bar near limit (80%+)", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.085, // 85% of limit
        monthlyCost: 1.7, // 85% of limit
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        // Just verify the output is generated without error
        const output = capture.logs.join("\n");
        expect(output).toContain("Budget Progress");
      } finally {
        process.env.HOME = originalHome;
      }
    });

    it("shows red bar when over limit", async () => {
      const { home } = await setupTestEnvironment({
        dailyCost: 0.15, // 150% of limit
        monthlyCost: 0.5,
        dailyLimit: 0.1,
        monthlyLimit: 2.0,
      });
      const originalHome = process.env.HOME;

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: false });
        } finally {
          capture.restore();
        }

        const output = capture.logs.join("\n");
        expect(output).toContain("Daily budget limit reached");
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });

  describe("Registered CLI recovery", () => {
    it("advertises recovery and explicit reconciliation on the real usage command", async () => {
      const fixture = await setupTestEnvironment();
      const help = await runUsageCli(fixture, ["--help"]);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("--recover");
      expect(help.stdout).toContain("--reconcile <usd>");
      expect(help.stdout).toContain("--pending-id <id>");
    });

    it.each([
      ["incompatible actions", ["--recover", "--reconcile", "0", "--pending-id", "a".repeat(64)], "either --recover or --reconcile"],
      ["missing pending ID", ["--reconcile", "0"], "supplied together"],
      ["missing amount", ["--pending-id", "a".repeat(64)], "supplied together"],
      ["non-finite amount", ["--reconcile", "Infinity", "--pending-id", "a".repeat(64)], "finite"],
      ["negative amount", ["--reconcile=-0.25", "--pending-id", "a".repeat(64)], "non-negative"],
      ["invalid pending ID", ["--reconcile", "0.25", "--pending-id", "not-a-pending-id"], "complete ID"],
    ] as const)("rejects %s before loading configuration or touching pending costs", async (_label, args, message) => {
      const fixture = await setupTestEnvironment({ allTimeCost: 0.5 });
      const totalPath = path.join(fixture.costDir, "total.json");
      const totalBefore = await readFile(totalPath, "utf8");
      const pendingPath = path.join(fixture.costDir, "admission-pending.json");
      const pendingBefore = JSON.stringify({ startedAt: new Date().toISOString(), pid: process.pid });
      await writeFile(pendingPath, pendingBefore);
      await writeFile(path.join(fixture.cassMemoryDir, "config.json"), JSON.stringify({
        schema_version: 1, budget: { dailyLimit: "invalid-config-must-not-be-loaded" },
      }));

      const result = await runUsageCli(fixture, [...args, "--json"]);
      expect(result.exitCode).not.toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({ success: false, command: "usage", error: { code: "INVALID_INPUT" } });
      expect(payload.error.message).toContain(message);
      expect(result.stderr).not.toContain("Invalid configuration detected");
      expect(await readFile(totalPath, "utf8")).toBe(totalBefore);
      expect(await readFile(pendingPath, "utf8")).toBe(pendingBefore);
    });

    it("keeps a killed admission blocked until a verified CLI reconciliation and books a retried command once", async () => {
      const fixture = await setupTestEnvironment();
      const crashed = await runCostFixture(fixture,
        'await withBudgetAdmission(config, async () => { process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); });');
      expect(crashed.exitCode).not.toBe(0);
      // A thrown callback would unwind this lock. SIGKILL leaves it for the
      // next process to reclaim, so this covers an actual process restart.
      expect(await readdir(fixture.costDir)).toContain("admission.lock.d");
      const pendingPath = path.join(fixture.costDir, "admission-pending.json");
      const pendingBefore = await readFile(pendingPath, "utf8");
      const initial = await usageJson(fixture);
      expect(initial).toMatchObject({ today: 0, month: 0, total: 0,
        accounting: { status: "reconciliation-required", pending: [{
          kind: "admission", recoverable: false,
        }] } });
      const pendingId = initial.accounting.pending[0].id;
      expect(pendingId).toMatch(/^[a-f0-9]{64}$/);
      const recovered = await usageJson(fixture, ["--recover"]);
      expect(recovered.recovery).toMatchObject({ chargesRecovered: 0, admissionsRecovered: 0 });
      expect(recovered.accounting.status).toBe("reconciliation-required");
      expect(await readFile(pendingPath, "utf8")).toBe(pendingBefore);

      const wrongId = await runUsageCli(fixture, ["--reconcile", "0.025", "--pending-id", "f".repeat(64), "--json"]);
      expect(wrongId.exitCode).not.toBe(0);
      expect(JSON.parse(wrongId.stdout).success).toBe(false);
      expect(await readFile(pendingPath, "utf8")).toBe(pendingBefore);
      expect(await usageRows(fixture.costDir)).toEqual([]);

      const resolved = await usageJson(fixture, ["--reconcile", "0.025", "--pending-id", pendingId]);
      expect(resolved.total).toBeCloseTo(0.025, 8);
      expect(resolved.accounting).toMatchObject({ status: "settled", pending: [] });
      expect(resolved.recovery.reconciliation).toEqual({ pendingId, cost: 0.025, alreadyRecorded: false });
      const replay = await usageJson(fixture, ["--reconcile", "0.025", "--pending-id", pendingId]);
      expect(replay.total).toBeCloseTo(0.025, 8);
      expect(replay.recovery.reconciliation).toEqual({ pendingId, cost: 0.025, alreadyRecorded: true });
      const rows = await usageRows(fixture.costDir);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: "reconciliation", cost: 0.025 });
    });

    it("retains a different pending admission when an earlier explicit zero resolution is retried", async () => {
      const fixture = await setupTestEnvironment();
      const pendingPath = path.join(fixture.costDir, "admission-pending.json");
      await writeFile(pendingPath, JSON.stringify({ startedAt: "2026-12-01T12:00:00.000Z", pid: 12345 }));
      const firstId = (await usageJson(fixture)).accounting.pending[0].id;
      const first = await usageJson(fixture, ["--reconcile", "0", "--pending-id", firstId]);
      expect(first.recovery.reconciliation).toEqual({ pendingId: firstId, cost: 0, alreadyRecorded: false });

      const nextPending = JSON.stringify({ startedAt: "2026-12-01T12:00:01.000Z", pid: 12345 });
      await writeFile(pendingPath, nextPending);
      const secondId = (await usageJson(fixture)).accounting.pending[0].id;
      expect(secondId).not.toBe(firstId);
      const replay = await usageJson(fixture, ["--reconcile", "0", "--pending-id", firstId]);
      expect(replay.total).toBe(0);
      expect(replay.recovery.reconciliation).toEqual({ pendingId: firstId, cost: 0, alreadyRecorded: true });
      expect(replay.accounting).toMatchObject({ status: "reconciliation-required", pending: [{ id: secondId }] });
      expect(await readFile(pendingPath, "utf8")).toBe(nextPending);

      const changedAmount = await runUsageCli(fixture, ["--reconcile", "1", "--pending-id", firstId, "--json"]);
      expect(changedAmount.exitCode).not.toBe(0);
      expect(JSON.parse(changedAmount.stdout).error.message).toContain("different amount");
      expect(await readFile(pendingPath, "utf8")).toBe(nextPending);
      expect((await usageRows(fixture.costDir)).map(row => row.cost)).toEqual([0]);
    });

    it("reports known pending usage and completes --recover without charging it again", async () => {
      const fixture = await setupTestEnvironment();
      const staged = await runCostFixture(fixture, [
        'const pendingPath = path.join(process.env.CASS_MEMORY_HOME, "cost", "accounting-pending.json");',
        "const originalUnlink = fs.unlink.bind(fs);",
        'fs.unlink = async target => { if (String(target) === pendingPath) throw new Error("usage-cli-cleanup-interruption"); return originalUnlink(target); };',
        "let interrupted = false;",
        "try { await recordCost(config, { provider: 'openai', model: 'gpt-4o-mini', tokensIn: 1000000, tokensOut: 0, context: 'NEVER_PERSIST_THIS_PROMPT' }); }",
        'catch (error) { if (!String(error).includes("usage-cli-cleanup-interruption")) throw error; interrupted = true; }',
        'if (!interrupted) throw new Error("The fixture did not interrupt accounting cleanup");',
      ].join("\n"));
      expect({ exitCode: staged.exitCode, stderr: staged.stderr }).toMatchObject({ exitCode: 0 });
      const pendingPath = path.join(fixture.costDir, "accounting-pending.json");
      const pendingBefore = await readFile(pendingPath, "utf8");
      expect(pendingBefore).not.toContain("NEVER_PERSIST_THIS_PROMPT");
      const before = await usageJson(fixture);
      expect(before.total).toBeCloseTo(0.15, 8);
      expect(before.accounting).toMatchObject({ status: "recovery-required", pending: [{
        kind: "accounting", recoverable: true, cost: 0.15,
      }] });
      expect(before.recovery).toBeUndefined();
      expect(await readFile(pendingPath, "utf8")).toBe(pendingBefore);

      const recovered = await usageJson(fixture, ["--recover"]);
      expect(recovered.total).toBeCloseTo(0.15, 8);
      expect(recovered.accounting).toMatchObject({ status: "settled", pending: [] });
      expect(recovered.recovery).toMatchObject({ chargesRecovered: 1, admissionsRecovered: 0 });
      const again = await usageJson(fixture, ["--recover"]);
      expect(again.recovery).toMatchObject({ chargesRecovered: 0, admissionsRecovered: 0 });
      expect(again.total).toBeCloseTo(0.15, 8);
      const rows = await usageRows(fixture.costDir);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ provider: "openai", cost: 0.15 });
      expect(JSON.stringify(rows)).not.toContain("NEVER_PERSIST_THIS_PROMPT");
    });

    it.each(["corrupt", "missing with existing logs"])("reports %s totals as unavailable without inventing zero spending", async mode => {
      const fixture = await setupTestEnvironment({ allTimeCost: 0.75 });
      const totalPath = path.join(fixture.costDir, "total.json");
      if (mode === "corrupt") await writeFile(totalPath, "{ invalid accounting totals }");
      else {
        await rename(totalPath, path.join(fixture.costDir, "total-before-loss.json"));
        await writeFile(path.join(fixture.costDir, "monthly-2026-12.jsonl"),
          JSON.stringify({ timestamp: "2026-12-01T00:00:00.000Z", cost: 0.75 }) + "\n");
      }
      const stats = await usageJson(fixture);
      expect(stats).toMatchObject({ today: null, month: null, total: null, accounting: { status: "unavailable" } });
      expect(stats.accounting.message).toBeTruthy();
      const human = await runUsageCli(fixture, []);
      expect(human.exitCode).toBe(0);
      expect(human.stdout).toContain("Accounting: unavailable");
      expect(human.stdout).toContain("Today:    unavailable");
      expect(human.stdout).toContain("All-time: unavailable");
      expect(human.stdout).not.toContain("$0.0000");
      if (mode === "corrupt") expect(await readFile(totalPath, "utf8")).toBe("{ invalid accounting totals }");
      else expect(await readdir(fixture.costDir)).not.toContain("total.json");
    });
  });

  describe("Error Handling", () => {
    it("handles corrupted cost file gracefully", async () => {
      const { home, costDir } = await setupTestEnvironment();
      const originalHome = process.env.HOME;

      // Overwrite with invalid JSON
      await writeFile(path.join(costDir, "total.json"), "{ invalid json }");

      try {
        process.env.HOME = home;

        const capture = captureConsole();
        try {
          await usageCommand({ json: true });
        } finally {
          capture.restore();
        }

        // Should not crash - may return zeros or error
        const output = capture.logs.join("\n") + capture.errors.join("\n");
        expect(output.length).toBeGreaterThan(0);
      } finally {
        process.env.HOME = originalHome;
      }
    });
  });
});
