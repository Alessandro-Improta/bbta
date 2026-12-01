// SPDX-License-Identifier: Apache-2.0

/**
 * Exercise oracles (iter 14).
 *
 * An exercise oracle runs after `driver.act()` completes and the quiescence
 * settle delay drains, and returns an `OracleResult` describing what it
 * observed during the act window. Oracles read the per-class cursor deltas
 * (Advisor iter-13 post-BUILD: per-class split prevents warning noise from
 * poisoning error-oracle verdicts).
 *
 * Iter-14 lands the FIRST oracle (console-error). Iter 15+ adds:
 *   - navigation-state oracle: URL change matches expectation per action
 *   - dom-mutation oracle: DOM diff detected within the act window
 *   - network-error oracle: 4xx/5xx during the act span
 *
 * The composition pattern is intentionally flat: `runExerciseOracles` calls
 * each registered oracle in order, collects the results into a single
 * `OracleResult[]`. Adding an oracle is one new function + one new entry in
 * the EXERCISE_ORACLE_NAMES + one push in `runExerciseOracles`.
 *
 * Verdict semantics (locked at iter 14):
 *   - "ok"        — oracle observed the expected/clean state during the window
 *   - "violation" — oracle observed a defect signal (e.g., a console.error)
 *   - "n/a"       — oracle could not interpret the window (e.g., act didn't
 *                   complete cleanly, so cursor deltas are not meaningful as
 *                   "the act caused this")
 */

import type { DiscoveredElement } from "../coverage/elementDiscovery.ts";
import type { ExerciseOutcome, OracleResult } from "./exercise.ts";

export const EXERCISE_ORACLE_NAMES = ["console-error", "navigation-state", "dom-mutation", "textbox-enter-mutation", "network-error", "dead-end"] as const;

export type ExerciseOracleName = (typeof EXERCISE_ORACLE_NAMES)[number];

export interface OracleInput {
  readonly element: DiscoveredElement;
  readonly outcome: ExerciseOutcome;
  /** errorCursorAfter - errorCursorBefore — count of new console.error events during the window. */
  readonly errorDelta: number;
  /** warningCursorAfter - warningCursorBefore. */
  readonly warningDelta: number;
  /** uncaughtCursorAfter - uncaughtCursorBefore. */
  readonly uncaughtDelta: number;
  /** Iter 18.1: true if the act path reported a newUrl (navigation occurred). Optional for backward-compat — undefined treated as false. */
  readonly newUrlPresent?: boolean;
  /** Iter 18.2: mutationCursorAfter - mutationCursorBefore — count of MutationRecords observed during the act window. Optional for backward-compat — undefined treated as 0. */
  readonly mutationDelta?: number;
  /** Iter 22: mutationCursorAfter - mutationCursorAfterType — count of MutationRecords observed between type-fill-settle and Enter-dispatch-settle on textbox attempts with Enter dispatch attempted. Optional — undefined when slicing isn't applicable (non-textbox or no Enter attempt). */
  readonly enterMutationDelta?: number;
  /** Iter 22: enterDispatched flag (mirrors ExerciseAttempt.enterDispatched). Lets the textbox-enter-mutation oracle distinguish "Enter actually dispatched" vs "Enter was suppressed by guard." */
  readonly enterDispatched?: boolean;
  /** Iter 24: network4xxCursorAfter - network4xxCursorBefore — count of 4xx-status responses observed during the act window. Optional for backward-compat — undefined treated as 0. Populated by captureScript's fetch+XHR proxy. */
  readonly network4xxDelta?: number;
  /** Iter 24: network5xxCursorAfter - network5xxCursorBefore — count of 5xx-status responses observed during the act window. Optional — undefined treated as 0. Distinct from 4xx because server-error has a different verdict semantic than client-error (404 on a stale link is recoverable; 503 on a Save click is not). */
  readonly network5xxDelta?: number;
  /** Iter 31: network2xxCursorAfter - network2xxCursorBefore — count of 2xx-status responses observed during the act window. Optional — undefined treated as 0. Used by dead-end oracle's positive-signal OR: delta > 0 means the click was wired (a successful backend round-trip fired). Closes iter-28's documented "silent 200-POST without DOM update" false-positive class. */
  readonly network2xxDelta?: number;
  /** Iter 31: network3xxCursorAfter - network3xxCursorBefore — count of 3xx-status responses observed during the act window. Optional — undefined treated as 0. Same role as network2xxDelta in the dead-end positive-signal OR — redirects surfacing through the captureScript proxy are still evidence of wired-up behaviour. */
  readonly network3xxDelta?: number;
}

/**
 * Run every registered exercise oracle against the input, return the
 * collected results. Order is determined by EXERCISE_ORACLE_NAMES.
 */
export function runExerciseOracles(input: OracleInput): OracleResult[] {
  return [
    detectConsoleErrorOnExercise(input),
    detectNavigationStateOnExercise(input),
    detectDomMutationOnExercise(input),
    detectTextboxEnterMutationOnExercise(input),
    detectNetworkErrorOnExercise(input),
    detectDeadEndOnExercise(input),
  ];
}

/**
 * Console-error oracle: violation when at least one new console.error fired
 * during the act window. Per-class isolation is essential — a warning or
 * uncaught fired during the window does NOT trigger this oracle (those are
 * handled by their own oracles in iter 15+).
 *
 * The oracle is n/a (not applicable) when outcome !== "ok": the act didn't
 * complete cleanly, so the cursor delta isn't interpretable as "the act
 * caused this error" — the error might predate the act or have nothing to
 * do with it.
 */
export function detectConsoleErrorOnExercise(input: OracleInput): OracleResult {
  if (input.outcome !== "ok") {
    return {
      oracle: "console-error",
      verdict: "n/a",
      observation: `outcome=${input.outcome}; act path didn't complete cleanly`,
    };
  }
  if (input.errorDelta > 0) {
    return {
      oracle: "console-error",
      verdict: "violation",
      observation: `+${input.errorDelta} console.error(s) during act window on ${input.element.kind}`,
    };
  }
  return { oracle: "console-error", verdict: "ok" };
}

/**
 * Navigation-state oracle (iter 18.1): regression detector for unexpected
 * navigation triggered by an exercise attempt.
 *
 * Verdict semantics:
 *   - outcome !== "ok"            → "n/a" (act didn't complete cleanly)
 *   - kind === "button" AND nav   → "violation" (button click navigated unexpectedly)
 *   - kind === "button" AND !nav  → "ok" (no navigation, expected for most buttons)
 *   - kind === "textbox"          → "n/a" (textbox fills are not in scope; navigation
 *                                          from a fill is a downstream effect, not the
 *                                          fill's direct semantic)
 *   - kind === "link" / "combobox" → unreachable in practice (these outcomes are
 *                                    "unsupportedKind" so the earlier branch wins)
 *
 * Honest framing (iter 14 caveat 3): this is a NEGATIVE-effect oracle —
 * "navigation happened where it shouldn't have" — NOT a positive-effect
 * oracle that would unblock `meaningfulExerciseRatio`. The DOM-mutation
 * oracle (iter 18.2+) is the positive-effect surface; navigation-state
 * sits alongside console-error as a regression detector. Apps that legit-
 * imately navigate from a button (e.g., a "Go to checkout" CTA on a
 * shopping cart) will flag here until the flow registry records the
 * expected destination — the violation is "by default suspicious," not
 * "by default broken." Iter-19+ can layer flow-aware expectation.
 */
export function detectNavigationStateOnExercise(input: OracleInput): OracleResult {
  if (input.outcome !== "ok") {
    return {
      oracle: "navigation-state",
      verdict: "n/a",
      observation: `outcome=${input.outcome}; act path didn't complete cleanly`,
    };
  }
  if (input.element.kind !== "button") {
    return {
      oracle: "navigation-state",
      verdict: "n/a",
      observation: `kind=${input.element.kind}; navigation oracle scoped to button clicks at iter 18.1`,
    };
  }
  const navigated = input.newUrlPresent === true;
  if (navigated) {
    return {
      oracle: "navigation-state",
      verdict: "violation",
      observation: `button click produced unexpected navigation (newUrl reported)`,
    };
  }
  return { oracle: "navigation-state", verdict: "ok" };
}

/**
 * DOM-mutation oracle (iter 18.2): the FIRST positive-effect signal in the
 * system. Closes iter-14 caveat-3 deferral of `meaningfulExerciseRatio`.
 *
 * Verdict semantics (Advisor commitment-boundary lock — "Design A renamed"):
 *   - outcome !== "ok"            → "n/a" (act didn't complete cleanly; mutationDelta
 *                                          isn't interpretable as caused by the act)
 *   - kind !== "button"           → "n/a" (oracle scoped to button at iter 18.2;
 *                                          textbox fills always mutate the input
 *                                          itself — subtree-discrimination requires
 *                                          eval-bridge extension queued for iter 19+)
 *   - mutationDelta > 0           → "ok" (effect observed during act window)
 *   - mutationDelta === 0 or undefined → "n/a" (NO MUTATION OBSERVED IN WINDOW — explicitly
 *                                                NOT verdict='violation'; submit/network/
 *                                                modal-portal/disabled/analytics-only
 *                                                buttons legitimately produce zero
 *                                                mutation. Reserve 'violation' for the
 *                                                day we can distinguish expected-no-
 *                                                mutation from unexpected-no-mutation.)
 *
 * meaningfulExerciseRatio (ISC-112.2) = count(verdict='ok' on dom-mutation oracle for
 *                                              button-kind attempts with outcome=ok)
 *                                       / count(button-kind attempts with outcome=ok).
 *
 * Known limitations at iter 18.2 (documented in ISC-112.2 + here):
 *   - Synchronous-or-within-200ms-settle window only — async/Suspense/transition
 *     mutations beyond DEFAULT_SETTLE_DELAY_MS are missed (iter-15+ network-idle
 *     settle obligation directly fixes this).
 *   - Background DOM activity (clocks, polling, animations) inflates the numerator
 *     uniformly across all attempts. iter-19+ baseline-noise subtraction lands clean
 *     on top of iter-18.2 primitives.
 *   - Shadow-DOM mutations not observed (MutationObserver subtree:true doesn't
 *     traverse shadow roots by default). iter-19+ extends if material.
 */
export function detectDomMutationOnExercise(input: OracleInput): OracleResult {
  if (input.outcome !== "ok") {
    return {
      oracle: "dom-mutation",
      verdict: "n/a",
      observation: `outcome=${input.outcome}; act path didn't complete cleanly`,
    };
  }
  if (input.element.kind !== "button") {
    return {
      oracle: "dom-mutation",
      verdict: "n/a",
      observation: `kind=${input.element.kind}; dom-mutation oracle scoped to button clicks at iter 18.2 (textbox subtree-discrimination deferred to iter 19+)`,
    };
  }
  const delta = input.mutationDelta ?? 0;
  if (delta > 0) {
    return {
      oracle: "dom-mutation",
      verdict: "ok",
      observation: `+${delta} DOM mutation(s) during act window on ${input.element.kind} (positive effect observed)`,
    };
  }
  return {
    oracle: "dom-mutation",
    verdict: "n/a",
    observation: `mutationDelta=0; no effect observed in act window (not a defect — submit/network/modal-portal/analytics-only buttons legitimately produce zero mutation)`,
  };
}

/**
 * Iter 22: textbox-enter-mutation oracle — sub-attempt slicing for textbox
 * attempts that dispatched Enter (iter-20 primitive). Where iter-18.2's
 * dom-mutation oracle reads the combined window (cursorsBefore→cursorsAfter)
 * and is scoped to button kind, this oracle reads the ENTER-ONLY slice
 * (cursorsAfterType→cursorsAfter) and is scoped to textbox kind.
 *
 * Verdict semantics (A-renamed pattern matching iter-18.2):
 *   - outcome !== "ok"                                 → "n/a" (act didn't complete)
 *   - kind !== "textbox"                               → "n/a" (oracle scoped to textbox)
 *   - enterDispatched !== true                         → "n/a" (no Enter to attribute)
 *   - enterMutationDelta > 0 AND kind=textbox          → "ok" (Enter caused observable effect beyond type-fill)
 *   - enterMutationDelta === 0 AND kind=textbox        → "n/a" (Enter was no-op; e.g. search re-filter)
 *
 * No `violation` until expected-vs-unexpected-no-Enter-effect can be
 * distinguished (same restraint as iter-18.2).
 *
 * Monotonicity assert (Advisor gap 5): the caller is expected to maintain
 * mutationCursorBefore <= mutationCursorAfterType <= mutationCursorAfter.
 * If `enterMutationDelta < 0` reaches this oracle, the caller has an
 * ordering bug — surface it via verdict observation rather than swallowing.
 */
export function detectTextboxEnterMutationOnExercise(input: OracleInput): OracleResult {
  if (input.outcome !== "ok") {
    return {
      oracle: "textbox-enter-mutation",
      verdict: "n/a",
      observation: `outcome=${input.outcome}; act path didn't complete cleanly`,
    };
  }
  if (input.element.kind !== "textbox") {
    return {
      oracle: "textbox-enter-mutation",
      verdict: "n/a",
      observation: `kind=${input.element.kind}; textbox-enter-mutation oracle scoped to textbox attempts at iter 22`,
    };
  }
  if (input.enterDispatched !== true) {
    return {
      oracle: "textbox-enter-mutation",
      verdict: "n/a",
      observation: `enterDispatched=${input.enterDispatched ?? "undefined"}; no Enter dispatch to attribute mutation to (guard suppressed OR no Enter attempted)`,
    };
  }
  const delta = input.enterMutationDelta ?? 0;
  if (delta < 0) {
    return {
      oracle: "textbox-enter-mutation",
      verdict: "n/a",
      observation: `enterMutationDelta=${delta} (NEGATIVE — ordering bug upstream: mutationCursorAfterType > mutationCursorAfter; caller violated monotonicity invariant)`,
    };
  }
  if (delta > 0) {
    return {
      oracle: "textbox-enter-mutation",
      verdict: "ok",
      observation: `+${delta} DOM mutation(s) during Enter-dispatch window on textbox (positive effect observed beyond type-fill)`,
    };
  }
  return {
    oracle: "textbox-enter-mutation",
    verdict: "n/a",
    observation: `enterMutationDelta=0; Enter was a no-op (e.g. search re-filter with same query, or app that ignores Enter on this input)`,
  };
}

/**
 * Iter 24 — Network-error oracle (5th in EXERCISE_ORACLE_NAMES).
 *
 * Composition follow-on like iter-18.1 navigation-state: reads cursor deltas
 * threaded into OracleInput by exercise.ts, no new design surface.
 *
 * Verdict semantics:
 *   - outcome !== "ok"                       → "n/a"        (act didn't complete cleanly;
 *                                                            network entries during the
 *                                                            window aren't attributable
 *                                                            to the act)
 *   - network5xxDelta > 0 OR network4xxDelta > 0  → "violation"  (a 4xx OR 5xx response
 *                                                            fired during the act window;
 *                                                            both classes wrap into a
 *                                                            single violation with
 *                                                            class-naming observation)
 *   - both === 0 (or undefined backcompat)   → "ok"         (no error-class responses)
 *
 * Class distinction in observation text (NOT verdict):
 *   - 5xx is named first if present (server-error class wins primacy in messaging)
 *   - 4xx + 5xx together name both classes with their counts
 *   - 4xx only names the 4xx count
 *
 * iter-25+ refinement candidates: flow-registry context (like iter-18.1 nav-state),
 * URL-pattern filtering (so analytics 404s on tracker endpoints don't trip every
 * attempt), per-status-code sub-verdict (401 = "user-auth recoverable" vs 503 =
 * "infra down hard"). iter-24 ships the violation/ok binary at the class level;
 * the SiteMap observation text gives operators enough provenance to refine
 * thresholds offline.
 *
 * Backcompat: network{4xx,5xx}Delta absent on iter-11..23 OracleInput sites
 * (none in-tree once exercise.ts is updated) read as 0 — oracle returns "ok"
 * by default rather than spuriously violating. Matches the iter-18.2
 * mutationDelta fallback discipline.
 */
export function detectNetworkErrorOnExercise(input: OracleInput): OracleResult {
  if (input.outcome !== "ok") {
    return {
      oracle: "network-error",
      verdict: "n/a",
      observation: `outcome=${input.outcome}; act path didn't complete cleanly`,
    };
  }
  const d4 = input.network4xxDelta ?? 0;
  const d5 = input.network5xxDelta ?? 0;
  if (d5 === 0 && d4 === 0) {
    return { oracle: "network-error", verdict: "ok" };
  }
  let observation: string;
  if (d5 > 0 && d4 > 0) {
    observation = `${d5} 5xx response(s) AND ${d4} 4xx response(s) during act window on ${input.element.kind}`;
  } else if (d5 > 0) {
    observation = `${d5} 5xx response(s) during act window on ${input.element.kind}`;
  } else {
    observation = `${d4} 4xx response(s) during act window on ${input.element.kind}`;
  }
  return {
    oracle: "network-error",
    verdict: "violation",
    observation,
  };
}

/**
 * Iter 28 — Dead-end oracle (6th in EXERCISE_ORACLE_NAMES).
 *
 * Multi-oracle horizon kickoff. Closes original ideation ISC-28 ("click with
 * no observable DOM/URL change within N seconds = anomaly") as a CANDIDATE
 * signal that lives in oracleResults[].meta for iter-29's cross-state
 * inconsistency oracle to read and convert into a verdict.
 *
 * Three Advisor-refined design choices (locked in iter-28 Decisions):
 *
 *   1. KIND-AGNOSTIC — fires on button, link, textbox, combobox alike. The
 *      OR-composed positive-signal definition (mutation OR enter-mutation OR
 *      navigation OR network) is well-defined across all kinds, unlike
 *      iter-18.2's dom-mutation oracle which is button-scoped because the
 *      mutation-only signal would over-fire on textbox input-self mutation.
 *      Future iterations: DO NOT "fix" this back to button-only. The n/a-
 *      candidate verdict semantic is what makes agnostic-scope safe; only
 *      iter-29's cross-state diff promotes candidate to defect-bearing
 *      signal, and that requires kind-agnostic substrate.
 *
 *   2. STRUCTURED `meta` ON OracleResult — required, not optional. iter-29
 *      will diff dead-end results across SiteMap states; freeform observation
 *      strings would force iter-29 to parse English. Meta carries the raw
 *      signal counts AND a stable `elementIdentity` tuple ({kind, label})
 *      iter-29 joins on. Decide identity contract here, not iter-29 — retro-
 *      fitting an identity scheme onto persisted oracleResults is painful.
 *
 *   3. NETWORK SIGNALS (2xx + 3xx + 4xx + 5xx) IN POSITIVE-SIGNAL OR — a
 *      click that fires ANY network response is NOT dead-end (it was wired
 *      to something, whatever the response class). Network-error oracle owns
 *      the failure verdict separately for 4xx/5xx; orthogonal verdicts.
 *
 *      Iter 31 closure: the iter-28 documented "silent 200-POST with no DOM
 *      update" false-positive class is now closed by tracking 2xx/3xx in
 *      captureScript and adding them to the OR composition. A successful
 *      backend round-trip with no UI change is a different defect class
 *      (UI-sync) caught by inconsistency oracle cross-state — not dead-end.
 *      Known acquired limitation: idle 2xx traffic during the act window
 *      (heartbeats, analytics polling) can produce false-negatives for truly
 *      dead-end clicks. Trade-off accepted; inconsistency oracle catches the
 *      class cross-state. Beacon API + Web Workers' fetch remain unobserved
 *      (pre-existing limit from iter-24).
 *
 * Verdict matrix (NO "violation" in v1 — ISC-246 anti):
 *   - outcome !== "ok"                          → "n/a" (incomplete act)
 *   - outcome=ok AND any positive signal        → "ok"  (something happened)
 *   - outcome=ok AND all tracked signals zero   → "n/a" (DEAD-END CANDIDATE)
 *
 * Known v1 blind spots (documented for honesty + future-iter surfacing):
 *   - Idle 2xx traffic (heartbeats, polling) during the act window can
 *     produce false-negatives on truly dead-end clicks (iter-31 trade-off,
 *     accepted: inconsistency oracle catches the class cross-state).
 *   - Beacon API (sendBeacon) and Web Workers' fetch not observed —
 *     pre-existing limit inherited from iter-24's captureScript design.
 *   - Input-self mutation excluded from mutationDelta (iter-18.2 assumption):
 *     textbox type-fill that mutates only the input value itself produces
 *     zero mutationDelta. dead-end candidate on a textbox without Enter,
 *     network, or navigation is THEREFORE the default state; cross-state
 *     inconsistency (iter-29) does the disambiguation.
 *   - Shadow DOM mutations not observed (MutationObserver doesn't traverse
 *     shadow roots by default — iter-18.2 known limit, inherited here).
 */
export function detectDeadEndOnExercise(input: OracleInput): OracleResult {
  const elementIdentity = { kind: input.element.kind, label: input.element.label };
  const mutationDelta = input.mutationDelta ?? 0;
  const enterMutationDelta = input.enterMutationDelta ?? 0;
  const newUrlPresent = input.newUrlPresent === true;
  const network4xxDelta = input.network4xxDelta ?? 0;
  const network5xxDelta = input.network5xxDelta ?? 0;
  const network2xxDelta = input.network2xxDelta ?? 0;
  const network3xxDelta = input.network3xxDelta ?? 0;
  const meta: Record<string, unknown> = {
    mutationDelta,
    enterMutationDelta,
    newUrlPresent,
    network4xxDelta,
    network5xxDelta,
    network2xxDelta,
    network3xxDelta,
    elementIdentity,
  };

  if (input.outcome !== "ok") {
    return {
      oracle: "dead-end",
      verdict: "n/a",
      observation: `outcome=${input.outcome}; act path didn't complete cleanly`,
      meta,
    };
  }

  const positiveSignals: string[] = [];
  if (mutationDelta > 0) positiveSignals.push(`mutationDelta=${mutationDelta}`);
  if (enterMutationDelta > 0) positiveSignals.push(`enterMutationDelta=${enterMutationDelta}`);
  if (newUrlPresent) positiveSignals.push(`newUrlPresent=true`);
  if (network2xxDelta > 0) positiveSignals.push(`network2xxDelta=${network2xxDelta}`);
  if (network3xxDelta > 0) positiveSignals.push(`network3xxDelta=${network3xxDelta}`);
  if (network4xxDelta > 0) positiveSignals.push(`network4xxDelta=${network4xxDelta}`);
  if (network5xxDelta > 0) positiveSignals.push(`network5xxDelta=${network5xxDelta}`);

  if (positiveSignals.length > 0) {
    return {
      oracle: "dead-end",
      verdict: "ok",
      observation: `positive signal(s) observed on ${input.element.kind}: ${positiveSignals.join(", ")}`,
      meta,
    };
  }

  return {
    oracle: "dead-end",
    verdict: "n/a",
    observation: `dead-end candidate on ${input.element.kind}: mutationDelta=0, enterMutationDelta=0, newUrlPresent=false, network4xxDelta=0, network5xxDelta=0 (no tracked positive signal; iter-29 cross-state diff converts candidate → signal)`,
    meta,
  };
}
