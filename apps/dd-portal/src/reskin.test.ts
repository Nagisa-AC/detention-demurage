import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { themeCss, themes } from "ui";
import { describe, expect, it } from "vitest";
import type { InvoiceRow } from "./model";
import { reportHref } from "./reports";
import { NAV, navLinks } from "./shell";
import { HomeView, InvoiceDetailView, invoicesHref, InvoiceListView, invoiceStatus, progress, ReportListView } from "./views";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

/** Static markup with CSS module hashes removed. */
function html(node: ReactElement): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

const rows: InvoiceRow[] = [
  { invoiceNumber: "SL-88213", invoiceDate: "2026-02-25", currency: "USD", status: "Checked", disputable: "950.00" },
  { invoiceNumber: "T/409 12", invoiceDate: "2026-02-27", currency: "USD", status: "Checked", disputable: null },
  { invoiceNumber: "CB-55102", invoiceDate: "2026-11-19", currency: "USD", status: "Being checked", disputable: null },
  { invoiceNumber: "NB-30911", invoiceDate: null, currency: "USD", status: "Received", disputable: null },
];

describe("portal colors", () => {
  it("come only from the kit: no color literal anywhere in the portal source", () => {
    const offenders = sourceFiles(src)
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) => {
        const text = readFileSync(file, "utf8");
        return /#[0-9A-Fa-f]{3,8}\b/.test(text) || /\b(rgba?|hsla?)\(/.test(text);
      });
    expect(offenders.map((file) => path.relative(src, file))).toEqual([]);
  });

  it("read only variables the kit's themes define", () => {
    const css = readFileSync(path.join(src, "app/globals.css"), "utf8");
    const defined = [...themeCss(":root", themes.portal).matchAll(/(--tm-[a-z0-9-]+):/g)].map((match) => match[1] ?? "");
    const known = new Set<string>([...defined, "--tm-font-sans", "--tm-font-serif"]);
    const used = [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1] ?? "");
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !known.has(name))).toEqual([]);
  });

  it("set the PORTAL theme for light and the dark portal theme under data-theme", () => {
    const layout = readFileSync(path.join(src, "app/layout.tsx"), "utf8");
    expect(layout).toContain('themeCss(":root", themes.portal)');
    expect(layout).toContain(`themeCss('html[data-theme="dark"]', portalDark)`);
    expect(layout).toContain("tidemarkFontClass");
    expect(layout).not.toContain("next/font/google");
  });
});

describe("signed-in background", () => {
  it("puts every signed-in page on cream, the PORTAL bg-2", () => {
    const layout = readFileSync(path.join(src, "app/(app)/layout.tsx"), "utf8");
    expect(layout).toContain('<div className="signed-in">');
    const css = readFileSync(path.join(src, "app/globals.css"), "utf8");
    expect(css).toMatch(/\.signed-in \{[^}]*background: var\(--tm-bg-2\)/);
  });
});

describe("sign-in container strip", () => {
  it("is on the sign-in and code pages only, hidden from screen readers", () => {
    for (const page of ["app/sign-in/page.tsx", "app/sign-in/code/page.tsx"]) {
      expect(readFileSync(path.join(src, page), "utf8"), page).toContain("<AuthScreen strip>");
    }
    for (const page of ["app/passkey/views.tsx", "app/error.tsx", "app/not-found.tsx"]) {
      expect(readFileSync(path.join(src, page), "utf8"), page).not.toContain("strip");
    }
    const screen = readFileSync(path.join(src, "app/auth-screen.tsx"), "utf8");
    expect(screen).toContain('<div className="strip" aria-hidden="true">');
  });
});

describe("navigation", () => {
  it("links only to pages that exist", () => {
    expect(NAV.map((item) => item.label)).toEqual(["Overview", "Invoices", "Reports", "Upload"]);
    for (const item of NAV) {
      const page = path.join(src, "app/(app)", item.href, "page.tsx");
      expect(existsSync(page), item.href).toBe(true);
    }
  });

  it("marks the current page, including an invoice under Invoices", () => {
    const current = (pathname: string) => navLinks(pathname).filter((link) => link.current).map((link) => link.label);
    expect(current("/")).toEqual(["Overview"]);
    expect(current("/invoices")).toEqual(["Invoices"]);
    expect(current("/invoices/SL-88213")).toEqual(["Invoices"]);
    expect(current("/reports")).toEqual(["Reports"]);
    expect(current("/invoicesx")).toEqual([]);
    expect(current("/passkey")).toEqual([]);
  });
});

describe("reports page", () => {
  const reportRows = [
    { reportNumber: "TMR-2026-007", issuedOn: "2026-11-30", totalAmount: "1550.00", currency: "USD" },
    { reportNumber: "TMR-2026-006", issuedOn: "2026-11-25", totalAmount: "2800.00", currency: "USD" },
  ];

  it("has no Status column", () => {
    const page = html(createElement(ReportListView, { rows: reportRows }));
    const headers = [...page.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(headers).toEqual(["Report", "Total disputable", "Download"]);
    expect(page).not.toContain("Published");
  });

  it("links both downloads to the existing route for each report", () => {
    const page = html(createElement(ReportListView, { rows: reportRows }));
    for (const row of reportRows) {
      for (const format of ["pdf", "csv"] as const) {
        expect(page).toContain(`href="${reportHref(row.reportNumber, format).replaceAll("&", "&amp;")}"`);
        expect(page).toContain(`aria-label="Download ${format.toUpperCase()} of ${row.reportNumber}"`);
      }
    }
    expect(page).toContain("$1,550.00");
    expect(page).toContain("Nov 30, 2026");
  });

  it("says so when there are none", () => {
    const page = html(createElement(ReportListView, { rows: [] }));
    expect(page).toContain("No reports yet.");
    expect(page).not.toContain("<table");
  });
});

describe("invoice pages", () => {
  it("lists invoices with an encoded link, the date and the drawn status words", () => {
    const page = html(createElement(InvoiceListView, { rows, total: 4, search: "", status: null }));
    expect(page).toContain('href="/invoices/T%2F409%2012"');
    expect(page).toContain("Feb 25, 2026");
    expect(page).toContain("Findings · $950.00");
    expect(page).toContain("Passed");
    expect(page).toContain("Invoices · 4");
  });

  it("filters by status with plain links in the table header, keeping the search, with no Apply button", () => {
    const page = html(createElement(InvoiceListView, { rows, total: 4, search: "SL 1", status: "Checked" }));
    expect(page).not.toContain("Apply");
    expect(page).not.toContain('type="radio"');
    expect(page).toMatch(/<section class="tableCard"><div class="tableCardHead"><nav class="segmentLinks" aria-label="Status">/);
    for (const [label, href] of [
      ["Any status", "/invoices?q=SL+1"],
      ["Received", "/invoices?q=SL+1&amp;status=Received"],
      ["Being checked", "/invoices?q=SL+1&amp;status=Being+checked"],
      ["Checked", "/invoices?q=SL+1&amp;status=Checked"],
    ]) {
      expect(page).toContain(`href="${href}"`);
      expect(page).toContain(`>${label}</a>`);
    }
    expect(page).toMatch(/aria-current="page">Checked<\/a>/);
    expect([...page.matchAll(/aria-current="page"/g)]).toHaveLength(1);
    expect(invoicesHref("", null)).toBe("/invoices");
  });

  it("searches from the title row with a GET form that keeps the status filter", () => {
    const page = html(createElement(InvoiceListView, { rows, total: 4, search: "SL", status: "Being checked" }));
    expect(page).toMatch(/<div class="pageTitleActions"><form class="search-form" role="search" action="\/invoices" method="get">/);
    expect(page).toMatch(/name="q"[^>]*value="SL"|value="SL"[^>]*name="q"/);
    expect(page).toContain('<input type="hidden" name="status" value="Being checked"/>');
    expect(page).toContain('type="submit"');
  });

  it("calls a checked invoice with zero or no amount Passed, in the good tone, and one above zero Findings", () => {
    const checked = (disputable: string | null): InvoiceRow => ({ invoiceNumber: "X-1", invoiceDate: null, currency: "USD", status: "Checked", disputable });
    expect(invoiceStatus(checked("0.00"))).toEqual({ label: "Passed", tone: "good" });
    expect(invoiceStatus(checked("0"))).toEqual({ label: "Passed", tone: "good" });
    expect(invoiceStatus(checked(null))).toEqual({ label: "Passed", tone: "good" });
    expect(invoiceStatus(checked("500.00"))).toEqual({ label: "Findings · $500.00", tone: "warn" });
    expect(invoiceStatus(checked("0.01"))).toEqual({ label: "Findings · $0.01", tone: "warn" });
    expect(invoiceStatus(checked("-5.00"))).toEqual({ label: "Checked", tone: "neutral" });
    expect(rows.map((row) => invoiceStatus(row).tone)).toEqual(["warn", "good", "neutral", "neutral"]);
    expect(rows.map((row) => invoiceStatus(row).label)).toEqual(["Findings · $950.00", "Passed", "Being checked", "Received"]);
  });

  it("shows Passed and no amount on a checked invoice with 0.00 disputable", () => {
    const page = html(
      createElement(InvoiceDetailView, {
        detail: { invoice: { invoiceNumber: "Z-1", invoiceDate: "2026-02-25", currency: "USD", status: "Checked", disputable: "0.00" }, reviewing: false, findings: [] },
      }),
    );
    expect(page).toContain("dotGood");
    expect(page).toContain("Passed");
    expect(page).not.toContain("disputable");
    expect(page).not.toContain("dotBad");
    expect(page).not.toContain("dotWarn");
  });

  it("shows progress: earlier steps done, the invoice's step current, the last step done when checked", () => {
    const states = (status: InvoiceRow["status"]) => progress(status).map((step) => step.state);
    expect(states("Received")).toEqual(["current", "todo", "todo"]);
    expect(states("Being checked")).toEqual(["done", "current", "todo"]);
    expect(states("Checked")).toEqual(["done", "done", "done"]);
  });

  it("shows the findings and the disputable total on a checked invoice", () => {
    const first = rows[0];
    if (first === undefined) throw new Error("fixture");
    const page = html(createElement(InvoiceDetailView, {
      detail: { invoice: first, reviewing: false, findings: [{ title: "Charged during free time", plainText: "Two days inside free time." }] },
    }));
    expect(page).toContain("$950.00 disputable");
    expect(page).toContain("Findings · $950.00");
    expect(page).toContain("Charged during free time");
    expect(page).toContain("Two days inside free time.");
    expect(page).toContain('aria-label="Invoice progress"');
  });

  it("shows the reviewing notice and no findings while an invoice is being checked", () => {
    const third = rows[2];
    if (third === undefined) throw new Error("fixture");
    const page = html(createElement(InvoiceDetailView, { detail: { invoice: third, reviewing: true, findings: [] } }));
    expect(page).toContain("We&#x27;re reviewing this invoice.");
    expect(page).not.toContain("What we found");
  });
});

describe("overview", () => {
  it("shows the three counts and the recent invoices", () => {
    const page = html(createElement(HomeView, {
      model: { displayName: "Harbor Home Goods", received: 4, checking: 1, disputableLabel: "$950.00", disputableNote: "across 1 invoice", recent: rows },
    }));
    expect(page).toContain("Overview · Harbor Home Goods");
    for (const label of ["Invoices received", "Being checked", "Disputable"]) expect(page).toContain(label);
    expect(page).toContain("$950.00");
    expect(page).toContain('href="/invoices/SL-88213"');
    expect(page).toContain("Findings · $950.00");
    expect(page).toContain("Passed");
  });
});

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (/\.(ts|tsx|css)$/.test(entry)) found.push(full);
  }
  return found;
}
