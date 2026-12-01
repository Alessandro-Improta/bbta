// SPDX-License-Identifier: Apache-2.0

/**
 * Page-injectable capture script. Drivers send this to the browser via their
 * native eval mechanism (Interceptor: `interceptor eval`; agent-browser:
 * equivalent). The script installs error/warning/uncaught listeners on
 * `window.__bbtaCapture` and is **idempotent** — repeat installs do not
 * duplicate listeners or reset existing buffers.
 *
 * Per IterativeDepth Lens 1: records `installedAt` so M3's oracle knows the
 * lower bound of coverage; supports `correlationId` so the M3 action-to-event
 * correlation becomes a lookup instead of a fragile time-window join.
 *
 * Known limitation (documented at M2): events fired between document creation
 * and capture-script injection are missed. The `installedAt` stamp makes this
 * limitation explicit rather than silent.
 */

/** Shape the capture script stores at `window.__bbtaCapture`. JSON-stringified for transport. */
export interface CapturePayload {
  readonly installedAt: number;
  readonly correlationId: string | null;
  readonly errors: ReadonlyArray<CapturedRawEvent>;
  readonly warnings: ReadonlyArray<CapturedRawEvent>;
  readonly uncaught: ReadonlyArray<CapturedRawEvent>;
  /**
   * Iter 18.2: count of MutationRecords observed by the page-side
   * MutationObserver since install. The observer registers ONCE per page
   * (gated by the same idempotency `!W.__bbtaCapture` check as the console
   * overrides) and counts every MutationRecord received from the callback —
   * one count per record, regardless of mutation type (childList /
   * attributes / characterData). Counter persists across re-installs (which
   * only update correlationId), so the iter-13 cursor-pair pattern
   * (mutationCursorBefore / mutationCursorAfter) gives a clean delta over
   * any act window.
   *
   * Optional on this type only because older captures (pre-iter-18.2 page
   * runs) emit a payload without the field; readers default to 0.
   */
  readonly mutationCount?: number;
  /**
   * Iter 24: count of 4xx-status responses observed by the page-side
   * fetch+XHR proxy since install. The proxy wraps `window.fetch` and
   * `window.XMLHttpRequest` ONCE per page (same idempotency gate as the
   * console overrides) and increments the counter for any response with
   * `status >= 400 && status < 500`. Counter persists across re-installs.
   * Optional/additive — pre-iter-24 captures emit a payload without the
   * field; readers default to 0 via `?? 0` at the consume site.
   */
  readonly network4xxCount?: number;
  /**
   * Iter 24: count of 5xx-status responses observed by the page-side
   * fetch+XHR proxy since install. Same semantics as `network4xxCount` but
   * for `status >= 500 && status < 600`. Distinct from 4xx because the
   * network-error oracle distinguishes server-error class from client-error
   * class in its observation text (verdict is unified `violation` either way).
   */
  readonly network5xxCount?: number;
  /**
   * Iter 31: count of 2xx-status responses observed by the page-side fetch+XHR
   * proxy since install. Same shape as the 4xx/5xx counters but for
   * `status >= 200 && status < 300`. Closes iter-28's documented dead-end
   * false-positive class: a click that fires a successful 200-POST with no
   * DOM mutation was previously flagged as dead-end candidate; now the
   * positive-signal OR reads network2xxDelta > 0 and correctly classifies the
   * click as wired (the UI-not-updating concern is a separate defect class
   * caught by inconsistency oracle cross-state, not dead-end). Optional/
   * additive — pre-iter-31 captures default to 0 via `?? 0` at the consume
   * site.
   */
  readonly network2xxCount?: number;
  /**
   * Iter 31: count of 3xx-status responses observed by the page-side fetch+XHR
   * proxy since install. Same semantics as `network2xxCount` but for
   * `status >= 300 && status < 400`. Browser-driven redirects often surface
   * to the proxy as 30x even when the eventual fetch resolves 2xx; counting
   * them as positive signal is correct (the click WAS wired to something) and
   * keeps the four status classes (2xx/3xx/4xx/5xx) symmetric in the
   * positive-signal OR.
   */
  readonly network3xxCount?: number;
}

export interface CapturedRawEvent {
  readonly ts: number;
  readonly correlationId: string | null;
  readonly message: string;
  readonly stack?: string;
}

/**
 * The script to inject. Returns a string that, when evaled in the page,
 * installs (idempotently) the capture infrastructure and returns the current
 * payload as JSON.
 *
 * Usage from a driver:
 *   const json = await driver.eval(buildCaptureScript({ install: true, correlationId: 'foo' }));
 *   const payload = JSON.parse(json) as CapturePayload;
 */
export function buildCaptureScript(opts: {
  readonly install: boolean;
  readonly correlationId?: string | null;
}): string {
  const cidLiteral = opts.correlationId === undefined || opts.correlationId === null
    ? "null"
    : JSON.stringify(opts.correlationId);
  const installFlag = opts.install ? "true" : "false";
  return `
(function() {
  var W = window;
  var INSTALL = ${installFlag};
  var CID = ${cidLiteral};
  if (INSTALL) {
    if (!W.__bbtaCapture) {
      W.__bbtaCapture = {
        installedAt: Date.now(),
        correlationId: CID,
        errors: [],
        warnings: [],
        uncaught: [],
        mutationCount: 0,
        network4xxCount: 0,
        network5xxCount: 0,
        network2xxCount: 0,
        network3xxCount: 0
      };
      var origErr = console.error;
      var origWarn = console.warn;
      console.error = function() {
        try {
          W.__bbtaCapture.errors.push({
            ts: Date.now(),
            correlationId: W.__bbtaCapture.correlationId,
            message: Array.prototype.slice.call(arguments).map(function(a){ try { return typeof a === "string" ? a : JSON.stringify(a); } catch(e) { return String(a); } }).join(" ")
          });
        } catch(_) {}
        return origErr.apply(console, arguments);
      };
      console.warn = function() {
        try {
          W.__bbtaCapture.warnings.push({
            ts: Date.now(),
            correlationId: W.__bbtaCapture.correlationId,
            message: Array.prototype.slice.call(arguments).map(function(a){ try { return typeof a === "string" ? a : JSON.stringify(a); } catch(e) { return String(a); } }).join(" ")
          });
        } catch(_) {}
        return origWarn.apply(console, arguments);
      };
      W.addEventListener("error", function(ev) {
        try {
          W.__bbtaCapture.uncaught.push({
            ts: Date.now(),
            correlationId: W.__bbtaCapture.correlationId,
            message: ev && ev.message ? ev.message : String(ev),
            stack: ev && ev.error && ev.error.stack ? String(ev.error.stack) : undefined
          });
        } catch(_) {}
      });
      W.addEventListener("unhandledrejection", function(ev) {
        try {
          W.__bbtaCapture.uncaught.push({
            ts: Date.now(),
            correlationId: W.__bbtaCapture.correlationId,
            message: "unhandledrejection: " + (ev && ev.reason ? String(ev.reason) : "<unknown>")
          });
        } catch(_) {}
      });
      // Iter 18.2: MutationObserver for the dom-mutation oracle.
      // Registered once-per-page (inside the !W.__bbtaCapture guard), counts
      // every MutationRecord. The counter persists across re-installs
      // (which only update correlationId, never reset state). Framework-
      // agnostic: NO attributeFilter — wide net per Advisor commitment-
      // boundary lock. Temporal filtering is the cursor-pair pattern at the
      // reader site (mutationCursorBefore / mutationCursorAfter delta).
      // Target = document.documentElement (always present once parsing has
      // begun; subtree:true covers body and all descendants); avoids the
      // null-document.body edge case on very-early-stage captures.
      // Failure-mode policy: if MutationObserver isn't available (very old
      // browsers or sandboxed iframes) or observe() throws, swallow the
      // error and leave mutationCount at 0 — matches the captureScript
      // discipline of "fail open with a 0 sentinel, never break the page."
      try {
        if (typeof W.MutationObserver === "function" && W.document && W.document.documentElement) {
          var obs = new W.MutationObserver(function(records) {
            try {
              W.__bbtaCapture.mutationCount += records.length;
            } catch(_) {}
          });
          obs.observe(W.document.documentElement, {
            childList: true,
            attributes: true,
            characterData: true,
            subtree: true
          });
          W.__bbtaCapture.__mutationObserver = obs;
        }
      } catch(_) {}
      // Iter 24: fetch + XMLHttpRequest proxies for the network-error oracle.
      // Wrap window.fetch and window.XMLHttpRequest so every response with
      // status>=400 increments either network4xxCount (400-499) or
      // network5xxCount (500-599). Same fail-open-with-0-sentinel discipline
      // as the MutationObserver block — if the proxy install throws (CSP
      // restriction, frozen prototype, exotic XHR polyfill), swallow and
      // leave counters at 0; oracle defaults to "ok" verdict on absent
      // counters per backcompat clause. Proxies preserve the original
      // function identity (apply with original this-binding) so they are
      // indistinguishable from the unwrapped surface to page code.
      try {
        var origFetch = W.fetch;
        if (typeof origFetch === "function") {
          W.fetch = function() {
            var args = arguments;
            return origFetch.apply(this, args).then(function(resp) {
              try {
                if (resp && typeof resp.status === "number") {
                  if (resp.status >= 200 && resp.status < 300) {
                    W.__bbtaCapture.network2xxCount = (W.__bbtaCapture.network2xxCount || 0) + 1;
                  } else if (resp.status >= 300 && resp.status < 400) {
                    W.__bbtaCapture.network3xxCount = (W.__bbtaCapture.network3xxCount || 0) + 1;
                  } else if (resp.status >= 400 && resp.status < 500) {
                    W.__bbtaCapture.network4xxCount = (W.__bbtaCapture.network4xxCount || 0) + 1;
                  } else if (resp.status >= 500 && resp.status < 600) {
                    W.__bbtaCapture.network5xxCount = (W.__bbtaCapture.network5xxCount || 0) + 1;
                  }
                }
              } catch(_) {}
              return resp;
            });
          };
        }
      } catch(_) {}
      try {
        var XHR = W.XMLHttpRequest;
        if (typeof XHR === "function" && XHR.prototype) {
          var origOpen = XHR.prototype.open;
          var origSend = XHR.prototype.send;
          XHR.prototype.open = function() {
            try { this.__bbtaTrack = true; } catch(_) {}
            return origOpen.apply(this, arguments);
          };
          XHR.prototype.send = function() {
            try {
              if (this.__bbtaTrack) {
                var xhr = this;
                xhr.addEventListener("loadend", function() {
                  try {
                    var s = xhr.status;
                    if (typeof s === "number") {
                      if (s >= 200 && s < 300) {
                        W.__bbtaCapture.network2xxCount = (W.__bbtaCapture.network2xxCount || 0) + 1;
                      } else if (s >= 300 && s < 400) {
                        W.__bbtaCapture.network3xxCount = (W.__bbtaCapture.network3xxCount || 0) + 1;
                      } else if (s >= 400 && s < 500) {
                        W.__bbtaCapture.network4xxCount = (W.__bbtaCapture.network4xxCount || 0) + 1;
                      } else if (s >= 500 && s < 600) {
                        W.__bbtaCapture.network5xxCount = (W.__bbtaCapture.network5xxCount || 0) + 1;
                      }
                    }
                  } catch(_) {}
                });
              }
            } catch(_) {}
            return origSend.apply(this, arguments);
          };
        }
      } catch(_) {}
    } else {
      W.__bbtaCapture.correlationId = CID;
    }
  }
  return JSON.stringify(W.__bbtaCapture || { installedAt: 0, correlationId: null, errors: [], warnings: [], uncaught: [], mutationCount: 0, network4xxCount: 0, network5xxCount: 0, network2xxCount: 0, network3xxCount: 0 });
})();
`.trim();
}
