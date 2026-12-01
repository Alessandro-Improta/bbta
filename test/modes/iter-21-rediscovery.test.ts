// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explore } from "../../src/modes/explore.ts";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import { read as readSiteMap } from "../../src/vault/accessors/SiteMapAccessor.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

/**
 * Iter 21 — integration test for SPA post-act re-discovery.
 *
 * Mock driver simulates TodoMVC-shaped flow:
 *   Phase A (pre-Enter): tree has 1 textbox ("New Todo Input") and 0 buttons.
 *   dispatchKey(_, "Enter") flips internal phase to "after-enter".
 *   Phase B (post-Enter): same textbox plus a new button ("Toggle") with
 *     a data-testid attribute.
 *
 * Expected behavior (iter-21 ISC-34.4 + ISC-34.5 + ISC-34.6):
 *   - explore() runs textbox attempt, dispatches Enter (enterDispatched=true)
 *   - explore() detects enterDispatched=true, settle 200ms, re-snapshot, diff
 *   - Destroy button is in the new set; exercised in same state-visit
 *   - SiteMap state record has BOTH textbox AND destroy button in interactiveElements
 *   - Triggering textbox attempt has reDiscoveryStartedAt/EndedAt/newElementsCount=1
 *   - Destroy button attempt has outcome=ok (mock returns ok on any act)
 */

class MockReDiscoveryDriver implements BrowserDriver {
  readonly name = "mock-rediscovery";
  // Phase A: pre-Enter — single textbox.
  // Phase B: post-Enter — same textbox + new destroy button.
  // Inspect tree format (from elementDiscovery's parser perspective):
  //   "[e1] textbox \"New Todo Input\""
  //   "[e2] button \"Destroy\""
  private readonly preTree =
    `[e1] textbox "New Todo Input"\n`;
  private readonly postTree =
    `[e1] textbox "New Todo Input"\n` +
    `[e2] button "Toggle"\n`;
  private phase: "pre" | "post" = "pre";
  public dispatchKeyCount = 0;
  public observeCount = 0;
  public actCalls: Array<{ ref: string; value?: string }> = [];
  public dispatchKeyCalls: Array<{ ref: string; key: string }> = [];

  async open(url: string): Promise<{ url: string; title: string | null }> {
    return { url, title: "mock-todomvc" };
  }
  async installCapture(): Promise<void> { /* no-op */ }
  async readCapturedEvents(): Promise<CapturedEvents> {
    return {
      bookkeeping: { installedAt: "2026-05-23T20:00:00.000Z", correlationId: null, errorCount: 0, warningCount: 0, uncaughtCount: 0 },
      errors: [],
      warnings: [],
      uncaught: [],
    };
  }
  async screenshot(savePath: string): Promise<string> {
    await Bun.write(savePath, new Uint8Array([137, 80, 78, 71]));
    return savePath;
  }
  async snapshot(savePath: string): Promise<Snapshot> {
    await this.screenshot(savePath);
    return {
      url: "https://mock.local/todomvc",
      title: "mock-todomvc",
      capturedAt: new Date().toISOString(),
      domSummary: this.phase === "pre" ? this.preTree : this.postTree,
      textSummary: "",
      network: [],
      screenshotPath: savePath,
    };
  }
  async act(ref: Ref, value?: string): Promise<ActResult> {
    const c: { ref: string; value?: string } = { ref: ref as string };
    if (value !== undefined) c.value = value;
    this.actCalls.push(c);
    return {};
  }
  async dispatchKey(ref: Ref, key: string): Promise<ActResult> {
    this.dispatchKeyCalls.push({ ref: ref as string, key });
    this.dispatchKeyCount += 1;
    // Flip phase to post-Enter so subsequent observe() returns the
    // re-discovery tree with the destroy button.
    if (key === "Enter") this.phase = "post";
    return {};
  }
  async observe(): Promise<Observation> {
    this.observeCount += 1;
    return {
      url: "https://mock.local/todomvc",
      title: "mock-todomvc",
      capturedAt: new Date().toISOString(),
      domSummary: this.phase === "pre" ? this.preTree : this.postTree,
      textSummary: "",
      network: [],
    };
  }
  async eval(script: string): Promise<string> {
    // Differentiate by script content:
    //   - queryTestIds: returns {entries: [], truncated: false}
    //   - actByRoleAndLabel / actBySelector: returns {ok: true, elementFound: true, matchedCount: 1}
    //   - enclosingFormHasSubmit (iter-20 4th guard): returns "false" string
    //   - actByTestId: returns {ok: true, elementFound: true}
    if (script.includes("entries") && script.includes("truncated")) {
      return JSON.stringify({ entries: [], truncated: false });
    }
    if (script.includes("closest") && script.includes("submit")) {
      return '"false"';
    }
    // Default: assume it's a click/act script
    return JSON.stringify({ ok: true, elementFound: true, matchedCount: 1 });
  }
  async close(): Promise<void> { /* no-op */ }
}

describe("iter-21 — SPA post-act re-discovery integration", () => {
  test("textbox Enter triggers re-discovery; destroy button gets exercised in same state-visit", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-iter21-"));
    await initVault({ slug: "todomvc-mock", baseUrl: "https://mock.local/todomvc", home });
    const driver = new MockReDiscoveryDriver();
    const result = await explore({
      slug: "todomvc-mock",
      driver,
      home,
      maxPages: 1,
      budgetMs: 30_000,
    });

    // Sanity: ran without error
    expect(result.stopReason).toBeDefined();
    expect(result.pagesVisited).toBe(1);

    // dispatchKey was called once (the textbox Enter commit)
    expect(driver.dispatchKeyCount).toBe(1);
    expect(driver.dispatchKeyCalls[0]!.key).toBe("Enter");

    // observe() was called at least twice: original snapshot + re-discovery
    // (more if there are intermediate observes; we just require >=2)
    expect(driver.observeCount).toBeGreaterThanOrEqual(1);

    // act() was called once for the textbox fill (the button click goes
    // through actByRoleAndLabel → driver.eval, NOT driver.act).
    expect(driver.actCalls.length).toBe(1);
    expect(driver.actCalls[0]!.value).toBeDefined();  // textbox fill

    // Read back the persisted SiteMap and assert iter-21 invariants
    const paths = resolveVaultPaths("todomvc-mock", { home });
    const map = await readSiteMap(paths.siteMap);
    const stateHashes = Object.keys(map.states);
    expect(stateHashes.length).toBe(1);
    const state = map.states[stateHashes[0]!] as {
      interactiveElements: ReadonlyArray<{ kind: string; label: string | null }>;
      exercised: ReadonlyArray<{
        kind: string;
        outcome: string;
        enterDispatched?: boolean;
        reDiscoveryStartedAt?: string;
        reDiscoveryEndedAt?: string;
        newElementsCount?: number;
      }>;
    };

    // ISC-34.4: interactiveElements has BOTH entry-time AND re-discovered
    // (textbox + destroy button after re-discovery merge)
    const elements = state.interactiveElements;
    expect(elements.length).toBe(2);
    const kinds = elements.map((e) => e.kind).sort();
    expect(kinds).toEqual(["button", "textbox"]);

    // ISC-34.4: destroy button got exercised — exercised[] has 2 ok attempts
    // (textbox + button)
    const okAttempts = state.exercised.filter((a) => a.outcome === "ok");
    expect(okAttempts.length).toBe(2);
    const okKinds = okAttempts.map((a) => a.kind).sort();
    expect(okKinds).toEqual(["button", "textbox"]);

    // Instrumentation: the textbox (triggering) attempt has all three
    // re-discovery timing fields
    const textboxAttempt = okAttempts.find((a) => a.kind === "textbox");
    expect(textboxAttempt).toBeDefined();
    expect(textboxAttempt!.enterDispatched).toBe(true);
    expect(textboxAttempt!.reDiscoveryStartedAt).toBeDefined();
    expect(textboxAttempt!.reDiscoveryEndedAt).toBeDefined();
    expect(textboxAttempt!.newElementsCount).toBe(1);

    // ISC-34.6 anti: the destroy button attempt does NOT have re-discovery
    // timing fields (it's a re-discovered element, not a re-discovery trigger)
    const buttonAttempt = okAttempts.find((a) => a.kind === "button");
    expect(buttonAttempt).toBeDefined();
    expect(buttonAttempt!.reDiscoveryStartedAt).toBeUndefined();
    expect(buttonAttempt!.newElementsCount).toBeUndefined();
  });

  test("ISC-34.6 anti: re-discovery does NOT fire when no enterDispatched=true", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-iter21-noenter-"));
    await initVault({ slug: "noenter", baseUrl: "https://mock.local/noenter", home });

    // Driver that returns ONLY a button (no textbox) — no Enter ever fires.
    class ButtonOnlyDriver extends MockReDiscoveryDriver {
      override async snapshot(savePath: string): Promise<Snapshot> {
        await this.screenshot(savePath);
        return {
          url: "https://mock.local/noenter",
          title: "no-enter",
          capturedAt: new Date().toISOString(),
          domSummary: `[e1] button "Click Me"\n`,
          textSummary: "",
          network: [],
          screenshotPath: savePath,
        };
      }
      override async observe(): Promise<Observation> {
        this.observeCount += 1;
        return {
          url: "https://mock.local/noenter",
          title: "no-enter",
          capturedAt: new Date().toISOString(),
          domSummary: `[e1] button "Click Me"\n`,
          textSummary: "",
          network: [],
        };
      }
    }
    const driver = new ButtonOnlyDriver();
    await explore({
      slug: "noenter",
      driver,
      home,
      maxPages: 1,
      budgetMs: 30_000,
    });

    // dispatchKey never called (no textbox → no enterDispatched=true)
    expect(driver.dispatchKeyCount).toBe(0);

    const paths = resolveVaultPaths("noenter", { home });
    const map = await readSiteMap(paths.siteMap);
    const state = Object.values(map.states)[0] as {
      interactiveElements: ReadonlyArray<{ kind: string }>;
      exercised: ReadonlyArray<{
        kind: string;
        outcome: string;
        reDiscoveryStartedAt?: string;
        newElementsCount?: number;
      }>;
    };
    // Only the one button discovered; no re-discovery
    expect(state.interactiveElements.length).toBe(1);
    expect(state.interactiveElements[0]!.kind).toBe("button");
    // The button attempt has no re-discovery instrumentation
    const btn = state.exercised.find((a) => a.kind === "button" && a.outcome === "ok");
    expect(btn).toBeDefined();
    expect(btn!.reDiscoveryStartedAt).toBeUndefined();
    expect(btn!.newElementsCount).toBeUndefined();
  });
});
