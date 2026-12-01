// SPDX-License-Identifier: Apache-2.0

// M8 iter 38 — Notifier adapter surface (handoff #1: alert-on-nonzero-findings).
//
// Cross-platform seam per maintainer sign-off (2026-06-02): macOS Notification
// Center now, but the Notifier interface + notifierForPlatform factory must make
// other platforms (Linux notify-send, Windows toast, Slack webhook) drop-in
// additions — new impl + factory branch, zero call-site changes.

import { describe, expect, test } from "bun:test";
import {
  MacosNotifier,
  buildOsascriptArgs,
  notifierForPlatform,
} from "../../src/notify/macos.ts";
import type { WatchAlert } from "../../src/notify/Notifier.ts";

function alert(overrides?: Partial<WatchAlert>): WatchAlert {
  return {
    slug: "demo-staging",
    kind: "findings",
    title: "bbta: demo-staging",
    body: "3 defect-worthy finding(s) — run `bbta defects demo-staging`",
    timestamp: "2026-06-02T03:00:00.000Z",
    ...overrides,
  };
}

describe("iter-38 buildOsascriptArgs", () => {
  test("renders display-notification AppleScript with title and body", () => {
    const args = buildOsascriptArgs(alert());
    expect(args[0]).toBe("-e");
    const script = args[1] ?? "";
    expect(script).toContain("display notification");
    expect(script).toContain("3 defect-worthy finding(s)");
    expect(script).toContain('with title "bbta: demo-staging"');
  });

  test("escapes double quotes and backslashes in title/body (AppleScript injection guard)", () => {
    const args = buildOsascriptArgs(
      alert({ title: 'say "hi" \\ bye', body: 'body with "quotes"' }),
    );
    const script = args[1] ?? "";
    // AppleScript string escapes: \ -> \\ and " -> \"
    expect(script).toContain('say \\"hi\\" \\\\ bye');
    expect(script).toContain('body with \\"quotes\\"');
  });
});

describe("iter-38 MacosNotifier", () => {
  test("notify() invokes osascript with the built args and reports ok on exit 0", async () => {
    const calls: { cmd: string; args: readonly string[] }[] = [];
    const notifier = new MacosNotifier(async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stderr: "" };
    });
    const result = await notifier.notify(alert());
    expect(result.ok).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]?.cmd).toBe("osascript");
    expect(calls[0]?.args[0]).toBe("-e");
  });

  test("notify() reports ok=false with stderr detail on non-zero exit (never throws)", async () => {
    const notifier = new MacosNotifier(async () => ({ code: 1, stderr: "boom" }));
    const result = await notifier.notify(alert());
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("boom");
  });

  test("notify() reports ok=false when the exec itself throws (never propagates)", async () => {
    const notifier = new MacosNotifier(async () => {
      throw new Error("spawn ENOENT");
    });
    const result = await notifier.notify(alert());
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("ENOENT");
  });
});

describe("iter-38 notifierForPlatform", () => {
  test("darwin → MacosNotifier", () => {
    const n = notifierForPlatform("darwin");
    expect(n).not.toBeNull();
    expect(n?.name).toBe("macos");
  });

  test("non-darwin → null (caller surfaces 'unsupported' rather than crashing)", () => {
    expect(notifierForPlatform("linux")).toBeNull();
    expect(notifierForPlatform("win32")).toBeNull();
  });
});
