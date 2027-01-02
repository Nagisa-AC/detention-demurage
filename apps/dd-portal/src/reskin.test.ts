import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { themeCss, themes, workspace, workspaceCss } from "ui";
import { describe, expect, it } from "vitest";
import type { DisputePackageList, DisputePackageSummary, InvoiceOpenMoney, PortalOverview } from "portal";
import { InvoiceList } from "./invoice-list";
import { InvoiceDetailView } from "./invoice-view";
import { approvalsOf, findingValues, PACKAGE_LIMIT, TASK_LIMIT, type Approvals, type FindingRow, type InvoiceDetail, type InvoiceRow, type OverviewModel } from "./model";
import { OverviewView } from "./overview-view";
import { easternYear, formatListDate, formatRange, greetingAt, invoiceStatus, matchesStatus, searchContainers, searchInvoices, searchKey, type ContainerCard, type MayNotOwe } from "./records";
import { reportHref } from "./reports";
import { SearchResults } from "./search-results";
import { isWorkspacePath, NAV, navLinks, Shell } from "./shell";
import { AccountError, LoadError, Loading, MissingRecord } from "./state-views";
import { ReportListView } from "./views";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

/** Static markup with CSS module hashes removed. */
function html(node: ReactElement): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

const base: InvoiceRow = {
  id: "5f0c2a8e-1b7d-4c39-9a51-0d6f3e2b7c11",
  invoiceNumber: "SL-88213",
  receivedOn: "2026-02-25",
  currency: "USD",
  status: "Validated",
  recovered: [],
  approved: true,
  invoiceDate: "2026-02-25",
  fromName: "Sample Line",
  fromGroup: "carrier",
  container: "SLLU0000048",
  containerKey: "SLLU0000048",
  billed: "2050.00",
  chargedFrom: "2026-02-13",
  chargedTo: "2026-02-20",
  asideReason: null,
  needsContract: false,
  contractOnly: false,
  mayNotOwe: { kind: "amount", amount: "500.00", currency: "USD" },
};

const unapproved = { approved: false, invoiceDate: null, fromName: null, fromGroup: null, container: null, containerKey: null, billed: null, chargedFrom: null, chargedTo: null } as const;

const rows: InvoiceRow[] = [
  base,
  { ...base, id: "6a1d3b9f-2c8e-4d4a-8b62-1e7a4f3c8d22", invoiceNumber: "T/409 12", status: "No issues found", fromName: "PNCT", fromGroup: "terminal", billed: "450.00", mayNotOwe: { kind: "none" } },
  { ...base, ...unapproved, id: "7b2e4c0a-3d9f-4e5b-9c73-2f8b5a4d9e33", invoiceNumber: "CB-55102", receivedOn: "2026-11-19", status: "Being checked", mayNotOwe: { kind: "unknown" } },
  {
    ...base,
    id: "8c3f5d1b-4e0a-4f6c-8d84-3a9c6b5e0f44",
    invoiceNumber: "NB-30911",
    status: "Partially recovered",
    recovered: [{ currency: "USD", amount: "40.00" }],
    mayNotOwe: { kind: "answered" },
  },
];

const finding = (status: string, values: Partial<FindingRow> = {}): FindingRow => ({
  title: "Free time",
  reason: "Feb 13–14 billed inside free time",
  page: 2,
  status,
  amount: "500.00",
  amountNote: null,
  currency: "USD",
  recovered: [],
  value: { kind: "none" },
  ...values,
});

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

  it("keep the container tabs on one line on phones, and let a timeline date with its year wrap", () => {
    const css = readFileSync(path.join(src, "app/workspace.css"), "utf8");
    // Three tabs share the row on a phone: no two-column grid, and each tab may grow but not shrink below its text.
    expect(css).toContain(".w-tabs a { flex: 1 0 auto; padding: 0.68rem 0.45rem;");
    expect(css).not.toMatch(/\.w-tabs \{[^}]*grid-template-columns/);
    // A date range with a year is wider than its column on a phone. It wraps instead of running under the dot.
    const date = /\.w-timeline li > span \{([^}]*)\}/.exec(css)?.[1] ?? "nowrap";
    expect(date).not.toContain("nowrap");
  });

  it("draw the workspace only from the workspace variables the kit defines", () => {
    const css = readFileSync(path.join(src, "app/workspace.css"), "utf8");
    const defined = [...workspaceCss(":root", workspace).matchAll(/(--ws-[a-z0-9-]+):/g)].map((match) => match[1] ?? "");
    // --w-pad and --w-gap are spacing set in the same file, never a color.
    const known = new Set<string>([...defined, "--tm-font-sans", "--tm-font-serif", "--w-pad", "--w-gap"]);
    const used = [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1] ?? "");
    expect(used.length).toBeGreaterThan(100);
    expect([...new Set(used.filter((name) => !known.has(name)))]).toEqual([]);
    expect(css).not.toMatch(/(?<![-\w])(white|black)(?![-\w])/);
    const layout = readFileSync(path.join(src, "app/layout.tsx"), "utf8");
    expect(layout).toContain('workspaceCss(":root", workspace)');
    expect(layout).toContain(`workspaceCss('html[data-theme="dark"]', workspaceDark)`);
    expect(layout).toContain('import "./workspace.css";');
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
    expect(NAV.map((item) => item.label)).toEqual(["Overview", "Containers", "Invoices", "Disputes", "Reports"]);
    for (const item of [...NAV, { href: "/upload" }, { href: "/account" }]) {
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
    expect(current("/containers/SLLU0000048")).toEqual(["Containers"]);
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

describe("invoice list", () => {
  it("lists invoices by id with the approved columns, and filters in the browser, not the address", () => {
    const page = html(createElement(InvoiceList, { rows, year: 2026 }));
    expect(page).toContain(`href="/invoices/${base.id}"`);
    expect(page).not.toContain('href="/invoices/SL-88213"');
    const headers = [...page.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(headers).toEqual(["Invoice", "Container", "Status", "Received", "Billed", "May not owe"]);
    expect(page).toContain("<b>Sample Line</b><small>SL-88213</small>");
    expect(page).toContain("Feb 25");
    expect(page).toContain("$2,050");
    for (const label of ["May not owe", "No issues found", "Being checked", "Partly recovered"]) expect(page).toContain(`>${label}</span>`);
    expect(page).toContain("4 invoices");
    // Two selects and a search box. Nothing is a link or a form that would put a number in the address.
    expect([...page.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((match) => match[1])).toEqual([
      "All billers",
      "Carrier",
      "Terminal",
      "Trucker",
      "All invoices",
      "With findings",
      "No issues found",
      "In progress",
    ]);
    expect(page).not.toContain("<form");
    expect(page).not.toContain("?q=");
    for (const file of ["app/(app)/invoices/page.tsx", "app/(app)/containers/page.tsx"]) {
      expect(readFileSync(path.join(src, file), "utf8"), file).not.toContain("searchParams");
    }
  });

  it("links a container only when it has a page, and shows nothing read from an invoice until it is approved", () => {
    const page = html(createElement(InvoiceList, { rows: [base, { ...base, id: "x", containerKey: null }, rows[2] ?? base], year: 2026 }));
    expect(page.split('href="/containers/SLLU0000048"').length - 1).toBe(1);
    expect(page).toContain('<span class="w-mono">SLLU0000048</span>');
    const waiting = html(createElement(InvoiceList, { rows: [rows[2] ?? base], year: 2026 }));
    expect(waiting).not.toContain("SLLU0000048");
    expect(waiting).not.toContain("$");
    expect(waiting).toContain("Being checked");
    expect(waiting).toContain("<small>Awaiting review</small>");
    expect(waiting).toContain("Unknown");
  });

  it("says what may not be owed in the approved words, and never as savings", () => {
    const cell = (mayNotOwe: MayNotOwe) => {
      const page = html(createElement(InvoiceList, { rows: [{ ...base, mayNotOwe }], year: 2026 }));
      return /<td class="w-num w-potential"><span class="w-mobile-label">May not owe <\/span>(.*?)<\/td>/.exec(page)?.[1];
    };
    expect(cell({ kind: "amount", amount: "300.00", currency: "USD" })).toBe('<strong class="w-red">$300</strong>');
    expect(cell({ kind: "amount", amount: "300.50", currency: "EUR" })).toBe('<strong class="w-red">EUR 300.50</strong>');
    expect(cell({ kind: "none" })).toBe("None");
    expect(cell({ kind: "excluded" })).toBe("Excluded");
    expect(cell({ kind: "unknown" })).toBe("Unknown");
    // No amount was worked out (not pursued, replaced, not checked to the end): that is not an unknown amount.
    expect(cell({ kind: "not_assessed" })).toBe("Not assessed");
    expect(cell({ kind: "no_amount" })).toBe("No amount available");
    expect(cell({ kind: "answered" })).toBe('<span aria-hidden="true">—</span><span class="w-sr">No open amount to dispute</span>');
    const page = html(createElement(InvoiceList, { rows: [base], year: 2026 }));
    expect(page).not.toMatch(/Money back|credit|lower bill|Recovered/);
  });

  it("uses the approved status words, and No issues found only when every check finished and found nothing", () => {
    const status = (value: string, extra: Partial<InvoiceRow> = {}) => invoiceStatus({ ...base, status: value, ...extra });
    expect(status("Validated")).toEqual({ label: "May not owe", tone: "gold" });
    expect(status("Under dispute")).toEqual({ label: "With the carrier", tone: "blue" });
    expect(status("Accepted")).toEqual({ label: "Agreed, awaiting proof", tone: "blue" });
    expect(status("Partially recovered")).toEqual({ label: "Partly recovered", tone: "teal" });
    // The data doesn't say whether it was a refund, a credit or a lower bill, so it is "Confirmed savings".
    expect(status("Recovered")).toEqual({ label: "Confirmed savings", tone: "teal" });
    expect(status("Carrier declined").tone).toBe("rust");
    expect(status("No issues found", { mayNotOwe: { kind: "none" } })).toEqual({ label: "No issues found", tone: "" });
    // Only contract checks run on a trucker or chassis bill, so a clean one says so.
    expect(status("No issues found", { mayNotOwe: { kind: "none" }, contractOnly: true })).toEqual({ label: "No contract issues found", tone: "" });
    // Staff recording a finding as ready is not anyone approving a dispute email.
    expect(status("Approved")).toEqual({ label: "Dispute being prepared", tone: "blue" });
    // The database says No issues found but the money calculation can't agree (checks are stale): not a correct bill yet.
    expect(status("No issues found", { mayNotOwe: { kind: "unknown" } })).toEqual({ label: "Being checked", tone: "blue" });
    expect(status("Checked", { mayNotOwe: { kind: "none" } }).label).toBe("Checked");
    expect(status("Not pursued", { mayNotOwe: { kind: "none" } }).label).toBe("Not pursued");
    expect(matchesStatus({ ...base, status: "No issues found", mayNotOwe: { kind: "unknown" } }, "correct")).toBe(false);
    expect(matchesStatus({ ...base, status: "No issues found", mayNotOwe: { kind: "none" } }, "correct")).toBe(true);
    expect(matchesStatus({ ...base, status: "Under dispute" }, "findings")).toBe(true);
    expect(matchesStatus({ ...base, status: "No issues found", mayNotOwe: { kind: "none" }, contractOnly: true }, "correct")).toBe(true);
    expect(matchesStatus({ ...base, status: "Received" }, "in-progress")).toBe(true);
    // "In progress" is every invoice the list shows as Being checked, whatever the database calls it.
    const stale: InvoiceRow = { ...base, status: "No issues found", mayNotOwe: { kind: "not_assessed" } };
    expect(invoiceStatus(stale).label).toBe("Being checked");
    expect(matchesStatus(stale, "in-progress")).toBe(true);
    expect(matchesStatus({ ...base, status: "Being checked" }, "in-progress")).toBe(true);
    expect(matchesStatus({ ...base, status: "Validated" }, "in-progress")).toBe(false);
    const everyRow: InvoiceRow[] = [stale, base, { ...base, status: "Being checked" }, { ...base, status: "Received" }, { ...base, status: "Checked" }];
    for (const row of everyRow) expect(matchesStatus(row, "in-progress"), row.status).toBe(invoiceStatus(row).label === "Being checked" || row.status === "Received");
  });

  it("adds the missing contract to Checked only, in the list and on the invoice page", () => {
    const label = "Checked · Contract missing";
    expect(invoiceStatus({ ...base, status: "Checked", needsContract: true })).toEqual({ label, tone: "gold" });
    expect(invoiceStatus({ ...base, status: "Checked", needsContract: false }).label).toBe("Checked");
    expect(invoiceStatus({ ...base, status: "No issues found", needsContract: true, mayNotOwe: { kind: "none" } }).label).toBe("No issues found");
    expect(invoiceStatus({ ...base, status: "Being checked", needsContract: true }).label).toBe("Being checked");
    const checked: InvoiceRow = { ...base, status: "Checked", needsContract: true, mayNotOwe: { kind: "unknown" } };
    expect(html(createElement(InvoiceList, { rows: [checked], year: 2026 }))).toContain(label);
    const detail = html(createElement(InvoiceDetailView, { detail: { invoice: checked, findings: [], together: [] } }));
    expect(detail).toContain(label);
    expect(detail).toContain("We checked the bill, but we need your contract to verify how many days were free.");
    expect(html(createElement(InvoiceList, { rows: [{ ...checked, needsContract: false }], year: 2026 }))).not.toContain("Contract");
  });

  it("starts empty with an upload link, and offers to clear the filters when nothing matches", () => {
    const page = html(createElement(InvoiceList, { rows: [], year: 2026 }));
    expect(page).toContain("<h2>No invoices yet</h2><p>Send a PDF to get started.</p>");
    expect(page).toContain('<a class="w-btn" href="/upload">Upload invoices</a>');
    expect(page).not.toContain("<table");
    expect(page).not.toContain("“May not owe” shows");
  });

  it("shows 15 at a time with Previous and Next", () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ ...base, id: `id-${index}`, invoiceNumber: `N-${index}` }));
    const page = html(createElement(InvoiceList, { rows: many, year: 2026 }));
    expect(page.split("<tr>").length - 1).toBe(16);
    expect(page).toContain("1–15 of 40 invoices");
    expect(page).toMatch(/<button type="button" class="w-btn" disabled="">Previous<\/button>/);
    expect(page).toContain(">Next</button>");
  });
});

describe("invoice page", () => {
  const open = (amount: string | null): InvoiceOpenMoney["validated"] => (amount === null ? { kind: "unknown" } : { kind: "counted", amount, currency: "USD" });
  const detailOf = (invoice: InvoiceRow, findings: FindingRow[], money: Partial<InvoiceOpenMoney> = {}) =>
    ({ invoice, ...findingValues(findings, { mayNotOwe: invoice.mayNotOwe, validated: null, dispute: null, ...money }) }) satisfies InvoiceDetail;
  const view = (detail: InvoiceDetail) => html(createElement(InvoiceDetailView, { detail }));

  it("shows the approved summary, the facts read from the invoice, and one finding with its counted amount", () => {
    const page = view(detailOf(base, [finding("Validated")], { validated: open("500.00") }));
    expect(page).toContain('<a class="w-text w-back" href="/invoices">All invoices</a>');
    expect(page.indexOf("All invoices")).toBeLessThan(page.indexOf("<h1"));
    expect(page).toContain('<p class="w-eyebrow">Invoice</p><h1>SL-88213</h1><p class="w-hint">Sample Line · Carrier</p>');
    expect(page).toContain("We found charges to question. No recovery has been confirmed.");
    for (const [label, value] of [
      ["Billed", "$2,050"],
      ["Issued", "Feb 25, 2026"],
      ["Charged dates", "Feb 13–20, 2026"],
      ["Received", "Feb 25, 2026"],
    ]) {
      expect(page).toContain(`<dt>${label}</dt><dd>${value}</dd>`);
    }
    expect(page).toContain('href="/containers/SLLU0000048"');
    expect(page).toContain("<h2>What we found</h2><span>Page 2</span>");
    expect(page).toContain("<h3>Free time</h3><p>Feb 13–14 billed inside free time</p>");
    expect(page).toContain('<b class="w-red">$500</b>');
    // One badge at the top: the finding stands where the invoice does.
    expect(page.split("w-badge").length - 1).toBe(1);
    expect(page).not.toMatch(/Rule R3|Download PDF|Invoice progress/);
  });

  it("never adds findings that share a day: it prints the invoice's counted amount once", () => {
    const overlap = detailOf(base, [finding("Validated", { amount: "300.00" }), finding("Validated", { title: "Billed twice", amount: "40.00" })], { validated: open("300.00") });
    expect(overlap.findings.map((item) => item.value)).toEqual([{ kind: "none" }, { kind: "none" }]);
    expect(overlap.together).toEqual([{ kind: "amount", amount: "300.00", currency: "USD" }]);
    const page = view(overlap);
    expect(page).toContain("Each day counts once. Together these findings come to <b>$300</b>.");
    expect(page).not.toContain("$340");
    expect(page).not.toContain("$40");
    expect(page.split("$300").length - 1).toBe(1);

    // No shared day: the findings add up to exactly what the invoice counts, so each shows its own.
    const apart = detailOf(base, [finding("Validated", { amount: "500.00" }), finding("Validated", { title: "Billed twice", amount: "500.00" })], { validated: open("1000.00") });
    expect(apart.findings.map((item) => item.value)).toEqual([
      { kind: "amount", amount: "500.00", currency: "USD" },
      { kind: "amount", amount: "500.00", currency: "USD" },
    ]);
    expect(apart.together).toEqual([]);
    expect(view(apart)).not.toContain("$1,000");
  });

  it("says Amount unknown when nothing is proven, for one finding and for several", () => {
    const one = detailOf(base, [finding("Validated", { amount: null, amountNote: "being_reviewed" })], { validated: open(null) });
    expect(one.findings[0]?.value).toEqual({ kind: "unknown" });
    expect(view(one)).toContain('<b class="w-red">Amount unknown</b>');
    const several = detailOf(base, [finding("Validated"), finding("Approved")], { validated: open(null) });
    expect(several.findings.map((item) => item.value.kind)).toEqual(["none", "none"]);
    const page = view(several);
    expect(page).toContain("Each day counts once. The amount for these findings together is unknown.");
    // The only dollar figure is what the invoice billed.
    expect(page.split("$").length - 1).toBe(1);
    // A finding in another currency than the invoice's counted amount is never printed beside it.
    const mixed = detailOf(base, [finding("Validated", { currency: "EUR" }), finding("Validated")], { validated: open("1000.00") });
    expect(mixed.findings.map((item) => item.value.kind)).toEqual(["none", "none"]);
  });

  it("keeps findings not sent yet apart from those with the carrier, and never adds the two", () => {
    const both = detailOf({ ...base, status: "Under dispute", mayNotOwe: { kind: "unknown" } }, [finding("Validated", { amount: "120.00" }), finding("Under dispute", { amount: "200.00" })], {
      validated: open("120.00"),
      dispute: open("200.00"),
    });
    expect(both.findings.map((item) => item.value)).toEqual([
      { kind: "amount", amount: "120.00", currency: "USD" },
      { kind: "amount", amount: "200.00", currency: "USD" },
    ]);
    const page = view(both);
    expect(page).not.toContain("$320");
    expect(page).toContain(">May not owe</span>");
    expect(page.split(">With the carrier</span>").length - 1).toBe(2);
  });

  it("calls money savings only once proof is in, and says Confirmed savings, not the kind", () => {
    const saved = { ...base, status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }], mayNotOwe: { kind: "answered" } } satisfies InvoiceRow;
    const page = view(detailOf(saved, [finding("Recovered", { amount: "90.00", recovered: [{ currency: "USD", amount: "90.00" }] })]));
    expect(page).toContain(">Confirmed savings</span>");
    expect(page).toContain("$90 in confirmed savings. Only refunds, credits or reductions backed by proof count here.");
    expect(page).toContain('<b class="w-green">$90 confirmed</b>');
    const partial = { ...saved, status: "Partially recovered", recovered: [{ currency: "USD", amount: "40.00" }] } satisfies InvoiceRow;
    const partly = view(detailOf(partial, [finding("Partially recovered", { amount: "90.00", recovered: [{ currency: "USD", amount: "40.00" }] })]));
    // The carrier agreed to $90, so the rest of that is outstanding. Nothing else is ever called outstanding.
    expect(partly).toContain("$40 of the $90 the carrier agreed to is confirmed. The rest is still outstanding.");
    const noAgreement = view(detailOf(partial, [finding("Partially recovered", { amount: null, recovered: [{ currency: "USD", amount: "40.00" }] })]));
    expect(noAgreement).toContain("$40 is confirmed so far.");
    expect(noAgreement).not.toMatch(/outstanding|The rest/);
    // Two findings: no single agreed amount, so no remainder is promised.
    const two = view(
      detailOf(partial, [
        finding("Partially recovered", { amount: "90.00", recovered: [{ currency: "USD", amount: "40.00" }] }),
        finding("Carrier declined", { amount: null }),
      ]),
    );
    expect(two).toContain("$40 is confirmed so far.");
    expect(two).not.toMatch(/outstanding|The rest/);
    expect(view(detailOf({ ...partial, recovered: [] }, [finding("Partially recovered", { amount: null })]))).not.toMatch(/outstanding|The rest/);
    expect(partly).toContain('<b class="w-green">$40 confirmed</b>');
    const agreed = view(detailOf({ ...saved, status: "Accepted", recovered: [] }, [finding("Accepted", { amount: "90.00" })]));
    expect(agreed).toContain("The carrier agreed to $90. It won’t count as savings until we have proof.");
    expect(agreed).not.toContain("w-green");
    const refused = view(detailOf({ ...saved, status: "Carrier declined", recovered: [] }, [finding("Carrier declined", { amount: null })]));
    expect(refused).toContain("The carrier said no. No savings have been confirmed.");
    expect(refused.split("$").length - 1).toBe(1);
    // Still open: red, and nowhere called savings, money back, a credit or a lower bill.
    const openPage = view(detailOf(base, [finding("Validated")], { validated: open("500.00") }));
    expect(openPage).not.toMatch(/savings|Money back|credit|lower bill|w-green/);
  });

  it("never describes an approval as the customer's own", () => {
    // Staff can record an authorization for the customer (approval_source), so the words stay neutral.
    // The database's Approved is staff recording the finding as ready. Nobody has approved a dispute email by then.
    const page = view(detailOf({ ...base, status: "Approved" }, [finding("Approved")], { validated: open("500.00") }));
    expect(page).toContain('<span class="w-badge w-blue">Dispute being prepared</span>');
    expect(page).toContain("We’re preparing a dispute for this invoice. Nothing is sent to the carrier without an approver’s OK.");
    expect(page).not.toMatch(/You (approved|authorized)|gave the OK|>Approved<|has approved|was approved|hasn’t sent the email/);
    // Nothing under the portal's pages says an approver gave the OK any more.
    for (const file of ["invoice-view.tsx", "records.ts", "records-view.tsx", "overview-view.tsx", "containers-view.tsx", "model.ts"]) {
      expect(readFileSync(path.join(src, file), "utf8"), file).not.toContain("gave the OK");
    }
  });

  it("leaves out what was read from an invoice that is not approved", () => {
    const page = view(detailOf(rows[2] ?? base, []));
    expect(page).toContain("We’re checking this invoice. The amounts and carrier details will appear after review.");
    expect(page).toContain('<p class="w-hint">Received Nov 19, 2026</p>');
    expect(page).not.toContain("<dl");
    expect(page).not.toContain("What we found");
    expect(page).not.toContain("$");
  });

  it("shows an invoice we didn't audit as Not audited with its reason, in the list and on its page", () => {
    const aside: InvoiceRow = { ...base, ...unapproved, status: "Not audited", asideReason: "Pages 2 and 3 are unreadable.", containerKey: null, mayNotOwe: { kind: "excluded" } };
    const list = html(createElement(InvoiceList, { rows: [aside], year: 2026 }));
    expect(list).toContain(">Not audited</span>");
    expect(list).toContain("<small>Outside this audit</small>");
    expect(list.split("Excluded").length - 1).toBe(2);
    const page = view(detailOf(aside, []));
    expect(page).toContain("<p>Pages 2 and 3 are unreadable.</p><p>This invoice is excluded from all totals.</p>");
    expect(page).not.toContain("No issues found");
  });

  it("tells a bill with no issues apart from do not pursue, and a contract-only check from a full one", () => {
    const clean = view(detailOf({ ...base, status: "No issues found", mayNotOwe: { kind: "none" } }, []));
    expect(clean).toContain(">No issues found</span>");
    expect(clean).toContain("We checked the charges and found nothing to dispute.");
    const trucker = view(detailOf({ ...base, status: "No issues found", fromGroup: "trucker", contractOnly: true, mayNotOwe: { kind: "none" } }, []));
    expect(trucker).toContain(">No contract issues found</span>");
    expect(trucker).toContain("We ran the contract checks on this bill and found nothing to dispute.");
    for (const markup of [clean, trucker]) expect(markup).not.toContain("Correct bill");
    const refused = view(detailOf({ ...base, status: "Not pursued", mayNotOwe: { kind: "none" } }, []));
    expect(refused).toContain("do-not-pursue list");
    expect(refused).not.toContain("found nothing to dispute");
    expect(refused).not.toContain("No issues found");
  });

  it("writes the year on every date, and both years on a range across New Year", () => {
    const page = view(detailOf({ ...base, invoiceDate: "2026-01-05", chargedFrom: "2025-12-28", chargedTo: "2026-01-03", receivedOn: "2026-01-06" }, []));
    expect(page).toContain("<dt>Charged dates</dt><dd>Dec 28, 2025 – Jan 3, 2026</dd>");
    expect(page).toContain("<dt>Issued</dt><dd>Jan 5, 2026</dd>");
    expect(page).toContain("<dt>Received</dt><dd>Jan 6, 2026</dd>");
    expect(formatRange("2026-11-26", "2026-12-01")).toBe("Nov 26 – Dec 1, 2026");
    expect(formatRange("2026-12-06", "2026-12-11")).toBe("Dec 6–11, 2026");
    expect(formatRange("2026-12-06", null)).toBe("Dec 6, 2026");
  });
});

describe("dates in lists", () => {
  it("shows the year in a list only when it is not the current year in Eastern time", () => {
    expect(formatListDate("2026-02-25", 2026)).toBe("Feb 25");
    expect(formatListDate("2025-12-30", 2026)).toBe("Dec 30, 2025");
    const list = html(createElement(InvoiceList, { rows: [base, { ...base, id: "old", receivedOn: "2025-12-30" }], year: 2026 }));
    expect(list).toContain("Received </span>Feb 25</td>");
    expect(list).toContain("Received </span>Dec 30, 2025</td>");
    // The same rows a year later: both are in a past year and both say so.
    const later = html(createElement(InvoiceList, { rows: [base], year: 2027 }));
    expect(later).toContain("Received </span>Feb 25, 2026</td>");
    // New Year's Eve in New York is still the old year, though it is already January in UTC.
    expect(easternYear(new Date("2027-01-01T03:00:00Z"))).toBe(2026);
    expect(easternYear(new Date("2027-01-01T06:00:00Z"))).toBe(2027);
  });
});

describe("overview", () => {
  const empty: PortalOverview = {
    since: "2026-02-25",
    checking: 0,
    validated: [],
    dispute: [],
    unallocated: { validated: 0, dispute: 0 },
    realized: [],
    accepted: { findings: 0, outstanding: [] },
    billerTypes: [],
  };
  const viewer: Approvals = { approver: false, waiting: [], cutOff: false };
  const model = (values: Partial<OverviewModel> = {}): OverviewModel => ({
    displayName: "Harbor",
    overview: empty,
    billed: { totals: [{ currency: "USD", amount: "4100.00", invoices: 2 }], missing: 0 },
    recent: rows,
    invoices: 4,
    approvals: { approver: true, waiting: [], cutOff: false },
    firstDay: null,
    ...values,
  });
  const view = (values: Partial<OverviewModel> = {}, hour = 9) => html(createElement(OverviewView, { model: model(values), hour, year: 2026 }));
  const metric = (page: string, label: string) => new RegExp(`<dt>${label}</dt><dd class="([^"]*)">([^<]*)</dd><dd>([^<]*)</dd>`).exec(page)?.slice(1);

  it("greets by the time of day with no name", () => {
    expect([0, 11, 12, 17, 18, 23].map(greetingAt)).toEqual(["Good morning", "Good morning", "Good afternoon", "Good afternoon", "Good evening", "Good evening"]);
    expect(view({}, 9)).toContain("<h1>Good morning</h1>");
    expect(view({}, 15)).toContain("<h1>Good afternoon</h1>");
    expect(view({}, 20)).toContain("<h1>Good evening</h1>");
    expect(view()).not.toContain("Good morning,");
  });

  it("shows the three figures, each currency by itself, and never a may-not-owe amount as savings", () => {
    const page = view({
      overview: {
        ...empty,
        dispute: [
          { currency: "USD", amount: "200.00", invoices: 1, changed: 0, pending: 0 },
          { currency: "EUR", amount: "75.50", invoices: 2, changed: 0, pending: 0 },
        ],
        validated: [{ currency: "USD", amount: "900.00", invoices: 3, changed: 0, pending: 0 }],
        realized: [{ currency: "USD", amount: "90.00" }],
      },
      billed: {
        totals: [
          { currency: "USD", amount: "4100.00", invoices: 2 },
          { currency: "EUR", amount: "450.00", invoices: 1 },
        ],
        missing: 0,
      },
    });
    expect(metric(page, "With the carrier")).toEqual(["w-amount w-words", "$200 · EUR 75.50", "3 invoices awaiting a reply"]);
    expect(metric(page, "Confirmed savings")).toEqual(["w-amount w-green", "$90", "Backed by proof"]);
    expect(page).not.toContain("Money back");
    expect(metric(page, "Billed so far")).toEqual(["w-amount w-words", "$4,100 · EUR 450", "3 invoices"]);
    // What may not be owed is on each invoice, never a total here and never green.
    expect(page).not.toContain("$900");
    expect(page).not.toMatch(/275|4,550/);
  });

  it("says Unknown, never $0, for a dispute whose amount can't be proven, and notes what is waiting", () => {
    const page = view({
      overview: {
        ...empty,
        checking: 1,
        dispute: [{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }],
        accepted: { findings: 1, outstanding: [{ currency: "USD", amount: "600.00" }] },
      },
    });
    expect(metric(page, "With the carrier")).toEqual(["w-amount w-words", "Unknown", "1 invoice awaiting a reply"]);
    expect(page).toContain("$600 agreed by the carrier, still awaiting proof. 1 invoice is still being checked. 1 amount is being confirmed.");
    expect(metric(view(), "With the carrier")).toEqual(["w-amount", "$0", "No replies pending"]);
    expect(view()).not.toContain("w-notice");
  });

  it("lists the dispute emails waiting for an approver, soonest first as given", () => {
    const waiting = [
      { id: "pkg-1", carrier: "Stonebridge Line", invoiceNumber: "ST-3924", reference: "TM-2027-0004", requested: { currency: "USD", amount: "1250.00" }, reviewBy: "Jan 6, 2027, 11:59 PM ET", late: false },
      { id: "pkg-2", carrier: "Cobalt Line", invoiceNumber: "CB-2207", reference: "TM-2027-0005", requested: null, reviewBy: null, late: true },
    ];
    const page = view({ approvals: { approver: true, waiting, cutOff: false } });
    expect(page).toContain("<p>2 disputes need your OK.</p>");
    expect(page).toContain("<h2>Needs your OK</h2><span>2 left</span>");
    expect(page).toContain("<h3>Stonebridge Line</h3>");
    // Only the late request is labelled late.
    expect(page).toContain('<h3>Cobalt Line <span class="w-badge w-gold">Late request</span></h3>');
    expect(page.match(/Late request/g)).toHaveLength(1);
    expect(page).toContain('<span class="w-due">Review by Jan 6, 2027, 11:59 PM ET</span><strong class="w-amount">$1,250</strong>');
    expect(page).toContain('<a class="w-btn" href="/disputes/pkg-1" aria-label="Review Stonebridge Line dispute for ST-3924">Review</a>');
    expect(page).toContain('<span class="w-due"></span><strong class="w-amount"><small>Review only</small></strong>');
    expect(view({ approvals: { approver: true, waiting: waiting.slice(0, 1), cutOff: false } })).toContain("<p>1 dispute needs your OK.</p>");
    const quiet = view();
    expect(quiet).toContain("<p>No disputes need your OK.</p>");
    expect(quiet).toContain("You’re all caught up.");
    expect(quiet).toContain("<span>0 left</span>");
  });

  describe("waiting requests (PR 158 review)", () => {
    const pkg = (n: number, values: { expiresAt?: string | null; state?: DisputePackageSummary["state"]["state"]; late?: boolean } = {}): DisputePackageSummary => ({
      id: `pkg-${n}`,
      reference: `TM-${n}`,
      invoiceNumber: `INV-${n}`,
      carrier: `Carrier ${n}`,
      // Prepared newest first, as the database returns them: package 1 is the newest.
      preparedAt: new Date(Date.UTC(2027, 0, 30 - n)).toISOString(),
      state: { state: values.state ?? "awaiting_approval", waitingForChecks: false, expiresAt: values.expiresAt === undefined ? "2027-03-01T05:00:00.000Z" : values.expiresAt, lapseReason: null, approvedAt: null },
      requestedAmount: "100.00",
      currency: "USD",
      amountState: "established",
      late: values.late ?? false,
    });
    const listOf = (packages: DisputePackageSummary[]): DisputePackageList => ({ approver: true, packages });

    it("sorts all 21 waiting requests by expiry before listing 20, so the oldest one due today is first, not cut off", () => {
      // 21 waiting, newest first. The 21st (oldest) expires first; it would be cut by taking the first 20 as given.
      const packages = Array.from({ length: 21 }, (_, index) => pkg(index + 1, { expiresAt: new Date(Date.UTC(2027, 1, 28 - index, 5)).toISOString() }));
      const approvals = approvalsOf(listOf(packages));
      expect(approvals.cutOff).toBe(false);
      expect(approvals.waiting).toHaveLength(21);
      expect(approvals.waiting[0]?.id).toBe("pkg-21");
      expect(approvals.waiting.map((task) => task.id)).toEqual(packages.map((item) => item.id).reverse());
      const page = view({ approvals });
      expect(page).toContain("<p>21 disputes need your OK.</p>");
      expect(page).toContain("<span>21 left</span>");
      // The first 20 by deadline are listed, starting with the one due first. The newest, due last, is one step away.
      const listed = [...page.matchAll(/href="\/disputes\/(pkg-\d+)"/g)].map((match) => match[1]);
      expect(listed).toHaveLength(TASK_LIMIT);
      expect(listed[0]).toBe("pkg-21");
      expect(listed).not.toContain("pkg-1");
      expect(page).toContain('<button type="button" class="w-btn">Show 1 more</button>');
    });

    it("shows the actual review deadline with its time, and labels only late requests", () => {
      const approvals = approvalsOf(listOf([pkg(1, { expiresAt: "2027-01-07T05:00:00.000Z" }), pkg(2, { expiresAt: "2027-01-05T20:30:00.000Z", late: true }), pkg(3, { expiresAt: null })]));
      expect(approvals.waiting.map((task) => [task.id, task.reviewBy, task.late])).toEqual([
        ["pkg-2", "Jan 5, 2027, 3:29 PM ET", true],
        ["pkg-1", "Jan 6, 2027, 11:59 PM ET", false],
        // No readable expiry: last, and no date is invented.
        ["pkg-3", null, false],
      ]);
      const page = view({ approvals });
      expect(page).toContain('<span class="w-due">Review by Jan 5, 2027, 3:29 PM ET</span>');
      expect(page).toContain('<span class="w-due">Review by Jan 6, 2027, 11:59 PM ET</span>');
      expect(page).toContain('<h3>Carrier 2 <span class="w-badge w-gold">Late request</span></h3>');
      expect(page.match(/Late request/g)).toHaveLength(1);
    });

    it("counts only requests still waiting, whatever else is in the list", () => {
      const approvals = approvalsOf(listOf([pkg(1, { state: "approved" }), pkg(2), pkg(3, { state: "expired" }), pkg(4, { state: "submitted" })]));
      expect(approvals.waiting.map((task) => task.id)).toEqual(["pkg-2"]);
    });

    it("never says caught up or gives a definite count when the database's list was cut off at its limit", () => {
      // A full page of the newest packages, none waiting: older ones past the limit may be.
      const full = Array.from({ length: PACKAGE_LIMIT }, (_, index) => pkg(index + 1, { state: "submitted" }));
      const none = approvalsOf(listOf(full));
      expect(none).toEqual({ approver: true, waiting: [], cutOff: true });
      const quiet = view({ approvals: none });
      expect(quiet).not.toContain("caught up");
      expect(quiet).not.toContain("No disputes need your OK.");
      expect(quiet).not.toMatch(/\d+ left/);
      expect(quiet).toContain("<p>Some disputes may need your OK.</p>");
      expect(quiet).toContain('This list may be incomplete. Older requests may still be waiting. <a class="w-text" href="/disputes">View recent disputes</a>');

      const some = approvalsOf(listOf(full.map((item, index) => (index < 3 ? pkg(index + 1) : item))));
      expect(some.cutOff).toBe(true);
      const page = view({ approvals: some });
      expect(page).toContain("<p>At least 3 disputes need your OK.</p>");
      expect(page).toContain("<span>At least 3 left</span>");
      expect(page).not.toMatch(/<span>3 left<\/span>|<p>3 disputes need your OK/);
      expect(page).toContain("This list may be incomplete.");

      // One under the limit: the list is whole, so the plain words are true.
      const whole = approvalsOf(listOf(full.slice(1)));
      expect(whole.cutOff).toBe(false);
      expect(view({ approvals: whole })).toContain("You’re all caught up.");
    });

    it("gives someone who can't approve nothing from the list", () => {
      expect(approvalsOf({ approver: false, packages: [pkg(1)] })).toEqual({ approver: false, waiting: [], cutOff: false });
    });

    it("never says or implies that someone approved while the email still awaits approval", () => {
      // The invoice's finding is Approved in the database (staff recorded it) and its email is waiting for an approver.
      const invoice: InvoiceRow = { ...base, status: "Approved", invoiceNumber: "INV-1" };
      const page = view({ approvals: approvalsOf(listOf([pkg(1)])), recent: [invoice] });
      expect(page).toContain("Needs your OK");
      expect(page).toContain('<span class="w-badge w-blue">Dispute being prepared</span>');
      expect(page).not.toMatch(/>Approved<|gave the OK|has approved|was approved|You approved/);
      // The task and the invoice row are never joined by the printed invoice number: the row links only to the invoice.
      const row = /<tr><th scope="row">.*?<\/tr>/.exec(page)?.[0] ?? "";
      expect(row).not.toContain("/disputes/");
      expect(readFileSync(path.join(src, "model.ts"), "utf8")).not.toMatch(/invoiceNumber === |invoice_number === [a-z]+\.invoiceNumber/);
    });
  });

  describe("billed so far (PR 158 review)", () => {
    it("says N invoices, and Confirmed savings, in the approved words", () => {
      const page = view();
      expect(metric(page, "Billed so far")).toEqual(["w-amount", "$4,100", "2 invoices"]);
      expect(page).not.toContain("checked invoice");
      expect(page).toContain("<dt>Confirmed savings</dt>");
      expect(page).toContain("“Confirmed savings” counts confirmed refunds, credits and reductions before payment");
      expect(page).not.toContain("Money back");
    });

    it("calls the total partial and counts the invoices with no readable total, and never shows them as $0", () => {
      const partial = view({ billed: { totals: [{ currency: "USD", amount: "4100.00", invoices: 2 }], missing: 3 } });
      expect(metric(partial, "Billed so far")).toEqual(["w-amount", "$4,100", "Partial total of 2 invoices. 3 invoices have no readable total yet."]);
      const one = view({ billed: { totals: [{ currency: "USD", amount: "4100.00", invoices: 2 }], missing: 1 } });
      expect(metric(one, "Billed so far")?.[2]).toBe("Partial total of 2 invoices. 1 invoice has no readable total yet.");
      // Nothing readable at all: Unknown, never $0.
      const none = view({ billed: { totals: [], missing: 2 } });
      expect(metric(none, "Billed so far")).toEqual(["w-amount w-words", "Unknown", "2 invoices have no readable total yet."]);
      // A real zero stays a zero, and two currencies stay apart.
      const zero = view({ billed: { totals: [{ currency: "USD", amount: "0.00", invoices: 1 }, { currency: "EUR", amount: "450.00", invoices: 1 }], missing: 0 } });
      expect(metric(zero, "Billed so far")).toEqual(["w-amount w-words", "$0 · EUR 450", "2 invoices"]);
    });
  });

  it("shows someone who can't approve no dispute email, amount or link", () => {
    const page = view({ approvals: viewer });
    expect(page).toContain("<p>Here’s where your invoices stand.</p>");
    expect(page).toContain("<h2>Dispute approvals</h2>");
    expect(page).toContain("Only your company’s named approvers can see dispute emails and attachments.");
    expect(page).not.toMatch(/Needs your OK|left<\/span>|\/disputes\/|Send by|Review|Late request/);
  });

  it("shows the five most recent invoices without a May not owe column, and how the money is counted", () => {
    const page = view({
      overview: {
        ...empty,
        billerTypes: [
          {
            currency: "USD",
            rows: [
              { type: "carrier", billed: "2050.00", validated: { currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 0 } },
              { type: "drayage", billed: "900.00", validated: { currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 0 } },
            ],
            total: { billed: "2950.00", validated: { currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 0 } },
          },
        ],
      },
    });
    expect(page).toContain('<h2>Recent invoices</h2><a class="w-text" href="/invoices">See all invoices</a>');
    const headers = [...page.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(headers).toEqual(["Invoice", "Container", "Status", "Received", "Billed"]);
    expect(page).toContain("<summary>How we count the money</summary>");
    expect(page).toContain("<dt>Carrier bills</dt><dd>$2,050</dd>");
    expect(page).toContain("<dt>Trucker bills</dt><dd>$900</dd>");
    expect(page).not.toContain("Terminal bills");
  });

  it("welcomes a customer with no invoices, and shows no totals and no sample data", () => {
    const first = view({ recent: [], invoices: 0, billed: { totals: [], missing: 0 }, firstDay: { uploads: 0, acceptsUploads: true } });
    expect(first).toContain("<h1>Welcome to Tidemark</h1><p>Start with your first invoice.</p>");
    expect(first).toContain("<h2>Send us your invoices</h2>");
    expect(first).toContain("Choose one PDF per invoice. You can send up to 20 at a time.");
    expect(first).toMatch(/<a class="w-btn w-primary" href="\/upload">.*Upload invoices<\/a>/);
    for (const title of ["We check each bill", "You decide", "Follow the result"]) expect(first).toContain(`<h3>${title}</h3>`);
    expect(first).not.toMatch(/\$|With the carrier|Recent invoices|<table/);

    const sent = view({ recent: [], invoices: 0, billed: { totals: [], missing: 0 }, firstDay: { uploads: 2, acceptsUploads: true } });
    expect(sent).toContain("<h1>Good morning</h1><p>Your files are with Tidemark.</p>");
    expect(sent).toContain("<h2>Your first upload</h2>");
    expect(sent).toMatch(/href="\/upload">.*See your files<\/a>/);

    const off = view({ recent: [], invoices: 0, billed: { totals: [], missing: 0 }, firstDay: { uploads: 0, acceptsUploads: false } });
    expect(off).toContain("Uploads are not turned on for your account yet. Email invoices to your Tidemark contact.");
    expect(off).not.toContain('href="/upload"');
  });

  it("writes a long company name above the greeting, where it can wrap", () => {
    const long = "Northwind Outdoor Furniture & Garden Supply Company of New England";
    expect(view({ displayName: long })).toContain('<div class="w-longcompany">Northwind Outdoor Furniture &amp; Garden Supply Company of New England</div>');
    expect(view()).not.toContain("w-longcompany");
  });
});

describe("search", () => {
  const card = (container: string, values: Partial<ContainerCard> = {}): ContainerCard => ({
    container,
    line: "Sample Line · Newark",
    invoices: 1,
    status: { label: "No issues found", tone: "" },
    notes: [],
    billed: [],
    filters: { findings: false, dispute: false, clean: true },
    shared: 0,
    search: [container, "SLLB2602114", "SL-88213"],
    carriers: ["Sample Line"],
    ...values,
  });

  it("matches an invoice by number, container or company, ignoring spaces, dashes and case", () => {
    const found = (needle: string) => searchInvoices(rows, needle).map((row) => row.invoiceNumber);
    expect(found("sl 88213")).toEqual(["SL-88213"]);
    expect(found("T409")).toEqual(["T/409 12"]);
    expect(found("pnct")).toEqual(["T/409 12"]);
    expect(found("sllu 0000048")).toEqual(["SL-88213", "T/409 12", "NB-30911"]);
    expect(found("zzz")).toEqual([]);
    // An invoice still being checked has nothing read from it to match, only its number.
    expect(found("CB-55102")).toEqual(["CB-55102"]);
  });

  it("matches a container by number, bill of lading, invoice or carrier", () => {
    const cards = [card("SLLU0000048"), card("CBLU2201874", { search: ["CBLU2201874"], carriers: ["Cobalt Line"] })];
    expect(searchContainers(cards, "sllb").map((item) => item.container)).toEqual(["SLLU0000048"]);
    expect(searchContainers(cards, "cobalt").map((item) => item.container)).toEqual(["CBLU2201874"]);
    expect(searchContainers(cards, "88213").map((item) => item.container)).toEqual(["SLLU0000048"]);
  });

  it("keeps letters of every script, so a search in non-Latin letters never returns every record", () => {
    expect(searchKey("Ελλάς 12")).toBe("ελλάς12");
    expect(searchKey("中远海运")).toBe("中远海运");
    const greek: InvoiceRow = { ...base, id: "gr", invoiceNumber: "GR-1", fromName: "Ελληνική Ναυτιλία", container: null, containerKey: null };
    const all = [...rows, greek];
    expect(searchInvoices(all, "中远海运")).toEqual([]);
    expect(searchInvoices(all, "Привет")).toEqual([]);
    expect(searchInvoices(all, "ναυτιλία").map((row) => row.invoiceNumber)).toEqual(["GR-1"]);
    expect(searchInvoices(all, "Müller")).toEqual([]);
    // Only punctuation: nothing to look for, so nothing is found. It is never everything.
    expect(searchInvoices(all, "--- //")).toEqual([]);
    const cards = [card("SLLU0000048"), card("CBLU2201874", { search: ["CBLU2201874"], carriers: ["中远海运"] })];
    expect(searchContainers(cards, "中远").map((item) => item.container)).toEqual(["CBLU2201874"]);
    expect(searchContainers(cards, "日本")).toEqual([]);
    expect(searchContainers(cards, "…")).toEqual([]);
    const page = html(createElement(SearchResults, { index: { invoices: all, containers: cards, year: 2026 }, word: "Привет", onSaid: () => undefined, onRetry: () => undefined }));
    expect(page).toContain("No matching records");
    expect(page).not.toContain("<table");
  });

  it("shows containers first, then invoices, and says so when nothing matches", () => {
    const index = { invoices: rows, containers: [card("SLLU0000048")], year: 2026 };
    const page = html(createElement(SearchResults, { index, word: "SL-88213", onSaid: () => undefined, onRetry: () => undefined }));
    expect(page).toContain("<h1>Search results</h1>");
    expect(page).toContain("1 invoice and 1 container");
    expect(page.indexOf("w-ccard")).toBeLessThan(page.indexOf("<h2>Invoices</h2>"));
    const none = html(createElement(SearchResults, { index, word: "zzz", onSaid: () => undefined, onRetry: () => undefined }));
    expect(none).toContain("<h2>No matching records</h2><p>Check the spelling or try an invoice or container number.</p>");
    const failed = html(createElement(SearchResults, { index: "failed", word: "x", onSaid: () => undefined, onRetry: () => undefined }));
    expect(failed).toContain("We couldn’t load your invoices.");
    expect(failed).toContain(">Try again</button>");
  });

  it("reads only the signed-in customer's records, and never sends what was typed", () => {
    const action = readFileSync(path.join(src, "app/search-action.ts"), "utf8");
    expect(action.startsWith('"use server";')).toBe(true);
    // No argument: the typed text stays in the browser, so it is in no address and no log.
    expect(action).toContain("export async function readSearchIndex(): Promise<SearchIndex | null> {");
    expect(action).toContain("const account = await requireAccount();");
    expect(action).toContain("loadSearchIndex(account)");
    const shell = readFileSync(path.join(src, "shell.tsx"), "utf8");
    expect(shell).toContain("readSearchIndex()");
    expect(shell).not.toMatch(/router\.(push|replace)|useSearchParams|console\./);
  });
});

describe("the frame", () => {
  it("has the bar, search and the menu in place, with no side panel", () => {
    const page = html(createElement(Shell, { company: "Harbor Home Goods", children: createElement("p", null, "page") }));
    expect(page).toContain('<a class="w-skip" href="#main">Skip to content</a>');
    expect(page).toMatch(/<nav class="w-desk" aria-label="Workspace">(<a[^>]*>[^<]*<\/a>){5}<\/nav>/);
    expect(page).toContain('aria-label="Search invoices and containers" aria-controls="w-searchbar" aria-expanded="false"');
    expect(page).toContain('aria-label="Account for Harbor Home Goods"');
    expect(page).toMatch(/<a class="w-upload"[^>]*href="\/upload"[^>]*>/);
    expect(page).toContain('aria-label="Menu" aria-controls="w-navlinks" aria-expanded="false"');
    expect(page).toContain('<nav id="w-navlinks" class="w-navlinks" hidden="" aria-label="Workspace pages">');
    expect(page).toContain('<div id="w-searchbar" class="w-searchbar" hidden="">');
    expect(page).toContain('<main id="main" tabindex="-1" class="w-frame">');
    expect(page).not.toMatch(/<aside|<dialog|role="dialog"|drawer/i);
    // Nothing is fetched from another site.
    expect(page).not.toMatch(/https?:\/\//);
  });

  it("draws Overview, Containers and Invoices in the new design and leaves the other pages their own styles", () => {
    for (const workspace of ["/", "/invoices", "/invoices/abc", "/containers", "/containers/SLLU0000048/findings"]) expect(isWorkspacePath(workspace), workspace).toBe(true);
    for (const classic of ["/disputes", "/disputes/abc", "/reports", "/upload", "/account", "/invoicesx"]) expect(isWorkspacePath(classic), classic).toBe(false);
  });

  it("keeps sign out and the theme choice on the Account page", () => {
    const account = readFileSync(path.join(src, "account-view.tsx"), "utf8");
    expect(account).toContain("Sign out");
    expect(account).toContain("<AccountTheme theme={theme} />");
  });

  it("keeps Sign out reachable when the Account page can't load", () => {
    const page = html(createElement(AccountError, { signOutAction: "/sign-out" }));
    expect(page).toContain('role="alert"');
    expect(page).toContain("We couldn’t load your account.");
    expect(page).toMatch(/<form[^>]*action="\/sign-out"[^>]*><button[^>]*type="submit"[^>]*>Sign out<\/button><\/form>/);
    const route = readFileSync(path.join(src, "app/(app)/account/page.tsx"), "utf8");
    expect(route).toContain("return <AccountError signOutAction={signOut} />;");
    expect(route).not.toContain("PageError");
  });

  it("says the same plain things when a page can't load, isn't there, or is loading", () => {
    const failed = html(createElement(LoadError, { retry: "/invoices" }));
    expect(failed).toContain("<h1>We couldn’t load your invoices.</h1><p>Your account hasn’t changed. Please try again.</p>");
    expect(failed).toContain('<a class="w-btn w-primary" href="/invoices">Try again</a>');
    expect(failed).toContain('role="alert"');
    const missing = html(createElement(MissingRecord));
    expect(missing).toContain("<h1>That record isn’t here.</h1><p>Check the link or return to your overview.</p>");
    expect(missing).toContain('<a class="w-btn" href="/">Back to overview</a>');
    expect(html(createElement(Loading))).toContain('role="status"');
    for (const folder of ["", "invoices", "containers"]) expect(existsSync(path.join(src, "app/(app)", folder, "loading.tsx")), folder).toBe(true);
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
