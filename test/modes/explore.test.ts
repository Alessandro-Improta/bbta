// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explore, extractLinks } from "../../src/modes/explore.ts";
import { hashState, normalizeUrl } from "../../src/modes/stateHash.ts";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import * as siteMap from "../../src/vault/accessors/SiteMapAccessor.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

describe("extractLinks", () => {
  test("pulls hrefs from Interceptor tree format and resolves relative URLs", () => {
    const tree = `[e1] link "Home" href="/"
[e2] link "About" href="/about"
[e3] link "Docs" href="https://docs.example.com"`;
    const links = extractLinks(tree, "https://example.com/page");
    expect(links).toContain("https://example.com/");
    expect(links).toContain("https://example.com/about");
    expect(links).toContain("https://docs.example.com/");
  });

  test("skips javascript:, mailto:, tel:, and hash links", () => {
    const tree = `[e1] link "X" href="javascript:void(0)"
[e2] link "M" href="mailto:a@b.com"
[e3] link "T" href="tel:5551234"
[e4] link "H" href="#section"
[e5] link "OK" href="/ok"`;
    const links = extractLinks(tree, "https://example.com/");
    expect(links).toEqual(["https://example.com/ok"]);
  });
});

describe("stateHash", () => {
  test("same URL+DOM → same hash; small changes → different hash", () => {
    const a = hashState("https://example.com/", "[e1] link Home");
    const b = hashState("https://example.com/", "[e1] link Home");
    const c = hashState("https://example.com/", "[e1] link Different");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  test("hash is exactly 16 hex chars", () => {
    const h = hashState("https://example.com/path", "<html>");
    expect(h.length).toBe(16);
    expect(h).toMatch(/^[0-9a-f]+$/);
  });

  test("normalizeUrl strips fragment, sorts query params", () => {
    expect(normalizeUrl("https://example.com/x#section")).toBe("https://example.com/x");
    expect(normalizeUrl("https://example.com/?b=2&a=1")).toBe("https://example.com/?a=1&b=2");
  });
});

/** Mock driver that returns a different snapshot per URL. */
class MockExploreDriver implements BrowserDriver {
  readonly name = "mock";
  private currentUrl: string = "";
  private installs = 0;
  constructor(private readonly pages: Record<string, { title: string; tree: string }>) {}

  async open(url: string): Promise<{ url: string; title: string | null }> {
    this.currentUrl = url;
    const page = this.pages[url];
    if (page === undefined) {
      return { url, title: null };
    }
    return { url, title: page.title };
  }
  async installCapture(): Promise<void> { this.installs += 1; }
  async readCapturedEvents(): Promise<CapturedEvents> {
    return {
      bookkeeping: { installedAt: "2026-05-20T15:00:00.000Z", correlationId: null, errorCount: 0, warningCount: 0, uncaughtCount: 0 },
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
    const snap = await this.snapshot("/tmp/x.png");
    const { screenshotPath: _drop, ...rest } = snap;
    return rest;
  }
  async eval(_script: string): Promise<string> {
    return JSON.stringify({ ok: true, elementFound: true });
  }
  async close(): Promise<void> { /* no-op */ }
}

describe("explore BFS loop", () => {
  test("discovers linked pages within same origin and stops at maxPages", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-explore-"));
    try {
      await initVault({ slug: "siteone", baseUrl: "https://test.local/", home });

      const pages: Record<string, { title: string; tree: string }> = {
        "https://test.local/": {
          title: "Home",
          tree: `[e1] link "About" href="/about"\n[e2] link "Docs" href="/docs"\n[e3] link "External" href="https://other.com/x"`,
        },
        "https://test.local/about": {
          title: "About",
          tree: `[e1] link "Home" href="/"`,
        },
        "https://test.local/docs": {
          title: "Docs",
          tree: `[e1] link "Home" href="/"`,
        },
      };
      const driver = new MockExploreDriver(pages);

      const outcome = await explore({
        slug: "siteone",
        home,
        driver,
        maxPages: 5,
        startUrl: "https://test.local/",
      });

      expect(outcome.pagesVisited).toBe(3);
      expect(outcome.statesDiscovered).toBe(3);
      expect(outcome.defectsFound).toBe(0);
      expect(outcome.stopReason).toBe("queue-empty");

      // SiteMap was updated with all three states
      const paths = resolveVaultPaths("siteone", { home });
      const map = await siteMap.read(paths.siteMap);
      expect(Object.keys(map.states).length).toBe(3);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("honors maxPages stop condition", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-explore-"));
    try {
      await initVault({ slug: "manypages", baseUrl: "https://test.local/", home });
      const pages: Record<string, { title: string; tree: string }> = {
        "https://test.local/": {
          title: "Home",
          tree: `[e1] link "A" href="/a"\n[e2] link "B" href="/b"\n[e3] link "C" href="/c"`,
        },
        "https://test.local/a": { title: "A", tree: "" },
        "https://test.local/b": { title: "B", tree: "" },
        "https://test.local/c": { title: "C", tree: "" },
      };
      const driver = new MockExploreDriver(pages);
      const outcome = await explore({
        slug: "manypages",
        home,
        driver,
        maxPages: 2,
        startUrl: "https://test.local/",
      });
      expect(outcome.pagesVisited).toBe(2);
      expect(outcome.stopReason).toBe("max-pages-reached");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("does not cross same-origin boundary", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-explore-"));
    try {
      await initVault({ slug: "sameorigin", baseUrl: "https://test.local/", home });
      const pages: Record<string, { title: string; tree: string }> = {
        "https://test.local/": {
          title: "Home",
          tree: `[e1] link "Ext" href="https://other.com/"\n[e2] link "Ext2" href="https://another.com/"`,
        },
      };
      const driver = new MockExploreDriver(pages);
      const outcome = await explore({
        slug: "sameorigin",
        home,
        driver,
        maxPages: 10,
        startUrl: "https://test.local/",
      });
      expect(outcome.pagesVisited).toBe(1);
      expect(outcome.stopReason).toBe("queue-empty");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
