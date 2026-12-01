// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 46 — P1 (path B) slice-3: honest auth-freshness readout.
 *
 * Pure derivation over the existing WatchLog. NO new session storage: the
 * persistent Interceptor Chrome profile is the session store (reuse works for
 * free, proven live iter-45); capture-and-replay is refuted (would duplicate
 * that state AND store plaintext session cookies, violating ISC-19). This module
 * only READS the watch's own history to tell the operator when the auth probe
 * last passed — the actionable signal for a bot-gated site whose only recovery
 * is a human sign-in.
 *
 * HONESTY CONTRACT (Advisor iter-46 gap #1): the watch's liveness signal is the
 * ABSENCE of a challenge (no login wall AND no 401/403), NOT positive proof of
 * authentication. A page that simply didn't require auth this pass produces the
 * identical signature. So the readout states only what was checked and NEVER
 * claims "authenticated" / "verified live" / "logged in".
 *
 * The watch sequence is doctor → auth → explore → inconsistency, so a log
 * entry's `kind` reveals whether the auth probe was reached and what it returned:
 *   doctor-fail                    → auth probe NOT reached (doctor failed first)
 *   auth-expired                   → auth probe reached and FAILED
 *   ok / findings / explore-error  → auth probe reached and PASSED (explore is after auth)
 */

import type { WatchKind, WatchLogEntry } from "../schedule/watch.ts";

export type AuthProbeVerdict = "ok" | "expired" | "unknown";

export interface AuthProbeStatus {
  readonly verdict: AuthProbeVerdict;
  /** ISO timestamp of the most recent pass that REACHED the auth probe; null when none has. */
  readonly at: string | null;
  /** ms between `at` and now; null when unknown or the stored timestamp is unparseable. */
  readonly ageMs: number | null;
}

// Kinds where the watch reached the auth probe and it PASSED (explore runs after auth).
const AUTH_PASSED_KINDS: ReadonlySet<WatchKind> = new Set<WatchKind>(["ok", "findings", "explore-error"]);
// Kinds where the auth probe was reached at all (passed OR explicitly expired).
const AUTH_REACHED_KINDS: ReadonlySet<WatchKind> = new Set<WatchKind>([
  "ok",
  "findings",
  "explore-error",
  "auth-expired",
]);

/**
 * Scan the WatchLog newest-first (append order = chronological, matching the
 * watch's own `lastEntryFn` contract) for the most recent entry that reached the
 * auth probe. A newer doctor-fail does NOT overwrite an older known outcome — it
 * just means auth wasn't re-checked, so the last known verdict stands (aged).
 */
export function deriveAuthProbeStatus(entries: readonly WatchLogEntry[], nowMs: number): AuthProbeStatus {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e === undefined || !AUTH_REACHED_KINDS.has(e.kind)) continue;
    const parsed = Date.parse(e.timestamp);
    const ageMs = Number.isNaN(parsed) ? null : nowMs - parsed;
    return { verdict: AUTH_PASSED_KINDS.has(e.kind) ? "ok" : "expired", at: e.timestamp, ageMs };
  }
  return { verdict: "unknown", at: null, ageMs: null };
}

function humanizeAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/**
 * Honest one-line rendering. States only what the watch actually checked —
 * absence of a login wall and absence of a 401/403 — never a claim of identity.
 */
export function formatAuthProbeStatus(s: AuthProbeStatus): string {
  if (s.verdict === "unknown" || s.at === null) {
    return "auth probe: no watch pass has reached it yet (run `bbta watch <slug>`)";
  }
  const ago = s.ageMs === null ? "unknown time" : `${humanizeAgo(s.ageMs)} ago`;
  if (s.verdict === "ok") {
    return `auth probe: last passed ${ago} (${s.at}) — no login wall, no 401/403 (not proof of sign-in; the session was simply not challenged)`;
  }
  return `auth probe: EXPIRED as of ${s.at} (${ago}) — a human sign-in is owed; the watch re-alerts every run until then`;
}
