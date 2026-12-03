import { createElement, type ReactElement, type AnchorHTMLAttributes } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ButtonLink } from "./button-link";
import type { LinkComponent } from "./link";
import { SplitScreen } from "./split-screen";
import { StatusDot } from "./status-dot";
import { Steps } from "./steps";
import { themeCss } from "./theme-css";
import { cssVarNames, portalDark, themes, type ThemeTokens } from "./tokens";

/** Static markup with CSS module hashes removed, so `_button_7d8523` reads `button`. */
function markup(node: ReactElement): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

describe("themeCss", () => {
  it("writes every theme variable under the selector, with the theme's values", () => {
    const css = themeCss('html[data-theme="dark"]', portalDark);
    expect(css.startsWith('html[data-theme="dark"]{')).toBe(true);
    expect(css.endsWith("}")).toBe(true);
    for (const key of Object.keys(cssVarNames) as (keyof ThemeTokens)[]) {
      expect(css).toContain(`${cssVarNames[key]}:${portalDark[key]}`);
    }
    expect(themeCss(":root", themes.portal)).toContain(`--tm-bg:${themes.portal.bg}`);
  });
});

describe("ButtonLink", () => {
  it("is an anchor with the button classes and every anchor prop", () => {
    const props = { variant: "secondary", href: "/api/reports/TMR-2026-001?format=pdf", "aria-label": "Download PDF", className: "extra" } as const;
    const html = markup(createElement(ButtonLink, props, "PDF"));
    expect(html).toBe('<a href="/api/reports/TMR-2026-001?format=pdf" aria-label="Download PDF" class="button buttonLink buttonSecondary extra">PDF</a>');
  });

  it("renders through the link component when one is given", () => {
    const Fake: LinkComponent = (props) => createElement("a", { ...(props as AnchorHTMLAttributes<HTMLAnchorElement>), "data-fake": "yes" });
    const html = markup(createElement(ButtonLink, { variant: "primary", href: "/", linkComponent: Fake }, "Home"));
    expect(html).toContain('data-fake="yes"');
    expect(html).toContain("buttonPrimary");
  });
});

describe("StatusDot", () => {
  it("shows the label beside a hidden dot in the tone's color", () => {
    const html = markup(createElement(StatusDot, { tone: "bad", children: "Checked" }));
    expect(html).toBe('<span class="statusDot"><i class="dot dotBad" aria-hidden="true"></i>Checked</span>');
  });
});

describe("Steps", () => {
  it("numbers the steps, checks the done ones, and marks the current one", () => {
    const html = markup(createElement(Steps, {
      label: "Invoice progress",
      steps: [
        { label: "Received", state: "done", sub: "We have it" },
        { label: "Being checked", state: "current" },
        { label: "Checked", state: "todo" },
      ],
    }));
    expect(html).toContain('<ol class="steps" aria-label="Invoice progress">');
    expect([...html.matchAll(/aria-current="step"/g)]).toHaveLength(1);
    expect(html).toMatch(/stepCurrent" aria-current="step">.*Being checked/);
    expect(html).toContain(">✓<");
    expect(html).toContain(">2<");
    expect(html).toContain(">3<");
    expect(html).toContain(", done");
    expect(html).toContain(", current step");
    expect(html).toContain(", not started");
    expect(html).toContain("We have it");
  });
});

describe("SplitScreen", () => {
  it("puts the logo and headline on the navy side and the children in main", () => {
    const html = markup(createElement(SplitScreen, { headline: "Checked line by line.", foot: "© Tidemark", children: "Form here" }));
    expect(html).toContain(">Tidemark<");
    expect(html).toContain("Checked line by line.");
    expect(html).toMatch(/<main class="splitMain"><div class="splitBody">Form here<\/div><\/main>/);
    expect(html).toContain("© Tidemark");
  });
});
