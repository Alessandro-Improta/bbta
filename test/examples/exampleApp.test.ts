// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import type { Subprocess } from "bun";

/**
 * Smoke tests for the in-repo example app at examples/todo-app/server.ts.
 *
 * Validates the plant query-params surface the expected markers in the served
 * HTML. M7's Bar A acceptance harness depends on these plants firing reliably
 * when the page is clicked; this test confirms the SHAPE without requiring
 * Interceptor or bbta itself.
 */

let proc: Subprocess | null = null;
const PORT = 18801;
const BASE = `http://localhost:${PORT}`;

beforeAll(async () => {
  proc = Bun.spawn(
    ["bun", "examples/todo-app/server.ts"],
    {
      cwd: process.cwd(),
      env: { ...process.env, PORT: String(PORT) },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  // Wait for /health to come up.
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {
      // not yet up
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("example todo-app did not start within 3s");
});

afterAll(() => {
  if (proc !== null) {
    proc.kill();
    proc = null;
  }
});

describe("example todo-app", () => {
  test("/health returns 200 ok", async () => {
    const r = await fetch(`${BASE}/health`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("ok");
  });

  test("/?plant=console-error injects the plant marker in the page", async () => {
    const r = await fetch(`${BASE}/?plant=console-error`);
    const html = await r.text();
    expect(html).toContain('meta name="bbta-plant" content="console-error"');
    expect(html).toContain("[bbta-plant] console-error fired");
    expect(html).toContain('data-testid="add-btn"');
  });

  test("/?plant=slow-add injects the delay branch", async () => {
    const html = await (await fetch(`${BASE}/?plant=slow-add`)).text();
    expect(html).toContain("setTimeout(r, 2000)");
    expect(html).toContain('content="slow-add"');
  });

  test("default page (no plant) has no plant markers", async () => {
    const html = await (await fetch(`${BASE}/`)).text();
    expect(html).toContain('content="none"');
    expect(html).not.toContain("[bbta-plant]");
  });

  test("/api/items?plant=500 returns 500 on POST", async () => {
    const r = await fetch(`${BASE}/api/items?plant=500`, { method: "POST" });
    expect(r.status).toBe(500);
  });

  test("/api/items returns 200 on POST without plant", async () => {
    const r = await fetch(`${BASE}/api/items`, { method: "POST" });
    expect(r.status).toBe(200);
  });
});
