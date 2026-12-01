// SPDX-License-Identifier: Apache-2.0

import { readFile, readdir, access } from "node:fs/promises";
import { join } from "node:path";
import type { RunSummary, VaultPaths } from "../../core/types.ts";
import { validate } from "./schemaValidator.ts";
import { writeArtifact } from "../artifacts.ts";

const RUN_FILE = "run.json";

export async function write(runDirPath: string, summary: RunSummary): Promise<string> {
  const v = validate("Run", summary);
  if (!v.ok) {
    throw new Error(`Refusing to write invalid RunSummary:\n  ${v.errors.join("\n  ")}`);
  }
  const filePath = join(runDirPath, RUN_FILE);
  await writeArtifact(filePath, JSON.stringify(summary, null, 2) + "\n");
  return filePath;
}

export async function read(runDirPath: string): Promise<RunSummary> {
  const filePath = join(runDirPath, RUN_FILE);
  const raw = await readFile(filePath, "utf8");
  const data: unknown = JSON.parse(raw);
  const v = validate("Run", data);
  if (!v.ok) {
    throw new Error(`RunSummary at ${filePath} failed schema validation:\n  ${v.errors.join("\n  ")}`);
  }
  return data as RunSummary;
}

/**
 * Walk paths.runs and return every readable run.json summary, sorted by
 * completedAt ascending. Silently skips run directories without a run.json
 * (e.g. legacy pre-M5 runs) so coverage degrades gracefully.
 */
export async function readAll(paths: VaultPaths): Promise<RunSummary[]> {
  try {
    await access(paths.runs);
  } catch {
    return [];
  }
  const entries = await readdir(paths.runs, { withFileTypes: true });
  const summaries: RunSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const summary = await read(join(paths.runs, entry.name));
      summaries.push(summary);
    } catch {
      // Skip — directory may be legacy or partially written; coverage degrades.
    }
  }
  summaries.sort((a, b) => (a.completedAt < b.completedAt ? -1 : a.completedAt > b.completedAt ? 1 : 0));
  return summaries;
}
