// SPDX-License-Identifier: Apache-2.0

// M8 iter 41 — CompositeNotifier: fan out one alert to every configured channel.
// Compose model (maintainer sign-off): macOS banner AND Slack both fire; each
// best-effort and isolated — one channel throwing or failing must not stop the
// others, and delivery counts as success if ANY channel delivered.

import { describe, expect, test } from "bun:test";
import { CompositeNotifier } from "../../src/notify/composite.ts";
import type { Notifier, NotifyResult, WatchAlert } from "../../src/notify/Notifier.ts";

function alert(): WatchAlert {
  return { slug: "s", kind: "findings", title: "t", body: "b", timestamp: "2026-06-08T03:00:00.000Z" };
}

function chan(name: string, impl: (a: WatchAlert) => Promise<NotifyResult>): Notifier {
  return { name, notify: impl };
}

describe("iter-41 CompositeNotifier", () => {
  test("fans out to ALL children even when one rejects mid-way", async () => {
    const seen: string[] = [];
    const c = new CompositeNotifier([
      chan("a", async () => { seen.push("a"); return { ok: true }; }),
      chan("b", async () => { seen.push("b"); throw new Error("boom"); }),
      chan("c", async () => { seen.push("c"); return { ok: true }; }),
    ]);
    const result = await c.notify(alert());
    expect(seen.sort()).toEqual(["a", "b", "c"]);
    expect(result.ok).toBe(true); // a and c delivered
  });

  test("ok:true when at least one channel delivers", async () => {
    const c = new CompositeNotifier([
      chan("a", async () => ({ ok: false, error: "down" })),
      chan("b", async () => ({ ok: true })),
    ]);
    expect((await c.notify(alert())).ok).toBe(true);
  });

  test("ok:false only when EVERY channel fails; error aggregates per-channel detail", async () => {
    const c = new CompositeNotifier([
      chan("macos", async () => ({ ok: false, error: "osascript exit 1" })),
      chan("slack", async () => ({ ok: false, error: "status 404" })),
    ]);
    const result = await c.notify(alert());
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("macos");
    expect(result.error ?? "").toContain("slack");
  });

  test("name lists the child channels", () => {
    const c = new CompositeNotifier([chan("macos", async () => ({ ok: true })), chan("slack", async () => ({ ok: true }))]);
    expect(c.name).toContain("macos");
    expect(c.name).toContain("slack");
  });
});
