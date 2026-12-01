// SPDX-License-Identifier: Apache-2.0

// M8 iter 41 — resolveNotifier: build the active channel set per deployment.
//
// Resolution covers the three OSS personas:
//   - local Mac: Keychain-stored webhook + macOS banner → composite(macos+slack)
//   - headless server / Docker: BBTA_SLACK_WEBHOOK env → slack only (no banner platform)
//   - CI: env webhook, same as headless
// Precedence: env BBTA_SLACK_WEBHOOK > Keychain-stored. No webhook + darwin →
// macOS banner only. No webhook + non-darwin → null (caller logs, run continues).

import { describe, expect, test } from "bun:test";
import { resolveNotifier } from "../../src/notify/resolve.ts";
import type { Credentials, CredentialStore } from "../../src/auth/CredentialStore.ts";

function fakeStore(webhookForSlug?: string): CredentialStore {
  return {
    name: "fake",
    get: async (slug: string): Promise<Credentials | null> =>
      webhookForSlug !== undefined && slug === "slack.demo-staging"
        ? { account: "webhook", secret: webhookForSlug }
        : null,
    setInteractive: async () => ({ ok: true }),
    remove: async () => ({ ok: true }),
  };
}

const ENV_HOOK = "https://hooks.slack.com/services/ENV/HOOK/AAA";
const STORE_HOOK = "https://hooks.slack.com/services/STORE/HOOK/BBB";

describe("iter-41 resolveNotifier", () => {
  test("local Mac + stored webhook → composite of macOS banner AND slack", async () => {
    const n = await resolveNotifier("demo-staging", {
      platform: "darwin",
      env: {},
      credentialStore: fakeStore(STORE_HOOK),
    });
    expect(n).not.toBeNull();
    expect(n?.name).toContain("macos");
    expect(n?.name).toContain("slack");
  });

  test("headless (non-darwin) + env webhook → slack only", async () => {
    const n = await resolveNotifier("demo-staging", {
      platform: "linux",
      env: { BBTA_SLACK_WEBHOOK: ENV_HOOK },
      credentialStore: fakeStore(),
    });
    expect(n?.name).toBe("slack");
  });

  test("env webhook OVERRIDES the stored webhook (env > keychain precedence)", async () => {
    const seen: string[] = [];
    const n = await resolveNotifier("demo-staging", {
      platform: "linux",
      env: { BBTA_SLACK_WEBHOOK: ENV_HOOK },
      credentialStore: fakeStore(STORE_HOOK),
      slackPostFn: async (url) => { seen.push(url); return { status: 200, text: "ok" }; },
    });
    await n?.notify({ slug: "demo-staging", kind: "findings", title: "t", body: "b", timestamp: "2026-06-08T03:00:00.000Z" });
    expect(seen).toContain(ENV_HOOK);
    expect(seen).not.toContain(STORE_HOOK);
  });

  test("no webhook + darwin → macOS banner only", async () => {
    const n = await resolveNotifier("demo-staging", {
      platform: "darwin",
      env: {},
      credentialStore: fakeStore(),
    });
    expect(n?.name).toBe("macos");
  });

  test("no webhook + non-darwin → null (no channel; watch still runs + logs)", async () => {
    const n = await resolveNotifier("demo-staging", {
      platform: "linux",
      env: {},
      credentialStore: fakeStore(),
    });
    expect(n).toBeNull();
  });

  test("credentialStore null (unsupported platform store) + env webhook → slack only", async () => {
    const n = await resolveNotifier("demo-staging", {
      platform: "linux",
      env: { BBTA_SLACK_WEBHOOK: ENV_HOOK },
      credentialStore: null,
    });
    expect(n?.name).toBe("slack");
  });
});
