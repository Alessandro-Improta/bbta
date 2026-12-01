// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { substitute, loadTestDataConfig, _internals } from "../../src/data/testData.ts";

describe("substitute", () => {
  test("returns undefined when input is undefined (no-op)", () => {
    expect(substitute(undefined, { runId: "r1" })).toBeUndefined();
  });

  test("passes through strings with no placeholders", () => {
    expect(substitute("plain text", { runId: "r1" })).toBe("plain text");
  });

  test("replaces {auto-email} with bbta-test-<runId>-N@example.test by default", () => {
    const out = substitute("{auto-email}", { runId: "explore-2026-05-20T10-00-00Z-abc123" });
    expect(out).toMatch(/^bbta-test-[a-zA-Z0-9-]+-1@example\.test$/);
  });

  test("emailDomain override is respected", () => {
    const out = substitute("{auto-email}", { runId: "r1", emailDomain: "bbta.example.com" });
    expect(out).toMatch(/@bbta\.example\.com$/);
  });

  test("multiple {auto-email} in one string increment the counter", () => {
    const out = substitute("{auto-email}, {auto-email}", { runId: "r1" });
    expect(out).toMatch(/-1@example\.test, [^,]*-2@example\.test/);
  });

  test("curated selector override beats generation", () => {
    const out = substitute("{auto-email}", {
      runId: "r1",
      selector: "input[name=signup-email]",
      curated: { "input[name=signup-email]": "alice@curated.test" },
    });
    expect(out).toBe("alice@curated.test");
  });

  test("unknown placeholder passes through verbatim (no silent mutation)", () => {
    const out = substitute("{auto-unknown-thing}", { runId: "r1" });
    expect(out).toBe("{auto-unknown-thing}");
  });

  test("deterministic across calls with the same seed", () => {
    const a = substitute("{auto-name}", { runId: "r-seed", seed: 42 });
    const b = substitute("{auto-name}", { runId: "different-runid", seed: 42 });
    expect(a).toBe(b);
  });

  test("deterministic across calls with the same runId (no explicit seed)", () => {
    // Per Advisor M6 concern: the Faker seed is derived from runId, so two
    // substitute() calls with the same runId must produce the same value for
    // the same placeholder. Counter restarts per call → first-occurrence
    // yields identical output across calls.
    const ctx = { runId: "explore-2026-05-20T10-00-00Z-abc" };
    const a = substitute("{auto-email}", ctx);
    const b = substitute("{auto-email}", ctx);
    expect(a).toBe(b);
  });

  test("counter increments within a single substitute() call (multi-placeholder)", () => {
    // Documented behavior: {auto-email}-twice in ONE value yields N=1 and N=2.
    const out = substitute("{auto-email} + {auto-email}", { runId: "r-counter" }) ?? "";
    const parts = out.split(" + ");
    expect(parts[0]).not.toBe(parts[1]);
    expect(parts[0]).toContain("-1@");
    expect(parts[1]).toContain("-2@");
  });

  test("auto-uuid is a real UUID shape", () => {
    const out = substitute("{auto-uuid}", { runId: "r1" });
    expect(out).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });
});

describe("loadTestDataConfig", () => {
  test("returns empty config when YAML file does not exist", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-td-"));
    try {
      const config = await loadTestDataConfig(join(home, "test-data.yaml"));
      expect(config).toEqual({});
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("reads emailDomain + curated map from YAML", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-td-"));
    try {
      const yamlPath = join(home, "test-data.yaml");
      await writeFile(
        yamlPath,
        `emailDomain: bbta.example.com\ncurated:\n  "input[name=email]": "alice@curated.test"\n  "input[name=plan]": "premium"\n`,
        "utf8",
      );
      const config = await loadTestDataConfig(yamlPath);
      expect(config.emailDomain).toBe("bbta.example.com");
      expect(config.curated?.["input[name=email]"]).toBe("alice@curated.test");
      expect(config.curated?.["input[name=plan]"]).toBe("premium");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("internals", () => {
  test("hashSeed is deterministic", () => {
    expect(_internals.hashSeed("hello")).toBe(_internals.hashSeed("hello"));
    expect(_internals.hashSeed("hello")).not.toBe(_internals.hashSeed("HELLO"));
  });

  test("sanitizeRunIdForEmail strips non-allowed chars and trims trailing dashes", () => {
    expect(_internals.sanitizeRunIdForEmail("explore-2026-05-20T10:00:00Z-abc")).toBe("explore-2026-05-20T10-00-00Z-abc");
    expect(_internals.sanitizeRunIdForEmail("---trailing---")).toBe("trailing");
  });

  test("KNOWN_PLACEHOLDERS covers the documented set", () => {
    expect(_internals.KNOWN_PLACEHOLDERS.has("auto-email")).toBe(true);
    expect(_internals.KNOWN_PLACEHOLDERS.has("auto-uuid")).toBe(true);
    expect(_internals.KNOWN_PLACEHOLDERS.has("not-a-placeholder")).toBe(false);
  });
});
