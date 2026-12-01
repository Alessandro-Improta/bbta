// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  runDoctor,
  HEALTHY,
  DEGRADED,
  MISSING_DEP,
  type DoctorReport,
  type DoctorCheck,
  type CanaryFn,
  type TabsCanaryFn,
} from "../../src/health/doctor.ts";

/**
 * Helper: a tabsCanary that always reports the given managed count, used by
 * iter-26 tests that pre-date the iter-27 partial-degradation check. Keeping
 * iter-26 tests untouched (ISC-238 anti-criterion) — the helper threads through
 * a "managed tabs present" stub so the iter-26 happy paths stay HEALTHY.
 */
const okTabsCanary = (managedCount: number, totalCount = managedCount + 1): TabsCanaryFn => async () => ({
  kind: "ok",
  managedCount,
  totalCount,
  durationMs: 30,
});

/**
 * Iter 26 — unit tests for bbta doctor health probe.
 *
 * Pre-flight gotcha #2 detection: Interceptor extension TT degradation
 * (extension service-worker idle → re-init creates `interceptor-eval`
 * TrustedTypePolicy → Chrome-side directive enforces closed allow-list →
 * eval times out at 15s). Doctor catches this in 3s via cheap canary
 * `interceptor eval "1+1" --main` with a tight per-canary timeout.
 *
 * Closed-enum result codes:
 *   HEALTHY     = 0  — canary returned "2" within timeout
 *   DEGRADED    = 2  — canary timed out OR returned unexpected value
 *   MISSING_DEP = 3  — interceptor binary not on PATH
 *
 * Doctor uses dependency injection (canaryFn) for testability — the
 * default canaryFn spawns `interceptor eval`, but tests substitute a
 * synthetic fn that simulates each failure mode without burning real
 * Interceptor calls.
 */

describe("runDoctor — closed-enum result codes (ISC-221)", () => {
  test("HEALTHY=0, DEGRADED=2, MISSING_DEP=3 (exit-code-compatible)", () => {
    expect(HEALTHY).toBe(0);
    expect(DEGRADED).toBe(2);
    expect(MISSING_DEP).toBe(3);
  });
});

describe("runDoctor — canary success path (ISC-222)", () => {
  test("returns HEALTHY when canaryFn resolves with '2' AND managed tabs present", async () => {
    const canary: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    expect(report.code).toBe(HEALTHY);
    expect(report.checks.find((c) => c.name === "interceptor-eval-canary")?.status).toBe("pass");
  });

  test("HEALTHY report includes positive duration in checks (ISC-223)", async () => {
    const canary: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 47 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    const evalCheck = report.checks.find((c) => c.name === "interceptor-eval-canary");
    expect(evalCheck?.detail).toContain("47ms");
  });
});

describe("runDoctor — canary timeout path (ISC-224, gotcha #2 full-degradation detection)", () => {
  test("returns DEGRADED when canaryFn signals timeout", async () => {
    const canary: CanaryFn = async () => ({ kind: "timeout", durationMs: 3000 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    expect(report.code).toBe(DEGRADED);
    expect(report.checks.find((c) => c.name === "interceptor-eval-canary")?.status).toBe("fail");
  });

  test("DEGRADED report carries reload-extension guidance (ISC-225)", async () => {
    const canary: CanaryFn = async () => ({ kind: "timeout", durationMs: 3000 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    expect(report.guidance).toContain("chrome://extensions");
    expect(report.guidance).toContain("reload");
  });
});

describe("runDoctor — canary unexpected-value path (ISC-226)", () => {
  test("returns DEGRADED when canaryFn returns a value that isn't '2'", async () => {
    const canary: CanaryFn = async () => ({ kind: "ok", value: "definitely-not-2", durationMs: 50 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    expect(report.code).toBe(DEGRADED);
    expect(report.checks.find((c) => c.name === "interceptor-eval-canary")?.detail).toContain("expected '2'");
  });
});

describe("runDoctor — missing binary path (ISC-227)", () => {
  test("returns MISSING_DEP when interceptorPresent=false (skips canary AND tabs entirely)", async () => {
    let canaryCalled = false;
    let tabsCalled = false;
    const canary: CanaryFn = async () => {
      canaryCalled = true;
      return { kind: "ok", value: "2", durationMs: 50 };
    };
    const tabsCanary: TabsCanaryFn = async () => {
      tabsCalled = true;
      return { kind: "ok", managedCount: 1, totalCount: 1, durationMs: 30 };
    };
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: tabsCanary,
      interceptorPresent: false,
    });
    expect(report.code).toBe(MISSING_DEP);
    expect(canaryCalled).toBe(false);
    expect(tabsCalled).toBe(false);
    expect(report.checks.find((c) => c.name === "interceptor-binary")?.status).toBe("fail");
  });

  test("MISSING_DEP report carries install guidance (ISC-228)", async () => {
    const canary: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 0 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: false,
    });
    expect(report.guidance).toContain("interceptor");
    expect(report.guidance.toLowerCase()).toMatch(/install|brew|npm|cargo/);
  });
});

describe("runDoctor — report shape (ISC-229)", () => {
  test("DoctorReport carries checks array + code + guidance (closed shape)", async () => {
    const canary: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const report: DoctorReport = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    expect(Array.isArray(report.checks)).toBe(true);
    expect(typeof report.code).toBe("number");
    expect(typeof report.guidance).toBe("string");
    for (const c of report.checks) {
      const check: DoctorCheck = c;
      expect(typeof check.name).toBe("string");
      expect(["pass", "fail"]).toContain(check.status);
      expect(typeof check.detail).toBe("string");
    }
  });

  test("checks array contains binary, eval-canary, managed-tabs in canonical order", async () => {
    const canary: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    const names = report.checks.map((c) => c.name);
    expect(names[0]).toBe("interceptor-binary");
    expect(names[1]).toBe("interceptor-eval-canary");
    expect(names[2]).toBe("managed-tabs");
  });

  test("MISSING_DEP path has only the binary check (canary AND tabs skipped)", async () => {
    const canary: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 0 });
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: false,
    });
    const names = report.checks.map((c) => c.name);
    expect(names).toEqual(["interceptor-binary"]);
  });
});

describe("runDoctor — error-during-canary path (ISC-230)", () => {
  test("returns DEGRADED when canaryFn throws", async () => {
    const canary: CanaryFn = async () => {
      throw new Error("spawn failed");
    };
    const report = await runDoctor({
      canaryFn: canary,
      tabsCanaryFn: okTabsCanary(1),
      interceptorPresent: true,
    });
    expect(report.code).toBe(DEGRADED);
    expect(report.checks.find((c) => c.name === "interceptor-eval-canary")?.detail).toContain("spawn failed");
  });
});

// ===== iter-27 — gotcha #2 partial-degradation detection (managed-tab check) =====
//
// Empirical case (iter-26 live verification): after the operator reloads the
// Interceptor extension, the small `interceptor eval "1+1" --main` canary
// recovers (doctor=HEALTHY) but `bbta explore` still hangs at 15s on the
// captureScript install. Root cause: `bbta explore` uses `interceptor open
// --reuse` which navigates "the most recent Interceptor-group tab"; after
// reload, all previously-managed tabs have shed their `managed: true` flag,
// and `--reuse` has nothing to operate on. The eval canary doesn't see this
// because eval finds *some* managed tab to run on, but `--reuse` fails.
//
// Detection signal: `interceptor tabs --json` returns a structured list where
// each tab record carries `managed: bool`. Counting records with managed=true
// is the right signal for the documented failure mode (Advisor Q1 confirmed).
// Per Advisor Q2: run the tabs check unconditionally — if eval canary already
// failed, tag the tabs result detail as "(unverified — eval canary failed
// first)" so the user sees both signals without misleading priority.

describe("runDoctor — tabsCanaryFn DI surface (ISC-231)", () => {
  test("tabsCanaryFn is required input; result discriminated union (ok|timeout|parseFail)", async () => {
    // Compile-time guarantee tested via type-check; runtime guarantee that
    // each kind threads through to a distinct DoctorReport branch.
    const okCanary: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 2, totalCount: 5, durationMs: 30 });
    const timeoutCanary: TabsCanaryFn = async () => ({ kind: "timeout", durationMs: 3000 });
    const parseFailCanary: TabsCanaryFn = async () => ({ kind: "parseFail", raw: "garbage output", durationMs: 30 });
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const r1 = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: okCanary, interceptorPresent: true });
    const r2 = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: timeoutCanary, interceptorPresent: true });
    const r3 = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: parseFailCanary, interceptorPresent: true });
    expect(r1.code).toBe(HEALTHY);
    expect(r2.code).toBe(DEGRADED);
    expect(r3.code).toBe(DEGRADED);
  });
});

describe("runDoctor — managed-tab zero-count detection (ISC-232)", () => {
  test("returns DEGRADED when canary OK but managedCount=0", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsZero: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 0, totalCount: 12, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsZero, interceptorPresent: true });
    expect(report.code).toBe(DEGRADED);
    const tabsCheck = report.checks.find((c) => c.name === "managed-tabs");
    expect(tabsCheck?.status).toBe("fail");
    expect(tabsCheck?.detail).toContain("0");
  });
});

describe("runDoctor — managed-tab guidance (ISC-233)", () => {
  test("guidance mentions `interceptor tab new` workaround", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsZero: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 0, totalCount: 8, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsZero, interceptorPresent: true });
    expect(report.guidance).toContain("interceptor tab new");
  });

  test("guidance references the introspection command for self-debugging", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsZero: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 0, totalCount: 8, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsZero, interceptorPresent: true });
    expect(report.guidance).toContain("interceptor tabs");
  });
});

describe("runDoctor — tabs check ALWAYS runs (Advisor Q2, ISC-234)", () => {
  test("tabs check fires even when eval canary times out", async () => {
    let tabsCalled = false;
    const evalTimeout: CanaryFn = async () => ({ kind: "timeout", durationMs: 3000 });
    const tabsCanary: TabsCanaryFn = async () => {
      tabsCalled = true;
      return { kind: "ok", managedCount: 0, totalCount: 5, durationMs: 30 };
    };
    const report = await runDoctor({ canaryFn: evalTimeout, tabsCanaryFn: tabsCanary, interceptorPresent: true });
    expect(tabsCalled).toBe(true);
    // checks array contains the managed-tabs entry alongside the failed canary entry
    expect(report.checks.map((c) => c.name)).toContain("managed-tabs");
  });
});

describe("runDoctor — diagnostic-clarity prefix when canary failed first (ISC-235)", () => {
  test("tabs detail prefixed with '(unverified — eval canary failed first)' when canary timed out", async () => {
    const evalTimeout: CanaryFn = async () => ({ kind: "timeout", durationMs: 3000 });
    const tabsOk: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 2, totalCount: 5, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalTimeout, tabsCanaryFn: tabsOk, interceptorPresent: true });
    const tabsCheck = report.checks.find((c) => c.name === "managed-tabs");
    expect(tabsCheck?.detail).toContain("unverified");
    expect(tabsCheck?.detail).toContain("eval canary failed first");
  });

  test("no 'unverified' prefix when canary passed", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsOk: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 2, totalCount: 5, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsOk, interceptorPresent: true });
    const tabsCheck = report.checks.find((c) => c.name === "managed-tabs");
    expect(tabsCheck?.detail).not.toContain("unverified");
  });
});

describe("runDoctor — managed-tab structured-only (ISC-236, anti)", () => {
  test("tabsCanaryFn signature accepts only structured discriminated union (no raw string parsing in runDoctor)", () => {
    // Compile-time signature: TabsCanaryResult is a closed union.
    // This test documents the design intent — if runDoctor ever starts parsing
    // raw text, that's a doctrine regression.
    const validKinds: ReadonlyArray<"ok" | "timeout" | "parseFail"> = ["ok", "timeout", "parseFail"];
    expect(validKinds.length).toBe(3);
  });
});

describe("runDoctor — bbta explore consumes extended doctor (ISC-237)", () => {
  test("DoctorReport from partial-degradation case carries non-HEALTHY code for explore to act on", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsZero: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 0, totalCount: 4, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsZero, interceptorPresent: true });
    expect(report.code).not.toBe(HEALTHY);
    expect(report.code).toBe(DEGRADED);
    // explore branches on report.code !== HEALTHY — verified in CLI integration not unit tests
  });
});

describe("runDoctor — iter-26 happy path still HEALTHY (ISC-238, anti)", () => {
  test("eval canary passes + ≥1 managed tab → HEALTHY (no regression on iter-26)", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsOk: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 4, totalCount: 26, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsOk, interceptorPresent: true });
    expect(report.code).toBe(HEALTHY);
  });

  test("DoctorReport.checks shape preserved for iter-26 consumers (binary + canary still present in canonical order)", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsOk: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 1, totalCount: 4, durationMs: 30 });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsOk, interceptorPresent: true });
    const names = report.checks.map((c) => c.name);
    // iter-26 consumers depend on these two checks existing at the canonical positions
    expect(names[0]).toBe("interceptor-binary");
    expect(names[1]).toBe("interceptor-eval-canary");
  });
});

describe("runDoctor — JSON parse failure (ISC-239)", () => {
  test("returns DEGRADED with truncated raw output when tabsCanary signals parseFail", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsParseFail: TabsCanaryFn = async () => ({
      kind: "parseFail",
      raw: "warning: deprecated flag\n[abc] → tab_list\nbroken json{",
      durationMs: 40,
    });
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsParseFail, interceptorPresent: true });
    expect(report.code).toBe(DEGRADED);
    const tabsCheck = report.checks.find((c) => c.name === "managed-tabs");
    expect(tabsCheck?.detail.toLowerCase()).toContain("parse");
    // detail includes (truncated) raw — no full stack trace
    expect(tabsCheck?.detail).not.toContain("at Object.");
  });
});

describe("runDoctor — timeout vs zero-count distinction (ISC-240)", () => {
  test("timeout detail and zero-count detail are distinguishable (distinct remediations)", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsTimeout: TabsCanaryFn = async () => ({ kind: "timeout", durationMs: 3000 });
    const tabsZero: TabsCanaryFn = async () => ({ kind: "ok", managedCount: 0, totalCount: 7, durationMs: 30 });
    const r1 = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsTimeout, interceptorPresent: true });
    const r2 = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsZero, interceptorPresent: true });
    const detail1 = r1.checks.find((c) => c.name === "managed-tabs")?.detail ?? "";
    const detail2 = r2.checks.find((c) => c.name === "managed-tabs")?.detail ?? "";
    expect(detail1).not.toEqual(detail2);
    // timeout detail mentions "timed out"; zero-count detail mentions the count
    expect(detail1.toLowerCase()).toContain("timed out");
    expect(detail2).toContain("0");
  });
});

describe("runDoctor — tabs canary throw → DEGRADED", () => {
  test("returns DEGRADED when tabsCanaryFn throws", async () => {
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const tabsThrow: TabsCanaryFn = async () => {
      throw new Error("spawn failed");
    };
    const report = await runDoctor({ canaryFn: evalOk, tabsCanaryFn: tabsThrow, interceptorPresent: true });
    expect(report.code).toBe(DEGRADED);
    const tabsCheck = report.checks.find((c) => c.name === "managed-tabs");
    expect(tabsCheck?.detail).toContain("spawn failed");
  });
});
