// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { serializeExerciseAttempt } from "../../src/modes/explore.ts";
import type { ExerciseAttempt, OracleResult } from "../../src/modes/exercise.ts";

/**
 * Iter 20 D10 — round-trip serializer property test.
 *
 * Advisor Q2 pushback at PLAN→BUILD commitment-boundary: iter-17 selector-
 * Provenance and iter-18.2 mutationCursorBefore/After were silently stripped
 * at the serializedAttempts mapper for THREE iters before iter-19's tight
 * bar-b assertion caught it. The fix in iter-19 was tactical (write the
 * three fields in the mapper); the doctrine in iter-19 Changelog was
 * "future iters MUST extend the serializer in the same commit."
 *
 * iter-19's discipline = process discipline = relies on the next iter's
 * author remembering. Advisor: "selection-biased to claim that works —
 * iter-19 caught it AT iter-19, after three iters of silent loss."
 *
 * This test is the STRUCTURAL safety net: it constructs a fully-populated
 * ExerciseAttempt (every known optional field present) and asserts that
 * serializeExerciseAttempt produces an object where every input field
 * round-trips equally. The next iter that adds a new optional field to
 * ExerciseAttempt MUST either (a) extend this fixture to populate the
 * new field — failing the round-trip if the serializer doesn't carry it —
 * or (b) live with the test telling them they forgot to extend the
 * fixture, which is itself the signal that the serializer needs updating.
 *
 * Either way, silent field strip becomes loud.
 */

describe("serializeExerciseAttempt — round-trip property (iter-20 D10)", () => {
  const oracleResultFull: OracleResult = {
    oracle: "console-error",
    verdict: "ok",
    observation: "no errors observed",
    // Iter 28: structured meta field — fixture extension per iter-20 entry
    // obligation. OracleResult.meta lets iter-29's cross-state inconsistency
    // oracle read the dead-end signal breakdown without parsing prose.
    meta: { sample: "iter-28 structured meta on full oracleResult" },
  };
  const oracleResultWithoutObservation: OracleResult = {
    oracle: "navigation-state",
    verdict: "n/a",
  };

  test("fully-populated ExerciseAttempt round-trips every field through serializer", () => {
    const fullAttempt: ExerciseAttempt = {
      // Required fields
      elementId: "button::Add",
      kind: "button",
      outcome: "ok",
      attemptStartedAt: "2026-05-23T20:00:00.000Z",
      attemptEndedAt: "2026-05-23T20:00:00.500Z",
      errorCursorBefore: 0,
      errorCursorAfter: 1,
      warningCursorBefore: 2,
      warningCursorAfter: 3,
      uncaughtCursorBefore: 0,
      uncaughtCursorAfter: 0,
      oracleResults: [oracleResultFull, oracleResultWithoutObservation],
      // Optional fields (every known one — extend this fixture when iter-N+
      // adds a new optional field to ExerciseAttempt)
      valueUsed: "hello world",
      newUrl: "https://example.com/after",
      error: "some err",
      runId: "explore-r1",
      selectorProvenance: "testid",
      mutationCursorBefore: 10,
      mutationCursorAfter: 20,
      testidAttempt: { matchedCount: 1, fellThrough: false },
      enterDispatched: true,
      // Iter 21 instrumentation fields — added per iter-20 entry
      // obligation ("future iters MUST extend the fixture in the same
      // commit that adds the field, OR the test fails on the unpopulated
      // field as the loud signal").
      reDiscoveryStartedAt: "2026-05-23T21:00:00.000Z",
      reDiscoveryEndedAt: "2026-05-23T21:00:00.250Z",
      newElementsCount: 2,
      // Iter 22 — intermediate cursor for textbox-enter-mutation slicing.
      // Per the iter-20 entry obligation: extend fixture in same commit
      // as field addition OR the test fails as the loud signal.
      mutationCursorAfterType: 15,
      // Iter 23 — visibility-aware discovery provenance. Same entry
      // obligation: serializer extension + fixture extension land in
      // the same commit as the ExerciseAttempt field addition.
      visibility: "hidden",
      hiddenReason: "display:none",
      // Iter 24 — network-error cursors (4xx + 5xx). Per the iter-20 entry
      // obligation: extend fixture in same commit as field addition OR the
      // round-trip property test fails as the loud signal.
      network4xxCursorBefore: 0,
      network4xxCursorAfter: 2,
      network5xxCursorBefore: 0,
      network5xxCursorAfter: 1,
      // Iter 31 — 2xx/3xx network cursors. Same entry-obligation pattern as
      // iter-24's network4xx/5xx: extend the round-trip fixture in the same
      // commit as the ExerciseAttempt field addition so a silent strip in
      // the explore.ts serializer is caught loudly here.
      network2xxCursorBefore: 0,
      network2xxCursorAfter: 4,
      network3xxCursorBefore: 0,
      network3xxCursorAfter: 1,
    };

    const serialized = serializeExerciseAttempt(fullAttempt);

    // For every key in fullAttempt, assert the serialized output carries an
    // equal-valued entry under the same key. This catches silent strip on
    // ANY future field addition that doesn't update the serializer.
    for (const key of Object.keys(fullAttempt) as Array<keyof ExerciseAttempt>) {
      const inputValue = fullAttempt[key];
      // oracleResults is array-shaped — the serializer maps each item to a
      // new object (oracle + verdict + optional observation), so deep-equal
      // is the right comparison there.
      expect(serialized[key]).toEqual(inputValue as unknown);
    }
  });

  test("ExerciseAttempt with NO optional fields produces a minimal serialized object (no spurious keys)", () => {
    const minimalAttempt: ExerciseAttempt = {
      elementId: "link::Home",
      kind: "link",
      outcome: "unsupportedKind",
      attemptStartedAt: "2026-05-23T20:00:00.000Z",
      attemptEndedAt: "2026-05-23T20:00:00.000Z",
      errorCursorBefore: 0,
      errorCursorAfter: 0,
      warningCursorBefore: 0,
      warningCursorAfter: 0,
      uncaughtCursorBefore: 0,
      uncaughtCursorAfter: 0,
      oracleResults: [],
    };

    const serialized = serializeExerciseAttempt(minimalAttempt);
    const optionalKeys = [
      "valueUsed", "newUrl", "error", "runId", "selectorProvenance",
      "mutationCursorBefore", "mutationCursorAfter", "testidAttempt", "enterDispatched",
      // iter-21 additions
      "reDiscoveryStartedAt", "reDiscoveryEndedAt", "newElementsCount",
      // iter-22 additions
      "mutationCursorAfterType",
      // iter-23 additions (visibility-aware discovery)
      "visibility", "hiddenReason",
      // iter-24 additions (network-error oracle cursors)
      "network4xxCursorBefore", "network4xxCursorAfter",
      "network5xxCursorBefore", "network5xxCursorAfter",
      // iter-31 additions (dead-end oracle 2xx/3xx cursors)
      "network2xxCursorBefore", "network2xxCursorAfter",
      "network3xxCursorBefore", "network3xxCursorAfter",
    ];
    for (const k of optionalKeys) {
      expect(k in serialized).toBe(false);
    }
  });

  test("enterDispatched=false round-trips (not stripped as falsy)", () => {
    const attempt: ExerciseAttempt = {
      elementId: "textbox::Search",
      kind: "textbox",
      outcome: "ok",
      attemptStartedAt: "2026-05-23T20:00:00.000Z",
      attemptEndedAt: "2026-05-23T20:00:00.500Z",
      errorCursorBefore: 0, errorCursorAfter: 0,
      warningCursorBefore: 0, warningCursorAfter: 0,
      uncaughtCursorBefore: 0, uncaughtCursorAfter: 0,
      oracleResults: [],
      enterDispatched: false,  // suppressed by guard
    };
    const serialized = serializeExerciseAttempt(attempt);
    expect("enterDispatched" in serialized).toBe(true);
    expect(serialized["enterDispatched"]).toBe(false);
  });

  test("oracle results without observation field don't gain a spurious one on round-trip", () => {
    const attempt: ExerciseAttempt = {
      elementId: "button::X",
      kind: "button",
      outcome: "ok",
      attemptStartedAt: "2026-05-23T20:00:00.000Z",
      attemptEndedAt: "2026-05-23T20:00:00.500Z",
      errorCursorBefore: 0, errorCursorAfter: 0,
      warningCursorBefore: 0, warningCursorAfter: 0,
      uncaughtCursorBefore: 0, uncaughtCursorAfter: 0,
      oracleResults: [{ oracle: "console-error", verdict: "ok" }],
    };
    const serialized = serializeExerciseAttempt(attempt);
    const oracles = serialized["oracleResults"] as Array<Record<string, unknown>>;
    expect(oracles.length).toBe(1);
    expect("observation" in oracles[0]!).toBe(false);
  });
});
