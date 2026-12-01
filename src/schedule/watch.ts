// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 38 — the watch pass: the scheduled unit of "periodic explore +
 * alert-on-nonzero-findings" (iter-38 handoff obligation #1).
 *
 * Pipeline: doctor preflight → auth probe → explore → inconsistency(--emit
 * semantics) → classify → alert on non-ok → append WatchLog line (always).
 *
 * All deps are injected so the classification matrix is hermetically testable;
 * bin/bbta.ts wires the live implementations (InterceptorDriver, runDoctor,
 * explore, detectInconsistency+emit, platform notifier, vault WatchLog).
 *
 * Auth-expiry guard rationale (iter-35 diagnosis): an expired staging session
 * surfaces as a login form (password input) on the entry state. Exploring it
 * anyway would pollute the vault with login-wall states and emit misleading
 * 401 defects — so the probe runs BEFORE explore and short-circuits with a
 * distinct kind + a re-sign-in alert instead.
 */

import type { Notifier, WatchAlert } from "../notify/Notifier.ts";

export type WatchKind = "ok" | "findings" | "auth-expired" | "doctor-fail" | "explore-error";

/**
 * Exit-code policy, total over WatchKind. 0/1 mirror `bbta explore` semantics
 * (0 clean, 1 defects); 2 matches the project-wide "operational error" code;
 * 3/4 are watch-specific preconditions so a scheduler log can distinguish
 * "app broken" from "session expired" from "tooling degraded" at a glance.
 */
export const WATCH_EXIT_CODES: Readonly<Record<WatchKind, number>> = {
  ok: 0,
  findings: 1,
  "explore-error": 2,
  "auth-expired": 3,
  "doctor-fail": 4,
};

/**
 * Kinds EXEMPT from alert-on-transition suppression: a human-action-required
 * call-to-action must re-fire every pass until acted on. `auth-expired` means
 * "only a human can sign in past the login wall" — reCAPTCHA/MFA/SSO are
 * adversarial-by-design, so bbta cannot self-heal the session. Deduping the
 * repeat is exactly the silent auth-rot failure (R3): the operator never learns
 * they must log in. Logging dedupes; the call-to-action does not.
 */
export const ALWAYS_NOTIFY_KINDS: ReadonlySet<WatchKind> = new Set<WatchKind>(["auth-expired"]);

export interface WatchDoctorResult {
  readonly healthy: boolean;
  readonly code: number;
  readonly detail: string;
}

export interface WatchAuthProbeResult {
  readonly authenticated: boolean;
  readonly reason?: string;
}

export interface WatchExploreResult {
  readonly runId: string;
  readonly defectsFound: number;
  readonly pagesVisited: number;
  readonly statesDiscovered: number;
  readonly elapsedMs: number;
}

export interface WatchInconsistencyResult {
  readonly defectWorthy: number;
  readonly emitted: number;
}

/** One JSONL line in the vault's WatchLog — the persisted report (sign-off: "some sort of persisted report"). */
export interface WatchLogEntry {
  readonly timestamp: string;
  readonly slug: string;
  readonly kind: WatchKind;
  readonly findingsTotal: number;
  readonly exploreRunId: string | null;
  readonly alerted: boolean;
  readonly elapsedMs: number;
  readonly detail: string;
  /**
   * iter-38 Advisor gap #2 (alert fatigue): true when a non-ok outcome was
   * NOT alerted because its failure signature (kind + detail) matches the
   * previous WatchLog entry — notify on state TRANSITION, log on state.
   * A recurring auth-expired must not train the user to ignore the channel.
   */
  readonly suppressed?: boolean;
}

export interface WatchDeps {
  readonly doctorFn: () => Promise<WatchDoctorResult>;
  readonly authProbeFn: (slug: string) => Promise<WatchAuthProbeResult>;
  readonly exploreFn: (slug: string) => Promise<WatchExploreResult>;
  readonly inconsistencyFn: (slug: string) => Promise<WatchInconsistencyResult>;
  /** null = no channel on this platform; the run still completes + reports. */
  readonly notifier: Notifier | null;
  readonly appendReportFn: (entry: WatchLogEntry) => Promise<void>;
  /**
   * Previous WatchLog entry, for alert-on-transition suppression. Optional and
   * best-effort: absent dep, null return, or a throw all mean "no previous
   * state known" → alert fires (never suppress on missing evidence).
   */
  readonly lastEntryFn?: () => Promise<WatchLogEntry | null>;
  /** Injected clock — keeps WatchLog timestamps deterministic under test. */
  readonly now?: () => Date;
}

export interface WatchResult {
  readonly kind: WatchKind;
  readonly slug: string;
  readonly findingsTotal: number;
  readonly explore: WatchExploreResult | null;
  readonly inconsistency: WatchInconsistencyResult | null;
  readonly alerted: boolean;
  readonly notifyError?: string;
  /** True when a non-ok outcome was deliberately not alerted (unchanged signature). */
  readonly suppressed?: boolean;
  readonly detail: string;
  readonly elapsedMs: number;
}

interface Classification {
  readonly kind: WatchKind;
  readonly detail: string;
  readonly findingsTotal: number;
  readonly explore: WatchExploreResult | null;
  readonly inconsistency: WatchInconsistencyResult | null;
}

async function classify(slug: string, deps: WatchDeps): Promise<Classification> {
  const doctor = await deps.doctorFn();
  if (!doctor.healthy) {
    return { kind: "doctor-fail", detail: doctor.detail, findingsTotal: 0, explore: null, inconsistency: null };
  }

  const auth = await deps.authProbeFn(slug);
  if (!auth.authenticated) {
    return {
      kind: "auth-expired",
      detail:
        `Action needed — sign in to ${slug} so bbta can keep testing. Its session expired and ` +
        `bbta can't get past the login wall on its own (the site blocks automated logins by design). ` +
        `Sign in once in the browser bbta drives, then the next run resumes automatically.`,
      findingsTotal: 0,
      explore: null,
      inconsistency: null,
    };
  }

  let explore: WatchExploreResult;
  try {
    explore = await deps.exploreFn(slug);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "explore-error", detail: msg, findingsTotal: 0, explore: null, inconsistency: null };
  }

  const inconsistency = await deps.inconsistencyFn(slug);
  const findingsTotal = explore.defectsFound + inconsistency.defectWorthy;
  if (findingsTotal > 0) {
    return {
      kind: "findings",
      detail: `${findingsTotal} defect-worthy finding(s) (${explore.defectsFound} explore + ${inconsistency.defectWorthy} inconsistency) — run \`bbta defects ${slug}\``,
      findingsTotal,
      explore,
      inconsistency,
    };
  }
  return {
    kind: "ok",
    detail: `clean pass — ${explore.pagesVisited} pages, ${explore.statesDiscovered} states, 0 findings`,
    findingsTotal: 0,
    explore,
    inconsistency,
  };
}

/**
 * Run one watch pass. Total over its inputs: explore errors classify (never
 * propagate), alert delivery is best-effort, and the WatchLog append is
 * best-effort — neither failure mode masks the run verdict.
 */
export async function runWatch(slug: string, deps: WatchDeps): Promise<WatchResult> {
  const startedAt = (deps.now?.() ?? new Date()).getTime();
  const c = await classify(slug, deps);
  const elapsedMs = (deps.now?.() ?? new Date()).getTime() - startedAt;

  // Alert-on-transition: suppress when the failure signature (kind + detail)
  // equals the previous entry's. New findings change the detail string (counts
  // are embedded), so they re-alert; an unchanged standing condition logs only.
  let suppressed = false;
  if (c.kind !== "ok" && !ALWAYS_NOTIFY_KINDS.has(c.kind) && deps.lastEntryFn !== undefined) {
    try {
      const prev = await deps.lastEntryFn();
      if (prev !== null && prev.kind === c.kind && prev.detail === c.detail) {
        suppressed = true;
      }
    } catch {
      // No previous state known — never suppress on missing evidence.
    }
  }

  let alerted = false;
  let notifyError: string | undefined;
  if (c.kind !== "ok" && !suppressed && deps.notifier !== null) {
    const alert: WatchAlert = {
      slug,
      kind: c.kind,
      title: `bbta: ${slug}`,
      body: c.detail,
      timestamp: (deps.now?.() ?? new Date()).toISOString(),
    };
    const sent = await deps.notifier.notify(alert);
    alerted = sent.ok;
    if (!sent.ok) notifyError = sent.error;
  }

  const entry: WatchLogEntry = {
    timestamp: (deps.now?.() ?? new Date()).toISOString(),
    slug,
    kind: c.kind,
    findingsTotal: c.findingsTotal,
    exploreRunId: c.explore?.runId ?? null,
    alerted,
    elapsedMs,
    detail: c.detail,
    ...(suppressed ? { suppressed: true } : {}),
  };
  try {
    await deps.appendReportFn(entry);
  } catch {
    // Best-effort: a full disk must not turn a clean pass into a crash. The
    // scheduler's StandardErrorPath still captures stderr if the default
    // append impl logged before throwing.
  }

  const result: WatchResult = {
    kind: c.kind,
    slug,
    findingsTotal: c.findingsTotal,
    explore: c.explore,
    inconsistency: c.inconsistency,
    alerted,
    ...(notifyError !== undefined ? { notifyError } : {}),
    ...(suppressed ? { suppressed: true } : {}),
    detail: c.detail,
    elapsedMs,
  };
  return result;
}
