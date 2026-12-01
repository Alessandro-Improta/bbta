// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  detectDomShapeDrift,
  shapeDriftAnomaliesToDefects,
  type DomShapeDriftAnomaly,
} from "../../src/oracles/domShapeDrift.ts";
import type { SiteMap } from "../../src/vault/accessors/SiteMapAccessor.ts";
import type { DiscoveredElement } from "../../src/coverage/elementDiscovery.ts";

/**
 * Iter 48 — DOM-shape drift oracle (ISC-45).
 *
 * The aggregate sibling of iter-47's selector-vanished (ISC-44): where ISC-44
 * catches a NAMED control vanishing (identity-diff, ref-fallback EXCLUDED),
 * ISC-45 catches per-URL per-kind COUNT deviation beyond tolerance — including
 * the unnamed/dynamic churn ISC-44 deliberately ignores. This file is the RED
 * spec: it encodes the design locked at OBSERVE/THINK (FirstPrinciples +
 * IterativeDepth) BEFORE the module exists.
 *
 * Load-bearing design property (FirstPrinciples): the differentiator (counting
 * unnamed elements) is ALSO the dominant false-positive source (bbta's own
 * exercise loop churns data between runs), so the HYBRID tolerance IS the oracle.
 */

// ── fixture helpers ────────────────────────────────────────────────────────

function el(
  kind: DiscoveredElement["kind"],
  label: string | null,
  attributes: Record<string, string> = {},
): DiscoveredElement {
  return { ref: `e${Math.round(label?.length ?? 0)}`, kind, label, attributes };
}

/** N buttons labeled Btn-0..Btn-(n-1). Convenience for count-vector tests. */
function buttons(n: number): DiscoveredElement[] {
  return Array.from({ length: n }, (_v, i) => el("button", `Btn-${i}`));
}

function state(url: string, interactiveElements: DiscoveredElement[]): unknown {
  return { url, discoveredAt: "2026-07-17T00:00:00.000Z", interactiveElements };
}

function mkMap(states: Record<string, unknown>): SiteMap {
  return { version: "v1", appSlug: "demo" as SiteMap["appSlug"], baseUrl: "http://localhost:9/", states };
}

// ── tests ──────────────────────────────────────────────────────────────────

describe("detectDomShapeDrift (iter-48, ISC-45)", () => {
  test("ISC-464 URL-keyed: only URLs present in BOTH baseline and current are compared", () => {
    // /a is in both (shape collapsed); /b only in baseline → not compared.
    const baseline = mkMap({
      Ha: state("http://localhost:9/a", buttons(8)),
      Hb: state("http://localhost:9/b", buttons(8)),
    });
    const current = mkMap({ Hc: state("http://localhost:9/a", buttons(1)) });

    const out = detectDomShapeDrift(baseline, current);
    expect(out).toHaveLength(1);
    expect(out[0]?.url).toBe("http://localhost:9/a");
  });

  test("ISC-465 per-kind vector = MAX count per kind across a URL's states (fullest rendering, not SUM)", () => {
    // Baseline /x observed once with 1 button; current /x observed across TWO
    // states (4 and 6 buttons). MAX = 6 (the fullest rendering), NOT 4+6=10 — MAX
    // keeps the metric invariant to SiteMap state-hash accumulation across runs.
    const baseline = mkMap({ H1: state("http://localhost:9/x", buttons(1)) });
    const current = mkMap({
      H2: state("http://localhost:9/x", buttons(4)),
      H3: state("http://localhost:9/x", buttons(6)),
    });

    const out = detectDomShapeDrift(baseline, current);
    expect(out).toHaveLength(1);
    const btn = out[0]?.kinds.find((k) => k.kind === "button");
    expect(btn?.baselineCount).toBe(1);
    expect(btn?.currentCount).toBe(6); // MAX(4,6), not SUM(10)
    expect(btn?.delta).toBe(5);
  });

  test("ISC-465.1 MAX is invariant to accumulated state count (no false drift on a stable page)", () => {
    // Baseline /y accumulated 4 historical states (dynamic content → distinct
    // hashes) each with the SAME 2 buttons; current re-observed 1 state, 2 buttons.
    // SUM would read baseline 8 vs current 2 → false drift; MAX reads 2 vs 2 → none.
    const baseline = mkMap({
      A: state("http://localhost:9/y", buttons(2)),
      B: state("http://localhost:9/y", buttons(2)),
      C: state("http://localhost:9/y", buttons(2)),
      D: state("http://localhost:9/y", buttons(2)),
    });
    const current = mkMap({ E: state("http://localhost:9/y", buttons(2)) });
    expect(detectDomShapeDrift(baseline, current)).toHaveLength(0);
  });

  test("ISC-466 one anomaly per URL; message names exceeding kinds; payload carries full vector + note", () => {
    const baseline = mkMap({
      H1: state("http://localhost:9/dash", [...buttons(12), el("link", "Home", { href: "/home" })]),
    });
    const current = mkMap({
      H1: state("http://localhost:9/dash", [...buttons(3), el("link", "Home", { href: "/home" })]),
    });

    const out = detectDomShapeDrift(baseline, current);
    expect(out).toHaveLength(1);
    const a = out[0] as DomShapeDriftAnomaly;
    // full vector present for BOTH observed kinds (button drifted, link stable)
    expect(a.kinds.map((k) => k.kind).sort()).toEqual(["button", "link"]);
    // only button exceeded tolerance
    expect(a.exceeded.map((k) => k.kind)).toEqual(["button"]);
    expect(a.note.length).toBeGreaterThan(0);

    const d = shapeDriftAnomaliesToDefects(out, "run-1")[0];
    expect(d?.message).toContain("button 12→3");
    expect(d?.message).not.toContain("link"); // stable kind not named in the message
  });

  test("ISC-467 hybrid tolerance — absolute floor: |Δ| < minAbsolute (3) → no anomaly (40→42)", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", buttons(40)) });
    const current = mkMap({ H1: state("http://localhost:9/", buttons(42)) });
    expect(detectDomShapeDrift(baseline, current)).toHaveLength(0);
  });

  test("ISC-467 hybrid tolerance — relative floor: |Δ|/baseline < minRelative (0.5) → no anomaly (8→11)", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", buttons(8)) });
    const current = mkMap({ H1: state("http://localhost:9/", buttons(11)) }); // Δ3 clears abs, 3/8=0.375 fails rel
    expect(detectDomShapeDrift(baseline, current)).toHaveLength(0);
  });

  test("ISC-467 hybrid tolerance — BOTH floors cleared → anomaly (12→3, collapse)", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", buttons(12)) });
    const current = mkMap({ H1: state("http://localhost:9/", buttons(3)) });
    const out = detectDomShapeDrift(baseline, current);
    expect(out).toHaveLength(1);
    expect(out[0]?.exceeded[0]?.delta).toBe(-9);
  });

  test("ISC-467 both directions: a positive delta (leaked controls) also fires (2→10)", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", buttons(2)) });
    const current = mkMap({ H1: state("http://localhost:9/", buttons(10)) });
    const out = detectDomShapeDrift(baseline, current);
    expect(out).toHaveLength(1);
    expect(out[0]?.exceeded[0]?.delta).toBe(8);
  });

  test("ISC-467 opts override: a caller can tighten/loosen both floors", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", buttons(40)) });
    const current = mkMap({ H1: state("http://localhost:9/", buttons(42)) });
    // default → suppressed; opts lowering both floors → fires.
    expect(detectDomShapeDrift(baseline, current, { minAbsoluteDelta: 2, minRelativeDelta: 0 })).toHaveLength(1);
  });

  test("ISC-468 counts INCLUDE unnamed (label:null) ref-fallback elements — the differentiator", () => {
    // A page of unnamed buttons collapses. ISC-44 (identity-diff) would EXCLUDE
    // these (unstable identity) and see nothing; ISC-45 counts them and fires.
    const baseline = mkMap({
      H1: state("http://localhost:9/", [el("button", null), el("button", null), el("button", null), el("button", null), el("button", null)]),
    });
    const current = mkMap({ H1: state("http://localhost:9/", [el("button", null)]) });
    const out = detectDomShapeDrift(baseline, current);
    expect(out).toHaveLength(1);
    expect(out[0]?.exceeded[0]?.baselineCount).toBe(5);
    expect(out[0]?.exceeded[0]?.currentCount).toBe(1);
  });

  test("ISC-467.1 baseline=0 (a brand-new kind appears): fires with no NaN (Advisor edge-case)", () => {
    // /new had NO links in baseline; current has 4 href'd links. relDelta uses
    // max(baseline,1) so there is no division-by-zero: absDelta 4≥3, rel 4/1≥0.5 → fires.
    const baseline = mkMap({ H1: state("http://localhost:9/new", buttons(2)) });
    const current = mkMap({
      H1: state("http://localhost:9/new", [
        ...buttons(2),
        el("link", "A", { href: "/a" }),
        el("link", "B", { href: "/b" }),
        el("link", "C", { href: "/c" }),
        el("link", "D", { href: "/d" }),
      ]),
    });
    const out = detectDomShapeDrift(baseline, current);
    expect(out).toHaveLength(1);
    const link = out[0]?.exceeded.find((k) => k.kind === "link");
    expect(link?.baselineCount).toBe(0);
    expect(link?.currentCount).toBe(4);
    expect(link?.delta).toBe(4);
    expect(Number.isNaN(link?.delta ?? NaN)).toBe(false);
  });

  test("ISC-469 load-bearing guard: a URL in baseline NOT re-observed in current → ZERO anomalies", () => {
    const baseline = mkMap({
      H1: state("http://localhost:9/a", buttons(8)),
      H2: state("http://localhost:9/b", buttons(9)),
    });
    // current only re-reached /a (unchanged); /b never revisited.
    const current = mkMap({ H1: state("http://localhost:9/a", buttons(8)) });
    expect(detectDomShapeDrift(baseline, current)).toHaveLength(0);
  });

  test("ISC-470 verdict shape: oracle 'dom-shape-drift', severity 'low'", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/", buttons(10)) });
    const current = mkMap({ H1: state("http://localhost:9/", buttons(1)) });
    const a = detectDomShapeDrift(baseline, current)[0] as DomShapeDriftAnomaly;
    expect(a.oracle).toBe("dom-shape-drift");
    expect(a.severity).toBe("low");
  });

  test("ISC-471 anti: identical counts at a URL → ZERO anomalies (no false drift on a stable page)", () => {
    const m = mkMap({ H1: state("http://localhost:9/", [...buttons(6), el("textbox", "email", { type: "text" })]) });
    expect(detectDomShapeDrift(m, m)).toHaveLength(0);
  });

  test("edge: empty maps → zero anomalies", () => {
    expect(detectDomShapeDrift(mkMap({}), mkMap({}))).toHaveLength(0);
  });

  test("ISC-472 mapper: anomalies → DefectLog Defect (oracle/severity/runId/url + evidence in message)", () => {
    const baseline = mkMap({ H1: state("http://localhost:9/edit", buttons(9)) });
    const current = mkMap({ H1: state("http://localhost:9/edit", buttons(1)) });

    const defs = shapeDriftAnomaliesToDefects(detectDomShapeDrift(baseline, current), "run-xyz");
    expect(defs).toHaveLength(1);
    const d = defs[0];
    expect(d?.oracle).toBe("dom-shape-drift");
    expect(d?.severity).toBe("low");
    expect(d?.runId).toBe("run-xyz"); // the replay pointer — bbta replay locates Runs/run-xyz/
    expect(d?.url).toBe("http://localhost:9/edit");
    expect(d?.message).toContain("button 9→1");
  });
});
