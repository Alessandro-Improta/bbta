// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initVault } from "../../src/vault/init.ts";
import { resolveVaultPaths } from "../../src/vault/paths.ts";

let tmpHome: string;

beforeEach(async () => {
  tmpHome = await mkdtemp(join(tmpdir(), "bbta-test-"));
});

afterEach(async () => {
  await rm(tmpHome, { recursive: true, force: true });
});

describe("initVault", () => {
  test("creates vault root and all expected files", async () => {
    const result = await initVault({ slug: "test-app", baseUrl: "https://example.com", home: tmpHome });

    expect(result.created).toBe(true);
    expect(result.paths.root).toBe(join(tmpHome, "test-app"));

    const expectFile = async (p: string): Promise<void> => {
      const s = await stat(p);
      expect(s.isFile()).toBe(true);
    };
    const expectDir = async (p: string): Promise<void> => {
      const s = await stat(p);
      expect(s.isDirectory()).toBe(true);
    };

    await expectFile(result.paths.siteMap);
    await expectFile(result.paths.flowRegistry);
    await expectFile(result.paths.actionPolicy);
    await expectFile(result.paths.defectLog);
    await expectFile(result.paths.vaultVersion);
    await expectDir(result.paths.runs);
    await expectDir(result.paths.defects);
    await expectDir(result.paths.baselines);
  });

  test("written SiteMap is schema-valid and contains baseUrl + appSlug", async () => {
    await initVault({ slug: "valid", baseUrl: "https://example.com", home: tmpHome });
    const paths = resolveVaultPaths("valid", { home: tmpHome });
    const raw = await readFile(paths.siteMap, "utf8");
    const data = JSON.parse(raw) as { version: string; appSlug: string; baseUrl: string; states: Record<string, unknown> };
    expect(data.version).toBe("1.0.0");
    expect(data.appSlug).toBe("valid");
    expect(data.baseUrl).toBe("https://example.com");
    expect(data.states).toEqual({});
  });

  test("ActionPolicy ships conservative defaults", async () => {
    await initVault({ slug: "policy-app", baseUrl: "https://example.com", home: tmpHome });
    const paths = resolveVaultPaths("policy-app", { home: tmpHome });
    const raw = await readFile(paths.actionPolicy, "utf8");
    expect(raw).toContain("delete");
    expect(raw).toContain("denyKeywordPatterns");
  });

  test("vault-version.txt contains the schema version", async () => {
    await initVault({ slug: "ver", baseUrl: "https://example.com", home: tmpHome });
    const paths = resolveVaultPaths("ver", { home: tmpHome });
    const raw = await readFile(paths.vaultVersion, "utf8");
    expect(raw.trim()).toBe("1.0.0");
  });

  test("rejects invalid baseUrl", async () => {
    await expect(
      initVault({ slug: "bad-url", baseUrl: "ftp://example.com", home: tmpHome }),
    ).rejects.toThrow(/Invalid baseUrl/);
  });

  test("rejects re-init without --force", async () => {
    await initVault({ slug: "twice", baseUrl: "https://example.com", home: tmpHome });
    await expect(
      initVault({ slug: "twice", baseUrl: "https://example.com", home: tmpHome }),
    ).rejects.toThrow(/already exists/);
  });

  test("accepts re-init with force", async () => {
    await initVault({ slug: "twice", baseUrl: "https://example.com", home: tmpHome });
    const result = await initVault({ slug: "twice", baseUrl: "https://other.com", home: tmpHome, force: true });
    expect(result.created).toBe(true);
  });

  test("rejects invalid slug", async () => {
    await expect(
      initVault({ slug: "Invalid Slug!", baseUrl: "https://example.com", home: tmpHome }),
    ).rejects.toThrow(/Invalid app slug/);
  });
});
