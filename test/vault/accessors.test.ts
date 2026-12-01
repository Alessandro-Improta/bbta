// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "../../src/vault/accessors/schemaValidator.ts";
import * as siteMap from "../../src/vault/accessors/SiteMapAccessor.ts";
import * as flowRegistry from "../../src/vault/accessors/FlowRegistryAccessor.ts";
import * as actionPolicy from "../../src/vault/accessors/ActionPolicyAccessor.ts";

describe("schemaValidator", () => {
  test("validates a correct SiteMap", () => {
    const data = siteMap.emptySiteMap("app", "https://example.com");
    expect(validate("SiteMap", data).ok).toBe(true);
  });

  test("rejects a SiteMap missing baseUrl", () => {
    const bad = { version: "1.0.0", appSlug: "app", states: {} };
    const r = validate("SiteMap", bad);
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  test("rejects a FlowRegistry with extra top-level keys", () => {
    const bad = { version: "1.0.0", flows: {}, pending: {}, junk: true };
    expect(validate("FlowRegistry", bad).ok).toBe(false);
  });

  test("validates the conservative-default ActionPolicy", () => {
    expect(validate("ActionPolicy", actionPolicy.defaultActionPolicy()).ok).toBe(true);
  });

  test("validates an empty FlowRegistry", () => {
    expect(validate("FlowRegistry", flowRegistry.emptyFlowRegistry()).ok).toBe(true);
  });
});

describe("SiteMapAccessor round-trip", () => {
  test("write + read returns identical data", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-acc-"));
    try {
      const path = join(home, "SiteMap.json");
      const original = siteMap.emptySiteMap("app", "https://example.com");
      await siteMap.write(path, original);
      const restored = await siteMap.read(path);
      expect(restored).toEqual(original);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("write refuses invalid data", async () => {
    const home = await mkdtemp(join(tmpdir(), "bbta-acc-"));
    try {
      const path = join(home, "SiteMap.json");
      const bad = { version: "wrong", appSlug: "app", baseUrl: "https://example.com", states: {} };
      await expect(siteMap.write(path, bad as never)).rejects.toThrow(/Refusing to write invalid/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
