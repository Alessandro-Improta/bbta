// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  EXERCISE_ORACLE_NAMES,
  detectTextboxEnterMutationOnExercise,
  runExerciseOracles,
} from "../../src/modes/exerciseOracles.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 22 — unit tests for textbox-enter-mutation oracle (sub-attempt slicing
 * for textbox-with-Enter attempts).
 *
 * Surface under test:
 *   - EXERCISE_ORACLE_NAMES extended 3→4 with "textbox-enter-mutation"
 *   - detectTextboxEnterMutationOnExercise verdict matrix
 *   - runExerciseOracles returns 4 results per attempt
 *
 * Advisor commitment-boundary call locked:
 *   - Q1: mutationCursorAfterType naming (matches iter-18.2 cursor vocabulary)
 *   - Q2: verdict=n/a + observation text for guard-suppressed (no new enum)
 *   - Q3 REVERSED: cross-kind ratio is headline, per-kind sub-counts ship
 *     as supplementary (coverage.ts test surface; not in this file)
 *   - Gap 5: monotonicity invariant — negative enterMutationDelta surfaces
 *     as ordering-bug observation
 *   - Gap 6: oracle name locked at "textbox-enter-mutation" (mirrors
 *     iter-18.2 "dom-mutation" naming)
 *
 * Companion integration test: bbta explore against TodoMVC (iter-21 chain
 * validation) confirms enterMutationDelta lands in the SiteMap and the
 * oracle fires on the persisted attempt data.
 */

const textbox = (label: string | null): DiscoveredElement => ({
  ref: "e1",
  kind: "textbox",
  label,
  attributes: { type: "text" },
});

const button = (label: string): DiscoveredElement => ({
  ref: "e2",
  kind: "button",
  label,
  attributes: {},
});

describe("EXERCISE_ORACLE_NAMES — extended 3→4 at iter 22, 4→5 at iter 24, 5→6 at iter 28", () => {
  test("contains 6 oracle names in expected order (iter-28 adds dead-end)", () => {
    expect(EXERCISE_ORACLE_NAMES.length).toBe(6);
    expect(EXERCISE_ORACLE_NAMES).toEqual([
      "console-error",
      "navigation-state",
      "dom-mutation",
      "textbox-enter-mutation",
      "network-error",
      "dead-end",
    ]);
  });

  test("runExerciseOracles returns one OracleResult per name", () => {
    const results = runExerciseOracles({
      element: textbox("Task"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
    });
    expect(results.length).toBe(6);
    expect(results.map((r) => r.oracle)).toEqual([
      "console-error",
      "navigation-state",
      "dom-mutation",
      "textbox-enter-mutation",
      "network-error",
      "dead-end",
    ]);
  });
});

describe("detectTextboxEnterMutationOnExercise — verdict matrix (iter-22 D4)", () => {
  test("outcome !== ok → verdict=n/a with outcome explanation", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: textbox("Task"),
      outcome: "staleRef",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      enterDispatched: true,
      enterMutationDelta: 5,
    });
    expect(result.oracle).toBe("textbox-enter-mutation");
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("staleRef");
  });

  test("kind=button → verdict=n/a (oracle scoped to textbox)", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: button("Submit"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      enterDispatched: false,
      enterMutationDelta: 0,
    });
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("kind=button");
  });

  test("kind=textbox, enterDispatched=false → verdict=n/a (guard-suppressed)", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: textbox("Search"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      enterDispatched: false,
    });
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("enterDispatched=false");
  });

  test("kind=textbox, enterDispatched undefined → verdict=n/a (no Enter attempted)", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: textbox("Field"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
    });
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("undefined");
  });

  test("kind=textbox, enterDispatched=true, enterMutationDelta > 0 → verdict=ok", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: textbox("New Todo Input"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      enterDispatched: true,
      enterMutationDelta: 5,
    });
    expect(result.verdict).toBe("ok");
    expect(result.observation).toContain("+5");
    expect(result.observation).toContain("positive effect");
  });

  test("kind=textbox, enterDispatched=true, enterMutationDelta=0 → verdict=n/a (Enter no-op)", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: textbox("Search Query"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      enterDispatched: true,
      enterMutationDelta: 0,
    });
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("enterMutationDelta=0");
    expect(result.observation).toContain("no-op");
  });

  test("monotonicity violation (negative enterMutationDelta) → verdict=n/a with ordering-bug observation", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: textbox("Task"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      enterDispatched: true,
      enterMutationDelta: -3,
    });
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("NEGATIVE");
    expect(result.observation).toContain("ordering bug");
  });

  test("kind=textbox, enterDispatched=true, enterMutationDelta undefined → verdict=n/a (treated as 0)", () => {
    const result = detectTextboxEnterMutationOnExercise({
      element: textbox("Task"),
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      enterDispatched: true,
    });
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("enterMutationDelta=0");
  });

  test("kind=link/combobox → verdict=n/a", () => {
    const link: DiscoveredElement = { ref: "e3", kind: "link", label: "Home", attributes: { href: "/" } };
    const cb: DiscoveredElement = { ref: "e4", kind: "combobox", label: "Country", attributes: {} };
    for (const el of [link, cb]) {
      const result = detectTextboxEnterMutationOnExercise({
        element: el,
        outcome: "ok",
        errorDelta: 0,
        warningDelta: 0,
        uncaughtDelta: 0,
      });
      expect(result.verdict).toBe("n/a");
      expect(result.observation).toContain(`kind=${el.kind}`);
    }
  });
});
