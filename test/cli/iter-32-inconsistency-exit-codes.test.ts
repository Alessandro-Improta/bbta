// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BBTA = `${process.cwd()}/bin/bbta.ts`;

/**
 * Iter 32 — bbta inconsistency exit-code policy (ISC-302..305).
 *
 * CI-gating substrate for iter-33+ DefectLog integration. Same gating
 * function (isDefectWorthy) drives both: exit non-zero when a finding is
 * defect-worthy, and (iter-33+) auto-create a defect entry. iter-32 ships
 * the exit-code half; DefectLog write lives at iter-33.
 *
 * Exit-code policy:
 *   - exit 0: no defect-worthy findings (zero findings OR all findings are
 *             recovery/intermittent-currently-working/stable)
 *   - exit 1: ≥1 defect-worthy finding (regression OR intermittent+n/a)
 *   - exit 2: invocation error (existing iter-29 behaviour preserved)
 *   - --report-only: forces exit 0 regardless of findings (opt-out for
 *                    human inspection workflows)
 *
 * Tests build a synthetic vault with planted SiteMap fixtures and run the
 * CLI as a subprocess to assert exit codes empirically (real process, real
 * stdio, real exit codes — the kind of evidence CI consumers will see).
 */

interface VaultPaths {
  readonly home: string;
  readonly slug: string;
}

async function buildSyntheticVault(opts: {
  readonly slug: string;
  readonly stateScenarios: Array<{
    readonly stateHash: string;
    readonly elementId: string;
    readonly kind: string;
    readonly verdicts: ReadonlyArray<"ok" | "n/a">;
  }>;
}): Promise<VaultPaths> {
  const home = await mkdtemp(join(tmpdir(), "bbta-iter32-"));
  const slugDir = join(home, opts.slug);
  await mkdir(slugDir, { recursive: true });
  const states: Record<string, unknown> = {};
  for (const scenario of opts.stateScenarios) {
    const exercised = scenario.verdicts.map((verdict, i) => ({
      elementId: scenario.elementId,
      kind: scenario.kind,
      outcome: "ok",
      attemptStartedAt: `2026-05-28T10:0${i}:00.000Z`,
      attemptEndedAt: `2026-05-28T10:0${i}:00.500Z`,
      errorCursorBefore: 0,
      errorCursorAfter: 0,
      warningCursorBefore: 0,
      warningCursorAfter: 0,
      uncaughtCursorBefore: 0,
      uncaughtCursorAfter: 0,
      oracleResults: [{
        oracle: "dead-end",
        verdict,
        meta: { elementIdentity: { kind: scenario.kind, label: scenario.elementId.split("::")[1] ?? "" } },
      }],
    }));
    states[scenario.stateHash] = {
      url: `https://example.test/${scenario.stateHash}`,
      discoveredAt: "2026-05-28T10:00:00.000Z",
      interactiveElements: [],
      exercised,
    };
  }
  const siteMap = {
    version: "1.0.0",
    appSlug: opts.slug,
    baseUrl: "https://example.test",
    states,
  };
  await writeFile(join(slugDir, "SiteMap.json"), JSON.stringify(siteMap, null, 2));
  return { home, slug: opts.slug };
}

async function runBbta(home: string, args: readonly string[]): Promise<{ stdout: string; stderr: string; code: number }> {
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
  return { stdout, stderr, code };
}

let cleanup: string[] = [];
beforeEach(() => {
  cleanup = [];
});
afterEach(async () => {
  for (const dir of cleanup) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("bbta inconsistency — iter-32 exit-code policy (ISC-302..305)", () => {
  test("exit 0 on no findings (zero inconsistencies — clean vault)", async () => {
    const vault = await buildSyntheticVault({
      slug: "clean",
      stateScenarios: [], // empty vault, no states
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("No inconsistencies found");
  });

  test("exit 1 on regression finding (defect-worthy: monotonic ok→n/a)", async () => {
    const vault = await buildSyntheticVault({
      slug: "regr",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("pattern=regression");
    expect(r.stdout).toContain("[defect-worthy]");
    expect(r.stdout).toContain("1 defect-worthy");
    expect(r.stdout).toContain("Exit 1 (CI-gating fired)");
  });

  test("exit 1 on intermittent + currentState='n/a' (flapping, currently broken)", async () => {
    const vault = await buildSyntheticVault({
      slug: "interm-broken",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::I",
        kind: "button",
        verdicts: ["ok", "n/a", "ok", "n/a", "ok", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("pattern=intermittent");
    expect(r.stdout).toContain("currentState=n/a");
    expect(r.stdout).toContain("[defect-worthy]");
  });

  test("exit 0 on intermittent + currentState='ok' (flapping, currently working — NOT defect-worthy)", async () => {
    const vault = await buildSyntheticVault({
      slug: "interm-ok",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::I",
        kind: "button",
        verdicts: ["n/a", "ok", "n/a", "ok", "n/a", "ok"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pattern=intermittent");
    expect(r.stdout).toContain("currentState=ok");
    expect(r.stdout).not.toContain("[defect-worthy]");
    expect(r.stdout).toContain("0 defect-worthy");
    expect(r.stdout).toContain("Exit 0 (no defect-worthy findings)");
  });

  test("exit 0 on recovery (monotonic n/a→ok — informational, NOT defect-worthy)", async () => {
    const vault = await buildSyntheticVault({
      slug: "recovery",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::F",
        kind: "button",
        verdicts: ["n/a", "n/a", "n/a", "ok", "ok", "ok"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pattern=recovery");
    expect(r.stdout).not.toContain("[defect-worthy]");
  });

  test("--report-only forces exit 0 even on defect-worthy regression", async () => {
    const vault = await buildSyntheticVault({
      slug: "regr-reportonly",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--report-only"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pattern=regression");
    expect(r.stdout).toContain("[defect-worthy]"); // still surfaced; just doesn't gate
    expect(r.stdout).toContain("--report-only");
    expect(r.stdout).toContain("CI-gating disabled");
  });

  test("--json output includes defectWorthyCount + reportOnly fields", async () => {
    const vault = await buildSyntheticVault({
      slug: "json-regr",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--json"]);
    expect(r.code).toBe(1);
    const parsed = JSON.parse(r.stdout) as {
      ok: boolean;
      count: number;
      defectWorthyCount: number;
      reportOnly: boolean;
      findings: ReadonlyArray<{ pattern: string; currentState: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.count).toBe(1);
    expect(parsed.defectWorthyCount).toBe(1);
    expect(parsed.reportOnly).toBe(false);
    expect(parsed.findings[0]?.pattern).toBe("regression");
  });

  test("--json + --report-only forces exit 0 with reportOnly:true in payload", async () => {
    const vault = await buildSyntheticVault({
      slug: "json-regr-reportonly",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--json", "--report-only"]);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as { defectWorthyCount: number; reportOnly: boolean };
    expect(parsed.defectWorthyCount).toBe(1);
    expect(parsed.reportOnly).toBe(true);
  });

  test("mixed findings: regression + recovery → exit 1 (any defect-worthy gates)", async () => {
    const vault = await buildSyntheticVault({
      slug: "mixed",
      stateScenarios: [
        { stateHash: "s1", elementId: "button::R", kind: "button", verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"] }, // regression
        { stateHash: "s2", elementId: "button::F", kind: "button", verdicts: ["n/a", "n/a", "n/a", "ok", "ok", "ok"] }, // recovery
      ],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--json"]);
    expect(r.code).toBe(1);
    const parsed = JSON.parse(r.stdout) as { count: number; defectWorthyCount: number };
    expect(parsed.count).toBe(2);
    expect(parsed.defectWorthyCount).toBe(1); // recovery isn't defect-worthy
  });
});
