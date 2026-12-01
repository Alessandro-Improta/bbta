// SPDX-License-Identifier: Apache-2.0

// M8 iter 41 — `bbta notify` CLI contract (cold subprocess). Interactive
// set-slack needs a TTY for the hidden webhook prompt, so subprocess cells
// cover contracts + the non-interactive surfaces; the live webhook POST is
// closed in the ISA verification block.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const BBTA = join(import.meta.dir, "..", "..", "bin", "bbta.ts");

async function run(args: string[], env?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", BBTA, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { code, stdout, stderr };
}

describe("iter-41 bbta notify CLI contract", () => {
  test("no subcommand → usage, exit 2", async () => {
    const r = await run(["notify"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta notify");
  });

  test("unknown subcommand → usage, exit 2", async () => {
    const r = await run(["notify", "frobnicate", "some-slug"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta notify");
  });

  test("set-slack without slug → usage, exit 2", async () => {
    const r = await run(["notify", "set-slack"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bbta notify");
  });

  test("status --json reports configured=false + source=none on an unconfigured slug (no env)", async () => {
    const r = await run(["notify", "status", "unconfigured-slug-xyz", "--json"], { BBTA_SLACK_WEBHOOK: "" });
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as { ok: boolean; configured: boolean; source: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.configured).toBe(false);
    expect(parsed.source).toBe("none");
  });

  test("status --json reports configured=true + source=env when BBTA_SLACK_WEBHOOK is set; webhook NOT echoed", async () => {
    const r = await run(["notify", "status", "any-slug", "--json"], {
      BBTA_SLACK_WEBHOOK: "https://hooks.slack.com/services/T/B/SECRETXYZ",
    });
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as { configured: boolean; source: string };
    expect(parsed.configured).toBe(true);
    expect(parsed.source).toBe("env");
    expect(r.stdout).not.toContain("SECRETXYZ"); // never echo the secret
  });

  test("help lists the notify command with its subcommands", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("bbta notify");
    expect(r.stdout).toContain("set-slack");
  });
});
