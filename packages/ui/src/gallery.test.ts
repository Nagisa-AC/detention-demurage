import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatRatio, contrast } from "./contrast";
import { Gallery } from "./gallery";
import { brand, pairs } from "./tokens";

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
