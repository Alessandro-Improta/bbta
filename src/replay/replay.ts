// SPDX-License-Identifier: Apache-2.0

import { readFile } from "node:fs/promises";
import { validate } from "../vault/accessors/schemaValidator.ts";
import { writeArtifact } from "../vault/artifacts.ts";
import { REPLAY_SCHEMA_VERSION, type ReplayAction } from "../core/types.ts";
import type { Snapshot, CapturedEvents } from "../drivers/BrowserDriver.ts";

export type ReplayKind = "probe" | "explore-step" | "regress-step";

export interface Replay {
  readonly version: string;
  readonly kind: ReplayKind;
  readonly runId: string;
  readonly driver?: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly url: string;
  readonly correlationId: string | null;
  readonly snapshot: Snapshot;
  readonly events: CapturedEvents;
  /** v1.1+: optional thin trail of actions attempted during the step. */
  readonly actions?: readonly ReplayAction[];
}

export function buildReplay(input: {
  readonly kind: ReplayKind;
  readonly runId: string;
  readonly driver: string;
  readonly url: string;
  readonly correlationId?: string | null;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly snapshot: Snapshot;
  readonly events: CapturedEvents;
  readonly actions?: readonly ReplayAction[];
}): Replay {
  const base: {
    version: string;
    kind: ReplayKind;
    runId: string;
    driver: string;
    startedAt: string;
    completedAt: string;
    url: string;
    correlationId: string | null;
    snapshot: Snapshot;
    events: CapturedEvents;
    actions?: readonly ReplayAction[];
  } = {
    version: REPLAY_SCHEMA_VERSION,
    kind: input.kind,
    runId: input.runId,
    driver: input.driver,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    url: input.url,
    correlationId: input.correlationId ?? null,
    snapshot: input.snapshot,
    events: input.events,
  };
  if (input.actions !== undefined && input.actions.length > 0) {
    base.actions = input.actions;
  }
  return base as Replay;
}

export async function writeReplay(path: string, replay: Replay): Promise<void> {
  const v = validate("Replay", replay);
  if (!v.ok) {
    throw new Error(`Refusing to write invalid Replay to ${path}:\n  ${v.errors.join("\n  ")}`);
  }
  await writeArtifact(path, JSON.stringify(replay, null, 2) + "\n");
}

export async function readReplay(path: string): Promise<Replay> {
  const raw = await readFile(path, "utf8");
  const data: unknown = JSON.parse(raw);
  const v = validate("Replay", data);
  if (!v.ok) {
    throw new Error(`Replay at ${path} failed schema validation:\n  ${v.errors.join("\n  ")}`);
  }
  return data as Replay;
}
