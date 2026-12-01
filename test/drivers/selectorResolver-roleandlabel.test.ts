// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  actByRoleAndLabel,
  buildRoleAndLabelScript,
} from "../../src/drivers/selectorResolver.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

/**
 * Iter 17 — unit tests for `actByRoleAndLabel`.
 *
 * Encodes T2 (ambiguous-label), T3 (no-match), T4 (eval-injection-safety),
 * T5 (length-cap-rejection) from the iter-17 test plan locked in ISA M8
 * iter 16.5. T1 (positive-control) and T9 (coverage-floor) run against the
 * real example app in `test/iter-17-role-label.test.ts`.
 *
 * EvalDriver mock pattern carried from `test/drivers/selectorResolver.test.ts`.
 */

class EvalDriver implements BrowserDriver {
  readonly name = "eval-mock";
  public lastScript: string | null = null;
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
    if (this.throwOnEval) throw new Error("CSP blocked eval");
    return this.response;
  }
  async close(): Promise<void> {
    /* no-op */
  }
}

describe("actByRoleAndLabel — input validation (no eval call)", () => {
  test("T5 length-cap: label > 256 chars returns input-too-long without calling eval", async () => {
    const driver = new EvalDriver("unused");
    const result = await actByRoleAndLabel(driver, "button", "A".repeat(257), "click");
    expect(result.ok).toBe(false);
    expect(result.elementFound).toBe(false);
    expect(result.errorKind).toBe("input-too-long");
    expect(result.matchedCount).toBe(0);
    expect(driver.lastScript).toBeNull();
  });

  test("T5 length-cap: value > 4096 chars returns input-too-long without calling eval", async () => {
    const driver = new EvalDriver("unused");
    const result = await actByRoleAndLabel(
      driver,
      "textbox",
      "Email",
      "fill",
      "x".repeat(4097),
    );
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("input-too-long");
    expect(driver.lastScript).toBeNull();
  });

  test("T4 eval-injection: </script> in label returns unsafe-input without calling eval", async () => {
    const driver = new EvalDriver("unused");
    const result = await actByRoleAndLabel(
      driver,
      "button",
      "Add</script><script>window.PWNED=true</script>",
      "click",
    );
    expect(result.ok).toBe(false);
    expect(result.elementFound).toBe(false);
    expect(result.errorKind).toBe("unsafe-input");
    expect(driver.lastScript).toBeNull();
  });

  test("T4 eval-injection: null byte in label returns unsafe-input", async () => {
    const driver = new EvalDriver("unused");
    const result = await actByRoleAndLabel(driver, "button", "Add\x00After", "click");
    expect(result.errorKind).toBe("unsafe-input");
    expect(driver.lastScript).toBeNull();
  });

  test("T4 eval-injection: control char in label returns unsafe-input", async () => {
    const driver = new EvalDriver("unused");
    const result = await actByRoleAndLabel(driver, "button", "Add\x07Bell", "click");
    expect(result.errorKind).toBe("unsafe-input");
    expect(driver.lastScript).toBeNull();
  });

  test("T4 eval-injection: </SCRIPT> uppercase variant returns unsafe-input (case-insensitive)", async () => {
    const driver = new EvalDriver("unused");
    const result = await actByRoleAndLabel(driver, "button", "Add</SCRIPT>", "click");
    expect(result.errorKind).toBe("unsafe-input");
    expect(driver.lastScript).toBeNull();
  });

  test("empty label returns no-match without calling eval", async () => {
    const driver = new EvalDriver("unused");
    const result = await actByRoleAndLabel(driver, "button", "", "click");
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("no-match");
    expect(driver.lastScript).toBeNull();
  });
});

describe("actByRoleAndLabel — eval round-trip semantics", () => {
  test("T2 ambiguous-label: 2 matches returns ambiguous with matchedCount=2", async () => {
    const driver = new EvalDriver(
      JSON.stringify({ ok: false, elementFound: false, matchedCount: 2 }),
    );
    const result = await actByRoleAndLabel(driver, "button", "Submit", "click");
    expect(result.ok).toBe(false);
    expect(result.elementFound).toBe(false);
    expect(result.errorKind).toBe("ambiguous");
    expect(result.matchedCount).toBe(2);
    expect(result.error).toContain("ambiguous");
    expect(result.error).toContain("2");
  });

  test("T3 no-match: 0 matches returns no-match with matchedCount=0", async () => {
    const driver = new EvalDriver(
      JSON.stringify({ ok: false, elementFound: false, matchedCount: 0 }),
    );
    const result = await actByRoleAndLabel(driver, "button", "Nonexistent", "click");
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("no-match");
    expect(result.matchedCount).toBe(0);
    expect(result.error).toContain("no element matched");
  });

  test("exactly 1 match returns ok with matchedCount=1", async () => {
    const driver = new EvalDriver(
      JSON.stringify({ ok: true, elementFound: true, matchedCount: 1 }),
    );
    const result = await actByRoleAndLabel(driver, "button", "Add", "click");
    expect(result.ok).toBe(true);
    expect(result.elementFound).toBe(true);
    expect(result.matchedCount).toBe(1);
    expect(result.errorKind).toBeUndefined();
  });

  test("eval throws (CSP block) returns eval-failed", async () => {
    const driver = new EvalDriver("", true);
    const result = await actByRoleAndLabel(driver, "button", "Add", "click");
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("eval-failed");
    expect(result.error).toContain("CSP blocked eval");
  });

  test("newUrl propagates from eval response", async () => {
    const driver = new EvalDriver(
      JSON.stringify({
        ok: true,
        elementFound: true,
        matchedCount: 1,
        newUrl: "https://example.test/next",
      }),
    );
    const result = await actByRoleAndLabel(driver, "button", "Next", "click");
    expect(result.ok).toBe(true);
    expect(result.newUrl).toBe("https://example.test/next");
  });

  test("textbox + fill action embeds value safely (JSON.stringify, not concatenation)", async () => {
    const driver = new EvalDriver(
      JSON.stringify({ ok: true, elementFound: true, matchedCount: 1 }),
    );
    await actByRoleAndLabel(driver, "textbox", "Email", "fill", 'a"b\\c');
    expect(driver.lastScript).not.toBeNull();
    expect(driver.lastScript).toContain('"a\\"b\\\\c"');
  });
});

describe("buildRoleAndLabelScript", () => {
  test("script embeds role tag-query, label as JSON literal, and counts matches", () => {
    const s = buildRoleAndLabelScript("button", "Add", "click");
    expect(s).toContain('"button"');
    expect(s).toContain('"Add"');
    expect(s).toContain("matchedCount");
    expect(s).toContain("textContent");
    expect(s).toContain("trim()");
  });

  test("textbox role maps to multiple selectors (input + textarea)", () => {
    const s = buildRoleAndLabelScript("textbox", "Email", "fill", "a@b.test");
    expect(s).toContain("input");
    expect(s).toContain("textarea");
  });

  test("script returns ambiguous shape when matches > 1 (runtime branch present)", () => {
    const s = buildRoleAndLabelScript("button", "Submit", "click");
    expect(s).toContain("matchedCount");
    expect(s).toContain("> 1");
  });
});
