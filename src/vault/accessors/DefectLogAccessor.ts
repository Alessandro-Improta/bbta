// SPDX-License-Identifier: Apache-2.0

import { writeFile, appendFile, access } from "node:fs/promises";
import { validate } from "./schemaValidator.ts";

/**
 * DefectLog is an append-only JSONL stream. M1 introduced ensure-exists + raw
 * append; M3 adds appendDefect which validates the entry against the
 * DefectEntry v1 schema before writing.
 */
export async function ensureExists(path: string): Promise<void> {
  try {
    await access(path);
  } catch {
    await writeFile(path, "", "utf8");
  }
}

export async function appendEntry(path: string, entry: Record<string, unknown>): Promise<void> {
  const line = JSON.stringify(entry) + "\n";
  await appendFile(path, line, "utf8");
}

/**
 * Append a defect entry. Validates against the DefectEntry v1 schema; refuses
 * to write invalid entries (preserves the M3 contract that DefectLog readers
 * never have to defensive-parse against malformed data).
 */
export async function appendDefect(path: string, defect: Record<string, unknown>): Promise<void> {
  const v = validate("DefectEntry", defect);
  if (!v.ok) {
    throw new Error(`Refusing to append invalid Defect to ${path}:\n  ${v.errors.join("\n  ")}`);
  }
  const line = JSON.stringify(defect) + "\n";
  await appendFile(path, line, "utf8");
}
