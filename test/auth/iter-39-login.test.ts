// SPDX-License-Identifier: Apache-2.0

// M8 iter 39 — attemptLogin: the self-heal step for the watch auth guard.
//
// Flow under test (hermetic via fake driver): observe → pick account/password/
// submit elements from the iter-35 login-wall shape → fill both → click submit
// (fallback: Enter on the password field when no button matches) → settle →
// re-observe → wall gone = success. Exactly ONE attempt per call — retry policy
// belongs to the caller (one watch pass = one login attempt; no form hammering).

import { describe, expect, test } from "bun:test";
import { attemptLogin, pickLoginElements, type LoginDriver } from "../../src/auth/login.ts";
import { extractInteractiveElements } from "../../src/coverage/elementDiscovery.ts";

const LOGIN_WALL = [
  `[e1] textbox "Email" type="email" placeholder="Email"`,
  `[e2] textbox "Password" type="password"`,
  `[e3] button "Sign In"`,
  `[e4] link "Forgot password?" href="/forgot"`,
].join("\n");

const APP_HOME = [
  `[e1] link "Dashboard" href="/app"`,
  `[e2] button "New Plan"`,
].join("\n");

interface FakeCall {
  readonly method: string;
  readonly ref?: string;
  readonly value?: string;
}

function makeFakeDriver(domSummaries: string[]): { driver: LoginDriver; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  let observeIdx = 0;
  const driver: LoginDriver = {
    open: async (url: string) => {
      calls.push({ method: "open", value: url });
      return { url, title: null };
    },
    observe: async () => {
      const domSummary = domSummaries[Math.min(observeIdx, domSummaries.length - 1)] ?? "";
      observeIdx++;
      return { url: "x", title: null, capturedAt: "t", domSummary, textSummary: "", network: [] };
    },
    act: async (ref: string, value?: string) => {
      calls.push(value !== undefined ? { method: "act", ref, value } : { method: "act", ref });
      return {};
    },
    dispatchKey: async (ref: string, key: string) => {
      calls.push({ method: "dispatchKey", ref, value: key });
      return {};
    },
  };
  return { driver, calls };
}


describe("iter-39 pickLoginElements", () => {
  test("picks email textbox (non-password) as account, password-typed as secret, Sign In button as submit", () => {
    const els = extractInteractiveElements(LOGIN_WALL);
    const picked = pickLoginElements(els);
    expect(picked).not.toBeNull();
    expect(picked?.accountRef).toBe("e1");
    expect(picked?.passwordRef).toBe("e2");
    expect(picked?.submitRef).toBe("e3");
  });

  test("no password element → null (not a login wall; never act on arbitrary forms)", () => {
    const els = extractInteractiveElements(APP_HOME);
    expect(pickLoginElements(els)).toBeNull();
  });

  test("password present but no matching button → submitRef null (caller falls back to Enter)", () => {
    const els = extractInteractiveElements(
      [`[e1] textbox "Email" type="email"`, `[e2] textbox "Password" type="password"`, `[e3] button "Help"`].join("\n"),
    );
    const picked = pickLoginElements(els);
    expect(picked?.submitRef).toBeNull();
  });
});

describe("iter-39 attemptLogin", () => {
  test("happy path: fills account + password, clicks submit, wall gone on re-observe → ok", async () => {
    const { driver, calls } = makeFakeDriver([LOGIN_WALL, APP_HOME]);
    const result = await attemptLogin(driver, "https://staging.example.com", {
      account: "a@b.c",
      secret: "pw123",
    }, { settleFn: async () => {} });
    expect(result.ok).toBe(true);
    const acts = calls.filter((c) => c.method === "act");
    expect(acts).toEqual([
      { method: "act", ref: "e1", value: "a@b.c" },
      { method: "act", ref: "e2", value: "pw123" },
      { method: "act", ref: "e3" },
    ]);
  });

  test("no submit button → falls back to Enter on the password field", async () => {
    const wallNoButton = [`[e1] textbox "Email" type="email"`, `[e2] textbox "Password" type="password"`].join("\n");
    const { driver, calls } = makeFakeDriver([wallNoButton, APP_HOME]);
    const result = await attemptLogin(driver, "https://x", { account: "a", secret: "s" }, { settleFn: async () => {} });
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.method === "dispatchKey" && c.ref === "e2" && c.value === "Enter")).toBe(true);
  });

  test("wall still present after submit → ok=false with reason; exactly ONE attempt (no retry-loop against the form)", async () => {
    const { driver, calls } = makeFakeDriver([LOGIN_WALL, LOGIN_WALL]);
    const result = await attemptLogin(driver, "https://x", { account: "a", secret: "wrong" }, { settleFn: async () => {} });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("still present");
    const fillCalls = calls.filter((c) => c.method === "act" && c.value !== undefined);
    expect(fillCalls.length).toBe(2); // one account fill + one password fill — never repeated
  });

  test("entry state is not a login wall → ok=false 'no login form' without acting on anything", async () => {
    const { driver, calls } = makeFakeDriver([APP_HOME]);
    const result = await attemptLogin(driver, "https://x", { account: "a", secret: "s" }, { settleFn: async () => {} });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("no login form");
    expect(calls.filter((c) => c.method === "act").length).toBe(0);
  });

  test("Anti: the secret NEVER appears in result.reason on any path (driver throw included)", async () => {
    const throwingDriver: LoginDriver = {
      open: async () => {
        throw new Error("nav failed");
      },
      observe: async () => ({ url: "x", title: null, capturedAt: "t", domSummary: "", textSummary: "", network: [] }),
      act: async () => ({}),
      dispatchKey: async () => ({}),
    };
    const result = await attemptLogin(throwingDriver, "https://x", { account: "a", secret: "SUPERSECRET" }, { settleFn: async () => {} });
    expect(result.ok).toBe(false);
    expect(result.reason ?? "").not.toContain("SUPERSECRET");
  });
});
