// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 39 — file-backed AuthBreaker: consecutive auto-login failure counter
 * persisted at <vault>/AuthBreaker.json (writes via the artifacts layer per
 * vault write discipline). `bbta auth set` and `bbta auth remove` re-arm by
 * deleting the file.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { removeArtifact, writeArtifact } from "../vault/artifacts.ts";
import type { AuthBreaker } from "./probe.ts";

export function authBreakerPath(vaultRoot: string): string {
  return join(vaultRoot, "AuthBreaker.json");
}

export function fileAuthBreaker(vaultRoot: string): AuthBreaker {
  const path = authBreakerPath(vaultRoot);
  return {
    async getConsecutiveFailures(): Promise<number> {
      try {
        const raw = await readFile(path, "utf8");
        const parsed = JSON.parse(raw) as { consecutiveFailures?: unknown };
        return typeof parsed.consecutiveFailures === "number" ? parsed.consecutiveFailures : 0;
      } catch {
        return 0; // missing/corrupt file = breaker closed (armed)
      }
    },
    async recordFailure(): Promise<void> {
      const current = await this.getConsecutiveFailures();
      await writeArtifact(path, JSON.stringify({ consecutiveFailures: current + 1 }));
    },
    async reset(): Promise<void> {
      await removeArtifact(path);
    },
  };
}
