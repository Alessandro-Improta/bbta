// SPDX-License-Identifier: Apache-2.0

import { readFile, access } from "node:fs/promises";
import type { CapturedEvents, NetworkEntry, Snapshot } from "../drivers/BrowserDriver.ts";
import { resolveVaultPaths } from "../vault/paths.ts";
import * as defectLog from "../vault/accessors/DefectLogAccessor.ts";
import { VAULT_SCHEMA_VERSION, type AppSlug } from "../core/types.ts";

/**
 * Defects emitted by oracles. Shape matches the M1 DefectEntry JSON schema
 * exactly — accessor validates against the schema on write. Severity and
 * action.type are closed enums (per M1 schema; per Advisor "pin enums now").
 *
 * Deduplication: at M3 each occurrence emits its own defect entry. M4 will
 * introduce occurrence-record append + coalesce-on-read using the dedup-key
 * shape: oracle + normalized(message) + url + selector-of-action-if-any.
 * The shape is LOCKED at M3 (in ISA Decisions); the implementation lands at
 * M4 where the same buggy code path actually fires across multiple steps.
 */

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export type ActionType = "click" | "fill" | "submit" | "navigate" | "none";

export interface DefectAction {
  readonly selector?: string;
  readonly type?: ActionType;
}

export interface DefectEvidence {
  readonly screenshot?: string;
  readonly dom?: string;
  readonly consoleLog?: string;
  readonly networkHar?: string;
  readonly replay?: string;
}

export interface Defect {
  readonly id: string;
  readonly version: string;
  /**
   * Run that produced this defect. Optional on the type for backward-compat
   * with M3/M4 entries already on disk; M5+ writers always populate it so
   * `bbta replay` can locate Runs/<runId>/ without parsing the id substring.
   */
  readonly runId?: string;
  readonly oracle: string;
  readonly severity: Severity;
  readonly timestamp: string;
  readonly url: string;
  readonly targetUrl?: string;
  readonly message?: string;
  readonly action?: DefectAction;
  readonly evidence?: DefectEvidence;
}

export interface OracleInput {
  readonly runId: string;
  readonly snapshot: Snapshot;
  readonly events: CapturedEvents;
  readonly action?: DefectAction;
  readonly replayPath?: string;
}

export interface NavigationOracleInput {
  readonly runId: string;
  readonly url: string;
  readonly message: string;
  readonly replayPath?: string;
}

/**
 * Navigation oracle (M4 — closes M3 ticket). Fires when the driver couldn't
 * load the page (Chrome native error page, SSL failure, DNS failure, etc.).
 * Each unique URL+error message = one defect (per-oracle dedup key).
 */
export function detectNavigationErrors(input: NavigationOracleInput): Defect[] {
  const evidence: DefectEvidence | undefined = input.replayPath !== undefined
    ? { replay: input.replayPath }
    : undefined;
  const result: {
    id: string;
    version: string;
    runId: string;
    oracle: string;
    severity: Severity;
    timestamp: string;
    url: string;
    message: string;
    evidence?: DefectEvidence;
  } = {
    id: `defect-${input.runId}-nav-1`,
    version: VAULT_SCHEMA_VERSION,
    runId: input.runId,
    oracle: "navigation-error",
    severity: "high",
    timestamp: new Date().toISOString(),
    url: input.url,
    message: input.message,
  };
  if (evidence !== undefined) result.evidence = evidence;
  return [result as Defect];
}

/**
 * Console-error oracle: every error and uncaught event becomes one defect.
 * Warnings are emitted as severity=low; errors as high; uncaught as critical.
 */
export function detectConsoleErrors(input: OracleInput): Defect[] {
  const defects: Defect[] = [];
  let seq = 0;

  const baseEvidence: DefectEvidence | undefined = input.replayPath !== undefined
    ? { replay: input.replayPath }
    : undefined;

  for (const ev of input.events.errors) {
    defects.push(makeDefect({
      id: `defect-${input.runId}-console-${++seq}`,
      oracle: "console-error",
      severity: "high",
      timestamp: new Date(ev.ts).toISOString(),
      url: input.snapshot.url,
      message: ev.message,
      input,
      evidence: baseEvidence,
    }));
  }
  for (const ev of input.events.uncaught) {
    defects.push(makeDefect({
      id: `defect-${input.runId}-console-${++seq}`,
      oracle: "console-uncaught",
      severity: "critical",
      timestamp: new Date(ev.ts).toISOString(),
      url: input.snapshot.url,
      message: ev.message,
      input,
      evidence: baseEvidence,
    }));
  }
  // (Note: targetUrl unused for console defects — the page URL is the only locus.)
  return defects;
}

/**
 * Network 4xx/5xx oracle: every entry with status >= 400 becomes one defect.
 * 4xx = medium (client misuse, often intentional); 5xx = high (server fault).
 */
export function detectNetworkErrors(input: OracleInput): Defect[] {
  const defects: Defect[] = [];
  let seq = 0;
  const baseEvidence: DefectEvidence | undefined = input.replayPath !== undefined
    ? { replay: input.replayPath }
    : undefined;

  for (const entry of input.snapshot.network) {
    if (entry.status === undefined || entry.status < 400) continue;
    const severity: Severity = entry.status >= 500 ? "high" : "medium";
    defects.push(makeDefect({
      id: `defect-${input.runId}-network-${++seq}`,
      oracle: "network-error",
      severity,
      timestamp: entry.startedAt ?? new Date().toISOString(),
      // Defect.url is the PAGE where the failure was observed (must be absolute URI).
      url: input.snapshot.url,
      targetUrl: entry.url,
      message: `${entry.method} ${entry.url} → ${entry.status}`,
      input,
      evidence: baseEvidence,
    }));
  }
  return defects;
}

/** Orchestrator: run all M3 oracles and write each emitted defect. */
export async function runOracles(input: OracleInput, defectLogPath: string): Promise<Defect[]> {
  const found: Defect[] = [
    ...detectConsoleErrors(input),
    ...detectNetworkErrors(input),
  ];
  for (const d of found) {
    await defectLog.appendDefect(defectLogPath, d as unknown as Record<string, unknown>);
  }
  return found;
}

export interface ListDefectsOpts {
  readonly slug: AppSlug;
  readonly home?: string;
  readonly limit?: number;
  /** When true, return raw defects without per-oracle dedup grouping. */
  readonly raw?: boolean;
}

export interface DefectOccurrence {
  readonly timestamp: string;
  readonly url: string;
  readonly targetUrl?: string;
  readonly runId?: string;
}

export interface DefectGroup {
  readonly key: string;
  readonly oracle: string;
  readonly severity: Severity;
  readonly representative: Defect;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly occurrenceCount: number;
  readonly occurrences: readonly DefectOccurrence[];
}

/**
 * Per-oracle dedup key strategy (per IterativeDepth M4 Lens 2):
 * - console-error/uncaught: same bug fires on many pages → group by oracle + message
 * - network-error: each unique endpoint+status is distinct → include targetUrl
 * - navigation-error: each unique page is distinct → include url
 * Other oracles default to oracle+url+message (conservative).
 */
export function dedupKey(defect: Defect): string {
  const msg = normalizeMessage(defect.message ?? "");
  switch (defect.oracle) {
    case "console-error":
    case "console-uncaught":
      return `${defect.oracle}::${msg}`;
    case "network-error":
      return `${defect.oracle}::${defect.targetUrl ?? defect.url}::${msg}`;
    case "navigation-error":
      return `${defect.oracle}::${defect.url}`;
    default:
      return `${defect.oracle}::${defect.url}::${msg}`;
  }
}

function normalizeMessage(msg: string): string {
  // Strip volatile substrings (timestamps, hashed IDs, numbers) so the same
  // error variant collapses to one key. M4 ships a minimal normalizer; tune
  // per-app at M5+ via ActionPolicy.yaml.
  return msg
    .replace(/\b\d{4}-\d{2}-\d{2}T[0-9:.\-]+Z?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<hash>")
    .replace(/\b\d+\b/g, "<n>")
    .trim();
}

async function loadDefectsRaw(opts: ListDefectsOpts): Promise<Defect[]> {
  const paths = resolveVaultPaths(opts.slug, opts.home ? { home: opts.home } : undefined);
  try {
    await access(paths.defectLog);
  } catch {
    return [];
  }
  const raw = await readFile(paths.defectLog, "utf8");
  const lines = raw.split("\n").filter((l) => l.length > 0);
  const defects: Defect[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as Defect;
      defects.push(parsed);
    } catch {
      // Skip malformed lines rather than fail the listing.
    }
  }
  return defects;
}

/** Read defects from the slug's DefectLog.jsonl. Sorted newest-first. */
export async function listDefects(opts: ListDefectsOpts): Promise<Defect[]> {
  const defects = await loadDefectsRaw(opts);
  defects.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
  if (opts.limit !== undefined && opts.limit > 0) {
    return defects.slice(0, opts.limit);
  }
  return defects;
}

/**
 * Read defects grouped by dedup key. Each group has one representative defect,
 * occurrence count, and the list of where it fired. Append-only log; coalesce
 * happens at read time.
 */
export async function listDefectsGrouped(opts: ListDefectsOpts): Promise<DefectGroup[]> {
  const defects = await loadDefectsRaw(opts);
  const groups = new Map<string, DefectGroup>();

  for (const d of defects) {
    const key = dedupKey(d);
    const occurrence: DefectOccurrence = {
      timestamp: d.timestamp,
      url: d.url,
      ...(d.targetUrl !== undefined ? { targetUrl: d.targetUrl } : {}),
      ...(d.runId !== undefined ? { runId: d.runId } : {}),
    };
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, {
        key,
        oracle: d.oracle,
        severity: d.severity,
        representative: d,
        firstSeen: d.timestamp,
        lastSeen: d.timestamp,
        occurrenceCount: 1,
        occurrences: [occurrence],
      });
    } else {
      groups.set(key, {
        ...existing,
        firstSeen: d.timestamp < existing.firstSeen ? d.timestamp : existing.firstSeen,
        lastSeen: d.timestamp > existing.lastSeen ? d.timestamp : existing.lastSeen,
        occurrenceCount: existing.occurrenceCount + 1,
        occurrences: [...existing.occurrences, occurrence],
      });
    }
  }

  const result = Array.from(groups.values());
  result.sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0));
  if (opts.limit !== undefined && opts.limit > 0) {
    return result.slice(0, opts.limit);
  }
  return result;
}

// ---- internals ----

function makeDefect(args: {
  readonly id: string;
  readonly oracle: string;
  readonly severity: Severity;
  readonly timestamp: string;
  readonly url: string;
  readonly targetUrl?: string;
  readonly message: string;
  readonly input: OracleInput;
  readonly evidence: DefectEvidence | undefined;
}): Defect {
  const action = args.input.action;
  const result: {
    id: string;
    version: string;
    runId: string;
    oracle: string;
    severity: Severity;
    timestamp: string;
    url: string;
    targetUrl?: string;
    message: string;
    action?: DefectAction;
    evidence?: DefectEvidence;
  } = {
    id: args.id,
    version: VAULT_SCHEMA_VERSION,
    runId: args.input.runId,
    oracle: args.oracle,
    severity: args.severity,
    timestamp: args.timestamp,
    url: args.url,
    message: args.message,
  };
  if (args.targetUrl !== undefined) result.targetUrl = args.targetUrl;
  if (action !== undefined) result.action = action;
  if (args.evidence !== undefined) result.evidence = args.evidence;
  return result as Defect;
}
