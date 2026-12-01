// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { LIVE } from "./live.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { initVault } from "../src/vault/init.ts";
import { resolveVaultPaths } from "../src/vault/paths.ts";
import { explore } from "../src/modes/explore.ts";
import { InterceptorDriver } from "../src/drivers/InterceptorDriver.ts";
import * as siteMap from "../src/vault/accessors/SiteMapAccessor.ts";

/**
 * Iter 15 ENTRY OBLIGATIONS — formerly load-bearing failing tests, FLIPPED at iter 17.
 *
 * History: Authored at iter 14 as `test.failing()` to pin two upstream gaps —
 * (1) driver.act(ref) on Add must fire the page's click handler;
 * (2) console-error oracle must return at least one verdict='violation'.
 * Iter 15 probed and falsified the original "act is no-op" diagnosis was
 * mechanically incomplete (act-no-value routes to input_text); iter 16
 * falsified Interceptor's `--trusted` flag as a CDP shortcut; iter 16.5
 * locked the eval-bridge + role+label design with Advisor's preconditions;
 * iter 17 BUILD shipped `actByRoleAndLabel` and routed exercise.ts button
 * clicks through it. The bodies now pass; converted to regular `test()`.
 *
 * Per Advisor: "Anything load-bearing in the test surface, not in prose."
 * The prose-only framing path is the iter-12 caveat pattern we explicitly
 * said we wanted to break. A failing test that documents the obligation is
 * harder to bury than an ISA paragraph.
 *
 * Background — the iter-14 finding:
 *   - Plant `?plant=console-error` in Explore mode → cursors stay 0/0 on
 *     every attempt including the Add click. The captureScript IS installed
 *     (installedAt is post-1970), but the page's `addEventListener("click")`
 *     handler doesn't fire on `driver.act(ref)`.
 *   - Bar A (M7) works because regress mode uses `selectorResolver.actBySelector`
 *     (eval-based click via `document.querySelector(...).click()`), NOT
 *     `driver.act(ref)`.
 *
 * Iter 15 must first PROBE (Advisor Q2): instrument the driver boundary +
 * page-side handler to confirm why the opaque-ref path doesn't fire. Only
 * AFTER the probe should iter 15 commit to a selector-synthesis design.
 */

const PORT = 18810;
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
  throw new Error("example todo-app did not start within 3s for iter-15 entry obligations harness");
});

afterAll(() => killProc());

describe.skipIf(!LIVE)("Iter 15 entry obligations — failing tests pin upstream gaps", () => {
  test(
    "Entry obligation 1: driver.act(ref) on the Add button fires the page's click handler — measurable as console-error cursor delta > 0 with ?plant=console-error",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "bbta-iter15-obl1-"));
      try {
        const slug = "iter15-obl1";
        await initVault({ slug, baseUrl: BASE + "/", home });
        const paths = resolveVaultPaths(slug, { home });
        const driver = new InterceptorDriver();
        await explore({ slug, home, driver, maxPages: 1, startUrl: `${BASE}/?plant=console-error` });

        const map = await siteMap.read(paths.siteMap);
        // The Add click on a page with ?plant=console-error MUST produce
        // errorCursorAfter > errorCursorBefore on the Add attempt (the
        // planted console.error fires from the click handler).
        let addClickFiredHandler = false;
        for (const state of Object.values(map.states) as ReadonlyArray<{ exercised?: ReadonlyArray<{ elementId?: unknown; errorCursorBefore?: unknown; errorCursorAfter?: unknown }> }>) {
          for (const att of state.exercised ?? []) {
            if (att.elementId !== "button::Add") continue;
            if (Number(att.errorCursorAfter) > Number(att.errorCursorBefore)) {
              addClickFiredHandler = true;
            }
          }
        }
        // At iter 14: this is FALSE (the bug); at iter 15 fix: TRUE
        expect(addClickFiredHandler).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test(
    "Entry obligation 2: console-error oracle returns at least one verdict='violation' across runs against ?plant=console-error — proves oracle integration isn't hollow",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "bbta-iter15-obl2-"));
      try {
        const slug = "iter15-obl2";
        await initVault({ slug, baseUrl: BASE + "/", home });
        const paths = resolveVaultPaths(slug, { home });
        const driver = new InterceptorDriver();
        await explore({ slug, home, driver, maxPages: 1, startUrl: `${BASE}/?plant=console-error` });

        const map = await siteMap.read(paths.siteMap);
        let violationSeen = false;
        for (const state of Object.values(map.states) as ReadonlyArray<{ exercised?: ReadonlyArray<{ outcome?: unknown; oracleResults?: unknown }> }>) {
          for (const att of state.exercised ?? []) {
            if (att.outcome !== "ok") continue;
            const results = att.oracleResults as ReadonlyArray<{ oracle?: unknown; verdict?: unknown }>;
            for (const r of results) {
              if (r.oracle === "console-error" && r.verdict === "violation") {
                violationSeen = true;
              }
            }
          }
        }
        expect(violationSeen).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
