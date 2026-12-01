// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { LIVE } from "../live.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import * as flowRegistry from "../../src/vault/accessors/FlowRegistryAccessor.ts";
import { regress } from "../../src/modes/regress.ts";
import { InterceptorDriver } from "../../src/drivers/InterceptorDriver.ts";
import { listDefects, type Defect } from "../../src/oracles/index.ts";
import * as runAccessor from "../../src/vault/accessors/RunAccessor.ts";

/**
 * Bar A part 1 — plant-detect-replay acceptance harness on the in-repo
 * example app.
 *
 * Architecture (per IterativeDepth M7 Lens 2): ISC-111 ("no false positives
 * beyond the planted ones") is a COMPARATIVE claim. The harness runs the
 * same flow twice — once with ?plant=console-error, once without — and
 * asserts the per-oracle defect-count delta equals exactly:
 *   { "console-error": +1, all other oracles: +0 }
 *
 * The test also asserts captureScript actually installed (bookkeeping.installedAt
 * !== epoch sentinel) so a regression in the M7 capture-path fix is localized.
 *
 * Runtime: ~30-60s (two Regress passes + Interceptor cold-start). Gate behind
 * BBTA_BAR_A=0 if needed locally; default-on under bun run check.
 */

const PORT = 18802;
const BASE = `http://localhost:${PORT}`;
let appProc: Subprocess | null = null;

// Subprocess cleanup hardening (Advisor M7): bun's afterAll runs on graceful
// test completion but NOT on SIGINT, uncaught exceptions, or runner crashes.
// Without these handlers, a crashed test leaves port 18802 bound and the next
// run fails to bind (or worse, binds elsewhere and runs against the orphan).
function killProc(): void {
  if (appProc !== null) {
    try { appProc.kill("SIGKILL"); } catch { /* best-effort */ }
    appProc = null;
  }
}
process.on("exit", killProc);
process.on("SIGINT", () => { killProc(); process.exit(130); });
process.on("SIGTERM", () => { killProc(); process.exit(143); });
process.on("uncaughtException", (err) => { killProc(); throw err; });

beforeAll(async () => {
  if (!LIVE) return; // offline: skip live setup — the gated describe below is skipped too
  appProc = Bun.spawn(["bun", "examples/todo-app/server.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT) },
    stdout: "ignore",
    stderr: "pipe",
  });
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {
      // not yet up
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("example todo-app did not start within 3s for Bar A harness");
});

afterAll(() => {
  killProc();
});

interface PassResult {
  readonly slug: string;
  readonly runId: string;
  readonly runDir: string;
  readonly defects: readonly Defect[];
  readonly defectsByOracle: Readonly<Record<string, number>>;
  readonly captureInstalled: boolean;
}

async function runOnePass(opts: { slug: string; home: string; plant: boolean }): Promise<PassResult> {
  const navigateUrl = opts.plant ? `${BASE}/?plant=console-error` : `${BASE}/`;
  await initVault({ slug: opts.slug, baseUrl: BASE + "/", home: opts.home });
  const paths = resolveVaultPaths(opts.slug, { home: opts.home });

  // Seed a Flow that visits the page and clicks Add. baselineDuration is
  // generous (90s) so drift doesn't fire — drift would be noise in both
  // passes equally, but generous-baseline keeps the test report clean.
  await flowRegistry.write(paths.flowRegistry, {
    version: "1.0.0",
    flows: {
      "click-add": {
        name: "Click Add Once",
        createdAt: "2026-05-21T00:00:00.000Z",
        baselineDuration: 90000,
        steps: [
          { selector: navigateUrl, action: "navigate" },
          { selector: "button[data-testid=add-btn]", action: "click" },
        ],
      },
    },
    pending: {},
  });

  const driver = new InterceptorDriver();
  const outcome = await regress({ slug: opts.slug, home: opts.home, driver });

  const defects = await listDefects({ slug: opts.slug, home: opts.home });
  const byOracle: Record<string, number> = {};
  for (const d of defects) {
    byOracle[d.oracle] = (byOracle[d.oracle] ?? 0) + 1;
  }

  // Was captureScript actually installed? Read the click-step replay artifact
  // and check bookkeeping.installedAt is not the epoch sentinel.
  let captureInstalled = false;
  try {
    const replayPath = join(outcome.runDir, "click-add-step-002.replay.v1.json");
    const file = Bun.file(replayPath);
    const replay = await file.json() as { events?: { bookkeeping?: { installedAt?: string } } };
    const ts = replay.events?.bookkeeping?.installedAt;
    captureInstalled = typeof ts === "string" && ts !== "1970-01-01T00:00:00.000Z";
  } catch {
    captureInstalled = false;
  }

  return {
    slug: opts.slug,
    runId: outcome.runId,
    runDir: outcome.runDir,
    defects,
    defectsByOracle: byOracle,
    captureInstalled,
  };
}

describe.skipIf(!LIVE)("Bar A part 1 — plant-detect-replay on example app", () => {
  test(
    "plant run sees one console-error; control run sees zero; all other oracle counts identical",
    async () => {
      const homePlant = await mkdtemp(join(tmpdir(), "bbta-bar-a-plant-"));
      const homeControl = await mkdtemp(join(tmpdir(), "bbta-bar-a-control-"));
      try {
        // Run with the plant first; then control. Same example-app server,
        // distinct vaults so defects don't leak between passes.
        const plantPass = await runOnePass({ slug: "plant", home: homePlant, plant: true });
        const controlPass = await runOnePass({ slug: "control", home: homeControl, plant: false });

        // PRE-DIFF SANITY: captureScript must have actually installed on at
        // least the plant pass — if it didn't, the diff is meaningless and
        // the failure should localize to "capture-path regression".
        expect(plantPass.captureInstalled).toBe(true);

        // Plant pass MUST emit at least one console-error defect carrying
        // the planted marker (ISC-108 + ISC-109).
        const plantConsoleDefects = plantPass.defects.filter((d) => d.oracle === "console-error");
        expect(plantConsoleDefects.length).toBeGreaterThan(0);
        const markerSeen = plantConsoleDefects.some((d) => (d.message ?? "").includes("[bbta-plant]"));
        expect(markerSeen).toBe(true);

        // ISC-110: The defect carries an evidence.replay path so `bbta replay`
        // has something to dereference.
        const firstPlantDefect = plantConsoleDefects[0];
        expect(firstPlantDefect?.evidence?.replay).toBeDefined();
        // ISC-110 also requires the artifact actually exists on disk.
        if (firstPlantDefect?.evidence?.replay !== undefined) {
          const replayExists = await Bun.file(firstPlantDefect.evidence.replay).exists();
          expect(replayExists).toBe(true);
        }

        // ISC-111: comparative per-oracle delta.
        // For every oracle name that appears in EITHER pass, compute
        // (plant_count - control_count). console-error must be exactly +1;
        // every other oracle must be exactly 0.
        const allOracles = new Set<string>([
          ...Object.keys(plantPass.defectsByOracle),
          ...Object.keys(controlPass.defectsByOracle),
        ]);
        const deltas: Record<string, number> = {};
        for (const oracle of allOracles) {
          const p = plantPass.defectsByOracle[oracle] ?? 0;
          const c = controlPass.defectsByOracle[oracle] ?? 0;
          deltas[oracle] = p - c;
        }

        // Console-error delta must be exactly +1 (the planted error).
        expect(deltas["console-error"]).toBe(1);

        // Every other oracle's count must match between passes.
        for (const oracle of allOracles) {
          if (oracle === "console-error") continue;
          expect({ oracle, delta: deltas[oracle] }).toEqual({ oracle, delta: 0 });
        }

        // ISC-109 evidence: a run.json summary was written for the plant pass
        // with defectsFound > 0.
        const plantSummary = await runAccessor.read(plantPass.runDir);
        expect(plantSummary.mode).toBe("regress");
        expect(plantSummary.defectsFound).toBeGreaterThan(0);
      } finally {
        await rm(homePlant, { recursive: true, force: true });
        await rm(homeControl, { recursive: true, force: true });
      }
    },
    120_000, // 2 minute timeout — two Regress passes + Interceptor cold-start can take time
  );
});
