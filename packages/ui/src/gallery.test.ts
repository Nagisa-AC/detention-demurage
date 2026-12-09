import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatRatio, contrast } from "./contrast";
import { Gallery } from "./gallery";
import { brand, cssVarNames, pairs } from "./tokens";

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "kit.module.css"), "utf8");

describe("gallery", () => {
  const html = renderToStaticMarkup(createElement(Gallery));

  it("shows both themes and the simple controls", () => {
    expect(html).toContain('data-tidemark="internal"');
    expect(html).toContain('data-tidemark="portal"');
    expect(html).toContain("Withdraw");
    expect(html).toContain("Approve invoice");
    expect(html).toContain("disabled");
    expect(html).toContain("That date is missing");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("SLLU0004417");
    expect(html).toContain("3,000.00");
    expect(html).toContain("USD");
    expect(html).toContain("STAFF");
    expect(html).toContain(">Tidemark<");
  });

  it("prints the ratio of every pair", () => {
    for (const pair of pairs) {
      expect(html).toContain(pair.name);
      expect(html).toContain(formatRatio(contrast(pair.fg, pair.bg)));
    }
  });
});

describe("drawn and applied", () => {
  const html = renderToStaticMarkup(createElement(Gallery));

  it("shows the drawn and applied dim and input border side by side", () => {
    const drawn = [...html.matchAll(/data-compare="drawn"/g)].length;
    const applied = [...html.matchAll(/data-compare="applied"/g)].length;
    expect(drawn).toBe(2);
    expect(applied).toBe(2);
    expect(html).toContain(`--tm-dim-readable:${brand.dim}`);
    expect(html).toContain(`--tm-control-border:${brand.line}`);
    for (const value of [brand.dim, brand.dimReadable, brand.line, brand.controlBorder]) {
      expect(html).toContain(`>${value}<`);
    }
  });
});

describe("isolation from host styles", () => {
  // The staff app's globals.css styles bare button, input, select, table, th, and td.
  const properties = ["font", "color", "background", "border", "padding", "margin"];

  function block(selector: RegExp): string {
    const match = css.match(new RegExp(`${selector.source}\\s*\\{([^}]*)\\}`));
    if (match?.[1] === undefined) throw new Error(`Missing rule ${selector.source}`);
    return match[1];
  }

  function declares(body: string, property: string): boolean {
    return new RegExp(`(^|[;\\s])${property}(-[a-z]+)?\\s*:`).test(body);
  }

  it.each([
    ["button", /\.button/],
    ["input and select", /\.input,\s*\.select/],
    ["hidden checkbox", /\.check input/],
    ["table", /\.ratios/],
    ["table cells", /\.ratios > thead > tr > th,\s*\.ratios > tbody > tr > td/],
    ["header", /\.header/],
    ["header nav", /\.headerNav/],
    ["header link", /\.headerNav > a\.headerLink/],
    ["header count", /\.headerNav > a\.headerLink > \.navCount,\s*\.headerNav > a\.headerLink\[aria-current="page"\] > \.navCount/],
    ["sign out button", /\.headerSignOut/],
    ["data table", /\.table/],
    ["data table cells", /\.table > thead > tr > th,\s*\.table > tbody > tr > td/],
    ["tab button", /\.tab/],
    ["page tabs nav", /\.tabLinks/],
    ["page tab link and soon tab", /\.tabLinks > a\.tabLink,\s*\.tabLinks > span\.tabLinkSoon/],
    ["segment radio", /\.segmentInput/],
  ])("sets every inherited property on the kit %s", (_name, selector) => {
    const body = block(selector);
    expect(properties.filter((property) => !declares(body, property))).toEqual([]);
  });
});

describe("focus and control borders", () => {
  it("draws a visible focus ring on every interactive control", () => {
    expect(css).toContain(".button:focus-visible");
    expect(css).toContain(".input:focus-visible");
    expect(css).toContain(".select:focus-visible");
    expect(css).toContain(".check input:focus-visible + .box");
    expect(css).toContain("outline: 2px solid var(--tm-focus)");
    expect(css).toContain("outline-color: var(--tm-focus-on-accent)");
  });

  it("uses the control border on fields and the secondary button, and the drawn line on cards", () => {
    expect(css).toContain(".buttonSecondary");
    expect(css).toMatch(/\.buttonSecondary\s*\{[\s\S]*?var\(--tm-control-border\)/);
    expect(css).toMatch(/\.input,\s*\.select\s*\{[\s\S]*?var\(--tm-control-border\)/);
    expect(css).toMatch(/\.box\s*\{[\s\S]*?var\(--tm-control-border\)/);
    expect(css).toMatch(/\.card,\s*\.panel\s*\{[\s\S]*?var\(--tm-line\)/);
  });
});

describe("composites in the gallery", () => {
  const html = renderToStaticMarkup(createElement(Gallery));

  it("shows every composite in both themes", () => {
    const count = (pattern: RegExp) => [...html.matchAll(pattern)].length;
    expect(count(/<header /g)).toBe(2);
    expect(count(/role="tablist"/g)).toBe(2);
    expect(count(/role="radiogroup"/g)).toBe(4);
    expect(count(/data-gallery="rows"/g)).toBe(2);
    expect(count(/data-gallery="empty"/g)).toBe(2);
    expect(count(/aria-current="true"/g)).toBe(2);
    expect(html).toContain("No invoices yet. Upload one to start.");
    for (const tone of ["info", "success", "warn", "error"]) {
      expect(count(new RegExp(`data-tone="${tone}"`, "g")), tone).toBeGreaterThanOrEqual(2);
    }
    expect(count(/class="_?statTile(_[a-z0-9]+)?"/g)).toBe(8);
    for (const type of ["email", "password", "number", "date"]) expect(html).toContain(`type="${type}"`);
  });
});

describe("hover", () => {
  const hoverBlocks = [...css.matchAll(/@media \(hover: hover\)\s*\{([\s\S]*?)\n\}/g)].map((match) => match[1]).join("\n");

  it.each([
    [".buttonPrimary:hover:not(:disabled)"],
    [".buttonSecondary:hover:not(:disabled)"],
    [".buttonQuiet:hover:not(:disabled)"],
    [".buttonDestructive:hover:not(:disabled)"],
    [".table > tbody > tr:hover > td:not(.emptyCell)"],
    ['.tab[aria-selected="false"]:hover'],
    ['.tabLinks > a.tabLink:not([aria-current="page"]):hover'],
    [".headerNav > a.headerLink:hover"],
    [".segmentInput:not(:checked):not(:disabled) + .segmentFace:hover"],
  ])("styles %s, only where the pointer can hover", (selector) => {
    expect(hoverBlocks).toContain(selector);
  });
});

describe("contrast table", () => {
  it("sits in its own scroll container, so a narrow screen scrolls the table, not the page", () => {
    const html = renderToStaticMarkup(createElement(Gallery));
    expect(html).toMatch(/<div class="_?ratiosWrap(_[a-z0-9]+)?"><table class="_?ratios(_[a-z0-9]+)?">/);
    expect(css).toMatch(/\.ratiosWrap\s*\{[^}]*overflow-x:\s*auto/);
  });
});

describe("css variables", () => {
  it("reads only variables the theme defines", () => {
    const known = new Set<string>([...Object.values(cssVarNames), "--tm-font-sans", "--tm-font-serif"]);
    const used = new Set([...css.matchAll(/var\((--tm-[a-z0-9-]+)\)/g)].map((match) => match[1] ?? ""));
    expect([...used].filter((name) => !known.has(name))).toEqual([]);
  });
});
