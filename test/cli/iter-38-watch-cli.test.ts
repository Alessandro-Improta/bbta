// SPDX-License-Identifier: Apache-2.0

// M8 iter 38 — CLI wiring for `bbta watch` + `bbta schedule`.
//
// Integration via cold subprocess spawn (same pattern as iter-34 CLI tests).
// The live watch pass (real driver + real vault) is iter-38's live close in
// the ISA verification block; here we cover argument contracts, --dry-run
// plist rendering (no writes, no launchctl), and --at validation.
//
// Env pin: BBTA_LAUNCH_AGENTS_DIR points at a tmpdir for every cell so a test
// bug can never touch ~/Library/LaunchAgents.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BBTA = join(import.meta.dir, "..", "..", "bin", "bbta.ts");

let agentsDir: string;

beforeEach(async () => {
  agentsDir = await mkdtemp(join(tmpdir(), "bbta-cli-agents-"));
});

afterEach(async () => {
  await rm(agentsDir, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", BBTA, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, BBTA_LAUNCH_AGENTS_DIR: agentsDir },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

describe("iter-38 bbta watch CLI contract", () => {
  test("missing slug → usage on stderr, exit 2", async () => {
    const r = await run(["watch"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta watch <slug>");
  });

  test("help text lists watch and schedule commands", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("bbta watch");
    expect(r.stdout).toContain("bbta schedule");
  });
});

describe("iter-38 bbta schedule CLI contract", () => {
  test("missing subcommand/slug → usage, exit 2", async () => {
    const r = await run(["schedule"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta schedule");
  });

  test("unknown subcommand → usage, exit 2", async () => {
    const r = await run(["schedule", "frobnicate", "some-slug"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta schedule");
  });

  test("install --dry-run prints the plist to stdout and writes NOTHING (no plist, no launchctl)", async () => {
    const r = await run(["schedule", "install", "some-slug", "--at", "03:00", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("com.bbta.watch.some-slug");
    expect(r.stdout).toContain("<key>Hour</key>");
    expect(r.stdout).toContain("<integer>3</integer>");
    const written = await readdir(agentsDir);
    expect(written.length).toBe(0);
  });

  test("--at default is 03:00 when omitted (dry-run renders Hour 3 / Minute 0)", async () => {
    const r = await run(["schedule", "install", "some-slug", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("<integer>3</integer>");
    expect(r.stdout).toContain("<integer>0</integer>");
  });

  test("invalid --at (25:99, garbage) → exit 2 with the offending value named", async () => {
    const bad = await run(["schedule", "install", "some-slug", "--at", "25:99", "--dry-run"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("25:99");
    const garbage = await run(["schedule", "install", "some-slug", "--at", "garbage", "--dry-run"]);
    expect(garbage.code).toBe(2);
    expect(garbage.stderr).toContain("garbage");
  });

  test("status on a never-installed slug reports not installed, exit 0 (status is a query, not an assertion)", async () => {
    const r = await run(["schedule", "status", "never-installed-slug", "--json"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as { ok: boolean; installed: boolean; loaded: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.installed).toBe(false);
    expect(parsed.loaded).toBe(false);
  });
});
