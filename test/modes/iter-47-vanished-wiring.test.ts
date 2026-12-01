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
 * Iter 47 — end-to-end proof of the selector-vanished wiring (ISC-462).
 *
 * Drives the REAL explore pipeline twice over a shared temp vault. Between runs a
 * button is removed at the same URL. This exercises three things the pure-function
 * unit tests cannot: (1) the structuredClone de-aliasing of the baseline (without it
 * the in-place state mutation would blank the diff), (2) the "current = only states
 * observed THIS run" fix (the written SiteMap accumulates old hashes, so a naive diff
 * against it is inert), and (3) the anomaly actually landing in the DefectLog.
 */

/** Minimal single-tree mock driver (shape mirrors test/modes/explore.test.ts). */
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
    const snap = await this.snapshot("/tmp/bbta-iter47-x.png");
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

async function readVanishedDefects(defectLogPath: string): Promise<LoggedDefect[]> {
  const raw = await readFile(defectLogPath, "utf8").catch(() => "");
  return raw
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as LoggedDefect)
    .filter((d) => d.oracle === "selector-vanished");
}

describe("iter-47 selector-vanished wiring (ISC-462) — end-to-end over explore", () => {
  test("a button removed between runs at the same URL lands as a selector-vanished DefectLog entry", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-vanish-"));
    try {
      await initVault({ slug: "vanishapp", baseUrl: "https://v.local/", home });

      // Run 1 — baseline: the editor page has Save + Cancel.
      await explore({
        slug: "vanishapp",
        home,
        driver: new MockDriver({ "https://v.local/": { title: "Editor", tree: `[e1] button "Save"\n[e2] button "Cancel"` } }),
        maxPages: 1,
        startUrl: "https://v.local/",
      });

      // Run 2 — a "deploy" removed Save. Same URL, different DOM ⇒ different state-hash.
      const out2 = await explore({
        slug: "vanishapp",
        home,
        driver: new MockDriver({ "https://v.local/": { title: "Editor", tree: `[e2] button "Cancel"` } }),
        maxPages: 1,
        startUrl: "https://v.local/",
      });

      expect(out2.defectsFound).toBeGreaterThanOrEqual(1);

      const paths = resolveVaultPaths("vanishapp", { home });
      const vanished = await readVanishedDefects(paths.defectLog);
      expect(vanished).toHaveLength(1);
      expect(vanished[0]?.message).toContain("button::Save");
      expect(vanished[0]?.severity).toBe("medium");
      expect(vanished[0]?.url).toBe("https://v.local/");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a clean re-run with identical DOM produces NO selector-vanished defect", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-vanish-clean-"));
    try {
      await initVault({ slug: "cleanapp", baseUrl: "https://v.local/", home });
      const pages = { "https://v.local/": { title: "Editor", tree: `[e1] button "Save"` } };

      await explore({ slug: "cleanapp", home, driver: new MockDriver(pages), maxPages: 1, startUrl: "https://v.local/" });
      await explore({ slug: "cleanapp", home, driver: new MockDriver(pages), maxPages: 1, startUrl: "https://v.local/" });

      const paths = resolveVaultPaths("cleanapp", { home });
      const vanished = await readVanishedDefects(paths.defectLog);
      expect(vanished).toHaveLength(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
