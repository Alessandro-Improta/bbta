// SPDX-License-Identifier: Apache-2.0

/**
 * Hard, outcome-based session-liveness gate (P1 design (B), iter-44).
 *
 * Background: synthetic login is a structural dead end on bot-gated sites —
 * The target site's login is invisible-reCAPTCHA (v3/invisible-v2): no DOM
 * widget, just a script minting a token at submit, so corrupting only that
 * token (with the correct password) → 401 `invalid-input-response` (proven
 * pre-iter-42). The chosen path (B) is NOT to detect the challenge by
 * inspection — the captured staging `domSummary` has zero challenge markers, so
 * inspection can't see it — but to classify the session BY OUTCOME.
 *
 * The iter-38/39 guard asked only `looksLikeLoginWall(domSummary)` — "is there a
 * password input on the entry state?" That is a DOM-shape question a live server
 * can answer "no" to while the session is actually dead: an SPA that hasn't
 * painted the form yet, or a synthetic login that 'cleared' the wall but whose
 * session the server rejects (every auth API 401s). This gate adds the server's
 * own verdict: any 401/403 in the observed network log means the session is NOT
 * live, regardless of what the DOM shows.
 *
 *   live ⟺ no login wall AND no auth-failure (401/403) status in the network log
 *
 * Pure over its inputs — the live observation is gathered by the caller
 * (defaults.ts) and passed in, so the gate is hermetically unit-testable.
 */

import { extractInteractiveElements } from "../coverage/elementDiscovery.ts";

/** Pure signature check: any password-typed element on the entry state = login wall. */
export function looksLikeLoginWall(domSummary: string): boolean {
  return extractInteractiveElements(domSummary).some(
    (el) => (el.attributes["type"] ?? "").toLowerCase() === "password",
  );
}

/**
 * Minimal network shape the liveness gate reads — a structural subset of
 * BrowserDriver's `NetworkEntry`, so an `Observation.network` array passes
 * directly without adaptation.
 */
export interface LivenessNetworkEntry {
  readonly status?: number;
}

export interface LivenessSignals {
  readonly domSummary: string;
  readonly network: readonly LivenessNetworkEntry[];
}

export type LivenessVerdict =
  | { readonly live: true }
  | { readonly live: false; readonly reason: string };

/**
 * Assess whether the observed entry state is an authenticated, live session.
 * `live: false` carries a human-readable reason for the watch alert / WatchLog.
 *
 * Note (tuning follow-up): a 401/403 from a third-party widget is treated the
 * same as a same-origin auth failure here. If that proves noisy in the wild,
 * restrict the check to same-origin requests by also passing the app origin and
 * filtering `entry.url`. Kept origin-agnostic for slice-1 — the login-wall DOM
 * check is the primary signal; the status check is the additive catch for the
 * DOM-hidden dead-session case.
 */
export function assessLiveness(signals: LivenessSignals): LivenessVerdict {
  if (looksLikeLoginWall(signals.domSummary)) {
    return { live: false, reason: "login wall present (password input on the entry state)" };
  }
  const authFail = signals.network.find((e) => e.status === 401 || e.status === 403);
  if (authFail !== undefined) {
    return {
      live: false,
      reason: `server rejected the session (HTTP ${authFail.status} on a network call) — authenticated-looking DOM but a dead session`,
    };
  }
  return { live: true };
}
