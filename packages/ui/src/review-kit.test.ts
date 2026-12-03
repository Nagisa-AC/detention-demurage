import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Checkbox } from "./checkbox";
import { contrast, requiredRatio } from "./contrast";
import { ListPanel } from "./list-panel";
import { darkPairs, internalDark, pairs, portalPairs, staffPairs, themes, type ThemeTokens } from "./tokens";

function markup(node: ReactElement): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

describe("Checkbox", () => {
  it("draws a check mark inside the box and passes native props to the input", () => {
    const html = markup(createElement(Checkbox, { checked: true, onChange: () => undefined, name: "attest", children: "I checked the page" }));
    expect(html).toMatch(/^<label class="checkbox"><input type="checkbox" class="checkboxInput" name="attest" checked=""\/>/);
    expect(html).toContain('<span class="checkboxBox" aria-hidden="true"><svg');
    expect(html).toContain("<path");
    expect(html).toContain("<span>I checked the page</span>");
  });
});

describe("ListPanel", () => {
  it("is a section with a heading row, a side note and the caller's rows", () => {
    const html = markup(createElement(ListPanel, { title: "Charge lines", side: "2 lines", id: "lines", "aria-label": "Charge lines" }, createElement("div", null, "row")));
    expect(html).toBe(
      '<section id="lines" aria-label="Charge lines" class="listPanel"><div class="listPanelHead"><h2>Charge lines</h2><span class="panelSide">2 lines</span></div><div>row</div></section>',
    );
  });
});

describe("staff review contrast", () => {
  it("keeps every added staff pair at 4.5 for text and 3 for boundaries", () => {
    const failures = staffPairs.flatMap((pair) => {
      const minimum = requiredRatio(pair.kind);
      if (minimum === null) return [];
      const ratio = contrast(pair.fg, pair.bg);
      return ratio + 1e-9 < minimum ? [`${pair.name} ${ratio.toFixed(2)} needs ${minimum}`] : [];
    });
    expect(failures).toEqual([]);
  });

  it("names each staff pair once, apart from the other lists", () => {
    const names = staffPairs.map((pair) => pair.name);
    expect(new Set(names).size).toBe(names.length);
    const others = new Set([...pairs, ...darkPairs, ...portalPairs].map((pair) => pair.name));
    expect(names.filter((name) => others.has(name))).toEqual([]);
  });

  it("defines every internal token in the staff dark theme, including the soft shadow", () => {
    const keys = (tokens: ThemeTokens) => Object.keys(tokens).sort();
    expect(keys(internalDark)).toEqual(keys(themes.internal));
    expect(themes.internal.shadowSoft).not.toBe(themes.internal.shadow);
  });
});
