// SPDX-License-Identifier: Apache-2.0

// M8 iter 38 — launchd Scheduler adapter (handoff #1: 1/day 03:00 cadence,
// maintainer sign-off 2026-06-02). Cross-platform seam: Scheduler interface +
// schedulerForPlatform factory; cron/systemd land as new impls later.
//
// Env-override seam rule (CLAUDE.md): the LaunchAgents dir resolves
// constructor dep > BBTA_LAUNCH_AGENTS_DIR > ~/Library/LaunchAgents, and every
// fixture pins the env var to a tmpdir so tests NEVER touch the real
// LaunchAgents directory.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaunchdScheduler, launchdLabel, renderPlist } from "../../src/schedule/launchd.ts";
import { schedulerForPlatform, type ScheduleSpec } from "../../src/schedule/Scheduler.ts";

let dir: string;
let savedEnv: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bbta-launchd-"));
  savedEnv = process.env["BBTA_LAUNCH_AGENTS_DIR"];
  process.env["BBTA_LAUNCH_AGENTS_DIR"] = dir; // env pin — never the real dir
});

afterEach(async () => {
  if (savedEnv === undefined) delete process.env["BBTA_LAUNCH_AGENTS_DIR"];
  else process.env["BBTA_LAUNCH_AGENTS_DIR"] = savedEnv;
  await rm(dir, { recursive: true, force: true });
});

function spec(overrides?: Partial<ScheduleSpec>): ScheduleSpec {
  return {
    slug: "demo-staging",
    hour: 3,
    minute: 0,
    bunPath: "/opt/homebrew/bin/bun",
    bbtaBinPath: "/Users/x/src/bbta/bin/bbta.ts",
    logDir: "/Users/x/.bbta/demo-staging/logs",
    ...overrides,
  };
}

describe("iter-38 renderPlist", () => {
  test("plist carries label, ProgramArguments [bun, bbta.ts, watch, slug], StartCalendarInterval, log paths", () => {
    const xml = renderPlist(spec());
    expect(xml).toContain("<string>com.bbta.watch.demo-staging</string>");
    expect(xml).toContain("<string>/opt/homebrew/bin/bun</string>");
    expect(xml).toContain("<string>/Users/x/src/bbta/bin/bbta.ts</string>");
    expect(xml).toContain("<string>watch</string>");
    expect(xml).toContain("<string>demo-staging</string>");
    expect(xml).toContain("<key>Hour</key>");
    expect(xml).toContain("<integer>3</integer>");
    expect(xml).toContain("<key>Minute</key>");
    expect(xml).toContain("<integer>0</integer>");
    expect(xml).toContain("<string>/Users/x/.bbta/demo-staging/logs/watch.out.log</string>");
    expect(xml).toContain("<string>/Users/x/.bbta/demo-staging/logs/watch.err.log</string>");
  });

  test("launchdLabel is slug-scoped and stable", () => {
    expect(launchdLabel("demo-staging")).toBe("com.bbta.watch.demo-staging");
  });

  test("plist sets EnvironmentVariables.PATH including the bun dir and /opt/homebrew/bin (launchd's default PATH misses both — Advisor iter-38 gap #1)", () => {
    const xml = renderPlist(spec());
    expect(xml).toContain("<key>EnvironmentVariables</key>");
    expect(xml).toContain("<key>PATH</key>");
    expect(xml).toContain("/opt/homebrew/bin");
    // dirname of bunPath so the spawned `bun` subprocesses also resolve
    expect(xml).toContain("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin");
  });
});

describe("iter-38 LaunchdScheduler install/uninstall/status", () => {
  test("install writes the plist into the (env-pinned) agents dir and bootstraps via launchctl", async () => {
    const calls: string[][] = [];
    const sched = new LaunchdScheduler({
      execFn: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      },
      uid: 501,
    });
    const result = await sched.install(spec());
    expect(result.ok).toBe(true);
    const plistPath = join(dir, "com.bbta.watch.demo-staging.plist");
    expect(result.plistPath).toBe(plistPath);
    const onDisk = await readFile(plistPath, "utf8");
    expect(onDisk).toContain("com.bbta.watch.demo-staging");
    // bootout-then-bootstrap idempotency: a re-install must not fail on "already loaded"
    const bootstrap = calls.find((c) => c[0] === "launchctl" && c[1] === "bootstrap");
    expect(bootstrap).toBeDefined();
    expect(bootstrap?.[2]).toBe("gui/501");
    expect(bootstrap?.[3]).toBe(plistPath);
  });

  test("install survives pre-existing load: bootout failure is ignored, bootstrap failure is NOT", async () => {
    const sched = new LaunchdScheduler({
      execFn: async (_cmd, args) => {
        if (args[0] === "bootout") return { code: 3, stdout: "", stderr: "not loaded" };
        return { code: 5, stdout: "", stderr: "Bootstrap failed" };
      },
      uid: 501,
    });
    const result = await sched.install(spec());
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("Bootstrap failed");
  });

  test("uninstall boots the job out and removes the plist", async () => {
    const calls: string[][] = [];
    const sched = new LaunchdScheduler({
      execFn: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      },
      uid: 501,
    });
    await sched.install(spec());
    const result = await sched.uninstall("demo-staging");
    expect(result.ok).toBe(true);
    const bootout = calls.filter((c) => c[1] === "bootout");
    expect(bootout.length).toBeGreaterThanOrEqual(1);
    const plistPath = join(dir, "com.bbta.watch.demo-staging.plist");
    await expect(stat(plistPath)).rejects.toThrow();
  });

  test("status reports installed (plist on disk) and loaded (launchctl print exit 0) independently", async () => {
    const sched = new LaunchdScheduler({
      execFn: async (_cmd, args) => {
        if (args[0] === "print") return { code: 0, stdout: "state = waiting", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      uid: 501,
    });
    const before = await sched.status("demo-staging");
    expect(before.installed).toBe(false);
    await sched.install(spec());
    const after = await sched.status("demo-staging");
    expect(after.installed).toBe(true);
    expect(after.loaded).toBe(true);
  });

  test("status loaded=false when launchctl print exits non-zero", async () => {
    const sched = new LaunchdScheduler({
      execFn: async (_cmd, args) => {
        if (args[0] === "print") return { code: 113, stdout: "", stderr: "Could not find service" };
        return { code: 0, stdout: "", stderr: "" };
      },
      uid: 501,
    });
    await sched.install(spec());
    const s = await sched.status("demo-staging");
    expect(s.installed).toBe(true);
    expect(s.loaded).toBe(false);
  });
});

describe("iter-38 schedulerForPlatform", () => {
  test("darwin → launchd scheduler", () => {
    const s = schedulerForPlatform("darwin");
    expect(s).not.toBeNull();
    expect(s?.name).toBe("launchd");
  });

  test("non-darwin → null (CLI surfaces 'unsupported platform' with the seam named)", () => {
    expect(schedulerForPlatform("linux")).toBeNull();
    expect(schedulerForPlatform("win32")).toBeNull();
  });
});
