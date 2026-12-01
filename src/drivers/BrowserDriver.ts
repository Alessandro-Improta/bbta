// SPDX-License-Identifier: Apache-2.0

/**
 * Driver-agnostic interface for browser control. Both InterceptorDriver and
 * (future) BrowserAdapter (agent-browser) MUST conform. Consumers (Explore,
 * Regress, Probe) program against this interface only.
 *
 * Contract anti-criteria locked in M2:
 * - Refs are OPAQUE driver-issued strings. Consumers MUST NOT construct refs
 *   from outside the driver. Different adapters use different ref schemes
 *   (Interceptor: "e5"; agent-browser: CSS selectors) — both must round-trip
 *   through the same interface.
 * - Methods return a normalized Snapshot, not a driver-native response.
 */

export type Ref = string & { readonly __refBrand: unique symbol };

/** Internal helper for adapters; consumers never call this. */
export function asRef(s: string): Ref {
  return s as Ref;
}

export interface NavigateOptions {
  readonly timeoutMs?: number;
  readonly reuseTab?: boolean;
}

export interface NetworkEntry {
  readonly url: string;
  readonly method: string;
  readonly status?: number;
  readonly startedAt?: string;
  readonly durationMs?: number;
  readonly initiator?: string;
}

export interface Snapshot {
  readonly url: string;
  readonly title: string | null;
  readonly capturedAt: string;
  readonly domSummary: string;
  readonly textSummary: string;
  readonly network: readonly NetworkEntry[];
  readonly screenshotPath: string | null;
}

export interface CaptureBookkeeping {
  readonly installedAt: string;
  readonly correlationId: string | null;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly uncaughtCount: number;
  /** Iter 18.2: count of MutationRecords observed since install. Optional/additive — old vault entries without the field read as 0 via `?? 0` at the reader site. */
  readonly mutationCount?: number;
  /** Iter 24: count of 4xx-status fetch+XHR responses observed since install (captureScript fetch+XHR proxy). Optional/additive — pre-iter-24 captures default to 0. */
  readonly network4xxCount?: number;
  /** Iter 24: count of 5xx-status fetch+XHR responses observed since install. Optional/additive — pre-iter-24 captures default to 0. */
  readonly network5xxCount?: number;
  /** Iter 31: count of 2xx-status fetch+XHR responses observed since install. Used by dead-end oracle's positive-signal OR — a successful 2xx fired during the act window means the click was wired (not dead-end). Optional/additive — pre-iter-31 captures default to 0. */
  readonly network2xxCount?: number;
  /** Iter 31: count of 3xx-status fetch+XHR responses observed since install. Same role as network2xxCount in the positive-signal OR — browser redirects surfacing through the proxy are still evidence the click was wired. Optional/additive — pre-iter-31 captures default to 0. */
  readonly network3xxCount?: number;
}

export interface CapturedEvents {
  readonly bookkeeping: CaptureBookkeeping;
  readonly errors: ReadonlyArray<CapturedEvent>;
  readonly warnings: ReadonlyArray<CapturedEvent>;
  readonly uncaught: ReadonlyArray<CapturedEvent>;
}

export interface CapturedEvent {
  readonly ts: number;
  readonly correlationId: string | null;
  readonly message: string;
  readonly stack?: string;
}

export interface ProbeResult {
  readonly snapshot: Snapshot;
  readonly events: CapturedEvents;
}

/** Forward-compat for M4 Explore: observation without taking a screenshot. */
export type Observation = Omit<Snapshot, "screenshotPath">;

/** Forward-compat for M4 Explore: result of acting on an element. */
export interface ActResult {
  readonly newUrl?: string;
}

export interface BrowserDriver {
  readonly name: string;

  /** Open URL, wait until DOM stable. Returns the live navigation result. */
  open(url: string, opts?: NavigateOptions): Promise<{ url: string; title: string | null }>;

  /** Install the page-injectable capture script. Idempotent. */
  installCapture(correlationId?: string): Promise<void>;

  /** Read captured console/error events from the page. */
  readCapturedEvents(): Promise<CapturedEvents>;

  /** Take a full-page screenshot to disk; returns the absolute path. */
  screenshot(savePath: string): Promise<string>;

  /** Snapshot the current page: tree summary + network log + screenshot. */
  snapshot(screenshotPath: string): Promise<Snapshot>;

  /**
   * Click/fill an element by its driver-issued opaque ref. Used by Explore
   * loop at M4+ for step-action-observe cycles. Currently implemented but not
   * yet exercised by `bbta probe`.
   */
  act(ref: Ref, value?: string): Promise<ActResult>;

  /**
   * Iter 20: dispatch a single keystroke against an element by opaque ref.
   * Wraps Interceptor's `act <ref> --keys "<key>"` verb. Separate primitive
   * from `act(ref, value)` (which types a string) because at the platform
   * level type-fill and key-event are different dispatches with different
   * side-effects: a key event can submit forms, navigate, trigger keyboard
   * shortcuts. Symmetric return shape with act(): an optional newUrl when
   * the key dispatch triggered a navigation.
   *
   * Used by Explore loop (iter-20+) to commit textbox values via Enter after
   * a successful fill. Future iters extend to Tab (focus advancement) and
   * Escape (modal dismissal) without re-touching the interface.
   *
   * Known failure classes (mirrors `act` per iter-15/16 empirical record):
   *   - **isTrusted-gated handlers**: synthetic key events have isTrusted=false;
   *     handlers that gate on `event.isTrusted` short-circuit. iter-20 probe
   *     in iter-15-act-probe measures the ceiling for `--keys`.
   *   - **CSP-blocked**: strict-CSP pages may block the eval Interceptor uses
   *     to dispatch; fail-honestly as a thrown error.
   */
  dispatchKey(ref: Ref, key: string): Promise<ActResult>;

  /**
   * Lightweight observation: same as snapshot minus screenshot. Used by M4
   * Explore between steps where screenshot-per-step is too heavy.
   */
  observe(): Promise<Observation>;

  /**
   * Evaluate JavaScript in the page. Returns the script's stringified return
   * value (or the raw response if the driver doesn't wrap).
   *
   * Added at M6 as the underlying primitive for `actBySelector` and other
   * eval-based action paths.
   *
   * `world` (M6, forward-compat per Advisor): selects the JS execution world.
   * - `'main'` (default): page context. Can mutate DOM via document.querySelector,
   *   triggers page's own event handlers. Required for actBySelector at M6.
   * - `'isolated'`: extension-style isolated world. Cannot mutate page DOM but
   *   reads through it. M8+ if needed for instrumented apps that monkey-patch
   *   page-context primitives.
   *
   * Known failure classes (M6 doc-locked):
   *   - **Trusted-events-required** apps reject synthetic `el.click()` (no
   *     `isTrusted: true`). M8 CDP path mandatory.
   *   - **Strict-CSP** apps may block even page-context eval (script-src nonce).
   *     M8 CDP path mandatory.
   *   - **Sandboxed iframes** with restricted permissions. M8+ work.
   * Consumers must handle a thrown exception or empty/error return as "eval
   * unavailable on this page" — fail-honestly rather than fail-silently.
   */
  eval(script: string, world?: "main" | "isolated"): Promise<string>;

  /** Driver lifecycle. Currently no-ops for Interceptor; will matter for Browser. */
  close(): Promise<void>;
}
