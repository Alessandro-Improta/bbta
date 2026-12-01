// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  type DiscoveredElement,
  mergeHiddenInteractives,
} from "../../src/coverage/elementDiscovery.ts";
import type { HiddenInteractiveEntry } from "../../src/drivers/selectorResolver.ts";

/**
 * Iter 23 — unit tests for visibility-aware discovery merge layer:
 * mergeHiddenInteractives(elements, hidden) returns DiscoveredElement[]
 * with the hidden entries appended (carrying visibility="hidden" +
 * hiddenReason), and existing elements unchanged (visibility absent
 * or "visible" — both interpreted identically downstream).
 *
 * Anti-criterion (ISC-199): existing visible elements MUST NOT gain a
 * `visibility="hidden"` field as a side effect of the merge.
 * Anti-criterion (ISC-200, structural): mergeHiddenInteractives is a
 * PURE discovery-layer fn. It does NOT invoke act/eval. The exercise
 * loop's short-circuit (tested separately in iter-23-exercise-hidden-
 * skip.test.ts) is what closes the no-act anti-criterion at runtime.
 */

const visibleButton: DiscoveredElement = {
  ref: "e1",
  kind: "button",
  label: "Submit",
  attributes: { type: "submit" },
};
const visibleTextbox: DiscoveredElement = {
  ref: "e2",
  kind: "textbox",
  label: "Email",
  attributes: { type: "email" },
};

describe("mergeHiddenInteractives (ISC-191)", () => {
  test("returns the visible list unchanged when no hidden entries", () => {
    const out = mergeHiddenInteractives([visibleButton, visibleTextbox], []);
    expect(out.length).toBe(2);
    expect(out[0]).toEqual(visibleButton);
    expect(out[1]).toEqual(visibleTextbox);
    // Anti-criterion (ISC-199): visible elements do NOT gain a visibility field.
    expect(out[0]?.visibility).toBeUndefined();
    expect(out[1]?.visibility).toBeUndefined();
  });

  test("appends hidden entries with visibility='hidden' + hiddenReason set", () => {
    const hidden: readonly HiddenInteractiveEntry[] = [
      { kind: "button", label: "Destroy", testid: "todo-item-button", hiddenReason: "display:none" },
    ];
    const out = mergeHiddenInteractives([visibleButton], hidden);
    expect(out.length).toBe(2);
    // Visible element preserved verbatim.
    expect(out[0]).toEqual(visibleButton);
    // Hidden element appended with visibility="hidden" + hiddenReason.
    const h = out[1];
    expect(h).toBeDefined();
    expect(h?.kind).toBe("button");
    expect(h?.label).toBe("Destroy");
    expect(h?.visibility).toBe("hidden");
    expect(h?.hiddenReason).toBe("display:none");
    expect(h?.attributes["data-testid"]).toBe("todo-item-button");
  });

  test("hidden entry without testid produces no data-testid attribute", () => {
    const hidden: readonly HiddenInteractiveEntry[] = [
      { kind: "button", label: "Hidden", hiddenReason: "visibility:hidden" },
    ];
    const out = mergeHiddenInteractives([], hidden);
    expect(out.length).toBe(1);
    expect(out[0]?.attributes["data-testid"]).toBeUndefined();
  });

  test("hidden link entry preserves no href (the hidden query only returns a[href] elements; href is not surfaced in entry)", () => {
    const hidden: readonly HiddenInteractiveEntry[] = [
      { kind: "link", label: "Hidden Link", hiddenReason: "display:none" },
    ];
    const out = mergeHiddenInteractives([], hidden);
    // The link survives because the page-side query already filtered to a[href].
    // We don't carry the href in the entry; downstream consumers treat
    // hidden links as not-navigated-yet (they're hiddenSkipped at exercise).
    expect(out.length).toBe(1);
    expect(out[0]?.kind).toBe("link");
    expect(out[0]?.visibility).toBe("hidden");
  });

  test("synthesizes a ref for hidden entries (ref namespace prefixed with 'h' to avoid collision with Interceptor 'eN' refs)", () => {
    const hidden: readonly HiddenInteractiveEntry[] = [
      { kind: "button", label: "A", hiddenReason: "display:none" },
      { kind: "button", label: "B", hiddenReason: "visibility:hidden" },
    ];
    const out = mergeHiddenInteractives([], hidden);
    expect(out.length).toBe(2);
    expect(out[0]?.ref).toMatch(/^h\d+$/);
    expect(out[1]?.ref).toMatch(/^h\d+$/);
    expect(out[0]?.ref).not.toBe(out[1]?.ref);
  });

  test("hidden entries appended in input order (stable)", () => {
    const hidden: readonly HiddenInteractiveEntry[] = [
      { kind: "button", label: "First", hiddenReason: "display:none" },
      { kind: "textbox", label: "Second", hiddenReason: "visibility:hidden" },
      { kind: "link", label: "Third", hiddenReason: "opacity:0" },
    ];
    const out = mergeHiddenInteractives([visibleButton], hidden);
    expect(out.length).toBe(4);
    expect(out[1]?.label).toBe("First");
    expect(out[2]?.label).toBe("Second");
    expect(out[3]?.label).toBe("Third");
  });

  test("merge does NOT dedup by (kind, label) — caller is responsible for de-duplication if needed", () => {
    // Doctrine: the hidden query returns elements NOT in Interceptor's tree.
    // If the same (kind, label) appears in both lists, downstream logic at
    // explore.ts handles disambiguation by canonical elementIdentifier. This
    // merge is intentionally non-deduplicating to keep the discovery layer
    // pure and decoupled from the action-id resolution.
    const hidden: readonly HiddenInteractiveEntry[] = [
      { kind: "button", label: "Submit", hiddenReason: "display:none" }, // same as visibleButton
    ];
    const out = mergeHiddenInteractives([visibleButton], hidden);
    expect(out.length).toBe(2);
  });
});

describe("DiscoveredElement visibility + hiddenReason additive optional fields (ISC-189 + ISC-190)", () => {
  test("absent visibility is treated as visible (backcompat)", () => {
    const e: DiscoveredElement = { ref: "e1", kind: "button", label: "X", attributes: {} };
    // No visibility field — downstream code MUST treat this as visible.
    expect(e.visibility).toBeUndefined();
  });

  test("visibility='visible' and visibility=undefined are semantically equivalent", () => {
    const a: DiscoveredElement = { ref: "e1", kind: "button", label: "X", attributes: {} };
    const b: DiscoveredElement = { ref: "e2", kind: "button", label: "Y", attributes: {}, visibility: "visible" };
    // Both are visible. Downstream exercise loop short-circuits ONLY on visibility==="hidden".
    expect(a.visibility ?? "visible").toBe("visible");
    expect(b.visibility ?? "visible").toBe("visible");
  });

  test("hiddenReason field is only present when visibility='hidden'", () => {
    // Compile-time pattern: visibility="visible" elements do not set hiddenReason.
    // The structural rule is enforced via convention (mergeHiddenInteractives sets
    // both together) rather than via type-narrowing — the iter-22 cross-kind doctrine
    // chose looseness in additive optionals to keep schemas additive.
    const visibleEl: DiscoveredElement = {
      ref: "e1",
      kind: "button",
      label: "X",
      attributes: {},
      visibility: "visible",
    };
    const hiddenEl: DiscoveredElement = {
      ref: "h0",
      kind: "button",
      label: "Y",
      attributes: {},
      visibility: "hidden",
      hiddenReason: "display:none",
    };
    expect(visibleEl.hiddenReason).toBeUndefined();
    expect(hiddenEl.hiddenReason).toBe("display:none");
  });
});
