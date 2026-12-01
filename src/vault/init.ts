// SPDX-License-Identifier: Apache-2.0

import { mkdir, access, writeFile } from "node:fs/promises";
import type { AppSlug, VaultPaths } from "../core/types.ts";
import { VAULT_SCHEMA_VERSION } from "../core/types.ts";
import { resolveVaultPaths } from "./paths.ts";
import * as siteMap from "./accessors/SiteMapAccessor.ts";
import * as flowRegistry from "./accessors/FlowRegistryAccessor.ts";
import * as actionPolicy from "./accessors/ActionPolicyAccessor.ts";
import * as defectLog from "./accessors/DefectLogAccessor.ts";

export interface InitOpts {
  readonly slug: AppSlug;
  readonly baseUrl: string;
  readonly home?: string;
  readonly force?: boolean;
}

export interface InitResult {
  readonly paths: VaultPaths;
  readonly created: boolean;
}

/**
 * Create a fresh vault scaffold for one app. All writes go through accessors
 * (the only modules allowed to call fs write APIs, per the discipline lint).
 * The vault-version.txt write is the lone carve-out for the root version file —
 * see bin/check-vault-discipline.sh allow-list.
 */
export async function initVault(opts: InitOpts): Promise<InitResult> {
  if (!isHttpUrl(opts.baseUrl)) {
    throw new Error(`Invalid baseUrl: '${opts.baseUrl}'. Must be http or https.`);
  }
  const paths = resolveVaultPaths(opts.slug, opts.home ? { home: opts.home } : undefined);

  if (await pathExists(paths.root)) {
    if (!opts.force) {
      throw new Error(`Vault already exists at ${paths.root}. Use --force to overwrite.`);
    }
  }

  await mkdir(paths.root, { recursive: true });
  await mkdir(paths.runs, { recursive: true });
  await mkdir(paths.defects, { recursive: true });
  await mkdir(paths.baselines, { recursive: true });

  await writeFile(paths.vaultVersion, VAULT_SCHEMA_VERSION + "\n", "utf8");

  await siteMap.write(paths.siteMap, siteMap.emptySiteMap(opts.slug, opts.baseUrl));
  await flowRegistry.write(paths.flowRegistry, flowRegistry.emptyFlowRegistry());
  await actionPolicy.write(paths.actionPolicy, actionPolicy.defaultActionPolicy());
  await defectLog.ensureExists(paths.defectLog);

  return { paths, created: true };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function isHttpUrl(u: string): boolean {
  try {
    const parsed = new URL(u);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
