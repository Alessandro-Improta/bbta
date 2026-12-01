// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";

describe("M0 foundation smoke", () => {
  test("test harness is wired", () => {
    expect(1 + 1).toBe(2);
  });
});
