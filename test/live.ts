// SPDX-License-Identifier: Apache-2.0

/**
 * Live-Chrome test gate (iter-43).
 *
 * The bar-a / bar-b / iter-15 suites drive the REAL Interceptor extension via
 * InterceptorDriver. When the extension is wedged or absent, every
 * `driver.evaluate` blocks for the 15s timeout, so an offline `bun test` reports
 * them as failures indistinguishable at the summary level from real regressions.
 * This bit twice — the iter-34 flake hunt and the 2026-06-18 wedge that hid a
 * silent watch failure (a whole `bun test` run read as "12 regressions" when the
 * only fault was the extension being down). Gate them behind BBTA_LIVE so the
 * offline suite is deterministic and fast; opt in with `BBTA_LIVE=1 bun test`
 * (or `bun run check`) once the extension is loaded.
 *
 * Usage in a live test file:
 *   import { LIVE } from "../live.ts";
 *   describe.skipIf(!LIVE)("…", () => { … });          // skip the block offline
 *   beforeAll(async () => { if (!LIVE) return; … });    // never start the local
 *                                                       // app server offline
 */
export const LIVE: boolean = process.env.BBTA_LIVE === "1" || process.env.BBTA_LIVE === "true";
