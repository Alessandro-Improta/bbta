// SPDX-License-Identifier: Apache-2.0

import type { SiteMap } from "../vault/accessors/SiteMapAccessor.ts";
import { elementIdentifier, type DiscoveredElement } from "../coverage/elementDiscovery.ts";
import { VAULT_SCHEMA_VERSION } from "../core/types.ts";
import type { Defect } from "./index.ts";
import { normalizeUrl } from "../modes/stateHash.ts";

/**
 * Iter 47 — selector-vanished drift oracle (ISC-44).
 *
 * The Vision-canonical "did the Save button disappear after the deploy?" catch.
 * A pure, cross-run comparison over the SiteMap baseline, keyed by NORMALIZED URL
 * (not state-hash): for each URL present in BOTH the baseline and current maps, the
 * union of interactive-element identities across every state observed at that URL is
 * compared; any identity in the baseline union but absent (or fewer) now is a
 * candidate regression.
 *
 * Why URL, not state-hash (iter-47 refutation): `hashState()` SHA-256s the entire
 * DOM summary, so REMOVING an element changes the state-hash — the removed-from state
 * and the after state carry different hashes and would never intersect, leaving the
 * oracle inert on exactly the removal it must catch. The normalized URL is stable
 * across a removal and is what the Vision means ("the /edit page's Save button").
 *
 * The oracle NEVER fires on a URL the current run did not re-observe (absence-of-visit
 * ≠ vanished, ISC-457). The verdict is an ANOMALY, not a hard defect — the false-positive
 * floor (partial re-exploration across a URL's states, session drift, dynamic UI) is only
 * survivable because every anomaly ships a triage evidence payload rather than a bare assertion.
 * Rationale for the `medium` tier (hotter than the n/a-not-violation positive-effect
 * oracles): a vanished *control* is materially more regression-like than a console
 * log. Do not "fix" this down to n/a to match the others — the tier is deliberate.
 */

export interface SelectorVanishedAnomaly {
  readonly oracle: "selector-vanished";
  readonly severity: "medium";
  readonly stateHash: string;
  /** URL of the state the element vanished from (baseline observation). */
  readonly url: string;
  /** The vanished element's cross-run identity from elementIdentifier(). */
  readonly identifier: string;
  readonly kind: DiscoveredElement["kind"];
  /** baselineCount − currentCount (always ≥ 1). Count-aware so duplicate controls (rows of "Delete") don't collapse. */
  readonly countDelta: number;
  readonly baselineVisibility: "visible" | "hidden";
  /** Identities STILL present in the current run's observation of this state — the triager's dismissal evidence. */
  readonly currentCandidates: readonly string[];
  readonly note: string;
}

const VANISH_NOTE =
  "Present in the baseline for this state but not re-observed in the current run. " +
  "Cannot distinguish a genuine removal from partial re-exploration (a run that reached " +
  "this state but exercised fewer interactions than the baseline); triage against currentCandidates.";

/** A `(unnamed-<ref>)` identity is Interceptor-ref-derived and NOT stable across runs — exclude it (ISC-461). */
function isRefFallbackIdentity(identifier: string): boolean {
  return identifier.includes("(unnamed-");
}

/** Exported for reuse by sibling drift oracles (iter-48 domShapeDrift). */
export function interactiveElementsOf(stateValue: unknown): readonly DiscoveredElement[] {
  if (typeof stateValue !== "object" || stateValue === null) return [];
  const els = (stateValue as { interactiveElements?: unknown }).interactiveElements;
  return Array.isArray(els) ? (els as DiscoveredElement[]) : [];
}

function urlOf(stateValue: unknown): string {
  if (typeof stateValue !== "object" || stateValue === null) return "";
  const url = (stateValue as { url?: unknown }).url;
  return typeof url === "string" ? url : "";
}

/** Absence of the visibility field means visible (SiteMap schema, iter-23). */
function baselineVisibilityOf(el: DiscoveredElement): "visible" | "hidden" {
  return el.visibility === "hidden" ? "hidden" : "visible";
}

interface IdentityAgg {
  count: number;
  sample: DiscoveredElement;
  /** A representative baseline state-hash where this identity was observed (evidence). */
  stateHash: string;
}

/**
 * Group a map's states by normalized URL: [normUrl, [stateHash, ...]].
 * Exported for reuse by sibling drift oracles (iter-48 domShapeDrift).
 */
export function statesByUrl(map: SiteMap): Map<string, string[]> {
  const byUrl = new Map<string, string[]>();
  for (const [stateHash, value] of Object.entries(map.states)) {
    const url = normalizeUrl(urlOf(value));
    if (url === "") continue;
    const bucket = byUrl.get(url);
    if (bucket !== undefined) bucket.push(stateHash);
    else byUrl.set(url, [stateHash]);
  }
  return byUrl;
}

/**
 * Count-aware identity map across the UNION of every state observed at one URL.
 * Ref-fallback identities excluded (ISC-461); first element per identity kept as
 * the sample, carrying the state-hash it was seen in for evidence.
 */
function unionIdentitiesAtUrl(map: SiteMap, stateHashes: readonly string[]): Map<string, IdentityAgg> {
  const counts = new Map<string, IdentityAgg>();
  for (const stateHash of stateHashes) {
    for (const el of interactiveElementsOf(map.states[stateHash])) {
      const identity = elementIdentifier(el);
      if (isRefFallbackIdentity(identity)) continue;
      const existing = counts.get(identity);
      if (existing !== undefined) existing.count += 1;
      else counts.set(identity, { count: 1, sample: el, stateHash });
    }
  }
  return counts;
}

export function detectVanishedSelectors(baseline: SiteMap, current: SiteMap): SelectorVanishedAnomaly[] {
  const anomalies: SelectorVanishedAnomaly[] = [];

  const baselineByUrl = statesByUrl(baseline);
  const currentByUrl = statesByUrl(current);

  for (const [url, baselineStates] of baselineByUrl) {
    const currentStates = currentByUrl.get(url);
    if (currentStates === undefined) continue; // ISC-457 — URL not re-observed this run.

    const baselineCounts = unionIdentitiesAtUrl(baseline, baselineStates);
    const currentCounts = unionIdentitiesAtUrl(current, currentStates);
    const currentCandidates = [...currentCounts.keys()];

    for (const [identifier, { count: baselineCount, sample, stateHash }] of baselineCounts) {
      const currentCount = currentCounts.get(identifier)?.count ?? 0;
      const countDelta = baselineCount - currentCount;
      if (countDelta <= 0) continue; // ISC-460 — still present at equal-or-greater count.

      anomalies.push({
        oracle: "selector-vanished",
        severity: "medium",
        stateHash,
        url,
        identifier,
        kind: sample.kind,
        countDelta,
        baselineVisibility: baselineVisibilityOf(sample),
        currentCandidates,
        note: VANISH_NOTE,
      });
    }
  }

  return anomalies;
}

/** Sanitize an elementIdentifier() key for use inside a DefectLog id. */
function slugForId(identifier: string): string {
  return identifier.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

/**
 * Map selector-vanished anomalies onto DefectLog `Defect` records (ISC-462).
 * `runId` is the replay pointer: `bbta replay` locates Runs/<runId>/ from it.
 * The full evidence payload is serialized into the message so a triager sees
 * countDelta, baseline visibility, and what IS still present — the dismissal
 * evidence that makes an inherently-noisy oracle survivable.
 */
export function vanishedAnomaliesToDefects(
  anomalies: readonly SelectorVanishedAnomaly[],
  runId: string,
): Defect[] {
  return anomalies.map((a) => ({
    id: `defect-${runId}-vanished-${a.stateHash}-${slugForId(a.identifier)}`,
    version: VAULT_SCHEMA_VERSION,
    runId,
    oracle: a.oracle,
    severity: a.severity,
    timestamp: new Date().toISOString(),
    url: a.url,
    message:
      `selector-vanished: ${a.identifier} (${a.kind}) present in the baseline for state ${a.stateHash} ` +
      `but absent now (countDelta ${a.countDelta}, baseline ${a.baselineVisibility}). ${a.note} ` +
      `Still present: ${a.currentCandidates.length > 0 ? a.currentCandidates.join(", ") : "(none)"}.`,
  }));
}
