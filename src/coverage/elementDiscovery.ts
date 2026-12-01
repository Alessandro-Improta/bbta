// SPDX-License-Identifier: Apache-2.0

/**
 * Interactive-element discovery for the Interceptor DOM-tree summary format.
 *
 * Added at M8 iter 11 as the foundation of Bar B (coverage trajectory).
 *
 * Closed vocabulary (Advisor pre-BUILD caveat 2, locked via fixture test):
 *   - link     — <a href="...">  (no-href anchors NOT counted)
 *   - textbox  — <input type="..."> and <textarea>
 *   - button   — <button>
 *   - combobox — <select>
 *
 * The parser is intentionally a fixture-locked regex matcher rather than a
 * proper tree walker. Reason: the tree summary is already a flat one-line-
 * per-element format from Interceptor's `inspect --json`. A tree walker would
 * over-fit the format and reject future Interceptor changes that are harmless
 * to us. The regex consumes the same `[eN] <kind> ...` lines downstream code
 * has consumed since M4 (see extractLinks in src/modes/explore.ts).
 *
 * Hidden/disabled/no-href semantics (Advisor decision, locked in ISA M8/iter11):
 *   - Count by tag presence; defer exercisability filtering to iter 12.
 *   - <a> without href: NOT a link (extractLinks pattern carried over).
 *   - <button disabled>: counted (exercisability is iter 12 problem).
 *   - <input type="hidden">: would only appear if Interceptor surfaces it
 *     (it doesn't in observed snapshots), defensively skipped if seen.
 */

export const INTERACTIVE_ELEMENT_KINDS = ["link", "textbox", "button", "combobox"] as const;

export type ElementKind = (typeof INTERACTIVE_ELEMENT_KINDS)[number];

export interface DiscoveredElement {
  /** Interceptor session ref (e.g. "e1"). NOT stable across runs. iter-23: synthesized refs from mergeHiddenInteractives prefix with "h" (e.g. "h0", "h1") to avoid collision with Interceptor's "eN" namespace. */
  readonly ref: string;
  readonly kind: ElementKind;
  /** Quoted text label from the tree line, or null if the element had no label. */
  readonly label: string | null;
  /** key="value" attributes appearing on the same tree line (e.g. type, href, placeholder). */
  readonly attributes: Readonly<Record<string, string>>;
  /**
   * Iter 23 — additive optional. Element-visibility provenance.
   *   absent       — treated as "visible" by downstream (backcompat with iter-11..22 SiteMaps)
   *   "visible"    — element appeared in Interceptor's inspect tree (the normal path)
   *   "hidden"     — element discovered via queryHiddenInteractives eval-bridge (CSS-hidden;
   *                  Interceptor's tree skipped it; merge layer attached this flag)
   * The exercise loop short-circuits on "hidden" with outcome="hiddenSkipped" — no act
   * call is made. Reveal mechanism is the iter-24+ design surface.
   */
  readonly visibility?: "visible" | "hidden";
  /**
   * Iter 23 — additive optional. Present iff visibility==="hidden". One of the four
   * closed-enum HIDDEN_REASONS values from selectorResolver.ts.
   */
  readonly hiddenReason?: "display:none" | "visibility:hidden" | "opacity:0" | "aria-hidden";
}

const KIND_SET: ReadonlySet<string> = new Set<ElementKind>(INTERACTIVE_ELEMENT_KINDS);

/**
 * Matches a single tree line that opens with `[eN] <kind>`. Captures:
 *   1 — the ref id (e.g. "e1")
 *   2 — the kind (must be one of the closed enumeration)
 *   3 — the rest of the line (label + attributes, parsed separately)
 *
 * Leading whitespace allowed (form-nested children indent two spaces in the
 * observed Interceptor output).
 */
const ELEMENT_LINE_RE = /^\s*\[(e\d+)\]\s+([a-z]+)\b\s*(.*)$/;

/** Matches one quoted-label segment immediately after the kind. */
const LABEL_RE = /^"([^"]*)"\s*/;

/** Matches one key="value" attribute pair. */
const ATTR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)"/g;

/**
 * Parse the Interceptor tree summary into a typed list of interactive
 * elements. Unknown kinds (form, heading, img, table, etc.) are skipped.
 * Malformed lines are skipped silently — the input is a best-effort
 * stringification, not a strict grammar.
 */
export function extractInteractiveElements(domSummary: string): DiscoveredElement[] {
  const out: DiscoveredElement[] = [];
  const lines = domSummary.split("\n");

  for (const raw of lines) {
    const m = ELEMENT_LINE_RE.exec(raw);
    if (m === null) continue;
    const ref = m[1];
    const kind = m[2];
    const tail = m[3] ?? "";
    if (ref === undefined || kind === undefined) continue;
    if (!KIND_SET.has(kind)) continue;

    let label: string | null = null;
    let rest = tail;
    const labelMatch = LABEL_RE.exec(tail);
    if (labelMatch !== null) {
      label = labelMatch[1] ?? null;
      rest = tail.slice(labelMatch[0].length);
    }

    const attributes: Record<string, string> = {};
    let attrMatch: RegExpExecArray | null;
    ATTR_RE.lastIndex = 0;
    while ((attrMatch = ATTR_RE.exec(rest)) !== null) {
      const key = attrMatch[1];
      const value = attrMatch[2];
      if (key === undefined || value === undefined) continue;
      attributes[key] = value;
    }

    // Link without href is not navigable — skip per anti-criterion in
    // src/modes/explore.ts::extractLinks. Also skip input type="hidden"
    // defensively if it ever surfaces.
    if (kind === "link" && attributes["href"] === undefined) continue;
    if (kind === "textbox" && attributes["type"] === "hidden") continue;

    out.push({
      ref,
      kind: kind as ElementKind,
      label,
      attributes,
    });
  }

  return out;
}

/**
 * Iter 19 — merge testid entries from `queryTestIds` into the tree-line-
 * discovered elements by (role, label) key. Conservative miswiring guard
 * per Advisor race-risk: when multiple testid entries share the same (role,
 * label) tuple, attach NONE to elements with that key (the merge would be
 * ambiguous; better to leave the testid attribute absent and route via
 * role+label fallback than mis-attach).
 *
 * The merge is in-memory and pure — easy to unit-test. Role mapping from
 * TestIdEntry.role to DiscoveredElement.kind:
 *   "button"   → "button"
 *   "textbox"  → "textbox"
 *   "select"   → "combobox" (existing closed-enum name for <select>)
 *   "other"    → not merged (no matching kind in the closed enum)
 *
 * After merge, elements with a unique (role, label) testid match carry
 * `attributes["data-testid"] = testid`. Elements without a match are
 * unchanged.
 */
export function mergeTestIds(
  elements: readonly DiscoveredElement[],
  entries: readonly { readonly testid: string; readonly role: "button" | "textbox" | "select" | "other"; readonly label: string | null }[],
): DiscoveredElement[] {
  // Map (kind|label) → testids that point to it. Multiple testids on the
  // same key trigger the conservative-skip guard.
  const byKey: Map<string, string[]> = new Map();
  for (const e of entries) {
    let kind: ElementKind | null = null;
    if (e.role === "button") kind = "button";
    else if (e.role === "textbox") kind = "textbox";
    else if (e.role === "select") kind = "combobox";
    if (kind === null) continue;
    const key = `${kind}::${e.label ?? ""}`;
    const existing = byKey.get(key);
    if (existing === undefined) byKey.set(key, [e.testid]);
    else existing.push(e.testid);
  }
  const out: DiscoveredElement[] = [];
  for (const el of elements) {
    const key = `${el.kind}::${el.label ?? ""}`;
    const matches = byKey.get(key);
    if (matches !== undefined && matches.length === 1 && matches[0] !== undefined) {
      out.push({
        ...el,
        attributes: { ...el.attributes, "data-testid": matches[0] },
      });
    } else {
      out.push(el);
    }
  }
  return out;
}

/**
 * Iter 23 — merge hidden-interactive entries from `queryHiddenInteractives`
 * (eval-bridge supplement to Interceptor's inspect tree) into the existing
 * DiscoveredElement[] list.
 *
 * Doctrine (locked in ISA M8 iter 23 Decisions):
 *   - Pure discovery-layer fn. No act/eval invocation. The exercise loop's
 *     short-circuit (visibility==="hidden" → outcome="hiddenSkipped") is
 *     what closes the no-act anti-criterion at runtime.
 *   - Visible elements preserved verbatim (anti-criterion ISC-199 — no
 *     side-effect visibility flag on previously-visible elements).
 *   - Hidden entries appended in input order with visibility="hidden" +
 *     hiddenReason + synthesized ref (h0, h1, ...) to avoid collision with
 *     Interceptor's "eN" session-ref namespace.
 *   - NOT deduplicating by (kind, label) — caller (explore.ts) handles
 *     disambiguation via elementIdentifier. Same separation-of-concerns
 *     principle as mergeTestIds (iter-19).
 */
export function mergeHiddenInteractives(
  elements: readonly DiscoveredElement[],
  hidden: readonly {
    readonly kind: "button" | "textbox" | "combobox" | "link";
    readonly label: string | null;
    readonly testid?: string;
    readonly hiddenReason: "display:none" | "visibility:hidden" | "opacity:0" | "aria-hidden";
  }[],
): DiscoveredElement[] {
  const out: DiscoveredElement[] = [...elements];
  for (let i = 0; i < hidden.length; i++) {
    const h = hidden[i];
    if (h === undefined) continue;
    const attributes: Record<string, string> = {};
    if (h.testid !== undefined && h.testid.length > 0) {
      attributes["data-testid"] = h.testid;
    }
    out.push({
      ref: `h${i}`,
      kind: h.kind,
      label: h.label,
      attributes,
      visibility: "hidden",
      hiddenReason: h.hiddenReason,
    });
  }
  return out;
}

/**
 * Canonical dedup key for cross-run element tracking.
 *
 * Iter 12's exercise loop will key its "has this element been actioned"
 * registry on this string. Stability across runs is the load-bearing
 * property — Interceptor refs (e1, e2, ...) are session-scoped and
 * useless across runs.
 *
 * Resolution per kind:
 *   - link     → "link::<href>"      (href is the navigable target)
 *   - button   → "button::<label>"   (label is the human-meaningful key)
 *   - textbox  → "textbox::<label>" | "textbox::<placeholder>" | "textbox::(unnamed-<ref>)"
 *   - combobox → "combobox::<label>" | "combobox::(unnamed-<ref>)"
 */
export function elementIdentifier(el: DiscoveredElement): string {
  switch (el.kind) {
    case "link": {
      const href = el.attributes["href"] ?? `(unnamed-${el.ref})`;
      return `link::${href}`;
    }
    case "button": {
      const key = el.label ?? `(unnamed-${el.ref})`;
      return `button::${key}`;
    }
    case "textbox": {
      const key = el.label ?? el.attributes["placeholder"] ?? `(unnamed-${el.ref})`;
      return `textbox::${key}`;
    }
    case "combobox": {
      const key = el.label ?? `(unnamed-${el.ref})`;
      return `combobox::${key}`;
    }
  }
}
