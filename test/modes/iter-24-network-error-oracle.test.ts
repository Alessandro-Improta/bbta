// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  detectNetworkErrorOnExercise,
  EXERCISE_ORACLE_NAMES,
  runExerciseOracles,
} from "../../src/modes/exerciseOracles.ts";
import type { OracleInput } from "../../src/modes/exerciseOracles.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 24 — unit tests for the network-error oracle (5th exercise oracle).
 *
 * Composition follow-on like iter-18.1 navigation-state oracle. The oracle
 * reads two cursor-deltas threaded into OracleInput by exercise.ts:
 *   - network4xxDelta — count of 4xx-status responses during the act window
 *   - network5xxDelta — count of 5xx-status responses during the act window
 *
 * Verdict matrix:
 *   - outcome !== "ok"                          → "n/a"  (act didn't complete cleanly)
 *   - network5xxDelta > 0                       → "violation" (server-error class)
 *   - network4xxDelta > 0                       → "violation" (client-error class, e.g. 401/403/404)
 *   - both deltas === 0 OR undefined            → "ok"
 *
 * Closed-enum doctrine: EXERCISE_ORACLE_NAMES extended 4→5 with "network-error"
 * — asserted verbatim against the canonical array to catch drift.
 *
 * Operational rationale (handoff iter-22 rank-5): the May-23 target-site
 * session found a real 401 on an authenticated API call
 * via exactly this signal class, currently surfaced only at the explore.ts
 * step level rather than per-attempt. Iter-24 promotes it to the oracle
 * layer so the SiteMap captures the failure per element + per attempt with
 * full provenance.
 *
 * Backcompat: networkXxxDelta fields are additive optional on OracleInput;
 * undefined treated as 0. iter-11..23 OracleInput sites that don't supply
 * the new fields continue to work — the oracle returns "ok" on absence,
 * matching the iter-18.2 mutationDelta fallback discipline.
 */

const buttonElement: DiscoveredElement = {
  ref: "e1",
  kind: "button",
  label: "Save",
  attributes: {},
};

function inputBase(outcome: OracleInput["outcome"]): OracleInput {
  return {
    element: buttonElement,
    outcome,
    errorDelta: 0,
    warningDelta: 0,
    uncaughtDelta: 0,
    newUrlPresent: false,
    mutationDelta: 0,
  };
}

describe("EXERCISE_ORACLE_NAMES closed-enum extension (ISC-201; updated for iter-28)", () => {
  test("contains six oracle names in canonical order with dead-end last (iter-28 extension)", () => {
    expect([...EXERCISE_ORACLE_NAMES]).toEqual([
      "console-error",
      "navigation-state",
      "dom-mutation",
      "textbox-enter-mutation",
      "network-error",
      "dead-end",
    ]);
  });
});

describe("detectNetworkErrorOnExercise — verdict matrix (ISC-202..ISC-207)", () => {
  test("outcome !== 'ok' → n/a (regardless of deltas)", () => {
    const r = detectNetworkErrorOnExercise({
      ...inputBase("actError"),
      network4xxDelta: 3,
      network5xxDelta: 1,
    });
    expect(r.oracle).toBe("network-error");
    expect(r.verdict).toBe("n/a");
    expect(r.observation).toContain("act path didn't complete cleanly");
  });

  test("outcome=ok + no 4xx + no 5xx → ok", () => {
    const r = detectNetworkErrorOnExercise({
      ...inputBase("ok"),
      network4xxDelta: 0,
      network5xxDelta: 0,
    });
    expect(r.verdict).toBe("ok");
    expect(r.observation).toBeUndefined();
  });

  test("outcome=ok + network5xxDelta > 0 → violation (server-error class wins)", () => {
    const r = detectNetworkErrorOnExercise({
      ...inputBase("ok"),
      network4xxDelta: 0,
      network5xxDelta: 2,
    });
    expect(r.verdict).toBe("violation");
    expect(r.observation).toContain("5xx");
    expect(r.observation).toContain("2");
  });

  test("outcome=ok + network4xxDelta > 0 → violation (client-error class)", () => {
    const r = detectNetworkErrorOnExercise({
      ...inputBase("ok"),
      network4xxDelta: 1,
      network5xxDelta: 0,
    });
    expect(r.verdict).toBe("violation");
    expect(r.observation).toContain("4xx");
    expect(r.observation).toContain("1");
  });

  test("outcome=ok + BOTH 4xx and 5xx → violation, observation names both classes", () => {
    const r = detectNetworkErrorOnExercise({
      ...inputBase("ok"),
      network4xxDelta: 2,
      network5xxDelta: 3,
    });
    expect(r.verdict).toBe("violation");
    expect(r.observation).toContain("4xx");
    expect(r.observation).toContain("5xx");
    expect(r.observation).toContain("2");
    expect(r.observation).toContain("3");
  });

  test("absent delta fields treated as 0 (backcompat with iter-11..23 OracleInput sites)", () => {
    const r = detectNetworkErrorOnExercise(inputBase("ok"));
    expect(r.verdict).toBe("ok");
  });

  test("element.kind included in violation observation (iter-18.1 pattern)", () => {
    const r = detectNetworkErrorOnExercise({
      ...inputBase("ok"),
      network4xxDelta: 1,
      network5xxDelta: 0,
    });
    expect(r.observation).toContain("button");
  });

  test("hiddenSkipped outcome → n/a (iter-23 outcome handled by the !=='ok' guard)", () => {
    const r = detectNetworkErrorOnExercise({
      ...inputBase("hiddenSkipped"),
      network4xxDelta: 5,
      network5xxDelta: 5,
    });
    expect(r.verdict).toBe("n/a");
  });
});

describe("runExerciseOracles integration (ISC-208; iter-28 extends 5→6)", () => {
  test("returns 6 results, network-error at index 4, dead-end at index 5", () => {
    const results = runExerciseOracles({
      ...inputBase("ok"),
      network4xxDelta: 0,
      network5xxDelta: 0,
    });
    expect(results.length).toBe(6);
    expect(results[4]?.oracle).toBe("network-error");
    expect(results[5]?.oracle).toBe("dead-end");
  });

  test("all 6 oracle names appear once each in canonical order", () => {
    const results = runExerciseOracles(inputBase("ok"));
    const names = results.map((r) => r.oracle);
    expect(names).toEqual([
      "console-error",
      "navigation-state",
      "dom-mutation",
      "textbox-enter-mutation",
      "network-error",
      "dead-end",
    ]);
  });

  test("EXERCISE_ORACLE_NAMES.length asserts via enum length, not hardcoded N (iter-14 pattern)", () => {
    // Doctrine: never hardcode oracleResults.length === N — always assert
    // against EXERCISE_ORACLE_NAMES.length so iter-N+ adds don't cascade-break.
    const results = runExerciseOracles(inputBase("ok"));
    expect(results.length).toBe(EXERCISE_ORACLE_NAMES.length);
  });
});
