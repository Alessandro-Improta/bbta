// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mergeExercisedAppend } from "../../src/modes/explore.ts";

/**
 * Iter 33 — `mergeExercisedAppend` closes the iter-29 substrate's biggest
 * gap: explore() previously OVERWROTE `exercised[]` on revisit to a known
 * state, dropping all prior history. iter-29's inconsistency oracle needs
 * cross-run history to function; iter-33 makes it append-only.
 *
 * These tests cover the pure helper in isolation. The end-to-end signal
 * (3 bbta explore runs → exercised array contains 3 runs' worth of attempts)
 * is exercised by the live iter-15-entry-obligations test that already runs
 * explore against the example app + by manual validation against the
 * todo-validation slug (see iter-33 Verification block in ISA).
 *
 * ISCs covered:
 *   - ISC-306: append-on-merge — old attempts preserved when new attempts land
 *   - ISC-307: backcompat — undefined / non-array existing → treated as empty
 *   - ISC-308: ordering — old attempts come before new attempts in the result
 *   - ISC-309: each call returns a NEW array (no in-place mutation of inputs)
 */
describe("mergeExercisedAppend — iter-33 append-on-merge primitive (ISC-306..309)", () => {
  test("appends new attempts after existing ones (ISC-306, ISC-308)", () => {
    const existing = [
      { runId: "run-1", elementId: "button::Save", outcome: "ok" },
      { runId: "run-1", elementId: "button::Clear", outcome: "ok" },
    ];
    const newAttempts = [
      { runId: "run-2", elementId: "button::Save", outcome: "ok" },
      { runId: "run-2", elementId: "button::Clear", outcome: "ok" },
    ];
    const merged = mergeExercisedAppend(existing, newAttempts);
    expect(merged.length).toBe(4);
    // Ordering: old then new (chronological by accumulation order).
    expect(merged[0]?.["runId"]).toBe("run-1");
    expect(merged[1]?.["runId"]).toBe("run-1");
    expect(merged[2]?.["runId"]).toBe("run-2");
    expect(merged[3]?.["runId"]).toBe("run-2");
  });

  test("backcompat: undefined existing → treated as empty array (ISC-307)", () => {
    const newAttempts = [{ runId: "run-1", elementId: "button::X", outcome: "ok" }];
    const merged = mergeExercisedAppend(undefined, newAttempts);
    expect(merged.length).toBe(1);
    expect(merged[0]?.["runId"]).toBe("run-1");
  });

  test("backcompat: non-array existing → treated as empty array (defensive)", () => {
    // Defensive against malformed vault data: a corrupt state entry might
    // have exercised as null, an object, a string — anything that isn't an
    // array. We don't blow up; we treat it as empty and accept the new data.
    const newAttempts = [{ runId: "run-1", elementId: "button::X", outcome: "ok" }];
    expect(mergeExercisedAppend(null, newAttempts)).toEqual(newAttempts);
    expect(mergeExercisedAppend("not an array", newAttempts)).toEqual(newAttempts);
    expect(mergeExercisedAppend({}, newAttempts)).toEqual(newAttempts);
    expect(mergeExercisedAppend(42, newAttempts)).toEqual(newAttempts);
  });

  test("empty new attempts → existing preserved unchanged", () => {
    const existing = [
      { runId: "run-1", elementId: "button::Save", outcome: "ok" },
    ];
    const merged = mergeExercisedAppend(existing, []);
    expect(merged).toEqual(existing);
    expect(merged.length).toBe(1);
  });

  test("empty existing + empty new → empty result", () => {
    expect(mergeExercisedAppend([], [])).toEqual([]);
    expect(mergeExercisedAppend(undefined, [])).toEqual([]);
  });

  test("returns a NEW array; does not mutate inputs (ISC-309)", () => {
    // Pure function discipline: same input arrays remain unchanged after call.
    const existing = [{ runId: "run-1", elementId: "button::Save", outcome: "ok" }];
    const newAttempts = [{ runId: "run-2", elementId: "button::Save", outcome: "ok" }];
    const existingSnapshot = [...existing];
    const newSnapshot = [...newAttempts];
    const merged = mergeExercisedAppend(existing, newAttempts);
    expect(existing).toEqual(existingSnapshot);
    expect(newAttempts).toEqual(newSnapshot);
    // And the returned array is not aliased to either input.
    expect(merged).not.toBe(existing);
    expect(merged).not.toBe(newAttempts);
  });

  test("integration shape: three runs accumulate without dedup (real cross-run history)", () => {
    // The shape the inconsistency oracle needs: 3 runs × 1 element each ≥3 of
    // each verdict, with proper runId provenance, all in one exercised array
    // ready for the (elementId, stateHash) bucket walk.
    let exercised: ReadonlyArray<Record<string, unknown>> = [];
    for (let runIdx = 1; runIdx <= 3; runIdx += 1) {
      const verdict = runIdx <= 1 ? "ok" : "n/a"; // run 1 = ok; runs 2-3 = n/a (regression shape)
      exercised = mergeExercisedAppend(exercised, [{
        runId: `run-${runIdx}`,
        elementId: "button::Save",
        outcome: "ok",
        oracleResults: [{ oracle: "dead-end", verdict, meta: { elementIdentity: { kind: "button", label: "Save" } } }],
      }]);
    }
    expect(exercised.length).toBe(3);
    expect(exercised.map((a) => a["runId"])).toEqual(["run-1", "run-2", "run-3"]);
    // The inconsistency oracle reading this would see 1 ok + 2 n/a — below
    // threshold (default 3 each side), so no finding yet. That's correct: real
    // validation needs ≥6 runs minimum to trip the conservative threshold.
  });
});
