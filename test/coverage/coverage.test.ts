// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeCoverage } from "../../src/coverage/coverage.ts";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import { ensureRunDir } from "../../src/vault/artifacts.ts";
import * as runAccessor from "../../src/vault/accessors/RunAccessor.ts";
import { VAULT_SCHEMA_VERSION, type RunSummary } from "../../src/core/types.ts";

async function writeFakeRun(home: string, slug: string, summary: RunSummary): Promise<void> {
  const paths = resolveVaultPaths(slug, { home });
  const dir = await ensureRunDir(paths, summary.runId);
  await runAccessor.write(dir, summary);
}

describe("computeCoverage", () => {
  test("returns warming-up + note when vault has zero runs", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-cov-"));
    try {
      await initVault({ slug: "empty", baseUrl: "https://test.local/", home });
      const report = await computeCoverage({ slug: "empty", home });
      expect(report.totalRuns).toBe(0);
      expect(report.saturation).toBe("warming-up");
      expect(report.notes.some((n) => n.includes("No run.json"))).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("aggregates explore + regress + probe counts and totals defects", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-cov-"));
    try {
      await initVault({ slug: "mixed", baseUrl: "https://test.local/", home });

      await writeFakeRun(home, "mixed", baseSummary({
        runId: "explore-1", mode: "explore", completedAt: "2026-05-19T10:00:00.000Z",
        pagesVisited: 5, statesDiscovered: 5, novelDelta: 5, novelStateRate: 1.0, defectsFound: 0,
      }));
      await writeFakeRun(home, "mixed", baseSummary({
        runId: "regress-1", mode: "regress", completedAt: "2026-05-19T11:00:00.000Z",
        pagesVisited: 3, statesDiscovered: 0, defectsFound: 2,
      }));
      await writeFakeRun(home, "mixed", baseSummary({
        runId: "probe-1", mode: "probe", completedAt: "2026-05-19T12:00:00.000Z",
        pagesVisited: 1, statesDiscovered: 0, defectsFound: 1,
      }));

      const report = await computeCoverage({ slug: "mixed", home });
      expect(report.totalRuns).toBe(3);
      expect(report.exploreRuns).toBe(1);
      expect(report.regressRuns).toBe(1);
      expect(report.probeRuns).toBe(1);
      expect(report.totalDefects).toBe(3);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("classifies saturated when last 3 Explore runs all have zero novelDelta", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-cov-"));
    try {
      await initVault({ slug: "sat", baseUrl: "https://test.local/", home });
      // Five Explore runs — the last three have novelDelta=0.
      const days = ["2026-05-15", "2026-05-16", "2026-05-17", "2026-05-18", "2026-05-19"];
      const deltas = [10, 5, 0, 0, 0];
      for (let i = 0; i < 5; i++) {
        await writeFakeRun(home, "sat", baseSummary({
          runId: `explore-${i + 1}`,
          mode: "explore",
          completedAt: `${days[i]}T10:00:00.000Z`,
          pagesVisited: 5,
          statesDiscovered: 10,
          novelDelta: deltas[i] ?? 0,
          novelStateRate: (deltas[i] ?? 0) / 5,
          defectsFound: 0,
        }));
      }

      const report = await computeCoverage({ slug: "sat", home });
      expect(report.exploreRuns).toBe(5);
      expect(report.saturation).toBe("saturated");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("classifies growing when recent novelDelta is positive", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-cov-"));
    try {
      await initVault({ slug: "grow", baseUrl: "https://test.local/", home });
      const deltas = [5, 5, 5];
      for (let i = 0; i < 3; i++) {
        await writeFakeRun(home, "grow", baseSummary({
          runId: `explore-${i + 1}`,
          mode: "explore",
          completedAt: `2026-05-${15 + i}T10:00:00.000Z`,
          pagesVisited: 5,
          statesDiscovered: 5,
          novelDelta: deltas[i] ?? 0,
          novelStateRate: 1.0,
          defectsFound: 0,
        }));
      }
      const report = await computeCoverage({ slug: "grow", home });
      expect(report.saturation).toBe("growing");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

function baseSummary(p: {
  readonly runId: string;
  readonly mode: "probe" | "explore" | "regress";
  readonly completedAt: string;
  readonly pagesVisited: number;
  readonly statesDiscovered: number;
  readonly novelDelta?: number;
  readonly novelStateRate?: number;
  readonly defectsFound: number;
}): RunSummary {
  const base: {
    version: string;
    runId: string;
    mode: "probe" | "explore" | "regress";
    appSlug: string;
    startedAt: string;
    completedAt: string;
    pagesVisited: number;
    statesDiscovered: number;
    defectsFound: number;
    novelDelta?: number;
    novelStateRate?: number;
  } = {
    version: VAULT_SCHEMA_VERSION,
    runId: p.runId,
    mode: p.mode,
    appSlug: "test",
    startedAt: p.completedAt,
    completedAt: p.completedAt,
    pagesVisited: p.pagesVisited,
    statesDiscovered: p.statesDiscovered,
    defectsFound: p.defectsFound,
  };
  if (p.novelDelta !== undefined) base.novelDelta = p.novelDelta;
  if (p.novelStateRate !== undefined) base.novelStateRate = p.novelStateRate;
  return base as RunSummary;
}
