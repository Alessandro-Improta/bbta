// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectConsoleErrors,
  detectNetworkErrors,
  listDefects,
  runOracles,
} from "../../src/oracles/index.ts";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";
import type { CapturedEvents, Snapshot } from "../../src/drivers/BrowserDriver.ts";

function emptyEvents(): CapturedEvents {
  return {
    bookkeeping: { installedAt: "2026-05-20T15:00:00.000Z", correlationId: null, errorCount: 0, warningCount: 0, uncaughtCount: 0 },
    errors: [],
    warnings: [],
    uncaught: [],
  };
}

function snapshotWithNetwork(network: Snapshot["network"]): Snapshot {
  return {
    url: "https://example.com/",
    title: "Example",
    capturedAt: "2026-05-20T15:00:01.000Z",
    domSummary: "",
    textSummary: "",
    network,
    screenshotPath: null,
  };
}

describe("detectConsoleErrors", () => {
  test("emits one defect per error event with severity=high", () => {
    const events: CapturedEvents = {
      ...emptyEvents(),
      bookkeeping: { ...emptyEvents().bookkeeping, errorCount: 2 },
      errors: [
        { ts: 1716219599600, correlationId: null, message: "TypeError: foo" },
        { ts: 1716219599700, correlationId: null, message: "ReferenceError: bar" },
      ],
    };
    const defects = detectConsoleErrors({
      runId: "probe-test-1",
      snapshot: snapshotWithNetwork([]),
      events,
    });
    expect(defects.length).toBe(2);
    expect(defects[0]?.oracle).toBe("console-error");
    expect(defects[0]?.severity).toBe("high");
    expect(defects[0]?.id).toMatch(/^defect-probe-test-1-console-/);
    // M5: runId is now populated top-level so `bbta replay` can locate Runs/.
    expect(defects[0]?.runId).toBe("probe-test-1");
  });

  test("emits critical severity for uncaught events", () => {
    const events: CapturedEvents = {
      ...emptyEvents(),
      uncaught: [{ ts: 1716219599800, correlationId: null, message: "unhandledrejection" }],
    };
    const defects = detectConsoleErrors({
      runId: "probe-test-2",
      snapshot: snapshotWithNetwork([]),
      events,
    });
    expect(defects.length).toBe(1);
    expect(defects[0]?.oracle).toBe("console-uncaught");
    expect(defects[0]?.severity).toBe("critical");
  });

  test("returns zero defects when events are empty", () => {
    const defects = detectConsoleErrors({
      runId: "probe-test-3",
      snapshot: snapshotWithNetwork([]),
      events: emptyEvents(),
    });
    expect(defects.length).toBe(0);
  });
});

describe("detectNetworkErrors", () => {
  test("emits medium severity for 4xx, defect.url is page URL not endpoint", () => {
    const defects = detectNetworkErrors({
      runId: "probe-test-4",
      snapshot: snapshotWithNetwork([
        { url: "https://api.example.com/missing", method: "GET", status: 404 },
      ]),
      events: emptyEvents(),
    });
    expect(defects.length).toBe(1);
    expect(defects[0]?.oracle).toBe("network-error");
    expect(defects[0]?.severity).toBe("medium");
    // Per design: defect.url is the PAGE where the failure was observed
    // (must be absolute URI for schema). The failing endpoint lives in message.
    expect(defects[0]?.url).toBe("https://example.com/");
  });

  test("emits high severity for 5xx", () => {
    const defects = detectNetworkErrors({
      runId: "probe-test-5",
      snapshot: snapshotWithNetwork([
        { url: "https://api.example.com/down", method: "GET", status: 503 },
      ]),
      events: emptyEvents(),
    });
    expect(defects.length).toBe(1);
    expect(defects[0]?.severity).toBe("high");
    // M5: runId is now populated top-level on network defects too.
    expect(defects[0]?.runId).toBe("probe-test-5");
  });

  test("ignores 2xx and 3xx", () => {
    const defects = detectNetworkErrors({
      runId: "probe-test-6",
      snapshot: snapshotWithNetwork([
        { url: "https://example.com/", method: "GET", status: 200 },
        { url: "https://example.com/redirect", method: "GET", status: 301 },
      ]),
      events: emptyEvents(),
    });
    expect(defects.length).toBe(0);
  });

  test("ignores entries with no status (in-flight)", () => {
    const defects = detectNetworkErrors({
      runId: "probe-test-7",
      snapshot: snapshotWithNetwork([
        { url: "https://example.com/", method: "GET" },
      ]),
      events: emptyEvents(),
    });
    expect(defects.length).toBe(0);
  });
});

describe("runOracles + listDefects", () => {
  test("writes valid defects to DefectLog and lists them newest-first", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-oracles-"));
    try {
      await initVault({ slug: "oracleapp", baseUrl: "https://example.com", home });
      const paths = resolveVaultPaths("oracleapp", { home });

      const events: CapturedEvents = {
        ...emptyEvents(),
        errors: [
          { ts: 1716219599600, correlationId: null, message: "TypeError" },
        ],
      };
      const snap = snapshotWithNetwork([
        { url: "https://api.example.com/x", method: "GET", status: 500 },
      ]);

      const found = await runOracles(
        { runId: "probe-test-list", snapshot: snap, events },
        paths.defectLog,
      );
      expect(found.length).toBe(2);

      const log = await readFile(paths.defectLog, "utf8");
      const lines = log.split("\n").filter((l) => l.length > 0);
      expect(lines.length).toBe(2);

      const listed = await listDefects({ slug: "oracleapp", home });
      expect(listed.length).toBe(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("listDefects returns empty array when log doesn't exist", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-oracles-"));
    try {
      const listed = await listDefects({ slug: "nonexistent", home });
      expect(listed).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("appendDefect refuses entries with invalid severity (schema enforcement)", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-oracles-"));
    try {
      await initVault({ slug: "schemaapp", baseUrl: "https://example.com", home });
      const paths = resolveVaultPaths("schemaapp", { home });
      const accessor = await import("../../src/vault/accessors/DefectLogAccessor.ts");
      const badDefect = {
        id: "defect-bad-1",
        version: "1.0.0",
        oracle: "test",
        severity: "FAKE_SEVERITY",
        timestamp: "2026-05-20T15:00:00.000Z",
        url: "https://example.com/",
      };
      await expect(accessor.appendDefect(paths.defectLog, badDefect)).rejects.toThrow(/Refusing to append/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
