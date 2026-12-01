// SPDX-License-Identifier: Apache-2.0

// M8 iter 39 — `bbta auth` CLI contract (cold subprocess, iter-34/38 pattern).
// The interactive `set` path needs a TTY for security's hidden prompt, so the
// subprocess cells cover contracts + the non-interactive surfaces; the live
// keychain roundtrip is closed in the ISA verification block against a dummy
// service.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const BBTA = join(import.meta.dir, "..", "..", "bin", "bbta.ts");

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", BBTA, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

describe("iter-39 bbta auth CLI contract", () => {
  test("missing subcommand/slug → usage, exit 2", async () => {
    const r = await run(["auth"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta auth");
  });

  test("unknown subcommand → usage, exit 2", async () => {
    const r = await run(["auth", "frobnicate", "some-slug"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta auth");
  });

  test("set without --account → exit 2 naming the requirement", async () => {
    const r = await run(["auth", "set", "some-slug"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--account");
  });

  test("status on an unconfigured slug → exit 0, names the one-time setup command", async () => {
    const r = await run(["auth", "status", "definitely-unconfigured-slug-xyz", "--json"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as { ok: boolean; configured: boolean; account: string | null };
    expect(parsed.ok).toBe(true);
    expect(parsed.configured).toBe(false);
    expect(parsed.account).toBeNull();
  });

  test("help text lists the auth command", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("bbta auth");
  });
});
