// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { StateHash } from "../core/types.ts";

/**
 * Derive a stable, short StateHash from a URL + DOM summary.
 *
 * Stability strategy (per IterativeDepth M4 Lens 1):
 * - URL is normalized to pathname-and-query, fragment stripped. (Hash fragments
 *   in SPAs may carry meaningful state — re-include when SPA support arrives at M6.)
 * - DOM summary is normalized through a volatile-content stripper. The default
 *   strip list at M4 is empty (per-app strip list lands at M5 when Regress
 *   actually surfaces volatile-drift false-positives we can learn from).
 * - Hash is SHA-256 truncated to 16 hex chars (~10^-9 collision over 10K states).
 *   Short enough to be human-pasteable; long enough for the lifetime of a vault.
 */
export function hashState(url: string, domSummary: string, opts?: { volatilePatterns?: readonly RegExp[] }): StateHash {
  const u = normalizeUrl(url);
  const d = normalizeDom(domSummary, opts?.volatilePatterns ?? []);
  const h = createHash("sha256").update(`${u}\n${d}`).digest("hex").slice(0, 16);
  return h as StateHash;
}

export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    // Strip fragment; preserve pathname + query (sorted for stability).
    const params = Array.from(u.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b));
    const queryNorm = params.map(([k, v]) => `${k}=${v}`).join("&");
    return `${u.origin}${u.pathname}${queryNorm.length > 0 ? "?" + queryNorm : ""}`;
  } catch {
    return raw;
  }
}

function normalizeDom(dom: string, patterns: readonly RegExp[]): string {
  let out = dom;
  for (const re of patterns) {
    out = out.replace(re, "<volatile>");
  }
  return out;
}
