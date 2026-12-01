// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { LIVE } from "../live.ts";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import { explore } from "../../src/modes/explore.ts";
import { InterceptorDriver } from "../../src/drivers/InterceptorDriver.ts";

/**
 * Iter 48 — dom-shape-drift LIVE positive-catch (ISC-473).
 *
 * Drives the REAL Interceptor extension against the example app twice at the SAME
 * URL. Between runs a toolbar of 5 extra buttons is removed as a group (7 buttons →
 * 2) via the /__demo/extra + /__demo/reset toggles — a deploy simulation whose
 * aggregate shape change clears the hybrid tolerance (|Δ|=5 ≥ 3 AND 5/7 ≥ 0.5). This
 * is the euphoric-surprise case: a whole section of controls collapsed, caught with
 * no scripted test and no single named-selector diff (the extras have no stable
 * cross-run role beyond their kind). Gated behind BBTA_LIVE (offline check stays
 * deterministic).
 */

const PORT = 18848;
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
  if (!LIVE) return;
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
  throw new Error("example todo-app did not start within 3s for iter-48 live shape-drift harness");
});

afterAll(() => killProc());

describe.skipIf(!LIVE)("iter-48 dom-shape-drift LIVE positive-catch (ISC-473)", () => {
  test(
    "removing a 5-button toolbar between two explore runs at the SAME URL is flagged as dom-shape-drift",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "bbta-iter48-live-"));
      try {
        const slug = "iter48-shape-live";
        await initVault({ slug, baseUrl: BASE + "/", home });
        const paths = resolveVaultPaths(slug, { home });

        // Baseline run — toolbar of 5 extra buttons present (7 buttons total).
        await fetch(`${BASE}/__demo/reset`, { method: "POST" });
        await fetch(`${BASE}/__demo/extra?id=toolbar`, { method: "POST" });
        await explore({ slug, home, driver: new InterceptorDriver(), maxPages: 1, startUrl: `${BASE}/` });

        // "Deploy" — toolbar removed as a group. Same URL, changed DOM (2 buttons).
        await fetch(`${BASE}/__demo/reset`, { method: "POST" });
        await explore({ slug, home, driver: new InterceptorDriver(), maxPages: 1, startUrl: `${BASE}/` });

        const raw = await readFile(paths.defectLog, "utf8");
        const drift = raw
          .trim()
          .split("\n")
          .filter((l) => l.length > 0)
          .map((l) => JSON.parse(l) as { oracle: string; message?: string; url?: string; severity?: string })
          .filter((d) => d.oracle === "dom-shape-drift");

        expect(drift).toHaveLength(1);
        expect(drift[0]?.url).toBe(`${BASE}/`);
        expect(drift[0]?.severity).toBe("low");
        // The button kind collapsed 7→2 (Δ-5). Message names the exceeding kind.
        expect(drift[0]?.message).toContain("button 7→2");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
