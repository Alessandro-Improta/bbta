// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { regress, detectDurationDrift } from "../../src/modes/regress.ts";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import * as flowRegistryAccessor from "../../src/vault/accessors/FlowRegistryAccessor.ts";
import * as runAccessor from "../../src/vault/accessors/RunAccessor.ts";
import { listDefects } from "../../src/oracles/index.ts";
import { VAULT_SCHEMA_VERSION } from "../../src/core/types.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

/** Mock driver that succeeds on every act/open and returns a fixed snapshot. */
class MockRegressDriver implements BrowserDriver {
  readonly name = "mock";
  public actCalls: Array<{ ref: string; value?: string }> = [];
  public openCalls: string[] = [];
  constructor(private readonly stepDelayMs: number = 5) {}

  async open(url: string): Promise<{ url: string; title: string | null }> {
    this.openCalls.push(url);
    await sleep(this.stepDelayMs);
    return { url, title: "Mock" };
  }
  async installCapture(): Promise<void> { /* no-op */ }
  async readCapturedEvents(): Promise<CapturedEvents> {
    return {
      bookkeeping: { installedAt: "2026-05-20T00:00:00.000Z", correlationId: null, errorCount: 0, warningCount: 0, uncaughtCount: 0 },
      errors: [],
      warnings: [],
      uncaught: [],
    };
  }
  async screenshot(savePath: string): Promise<string> {
    await Bun.write(savePath, new Uint8Array([137, 80, 78, 71]));
    return savePath;
  }
  async snapshot(screenshotPath: string): Promise<Snapshot> {
    await this.screenshot(screenshotPath);
    return {
      url: "https://test.local/dashboard",
      title: "Mock",
      capturedAt: new Date().toISOString(),
      domSummary: "[e1] button \"Submit\"",
      textSummary: "Submit",
      network: [],
      screenshotPath,
    };
  }
  async act(ref: Ref, value?: string): Promise<ActResult> {
    const call: { ref: string; value?: string } = { ref: ref as string };
    if (value !== undefined) call.value = value;
    this.actCalls.push(call);
    await sleep(this.stepDelayMs);
    return {};
  }
  async dispatchKey(_r: Ref, _k: string): Promise<ActResult> { return {}; }
  async observe(): Promise<Observation> {
    const snap = await this.snapshot("/tmp/x.png");
    const { screenshotPath: _drop, ...rest } = snap;
    return rest;
  }
  public evalCalls: string[] = [];
  async eval(script: string): Promise<string> {
    // M6: BrowserDriver.eval added. Regress's actBySelector calls this for
    // every non-navigate step. Mock records the script and returns success.
    this.evalCalls.push(script);
    await sleep(this.stepDelayMs);
    return JSON.stringify({ ok: true, elementFound: true });
  }
  async close(): Promise<void> { /* no-op */ }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("detectDurationDrift", () => {
  test("emits no-baseline anomaly when baseline absent", () => {
    const defects = detectDurationDrift({
      runId: "test-run-1",
      flow: { name: "checkout", createdAt: "2026-01-01T00:00:00Z", steps: [] },
      flowId: "checkout",
      flowDurationMs: 500,
      driftThreshold: 1.5,
      pageUrl: "https://test.local/",
    });
    expect(defects.length).toBe(1);
    expect(defects[0]?.oracle).toBe("no-baseline");
    expect(defects[0]?.severity).toBe("low");
  });

  test("emits no defects when within threshold", () => {
    const defects = detectDurationDrift({
      runId: "test-run-1",
      flow: { name: "checkout", createdAt: "2026-01-01T00:00:00Z", steps: [], baselineDuration: 1000 },
      flowId: "checkout",
      flowDurationMs: 1400,
      driftThreshold: 1.5,
      pageUrl: "https://test.local/",
    });
    expect(defects.length).toBe(0);
  });

  test("emits duration-drift defect when ratio >= threshold", () => {
    const defects = detectDurationDrift({
      runId: "test-run-1",
      flow: { name: "checkout", createdAt: "2026-01-01T00:00:00Z", steps: [], baselineDuration: 1000 },
      flowId: "checkout",
      flowDurationMs: 2500,
      driftThreshold: 1.5,
      pageUrl: "https://test.local/",
    });
    expect(defects.length).toBe(1);
    expect(defects[0]?.oracle).toBe("duration-drift");
    expect(defects[0]?.severity).toBe("medium");
    expect(defects[0]?.runId).toBe("test-run-1");
  });
});

describe("regress mode", () => {
  test("returns no-flows-approved when registry has no flows", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-regress-"));
    try {
      await initVault({ slug: "noflows", baseUrl: "https://test.local/", home });
      const driver = new MockRegressDriver();
      const outcome = await regress({ slug: "noflows", home, driver });
      expect(outcome.flowsRun).toBe(0);
      expect(outcome.stopReason).toBe("no-flows-approved");
      expect(outcome.defectsFound).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("runs every step in every approved flow and writes run.json summary", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-regress-"));
    try {
      await initVault({ slug: "happy", baseUrl: "https://test.local/", home });
      const paths = resolveVaultPaths("happy", { home });
      const registry = flowRegistryAccessor.emptyFlowRegistry();
      const withFlows = {
        ...registry,
        flows: {
          login: {
            name: "Login",
            createdAt: "2026-01-01T00:00:00.000Z",
            baselineDuration: 5000,
            steps: [
              { selector: "https://test.local/login", action: "navigate" as const },
              { selector: "input[name=email]", action: "fill" as const, value: "a@b.com" },
              { selector: "button[type=submit]", action: "click" as const },
            ],
          },
        },
      };
      await flowRegistryAccessor.write(paths.flowRegistry, withFlows);

      const driver = new MockRegressDriver(2);
      const outcome = await regress({ slug: "happy", home, driver });
      expect(outcome.flowsRun).toBe(1);
      expect(outcome.stepsExecuted).toBe(3);
      expect(outcome.stopReason).toBe("flows-complete");
      expect(driver.openCalls.length).toBe(1);
      // M6: regress now routes click/fill/submit through actBySelector (eval-based),
      // not driver.act(). evalCalls counts the resulting eval invocations.
      expect(driver.evalCalls.length).toBe(2);
      expect(driver.actCalls.length).toBe(0);
      // baselineDuration was 5000, real run was ~6ms — well under 1.5×, so no drift defect.
      expect(outcome.defectsFound).toBe(0);
      const summary = await runAccessor.read(outcome.runDir);
      expect(summary.mode).toBe("regress");
      expect(summary.runId).toBe(outcome.runId);
      expect(summary.flowsRun?.length).toBe(1);
      expect(summary.flowsRun?.[0]?.outcome).toBe("passed");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("emits duration-drift defect when flow runs slower than baseline * threshold", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-regress-"));
    try {
      await initVault({ slug: "slow", baseUrl: "https://test.local/", home });
      const paths = resolveVaultPaths("slow", { home });
      await flowRegistryAccessor.write(paths.flowRegistry, {
        version: VAULT_SCHEMA_VERSION,
        flows: {
          slowflow: {
            name: "Slow",
            createdAt: "2026-01-01T00:00:00.000Z",
            baselineDuration: 1,
            steps: [
              { selector: "https://test.local/slow", action: "navigate" as const },
              { selector: "button[type=submit]", action: "click" as const },
            ],
          },
        },
        pending: {},
      });

      const driver = new MockRegressDriver(10);
      const outcome = await regress({ slug: "slow", home, driver, driftThreshold: 1.5 });
      expect(outcome.flowsRun).toBe(1);
      const driftDefects = (await listDefects({ slug: "slow", home })).filter(
        (d) => d.oracle === "duration-drift",
      );
      expect(driftDefects.length).toBe(1);
      expect(driftDefects[0]?.runId).toBe(outcome.runId);
      expect(outcome.flowRecords[0]?.outcome).toBe("drifted");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("emits no-baseline anomaly when flow lacks baselineDuration", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-regress-"));
    try {
      await initVault({ slug: "nobase", baseUrl: "https://test.local/", home });
      const paths = resolveVaultPaths("nobase", { home });
      await flowRegistryAccessor.write(paths.flowRegistry, {
        version: VAULT_SCHEMA_VERSION,
        flows: {
          unbaselined: {
            name: "Unbaselined",
            createdAt: "2026-01-01T00:00:00.000Z",
            steps: [{ selector: "https://test.local/", action: "navigate" as const }],
          },
        },
        pending: {},
      });

      const driver = new MockRegressDriver();
      const outcome = await regress({ slug: "nobase", home, driver });
      const noBaseDefects = (await listDefects({ slug: "nobase", home })).filter(
        (d) => d.oracle === "no-baseline",
      );
      expect(noBaseDefects.length).toBe(1);
      expect(outcome.flowRecords[0]?.outcome).toBe("no-baseline");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
