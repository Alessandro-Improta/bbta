// SPDX-License-Identifier: Apache-2.0

import { readFile, access } from "node:fs/promises";
import { faker } from "@faker-js/faker";
import { parse as parseYaml } from "yaml";

/**
 * Test-data substitution for Flow step values.
 *
 * Flow steps may carry placeholders in `value`, e.g. `{auto-email}`,
 * `{auto-name}`, `{auto-phone}`. At Regress time, `substitute` replaces them
 * with Faker-generated synthetic values, seeded by the runId so the same
 * Flow + same runId yields the same values across local re-runs (debuggable).
 *
 * Email tagging convention (ISC-85): every generated email matches the
 * pattern `bbta-test-<runId-suffix>-<n>@<domain>`. Default domain is the
 * non-routable `example.test` per RFC 6761. Per-app override via
 * `vault/test-data.yaml`:
 *
 *   emailDomain: bbta.example.com
 *   curated:
 *     "input[name=plan]": "premium"
 *     "input[name=signup-email]": "alice@known-customer.test"
 *
 * Hand-curated values (keyed by selector) override generated values when
 * both could apply to the same field (ISC-86).
 *
 * Limitations (M6):
 * - Only `value` strings are substituted. Selectors themselves are NOT
 *   templated.
 * - Curation by selector is exact-match (no glob).
 * - Seeded determinism via faker.seed(numeric hash of runId).
 */

const KNOWN_PLACEHOLDERS = new Set([
  "auto-email",
  "auto-name",
  "auto-first-name",
  "auto-last-name",
  "auto-phone",
  "auto-address",
  "auto-city",
  "auto-zip",
  "auto-text-short",
  "auto-text-long",
  "auto-uuid",
]);

export interface SubstituteContext {
  readonly runId: string;
  /** Optional selector hint — when present, curated overrides are consulted. */
  readonly selector?: string;
  /** Optional curated map (selector → value) usually loaded from vault YAML. */
  readonly curated?: Readonly<Record<string, string>>;
  /** Optional email domain override. Default 'example.test' (RFC 6761). */
  readonly emailDomain?: string;
  /** Optional Faker seed (overrides runId-derived seed). */
  readonly seed?: number;
}

export interface TestDataConfig {
  readonly emailDomain?: string;
  readonly curated?: Record<string, string>;
}

/**
 * Substitute `{placeholder}` tokens in `value` with generated data. Tokens
 * outside the known list pass through unchanged so accidental matches in user
 * data don't silently mutate.
 */
export function substitute(value: string | undefined, ctx: SubstituteContext): string | undefined {
  if (value === undefined) return undefined;
  // Curated override is checked FIRST when the selector hint is present.
  if (ctx.selector !== undefined && ctx.curated !== undefined) {
    const curated = ctx.curated[ctx.selector];
    if (curated !== undefined) return curated;
  }
  if (!value.includes("{")) return value;
  seedFaker(ctx.seed ?? hashSeed(ctx.runId));
  const domain = ctx.emailDomain ?? "example.test";
  const runIdSuffix = sanitizeRunIdForEmail(ctx.runId);
  let counter = 0;
  return value.replace(/\{([a-z][a-z0-9-]*)\}/gi, (full, name: string) => {
    const key = name.toLowerCase();
    if (!KNOWN_PLACEHOLDERS.has(key)) return full;
    counter += 1;
    return generateValue(key, { domain, runIdSuffix, n: counter });
  });
}

interface GenContext {
  readonly domain: string;
  readonly runIdSuffix: string;
  readonly n: number;
}

function generateValue(key: string, gen: GenContext): string {
  switch (key) {
    case "auto-email":
      return `bbta-test-${gen.runIdSuffix}-${gen.n}@${gen.domain}`;
    case "auto-name":
      return faker.person.fullName();
    case "auto-first-name":
      return faker.person.firstName();
    case "auto-last-name":
      return faker.person.lastName();
    case "auto-phone":
      // E.164-style; sufficient for most form fields. Tunable per-app at M7+.
      return faker.phone.number({ style: "international" });
    case "auto-address":
      return faker.location.streetAddress();
    case "auto-city":
      return faker.location.city();
    case "auto-zip":
      return faker.location.zipCode();
    case "auto-text-short":
      return faker.lorem.sentence();
    case "auto-text-long":
      return faker.lorem.paragraph();
    case "auto-uuid":
      return faker.string.uuid();
    default:
      return `{${key}}`;
  }
}

/** Read per-app test-data.yaml from the vault root, if present. */
export async function loadTestDataConfig(yamlPath: string): Promise<TestDataConfig> {
  try {
    await access(yamlPath);
  } catch {
    return {};
  }
  const raw = await readFile(yamlPath, "utf8");
  const parsed = (parseYaml(raw) ?? {}) as Partial<TestDataConfig>;
  const result: TestDataConfig = {};
  if (typeof parsed.emailDomain === "string") {
    (result as { emailDomain?: string }).emailDomain = parsed.emailDomain;
  }
  if (parsed.curated !== undefined && typeof parsed.curated === "object" && parsed.curated !== null) {
    const curated: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.curated)) {
      if (typeof v === "string") curated[k] = v;
    }
    (result as { curated?: Record<string, string> }).curated = curated;
  }
  return result;
}

function seedFaker(seed: number): void {
  faker.seed(seed);
}

function hashSeed(s: string): number {
  // Fast, deterministic non-cryptographic 32-bit hash (Fowler–Noll–Vo).
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // Keep unsigned 32-bit.
  return h >>> 0;
}

function sanitizeRunIdForEmail(runId: string): string {
  // Email-local-part-safe; collapse runs of non-allowed chars to single dash,
  // strip both leading and trailing dashes, cap length to 32 chars.
  return runId
    .replace(/[^a-zA-Z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 32)
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

/** Exposed for tests so they can assert the deterministic seed mapping. */
export const _internals = { hashSeed, sanitizeRunIdForEmail, KNOWN_PLACEHOLDERS };
