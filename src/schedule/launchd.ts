// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 38 — launchd Scheduler impl (macOS).
 *
 * Why launchd over cron (sign-off 2026-06-02): if the Mac is asleep at fire
 * time, launchd runs StartCalendarInterval jobs on next wake; cron silently
 * skips. A 03:00 cadence on a sleeping laptop degrades to "on first wake" —
 * still a daily pass — instead of "never".
 *
 * Env-override seam (CLAUDE.md system-path rule): the LaunchAgents dir
 * resolves constructor dep > BBTA_LAUNCH_AGENTS_DIR > ~/Library/LaunchAgents.
 * Every test fixture pins the env var to a tmpdir; bbta tests must never
 * write into the real LaunchAgents directory.
 *
 * launchctl vocabulary: modern bootstrap/bootout (not legacy load/unload).
 * install = bootout (ignore failure — job may not be loaded) then bootstrap,
 * so re-install is idempotent without a manual bootout step.
 *
 * PATH gotcha (Advisor iter-38 gap #1): launchd jobs get a near-empty PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin) — neither `bun` nor `interceptor`
 * (/opt/homebrew/bin, resolved via PATH inside InterceptorDriver) is on it.
 * The plist therefore sets EnvironmentVariables.PATH explicitly. Verified via
 * `launchctl kickstart` (a manual shell run inherits the interactive PATH and
 * proves nothing about the 03:00 environment).
 *
 * Sleep caveat (documented, accepted): StartCalendarInterval does NOT wake a
 * sleeping machine. On a sleeping Mac the 03:00 fire coalesces to one run on
 * next wake — daily cadence degrades to "on first wake", which still suits
 * the morning-findings use case.
 */

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
// Vault write discipline: all fs writes route through the artifact helper
// layer (bin/check-vault-discipline.ts gate) even for non-vault targets.
import { ensureDir, removeArtifact, writeArtifact } from "../vault/artifacts.ts";
import type {
  InstallResult,
  Scheduler,
  ScheduleSpec,
  StatusResult,
  UninstallResult,
} from "./Scheduler.ts";

export type SchedulerExecFn = (
  cmd: string,
  args: readonly string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

export function launchdLabel(slug: string): string {
  return `com.bbta.watch.${slug}`;
}

/** XML-escape for plist string payloads (slug/paths are user-controlled). */
function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function renderPlist(spec: ScheduleSpec): string {
  const label = launchdLabel(spec.slug);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(spec.bunPath)}</string>
    <string>${xmlEscape(spec.bbtaBinPath)}</string>
    <string>watch</string>
    <string>${xmlEscape(spec.slug)}</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${spec.hour}</integer>
    <key>Minute</key>
    <integer>${spec.minute}</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(`${dirname(spec.bunPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`)}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(spec.logDir, "watch.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(spec.logDir, "watch.err.log"))}</string>
</dict>
</plist>
`;
}

const defaultExec: SchedulerExecFn = (cmd, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args as string[], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

export interface LaunchdSchedulerOpts {
  readonly execFn?: SchedulerExecFn;
  readonly uid?: number;
  /** Constructor-dep override for the LaunchAgents dir (outranks the env var). */
  readonly agentsDir?: string;
}

export class LaunchdScheduler implements Scheduler {
  readonly name = "launchd";
  private readonly exec: SchedulerExecFn;
  private readonly uid: number;
  private readonly agentsDirOverride: string | undefined;

  constructor(opts?: LaunchdSchedulerOpts) {
    this.exec = opts?.execFn ?? defaultExec;
    this.uid = opts?.uid ?? (typeof process.getuid === "function" ? process.getuid() : 501);
    this.agentsDirOverride = opts?.agentsDir;
  }

  /** constructor dep > BBTA_LAUNCH_AGENTS_DIR > ~/Library/LaunchAgents */
  private agentsDir(): string {
    if (this.agentsDirOverride !== undefined) return this.agentsDirOverride;
    const env = process.env["BBTA_LAUNCH_AGENTS_DIR"];
    if (env !== undefined && env !== "") return env;
    return join(homedir(), "Library", "LaunchAgents");
  }

  private plistPath(slug: string): string {
    return join(this.agentsDir(), `${launchdLabel(slug)}.plist`);
  }

  renderJob(spec: ScheduleSpec): string {
    return renderPlist(spec);
  }

  async install(spec: ScheduleSpec): Promise<InstallResult> {
    const plistPath = this.plistPath(spec.slug);
    try {
      await ensureDir(this.agentsDir());
      await writeArtifact(plistPath, renderPlist(spec));
      // Idempotent re-install: bootout first, ignore "not loaded" failure.
      await this.exec("launchctl", ["bootout", `gui/${this.uid}/${launchdLabel(spec.slug)}`]);
      const boot = await this.exec("launchctl", ["bootstrap", `gui/${this.uid}`, plistPath]);
      if (boot.code !== 0) {
        return { ok: false, plistPath, error: `launchctl bootstrap exit ${boot.code}: ${boot.stderr}`.trim() };
      }
      return { ok: true, plistPath };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }

  async uninstall(slug: string): Promise<UninstallResult> {
    try {
      // Bootout failure tolerated — the job may already be unloaded; removing
      // the plist is the part that must succeed.
      await this.exec("launchctl", ["bootout", `gui/${this.uid}/${launchdLabel(slug)}`]);
      await removeArtifact(this.plistPath(slug));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }

  async status(slug: string): Promise<StatusResult> {
    let installed = false;
    try {
      await stat(this.plistPath(slug));
      installed = true;
    } catch {
      installed = false;
    }
    let loaded = false;
    if (installed) {
      const print = await this.exec("launchctl", ["print", `gui/${this.uid}/${launchdLabel(slug)}`]);
      loaded = print.code === 0;
    }
    const detail = installed
      ? loaded
        ? `loaded — ${launchdLabel(slug)} armed via StartCalendarInterval`
        : `plist on disk but not loaded — run \`bbta schedule install ${slug}\` to (re)bootstrap`
      : `not installed — no plist at ${this.plistPath(slug)}`;
    return { installed, loaded, detail };
  }
}
