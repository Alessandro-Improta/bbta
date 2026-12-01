// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 46 — P1 (path B) slice-3: honest auth-freshness readout.
 *
 * Slice-3's original framing was `bbta auth capture` / capture-and-replay.
 * OBSERVE + FirstPrinciples + Advisor refuted that: the persistent Interceptor
 * profile IS the session store (reuse already works for free, proven live
 * iter-45), so capture-and-replay would only duplicate it AND risk ISC-19
 * (session cookies are plaintext creds). The real thin slice = surface, HONESTLY,
 * when the watch's auth probe last passed — derived from the EXISTING WatchLog.
 *
 * Advisor gap #1 (the load-bearing correctness bug this suite guards): the
 * liveness signal is ABSENCE of challenge (no login wall AND no 401/403), NOT
 * positive proof of authentication. So the readout must state only what was
 * checked and must NEVER claim "authenticated" / "verified live" / "logged in".
 *
 * The watch sequence is doctor → auth → explore → inconsistency, so kind tells
 * us whether the auth probe was REACHED and what it returned:
 *   doctor-fail                 → auth probe NOT reached (unknown)
 *   auth-expired                → auth probe reached and FAILED
 *   ok / findings / explore-error → auth probe reached and PASSED (explore runs after auth)
 */

import { describe, expect, test } from "bun:test";
import {
  deriveAuthProbeStatus,
  formatAuthProbeStatus,
} from "../../src/auth/sessionStatus.ts";
import type { WatchKind, WatchLogEntry } from "../../src/schedule/watch.ts";

const T1 = "2026-07-01T00:00:00.000Z";
const T2 = "2026-07-02T00:00:00.000Z";
const NOW = Date.parse("2026-07-03T00:00:00.000Z");
const DAY_MS = 86_400_000;

function entry(kind: WatchKind, timestamp: string): WatchLogEntry {
  return {
    timestamp,
    slug: "demo",
    kind,
    findingsTotal: 0,
    exploreRunId: null,
    alerted: false,
    elapsedMs: 100,
    detail: "",
  };
}

describe("deriveAuthProbeStatus — honest verdict keyed on the last pass that REACHED the auth probe", () => {
  test("empty log → unknown (no pass has run)", () => {
    expect(deriveAuthProbeStatus([], NOW)).toEqual({ verdict: "unknown", at: null, ageMs: null });
  });

  test("only doctor-fail entries → unknown (auth probe was never reached)", () => {
    const s = deriveAuthProbeStatus([entry("doctor-fail", T1), entry("doctor-fail", T2)], NOW);
    expect(s.verdict).toBe("unknown");
    expect(s.at).toBeNull();
  });

  test("latest reaching entry is ok → verdict ok, timestamp + age reported", () => {
    const s = deriveAuthProbeStatus([entry("ok", T2)], NOW);
    expect(s.verdict).toBe("ok");
    expect(s.at).toBe(T2);
    expect(s.ageMs).toBe(DAY_MS);
  });

  test("findings (explore found something, auth was fine) → ok", () => {
    expect(deriveAuthProbeStatus([entry("findings", T2)], NOW).verdict).toBe("ok");
  });

  test("explore-error → ok (explore runs after the auth probe, so auth passed)", () => {
    expect(deriveAuthProbeStatus([entry("explore-error", T2)], NOW).verdict).toBe("ok");
  });

  test("auth-expired → expired", () => {
    const s = deriveAuthProbeStatus([entry("auth-expired", T2)], NOW);
    expect(s.verdict).toBe("expired");
    expect(s.at).toBe(T2);
  });

  test("newest reaching entry wins: [ok@T1, auth-expired@T2] → expired at T2", () => {
    const s = deriveAuthProbeStatus([entry("ok", T1), entry("auth-expired", T2)], NOW);
    expect(s.verdict).toBe("expired");
    expect(s.at).toBe(T2);
  });

  test("recovery reflected: [auth-expired@T1, ok@T2] → ok at T2", () => {
    const s = deriveAuthProbeStatus([entry("auth-expired", T1), entry("ok", T2)], NOW);
    expect(s.verdict).toBe("ok");
    expect(s.at).toBe(T2);
  });

  test("HONESTY: a newest doctor-fail does NOT overwrite the last known auth outcome — [ok@T1, doctor-fail@T2] → ok at T1 (stale, not refreshed)", () => {
    const s = deriveAuthProbeStatus([entry("ok", T1), entry("doctor-fail", T2)], NOW);
    expect(s.verdict).toBe("ok");
    expect(s.at).toBe(T1);
    expect(s.ageMs).toBe(2 * DAY_MS);
  });

  test("corrupt timestamp → verdict still derived, ageMs null (never throws)", () => {
    const s = deriveAuthProbeStatus([entry("ok", "not-a-date")], NOW);
    expect(s.verdict).toBe("ok");
    expect(s.ageMs).toBeNull();
  });
});

describe("formatAuthProbeStatus — states only what was checked; never overclaims (Advisor gap #1)", () => {
  test("ok string names the actual checks and NEVER claims authentication", () => {
    const line = formatAuthProbeStatus({ verdict: "ok", at: T2, ageMs: DAY_MS });
    expect(line).toContain("no login wall");
    expect(line).toContain("401/403");
    // The honesty guard: absence-of-challenge is not proof of identity.
    expect(line.toLowerCase()).not.toContain("authenticated");
    expect(line.toLowerCase()).not.toContain("verified live");
    expect(line.toLowerCase()).not.toContain("logged in");
  });

  test("expired string signals the owed human action", () => {
    const line = formatAuthProbeStatus({ verdict: "expired", at: T2, ageMs: DAY_MS });
    expect(line).toContain("EXPIRED");
    expect(line.toLowerCase()).toContain("sign-in is owed");
  });

  test("unknown string tells the operator to run a watch", () => {
    const line = formatAuthProbeStatus({ verdict: "unknown", at: null, ageMs: null });
    expect(line.toLowerCase()).toContain("no watch pass");
  });
});
