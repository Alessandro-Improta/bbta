// SPDX-License-Identifier: Apache-2.0

// M8 iter 39 — makeAuthProbe: the watch auth guard upgraded with self-heal.
//
// State machine under test (hermetic, all deps injected):
//   no wall                         → authenticated (login never attempted)
//   wall + no stored creds          → unauthenticated, reason names `bbta auth set`
//   wall + creds + login succeeds   → authenticated (self-heal — the whole point)
//   wall + creds + login fails      → unauthenticated, reason says auto-login failed
//   exactly ONE login attempt per probe — retry policy is cadence (tomorrow's run)

import { describe, expect, test } from "bun:test";
import { makeAuthProbe, type AuthProbeDeps } from "../../src/auth/probe.ts";

interface BreakerRecorder {
  failures: number;
  resets: number;
}

function deps(overrides?: Partial<AuthProbeDeps>): { d: AuthProbeDeps; loginAttempts: number[]; breaker: BreakerRecorder } {
  const loginAttempts: number[] = [];
  const breaker: BreakerRecorder = { failures: 0, resets: 0 };
  const d: AuthProbeDeps = {
    detectWallFn: async () => true,
    credentialsFn: async () => ({ account: "a@b.c", secret: "pw" }),
    loginFn: async () => {
      loginAttempts.push(1);
      return { ok: true };
    },
    breaker: {
      getConsecutiveFailures: async () => breaker.failures,
      recordFailure: async () => {
        breaker.failures++;
      },
      reset: async () => {
        breaker.resets++;
        breaker.failures = 0;
      },
    },
    ...overrides,
  };
  return { d, loginAttempts, breaker };
}

describe("iter-39 makeAuthProbe", () => {
  test("no wall → authenticated; login NEVER attempted", async () => {
    const { d, loginAttempts } = deps({ detectWallFn: async () => false });
    const probe = makeAuthProbe(d);
    const result = await probe("demo-staging");
    expect(result.authenticated).toBe(true);
    expect(loginAttempts.length).toBe(0);
  });

  test("wall + no creds → unauthenticated, reason tells the user the one-time fix (bbta auth set)", async () => {
    const { d, loginAttempts } = deps({ credentialsFn: async () => null });
    const probe = makeAuthProbe(d);
    const result = await probe("demo-staging");
    expect(result.authenticated).toBe(false);
    expect(result.reason ?? "").toContain("bbta auth set demo-staging");
    expect(loginAttempts.length).toBe(0);
  });

  test("wall + creds + login ok → AUTHENTICATED (self-heal), exactly one attempt", async () => {
    const { d, loginAttempts } = deps();
    const probe = makeAuthProbe(d);
    const result = await probe("demo-staging");
    expect(result.authenticated).toBe(true);
    expect(result.reason ?? "").toContain("auto-login");
    expect(loginAttempts.length).toBe(1);
  });

  test("wall + creds + login fails → unauthenticated, reason carries the login failure, one attempt only", async () => {
    const { d, loginAttempts } = deps({
      loginFn: async () => {
        loginAttempts.push(1);
        return { ok: false, reason: "login wall still present after submit" };
      },
    });
    const probe = makeAuthProbe(d);
    const result = await probe("demo-staging");
    expect(result.authenticated).toBe(false);
    expect(result.reason ?? "").toContain("auto-login failed");
    expect(result.reason ?? "").toContain("still present");
    expect(loginAttempts.length).toBe(1);
  });

  test("circuit-breaker OPEN (failures ≥ threshold) → login NOT attempted, reason names re-arm via bbta auth set (Advisor iter-39 block #1: stale creds must never hammer corp SSO daily)", async () => {
    const { d, loginAttempts } = deps();
    const openBreaker = {
      getConsecutiveFailures: async () => 2,
      recordFailure: async () => {},
      reset: async () => {},
    };
    const probe = makeAuthProbe({ ...d, breaker: openBreaker });
    const result = await probe("demo-staging");
    expect(result.authenticated).toBe(false);
    expect(result.reason ?? "").toContain("disarmed");
    expect(result.reason ?? "").toContain("bbta auth set demo-staging");
    expect(loginAttempts.length).toBe(0);
  });

  test("login failure records a breaker failure; success resets the breaker", async () => {
    const fail = deps({
      loginFn: async () => ({ ok: false, reason: "wall still present" }),
    });
    await makeAuthProbe(fail.d)("demo-staging");
    expect(fail.breaker.failures).toBe(1);

    const ok = deps();
    await makeAuthProbe(ok.d)("demo-staging");
    expect(ok.breaker.resets).toBe(1);
  });

  test("breaker at threshold-1 → attempt still allowed (breaker opens AT threshold, default 2)", async () => {
    const attempts: number[] = [];
    const { d, breaker } = deps({
      loginFn: async () => {
        attempts.push(1);
        return { ok: false, reason: "wall still present" };
      },
    });
    breaker.failures = 1;
    const result = await makeAuthProbe(d)("demo-staging");
    expect(attempts.length).toBe(1);
    expect(result.authenticated).toBe(false);
    expect(breaker.failures).toBe(2); // recorded — next pass finds the breaker open
  });

  test("credentialsFn throw → behaves as no-creds (never blocks the watch on a keychain hiccup)", async () => {
    const { d } = deps({
      credentialsFn: async () => {
        throw new Error("keychain locked");
      },
    });
    const probe = makeAuthProbe(d);
    const result = await probe("demo-staging");
    expect(result.authenticated).toBe(false);
    expect(result.reason ?? "").toContain("bbta auth set");
  });
});
