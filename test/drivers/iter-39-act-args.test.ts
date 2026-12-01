// SPDX-License-Identifier: Apache-2.0

// M8 iter 39 — regression guard for the credential-corruption bug.
//
// interceptor's `act <ref> <value...>` parser joins EVERY post-<ref> token
// into the typed value — a trailing (or leading) `--json` lands literally in
// the field. Live-confirmed 2026-06-03: `act e1 "PROBE" --json` typed
// "PROBE --json"; `act e1 --json "PROBE"` typed "--json PROBE". This corrupted
// the auto-login fill (username became "user@example.com --json").
//
// Invariant: when a value is present, it MUST be the final argument and no
// flag may follow the ref. `act` emits parseable JSON without --json anyway.

import { describe, expect, test } from "bun:test";
import { buildActArgs } from "../../src/drivers/InterceptorDriver.ts";

describe("iter-39 buildActArgs — credential-corruption regression", () => {
  test("value present → value is the LAST arg, no flag follows the ref", () => {
    const args = buildActArgs("e1", "user@example.com");
    expect(args).toEqual(["act", "e1", "user@example.com"]);
    // The exact bug: --json must NOT appear after a value.
    expect(args[args.length - 1]).toBe("user@example.com");
    expect(args).not.toContain("--json");
  });

  test("a value that itself looks like a flag is still passed verbatim as the last arg", () => {
    const args = buildActArgs("e2", "--weird-but-valid-password");
    expect(args[args.length - 1]).toBe("--weird-but-valid-password");
  });

  test("no value (click) → --json retained for navigation detection (no value to absorb it)", () => {
    const args = buildActArgs("e5", undefined);
    expect(args).toEqual(["act", "e5", "--json"]);
  });

  test("secret value is never adjacent to a flag (anti: the leaked-flag class cannot recur)", () => {
    const args = buildActArgs("e2", "xuzxan-5sodqa-qyCkin!");
    const flagsAfterValue = args.slice(args.indexOf("xuzxan-5sodqa-qyCkin!") + 1);
    expect(flagsAfterValue.length).toBe(0);
  });
});
