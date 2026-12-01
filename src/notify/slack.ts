// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 41 — Slack channel via Incoming Webhook (open-source default).
 *
 * One HTTP POST, no SDK, no OAuth, no bot scopes — the minimal push primitive
 * any OSS user can configure in ~2 minutes. Text-mode payload ({text}) for
 * maximum webhook compatibility.
 *
 * SECURITY: the webhook URL is itself a capability secret (anyone holding it
 * can post to the channel). It is stored in the OS credential store, resolved
 * with an env override, and MUST NEVER appear in a log line or an error
 * string — notify()'s error paths are scrubbed of the URL.
 */

import type { Notifier, NotifyResult, WatchAlert } from "./Notifier.ts";

/** Credential-store slug for a slug's Slack webhook — namespaced so it can't collide with login creds (`bbta auth`). */
export function slackCredentialSlug(slug: string): string {
  return `slack.${slug}`;
}

export interface SlackPayload {
  readonly text: string;
}

const KIND_MARKER: Record<WatchAlert["kind"], string> = {
  ok: "✅",
  findings: "🔴",
  "auth-expired": "🔑",
  "doctor-fail": "🛠️",
  "explore-error": "⚠️",
};

export function buildSlackPayload(alert: WatchAlert): SlackPayload {
  const marker = KIND_MARKER[alert.kind] ?? "•";
  return { text: `${marker} *bbta · ${alert.slug}* — ${alert.kind}\n${alert.body}` };
}

/** Injected POST for tests; the default uses the global fetch with a bounded deadline. */
export type SlackPostFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number; text: string }>;

/** Scrubbed warning sink — default writes to stderr so headless/CI users see a broken webhook even when compose swallows the failure. */
export type SlackWarnFn = (message: string) => void;

export const SLACK_POST_TIMEOUT_MS = 5000;

/**
 * Build a fetch-backed SlackPostFn bounded by an AbortController (Advisor
 * iter-41): a webhook that accepts the connection but never responds must
 * ABORT, not hang the watch indefinitely — the worst case is the headless
 * persona where a wedged POST reports nothing and never errors. fetchImpl +
 * timeout are injectable for tests.
 */
export function makeFetchPost(fetchImpl: typeof fetch = fetch, timeoutMs: number = SLACK_POST_TIMEOUT_MS): SlackPostFn {
  return async (url, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      const text = await res.text().catch(() => "");
      return { status: res.status, text };
    } finally {
      clearTimeout(timer);
    }
  };
}

const defaultPost: SlackPostFn = makeFetchPost();

export class SlackNotifier implements Notifier {
  readonly name = "slack";
  private readonly webhook: string;
  private readonly post: SlackPostFn;
  private readonly warn: SlackWarnFn;

  constructor(webhook: string, postFn?: SlackPostFn, warnFn?: SlackWarnFn) {
    this.webhook = webhook;
    this.post = postFn ?? defaultPost;
    this.warn = warnFn ?? ((m) => console.error(`bbta slack: ${m}`));
  }

  /**
   * Total — never throws; non-2xx and transport errors both land in { ok:false }.
   * The webhook URL (whose path segment IS the secret) is never included in
   * errors or the stderr warning. On failure a scrubbed warning is also emitted
   * via `warn` so a headless user whose only channel is Slack isn't left blind
   * when compose reports ok-because-the-banner-fired (Advisor iter-41).
   */
  async notify(alert: WatchAlert): Promise<NotifyResult> {
    try {
      const res = await this.post(this.webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildSlackPayload(alert)),
      });
      if (res.status < 200 || res.status >= 300) {
        // Slack returns a short reason body (e.g. "no_service") — safe to surface; the URL is not.
        const error = `slack webhook responded ${res.status}: ${res.text.slice(0, 80)}`;
        this.warn(error);
        return { ok: false, error };
      }
      return { ok: true };
    } catch {
      // Transport error messages can echo the request URL (ECONNREFUSED <url>,
      // DNS errors with the host+path), so we deliberately DO NOT include the
      // caught error text — only a URL-free classification.
      const error = "slack webhook POST failed (transport error or timeout; URL redacted)";
      this.warn(error);
      return { ok: false, error };
    }
  }
}
