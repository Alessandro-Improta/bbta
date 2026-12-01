// SPDX-License-Identifier: Apache-2.0

// M8 iter 41 — SlackNotifier (active reporting, open-source generic).
//
// Incoming-webhook POST: one HTTP call, no SDK, no OAuth — the minimal push
// primitive any OSS user can configure. Security invariants under test:
//   - the webhook URL is itself a secret; it MUST never appear in result.error
//   - non-2xx and fetch-throw both → ok:false (never throws)
//   - payload is universal text-mode JSON ({text}) — works with every webhook

import { describe, expect, test } from "bun:test";
import {
  SlackNotifier,
  buildSlackPayload,
  makeFetchPost,
  slackCredentialSlug,
} from "../../src/notify/slack.ts";
import { keychainService } from "../../src/auth/keychain.ts";
import type { WatchAlert } from "../../src/notify/Notifier.ts";

const WEBHOOK = "https://hooks.slack.com/services/T00/B11/SECRETTOKEN123";

function alert(overrides?: Partial<WatchAlert>): WatchAlert {
  return {
    slug: "demo-staging",
    kind: "findings",
    title: "bbta: demo-staging",
    body: "3 defect-worthy finding(s) — run `bbta defects demo-staging`",
    timestamp: "2026-06-08T03:00:00.000Z",
    ...overrides,
  };
}

describe("iter-41 slackCredentialSlug", () => {
  test("namespaces the slack webhook under a distinct credential slug (so it can't collide with login creds)", () => {
    expect(slackCredentialSlug("demo-staging")).toBe("slack.demo-staging");
  });
});

describe("iter-41 buildSlackPayload", () => {
  test("text-mode payload carries slug, finding detail, and a kind marker", () => {
    const payload = buildSlackPayload(alert());
    expect(typeof payload.text).toBe("string");
    expect(payload.text).toContain("demo-staging");
    expect(payload.text).toContain("3 defect-worthy finding(s)");
  });

  test("distinct kinds get distinct leading markers (findings vs auth-expired vs ok recovery)", () => {
    const f = buildSlackPayload(alert({ kind: "findings" })).text;
    const a = buildSlackPayload(alert({ kind: "auth-expired" })).text;
    expect(f).not.toBe(a);
  });
});

describe("iter-41 SlackNotifier.notify", () => {
  test("POSTs JSON to the webhook with application/json; ok on 2xx", async () => {
    const calls: { url: string; init: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
    const notifier = new SlackNotifier(WEBHOOK, async (url, init) => {
      calls.push({ url, init });
      return { status: 200, text: "ok" };
    });
    const result = await notifier.notify(alert());
    expect(result.ok).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]?.url).toBe(WEBHOOK);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers?.["Content-Type"]).toBe("application/json");
    const parsed = JSON.parse(calls[0]?.init.body ?? "{}") as { text?: string };
    expect(parsed.text).toContain("demo-staging");
  });

  test("non-2xx → ok:false with the status, webhook URL NEVER in error, and a scrubbed stderr warning fires", async () => {
    const warnings: string[] = [];
    const notifier = new SlackNotifier(WEBHOOK, async () => ({ status: 404, text: "no_service" }), (m) => warnings.push(m));
    const result = await notifier.notify(alert());
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("404");
    expect(result.error ?? "").not.toContain("SECRETTOKEN123");
    expect(result.error ?? "").not.toContain(WEBHOOK);
    // Advisor gap: headless users (Slack = only channel) must get a stderr signal even if composite swallows it.
    expect(warnings.length).toBe(1);
    expect(warnings[0]).not.toContain("SECRETTOKEN123");
  });

  test("fetch throw → ok:false, never propagates; webhook URL+token (in the PATH) NEVER in error or warning", async () => {
    const warnings: string[] = [];
    const notifier = new SlackNotifier(WEBHOOK, async () => {
      throw new Error(`connect ECONNREFUSED ${WEBHOOK}`);
    }, (m) => warnings.push(m));
    const result = await notifier.notify(alert());
    expect(result.ok).toBe(false);
    expect(result.error ?? "").not.toContain("SECRETTOKEN123"); // token lives in the URL PATH, not a query string
    expect(result.error ?? "").not.toContain(WEBHOOK);
    expect(warnings[0] ?? "").not.toContain("SECRETTOKEN123");
  });

  test("name is 'slack' (composite + resolve assert on it)", () => {
    expect(new SlackNotifier(WEBHOOK, async () => ({ status: 200, text: "ok" })).name).toBe("slack");
  });

  test("makeFetchPost bounds the POST with an AbortController — a hung webhook aborts, not hangs (Advisor block)", async () => {
    // fetchImpl honors the abort signal: rejects when aborted, never resolves otherwise.
    const hungFetch = ((_url: string, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const post = makeFetchPost(hungFetch, 20); // 20ms deadline
    const notifier = new SlackNotifier(WEBHOOK, post, () => {});
    const result = await notifier.notify(alert());
    expect(result.ok).toBe(false); // aborted → scrubbed failure, not a hang
  });

  test("makeFetchPost passes a signal to fetch and returns status on success", async () => {
    let sawSignal = false;
    const okFetch = ((_url: string, init: { signal?: AbortSignal }) => {
      sawSignal = init.signal instanceof AbortSignal;
      return Promise.resolve(new Response("ok", { status: 200 }));
    }) as unknown as typeof fetch;
    const post = makeFetchPost(okFetch, 5000);
    const res = await post(WEBHOOK, { method: "POST", headers: {}, body: "{}" });
    expect(res.status).toBe(200);
    expect(sawSignal).toBe(true);
  });
});

describe("iter-41 credential-seam isolation (Advisor: notify remove must not touch auth creds)", () => {
  test("slack webhook and login creds resolve to DISTINCT keychain services — remove cannot cross", () => {
    const loginService = keychainService("demo-staging");
    const slackService = keychainService(slackCredentialSlug("demo-staging"));
    expect(loginService).toBe("bbta.demo-staging");
    expect(slackService).toBe("bbta.slack.demo-staging");
    expect(loginService).not.toBe(slackService);
  });
});
