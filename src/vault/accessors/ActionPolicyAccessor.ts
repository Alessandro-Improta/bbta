// SPDX-License-Identifier: Apache-2.0

import { readFile, writeFile } from "node:fs/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { VAULT_SCHEMA_VERSION } from "../../core/types.ts";
import { validate } from "./schemaValidator.ts";

export interface ActionPolicy {
  readonly version: string;
  readonly denyKeywordPatterns: readonly string[];
  readonly denyAriaLabelPatterns: readonly string[];
  readonly allowOverrides: ReadonlyArray<{ selector: string; reason?: string }>;
  readonly denyOverrides?: ReadonlyArray<{ selector: string; reason?: string }>;
}

/**
 * Conservative defaults — keyword and aria-label patterns only.
 * Outcome-deny and circuit-breaker layers ship at M8 (safety stack milestone).
 * Per D-Q7: tolerances default wide; B2 dismissal loop tightens later.
 */
export function defaultActionPolicy(): ActionPolicy {
  return {
    version: VAULT_SCHEMA_VERSION,
    denyKeywordPatterns: [
      "delete",
      "remove",
      "cancel subscription",
      "deactivate",
      "wipe",
      "destroy",
    ],
    denyAriaLabelPatterns: [
      "delete",
      "remove",
      "trash",
      "deactivate",
    ],
    allowOverrides: [],
  };
}

export async function read(path: string): Promise<ActionPolicy> {
  const raw = await readFile(path, "utf8");
  const data: unknown = parseYaml(raw);
  const v = validate("ActionPolicy", data);
  if (!v.ok) {
    throw new Error(`ActionPolicy at ${path} failed schema validation:\n  ${v.errors.join("\n  ")}`);
  }
  return data as ActionPolicy;
}

export async function write(path: string, data: ActionPolicy): Promise<void> {
  const v = validate("ActionPolicy", data);
  if (!v.ok) {
    throw new Error(`Refusing to write invalid ActionPolicy to ${path}:\n  ${v.errors.join("\n  ")}`);
  }
  await writeFile(path, stringifyYaml(data), "utf8");
}
