// SPDX-License-Identifier: Apache-2.0

/**
 * Cross-cutting types used by multiple subsystems.
 * Kept tight; grows only as more than one module needs the same shape.
 */

export type AppSlug = string;

export interface VaultPaths {
  readonly root: string;
  readonly siteMap: string;
  readonly flowRegistry: string;
  readonly actionPolicy: string;
  readonly defectLog: string;
  readonly vaultVersion: string;
  readonly runs: string;
  readonly defects: string;
  readonly baselines: string;
}

export type StateHash = string;

export interface FlowStep {
  readonly selector: string;
  readonly action: "click" | "fill" | "submit" | "navigate";
  readonly value?: string;
  readonly expected?: string;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export type RunMode = "probe" | "explore" | "regress";

export type FlowOutcome = "passed" | "drifted" | "failed" | "no-baseline";

export interface FlowRunRecord {
  readonly flowId: string;
  readonly flowName?: string;
  readonly stepCount: number;
  readonly durationMs: number;
  readonly baselineDurationMs?: number;
  readonly durationRatio?: number;
  readonly outcome: FlowOutcome;
  readonly defectsFound: number;
}

export interface RunSummary {
  readonly version: string;
  readonly runId: string;
  readonly mode: RunMode;
  readonly appSlug: AppSlug;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly elapsedMs?: number;
  readonly pagesVisited: number;
  readonly statesDiscovered: number;
  readonly priorStateCount?: number;
  readonly novelDelta?: number;
  readonly novelStateRate?: number;
  readonly defectsFound: number;
  /**
   * Total interactive elements observed across all pages visited this run,
   * deduplicated by elementIdentifier(). M8+ optional field; pre-M8 vault
   * entries do not have it and remain valid.
   */
  readonly interactiveElementsDiscovered?: number;
  /**
   * Distinct interactive elements whose exercise attempt outcome === 'ok'
   * this run, deduped by elementIdentifier(). M8 iter 12+ optional field;
   * pre-iter-12 vault entries do not have it. NOTE (Advisor caveat 3):
   * this is ATTEMPTED-exercise — the act path returned ok — not observed-
   * effect coverage. Iter 13+ adds a meaningfulExerciseRatio alongside.
   */
  readonly interactiveElementsExercised?: number;
  readonly stopReason?: string;
  readonly flowsRun?: readonly FlowRunRecord[];
}

export const VAULT_SCHEMA_VERSION = "1.0.0" as const;

/** Replay schema bumped to 1.1.0 at M6 (additive actions[] array). v1.0 entries remain valid. */
export const REPLAY_SCHEMA_VERSION = "1.1.0" as const;

/**
 * Thin per-action record on a Replay (M6, v1.1). Per-step snapshots live in
 * separate replay artifacts on disk; this array is the trail of what was
 * attempted, not a duplicate of what was observed.
 */
export interface ReplayAction {
  readonly selector: string;
  readonly action: "click" | "fill" | "submit" | "navigate";
  readonly value?: string;
  readonly urlAfter?: string;
  readonly errorCountDelta?: number;
  readonly warningCountDelta?: number;
  readonly uncaughtCountDelta?: number;
  readonly ok?: boolean;
  readonly error?: string;
}
