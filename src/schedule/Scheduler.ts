// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 38 — Scheduler adapter surface (handoff #1).
 *
 * Cross-platform seam (maintainer sign-off 2026-06-02): launchd is the first
 * impl; cron (Linux) and Task Scheduler (Windows) land as new impls behind
 * this same interface. Adding a platform = new impl + a branch in
 * schedulerForPlatform; the CLI surface (`bbta schedule install|uninstall|
 * status`) never changes.
 */

import { LaunchdScheduler } from "./launchd.ts";

export interface ScheduleSpec {
  readonly slug: string;
  /** Local-time fire hour, 0-23. Sign-off cadence: 1/day at 03:00. */
  readonly hour: number;
  readonly minute: number;
  readonly bunPath: string;
  readonly bbtaBinPath: string;
  readonly logDir: string;
}

export interface InstallResult {
  readonly ok: boolean;
  readonly plistPath?: string;
  readonly error?: string;
}

export interface UninstallResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface StatusResult {
  /** The job definition exists on disk (plist / crontab line / task XML). */
  readonly installed: boolean;
  /** The OS scheduler currently has the job loaded/armed. */
  readonly loaded: boolean;
  readonly detail: string;
}

export interface Scheduler {
  readonly name: string;
  /** Render the job definition without touching the system — `--dry-run` surface. */
  renderJob(spec: ScheduleSpec): string;
  install(spec: ScheduleSpec): Promise<InstallResult>;
  uninstall(slug: string): Promise<UninstallResult>;
  status(slug: string): Promise<StatusResult>;
}

/**
 * Platform factory. Returns null on platforms with no scheduler impl yet —
 * the CLI surfaces "unsupported platform" naming this seam, never a crash.
 */
export function schedulerForPlatform(platform: NodeJS.Platform = process.platform): Scheduler | null {
  if (platform === "darwin") return new LaunchdScheduler();
  return null;
}
