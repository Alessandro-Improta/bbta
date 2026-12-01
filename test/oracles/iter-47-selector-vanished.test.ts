// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  detectVanishedSelectors,
  vanishedAnomaliesToDefects,
  type SelectorVanishedAnomaly,
} from "../../src/oracles/vanishedSelectors.ts";
import type { SiteMap } from "../../src/vault/accessors/SiteMapAccessor.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 47 — selector-vanished drift oracle (ISC-44).
 *
 * The Vision-canonical "did the Save button disappear after the deploy?" catch.
 * Pure cross-run comparison over the per-state-hash SiteMap baseline. This file
 * is the RED spec: it encodes the design locked at OBSERVE/THINK/PLAN (FirstPrinciples
 * + commitment-boundary Advisor) BEFORE the module exists.
 *
 * Load-bearing correctness property (ISC-457): the oracle inherits its correctness
 * from the state-hash's fidelity, so it MUST refuse to fire on any state the current
 * run did not re-observe. Absence-of-visit is NOT a vanish.
 */

// ── fixture helpers ────────────────────────────────────────────────────────

function el(
  kind: DiscoveredElement["kind"],
  label: string | null,
  attributes: Record<string, string> = {},
  visibility?: "visible" | "hidden",
): DiscoveredElement {
  // ref is deliberately non-stable; identity must derive from elementIdentifier(),
  // never from ref (except the excluded (unnamed-<ref>) fallback case).
  const base: DiscoveredElement = { ref: `e${Math.round(label?.length ?? 0)}`, kind, label, attributes };
  return visibility === undefined ? base : { ...base, visibility };
}

function state(url: string, interactiveElements: DiscoveredElement[]): unknown {
  return { url, discoveredAt: "2026-07-17T00:00:00.000Z", interactiveElements };
}

function mkMap(states: Record<string, unknown>): SiteMap {
  return { version: "v1", appSlug: "demo" as SiteMap["appSlug"], baseUrl: "http://localhost:9/", states };
}

// ── tests ──────────────────────────────────────────────────────────────────

describe("detectVanishedSelectors (iter-47, ISC-44)", () => {
  test("ISC-455 state-scoped: a button in baseline-at-H absent in current-at-H → one anomaly for H", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", [el("button", "Save"), el("button", "Cancel")]) });
    const current = mkMap({ H1: state("http://localhost:9/", [el("button", "Cancel")]) });

    const out = detectVanishedSelectors(baseline, current);
    expect(out).toHaveLength(1);
    expect(out[0]?.stateHash).toBe("H1");
    expect(out[0]?.identifier).toBe("button::Save");
  });

  test("ISC-455.1 URL-keyed (the refutation fix): a removal that CHANGES the state-hash is still caught", () => {
    // A deploy removes Save from /page. Because hashState() fingerprints the whole
    // DOM summary, the fresh run observes /page under a DIFFERENT state-hash (Hb) than
    // the baseline (Ha). Keying on state-hash would miss it (Ha never re-observed);
    // keying on normalized URL catches it — this is the whole point of the pivot.
    const baseline = mkMap({ Ha: state("http://localhost:9/page", [el("button", "Save"), el("button", "Cancel")]) });
    const current = mkMap({ Hb: state("http://localhost:9/page", [el("button", "Cancel")]) });

    const out = detectVanishedSelectors(baseline, current);
    expect(out).toHaveLength(1);
    expect(out[0]?.identifier).toBe("button::Save");
    expect(out[0]?.url).toBe("http://localhost:9/page");
  });

  test("ISC-457 (load-bearing): a URL in baseline NOT re-observed in current → ZERO anomalies", () => {
    const baseline = mkMap({
      H1: state("http://localhost:9/a", [el("button", "Save")]),
      H2: state("http://localhost:9/b", [el("button", "Publish")]),
    });
    // current only re-reached H1 (and Save is still there); H2 was never revisited.
    const current = mkMap({ H1: state("http://localhost:9/a", [el("button", "Save")]) });

    const out = detectVanishedSelectors(baseline, current);
    expect(out).toHaveLength(0); // Publish must NOT be reported — absence-of-visit ≠ vanished.
  });

  test("ISC-456 count-aware (multiset): baseline 3 identical vs current 1 → countDelta 2", () => {
    const baseline = mkMap({
      H1: state("http://localhost:9/", [el("button", "Delete"), el("button", "Delete"), el("button", "Delete")]),
    });
    const current = mkMap({ H1: state("http://localhost:9/", [el("button", "Delete")]) });

    const out = detectVanishedSelectors(baseline, current);
    expect(out).toHaveLength(1);
    expect(out[0]?.identifier).toBe("button::Delete");
    expect(out[0]?.countDelta).toBe(2);
  });

  test("ISC-460 anti: identifier present in current-at-H with equal count → no false vanish", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", [el("button", "Save")]) });
    const current = mkMap({ H1: state("http://localhost:9/", [el("button", "Save")]) });
    expect(detectVanishedSelectors(baseline, current)).toHaveLength(0);
  });

  test("ISC-461 anti: an unstable (unnamed-<ref>) ref-fallback identity is EXCLUDED", () => {
    // A button with no label → elementIdentifier() falls back to `button::(unnamed-eN)`,
    // which is not stable across runs, so it must never be reported as vanished.
    const baseline = mkMap({ H1: state("http://localhost:9/", [el("button", null), el("button", "Save")]) });
    const current = mkMap({ H1: state("http://localhost:9/", [el("button", "Save")]) });

    const out = detectVanishedSelectors(baseline, current);
    expect(out).toHaveLength(0); // the label-less button is excluded; Save is unchanged.
  });

  test("ISC-458 evidence payload: anomaly carries triage evidence", () => {
    const baseline = mkMap({
      H1: state("http://localhost:9/", [el("button", "Save", {}, "visible"), el("button", "Cancel")]),
    });
    const current = mkMap({ H1: state("http://localhost:9/", [el("button", "Cancel")]) });

    const a = detectVanishedSelectors(baseline, current)[0] as SelectorVanishedAnomaly;
    expect(a.kind).toBe("button");
    expect(a.baselineVisibility).toBe("visible");
    expect(a.currentCandidates).toContain("button::Cancel"); // what IS present, for the triager
    expect(a.note.length).toBeGreaterThan(0); // "cannot distinguish removal from partial re-exploration"
  });

  test("ISC-459 verdict shape: oracle 'selector-vanished', severity 'medium'", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", [el("link", "Home", { href: "/home" })]) });
    const current = mkMap({ H1: state("http://localhost:9/", []) });

    const a = detectVanishedSelectors(baseline, current)[0] as SelectorVanishedAnomaly;
    expect(a.oracle).toBe("selector-vanished");
    expect(a.severity).toBe("medium");
    expect(a.identifier).toBe("link::/home");
  });

  test("edge: identical maps and empty maps → zero anomalies", () => {
    const m = mkMap({ H1: state("http://localhost:9/", [el("button", "Save")]) });
    expect(detectVanishedSelectors(m, m)).toHaveLength(0);
    expect(detectVanishedSelectors(mkMap({}), mkMap({}))).toHaveLength(0);
  });

  test("ISC-458 url: the anomaly carries the baseline state's URL", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/settings", [el("button", "Save")]) });
    const current = mkMap({ H1: state("http://localhost:9/settings", []) });
    expect(detectVanishedSelectors(baseline, current)[0]?.url).toBe("http://localhost:9/settings");
  });

  test("ISC-462 mapper: anomalies → DefectLog Defect (oracle/severity/runId/url + evidence in message)", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/edit", [el("button", "Save"), el("button", "Cancel")]) });
    const current = mkMap({ H1: state("http://localhost:9/edit", [el("button", "Cancel")]) });

    const defs = vanishedAnomaliesToDefects(detectVanishedSelectors(baseline, current), "run-xyz");
    expect(defs).toHaveLength(1);
    const d = defs[0];
    expect(d?.oracle).toBe("selector-vanished");
    expect(d?.severity).toBe("medium");
    expect(d?.runId).toBe("run-xyz"); // the replay pointer — bbta replay locates Runs/run-xyz/
    expect(d?.url).toBe("http://localhost:9/edit");
    expect(d?.message).toContain("button::Save");
    expect(d?.message).toContain("Still present:"); // triage evidence payload
  });
});
