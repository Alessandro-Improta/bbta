// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 38 — Notifier adapter surface for watch-pass alerts.
 *
 * Cross-platform seam (maintainer sign-off 2026-06-02): macOS Notification
 * Center is the first impl; the interface is the contract future channels
 * (Linux notify-send, Windows toast, Slack webhook, email) implement. Adding a
 * channel = new impl + a branch in notifierForPlatform (or an explicit
 * --channel option later); zero changes at runWatch call sites.
 */

import type { WatchKind } from "../schedule/watch.ts";

/** The alert payload a watch pass hands to whichever channel is active. */
export interface WatchAlert {
  readonly slug: string;
  readonly kind: WatchKind;
  readonly title: string;
  readonly body: string;
  /** ISO-8601 — injected clock, never Date.now() at the call site. */
  readonly timestamp: string;
}

export interface NotifyResult {
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * One delivery channel. Implementations MUST be total — notify() never throws;
 * failures surface as { ok: false, error }. The watch pass treats alert
 * delivery as best-effort: a broken channel must never mask the run verdict.
 */
export interface Notifier {
  readonly name: string;
  notify(alert: WatchAlert): Promise<NotifyResult>;
}
