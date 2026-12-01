// SPDX-License-Identifier: Apache-2.0

/**
 * Iter 29 — Inconsistency oracle (multi-oracle horizon part 2).
 *
 * Closes original ideation ISC-29: "same field name validates differently
 * across two locations = anomaly" — generalized to "same element produces
 * different dead-end verdicts across observations of the same page state,
 * with enough evidence on each side." Reads dead-end oracle results (iter-28)
 * from persisted SiteMap; converts the per-attempt dead-end CANDIDATE into a
 * cross-attempt SIGNAL via temporal-pattern diff.
 *
 * Five Advisor-refined design choices applied (all locked):
 *
 *   1. JOIN KEY = canonical `elementId` (the M8 iter-11 elementIdentifier
 *      output that's been on every attempt since iter-11). NOT iter-28's
 *      meta.elementIdentity — backfill asymmetry would orphan pre-iter-28
 *      data, and a parallel identity scheme is drift risk. meta.elementIdentity
 *      remains as a debug/audit field on dead-end results; this oracle never
 *      reads it.
 *
 *   2. PER-PAGE POOLING — bucket = (elementId, stateHash). Conservative per
 *      D-Q7 (Iteration 2 lock). The same Submit button on a registration
 *      form vs a settings form might legitimately behave differently; per-
 *      page pooling avoids the cross-page conflation that would kill oracle
 *      credibility before signal accumulates. Cross-page (just elementId) is
 *      monotonically tightenable in iter-30+ once the per-page signal proves
 *      trustworthy; the reverse — backing off cross-page after FPs land in
 *      DefectLog — is much more expensive.
 *
 *   3. REPORT-ONLY at iter-29 — no DefectLog write. Threshold protects
 *      against statistical noise; staging protects against oracle-design
 *      bugs (wrong join key, pooling that conflates, ordering bug).
 *      Orthogonal defenses. iter-30+ integrates with DefectLog once the
 *      signal has been validated against real run data.
 *
 *   4. TIEBREAKER on attemptStartedAt — secondary sort by runId so parallel
 *      runs / same-clock collisions produce deterministic verdict sequences.
 *      Without this, the temporal pattern in the finding becomes noise.
 *
 *   5. MISSING oracleResult ≠ n/a result. Filter is
 *      `oracleResults.find(r => r.oracle === 'dead-end')` — attempts where
 *      the dead-end oracle didn't run at all are EXCLUDED from analysis,
 *      NOT coerced to verdict='n/a'. Pre-iter-28 vault data, runs from
 *      tests that disabled oracles, and any future migration boundary all
 *      need this distinction.
 *
 * Anti-criteria enforced:
 *   - ISC-260: never emit finding with insufficient evidence (<min on either side)
 *   - ISC-263: REPORT-ONLY — no DefectLog write in v1
 *   - ISC-265: NEVER join on meta.elementIdentity; canonical elementId only
 *   - ISC-266: missing oracleResult NOT coerced to verdict='n/a'
 *
 * Verdict semantic the oracle reads (from iter-28):
 *   - "ok"        — at least one positive signal observed on the attempt
 *   - "n/a"       — outcome=ok, all tracked signals zero (dead-end CANDIDATE)
 *                   OR outcome!=ok (incomplete act — distinct semantic from
 *                   genuine candidate, but for v1 we pool them since iter-29
 *                   trusts the dead-end oracle's own n/a classification).
 *   - "violation" — never emitted by dead-end (ISC-246 anti). If the oracle
 *                   reads "violation" on a dead-end result, that's a doctrine
 *                   regression upstream; this oracle treats it as a separate
 *                   verdict that does not contribute to ok/na buckets.
 *
 * Iter 30 adds (this file):
 *   - Pattern classification on verdictSequence — closed enum `regression`
 *     | `intermittent` | `recovery` | `stable`. Pure function `classifyPattern`
 *     stays exported alongside `detectInconsistency` so iter-31+ consumers
 *     (DefectLog gating) can route on the label without re-deriving it.
 *   - `currentState: "ok" | "n/a"` sibling on the classification — splits
 *     intermittent-currently-broken (currentState='n/a') from intermittent-
 *     currently-working (currentState='ok'). Advisor refinement #6.
 *
 * Future iter-31+ refinements (deferred):
 *   - Promote per-page → cross-page pooling once per-page signal proves clean.
 *   - Integrate with DefectLog so findings are loud-by-default rather than
 *     report-only. Gating on `(pattern, currentState)` — auto-defect only
 *     `regression` and `intermittent` with `currentState='n/a'`; defer
 *     `recovery` (informational) and intermittent-currentState='ok' (currently
 *     working, just flaky).
 *   - Distinguish "outcome!=ok n/a" (incomplete act) from "outcome=ok zero-
 *     signal n/a" (genuine candidate). Today both are pooled as n/a.
 */

import type { SiteMap } from "../vault/accessors/SiteMapAccessor.ts";
import { appendDefect } from "../vault/accessors/DefectLogAccessor.ts";
import type { Defect, Severity } from "./index.ts";
import { VAULT_SCHEMA_VERSION } from "../core/types.ts";

export interface InconsistencyOptions {
  /**
   * Minimum count of observations required on EACH SIDE of the verdict
   * split before a finding is emitted. Default 3 per D-Q7 conservative
   * lock (Iteration 2). Tunable per call; the value used is recorded in
   * the finding so historical findings remain re-interpretable when the
   * default changes (Advisor Risk 4).
   */
  readonly minObservationsPerSide?: number;
}

/**
 * Closed-enum classification of a verdictSequence's temporal shape (iter-30).
 *
 *   - `regression`    — monotonic ok×N → n/a×N (one transition, starts ok).
 *                       Most common defect-worthy pattern. iter-31+ DefectLog
 *                       gating: auto-defect.
 *   - `recovery`      — monotonic n/a×N → ok×N (one transition, starts n/a).
 *                       Good-news monotonic; iter-31+ DefectLog gating:
 *                       informational, do not auto-defect.
 *   - `intermittent`  — ≥2 transitions. Flapping behaviour. iter-31+ DefectLog
 *                       gating uses currentState: auto-defect when
 *                       currentState='n/a' (currently broken, flaky); do not
 *                       auto-defect when currentState='ok' (currently working,
 *                       just flaky).
 *   - `stable`        — 0 transitions (all-same sequence). Reachable through
 *                       the pure-function classifier but NEVER through
 *                       detectInconsistency's emitted findings (threshold gate
 *                       requires both verdicts present). Kept so the closed
 *                       enum is total over the classifier's declared input
 *                       domain per Advisor commitment-boundary review.
 *
 * **EXHAUSTIVE — adding a case is a breaking change for downstream consumers
 * that pattern-match this enum exhaustively.** iter-30's commitment is that
 * the four labels cover every temporal shape on a `"ok" | "n/a"` verdict
 * alphabet. If iter-32+ introduces a richer shape language (slow-trending,
 * insufficient-data, windowed-rate-drop), the right move is a NEW classifier
 * field — not silently widening this enum and breaking every exhaustive
 * consumer downstream.
 *
 * **Pattern × currentState reachability (iter-31 DefectLog gating reference):**
 *
 * The 4-value Pattern times the 2-value currentState gives 8 cells, but only
 * SIX are structurally reachable; FIVE are reachable on `InconsistencyFinding`
 * (detectInconsistency-emitted), the remaining one only via the pure-function
 * classifier on `[ok]` / `[n/a]` length-1 inputs:
 *
 * | Pattern       | currentState | Reachable via                | iter-31 gating policy        |
 * |---------------|--------------|------------------------------|------------------------------|
 * | regression    | n/a          | detectInconsistency + classify | AUTO-DEFECT (canonical regress) |
 * | regression    | ok           | **structurally impossible** — regression is monotonic ok→n/a, last is always n/a | n/a |
 * | recovery      | ok           | detectInconsistency + classify | INFORMATIONAL (good news)    |
 * | recovery      | n/a          | **structurally impossible** — recovery is monotonic n/a→ok, last is always ok | n/a |
 * | intermittent  | n/a          | detectInconsistency + classify | AUTO-DEFECT (flapping, currently broken) |
 * | intermittent  | ok           | detectInconsistency + classify | NOISE (flapping, currently working) |
 * | stable        | ok           | classify on length-≥1 all-ok | not emitted by detectInconsistency |
 * | stable        | n/a          | classify on length-≥1 all-n/a | not emitted by detectInconsistency |
 *
 * **iter-31 readers note:** `stable + currentState='n/a'` ("red forever") is
 * NOT emitted by detectInconsistency — the threshold gate (okCount ≥ min AND
 * naCount ≥ min) makes both stable cells unreachable on `InconsistencyFinding`.
 * If iter-32+ introduces a different emission path that CAN produce stable
 * findings (e.g., a "never-recovered" oracle), gating policy for stable+n/a
 * needs explicit decision THEN. iter-31 is structurally safe on the 4 reachable
 * cells (regression+n/a, recovery+ok, intermittent+n/a, intermittent+ok).
 *
 * **Known iter-32+ limitations (substrate forward-compatible, doctrine
 * deferred):** a 90%→70%→50% pass-rate trend is `intermittent` under this
 * classifier but is *actually* a slow regression; iter-32+ may want a fifth
 * label or a separate trending classifier. The `verdictSequence` substrate
 * iter-29 laid down + this iter-30 classifier's purity makes the trending
 * analysis additive — it can land in a sibling classifier without touching
 * this enum.
 */
export type Pattern = "regression" | "intermittent" | "recovery" | "stable";

export interface PatternClassification {
  readonly pattern: Pattern;
  /**
   * Last verdict in the input sequence (old-to-new ordering — same convention
   * as iter-29's verdictSequence). Surfaced as a first-class field so iter-31+
   * DefectLog gating doesn't re-derive it from the sequence; lets the gating
   * logic act on `(pattern, currentState)` without coupling to sequence shape.
   */
  readonly currentState: "ok" | "n/a";
}

/**
 * Classify a verdict sequence into one of four temporal-pattern labels.
 *
 * Pure function. Reads nothing beyond the `verdictSequence` parameter; no I/O,
 * no captured state. Total over its declared input domain — every non-empty
 * sequence resolves to exactly one `Pattern` value. Returns `null` only on the
 * empty-sequence input, which is structurally unreachable from
 * `detectInconsistency`-emitted findings (threshold gate guarantees length ≥
 * 2*minObservationsPerSide). Callers from other contexts get the null escape
 * hatch documented at the type rather than a runtime crash.
 *
 * **Algorithm** (state explicit per Advisor refinement #4):
 *
 *   1. Count `transitions` = #{ i in [1, seq.length) : seq[i] !== seq[i-1] }.
 *      This is identical to (run-collapsed length - 1) by construction; no
 *      semantic difference between "raw" and "collapsed" counting.
 *   2. `currentState` = `seq[seq.length - 1]`.
 *   3. Pattern:
 *      - `transitions === 0`                       → `stable`
 *      - `transitions === 1` AND `seq[0] === 'ok'` → `regression`
 *      - `transitions === 1` AND `seq[0] === 'n/a'`→ `recovery`
 *      - `transitions >= 2`                        → `intermittent`
 *
 * **Sequence ordering convention** (Advisor refinement #5): old-to-new. The
 * first element is the EARLIEST verdict, the last element is the LATEST.
 * Matches iter-29's `attemptStartedAt ASC, runId ASC` sort inside
 * `detectInconsistency`.
 */
export function classifyPattern(
  verdictSequence: ReadonlyArray<"ok" | "n/a">,
): PatternClassification | null {
  if (verdictSequence.length === 0) return null;

  const last = verdictSequence[verdictSequence.length - 1];
  if (last === undefined) return null; // unreachable given length check, but keeps TS happy.
  const currentState: "ok" | "n/a" = last;

  let transitions = 0;
  for (let i = 1; i < verdictSequence.length; i += 1) {
    if (verdictSequence[i] !== verdictSequence[i - 1]) transitions += 1;
  }

  if (transitions === 0) {
    return { pattern: "stable", currentState };
  }
  if (transitions === 1) {
    // Exactly one transition — monotonic. Direction determined by the first
    // verdict (old-to-new ordering convention).
    const first = verdictSequence[0];
    if (first === "ok") {
      return { pattern: "regression", currentState };
    }
    return { pattern: "recovery", currentState };
  }
  // transitions >= 2 — flapping.
  return { pattern: "intermittent", currentState };
}

export interface InconsistencyFinding {
  /** Canonical elementIdentifier output (the M8 iter-11 stable identity). */
  readonly elementId: string;
  /** SiteMap.states key — existing state-hash, not a fresh one (Advisor Q2). */
  readonly stateHash: string;
  /** Element kind copied from the first attempt in the bucket (for human reports). */
  readonly kind: string;
  /** Count of dead-end verdict='ok' observations in the bucket. */
  readonly okCount: number;
  /** Count of dead-end verdict='n/a' observations in the bucket. */
  readonly naCount: number;
  /**
   * Ordered list of verdicts (one per attempt that had a dead-end oracleResult),
   * sorted by attemptStartedAt ASC with runId secondary tiebreaker. Carries
   * the temporal pattern so iter-30+ can distinguish regression (ok×N→n/a×N)
   * from intermittent (ok↔n/a) per Advisor Risk 3.
   */
  readonly verdictSequence: ReadonlyArray<"ok" | "n/a">;
  /** runIds aligned with verdictSequence (parallel arrays). Missing runIds become empty strings. */
  readonly runIds: readonly string[];
  readonly firstSeen: string;
  readonly lastSeen: string;
  /**
   * Threshold provenance — the minObservationsPerSide value actually USED
   * when this finding was emitted. Recorded so historical findings remain
   * interpretable across default changes (Advisor Risk 4).
   */
  readonly minObservationsPerSideUsed: number;
  /**
   * Iter 30 — temporal-pattern classification of verdictSequence. Closed enum
   * over {regression, intermittent, recovery, stable}. `stable` is structurally
   * unreachable on emitted findings (threshold gate requires both verdicts
   * present) but kept in the type so the closed enum is total. iter-31+
   * DefectLog gating routes on `(pattern, currentState)`.
   */
  readonly pattern: Pattern;
  /**
   * Iter 30 — last verdict in `verdictSequence` (old-to-new ordering). Surfaced
   * as a first-class sibling field so iter-31+ DefectLog gating can act on
   * `(pattern, currentState)` directly — splits intermittent-currently-broken
   * from intermittent-currently-working (Advisor refinement #6).
   */
  readonly currentState: "ok" | "n/a";
}

const DEFAULT_MIN_PER_SIDE = 3;

interface BucketKey {
  readonly elementId: string;
  readonly stateHash: string;
}

interface BucketObservation {
  readonly verdict: "ok" | "n/a";
  readonly attemptStartedAt: string;
  readonly runId: string;
  readonly kind: string;
}

interface Bucket {
  readonly key: BucketKey;
  readonly observations: BucketObservation[];
}

/**
 * Read the dead-end OracleResult from an attempt's oracleResults array.
 * Returns the verdict only if (a) the attempt has an oracleResults array,
 * (b) at least one entry has oracle === "dead-end" with a closed-enum
 * verdict ('ok' | 'n/a' | 'violation'), and (c) the verdict is one of the
 * two we pool ('ok' | 'n/a'). 'violation' is excluded — dead-end oracle
 * never emits violation per ISC-246; if it does, that's a doctrine
 * regression and this oracle excludes it from analysis rather than
 * coercing it into a bucket.
 *
 * Returns null when the dead-end oracle didn't run on this attempt at all
 * — explicit distinction from "the oracle said n/a" per ISC-266.
 */
function readDeadEndVerdict(oracleResults: unknown): "ok" | "n/a" | null {
  if (!Array.isArray(oracleResults)) return null;
  for (const r of oracleResults) {
    if (typeof r !== "object" || r === null) continue;
    const entry = r as { oracle?: unknown; verdict?: unknown };
    if (entry.oracle !== "dead-end") continue;
    if (entry.verdict === "ok") return "ok";
    if (entry.verdict === "n/a") return "n/a";
    // 'violation' or any other value → exclude (return null), not coerce.
    return null;
  }
  return null;
}

function bucketKeyString(k: BucketKey): string {
  // '|' is safe as a separator — elementId (canonical elementIdentifier
  // output) uses '::' as its internal separator, and stateHash is a hex
  // SHA-256 fragment. Neither can contain '|'.
  return `${k.elementId}|${k.stateHash}`;
}

/**
 * Iter 32 — (pattern, currentState) defect-worthiness gating.
 *
 * Pure function. Reads ONLY `pattern` + `currentState` on the input — no
 * other finding fields, no I/O, no captured state. Drives both iter-32's
 * `bbta inconsistency` exit-code policy AND iter-33+'s DefectLog
 * auto-defect routing. Co-located here (not in CLI / DefectLog code) so
 * the gating policy stays in ONE place and consumers stay coupled to the
 * pure helper rather than re-encoding the matrix.
 *
 * **Defect-worthy** = a finding that warrants a defect entry / non-zero
 * exit code / alert. Policy matches the iter-30 Pattern × currentState
 * reachability matrix:
 *
 *   - regression                          → defect-worthy   (canonical regress)
 *   - intermittent + currentState='n/a'   → defect-worthy   (flapping, currently broken)
 *   - intermittent + currentState='ok'    → NOT defect-worthy (currently working, just flaky)
 *   - recovery                            → NOT defect-worthy (good news; informational)
 *   - stable                              → NOT defect-worthy (not emitted by detectInconsistency
 *                                                              anyway; pure-function classifier surface only)
 *
 * Input is `Pick<InconsistencyFinding, "pattern" | "currentState">` rather
 * than the full finding to make the structural coupling explicit — adding
 * future fields to `InconsistencyFinding` doesn't widen the gating contract
 * unless the field name is added here.
 */
export function isDefectWorthy(
  finding: Pick<InconsistencyFinding, "pattern" | "currentState">,
): boolean {
  if (finding.pattern === "regression") return true;
  if (finding.pattern === "intermittent" && finding.currentState === "n/a") return true;
  return false;
}

/**
 * Detect inconsistency findings across a persisted SiteMap. Pure function —
 * no I/O, no side effects beyond the returned array.
 *
 * Walks SiteMap.states.*.exercised[*], filtering to attempts that have a
 * dead-end oracle result. Groups attempts by (elementId, stateHash), orders
 * within each bucket by (attemptStartedAt, runId), and emits one finding per
 * bucket whose ok and n/a verdict counts both meet `minObservationsPerSide`.
 */
export function detectInconsistency(
  siteMap: SiteMap,
  opts?: InconsistencyOptions,
): InconsistencyFinding[] {
  const minPerSide = opts?.minObservationsPerSide ?? DEFAULT_MIN_PER_SIDE;

  // Bucket observations by (elementId, stateHash). The Bucket carries the
  // identity tuple so the finding can recover it without threading both
  // fields through every observation.
  const buckets = new Map<string, Bucket>();

  for (const [stateHash, stateValueRaw] of Object.entries(siteMap.states)) {
    if (typeof stateValueRaw !== "object" || stateValueRaw === null) continue;
    const state = stateValueRaw as { exercised?: unknown };
    if (!Array.isArray(state.exercised)) continue;

    for (const attemptRaw of state.exercised) {
      if (typeof attemptRaw !== "object" || attemptRaw === null) continue;
      const attempt = attemptRaw as {
        elementId?: unknown;
        kind?: unknown;
        attemptStartedAt?: unknown;
        runId?: unknown;
        oracleResults?: unknown;
      };
      if (typeof attempt.elementId !== "string") continue;
      if (typeof attempt.kind !== "string") continue;
      if (typeof attempt.attemptStartedAt !== "string") continue;

      const verdict = readDeadEndVerdict(attempt.oracleResults);
      if (verdict === null) continue;

      const key: BucketKey = { elementId: attempt.elementId, stateHash };
      const keyStr = bucketKeyString(key);
      const obs: BucketObservation = {
        verdict,
        attemptStartedAt: attempt.attemptStartedAt,
        runId: typeof attempt.runId === "string" ? attempt.runId : "",
        kind: attempt.kind,
      };
      const existing = buckets.get(keyStr);
      if (existing === undefined) {
        buckets.set(keyStr, { key, observations: [obs] });
      } else {
        existing.observations.push(obs);
      }
    }
  }

  const findings: InconsistencyFinding[] = [];

  for (const bucket of buckets.values()) {
    // Sort by (attemptStartedAt ASC, runId ASC) — secondary tiebreaker
    // (Advisor Risk 1) ensures deterministic verdict sequences on parallel
    // runs / same-clock collisions.
    bucket.observations.sort((a, b) => {
      if (a.attemptStartedAt !== b.attemptStartedAt) {
        return a.attemptStartedAt < b.attemptStartedAt ? -1 : 1;
      }
      if (a.runId !== b.runId) {
        return a.runId < b.runId ? -1 : 1;
      }
      return 0;
    });

    let okCount = 0;
    let naCount = 0;
    for (const o of bucket.observations) {
      if (o.verdict === "ok") okCount += 1;
      else naCount += 1;
    }
    if (okCount < minPerSide || naCount < minPerSide) continue;

    const firstObs = bucket.observations[0];
    const lastObs = bucket.observations[bucket.observations.length - 1];
    if (firstObs === undefined || lastObs === undefined) continue;

    const verdictSequence = bucket.observations.map((o) => o.verdict);
    // The threshold gate above (okCount ≥ minPerSide AND naCount ≥ minPerSide)
    // guarantees verdictSequence.length ≥ 2 × minPerSide ≥ 2, so classifyPattern
    // can never return null here. The null-check keeps the types honest and
    // localizes the invariant in one place.
    const classification = classifyPattern(verdictSequence);
    if (classification === null) continue;

    findings.push({
      elementId: bucket.key.elementId,
      stateHash: bucket.key.stateHash,
      kind: firstObs.kind,
      okCount,
      naCount,
      verdictSequence,
      runIds: bucket.observations.map((o) => o.runId),
      firstSeen: firstObs.attemptStartedAt,
      lastSeen: lastObs.attemptStartedAt,
      minObservationsPerSideUsed: minPerSide,
      pattern: classification.pattern,
      currentState: classification.currentState,
    });
  }

  // Sort findings deterministically: by (stateHash, elementId).
  findings.sort((a, b) => {
    if (a.stateHash !== b.stateHash) return a.stateHash < b.stateHash ? -1 : 1;
    if (a.elementId !== b.elementId) return a.elementId < b.elementId ? -1 : 1;
    return 0;
  });
  return findings;
}

/**
 * Iter 34 — pure helper. Convert an InconsistencyFinding to a Defect matching
 * the DefectEntry v1 schema. No I/O. The caller resolves the URL from
 * SiteMap.states[stateHash].url and passes it in — keeps this helper a pure
 * function and lets the orchestrator do the lookup (one place for the
 * stateHash → url indirection).
 *
 * Severity mapping (Advisor risk 1):
 *   - regression   → "high"   (monotonic ok→n/a, previously-working breakage)
 *   - intermittent → "medium" (flapping; lower confidence)
 *   - recovery / stable / any unmapped → "medium" defensive default. recovery
 *     and stable should never reach this function in practice (isDefectWorthy
 *     filters them upstream), but undefined severity would be a schema-
 *     validation failure — a pure helper must produce a valid Defect for any
 *     input, defensively.
 *
 * id format (Advisor risk 4 — collision regression):
 *   `defect-{lastRunId}-inconsistency-{pattern}-{shortStateHash}-{shortElementId}`
 *   The shortStateHash component is the load-bearing piece — a cross-action
 *   pattern legitimately spans multiple states, and {lastRunId, pattern,
 *   elementId} alone collides across states for the same button observed on
 *   multiple pages. Tests cover the collision regression directly.
 *
 * action field: OMITTED. inconsistency is a cross-action temporal pattern,
 * not a single-action defect. The DefectEntry v1 schema makes `action`
 * optional; omitting is preferred over synthesizing a misleading single
 * action that downstream consumers would misread.
 */
export function findingToDefect(
  finding: InconsistencyFinding,
  url: string,
  nowIso: string,
): Defect {
  const lastRunId = finding.runIds[finding.runIds.length - 1] ?? "";
  const severity = severityForPattern(finding.pattern);
  const shortStateHash = finding.stateHash.slice(0, 8);
  const shortElementId = shortHash(finding.elementId);
  const id = `defect-${lastRunId}-inconsistency-${finding.pattern}-${shortStateHash}-${shortElementId}`;
  const message =
    `${finding.pattern} on ${finding.elementId} (state ${finding.stateHash}): ` +
    `ok=${finding.okCount} n/a=${finding.naCount}, currentState=${finding.currentState}, ` +
    `firstSeen=${finding.firstSeen} lastSeen=${finding.lastSeen}`;
  const defect: {
    id: string;
    version: string;
    runId: string;
    oracle: string;
    severity: Severity;
    timestamp: string;
    url: string;
    message: string;
  } = {
    id,
    version: VAULT_SCHEMA_VERSION,
    runId: lastRunId,
    oracle: "inconsistency",
    severity,
    timestamp: nowIso,
    url,
    message,
  };
  return defect as Defect;
}

function severityForPattern(pattern: Pattern): Severity {
  if (pattern === "regression") return "high";
  if (pattern === "intermittent") return "medium";
  return "medium";
}

/**
 * Short, deterministic, schema-safe hash slice of an arbitrary string. Used
 * for the {shortElementId} component of the Defect id so element identifiers
 * with `::` or `/` characters don't blow up the id format. Pure function; not
 * cryptographic — just a 32-bit FNV-1a fold to 8 hex chars.
 */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Iter 34 — orchestrator. Walk findings, filter via isDefectWorthy, look up
 * URL from siteMap.states[stateHash].url, convert via findingToDefect, write
 * through schema-validating appendDefect, return the emitted Defect[].
 *
 * Defensive skips (Advisor risk 4):
 *   - finding.runIds empty → skip (no lastRunId derivable; would emit a
 *     malformed id like `defect--inconsistency-...`)
 *   - siteMap.states[stateHash] missing or has no string url → skip (url is
 *     a required, format=uri field on DefectEntry)
 *
 * Skipping is silent in the return shape: caller can compare returned length
 * vs input findings.filter(isDefectWorthy).length to detect skips, but no
 * exception is thrown — the iter-29 conservative-defaults discipline applies
 * here too (don't crash the emit path on stale vault data).
 */
export async function emitInconsistencyDefects(
  findings: ReadonlyArray<InconsistencyFinding>,
  siteMap: SiteMap,
  defectLogPath: string,
  nowIso?: string,
): Promise<Defect[]> {
  const ts = nowIso ?? new Date().toISOString();
  const emitted: Defect[] = [];
  for (const f of findings) {
    if (!isDefectWorthy(f)) continue;
    if (f.runIds.length === 0) continue;
    const stateRaw = (siteMap.states as Record<string, unknown>)[f.stateHash];
    if (typeof stateRaw !== "object" || stateRaw === null) continue;
    const state = stateRaw as { url?: unknown };
    if (typeof state.url !== "string" || state.url.length === 0) continue;
    const defect = findingToDefect(f, state.url, ts);
    await appendDefect(defectLogPath, defect as unknown as Record<string, unknown>);
    emitted.push(defect);
  }
  return emitted;
}
