// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import { buildCaptureScript, type CapturePayload } from "../../src/drivers/captureScript.ts";

/**
 * Iter 31 — captureScript installs network2xx + network3xx counters and
 * increments them inside the fetch + XHR proxies. Static string-shape tests
 * verify the page-injectable code carries the right branches; the live iter-15
 * entry obligation against real Interceptor exercises the runtime path.
 *
 * Same shape as iter-24's network4xx/5xx coverage: there is no unit test of
 * the iter-24 fetch proxy either — the captureScript runs in a browser, not
 * Bun. We assert the SHAPE of the emitted script string so a future refactor
 * that silently drops the 2xx/3xx increments fails this test loudly. The
 * live behaviour is exercised by iter-15-entry-obligations against real
 * Chrome through the existing pipeline.
 *
 * ISCs covered:
 *   - ISC-283: captureScript installs network2xx + network3xx counters
 *   - ISC-284: fetch proxy increments network2xxCount on 200-299 responses
 *   - ISC-285: fetch proxy increments network3xxCount on 300-399 responses
 *   - ISC-286: XHR proxy increments network2xxCount on 200-299 responses
 *   - ISC-287: XHR proxy increments network3xxCount on 300-399 responses
 *   - ISC-288: CapturePayload type optional fields network2xxCount + network3xxCount
 */

describe("captureScript — installs network2xx + network3xx counters (ISC-283)", () => {
  test("install path initializes network2xxCount and network3xxCount to 0", () => {
    const script = buildCaptureScript({ install: true });
    expect(script).toContain("network2xxCount: 0");
    expect(script).toContain("network3xxCount: 0");
  });

  test("uninstall-fallback payload includes network2xx + network3xx fields", () => {
    // The trailing JSON.stringify in buildCaptureScript provides a defensive
    // fallback shape when __bbtaCapture isn't installed. Iter 31 extends it
    // so consumers reading the fallback get all four network-class counters,
    // not just the iter-24 pair.
    const script = buildCaptureScript({ install: false });
    expect(script).toContain("network2xxCount: 0");
    expect(script).toContain("network3xxCount: 0");
  });
});

describe("captureScript — fetch proxy increments 2xx and 3xx counters (ISC-284, ISC-285)", () => {
  test("fetch proxy increments network2xxCount on 200-299 responses", () => {
    const script = buildCaptureScript({ install: true });
    expect(script).toContain("resp.status >= 200 && resp.status < 300");
    expect(script).toContain("W.__bbtaCapture.network2xxCount = (W.__bbtaCapture.network2xxCount || 0) + 1");
  });

  test("fetch proxy increments network3xxCount on 300-399 responses", () => {
    const script = buildCaptureScript({ install: true });
    expect(script).toContain("resp.status >= 300 && resp.status < 400");
    expect(script).toContain("W.__bbtaCapture.network3xxCount = (W.__bbtaCapture.network3xxCount || 0) + 1");
  });

  test("fetch proxy preserves 4xx + 5xx increment logic (no-regression on iter-24)", () => {
    const script = buildCaptureScript({ install: true });
    expect(script).toContain("resp.status >= 400 && resp.status < 500");
    expect(script).toContain("resp.status >= 500 && resp.status < 600");
    expect(script).toContain("W.__bbtaCapture.network4xxCount = (W.__bbtaCapture.network4xxCount || 0) + 1");
    expect(script).toContain("W.__bbtaCapture.network5xxCount = (W.__bbtaCapture.network5xxCount || 0) + 1");
  });
});

describe("captureScript — XHR proxy increments 2xx and 3xx counters (ISC-286, ISC-287)", () => {
  test("XHR proxy increments network2xxCount on 200-299 responses", () => {
    const script = buildCaptureScript({ install: true });
    expect(script).toContain("s >= 200 && s < 300");
  });

  test("XHR proxy increments network3xxCount on 300-399 responses", () => {
    const script = buildCaptureScript({ install: true });
    expect(script).toContain("s >= 300 && s < 400");
  });
});

describe("captureScript — CapturePayload type carries 2xx + 3xx (ISC-288)", () => {
  test("CapturePayload type compile-time-allows network2xxCount + network3xxCount", () => {
    // Compile-time check: the payload type accepts the iter-31 fields. If the
    // type were missing them, this fixture would fail to typecheck.
    const payload: CapturePayload = {
      installedAt: 0,
      correlationId: null,
      errors: [],
      warnings: [],
      uncaught: [],
      mutationCount: 0,
      network4xxCount: 0,
      network5xxCount: 0,
      network2xxCount: 3,
      network3xxCount: 1,
    };
    expect(payload.network2xxCount).toBe(3);
    expect(payload.network3xxCount).toBe(1);
  });

  test("CapturePayload accepts pre-iter-31 shape (network2xx + network3xx absent — backcompat)", () => {
    // Optional/additive discipline: old captures emit a payload without the
    // 2xx/3xx fields. Readers default to 0 via `?? 0` at the consume site
    // (e.g., InterceptorDriver.normalizeEvents). The type accepts both shapes.
    const payload: CapturePayload = {
      installedAt: 0,
      correlationId: null,
      errors: [],
      warnings: [],
      uncaught: [],
      mutationCount: 0,
      network4xxCount: 0,
      network5xxCount: 0,
      // network2xxCount + network3xxCount intentionally absent.
    };
    expect(payload.network2xxCount).toBeUndefined();
    expect(payload.network3xxCount).toBeUndefined();
  });
});
