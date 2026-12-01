// SPDX-License-Identifier: Apache-2.0

import { join } from "node:path";
import type { BrowserDriver } from "./BrowserDriver.ts";
import { resolveVaultPaths } from "../vault/paths.ts";
import { ensureRunDir, newRunId } from "../vault/artifacts.ts";
import { buildReplay, writeReplay } from "../replay/replay.ts";
import { runOracles } from "../oracles/index.ts";
import * as runAccessor from "../vault/accessors/RunAccessor.ts";
import { VAULT_SCHEMA_VERSION, type AppSlug, type RunSummary } from "../core/types.ts";

export interface ProbeOpts {
  readonly url: string;
  readonly slug: AppSlug;
  readonly home?: string;
  readonly driver: BrowserDriver;
  readonly correlationId?: string;
  readonly timeoutMs?: number;
  readonly runOracles?: boolean;
}

export interface ProbeOutcome {
  readonly runId: string;
  readonly runDir: string;
  readonly replayPath: string;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly uncaughtCount: number;
  readonly defectCount: number;
  readonly screenshotPath: string | null;
}

/**
 * One-shot probe of a single URL. Writes screenshot + replay artifact under
 * `<vault>/Runs/<runId>/`. Does NOT modify the vault's top-level state files.
 */
export async function probe(opts: ProbeOpts): Promise<ProbeOutcome> {
  const paths = resolveVaultPaths(opts.slug, opts.home ? { home: opts.home } : undefined);
  const runId = newRunId("probe");
  const dir = await ensureRunDir(paths, runId);

  const startedAt = new Date().toISOString();
  const correlationId = opts.correlationId ?? runId;
  const screenshotPath = join(dir, "screenshot.png");
  const replayPath = join(dir, "replay.v1.json");

  await opts.driver.installCapture(correlationId);
  const navOpts = opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined;
  await opts.driver.open(opts.url, navOpts);
  await opts.driver.installCapture(correlationId);

  const snapshot = await opts.driver.snapshot(screenshotPath);
  const events = await opts.driver.readCapturedEvents();
  const completedAt = new Date().toISOString();

  const replay = buildReplay({
    kind: "probe",
    runId,
    driver: opts.driver.name,
    url: opts.url,
    correlationId,
    startedAt,
    completedAt,
    snapshot,
    events,
  });

  await writeReplay(replayPath, replay);

  const oraclesEnabled = opts.runOracles !== false;
  let defectCount = 0;
  if (oraclesEnabled) {
    const found = await runOracles(
      { runId, snapshot, events, replayPath },
      paths.defectLog,
    );
    defectCount = found.length;
  }

  const summary: RunSummary = {
    version: VAULT_SCHEMA_VERSION,
    runId,
    mode: "probe",
    appSlug: opts.slug,
    startedAt,
    completedAt,
    pagesVisited: 1,
    statesDiscovered: 0,
    defectsFound: defectCount,
  };
  await runAccessor.write(dir, summary);

  return {
    runId,
    runDir: dir,
    replayPath,
    errorCount: events.bookkeeping.errorCount,
    warningCount: events.bookkeeping.warningCount,
    uncaughtCount: events.bookkeeping.uncaughtCount,
    defectCount,
    screenshotPath: snapshot.screenshotPath,
  };
}
