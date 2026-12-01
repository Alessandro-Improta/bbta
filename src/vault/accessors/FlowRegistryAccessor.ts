// SPDX-License-Identifier: Apache-2.0

import { readFile, writeFile } from "node:fs/promises";
import { VAULT_SCHEMA_VERSION } from "../../core/types.ts";
import { validate } from "./schemaValidator.ts";

export interface FlowRegistry {
  readonly version: string;
  readonly flows: Record<string, unknown>;
  readonly pending: Record<string, unknown>;
}

export function emptyFlowRegistry(): FlowRegistry {
  return { version: VAULT_SCHEMA_VERSION, flows: {}, pending: {} };
}

export async function read(path: string): Promise<FlowRegistry> {
  const raw = await readFile(path, "utf8");
  const data: unknown = JSON.parse(raw);
  const v = validate("FlowRegistry", data);
  if (!v.ok) {
    throw new Error(`FlowRegistry at ${path} failed schema validation:\n  ${v.errors.join("\n  ")}`);
  }
  return data as FlowRegistry;
}

export async function write(path: string, data: FlowRegistry): Promise<void> {
  const v = validate("FlowRegistry", data);
  if (!v.ok) {
    throw new Error(`Refusing to write invalid FlowRegistry to ${path}:\n  ${v.errors.join("\n  ")}`);
  }
  await writeFile(path, JSON.stringify(data, null, 2) + "\n", "utf8");
}
