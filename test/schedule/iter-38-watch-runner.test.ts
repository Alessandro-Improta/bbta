// SPDX-License-Identifier: Apache-2.0

// M8 iter 38 — `runWatch` orchestration (handoff #1: scheduled explore + alert).
//
// The watch pass is the scheduled unit: doctor preflight → auth probe → explore
// → inconsistency --emit → classify → alert-on-nonzero → append WatchLog line.
// All deps injected; this suite is the classification matrix. Live wiring is
// verified in iter-38's live CLI close (see ISA verification block).

import { describe, expect, test } from "bun:test";
import {
  runWatch,
  WATCH_EXIT_CODES,
  type WatchDeps,
  type WatchKind,
  type WatchLogEntry,
} from "../../src/schedule/watch.ts";
import type { NotifyResult, WatchAlert } from "../../src/notify/Notifier.ts";

interface Recorder {
  readonly alerts: WatchAlert[];
  readonly reportLines: WatchLogEntry[];
  readonly exploreCalls: number[];
}

function makeDeps(overrides?: Partial<WatchDeps>): { deps: WatchDeps; rec: Recorder } {
  const rec: Recorder = { alerts: [], reportLines: [], exploreCalls: [] };
  const deps: WatchDeps = {
    doctorFn: async () => ({ healthy: true, code: 0, detail: "HEALTHY" }),
    authProbeFn: async () => ({ authenticated: true }),
    exploreFn: async () => {
      rec.exploreCalls.push(1);
      return { runId: "explore-r1", defectsFound: 0, pagesVisited: 3, statesDiscovered: 3, elapsedMs: 1200 };
    },
    inconsistencyFn: async () => ({ defectWorthy: 0, emitted: 0 }),
    notifier: {
      name: "fake",
      notify: async (a: WatchAlert): Promise<NotifyResult> => {
        rec.alerts.push(a);
        return { ok: true };
      },
    },
    appendReportFn: async (entry) => {
      rec.reportLines.push(entry);
    },
    now: () => new Date("2026-06-02T03:00:00.000Z"),
    ...overrides,
  };
  return { deps, rec };
}

describe("iter-38 runWatch classification matrix", () => {
  test("doctor unhealthy → kind doctor-fail, explore NOT called, alert fired", async () => {
    const { deps, rec } = makeDeps({
      doctorFn: async () => ({ healthy: false, code: 2, detail: "DEGRADED: eval canary timeout" }),
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("doctor-fail");
    expect(rec.exploreCalls.length).toBe(0);
    expect(rec.alerts.length).toBe(1);
    expect(rec.alerts[0]?.body ?? "").toContain("DEGRADED");
  });

  test("auth probe unauthenticated → kind auth-expired, explore NOT called, alert names re-sign-in", async () => {
    const { deps, rec } = makeDeps({
      authProbeFn: async () => ({ authenticated: false, reason: "password input on entry state" }),
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("auth-expired");
    expect(rec.exploreCalls.length).toBe(0);
    expect(rec.alerts.length).toBe(1);
    expect(rec.alerts[0]?.body ?? "").toContain("sign in");
  });

  test("explore throws → kind explore-error, alert carries the error message", async () => {
    const { deps, rec } = makeDeps({
      exploreFn: async () => {
        throw new Error("interceptor eval timed out");
      },
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("explore-error");
    expect(rec.alerts.length).toBe(1);
    expect(rec.alerts[0]?.body ?? "").toContain("interceptor eval timed out");
  });

  test("zero findings → kind ok, NO alert fired (anti: silence on healthy runs)", async () => {
    const { deps, rec } = makeDeps();
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("ok");
    expect(result.findingsTotal).toBe(0);
    expect(rec.alerts.length).toBe(0);
  });

  test("explore defects + inconsistency defect-worthy sum into findingsTotal; exactly ONE alert", async () => {
    const { deps, rec } = makeDeps({
      exploreFn: async () => ({ runId: "explore-r2", defectsFound: 2, pagesVisited: 5, statesDiscovered: 4, elapsedMs: 900 }),
      inconsistencyFn: async () => ({ defectWorthy: 1, emitted: 1 }),
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("findings");
    expect(result.findingsTotal).toBe(3);
    expect(rec.alerts.length).toBe(1);
    expect(rec.alerts[0]?.body ?? "").toContain("3");
  });
});

describe("iter-38 runWatch report append", () => {
  test("WatchLog entry appended on EVERY outcome kind (5-cell matrix)", async () => {
    const cells: { overrides: Partial<WatchDeps>; expectKind: WatchKind }[] = [
      { overrides: {}, expectKind: "ok" },
      {
        overrides: { exploreFn: async () => ({ runId: "r", defectsFound: 1, pagesVisited: 1, statesDiscovered: 1, elapsedMs: 5 }) },
        expectKind: "findings",
      },
      { overrides: { doctorFn: async () => ({ healthy: false, code: 2, detail: "x" }) }, expectKind: "doctor-fail" },
      { overrides: { authProbeFn: async () => ({ authenticated: false }) }, expectKind: "auth-expired" },
      {
        overrides: {
          exploreFn: async () => {
            throw new Error("x");
          },
        },
        expectKind: "explore-error",
      },
    ];
    for (const cell of cells) {
      const { deps, rec } = makeDeps(cell.overrides);
      await runWatch("demo-staging", deps);
      expect(rec.reportLines.length).toBe(1);
      expect(rec.reportLines[0]?.kind).toBe(cell.expectKind);
      expect(rec.reportLines[0]?.slug).toBe("demo-staging");
      expect(typeof rec.reportLines[0]?.elapsedMs).toBe("number");
      expect(rec.reportLines[0]?.timestamp).toBe("2026-06-02T03:00:00.000Z");
    }
  });

  test("notifier failure is swallowed — kind preserved, alerted=false, run does not throw", async () => {
    const { deps } = makeDeps({
      exploreFn: async () => ({ runId: "r", defectsFound: 1, pagesVisited: 1, statesDiscovered: 1, elapsedMs: 5 }),
      notifier: {
        name: "broken",
        notify: async () => ({ ok: false, error: "osascript exit 1" }),
      },
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("findings");
    expect(result.alerted).toBe(false);
    expect(result.notifyError ?? "").toContain("osascript exit 1");
  });

  test("null notifier (unsupported platform) → run completes, alerted=false, report still appended", async () => {
    const { deps, rec } = makeDeps({
      notifier: null,
      exploreFn: async () => ({ runId: "r", defectsFound: 1, pagesVisited: 1, statesDiscovered: 1, elapsedMs: 5 }),
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("findings");
    expect(result.alerted).toBe(false);
    expect(rec.reportLines.length).toBe(1);
  });

  test("appendReportFn failure does not mask the run result (best-effort report)", async () => {
    const { deps } = makeDeps({
      appendReportFn: async () => {
        throw new Error("disk full");
      },
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("ok");
  });
});

describe("iter-38 alert-on-transition suppression (Advisor gap #2: alert fatigue)", () => {
  const authExpiredOverrides: Partial<WatchDeps> = {
    authProbeFn: async () => ({ authenticated: false, reason: "password input on entry state" }),
  };

  test("same failure signature as previous WatchLog entry → alert SUPPRESSED, logged with suppressed=true (generic standing-condition: doctor-fail)", async () => {
    const detail = "DEGRADED: eval canary timeout";
    const { deps, rec } = makeDeps({
      doctorFn: async () => ({ healthy: false, code: 4, detail }),
      lastEntryFn: async () => ({
        timestamp: "2026-06-01T03:00:00.000Z",
        slug: "demo-staging",
        kind: "doctor-fail",
        findingsTotal: 0,
        exploreRunId: null,
        alerted: true,
        elapsedMs: 1000,
        detail,
      }),
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("doctor-fail");
    expect(rec.alerts.length).toBe(0);
    expect(result.alerted).toBe(false);
    expect(rec.reportLines[0]?.suppressed).toBe(true);
  });

  test("auth-expired is EXEMPT from suppression — the login call-to-action re-fires every run even on an identical previous signature (anti: silent auth-rot R3)", async () => {
    // Capture the exact detail this run produces, with no previous entry.
    const first = makeDeps({ ...authExpiredOverrides });
    const r1 = await runWatch("demo-staging", first.deps);
    expect(r1.kind).toBe("auth-expired");

    // Second pass: the previous entry is an IDENTICAL auth-expired (same kind + same
    // detail). Generic transition-suppression WOULD silence this — but a "log in"
    // call-to-action must keep pinging until acted on, so the alert still fires.
    const second = makeDeps({
      ...authExpiredOverrides,
      lastEntryFn: async () => ({
        timestamp: "2026-06-01T03:00:00.000Z",
        slug: "demo-staging",
        kind: "auth-expired",
        findingsTotal: 0,
        exploreRunId: null,
        alerted: true,
        elapsedMs: 1000,
        detail: r1.detail,
      }),
    });
    const r2 = await runWatch("demo-staging", second.deps);
    expect(r2.kind).toBe("auth-expired");
    expect(second.rec.alerts.length).toBe(1);
    expect(r2.alerted).toBe(true);
    expect(r2.suppressed).toBeUndefined();
    expect(second.rec.alerts[0]?.body ?? "").toContain("sign in");
  });

  test("DIFFERENT failure signature from previous entry → alert fires (newly-failing notifies)", async () => {
    const { deps, rec } = makeDeps({
      ...authExpiredOverrides,
      lastEntryFn: async () => ({
        timestamp: "2026-06-01T03:00:00.000Z",
        slug: "demo-staging",
        kind: "ok",
        findingsTotal: 0,
        exploreRunId: "r0",
        alerted: false,
        elapsedMs: 1000,
        detail: "clean pass — 3 pages, 3 states, 0 findings",
      }),
    });
    const result = await runWatch("demo-staging", deps);
    expect(rec.alerts.length).toBe(1);
    expect(result.alerted).toBe(true);
  });

  test("no previous entry (first run) → alert fires", async () => {
    const { deps, rec } = makeDeps({
      ...authExpiredOverrides,
      lastEntryFn: async () => null,
    });
    await runWatch("demo-staging", deps);
    expect(rec.alerts.length).toBe(1);
  });

  test("findings with a CHANGED count → new signature → alert fires (standing findings with identical detail suppress)", async () => {
    const { deps, rec } = makeDeps({
      exploreFn: async () => ({ runId: "r2", defectsFound: 2, pagesVisited: 5, statesDiscovered: 4, elapsedMs: 900 }),
      inconsistencyFn: async () => ({ defectWorthy: 1, emitted: 1 }),
      lastEntryFn: async () => ({
        timestamp: "2026-06-01T03:00:00.000Z",
        slug: "demo-staging",
        kind: "findings",
        findingsTotal: 1,
        exploreRunId: "r1",
        alerted: true,
        elapsedMs: 800,
        detail: "1 defect-worthy finding(s) (1 explore + 0 inconsistency) — run `bbta defects demo-staging`",
      }),
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.findingsTotal).toBe(3);
    expect(rec.alerts.length).toBe(1);
  });

  test("lastEntryFn throwing is best-effort: treated as no-previous, alert fires, run completes", async () => {
    const { deps, rec } = makeDeps({
      ...authExpiredOverrides,
      lastEntryFn: async () => {
        throw new Error("corrupt WatchLog line");
      },
    });
    const result = await runWatch("demo-staging", deps);
    expect(result.kind).toBe("auth-expired");
    expect(rec.alerts.length).toBe(1);
  });
});

describe("iter-38 WATCH_EXIT_CODES", () => {
  test("exit-code map is total over the kind enum and collision-free on semantics", () => {
    expect(WATCH_EXIT_CODES["ok"]).toBe(0);
    expect(WATCH_EXIT_CODES["findings"]).toBe(1);
    expect(WATCH_EXIT_CODES["explore-error"]).toBe(2);
    expect(WATCH_EXIT_CODES["auth-expired"]).toBe(3);
    expect(WATCH_EXIT_CODES["doctor-fail"]).toBe(4);
  });
});
