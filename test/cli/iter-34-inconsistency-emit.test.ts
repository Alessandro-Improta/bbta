// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, mkdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BBTA = `${process.cwd()}/bin/bbta.ts`;

/**
 * Iter 34 — bbta inconsistency --emit CLI integration (ISC-322, ISC-323,
 * ISC-326, ISC-327).
 *
 * Closes iter-33 entry obligation #1: write defect-worthy inconsistency
 * findings to DefectLog. iter-32 shipped the exit-code policy + isDefectWorthy
 * helper; iter-33 unlocked the substrate (cross-run history accumulation);
 * iter-34 wires the emit path through the CLI.
 *
 * Orthogonality contract:
 *   - bbta inconsistency <slug>                  → no writes, exit 0/1 by findings
 *   - bbta inconsistency <slug> --emit           → writes defect-worthy findings, exit 0/1 by findings
 *   - bbta inconsistency <slug> --report-only    → no writes, exit 0 forced
 *   - bbta inconsistency <slug> --emit --report-only → writes defect-worthy findings, exit 0 forced
 *     (CI-observe mode: surface defects to DefectLog without gating the build)
 *
 * Anti-criteria covered:
 *   - no-emit invocation: DefectLog.jsonl untouched
 *   - --emit + recovery: zero writes (filtered upstream by isDefectWorthy)
 *   - --emit + intermittent+ok: zero writes (filtered upstream by isDefectWorthy)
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
  const home = await mkdtemp(join(tmpdir(), "bbta-iter34-cli-"));
  const slugDir = join(home, opts.slug);
  await mkdir(slugDir, { recursive: true });
  const states: Record<string, unknown> = {};
  for (const scenario of opts.stateScenarios) {
    const exercised = scenario.verdicts.map((verdict, i) => ({
      elementId: scenario.elementId,
      kind: scenario.kind,
      outcome: "ok",
      attemptStartedAt: `2026-05-29T10:0${i}:00.000Z`,
      attemptEndedAt: `2026-05-29T10:0${i}:00.500Z`,
      // Iter-34: runId must be present and non-empty for the emit path to
      // resolve lastRunId. Production data always has runId; the synthetic
      // fixture matches.
      runId: `run-${i}`,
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
      discoveredAt: "2026-05-29T10:00:00.000Z",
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

async function readDefectLog(home: string, slug: string): Promise<string[]> {
  const path = join(home, slug, "DefectLog.jsonl");
  try {
    await access(path);
  } catch {
    return [];
  }
  const raw = await readFile(path, "utf8");
  return raw.split("\n").filter((l) => l.length > 0);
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

describe("bbta inconsistency --emit — iter-34 DefectLog writes (ISC-322)", () => {
  test("--emit writes defect-worthy regression finding to DefectLog.jsonl", async () => {
    const vault = await buildSyntheticVault({
      slug: "regr-emit",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--emit"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("Emitted 1 defect(s)");
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry["oracle"]).toBe("inconsistency");
    expect(entry["severity"]).toBe("high");
    expect(entry["url"]).toBe("https://example.test/s1");
  });

  test("--emit + intermittent+n/a (flapping, currently broken) writes with severity=medium", async () => {
    const vault = await buildSyntheticVault({
      slug: "interm-broken-emit",
      stateScenarios: [{
        stateHash: "s2",
        elementId: "button::I",
        kind: "button",
        verdicts: ["ok", "n/a", "ok", "n/a", "ok", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--emit"]);
    expect(r.code).toBe(1);
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry["severity"]).toBe("medium");
    expect((entry["message"] as string)).toContain("intermittent");
  });
});

describe("bbta inconsistency — iter-34 anti-criteria (ISC-323, ISC-324, ISC-325)", () => {
  test("ISC-323 anti: no --emit → DefectLog.jsonl is NOT created / NOT touched", async () => {
    const vault = await buildSyntheticVault({
      slug: "no-emit-regr",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug]);
    expect(r.code).toBe(1); // still gates exit code via isDefectWorthy
    expect(r.stdout).not.toContain("Emitted");
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(0);
  });

  test("ISC-324 anti: --emit + recovery → zero writes (filtered by isDefectWorthy)", async () => {
    const vault = await buildSyntheticVault({
      slug: "recovery-emit",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::F",
        kind: "button",
        verdicts: ["n/a", "n/a", "n/a", "ok", "ok", "ok"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--emit"]);
    expect(r.code).toBe(0); // recovery is not defect-worthy
    expect(r.stdout).toContain("Emitted 0 defect(s)");
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(0);
  });

  test("ISC-325 anti: --emit + intermittent+ok → zero writes (filtered by isDefectWorthy)", async () => {
    const vault = await buildSyntheticVault({
      slug: "interm-ok-emit",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::I",
        kind: "button",
        verdicts: ["n/a", "ok", "n/a", "ok", "n/a", "ok"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--emit"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Emitted 0 defect(s)");
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(0);
  });
});

describe("bbta inconsistency --emit --json — JSON output shape (ISC-326)", () => {
  test("--emit --json includes emittedCount and emittedDefectIds", async () => {
    const vault = await buildSyntheticVault({
      slug: "emit-json",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--emit", "--json"]);
    const json = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(json["emit"]).toBe(true);
    expect(json["emittedCount"]).toBe(1);
    expect(Array.isArray(json["emittedDefectIds"])).toBe(true);
    expect((json["emittedDefectIds"] as string[]).length).toBe(1);
    const id = (json["emittedDefectIds"] as string[])[0]!;
    expect(id.startsWith("defect-")).toBe(true);
    expect(id).toContain("inconsistency");
    expect(id).toContain("regression");
  });

  test("no-emit --json keeps emittedCount=0 (orthogonality probe)", async () => {
    const vault = await buildSyntheticVault({
      slug: "noemit-json",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--json"]);
    const json = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(json["emit"]).toBe(false);
    expect(json["emittedCount"]).toBe(0);
    expect(json["emittedDefectIds"]).toEqual([]);
  });
});

describe("bbta inconsistency --emit --report-only — orthogonality (ISC-327)", () => {
  test("--emit --report-only writes defects AND forces exit 0 (CI-observe mode)", async () => {
    const vault = await buildSyntheticVault({
      slug: "emit-reportonly",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    const r = await runBbta(vault.home, ["inconsistency", vault.slug, "--emit", "--report-only"]);
    expect(r.code).toBe(0); // report-only forces exit 0
    expect(r.stdout).toContain("Exit 0 forced by --report-only");
    expect(r.stdout).toContain("Emitted 1 defect(s)");
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(1); // --emit still wrote
  });

  test("--report-only without --emit still writes nothing", async () => {
    const vault = await buildSyntheticVault({
      slug: "reportonly-only",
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
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(0);
  });
});

describe("bbta inconsistency --emit — schema round-trip via real CLI", () => {
  test("CLI-emitted entries are read-back-parseable as DefectEntry-shaped JSON", async () => {
    const vault = await buildSyntheticVault({
      slug: "schema-rt",
      stateScenarios: [{
        stateHash: "s1",
        elementId: "button::Save",
        kind: "button",
        verdicts: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
      }],
    });
    cleanup.push(vault.home);
    await runBbta(vault.home, ["inconsistency", vault.slug, "--emit"]);
    const lines = await readDefectLog(vault.home, vault.slug);
    expect(lines.length).toBe(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    // Required DefectEntry v1 fields: id, version, oracle, severity, timestamp, url
    expect(typeof entry["id"]).toBe("string");
    expect(entry["version"]).toBe("1.0.0");
    expect(entry["oracle"]).toBe("inconsistency");
    expect(["critical", "high", "medium", "low", "info"]).toContain(entry["severity"] as string);
    expect(typeof entry["timestamp"]).toBe("string");
    expect(typeof entry["url"]).toBe("string");
    expect((entry["url"] as string).startsWith("https://")).toBe(true);
    // Cross-action ⇒ no action field (intentional omit)
    expect(entry["action"]).toBeUndefined();
  });
});
