// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReplay, readReplay, writeReplay } from "../../src/replay/replay.ts";
import type { Snapshot, CapturedEvents } from "../../src/drivers/BrowserDriver.ts";

function fakeSnapshot(): Snapshot {
  return {
    url: "https://example.com",
    title: "Example",
    capturedAt: "2026-05-20T15:00:00.000Z",
    domSummary: "<html>...</html>",
    textSummary: "Example text",
    network: [
      { url: "https://example.com/api", method: "GET", status: 200 },
    ],
    screenshotPath: "/tmp/x.png",
  };
}

function emptyCapturedEvents(): CapturedEvents {
  return {
    bookkeeping: {
      installedAt: "2026-05-20T14:59:59.500Z",
      correlationId: "test-correlation",
      errorCount: 0,
      warningCount: 0,
      uncaughtCount: 0,
    },
    errors: [],
    warnings: [],
    uncaught: [],
  };
}

describe("replay round-trip", () => {
  test("buildReplay + writeReplay + readReplay returns identical structure", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-replay-"));
    try {
      const path = join(home, "replay.v1.json");
      const replay = buildReplay({
        kind: "probe",
        runId: "probe-test-123",
        driver: "interceptor",
        url: "https://example.com",
        correlationId: "test-correlation",
        startedAt: "2026-05-20T14:59:59.000Z",
        completedAt: "2026-05-20T15:00:00.500Z",
        snapshot: fakeSnapshot(),
        events: emptyCapturedEvents(),
      });
      await writeReplay(path, replay);
      const restored = await readReplay(path);
      // M6: REPLAY_SCHEMA_VERSION bumped to 1.1.0 (additive actions[] field).
      // v1.0.0 entries still accepted by the schema; new entries are v1.1.0.
      expect(restored.version).toBe("1.1.0");
      expect(restored.runId).toBe("probe-test-123");
      expect(restored.driver).toBe("interceptor");
      expect(restored.url).toBe("https://example.com");
      expect(restored.snapshot.url).toBe("https://example.com");
      expect(restored.events.bookkeeping.errorCount).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("writeReplay rejects invalid kind", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-replay-"));
    try {
      const path = join(home, "replay.v1.json");
      const replay = buildReplay({
        kind: "probe",
        runId: "x",
        driver: "interceptor",
        url: "https://example.com",
        startedAt: "2026-05-20T14:59:59.000Z",
        completedAt: "2026-05-20T15:00:00.500Z",
        snapshot: fakeSnapshot(),
        events: emptyCapturedEvents(),
      });
      const tampered = { ...replay, kind: "invalid-kind" };
      await expect(writeReplay(path, tampered as never)).rejects.toThrow(/Refusing to write invalid/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("captureScript bookkeeping fields ride through schema validation", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-replay-"));
    try {
      const path = join(home, "replay.v1.json");
      const events: CapturedEvents = {
        bookkeeping: {
          installedAt: "2026-05-20T14:59:59.500Z",
          correlationId: "corr-abc",
          errorCount: 1,
          warningCount: 0,
          uncaughtCount: 0,
        },
        errors: [
          { ts: 1716219599600, correlationId: "corr-abc", message: "TypeError: foo is undefined", stack: "at bar (a.js:1:1)" },
        ],
        warnings: [],
        uncaught: [],
      };
      const replay = buildReplay({
        kind: "probe",
        runId: "probe-correlated",
        driver: "interceptor",
        url: "https://example.com",
        correlationId: "corr-abc",
        startedAt: "2026-05-20T14:59:59.000Z",
        completedAt: "2026-05-20T15:00:00.500Z",
        snapshot: fakeSnapshot(),
        events,
      });
      await writeReplay(path, replay);
      const restored = await readReplay(path);
      expect(restored.events.errors.length).toBe(1);
      const firstError = restored.events.errors[0];
      expect(firstError).toBeDefined();
      if (firstError) {
        expect(firstError.correlationId).toBe("corr-abc");
        expect(firstError.message).toContain("TypeError");
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
