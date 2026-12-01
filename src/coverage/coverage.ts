// SPDX-License-Identifier: Apache-2.0

import { resolveVaultPaths } from "../vault/paths.ts";
import * as runAccessor from "../vault/accessors/RunAccessor.ts";
import * as siteMap from "../vault/accessors/SiteMapAccessor.ts";
import type { AppSlug, RunSummary } from "../core/types.ts";
import {
  elementIdentifier,
  INTERACTIVE_ELEMENT_KINDS,
  type DiscoveredElement,
  type ElementKind,
} from "./elementDiscovery.ts";

export type SaturationStatus = "warming-up" | "growing" | "saturating" | "saturated";

/**
 * Per-page interactive-element breakdown (M8 iter 11+12). Populated from
 * SiteMap state entries that carry `interactiveElements`. Empty arrays
 * for `byKind` are emitted as zeros — never as missing keys — so consumers
 * can render a stable table shape.
 *
 * Iter 12 additions: `exercised` (count of attempts with outcome === 'ok'
 * on the latest visit), and `ratio` (exercised / total). The ratio is
 * 0 when total is 0.
 */
export interface PerPageBreakdown {
  readonly stateHash: string;
  readonly url: string;
  readonly total: number;
  readonly byKind: Readonly<Record<ElementKind, number>>;
  /** Iter 12+: distinct elements exercised on latest visit (outcome === 'ok'). */
  readonly exercised: number;
  /** Iter 12+: exercised / total, or 0 if total === 0. */
  readonly ratio: number;
}

export interface CoverageReport {
  readonly slug: AppSlug;
  readonly statesKnown: number;
  readonly totalRuns: number;
  readonly exploreRuns: number;
  readonly regressRuns: number;
  readonly probeRuns: number;
  readonly totalDefects: number;
  /**
   * Novel-state rate per Explore run, chronological. Coverage uses the trailing
   * 3 entries to derive the saturation status.
   */
  readonly novelRateHistory: ReadonlyArray<{ runId: string; completedAt: string; novelStateRate: number; novelDelta: number; pagesVisited: number }>;
  readonly saturation: SaturationStatus;
  /**
   * Per-state interactive-element breakdown across the entire SiteMap.
   * One entry per state-hash, sorted by URL for deterministic rendering.
   * M8 iter 11: enables `bbta coverage` per-page table (ISC-115.1) and
   * Bar B's discovery-stability assertion (ISC-112.1).
   */
  readonly perPage: readonly PerPageBreakdown[];
  /**
   * Total deduplicated interactive elements observed across the entire
   * SiteMap (deduped by elementIdentifier across all pages). This is the
   * denominator for ISC-112 (≥70% exercise ratio).
   */
  readonly interactiveElementsDiscovered: number;
  /**
   * Distinct interactive elements exercised across the entire SiteMap (any
   * state entry's exercised list contains an outcome === 'ok' attempt for
   * the element). Numerator for `exerciseRatio`.
   *
   * NOTE (Advisor caveat 3, iter 12): "exercised" here means "the act path
   * returned ok" — attempted-exercise, not observed-effect coverage. Iter 13+
   * adds a paired `meaningfulExerciseRatio` after post-exercise oracle
   * observation lands.
   */
  readonly interactiveElementsExercised: number;
  /**
   * `interactiveElementsExercised / interactiveElementsDiscovered`, or 0 when
   * discovered === 0. The ISC-112 ≥70% bar tests this against the latest
   * SiteMap (deduped across runs).
   */
  readonly exerciseRatio: number;
  /**
   * Iter 18.2 — ISC-112.2 — paired positive-effect metric closing iter-14
   * caveat-3 deferral. For button-kind attempts with outcome=ok, the
   * fraction where the dom-mutation oracle returned verdict=ok (positive
   * effect observed during the act window).
   *
   * Numerator: distinct button-kind elementIds with at least one ok-outcome
   * attempt whose oracleResults contains {oracle: "dom-mutation", verdict: "ok"}.
   * Denominator: distinct button-kind elementIds with at least one ok-outcome
   * attempt.
   *
   * **Textbox / link / combobox attempts are NOT counted** in either
   * numerator or denominator (iter-19+ may extend to textbox-with-subtree-
   * discrimination when the eval-bridge surfaces resolved-element root).
   *
   * **Coarse signal at iter-18.2** — measures synchronous + within-200ms-settle
   * effect, not eventual effect (apps with React-style transitions /
   * Suspense / promise-deferred updates will be undercounted; iter-15+
   * network-idle settle obligation directly fixes this).
   *
   * **Apps with background DOM activity** (clocks, polling, animations)
   * will inflate the numerator; iter-19+ baseline-noise subtraction lands
   * clean on top of iter-18.2 primitives.
   *
   * **NOT subject to ISC-116 no-decrease anti** — per-run measurement with
   * state-dependent semantics (decided in iter-18.2 Decisions).
   *
   * Returns 0 when the denominator is 0 (no button-kind ok attempts in the
   * SiteMap).
   */
  readonly meaningfulExerciseRatio: number;
  /**
   * Iter 18.2 — denominator of meaningfulExerciseRatio surfaced separately
   * for honest reporting. Count of distinct button-kind elementIds with at
   * least one ok-outcome attempt across the SiteMap.
   */
  readonly meaningfulExerciseButtons: number;
  /**
   * Iter 18.2 — numerator of meaningfulExerciseRatio surfaced separately.
   * Count of distinct button-kind elementIds whose ok-outcome attempt
   * produced dom-mutation verdict=ok.
   */
  readonly meaningfulExerciseButtonsWithEffect: number;
  /**
   * Iter 22 — supplementary per-kind diagnostic (Advisor LEARN Q3 reversal:
   * cross-kind ratio is the headline, per-kind ratios are the diagnostics
   * that prevent silent masking).
   *
   * `meaningfulExerciseTextboxes` — count of distinct textbox-kind elementIds
   *   with an ok-outcome attempt AND enterDispatched=true (denominator
   *   contribution for the textbox slice of the cross-kind ratio).
   * `meaningfulExerciseTextboxesWithEnterEffect` — subset whose
   *   textbox-enter-mutation oracle returned verdict=ok.
   *
   * Allows the operator (or future drift oracle) to see:
   *   buttonRatio    = meaningfulExerciseButtonsWithEffect / meaningfulExerciseButtons
   *   textboxRatio   = meaningfulExerciseTextboxesWithEnterEffect / meaningfulExerciseTextboxes
   *   crossKindRatio = (button-with-effect + textbox-with-enter-effect) /
   *                    (buttons + textboxes-with-enter)   [this IS meaningfulExerciseRatio]
   *
   * Both sub-counts are 0 on apps where bbta hasn't dispatched Enter on any
   * textbox (search-only apps, multi-field-form-only apps, etc.).
   */
  readonly meaningfulExerciseTextboxes: number;
  readonly meaningfulExerciseTextboxesWithEnterEffect: number;
  readonly notes: readonly string[];
}

export interface CoverageOpts {
  readonly slug: AppSlug;
  readonly home?: string;
  /**
   * Trailing-window size used to decide saturation. Default 3 — the last three
   * Explore runs need novel-rate < `saturationCeiling` for status to become
   * 'saturated'.
   */
  readonly saturationWindow?: number;
  /**
   * Novel-rate ceiling (per page) below which the system is considered
   * saturated for that run. Default 0.1.
   */
  readonly saturationCeiling?: number;
}

/**
 * Pure read-from-vault report. Never writes, never modifies anything. Degrades
 * gracefully when the vault has zero runs or zero run.json summaries — emits
 * helpful notes rather than throwing.
 */
export async function computeCoverage(opts: CoverageOpts): Promise<CoverageReport> {
  const paths = resolveVaultPaths(opts.slug, opts.home ? { home: opts.home } : undefined);
  const window = opts.saturationWindow ?? 3;
  const ceiling = opts.saturationCeiling ?? 0.1;
  const notes: string[] = [];

  let statesKnown = 0;
  let perPage: PerPageBreakdown[] = [];
  let interactiveElementsDiscovered = 0;
  let interactiveElementsExercised = 0;
  let meaningfulExerciseButtons = 0;
  let meaningfulExerciseButtonsWithEffect = 0;
  let meaningfulExerciseTextboxes = 0;
  let meaningfulExerciseTextboxesWithEnterEffect = 0;
  try {
    const map = await siteMap.read(paths.siteMap);
    statesKnown = Object.keys(map.states).length;
    const aggregation = aggregateInteractiveElements(map.states);
    perPage = aggregation.perPage;
    interactiveElementsDiscovered = aggregation.totalDeduped;
    interactiveElementsExercised = aggregation.totalExercisedDeduped;
    meaningfulExerciseButtons = aggregation.meaningfulExerciseButtons;
    meaningfulExerciseButtonsWithEffect = aggregation.meaningfulExerciseButtonsWithEffect;
    meaningfulExerciseTextboxes = aggregation.meaningfulExerciseTextboxes;
    meaningfulExerciseTextboxesWithEnterEffect = aggregation.meaningfulExerciseTextboxesWithEnterEffect;
  } catch {
    notes.push("SiteMap not present or unreadable — run 'bbta init' then 'bbta explore'.");
  }

  const exerciseRatio =
    interactiveElementsDiscovered === 0 ? 0 : interactiveElementsExercised / interactiveElementsDiscovered;
  // Iter 22: cross-kind meaningfulExerciseRatio combines button+dom-mutation-ok
  // AND textbox+enterDispatched+textbox-enter-mutation-ok samples. Per Advisor
  // LEARN Q3 reversal, the cross-kind ratio is the headline AND per-kind sub-
  // counts ship as supplementary diagnostics (meaningfulExerciseTextboxes /
  // meaningfulExerciseTextboxesWithEnterEffect) so silent masking can't hide
  // a textbox oracle regression on button-heavy apps (or vice versa).
  const meaningfulDenominator = meaningfulExerciseButtons + meaningfulExerciseTextboxes;
  const meaningfulNumerator = meaningfulExerciseButtonsWithEffect + meaningfulExerciseTextboxesWithEnterEffect;
  const meaningfulExerciseRatio =
    meaningfulDenominator === 0 ? 0 : meaningfulNumerator / meaningfulDenominator;

  const summaries = await runAccessor.readAll(paths);
  if (summaries.length === 0) {
    notes.push("No run.json summaries found. Run 'bbta explore' or 'bbta regress' to populate them.");
    return {
      slug: opts.slug,
      statesKnown,
      totalRuns: 0,
      exploreRuns: 0,
      regressRuns: 0,
      probeRuns: 0,
      totalDefects: 0,
      novelRateHistory: [],
      saturation: "warming-up",
      perPage,
      interactiveElementsDiscovered,
      interactiveElementsExercised,
      exerciseRatio,
      meaningfulExerciseRatio,
      meaningfulExerciseButtons,
      meaningfulExerciseButtonsWithEffect,
      meaningfulExerciseTextboxes,
      meaningfulExerciseTextboxesWithEnterEffect,
      notes,
    };
  }

  let exploreRuns = 0;
  let regressRuns = 0;
  let probeRuns = 0;
  let totalDefects = 0;
  const novelHistory: Array<{ runId: string; completedAt: string; novelStateRate: number; novelDelta: number; pagesVisited: number }> = [];

  for (const s of summaries) {
    totalDefects += s.defectsFound;
    if (s.mode === "explore") {
      exploreRuns += 1;
      novelHistory.push({
        runId: s.runId,
        completedAt: s.completedAt,
        novelStateRate: s.novelStateRate ?? 0,
        novelDelta: s.novelDelta ?? 0,
        pagesVisited: s.pagesVisited,
      });
    } else if (s.mode === "regress") {
      regressRuns += 1;
    } else if (s.mode === "probe") {
      probeRuns += 1;
    }
  }

  const saturation = classifySaturation(novelHistory, window, ceiling);
  if (saturation === "warming-up") {
    notes.push(`Need ${window - exploreRuns} more Explore run(s) before saturation can be classified.`);
  }

  return {
    slug: opts.slug,
    statesKnown,
    totalRuns: summaries.length,
    exploreRuns,
    regressRuns,
    probeRuns,
    totalDefects,
    novelRateHistory: novelHistory,
    saturation,
    perPage,
    interactiveElementsDiscovered,
    interactiveElementsExercised,
    exerciseRatio,
    meaningfulExerciseRatio,
    meaningfulExerciseButtons,
    meaningfulExerciseButtonsWithEffect,
    meaningfulExerciseTextboxes,
    meaningfulExerciseTextboxesWithEnterEffect,
    notes,
  };
}

interface SerializedElement {
  readonly ref?: unknown;
  readonly kind?: unknown;
  readonly label?: unknown;
  readonly attributes?: unknown;
}

interface SiteMapState {
  readonly url?: unknown;
  readonly interactiveElements?: unknown;
  readonly exercised?: unknown;
}

interface SerializedAttempt {
  readonly elementId?: unknown;
  readonly outcome?: unknown;
  readonly kind?: unknown;
  readonly oracleResults?: unknown;
  /** Iter 22: enterDispatched gating for textbox-kind meaningfulExerciseRatio inclusion. */
  readonly enterDispatched?: unknown;
}

interface SerializedOracleResult {
  readonly oracle?: unknown;
  readonly verdict?: unknown;
}

/**
 * Read interactiveElements out of SiteMap.states (M8+ schema). Builds per-page
 * breakdowns sorted by URL for deterministic test assertions. Silently
 * tolerates pre-M8 state entries that lack the field — they contribute zero
 * elements to the totals.
 *
 * Iter 12: also reads `exercised` attempts from each state and aggregates
 * SUCCESSFUL exercises (outcome === 'ok') into per-page + run-level totals.
 */
function aggregateInteractiveElements(
  states: Readonly<Record<string, unknown>>,
): {
  readonly perPage: PerPageBreakdown[];
  readonly totalDeduped: number;
  readonly totalExercisedDeduped: number;
  readonly meaningfulExerciseButtons: number;
  readonly meaningfulExerciseButtonsWithEffect: number;
  readonly meaningfulExerciseTextboxes: number;
  readonly meaningfulExerciseTextboxesWithEnterEffect: number;
} {
  const pages: PerPageBreakdown[] = [];
  const dedupAcrossPages: Set<string> = new Set();
  const dedupExercisedAcrossPages: Set<string> = new Set();
  // Iter 18.2: ISC-112.2 meaningfulExerciseRatio dedup sets.
  //   meaningfulButtons         — button-kind elementIds with at least one ok attempt.
  //   meaningfulButtonsWithEffect — subset whose ok attempt produced
  //                                 dom-mutation verdict=ok.
  // Iter 22: ISC-34.9 extension — same shape for textbox-kind attempts.
  //   meaningfulTextboxes              — textbox-kind elementIds with an
  //                                      ok attempt AND enterDispatched=true.
  //   meaningfulTextboxesWithEnterEffect — subset whose attempt produced
  //                                        textbox-enter-mutation verdict=ok.
  const meaningfulButtons: Set<string> = new Set();
  const meaningfulButtonsWithEffect: Set<string> = new Set();
  const meaningfulTextboxes: Set<string> = new Set();
  const meaningfulTextboxesWithEnterEffect: Set<string> = new Set();

  for (const [stateHash, value] of Object.entries(states)) {
    if (value === null || typeof value !== "object") continue;
    const entry = value as SiteMapState;
    const url = typeof entry.url === "string" ? entry.url : "";
    const rawElements = entry.interactiveElements;
    const byKind: Record<ElementKind, number> = { link: 0, textbox: 0, button: 0, combobox: 0 };
    let total = 0;
    if (Array.isArray(rawElements)) {
      for (const raw of rawElements as readonly SerializedElement[]) {
        const kind = typeof raw.kind === "string" ? raw.kind : "";
        if (!(INTERACTIVE_ELEMENT_KINDS as readonly string[]).includes(kind)) continue;
        const el: DiscoveredElement = {
          ref: typeof raw.ref === "string" ? raw.ref : "",
          kind: kind as ElementKind,
          label: typeof raw.label === "string" ? raw.label : null,
          attributes:
            raw.attributes !== null &&
            typeof raw.attributes === "object" &&
            !Array.isArray(raw.attributes)
              ? (raw.attributes as Record<string, string>)
              : {},
        };
        byKind[el.kind] += 1;
        total += 1;
        dedupAcrossPages.add(elementIdentifier(el));
      }
    }

    // Iter 12: per-page exercised count from the state's `exercised`
    // attempt list. Dedup within the page on elementId so a re-attempted
    // element doesn't double-count.
    const exercisedOnThisPage: Set<string> = new Set();
    const rawAttempts = entry.exercised;
    if (Array.isArray(rawAttempts)) {
      for (const raw of rawAttempts as readonly SerializedAttempt[]) {
        const outcome = typeof raw.outcome === "string" ? raw.outcome : "";
        if (outcome !== "ok") continue;
        const id = typeof raw.elementId === "string" ? raw.elementId : "";
        if (id.length === 0) continue;
        exercisedOnThisPage.add(id);
        dedupExercisedAcrossPages.add(id);

        // Iter 18.2 — ISC-112.2 meaningfulExerciseRatio: count button-kind
        // ok attempts (denominator), and the subset whose dom-mutation
        // verdict is "ok" (numerator). Iter 22 extends to textbox-kind
        // with enterDispatched=true gating (only Enter-firing textboxes
        // are eligible since the textbox-enter-mutation oracle's verdict
        // is gated on enterDispatched).
        const kind = typeof raw.kind === "string" ? raw.kind : "";
        const results = Array.isArray(raw.oracleResults)
          ? (raw.oracleResults as readonly SerializedOracleResult[])
          : [];
        if (kind === "button") {
          meaningfulButtons.add(id);
          const domMut = results.find((r) => r.oracle === "dom-mutation");
          if (domMut !== undefined && domMut.verdict === "ok") {
            meaningfulButtonsWithEffect.add(id);
          }
        } else if (kind === "textbox" && raw.enterDispatched === true) {
          meaningfulTextboxes.add(id);
          const enterMut = results.find((r) => r.oracle === "textbox-enter-mutation");
          if (enterMut !== undefined && enterMut.verdict === "ok") {
            meaningfulTextboxesWithEnterEffect.add(id);
          }
        }
      }
    }
    const exercised = exercisedOnThisPage.size;
    const ratio = total === 0 ? 0 : exercised / total;
    pages.push({ stateHash, url, total, byKind, exercised, ratio });
  }

  pages.sort((a, b) => a.url.localeCompare(b.url));
  return {
    perPage: pages,
    totalDeduped: dedupAcrossPages.size,
    totalExercisedDeduped: dedupExercisedAcrossPages.size,
    meaningfulExerciseButtons: meaningfulButtons.size,
    meaningfulExerciseButtonsWithEffect: meaningfulButtonsWithEffect.size,
    meaningfulExerciseTextboxes: meaningfulTextboxes.size,
    meaningfulExerciseTextboxesWithEnterEffect: meaningfulTextboxesWithEnterEffect.size,
  };
}

function classifySaturation(
  history: ReadonlyArray<{ novelStateRate: number; novelDelta: number }>,
  window: number,
  ceiling: number,
): SaturationStatus {
  if (history.length < window) return "warming-up";
  const trailing = history.slice(-window);
  const allBelow = trailing.every((h) => h.novelStateRate < ceiling);
  const allZero = trailing.every((h) => h.novelDelta === 0);
  if (allZero) return "saturated";
  if (allBelow) return "saturating";
  return "growing";
}

/** Sum across all summaries — useful for the CLI rendering. */
export function totalDefectsFromHistory(summaries: readonly RunSummary[]): number {
  let sum = 0;
  for (const s of summaries) sum += s.defectsFound;
  return sum;
}
