// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 41 — CompositeNotifier: fan one alert out to every configured
 * channel (compose model, maintainer sign-off). Each channel is best-effort
 * and isolated — a throw or failure in one never stops the others. Delivery
 * counts as success if ANY channel delivered; the aggregated error names each
 * failing channel so a partial outage is diagnosable.
 */

import type { Notifier, NotifyResult, WatchAlert } from "./Notifier.ts";

export class CompositeNotifier implements Notifier {
  readonly name: string;
  private readonly channels: readonly Notifier[];

  constructor(channels: readonly Notifier[]) {
    this.channels = channels;
    this.name = `composite(${channels.map((c) => c.name).join("+")})`;
  }

  async notify(alert: WatchAlert): Promise<NotifyResult> {
    const settled = await Promise.all(
      this.channels.map(async (c): Promise<{ name: string; result: NotifyResult }> => {
        try {
          return { name: c.name, result: await c.notify(alert) };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { name: c.name, result: { ok: false, error: msg } };
        }
      }),
    );
    const anyOk = settled.some((s) => s.result.ok);
    if (anyOk) return { ok: true };
    const detail = settled.map((s) => `${s.name}: ${s.result.error ?? "failed"}`).join("; ");
    return { ok: false, error: detail };
  }
}
