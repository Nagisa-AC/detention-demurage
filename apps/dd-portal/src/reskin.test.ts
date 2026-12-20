import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { themeCss, themes } from "ui";
import { describe, expect, it } from "vitest";
import type { PortalOverview } from "portal";
import type { FindingRow, InvoiceRow } from "./model";
import { reportHref } from "./reports";
import { OverviewView } from "./overview-view";
import { NAV, navLinks } from "./shell";
import { InvoiceDetailView, invoicesHref, InvoiceListView, invoiceStatus, progress, ReportListView } from "./views";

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
  billed: "2050.00",
  chargedFrom: "2026-02-13",
  chargedTo: "2026-02-20",
  asideReason: null,
  needsContract: false,
};

const unapproved = { approved: false, invoiceDate: null, fromName: null, fromGroup: null, container: null, billed: null, chargedFrom: null, chargedTo: null } as const;

const rows: InvoiceRow[] = [
  base,
  { ...base, id: "6a1d3b9f-2c8e-4d4a-8b62-1e7a4f3c8d22", invoiceNumber: "T/409 12", status: "No issues found", fromName: "PNCT", fromGroup: "terminal", billed: "450.00" },
  { ...base, ...unapproved, id: "7b2e4c0a-3d9f-4e5b-9c73-2f8b5a4d9e33", invoiceNumber: "CB-55102", receivedOn: "2026-11-19", status: "Being checked" },
  {
    ...base,
    id: "8c3f5d1b-4e0a-4f6c-8d84-3a9c6b5e0f44",
    invoiceNumber: "NB-30911",
    status: "Partially recovered",
    recovered: [{ currency: "USD", amount: "40.00" }],
  },
];

const finding = (status: string, values: Partial<FindingRow> = {}): FindingRow => ({
  title: "Free time",
  rule: "R3",
  ruleVersion: 2,
  reason: "Feb 13–14 billed inside free time",
  page: 2,
  status,
  amount: "500.00",
  amountNote: null,
  currency: "USD",
  recovered: [],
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
    expect(NAV.map((item) => item.label)).toEqual(["Overview", "Containers", "Invoices", "Disputes", "Reports", "Upload"]);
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

describe("invoice pages", () => {
  const none = { search: "", status: null, biller: null } as const;

  it("lists invoices by id with the drawn columns: invoice, from, container, received, billed, status", () => {
    const page = html(createElement(InvoiceListView, { rows, total: 4, filters: none }));
    expect(page).toContain(`href="/invoices/${base.id}"`);
    expect(page).not.toContain('href="/invoices/SL-88213"');
    const headers = [...page.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(headers).toEqual(["Invoice", "From", "Container", "Received", "Billed", "Status"]);
    expect(page).toContain("chipCarrier");
    expect(page).toContain("chipTerminal");
    expect(page).toContain("SLLU0000048");
    expect(page).toContain("Feb 25");
    expect(page).toContain("$2,050.00");
    expect(page).toContain("Partially recovered · $40.00");
    expect(page).toContain("No issues found");
    expect(page).toContain("Invoices · 4");
  });

  it("shows nothing read from an invoice until it is approved", () => {
    const page = html(createElement(InvoiceListView, { rows: [rows[2] ?? base], total: 1, filters: none }));
    expect(page).not.toContain("SLLU0000048");
    expect(page).not.toContain("$");
    expect(page).toContain("Being checked");
  });

  it("filters by biller and status with plain links in the table header, keeping the search", () => {
    const page = html(createElement(InvoiceListView, { rows, total: 4, filters: { search: "SL 1", status: "findings", biller: "terminal" } }));
    expect(page).not.toContain("Apply");
    for (const [label, href] of [
      ["All", "/invoices?q=SL+1&amp;status=findings"],
      ["Carrier", "/invoices?q=SL+1&amp;from=carrier&amp;status=findings"],
      ["Any status", "/invoices?q=SL+1&amp;from=terminal"],
      ["No issues found", "/invoices?q=SL+1&amp;from=terminal&amp;status=no-issues"],
      ["Being checked", "/invoices?q=SL+1&amp;from=terminal&amp;status=in-progress"],
    ]) {
      expect(page).toContain(`href="${href}"`);
      expect(page).toContain(`>${label}</a>`);
    }
    expect([...page.matchAll(/aria-current="page"/g)]).toHaveLength(2);
    expect(page).toContain('<input type="hidden" name="from" value="terminal"/>');
    expect(page).toContain('<input type="hidden" name="status" value="findings"/>');
    expect(invoicesHref(none)).toBe("/invoices");
  });

  it("puts recovered money beside the label only when some came back", () => {
    expect(invoiceStatus({ status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }] })).toEqual({ label: "Recovered · $90.00", tone: "good" });
    expect(invoiceStatus({ status: "Accepted", recovered: [{ currency: "USD", amount: "0.00" }] })).toEqual({ label: "Accepted", tone: "good" });
    expect(invoiceStatus({ status: "Validated", recovered: [] })).toEqual({ label: "Validated", tone: "warn" });
    expect(invoiceStatus({ status: "Carrier declined", recovered: [] }).tone).toBe("bad");
    expect(invoiceStatus({ status: "Closed", recovered: [] }).tone).toBe("neutral");
  });

  it("adds the contract note to Checked only, in the list and on the invoice page", () => {
    const label = "Checked · free-time check needs your contract";
    expect(invoiceStatus({ status: "Checked", recovered: [], needsContract: true })).toEqual({ label, tone: "neutral" });
    expect(invoiceStatus({ status: "Checked", recovered: [], needsContract: false })).toEqual({ label: "Checked", tone: "neutral" });
    expect(invoiceStatus({ status: "No issues found", recovered: [], needsContract: true }).label).toBe("No issues found");
    expect(invoiceStatus({ status: "Being checked", recovered: [], needsContract: true }).label).toBe("Being checked");
    const checked: InvoiceRow = { ...base, status: "Checked", needsContract: true };
    expect(html(createElement(InvoiceListView, { rows: [checked], total: 1, filters: none }))).toContain(label);
    const detail = html(createElement(InvoiceDetailView, { detail: { invoice: checked, findings: [] } }));
    expect(detail.split(label).length - 1).toBe(2);
    expect(html(createElement(InvoiceListView, { rows: [{ ...checked, needsContract: false }], total: 1, filters: none }))).not.toContain("contract");
  });

  it("shows progress through the dispute steps once there are findings, and the check steps before", () => {
    const states = (status: string, findings: boolean) => progress({ status }, findings).map((step) => step.state);
    expect(states("Validated", true)).toEqual(["current", "todo", "todo", "todo"]);
    expect(states("Under dispute", true)).toEqual(["done", "done", "current", "todo"]);
    expect(states("Accepted", true)).toEqual(["done", "done", "current", "todo"]);
    expect(states("Partially recovered", true)).toEqual(["done", "done", "done", "current"]);
    expect(states("Recovered", true)).toEqual(["done", "done", "done", "done"]);
    expect(states("Received", false)).toEqual(["current", "todo", "todo"]);
    expect(states("No issues found", false)).toEqual(["done", "done", "done"]);
  });

  it("shows each finding's rule, reason, page, status, and the amount of its own step", () => {
    const page = html(
      createElement(InvoiceDetailView, {
        detail: {
          invoice: base,
          findings: [
            finding("Validated"),
            finding("Approved", { amount: null, amountNote: "being_reviewed" }),
            finding("Partially recovered", { amount: "90.00", recovered: [{ currency: "USD", amount: "40.00" }] }),
            finding("Carrier declined", { amount: null }),
          ],
        },
      }),
    );
    expect(page).toContain("Feb 13–14 billed inside free time · Rule R3 v2 · page 2");
    expect(page).toContain('<span class="amountRowAmount">$500.00</span>');
    expect(page).toContain("Potential recovery. Nothing is counted as recovered until the recovery is confirmed.");
    expect(page).toContain("The dispute was authorized");
    expect(page).toContain("Recovery confirmed");
    expect(page).toContain('<span class="amountRowNote">Being reviewed</span>');
    expect(page).toContain('<span class="amountRowAmount">$40.00</span>');
    expect(page).toContain("Recovered so far, of $90.00 agreed.");
    expect(page).toContain("The carrier declined this dispute.");
    expect(page).toContain("Read from this invoice");
    expect(page).toContain("Feb 13, 2026 – Feb 20, 2026");
    expect(page).toContain("$2,050.00");
    expect(page).toContain("Download PDF");
    expect(page).toMatch(/<button[^>]*disabled=""[^>]*>Download PDF<\/button>/);
    expect(page).not.toContain("Open container");
    expect(page).not.toContain("Free time</th>");
    expect(page).not.toContain("Required items");
  });

  it("never describes an approval as the customer's own", () => {
    // Staff can record an authorization for the customer (approval_source), so the words stay neutral.
    const page = html(createElement(InvoiceDetailView, { detail: { invoice: { ...base, status: "Approved" }, findings: [finding("Approved")] } }));
    expect(page).toContain("This dispute is approved. We haven&#x27;t sent it yet.");
    expect(page).not.toMatch(/You (approved|authorized)/);
  });

  it("leaves out what was read from an invoice that is not approved", () => {
    const page = html(createElement(InvoiceDetailView, { detail: { invoice: rows[2] ?? base, findings: [] } }));
    expect(page).not.toContain("Read from this invoice");
    expect(page).toContain("Nothing to show yet");
  });

  it("shows a set-aside invoice as Not audited with its reason, in the list and on its page", () => {
    const aside: InvoiceRow = { ...base, ...unapproved, status: "Not audited", asideReason: "Pages 2 and 3 are unreadable." };
    const list = html(createElement(InvoiceListView, { rows: [aside], total: 1, filters: { search: "", status: null, biller: null } }));
    expect(list).toContain("Not audited");
    expect(list).toContain("Pages 2 and 3 are unreadable.");
    const page = html(createElement(InvoiceDetailView, { detail: { invoice: aside, findings: [] } }));
    expect(page).toContain("We couldn&#x27;t audit this invoice, so it isn&#x27;t counted in any total. Reason: Pages 2 and 3 are unreadable.");
    expect(page).not.toContain("No issues found");
    expect(page).not.toContain("Invoice progress");
  });

  it("tells No issues found apart from do not pursue", () => {
    const clean = html(createElement(InvoiceDetailView, { detail: { invoice: { ...base, status: "No issues found" }, findings: [] } }));
    expect(clean).toContain("We checked this invoice and found nothing to dispute.");
    const refused = html(createElement(InvoiceDetailView, { detail: { invoice: { ...base, status: "Not pursued" }, findings: [] } }));
    expect(refused).toContain("do-not-pursue list");
    expect(refused).not.toContain("found nothing to dispute");
  });

  it("never draws a zero Validated bar while validated invoices wait for a currency", () => {
    const overview: PortalOverview = {
      since: null,
      checking: 0,
      validated: [],
      dispute: [],
      unallocated: { validated: 2, dispute: 0 },
      realized: [{ currency: "USD", amount: "30.00" }],
      accepted: { findings: 0, outstanding: [] },
      billerTypes: [],
    };
    const page = html(createElement(OverviewView, { model: { displayName: "Harbor", overview } }));
    expect(page).toMatch(/Validated by a reviewer<\/dt><dd class="moneyBarTrack" aria-hidden="true"><\/dd><dd class="moneyBarNote">Amount being confirmed</);
    expect(page).toContain("Not included above: 2 invoices validated. The currency and amount are being confirmed.");
    // Nothing waits on Under dispute, so it has no bar and says so in words, never an empty $0 bar.
    expect(page).toMatch(/Under dispute<\/dt><dd class="moneyBarSpacer" aria-hidden="true"><\/dd><dd class="moneyBarNote">— None yet</);
  });

  it("draws Overview placeholders, notes and zero amounts neutrally", () => {
    const zero = { currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 0 };
    const overview: PortalOverview = {
      since: "2026-02-25",
      checking: 1,
      validated: [{ currency: "USD", amount: "120.00", invoices: 1, changed: 0, pending: 0 }],
      dispute: [],
      unallocated: { validated: 0, dispute: 1 },
      realized: [],
      accepted: { findings: 1, outstanding: [{ currency: "USD", amount: "40.00" }] },
      billerTypes: [
        {
          currency: "USD",
          rows: [
            { type: "carrier", billed: "2050.00", validated: { ...zero, amount: "120.00", invoices: 1 } },
            { type: "drayage", billed: "900.00", validated: zero },
          ],
          total: { billed: "2950.00", validated: { ...zero, amount: "120.00", invoices: 1 } },
        },
      ],
    };
    const page = html(createElement(OverviewView, { model: { displayName: "Harbor", overview } }));
    // Approved by you is a label and Coming soon, with no bar track.
    expect(page).toMatch(/Approved by you<\/dt><dd class="moneyBarSpacer" aria-hidden="true"><\/dd><dd class="moneyBarNote">— Coming soon</);
    expect(page).toContain("1 invoice is still being checked. Its current unsent findings aren&#x27;t in these totals yet.");
    expect(page).toContain("$40.00 agreed by carriers, awaiting recovery.");
    expect(page).not.toContain("awaiting payment");
    // A dispute whose currency isn't known is said apart, and the headline doesn't call it $0.
    expect(page).toContain("Not included above: 1 invoice under dispute. The currency and amount are being confirmed.");
    expect(page).toContain("The amount under dispute is being confirmed.");
    expect(page).not.toContain("$0 still under dispute");
    // The bar agrees with the headline: no $0 under dispute.
    expect(page).toMatch(/Under dispute<\/dt><dd class="moneyBarTrack" aria-hidden="true"><\/dd><dd class="moneyBarNote">Amount being confirmed</);
    // Zero validated is a neutral dash, never a red $0.00.
    expect(page).not.toContain("$0.00");
    expect(page).toMatch(/Contract checks only<\/span><\/td><td[^>]*>\$900\.00<\/td><td[^>]*><span class="muted" aria-label="None">—<\/span>/);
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
