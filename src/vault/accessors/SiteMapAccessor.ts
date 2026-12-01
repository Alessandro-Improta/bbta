// SPDX-License-Identifier: Apache-2.0

import { readFile, writeFile } from "node:fs/promises";
import { VAULT_SCHEMA_VERSION, type AppSlug } from "../../core/types.ts";
import { validate } from "./schemaValidator.ts";

export interface SiteMap {
  readonly version: string;
  readonly appSlug: AppSlug;
  readonly baseUrl: string;
  readonly states: Record<string, unknown>;
}

export function emptySiteMap(appSlug: AppSlug, baseUrl: string): SiteMap {
  return { version: VAULT_SCHEMA_VERSION, appSlug, baseUrl, states: {} };
}

export async function read(path: string): Promise<SiteMap> {
  const raw = await readFile(path, "utf8");
  const data: unknown = JSON.parse(raw);
  const v = validate("SiteMap", data);
  if (!v.ok) {
    throw new Error(`SiteMap at ${path} failed schema validation:\n  ${v.errors.join("\n  ")}`);
  }
  return data as SiteMap;
}

export async function write(path: string, data: SiteMap): Promise<void> {
  const v = validate("SiteMap", data);
  if (!v.ok) {
    throw new Error(`Refusing to write invalid SiteMap to ${path}:\n  ${v.errors.join("\n  ")}`);
  }
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", "utf8");
}
