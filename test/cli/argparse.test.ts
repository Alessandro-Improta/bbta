// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { parseArgs, isCommand } from "../../src/cli/argparse.ts";

describe("parseArgs", () => {
  test("empty argv: no command", () => {
    const r = parseArgs([]);
    expect(r.command).toBeUndefined();
    expect(r.positional).toEqual([]);
  });

  test("command only", () => {
    const r = parseArgs(["init"]);
    expect(r.command).toBe("init");
    expect(r.positional).toEqual([]);
  });

  test("command + positional args", () => {
    const r = parseArgs(["init", "my-app", "https://example.com"]);
    expect(r.command).toBe("init");
    expect(r.positional).toEqual(["my-app", "https://example.com"]);
  });

  test("--help flag", () => {
    const r = parseArgs(["--help"]);
    expect(r.flags["help"]).toBe(true);
  });

  test("--force flag mid-args", () => {
    const r = parseArgs(["init", "my-app", "https://example.com", "--force"]);
    expect(r.command).toBe("init");
    expect(r.flags["force"]).toBe(true);
  });

  test("--json output flag", () => {
    const r = parseArgs(["init", "x", "https://e.com", "--json"]);
    expect(r.flags["json"]).toBe(true);
  });

  test("isCommand identifies known commands", () => {
    expect(isCommand("init")).toBe(true);
    expect(isCommand("explore")).toBe(true);
    expect(isCommand("nonsense")).toBe(false);
    expect(isCommand(undefined)).toBe(false);
  });
});
