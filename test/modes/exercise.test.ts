// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  exerciseElement,
  planExercise,
  isElementDeniedByPolicy,
  valueForTextbox,
  EXERCISE_OUTCOMES,
  type ExerciseAttempt,
  type ExerciseOutcome,
} from "../../src/modes/exercise.ts";
import { EXERCISE_ORACLE_NAMES } from "../../src/modes/exerciseOracles.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";
import type { BrowserDriver, Ref, ActResult, Snapshot, Observation, CapturedEvents } from "../../src/drivers/BrowserDriver.ts";
import { asRef } from "../../src/drivers/BrowserDriver.ts";

/**
 * Mock driver records every act() call. Used to assert the exercise loop
 * routes opaque refs and values through the BrowserDriver interface as
 * specified, without spinning up real Interceptor.
 */
interface ActCall {
  readonly ref: string;
  readonly value: string | undefined;
}

/**
 * Iter 17: per-call eval response. Mock simulates actByRoleAndLabel by
 * inspecting incoming eval scripts and replaying the configured response
 * for each call. Default: `{ok:true, elementFound:true, matchedCount:1}` so
 * button clicks succeed by default; override per-call for failure cases.
 */
type EvalResponse = { readonly ok: boolean; readonly elementFound: boolean; readonly matchedCount: number; readonly newUrl?: string; readonly error?: string };

function makeMockDriver(opts?: {
  readonly actResultPerCall?: ReadonlyArray<ActResult | Error>;
  readonly actDelayMs?: number;
  readonly eventCountsPerRead?: ReadonlyArray<number>;
  /** Iter 17: response from driver.eval per call (for actByRoleAndLabel routing on buttons). */
  readonly evalResultPerCall?: ReadonlyArray<EvalResponse | Error>;
  /** Iter 17: delay applied to eval calls — mirrors actDelayMs for the new path. */
  readonly evalDelayMs?: number;
}): {
  driver: BrowserDriver;
  calls: ActCall[];
  evalScripts: string[];
} {
  const calls: ActCall[] = [];
  const evalScripts: string[] = [];
  const results = opts?.actResultPerCall ?? [];
  const evalResults = opts?.evalResultPerCall ?? [];
  const eventCounts = opts?.eventCountsPerRead ?? [];
  const actDelayMs = opts?.actDelayMs ?? 0;
  const evalDelayMs = opts?.evalDelayMs ?? 0;
  let callIndex = 0;
  let evalIndex = 0;
  let readIndex = 0;
  const driver: BrowserDriver = {
    name: "mock",
    async open() { return { url: "http://mock/", title: "mock" }; },
    async installCapture() { /* no-op */ },
    async readCapturedEvents(): Promise<CapturedEvents> {
      const count = eventCounts[readIndex] ?? 0;
      readIndex += 1;
      return {
        bookkeeping: { installedAt: "1970-01-01T00:00:00.000Z", correlationId: null, errorCount: count, warningCount: 0, uncaughtCount: 0 },
        errors: [],
        warnings: [],
        uncaught: [],
      };
    },
    async screenshot(path: string) { return path; },
    async snapshot(path: string): Promise<Snapshot> {
      return { url: "http://mock/", title: null, capturedAt: "1970-01-01T00:00:00.000Z", domSummary: "", textSummary: "", network: [], screenshotPath: path };
    },
    async act(ref: Ref, value?: string): Promise<ActResult> {
      calls.push({ ref: ref as string, value });
      const r = results[callIndex];
      callIndex += 1;
      if (actDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, actDelayMs));
      }
      if (r instanceof Error) throw r;
      return r ?? {};
    },
    async dispatchKey(ref: Ref, key: string): Promise<ActResult> {
      calls.push({ ref: ref as string, value: `__keys:${key}` });
      return {};
    },
    async observe(): Promise<Observation> {
      return { url: "http://mock/", title: null, capturedAt: "1970-01-01T00:00:00.000Z", domSummary: "", textSummary: "", network: [] };
    },
    async eval(script: string): Promise<string> {
      evalScripts.push(script);
      const r = evalResults[evalIndex];
      evalIndex += 1;
      if (evalDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, evalDelayMs));
      }
      if (r instanceof Error) throw r;
      const resp: EvalResponse = r ?? { ok: true, elementFound: true, matchedCount: 1 };
      return JSON.stringify(resp);
    },
    async close() { /* no-op */ },
  };
  return { driver, calls, evalScripts };
}

const POLICY_DEFAULT = { denyKeywordPatterns: ["delete", "remove", "cancel", "deactivate"], denyAriaLabelPatterns: ["delete", "remove"] } as const;

describe("EXERCISE_OUTCOMES — closed enum (Advisor iter-12 caveat 1 + iter-13 step 2; iter-23 extends 7→8)", () => {
  test("contains the eight locked outcome categories (iter-23 adds hiddenSkipped)", () => {
    expect(new Set(EXERCISE_OUTCOMES)).toEqual(
      new Set([
        "ok",
        "staleRef",
        "filterRejected",
        "actError",
        "unsupportedKind",
        "navigationAbort",
        "timeoutExceeded",
        // iter-23: visibility-aware discovery short-circuit
        "hiddenSkipped",
      ] satisfies ExerciseOutcome[]),
    );
  });
});

describe("valueForTextbox — type-aware substitution with per-element seed", () => {
  test("type=email produces an auto-email value tagged for the run", () => {
    const v = valueForTextbox(
      { ref: "e1", kind: "textbox", label: null, attributes: { type: "email" } },
      "run-abc",
      0,
    );
    expect(v).toMatch(/^bbta-test-/);
    expect(v).toContain("@");
  });

  test("type=text produces a faker text value (non-empty, no @)", () => {
    const v = valueForTextbox(
      { ref: "e1", kind: "textbox", label: "Task", attributes: { type: "text" } },
      "run-abc",
      0,
    );
    expect(v.length).toBeGreaterThan(0);
    expect(v).not.toContain("@");
  });

  test("different seq values produce different values (Advisor caveat 2: per-element seed)", () => {
    const a = valueForTextbox(
      { ref: "e1", kind: "textbox", label: null, attributes: { type: "email" } },
      "run-abc",
      0,
    );
    const b = valueForTextbox(
      { ref: "e2", kind: "textbox", label: null, attributes: { type: "email" } },
      "run-abc",
      1,
    );
    expect(a).not.toBe(b);
  });

  test("same runId + same seq produces same value (deterministic)", () => {
    const a = valueForTextbox(
      { ref: "e1", kind: "textbox", label: null, attributes: { type: "text" } },
      "run-abc",
      3,
    );
    const b = valueForTextbox(
      { ref: "e1", kind: "textbox", label: null, attributes: { type: "text" } },
      "run-abc",
      3,
    );
    expect(a).toBe(b);
  });

  test("unknown type falls back to text-short", () => {
    const v = valueForTextbox(
      { ref: "e1", kind: "textbox", label: null, attributes: { type: "tel" } },
      "run-abc",
      0,
    );
    expect(v.length).toBeGreaterThan(0);
  });
});

describe("isElementDeniedByPolicy — keyword and aria-label denial", () => {
  test("denies button matching denyKeywordPatterns by label", () => {
    const denied = isElementDeniedByPolicy(
      { ref: "e1", kind: "button", label: "Delete Account", attributes: {} },
      POLICY_DEFAULT,
    );
    expect(denied).toBe(true);
  });

  test("denies element matching denyAriaLabelPatterns", () => {
    const denied = isElementDeniedByPolicy(
      { ref: "e1", kind: "button", label: "X", attributes: { "aria-label": "Remove item" } },
      POLICY_DEFAULT,
    );
    expect(denied).toBe(true);
  });

  test("allows benign labels (Add, Save, Submit)", () => {
    for (const label of ["Add", "Save", "Submit", "Sign In"]) {
      const denied = isElementDeniedByPolicy(
        { ref: "e1", kind: "button", label, attributes: {} },
        POLICY_DEFAULT,
      );
      expect({ label, denied }).toEqual({ label, denied: false });
    }
  });

  test("matches are case-insensitive", () => {
    const denied = isElementDeniedByPolicy(
      { ref: "e1", kind: "button", label: "DELETE", attributes: {} },
      POLICY_DEFAULT,
    );
    expect(denied).toBe(true);
  });
});

describe("planExercise — orders fills before clicks (Advisor caveat 1)", () => {
  test("textboxes first, then buttons, in original discovery order within each kind", () => {
    const elements: DiscoveredElement[] = [
      { ref: "e1", kind: "button", label: "Add", attributes: {} },
      { ref: "e2", kind: "textbox", label: "Task", attributes: { type: "text" } },
      { ref: "e3", kind: "button", label: "Clear All", attributes: {} },
      { ref: "e4", kind: "textbox", label: null, attributes: { type: "email" } },
    ];
    const planned = planExercise(elements, POLICY_DEFAULT);
    expect(planned.map((p) => p.ref)).toEqual(["e2", "e4", "e1", "e3"]);
  });

  test("filterRejected elements are dropped from the plan, NOT carried as attempts", () => {
    // Plan returns ONLY exerciseable elements. The Explore loop records
    // filterRejected attempts separately so the rejection is visible in
    // the SiteMap state entry.
    const elements: DiscoveredElement[] = [
      { ref: "e1", kind: "button", label: "Delete", attributes: {} },
      { ref: "e2", kind: "button", label: "Add", attributes: {} },
    ];
    const planned = planExercise(elements, POLICY_DEFAULT);
    expect(planned.map((p) => p.ref)).toEqual(["e2"]);
  });

  test("unsupported kinds (link, combobox) skipped at planning time", () => {
    const elements: DiscoveredElement[] = [
      { ref: "e1", kind: "link", label: "About", attributes: { href: "/about" } },
      { ref: "e2", kind: "combobox", label: "Country", attributes: {} },
      { ref: "e3", kind: "button", label: "OK", attributes: {} },
    ];
    const planned = planExercise(elements, POLICY_DEFAULT);
    expect(planned.map((p) => p.ref)).toEqual(["e3"]);
  });
});

describe("exerciseElement — single-element execution against mock driver", () => {
  test("button click routes through driver.eval (actByRoleAndLabel) and produces selectorProvenance=role-and-label (iter 17)", async () => {
    const { driver, calls, evalScripts } = makeMockDriver();
    const attempt = await exerciseElement(driver, {
      ref: "e3",
      kind: "button",
      label: "Add",
      attributes: {},
    }, undefined);
    expect(attempt.outcome).toBe("ok");
    expect(attempt.selectorProvenance).toBe("role-and-label");
    // Iter 17: button clicks NO LONGER use driver.act — they route through
    // driver.eval(actByRoleAndLabel script). The opaque ref is bypassed in
    // favor of role+label resolution because `interceptor act <ref>` is a
    // no-op for click semantics (iter-15 finding).
    expect(calls.length).toBe(0);
    expect(evalScripts.length).toBe(1);
    expect(evalScripts[0]).toContain('"button"');
    expect(evalScripts[0]).toContain('"Add"');
  });

  test("textbox fill routes through driver.act(ref, value) then dispatches Enter (iter 20)", async () => {
    const { driver, calls } = makeMockDriver();
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "textbox",
      label: "Task",
      attributes: { type: "text" },
    }, "hello world");
    expect(attempt.outcome).toBe("ok");
    expect(attempt.valueUsed).toBe("hello world");
    // Iter 20: textbox act = type-fill + Enter dispatch (no aria-multiline,
    // no role=searchbox, no type=search; mock driver returns "false" from
    // enclosingFormHasSubmit eval since the mock has no DOM — fail-open
    // semantics ALLOW dispatch on eval-unable, but the mock returns the
    // default eval response which isn't "true", so guard returns false →
    // Enter dispatches). Two calls: type-fill then key dispatch.
    expect(calls).toEqual([
      { ref: "e1", value: "hello world" },
      { ref: "e1", value: "__keys:Enter" },
    ]);
    expect(attempt.enterDispatched).toBe(true);
  });

  test("button no-match (0 elements matched role+label) recorded as staleRef with selectorProvenance=no-match-skipped (iter 17)", async () => {
    const { driver } = makeMockDriver({
      evalResultPerCall: [{ ok: false, elementFound: false, matchedCount: 0 }],
    });
    const attempt = await exerciseElement(driver, {
      ref: "e3",
      kind: "button",
      label: "Add",
      attributes: {},
    }, undefined);
    expect(attempt.outcome).toBe("staleRef");
    expect(attempt.selectorProvenance).toBe("no-match-skipped");
    expect(attempt.error).toContain("no element matched");
  });

  test("textbox driver.act throwing 'no such element' is recorded as staleRef (Advisor caveat 1, textbox path unchanged in iter 17)", async () => {
    const { driver } = makeMockDriver({ actResultPerCall: [new Error("no such element e1")] });
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "textbox",
      label: "Task",
      attributes: { type: "text" },
    }, "fillvalue");
    expect(attempt.outcome).toBe("staleRef");
    expect(attempt.selectorProvenance).toBe("n/a");
    expect(attempt.error).toContain("no such element");
  });

  test("button ambiguous match recorded as actError with selectorProvenance=ambiguous-skipped (iter 17)", async () => {
    const { driver } = makeMockDriver({
      evalResultPerCall: [{ ok: false, elementFound: false, matchedCount: 2 }],
    });
    const attempt = await exerciseElement(driver, {
      ref: "e3",
      kind: "button",
      label: "Submit",
      attributes: {},
    }, undefined);
    expect(attempt.outcome).toBe("actError");
    expect(attempt.selectorProvenance).toBe("ambiguous-skipped");
    expect(attempt.error).toContain("ambiguous");
  });

  test("textbox driver.act throwing a different error is recorded as actError", async () => {
    const { driver } = makeMockDriver({ actResultPerCall: [new Error("timeout waiting for element")] });
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "textbox",
      label: "Task",
      attributes: { type: "text" },
    }, "fillvalue");
    expect(attempt.outcome).toBe("actError");
    expect(attempt.selectorProvenance).toBe("n/a");
  });

  test("link/combobox return unsupportedKind without calling driver", async () => {
    const { driver, calls } = makeMockDriver();
    const linkAttempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "link",
      label: "About",
      attributes: { href: "/about" },
    }, undefined);
    expect(linkAttempt.outcome).toBe("unsupportedKind");

    const comboAttempt = await exerciseElement(driver, {
      ref: "e2",
      kind: "combobox",
      label: "Country",
      attributes: {},
    }, undefined);
    expect(comboAttempt.outcome).toBe("unsupportedKind");

    expect(calls.length).toBe(0);
  });

  test("driver returning newUrl populates ExerciseAttempt.newUrl (for navigationAbort detection)", async () => {
    const { driver } = makeMockDriver({
      evalResultPerCall: [{ ok: true, elementFound: true, matchedCount: 1, newUrl: "http://mock/about" }],
    });
    const attempt = await exerciseElement(driver, {
      ref: "e3",
      kind: "button",
      label: "Go",
      attributes: {},
    }, undefined);
    expect(attempt.outcome).toBe("ok");
    expect(attempt.newUrl).toBe("http://mock/about");
  });

  test("Ref brand round-trips through asRef without surface leakage", async () => {
    const { driver } = makeMockDriver();
    // Sanity — the test mostly proves no type-level escape hatches are needed.
    await exerciseElement(driver, { ref: "e9", kind: "button", label: "Z", attributes: {} }, undefined);
    expect(asRef("e9") as string).toBe("e9");
  });
});

describe("exerciseElement — iter-13 instrumentation plumbing", () => {
  test("populates per-class event cursors from driver.readCapturedEvents (Advisor iter-13 post-BUILD: split errorCursor / warningCursor / uncaughtCursor)", async () => {
    // Mock returns errorCount 0 then 1 — one error fired between pre-act
    // and post-act readbacks. The errorCursor delta surfaces that;
    // warning + uncaught cursors stay at 0 (mock distributes the
    // eventCountsPerRead into errorCount only).
    const { driver } = makeMockDriver({ eventCountsPerRead: [0, 1] });
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "button",
      label: "Add",
      attributes: {},
    }, undefined, "run-xyz", { settleDelayMs: 0, timeoutMs: 1000 });
    expect(attempt.outcome).toBe("ok");
    expect(attempt.errorCursorBefore).toBe(0);
    expect(attempt.errorCursorAfter).toBe(1);
    expect(attempt.warningCursorBefore).toBe(0);
    expect(attempt.warningCursorAfter).toBe(0);
    expect(attempt.uncaughtCursorBefore).toBe(0);
    expect(attempt.uncaughtCursorAfter).toBe(0);
  });

  test("populates oracleResults with one OracleResult per registered oracle (iter 18.2: console-error + navigation-state + dom-mutation)", async () => {
    const { driver } = makeMockDriver();
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "button",
      label: "X",
      attributes: {},
    }, undefined, "run-xyz", { settleDelayMs: 0, timeoutMs: 1000 });
    expect(attempt.oracleResults.length).toBe(EXERCISE_ORACLE_NAMES.length);
    expect(attempt.oracleResults[0]?.oracle).toBe("console-error");
    expect(attempt.oracleResults[0]?.verdict).toBe("ok");
    expect(attempt.oracleResults[1]?.oracle).toBe("navigation-state");
    expect(attempt.oracleResults[1]?.verdict).toBe("ok");
    // Iter 18.2: dom-mutation oracle. Mock driver reports default cursor
    // counts (no mutation activity in mock), so mutationDelta=0 →
    // verdict='n/a' per the locked A-renamed semantics (no-mutation is NOT
    // a defect signal at iter-18.2 resolution).
    expect(attempt.oracleResults[2]?.oracle).toBe("dom-mutation");
    expect(attempt.oracleResults[2]?.verdict).toBe("n/a");
  });

  test("act() taking longer than timeoutMs yields outcome=timeoutExceeded (Advisor iter-13 step 2)", async () => {
    // Iter 17: button clicks route through driver.eval (actByRoleAndLabel),
    // so the timeout is observed against eval latency, not act latency.
    const { driver } = makeMockDriver({ evalDelayMs: 200 });
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "button",
      label: "SlowOne",
      attributes: {},
    }, undefined, "run-xyz", { settleDelayMs: 0, timeoutMs: 50 });
    expect(attempt.outcome).toBe("timeoutExceeded");
    expect(attempt.error).toContain("timeoutExceeded");
  });

  test("settle delay is observable as attemptEndedAt - attemptStartedAt >= settleDelayMs on ok outcomes", async () => {
    const { driver } = makeMockDriver();
    const settleMs = 120;
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "button",
      label: "X",
      attributes: {},
    }, undefined, "run-xyz", { settleDelayMs: settleMs, timeoutMs: 5000 });
    expect(attempt.outcome).toBe("ok");
    const startMs = Date.parse(attempt.attemptStartedAt);
    const endMs = Date.parse(attempt.attemptEndedAt);
    // Subtract a small slop allowance — timer granularity isn't sub-millisecond.
    expect(endMs - startMs).toBeGreaterThanOrEqual(settleMs - 10);
  });

  test("per-class cursors + oracleResults remain populated on button no-match (iter 17 staleRef classification)", async () => {
    // Iter 17: button no-match now comes from actByRoleAndLabel returning
    // matchedCount=0, NOT from driver.act throwing. Mock eval returns
    // no-match; exerciseElement maps the iter17 tag → staleRef outcome.
    const { driver } = makeMockDriver({
      evalResultPerCall: [{ ok: false, elementFound: false, matchedCount: 0 }],
      eventCountsPerRead: [5, 5],
    });
    const attempt = await exerciseElement(driver, {
      ref: "e3",
      kind: "button",
      label: "Add",
      attributes: {},
    }, undefined, "run-xyz", { settleDelayMs: 0, timeoutMs: 1000 });
    expect(attempt.outcome).toBe("staleRef");
    expect(attempt.selectorProvenance).toBe("no-match-skipped");
    expect(attempt.errorCursorBefore).toBe(5);
    expect(attempt.errorCursorAfter).toBe(5);
    expect(attempt.oracleResults.length).toBe(EXERCISE_ORACLE_NAMES.length);
    expect(attempt.oracleResults[0]?.oracle).toBe("console-error");
    expect(attempt.oracleResults[0]?.verdict).toBe("n/a");
    expect(attempt.oracleResults[1]?.oracle).toBe("navigation-state");
    expect(attempt.oracleResults[1]?.verdict).toBe("n/a");
    expect(attempt.oracleResults[2]?.oracle).toBe("dom-mutation");
    expect(attempt.oracleResults[2]?.verdict).toBe("n/a");
  });

  test("unsupportedKind path skips driver but still populates cursors (zero) + empty oracleResults", async () => {
    const { driver, calls } = makeMockDriver({ eventCountsPerRead: [3] });
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "combobox",
      label: "Country",
      attributes: {},
    }, undefined, "run-xyz", { settleDelayMs: 0, timeoutMs: 1000 });
    expect(attempt.outcome).toBe("unsupportedKind");
    // unsupportedKind never calls driver.act AND skips capturedEvents readback
    // — there's no act to observe. All cursors are 0 to keep the shape valid.
    expect(attempt.errorCursorBefore).toBe(0);
    expect(attempt.errorCursorAfter).toBe(0);
    expect(attempt.warningCursorBefore).toBe(0);
    expect(attempt.warningCursorAfter).toBe(0);
    // Iter 14: oracle slot still populated with verdict "n/a"
    // Iter 18.1: 2 oracles, both n/a on non-ok outcome
    // Iter 18.2: 3 oracles, all n/a on non-ok outcome
    expect(attempt.oracleResults.length).toBe(EXERCISE_ORACLE_NAMES.length);
    expect(attempt.oracleResults[0]?.verdict).toBe("n/a");
    expect(attempt.oracleResults[1]?.verdict).toBe("n/a");
    expect(attempt.oracleResults[2]?.verdict).toBe("n/a");
    expect(calls.length).toBe(0);
  });
});

describe("ExerciseAttempt — record shape contract", () => {
  test("every attempt carries elementId, kind, outcome, paired timestamps, per-class cursors + oracleResults, and optional fields", () => {
    const attempt: ExerciseAttempt = {
      elementId: "button::Add",
      kind: "button",
      outcome: "ok",
      attemptStartedAt: "2026-05-21T18:55:00.000Z",
      attemptEndedAt: "2026-05-21T18:55:00.050Z",
      errorCursorBefore: 0,
      errorCursorAfter: 0,
      warningCursorBefore: 0,
      warningCursorAfter: 0,
      uncaughtCursorBefore: 0,
      uncaughtCursorAfter: 0,
      oracleResults: [],
    };
    expect(attempt.elementId).toBe("button::Add");
    expect(attempt.kind).toBe("button");
    expect(EXERCISE_OUTCOMES).toContain(attempt.outcome);
    expect(attempt.attemptStartedAt).toBe("2026-05-21T18:55:00.000Z");
    expect(attempt.attemptEndedAt).toBe("2026-05-21T18:55:00.050Z");
    // Iter 14: oracleResults is the iter-13-locked array shape; empty here
    // is valid for the unit-test-shape contract (the type allows empty;
    // production exerciseElement populates it via runExerciseOracles).
    expect(attempt.oracleResults).toEqual([]);
  });

  test("attemptStartedAt and attemptEndedAt are populated by exerciseElement", async () => {
    // M8 iter 12 backfill (Advisor post-BUILD): the timestamps must come from
    // around the driver.act() call, not from a single point. We assert the
    // two timestamps exist; ordering can't be asserted without injecting time
    // (the mock driver returns synchronously, so start === end via ISO ms
    // truncation is acceptable here).
    const { driver } = makeMockDriver();
    const attempt = await exerciseElement(driver, {
      ref: "e1",
      kind: "button",
      label: "Add",
      attributes: {},
    }, undefined, "run-xyz");
    expect(typeof attempt.attemptStartedAt).toBe("string");
    expect(typeof attempt.attemptEndedAt).toBe("string");
    expect(attempt.runId).toBe("run-xyz");
  });
});
