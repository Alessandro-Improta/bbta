// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  classifyPattern,
  detectInconsistency,
  isDefectWorthy,
  type InconsistencyFinding,
  type PatternClassification,
} from "../../src/oracles/inconsistencyOracle.ts";
import type { SiteMap } from "../../src/vault/accessors/SiteMapAccessor.ts";

/**
 * Iter 29 — unit tests for the inconsistency oracle (multi-oracle horizon part 2).
 *
 * Closes original ideation ISC-29: "same field name validates differently across
 * two locations = anomaly" — generalized to "same element produces different
 * dead-end verdicts across observations of the same page state, with enough
 * evidence on each side." Reads dead-end oracle results (iter-28) from
 * persisted SiteMap; converts CANDIDATE → SIGNAL via cross-state diff.
 *
 * Five Advisor-refined design choices applied (all locked):
 *
 *   1. Join key = canonical `elementId` (M8 iter-11 elementIdentifier output),
 *      NOT iter-28's `meta.elementIdentity`. Backfill asymmetry — elementId
 *      has been on every attempt since iter-11; meta.elementIdentity only
 *      from iter-28 forward. Drift risk is asymmetric.
 *
 *   2. Per-page pooling: bucket = (elementId, stateHash). v1 conservative
 *      per D-Q7. Cross-page (just elementId) is monotonically tightenable
 *      in iter-30+ once the per-page signal proves trustworthy; the reverse
 *      is much more expensive after FPs land in DefectLog.
 *
 *   3. REPORT-ONLY at iter-29. No DefectLog write. Threshold protects
 *      against statistical noise; staging protects against oracle-design
 *      bugs (wrong join key, pooling that conflates, ordering bug).
 *      Orthogonal defenses.
 *
 *   4. Tiebreaker on attemptStartedAt — secondary sort by runId so parallel
 *      runs / same-clock collisions produce deterministic verdict sequences.
 *
 *   5. Missing oracleResult ≠ n/a result. Filter is
 *      `oracleResults.find(r => r.oracle === 'dead-end')` — attempts where
 *      the oracle didn't run at all are excluded entirely, NOT coerced to n/a.
 *
 * Anti-criteria enforced:
 *   - ISC-260: never emit finding with insufficient evidence on either side
 *   - ISC-263: REPORT-ONLY — no DefectLog write at iter-29
 *   - ISC-265: NEVER join on meta.elementIdentity; canonical elementId only
 *   - ISC-266: missing oracleResult NOT coerced to n/a
 */

/**
 * Build a SiteMap fixture with a configurable list of dead-end attempts.
 * Each "scenario" specifies the verdicts to attach to a single
 * (elementId, stateHash) bucket in temporal order.
 */
function siteMapFixture(scenarios: Array<{
  stateHash: string;
  attempts: Array<{
    elementId: string;
    kind: string;
    verdict?: "ok" | "n/a" | "violation"; // undefined means dead-end oracleResult is missing entirely
    attemptStartedAt: string;
    runId?: string;
  }>;
}>): SiteMap {
  const states: Record<string, unknown> = {};
  for (const scenario of scenarios) {
    const exercised = scenario.attempts.map((a) => ({
      elementId: a.elementId,
      kind: a.kind,
      outcome: "ok",
      attemptStartedAt: a.attemptStartedAt,
      attemptEndedAt: a.attemptStartedAt,
      errorCursorBefore: 0,
      errorCursorAfter: 0,
      warningCursorBefore: 0,
      warningCursorAfter: 0,
      uncaughtCursorBefore: 0,
      uncaughtCursorAfter: 0,
      ...(a.runId !== undefined ? { runId: a.runId } : {}),
      oracleResults:
        a.verdict !== undefined
          ? [{ oracle: "dead-end", verdict: a.verdict, meta: { elementIdentity: { kind: a.kind, label: a.elementId.split("::")[1] ?? "" } } }]
          : [],
    }));
    states[scenario.stateHash] = {
      url: `https://example.test/${scenario.stateHash}`,
      interactiveElements: [],
      exercised,
    };
  }
  return {
    version: "1.0.0",
    appSlug: "test-app",
    baseUrl: "https://example.test",
    states,
  };
}

describe("detectInconsistency — pure read-only analysis (ISC-254)", () => {
  test("returns array of InconsistencyFinding; signature is sync, side-effect-free", () => {
    const sm = siteMapFixture([]);
    const findings = detectInconsistency(sm);
    expect(Array.isArray(findings)).toBe(true);
  });

  test("empty SiteMap returns zero findings", () => {
    const sm = siteMapFixture([]);
    expect(detectInconsistency(sm)).toEqual([]);
  });
});

describe("detectInconsistency — walks SiteMap.states.exercised.oracleResults for dead-end (ISC-255)", () => {
  test("ignores oracleResults entries whose oracle name isn't 'dead-end'", () => {
    const sm: SiteMap = {
      version: "1.0.0",
      appSlug: "x",
      baseUrl: "https://x.test",
      states: {
        s1: {
          url: "https://x.test/a",
          interactiveElements: [],
          exercised: [
            {
              elementId: "button::Submit",
              kind: "button",
              outcome: "ok",
              attemptStartedAt: "2026-05-28T10:00:00.000Z",
              attemptEndedAt: "2026-05-28T10:00:00.500Z",
              errorCursorBefore: 0,
              errorCursorAfter: 0,
              warningCursorBefore: 0,
              warningCursorAfter: 0,
              uncaughtCursorBefore: 0,
              uncaughtCursorAfter: 0,
              oracleResults: [{ oracle: "console-error", verdict: "ok" }],
            },
          ],
        },
      },
    };
    expect(detectInconsistency(sm)).toEqual([]);
  });
});

describe("detectInconsistency — bucket key = (elementId, stateHash), per-page pooling (ISC-256, ISC-267)", () => {
  test("same elementId on DIFFERENT states forms two distinct buckets", () => {
    const baseTime = (n: number): string => `2026-05-28T10:${String(n).padStart(2, "0")}:00.000Z`;
    const scenarios = [
      {
        stateHash: "stateA",
        attempts: [
          { elementId: "button::Submit", kind: "button", verdict: "ok" as const, attemptStartedAt: baseTime(0), runId: "r1" },
          { elementId: "button::Submit", kind: "button", verdict: "ok" as const, attemptStartedAt: baseTime(1), runId: "r2" },
          { elementId: "button::Submit", kind: "button", verdict: "ok" as const, attemptStartedAt: baseTime(2), runId: "r3" },
          { elementId: "button::Submit", kind: "button", verdict: "n/a" as const, attemptStartedAt: baseTime(3), runId: "r4" },
          { elementId: "button::Submit", kind: "button", verdict: "n/a" as const, attemptStartedAt: baseTime(4), runId: "r5" },
          { elementId: "button::Submit", kind: "button", verdict: "n/a" as const, attemptStartedAt: baseTime(5), runId: "r6" },
        ],
      },
      {
        stateHash: "stateB",
        attempts: [
          { elementId: "button::Submit", kind: "button", verdict: "ok" as const, attemptStartedAt: baseTime(0), runId: "r1" },
          { elementId: "button::Submit", kind: "button", verdict: "ok" as const, attemptStartedAt: baseTime(1), runId: "r2" },
          { elementId: "button::Submit", kind: "button", verdict: "ok" as const, attemptStartedAt: baseTime(2), runId: "r3" },
        ],
      },
    ];
    const findings = detectInconsistency(siteMapFixture(scenarios));
    // stateA has 3 ok + 3 n/a → meets threshold → finding emitted
    // stateB has 3 ok only → no finding
    expect(findings.length).toBe(1);
    expect(findings[0]?.stateHash).toBe("stateA");
    expect(findings[0]?.elementId).toBe("button::Submit");
  });
});

describe("detectInconsistency — temporal ordering by attemptStartedAt + runId tiebreaker (ISC-257)", () => {
  test("verdict sequence reflects ascending attemptStartedAt", () => {
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::X", kind: "button", verdict: "ok", attemptStartedAt: "2026-05-28T10:02:00Z", runId: "r3" },
            { elementId: "button::X", kind: "button", verdict: "ok", attemptStartedAt: "2026-05-28T10:00:00Z", runId: "r1" },
            { elementId: "button::X", kind: "button", verdict: "n/a", attemptStartedAt: "2026-05-28T10:04:00Z", runId: "r5" },
            { elementId: "button::X", kind: "button", verdict: "ok", attemptStartedAt: "2026-05-28T10:01:00Z", runId: "r2" },
            { elementId: "button::X", kind: "button", verdict: "n/a", attemptStartedAt: "2026-05-28T10:03:00Z", runId: "r4" },
            { elementId: "button::X", kind: "button", verdict: "n/a", attemptStartedAt: "2026-05-28T10:05:00Z", runId: "r6" },
          ],
        },
      ]),
    );
    expect(findings.length).toBe(1);
    expect(findings[0]?.verdictSequence).toEqual(["ok", "ok", "ok", "n/a", "n/a", "n/a"]);
    expect(findings[0]?.runIds).toEqual(["r1", "r2", "r3", "r4", "r5", "r6"]);
  });

  test("runId is secondary sort when attemptStartedAt timestamps collide", () => {
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::Y", kind: "button", verdict: "ok", attemptStartedAt: "2026-05-28T10:00:00Z", runId: "rB" },
            { elementId: "button::Y", kind: "button", verdict: "ok", attemptStartedAt: "2026-05-28T10:00:00Z", runId: "rA" },
            { elementId: "button::Y", kind: "button", verdict: "ok", attemptStartedAt: "2026-05-28T10:00:00Z", runId: "rC" },
            { elementId: "button::Y", kind: "button", verdict: "n/a", attemptStartedAt: "2026-05-28T10:01:00Z", runId: "rD" },
            { elementId: "button::Y", kind: "button", verdict: "n/a", attemptStartedAt: "2026-05-28T10:01:00Z", runId: "rE" },
            { elementId: "button::Y", kind: "button", verdict: "n/a", attemptStartedAt: "2026-05-28T10:01:00Z", runId: "rF" },
          ],
        },
      ]),
    );
    // runIds reflect the deterministic secondary sort: rA<rB<rC then rD<rE<rF.
    expect(findings[0]?.runIds).toEqual(["rA", "rB", "rC", "rD", "rE", "rF"]);
  });
});

describe("detectInconsistency — finding emitted when BOTH verdicts present with each ≥ min (ISC-258)", () => {
  test("3 ok + 3 n/a → finding emitted (default minObservationsPerSide=3)", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::A", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0), runId: "r0" },
            { elementId: "button::A", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1), runId: "r1" },
            { elementId: "button::A", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2), runId: "r2" },
            { elementId: "button::A", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3), runId: "r3" },
            { elementId: "button::A", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4), runId: "r4" },
            { elementId: "button::A", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5), runId: "r5" },
          ],
        },
      ]),
    );
    expect(findings.length).toBe(1);
    expect(findings[0]?.okCount).toBe(3);
    expect(findings[0]?.naCount).toBe(3);
  });

  test("only-ok or only-n/a → no finding (need BOTH verdicts)", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const onlyOk = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: Array.from({ length: 5 }, (_, i) => ({
            elementId: "button::A",
            kind: "button",
            verdict: "ok" as const,
            attemptStartedAt: baseTime(i),
            runId: `r${i}`,
          })),
        },
      ]),
    );
    expect(onlyOk).toEqual([]);

    const onlyNa = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s2",
          attempts: Array.from({ length: 5 }, (_, i) => ({
            elementId: "button::B",
            kind: "button",
            verdict: "n/a" as const,
            attemptStartedAt: baseTime(i),
            runId: `r${i}`,
          })),
        },
      ]),
    );
    expect(onlyNa).toEqual([]);
  });
});

describe("detectInconsistency — configurable minObservationsPerSide (ISC-259) + threshold provenance (ISC-261)", () => {
  test("custom minObservationsPerSide=2 emits finding on 2 ok + 2 n/a", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::C", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::C", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::C", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(2) },
            { elementId: "button::C", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
          ],
        },
      ]),
      { minObservationsPerSide: 2 },
    );
    expect(findings.length).toBe(1);
    expect(findings[0]?.minObservationsPerSideUsed).toBe(2);
  });

  test("default minObservationsPerSide is 3 and is recorded in the finding (Advisor Risk 4)", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::D", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::D", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::D", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::D", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::D", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4) },
            { elementId: "button::D", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5) },
          ],
        },
      ]),
    );
    expect(findings[0]?.minObservationsPerSideUsed).toBe(3);
  });
});

describe("detectInconsistency — anti: insufficient evidence (ISC-260)", () => {
  test("2 ok + 3 n/a with default min=3 → no finding (ok side under threshold)", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::E", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::E", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::E", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(2) },
            { elementId: "button::E", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::E", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4) },
          ],
        },
      ]),
    );
    expect(findings).toEqual([]);
  });
});

describe("detectInconsistency — finding shape carries full provenance (ISC-261, ISC-268)", () => {
  test("finding includes elementId, stateHash, kind, label, okCount, naCount, verdictSequence, runIds, firstSeen, lastSeen, minObservationsPerSideUsed", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "abc123",
          attempts: [
            { elementId: "button::Submit", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0), runId: "r0" },
            { elementId: "button::Submit", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1), runId: "r1" },
            { elementId: "button::Submit", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2), runId: "r2" },
            { elementId: "button::Submit", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3), runId: "r3" },
            { elementId: "button::Submit", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4), runId: "r4" },
            { elementId: "button::Submit", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5), runId: "r5" },
          ],
        },
      ]),
    );
    const f = findings[0] as InconsistencyFinding;
    expect(f.elementId).toBe("button::Submit");
    expect(f.stateHash).toBe("abc123");
    expect(f.kind).toBe("button");
    expect(f.okCount).toBe(3);
    expect(f.naCount).toBe(3);
    expect(f.verdictSequence).toEqual(["ok", "ok", "ok", "n/a", "n/a", "n/a"]);
    expect(f.runIds).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
    expect(f.firstSeen).toBe(baseTime(0));
    expect(f.lastSeen).toBe(baseTime(5));
    expect(f.minObservationsPerSideUsed).toBe(3);
  });

  test("verdictSequence preserves temporal pattern enabling iter-30+ regression vs intermittent discrimination (Advisor Risk 3)", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    // Intermittent pattern: ok, n/a, ok, n/a, ok, n/a
    const intermittent = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "intermittent",
          attempts: [
            { elementId: "button::I", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::I", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(1) },
            { elementId: "button::I", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::I", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::I", kind: "button", verdict: "ok", attemptStartedAt: baseTime(4) },
            { elementId: "button::I", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5) },
          ],
        },
      ]),
    );
    expect(intermittent[0]?.verdictSequence).toEqual(["ok", "n/a", "ok", "n/a", "ok", "n/a"]);
    // Iter-30+ can read this and label "intermittent" vs the "regression" ok×3 → n/a×3 shape above.
  });
});

describe("detectInconsistency — missing oracleResult ≠ n/a (ISC-266, Advisor Risk 2)", () => {
  test("attempts without a dead-end oracleResult are EXCLUDED from analysis, not coerced to n/a", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::F", kind: "button", attemptStartedAt: baseTime(3) }, // missing — excluded
            { elementId: "button::F", kind: "button", attemptStartedAt: baseTime(4) }, // missing — excluded
            { elementId: "button::F", kind: "button", attemptStartedAt: baseTime(5) }, // missing — excluded
          ],
        },
      ]),
    );
    // If missing were coerced to n/a, this would be 3 ok + 3 n/a → finding.
    // Correct behavior: missing means "oracle didn't run," not "oracle said n/a."
    // Only 3 ok observations remain → no finding.
    expect(findings).toEqual([]);
  });
});

describe("detectInconsistency — REPORT-ONLY at iter-29 (ISC-263)", () => {
  test("detectInconsistency does NOT touch DefectLog — pure function returning findings only", () => {
    // Pure-function discipline: the signature accepts SiteMap + options and
    // returns InconsistencyFinding[]. No path, no filesystem, no side effects.
    // The CLI layer is free to format and emit; this module never does.
    const findings = detectInconsistency(siteMapFixture([]));
    expect(findings).toEqual([]);
    // Hard-coded design assertion: import path proves no fs-write dependency
    // (verified manually — no fs/promises import in inconsistencyOracle.ts).
  });
});

describe("detectInconsistency — uses canonical elementId, never meta.elementIdentity (ISC-265, Advisor Q1)", () => {
  test("two attempts with identical elementId but DIFFERENT meta.elementIdentity still pool to one bucket", () => {
    // This catches the bug where the oracle would join on meta instead of elementId.
    // elementId is the canonical identity; meta.elementIdentity exists only
    // for debug/audit per Advisor Q1.
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const sm: SiteMap = {
      version: "1.0.0",
      appSlug: "test",
      baseUrl: "https://x.test",
      states: {
        s1: {
          url: "https://x.test/p",
          interactiveElements: [],
          exercised: Array.from({ length: 6 }, (_, i) => ({
            elementId: "button::Save", // canonical, stable
            kind: "button",
            outcome: "ok",
            attemptStartedAt: baseTime(i),
            attemptEndedAt: baseTime(i),
            errorCursorBefore: 0,
            errorCursorAfter: 0,
            warningCursorBefore: 0,
            warningCursorAfter: 0,
            uncaughtCursorBefore: 0,
            uncaughtCursorAfter: 0,
            oracleResults: [
              {
                oracle: "dead-end",
                verdict: (i < 3 ? "ok" : "n/a") as "ok" | "n/a",
                // Deliberately VARYING meta.elementIdentity per attempt — the oracle
                // must NOT join on this; it must join on elementId.
                meta: { elementIdentity: { kind: "button", label: `Save-variant-${i}` } },
              },
            ],
          })),
        },
      },
    };
    const findings = detectInconsistency(sm);
    expect(findings.length).toBe(1);
    expect(findings[0]?.elementId).toBe("button::Save");
    expect(findings[0]?.okCount).toBe(3);
    expect(findings[0]?.naCount).toBe(3);
  });
});

describe("detectInconsistency — backcompat with pre-iter-28 SiteMaps (ISC-264)", () => {
  test("SiteMap with attempts lacking oracleResults entirely → zero findings, no error", () => {
    const sm: SiteMap = {
      version: "1.0.0",
      appSlug: "pre28",
      baseUrl: "https://x.test",
      states: {
        s1: {
          url: "https://x.test/old",
          interactiveElements: [],
          exercised: [
            {
              elementId: "button::Legacy",
              kind: "button",
              outcome: "ok",
              attemptStartedAt: "2026-05-20T10:00:00Z",
              attemptEndedAt: "2026-05-20T10:00:00.500Z",
              errorCursorBefore: 0,
              errorCursorAfter: 0,
              warningCursorBefore: 0,
              warningCursorAfter: 0,
              uncaughtCursorBefore: 0,
              uncaughtCursorAfter: 0,
              // No oracleResults at all (pre-iter-13).
            },
          ],
        },
      },
    };
    expect(detectInconsistency(sm)).toEqual([]);
  });

  test("SiteMap states with no exercised array → zero findings", () => {
    const sm: SiteMap = {
      version: "1.0.0",
      appSlug: "minimal",
      baseUrl: "https://x.test",
      states: { s1: { url: "https://x.test/empty" } },
    };
    expect(detectInconsistency(sm)).toEqual([]);
  });
});

describe("detectInconsistency — multiple buckets, multiple findings", () => {
  test("two distinct element+state buckets both meet threshold → two findings", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: [
            { elementId: "button::X", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::X", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::X", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::X", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::X", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4) },
            { elementId: "button::X", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5) },
          ],
        },
        {
          stateHash: "s2",
          attempts: [
            { elementId: "button::Y", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::Y", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::Y", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::Y", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::Y", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4) },
            { elementId: "button::Y", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5) },
          ],
        },
      ]),
    );
    expect(findings.length).toBe(2);
    const ids = findings.map((f) => f.elementId).sort();
    expect(ids).toEqual(["button::X", "button::Y"]);
  });
});

/**
 * Iter 30 — regression vs intermittent vs recovery vs stable pattern discrimination.
 *
 * Reads iter-29's `verdictSequence` field on `InconsistencyFinding` and emits
 * a closed-enum `Pattern` label so iter-31+ DefectLog gating can route findings
 * differentially (regression: auto-defect; intermittent: human-triage; recovery:
 * informational; stable: never emitted by detectInconsistency since the
 * threshold gate requires both verdicts present, but the classifier remains
 * total over its declared input domain per Advisor commitment-boundary review).
 *
 * Advisor commitment-boundary refinements applied (all locked):
 *
 *   1. ADD `stable` as 4th enum value — t=0 sequences (`[ok, ok]`, `[n/a]`)
 *      are reachable via the pure-function classifier surface even though
 *      detectInconsistency's threshold gate makes them unreachable on emitted
 *      findings. Closed enum stays total.
 *
 *   2. ADD `currentState: "ok" | "n/a"` sibling on classification — splits
 *      intermittent-currently-broken (last=n/a) vs intermittent-currently-
 *      working (last=ok) for iter-31 DefectLog gating without re-derivation.
 *      Pattern stays a shape descriptor; currentState carries the "where are
 *      we right now" signal.
 *
 *   3. Verdict alphabet locked to `"ok" | "n/a"` by iter-29's readDeadEndVerdict
 *      filter (no `violation` / `fail` / `skip` reach this classifier).
 *
 *   4. Transition counting = count of indices i in [1, seq.length) where
 *      seq[i] !== seq[i-1]. Run-collapsed and raw counting are equivalent by
 *      construction (transitions = runs - 1).
 *
 *   5. Sequence ordering is old-to-new (matches iter-29's attemptStartedAt
 *      ASC, runId ASC sort). "starts-ok" = first element; "currentState" =
 *      last element.
 *
 * Anti-criteria enforced:
 *   - ISC-281: classifyPattern reads NOTHING beyond `verdictSequence` parameter
 *   - ISC-282: closed enum is total — never returns "unknown"/"tbd"; null only
 *     on empty-sequence input (documented escape hatch, structurally unreachable
 *     on detectInconsistency-emitted findings)
 */
describe("classifyPattern — pure-function closed-enum classifier (ISC-269..282)", () => {
  describe("monotonic patterns (ISC-271, ISC-272)", () => {
    test("ok×3 → n/a×3 monotonic = regression", () => {
      const cls = classifyPattern(["ok", "ok", "ok", "n/a", "n/a", "n/a"]);
      expect(cls).toEqual({ pattern: "regression", currentState: "n/a" } satisfies PatternClassification);
    });

    test("n/a×3 → ok×3 monotonic = recovery", () => {
      const cls = classifyPattern(["n/a", "n/a", "n/a", "ok", "ok", "ok"]);
      expect(cls).toEqual({ pattern: "recovery", currentState: "ok" } satisfies PatternClassification);
    });

    test("ok×1 → n/a×1 (minimal monotonic) = regression", () => {
      // Won't appear in detectInconsistency output (threshold gates ≥3 each side)
      // but the classifier is total over its declared input domain.
      expect(classifyPattern(["ok", "n/a"])).toEqual({ pattern: "regression", currentState: "n/a" } satisfies PatternClassification);
    });

    test("n/a×1 → ok×1 (minimal monotonic) = recovery", () => {
      expect(classifyPattern(["n/a", "ok"])).toEqual({ pattern: "recovery", currentState: "ok" } satisfies PatternClassification);
    });

    test("ok×5 → n/a×2 (asymmetric monotonic) = regression", () => {
      const cls = classifyPattern(["ok", "ok", "ok", "ok", "ok", "n/a", "n/a"]);
      expect(cls).toEqual({ pattern: "regression", currentState: "n/a" } satisfies PatternClassification);
    });
  });

  describe("intermittent patterns ≥2 transitions (ISC-273)", () => {
    test("ok ↔ n/a alternation = intermittent (currentState reflects last verdict)", () => {
      const cls = classifyPattern(["ok", "n/a", "ok", "n/a", "ok", "n/a"]);
      expect(cls).toEqual({ pattern: "intermittent", currentState: "n/a" } satisfies PatternClassification);
    });

    test("intermittent ending on ok → currentState=ok (iter-31 DefectLog gating distinction)", () => {
      // Advisor refinement #2: pattern stays as a shape descriptor; currentState
      // carries the "currently broken vs currently working" signal. iter-31
      // DefectLog should auto-defect intermittent-currentState='n/a' but not
      // intermittent-currentState='ok' (currently working, just flaky).
      const cls = classifyPattern(["ok", "n/a", "ok", "n/a", "ok"]);
      expect(cls).toEqual({ pattern: "intermittent", currentState: "ok" } satisfies PatternClassification);
    });

    test("two transitions exactly → intermittent (boundary)", () => {
      // ok → n/a → ok counts as 2 transitions (not regression-then-recovery).
      const cls = classifyPattern(["ok", "ok", "n/a", "ok", "ok"]);
      expect(cls).toEqual({ pattern: "intermittent", currentState: "ok" } satisfies PatternClassification);
    });

    test("intermittent with run lengths preserved → still intermittent (transition counting is the only signal)", () => {
      // ok×3, n/a×2, ok×3, n/a×2 has 3 transitions → intermittent regardless
      // of run lengths. (Run-collapsed and raw transition counts agree by
      // construction; documented in module-level JSDoc.)
      const cls = classifyPattern(["ok", "ok", "ok", "n/a", "n/a", "ok", "ok", "ok", "n/a", "n/a"]);
      expect(cls).toEqual({ pattern: "intermittent", currentState: "n/a" } satisfies PatternClassification);
    });
  });

  describe("stable patterns t=0 (ISC-274, Advisor totality refinement)", () => {
    test("all-ok sequence = stable, currentState=ok", () => {
      const cls = classifyPattern(["ok", "ok", "ok", "ok"]);
      expect(cls).toEqual({ pattern: "stable", currentState: "ok" } satisfies PatternClassification);
    });

    test("all-n/a sequence = stable, currentState=n/a", () => {
      const cls = classifyPattern(["n/a", "n/a", "n/a"]);
      expect(cls).toEqual({ pattern: "stable", currentState: "n/a" } satisfies PatternClassification);
    });

    test("single-element ok = stable (t=0 trivially)", () => {
      const cls = classifyPattern(["ok"]);
      expect(cls).toEqual({ pattern: "stable", currentState: "ok" } satisfies PatternClassification);
    });

    test("single-element n/a = stable (t=0 trivially)", () => {
      const cls = classifyPattern(["n/a"]);
      expect(cls).toEqual({ pattern: "stable", currentState: "n/a" } satisfies PatternClassification);
    });
  });

  describe("empty-sequence escape hatch (ISC-275)", () => {
    test("empty sequence returns null (only null path; structurally unreachable on detectInconsistency findings)", () => {
      expect(classifyPattern([])).toBeNull();
    });
  });

  describe("anti-criteria: classifier purity (ISC-281, ISC-282)", () => {
    test("classifyPattern is referentially transparent — same input yields same output across calls", () => {
      const a = classifyPattern(["ok", "n/a", "ok"]);
      const b = classifyPattern(["ok", "n/a", "ok"]);
      expect(a).toEqual(b);
    });

    test("classifyPattern result type discriminates four patterns exhaustively (closed enum check)", () => {
      // Compile-time exhaustiveness: the cases below must cover every possible
      // pattern value. If the enum widens in a future iter without an
      // additional case here, the `never` arm produces a type error at
      // typecheck — the test as a static guard.
      const cls = classifyPattern(["ok", "n/a"]);
      if (cls === null) {
        // Unreachable for this fixture; assert the null branch is closed.
        throw new Error("expected non-null classification for non-empty input");
      }
      let observed: "regression" | "intermittent" | "recovery" | "stable";
      switch (cls.pattern) {
        case "regression":
        case "intermittent":
        case "recovery":
        case "stable":
          observed = cls.pattern;
          break;
        default: {
          const _exhaustive: never = cls.pattern;
          throw new Error(`unhandled pattern: ${_exhaustive as string}`);
        }
      }
      expect(observed).toBe("regression");
    });
  });
});

describe("detectInconsistency — finding carries iter-30 pattern + currentState (ISC-277, ISC-278)", () => {
  test("regression finding carries pattern='regression' and currentState='n/a'", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "regr",
          attempts: [
            { elementId: "button::R", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::R", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::R", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::R", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::R", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4) },
            { elementId: "button::R", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5) },
          ],
        },
      ]),
    );
    expect(findings.length).toBe(1);
    expect(findings[0]?.pattern).toBe("regression");
    expect(findings[0]?.currentState).toBe("n/a");
  });

  test("recovery finding carries pattern='recovery' and currentState='ok'", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "rec",
          attempts: [
            { elementId: "button::F", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(0) },
            { elementId: "button::F", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(1) },
            { elementId: "button::F", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(2) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(3) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(4) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(5) },
          ],
        },
      ]),
    );
    expect(findings.length).toBe(1);
    expect(findings[0]?.pattern).toBe("recovery");
    expect(findings[0]?.currentState).toBe("ok");
  });

  test("intermittent finding carries pattern='intermittent'; currentState reflects last verdict", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "interm",
          attempts: [
            { elementId: "button::I", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::I", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(1) },
            { elementId: "button::I", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::I", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::I", kind: "button", verdict: "ok", attemptStartedAt: baseTime(4) },
            { elementId: "button::I", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5) },
          ],
        },
      ]),
    );
    expect(findings.length).toBe(1);
    expect(findings[0]?.pattern).toBe("intermittent");
    expect(findings[0]?.currentState).toBe("n/a");
  });

  test("detectInconsistency NEVER emits a finding with pattern='stable' (threshold gate ≥ both verdicts; structural guarantee)", () => {
    // Confirms ISC-274 — pattern='stable' is only producible by the classifier
    // on inputs that detectInconsistency's threshold gate (okCount ≥ min AND
    // naCount ≥ min) excludes by construction. The closed-enum classifier
    // remains total; emitted findings carry exactly three of the four labels.
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "s1",
          attempts: Array.from({ length: 10 }, (_, i) => ({
            elementId: "button::A",
            kind: "button",
            verdict: "ok" as const,
            attemptStartedAt: baseTime(i),
            runId: `r${i}`,
          })),
        },
      ]),
    );
    expect(findings).toEqual([]); // threshold gate excludes; no finding to inspect for 'stable'.
  });
});

/**
 * Iter 32 — `isDefectWorthy` extracts the (pattern, currentState) gating
 * policy as a pure helper so iter-33's DefectLog integration can consume it
 * without re-deriving. Also drives `bbta inconsistency` exit-code semantics:
 * exit 1 iff any finding is defect-worthy, exit 0 otherwise.
 *
 * Gating policy (matches the iter-30 JSDoc reachability matrix):
 *   - regression                    → defect-worthy   (canonical regress; auto-defect)
 *   - intermittent + currentState='n/a' → defect-worthy (flapping, currently broken)
 *   - intermittent + currentState='ok'  → NOT defect-worthy (flapping, currently working)
 *   - recovery                      → NOT defect-worthy (informational good news)
 *   - stable                        → NOT defect-worthy (not emitted by detectInconsistency anyway)
 *
 * ISCs covered:
 *   - ISC-296: regression → defect-worthy
 *   - ISC-297: intermittent + currentState='n/a' → defect-worthy
 *   - ISC-298: intermittent + currentState='ok' → NOT defect-worthy
 *   - ISC-299: recovery → NOT defect-worthy (regardless of currentState)
 *   - ISC-300: stable → NOT defect-worthy (regardless of currentState)
 *   - ISC-301: Anti — pure function reads only pattern + currentState
 */
describe("isDefectWorthy — (pattern, currentState) gating policy (ISC-296..301)", () => {
  test("regression → defect-worthy", () => {
    expect(isDefectWorthy({ pattern: "regression", currentState: "n/a" })).toBe(true);
  });

  test("intermittent + currentState='n/a' → defect-worthy (flapping, currently broken)", () => {
    expect(isDefectWorthy({ pattern: "intermittent", currentState: "n/a" })).toBe(true);
  });

  test("intermittent + currentState='ok' → NOT defect-worthy (flapping, currently working)", () => {
    expect(isDefectWorthy({ pattern: "intermittent", currentState: "ok" })).toBe(false);
  });

  test("recovery → NOT defect-worthy (good news)", () => {
    expect(isDefectWorthy({ pattern: "recovery", currentState: "ok" })).toBe(false);
  });

  test("stable + currentState='ok' → NOT defect-worthy (structurally never emitted by detectInconsistency, but classifier-reachable)", () => {
    expect(isDefectWorthy({ pattern: "stable", currentState: "ok" })).toBe(false);
  });

  test("stable + currentState='n/a' → NOT defect-worthy (same — pure-function classifier surface only)", () => {
    expect(isDefectWorthy({ pattern: "stable", currentState: "n/a" })).toBe(false);
  });

  test("Anti: helper reads NOTHING beyond pattern + currentState (referential transparency)", () => {
    const a = isDefectWorthy({ pattern: "regression", currentState: "n/a" });
    const b = isDefectWorthy({ pattern: "regression", currentState: "n/a" });
    expect(a).toBe(b);
  });

  test("integration: detectInconsistency-emitted findings can be filtered by isDefectWorthy", () => {
    const baseTime = (n: number): string => `2026-05-28T10:0${n}:00.000Z`;
    const findings = detectInconsistency(
      siteMapFixture([
        {
          stateHash: "regr",
          attempts: [
            { elementId: "button::R", kind: "button", verdict: "ok", attemptStartedAt: baseTime(0) },
            { elementId: "button::R", kind: "button", verdict: "ok", attemptStartedAt: baseTime(1) },
            { elementId: "button::R", kind: "button", verdict: "ok", attemptStartedAt: baseTime(2) },
            { elementId: "button::R", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(3) },
            { elementId: "button::R", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(4) },
            { elementId: "button::R", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(5) },
          ],
        },
        {
          stateHash: "rec",
          attempts: [
            { elementId: "button::F", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(0) },
            { elementId: "button::F", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(1) },
            { elementId: "button::F", kind: "button", verdict: "n/a", attemptStartedAt: baseTime(2) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(3) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(4) },
            { elementId: "button::F", kind: "button", verdict: "ok", attemptStartedAt: baseTime(5) },
          ],
        },
      ]),
    );
    expect(findings.length).toBe(2);
    const defectWorthy = findings.filter(isDefectWorthy);
    expect(defectWorthy.length).toBe(1);
    expect(defectWorthy[0]?.pattern).toBe("regression");
  });
});

