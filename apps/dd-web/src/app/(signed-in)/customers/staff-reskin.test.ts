import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SettingsCards } from "../../../settings-cards";
import { staffLinks } from "../../../staff-frame";
import { CustomersView, type CustomerListRow } from "./customers-view";
import { SettingsView } from "./settings-view";

/** Kit and module class names without their build hashes. */
function markup(html: string): string {
  return html.replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

function row(patch: Partial<CustomerListRow>): CustomerListRow {
  return {
    id: "c1",
    displayName: "Harbor Home Goods",
    configId: "harbor_home",
    version: 1,
    fee: "25%",
    validUntil: "2028-01-10",
    unreadable: false,
    invoiceCount: 8,
    approvedCount: 7,
    checks: { status: "ok", ranAt: "2026-12-01T00:00:00Z", day0Findings: 1, day1Findings: 2, day0: "1250.50 USD", day1: "3000.00 USD" },
    recovered: [],
    ...patch,
  };
}

describe("customers list", () => {
  const html = markup(
    renderToStaticMarkup(
      createElement(CustomersView, {
        rows: [row({}), row({ id: "c2", displayName: "Acme Imports", configId: "acme_imports", version: null, fee: null, validUntil: null, invoiceCount: 1, approvedCount: 0, checks: null, recovered: [{ currency: "USD", amount: "12345.60" }] })],
        recovered: [{ currency: "USD", amount: "12345.60" }],
      }),
    ),
  );

  it("keeps today's columns, in order", () => {
    const headers = [...html.matchAll(/<th [^>]*>([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(headers).toEqual(["Customer", "Settings", "Invoices", "Disputable", "Recovered", "Authorization", "Next deadline"]);
  });

  it("shows the Recovered totals in the tile and the column, and Open cases as a dash", () => {
    expect(html).toMatch(/<p class="statLabel">Recovered<\/p><p class="statValue"><span class="moneyHeadline ">12,345.60<small class="currency">USD<\/small><\/span><\/p>/);
    expect(html).toContain("12,345.60 USD");
    expect(html).toContain('<p class="statLabel">Open cases</p><p class="statValue">—</p>');
  });

  it("writes every amount over 1,000 with thousands separators, in the tiles, pills and columns", () => {
    expect(html).toMatch(/<p class="statLabel">Disputable<\/p><p class="statValue"><span class="moneyHeadline ">3,000.00<small class="currency">USD<\/small>/);
    expect(html).toContain('<span class="pill pillGood">3,000.00 USD</span>');
    expect(html).toContain("day 0 1,250.50 USD");
    expect(html).toContain(">12,345.60 USD</td>");
    expect(html).not.toMatch(/\b\d{4,}\.\d{2}\b/);
  });

  it("shows Not signed for a customer with no authorization, and keeps No settings yet in Settings", () => {
    const acme = html.slice(html.indexOf("Acme Imports"));
    expect(acme).toContain("No settings yet");
    expect(acme).toContain('<span class="notSigned">Not signed</span>');
    expect(html).toContain("Valid to 2028-01-10");
  });

  it("sorts by most disputable first and keeps the search and sort controls", () => {
    expect(html.indexOf("Harbor Home Goods")).toBeLessThan(html.indexOf("Acme Imports"));
    expect(html).toContain('id="customer-search"');
    expect(html).toContain('placeholder="Customer or config id"');
    expect(html).toContain('<option value="disputable" selected="">Most disputable</option>');
    expect(html).toContain("No settings yet");
  });
});

describe("customer settings carriers", () => {
  const cards: SettingsCards = {
    customerId: "c1",
    displayName: "Harbor Home Goods",
    headline: "Version 1",
    engagement: [{ label: "Fee", value: "25%" }],
    unreadable: null,
    acceptsReal: false,
    canToggleReal: true,
    carriers: [
      { id: "sample_line", name: null, pursue: true, kind: "Ocean carrier", mark: "Pursue", invoices: null },
      { id: "northbay_line", name: null, pursue: false, kind: "Kind not set", mark: "Do not pursue", invoices: null },
    ],
    terms: [{ title: "sample_line", facts: [{ label: "Carrier", value: "sample_line" }, { label: "Contract", value: "SC-2026-0142" }] }],
    history: [],
  };
  const html = markup(renderToStaticMarkup(createElement(SettingsView, { cards, configId: "harbor_home", config: null, editable: true })));

  it("shows each carrier id through the carrier label, with its kind and mark", () => {
    // A carrier with no stored name now says so before its kind.
    expect(html).toContain('<span class="carrierLabel"><span class="carrierId">sample_line</span></span><span class="sub">Name not set · Ocean carrier</span>');
    expect(html).toContain('<span class="carrierLabel"><span class="carrierId">northbay_line</span></span><span class="sub">Name not set · Kind not set</span>');
    expect(html).toContain('<span class="pill pillGood">Pursue</span>');
    expect(html).toContain('<span class="pill pillNeutral">Do not pursue</span>');
  });

  it("shows a contract term's carrier through the same label", () => {
    expect(html).toContain('<dt>Carrier</dt><dd><span class="carrierLabel"><span class="carrierId">sample_line</span></span></dd>');
    expect(html).toContain('<dt>Contract</dt><dd class="mono">SC-2026-0142</dd>');
  });
});

describe("staff navigation", () => {
  it("links only the pages that exist, marks the current one, and counts the review queue", () => {
    expect(staffLinks("customers", 3)).toEqual([
      { href: "/customers", "aria-current": "page", current: true, label: "Customers" },
      { href: "/review", label: "Review queue", count: 3 },
      { href: "/containers", label: "Containers" },
      { href: "/disputes", label: "Disputes" },
      { href: "/samples", label: "Sample audits" },
    ]);
    expect(staffLinks("containers", null).map((link) => link.label)).toEqual(["Customers", "Review queue", "Containers", "Disputes", "Sample audits"]);
    expect(staffLinks("containers", null)[1]).not.toHaveProperty("count");
  });
});
