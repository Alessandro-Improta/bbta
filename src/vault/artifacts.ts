// SPDX-License-Identifier: Apache-2.0

import { appendFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { VaultPaths } from "../core/types.ts";

/**
 * Path helpers + directory bootstrapping for run/defect/baseline artifacts.
 * The artifact-write boundary (separate from the schema'd top-level vault
 * state files which go through accessors). This module IS allowed to mkdir.
 */

export function runDir(paths: VaultPaths, runId: string): string {
  return join(paths.runs, runId);
}

export function defectDir(paths: VaultPaths, defectId: string): string {
  return join(paths.defects, defectId);
}

export function baselineDir(paths: VaultPaths, stateHash: string): string {
  return join(paths.baselines, stateHash);
}

export async function ensureRunDir(paths: VaultPaths, runId: string): Promise<string> {
  const dir = runDir(paths, runId);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function ensureDefectDir(paths: VaultPaths, defectId: string): Promise<string> {
  const dir = defectDir(paths, defectId);
  await mkdir(dir, { recursive: true });
  return dir;
}

export function newRunId(prefix: "probe" | "explore" | "regress"): string {
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace(/Z$/, "Z");
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${stamp}-${suffix}`;
}

/**
 * Write a serialized artifact (e.g. replay.v1.json) to an absolute path.
 * Centralizes the fs call so callers in src/replay/, src/drivers/, etc.
 * never need to touch fs.writeFile directly (preserves discipline).
 */
export async function writeArtifact(path: string, contents: string): Promise<void> {
  // Use Bun's native write for consistency with screenshot path; fall back to fs/promises if needed.
  await Bun.write(path, contents);
}

/**
 * Append one line to a JSONL artifact (e.g. WatchLog.jsonl), creating parent
 * directories as needed. Centralized here per vault write discipline — JSONL
 * appenders outside src/vault/ route through this helper, mirroring
 * writeArtifact for whole-file writes. (M8 iter 38: WatchLog consumer.)
 */
export async function appendArtifactLine(path: string, line: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${line}\n`, "utf8");
}

/**
 * Ensure a directory exists. Generic sibling of ensureRunDir/ensureDefectDir
 * for callers outside src/vault/ that need a directory (e.g. the launchd
 * scheduler's LaunchAgents dir) without touching fs.mkdir directly. (M8 iter 38.)
 */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/**
 * Remove a file (force — no error when absent). Centralized per write
 * discipline so callers outside src/vault/ (e.g. launchd plist uninstall)
 * never call fs.rm directly. (M8 iter 38.)
 */
export async function removeArtifact(path: string): Promise<void> {
  await rm(path, { force: true });
}
