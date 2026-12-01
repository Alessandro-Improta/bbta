// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probe } from "../../src/drivers/probe.ts";
import { initVault } from "../../src/vault/init.ts";
import { readReplay } from "../../src/replay/replay.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

/**
 * Mock BrowserDriver. Tests the probe orchestrator without requiring a real
 * Interceptor daemon — those are the behavioral-level tests run from a
 * separate CLI invocation.
 */
class MockDriver implements BrowserDriver {
  readonly name = "mock";
  installs = 0;
  opens: string[] = [];
  lastScreenshotPath: string | null = null;
  lastCorrelationId: string | null = null;

  async open(url: string): Promise<{ url: string; title: string | null }> {
    this.opens.push(url);
    return { url, title: "Mock Title" };
  }

  async installCapture(correlationId?: string): Promise<void> {
    this.installs += 1;
    this.lastCorrelationId = correlationId ?? null;
  }

  async readCapturedEvents(): Promise<CapturedEvents> {
    return {
      bookkeeping: {
        installedAt: "2026-05-20T15:00:00.000Z",
        correlationId: this.lastCorrelationId,
        errorCount: 0,
        warningCount: 0,
        uncaughtCount: 0,
      },
      errors: [],
      warnings: [],
      uncaught: [],
    };
  }

  async screenshot(savePath: string): Promise<string> {
    this.lastScreenshotPath = savePath;
    await Bun.write(savePath, new Uint8Array([137, 80, 78, 71]));
    return savePath;
  }

  async snapshot(screenshotPath: string): Promise<Snapshot> {
    const saved = await this.screenshot(screenshotPath);
    return {
      url: this.opens[this.opens.length - 1] ?? "",
      title: "Mock Title",
      capturedAt: "2026-05-20T15:00:00.500Z",
      domSummary: "<html><body>mock</body></html>",
      textSummary: "mock content",
      network: [],
      screenshotPath: saved,
    };
  }

  async act(_ref: Ref, _value?: string): Promise<ActResult> {
    return {};
  }

  async dispatchKey(_ref: Ref, _key: string): Promise<ActResult> {
    return {};
  }

  async observe(): Promise<Observation> {
    return {
      url: this.opens[this.opens.length - 1] ?? "",
      title: "Mock Title",
      capturedAt: "2026-05-20T15:00:00.500Z",
      domSummary: "<html><body>mock</body></html>",
      textSummary: "mock content",
      network: [],
    };
  }

  async eval(_script: string): Promise<string> {
    // M6: BrowserDriver.eval added. Mock returns a no-op success shape.
    return JSON.stringify({ ok: true, elementFound: true });
  }

  async close(): Promise<void> {
    /* no-op */
  }
}

describe("probe orchestrator", () => {
  test("writes valid replay artifact under Runs/<runId>/", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-probe-"));
    try {
      await initVault({ slug: "probetest", baseUrl: "https://example.com", home });
      const driver = new MockDriver();
      const outcome = await probe({
        url: "https://example.com",
        slug: "probetest",
        home,
        driver,
      });

      expect(outcome.runId).toMatch(/^probe-/);
      expect(outcome.errorCount).toBe(0);

      const runStat = await stat(outcome.runDir);
      expect(runStat.isDirectory()).toBe(true);

      const replay = await readReplay(outcome.replayPath);
      expect(replay.kind).toBe("probe");
      expect(replay.runId).toBe(outcome.runId);
      expect(replay.driver).toBe("mock");
      expect(replay.snapshot.url).toBe("https://example.com");
      expect(replay.snapshot.screenshotPath).toBe(outcome.screenshotPath);
      expect(replay.events.bookkeeping.correlationId).toBe(outcome.runId);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("each probe call gets a unique runId", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-probe-"));
    try {
      await initVault({ slug: "probetest2", baseUrl: "https://example.com", home });
      const driver = new MockDriver();
      const a = await probe({ url: "https://example.com/a", slug: "probetest2", home, driver });
      const b = await probe({ url: "https://example.com/b", slug: "probetest2", home, driver });
      expect(a.runId).not.toBe(b.runId);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("propagates correlationId through events", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-probe-"));
    try {
      await initVault({ slug: "probetest3", baseUrl: "https://example.com", home });
      const driver = new MockDriver();
      const outcome = await probe({
        url: "https://example.com",
        slug: "probetest3",
        home,
        driver,
        correlationId: "explicit-correlation",
      });
      const replay = await readReplay(outcome.replayPath);
      expect(replay.correlationId).toBe("explicit-correlation");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
