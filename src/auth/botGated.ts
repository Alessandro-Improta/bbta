// SPDX-License-Identifier: Apache-2.0

/**
 * M8 iter 45 — file-backed BotGated marker: a per-site flag that says "this
 * site's login can't be beaten by synthetic input" (invisible reCAPTCHA / MFA /
 * adversarial-by-design auth). Persisted at `<vault>/BotGated.json` (writes via
 * the artifacts layer per vault write discipline), keyed per-slug by virtue of
 * the per-slug vault root.
 *
 * Why this is NOT the iter-39 breaker (FirstPrinciples + Advisor, iter-45):
 *   - The breaker answers "should I stop trying THESE creds?" (transient,
 *     re-armed by `bbta auth set` = re-enter creds).
 *   - This marker answers "should I EVER attempt synthetic login on THIS site?"
 *     (static site property; the cure is a human sign-in, never re-entered creds).
 * Different question, different lifecycle → different home. Reusing the breaker
 * would still fire 2 futile attempts before disarming AND `bbta auth set` would
 * reset it back into the futile loop.
 *
 * Set/cleared by a human via `bbta auth bot-gated <slug> [--clear]`. Read by the
 * watch auth probe (makeAuthProbe) BEFORE creds/breaker/login. Missing/corrupt
 * file = NOT gated (fail-open: unknown ⇒ attempt login as before, the breaker
 * stays the safety net).
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { removeArtifact, writeArtifact } from "../vault/artifacts.ts";

export interface BotGatedMarker {
  /** True only when BotGated.json exists and holds `{ botGated: true }`. */
  isBotGated(): Promise<boolean>;
  /** Mark the site bot-gated (idempotent). */
  set(): Promise<void>;
  /** Clear the marker (idempotent — removing a non-existent marker is ok). */
  clear(): Promise<void>;
}

export function botGatedPath(vaultRoot: string): string {
  return join(vaultRoot, "BotGated.json");
}

export function fileBotGatedMarker(vaultRoot: string): BotGatedMarker {
  const path = botGatedPath(vaultRoot);
  return {
    async isBotGated(): Promise<boolean> {
      try {
        const raw = await readFile(path, "utf8");
        const parsed = JSON.parse(raw) as { botGated?: unknown };
        return parsed.botGated === true;
      } catch {
        return false; // missing/corrupt file = not gated (fail-open)
      }
    },
    async set(): Promise<void> {
      await writeArtifact(path, JSON.stringify({ botGated: true }));
    },
    async clear(): Promise<void> {
      await removeArtifact(path);
    },
  };
}
