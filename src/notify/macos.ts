// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 38 — macOS Notification Center channel via `osascript`.
 *
 * Zero-credential, zero-setup: banners persist in Notification Center until
 * seen, which is exactly the property a 03:00 scheduled run needs. Exec is
 * injected for tests; the default spawns the real binary.
 */

import { spawn } from "node:child_process";
import type { Notifier, NotifyResult, WatchAlert } from "./Notifier.ts";

export type NotifyExecFn = (
  cmd: string,
  args: readonly string[],
) => Promise<{ code: number; stderr: string }>;

/**
 * AppleScript string-literal escaping: backslash first, then double quote.
 * Order matters — escaping quotes first would double-escape the added
 * backslashes.
 */
function escapeAppleScript(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Build the `osascript -e <script>` argument vector for an alert. */
export function buildOsascriptArgs(alert: WatchAlert): string[] {
  const script = `display notification "${escapeAppleScript(alert.body)}" with title "${escapeAppleScript(alert.title)}"`;
  return ["-e", script];
}

const defaultExec: NotifyExecFn = (cmd, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args as string[], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
  });

export class MacosNotifier implements Notifier {
  readonly name = "macos";
  private readonly exec: NotifyExecFn;

  constructor(execFn?: NotifyExecFn) {
    this.exec = execFn ?? defaultExec;
  }

  /** Total — never throws. Exec failure and non-zero exit both land in { ok: false }. */
  async notify(alert: WatchAlert): Promise<NotifyResult> {
    try {
      const result = await this.exec("osascript", buildOsascriptArgs(alert));
      if (result.code !== 0) {
        return { ok: false, error: `osascript exit ${result.code}: ${result.stderr}`.trim() };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }
}

/**
 * Platform factory — the cross-platform seam. Returns null on platforms with
 * no channel yet; callers surface "unsupported" rather than crashing, and the
 * watch pass still appends its WatchLog line (alert delivery is best-effort).
 */
export function notifierForPlatform(platform: NodeJS.Platform = process.platform): Notifier | null {
  if (platform === "darwin") return new MacosNotifier();
  return null;
}
