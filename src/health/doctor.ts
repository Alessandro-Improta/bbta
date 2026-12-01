// SPDX-License-Identifier: Apache-2.0

/**
 * `bbta doctor` health probe.
 *
 * Two-canary structure:
 *   1. eval canary (iter-26) — `interceptor eval "1+1" --main` with 3s
 *      ceiling, catches gotcha #2 FULL-degradation (Chrome-side directive
 *      enforces closed allow-list on `interceptor-eval` TrustedTypePolicy,
 *      all evals time out at 15s).
 *   2. tabs canary (iter-27) — `interceptor tabs --json` counts records
 *      with `managed: true`, catches gotcha #2 PARTIAL-degradation
 *      (after extension reload the eval canary recovers but no managed
 *      tab exists for `interceptor open --reuse` to navigate, so
 *      captureScript install hangs).
 *
 * Both canaries run unconditionally (per Advisor Q2 iter-27 review): if the
 * eval canary fails first, the tabs canary result is tagged "(unverified —
 * eval canary failed first)" so the operator sees both signals without
 * misleading priority. The exception is when the `interceptor` binary itself
 * is missing — then both canaries are skipped (no point asking about tabs).
 *
 * Surfaces two ways:
 *   1. `bbta doctor` standalone CLI command — runs all checks, prints
 *      readable report, exits with the closed-enum code.
 *   2. Auto-pre-flight at the top of `bbta explore` — runs doctor; on
 *      DEGRADED, prints guidance and exits BEFORE burning a 15s captureScript
 *      install. Opt-out via `--no-doctor` flag for offline-mock testing.
 *
 * Dependency injection (canaryFn, tabsCanaryFn) for testability: production
 * code spawns the real Interceptor CLI; tests substitute synthetic fns that
 * simulate each failure mode without burning real Interceptor calls.
 *
 * Closed-enum result codes (exit-code-compatible):
 *   HEALTHY     = 0  — canary returned "2" within timeout AND ≥1 managed tab
 *   DEGRADED    = 2  — any canary timed out / returned unexpected value /
 *                      reported zero managed tabs / failed to parse
 *   MISSING_DEP = 3  — interceptor binary not on PATH
 *
 * Reason for separate exit codes: CI scripts can branch (`if [ $? -eq 2 ]`
 * means "reload extension or run `interceptor tab new <url>` and retry";
 * `$? -eq 3` means "install interceptor"; non-zero anything else is
 * unexpected and should escalate).
 *
 * Known blind spot (Advisor Q3 iter-27): `interceptor tabs --json` reflects
 * the daemon's view of the Chrome tab registry. A stale managed-tab entry
 * (browser closed it via X button before the daemon noticed) will produce
 * managedCount > 0 here but still fail at `--reuse` time. Acceptable at iter
 * 27 because the live-browser-state introspection surface doesn't exist
 * today; iter-28+ candidate.
 */

import { spawn } from "node:child_process";

export const HEALTHY = 0 as const;
export const DEGRADED = 2 as const;
export const MISSING_DEP = 3 as const;

export type DoctorCode = typeof HEALTHY | typeof DEGRADED | typeof MISSING_DEP;

export interface DoctorCheck {
  readonly name: string;
  readonly status: "pass" | "fail";
  readonly detail: string;
}

export interface DoctorReport {
  readonly code: DoctorCode;
  readonly checks: readonly DoctorCheck[];
  readonly guidance: string;
}

/**
 * Result shape returned by the eval canary. Discriminated union so callers
 * can distinguish "eval succeeded with a value" from "eval timed out" without
 * threading exceptions through happy-path code.
 *
 * `unmanagedFocus` (iter-37): `interceptor eval` has no tab-targeting flag
 * and implicitly targets the FOCUSED tab. When that tab is not in the
 * interceptor group, eval returns a fast (~100ms) membership error — which
 * is structurally distinct from gotcha #2 degradation (signature: 15s
 * TIMEOUT). Conflating them produced iter-36's false DEGRADED + wrong
 * RELOAD guidance while the extension was healthy.
 */
export type CanaryResult =
  | { readonly kind: "ok"; readonly value: string; readonly durationMs: number }
  | { readonly kind: "timeout"; readonly durationMs: number }
  | { readonly kind: "unmanagedFocus"; readonly value: string; readonly durationMs: number };

export type CanaryFn = () => Promise<CanaryResult>;

/**
 * Classify a raw eval canary value (iter-37, RCA cause #2 fix).
 *
 * The membership error is pinned to the literal text interceptor emits
 * (live-captured iter-36 + iter-37): `error: tab <id> is not in the
 * interceptor group — use 'interceptor tab new' to create managed tabs`.
 * Classification requires BOTH the `error:` prefix AND the phrase, so an
 * incidental occurrence of the phrase inside ordinary eval output cannot
 * false-positive. If interceptor ever rewords this message, classification
 * degrades safely to `wrongValue` (the pre-iter-37 behavior).
 */
export function classifyEvalValue(value: string): "ok" | "unmanagedFocus" | "wrongValue" {
  if (value === "2") return "ok";
  if (value.startsWith("error:") && value.includes("is not in the interceptor group")) {
    return "unmanagedFocus";
  }
  return "wrongValue";
}

/**
 * Result shape returned by the tabs canary. Closed discriminated union — no
 * raw string parsing in runDoctor (ISC-236 anti). `parseFail` carries the
 * raw stdout (truncated by the canary impl) so runDoctor can surface it
 * without re-running the spawn.
 */
export type TabsCanaryResult =
  | {
      readonly kind: "ok";
      readonly managedCount: number;
      readonly totalCount: number;
      readonly durationMs: number;
    }
  | { readonly kind: "timeout"; readonly durationMs: number }
  | { readonly kind: "parseFail"; readonly raw: string; readonly durationMs: number };

export type TabsCanaryFn = () => Promise<TabsCanaryResult>;

/**
 * Result shape returned by the probe-tab canary (iter-37).
 *
 * `tabNewFail` is distinct from `timeout` on purpose (Advisor gap #3): a
 * failure to CREATE the probe tab means the probe is unavailable — it says
 * nothing about gotcha #2, so it must never route RELOAD guidance. Only an
 * eval that starts and then hangs on a successfully-created managed tab is
 * gotcha-#2-shaped.
 */
export type ProbeTabCanaryResult =
  | { readonly kind: "ok"; readonly value: string; readonly durationMs: number }
  | { readonly kind: "timeout"; readonly durationMs: number }
  | { readonly kind: "tabNewFail"; readonly detail: string; readonly durationMs: number };

export type ProbeTabCanaryFn = () => Promise<ProbeTabCanaryResult>;

/**
 * Injectable steps for the probe-tab sequence (iter-37). DI seam mirrors
 * canaryFn/tabsCanaryFn: production wires spawn-backed steps; tests inject
 * synthetic ones to cover every exit branch without real Interceptor calls.
 */
export interface ProbeTabSteps {
  /** Record the originally-active tab id for best-effort focus restore. Null when undeterminable. */
  readonly listActiveTabId: () => Promise<number | null>;
  /** Create the managed probe tab. `tabId` is parsed from output when available. */
  readonly tabNew: () => Promise<{ readonly ok: boolean; readonly detail: string; readonly tabId?: number }>;
  /** Single eval attempt against the (now focused + managed) probe tab. */
  readonly evalOnce: () => Promise<CanaryResult>;
  /** Close the probe tab. Errors are swallowed by the sequence (cleanup is best-effort but always attempted). */
  readonly tabClose: (tabId?: number) => Promise<void>;
  /** Switch focus back to the originally-active tab. Best-effort — gated by interceptor when the current tab is unmanaged. */
  readonly tabSwitch: (tabId: number) => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface DoctorOptions {
  readonly canaryFn: CanaryFn;
  readonly tabsCanaryFn: TabsCanaryFn;
  readonly interceptorPresent: boolean;
  /**
   * iter-37: opportunistic probe-tab fallback, invoked ONLY when the eval
   * canary reports `unmanagedFocus`. Absent (e.g. `--no-probe-tab`) the
   * unmanaged-focus condition is reported as unverified — never as RELOAD.
   */
  readonly probeTabCanaryFn?: ProbeTabCanaryFn;
}

const RELOAD_GUIDANCE =
  "Interceptor extension is degraded (gotcha #2 — TrustedTypePolicy block on the interceptor-eval policy). Reload the extension via chrome://extensions/ (Remove + re-add, OR the reload icon if it's still listed). Then re-run.";

const NO_MANAGED_TAB_GUIDANCE =
  "No Interceptor-managed tabs in current window — `bbta explore` uses `interceptor open --reuse` which needs at least one managed tab to navigate. Run `interceptor tab new <url>` to create one (introspect with `interceptor tabs --json` to see managed flags), then re-run.";

const INSTALL_GUIDANCE =
  "The `interceptor` binary is not on PATH. Install via `brew install interceptor` (macOS) or follow the project README at github.com/danielmiessler/interceptor. Then re-run.";

const UNVERIFIED_FOCUS_GUIDANCE =
  "The focused Chrome tab is not Interceptor-managed, so the eval canary could not verify extension health — Interceptor itself may be healthy (this is NOT the gotcha #2 reload signature). Focus an Interceptor-managed tab (`interceptor tabs --json` to list), create one via `interceptor tab new <url>`, or re-run with the probe-tab fallback enabled (it is the default; you may have passed --no-probe-tab). Note: if the probe ran, a temporary tab may have briefly taken focus; restore is best-effort. Then re-run.";

/**
 * Probe URL for the temporary managed tab (iter-37). example.com over the
 * app's base URL deliberately (Advisor (c)): neutral, fast, no auth-redirect
 * fragility, no app-side state mutation on unattended off-hours runs. The
 * extension cannot eval on about:blank ("Cannot access contents" — verified
 * live), so a real http(s) page is required. Offline caveat: if example.com
 * is unreachable the probe eval retries exhaust and report a wrong-value /
 * timeout — the detail string names the probe mechanism so the operator can
 * diagnose.
 */
const PROBE_TAB_URL = "https://example.com";

const HEALTHY_GUIDANCE = "All checks passed. Interceptor is responsive and bbta can proceed.";

const TABS_RAW_TRUNCATE = 200;

/**
 * Default canary: spawns `interceptor eval "1+1" --main` with a 3s ceiling.
 * Returns a discriminated CanaryResult.
 *
 * The 3s ceiling is deliberately shorter than Interceptor's own 15s default
 * — gotcha #2's signature is the eval hanging on the extension side, not on
 * binary-startup or daemon connect. If 3s passes without output, we're in
 * the gotcha #2 regime and should fail fast.
 */
/**
 * Single spawn of `interceptor eval "1+1" --main` with a 3s ceiling. Shared
 * by defaultCanary and the probe-tab steps (iter-37 refactor — same probe,
 * two surfaces). stderr is merged into the value extraction because
 * interceptor emits its error lines on stderr.
 */
const spawnEvalOnce = async (): Promise<CanaryResult> => {
  const startedAt = Date.now();
  return new Promise<CanaryResult>((resolve) => {
    let resolved = false;
    const finish = (r: CanaryResult): void => {
      if (resolved) return;
      resolved = true;
      resolve(r);
    };
    const child = spawn("interceptor", ["eval", "1+1", "--main"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* child may already be dead */
      }
      finish({ kind: "timeout", durationMs: Date.now() - startedAt });
    }, 3000);
    child.on("close", () => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      // Interceptor prints a request id line ("[abc] → evaluate") then the value.
      // Extract the last non-empty line as the canary value.
      const lines = trimmed.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
      const value = lines[lines.length - 1] ?? "";
      finish({ kind: "ok", value, durationMs: Date.now() - startedAt });
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish({ kind: "timeout", durationMs: Date.now() - startedAt });
    });
  });
};

export const defaultCanary: CanaryFn = async () => {
  const result = await spawnEvalOnce();
  if (result.kind !== "ok") return result;
  // iter-37: route the raw value through the classifier so the membership
  // error becomes a distinct verdict instead of a generic wrong-value.
  if (classifyEvalValue(result.value) === "unmanagedFocus") {
    return { kind: "unmanagedFocus", value: result.value, durationMs: result.durationMs };
  }
  return result;
};

/**
 * Default tabs canary: spawns `interceptor tabs --json` with a 3s ceiling,
 * parses the structured result, returns managed/total counts.
 *
 * Interceptor's tabs --json output prefaces the JSON with a request-id line
 * (`[abc] → tab_list`); the parser strips that and feeds the rest to
 * JSON.parse. Failed parse returns a `parseFail` result with the raw output
 * truncated so runDoctor can surface it without re-spawning.
 */
export const defaultTabsCanary: TabsCanaryFn = async () => {
  const startedAt = Date.now();
  return new Promise<TabsCanaryResult>((resolve) => {
    let resolved = false;
    const finish = (r: TabsCanaryResult): void => {
      if (resolved) return;
      resolved = true;
      resolve(r);
    };
    const child = spawn("interceptor", ["tabs", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* child may already be dead */
      }
      finish({ kind: "timeout", durationMs: Date.now() - startedAt });
    }, 3000);
    child.on("close", () => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const truncate = (s: string): string =>
        s.length > TABS_RAW_TRUNCATE ? `${s.slice(0, TABS_RAW_TRUNCATE)}…` : s;
      // Strip the request-id preamble line ("[abc] → tab_list") that
      // Interceptor prints before the JSON body. The JSON body starts at
      // the first '{' or '[' character.
      const jsonStart = stdout.search(/[{[]/);
      if (jsonStart < 0) {
        finish({ kind: "parseFail", raw: truncate(stdout), durationMs });
        return;
      }
      const jsonText = stdout.slice(jsonStart);
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        finish({ kind: "parseFail", raw: truncate(stdout), durationMs });
        return;
      }
      // Structural guard: expect `{ success, data: TabRecord[] }` shape.
      const root = parsed as { readonly success?: unknown; readonly data?: unknown };
      const data = root.data;
      if (!Array.isArray(data)) {
        finish({ kind: "parseFail", raw: truncate(stdout), durationMs });
        return;
      }
      let managedCount = 0;
      for (const entry of data) {
        const tab = entry as { readonly managed?: unknown };
        if (tab.managed === true) managedCount += 1;
      }
      finish({ kind: "ok", managedCount, totalCount: data.length, durationMs });
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish({ kind: "timeout", durationMs: Date.now() - startedAt });
    });
  });
};

/**
 * Probe-tab sequence (iter-37): verify extension eval health via a temporary
 * managed tab when the focused tab is unmanaged.
 *
 * Why this mechanism: the ENTIRE interceptor action surface (eval / read /
 * state / `tab switch`) gates on the focused tab being managed — verified
 * live iter-37 (`tab switch <managedId>` errors naming the CURRENT unmanaged
 * tab). So "fall back to an existing managed tab" is impossible at this
 * layer; `tab new` is the only entry point that works regardless of focus,
 * and the fresh tab is both managed and focused — exactly the surface the
 * eval canary needs.
 *
 * Budget heuristic (Advisor gap #2, documented deliberately): each eval
 * attempt has a 3s ceiling and wrong-value retries are capped at 3 attempts
 * (~7s worst case) — SHORTER than gotcha #2's 15s signature. A fresh managed
 * tab either answers fast or is stuck heading into gotcha #2, so a hang
 * within the probe budget is treated as the gotcha #2 heuristic without
 * waiting out the full 15s. A HANG (timeout/throw) aborts retries
 * immediately — it is decisive; only fast wrong values (page still loading)
 * are retried.
 *
 * Cleanup guarantee (Advisor gap #1): once `tabNew` succeeds, `tabClose` is
 * attempted on EVERY exit branch (success, hang, throw) in a finally block —
 * off-hours scheduled runs (iter-38 consumer) must not leak one managed tab
 * per run. Focus restore via `tabSwitch` is best-effort with all errors
 * swallowed: post-close focus may land on an unmanaged tab, from which
 * `tab switch` is gated (empirical constraint above).
 */
export async function runProbeTabSequence(steps: ProbeTabSteps): Promise<ProbeTabCanaryResult> {
  const startedAt = Date.now();
  let originalActiveTabId: number | null = null;
  try {
    originalActiveTabId = await steps.listActiveTabId();
  } catch {
    originalActiveTabId = null; // restore becomes a no-op; probe still proceeds
  }

  let created: { readonly ok: boolean; readonly detail: string; readonly tabId?: number };
  try {
    created = await steps.tabNew();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: "tabNewFail", detail: `tab new threw: ${msg}`, durationMs: Date.now() - startedAt };
  }
  if (!created.ok) {
    return { kind: "tabNewFail", detail: created.detail, durationMs: Date.now() - startedAt };
  }

  const MAX_EVAL_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 700;
  const RESTORE_SETTLE_MS = 500;
  let outcome: ProbeTabCanaryResult | null = null;
  try {
    let lastValue = "";
    for (let attempt = 1; attempt <= MAX_EVAL_ATTEMPTS; attempt += 1) {
      let evalResult: CanaryResult;
      try {
        evalResult = await steps.evalOnce();
      } catch {
        // A throw is hang-shaped (spawn-level failure mid-probe), not a
        // retryable page-load race — abort retries, report timeout kind.
        outcome = { kind: "timeout", durationMs: Date.now() - startedAt };
        break;
      }
      if (evalResult.kind === "timeout") {
        // Decisive: a hang on a fresh managed tab is the gotcha #2 heuristic.
        outcome = { kind: "timeout", durationMs: Date.now() - startedAt };
        break;
      }
      lastValue = evalResult.value;
      if (evalResult.value === "2") {
        outcome = { kind: "ok", value: "2", durationMs: Date.now() - startedAt };
        break;
      }
      // Fast wrong value — usually the probe page still loading. Retry.
      if (attempt < MAX_EVAL_ATTEMPTS) await steps.sleep(RETRY_DELAY_MS);
    }
    if (outcome === null) {
      outcome = { kind: "ok", value: lastValue, durationMs: Date.now() - startedAt };
    }
  } finally {
    // Cleanup guarantee: tabNew succeeded, so close is ALWAYS attempted.
    try {
      await steps.tabClose(created.tabId);
    } catch {
      /* best-effort — a leaked probe tab is logged by the next doctor run's totals */
    }
    if (originalActiveTabId !== null) {
      try {
        // Settle before restoring: the close CLI exits before Chrome finishes
        // its own close-triggered focus shift, which would otherwise land
        // AFTER our switch and override it (live-reproduced iter-37).
        await steps.sleep(RESTORE_SETTLE_MS);
        await steps.tabSwitch(originalActiveTabId);
      } catch {
        /* best-effort — switch is gated when post-close focus lands unmanaged */
      }
    }
  }
  return outcome;
}

/** Spawn helper for probe steps: run an interceptor subcommand, capture stdout+stderr, 3s ceiling. */
const spawnInterceptor = async (
  args: readonly string[],
): Promise<{ readonly exitCode: number | null; readonly output: string }> => {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (exitCode: number | null, output: string): void => {
      if (resolved) return;
      resolved = true;
      resolve({ exitCode, output });
    };
    const child = spawn("interceptor", [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
      finish(null, output);
    }, 3000);
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code, output);
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(null, output);
    });
  });
};

/**
 * Default probe-tab canary: spawn-backed ProbeTabSteps wired into
 * runProbeTabSequence. Production counterpart of the test-injected steps.
 */
export const defaultProbeTabCanary: ProbeTabCanaryFn = async () => {
  const steps: ProbeTabSteps = {
    listActiveTabId: async () => {
      const { output } = await spawnInterceptor(["tabs", "--json"]);
      // spawnInterceptor merges stderr, where interceptor prints its
      // request-id preamble ("[abc] → tab_list") — so anchor on the payload
      // OBJECT start '{' only; a '[' match would grab the preamble and make
      // JSON.parse throw (live-caught iter-37: silently nulled the restore).
      const jsonStart = output.indexOf("{");
      if (jsonStart < 0) return null;
      try {
        const root = JSON.parse(output.slice(jsonStart)) as { readonly data?: unknown };
        if (!Array.isArray(root.data)) return null;
        for (const entry of root.data) {
          const tab = entry as { readonly id?: unknown; readonly active?: unknown };
          if (tab.active === true && typeof tab.id === "number") return tab.id;
        }
        return null;
      } catch {
        return null;
      }
    },
    tabNew: async () => {
      const { exitCode, output } = await spawnInterceptor(["tab", "new", PROBE_TAB_URL]);
      if (exitCode !== 0) {
        return { ok: false, detail: `tab new exited ${exitCode ?? "timeout"}: ${output.slice(0, TABS_RAW_TRUNCATE)}` };
      }
      // tab_create payload field is `tabId` (live-verified iter-37). Closing
      // by id matters: a bare `tab close` targets the focused tab, which may
      // have shifted mid-probe.
      const idMatch = output.match(/"tabId"\s*:\s*(\d+)/);
      if (idMatch?.[1] !== undefined) {
        return { ok: true, detail: "", tabId: Number(idMatch[1]) };
      }
      return { ok: true, detail: "" };
    },
    evalOnce: spawnEvalOnce,
    tabClose: async (tabId?: number) => {
      await spawnInterceptor(tabId !== undefined ? ["tab", "close", String(tabId)] : ["tab", "close"]);
    },
    tabSwitch: async (tabId: number) => {
      await spawnInterceptor(["tab", "switch", String(tabId)]);
    },
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
  };
  return runProbeTabSequence(steps);
};

/**
 * Run the doctor checks in canonical order and produce a DoctorReport.
 *
 * Order matters:
 *   1. binary-present — short-circuits everything (no point if no binary)
 *   2. interceptor-eval-canary — catches gotcha #2 full-degradation
 *   3. managed-tabs — catches gotcha #2 partial-degradation
 *
 * The eval canary and managed-tabs check are independent: both run when the
 * binary is present (Advisor Q2 iter-27). If the eval canary failed first,
 * the managed-tabs detail is prefixed with "(unverified — eval canary failed
 * first)" so the operator sees both signals without misleading priority.
 *
 * Returns the FIRST failing check's guidance, with eval canary failure
 * taking priority over managed-tab failure (full degradation is the bigger
 * signal). HEALTHY only when BOTH checks pass.
 */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  if (!opts.interceptorPresent) {
    checks.push({
      name: "interceptor-binary",
      status: "fail",
      detail: "interceptor binary not found on PATH",
    });
    return {
      code: MISSING_DEP,
      checks,
      guidance: INSTALL_GUIDANCE,
    };
  }
  checks.push({
    name: "interceptor-binary",
    status: "pass",
    detail: "interceptor binary present on PATH",
  });

  // === Eval canary (iter-26) ===
  let canaryFailed = false;
  let canaryFailureGuidance: string | null = null;
  try {
    const canaryResult = await opts.canaryFn();
    if (canaryResult.kind === "timeout") {
      checks.push({
        name: "interceptor-eval-canary",
        status: "fail",
        detail: `eval canary timed out after ${canaryResult.durationMs}ms — gotcha #2 signature`,
      });
      canaryFailed = true;
      canaryFailureGuidance = RELOAD_GUIDANCE;
    } else if (canaryResult.kind === "unmanagedFocus") {
      // iter-37: focused tab is not managed — NOT degradation evidence
      // (gotcha #2's signature is a timeout; this is a fast membership
      // error). Verify via the temporary probe tab when available; without
      // it, report unverified — NEVER route RELOAD guidance from here.
      if (opts.probeTabCanaryFn !== undefined) {
        let probe: ProbeTabCanaryResult;
        try {
          probe = await opts.probeTabCanaryFn();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          probe = { kind: "tabNewFail", detail: `probe threw: ${msg}`, durationMs: 0 };
        }
        if (probe.kind === "ok" && probe.value === "2") {
          checks.push({
            name: "interceptor-eval-canary",
            status: "pass",
            detail: `eval canary returned '2' via temporary probe tab in ${probe.durationMs}ms (focused tab not managed)`,
          });
        } else if (probe.kind === "timeout") {
          checks.push({
            name: "interceptor-eval-canary",
            status: "fail",
            detail: `probe-tab eval hung after ${probe.durationMs}ms on a fresh managed tab — gotcha #2 heuristic (focused tab not managed, probed via temporary tab)`,
          });
          canaryFailed = true;
          canaryFailureGuidance = RELOAD_GUIDANCE;
        } else if (probe.kind === "ok") {
          checks.push({
            name: "interceptor-eval-canary",
            status: "fail",
            detail: `probe-tab eval returned ${JSON.stringify(probe.value)} (expected '2') after ${probe.durationMs}ms on a fresh managed tab`,
          });
          canaryFailed = true;
          canaryFailureGuidance = RELOAD_GUIDANCE;
        } else {
          checks.push({
            name: "interceptor-eval-canary",
            status: "fail",
            detail: `could not verify — focused tab not managed and probe tab unavailable: ${probe.detail}`,
          });
          canaryFailed = true;
          canaryFailureGuidance = UNVERIFIED_FOCUS_GUIDANCE;
        }
      } else {
        checks.push({
          name: "interceptor-eval-canary",
          status: "fail",
          detail: `focused tab not managed — Interceptor health unverified (probe tab disabled) after ${canaryResult.durationMs}ms`,
        });
        canaryFailed = true;
        canaryFailureGuidance = UNVERIFIED_FOCUS_GUIDANCE;
      }
    } else if (canaryResult.value !== "2") {
      checks.push({
        name: "interceptor-eval-canary",
        status: "fail",
        detail: `eval canary returned ${JSON.stringify(canaryResult.value)} (expected '2') after ${canaryResult.durationMs}ms`,
      });
      canaryFailed = true;
      canaryFailureGuidance = RELOAD_GUIDANCE;
    } else {
      checks.push({
        name: "interceptor-eval-canary",
        status: "pass",
        detail: `eval canary returned '2' in ${canaryResult.durationMs}ms`,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      name: "interceptor-eval-canary",
      status: "fail",
      detail: `canary threw: ${msg}`,
    });
    canaryFailed = true;
    canaryFailureGuidance = RELOAD_GUIDANCE;
  }

  // === Tabs canary (iter-27 — runs unconditionally per Advisor Q2) ===
  // Detail is tagged "(unverified — eval canary failed first)" when the
  // canary failed, so the operator sees both signals without misleading
  // priority. Eval-canary failure still wins on the FIRST-failing-guidance
  // rule below, but the managed-tabs signal is in the report.
  const unverifiedPrefix = canaryFailed ? "(unverified — eval canary failed first) " : "";
  let tabsFailed = false;
  let tabsFailureGuidance: string | null = null;
  try {
    const tabsResult = await opts.tabsCanaryFn();
    if (tabsResult.kind === "timeout") {
      checks.push({
        name: "managed-tabs",
        status: "fail",
        detail: `${unverifiedPrefix}tabs canary timed out after ${tabsResult.durationMs}ms`,
      });
      tabsFailed = true;
      tabsFailureGuidance = RELOAD_GUIDANCE;
    } else if (tabsResult.kind === "parseFail") {
      checks.push({
        name: "managed-tabs",
        status: "fail",
        detail: `${unverifiedPrefix}tabs canary parse failure after ${tabsResult.durationMs}ms — raw: ${tabsResult.raw}`,
      });
      tabsFailed = true;
      tabsFailureGuidance = NO_MANAGED_TAB_GUIDANCE;
    } else if (tabsResult.managedCount === 0) {
      checks.push({
        name: "managed-tabs",
        status: "fail",
        detail: `${unverifiedPrefix}0 managed tabs (of ${tabsResult.totalCount} total) — gotcha #2 partial-degradation signature`,
      });
      tabsFailed = true;
      tabsFailureGuidance = NO_MANAGED_TAB_GUIDANCE;
    } else {
      checks.push({
        name: "managed-tabs",
        status: "pass",
        detail: `${unverifiedPrefix}${tabsResult.managedCount} managed tabs detected (of ${tabsResult.totalCount} total) in ${tabsResult.durationMs}ms`,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    checks.push({
      name: "managed-tabs",
      status: "fail",
      detail: `${unverifiedPrefix}tabs canary threw: ${msg}`,
    });
    tabsFailed = true;
    tabsFailureGuidance = NO_MANAGED_TAB_GUIDANCE;
  }

  // Guidance precedence: eval-canary failure wins (full degradation > partial).
  if (canaryFailed) {
    return { code: DEGRADED, checks, guidance: canaryFailureGuidance ?? RELOAD_GUIDANCE };
  }
  if (tabsFailed) {
    return { code: DEGRADED, checks, guidance: tabsFailureGuidance ?? NO_MANAGED_TAB_GUIDANCE };
  }
  return { code: HEALTHY, checks, guidance: HEALTHY_GUIDANCE };
}

/**
 * Detect whether the `interceptor` binary is on PATH. Lightweight — spawns
 * `which interceptor` and reads exit code. Used by both the standalone
 * `bbta doctor` command and the explore auto-pre-flight.
 */
export async function detectInterceptorBinary(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const child = spawn("which", ["interceptor"], { stdio: ["ignore", "ignore", "ignore"] });
    child.on("close", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}

/**
 * Format a DoctorReport for human-readable CLI output. JSON-mode is handled
 * at the CLI layer; this fn is the human path.
 */
export function formatReport(report: DoctorReport): string {
  const lines: string[] = [];
  const headline =
    report.code === HEALTHY
      ? "✓ bbta doctor: healthy"
      : report.code === DEGRADED
        ? "✗ bbta doctor: degraded"
        : "✗ bbta doctor: missing dependency";
  lines.push(headline);
  for (const c of report.checks) {
    const marker = c.status === "pass" ? "  ✓" : "  ✗";
    lines.push(`${marker} ${c.name} — ${c.detail}`);
  }
  lines.push("");
  lines.push(report.guidance);
  return lines.join("\n");
}
