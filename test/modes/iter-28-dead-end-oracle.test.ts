// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  detectDeadEndOnExercise,
  EXERCISE_ORACLE_NAMES,
  runExerciseOracles,
} from "../../src/modes/exerciseOracles.ts";
import type { OracleInput } from "../../src/modes/exerciseOracles.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 28 — unit tests for the dead-end oracle (6th exercise oracle).
 *
 * Multi-oracle horizon kickoff. Closes original ideation ISC-28 ("click with
 * no observable DOM/URL change within N seconds = anomaly") with three
 * Advisor-refined design choices:
 *
 *   1. Kind-agnostic — the OR-composed positive-signal definition is
 *      well-defined on all kinds (button, link, textbox, combobox). Iter-18.2's
 *      button-only scope was specific to dom-mutation; dead-end's scope
 *      includes Enter-mutation, navigation, and network signals which span
 *      all element kinds.
 *
 *   2. Structured `meta` on OracleResult — iter-29 (inconsistency oracle)
 *      will read dead-end results from persisted SiteMap and do cross-state
 *      diff. Freeform observation strings would force iter-29 to parse
 *      English; the structured meta field carries signal values + a stable
 *      elementIdentity tuple ({ role, name }) iter-29 can join on.
 *
 *   3. Network signals (4xx + 5xx) in positive-signal OR — a click that
 *      fires a 404 is NOT dead-end (network-error oracle owns the failure
 *      verdict, separately). v1 limitation: 2xx/3xx network calls aren't
 *      tracked by captureScript today, so a successful 200-POST with no DOM
 *      mutation would still be flagged as candidate. iter-29+ candidate:
 *      extend captureScript to track 2xx/3xx so dead-end refines.
 *
 * Verdict matrix:
 *   - outcome !== "ok"                                  → "n/a"  (incomplete act)
 *   - outcome=ok AND ANY positive signal observed       → "ok"   (something happened)
 *   - outcome=ok AND zero across all tracked signals    → "n/a"  (dead-end CANDIDATE)
 *
 * No "violation" verdict in v1 — same restraint as iter-18.2 dom-mutation +
 * iter-22 textbox-enter-mutation. "Expected-vs-unexpected zero-effect" can't
 * be distinguished without history; iter-29's cross-state inconsistency
 * oracle converts CANDIDATE → SIGNAL only when current observation
 * contradicts persisted history.
 *
 * Anti-criterion ISC-246: any v1 transition from candidate-state to verdict
 * "violation" is a doctrine regression caught by the no-violation test below.
 */

const buttonElement: DiscoveredElement = {
  ref: "e1",
  kind: "button",
  label: "Submit",
  attributes: {},
};

const linkElement: DiscoveredElement = {
  ref: "e2",
  kind: "link",
  label: "About",
  attributes: { href: "/about" },
};

const textboxElement: DiscoveredElement = {
  ref: "e3",
  kind: "textbox",
  label: "Email",
  attributes: { type: "email" },
};

const comboboxElement: DiscoveredElement = {
  ref: "e4",
  kind: "combobox",
  label: "Country",
  attributes: {},
};

/** Build a zero-signal OracleInput for the given kind and outcome. */
function inputZero(kind: DiscoveredElement, outcome: OracleInput["outcome"]): OracleInput {
  return {
    element: kind,
    outcome,
    errorDelta: 0,
    warningDelta: 0,
    uncaughtDelta: 0,
    mutationDelta: 0,
    enterMutationDelta: 0,
    enterDispatched: false,
    newUrlPresent: false,
    network4xxDelta: 0,
    network5xxDelta: 0,
    network2xxDelta: 0,
    network3xxDelta: 0,
  };
}

describe("dead-end oracle — registered as 6th in EXERCISE_ORACLE_NAMES (ISC-241, ISC-247)", () => {
  test("EXERCISE_ORACLE_NAMES contains 'dead-end' at position 5 (last)", () => {
    expect(EXERCISE_ORACLE_NAMES).toEqual([
      "console-error",
      "navigation-state",
      "dom-mutation",
      "textbox-enter-mutation",
      "network-error",
      "dead-end",
    ]);
    expect(EXERCISE_ORACLE_NAMES[5]).toBe("dead-end");
    expect(EXERCISE_ORACLE_NAMES.length).toBe(6);
  });

  test("runExerciseOracles returns 6 entries with dead-end at position 5", () => {
    const results = runExerciseOracles(inputZero(buttonElement, "ok"));
    expect(results.length).toBe(6);
    expect(results[5]?.oracle).toBe("dead-end");
  });
});

describe("dead-end oracle — kind-agnostic (ISC-245)", () => {
  test("fires on button kind", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "ok"));
    expect(r.oracle).toBe("dead-end");
    // verdict is determined by signals, not kind — must NOT short-circuit to n/a on kind
    expect(r.observation).toBeTruthy();
  });

  test("fires on link kind", () => {
    const r = detectDeadEndOnExercise(inputZero(linkElement, "ok"));
    expect(r.oracle).toBe("dead-end");
    expect(r.observation).toBeTruthy();
  });

  test("fires on textbox kind", () => {
    const r = detectDeadEndOnExercise(inputZero(textboxElement, "ok"));
    expect(r.oracle).toBe("dead-end");
    expect(r.observation).toBeTruthy();
  });

  test("fires on combobox kind", () => {
    const r = detectDeadEndOnExercise(inputZero(comboboxElement, "ok"));
    expect(r.oracle).toBe("dead-end");
    expect(r.observation).toBeTruthy();
  });
});

describe("dead-end oracle — verdict 'ok' when ANY positive signal (ISC-242)", () => {
  test("mutationDelta > 0 → verdict ok", () => {
    const input = { ...inputZero(buttonElement, "ok"), mutationDelta: 3 };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
  });

  test("enterMutationDelta > 0 → verdict ok", () => {
    const input = {
      ...inputZero(textboxElement, "ok"),
      enterDispatched: true,
      enterMutationDelta: 2,
    };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
  });

  test("newUrlPresent === true → verdict ok", () => {
    const input = { ...inputZero(linkElement, "ok"), newUrlPresent: true };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
  });

  test("network4xxDelta > 0 → verdict ok (still a positive signal of activity)", () => {
    const input = { ...inputZero(buttonElement, "ok"), network4xxDelta: 1 };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
  });

  test("network5xxDelta > 0 → verdict ok", () => {
    const input = { ...inputZero(buttonElement, "ok"), network5xxDelta: 1 };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
  });

  // Iter 31 — 2xx/3xx in positive-signal OR closes iter-28's "silent 200-POST
  // with no DOM update" false-positive class. A click that fires ANY network
  // response is wired (network-error oracle still owns 4xx/5xx failure
  // verdicts separately).
  test("network2xxDelta > 0 → verdict ok (closes iter-28 silent-200-POST false-positive — ISC-291)", () => {
    const input = { ...inputZero(buttonElement, "ok"), network2xxDelta: 1 };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
    expect(r.observation).toContain("network2xxDelta=1");
  });

  test("network3xxDelta > 0 → verdict ok (redirects are still positive signal of wired-up behaviour — ISC-292)", () => {
    const input = { ...inputZero(buttonElement, "ok"), network3xxDelta: 1 };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
    expect(r.observation).toContain("network3xxDelta=1");
  });

  test("network2xxDelta + network3xxDelta both > 0 → verdict ok with both in observation", () => {
    const input = { ...inputZero(buttonElement, "ok"), network2xxDelta: 2, network3xxDelta: 1 };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).toBe("ok");
    expect(r.observation).toContain("network2xxDelta=2");
    expect(r.observation).toContain("network3xxDelta=1");
  });

  test("Anti: network2xxDelta > 0 with outcome=ok cannot produce n/a (ISC-293)", () => {
    // Even on a textbox (the kind most prone to default-n/a candidate state),
    // a positive 2xx signal flips dead-end to ok.
    const input = { ...inputZero(textboxElement, "ok"), network2xxDelta: 1 };
    const r = detectDeadEndOnExercise(input);
    expect(r.verdict).not.toBe("n/a");
  });
});

describe("dead-end oracle — verdict 'n/a' on all-zero signals + outcome ok (ISC-243)", () => {
  test("button with zero signals + outcome=ok → verdict n/a (dead-end candidate)", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "ok"));
    expect(r.verdict).toBe("n/a");
    expect(r.observation).toContain("candidate");
  });

  test("textbox with zero signals + outcome=ok → verdict n/a (kind-agnostic candidate)", () => {
    const r = detectDeadEndOnExercise(inputZero(textboxElement, "ok"));
    expect(r.verdict).toBe("n/a");
  });
});

describe("dead-end oracle — verdict 'n/a' on incomplete act (ISC-244)", () => {
  test("outcome=hiddenSkipped → verdict n/a (act didn't complete cleanly)", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "hiddenSkipped"));
    expect(r.verdict).toBe("n/a");
    expect(r.observation?.toLowerCase()).toContain("outcome");
  });

  test("outcome=unsupportedKind → verdict n/a", () => {
    const r = detectDeadEndOnExercise(inputZero(linkElement, "unsupportedKind"));
    expect(r.verdict).toBe("n/a");
  });

  test("outcome=staleRef → verdict n/a", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "staleRef"));
    expect(r.verdict).toBe("n/a");
  });

  test("outcome=actError → verdict n/a", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "actError"));
    expect(r.verdict).toBe("n/a");
  });

  test("outcome=timeoutExceeded → verdict n/a", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "timeoutExceeded"));
    expect(r.verdict).toBe("n/a");
  });
});

describe("dead-end oracle — anti: no violation verdict in v1 (ISC-246)", () => {
  test("verdict is never 'violation' regardless of signal pattern", () => {
    // Exhaustive: every signal combination on outcome=ok, kind=button.
    // None of these should produce verdict='violation' in v1.
    const patterns: Array<Partial<OracleInput>> = [
      { mutationDelta: 0 },
      { mutationDelta: 100 },
      { enterDispatched: true, enterMutationDelta: 50 },
      { newUrlPresent: true },
      { network4xxDelta: 1, network5xxDelta: 1 },
      { mutationDelta: 10, newUrlPresent: true, network4xxDelta: 1 },
    ];
    for (const patch of patterns) {
      const input = { ...inputZero(buttonElement, "ok"), ...patch };
      const r = detectDeadEndOnExercise(input);
      expect(r.verdict).not.toBe("violation");
    }
  });

  test("verdict is never 'violation' across all outcomes either", () => {
    const outcomes: Array<OracleInput["outcome"]> = [
      "ok",
      "hiddenSkipped",
      "unsupportedKind",
      "staleRef",
      "actError",
      "timeoutExceeded",
    ];
    for (const outcome of outcomes) {
      const r = detectDeadEndOnExercise(inputZero(buttonElement, outcome));
      expect(r.verdict).not.toBe("violation");
    }
  });
});

describe("dead-end oracle — structured meta field (ISC-251, ISC-252, ISC-253)", () => {
  test("meta carries signal breakdown on candidate path", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "ok"));
    expect(r.meta).toBeDefined();
    const meta = r.meta as Record<string, unknown>;
    expect(meta["mutationDelta"]).toBe(0);
    expect(meta["enterMutationDelta"]).toBe(0);
    expect(meta["newUrlPresent"]).toBe(false);
    expect(meta["network4xxDelta"]).toBe(0);
    expect(meta["network5xxDelta"]).toBe(0);
    // Iter 31 — additive meta fields for 2xx/3xx (ISC-294).
    expect(meta["network2xxDelta"]).toBe(0);
    expect(meta["network3xxDelta"]).toBe(0);
  });

  test("meta carries network2xxDelta + network3xxDelta values when non-zero (iter-31 ISC-294)", () => {
    const input = { ...inputZero(buttonElement, "ok"), network2xxDelta: 5, network3xxDelta: 2 };
    const r = detectDeadEndOnExercise(input);
    const meta = r.meta as Record<string, unknown>;
    expect(meta["network2xxDelta"]).toBe(5);
    expect(meta["network3xxDelta"]).toBe(2);
  });

  test("Anti: backcompat — pre-iter-31 input with undefined network2xx/3xxDelta → meta records 0 (ISC-295)", () => {
    // Simulate a caller that doesn't supply the new fields (pre-iter-31 stub
    // construction sites). The oracle must default them to 0 in meta, not
    // leave them undefined.
    const input: OracleInput = {
      element: buttonElement,
      outcome: "ok",
      errorDelta: 0,
      warningDelta: 0,
      uncaughtDelta: 0,
      mutationDelta: 0,
      newUrlPresent: false,
      network4xxDelta: 0,
      network5xxDelta: 0,
      // network2xxDelta + network3xxDelta intentionally absent.
    };
    const r = detectDeadEndOnExercise(input);
    const meta = r.meta as Record<string, unknown>;
    expect(meta["network2xxDelta"]).toBe(0);
    expect(meta["network3xxDelta"]).toBe(0);
    expect(r.verdict).toBe("n/a"); // no positive signals at all
  });

  test("meta carries elementIdentity tuple {kind, label} for iter-29 cross-state join (ISC-252)", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "ok"));
    const meta = r.meta as Record<string, unknown>;
    const identity = meta["elementIdentity"] as { kind?: string; label?: string };
    expect(identity).toBeDefined();
    expect(identity.kind).toBe("button");
    expect(identity.label).toBe("Submit");
  });

  test("meta present on the ok-verdict path too (not just candidate)", () => {
    const input = { ...inputZero(buttonElement, "ok"), mutationDelta: 5 };
    const r = detectDeadEndOnExercise(input);
    expect(r.meta).toBeDefined();
    const meta = r.meta as Record<string, unknown>;
    expect(meta["mutationDelta"]).toBe(5);
  });

  test("meta present on the incomplete-act n/a path so iter-29 can still join", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "hiddenSkipped"));
    expect(r.meta).toBeDefined();
    const meta = r.meta as Record<string, unknown>;
    expect(meta["elementIdentity"]).toBeDefined();
  });
});

describe("dead-end oracle — observation string with signal breakdown (ISC-249)", () => {
  test("candidate observation enumerates the zero signals", () => {
    const r = detectDeadEndOnExercise(inputZero(buttonElement, "ok"));
    expect(r.observation).toContain("mutationDelta=0");
    expect(r.observation).toContain("newUrlPresent=false");
  });

  test("ok observation names the contributing signal", () => {
    const input = { ...inputZero(buttonElement, "ok"), mutationDelta: 7 };
    const r = detectDeadEndOnExercise(input);
    expect(r.observation).toContain("7");
  });
});

describe("dead-end oracle — anti: no regression on the 5 existing oracles (ISC-248)", () => {
  test("on a pure-zero-signal button input, the first 5 oracles produce the same verdicts as iter-27 baseline", () => {
    const results = runExerciseOracles(inputZero(buttonElement, "ok"));
    // Baseline verdicts on (button, ok, all-zero): per iter-22/24 semantics
    // console-error: ok (errorDelta=0); navigation-state: ok (no nav); dom-mutation: n/a (delta=0);
    // textbox-enter-mutation: n/a (kind!=textbox); network-error: ok (no 4xx/5xx).
    expect(results[0]).toMatchObject({ oracle: "console-error", verdict: "ok" });
    expect(results[1]).toMatchObject({ oracle: "navigation-state", verdict: "ok" });
    expect(results[2]).toMatchObject({ oracle: "dom-mutation", verdict: "n/a" });
    expect(results[3]).toMatchObject({ oracle: "textbox-enter-mutation", verdict: "n/a" });
    expect(results[4]).toMatchObject({ oracle: "network-error", verdict: "ok" });
    // Only dead-end (the new 6th) differs:
    expect(results[5]).toMatchObject({ oracle: "dead-end", verdict: "n/a" });
  });

  test("on a button with mutationDelta > 0 + outcome=ok, dom-mutation stays ok and dead-end agrees", () => {
    const input = { ...inputZero(buttonElement, "ok"), mutationDelta: 4 };
    const results = runExerciseOracles(input);
    expect(results[2]).toMatchObject({ oracle: "dom-mutation", verdict: "ok" });
    expect(results[5]).toMatchObject({ oracle: "dead-end", verdict: "ok" });
  });
});
