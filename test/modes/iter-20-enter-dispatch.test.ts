// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  shouldDispatchEnterByAttributes,
  enclosingFormHasSubmit,
  exerciseElement,
} from "../../src/modes/exercise.ts";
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
 * Iter 20 — unit tests for textbox Enter-commit primitive.
 *
 * Surface under test:
 *   - shouldDispatchEnterByAttributes — pure 3-guard attribute filter (D2)
 *   - enclosingFormHasSubmit — eval-bridge 4th guard (D3)
 *   - exerciseElement dispatchKey wiring on textbox outcome=ok (D4)
 *   - exerciseElement enterDispatched persistence on attempt (D5)
 *
 * Advisor commitment-boundary call locked:
 *   - Q1 — 4 guards (3 attribute + 1 form-submit eval-bridge); multi-field
 *     form premature-submit is the dominant real-world harm class.
 *   - Q2 — D10 round-trip serializer test ships in iter-20 (closes the
 *     persistence-strip bug class for all future field additions).
 *   - Risk #1 — isTrusted ceiling on `--keys`: probed in iter-15-act-probe.
 *   - Risk #3 — extended cursor window (not sub-attempt) — iter-20 decision.
 *
 * D7 (post-Enter SPA re-discovery) and D11 (real-world TodoMVC chain) are
 * EXPLICITLY DEFERRED to iter-21 per iter-20 Decisions (budget reality +
 * scope discipline: re-discovery applies to every act, not just Enter, and
 * deserves its own iter).
 */

// ============================================================================
// Helper: configurable mock driver with call recording + eval response control
// ============================================================================

interface MockOpts {
  readonly evalResponse?: string;
  readonly dispatchKeyThrows?: boolean;
}

function makeMockDriver(opts?: MockOpts): {
  driver: BrowserDriver;
  calls: Array<{ kind: "act" | "dispatchKey"; ref: string; value?: string; key?: string }>;
  evalScripts: string[];
} {
  const calls: Array<{ kind: "act" | "dispatchKey"; ref: string; value?: string; key?: string }> = [];
  const evalScripts: string[] = [];
  const evalResponse = opts?.evalResponse ?? '"false"';
  const dispatchKeyThrows = opts?.dispatchKeyThrows ?? false;

  const driver: BrowserDriver = {
    name: "mock",
    async open(url: string) { return { url, title: null }; },
    async installCapture() { /* no-op */ },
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
    },
    async screenshot(p: string) { return p; },
    async snapshot(p: string): Promise<Snapshot> {
      return { url: "", title: null, capturedAt: "1970-01-01T00:00:00.000Z", domSummary: "", textSummary: "", network: [], screenshotPath: p };
    },
    async act(ref: Ref, value?: string): Promise<ActResult> {
      const c: { kind: "act"; ref: string; value?: string } = { kind: "act", ref: ref as string };
      if (value !== undefined) c.value = value;
      calls.push(c);
      return {};
    },
    async dispatchKey(ref: Ref, key: string): Promise<ActResult> {
      if (dispatchKeyThrows) throw new Error("mock dispatchKey threw");
      calls.push({ kind: "dispatchKey", ref: ref as string, key });
      return {};
    },
    async observe(): Promise<Observation> {
      return { url: "", title: null, capturedAt: "1970-01-01T00:00:00.000Z", domSummary: "", textSummary: "", network: [] };
    },
    async eval(script: string): Promise<string> {
      evalScripts.push(script);
      return evalResponse;
    },
    async close() { /* no-op */ },
  };
  return { driver, calls, evalScripts };
}

// ============================================================================
// D2: shouldDispatchEnterByAttributes — pure 3-guard attribute filter
// ============================================================================

describe("shouldDispatchEnterByAttributes — pure 3-guard attribute filter (iter-20 D2)", () => {
  const textbox = (attrs: Record<string, string>): DiscoveredElement => ({
    ref: "e1",
    kind: "textbox",
    label: "Field",
    attributes: attrs,
  });

  test("plain textbox (no excluded attrs) → true", () => {
    expect(shouldDispatchEnterByAttributes(textbox({ type: "text" }))).toBe(true);
  });

  test("aria-multiline=true (textarea) → false", () => {
    expect(shouldDispatchEnterByAttributes(textbox({ "aria-multiline": "true" }))).toBe(false);
  });

  test("role=searchbox → false", () => {
    expect(shouldDispatchEnterByAttributes(textbox({ "role": "searchbox" }))).toBe(false);
  });

  test("type=search → false", () => {
    expect(shouldDispatchEnterByAttributes(textbox({ "type": "search" }))).toBe(false);
  });

  test("aria-multiline=false (non-textarea explicit) → true", () => {
    expect(shouldDispatchEnterByAttributes(textbox({ "aria-multiline": "false" }))).toBe(true);
  });

  test("button kind → false (Enter dispatch never applies to buttons)", () => {
    const btn: DiscoveredElement = { ref: "e2", kind: "button", label: "Add", attributes: {} };
    expect(shouldDispatchEnterByAttributes(btn)).toBe(false);
  });

  test("link kind → false", () => {
    const link: DiscoveredElement = { ref: "e3", kind: "link", label: "Home", attributes: { href: "/" } };
    expect(shouldDispatchEnterByAttributes(link)).toBe(false);
  });

  test("combobox kind → false", () => {
    const cb: DiscoveredElement = { ref: "e4", kind: "combobox", label: "Country", attributes: {} };
    expect(shouldDispatchEnterByAttributes(cb)).toBe(false);
  });
});

// ============================================================================
// D3: enclosingFormHasSubmit — eval-bridge 4th guard
// ============================================================================

describe("enclosingFormHasSubmit — eval-bridge 4th guard (iter-20 D3)", () => {
  const tb = (label: string | null): DiscoveredElement => ({
    ref: "e1",
    kind: "textbox",
    label,
    attributes: { type: "text" },
  });

  test("eval returns 'true' (form has submit sibling) → true", async () => {
    const { driver, evalScripts } = makeMockDriver({ evalResponse: '"true"' });
    expect(await enclosingFormHasSubmit(driver, tb("Email"))).toBe(true);
    expect(evalScripts.length).toBe(1);
    expect(evalScripts[0]).toContain('"Email"');
    expect(evalScripts[0]).toContain('querySelectorAll');
    expect(evalScripts[0]).toContain('closest');
  });

  test("eval returns 'false' (no submit sibling OR no match) → false", async () => {
    const { driver } = makeMockDriver({ evalResponse: '"false"' });
    expect(await enclosingFormHasSubmit(driver, tb("Task"))).toBe(false);
  });

  test("eval returns unquoted 'true' (raw string variant) → true", async () => {
    const { driver } = makeMockDriver({ evalResponse: "true" });
    expect(await enclosingFormHasSubmit(driver, tb("Email"))).toBe(true);
  });

  test("eval throws (CSP block) → false (fail-open)", async () => {
    const driver: BrowserDriver = {
      ...makeMockDriver().driver,
      async eval() { throw new Error("CSP blocked"); },
    };
    expect(await enclosingFormHasSubmit(driver, tb("Field"))).toBe(false);
  });

  test("textbox with null label → false without calling eval (no key to match)", async () => {
    const { driver, evalScripts } = makeMockDriver({ evalResponse: '"true"' });
    expect(await enclosingFormHasSubmit(driver, tb(null))).toBe(false);
    expect(evalScripts.length).toBe(0);
  });

  test("textbox with empty label → false without calling eval", async () => {
    const { driver, evalScripts } = makeMockDriver({ evalResponse: '"true"' });
    expect(await enclosingFormHasSubmit(driver, tb(""))).toBe(false);
    expect(evalScripts.length).toBe(0);
  });

  test("non-textbox kind → false without calling eval", async () => {
    const { driver, evalScripts } = makeMockDriver({ evalResponse: '"true"' });
    const btn: DiscoveredElement = { ref: "e2", kind: "button", label: "Submit", attributes: {} };
    expect(await enclosingFormHasSubmit(driver, btn)).toBe(false);
    expect(evalScripts.length).toBe(0);
  });

  test("eval-bridge IIFE escapes label via JSON.stringify (injection-safety)", async () => {
    const { driver, evalScripts } = makeMockDriver({ evalResponse: '"false"' });
    await enclosingFormHasSubmit(driver, tb('"); alert("xss"); //'));
    expect(evalScripts.length).toBe(1);
    // The injected payload appears inside JSON-escaped quotes, NOT as raw JS
    expect(evalScripts[0]).toContain('"\\"); alert(\\"xss\\"); //"');
  });
});

// ============================================================================
// D4: exerciseElement Enter dispatch wiring (integration of D2 + D3)
// ============================================================================

describe("exerciseElement — Enter dispatch wiring on textbox attempts (iter-20 D4)", () => {
  const plainTextbox: DiscoveredElement = {
    ref: "e1",
    kind: "textbox",
    label: "Task",
    attributes: { type: "text" },
  };

  test("plain textbox, eval=false (no submit guard) → dispatchKey fires, enterDispatched=true", async () => {
    const { driver, calls } = makeMockDriver({ evalResponse: '"false"' });
    const attempt = await exerciseElement(driver, plainTextbox, "hello");
    expect(attempt.outcome).toBe("ok");
    expect(attempt.enterDispatched).toBe(true);
    expect(calls.length).toBe(2);
    expect(calls[0]).toEqual({ kind: "act", ref: "e1", value: "hello" });
    expect(calls[1]).toEqual({ kind: "dispatchKey", ref: "e1", key: "Enter" });
  });

  test("textbox with type=search → enterDispatched=false, no dispatchKey call", async () => {
    const { driver, calls } = makeMockDriver({ evalResponse: '"false"' });
    const searchBox: DiscoveredElement = { ref: "e1", kind: "textbox", label: "Search", attributes: { type: "search" } };
    const attempt = await exerciseElement(driver, searchBox, "query");
    expect(attempt.outcome).toBe("ok");
    expect(attempt.enterDispatched).toBe(false);
    expect(calls.length).toBe(1);
    expect(calls[0]).toEqual({ kind: "act", ref: "e1", value: "query" });
  });

  test("textbox with role=searchbox → enterDispatched=false", async () => {
    const { driver, calls } = makeMockDriver({ evalResponse: '"false"' });
    const sb: DiscoveredElement = { ref: "e1", kind: "textbox", label: "Search", attributes: { "role": "searchbox" } };
    const attempt = await exerciseElement(driver, sb, "q");
    expect(attempt.enterDispatched).toBe(false);
    expect(calls.length).toBe(1);
  });

  test("textbox with aria-multiline=true (textarea) → enterDispatched=false", async () => {
    const { driver, calls } = makeMockDriver({ evalResponse: '"false"' });
    const ta: DiscoveredElement = { ref: "e1", kind: "textbox", label: "Notes", attributes: { "aria-multiline": "true" } };
    const attempt = await exerciseElement(driver, ta, "multi\nline");
    expect(attempt.enterDispatched).toBe(false);
    expect(calls.length).toBe(1);
  });

  test("textbox where eval returns 'true' (form has submit sibling) → enterDispatched=false (4th guard fires)", async () => {
    const { driver, calls } = makeMockDriver({ evalResponse: '"true"' });
    const attempt = await exerciseElement(driver, plainTextbox, "hello");
    expect(attempt.outcome).toBe("ok");
    expect(attempt.enterDispatched).toBe(false);
    expect(calls.length).toBe(1);
    expect(calls[0]).toEqual({ kind: "act", ref: "e1", value: "hello" });
  });

  test("dispatchKey throws → enterDispatched=false but outcome stays 'ok' (type-fill succeeded)", async () => {
    const { driver, calls } = makeMockDriver({ evalResponse: '"false"', dispatchKeyThrows: true });
    const attempt = await exerciseElement(driver, plainTextbox, "hello");
    expect(attempt.outcome).toBe("ok");
    expect(attempt.enterDispatched).toBe(false);
    // act was called; dispatchKey was attempted but threw before push
    expect(calls.length).toBe(1);
    expect(calls[0]).toEqual({ kind: "act", ref: "e1", value: "hello" });
  });

  test("button attempt → enterDispatched is absent (only textbox-kind carries the field)", async () => {
    const { driver } = makeMockDriver({ evalResponse: '"false"' });
    const btn: DiscoveredElement = { ref: "e2", kind: "button", label: "Add", attributes: {} };
    const attempt = await exerciseElement(driver, btn, undefined);
    expect(attempt.enterDispatched).toBeUndefined();
  });
});
