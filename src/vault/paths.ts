// SPDX-License-Identifier: Apache-2.0

import { homedir } from "node:os";
import { join } from "node:path";
import type { AppSlug, VaultPaths } from "../core/types.ts";

export interface ResolveVaultPathsOpts {
  readonly home?: string;
}

/**
 * Single source of truth for vault file locations. Every reader/writer must
 * call this — never reconstruct paths inline. Drivers (M2+) and modes (M4+)
 * import this; they never re-resolve from env.
 *
 * Resolution order: opts.home → BBTA_HOME env → ~/.bbta/<slug>/
 */
export function resolveVaultPaths(slug: AppSlug, opts?: ResolveVaultPathsOpts): VaultPaths {
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid app slug: '${slug}'. Use lowercase letters, digits, and hyphens only.`);
  }
  const explicitHome = opts?.home;
  const envHome = process.env["BBTA_HOME"];
  const base = explicitHome ?? envHome ?? join(homedir(), ".bbta");
  const root = join(base, slug);
  return {
    root,
    siteMap: join(root, "SiteMap.json"),
    flowRegistry: join(root, "FlowRegistry.json"),
    actionPolicy: join(root, "ActionPolicy.yaml"),
    defectLog: join(root, "DefectLog.jsonl"),
    vaultVersion: join(root, "vault-version.txt"),
    runs: join(root, "Runs"),
    defects: join(root, "Defects"),
    baselines: join(root, "Baselines"),
  };
}

const SLUG_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

export function isValidSlug(s: string): boolean {
  return s.length > 0 && s.length <= 64 && SLUG_RE.test(s);
}

/**
 * Convert an arbitrary app name into a valid slug.
 * "My App!" → "my-app"; "  hello  world  " → "hello-world"; collapses runs.
 */
export function slugify(name: string): AppSlug {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) {
    throw new Error(`Cannot derive a valid slug from name: '${name}'`);
  }
  return cleaned.slice(0, 64);
}
