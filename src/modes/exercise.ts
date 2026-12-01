// SPDX-License-Identifier: Apache-2.0

/**
 * Element exercise loop (M8 iter 12).
 *
 * Builds on iter 11 discovery: takes a list of `DiscoveredElement`s observed
 * on a page, filters via ActionPolicy, plans an ordered exercise sequence
 * (fills before clicks per Advisor pre-BUILD caveat 1), and executes each
 * attempt via the BrowserDriver's opaque-ref `act()` interface.
 *
 * Honest scope (Advisor caveat 3):
 *   ISC-112's "≥70% exercised" in iter 12 is **attempted-exercise ratio**,
 *   NOT observed-effect coverage. We measure that the act path, policy
 *   filter, and substitution pipeline all wire up. Iter 13+ adds post-
 *   exercise oracle observation and a `meaningfulExerciseRatio` alongside
 *   the raw ratio.
 *
 * Outcome instrumentation (Advisor caveat 1):
 *   Per-attempt outcome is a closed enum richer than {ok, fail}. Stale-ref
 *   failures (the dominant failure mode when DOM mutates mid-loop) are a
 *   distinct category so iter 13 sees them as measurable signal, not a
 *   quiet contribution to the miss bucket.
 *
 * Per-element seed (Advisor caveat 2):
 *   Faker substitution uses a per-element seed derived from `${runId}-${seq}`
 *   so two textboxes on two pages don't collide on the same generated email
 *   (which would look like exercise success but fail `email already exists`
 *   validation when iter 13 wires up post-exercise observation).
 */

import type { BrowserDriver, Ref } from "../drivers/BrowserDriver.ts";
import { asRef } from "../drivers/BrowserDriver.ts";
import type { DiscoveredElement, ElementKind } from "../coverage/elementDiscovery.ts";
import { elementIdentifier } from "../coverage/elementDiscovery.ts";
import { substitute } from "../data/testData.ts";
import { runExerciseOracles } from "./exerciseOracles.ts";
import { actByRoleAndLabel, actByTestId } from "../drivers/selectorResolver.ts";

/**
 * Iter 17 — selector resolution provenance. Records which resolution
 * strategy produced this attempt. Iter-17 closed enumeration:
 *   - "role-and-label"        — resolved via actByRoleAndLabel(role, label) [PRIMARY iter-17 path]
 *   - "unlabeled-skipped"     — element had no label, click path skipped
 *   - "ambiguous-skipped"     — ≥2 elements matched role+label, click path skipped
 *   - "no-match-skipped"      — 0 elements matched role+label, click path skipped
 *   - "n/a"                   — textbox fills (driver.act path), non-click outcomes
 *
 * Forward-compat (Advisor iter-16.5 lockdown): iter-18+ may extend with
 * "testid", "aria-label", "text-content-fallback" once captureScript surfaces
 * those attributes. Schema pattern at SiteMap.json pre-reserves those names.
 */
export type SelectorProvenance =
  | "role-and-label"
  | "testid"
  | "unlabeled-skipped"
  | "ambiguous-skipped"
  | "no-match-skipped"
  | "n/a";

/**
 * Iter 19 — testid attempt diagnostic (Advisor Q2 (b') refinement).
 * Sibling field on ExerciseAttempt that records the outcome of a testid
 * resolution attempt when one was made. Lets the inconsistency oracle (iter-
 * 20+) detect duplicate-testid drift on apps that violate uniqueness without
 * the testid path's silence destroying the signal.
 *
 *   fellThrough=true   — testid was tried, matchedCount=0 or matchedCount>1,
 *                         attempt fell through to actByRoleAndLabel
 *   fellThrough=false  — testid was tried and resolved (matchedCount=1)
 *
 * Optional/additive: attempts that never tried testid (no data-testid attr
 * on the element) don't carry the field.
 */
export interface TestIdAttempt {
  readonly matchedCount: number;
  readonly fellThrough: boolean;
}

export const EXERCISE_OUTCOMES = [
  "ok",
  "staleRef",
  "filterRejected",
  "actError",
  "unsupportedKind",
  "navigationAbort",
  "timeoutExceeded",
  // Iter 23 — visibility-aware discovery. Element was discovered via
  // queryHiddenInteractives eval-bridge (CSS-hidden; Interceptor's inspect
  // tree skipped it). Exercise loop short-circuits at the top of
  // exerciseElement — no driver.act / driver.dispatchKey / driver.eval call.
  // Reveal mechanism (hover-then-act, focus-within, aria-expanded toggle)
  // is the iter-24+ design surface; iter-23 ships discovery only so one iter
  // of operational data on TodoMVC informs that next surface.
  "hiddenSkipped",
] as const;

export type ExerciseOutcome = (typeof EXERCISE_OUTCOMES)[number];

/**
 * Iter 13: parallel-field plumbing for iter 14's oracle integration. Each
 * exercise attempt may carry zero or more oracle observations. At iter 13
 * this is ALWAYS an empty array — the field exists so iter 14 can populate
 * it without forcing every consumer to handle "field present vs missing."
 *
 * The minimum shape locked here is contract for iter 14: oracle name +
 * verdict + optional human-readable observation. Schema enforces
 * additionalProperties=false so iter 14+ adds fields explicitly, not by
 * silent drift.
 */
export interface OracleResult {
  readonly oracle: string;
  readonly verdict: "ok" | "violation" | "n/a";
  readonly observation?: string;
  /**
   * Iter 28 — structured signal breakdown. Optional so existing oracles
   * (iter-14 through iter-24) continue to pass typecheck without changes.
   * The dead-end oracle uses this to surface mutation/enter/url/network
   * deltas plus a stable `elementIdentity` tuple ({kind, label}) that
   * iter-29's cross-state inconsistency oracle joins on. Freeform values
   * are intentional — each oracle owns its meta schema.
   */
  readonly meta?: Record<string, unknown>;
}

export interface ExerciseOptions {
  /** Per-attempt act() timeout in ms; outcome becomes `timeoutExceeded` if exceeded. Default 5000. */
  readonly timeoutMs?: number;
  /** Fixed quiescence settle delay after a successful act() before reading post-act capturedEvents. Default 200. Set to 0 in unit tests. */
  readonly settleDelayMs?: number;
}

export const DEFAULT_EXERCISE_TIMEOUT_MS = 5000;
export const DEFAULT_SETTLE_DELAY_MS = 200;

export interface ExerciseAttempt {
  /** Canonical cross-run identifier from elementIdentifier(). */
  readonly elementId: string;
  readonly kind: ElementKind;
  readonly outcome: ExerciseOutcome;
  /** Generated/curated value used for textbox fills; undefined for clicks. */
  readonly valueUsed?: string;
  /** New URL after action, if driver reported one. Used by Explore to detect navigation. */
  readonly newUrl?: string;
  /** Free-form error message if outcome ∈ {staleRef, actError, timeoutExceeded}. */
  readonly error?: string;
  /** Run id this attempt happened in. Iter 12 backfill (Advisor post-BUILD): present at write-time so iter 13+'s run-scoped oracle observation can join attempts by runId. Optional for backward-compat with iter-11 SiteMap entries (none in-tree). */
  readonly runId?: string;
  /** ISO timestamp captured right before driver.act() is invoked. Iter 12 backfill: iter 13's quiescence-aware capturedEvents readback uses this paired with attemptEndedAt as the event-window cursor for iter 14+ oracle observation. */
  readonly attemptStartedAt: string;
  /** ISO timestamp captured right after driver.act() returns or throws (and the quiescence settle delay completes for ok outcomes). End cursor for event-window slicing. */
  readonly attemptEndedAt: string;
  /**
   * Per-class event cursors (Advisor post-BUILD iter-13 caveat): the three
   * event classes are split rather than summed so iter-14 oracles can read
   * them independently. A console-error oracle wants `errorCursorAfter -
   * errorCursorBefore`; collapsing to a sum forces the oracle to either
   * over-trigger on warnings (noise) or redesign the schema mid-iter.
   *
   * Each pair is captured (before, after-settle) around driver.act(). Zero
   * for skipped paths (unsupportedKind, filterRejected, navigationAbort)
   * where no act() call happens.
   */
  readonly errorCursorBefore: number;
  readonly errorCursorAfter: number;
  readonly warningCursorBefore: number;
  readonly warningCursorAfter: number;
  readonly uncaughtCursorBefore: number;
  readonly uncaughtCursorAfter: number;
  /**
   * Iter 18.2: per-class mutation cursors — same shape as error cursors but
   * tracks the MutationObserver counter. Optional/additive for backward-
   * compat (iter-17 entries don't carry them). Always populated by iter-18.2+
   * runtime via cursorsToFields; iter-19 persistence fix at explore.ts
   * serializer ensures they reach the SiteMap.
   */
  readonly mutationCursorBefore?: number;
  readonly mutationCursorAfter?: number;
  /** Iter 24: count of 4xx-status responses observed BEFORE driver.act(). Optional/additive — pre-iter-24 attempts emit none. */
  readonly network4xxCursorBefore?: number;
  /** Iter 24: count of 4xx-status responses observed AFTER act + settle. Delta is the 4xx-class network-error count during the act window — network-error oracle reads this to produce its verdict. */
  readonly network4xxCursorAfter?: number;
  /** Iter 24: count of 5xx-status responses observed BEFORE driver.act(). Optional/additive. */
  readonly network5xxCursorBefore?: number;
  /** Iter 24: count of 5xx-status responses observed AFTER act + settle. Delta is the 5xx-class network-error count during the act window. */
  readonly network5xxCursorAfter?: number;
  /** Iter 31: count of 2xx-status responses observed BEFORE driver.act(). Optional/additive — pre-iter-31 attempts emit none. Used by dead-end oracle's positive-signal OR (delta > 0 ⇒ click was wired). */
  readonly network2xxCursorBefore?: number;
  /** Iter 31: count of 2xx-status responses observed AFTER act + settle. Delta is the 2xx-class success count during the act window. */
  readonly network2xxCursorAfter?: number;
  /** Iter 31: count of 3xx-status responses observed BEFORE driver.act(). Optional/additive — pre-iter-31 attempts emit none. */
  readonly network3xxCursorBefore?: number;
  /** Iter 31: count of 3xx-status responses observed AFTER act + settle. Delta is the 3xx-class redirect count during the act window. */
  readonly network3xxCursorAfter?: number;
  /**
   * Iter 14: populated by runExerciseOracles() with one OracleResult per
   * registered oracle. At iter 14, that's exactly one entry (console-error).
   * Iter 15+ extends this to multiple entries (navigation-state, etc.).
   *
   * Parallel-field design keeps oracle disagreement orthogonal to the
   * act-outcome enum (Advisor iter-12 post-BUILD: "outcome and act are
   * orthogonal — don't mutate outcome with oracle disagreement").
   */
  readonly oracleResults: readonly OracleResult[];
  /**
   * Iter 17: resolution provenance — which strategy produced this attempt.
   * See SelectorProvenance type for the closed enumeration. Optional for
   * backward-compat with iter-11..16 vault entries (none in-tree carry it).
   */
  readonly selectorProvenance?: SelectorProvenance;
  /**
   * Iter 19 (Advisor Q2 (b') refinement): testid resolution diagnostic. Set
   * when a testid path was attempted regardless of whether it succeeded.
   * Lets iter-20+ duplicate-testid drift oracle detect uniqueness violations
   * without the silent fall-through destroying the signal. Absent when no
   * testid was on the element.
   */
  readonly testidAttempt?: TestIdAttempt;
  /**
   * Iter 20: Enter-commit primitive. Present ONLY on textbox attempts (absent
   * on button/link/combobox). True when dispatchKey(ref,"Enter") fired and
   * returned without throwing; false when suppressed by any of the four
   * exclusion guards (aria-multiline=true, role=searchbox, type=search,
   * enclosing form has sibling submit button) OR when dispatchKey threw.
   *
   * Persistence path: in-memory at exercise.ts → serializedAttempts in
   * explore.ts → SiteMap.json (optional/additive — iter-19 entries don't
   * carry it). iter-21+ refinement candidates: split into separate sub-
   * attempt with own cursor pair (current iter-20 uses extended cursor
   * window — type + Enter share the textbox attempt's cursorsBefore/After);
   * record exclusion-guard reason in a sibling diagnostic field.
   */
  readonly enterDispatched?: boolean;
  /**
   * Iter 22: intermediate mutation cursor — captured between type-fill-settle
   * AND Enter-dispatch on textbox attempts that attempted Enter dispatch
   * (regardless of dispatch outcome — both enterDispatched=true and =false
   * paths populate it when the dispatch was even attempted). Lets the
   * iter-22 textbox-enter-mutation oracle slice the existing combined-window
   * mutationCursorBefore→mutationCursorAfter into:
   *   typeMutationDelta = mutationCursorAfterType - mutationCursorBefore
   *   enterMutationDelta = mutationCursorAfter - mutationCursorAfterType
   * Monotonicity invariant (Advisor gap 5): mutationCursorBefore <=
   * mutationCursorAfterType <= mutationCursorAfter. If this ever fails,
   * it's an ordering bug, not an oracle bug — the oracle asserts loudly.
   * Absent on attempts that didn't reach the Enter-dispatch decision
   * (non-textbox, textbox without value, kind != textbox).
   */
  readonly mutationCursorAfterType?: number;
  /**
   * Iter 21 instrumentation (Advisor commitment-boundary recommendation):
   * timing window for the post-act re-discovery pass triggered by this
   * attempt. Populated by explore.ts re-discovery block ONLY on the
   * triggering attempt (the one with enterDispatched=true that caused
   * re-discovery to run). All three fields land together or not at all.
   *
   * `reDiscoveryStartedAt` — ISO timestamp captured before the re-discovery
   *   settle delay starts.
   * `reDiscoveryEndedAt` — ISO timestamp captured after the re-extracted
   *   elements have been merged into the discovered set (but BEFORE the
   *   newly-discovered elements are exercised; that's separate per-attempt
   *   timing on each new element's own ExerciseAttempt record).
   * `newElementsCount` — number of NEW interactive elements discovered
   *   post-act (delta vs entry-time discovered set for this state-visit).
   *
   * Future iter-22+ tuning uses these as the empirical signal — settle
   * delay too short manifests as newElementsCount=0 on attempts that should
   * have revealed structure (cross-validate vs drift oracle on next visit).
   */
  readonly reDiscoveryStartedAt?: string;
  readonly reDiscoveryEndedAt?: string;
  readonly newElementsCount?: number;
  /**
   * Iter 23 — visibility provenance carried forward from the DiscoveredElement.
   * Present iff the element was discovered via the iter-23 hidden-supplement
   * query (queryHiddenInteractives). On a hiddenSkipped attempt this is
   * "hidden"; on the normal path it's absent (interpreted downstream as
   * "visible"). Backcompat: iter-11..22 SiteMaps have neither field; the
   * downstream coverage / oracle paths treat absent as visible.
   */
  readonly visibility?: "visible" | "hidden";
  /**
   * Iter 23 — present iff visibility==="hidden". One of the four closed-enum
   * HIDDEN_REASONS values from selectorResolver.ts. Records WHY the element
   * was hidden so SiteMap consumers can distinguish "CSS-removed" (display:none)
   * from "visually-hidden-but-accessible" (visibility:hidden / opacity:0)
   * from "accessibility-hidden" (aria-hidden).
   */
  readonly hiddenReason?: "display:none" | "visibility:hidden" | "opacity:0" | "aria-hidden";
}

interface ActionPolicyShape {
  readonly denyKeywordPatterns: readonly string[];
  readonly denyAriaLabelPatterns?: readonly string[];
}

/**
 * True when the element's label or aria-label matches any policy deny
 * pattern (case-insensitive substring match). Defensive scope at iter 12:
 * does NOT yet consult `denyOverrides` / `allowOverrides` (those are
 * CSS-selector-keyed; iter 12 uses opaque refs, so selector-level rules
 * land at iter 13+ when label-to-selector synthesis is built).
 */
export function isElementDeniedByPolicy(
  el: DiscoveredElement,
  policy: ActionPolicyShape,
): boolean {
  const label = (el.label ?? "").toLowerCase();
  const aria = (el.attributes["aria-label"] ?? "").toLowerCase();
  for (const pat of policy.denyKeywordPatterns) {
    const p = pat.toLowerCase();
    if (p.length === 0) continue;
    if (label.includes(p)) return true;
  }
  for (const pat of policy.denyAriaLabelPatterns ?? []) {
    const p = pat.toLowerCase();
    if (p.length === 0) continue;
    if (aria.includes(p)) return true;
  }
  return false;
}

/**
 * Iter 20: pure-attribute exclusion guard for Enter-commit primitive.
 * Returns FALSE (do not dispatch Enter) when the textbox is a textarea
 * (aria-multiline=true), a search input (role=searchbox), or marked
 * type=search. These three classes either break the act (textarea: commits
 * half-typed multi-line content) or noise the surface (search: every
 * keystroke retriggers a filter chain). The fourth guard —
 * `enclosingFormHasSubmit` — is eval-bridge-based and lives separately
 * (see exerciseElement). Pure-attribute scope keeps this fast and
 * unit-testable without a driver.
 *
 * Returns TRUE only for textbox kind. Returns FALSE for any other kind —
 * callers don't dispatch Enter on buttons/links/comboboxes.
 */
export function shouldDispatchEnterByAttributes(el: DiscoveredElement): boolean {
  if (el.kind !== "textbox") return false;
  const attrs = el.attributes;
  if (attrs["aria-multiline"] === "true") return false;
  if (attrs["role"] === "searchbox") return false;
  if (attrs["type"] === "search") return false;
  return true;
}

/**
 * Iter 20: eval-bridge-based 4th exclusion guard. Returns TRUE when the
 * textbox is inside a `<form>` that has a sibling submit button (either
 * `button[type=submit]`, `input[type=submit]`, or `button` without an
 * explicit type — defaults to type=submit when inside a form).
 *
 * When TRUE, Enter dispatch is SUPPRESSED: the visible Submit button will
 * handle commit after planExercise fills all textboxes; firing Enter on
 * field 1 would submit prematurely with fields 2..N empty (Advisor risk #1).
 *
 * When FALSE (no match found OR no enclosing form OR no submit sibling),
 * Enter dispatch is the only commit path — fire it (TodoMVC pattern).
 *
 * Eval-fail path returns FALSE (fail-open: allow dispatch on CSP-blocked
 * pages). The pure-attribute guard at shouldDispatchEnterByAttributes
 * already filters the most-asymmetric harm classes (textarea, search);
 * this 4th guard catches the multi-field form class on cooperative pages.
 *
 * Matches the textbox by aria-label OR placeholder (same heuristic
 * elementDiscovery uses to populate the label field).
 */
export async function enclosingFormHasSubmit(
  driver: BrowserDriver,
  el: DiscoveredElement,
): Promise<boolean> {
  if (el.kind !== "textbox") return false;
  const label = el.label;
  if (label === null || label.length === 0) return false;
  const labelJson = JSON.stringify(label);
  const script = `(function() {
    try {
      var label = ${labelJson};
      var inputs = document.querySelectorAll('input, textarea');
      for (var i = 0; i < inputs.length; i++) {
        var el = inputs[i];
        var ariaLabel = el.getAttribute('aria-label');
        var placeholder = el.getAttribute('placeholder');
        if (ariaLabel === label || placeholder === label) {
          var form = el.closest('form');
          if (form !== null) {
            var submit = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
            if (submit !== null) return "true";
          }
          return "false";
        }
      }
      return "false";
    } catch (e) { return "false"; }
  })()`;
  try {
    const result = await driver.eval(script);
    return result === "true" || result === '"true"';
  } catch (_) {
    return false;
  }
}

/**
 * Order the exerciseable subset of discovered elements: textboxes first
 * (less DOM-disruptive than buttons), then buttons, preserving original
 * discovery order within each kind. Links + comboboxes dropped — links
 * are handled by BFS in Explore, combobox exercise is iter 13+.
 *
 * Returns the elements to attempt in order. The Explore caller records
 * filterRejected and unsupportedKind elements separately as attempts so
 * the SiteMap state entry shows the full discovery → exercise picture.
 */
export function planExercise(
  elements: readonly DiscoveredElement[],
  policy: ActionPolicyShape,
): DiscoveredElement[] {
  const textboxes: DiscoveredElement[] = [];
  const buttons: DiscoveredElement[] = [];
  for (const el of elements) {
    if (el.kind !== "textbox" && el.kind !== "button") continue;
    if (isElementDeniedByPolicy(el, policy)) continue;
    if (el.kind === "textbox") textboxes.push(el);
    else buttons.push(el);
  }
  return [...textboxes, ...buttons];
}

/**
 * Generate a fill value for a textbox based on its `type` attribute,
 * with per-element seeding so multiple textboxes on a run don't collide
 * on the same generated values (Advisor caveat 2).
 */
export function valueForTextbox(el: DiscoveredElement, runId: string, seq: number): string {
  const type = (el.attributes["type"] ?? "text").toLowerCase();
  const placeholder = type === "email" ? "{auto-email}" : "{auto-text-short}";
  // Per-element differentiator (Advisor caveat 2): substitute()'s auto-email
  // generator builds its address from runIdSuffix + counter; the Faker seed
  // is irrelevant for that placeholder. We inject the seq into the runId so
  // each textbox gets a unique address even within one Explore run. The seed
  // still differentiates Faker-based generators (auto-text-short, etc.).
  const seededRunId = `${runId}-${seq}`;
  const seed = hashSeed(seededRunId);
  const substituted = substitute(placeholder, { runId: seededRunId, seed });
  if (substituted !== undefined && substituted.length > 0 && substituted !== placeholder) {
    return substituted;
  }
  // Defensive fallback — substitute() shouldn't ever miss on known
  // placeholders, but keep the function total to avoid a `string | undefined`
  // return type from the caller's perspective.
  return type === "email" ? `bbta-test-${runId}-${seq}@example.test` : `bbta-test-${runId}-${seq}`;
}

/**
 * Detect stale-ref errors by message inspection. Interceptor surfaces these
 * with messages like "no such element", "element not found", or "stale".
 * Best-effort classification; ambiguous errors fall through to actError.
 *
 * Iter 17: also detects the `[iter17:<errorKind>] ...` tag injected by the
 * actByRoleAndLabel routing in exerciseElement, mapping each errorKind to
 * the appropriate outcome.
 */
function classifyError(err: Error): "staleRef" | "actError" {
  const msg = err.message.toLowerCase();
  if (msg.startsWith("[iter17:no-match]") || msg.includes("[iter17:no-match]")) return "staleRef";
  if (msg.includes("no such element")) return "staleRef";
  if (msg.includes("element not found")) return "staleRef";
  if (msg.includes("stale element")) return "staleRef";
  return "actError";
}

/**
 * Iter 17: read the `[iter17:<errorKind>]` tag from an error message and
 * return the selectorProvenance the attempt should carry. Returns null when
 * the message has no tag (the error came from a non-iter17 path).
 */
function readIter17Provenance(err: Error): SelectorProvenance | null {
  const m = err.message.match(/^\[iter17:([a-z-]+)\]/);
  if (m === null) return null;
  const kind = m[1];
  if (kind === "no-match") return "no-match-skipped";
  if (kind === "ambiguous") return "ambiguous-skipped";
  // unsafe-input / input-too-long / unsupported-action / eval-failed all
  // map to "no-match-skipped" — semantically "no click resolved/fired."
  // The error message carries the specific kind for forensic inspection;
  // the provenance is the oracle-facing category.
  return "no-match-skipped";
}

/**
 * Single-element exercise. Routes through `driver.act(ref, value?)` for
 * button + textbox; returns `unsupportedKind` without calling the driver
 * for link/combobox.
 *
 * Iter 13 additions (Advisor post-BUILD steps 1-rest + 2 + 3 plumbing):
 *   - eventCursorBefore/After: read driver.readCapturedEvents() before and
 *     after the act() call so iter 14 can window-slice events.
 *   - timeoutMs bound: Promise.race against a timer; outcome becomes
 *     `timeoutExceeded` when act() exceeds the bound.
 *   - settleDelayMs quiescence wait after ok results so post-act capture
 *     readback sees event-bus drain.
 *   - oracleResults: empty array (iter 14 populates).
 */
export async function exerciseElement(
  driver: BrowserDriver,
  el: DiscoveredElement,
  value: string | undefined,
  runId?: string,
  options?: ExerciseOptions,
): Promise<ExerciseAttempt> {
  const attemptStartedAt = new Date().toISOString();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_EXERCISE_TIMEOUT_MS;
  const settleDelayMs = options?.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
  const base = {
    elementId: elementIdentifier(el),
    kind: el.kind,
    attemptStartedAt,
    ...(runId !== undefined ? { runId } : {}),
  } as const;

  // Iter 23 — visibility-aware discovery short-circuit (ISC-192 + ISC-200).
  // Hidden elements (CSS-gated display:none / visibility:hidden / opacity:0 /
  // aria-hidden) come from queryHiddenInteractives's eval-bridge supplement.
  // Iter 25: routed through buildStubAttempt so all cursor fields land uniformly.
  if (el.visibility === "hidden") {
    return buildStubAttempt({
      element: el,
      outcome: "hiddenSkipped",
      ...(runId !== undefined ? { runId } : {}),
      visibility: "hidden",
      ...(el.hiddenReason !== undefined ? { hiddenReason: el.hiddenReason } : {}),
    });
  }

  // Iter 22: link/combobox kinds unsupportedKind short-circuit.
  // Iter 25: routed through buildStubAttempt.
  if (el.kind === "link" || el.kind === "combobox") {
    return buildStubAttempt({
      element: el,
      outcome: "unsupportedKind",
      ...(runId !== undefined ? { runId } : {}),
    });
  }

  // Iter 17: labeled-button → actByRoleAndLabel (eval-bridge fires real click).
  // Unlabeled button → skip with selectorProvenance=unlabeled-skipped per
  // iter-17 design precondition (e) "unlabeled-element" category. Textboxes
  // stay on driver.act(ref, value) (the working fill path).
  // Iter 25: routed through buildStubAttempt.
  const trimmedLabel = el.label !== null ? el.label.trim() : "";
  if (el.kind === "button" && trimmedLabel === "") {
    return buildStubAttempt({
      element: el,
      outcome: "unsupportedKind",
      selectorProvenance: "unlabeled-skipped",
      ...(runId !== undefined ? { runId } : {}),
    });
  }

  const cursorsBefore = await readEventCursors(driver);

  const ref: Ref = asRef(el.ref);
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  // Iter 19: testid-first routing for buttons (Advisor Q1/Q2/Q4 lockdown).
  //   - testidValue present + actByTestId resolves (matchedCount=1, ok=true)
  //     → selectorProvenance="testid", testidAttempt={matchedCount:1, fellThrough:false}
  //   - testidValue present + actByTestId fails (matchedCount=0 or >1, or
  //     eval-failed) → record testidAttempt={matchedCount:N, fellThrough:true}
  //     and fall through to actByRoleAndLabel; selectorProvenance reflects
  //     whichever path resolves.
  //   - no testidValue → role+label path as before; testidAttempt absent.
  // The closed-over `testidAttempt` + `resolvedViaTestid` carry the
  // diagnostic out of the inner promise into the outer return statement.
  const testidValue = el.kind === "button" ? el.attributes["data-testid"] : undefined;
  let testidAttempt: TestIdAttempt | undefined;
  let resolvedViaTestid = false;
  try {
    const actPromise: Promise<{ readonly newUrl?: string }> =
      el.kind === "button"
        ? (async () => {
            if (testidValue !== undefined && testidValue.length > 0) {
              const tidResult = await actByTestId(driver, testidValue, "click");
              if (tidResult.ok) {
                testidAttempt = { matchedCount: 1, fellThrough: false };
                resolvedViaTestid = true;
                return tidResult.newUrl !== undefined ? { newUrl: tidResult.newUrl } : {};
              }
              // Fall through to role+label. Record the testid attempt
              // outcome so iter-20+ duplicate-testid drift oracle has signal.
              testidAttempt = { matchedCount: tidResult.matchedCount, fellThrough: true };
            }
            const r = await actByRoleAndLabel(driver, "button", trimmedLabel, "click");
            if (r.ok) {
              return r.newUrl !== undefined ? { newUrl: r.newUrl } : {};
            }
            // Map errorKind → throw with classifiable message, so the
            // existing catch path in exerciseElement records the right
            // outcome. Propagate the selectorProvenance via the error
            // message tag so the catch can read it back.
            const kind = r.errorKind ?? "eval-failed";
            const msg = r.error ?? "actByRoleAndLabel failed";
            throw new Error(`[iter17:${kind}] ${msg}`);
          })()
        : driver.act(ref, value ?? "");
    const result = await Promise.race<{ readonly newUrl?: string } | "__bbta-timeout__">([
      actPromise,
      new Promise<"__bbta-timeout__">((resolve) => {
        timeoutHandle = setTimeout(() => resolve("__bbta-timeout__"), timeoutMs);
      }),
    ]);
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);

    // Iter 17 + 19: provenance for ok / timeout paths.
    //   Iter 19: buttons resolved via testid → "testid"; via role+label fallback → "role-and-label".
    //   Iter 17: textboxes stay on driver.act path → "n/a".
    const okProvenance: SelectorProvenance =
      el.kind === "button"
        ? (resolvedViaTestid ? "testid" : "role-and-label")
        : "n/a";

    if (result === "__bbta-timeout__") {
      const cursorsAfter = await readEventCursors(driver);
      const attemptEndedAt = new Date().toISOString();
      const oracleResults = runExerciseOracles({
        element: el,
        outcome: "timeoutExceeded",
        errorDelta: cursorsAfter.error - cursorsBefore.error,
        warningDelta: cursorsAfter.warning - cursorsBefore.warning,
        uncaughtDelta: cursorsAfter.uncaught - cursorsBefore.uncaught,
        newUrlPresent: false,
        mutationDelta: cursorsAfter.mutation - cursorsBefore.mutation,
        network4xxDelta: cursorsAfter.network4xx - cursorsBefore.network4xx,
        network5xxDelta: cursorsAfter.network5xx - cursorsBefore.network5xx,
        network2xxDelta: cursorsAfter.network2xx - cursorsBefore.network2xx,
        network3xxDelta: cursorsAfter.network3xx - cursorsBefore.network3xx,
      });
      return {
        ...base,
        outcome: "timeoutExceeded",
        attemptEndedAt,
        error: `timeoutExceeded: driver.act() exceeded ${timeoutMs}ms`,
        ...cursorsToFields(cursorsBefore, cursorsAfter),
        oracleResults,
        ...(el.kind === "textbox" && value !== undefined ? { valueUsed: value } : {}),
        selectorProvenance: okProvenance,
        ...(testidAttempt !== undefined ? { testidAttempt } : {}),
      };
    }

    if (settleDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
    }

    // Iter 22: capture the intermediate mutation cursor BETWEEN the type-fill
    // settle AND the Enter dispatch. Lets the iter-22 textbox-enter-mutation
    // oracle slice the combined window. Only meaningful for textbox attempts
    // that may dispatch Enter; we capture unconditionally for textbox-kind to
    // keep the cursor monotonic (mutationCursorBefore <= mutationCursorAfterType
    // <= mutationCursorAfter) and let the oracle handle the n/a paths.
    let cursorsAfterType: EventCursors | undefined;
    if (el.kind === "textbox") {
      cursorsAfterType = await readEventCursors(driver);
    }

    // Iter 20: textbox Enter-commit primitive — dispatched BEFORE the second
    // settle + cursorsAfter read so the extended cursor window captures both
    // type-fill AND Enter-triggered mutations (iter-20 Decisions option (a)).
    // Four guards in order:
    //   (1-3) shouldDispatchEnterByAttributes — fast pure check.
    //   (4) enclosingFormHasSubmit — eval-bridge multi-field-form guard.
    // dispatchKey-throws sets enterDispatched=false (treated same as guarded;
    // type-fill itself already succeeded so outcome stays "ok").
    let enterDispatched: boolean | undefined;
    if (el.kind === "textbox") {
      const allowByAttrs = shouldDispatchEnterByAttributes(el);
      if (!allowByAttrs) {
        enterDispatched = false;
      } else {
        const formGuard = await enclosingFormHasSubmit(driver, el);
        if (formGuard) {
          enterDispatched = false;
        } else {
          try {
            await driver.dispatchKey(ref, "Enter");
            enterDispatched = true;
          } catch (_) {
            enterDispatched = false;
          }
        }
      }
      // Second settle after Enter so post-Enter mutations land in cursorsAfter.
      if (enterDispatched === true && settleDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
      }
    }

    const cursorsAfter = await readEventCursors(driver);
    const attemptEndedAt = new Date().toISOString();
    // Iter 22: enterMutationDelta = cursorsAfter.mutation - cursorsAfterType.mutation
    // (the Enter-only slice). Undefined when no slice exists (non-textbox).
    const enterMutationDelta =
      cursorsAfterType !== undefined
        ? cursorsAfter.mutation - cursorsAfterType.mutation
        : undefined;
    const oracleResults = runExerciseOracles({
      element: el,
      outcome: "ok",
      errorDelta: cursorsAfter.error - cursorsBefore.error,
      warningDelta: cursorsAfter.warning - cursorsBefore.warning,
      uncaughtDelta: cursorsAfter.uncaught - cursorsBefore.uncaught,
      newUrlPresent: result.newUrl !== undefined,
      mutationDelta: cursorsAfter.mutation - cursorsBefore.mutation,
      ...(enterMutationDelta !== undefined ? { enterMutationDelta } : {}),
      ...(enterDispatched !== undefined ? { enterDispatched } : {}),
      network4xxDelta: cursorsAfter.network4xx - cursorsBefore.network4xx,
      network5xxDelta: cursorsAfter.network5xx - cursorsBefore.network5xx,
      network2xxDelta: cursorsAfter.network2xx - cursorsBefore.network2xx,
      network3xxDelta: cursorsAfter.network3xx - cursorsBefore.network3xx,
    });
    const attempt: ExerciseAttempt = {
      ...base,
      outcome: "ok",
      attemptEndedAt,
      ...cursorsToFields(cursorsBefore, cursorsAfter),
      oracleResults,
      ...(el.kind === "textbox" && value !== undefined ? { valueUsed: value } : {}),
      ...(result.newUrl !== undefined ? { newUrl: result.newUrl } : {}),
      selectorProvenance: okProvenance,
      ...(testidAttempt !== undefined ? { testidAttempt } : {}),
      ...(enterDispatched !== undefined ? { enterDispatched } : {}),
      ...(cursorsAfterType !== undefined ? { mutationCursorAfterType: cursorsAfterType.mutation } : {}),
    };
    return attempt;
  } catch (err) {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    const error = err instanceof Error ? err : new Error(String(err));
    const cursorsAfter = await readEventCursors(driver);
    const attemptEndedAt = new Date().toISOString();
    const failOutcome = classifyError(error);
    const oracleResults = runExerciseOracles({
      element: el,
      outcome: failOutcome,
      errorDelta: cursorsAfter.error - cursorsBefore.error,
      warningDelta: cursorsAfter.warning - cursorsBefore.warning,
      uncaughtDelta: cursorsAfter.uncaught - cursorsBefore.uncaught,
      newUrlPresent: false,
      mutationDelta: cursorsAfter.mutation - cursorsBefore.mutation,
      network4xxDelta: cursorsAfter.network4xx - cursorsBefore.network4xx,
      network5xxDelta: cursorsAfter.network5xx - cursorsBefore.network5xx,
      network2xxDelta: cursorsAfter.network2xx - cursorsBefore.network2xx,
      network3xxDelta: cursorsAfter.network3xx - cursorsBefore.network3xx,
    });
    // Iter 17: failure provenance — if the error carries the [iter17:...]
    // tag, read it back; otherwise this is a textbox/driver.act path failure.
    const iter17Provenance = readIter17Provenance(error);
    const failProvenance: SelectorProvenance =
      iter17Provenance ??
      (el.kind === "button" ? "role-and-label" : "n/a");
    return {
      ...base,
      outcome: failOutcome,
      attemptEndedAt,
      error: error.message,
      ...cursorsToFields(cursorsBefore, cursorsAfter),
      oracleResults,
      ...(el.kind === "textbox" && value !== undefined ? { valueUsed: value } : {}),
      selectorProvenance: failProvenance,
      ...(testidAttempt !== undefined ? { testidAttempt } : {}),
    };
  }
}

interface EventCursors {
  readonly error: number;
  readonly warning: number;
  readonly uncaught: number;
  /** Iter 18.2: count of MutationRecords observed since capture install. Used by dom-mutation oracle via before/after delta. */
  readonly mutation: number;
  /** Iter 24: count of 4xx-status responses observed since capture install (captureScript fetch+XHR proxy). Used by network-error oracle via before/after delta. */
  readonly network4xx: number;
  /** Iter 24: count of 5xx-status responses observed since capture install. Used by network-error oracle via before/after delta. */
  readonly network5xx: number;
  /** Iter 31: count of 2xx-status responses observed since capture install. Used by dead-end oracle's positive-signal OR via before/after delta. */
  readonly network2xx: number;
  /** Iter 31: count of 3xx-status responses observed since capture install. Used by dead-end oracle's positive-signal OR via before/after delta. */
  readonly network3xx: number;
}

const ZERO_CURSORS = {
  errorCursorBefore: 0,
  errorCursorAfter: 0,
  warningCursorBefore: 0,
  warningCursorAfter: 0,
  uncaughtCursorBefore: 0,
  uncaughtCursorAfter: 0,
  mutationCursorBefore: 0,
  mutationCursorAfter: 0,
  network4xxCursorBefore: 0,
  network4xxCursorAfter: 0,
  network5xxCursorBefore: 0,
  network5xxCursorAfter: 0,
  network2xxCursorBefore: 0,
  network2xxCursorAfter: 0,
  network3xxCursorBefore: 0,
  network3xxCursorAfter: 0,
} as const;

/**
 * Iter 25 — canonical writer for stub-outcome ExerciseAttempt instances.
 *
 * Purpose: every non-act attempt (filterRejected, unsupportedKind,
 * navigationAbort, hiddenSkipped, unlabeled-button skip) MUST produce
 * the same field shape so downstream SiteMap consumers (coverage,
 * drift oracle, future BFS) read attempts uniformly regardless of which
 * stub branch fired. Closes 3 carried-forward gaps from iter-18.2 +
 * iter-23 + iter-24 (mutation cursors + visibility + network cursors
 * all silently omitted from inline stub-construction sites).
 *
 * Structural-discipline pattern: iter-N+ additions of optional cursor
 * fields land in this helper's ZERO_CURSORS spread (already canonical)
 * — one place to extend, not 3-4 inline sites that drift independently.
 *
 * What the helper covers: attempts that DO NOT invoke driver.act /
 * dispatchKey / eval. All cursors are 0 because no act window existed;
 * runExerciseOracles is called with all deltas=0 + outcome=stub so each
 * oracle returns "n/a" via its outcome guard.
 *
 * What the helper does NOT cover: attempts that DO invoke the driver
 * (the ok / fail / timeout branches inside exerciseElement). Those
 * observe real cursor deltas and need cursor-pair semantics.
 */
export function buildStubAttempt(args: {
  readonly element: DiscoveredElement;
  readonly outcome: ExerciseOutcome;
  readonly runId?: string;
  readonly selectorProvenance?: SelectorProvenance;
  readonly newUrl?: string;
  readonly error?: string;
  readonly visibility?: "visible" | "hidden";
  readonly hiddenReason?: "display:none" | "visibility:hidden" | "opacity:0" | "aria-hidden";
  readonly enterDispatched?: boolean;
}): ExerciseAttempt {
  const attemptStartedAt = new Date().toISOString();
  const attemptEndedAt = new Date().toISOString();
  const oracleResults = runExerciseOracles({
    element: args.element,
    outcome: args.outcome,
    errorDelta: 0,
    warningDelta: 0,
    uncaughtDelta: 0,
    newUrlPresent: false,
    mutationDelta: 0,
    network4xxDelta: 0,
    network5xxDelta: 0,
    network2xxDelta: 0,
    network3xxDelta: 0,
  });
  return {
    elementId: elementIdentifier(args.element),
    kind: args.element.kind,
    outcome: args.outcome,
    attemptStartedAt,
    attemptEndedAt,
    ...(args.runId !== undefined ? { runId: args.runId } : {}),
    ...ZERO_CURSORS,
    oracleResults,
    selectorProvenance: args.selectorProvenance ?? "n/a",
    ...(args.newUrl !== undefined ? { newUrl: args.newUrl } : {}),
    ...(args.error !== undefined ? { error: args.error } : {}),
    ...(args.visibility !== undefined ? { visibility: args.visibility } : {}),
    ...(args.hiddenReason !== undefined ? { hiddenReason: args.hiddenReason } : {}),
    ...(args.enterDispatched !== undefined ? { enterDispatched: args.enterDispatched } : {}),
  };
}

/**
 * Read the per-class event cursors from the driver's capturedEvents
 * bookkeeping. Iter 13 (post-BUILD Advisor refinement): three scalars
 * captured separately so iter 14+ oracles can operate on each class
 * independently — a console-error oracle wants the error delta in
 * isolation, not summed with warnings.
 *
 * If the driver has no capture installed or the read fails, returns
 * zeros across the board (defensible — same behavior as the
 * captureScript-not-installed sentinel from M2).
 */
async function readEventCursors(driver: BrowserDriver): Promise<EventCursors> {
  try {
    const events = await driver.readCapturedEvents();
    return {
      error: events.bookkeeping.errorCount,
      warning: events.bookkeeping.warningCount,
      uncaught: events.bookkeeping.uncaughtCount,
      // Iter 18.2: mutationCount is optional on CaptureBookkeeping (additive
      // to support old vault entries without the field); default to 0.
      mutation: events.bookkeeping.mutationCount ?? 0,
      // Iter 24: network4xx/5xxCount additive — default to 0 for pre-iter-24
      // bookkeeping payloads or environments where the fetch+XHR proxy install
      // failed.
      network4xx: events.bookkeeping.network4xxCount ?? 0,
      network5xx: events.bookkeeping.network5xxCount ?? 0,
      // Iter 31: network2xx/3xxCount additive — default to 0 for pre-iter-31
      // bookkeeping payloads. Same fail-open-with-0-sentinel discipline.
      network2xx: events.bookkeeping.network2xxCount ?? 0,
      network3xx: events.bookkeeping.network3xxCount ?? 0,
    };
  } catch {
    return { error: 0, warning: 0, uncaught: 0, mutation: 0, network4xx: 0, network5xx: 0, network2xx: 0, network3xx: 0 };
  }
}

function cursorsToFields(before: EventCursors, after: EventCursors): {
  readonly errorCursorBefore: number;
  readonly errorCursorAfter: number;
  readonly warningCursorBefore: number;
  readonly warningCursorAfter: number;
  readonly uncaughtCursorBefore: number;
  readonly uncaughtCursorAfter: number;
  readonly mutationCursorBefore: number;
  readonly mutationCursorAfter: number;
  readonly network4xxCursorBefore: number;
  readonly network4xxCursorAfter: number;
  readonly network5xxCursorBefore: number;
  readonly network5xxCursorAfter: number;
  readonly network2xxCursorBefore: number;
  readonly network2xxCursorAfter: number;
  readonly network3xxCursorBefore: number;
  readonly network3xxCursorAfter: number;
} {
  return {
    errorCursorBefore: before.error,
    errorCursorAfter: after.error,
    warningCursorBefore: before.warning,
    warningCursorAfter: after.warning,
    uncaughtCursorBefore: before.uncaught,
    uncaughtCursorAfter: after.uncaught,
    mutationCursorBefore: before.mutation,
    mutationCursorAfter: after.mutation,
    network4xxCursorBefore: before.network4xx,
    network4xxCursorAfter: after.network4xx,
    network5xxCursorBefore: before.network5xx,
    network5xxCursorAfter: after.network5xx,
    network2xxCursorBefore: before.network2xx,
    network2xxCursorAfter: after.network2xx,
    network3xxCursorBefore: before.network3xx,
    network3xxCursorAfter: after.network3xx,
  };
}

/**
 * FNV-1a 32-bit hash → deterministic seed for Faker. Same input string
 * always yields the same seed.
 */
function hashSeed(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
