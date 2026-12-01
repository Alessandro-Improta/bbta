// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explore } from "../../src/modes/explore.ts";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

/**
 * Iter 48 — end-to-end proof of the dom-shape-drift wiring (ISC-472).
 *
 * Drives the REAL explore pipeline twice over a shared temp vault. Between runs
 * the page's control count collapses (8 buttons → 1) at the same URL. This
 * exercises the same three things iter-47's wiring test does — structuredClone
 * de-aliasing, "current = only states observed THIS run", and the anomaly landing
 * in the DefectLog — for the aggregate count oracle rather than the identity diff.
 */

/** Build a flat Interceptor tree of N labeled buttons. */
function btnTree(n: number): string {
  return Array.from({ length: n }, (_v, i) => `[e${i}] button "Btn-${i}"`).join("\n");
}

/** Minimal single-tree mock driver (shape mirrors iter-47's wiring test). */
class MockDriver implements BrowserDriver {
  readonly name = "mock";
  private currentUrl = "";
  constructor(private readonly pages: Record<string, { title: string; tree: string }>) {}
  async open(url: string): Promise<{ url: string; title: string | null }> {
    this.currentUrl = url;
    return { url, title: this.pages[url]?.title ?? null };
  }
  async installCapture(): Promise<void> { /* no-op */ }
  async readCapturedEvents(): Promise<CapturedEvents> {
    return {
      bookkeeping: { installedAt: "2026-07-17T00:00:00.000Z", correlationId: null, errorCount: 0, warningCount: 0, uncaughtCount: 0 },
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
    const page = this.pages[this.currentUrl];
    return {
      url: this.currentUrl,
      title: page?.title ?? null,
      capturedAt: new Date().toISOString(),
      domSummary: page?.tree ?? "",
      textSummary: "",
      network: [],
      screenshotPath,
    };
  }
  async act(_r: Ref, _v?: string): Promise<ActResult> { return {}; }
  async dispatchKey(_r: Ref, _k: string): Promise<ActResult> { return {}; }
  async observe(): Promise<Observation> {
    const snap = await this.snapshot("/tmp/bbta-iter48-x.png");
    const { screenshotPath: _drop, ...rest } = snap;
    return rest;
  }
  async eval(_script: string): Promise<string> { return JSON.stringify({ ok: true }); }
  async close(): Promise<void> { /* no-op */ }
}

interface LoggedDefect {
  readonly oracle: string;
  readonly severity?: string;
  readonly url?: string;
  readonly message?: string;
}

async function readShapeDefects(defectLogPath: string): Promise<LoggedDefect[]> {
  const raw = await readFile(defectLogPath, "utf8").catch(() => "");
  return raw
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as LoggedDefect)
    .filter((d) => d.oracle === "dom-shape-drift");
}

describe("iter-48 dom-shape-drift wiring (ISC-472) — end-to-end over explore", () => {
  test("a page whose control count collapses between runs lands as a dom-shape-drift DefectLog entry", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-shape-"));
    try {
      await initVault({ slug: "shapeapp", baseUrl: "https://s.local/", home });

      // Run 1 — baseline: a toolbar of 8 buttons.
      await explore({
        slug: "shapeapp",
        home,
        driver: new MockDriver({ "https://s.local/": { title: "Board", tree: btnTree(8) } }),
        maxPages: 1,
        startUrl: "https://s.local/",
      });

      // Run 2 — a "deploy" collapsed the toolbar to 1 button. Same URL, different DOM.
      const out2 = await explore({
        slug: "shapeapp",
        home,
        driver: new MockDriver({ "https://s.local/": { title: "Board", tree: btnTree(1) } }),
        maxPages: 1,
        startUrl: "https://s.local/",
      });

      expect(out2.defectsFound).toBeGreaterThanOrEqual(1);

      const paths = resolveVaultPaths("shapeapp", { home });
      const drift = await readShapeDefects(paths.defectLog);
      expect(drift).toHaveLength(1);
      expect(drift[0]?.message).toContain("button 8→1");
      expect(drift[0]?.severity).toBe("low");
      expect(drift[0]?.url).toBe("https://s.local/");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a clean re-run with identical DOM produces NO dom-shape-drift defect", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-shape-clean-"));
    try {
      await initVault({ slug: "shapecleanapp", baseUrl: "https://s.local/", home });
      const pages = { "https://s.local/": { title: "Board", tree: btnTree(8) } };

      await explore({ slug: "shapecleanapp", home, driver: new MockDriver(pages), maxPages: 1, startUrl: "https://s.local/" });
      await explore({ slug: "shapecleanapp", home, driver: new MockDriver(pages), maxPages: 1, startUrl: "https://s.local/" });

      const paths = resolveVaultPaths("shapecleanapp", { home });
      const drift = await readShapeDefects(paths.defectLog);
      expect(drift).toHaveLength(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
