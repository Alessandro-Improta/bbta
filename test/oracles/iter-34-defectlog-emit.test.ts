// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findingToDefect,
  emitInconsistencyDefects,
  type InconsistencyFinding,
} from "../../src/oracles/inconsistencyOracle.ts";
import { ensureExists, appendDefect } from "../../src/vault/accessors/DefectLogAccessor.ts";
import type { SiteMap } from "../../src/vault/accessors/SiteMapAccessor.ts";

/**
 * Iter 34 — Inconsistency oracle DefectLog integration tests.
 *
 * Closes iter-33's #1 entry obligation: wire detectInconsistency findings to
 * DefectLog gated on iter-32's isDefectWorthy. The substrate (cross-run
 * exercised history) was unlocked by iter-33's mergeExercisedAppend; the
 * gating helper (isDefectWorthy) was extracted in iter-32. Iter 34 is the
 * emit-path slice on top.
 *
 * Pre-iter-29 design discipline preserved:
 *   - findingToDefect is a pure function (no I/O). Only side effect is in
 *     emitInconsistencyDefects (the orchestrator that calls appendDefect).
 *   - emitInconsistencyDefects writes through appendDefect — schema-validated;
 *     malformed entries are refused before they reach the log (M3 contract).
 *   - --emit and --report-only stay orthogonal (write-control vs exit-code).
 */

const NOW = "2026-05-29T12:00:00.000Z";

function makeFinding(overrides: Partial<InconsistencyFinding>): InconsistencyFinding {
  return {
    elementId: "button::Submit",
    stateHash: "abc123def456",
    kind: "button",
    okCount: 3,
    naCount: 3,
    verdictSequence: ["ok", "ok", "ok", "n/a", "n/a", "n/a"],
    runIds: ["run-1", "run-1", "run-2", "run-3", "run-4", "run-5"],
    firstSeen: "2026-05-20T08:00:00.000Z",
    lastSeen: "2026-05-29T08:00:00.000Z",
    minObservationsPerSideUsed: 3,
    pattern: "regression",
    currentState: "n/a",
    ...overrides,
  };
}

function makeSiteMap(stateHash: string, url: string): SiteMap {
  return {
    version: "1.0.0",
    appSlug: "test-app",
    baseUrl: "https://example.test",
    states: {
      [stateHash]: {
        url,
        discoveredAt: "2026-05-20T08:00:00.000Z",
        interactiveElements: [],
        exercised: [],
      },
    },
  } as unknown as SiteMap;
}

describe("findingToDefect — pure helper conversion (ISC-310, ISC-311, ISC-312)", () => {
  test("oracle is 'inconsistency'", () => {
    const f = makeFinding({});
    const d = findingToDefect(f, "https://example.test/page", NOW);
    expect(d.oracle).toBe("inconsistency");
  });

  test("url comes from the passed-in resolved URL string", () => {
    const f = makeFinding({});
    const d = findingToDefect(f, "https://example.test/checkout", NOW);
    expect(d.url).toBe("https://example.test/checkout");
  });

  test("version field equals VAULT_SCHEMA_VERSION ('1.0.0')", () => {
    const f = makeFinding({});
    const d = findingToDefect(f, "https://example.test/p", NOW);
    expect(d.version).toBe("1.0.0");
  });
});

describe("findingToDefect — severity mapping (ISC-313, ISC-313.1)", () => {
  test("regression → severity='high'", () => {
    const f = makeFinding({ pattern: "regression" });
    expect(findingToDefect(f, "https://x.test/p", NOW).severity).toBe("high");
  });

  test("intermittent → severity='medium'", () => {
    const f = makeFinding({ pattern: "intermittent", currentState: "n/a" });
    expect(findingToDefect(f, "https://x.test/p", NOW).severity).toBe("medium");
  });

  test("recovery defensive default → severity='medium' (would normally be filtered upstream)", () => {
    // recovery is filtered out by isDefectWorthy before reaching the emitter
    // in production paths, but the helper must not produce undefined severity
    // if someone calls it directly. Defensive default per Advisor risk 1.
    const f = makeFinding({ pattern: "recovery", currentState: "ok" });
    expect(findingToDefect(f, "https://x.test/p", NOW).severity).toBe("medium");
  });

  test("stable defensive default → severity='medium'", () => {
    const f = makeFinding({ pattern: "stable" });
    expect(findingToDefect(f, "https://x.test/p", NOW).severity).toBe("medium");
  });
});

describe("findingToDefect — runId derivation (ISC-314)", () => {
  test("runId = last entry of finding.runIds (most recent observation)", () => {
    const f = makeFinding({ runIds: ["run-a", "run-b", "run-c", "run-d", "run-e", "run-z"] });
    expect(findingToDefect(f, "https://x.test/p", NOW).runId).toBe("run-z");
  });

  test("runIds with mixed empty strings still surfaces last non-empty when last is non-empty", () => {
    const f = makeFinding({ runIds: ["", "", "run-2", "run-3", "run-4", "run-5"] });
    expect(findingToDefect(f, "https://x.test/p", NOW).runId).toBe("run-5");
  });
});

describe("findingToDefect — id format (ISC-315, ISC-315.1)", () => {
  test("id includes pattern label", () => {
    const f = makeFinding({ pattern: "regression" });
    const d = findingToDefect(f, "https://x.test/p", NOW);
    expect(d.id).toContain("regression");
  });

  test("id includes the last runId", () => {
    const f = makeFinding({ runIds: ["r1", "r2", "r3", "r4", "r5", "run-LAST"] });
    const d = findingToDefect(f, "https://x.test/p", NOW);
    expect(d.id).toContain("run-LAST");
  });

  test("id starts with 'defect-' prefix matching the existing oracle convention", () => {
    const f = makeFinding({});
    const d = findingToDefect(f, "https://x.test/p", NOW);
    expect(d.id.startsWith("defect-")).toBe(true);
  });

  test("collision regression: same elementId+pattern on DIFFERENT stateHash → DIFFERENT ids", () => {
    // The Advisor flagged this as the subtle bug most likely to survive tests
    // and bite later. A cross-action pattern legitimately spans multiple states;
    // ids must encode enough of the bucket key to stay unique.
    const a = makeFinding({ stateHash: "stateA0000aaaa" });
    const b = makeFinding({ stateHash: "stateB0000bbbb" });
    const da = findingToDefect(a, "https://x.test/a", NOW);
    const db = findingToDefect(b, "https://x.test/b", NOW);
    expect(da.id).not.toBe(db.id);
  });
});

describe("findingToDefect — message + timestamp (ISC-316)", () => {
  test("message includes pattern, elementId, and ok/n/a counts", () => {
    const f = makeFinding({});
    const d = findingToDefect(f, "https://x.test/p", NOW);
    expect(d.message).toContain("regression");
    expect(d.message).toContain("button::Submit");
    expect(d.message).toContain("ok=3");
    expect(d.message).toContain("n/a=3");
  });

  test("timestamp = nowIso argument (emission time, not finding.lastSeen)", () => {
    const f = makeFinding({});
    const d = findingToDefect(f, "https://x.test/p", NOW);
    expect(d.timestamp).toBe(NOW);
  });

  test("action field is OMITTED (cross-action pattern, not bound to one action)", () => {
    const f = makeFinding({});
    const d = findingToDefect(f, "https://x.test/p", NOW);
    expect(d.action).toBeUndefined();
  });
});

describe("emitInconsistencyDefects — orchestrator (ISC-317, ISC-318, ISC-319, ISC-320)", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bbta-iter34-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("filters via isDefectWorthy — only regression and intermittent+n/a survive", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-a", "https://x.test/a");
    const findings: InconsistencyFinding[] = [
      makeFinding({ stateHash: "hash-a", pattern: "regression", currentState: "n/a" }),
      makeFinding({ stateHash: "hash-a", pattern: "recovery", currentState: "ok" }),
      makeFinding({ stateHash: "hash-a", pattern: "intermittent", currentState: "n/a" }),
      makeFinding({ stateHash: "hash-a", pattern: "intermittent", currentState: "ok" }),
    ];
    const emitted = await emitInconsistencyDefects(findings, sm, logPath, NOW);
    expect(emitted.length).toBe(2);
    const patterns = emitted.map((d) => d.message).join("\n");
    expect(patterns).toContain("regression");
    expect(patterns).toContain("intermittent");
  });

  test("looks up url from siteMap.states[stateHash].url", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-x", "https://x.test/lookup-me");
    const emitted = await emitInconsistencyDefects(
      [makeFinding({ stateHash: "hash-x" })],
      sm,
      logPath,
      NOW,
    );
    expect(emitted.length).toBe(1);
    expect(emitted[0]?.url).toBe("https://x.test/lookup-me");
  });

  test("writes through appendDefect (schema-validated) — entries readable from disk", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-w", "https://x.test/w");
    await emitInconsistencyDefects([makeFinding({ stateHash: "hash-w" })], sm, logPath, NOW);
    const raw = await readFile(logPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed["oracle"]).toBe("inconsistency");
    expect(parsed["version"]).toBe("1.0.0");
  });

  test("returns the emitted Defect[] (not the input findings)", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-r", "https://x.test/r");
    const findings = [makeFinding({ stateHash: "hash-r" })];
    const emitted = await emitInconsistencyDefects(findings, sm, logPath, NOW);
    expect(emitted.length).toBe(1);
    expect(emitted[0]?.id).toBeDefined();
    // returned shape is Defect, not InconsistencyFinding — id starts with 'defect-'
    expect(emitted[0]?.id.startsWith("defect-")).toBe(true);
  });
});

describe("emitInconsistencyDefects — defensive skips (ISC-321, ISC-321.1)", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bbta-iter34-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("skips findings whose state has no url in the SiteMap (no throw)", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    // SiteMap only has hash-a; finding refs hash-missing
    const sm = makeSiteMap("hash-a", "https://x.test/a");
    const emitted = await emitInconsistencyDefects(
      [makeFinding({ stateHash: "hash-missing" })],
      sm,
      logPath,
      NOW,
    );
    expect(emitted.length).toBe(0);
  });

  test("skips findings with empty runIds (no lastRunId derivable)", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-empty", "https://x.test/e");
    // Constructing a pathological finding — runIds=[] should NEVER come from
    // detectInconsistency (its threshold gate guarantees ≥6 attempts), but the
    // emitter must not produce a malformed Defect even if a caller hand-constructs one.
    const emitted = await emitInconsistencyDefects(
      [makeFinding({ stateHash: "hash-empty", runIds: [] })],
      sm,
      logPath,
      NOW,
    );
    expect(emitted.length).toBe(0);
  });
});

describe("emitInconsistencyDefects — anti-criteria (ISC-323, ISC-324, ISC-325)", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bbta-iter34-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("recovery findings produce zero writes", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-rec", "https://x.test/rec");
    await emitInconsistencyDefects(
      [makeFinding({ stateHash: "hash-rec", pattern: "recovery", currentState: "ok" })],
      sm,
      logPath,
      NOW,
    );
    const raw = await readFile(logPath, "utf8");
    expect(raw).toBe("");
  });

  test("intermittent+currentState='ok' findings produce zero writes", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-int", "https://x.test/int");
    await emitInconsistencyDefects(
      [makeFinding({ stateHash: "hash-int", pattern: "intermittent", currentState: "ok" })],
      sm,
      logPath,
      NOW,
    );
    const raw = await readFile(logPath, "utf8");
    expect(raw).toBe("");
  });
});

describe("emitInconsistencyDefects — Advisor pre-complete anti-criteria (iter-34)", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bbta-iter34-adv-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("ISC-321.3 — within-state collision: different elementIds on SAME stateHash → different defect ids", async () => {
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-shared", "https://x.test/shared");
    const findings: InconsistencyFinding[] = [
      makeFinding({ stateHash: "hash-shared", elementId: "button::Save" }),
      makeFinding({ stateHash: "hash-shared", elementId: "button::Cancel" }),
    ];
    const emitted = await emitInconsistencyDefects(findings, sm, logPath, NOW);
    expect(emitted.length).toBe(2);
    expect(emitted[0]?.id).not.toBe(emitted[1]?.id);
  });

  test("ISC-321.4 — re-emit idempotency at READ: re-running --emit appends duplicate lines (existing oracle pattern); read-time dedup via normalizeMessage coalesces them", async () => {
    // Project pattern (per src/oracles/index.ts comment): "Deduplication: at M3
    // each occurrence emits its own defect entry... coalesce-on-read using the
    // dedup-key shape: oracle + normalized(message) + url." iter-34 follows
    // this pattern unchanged — emitInconsistencyDefects appends on every call;
    // dedup happens at read time via dedupKey() in src/oracles/index.ts which
    // defaults to `${oracle}::${url}::${normalizedMessage}`. normalizeMessage
    // strips timestamps (<ts>), hex 8+ chars (<hash>, catches stateHash), and
    // numbers (<n>, catches okCount/naCount), so two emissions of the SAME
    // finding produce the SAME dedup key even when ok/n/a counts have grown.
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm = makeSiteMap("hash-rerun", "https://x.test/rerun");

    // Emit run 1: ok=3 n/a=3.
    const run1Finding = makeFinding({ stateHash: "hash-rerun", okCount: 3, naCount: 3 });
    await emitInconsistencyDefects([run1Finding], sm, logPath, NOW);

    // Emit run 2: same finding identity, more observations accumulated (ok=4 n/a=5).
    const run2Finding = makeFinding({
      stateHash: "hash-rerun",
      okCount: 4,
      naCount: 5,
      runIds: ["run-1", "run-1", "run-2", "run-3", "run-4", "run-5", "run-6", "run-7", "run-NEW"],
    });
    await emitInconsistencyDefects([run2Finding], sm, logPath, "2026-05-30T12:00:00.000Z");

    // Disk has 2 lines (append-only at write — existing oracle pattern).
    const raw = await readFile(logPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(2);

    // Read-time dedup via the project's normalizeMessage + default dedupKey path
    // produces the same key for both — confirm by replicating the normalizer.
    const normalize = (s: string): string =>
      s.replace(/\b\d{4}-\d{2}-\d{2}T[0-9:.\-]+Z?\b/g, "<ts>")
        .replace(/\b[0-9a-f]{8,}\b/gi, "<hash>")
        .replace(/\b\d+\b/g, "<n>")
        .trim();
    const e1 = JSON.parse(lines[0]!) as { oracle: string; url: string; message: string };
    const e2 = JSON.parse(lines[1]!) as { oracle: string; url: string; message: string };
    const k1 = `${e1.oracle}::${e1.url}::${normalize(e1.message)}`;
    const k2 = `${e2.oracle}::${e2.url}::${normalize(e2.message)}`;
    expect(k1).toBe(k2);
  });
});

describe("emitInconsistencyDefects — schema round-trip (ISC-328)", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "bbta-iter34-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("emitted defects pass DefectEntry v1 schema (appendDefect validates) — full round-trip", async () => {
    // Construct multiple findings spanning both defect-worthy patterns,
    // confirm all of them write through the schema-validating appendDefect
    // without throwing. Reading back the JSONL and re-appending each entry
    // through appendDefect a second time confirms the schema accepts them
    // (would throw on malformed input — appendDefect is the M3 contract).
    const logPath = join(tmp, "DefectLog.jsonl");
    await ensureExists(logPath);
    const sm: SiteMap = {
      version: "1.0.0",
      appSlug: "test-app",
      baseUrl: "https://example.test",
      states: {
        "hash-1": { url: "https://example.test/a", discoveredAt: NOW, interactiveElements: [], exercised: [] },
        "hash-2": { url: "https://example.test/b", discoveredAt: NOW, interactiveElements: [], exercised: [] },
      },
    } as unknown as SiteMap;
    const findings: InconsistencyFinding[] = [
      makeFinding({ stateHash: "hash-1", pattern: "regression", currentState: "n/a", elementId: "button::Submit" }),
      makeFinding({ stateHash: "hash-2", pattern: "intermittent", currentState: "n/a", elementId: "button::Save" }),
    ];
    const emitted = await emitInconsistencyDefects(findings, sm, logPath, NOW);
    expect(emitted.length).toBe(2);

    // Read back and re-append through validator — would throw on malformed input.
    const raw = await readFile(logPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(2);
    const replayPath = join(tmp, "DefectLog-replay.jsonl");
    await ensureExists(replayPath);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      // appendDefect throws if schema validation fails — running it on every
      // emitted entry is the round-trip schema check.
      await appendDefect(replayPath, parsed);
    }
    const replayed = await readFile(replayPath, "utf8");
    expect(replayed.split("\n").filter((l) => l.length > 0).length).toBe(2);
  });
});
