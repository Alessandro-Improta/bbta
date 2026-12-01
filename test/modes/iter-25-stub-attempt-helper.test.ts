// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  buildStubAttempt,
  EXERCISE_OUTCOMES,
} from "../../src/modes/exercise.ts";
import { EXERCISE_ORACLE_NAMES } from "../../src/modes/exerciseOracles.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 25 — unit tests for buildStubAttempt, the canonical writer for
 * ExerciseAttempt instances that do NOT invoke driver.act / dispatchKey
 * (stub outcomes: filterRejected, unsupportedKind, navigationAbort,
 * hiddenSkipped, unlabeled-button skip).
 *
 * Routes all non-act attempt construction through one helper so future
 * iter-N+ additions of optional cursor/provenance fields land in one
 * place instead of fanning across 3-4 inline sites (the carried-forward
 * gap that iter-18.2/23/24 each inherited).
 *
 * Invariants under test:
 *   ISC-211: ZERO_CURSORS contributes 12 cursor fields verbatim to every stub
 *   ISC-212: oracleResults populated by runExerciseOracles with the correct outcome
 *   ISC-213: selectorProvenance defaults to "n/a" (overridable)
 *   ISC-214: attemptStartedAt / attemptEndedAt are valid ISO strings
 *   ISC-215: works for every non-ok outcome in EXERCISE_OUTCOMES
 *   ISC-216: optional overrides land verbatim (newUrl, error, visibility, hiddenReason, etc.)
 *   ISC-217: anti — every cursor field is 0 (not undefined) so persisted SiteMap
 *            entries carry uniform shape regardless of which stub branch fired
 */

const buttonElement: DiscoveredElement = {
  ref: "e1",
  kind: "button",
  label: "Save",
  attributes: {},
};

const ALL_CURSOR_KEYS = [
  "errorCursorBefore", "errorCursorAfter",
  "warningCursorBefore", "warningCursorAfter",
  "uncaughtCursorBefore", "uncaughtCursorAfter",
  "mutationCursorBefore", "mutationCursorAfter",
  "network4xxCursorBefore", "network4xxCursorAfter",
  "network5xxCursorBefore", "network5xxCursorAfter",
] as const;

describe("buildStubAttempt — canonical stub-attempt writer (ISC-211..217)", () => {
  test("produces a fully-populated ExerciseAttempt for filterRejected", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "filterRejected",
      runId: "run-1",
    });
    expect(a.elementId).toBe("button::Save");
    expect(a.kind).toBe("button");
    expect(a.outcome).toBe("filterRejected");
    expect(a.runId).toBe("run-1");
  });

  test("ISO 8601 timestamps on attemptStartedAt + attemptEndedAt (ISC-214)", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "unsupportedKind",
    });
    expect(a.attemptStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(a.attemptEndedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test("attemptStartedAt <= attemptEndedAt (monotonicity)", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "unsupportedKind",
    });
    expect(new Date(a.attemptStartedAt).getTime()).toBeLessThanOrEqual(new Date(a.attemptEndedAt).getTime());
  });

  test("ALL 12 cursor fields present and === 0 (ISC-211 + ISC-217 anti)", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "filterRejected",
    });
    const obj = a as unknown as Record<string, unknown>;
    for (const k of ALL_CURSOR_KEYS) {
      expect(obj[k]).toBe(0);
    }
  });

  test("oracleResults populated with all 5 oracles, each verdict === 'n/a' (ISC-212)", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "filterRejected",
    });
    expect(a.oracleResults.length).toBe(EXERCISE_ORACLE_NAMES.length);
    for (const r of a.oracleResults) {
      expect(r.verdict).toBe("n/a");
    }
  });

  test("selectorProvenance defaults to 'n/a' (ISC-213)", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "filterRejected",
    });
    expect(a.selectorProvenance).toBe("n/a");
  });

  test("selectorProvenance override lands verbatim", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "filterRejected",
      selectorProvenance: "unlabeled-skipped",
    });
    expect(a.selectorProvenance).toBe("unlabeled-skipped");
  });

  test("works for every non-ok outcome in EXERCISE_OUTCOMES (ISC-215)", () => {
    for (const outcome of EXERCISE_OUTCOMES) {
      if (outcome === "ok") continue; // ok-attempts go through the full exerciseElement path, not the stub helper
      const a = buildStubAttempt({
        element: buttonElement,
        outcome,
      });
      expect(a.outcome).toBe(outcome);
      // All 12 cursors still 0, oracleResults still n/a-uniform.
      for (const r of a.oracleResults) {
        expect(r.verdict).toBe("n/a");
      }
    }
  });

  test("visibility + hiddenReason overrides land verbatim (iter-23 hiddenSkipped path)", () => {
    const hiddenElement: DiscoveredElement = {
      ref: "h0",
      kind: "button",
      label: "Destroy",
      attributes: {},
      visibility: "hidden",
      hiddenReason: "display:none",
    };
    const a = buildStubAttempt({
      element: hiddenElement,
      outcome: "hiddenSkipped",
      visibility: "hidden",
      hiddenReason: "display:none",
    });
    expect(a.visibility).toBe("hidden");
    expect(a.hiddenReason).toBe("display:none");
  });

  test("error override lands verbatim (used for actError stubs if any future caller needs it)", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "actError",
      error: "synthetic-fail",
    });
    expect(a.error).toBe("synthetic-fail");
  });

  test("newUrl override lands verbatim", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "navigationAbort",
      newUrl: "/redirected",
    });
    expect(a.newUrl).toBe("/redirected");
  });

  test("runId omitted when arg not provided (matches base spread pattern in exerciseElement)", () => {
    const a = buildStubAttempt({
      element: buttonElement,
      outcome: "filterRejected",
    });
    expect(a.runId).toBeUndefined();
  });
});

describe("buildStubAttempt — anti-criterion: uniform-shape persistence (ISC-220)", () => {
  test("two stubs with different outcomes have IDENTICAL key shapes (excluding outcome itself)", () => {
    const a = buildStubAttempt({ element: buttonElement, outcome: "filterRejected" });
    const b = buildStubAttempt({ element: buttonElement, outcome: "navigationAbort" });
    const keysA = new Set(Object.keys(a));
    const keysB = new Set(Object.keys(b));
    // Both should have the same set of keys (no inline-construction drift between sites).
    expect(keysA).toEqual(keysB);
  });
});
