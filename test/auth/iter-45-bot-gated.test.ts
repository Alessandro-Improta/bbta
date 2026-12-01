// SPDX-License-Identifier: Apache-2.0

// M8 iter 45 — P1 (path B) slice-2: skip the futile synthetic login on a
// bot-gated site.
//
// Background: on an invisible-reCAPTCHA login (the target site), a synthetic
// credential submission can NEVER mint a valid session — the server scores the
// automation and refuses the token (401 invalid-input-response, proven live
// iter-42, ISC-407 refuted). Firing attemptLogin there is pure waste and an
// anti-bot/SOC flag risk. The breaker (iter-39) eventually disarms after 2
// failures, but (a) it still fires 2 futile attempts first and (b) its re-arm
// is "re-enter creds" — semantically wrong for a site whose creds are fine.
//
// Decision (FirstPrinciples + Advisor): bot-gated is a STATIC site property with
// a lifecycle decoupled from credentials and the breaker, so it lives in its own
// per-site marker (`<vault>/BotGated.json`, mirroring AuthBreaker.json), set by a
// human, checked in makeAuthProbe AFTER the liveness gate and BEFORE
// creds/breaker/login.

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileBotGatedMarker, botGatedPath } from "../../src/auth/botGated.ts";
import { makeAuthProbe, type AuthProbeDeps } from "../../src/auth/probe.ts";

// --- marker round-trip (mirrors iter-39 breaker file semantics) ---

describe("iter-45 fileBotGatedMarker", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bbta-botgated-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("ISC-442: set → isBotGated true; clear → isBotGated false (round-trip through the vault)", async () => {
    const m = fileBotGatedMarker(root);
    expect(await m.isBotGated()).toBe(false); // fresh vault: not gated
    await m.set();
    expect(await m.isBotGated()).toBe(true);
    await m.clear();
    expect(await m.isBotGated()).toBe(false);
  });

  test("ISC-443: fail-safe — missing OR corrupt BotGated.json → false (unknown ⇒ not gated ⇒ normal login attempt)", async () => {
    const m = fileBotGatedMarker(root);
    // missing
    expect(await m.isBotGated()).toBe(false);
    // corrupt
    await writeFile(botGatedPath(root), "{not json", "utf8");
    expect(await m.isBotGated()).toBe(false);
    // present-but-false shape is also not gated
    await writeFile(botGatedPath(root), JSON.stringify({ botGated: false }), "utf8");
    expect(await m.isBotGated()).toBe(false);
  });

  test("ISC-443b: clear() on a never-set marker is idempotent (no throw)", async () => {
    const m = fileBotGatedMarker(root);
    await m.clear();
    expect(await m.isBotGated()).toBe(false);
  });
});

// --- probe gate (hermetic, all deps injected) ---

interface Recorder {
  loginAttempts: number;
  credsFetched: number;
  breakerReads: number;
  breakerFailures: number;
}

function deps(
  overrides?: Partial<AuthProbeDeps>,
): { d: AuthProbeDeps; rec: Recorder } {
  const rec: Recorder = { loginAttempts: 0, credsFetched: 0, breakerReads: 0, breakerFailures: 0 };
  const d: AuthProbeDeps = {
    detectWallFn: async () => true, // dead session by default
    credentialsFn: async () => {
      rec.credsFetched++;
      return { account: "a@b.c", secret: "pw" };
    },
    loginFn: async () => {
      rec.loginAttempts++;
      return { ok: true };
    },
    breaker: {
      getConsecutiveFailures: async () => {
        rec.breakerReads++;
        return 0;
      },
      recordFailure: async () => {
        rec.breakerFailures++;
      },
      reset: async () => {},
    },
    botGatedFn: async () => true,
    ...overrides,
  };
  return { d, rec };
}

describe("iter-45 makeAuthProbe bot-gated gate", () => {
  test("ISC-444: wall + bot-gated → unauthenticated; login/creds/breaker ALL untouched; reason is the manual-signin CTA", async () => {
    const { d, rec } = deps();
    const result = await makeAuthProbe(d)("demo-staging");
    expect(result.authenticated).toBe(false);
    expect(rec.loginAttempts).toBe(0); // the whole point — no futile attempt
    expect(rec.credsFetched).toBe(0); // creds irrelevant on a bot-gated site
    expect(rec.breakerReads).toBe(0); // breaker never consulted
    expect(rec.breakerFailures).toBe(0); // breaker never advanced
    const reason = result.reason ?? "";
    expect(reason).toContain("demo-staging");
    expect(reason.toLowerCase()).toContain("sign in");
    expect(reason.toLowerCase()).toContain("bot-gated");
  });

  test("ISC-445: bot-gated marker only bites a DEAD session — live (no wall) + bot-gated → authenticated, login never attempted (no false alarm on a healthy session)", async () => {
    const { d, rec } = deps({ detectWallFn: async () => false });
    const result = await makeAuthProbe(d)("demo-staging");
    expect(result.authenticated).toBe(true);
    expect(rec.loginAttempts).toBe(0);
  });

  test("ISC-446: unmarked (botGatedFn → false) → iter-39 behavior byte-identical: wall + creds → exactly one login attempt", async () => {
    const { d, rec } = deps({ botGatedFn: async () => false });
    const result = await makeAuthProbe(d)("demo-staging");
    expect(result.authenticated).toBe(true); // login ok in this fixture
    expect(rec.credsFetched).toBe(1);
    expect(rec.loginAttempts).toBe(1);
  });

  test("ISC-446b: botGatedFn ABSENT (legacy deps) → treated as not-gated; login still attempted (preserves every existing caller)", async () => {
    const { d, rec } = deps();
    const legacy: AuthProbeDeps = { ...d };
    delete (legacy as { botGatedFn?: unknown }).botGatedFn;
    const result = await makeAuthProbe(legacy)("demo-staging");
    expect(result.authenticated).toBe(true);
    expect(rec.loginAttempts).toBe(1);
  });

  test("ISC-446c: botGatedFn THROW → fail-open to the normal path (a marker-read hiccup must not silently suppress login; the breaker is still the safety net)", async () => {
    const { d, rec } = deps({
      botGatedFn: async () => {
        throw new Error("disk hiccup");
      },
    });
    const result = await makeAuthProbe(d)("demo-staging");
    expect(result.authenticated).toBe(true);
    expect(rec.loginAttempts).toBe(1);
  });

  test("ISC-448b: bot-gated wins over an ALREADY-OPEN breaker (the real staging case: breaker was at 2) — bot-gated reason, NOT 'disarmed'; breaker never read", async () => {
    const { d, rec } = deps({
      breaker: {
        getConsecutiveFailures: async () => {
          rec.breakerReads++;
          return 2; // open — pre-iter-45 this path returned the "disarmed" reason
        },
        recordFailure: async () => {
          rec.breakerFailures++;
        },
        reset: async () => {},
      },
    });
    const result = await makeAuthProbe(d)("demo-staging");
    expect(result.authenticated).toBe(false);
    expect((result.reason ?? "").toLowerCase()).toContain("bot-gated");
    expect(result.reason ?? "").not.toContain("disarmed"); // marker gate is BEFORE the breaker
    expect(rec.breakerReads).toBe(0); // breaker fully bypassed on a bot-gated site
    expect(rec.loginAttempts).toBe(0);
  });
});

describe("iter-45 real-marker ↔ probe integration (set skips login, clear reverts to login)", () => {
  test("ISC-448c: fileBotGatedMarker wired as botGatedFn — set() → probe skips login; clear() → probe fires login again", async () => {
    const root = await mkdtemp(join(tmpdir(), "bbta-botgated-int-"));
    try {
      const marker = fileBotGatedMarker(root);
      const rec: Recorder = { loginAttempts: 0, credsFetched: 0, breakerReads: 0, breakerFailures: 0 };
      const wired: AuthProbeDeps = {
        detectWallFn: async () => true,
        credentialsFn: async () => {
          rec.credsFetched++;
          return { account: "a@b.c", secret: "pw" };
        },
        loginFn: async () => {
          rec.loginAttempts++;
          return { ok: true };
        },
        breaker: {
          getConsecutiveFailures: async () => 0,
          recordFailure: async () => {},
          reset: async () => {},
        },
        botGatedFn: async () => marker.isBotGated(),
      };
      const probe = makeAuthProbe(wired);

      await marker.set();
      const gated = await probe("demo-staging");
      expect(gated.authenticated).toBe(false);
      expect((gated.reason ?? "").toLowerCase()).toContain("bot-gated");
      expect(rec.loginAttempts).toBe(0);

      await marker.clear();
      const cleared = await probe("demo-staging");
      expect(cleared.authenticated).toBe(true); // reverts to the normal login path
      expect(rec.loginAttempts).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
