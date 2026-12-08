import { createElement, type ReactElement, type AnchorHTMLAttributes } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AmountRow } from "./amount-row";
import { ButtonLink } from "./button-link";
import { FactList } from "./fact-list";
import type { LinkComponent } from "./link";
import { SearchInput } from "./search-input";
import { SettingsList, SettingsRow } from "./settings-list";
import { SegmentLinks } from "./segment-links";
import { SplitScreen } from "./split-screen";
import { StatusDot } from "./status-dot";
import { Steps } from "./steps";
import { TableCard } from "./table-card";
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

describe("Steps as a list", () => {
  it("stacks the same steps with the list class, and the row layout stays the default", () => {
    const steps = [
      { label: "Findings grouped", state: "done" as const },
      { label: "Send", state: "current" as const },
      { label: "Refund confirmed", state: "todo" as const },
    ];
    const list = markup(createElement(Steps, { label: "Case steps", layout: "list", steps }));
    expect(list).toContain('<ol class="steps stepsList" aria-label="Case steps">');
    expect(list).toMatch(/stepCurrent" aria-current="step">.*Send/);
    expect(list).toContain(", not started");
    expect(markup(createElement(Steps, { label: "Row", steps }))).toContain('<ol class="steps" aria-label="Row">');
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

describe("SearchInput", () => {
  it("is a search input with a hidden label and the native props", () => {
    const html = markup(createElement(SearchInput, { label: "Search invoice number", name: "q", defaultValue: "SL", id: "s" }));
    expect(html).toContain('<label class="srOnly" for="s">Search invoice number</label>');
    expect(html).toMatch(/<input[^>]*id="s"[^>]*type="search"[^>]*class="searchInput"[^>]*name="q"[^>]*value="SL"/);
    expect(html).toContain('aria-hidden="true">⌕</span>');
  });
});

describe("SegmentLinks", () => {
  it("is a nav of plain links with the current one marked", () => {
    const html = markup(
      createElement(SegmentLinks, {
        label: "Status",
        links: [
          { href: "/invoices", label: "Any status" },
          { href: "/invoices?status=Checked", label: "Checked", current: true },
        ],
      }),
    );
    expect(html).toBe(
      '<nav class="segmentLinks" aria-label="Status"><a href="/invoices" class="segmentLink">Any status</a><a href="/invoices?status=Checked" class="segmentLink" aria-current="page">Checked</a></nav>',
    );
  });
});

describe("TableCard", () => {
  it("puts the head row above the table in one card", () => {
    const html = markup(createElement(TableCard, { head: "Filters", children: "Table here" }));
    expect(html).toBe('<section class="tableCard"><div class="tableCardHead">Filters</div>Table here</section>');
  });
});

describe("FactList", () => {
  it("draws each fact as a row header and its value", () => {
    const html = markup(createElement(FactList, { label: "Read from this invoice", facts: [{ label: "Total", value: "$2,050.00" }] }));
    expect(html).toBe('<table class="factList" aria-label="Read from this invoice"><tbody><tr><th scope="row">Total</th><td>$2,050.00</td></tr></tbody></table>');
  });
});

describe("AmountRow", () => {
  it("shows the amount on the right, or the note when there is no amount", () => {
    const withAmount = markup(createElement(AmountRow, { title: "Free time", sub: "Rule R3 v2", amount: "$500.00" }));
    expect(withAmount).toBe(
      '<div class="amountRow"><div class="amountRowMain"><div class="amountRowTitle">Free time</div><div class="amountRowSub">Rule R3 v2</div></div><span class="amountRowAmount">$500.00</span></div>',
    );
    const withNote = markup(createElement(AmountRow, { title: "Free time", amount: null, amountNote: "Being reviewed" }));
    expect(withNote).toContain('<span class="amountRowNote">Being reviewed</span>');
    expect(withNote).not.toContain("amountRowAmount");
  });
});

describe("SettingsList", () => {
  it("draws each setting as a named row with its value and an optional action", () => {
    const html = markup(
      createElement(
        SettingsList,
        { "aria-label": "Account settings" },
        createElement(SettingsRow, { label: "Company", children: "Harbor Home Goods" }),
        createElement(SettingsRow, { label: "People", action: createElement("button", { type: "button" }, "Manage"), children: "Dana" }),
      ),
    );
    expect(html).toBe(
      '<section aria-label="Account settings" class="settingsList">' +
        '<div class="settingsRow"><h2 class="settingsLabel">Company</h2><div class="settingsValue">Harbor Home Goods</div></div>' +
        '<div class="settingsRow"><h2 class="settingsLabel">People</h2><div class="settingsValue">Dana</div><div class="settingsAction"><button type="button">Manage</button></div></div>' +
        "</section>",
    );
  });
});
