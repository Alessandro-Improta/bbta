// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  runExerciseOracles,
  detectConsoleErrorOnExercise,
  detectNavigationStateOnExercise,
  detectDomMutationOnExercise,
  EXERCISE_ORACLE_NAMES,
  type OracleInput,
} from "../../src/modes/exerciseOracles.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 14 — first oracle: console-error detection on exercise attempts.
 *
 * Oracle verdict semantics:
 *   - outcome !== "ok"           → verdict "n/a" (oracle not applicable; the
 *                                   act path didn't complete so the post-act
 *                                   cursor delta is not interpretable)
 *   - errorDelta > 0             → verdict "violation" (console.error fired
 *                                   during the act window)
 *   - errorDelta === 0           → verdict "ok"
 *
 * Per-class isolation (Advisor iter-13 post-BUILD): the oracle reads ONLY
 * the error cursor delta. Warnings and uncaught errors are isolated to
 * their own future oracles. A planted console.warn does NOT trigger this
 * oracle — verified by the bar-b harness.
 */

const BUTTON: DiscoveredElement = {
  ref: "e3",
  kind: "button",
  label: "Add",
  attributes: {},
};

function makeInput(partial: Partial<OracleInput>): OracleInput {
  return {
    element: BUTTON,
    outcome: "ok",
    errorDelta: 0,
    warningDelta: 0,
    uncaughtDelta: 0,
    ...partial,
  };
}

describe("EXERCISE_ORACLE_NAMES — closed enum (iter 14 / 18.1 / 18.2)", () => {
  test("contains 'console-error' as the iter-14 launch oracle", () => {
    expect(EXERCISE_ORACLE_NAMES).toContain("console-error");
  });

  test("contains 'navigation-state' as the iter-18.1 second oracle", () => {
    expect(EXERCISE_ORACLE_NAMES).toContain("navigation-state");
  });

  test("contains 'dom-mutation' as the iter-18.2 third oracle (first positive-effect signal)", () => {
    expect(EXERCISE_ORACLE_NAMES).toContain("dom-mutation");
  });

  test("is the source of truth for oracle name strings (no free-form invented names)", () => {
    // The bar-b harness reads oracleResults[*].oracle and compares against
    // this list. Locking the names here prevents drift.
    expect(EXERCISE_ORACLE_NAMES.length).toBeGreaterThanOrEqual(1);
    for (const name of EXERCISE_ORACLE_NAMES) {
      expect(typeof name).toBe("string");
      expect(name.length).toBeGreaterThan(0);
    }
  });
});

describe("detectConsoleErrorOnExercise — per-class error-delta logic", () => {
  test("verdict 'ok' when errorDelta === 0 (the deterministic happy path)", () => {
    const result = detectConsoleErrorOnExercise(makeInput({ errorDelta: 0 }));
    expect(result.oracle).toBe("console-error");
    expect(result.verdict).toBe("ok");
  });

  test("verdict 'violation' when errorDelta > 0 with the count in the observation note", () => {
    const result = detectConsoleErrorOnExercise(makeInput({ errorDelta: 2 }));
    expect(result.oracle).toBe("console-error");
    expect(result.verdict).toBe("violation");
    expect(result.observation).toContain("2");
  });

  test("verdict 'ok' even when warningDelta > 0 (per-class isolation — Advisor iter-13 caveat)", () => {
    // The whole point of the per-class cursor split: warnings must not
    // poison the error-oracle verdict. A planted console.warn fires; the
    // oracle still sees errorDelta=0 and returns ok.
    const result = detectConsoleErrorOnExercise(makeInput({ errorDelta: 0, warningDelta: 5 }));
    expect(result.verdict).toBe("ok");
  });

  test("verdict 'ok' even when uncaughtDelta > 0 (per-class isolation)", () => {
    const result = detectConsoleErrorOnExercise(makeInput({ errorDelta: 0, uncaughtDelta: 3 }));
    expect(result.verdict).toBe("ok");
  });

  test.each([
    ["staleRef"],
    ["actError"],
    ["filterRejected"],
    ["unsupportedKind"],
    ["navigationAbort"],
    ["timeoutExceeded"],
  ] as const)(
    "verdict 'n/a' when outcome === %s (oracle not applicable — the act path didn't complete cleanly)",
    (outcome) => {
      const result = detectConsoleErrorOnExercise(makeInput({ outcome, errorDelta: 7 }));
      // Even with errorDelta>0, the verdict is n/a because the act path
      // didn't complete and the cursor delta isn't interpretable as
      // "the act caused this error."
      expect(result.verdict).toBe("n/a");
      expect(result.observation).toBeDefined();
    },
  );
});

describe("detectNavigationStateOnExercise — unexpected-navigation detector (iter 18.1)", () => {
  test("verdict 'ok' when button click does not navigate (newUrlPresent=false)", () => {
    const result = detectNavigationStateOnExercise(makeInput({ newUrlPresent: false }));
    expect(result.oracle).toBe("navigation-state");
    expect(result.verdict).toBe("ok");
  });

  test("verdict 'ok' when button click does not navigate (newUrlPresent undefined treated as false)", () => {
    // newUrlPresent is optional; undefined must behave identically to false.
    // Backward-compat for any iter-pre-18.1 call site that hasn't been
    // updated yet — should never happen in tree but the type permits it.
    const result = detectNavigationStateOnExercise(makeInput({}));
    expect(result.verdict).toBe("ok");
  });

  test("verdict 'violation' when button click navigates (newUrlPresent=true)", () => {
    const result = detectNavigationStateOnExercise(makeInput({ newUrlPresent: true }));
    expect(result.verdict).toBe("violation");
    expect(result.observation).toContain("navigation");
  });

  test("verdict 'n/a' when kind=textbox (oracle scoped to buttons at iter 18.1)", () => {
    const textbox: DiscoveredElement = {
      ref: "e1",
      kind: "textbox",
      label: "Task",
      attributes: { type: "text" },
    };
    const result = detectNavigationStateOnExercise(
      makeInput({ element: textbox, newUrlPresent: true }),
    );
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("textbox");
  });

  test.each([
    ["staleRef"],
    ["actError"],
    ["filterRejected"],
    ["unsupportedKind"],
    ["navigationAbort"],
    ["timeoutExceeded"],
  ] as const)(
    "verdict 'n/a' when outcome === %s (oracle not applicable on non-ok outcomes)",
    (outcome) => {
      const result = detectNavigationStateOnExercise(
        makeInput({ outcome, newUrlPresent: true }),
      );
      expect(result.verdict).toBe("n/a");
      expect(result.observation).toBeDefined();
    },
  );
});

describe("detectDomMutationOnExercise — positive-effect oracle (iter 18.2)", () => {
  test("verdict 'ok' when button click produces mutationDelta > 0 (effect observed)", () => {
    const result = detectDomMutationOnExercise(makeInput({ mutationDelta: 3 }));
    expect(result.oracle).toBe("dom-mutation");
    expect(result.verdict).toBe("ok");
    expect(result.observation).toContain("3");
  });

  test("verdict 'n/a' when button click produces mutationDelta === 0 (no effect observed in window — NOT a defect signal at iter-18.2 resolution)", () => {
    // Per Advisor at iter-18.2 commitment-boundary: no-mutation is NOT
    // "violation" because submit/network/modal/disabled buttons legitimately
    // produce zero mutation. Reserve "violation" for the day we can distin-
    // guish expected-no-mutation from unexpected-no-mutation. Today: n/a.
    const result = detectDomMutationOnExercise(makeInput({ mutationDelta: 0 }));
    expect(result.oracle).toBe("dom-mutation");
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toBeDefined();
  });

  test("verdict 'n/a' when mutationDelta is undefined (backward-compat — undefined treated as 0)", () => {
    // makeInput defaults don't include mutationDelta; that path must be n/a.
    const result = detectDomMutationOnExercise(makeInput({}));
    expect(result.verdict).toBe("n/a");
  });

  test("verdict 'n/a' when kind=textbox (oracle scoped to buttons at iter 18.2; textbox subtree-discrimination deferred to iter 19+)", () => {
    const textbox: DiscoveredElement = {
      ref: "e1",
      kind: "textbox",
      label: "Task",
      attributes: { type: "text" },
    };
    const result = detectDomMutationOnExercise(
      makeInput({ element: textbox, mutationDelta: 5 }),
    );
    expect(result.verdict).toBe("n/a");
    expect(result.observation).toContain("textbox");
  });

  test("verdict 'n/a' when kind=link (link/combobox land on unsupportedKind upstream; defensive case)", () => {
    const link: DiscoveredElement = {
      ref: "e2",
      kind: "link",
      label: "Home",
      attributes: { href: "/" },
    };
    const result = detectDomMutationOnExercise(
      makeInput({ element: link, mutationDelta: 2 }),
    );
    expect(result.verdict).toBe("n/a");
  });

  test.each([
    ["staleRef"],
    ["actError"],
    ["filterRejected"],
    ["unsupportedKind"],
    ["navigationAbort"],
    ["timeoutExceeded"],
  ] as const)(
    "verdict 'n/a' when outcome === %s (oracle not applicable on non-ok outcomes)",
    (outcome) => {
      // Even with mutationDelta>0, the verdict is n/a because the act path
      // didn't complete and the cursor delta isn't interpretable as
      // "the act caused this mutation."
      const result = detectDomMutationOnExercise(
        makeInput({ outcome, mutationDelta: 5 }),
      );
      expect(result.verdict).toBe("n/a");
      expect(result.observation).toBeDefined();
    },
  );
});

describe("runExerciseOracles — composite invocation contract", () => {
  test("returns one OracleResult per registered oracle (iter 18.2: three oracles)", () => {
    const results = runExerciseOracles(makeInput({}));
    expect(results.length).toBe(EXERCISE_ORACLE_NAMES.length);
    const names = results.map((r) => r.oracle).sort();
    expect(names).toEqual([...EXERCISE_ORACLE_NAMES].sort());
  });

  test("every result has a verdict from the closed enum", () => {
    const results = runExerciseOracles(makeInput({ errorDelta: 1 }));
    for (const r of results) {
      expect(["ok", "violation", "n/a"]).toContain(r.verdict);
    }
  });

  test("composite reproducibility: same input → same output set", () => {
    const a = runExerciseOracles(makeInput({ errorDelta: 2, warningDelta: 1 }));
    const b = runExerciseOracles(makeInput({ errorDelta: 2, warningDelta: 1 }));
    expect(a).toEqual(b);
  });
});
