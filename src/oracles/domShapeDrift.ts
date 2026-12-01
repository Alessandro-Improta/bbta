// SPDX-License-Identifier: Apache-2.0

import type { SiteMap } from "../vault/accessors/SiteMapAccessor.ts";
import { INTERACTIVE_ELEMENT_KINDS, type ElementKind } from "../coverage/elementDiscovery.ts";
import { VAULT_SCHEMA_VERSION } from "../core/types.ts";
import type { Defect } from "./index.ts";
import { statesByUrl, interactiveElementsOf } from "./vanishedSelectors.ts";

/**
 * Iter 48 — DOM-shape drift oracle (ISC-45).
 *
 * The aggregate sibling of iter-47's selector-vanished (ISC-44). Where ISC-44
 * catches a NAMED control vanishing (identity-diff, ref-fallback EXCLUDED),
 * ISC-45 catches per-URL per-kind COUNT deviation beyond tolerance — a page
 * whose interactive surface changed size/composition after a deploy, INCLUDING
 * the unnamed/dynamic churn ISC-44 deliberately ignores ("this page went from
 * 12 controls to 3" even when no single stable id is the culprit).
 *
 * Design (FirstPrinciples + IterativeDepth, iter-48):
 *
 *   1. "Shape" = the per-kind count vector per logical location, taken as the MAX
 *      count per kind across that URL's states (the fullest observed rendering).
 *      The SiteMap persists only kind/label/attrs (no raw DOM tree), so the
 *      per-kind count vector is the irreducible shape signal available with no
 *      new capture infra. MAX (not SUM) makes it invariant to SiteMap state-hash
 *      accumulation across runs (see maxKindCountsAtUrl).
 *
 *   2. Keyed by NORMALIZED URL, not state-hash — inherited from iter-47's
 *      refutation: `hashState()` fingerprints the whole DOM, so a removal
 *      changes the state-hash and a state-hash-keyed diff is inert on exactly
 *      the change it must catch. Reuses `statesByUrl` from vanishedSelectors.ts.
 *
 *   3. THE TOLERANCE IS THE ORACLE. The differentiator (counting unnamed/dynamic
 *      elements) is ALSO the dominant false-positive source: bbta's own exercise
 *      loop mutates data (adds todos) between runs, so counts churn for non-deploy
 *      reasons. A HYBRID tolerance separates a structural collapse/explosion from
 *      ordinary churn: fire only when `|delta| >= minAbsoluteDelta` (default 3)
 *      AND `|delta| / max(baselineCount,1) >= minRelativeDelta` (default 0.5).
 *      This suppresses 40->42 (abs fail) and 3->5 todos (abs fail) and 8->11
 *      (rel fail); fires on 12->3 (Δ9, 75%) and 4->0 (100%) and 2->10 (400%).
 *
 * Both directions count (`|delta|`): a leaked debug panel (positive delta) is as
 * much a regression as a collapse (negative delta).
 *
 * The oracle NEVER fires on a URL the current run did not re-observe (absence-of-
 * visit ≠ shape drift, ISC-469, same guard as iter-47's ISC-457). The verdict is
 * an ANOMALY at `severity:"low"` — a tier COOLER than selector-vanished's `medium`
 * (ISC-45 top-level says "= anomaly", softer than ISC-44's "= defect"; a count
 * delta is inherently noisier than a named-control vanish). Non-gating; the full
 * per-kind vector + honest `note` are what make an inherently-noisy oracle
 * survivable. Do NOT "promote" this to a hard defect to match ISC-44 — the tier
 * is deliberate.
 */

export const DEFAULT_MIN_ABSOLUTE_DELTA = 3;
export const DEFAULT_MIN_RELATIVE_DELTA = 0.5;

/** Per-kind before/after count for one URL. `delta` is signed (current − baseline). */
export interface KindDelta {
  readonly kind: ElementKind;
  readonly baselineCount: number;
  readonly currentCount: number;
  readonly delta: number;
}

export interface DomShapeDriftAnomaly {
  readonly oracle: "dom-shape-drift";
  readonly severity: "low";
  /** URL whose interactive shape drifted (normalized). */
  readonly url: string;
  /** Full per-kind vector for every kind observed in either run at this URL (triage context). */
  readonly kinds: readonly KindDelta[];
  /** Subset of `kinds` that cleared BOTH tolerance floors — what drove the anomaly. */
  readonly exceeded: readonly KindDelta[];
  readonly note: string;
}

export interface DomShapeDriftOptions {
  /** Minimum |delta| to consider drift (absolute floor). Default 3. */
  readonly minAbsoluteDelta?: number;
  /** Minimum |delta| / max(baselineCount,1) to consider drift (relative floor). Default 0.5. */
  readonly minRelativeDelta?: number;
}

const DRIFT_NOTE =
  "Per-URL interactive-element counts deviated beyond tolerance between the baseline and this run. " +
  "Cannot distinguish a genuine deploy regression from data churn (bbta's own exercise loop mutates " +
  "state between runs) or partial re-exploration (a run that reached this URL but exercised fewer " +
  "interactions); triage against the full per-kind vector.";

/**
 * Per-kind count vector for a URL = the MAX count per kind across that URL's
 * states — the fullest observed rendering (ISC-465).
 *
 * MAX, not SUM (iter-48 BUILD refutation): the written SiteMap accumulates a NEW
 * state-hash every run on any app with per-run DOM variation (timestamps, dynamic
 * content) even when the button/textbox counts are constant. Summing across the
 * accumulated states would inflate the baseline by the number of historical states
 * (2 buttons × N runs) and blow past any tolerance every run — a false positive the
 * tolerance cannot fix. MAX is invariant to state count: a stable page reads the
 * same whether it has 1 or 50 accumulated states, so only a genuine change in the
 * fullest rendering registers.
 */
function maxKindCountsAtUrl(map: SiteMap, stateHashes: readonly string[]): Map<ElementKind, number> {
  const maxCounts = new Map<ElementKind, number>();
  for (const stateHash of stateHashes) {
    const perState = new Map<ElementKind, number>();
    for (const el of interactiveElementsOf(map.states[stateHash])) {
      perState.set(el.kind, (perState.get(el.kind) ?? 0) + 1);
    }
    for (const [kind, count] of perState) {
      if (count > (maxCounts.get(kind) ?? 0)) maxCounts.set(kind, count);
    }
  }
  return maxCounts;
}

export function detectDomShapeDrift(
  baseline: SiteMap,
  current: SiteMap,
  opts?: DomShapeDriftOptions,
): DomShapeDriftAnomaly[] {
  const minAbs = opts?.minAbsoluteDelta ?? DEFAULT_MIN_ABSOLUTE_DELTA;
  const minRel = opts?.minRelativeDelta ?? DEFAULT_MIN_RELATIVE_DELTA;

  const anomalies: DomShapeDriftAnomaly[] = [];
  const baselineByUrl = statesByUrl(baseline);
  const currentByUrl = statesByUrl(current);

  for (const [url, baselineStates] of baselineByUrl) {
    const currentStates = currentByUrl.get(url);
    if (currentStates === undefined) continue; // ISC-469 — URL not re-observed this run.

    const baseCounts = maxKindCountsAtUrl(baseline, baselineStates);
    const curCounts = maxKindCountsAtUrl(current, currentStates);

    const kinds: KindDelta[] = [];
    const exceeded: KindDelta[] = [];
    for (const kind of INTERACTIVE_ELEMENT_KINDS) {
      const baselineCount = baseCounts.get(kind) ?? 0;
      const currentCount = curCounts.get(kind) ?? 0;
      if (baselineCount === 0 && currentCount === 0) continue; // kind absent in both — skip.

      const delta = currentCount - baselineCount;
      const kd: KindDelta = { kind, baselineCount, currentCount, delta };
      kinds.push(kd);

      const absDelta = Math.abs(delta);
      const relDelta = absDelta / Math.max(baselineCount, 1);
      if (absDelta >= minAbs && relDelta >= minRel) exceeded.push(kd);
    }

    if (exceeded.length === 0) continue; // ISC-471 — within tolerance → no anomaly.

    anomalies.push({
      oracle: "dom-shape-drift",
      severity: "low",
      url,
      kinds,
      exceeded,
      note: DRIFT_NOTE,
    });
  }

  return anomalies;
}

/** Sanitize a URL for use inside a DefectLog id. */
function slugForId(url: string): string {
  return url.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

/** Signed delta rendered for a human ("Δ+8" / "Δ-9"). */
function fmtDelta(delta: number): string {
  return `Δ${delta >= 0 ? "+" : ""}${delta}`;
}

/**
 * Map dom-shape-drift anomalies onto DefectLog `Defect` records (ISC-472).
 * `runId` is the replay pointer: `bbta replay` locates Runs/<runId>/ from it.
 * The message names ONLY the kinds that exceeded tolerance (`kind base→cur (Δ)`);
 * the full per-kind vector lives on the anomaly object for programmatic triage.
 */
export function shapeDriftAnomaliesToDefects(
  anomalies: readonly DomShapeDriftAnomaly[],
  runId: string,
): Defect[] {
  return anomalies.map((a) => {
    const exceededStr = a.exceeded
      .map((k) => `${k.kind} ${k.baselineCount}→${k.currentCount} (${fmtDelta(k.delta)})`)
      .join(", ");
    return {
      id: `defect-${runId}-shapedrift-${slugForId(a.url)}`,
      version: VAULT_SCHEMA_VERSION,
      runId,
      oracle: a.oracle,
      severity: a.severity,
      timestamp: new Date().toISOString(),
      url: a.url,
      message: `dom-shape-drift at ${a.url}: ${exceededStr}. ${a.note}`,
    };
  });
}
