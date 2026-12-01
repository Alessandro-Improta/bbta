// SPDX-License-Identifier: Apache-2.0

// M8 iter 45 — `bbta auth bot-gated` CLI contract (cold subprocess, iter-39
// pattern). Marks/clears a per-site BotGated.json in an isolated BBTA_HOME so the
// test never touches the real ~/.bbta vault. The marker is a plain vault file —
// NOT a credential — so the command works on any platform and never touches the
// stored login credentials (ISC-448 independence).

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BBTA = join(import.meta.dir, "..", "..", "bin", "bbta.ts");

describe("iter-45 bbta auth bot-gated CLI", () => {
  let home: string;
  async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(["bun", BBTA, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, BBTA_HOME: home },
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    return { code, stdout, stderr };
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "bbta-botgated-cli-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("ISC-447: bot-gated set → status --json botGated:true; --clear → botGated:false", async () => {
    const set = await run(["auth", "bot-gated", "some-slug"]);
    expect(set.code).toBe(0);

    const afterSet = await run(["auth", "status", "some-slug", "--json"]);
    expect(afterSet.code).toBe(0);
    const s1 = JSON.parse(afterSet.stdout) as { botGated: boolean };
    expect(s1.botGated).toBe(true);

    const clear = await run(["auth", "bot-gated", "some-slug", "--clear"]);
    expect(clear.code).toBe(0);

    const afterClear = await run(["auth", "status", "some-slug", "--json"]);
    const s2 = JSON.parse(afterClear.stdout) as { botGated: boolean };
    expect(s2.botGated).toBe(false);
  });

  test("ISC-448: the marker is independent of stored credentials — botGated toggles while configured stays false (no creds created)", async () => {
    await run(["auth", "bot-gated", "some-slug"]);
    const r = await run(["auth", "status", "some-slug", "--json"]);
    const parsed = JSON.parse(r.stdout) as { configured: boolean; botGated: boolean };
    expect(parsed.botGated).toBe(true);
    expect(parsed.configured).toBe(false); // marking bot-gated never touches credentials
  });

  test("ISC-447b: bot-gated added to the auth usage line; unknown sub still exits 2", async () => {
    const usage = await run(["auth"]);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain("bot-gated");
    const bad = await run(["auth", "frobnicate", "some-slug"]);
    expect(bad.code).toBe(2);
  });
});
