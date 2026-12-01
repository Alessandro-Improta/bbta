// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { EXERCISE_OUTCOMES, exerciseElement } from "../../src/modes/exercise.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 23 — unit tests for the exercise-loop short-circuit on hidden elements.
 *
 * Two structural invariants under test:
 *   ISC-193 — EXERCISE_OUTCOMES closed enum extended 7→8 with "hiddenSkipped".
 *             Asserted verbatim against the canonical array to catch drift.
 *   ISC-200 — Anti: when an element has visibility="hidden", the exercise loop
 *             MUST NOT invoke driver.act() / driver.dispatchKey() / driver.eval()
 *             on it. The returned ExerciseAttempt has outcome="hiddenSkipped"
 *             and oracleResults with all verdicts="n/a".
 *
 * NoActDriver — tripwire driver that throws if act/dispatchKey/eval are ever
 * called. If the short-circuit ever regresses, the test fails loudly at the
 * exact call site.
 */

class NoActDriver implements BrowserDriver {
  readonly name = "no-act-tripwire";
  async open(url: string): Promise<{ url: string; title: string | null }> {
    return { url, title: null };
  }
  async installCapture(): Promise<void> {
    /* no-op */
  }
  async readCapturedEvents(): Promise<CapturedEvents> {
    return {
      bookkeeping: {
        installedAt: "1970-01-01T00:00:00.000Z",
        correlationId: null,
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
    return savePath;
  }
  async snapshot(screenshotPath: string): Promise<Snapshot> {
    return {
      url: "",
      title: null,
      capturedAt: "1970-01-01T00:00:00.000Z",
      domSummary: "",
      textSummary: "",
      network: [],
      screenshotPath,
    };
  }
  async act(_r: Ref): Promise<ActResult> {
    throw new Error("ISC-200 violation: driver.act called on a hidden element");
  }
  async dispatchKey(_r: Ref, _k: string): Promise<ActResult> {
    throw new Error("ISC-200 violation: driver.dispatchKey called on a hidden element");
  }
  async observe(): Promise<Observation> {
    return {
      url: "",
      title: null,
      capturedAt: "1970-01-01T00:00:00.000Z",
      domSummary: "",
      textSummary: "",
      network: [],
    };
  }
  async eval(_script: string): Promise<string> {
    throw new Error("ISC-200 violation: driver.eval called on a hidden element");
  }
  async close(): Promise<void> {
    /* no-op */
  }
}

describe("EXERCISE_OUTCOMES closed-enum extension (ISC-193)", () => {
  test("contains exactly eight outcomes in canonical order with hiddenSkipped last", () => {
    // Closed-enum lockdown matching iter-22 EXERCISE_ORACLE_NAMES pattern.
    expect([...EXERCISE_OUTCOMES]).toEqual([
      "ok",
      "staleRef",
      "filterRejected",
      "actError",
      "unsupportedKind",
      "navigationAbort",
      "timeoutExceeded",
      "hiddenSkipped",
    ]);
  });
});

describe("exerciseElement short-circuit on visibility=hidden (ISC-200)", () => {
  test("hidden button → outcome='hiddenSkipped' AND driver.act never called", async () => {
    const driver = new NoActDriver();
    const hiddenButton: DiscoveredElement = {
      ref: "h0",
      kind: "button",
      label: "Destroy",
      attributes: { "data-testid": "todo-item-button" },
      visibility: "hidden",
      hiddenReason: "display:none",
    };
    const attempt = await exerciseElement(driver, hiddenButton, undefined, "run-id-1", { settleDelayMs: 0 });
    expect(attempt.outcome).toBe("hiddenSkipped");
    expect(attempt.elementId).toBe("button::Destroy");
    expect(attempt.kind).toBe("button");
    expect(attempt.runId).toBe("run-id-1");
    expect(attempt.attemptStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(attempt.attemptEndedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test("hidden textbox → outcome='hiddenSkipped' AND driver.act/dispatchKey/eval never called", async () => {
    const driver = new NoActDriver();
    const hiddenTextbox: DiscoveredElement = {
      ref: "h0",
      kind: "textbox",
      label: "Hidden Search",
      attributes: {},
      visibility: "hidden",
      hiddenReason: "visibility:hidden",
    };
    const attempt = await exerciseElement(driver, hiddenTextbox, "some-value", undefined, { settleDelayMs: 0 });
    expect(attempt.outcome).toBe("hiddenSkipped");
    // Critical anti-criterion check: act/dispatchKey were NOT called.
    // NoActDriver would have thrown if they had been — we got here cleanly.
  });

  test("hidden link → outcome='hiddenSkipped' (the kind=link short-circuit at line 469 is bypassed by the hidden check appearing earlier)", async () => {
    const driver = new NoActDriver();
    const hiddenLink: DiscoveredElement = {
      ref: "h0",
      kind: "link",
      label: "Hidden Link",
      attributes: { href: "/somewhere" },
      visibility: "hidden",
      hiddenReason: "opacity:0",
    };
    const attempt = await exerciseElement(driver, hiddenLink, undefined, undefined, { settleDelayMs: 0 });
    expect(attempt.outcome).toBe("hiddenSkipped");
  });

  test("hidden combobox → outcome='hiddenSkipped' (preempts the unsupportedKind path for visible combobox)", async () => {
    const driver = new NoActDriver();
    const hiddenCombobox: DiscoveredElement = {
      ref: "h0",
      kind: "combobox",
      label: "Hidden Select",
      attributes: {},
      visibility: "hidden",
      hiddenReason: "aria-hidden",
    };
    const attempt = await exerciseElement(driver, hiddenCombobox, undefined, undefined, { settleDelayMs: 0 });
    expect(attempt.outcome).toBe("hiddenSkipped");
  });

  test("oracleResults present on hiddenSkipped attempt with all verdicts='n/a'", async () => {
    const driver = new NoActDriver();
    const hiddenButton: DiscoveredElement = {
      ref: "h0",
      kind: "button",
      label: "Destroy",
      attributes: {},
      visibility: "hidden",
      hiddenReason: "display:none",
    };
    const attempt = await exerciseElement(driver, hiddenButton, undefined, undefined, { settleDelayMs: 0 });
    // Every oracle returns n/a — the act path didn't run, so no oracle can fire ok/violation.
    expect(attempt.oracleResults.length).toBeGreaterThan(0);
    for (const r of attempt.oracleResults) {
      expect(r.verdict).toBe("n/a");
    }
  });

  test("visibility='visible' explicit value does NOT trigger the short-circuit", async () => {
    // Use a driver that returns a successful act so the visible path completes.
    // We just need to confirm the short-circuit is NOT taken — the actual
    // outcome on a visible element can be anything other than hiddenSkipped.
    class VisibleOkDriver extends NoActDriver {
      override act(): Promise<ActResult> {
        return Promise.resolve({});
      }
      override dispatchKey(): Promise<ActResult> {
        return Promise.resolve({});
      }
    }
    const driver = new VisibleOkDriver();
    const visibleButton: DiscoveredElement = {
      ref: "e3",
      kind: "button",
      label: "Submit",
      attributes: {},
      visibility: "visible",
    };
    const attempt = await exerciseElement(driver, visibleButton, undefined, undefined, { settleDelayMs: 0 });
    expect(attempt.outcome).not.toBe("hiddenSkipped");
  });

  test("absent visibility (undefined) does NOT trigger the short-circuit (backcompat)", async () => {
    class VisibleOkDriver extends NoActDriver {
      override act(): Promise<ActResult> {
        return Promise.resolve({});
      }
      override dispatchKey(): Promise<ActResult> {
        return Promise.resolve({});
      }
    }
    const driver = new VisibleOkDriver();
    const noVizField: DiscoveredElement = {
      ref: "e4",
      kind: "button",
      label: "Cancel",
      attributes: {},
    };
    const attempt = await exerciseElement(driver, noVizField, undefined, undefined, { settleDelayMs: 0 });
    expect(attempt.outcome).not.toBe("hiddenSkipped");
  });
});
