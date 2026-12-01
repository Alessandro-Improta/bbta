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
 * Iter 47 — selector-vanished LIVE positive-catch (ISC-463).
 *
 * Drives the REAL Interceptor extension against the example app twice at the SAME
 * URL, with the "Clear All" button removed between runs via the /__demo/hide toggle
 * (a deploy simulation — same URL, changed DOM, so the state-hash differs but the URL
 * does not). Proves the oracle catches a genuinely-removed control end-to-end through
 * a real browser. Gated behind BBTA_LIVE (bun run check stays deterministic offline).
 */

const PORT = 18847;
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
  throw new Error("example todo-app did not start within 3s for iter-47 live vanish harness");
});

afterAll(() => killProc());

describe.skipIf(!LIVE)("iter-47 selector-vanished LIVE positive-catch (ISC-463)", () => {
  test(
    "removing Clear All between two explore runs at the SAME URL is flagged as selector-vanished",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "bbta-iter47-live-"));
      try {
        const slug = "iter47-vanish-live";
        await initVault({ slug, baseUrl: BASE + "/", home });
        const paths = resolveVaultPaths(slug, { home });

        // Baseline run — Clear All present.
        await fetch(`${BASE}/__demo/reset`, { method: "POST" });
        await explore({ slug, home, driver: new InterceptorDriver(), maxPages: 1, startUrl: `${BASE}/` });

        // "Deploy" — Clear All removed. Same URL, changed DOM.
        await fetch(`${BASE}/__demo/hide?id=clear-btn`, { method: "POST" });
        await explore({ slug, home, driver: new InterceptorDriver(), maxPages: 1, startUrl: `${BASE}/` });

        const raw = await readFile(paths.defectLog, "utf8");
        const vanished = raw
          .trim()
          .split("\n")
          .filter((l) => l.length > 0)
          .map((l) => JSON.parse(l) as { oracle: string; message?: string; url?: string; severity?: string })
          .filter((d) => d.oracle === "selector-vanished");
        const clearVanish = vanished.filter((d) => (d.message ?? "").includes("Clear All"));

        expect(clearVanish).toHaveLength(1);
        expect(clearVanish[0]?.url).toBe(`${BASE}/`);
        expect(clearVanish[0]?.severity).toBe("medium");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
