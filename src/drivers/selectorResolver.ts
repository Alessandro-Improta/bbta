// SPDX-License-Identifier: Apache-2.0

import type { BrowserDriver } from "./BrowserDriver.ts";

/**
 * CSS-selector-based action dispatcher. Builds a JS script that finds the
 * element via `document.querySelector`, performs the requested action, and
 * returns a structured result. Routes through `driver.eval()`.
 *
 * Design (M6): kept separate from `driver.act(ref)` to preserve the opaque-Ref
 * brand for inspect-discovered refs (future Explore). Two identifier kinds →
 * two distinct entry points. See ISA Iteration 9 Decisions.
 *
 * Known limitation (carried from M2 captureScript): pages with strict CSPs may
 * block eval execution. `actBySelector` returns `{ ok: false, error: "..." }`
 * in that case rather than throwing — the caller (regress.ts) records the
 * step as a regress-step-error defect and moves on.
 *
 * Action coverage at M6: click, fill, submit. Synthesized DOM events use
 * `bubbles: true` so React/Vue controlled-component handlers fire. Keyboard
 * events (focus, blur, keydown) are NOT synthesized — a future M8+ upgrade may
 * shift to CDP-driven Input.dispatchKeyEvent for high-fidelity input.
 */

export type SupportedAction = "click" | "fill" | "submit";

export interface ActBySelectorResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly newUrl?: string;
  readonly elementFound: boolean;
}

export async function actBySelector(
  driver: BrowserDriver,
  selector: string,
  action: SupportedAction,
  value?: string,
): Promise<ActBySelectorResult> {
  const script = buildActScript(selector, action, value);
  let raw: string;
  try {
    raw = await driver.eval(script);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg, elementFound: false };
  }
  return parseActResult(raw);
}

/**
 * Build the page-evaluable IIFE for one action. Returns a JSON string the
 * caller parses. Designed to be SAFE to run on any page — uses
 * document.querySelector (one element) not querySelectorAll, returns shape
 * { ok, elementFound, newUrl?, error? } on success, throws nothing.
 */
export function buildActScript(
  selector: string,
  action: SupportedAction,
  value?: string,
): string {
  // Escape selector + value for embedding in a JS string literal.
  const selectorJson = JSON.stringify(selector);
  const valueJson = JSON.stringify(value ?? "");
  return `
(() => {
  try {
    var el = document.querySelector(${selectorJson});
    if (el === null) {
      return JSON.stringify({ ok: false, elementFound: false, error: "no element matched selector" });
    }
    var beforeUrl = location.href;
    if (${JSON.stringify(action)} === "click") {
      el.click();
    } else if (${JSON.stringify(action)} === "fill") {
      var v = ${valueJson};
      if (typeof el.value !== "undefined") {
        el.value = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = v;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        return JSON.stringify({ ok: false, elementFound: true, error: "element does not accept fill" });
      }
    } else if (${JSON.stringify(action)} === "submit") {
      if (typeof el.submit === "function") {
        el.submit();
      } else {
        el.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }
    } else {
      return JSON.stringify({ ok: false, elementFound: true, error: "unsupported action" });
    }
    return JSON.stringify({ ok: true, elementFound: true, newUrl: location.href !== beforeUrl ? location.href : undefined });
  } catch (e) {
    return JSON.stringify({ ok: false, elementFound: false, error: (e && e.message) || String(e) });
  }
})()
`.trim();
}

// =============================================================================
// Iter 17 — actByRoleAndLabel
//
// Resolves an element by its accessibility role + visible label (textContent
// equality after .trim() on both sides), then performs the action via the
// same eval-bridge selectorResolver already uses. Sibling to actBySelector.
//
// Why this exists: iter-15 probe established that `interceptor act <ref>` does
// not fire page-side click handlers (the no-value path routes to input_text);
// iter-16 falsified `--trusted` as a workaround; iter-16.5 locked the design
// to role+label resolution leveraging existing DiscoveredElement.label. See
// ISA M8 iter 17 Decisions for the full design lockdown.
//
// Sandbox/escape contract (LOCKED in ISA iter-17 design precondition d):
//   - Every dynamic value (role, label, action, value) embedded via JSON.stringify.
//   - Length caps: label ≤256 chars, value ≤4096 chars; over → "input-too-long".
//   - Char rejection: null byte, </script> (case-insensitive), C0 control chars
//     other than tab/newline/CR → "unsafe-input". Defense in depth — </script>
//     is already inert inside a JSON-stringified value; the rejection prevents
//     the eval from running at all on hostile input.
//   - Main world only (driver.eval default).
//   - Eval IIFE never throws; structured returns always.
// =============================================================================

export type ActByRoleAndLabelError =
  | "unsafe-input"
  | "input-too-long"
  | "ambiguous"
  | "no-match"
  | "unsupported-action"
  | "eval-failed";

export interface ActByRoleAndLabelResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly errorKind?: ActByRoleAndLabelError;
  readonly newUrl?: string;
  readonly elementFound: boolean;
  readonly matchedCount: number;
}

export type RoleForResolution = "button" | "textbox";

const LABEL_MAX_LEN = 256;
const VALUE_MAX_LEN = 4096;

// Reject C0 controls EXCEPT tab (0x09), LF (0x0A), CR (0x0D). Whitespace is
// fine; null bytes and bells are not.
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;
const SCRIPT_END_RE = /<\/script>/i;

function isUnsafeInput(s: string): boolean {
  if (s.length === 0) return false;
  if (UNSAFE_CONTROL_RE.test(s)) return true;
  if (SCRIPT_END_RE.test(s)) return true;
  return false;
}

/**
 * Build the page-evaluable IIFE for actByRoleAndLabel. Pure function for
 * testability — the role is mapped to a CSS tag query, the label is matched
 * by textContent equality after .trim() on both sides.
 *
 * Role-to-tags mapping (iter-17 closed):
 *   button  → "button"
 *   textbox → "input,textarea"
 *
 * For textbox + fill the value is set via .value=; for button + click el.click()
 * fires. The same dispatch shape as actBySelector.
 */
export function buildRoleAndLabelScript(
  role: RoleForResolution,
  label: string,
  action: SupportedAction,
  value?: string,
): string {
  const roleJson = JSON.stringify(role);
  const labelJson = JSON.stringify(label);
  const actionJson = JSON.stringify(action);
  const valueJson = JSON.stringify(value ?? "");
  return `
(() => {
  try {
    var ROLE = ${roleJson};
    var LABEL = ${labelJson};
    var ACTION = ${actionJson};
    var VALUE = ${valueJson};
    var tagQuery = ROLE === "textbox" ? "input,textarea" : "button";
    var candidates = Array.from(document.querySelectorAll(tagQuery)).filter(function (el) {
      var t = (el.textContent || "").trim();
      return t === LABEL;
    });
    var matchedCount = candidates.length;
    if (matchedCount === 0) {
      return JSON.stringify({ ok: false, elementFound: false, matchedCount: 0 });
    }
    if (matchedCount > 1) {
      return JSON.stringify({ ok: false, elementFound: false, matchedCount: matchedCount });
    }
    var el = candidates[0];
    var beforeUrl = location.href;
    if (ACTION === "click") {
      el.click();
    } else if (ACTION === "fill") {
      if (typeof el.value !== "undefined") {
        el.value = VALUE;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = VALUE;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        return JSON.stringify({ ok: false, elementFound: true, matchedCount: 1, error: "element does not accept fill" });
      }
    } else if (ACTION === "submit") {
      if (typeof el.submit === "function") {
        el.submit();
      } else {
        el.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }
    } else {
      return JSON.stringify({ ok: false, elementFound: true, matchedCount: 1, error: "unsupported action" });
    }
    return JSON.stringify({ ok: true, elementFound: true, matchedCount: 1, newUrl: location.href !== beforeUrl ? location.href : undefined });
  } catch (e) {
    return JSON.stringify({ ok: false, elementFound: false, matchedCount: 0, error: (e && e.message) || String(e) });
  }
})()
`.trim();
}

interface RawRoleAndLabelResponse {
  readonly ok?: unknown;
  readonly elementFound?: unknown;
  readonly matchedCount?: unknown;
  readonly newUrl?: unknown;
  readonly error?: unknown;
}

function parseRoleAndLabelResponse(raw: string): ActByRoleAndLabelResult {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: "empty eval response (CSP block?)",
      errorKind: "eval-failed",
    };
  }
  let inner = trimmed;
  try {
    const first = JSON.parse(trimmed) as unknown;
    if (typeof first === "string") inner = first;
  } catch {
    /* not JSON-wrapped */
  }
  let parsed: RawRoleAndLabelResponse;
  try {
    parsed = JSON.parse(inner) as RawRoleAndLabelResponse;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: `unparseable eval response: ${msg}`,
      errorKind: "eval-failed",
    };
  }
  const ok = parsed.ok === true;
  const elementFound = parsed.elementFound === true;
  const matchedCount =
    typeof parsed.matchedCount === "number" ? parsed.matchedCount : 0;
  const evalError = typeof parsed.error === "string" ? parsed.error : undefined;

  if (ok) {
    const result: { ok: true; elementFound: true; matchedCount: number; newUrl?: string } = {
      ok: true,
      elementFound: true,
      matchedCount,
    };
    if (typeof parsed.newUrl === "string") {
      return { ...result, newUrl: parsed.newUrl };
    }
    return result;
  }
  // ok=false → classify
  if (matchedCount === 0 && evalError === undefined) {
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: `no element matched role+label`,
      errorKind: "no-match",
    };
  }
  if (matchedCount > 1) {
    return {
      ok: false,
      elementFound: false,
      matchedCount,
      error: `ambiguous: ${matchedCount} elements match`,
      errorKind: "ambiguous",
    };
  }
  // matched but action returned an error (e.g. unsupported-action, no-fill)
  return {
    ok: false,
    elementFound,
    matchedCount,
    ...(evalError !== undefined ? { error: evalError } : {}),
    errorKind: "unsupported-action",
  };
}

export async function actByRoleAndLabel(
  driver: BrowserDriver,
  role: RoleForResolution,
  label: string,
  action: SupportedAction,
  value?: string,
): Promise<ActByRoleAndLabelResult> {
  // Input validation (no eval call on rejection)
  if (label.length > LABEL_MAX_LEN) {
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: `input-too-long: label is ${label.length} chars (max ${LABEL_MAX_LEN})`,
      errorKind: "input-too-long",
    };
  }
  if (value !== undefined && value.length > VALUE_MAX_LEN) {
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: `input-too-long: value is ${value.length} chars (max ${VALUE_MAX_LEN})`,
      errorKind: "input-too-long",
    };
  }
  if (isUnsafeInput(label)) {
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: `unsafe-input: label contains control chars or </script>`,
      errorKind: "unsafe-input",
    };
  }
  if (value !== undefined && isUnsafeInput(value)) {
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: `unsafe-input: value contains control chars or </script>`,
      errorKind: "unsafe-input",
    };
  }
  if (label.length === 0) {
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: `no element matched role+label (empty label)`,
      errorKind: "no-match",
    };
  }
  const script = buildRoleAndLabelScript(role, label, action, value);
  let raw: string;
  try {
    raw = await driver.eval(script);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      elementFound: false,
      matchedCount: 0,
      error: msg,
      errorKind: "eval-failed",
    };
  }
  return parseRoleAndLabelResponse(raw);
}

/** Parse the eval response into the public ActBySelectorResult shape. */
export function parseActResult(raw: string): ActBySelectorResult {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, error: "empty eval response (CSP block?)", elementFound: false };
  }
  // Interceptor may return either:
  //   - JSON-wrapped: '"{\\"ok\\":true,...}"' (string of stringified JSON)
  //   - Plain string: '{"ok":true,...}'
  // Tolerate both.
  let inner = trimmed;
  try {
    const first = JSON.parse(trimmed) as unknown;
    if (typeof first === "string") inner = first;
  } catch {
    // not JSON-wrapped, use trimmed directly
  }
  try {
    const parsed = JSON.parse(inner) as Partial<ActBySelectorResult>;
    const result: { ok: boolean; elementFound: boolean; error?: string; newUrl?: string } = {
      ok: parsed.ok === true,
      elementFound: parsed.elementFound === true,
    };
    if (typeof parsed.error === "string") result.error = parsed.error;
    if (typeof parsed.newUrl === "string") result.newUrl = parsed.newUrl;
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `unparseable eval response: ${msg}`, elementFound: false };
  }
}

// =============================================================================
// Iter 19 — testid promotion
//
// Two primitives:
//   - queryTestIds(driver): discovery-time eval-bridge query that returns an
//     array of TestIdEntry for every [data-testid] element on the page,
//     keyed by (role, label) for merging into DiscoveredElement.attributes.
//   - actByTestId(driver, testid, action, value?): resolution-time click/fill
//     primitive that resolves via el.dataset.testid === TESTID_VALUE filter
//     (avoids CSS attribute-selector quoting hazards on arbitrary testid
//     string values).
//
// Advisor commitment-boundary call locked the design points (see ISA M8
// iter 19 Decisions for the full lockdown):
//   Q1 Option A — separate primitive (not extension of actByRoleAndLabel)
//   Q2 (b')   — fall-through to role+label is exercise.ts's job; this
//               module returns ambiguous/no-match errors and the caller
//               decides routing
//   Q3        — empty + whitespace-only testid filtered at discovery
//   Q4 (a)    — selectorProvenance enum extended to 6 (testid added)
//   Q5        — strict-handler probe parity in iter-15-act-probe.test.ts
//
// PROBE FINDING (LOCKED): Interceptor's inspect tree format does NOT surface
// data-testid attributes on element lines. Example app has testid="add-btn"
// on the Add button but inspect output shows just '[e3] button "Add"'. Hence
// the dedicated eval-bridge query — separate from iter-18.2's captureScript
// MutationObserver work (no captureScript IIFE expansion this iter).
//
// Injection-safety contract (locked, identical shape to iter-17):
//   - Length cap: testid ≤ 256 chars, value ≤ 4096 chars.
//   - isUnsafeInput reused verbatim (null byte, </script>, C0 controls).
//   - JSON.stringify-escape every dynamic value into the IIFE.
//   - el.dataset.testid filter (not CSS attribute selector) avoids quoting
//     hazards on arbitrary testid string values.
// =============================================================================

/** Cap on the number of TestIdEntry items returned per discovery call (Advisor F1). */
export const MAX_TESTID_ENTRIES = 1000;

export interface TestIdEntry {
  readonly testid: string;
  /** Role inferred from the element's tagName (Advisor Q1 — single-source role mapping). */
  readonly role: "button" | "textbox" | "select" | "other";
  /** Accessible name / textContent.trim() for buttons; label or placeholder for inputs. Null when unavailable. */
  readonly label: string | null;
}

/**
 * Build the page-evaluable IIFE for discovery-time testid querying. Pure
 * function for testability. Returns a JSON string the caller parses.
 *
 * Filters: empty + whitespace-only testids skipped (Advisor Q3). Result
 * is capped at MAX_TESTID_ENTRIES with a `truncated` flag (Advisor F1).
 *
 * Role mapping:
 *   <button>                       → "button"
 *   <input> (any type) / <textarea> → "textbox"
 *   <select>                       → "select"
 *   anything else                  → "other" (still surfaced — callers may
 *                                              ignore via the closed enum)
 *
 * Label extraction precedence (Engineer review iter-19 — same for every role,
 * no role-specific docstring lying about button skipping aria-label):
 *   1. aria-label                   — screen-reader-only labels win when present
 *   2. labels[0].textContent.trim() — <label for=...> association (form-associated)
 *   3. textContent.trim()           — for button + other (skipped for textbox/select
 *                                     where textContent would be misleading)
 *   4. placeholder.trim()           — textbox final fallback
 *   5. null                         — defensive default if all fail or throw
 */
export function buildQueryTestIdsScript(): string {
  return `
(() => {
  try {
    var CAP = ${MAX_TESTID_ENTRIES};
    var nodes = document.querySelectorAll("[data-testid]");
    var entries = [];
    var truncated = false;
    for (var i = 0; i < nodes.length; i++) {
      if (entries.length >= CAP) { truncated = true; break; }
      var el = nodes[i];
      var rawId = el.dataset && el.dataset.testid ? String(el.dataset.testid) : "";
      var testid = rawId.trim();
      if (testid.length === 0) continue;
      var tag = (el.tagName || "").toLowerCase();
      var role = "other";
      if (tag === "button") role = "button";
      else if (tag === "input" || tag === "textarea") role = "textbox";
      else if (tag === "select") role = "select";
      var label = null;
      try {
        var aria = el.getAttribute && el.getAttribute("aria-label");
        if (aria && aria.trim().length > 0) {
          label = aria.trim();
        } else if (el.labels && el.labels.length > 0 && el.labels[0].textContent) {
          var labText = String(el.labels[0].textContent).trim();
          if (labText.length > 0) label = labText;
        } else if (role === "button" || role === "other") {
          var tc = String(el.textContent || "").trim();
          if (tc.length > 0) label = tc;
        }
        if (label === null && (role === "textbox") && el.placeholder) {
          var ph = String(el.placeholder).trim();
          if (ph.length > 0) label = ph;
        }
      } catch (_) { /* label-extraction is best-effort */ }
      entries.push({ testid: testid, role: role, label: label });
    }
    return JSON.stringify({ entries: entries, truncated: truncated });
  } catch (e) {
    return JSON.stringify({ entries: [], truncated: false, error: (e && e.message) || String(e) });
  }
})()
`.trim();
}

interface RawQueryTestIdsEntry {
  readonly testid?: unknown;
  readonly role?: unknown;
  readonly label?: unknown;
}

interface RawQueryTestIdsResponse {
  readonly entries?: unknown;
  readonly truncated?: unknown;
}

/**
 * Discovery-time query. Returns array of TestIdEntry for every page element
 * with a non-empty `data-testid` attribute, up to MAX_TESTID_ENTRIES.
 *
 * Never throws to the caller — CSP block / eval failure / unparseable response
 * all return []. Same fail-open-with-empty-sentinel discipline as
 * captureScript's installedAt=0 sentinel (M2 lesson).
 */
export async function queryTestIds(driver: BrowserDriver): Promise<TestIdEntry[]> {
  const script = buildQueryTestIdsScript();
  let raw: string;
  try {
    raw = await driver.eval(script);
  } catch {
    return [];
  }
  return parseQueryTestIdsResponse(raw);
}

function parseQueryTestIdsResponse(raw: string): TestIdEntry[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  // Tolerate JSON-string wrapping (some interceptor responses double-encode).
  let inner = trimmed;
  try {
    const first = JSON.parse(trimmed) as unknown;
    if (typeof first === "string") inner = first;
  } catch {
    /* not wrapped */
  }
  let parsed: RawQueryTestIdsResponse;
  try {
    parsed = JSON.parse(inner) as RawQueryTestIdsResponse;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed.entries)) return [];
  const out: TestIdEntry[] = [];
  for (const raw of parsed.entries as readonly RawQueryTestIdsEntry[]) {
    if (raw === null || typeof raw !== "object") continue;
    const testid = typeof raw.testid === "string" ? raw.testid : "";
    if (testid.length === 0) continue;
    const role =
      raw.role === "button" || raw.role === "textbox" || raw.role === "select" || raw.role === "other"
        ? raw.role
        : "other";
    const label = typeof raw.label === "string" ? raw.label : null;
    out.push({ testid, role, label });
  }
  return out;
}

// -----------------------------------------------------------------------------
// actByTestId — resolution-time click/fill primitive
// -----------------------------------------------------------------------------

export type ActByTestIdError = ActByRoleAndLabelError;

export interface ActByTestIdResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly errorKind?: ActByTestIdError;
  readonly newUrl?: string;
  readonly elementFound: boolean;
  readonly matchedCount: number;
}

/**
 * Build the page-evaluable IIFE for actByTestId. Pure function for
 * testability. Uses el.dataset.testid === TESTID filter (NOT a CSS attribute
 * selector) to avoid quoting hazards on arbitrary testid string values.
 */
export function buildTestIdScript(
  testid: string,
  action: SupportedAction,
  value?: string,
): string {
  const testidJson = JSON.stringify(testid);
  const actionJson = JSON.stringify(action);
  const valueJson = JSON.stringify(value ?? "");
  return `
(() => {
  try {
    var TESTID = ${testidJson};
    var ACTION = ${actionJson};
    var VALUE = ${valueJson};
    var nodes = document.querySelectorAll("[data-testid]");
    var candidates = [];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].dataset && nodes[i].dataset.testid === TESTID) {
        candidates.push(nodes[i]);
      }
    }
    var matchedCount = candidates.length;
    if (matchedCount === 0) {
      return JSON.stringify({ ok: false, elementFound: false, matchedCount: 0 });
    }
    if (matchedCount > 1) {
      return JSON.stringify({ ok: false, elementFound: false, matchedCount: matchedCount });
    }
    var el = candidates[0];
    var beforeUrl = location.href;
    if (ACTION === "click") {
      el.click();
    } else if (ACTION === "fill") {
      if (typeof el.value !== "undefined") {
        el.value = VALUE;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = VALUE;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        return JSON.stringify({ ok: false, elementFound: true, matchedCount: 1, error: "element does not accept fill" });
      }
    } else if (ACTION === "submit") {
      if (typeof el.submit === "function") {
        el.submit();
      } else {
        el.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }
    } else {
      return JSON.stringify({ ok: false, elementFound: true, matchedCount: 1, error: "unsupported action" });
    }
    return JSON.stringify({ ok: true, elementFound: true, matchedCount: 1, newUrl: location.href !== beforeUrl ? location.href : undefined });
  } catch (e) {
    return JSON.stringify({ ok: false, elementFound: false, matchedCount: 0, error: (e && e.message) || String(e) });
  }
})()
`.trim();
}

/**
 * Resolution-time action via testid. Same shape as actByRoleAndLabel; uses
 * el.dataset.testid filter for matching. Returns ambiguous / no-match /
 * input-too-long / unsafe-input / eval-failed via errorKind.
 */
export async function actByTestId(
  driver: BrowserDriver,
  testid: string,
  action: SupportedAction,
  value?: string,
): Promise<ActByTestIdResult> {
  // Input validation — fail fast without burning an eval call.
  if (testid.length === 0) {
    return { ok: false, elementFound: false, matchedCount: 0, error: "empty testid", errorKind: "no-match" };
  }
  if (testid.length > LABEL_MAX_LEN) {
    return { ok: false, elementFound: false, matchedCount: 0, error: `testid > ${LABEL_MAX_LEN}`, errorKind: "input-too-long" };
  }
  if (isUnsafeInput(testid)) {
    return { ok: false, elementFound: false, matchedCount: 0, error: "testid contains unsafe characters", errorKind: "unsafe-input" };
  }
  if (value !== undefined) {
    if (value.length > VALUE_MAX_LEN) {
      return { ok: false, elementFound: false, matchedCount: 0, error: `value > ${VALUE_MAX_LEN}`, errorKind: "input-too-long" };
    }
    if (isUnsafeInput(value)) {
      return { ok: false, elementFound: false, matchedCount: 0, error: "value contains unsafe characters", errorKind: "unsafe-input" };
    }
  }
  const script = buildTestIdScript(testid, action, value);
  let raw: string;
  try {
    raw = await driver.eval(script);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, elementFound: false, matchedCount: 0, error: msg, errorKind: "eval-failed" };
  }
  return parseTestIdResponse(raw);
}

function parseTestIdResponse(raw: string): ActByTestIdResult {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, elementFound: false, matchedCount: 0, error: "empty eval response (CSP block?)", errorKind: "eval-failed" };
  }
  let inner = trimmed;
  try {
    const first = JSON.parse(trimmed) as unknown;
    if (typeof first === "string") inner = first;
  } catch {
    /* not JSON-wrapped */
  }
  let parsed: RawRoleAndLabelResponse;
  try {
    parsed = JSON.parse(inner) as RawRoleAndLabelResponse;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, elementFound: false, matchedCount: 0, error: `unparseable eval response: ${msg}`, errorKind: "eval-failed" };
  }
  const ok = parsed.ok === true;
  const elementFound = parsed.elementFound === true;
  const matchedCount = typeof parsed.matchedCount === "number" ? parsed.matchedCount : 0;
  const evalError = typeof parsed.error === "string" ? parsed.error : undefined;
  if (ok) {
    const result: { ok: true; elementFound: true; matchedCount: number; newUrl?: string } = {
      ok: true,
      elementFound: true,
      matchedCount,
    };
    if (typeof parsed.newUrl === "string") return { ...result, newUrl: parsed.newUrl };
    return result;
  }
  if (matchedCount === 0) {
    return { ok: false, elementFound: false, matchedCount: 0, error: evalError ?? "no element matched testid", errorKind: "no-match" };
  }
  if (matchedCount > 1) {
    return { ok: false, elementFound: false, matchedCount, error: evalError ?? `ambiguous: ${matchedCount} matches`, errorKind: "ambiguous" };
  }
  // matchedCount === 1 but ok=false → unsupported-action or element-rejected-fill
  return {
    ok: false,
    elementFound,
    matchedCount,
    error: evalError ?? "act failed at testid path",
    errorKind: evalError && evalError.includes("unsupported action") ? "unsupported-action" : "eval-failed",
  };
}

// =============================================================================
// Iter 23 — visibility-aware discovery
//
// Discovery-time eval-bridge query for elements that exist in the DOM but are
// skipped by Interceptor's `inspect --json` tree because they are CSS-hidden
// (display:none / visibility:hidden / opacity:0 / aria-hidden=true). The
// canonical motivating case is TodoMVC's destroy button — per spec
// `data-testid="todo-item-button"` with `class="destroy"` whose CSS gates it
// to `display:none` until row hover. Interceptor's inspect skips it; bbta's
// existing `extractInteractiveElements` reads only the tree, so the element
// is structurally invisible to discovery.
//
// Mirrors iter-19's queryTestIds pattern verbatim (Advisor-locked design
// substrate carried via show-my-math; codex CLI absent → Forge/Cato
// unavailable → iter-23 substitution authorized per iter-22 Decisions):
//   - Pure-fn IIFE builder (testable)
//   - Async wrapper that never throws (fail-open-with-empty-sentinel)
//   - JSON-string-wrap tolerant parser
//   - Closed-enum hiddenReason (locked test asserts the exact array verbatim
//     — iter-22 EXERCISE_ORACLE_NAMES pattern)
//   - Length-capped (MAX_HIDDEN_INTERACTIVE_ENTRIES)
//
// Scope-limit: discovery only. The exercise loop SHORT-CIRCUITS on
// visibility="hidden" with outcome="hiddenSkipped" — no act call. Reveal
// mechanism (hover-then-act, focus-within, aria-expanded toggle) is the
// iter-24+ design surface; coupling it here would entangle two design
// substrates with no operational data to inform the second one.
// =============================================================================

/** Cap on the number of HiddenInteractiveEntry items returned per discovery call. */
export const MAX_HIDDEN_INTERACTIVE_ENTRIES = 1000;

/**
 * Closed enum of reasons an element is considered hidden at iter-23. Order is
 * canonical and asserted verbatim in tests. Drift between modules is a
 * regression invisible until it breaks (iter-22 oracle-name lockdown pattern).
 *
 * Resolution order at the page side (first match wins):
 *   1. display:none         — element has no layout box (the most-skipped class)
 *   2. visibility:hidden    — laid out but rendered transparent (accessibility tree typically still includes)
 *   3. opacity:0            — visually invisible but interactive (rare-but-real iconography pattern)
 *   4. aria-hidden=true     — accessibility-tree-removed but DOM-present (search-results-overlay class)
 *
 * Inherited display:none (an ancestor has it; this element gets it via
 * inheritance) is currently bucketed as "display:none" regardless of own-vs-
 * ancestor source. Distinction deferred to iter-24+ if operational signal
 * warrants — TodoMVC's destroy buttons are inherited-hidden, which validated
 * the bucket-as-display:none approach at design lock.
 */
export const HIDDEN_REASONS = ["display:none", "visibility:hidden", "opacity:0", "aria-hidden"] as const;

export type HiddenReason = (typeof HIDDEN_REASONS)[number];

const HIDDEN_REASONS_SET: ReadonlySet<string> = new Set<HiddenReason>(HIDDEN_REASONS);

/** Element-kind subset that hidden-discovery returns. Subset of the existing closed-enum interactive kinds. */
export type HiddenInteractiveKind = "button" | "textbox" | "combobox" | "link";

const HIDDEN_KIND_SET: ReadonlySet<string> = new Set<HiddenInteractiveKind>([
  "button",
  "textbox",
  "combobox",
  "link",
]);

export interface HiddenInteractiveEntry {
  readonly kind: HiddenInteractiveKind;
  /** Accessible name / textContent / placeholder, best-effort. Null when unavailable. */
  readonly label: string | null;
  /** data-testid value if present on the element. Optional — many hidden elements have none. */
  readonly testid?: string;
  readonly hiddenReason: HiddenReason;
}

/**
 * Build the page-evaluable IIFE for discovery-time hidden-interactive
 * querying. Pure function for testability.
 *
 * Page-side algorithm:
 *   1. Enumerate input/button/select/textarea/a[href].
 *   2. For each candidate, compute getComputedStyle().
 *   3. Test in canonical hiddenReason order (display:none first — most common
 *      and short-circuits earliest).
 *   4. If ANY hiddenReason test passes, emit an entry; otherwise skip
 *      (visible elements ARE surfaced by Interceptor's inspect tree — this
 *      query is the SUPPLEMENT, not the replacement).
 *   5. Label extraction precedence matches buildQueryTestIdsScript at iter-19.
 *
 * Failure modes: getComputedStyle can throw on detached elements (rare); the
 * try/catch swallows and skips the entry. Element with zero matching reason
 * but failing isConnected → skipped silently.
 */
export function buildQueryHiddenInteractivesScript(): string {
  return `
(() => {
  try {
    var CAP = ${MAX_HIDDEN_INTERACTIVE_ENTRIES};
    var SELECTOR = "input,textarea,button,select,a[href]";
    var nodes = document.querySelectorAll(SELECTOR);
    var entries = [];
    var truncated = false;
    for (var i = 0; i < nodes.length; i++) {
      if (entries.length >= CAP) { truncated = true; break; }
      var el = nodes[i];
      if (!el || !el.isConnected) continue;
      var hiddenReason = null;
      try {
        var cs = getComputedStyle(el);
        if (cs.display === "none") {
          hiddenReason = "display:none";
        } else if (cs.visibility === "hidden") {
          hiddenReason = "visibility:hidden";
        } else if (parseFloat(cs.opacity || "1") === 0) {
          hiddenReason = "opacity:0";
        } else if (el.getAttribute && el.getAttribute("aria-hidden") === "true") {
          hiddenReason = "aria-hidden";
        }
      } catch (_) { /* getComputedStyle can throw on detached nodes; skip */ }
      if (hiddenReason === null) continue;
      var tag = (el.tagName || "").toLowerCase();
      var kind = null;
      if (tag === "button") kind = "button";
      else if (tag === "input" || tag === "textarea") kind = "textbox";
      else if (tag === "select") kind = "combobox";
      else if (tag === "a") kind = "link";
      if (kind === null) continue;
      // Link without href is not navigable — matches extractInteractiveElements anti-criterion.
      if (kind === "link" && !el.getAttribute("href")) continue;
      // Hidden input type — defensive skip (extractInteractiveElements already skips type=hidden).
      if (kind === "textbox" && el.getAttribute && el.getAttribute("type") === "hidden") continue;
      var label = null;
      try {
        var aria = el.getAttribute && el.getAttribute("aria-label");
        if (aria && aria.trim().length > 0) {
          label = aria.trim();
        } else if (el.labels && el.labels.length > 0 && el.labels[0].textContent) {
          var labText = String(el.labels[0].textContent).trim();
          if (labText.length > 0) label = labText;
        } else if (kind === "button" || kind === "link") {
          var tc = String(el.textContent || "").trim();
          if (tc.length > 0) label = tc;
        }
        if (label === null && kind === "textbox" && el.placeholder) {
          var ph = String(el.placeholder).trim();
          if (ph.length > 0) label = ph;
        }
      } catch (_) { /* label-extraction is best-effort */ }
      var entry = { kind: kind, label: label, hiddenReason: hiddenReason };
      var testid = el.dataset && el.dataset.testid ? String(el.dataset.testid).trim() : "";
      if (testid.length > 0) entry.testid = testid;
      entries.push(entry);
    }
    return JSON.stringify({ entries: entries, truncated: truncated });
  } catch (e) {
    return JSON.stringify({ entries: [], truncated: false, error: (e && e.message) || String(e) });
  }
})()
`.trim();
}

interface RawHiddenInteractiveEntry {
  readonly kind?: unknown;
  readonly label?: unknown;
  readonly testid?: unknown;
  readonly hiddenReason?: unknown;
}

interface RawHiddenInteractivesResponse {
  readonly entries?: unknown;
  readonly truncated?: unknown;
}

/**
 * Discovery-time query. Returns HiddenInteractiveEntry[] for every CSS-hidden
 * interactive element on the current page (up to MAX_HIDDEN_INTERACTIVE_ENTRIES).
 *
 * Never throws to the caller — CSP block / eval failure / unparseable response
 * all return []. Same fail-open-with-empty-sentinel discipline as
 * captureScript's installedAt=0 sentinel (M2 lesson) and queryTestIds at iter-19.
 */
export async function queryHiddenInteractives(driver: BrowserDriver): Promise<HiddenInteractiveEntry[]> {
  const script = buildQueryHiddenInteractivesScript();
  let raw: string;
  try {
    raw = await driver.eval(script);
  } catch {
    return [];
  }
  return parseQueryHiddenInteractivesResponse(raw);
}

function parseQueryHiddenInteractivesResponse(raw: string): HiddenInteractiveEntry[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  // Tolerate JSON-string wrapping (some interceptor responses double-encode).
  let inner = trimmed;
  try {
    const first = JSON.parse(trimmed) as unknown;
    if (typeof first === "string") inner = first;
  } catch {
    /* not wrapped */
  }
  let parsed: RawHiddenInteractivesResponse;
  try {
    parsed = JSON.parse(inner) as RawHiddenInteractivesResponse;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed.entries)) return [];
  const out: HiddenInteractiveEntry[] = [];
  for (const rawEntry of parsed.entries as readonly RawHiddenInteractiveEntry[]) {
    if (rawEntry === null || typeof rawEntry !== "object") continue;
    if (typeof rawEntry.kind !== "string" || !HIDDEN_KIND_SET.has(rawEntry.kind)) continue;
    if (typeof rawEntry.hiddenReason !== "string" || !HIDDEN_REASONS_SET.has(rawEntry.hiddenReason)) continue;
    const kind = rawEntry.kind as HiddenInteractiveKind;
    const hiddenReason = rawEntry.hiddenReason as HiddenReason;
    const label = typeof rawEntry.label === "string" ? rawEntry.label : null;
    const entry: { kind: HiddenInteractiveKind; label: string | null; hiddenReason: HiddenReason; testid?: string } = {
      kind,
      label,
      hiddenReason,
    };
    if (typeof rawEntry.testid === "string" && rawEntry.testid.length > 0) {
      entry.testid = rawEntry.testid;
    }
    out.push(entry);
  }
  return out;
}
