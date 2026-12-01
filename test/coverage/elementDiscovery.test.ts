// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from "bun:test";
import {
  extractInteractiveElements,
  elementIdentifier,
  type DiscoveredElement,
  type ElementKind,
  INTERACTIVE_ELEMENT_KINDS,
} from "../../src/coverage/elementDiscovery.ts";

/**
 * M8 iter 11 fixture-locked vocabulary contract (Advisor pre-BUILD caveat 2).
 *
 * The fixture is the actual Interceptor `inspect --json` tree-summary format
 * observed in real M5/M6/M7 vault runs — NOT raw HTML. Live HTML can drift;
 * this fixture is the canonical contract bbta consumes.
 *
 * Locked vocabulary at M8 (closed enumeration):
 *   - link     ← <a href>
 *   - textbox  ← <input type="..."> and <textarea>
 *   - button   ← <button>
 *   - combobox ← <select>
 *
 * Tree format (observed live in M6 demo-m6 vault):
 *   form
 *     [e1] textbox "Task" type="text"
 *     [e2] textbox type="email" placeholder="your@email"
 *     [e3] button "Add"
 *   [e4] button "Clear All"
 *   [e5] link "About" href="/about"
 *   [e6] combobox "Country"
 *
 * Hidden/disabled/no-href semantics (Advisor decision):
 *   - Count by tag presence; defer exercisability filtering to iter 12.
 *   - <a> without href: NOT a link (extractLinks already filters; extract
 *     here follows the same rule — only `link` lines with href="..." count).
 *   - <button disabled>: counted as discoverable; exercisability is iter 12.
 *   - <input type="hidden">: NOT counted (no observable surface).
 */

describe("elementDiscovery — locked vocabulary contract", () => {
  test("exports the closed kind enumeration", () => {
    expect(new Set(INTERACTIVE_ELEMENT_KINDS)).toEqual(
      new Set(["link", "textbox", "button", "combobox"] satisfies ElementKind[]),
    );
  });

  test("extracts the four element kinds from a representative tree", () => {
    const fixture = `form
  [e1] textbox "Task" type="text"
  [e2] textbox type="email" placeholder="your@email"
  [e3] button "Add"
[e4] button "Clear All"
[e5] link "About" href="/about"
[e6] combobox "Country"`;

    const elements = extractInteractiveElements(fixture);

    // Six interactive elements; the `form` container is not an element.
    expect(elements.length).toBe(6);

    // Kind tally locks the parse rules per the vocabulary above.
    const tally: Record<ElementKind, number> = { link: 0, textbox: 0, button: 0, combobox: 0 };
    for (const el of elements) tally[el.kind] += 1;
    expect(tally).toEqual({ link: 1, textbox: 2, button: 2, combobox: 1 });
  });

  test("textbox with label and type parses both", () => {
    const fixture = `[e1] textbox "Task" type="text"`;
    const [el] = extractInteractiveElements(fixture);
    expect(el).toBeDefined();
    expect(el?.kind).toBe("textbox");
    expect(el?.ref).toBe("e1");
    expect(el?.label).toBe("Task");
    expect(el?.attributes["type"]).toBe("text");
  });

  test("textbox without label captures placeholder attribute", () => {
    const fixture = `[e2] textbox type="email" placeholder="your@email"`;
    const [el] = extractInteractiveElements(fixture);
    expect(el?.label).toBeNull();
    expect(el?.attributes["type"]).toBe("email");
    expect(el?.attributes["placeholder"]).toBe("your@email");
  });

  test("button with label", () => {
    const [el] = extractInteractiveElements(`[e3] button "Add"`);
    expect(el?.kind).toBe("button");
    expect(el?.label).toBe("Add");
  });

  test("link without href is NOT counted (consistent with extractLinks)", () => {
    // Defensive — Interceptor sometimes renders pseudo-links. The link kind
    // implies a navigable target; no href = not a link in our oracle.
    const fixture = `[e1] link "Anchor only"`;
    const elements = extractInteractiveElements(fixture);
    expect(elements).toEqual([]);
  });

  test("link with href captured", () => {
    const [el] = extractInteractiveElements(`[e5] link "About" href="/about"`);
    expect(el?.kind).toBe("link");
    expect(el?.label).toBe("About");
    expect(el?.attributes["href"]).toBe("/about");
  });

  test("combobox parsed even without trailing attributes", () => {
    const [el] = extractInteractiveElements(`[e6] combobox "Country"`);
    expect(el?.kind).toBe("combobox");
    expect(el?.label).toBe("Country");
  });

  test("unknown kinds (form, img, heading, paragraph, table) are skipped", () => {
    const fixture = `form
heading "Welcome"
paragraph "Body text"
img "logo" src="/logo.png"
table
  row
    cell "value"
[e10] textbox "Real" type="text"
[e11] button "Real Submit"`;
    const elements = extractInteractiveElements(fixture);
    expect(elements.length).toBe(2);
    expect(elements.map((e) => e.kind).sort()).toEqual(["button", "textbox"]);
  });

  test("indented elements (inside container) are still extracted", () => {
    const fixture = `form
  [e1] textbox "Email" type="email"
  [e2] button "Sign In"`;
    const elements = extractInteractiveElements(fixture);
    expect(elements.length).toBe(2);
    expect(elements[0]?.ref).toBe("e1");
    expect(elements[1]?.ref).toBe("e2");
  });

  test("empty tree returns empty array", () => {
    expect(extractInteractiveElements("")).toEqual([]);
  });

  test("malformed lines are skipped without throwing", () => {
    const fixture = `[e1] textbox "OK" type="text"
not-a-line-at-all
[partial
[e2] button "AlsoOK"`;
    const elements = extractInteractiveElements(fixture);
    expect(elements.length).toBe(2);
  });

  test("elementIdentifier — links use href as canonical key", () => {
    const el: DiscoveredElement = {
      ref: "e5",
      kind: "link",
      label: "About",
      attributes: { href: "/about" },
    };
    expect(elementIdentifier(el)).toBe("link::/about");
  });

  test("elementIdentifier — buttons use label", () => {
    const el: DiscoveredElement = {
      ref: "e3",
      kind: "button",
      label: "Add",
      attributes: {},
    };
    expect(elementIdentifier(el)).toBe("button::Add");
  });

  test("elementIdentifier — textbox uses label, else placeholder, else (unnamed)", () => {
    expect(
      elementIdentifier({ ref: "e1", kind: "textbox", label: "Task", attributes: {} }),
    ).toBe("textbox::Task");
    expect(
      elementIdentifier({
        ref: "e2",
        kind: "textbox",
        label: null,
        attributes: { placeholder: "your@email" },
      }),
    ).toBe("textbox::your@email");
    expect(
      elementIdentifier({ ref: "e3", kind: "textbox", label: null, attributes: {} }),
    ).toBe("textbox::(unnamed-e3)");
  });

  test("elementIdentifier — combobox uses label", () => {
    expect(
      elementIdentifier({ ref: "e6", kind: "combobox", label: "Country", attributes: {} }),
    ).toBe("combobox::Country");
  });

  test("stable across two extractions of the same tree (deterministic)", () => {
    const fixture = `[e1] textbox "Task" type="text"
[e2] button "Add"`;
    const first = extractInteractiveElements(fixture);
    const second = extractInteractiveElements(fixture);
    expect(first.map(elementIdentifier).sort()).toEqual(second.map(elementIdentifier).sort());
  });
});
