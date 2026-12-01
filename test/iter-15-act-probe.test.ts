// SPDX-License-Identifier: Apache-2.0

// =============================================================================
// DOCTRINE (iter 19 Q5 codification; iter 20 extension): every page-context
// dispatch primitive — click-path (actBySelector, actByRoleAndLabel,
// actByTestId, future) AND key-event-path (driver.dispatchKey, future
// Tab/Escape/Arrow primitives) — MUST have a strict-handler probe in THIS
// file asserting errorDelta=0 AND mutationDelta=0 against the appropriate
// ?plant on the example app. The strict-handler probe is the canonical
// portability-ceiling pin — every new dispatch path inherits the
// isTrusted=false ceiling from the shared eval-bridge primitive, and every
// iter that ships a new path empirically verifies the inheritance.
//
// Plant mapping:
//   click-path  → ?plant=probe-handler-strict (Add button click handler)
//   key-event   → ?plant=probe-handler-strict-enter (taskInput keydown(Enter))
//
// Adding a primitive without a strict-handler probe here is a doctrine
// violation. If you're reading this comment because you grepped the file
// before adding an iter-N probe, you found the rule that applies to you.
// =============================================================================

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { LIVE } from "./live.ts";
import type { Subprocess } from "bun";
import { InterceptorDriver } from "../src/drivers/InterceptorDriver.ts";
import { asRef, type Ref } from "../src/drivers/BrowserDriver.ts";
import { actBySelector, actByRoleAndLabel, actByTestId } from "../src/drivers/selectorResolver.ts";
import { extractInteractiveElements } from "../src/coverage/elementDiscovery.ts";

/**
 * Iter 15 PROBE — empirical comparison of two act paths against the same page.
 *
 * Hypothesis battery (Advisor Q2 iter-14 post-BUILD):
 *   H1 — interceptor act <ref> is silently a no-op
 *   H2 — act dispatches an UNTRUSTED click that listeners ignore
 *   H3 — act clicks on the wrong element (wrapper vs button)
 *   H4 — act uses CDP Input.dispatchMouseEvent at off-element coords
 *   H5 — opaque ref binding is stale by the time the act command runs
 *   H6 — act routes to a different element via inspect-tree (aria mapping)
 *
 * Probe design: navigate ONCE to ?plant=probe-handler (the Add click handler
 * emits a console.error documenting isTrusted + event.target.tagName +
 * event.currentTarget.tagName). Run BOTH paths in sequence and compare.
 *
 *   Path A: driver.act(asRef(buttonRef))            — the M2 BrowserDriver path
 *   Path B: actBySelector(driver, selector, click)  — the M6 eval-based path
 *
 * Counter-factual control: if BOTH paths fire the handler, the iter-14
 * finding was a measurement bug. If only Path B fires, the gap is real and
 * the next step is to characterize WHICH hypothesis explains it.
 */

const PORT = 18811;
const BASE = `http://localhost:${PORT}`;
let appProc: Subprocess | null = null;

function killProc(): void {
  if (appProc !== null) {
    try { appProc.kill("SIGKILL"); } catch { /* best-effort */ }
    appProc = null;
  }
}
process.on("exit", killProc);
process.on("SIGINT", () => { killProc(); process.exit(130); });
process.on("SIGTERM", () => { killProc(); process.exit(143); });

beforeAll(async () => {
  if (!LIVE) return; // offline: skip live setup — the gated describe below is skipped too
  appProc = Bun.spawn(["bun", "examples/todo-app/server.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT) },
    stdout: "ignore",
    stderr: "pipe",
  });
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("example todo-app did not start within 3s for iter-15 probe harness");
});

afterAll(() => killProc());

describe.skipIf(!LIVE)("Iter 15 PROBE — act-mechanism hypothesis battery", () => {
  test(
    "compares driver.act(opaqueRef) vs selectorResolver.actBySelector via eval — empirical findings logged to test output",
    async () => {
      const driver = new InterceptorDriver();
      const probeUrl = `${BASE}/?plant=probe-handler`;
      await driver.open(probeUrl, { timeoutMs: 8000, reuseTab: true });
      await driver.installCapture("iter-15-probe");

      // Reset the captured events by reading the current state — establishes
      // a baseline cursor. We don't actually clear; we just record.
      const baseline = await driver.readCapturedEvents();
      const baseError = baseline.bookkeeping.errorCount;
      const baseWarn = baseline.bookkeeping.warningCount;

      // Discover the Add button's opaque ref by snapshotting.
      const snapshot = await driver.snapshot("/tmp/iter-15-probe.png");
      const elements = extractInteractiveElements(snapshot.domSummary);
      const addBtn = elements.find((e) => e.kind === "button" && e.label === "Add");
      expect(addBtn).toBeDefined();
      const addRef: Ref = asRef(addBtn!.ref);

      // PATH A: driver.act(opaqueRef) — the iter-12/13/14 path under investigation.
      console.log(`[iter-15-probe] PATH A: driver.act(${addRef}) ...`);
      let pathAError: string | null = null;
      try {
        await driver.act(addRef);
      } catch (err) {
        pathAError = err instanceof Error ? err.message : String(err);
      }
      // Quiescence wait so any handler-fired events drain into the buffer.
      await new Promise((r) => setTimeout(r, 300));
      const afterA = await driver.readCapturedEvents();
      const pathAErrorDelta = afterA.bookkeeping.errorCount - baseError;
      const pathAWarnDelta = afterA.bookkeeping.warningCount - baseWarn;

      console.log(`[iter-15-probe] PATH A result: errorDelta=${pathAErrorDelta} warningDelta=${pathAWarnDelta} actError=${pathAError}`);
      if (pathAErrorDelta > 0) {
        const newErrors = afterA.errors.slice(-pathAErrorDelta);
        for (const e of newErrors) {
          console.log(`[iter-15-probe]   PATH A captured error: ${e.message}`);
        }
      }

      // PATH B: selectorResolver.actBySelector via eval — the M6 / Bar A path
      // known to work.
      console.log(`[iter-15-probe] PATH B: actBySelector('button[data-testid=add-btn]', 'click') ...`);
      const pathBResult = await actBySelector(driver, "button[data-testid=add-btn]", "click");
      await new Promise((r) => setTimeout(r, 300));
      const afterB = await driver.readCapturedEvents();
      const pathBErrorDelta = afterB.bookkeeping.errorCount - afterA.bookkeeping.errorCount;
      const pathBWarnDelta = afterB.bookkeeping.warningCount - afterA.bookkeeping.warningCount;

      console.log(`[iter-15-probe] PATH B result: ok=${pathBResult.ok} elementFound=${pathBResult.elementFound} newUrl=${pathBResult.newUrl ?? "(none)"} error=${pathBResult.error ?? "(none)"}`);
      console.log(`[iter-15-probe] PATH B captured-events delta: errorDelta=${pathBErrorDelta} warningDelta=${pathBWarnDelta}`);
      if (pathBErrorDelta > 0) {
        const newErrors = afterB.errors.slice(-pathBErrorDelta);
        for (const e of newErrors) {
          console.log(`[iter-15-probe]   PATH B captured error: ${e.message}`);
        }
      }

      // Probe assertions — what we LEARN from this comparison:
      //
      // (i) Path B (selectorResolver via eval) IS expected to fire the
      // handler — the M6 Bar A test relies on this and passes. If this
      // assertion fails, the regression is broader than iter 14 found.
      expect(pathBErrorDelta).toBeGreaterThanOrEqual(1);

      // (ii) Path A (driver.act) — we DOCUMENT the observed behavior. If
      // Path A also fires (errorDelta >= 1), the iter-14 finding was a
      // measurement bug (probably Explore-mode timing) and `driver.act(ref)`
      // is actually fine. If Path A doesn't fire (errorDelta === 0), the
      // iter-14 finding is confirmed under controlled conditions.
      //
      // We do NOT assert which case holds — the assertion would lock in
      // whichever case the probe finds today. The PRINT statements above
      // are the load-bearing output. The ISA M8 iter 15 Decisions record
      // the empirical answer.
      expect(typeof pathAErrorDelta).toBe("number");

      // Cleanup
      await driver.close();
    },
    180_000,
  );

  test(
    "isTrusted-gated handler: eval-based actBySelector does NOT fire — proves CDP is the iter-16+ destination, eval-only is a bridge (Advisor post-BUILD risk 1)",
    async () => {
      const driver = new InterceptorDriver();
      const strictUrl = `${BASE}/?plant=probe-handler-strict`;
      await driver.open(strictUrl, { timeoutMs: 8000, reuseTab: true });
      await driver.installCapture("iter-15-probe-strict");

      const baseline = await driver.readCapturedEvents();
      const baseError = baseline.bookkeeping.errorCount;

      // Run actBySelector (the proposed iter-16 bridge path). Untrusted
      // synthetic click → handler's `if (!event.isTrusted) return;` short-
      // circuits → console.error is NOT emitted.
      const result = await actBySelector(driver, "button[data-testid=add-btn]", "click");
      await new Promise((r) => setTimeout(r, 300));
      const after = await driver.readCapturedEvents();
      const errorDelta = after.bookkeeping.errorCount - baseError;

      console.log(`[iter-15-probe-strict] actBySelector ok=${result.ok}; errorDelta=${errorDelta} (expected 0 — handler gated on isTrusted)`);

      // The act call itself succeeds (selector resolves; .click() dispatches)
      expect(result.ok).toBe(true);
      // But the handler short-circuits because isTrusted=false on synthetic.
      // This pins the portability ceiling of any eval-based bridge: works
      // on test apps that don't gate trust; silently no-ops on production
      // apps that do. CDP Input.dispatchMouseEvent at the driver layer is
      // the destination per Advisor iter-15 post-BUILD.
      expect(errorDelta).toBe(0);

      await driver.close();
    },
    180_000,
  );

  test(
    "iter-18.0 — isTrusted-gated handler via actByRoleAndLabel (new iter-17 path) also produces errorDelta=0: portability ceiling preserved empirically (closes Advisor iter-17 verification gap (c))",
    async () => {
      const driver = new InterceptorDriver();
      const strictUrl = `${BASE}/?plant=probe-handler-strict`;
      await driver.open(strictUrl, { timeoutMs: 8000, reuseTab: true });
      await driver.installCapture("iter-18-strict-via-rolelabel");

      const baseline = await driver.readCapturedEvents();
      const baseError = baseline.bookkeeping.errorCount;

      // Run actByRoleAndLabel (the iter-17 PRODUCTION path that exercise.ts
      // now routes button clicks through). Untrusted synthetic click via
      // el.click() in the same eval-bridge that actBySelector uses →
      // handler's `if (!event.isTrusted) return;` short-circuits → no
      // console.error → errorDelta=0.
      const result = await actByRoleAndLabel(driver, "button", "Add", "click");
      await new Promise((r) => setTimeout(r, 300));
      const after = await driver.readCapturedEvents();
      const errorDelta = after.bookkeeping.errorCount - baseError;

      console.log(`[iter-18-strict-rolelabel] actByRoleAndLabel ok=${result.ok} matchedCount=${result.matchedCount}; errorDelta=${errorDelta} (expected 0 — handler gated on isTrusted, new path inherits ceiling)`);

      // The resolution succeeds (one button matches role+label).
      expect(result.ok).toBe(true);
      expect(result.matchedCount).toBe(1);
      // The handler short-circuits — errorDelta=0 confirms the iter-17 path
      // inherits the same isTrusted=false portability ceiling actBySelector
      // has. The "by construction" argument in iter-17 Decisions (`el.click()`
      // is shared → same dispatch semantics) is now empirically backed.
      // Iter-18+ unblock path: CDP `Input.dispatchMouseEvent` when Interceptor
      // exposes it, or `--trusted` if/when the flag works for buttons.
      expect(errorDelta).toBe(0);

      await driver.close();
    },
    180_000,
  );

  test(
    "iter-18.2 — isTrusted-gated handler: dom-mutation oracle inherits the portability ceiling — strict-handler probe produces mutationDelta=0 (per Advisor commitment-boundary M3 don't-miss)",
    async () => {
      const driver = new InterceptorDriver();
      const strictUrl = `${BASE}/?plant=probe-handler-strict`;
      await driver.open(strictUrl, { timeoutMs: 8000, reuseTab: true });
      await driver.installCapture("iter-18-2-strict-mutation");

      const baseline = await driver.readCapturedEvents();
      const baseMutation = baseline.bookkeeping.mutationCount ?? 0;
      const baseError = baseline.bookkeeping.errorCount;

      // Run actByRoleAndLabel (the iter-17 PRODUCTION path). The
      // ?plant=probe-handler-strict handler is gated on `event.isTrusted`,
      // short-circuits on the synthetic click (isTrusted=false), and
      // produces no console.error AND no DOM mutation. The iter-18.2
      // dom-mutation oracle's MutationObserver sees nothing during the act
      // window → mutationDelta === 0 → verdict='n/a' (per A-renamed
      // semantics: no-mutation is NOT a defect signal at iter-18.2 resolution).
      //
      // This is the parity test for iter-18.2's dom-mutation oracle —
      // proves both oracles (console-error AND dom-mutation) agree
      // "nothing happened" on the strict-handler probe. Both inherit the
      // isTrusted=false portability ceiling from the eval-bridge primitive.
      const result = await actByRoleAndLabel(driver, "button", "Add", "click");
      await new Promise((r) => setTimeout(r, 300));
      const after = await driver.readCapturedEvents();
      const mutationDelta = (after.bookkeeping.mutationCount ?? 0) - baseMutation;
      const errorDelta = after.bookkeeping.errorCount - baseError;

      console.log(`[iter-18-2-strict-mutation] actByRoleAndLabel ok=${result.ok}; errorDelta=${errorDelta} mutationDelta=${mutationDelta} (expected both 0 — handler gated on isTrusted, dom-mutation oracle inherits ceiling)`);

      // Resolution succeeded (one button matches role+label).
      expect(result.ok).toBe(true);
      // Both oracles see zero. The strict-handler probe is the canonical
      // portability-ceiling pin: every iter that ships a new click/action
      // path or oracle must show this assertion stays green (iter-17
      // Decisions). Iter-18+ unblock path is unchanged: CDP
      // Input.dispatchMouseEvent when Interceptor exposes it.
      expect(errorDelta).toBe(0);
      expect(mutationDelta).toBe(0);

      await driver.close();
    },
    180_000,
  );

  test(
    "iter-19 — isTrusted-gated handler via actByTestId (new iter-19 testid primitive) also produces errorDelta=0 AND mutationDelta=0 — portability ceiling inherited by the testid path (Advisor Q5)",
    async () => {
      const driver = new InterceptorDriver();
      const strictUrl = `${BASE}/?plant=probe-handler-strict`;
      await driver.open(strictUrl, { timeoutMs: 8000, reuseTab: true });
      await driver.installCapture("iter-19-strict-testid");

      const baseline = await driver.readCapturedEvents();
      const baseError = baseline.bookkeeping.errorCount;
      const baseMutation = baseline.bookkeeping.mutationCount ?? 0;

      // Run actByTestId against the Add button's testid. The example app
      // has data-testid="add-btn" on its Add button (probed at iter-19
      // OBSERVE). The strict-handler plant gates click on event.isTrusted;
      // since actByTestId uses el.click() in the same eval-bridge as
      // actBySelector and actByRoleAndLabel, isTrusted=false short-circuits
      // the handler → no console.error AND no DOM mutation.
      const result = await actByTestId(driver, "add-btn", "click");
      await new Promise((r) => setTimeout(r, 300));
      const after = await driver.readCapturedEvents();
      const errorDelta = after.bookkeeping.errorCount - baseError;
      const mutationDelta = (after.bookkeeping.mutationCount ?? 0) - baseMutation;

      console.log(`[iter-19-strict-testid] actByTestId ok=${result.ok} matchedCount=${result.matchedCount}; errorDelta=${errorDelta} mutationDelta=${mutationDelta} (expected both 0 — handler gated on isTrusted, testid path inherits ceiling)`);

      // Testid resolution succeeded (one element matches data-testid="add-btn").
      expect(result.ok).toBe(true);
      expect(result.matchedCount).toBe(1);
      // Both oracles see zero. The portability ceiling for the testid path
      // is now empirically pinned — iter-19 inherits the isTrusted=false
      // ceiling from the shared eval-bridge primitive identical to
      // actBySelector and actByRoleAndLabel.
      expect(errorDelta).toBe(0);
      expect(mutationDelta).toBe(0);

      await driver.close();
    },
    180_000,
  );

  test(
    "iter-20 — isTrusted-gated Enter handler via driver.dispatchKey: measures whether `act --keys Enter` produces isTrusted=true or inherits the ceiling (Advisor risk-1 on `--keys`)",
    async () => {
      const driver = new InterceptorDriver();
      const strictEnterUrl = `${BASE}/?plant=probe-handler-strict-enter`;
      await driver.open(strictEnterUrl, { timeoutMs: 8000, reuseTab: true });
      await driver.installCapture("iter-20-strict-enter");

      // Snapshot to resolve the task-input ref. The probe page exposes a
      // textbox with id="task-input" and data-testid="task-input"; the
      // inspect tree surfaces it as a textbox-kind element via
      // extractInteractiveElements (iter-12+ discovery).
      const snapshot = await driver.snapshot("/tmp/iter-20-strict-enter.png");
      const elements = extractInteractiveElements(snapshot.domSummary);
      const taskInputEl = elements.find((e) => e.kind === "textbox");
      expect(taskInputEl).toBeDefined();
      const taskInputRef = asRef(taskInputEl!.ref);

      const baseline = await driver.readCapturedEvents();
      const baseError = baseline.bookkeeping.errorCount;
      const baseMutation = baseline.bookkeeping.mutationCount ?? 0;

      // Dispatch Enter via the iter-20 primitive. The plant attaches a
      // keydown listener on task-input that gates on event.isTrusted:
      //   if (!event.isTrusted) return;
      //   console.error("[bbta-probe-strict-enter] handler fired with trusted Enter event keyCode=" + event.keyCode);
      // If --keys produces isTrusted=false → no fire → errorDelta=0
      //   (ceiling inherited; iter-19 doctrine confirmed for key-event path).
      // If --keys produces isTrusted=true → handler fires → errorDelta=1
      //   (UNLOCK discovered; key-event path bypasses the ceiling that the
      //   click-event paths share — doctrine update needed in iter-21).
      await driver.dispatchKey(taskInputRef, "Enter");
      await new Promise((r) => setTimeout(r, 300));
      const after = await driver.readCapturedEvents();
      const errorDelta = after.bookkeeping.errorCount - baseError;
      const mutationDelta = (after.bookkeeping.mutationCount ?? 0) - baseMutation;

      console.log(`[iter-20-strict-enter] driver.dispatchKey(taskInputRef, "Enter"); errorDelta=${errorDelta} mutationDelta=${mutationDelta} (expected errorDelta=0 if --keys inherits the isTrusted ceiling)`);
      // Print any captured error for diagnostic — if --keys produces
      // isTrusted=true, the error message will show keyCode=13.
      for (const e of after.errors) {
        if (e.message.includes("[bbta-probe-strict-enter]")) {
          console.log(`[iter-20-strict-enter]   captured error: ${e.message}`);
        }
      }

      // Doctrine-aligned expectation: --keys inherits the ceiling like every
      // other page-context dispatch primitive (iter-15..19). errorDelta=0
      // confirms the ceiling holds for key events too. If this assertion
      // FAILS, the empirical record changed — read the captured error and
      // update doctrine accordingly.
      expect(errorDelta).toBe(0);
      // mutationDelta=0 also expected: the textbox itself has no value to
      // type so no input-event mutation; the gated handler short-circuits
      // before any DOM mutation.
      expect(mutationDelta).toBe(0);

      await driver.close();
    },
    180_000,
  );
});
