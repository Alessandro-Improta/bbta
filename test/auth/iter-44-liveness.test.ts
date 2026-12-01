// SPDX-License-Identifier: Apache-2.0

/**
 * iter-44 — hard, outcome-based session-liveness gate (P1 design (B)).
 *
 * The iter-38/39 guard asked only "is there a password input on the entry
 * state?" — a DOM-shape question a live server can answer "no" to while the
 * session is dead (SPA hasn't painted the form yet; or a synthetic login
 * 'cleared' the wall but the server rejects the session — invisible-reCAPTCHA
 * token refused, page renders, every auth API 401s). This gate adds the
 * server's own verdict: a 401/403 in the observed network log means NOT live,
 * whatever the DOM shows. live ⟺ no login wall AND no auth-failure status.
 */

import { describe, expect, test } from "bun:test";
import { assessLiveness, looksLikeLoginWall } from "../../src/auth/liveness.ts";

// Login-wall fixture — the real staging shape captured live 2026-06-22.
const WALL_DOM = [
  '[e1] textbox type="text"',
  '[e2] textbox type="password"',
  '[e5] button "Sign In"',
].join("\n");

// Authenticated-app fixture — no password input.
const APP_DOM = [
  '[e1] link "Clients" href="/app/partner/clients"',
  '[e2] button "New plan"',
].join("\n");

describe("iter-44 looksLikeLoginWall (moved into auth/liveness.ts)", () => {
  test("password input present → true", () => {
    expect(looksLikeLoginWall(WALL_DOM)).toBe(true);
  });
  test("no password input → false", () => {
    expect(looksLikeLoginWall(APP_DOM)).toBe(false);
  });
});

describe("iter-44 assessLiveness — hard outcome-based session gate", () => {
  test("login wall present → not live (DOM signal)", () => {
    const v = assessLiveness({ domSummary: WALL_DOM, network: [] });
    expect(v.live).toBe(false);
    if (!v.live) expect(v.reason).toContain("login wall");
  });

  test("no wall but a 401 in the network log → not live (server signal the DOM hid)", () => {
    const v = assessLiveness({ domSummary: APP_DOM, network: [{ status: 200 }, { status: 401 }] });
    expect(v.live).toBe(false);
    if (!v.live) expect(v.reason).toContain("401");
  });

  test("no wall but a 403 → not live", () => {
    const v = assessLiveness({ domSummary: APP_DOM, network: [{ status: 403 }] });
    expect(v.live).toBe(false);
    if (!v.live) expect(v.reason).toContain("403");
  });

  test("no wall, only 2xx/3xx statuses → live", () => {
    const v = assessLiveness({ domSummary: APP_DOM, network: [{ status: 200 }, { status: 304 }] });
    expect(v.live).toBe(true);
  });

  test("no wall, empty network log → live (no negative signal)", () => {
    const v = assessLiveness({ domSummary: APP_DOM, network: [] });
    expect(v.live).toBe(true);
  });

  test("wall AND 401 → not live (either signal condemns)", () => {
    const v = assessLiveness({ domSummary: WALL_DOM, network: [{ status: 401 }] });
    expect(v.live).toBe(false);
  });

  test("network entry with no status (pending/blocked) is NOT a false auth-failure", () => {
    const v = assessLiveness({ domSummary: APP_DOM, network: [{}, { status: 200 }] });
    expect(v.live).toBe(true);
  });
});
