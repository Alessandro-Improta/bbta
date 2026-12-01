// SPDX-License-Identifier: Apache-2.0

import { join } from "node:path";
import type { BrowserDriver, Snapshot } from "../drivers/BrowserDriver.ts";
import { InterceptorNavigationError } from "../drivers/InterceptorDriver.ts";
import { actBySelector, type SupportedAction } from "../drivers/selectorResolver.ts";
import { resolveVaultPaths } from "../vault/paths.ts";
import { ensureRunDir, newRunId } from "../vault/artifacts.ts";
import * as flowRegistryAccessor from "../vault/accessors/FlowRegistryAccessor.ts";
import * as siteMap from "../vault/accessors/SiteMapAccessor.ts";
import * as defectLog from "../vault/accessors/DefectLogAccessor.ts";
import * as runAccessor from "../vault/accessors/RunAccessor.ts";
import { runOracles, detectNavigationErrors, type Defect } from "../oracles/index.ts";
import { buildReplay, writeReplay } from "../replay/replay.ts";
import { substitute, loadTestDataConfig, type TestDataConfig } from "../data/testData.ts";
import {
  VAULT_SCHEMA_VERSION,
  type AppSlug,
  type FlowOutcome,
  type FlowRunRecord,
  type FlowStep,
  type ReplayAction,
  type RunSummary,
} from "../core/types.ts";

export type RegressStopReason = "flows-complete" | "no-flows-approved" | "budget-exhausted" | "flow-error";

export interface RegressOpts {
  readonly slug: AppSlug;
  readonly home?: string;
  readonly driver: BrowserDriver;
  readonly budgetMs?: number;
  /**
   * Multiplier on baselineDuration above which a `duration-drift` defect fires.
   * Default 1.5 (a step that runs 50% slower than baseline trips it).
   */
  readonly driftThreshold?: number;
}

export interface RegressOutcome {
  readonly runId: string;
  readonly runDir: string;
  readonly flowsRun: number;
  readonly stepsExecuted: number;
  readonly defectsFound: number;
  readonly stopReason: RegressStopReason;
  readonly elapsedMs: number;
  readonly flowRecords: readonly FlowRunRecord[];
}

interface FlowShape {
  readonly name: string;
  readonly createdAt: string;
  readonly steps: readonly FlowStep[];
  readonly baselineDuration?: number;
  readonly appliesIf?: string;
}

/**
 * Re-runs every approved flow in FlowRegistry, firing existing oracles per
 * step and emitting a `duration-drift` defect when a flow runs slower than
 * `baselineDuration * driftThreshold`.
 *
 * Regress is READ-ONLY on FlowRegistry (ISC-38). It never promotes pending
 * flows, never modifies baselineDuration, never rewrites steps.
 *
 * Selector→action routing (M6): CSS-selector-based actions route through
 * `actBySelector` (driver.eval() + buildActScript). Step.value supports
 * `{auto-*}` placeholders substituted from the test-data pool (Faker.js +
 * per-app vault YAML). Navigation steps still use `driver.open()` directly.
 */
export async function regress(opts: RegressOpts): Promise<RegressOutcome> {
  const paths = resolveVaultPaths(opts.slug, opts.home ? { home: opts.home } : undefined);
  const runId = newRunId("regress");
  const runDir = await ensureRunDir(paths, runId);

  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();
  const budgetMs = opts.budgetMs ?? 5 * 60_000;
  const driftThreshold = opts.driftThreshold ?? 1.5;

  const registry = await flowRegistryAccessor.read(paths.flowRegistry);
  const flows = registry.flows as Record<string, FlowShape>;
  const flowIds = Object.keys(flows);

  // Pull baseUrl from SiteMap so "navigate" steps without absolute URL resolve.
  const map = await siteMap.read(paths.siteMap);
  const baseUrl = map.baseUrl;

  // Test-data config — per-app curated overrides + email domain. M6 reads
  // vault/test-data.yaml at the vault root if present; absent = defaults.
  const testDataYamlPath = join(paths.root, "test-data.yaml");
  const testDataConfig: TestDataConfig = await loadTestDataConfig(testDataYamlPath);

  let stopReason: RegressStopReason = "flows-complete";
  if (flowIds.length === 0) {
    stopReason = "no-flows-approved";
  }

  const records: FlowRunRecord[] = [];
  let stepsExecuted = 0;
  let defectsFound = 0;

  outer: for (const flowId of flowIds) {
    if (Date.now() - startedAt >= budgetMs) {
      stopReason = "budget-exhausted";
      break;
    }
    const flow = flows[flowId];
    if (flow === undefined) continue;

    const flowStartedAt = Date.now();
    let flowDefects = 0;
    let stepIdx = 0;
    const flowActions: ReplayAction[] = [];
    for (const step of flow.steps) {
      stepIdx += 1;
      const stepCorrelationId = `${runId}-flow-${flowId}-step-${stepIdx}`;
      const stepStartedAt = new Date().toISOString();
      let snapshot: Snapshot | null = null;
      const stepNum = stepIdx;
      const screenshotPath = join(runDir, `${flowId}-step-${String(stepNum).padStart(3, "0")}.png`);
      const replayPath = join(runDir, `${flowId}-step-${String(stepNum).padStart(3, "0")}.replay.v1.json`);

      // Substitute {auto-*} placeholders in step.value (M6 — Faker-backed).
      const substitutedValue = substitute(step.value, {
        runId,
        selector: step.selector,
        ...(testDataConfig.curated !== undefined ? { curated: testDataConfig.curated } : {}),
        ...(testDataConfig.emailDomain !== undefined ? { emailDomain: testDataConfig.emailDomain } : {}),
      });

      let actResult: { ok: boolean; error?: string; newUrl?: string } = { ok: true };
      try {
        await opts.driver.installCapture(stepCorrelationId);
        if (step.action === "navigate") {
          const target = substitutedValue ?? step.selector;
          const absolute = resolveTargetUrl(target, baseUrl);
          await opts.driver.open(absolute, { timeoutMs: 8000, reuseTab: true });
          actResult = { ok: true, newUrl: absolute };
        } else {
          const supportedAction = step.action as SupportedAction;
          actResult = await actBySelector(opts.driver, step.selector, supportedAction, substitutedValue);
          if (!actResult.ok) {
            // Action failed — record as a step-error defect; continue to next step.
            // snapshot is still null at this point (assigned below); use baseUrl.
            const errDef = makeStepErrorDefect({
              runId,
              flowId,
              stepIdx,
              url: baseUrl,
              message: `actBySelector(${step.action} ${step.selector}) failed: ${actResult.error ?? "unknown"}`,
            });
            await defectLog.appendDefect(paths.defectLog, errDef as unknown as Record<string, unknown>);
            flowDefects += 1;
          }
        }
        await opts.driver.installCapture(stepCorrelationId);
        snapshot = await opts.driver.snapshot(screenshotPath);
        const events = await opts.driver.readCapturedEvents();
        const stepCompletedAt = new Date().toISOString();

        const stepReplayAction: ReplayAction = buildStepReplayAction({
          step,
          substitutedValue,
          actResult,
          snapshotUrl: snapshot.url,
          events,
        });

        const replay = buildReplay({
          kind: "regress-step",
          runId,
          driver: opts.driver.name,
          url: snapshot.url,
          correlationId: stepCorrelationId,
          startedAt: stepStartedAt,
          completedAt: stepCompletedAt,
          snapshot,
          events,
          actions: [stepReplayAction],
        });
        await writeReplay(replayPath, replay);
        flowActions.push(stepReplayAction);

        const action = { selector: step.selector, type: step.action };
        const found = await runOracles(
          { runId, snapshot, events, action, replayPath },
          paths.defectLog,
        );
        flowDefects += found.length;
      } catch (err) {
        if (err instanceof InterceptorNavigationError) {
          const navDefects = detectNavigationErrors({
            runId,
            url: err.url,
            message: err.message,
            replayPath,
          });
          for (const d of navDefects) {
            await defectLog.appendDefect(paths.defectLog, d as unknown as Record<string, unknown>);
            flowDefects += 1;
          }
        } else {
          // Unknown driver error during a flow step — record it as an info defect tagged
          // 'regress-step-error' so the run completes, and move to the next flow.
          const errDef: Defect = makeStepErrorDefect({
            runId,
            flowId,
            stepIdx,
            url: snapshot?.url ?? baseUrl,
            message: err instanceof Error ? err.message : String(err),
          });
          await defectLog.appendDefect(paths.defectLog, errDef as unknown as Record<string, unknown>);
          flowDefects += 1;
          stopReason = "flow-error";
          stepsExecuted += stepIdx;
          records.push(buildFlowRecord({
            flowId,
            flow,
            durationMs: Date.now() - flowStartedAt,
            stepCount: stepIdx,
            defectsFound: flowDefects,
            outcome: "failed",
            driftThreshold,
          }));
          defectsFound += flowDefects;
          break outer;
        }
      }
    }

    const flowDurationMs = Date.now() - flowStartedAt;
    const driftDefects = detectDurationDrift({
      runId,
      flow,
      flowId,
      flowDurationMs,
      driftThreshold,
      pageUrl: baseUrl,
    });
    for (const d of driftDefects) {
      await defectLog.appendDefect(paths.defectLog, d as unknown as Record<string, unknown>);
      flowDefects += 1;
    }

    stepsExecuted += flow.steps.length;
    defectsFound += flowDefects;

    const outcome: FlowOutcome = flow.baselineDuration === undefined
      ? "no-baseline"
      : driftDefects.length > 0
        ? "drifted"
        : "passed";

    records.push(buildFlowRecord({
      flowId,
      flow,
      durationMs: flowDurationMs,
      stepCount: flow.steps.length,
      defectsFound: flowDefects,
      outcome,
      driftThreshold,
    }));
  }

  const completedAtIso = new Date().toISOString();
  const elapsedMs = Date.now() - startedAt;

  const summary: RunSummary = {
    version: VAULT_SCHEMA_VERSION,
    runId,
    mode: "regress",
    appSlug: opts.slug,
    startedAt: startedAtIso,
    completedAt: completedAtIso,
    elapsedMs,
    pagesVisited: stepsExecuted,
    statesDiscovered: 0,
    defectsFound,
    stopReason,
    flowsRun: records,
  };
  await runAccessor.write(runDir, summary);

  return {
    runId,
    runDir,
    flowsRun: records.length,
    stepsExecuted,
    defectsFound,
    stopReason,
    elapsedMs,
    flowRecords: records,
  };
}

/**
 * Inline drift check (not exported as an Oracle — per BPE M5: drift takes
 * shape-different input from the OracleInput-based oracles, so generalizing
 * is premature). Returns 0 defects when no baseline, 0 when within threshold,
 * 1 when over.
 */
export function detectDurationDrift(args: {
  readonly runId: string;
  readonly flow: FlowShape;
  readonly flowId: string;
  readonly flowDurationMs: number;
  readonly driftThreshold: number;
  readonly pageUrl: string;
}): Defect[] {
  const baseline = args.flow.baselineDuration;
  if (baseline === undefined || baseline <= 0) {
    // No baseline → emit a low-severity "no-baseline" anomaly so the gap is visible.
    const def: Defect = {
      id: `defect-${args.runId}-drift-${args.flowId}`,
      version: VAULT_SCHEMA_VERSION,
      runId: args.runId,
      oracle: "no-baseline",
      severity: "low",
      timestamp: new Date().toISOString(),
      url: args.pageUrl,
      message: `Flow '${args.flow.name}' has no baselineDuration; cannot detect drift. Approve the flow with a recorded baseline.`,
    };
    return [def];
  }
  const ratio = args.flowDurationMs / baseline;
  if (ratio < args.driftThreshold) return [];
  const def: Defect = {
    id: `defect-${args.runId}-drift-${args.flowId}`,
    version: VAULT_SCHEMA_VERSION,
    runId: args.runId,
    oracle: "duration-drift",
    severity: "medium",
    timestamp: new Date().toISOString(),
    url: args.pageUrl,
    message: `Flow '${args.flow.name}' ran ${args.flowDurationMs}ms vs baseline ${baseline}ms (ratio ${ratio.toFixed(2)}× >= threshold ${args.driftThreshold}×)`,
  };
  return [def];
}

function makeStepErrorDefect(args: {
  readonly runId: string;
  readonly flowId: string;
  readonly stepIdx: number;
  readonly url: string;
  readonly message: string;
}): Defect {
  return {
    id: `defect-${args.runId}-step-error-${args.flowId}-${args.stepIdx}`,
    version: VAULT_SCHEMA_VERSION,
    runId: args.runId,
    oracle: "regress-step-error",
    severity: "high",
    timestamp: new Date().toISOString(),
    url: args.url,
    message: `Flow '${args.flowId}' step ${args.stepIdx} failed: ${args.message}`,
  };
}

function buildFlowRecord(args: {
  readonly flowId: string;
  readonly flow: FlowShape;
  readonly durationMs: number;
  readonly stepCount: number;
  readonly defectsFound: number;
  readonly outcome: FlowOutcome;
  readonly driftThreshold: number;
}): FlowRunRecord {
  const record: {
    flowId: string;
    flowName?: string;
    stepCount: number;
    durationMs: number;
    baselineDurationMs?: number;
    durationRatio?: number;
    outcome: FlowOutcome;
    defectsFound: number;
  } = {
    flowId: args.flowId,
    flowName: args.flow.name,
    stepCount: args.stepCount,
    durationMs: args.durationMs,
    outcome: args.outcome,
    defectsFound: args.defectsFound,
  };
  if (args.flow.baselineDuration !== undefined) {
    record.baselineDurationMs = args.flow.baselineDuration;
    record.durationRatio = args.durationMs / args.flow.baselineDuration;
  }
  return record as FlowRunRecord;
}

function resolveTargetUrl(target: string, baseUrl: string): string {
  try {
    return new URL(target).toString();
  } catch {
    try {
      return new URL(target, baseUrl).toString();
    } catch {
      return target;
    }
  }
}

function buildStepReplayAction(args: {
  readonly step: FlowStep;
  readonly substitutedValue: string | undefined;
  readonly actResult: { ok: boolean; error?: string; newUrl?: string };
  readonly snapshotUrl: string;
  readonly events: import("../drivers/BrowserDriver.ts").CapturedEvents;
}): ReplayAction {
  const action: {
    selector: string;
    action: "click" | "fill" | "submit" | "navigate";
    value?: string;
    urlAfter?: string;
    errorCountDelta?: number;
    warningCountDelta?: number;
    uncaughtCountDelta?: number;
    ok?: boolean;
    error?: string;
  } = {
    selector: args.step.selector,
    action: args.step.action,
    ok: args.actResult.ok,
  };
  if (args.substitutedValue !== undefined) action.value = args.substitutedValue;
  if (args.actResult.newUrl !== undefined) action.urlAfter = args.actResult.newUrl;
  else if (args.snapshotUrl !== "") action.urlAfter = args.snapshotUrl;
  // Event-count deltas: per-step capture is bookkeeping-only at M6 (events
  // pre-step would be subtracted to compute the true delta in a future
  // refinement; for now we record the post-step counts as the delta).
  if (args.events.bookkeeping.errorCount > 0) action.errorCountDelta = args.events.bookkeeping.errorCount;
  if (args.events.bookkeeping.warningCount > 0) action.warningCountDelta = args.events.bookkeeping.warningCount;
  if (args.events.bookkeeping.uncaughtCount > 0) action.uncaughtCountDelta = args.events.bookkeeping.uncaughtCount;
  if (args.actResult.error !== undefined) action.error = args.actResult.error;
  return action as ReplayAction;
}
