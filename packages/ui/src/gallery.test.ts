import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatRatio, contrast } from "./contrast";
import { Gallery } from "./gallery";
import { pairs } from "./tokens";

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
