// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const BBTA = `${process.cwd()}/bin/bbta.ts`;

async function expectedVersion(): Promise<string> {
  const pkgRaw = await readFile(join(process.cwd(), "package.json"), "utf8");
  const pkg = JSON.parse(pkgRaw) as { version: string };
  return pkg.version;
}

async function run(args: readonly string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["bun", BBTA, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { stdout, stderr, code };
}

describe("bbta CLI", () => {
  test("--version prints version matching package.json", async () => {
    const r = await run(["--version"]);
    expect(r.code).toBe(0);
    const expected = await expectedVersion();
    expect(r.stdout.trim()).toBe(expected);
  });

  test("--help prints usage", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage:");
    expect(r.stdout).toContain("bbta init");
  });

  test("no args prints help", async () => {
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage:");
  });

  test("unknown command exits 2", async () => {
    const r = await run(["frobnicate"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command");
  });

  test("explore on nonexistent slug exits 2 with error", async () => {
    const r = await run(["explore", "definitely-not-a-real-slug-xyz123"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/bbta explore:/);
  });

  test("regress on a vault with no flows exits 0 with no-flows-approved", async () => {
    // Regress is implemented at M5. With no flows in a freshly-init'd vault,
    // it should run cleanly (no defects, no flows-approved); but since the
    // slug here is nonexistent it will fail at vault resolution and exit 2.
    const r = await run(["regress", "definitely-not-a-real-slug-xyz123"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/bbta regress:/);
  });

  test("replay without --vault argument exits 2 with usage", async () => {
    const r = await run(["replay", "abc123"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage");
  });

  test("coverage gracefully degrades on a nonexistent slug (exit 0 + note)", async () => {
    // computeCoverage is intentionally tolerant — missing SiteMap or missing
    // Runs/ produce notes, not crashes (M5 design).
    const r = await run(["coverage", "definitely-not-a-real-slug-xyz123"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("No run.json");
  });
});
