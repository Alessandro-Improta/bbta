// SPDX-License-Identifier: Apache-2.0

/**
 * Iter 37 — focused-tab-vs-managed-tab eval-canary mismatch fix.
 *
 * Root cause (iter-36 live + iter-37 RCA): `interceptor eval` targets the
 * FOCUSED tab and has no tab-targeting flag; when the user's focused tab is
 * unmanaged (Gmail, GitHub, ...), eval returns a fast (~100ms) membership
 * error `tab N is not in the interceptor group`, which the iter-26 canary
 * misclassified as gotcha #2 degradation (whose true signature is a 15s
 * TIMEOUT) and routed to RELOAD guidance — a false DEGRADED that forced the
 * `--no-doctor` blanket bypass in iter-36.
 *
 * Empirical wall (iter-37 live probes): the ENTIRE interceptor action surface
 * (eval / read / state / tab switch) gates on the focused tab being managed —
 * `tab switch` errors naming the CURRENT tab when it is unmanaged, so the
 * handoff's "fall back to an existing managed tab" design is impossible at
 * this layer. The only implementable fallback is a temporary managed probe
 * tab: `tab new <url>` (works regardless of focus, and the fresh tab is
 * managed + focused) → eval → `tab close` → best-effort focus restore.
 *
 * Two independent fixes (RCA cause #1 probe/target mismatch, cause #2
 * error-string misclassification):
 *   1. classifyEvalValue — membership error becomes a DISTINCT verdict
 *      (`unmanagedFocus`), never conflated with wrong-value or timeout.
 *   2. probe-tab fallback — runDoctor verifies extension health via the
 *      temporary probe tab when (and only when) eval reports unmanagedFocus.
 *
 * Anti-surface: unmanagedFocus must NEVER route RELOAD guidance (the
 * extension is not known-degraded); the probe must NEVER fire on eval ok or
 * eval timeout (timeout on a managed focused tab IS gotcha #2 — probing
 * would mask it behind a confusing double-timeout, per Advisor).
 */

import { describe, expect, test } from "bun:test";
import {
  runDoctor,
  classifyEvalValue,
  runProbeTabSequence,
  HEALTHY,
  DEGRADED,
  type CanaryFn,
  type TabsCanaryFn,
  type ProbeTabCanaryFn,
  type ProbeTabSteps,
} from "../../src/health/doctor.ts";

const tabsOk: TabsCanaryFn = async () => ({
  kind: "ok",
  managedCount: 1,
  totalCount: 4,
  durationMs: 30,
});

/** The literal error shape interceptor emits on an unmanaged focused tab (live-captured iter-36 + iter-37). */
const MEMBERSHIP_ERROR =
  "error: tab 1646022305 is not in the interceptor group — use 'interceptor tab new' to create managed tabs";

const unmanagedFocusCanary: CanaryFn = async () => ({
  kind: "unmanagedFocus",
  value: MEMBERSHIP_ERROR,
  durationMs: 103,
});

describe("classifyEvalValue — membership error is a distinct verdict (ISC-352)", () => {
  test("'2' classifies as ok", () => {
    expect(classifyEvalValue("2")).toBe("ok");
  });

  test("membership error string classifies as unmanagedFocus", () => {
    expect(classifyEvalValue(MEMBERSHIP_ERROR)).toBe("unmanagedFocus");
  });

  test("other wrong values classify as wrongValue (not unmanagedFocus)", () => {
    expect(classifyEvalValue("3")).toBe("wrongValue");
    expect(classifyEvalValue("")).toBe("wrongValue");
    expect(classifyEvalValue("error: timeout: no response for 'evaluate' after 15s.")).toBe("wrongValue");
  });

  test("incidental occurrence of the phrase inside a non-error value does NOT classify as unmanagedFocus", () => {
    // Defensive: classification requires the error: prefix, not just the phrase.
    expect(classifyEvalValue("the docs say is not in the interceptor group sometimes")).toBe("wrongValue");
  });
});

describe("runDoctor — unmanagedFocus + probe pass → HEALTHY (ISC-354, the iter-36 false-DEGRADED scenario)", () => {
  test("probe returning '2' passes the eval check and overall HEALTHY with managed tabs present", async () => {
    let probeCalls = 0;
    const probe: ProbeTabCanaryFn = async () => {
      probeCalls += 1;
      return { kind: "ok", value: "2", durationMs: 1200 };
    };
    const report = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: probe,
    });
    expect(report.code).toBe(HEALTHY);
    expect(probeCalls).toBe(1);
    const evalCheck = report.checks.find((c) => c.name === "interceptor-eval-canary");
    expect(evalCheck?.status).toBe("pass");
    expect(evalCheck?.detail).toContain("probe tab");
    expect(evalCheck?.detail).toContain("not managed");
  });
});

describe("runDoctor — unmanagedFocus + probe timeout → DEGRADED with RELOAD (ISC-355)", () => {
  test("eval hang on a freshly-created managed probe tab is the gotcha #2 heuristic", async () => {
    const probe: ProbeTabCanaryFn = async () => ({ kind: "timeout", durationMs: 6400 });
    const report = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: probe,
    });
    expect(report.code).toBe(DEGRADED);
    const evalCheck = report.checks.find((c) => c.name === "interceptor-eval-canary");
    expect(evalCheck?.status).toBe("fail");
    expect(report.guidance).toContain("chrome://extensions");
  });

  test("probe returning a wrong value on the managed probe tab also routes RELOAD", async () => {
    const probe: ProbeTabCanaryFn = async () => ({ kind: "ok", value: "banana", durationMs: 900 });
    const report = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: probe,
    });
    expect(report.code).toBe(DEGRADED);
    expect(report.guidance).toContain("chrome://extensions");
  });
});

describe("runDoctor — unmanagedFocus + probe unavailable → accurate non-RELOAD verdict (ISC-356, ISC-357)", () => {
  test("probe tabNewFail → DEGRADED with 'could not verify' guidance, NOT reload (ISC-356)", async () => {
    const probe: ProbeTabCanaryFn = async () => ({
      kind: "tabNewFail",
      detail: "tab_new failed: daemon not reachable",
      durationMs: 200,
    });
    const report = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: probe,
    });
    expect(report.code).toBe(DEGRADED);
    const evalCheck = report.checks.find((c) => c.name === "interceptor-eval-canary");
    expect(evalCheck?.status).toBe("fail");
    expect(evalCheck?.detail).toContain("not managed");
    expect(report.guidance).not.toContain("chrome://extensions");
    expect(report.guidance.toLowerCase()).toContain("not interceptor-managed");
  });

  test("probe throwing → same non-RELOAD handling as tabNewFail", async () => {
    const probe: ProbeTabCanaryFn = async () => {
      throw new Error("spawn exploded");
    };
    const report = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: probe,
    });
    expect(report.code).toBe(DEGRADED);
    expect(report.guidance).not.toContain("chrome://extensions");
  });

  test("probe fn absent (opt-out) → DEGRADED with unverified-focus guidance, NOT reload (ISC-357)", async () => {
    const report = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
    });
    expect(report.code).toBe(DEGRADED);
    const evalCheck = report.checks.find((c) => c.name === "interceptor-eval-canary");
    expect(evalCheck?.status).toBe("fail");
    expect(evalCheck?.detail).toContain("not managed");
    expect(report.guidance).not.toContain("chrome://extensions");
    expect(report.guidance.toLowerCase()).toContain("not interceptor-managed");
  });
});

describe("runDoctor — Anti: probe never fires outside unmanagedFocus (ISC-358)", () => {
  test("eval ok → probe NOT invoked", async () => {
    let probeCalls = 0;
    const probe: ProbeTabCanaryFn = async () => {
      probeCalls += 1;
      return { kind: "ok", value: "2", durationMs: 1000 };
    };
    const evalOk: CanaryFn = async () => ({ kind: "ok", value: "2", durationMs: 50 });
    const report = await runDoctor({
      canaryFn: evalOk,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: probe,
    });
    expect(report.code).toBe(HEALTHY);
    expect(probeCalls).toBe(0);
  });

  test("eval timeout (true gotcha #2 on a managed focused tab) → probe NOT invoked, RELOAD direct", async () => {
    let probeCalls = 0;
    const probe: ProbeTabCanaryFn = async () => {
      probeCalls += 1;
      return { kind: "ok", value: "2", durationMs: 1000 };
    };
    const evalTimeout: CanaryFn = async () => ({ kind: "timeout", durationMs: 3000 });
    const report = await runDoctor({
      canaryFn: evalTimeout,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: probe,
    });
    expect(report.code).toBe(DEGRADED);
    expect(probeCalls).toBe(0);
    expect(report.guidance).toContain("chrome://extensions");
  });
});

describe("runDoctor — Anti: unmanagedFocus never routes RELOAD without probe evidence (ISC-359)", () => {
  test("guidance matrix: only timeout-shaped evidence may produce RELOAD", async () => {
    // unmanagedFocus + tabNewFail → not RELOAD
    const r1 = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: async () => ({ kind: "tabNewFail", detail: "x", durationMs: 10 }),
    });
    // unmanagedFocus + absent → not RELOAD
    const r2 = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
    });
    // unmanagedFocus + probe ok → HEALTHY, no failure guidance at all
    const r3 = await runDoctor({
      canaryFn: unmanagedFocusCanary,
      tabsCanaryFn: tabsOk,
      interceptorPresent: true,
      probeTabCanaryFn: async () => ({ kind: "ok", value: "2", durationMs: 800 }),
    });
    expect(r1.guidance).not.toContain("chrome://extensions");
    expect(r2.guidance).not.toContain("chrome://extensions");
    expect(r3.code).toBe(HEALTHY);
  });
});

describe("runProbeTabSequence — guaranteed cleanup on every exit branch (ISC-360)", () => {
  const mkSteps = (overrides: Partial<ProbeTabSteps>): { steps: ProbeTabSteps; calls: string[] } => {
    const calls: string[] = [];
    const steps: ProbeTabSteps = {
      listActiveTabId: async () => {
        calls.push("listActiveTabId");
        return 111;
      },
      tabNew: async () => {
        calls.push("tabNew");
        return { ok: true, detail: "" };
      },
      evalOnce: async () => {
        calls.push("evalOnce");
        return { kind: "ok", value: "2", durationMs: 50 };
      },
      tabClose: async () => {
        calls.push("tabClose");
      },
      tabSwitch: async (id: number) => {
        calls.push(`tabSwitch:${id}`);
      },
      sleep: async () => {
        calls.push("sleep");
      },
      ...overrides,
    };
    return { steps, calls };
  };

  test("success path: tabNew → eval ok → tabClose → restore switch attempted", async () => {
    const { steps, calls } = mkSteps({});
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("ok");
    expect(calls).toContain("tabClose");
    expect(calls).toContain("tabSwitch:111");
    expect(calls.indexOf("tabClose")).toBeGreaterThan(calls.indexOf("evalOnce"));
  });

  test("eval hang path: retries exhausted → timeout kind, tabClose STILL fires", async () => {
    const { steps, calls } = mkSteps({
      evalOnce: async () => ({ kind: "timeout", durationMs: 3000 }),
    });
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("timeout");
    expect(calls).toContain("tabClose");
  });

  test("eval throw path: tabClose STILL fires, result is timeout-shaped not a propagated throw", async () => {
    const { steps, calls } = mkSteps({
      evalOnce: async () => {
        throw new Error("eval exploded");
      },
    });
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("timeout");
    expect(calls).toContain("tabClose");
  });

  test("tabNew failure: short-circuits to tabNewFail, no tabClose (nothing to clean), no eval", async () => {
    const { steps, calls } = mkSteps({
      tabNew: async () => ({ ok: false, detail: "daemon unreachable" }),
    });
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("tabNewFail");
    expect(calls).not.toContain("evalOnce");
    expect(calls).not.toContain("tabClose");
  });

  test("focus-restore failure is swallowed (best-effort) — result still ok (ISC-360 restore clause)", async () => {
    const { steps } = mkSteps({
      tabSwitch: async () => {
        throw new Error("tab 111 is not in the interceptor group");
      },
    });
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("ok");
  });

  test("tabClose failure is swallowed — eval verdict still returned", async () => {
    const { steps } = mkSteps({
      tabClose: async () => {
        throw new Error("close failed");
      },
    });
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("ok");
  });

  test("eval retries exhausted on wrong values → ok kind with last value, cleanup still fires (Advisor pre-complete gap)", async () => {
    const { steps, calls } = mkSteps({
      evalOnce: async () => ({ kind: "ok", value: "error: Cannot access contents of url", durationMs: 40 }),
    });
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(result.value).toContain("Cannot access");
    expect(calls).toContain("tabClose");
    expect(calls).toContain("tabSwitch:111");
  });

  test("eval retry: membership error during page-load settles into '2' on a later attempt", async () => {
    let attempt = 0;
    const { steps } = mkSteps({
      evalOnce: async () => {
        attempt += 1;
        if (attempt < 3) {
          return { kind: "ok", value: "error: Cannot access contents of url", durationMs: 40 };
        }
        return { kind: "ok", value: "2", durationMs: 45 };
      },
    });
    const result = await runProbeTabSequence(steps);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") expect(result.value).toBe("2");
    expect(attempt).toBe(3);
  });
});
