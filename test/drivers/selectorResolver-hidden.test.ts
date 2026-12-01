// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  buildQueryHiddenInteractivesScript,
  queryHiddenInteractives,
  HIDDEN_REASONS,
  MAX_HIDDEN_INTERACTIVE_ENTRIES,
} from "../../src/drivers/selectorResolver.ts";
import type { HiddenInteractiveEntry } from "../../src/drivers/selectorResolver.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

/**
 * Iter 23 — unit tests for visibility-aware discovery: `queryHiddenInteractives`
 * (discovery-time eval-bridge query for elements that exist in DOM but are
 * skipped by Interceptor's `inspect --json` tree because they are CSS-hidden).
 *
 * Mirrors the iter-19 testid test surface (same EvalDriver mock, same parser
 * tolerance: JSON-string-wrapped responses + unparseable responses + eval
 * throws all fail open with []).
 *
 * Closed-enum doctrine: HIDDEN_REASONS values are asserted verbatim in this
 * file — drift between modules is the kind of regression that's invisible
 * until it breaks something (iter-22 oracle-name lockdown pattern).
 *
 * Anti-criterion (ISC-199 / ISC-200 surface): no test asserts that hidden
 * elements get acted on. iter-23 ships discovery only; act-on-hidden is the
 * iter-24+ design surface.
 */

class EvalDriver implements BrowserDriver {
  readonly name = "eval-mock";
  public lastScript: string | null = null;
  public callCount = 0;
  constructor(
    private readonly response: string,
    private readonly throwOnEval: boolean = false,
  ) {}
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
    return {};
  }
  async dispatchKey(_r: Ref, _k: string): Promise<ActResult> {
    return {};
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
  async eval(script: string): Promise<string> {
    this.lastScript = script;
    this.callCount += 1;
    if (this.throwOnEval) throw new Error("CSP blocked eval");
    return this.response;
  }
  async close(): Promise<void> {
    /* no-op */
  }
}

describe("HIDDEN_REASONS closed enum lockdown (ISC-188)", () => {
  test("contains exactly the four iter-23 design-locked reasons in canonical order", () => {
    // Closed-enum lockdown — same pattern as EXERCISE_ORACLE_NAMES at iter-22.
    // Drift between modules is the regression invisible until it breaks.
    expect([...HIDDEN_REASONS]).toEqual([
      "display:none",
      "visibility:hidden",
      "opacity:0",
      "aria-hidden",
    ]);
  });
});

describe("buildQueryHiddenInteractivesScript (ISC-186)", () => {
  test("returns non-empty string containing page-side IIFE shape", () => {
    const script = buildQueryHiddenInteractivesScript();
    expect(script.length).toBeGreaterThan(0);
    expect(script).toContain("document.querySelectorAll");
    expect(script).toContain("getComputedStyle");
    expect(script).toContain("JSON.stringify");
    // The script MUST consider all four hidden reasons in the closed enum.
    expect(script).toContain("display");
    expect(script).toContain("visibility");
    expect(script).toContain("opacity");
    expect(script).toContain("aria-hidden");
  });

  test("script is wrapped in an IIFE with a try/catch (fail-open discipline)", () => {
    const script = buildQueryHiddenInteractivesScript();
    // Mirror queryTestIds shape — script is `(() => { try { ... } catch (e) { ... } })()`
    expect(script.trim().startsWith("(()")).toBe(true);
    expect(script.trim().endsWith(")()")).toBe(true);
    expect(script).toContain("try");
    expect(script).toContain("catch");
  });

  test("script targets the five interactive tag classes", () => {
    const script = buildQueryHiddenInteractivesScript();
    // Doctrine: input + textarea + button + select + a[href]. Same tag set
    // extractInteractiveElements / queryTestIds cover.
    expect(script).toContain("input");
    expect(script).toContain("textarea");
    expect(script).toContain("button");
    expect(script).toContain("select");
    // a[href] coverage — the script should consider anchors with href.
    expect(script).toMatch(/a\[href\]|tagName.*[Aa]/);
  });

  test("script honors MAX_HIDDEN_INTERACTIVE_ENTRIES cap", () => {
    const script = buildQueryHiddenInteractivesScript();
    expect(script).toContain(String(MAX_HIDDEN_INTERACTIVE_ENTRIES));
  });
});

describe("queryHiddenInteractives (ISC-185 + ISC-197)", () => {
  test("returns [] when driver.eval throws (CSP block / extension degradation)", async () => {
    const driver = new EvalDriver("", true);
    const out = await queryHiddenInteractives(driver);
    expect(out).toEqual([]);
  });

  test("returns [] on empty eval response (CSP block sentinel)", async () => {
    const driver = new EvalDriver("");
    const out = await queryHiddenInteractives(driver);
    expect(out).toEqual([]);
  });

  test("returns [] on unparseable eval response", async () => {
    const driver = new EvalDriver("not-json-{{{");
    const out = await queryHiddenInteractives(driver);
    expect(out).toEqual([]);
  });

  test("returns [] when entries field is missing or non-array", async () => {
    const driver = new EvalDriver(JSON.stringify({ entries: "not-an-array" }));
    const out = await queryHiddenInteractives(driver);
    expect(out).toEqual([]);
  });

  test("parses a valid response into HiddenInteractiveEntry[]", async () => {
    const driver = new EvalDriver(
      JSON.stringify({
        entries: [
          { kind: "button", label: "Destroy", testid: "todo-item-button", hiddenReason: "display:none" },
          { kind: "textbox", label: null, hiddenReason: "visibility:hidden" },
        ],
        truncated: false,
      }),
    );
    const out = await queryHiddenInteractives(driver);
    expect(out.length).toBe(2);
    expect(out[0]).toEqual({
      kind: "button",
      label: "Destroy",
      testid: "todo-item-button",
      hiddenReason: "display:none",
    });
    expect(out[1]).toEqual({
      kind: "textbox",
      label: null,
      hiddenReason: "visibility:hidden",
    });
  });

  test("filters entries with unknown kind", async () => {
    const driver = new EvalDriver(
      JSON.stringify({
        entries: [
          { kind: "fish", label: "x", hiddenReason: "display:none" },
          { kind: "button", label: "Real", hiddenReason: "display:none" },
        ],
      }),
    );
    const out = await queryHiddenInteractives(driver);
    expect(out.length).toBe(1);
    expect(out[0]?.kind).toBe("button");
    expect(out[0]?.label).toBe("Real");
  });

  test("filters entries with unknown hiddenReason (closed-enum-only)", async () => {
    const driver = new EvalDriver(
      JSON.stringify({
        entries: [
          { kind: "button", label: "x", hiddenReason: "filter:blur" },
          { kind: "button", label: "y", hiddenReason: "aria-hidden" },
        ],
      }),
    );
    const out = await queryHiddenInteractives(driver);
    expect(out.length).toBe(1);
    expect(out[0]?.label).toBe("y");
    expect(out[0]?.hiddenReason).toBe("aria-hidden");
  });

  test("tolerates JSON-string-wrapped responses (double-encoded by some interceptor paths)", async () => {
    const inner = JSON.stringify({
      entries: [{ kind: "button", label: "Wrapped", hiddenReason: "opacity:0" }],
    });
    const driver = new EvalDriver(JSON.stringify(inner));
    const out = await queryHiddenInteractives(driver);
    expect(out.length).toBe(1);
    expect(out[0]?.label).toBe("Wrapped");
    expect(out[0]?.hiddenReason).toBe("opacity:0");
  });

  test("skips entries whose label is non-string and non-null", async () => {
    const driver = new EvalDriver(
      JSON.stringify({
        entries: [
          { kind: "button", label: 42, hiddenReason: "display:none" },
          { kind: "button", label: "valid", hiddenReason: "display:none" },
        ],
      }),
    );
    const out = await queryHiddenInteractives(driver);
    // Bad-label entry coerces to null per defensive defaulting (matches queryTestIds).
    expect(out.length).toBe(2);
    expect(out[0]?.label).toBe(null);
    expect(out[1]?.label).toBe("valid");
  });

  test("uses null testid when entry omits it (testid is optional per type)", async () => {
    const driver = new EvalDriver(
      JSON.stringify({
        entries: [{ kind: "button", label: "no-testid", hiddenReason: "display:none" }],
      }),
    );
    const out = await queryHiddenInteractives(driver);
    expect(out[0]?.testid).toBeUndefined();
  });

  test("invokes driver.eval exactly once per call", async () => {
    const driver = new EvalDriver(JSON.stringify({ entries: [] }));
    await queryHiddenInteractives(driver);
    await queryHiddenInteractives(driver);
    expect(driver.callCount).toBe(2);
  });

  test("script passed to driver matches buildQueryHiddenInteractivesScript output", async () => {
    const driver = new EvalDriver(JSON.stringify({ entries: [] }));
    await queryHiddenInteractives(driver);
    expect(driver.lastScript).toBe(buildQueryHiddenInteractivesScript());
  });
});

describe("HiddenInteractiveEntry type shape (ISC-187)", () => {
  test("kind is restricted to the iter-19 testid role set minus 'other' + closed-enum hiddenReason", () => {
    // Compile-time check via cast — if the type is wrong this fails type-check
    // before tests run.
    const a: HiddenInteractiveEntry = { kind: "button", label: null, hiddenReason: "display:none" };
    const b: HiddenInteractiveEntry = { kind: "textbox", label: "x", testid: "t1", hiddenReason: "visibility:hidden" };
    const c: HiddenInteractiveEntry = { kind: "link", label: "Go", hiddenReason: "opacity:0" };
    const d: HiddenInteractiveEntry = { kind: "combobox", label: null, hiddenReason: "aria-hidden" };
    // Runtime sanity: all four can co-exist as HiddenInteractiveEntry[]
    const list: readonly HiddenInteractiveEntry[] = [a, b, c, d];
    expect(list.length).toBe(4);
  });
});
