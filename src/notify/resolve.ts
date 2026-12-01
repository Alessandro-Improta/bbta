// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 41 — resolveNotifier: build the active channel set for a deployment.
 *
 * Replaces the platform-only `notifierForPlatform` at the watch call site.
 * Composes every configured channel:
 *   - the platform banner (macOS Notification Center on darwin), if any
 *   - Slack, if a webhook is configured
 *
 * Webhook precedence: BBTA_SLACK_WEBHOOK env > credential-store-stored. The
 * env override is the headless/CI/Docker path; the stored secret is the local
 * path (set via `bbta notify set-slack`). Returns the single notifier when
 * only one channel is active, a CompositeNotifier when several, or null when
 * none (the watch still runs and logs — alert delivery is best-effort).
 */

import type { CredentialStore } from "../auth/CredentialStore.ts";
import { credentialStoreForPlatform } from "../auth/keychain.ts";
import { CompositeNotifier } from "./composite.ts";
import { notifierForPlatform } from "./macos.ts";
import type { Notifier } from "./Notifier.ts";
import { SlackNotifier, slackCredentialSlug, type SlackPostFn } from "./slack.ts";

export interface ResolveNotifierDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Record<string, string | undefined>;
  /** Explicit store (tests) or null to skip stored lookup; defaults to the platform store. */
  readonly credentialStore?: CredentialStore | null;
  /** Injected Slack POST for tests. */
  readonly slackPostFn?: SlackPostFn;
}

/** env BBTA_SLACK_WEBHOOK > credential-store-stored webhook. Returns undefined when neither is set. */
export async function resolveSlackWebhook(
  slug: string,
  env: Record<string, string | undefined>,
  store: CredentialStore | null,
): Promise<{ webhook: string; source: "env" | "stored" } | undefined> {
  const fromEnv = env["BBTA_SLACK_WEBHOOK"];
  if (fromEnv !== undefined && fromEnv !== "") return { webhook: fromEnv, source: "env" };
  if (store !== null) {
    const creds = await store.get(slackCredentialSlug(slug));
    if (creds !== null && creds.secret !== "") return { webhook: creds.secret, source: "stored" };
  }
  return undefined;
}

export async function resolveNotifier(slug: string, deps?: ResolveNotifierDeps): Promise<Notifier | null> {
  const platform = deps?.platform ?? process.platform;
  const env = deps?.env ?? process.env;
  const store = deps?.credentialStore !== undefined ? deps.credentialStore : credentialStoreForPlatform(platform);

  const channels: Notifier[] = [];

  const platformNotifier = notifierForPlatform(platform);
  if (platformNotifier !== null) channels.push(platformNotifier);

  const slack = await resolveSlackWebhook(slug, env, store);
  if (slack !== undefined) channels.push(new SlackNotifier(slack.webhook, deps?.slackPostFn));

  if (channels.length === 0) return null;
  if (channels.length === 1) return channels[0] ?? null;
  return new CompositeNotifier(channels);
}
