// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 39 — makeAuthProbe: the watch auth guard with self-heal.
 *
 * iter-38 shipped the guard as detect-and-alert; iter-39 upgrades it to
 * detect-heal-alert:
 *
 *   no wall                       → authenticated
 *   wall, no stored creds         → unauthenticated ("run `bbta auth set <slug>`")
 *   wall, creds, login succeeds   → authenticated ("recovered via auto-login")
 *   wall, creds, login fails      → unauthenticated ("auto-login failed: <why>")
 *
 * Exactly one login attempt per probe — the daily cadence IS the retry loop;
 * hammering a login form from an unattended job is how accounts get locked.
 * All deps injected; defaults.ts wires the live driver/keychain/login.
 */

import type { Credentials } from "./CredentialStore.ts";
import type { WatchAuthProbeResult } from "../schedule/watch.ts";

/**
 * Failure circuit-breaker (Advisor iter-39 block #1). Without it, stale
 * credentials (rotated password, forgotten Keychain update) would fire a
 * wrong-password attempt against the real corporate account every daily pass
 * indefinitely — a textbook lockout / SOC-alert path. After
 * AUTH_BREAKER_THRESHOLD consecutive failures the probe stops attempting and
 * the alert names the re-arm action; `bbta auth set` / `bbta auth remove`
 * reset the counter.
 */
export interface AuthBreaker {
  getConsecutiveFailures(): Promise<number>;
  recordFailure(): Promise<void>;
  reset(): Promise<void>;
}

export const AUTH_BREAKER_THRESHOLD = 2;

export interface AuthProbeDeps {
  /** True when the entry state shows the login-wall signature (password input). */
  readonly detectWallFn: () => Promise<boolean>;
  /** Stored credentials, or null when none. A throw is treated as null. */
  readonly credentialsFn: () => Promise<Credentials | null>;
  /** One scripted login attempt. */
  readonly loginFn: (creds: Credentials) => Promise<{ ok: boolean; reason?: string }>;
  readonly breaker: AuthBreaker;
  /**
   * iter-45 (P1 path B, slice-2): true when the site is marked bot-gated — its
   * login is adversarial-by-design (invisible reCAPTCHA / MFA), so synthetic
   * login can NEVER recover the session (proven live iter-42, ISC-407 refuted).
   * When true, the probe skips creds/breaker/login entirely and goes straight to
   * the loud auth-expired "sign in manually" alert — no futile attempt, no
   * anti-bot flag risk. Optional + fail-open: absent, or a throw, is treated as
   * NOT gated so every pre-iter-45 caller behaves exactly as before (the breaker
   * stays the safety net). A live session (no wall) passes before this is read.
   */
  readonly botGatedFn?: () => Promise<boolean>;
}

export function makeAuthProbe(deps: AuthProbeDeps): (slug: string) => Promise<WatchAuthProbeResult> {
  return async (slug: string): Promise<WatchAuthProbeResult> => {
    const wall = await deps.detectWallFn();
    if (!wall) return { authenticated: true };

    // iter-45 bot-gated gate: placed AFTER the liveness gate (a live session
    // already returned authenticated above) and BEFORE creds/breaker/login — the
    // exact point where a normal site would attempt synthetic login. On a
    // bot-gated site that attempt is structurally futile, so skip it and alert
    // for a human sign-in. Fail-open: a throw ⇒ treat as not-gated and fall
    // through to the normal path (the breaker remains the safety net).
    if (deps.botGatedFn !== undefined) {
      let gated = false;
      try {
        gated = await deps.botGatedFn();
      } catch {
        gated = false;
      }
      if (gated) {
        return {
          authenticated: false,
          reason:
            `${slug} is marked bot-gated — its login blocks automated sign-in by design, so bbta ` +
            `can't recover the session on its own. Sign in manually in the browser bbta drives, then ` +
            `the next run resumes automatically. (Clear with \`bbta auth bot-gated ${slug} --clear\` ` +
            `if the site stops blocking automated logins.)`,
        };
      }
    }

    let creds: Credentials | null = null;
    try {
      creds = await deps.credentialsFn();
    } catch {
      creds = null; // keychain locked/unavailable — same handling as no-creds
    }
    if (creds === null) {
      return {
        authenticated: false,
        reason: `password input on entry state and no stored credentials — run \`bbta auth set ${slug}\` once to enable auto-login`,
      };
    }

    // Circuit-breaker gate BEFORE any attempt: stale creds must never hammer
    // the real account daily. Breaker read failures are treated as 0 (a broken
    // counter must not silently disable the self-heal forever).
    let consecutiveFailures = 0;
    try {
      consecutiveFailures = await deps.breaker.getConsecutiveFailures();
    } catch {
      consecutiveFailures = 0;
    }
    if (consecutiveFailures >= AUTH_BREAKER_THRESHOLD) {
      return {
        authenticated: false,
        reason: `auto-login disarmed after ${consecutiveFailures} consecutive failures (protecting the account from lockout) — re-check credentials with \`bbta auth set ${slug}\` to re-arm`,
      };
    }

    const login = await deps.loginFn(creds);
    if (login.ok) {
      try {
        await deps.breaker.reset();
      } catch {
        // Best-effort: a breaker-state write failure must not mask a successful login.
      }
      return { authenticated: true, reason: "session recovered via auto-login" };
    }
    try {
      await deps.breaker.recordFailure();
    } catch {
      // Best-effort: the failure alert below is the load-bearing signal.
    }
    return {
      authenticated: false,
      reason: `auto-login failed: ${login.reason ?? "unknown"} — re-check credentials with \`bbta auth set ${slug}\``,
    };
  };
}
