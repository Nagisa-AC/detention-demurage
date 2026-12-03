import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { reportHref, reportPageHref, reportViewHref } from "./reports";
import { arrowStep, pageUrl, parsePage, scaleFor, stepPage, stepZoom } from "./viewer";

vi.mock("./report-viewer", async (actual) => ({
  ...(await actual<typeof import("./report-viewer")>()),
  ReportViewer: ({ reportNumber }: { reportNumber: string }) => createElement("div", { "data-viewer": reportNumber }),
}));

const { PageControls } = await import("./report-viewer");
const { DetailNav, InvoiceDetailView, MissingInvoice, MissingReport, ReportDetailView, ReportListView } = await import("./views");

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

function html(node: ReactElement): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

const report = { reportNumber: "TMR-2026-007", issuedOn: "2026-11-30", totalAmount: "1550.00", currency: "USD" };

/** The buttons in rendered markup, in order, with whether each is disabled. */
function buttons(markup: string): { text: string; disabled: boolean }[] {
  return [...markup.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((match) => ({
    text: match[2] ?? "",
    disabled: /\sdisabled=""/.test(match[1] ?? ""),
  }));
}

describe("report viewer pages", () => {
  it("moves one page with Next and Previous and stops at the ends", () => {
    expect(stepPage(1, 1, 6)).toBe(2);
    expect(stepPage(2, 1, 6)).toBe(3);
    expect(stepPage(3, -1, 6)).toBe(2);
    expect(stepPage(1, -1, 6)).toBe(1);
    expect(stepPage(6, 1, 6)).toBe(6);
    expect(stepPage(1, 1, 1)).toBe(1);
  });

  it("turns Previous off on page 1 and Next off on the last page, with the count between them", () => {
    const at = (page: number, pageCount: number | null) => html(createElement(PageControls, { page, pageCount, onPage: () => undefined }));
    expect(buttons(at(1, 6))).toEqual([
      { text: "← Previous", disabled: true },
      { text: "Next →", disabled: false },
    ]);
    expect(at(2, 6)).toContain("Page 2 of 6");
    expect(buttons(at(2, 6)).map((button) => button.disabled)).toEqual([false, false]);
    expect(buttons(at(6, 6)).map((button) => button.disabled)).toEqual([false, true]);
    expect(buttons(at(1, 1)).map((button) => button.disabled)).toEqual([true, true]);
    // While the PDF loads there is no count yet, and neither button moves.
    expect(at(1, null)).toContain("Loading…");
    expect(buttons(at(1, null)).map((button) => button.disabled)).toEqual([true, true]);
  });

  it("keeps ?page= on refresh, and sends out-of-range or malformed values to page 1", () => {
    expect(pageUrl("/reports/TMR-2026-007", 3)).toBe("/reports/TMR-2026-007?page=3");
    // A refresh reads the same value back.
    expect(parsePage("3", 6)).toBe(3);
    expect(parsePage("6", 6)).toBe(6);
    // Before the PDF has loaded the page is kept, so a refresh does not jump back to page 1.
    expect(parsePage("5", null)).toBe(5);
    for (const raw of [null, undefined, "", "0", "-2", "7", "99", "2.5", "two", "02", " 2", "1e2"]) {
      expect(parsePage(raw, 6), String(raw)).toBe(1);
    }
  });

  it("moves with the left and right arrow keys, but not with a modifier or inside a text field", () => {
    const key = (name: string, extra: Partial<Parameters<typeof arrowStep>[0]> = {}) =>
      arrowStep({ key: name, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, target: { tagName: "BODY" }, ...extra });
    expect(key("ArrowLeft")).toBe(-1);
    expect(key("ArrowRight")).toBe(1);
    expect(key("ArrowUp")).toBe(0);
    expect(key("ArrowRight", { metaKey: true })).toBe(0);
    expect(key("ArrowLeft", { altKey: true })).toBe(0);
    expect(key("ArrowRight", { target: { tagName: "INPUT" } })).toBe(0);
    expect(key("ArrowRight", { target: { tagName: "DIV", isContentEditable: true } })).toBe(0);
    expect(key("ArrowRight", { target: { tagName: "BUTTON" } })).toBe(1);
  });

  it("fits the page to the card's width by default, and steps zoom in and out", () => {
    expect(scaleFor("fit", 612, 918)).toBe(1.5);
    expect(scaleFor("fit", 612, 306)).toBe(0.5);
    expect(scaleFor(125, 612, 918)).toBe(1.25);
    expect(stepZoom(100, 1)).toBe(125);
    expect(stepZoom(100, -1)).toBe(75);
    expect(stepZoom(88, 1)).toBe(100);
    expect(stepZoom(88, -1)).toBe(75);
    expect(stepZoom(300, 1)).toBe(300);
    expect(stepZoom(50, -1)).toBe(50);
  });

  it("draws only the current page with pdfjs from the inline route, never the browser's viewer", () => {
    const viewer = readFileSync(path.join(src, "report-viewer.tsx"), "utf8");
    expect(viewer).toContain('import("pdfjs-dist")');
    expect(viewer).toContain("reportViewHref(reportNumber)");
    expect(viewer).not.toMatch(/<iframe|<embed|<object/);
    expect(viewer.match(/<canvas/g)?.length).toBe(1);
    expect(reportViewHref("TMR-2026-007")).toBe("/api/reports/TMR-2026-007?format=pdf&view=1");
  });
});

describe("report page", () => {
  it("shows the number, date and total disputable, with Download PDF and Download CSV", () => {
    const page = html(createElement(ReportDetailView, { report }));
    expect(page).toContain("TMR-2026-007");
    expect(page).toContain("Report · Nov 30, 2026");
    expect(page).toContain("$1,550.00</span> disputable");
    expect(page).toContain(`href="${reportHref("TMR-2026-007", "pdf")}"`.replaceAll("&", "&amp;"));
    expect(page).toContain(`href="${reportHref("TMR-2026-007", "csv")}"`.replaceAll("&", "&amp;"));
    expect(page).toContain(">Download PDF<");
    expect(page).toContain(">Download CSV<");
    expect(page).toContain('data-viewer="TMR-2026-007"');
  });

  it("opens each row on Reports at its own page", () => {
    const page = html(createElement(ReportListView, { rows: [report, { ...report, reportNumber: "TMR-2026-006" }] }));
    expect(reportPageHref("TMR-2026-007")).toBe("/reports/TMR-2026-007");
    expect(page).toContain('href="/reports/TMR-2026-007"');
    expect(page).toContain('href="/reports/TMR-2026-006"');
  });
});

describe("back links", () => {
  /** The back link and breadcrumb links, in order. */
  const links = (markup: string) => [...markup.matchAll(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((match) => [match[1], match[2]?.replace(/<[^>]+>/g, "")]);

  it("points invoice detail back to the invoices list, with the breadcrumb, and drops the old button", () => {
    const page = html(
      createElement(InvoiceDetailView, {
        detail: { invoice: { invoiceNumber: "SYN-1005", invoiceDate: "2026-02-25", currency: "USD", status: "Received", disputable: null }, reviewing: false, findings: [] },
      }),
    );
    expect(links(page)).toEqual([
      ["/invoices", "← All invoices"],
      ["/invoices", "Invoices"],
    ]);
    expect(page).toContain('aria-label="Breadcrumb"');
    expect(page).toContain('aria-current="page"><span class="crumb-code">SYN-1005</span>');
    // The back link comes before the title.
    expect(page.indexOf("All invoices")).toBeLessThan(page.indexOf("<h1"));
    expect(page).not.toContain("buttonLink");
  });

  it("points the report page back to the reports list", () => {
    const page = html(createElement(ReportDetailView, { report }));
    expect(links(page).slice(0, 2)).toEqual([
      ["/reports", "← All reports"],
      ["/reports", "Reports"],
    ]);
    expect(page).toContain('aria-current="page"><span class="crumb-code">TMR-2026-007</span>');
    expect(page.indexOf("All reports")).toBeLessThan(page.indexOf("<h1"));
  });

  it("keeps the back link on the missing pages", () => {
    expect(links(html(createElement(MissingInvoice)))).toEqual([
      ["/invoices", "← All invoices"],
      ["/invoices", "Invoices"],
    ]);
    expect(links(html(createElement(MissingReport)))).toEqual([
      ["/reports", "← All reports"],
      ["/reports", "Reports"],
    ]);
    expect(html(createElement(DetailNav, { list: "reports", current: null }))).not.toContain("aria-current");
  });
});
