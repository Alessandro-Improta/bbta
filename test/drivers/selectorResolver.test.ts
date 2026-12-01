// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { actBySelector, buildActScript, parseActResult } from "../../src/drivers/selectorResolver.ts";
import type {
  ActResult,
  BrowserDriver,
  CapturedEvents,
  Observation,
  Ref,
  Snapshot,
} from "../../src/drivers/BrowserDriver.ts";

class EvalDriver implements BrowserDriver {
  readonly name = "eval-mock";
  public lastScript: string | null = null;
  constructor(private readonly response: string, private readonly throwOnEval: boolean = false) {}
  async open(url: string): Promise<{ url: string; title: string | null }> { return { url, title: null }; }
  async installCapture(): Promise<void> { /* no-op */ }
  async readCapturedEvents(): Promise<CapturedEvents> {
    return {
      bookkeeping: { installedAt: "1970-01-01T00:00:00.000Z", correlationId: null, errorCount: 0, warningCount: 0, uncaughtCount: 0 },
      errors: [], warnings: [], uncaught: [],
    };
  }
  async screenshot(savePath: string): Promise<string> { return savePath; }
  async snapshot(screenshotPath: string): Promise<Snapshot> {
    return { url: "", title: null, capturedAt: "1970-01-01T00:00:00.000Z", domSummary: "", textSummary: "", network: [], screenshotPath };
  }
  async act(_r: Ref): Promise<ActResult> { return {}; }
  async dispatchKey(_r: Ref, _k: string): Promise<ActResult> { return {}; }
  async observe(): Promise<Observation> {
    return { url: "", title: null, capturedAt: "1970-01-01T00:00:00.000Z", domSummary: "", textSummary: "", network: [] };
  }
  async eval(script: string): Promise<string> {
    this.lastScript = script;
    if (this.throwOnEval) throw new Error("CSP blocked eval");
    return this.response;
  }
  async close(): Promise<void> { /* no-op */ }
}

describe("buildActScript", () => {
  test("click script embeds selector and uses document.querySelector", () => {
    const s = buildActScript("button.add", "click");
    expect(s).toContain('document.querySelector("button.add")');
    expect(s).toContain("el.click();");
    // Click and fill branches share one script (runtime-gated); both code
    // paths are textually present. We assert the SELECTED branch runs at
    // runtime by checking the action discriminator.
    expect(s).toContain('"click" === "click"');
  });

  test("fill script sets value and dispatches input + change events", () => {
    const s = buildActScript("input[name=email]", "fill", "a@b.test");
    expect(s).toContain('document.querySelector("input[name=email]")');
    expect(s).toContain('var v = "a@b.test"');
    expect(s).toContain("el.value = v");
    expect(s).toContain('new Event("input"');
    expect(s).toContain('new Event("change"');
  });

  test("submit script tries form.submit() then dispatches submit event fallback", () => {
    const s = buildActScript("form#login", "submit");
    expect(s).toContain("el.submit()");
    expect(s).toContain('new Event("submit"');
  });

  test("script is single-expression IIFE returning JSON.stringify(...)", () => {
    const s = buildActScript("a", "click");
    expect(s.startsWith("(() =>")).toBe(true);
    expect(s.endsWith(")()")).toBe(true);
    expect(s).toContain("JSON.stringify");
  });

  test("selector with embedded quotes is JSON-escaped (no eval injection)", () => {
    const s = buildActScript('button[data-x="hello"]', "click");
    // The embedded quotes must be escaped in the resulting script.
    expect(s).toContain('"button[data-x=\\"hello\\"]"');
  });
});

describe("parseActResult", () => {
  test("parses ok=true response", () => {
    const r = parseActResult(JSON.stringify({ ok: true, elementFound: true, newUrl: "https://x" }));
    expect(r.ok).toBe(true);
    expect(r.elementFound).toBe(true);
    expect(r.newUrl).toBe("https://x");
  });

  test("parses ok=false with error message", () => {
    const r = parseActResult(JSON.stringify({ ok: false, elementFound: false, error: "no element matched selector" }));
    expect(r.ok).toBe(false);
    expect(r.elementFound).toBe(false);
    expect(r.error).toContain("no element matched");
  });

  test("returns ok=false on empty response (CSP block proxy)", () => {
    const r = parseActResult("");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("CSP");
  });

  test("returns ok=false on unparseable garbage", () => {
    const r = parseActResult("this is not json at all { ");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("unparseable");
  });

  test("tolerates JSON-wrapped responses (string of stringified JSON)", () => {
    const inner = JSON.stringify({ ok: true, elementFound: true });
    const wrapped = JSON.stringify(inner);
    const r = parseActResult(wrapped);
    expect(r.ok).toBe(true);
  });
});

describe("actBySelector integration", () => {
  test("happy path — driver.eval is called once with the action script", async () => {
    const driver = new EvalDriver(JSON.stringify({ ok: true, elementFound: true, newUrl: "https://after" }));
    const r = await actBySelector(driver, "button.add", "click");
    expect(r.ok).toBe(true);
    expect(r.newUrl).toBe("https://after");
    expect(driver.lastScript).not.toBeNull();
    expect(driver.lastScript).toContain("button.add");
  });

  test("returns ok=false when driver.eval throws (CSP / daemon down)", async () => {
    const driver = new EvalDriver("", true);
    const r = await actBySelector(driver, "button.add", "click");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("CSP");
  });

  test("returns ok=false when the page reports element not found", async () => {
    const driver = new EvalDriver(JSON.stringify({ ok: false, elementFound: false, error: "no element matched selector" }));
    const r = await actBySelector(driver, "button.nope", "click");
    expect(r.ok).toBe(false);
    expect(r.elementFound).toBe(false);
  });

  test("fill action passes substituted value through to the script", async () => {
    const driver = new EvalDriver(JSON.stringify({ ok: true, elementFound: true }));
    await actBySelector(driver, "input[name=email]", "fill", "alice@bbta.test");
    expect(driver.lastScript).toContain('"alice@bbta.test"');
  });
});
