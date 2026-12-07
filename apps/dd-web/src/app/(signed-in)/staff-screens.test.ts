import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ContractCatalog } from "dd-core";
import type { CaseRow } from "../../cases-data";
import type { ContainerRow } from "../../containers-data";
import type { ConventionSlice, FindingsBoard, FindingsTableRow } from "../../findings-data";

vi.mock("./firm/save-firm", () => ({ saveFirm: async () => ({ message: "" }) }));
vi.mock("./customers/unpaid-action", () => ({ saveUnpaidAction: async () => ({ message: "" }) }));

const { CasesView } = await import("./cases/cases-view");
const { ContainersView } = await import("./containers/containers-view");
const { FirmView } = await import("./firm/firm-view");
const { ContractTermsView } = await import("./customers/contract-terms-view");
const { FindingsTable, recoveredCellText } = await import("./customers/findings-table");
const { caseSteps, deadlinesThisWeek } = await import("../../cases-data");
const { contractsOf, termRows } = await import("../../contract-terms");

/** Kit and module class names without their build hashes. */
function markup(html: string): string {
  return html.replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

function render(node: Parameters<typeof renderToStaticMarkup>[0]): string {
  return markup(renderToStaticMarkup(node));
}

const TODAY = "2026-12-07";

function caseRow(patch: Partial<CaseRow>): CaseRow {
  return {
    id: "s1",
    customerId: "c1",
    customerName: "Harbor Home Goods",
    invoiceId: "i1",
    invoiceNumber: "SYN-1002",
    carrier: "Sample Line",
    rule: "R3",
    status: "approved",
    amount: "1600.00",
    currency: "USD",
    approvalSource: "customer",
    sentOn: null,
    findingId: "f1",
    fileBy: "2026-12-10",
    ...patch,
  };
}

describe("Cases (I09)", () => {
  const rows = [
    caseRow({}),
    caseRow({ id: "s2", invoiceNumber: "SYN-1003", status: "disputed", rule: "R2", amount: "1400.00", sentOn: "2026-12-01", fileBy: null }),
    caseRow({ id: "s3", invoiceNumber: "SYN-1004", status: "realized", rule: "R5", amount: "0.00", findingId: null }),
  ];

  it("renders with data: tabs with counts, the open rows, the deadline pill, and the first row open beside the table", () => {
    const html = render(createElement(CasesView, { rows, tab: "open", selected: null, today: TODAY }));
    expect(html).toContain("One case per customer, carrier and ground");
    expect(html).toContain("1 deadline in the next 7 days");
    expect(html).toMatch(/href="\/cases\?tab=open" class="tabLink" aria-current="page">Open<span class="tabLinkCount">1<\/span>/);
    expect(html).toContain('Waiting on carrier<span class="tabLinkCount">1</span>');
    expect(html).toContain('Closed<span class="tabLinkCount">1</span>');
    expect(html).toContain("SYN-1002");
    expect(html).not.toContain("SYN-1003");
    expect(html).toContain("1,600.00");
    expect(html).toContain("Ready to send");
    expect(html).toContain("File by Dec 10, 2026");
    expect(html).toContain('<tr aria-current="true">');
    expect(html).toContain('<ol class="steps stepsList" aria-label="Case steps">');
    expect(html).toContain('href="/customers/c1/findings/f1"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Approve package<\/button>/);
    expect(html).toContain("Dispute packages are not built yet.");
    expect(html).toContain("Each finding is its own case for now.");
    // Every cell carries its header, so rows stack at 390px instead of scrolling sideways.
    expect(html).toContain('class="table tableStack"');
    expect(html).toContain('data-label="Next deadline"');
  });

  it("opens the chosen case, and a closed case with no finding links to the customer", () => {
    const html = render(createElement(CasesView, { rows, tab: "closed", selected: "s3", today: TODAY }));
    expect(html).toContain("SYN-1004");
    expect(html).toContain("Recovered");
    expect(html).toContain('href="/customers/c1"');
    expect(html).not.toContain("SYN-1002");
  });

  it("renders with no data: an empty table, no deadline pill and no side panel", () => {
    const html = render(createElement(CasesView, { rows: [], tab: "open", selected: null, today: TODAY }));
    expect(html).toContain("No cases yet. A finding becomes a case once it is validated.");
    expect(html).not.toContain("deadline in the next 7 days");
    expect(html).not.toContain("Case steps");
  });

  it("puts each status on its step and counts only open file-by dates within 7 days", () => {
    expect(caseSteps("approved").map((step) => step.state)).toEqual(["done", "done", "current", "todo", "todo", "todo"]);
    expect(caseSteps("realized").every((step) => step.state === "done")).toBe(true);
    expect(caseSteps("dropped").some((step) => step.state === "current")).toBe(false);
    expect(
      deadlinesThisWeek(
        [caseRow({ fileBy: "2026-12-14" }), caseRow({ fileBy: "2026-12-15" }), caseRow({ fileBy: "2026-12-06" }), caseRow({ status: "disputed", fileBy: "2026-12-08" })],
        TODAY,
      ),
    ).toBe(1);
  });
});

describe("Containers (I15)", () => {
  const rows: ContainerRow[] = [
    { key: "queue-1", customerId: "c2", customerName: "Acme Imports", container: "CBLU2210044", tripId: null, invoices: 2, status: "needs_look" },
    { key: "trip-1", customerId: "c1", customerName: "Harbor Home Goods", container: "SLLU0000048", tripId: "t1", invoices: 3, status: "matched" },
    { key: "trip-2", customerId: "c1", customerName: "Harbor Home Goods", container: "SLLU0004502", tripId: "t2", invoices: 1, status: "suggested" },
  ];

  it("renders with data: the drawn columns, statuses and actions", () => {
    const html = render(createElement(ContainersView, { rows }));
    expect(html).toContain("Containers · Matching");
    expect(html).toContain("Link every invoice to the right container");
    const headers = [...html.matchAll(/<th [^>]*>([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(headers).toEqual(["Customer", "Container", "What we have", "Status", ""]);
    expect(html).toContain("2 invoices, not linked to a trip");
    expect(html).toContain('<span class="pill pillWarn">Needs a look</span>');
    expect(html).toContain('<span class="pill pillGood">Matched</span>');
    expect(html).toContain("1 invoice, linked automatically, not confirmed");
    expect(html).toMatch(/href="\/customers\/c1\/trips\/t1"[^>]*>Open</);
    expect(html).toMatch(/href="\/customers\/c1\/trips\/t2"[^>]*>Review</);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Resolve<\/button>/);
    expect(html).toContain("Linking by hand is not built yet.");
    expect(html).toContain('class="table tableStack"');
  });

  it("renders with no data", () => {
    const html = render(createElement(ContainersView, { rows: [] }));
    expect(html).toContain("No containers yet. They appear once an approved invoice names one.");
    expect(html).not.toContain("Linking by hand is not built yet.");
  });
});

describe("Firm", () => {
  it("renders a saved profile in the kit fields with its version", () => {
    const html = render(
      createElement(FirmView, {
        firm: {
          id: "f1",
          version: 3,
          firmName: "Tidemark Audit",
          cityState: "Newark, NJ",
          replyTo: "audit@example.com",
          signerName: "Ada Park",
          signerTitle: "Partner",
          createdBy: "Ada",
          createdAt: "2026-12-01T15:00:00Z",
        },
      }),
    );
    expect(html).toContain("Firm profile");
    expect(html).toContain("Version 3 · ");
    for (const value of ["Tidemark Audit", "Newark, NJ", "audit@example.com", "Ada Park", "Partner"]) expect(html).toContain(`value="${value}"`);
    for (const name of ["firmName", "cityState", "replyTo", "signerName", "signerTitle"]) expect(html).toContain(`name="${name}"`);
    expect(html).toContain('class="field"');
    expect(html).toContain("Save firm profile");
    expect(html).toContain("The next report uses this version.");
  });

  it("renders with no profile yet", () => {
    const html = render(createElement(FirmView, { firm: null }));
    expect(html).toContain("No profile yet");
    expect(html).toContain('name="firmName" value=""');
    expect(html).toContain("Reports cannot be built until a profile is saved.");
  });
});

describe("Contract terms (I18)", () => {
  const catalog: ContractCatalog = [
    {
      id: "v1",
      contractId: "k1",
      partyId: "sample_line",
      reference: "SC-2026-HHG",
      sourceKind: "service_contract",
      version: 1,
      effectiveFrom: "2026-01-01",
      effectiveTo: "2026-12-31",
      supersededBy: "v2",
      terms: [],
    },
    {
      id: "v2",
      contractId: "k1",
      partyId: "sample_line",
      reference: "SC-2026-HHG",
      sourceKind: "service_contract",
      version: 2,
      effectiveFrom: "2026-01-01",
      effectiveTo: "2026-12-31",
      supersededBy: null,
      terms: [
        { kind: "free_time", charge: "demurrage", freeDays: 5, dayBasis: "calendar", countsWeekendsHolidays: true, status: "confirmed", sourceSection: "4.2", sourcePage: 14 },
        { kind: "rate", charge: "demurrage", fromDay: 1, toDay: 4, perDay: "150.00", currency: "USD", status: "confirmed", sourceSection: "4.3", sourcePage: 14 },
        { kind: "rate", charge: "demurrage", fromDay: 5, toDay: null, perDay: "1250.00", currency: "USD", status: "confirmed", sourceSection: "4.3", sourcePage: 14 },
        { kind: "rate", charge: "detention", fromDay: 1, toDay: null, perDay: "125.00", currency: "USD", status: "needs_second_look", sourceSection: "§ 5.2", sourcePage: null },
      ],
    },
    {
      id: "v3",
      contractId: "k2",
      partyId: "cobalt",
      reference: "CB-TARIFF",
      sourceKind: "carrier_tariff",
      version: 1,
      effectiveFrom: "2026-03-01",
      effectiveTo: null,
      supersededBy: null,
      terms: [],
    },
  ];
  const customer = { id: "c1", displayName: "Harbor Home Goods" };

  it("renders with data: the live version, its terms with sources and statuses, and the contract picker", () => {
    const contracts = contractsOf(catalog);
    expect(contracts.map((item) => `${item.reference} v${item.live.version}`)).toEqual(["CB-TARIFF v1", "SC-2026-HHG v2"]);
    const html = render(
      createElement(ContractTermsView, { customer, contracts, selected: "k1", names: { sample_line: "Sample Line", cobalt: null } }),
    );
    expect(html).toContain("Contract terms · SC-2026-HHG");
    expect(html).toContain("Sample Line · sample_line service contract · effective Jan 1, 2026 – Dec 31, 2026 · version 2");
    expect(html).toContain("Demurrage free time");
    expect(html).toContain("Demurrage weekends and holidays");
    expect(html).toContain("Counted");
    expect(html).toContain("Demurrage rate, days 1–4");
    expect(html).toContain("Demurrage rate, day 5+");
    expect(html).toContain("1,250.00 USD");
    expect(html).toContain("§ 4.2 · p.14");
    expect(html).toContain("§ 5.2</code>");
    expect(html).toContain('<span class="pill pillWarn">Needs second look</span>');
    expect(html).toContain('href="/customers/c1/settings"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save version 3<\/button>/);
    expect(html).toContain("The contract file is not stored yet");
    expect(html).toContain("2 versions stored.");
    expect(html).toMatch(/href="\/customers\/c1\/contracts\?contract=k1"[^>]*aria-current="page">SC-2026-HHG/);
    expect(html).not.toMatch(/\b\d{4,}\.\d{2}\b/);
  });

  it("opens the first contract when none is chosen, and shows an open end date", () => {
    const html = render(createElement(ContractTermsView, { customer, contracts: contractsOf(catalog), selected: null, names: {} }));
    expect(html).toContain("Contract terms · CB-TARIFF");
    expect(html).toContain("effective from Mar 1, 2026");
    expect(html).toContain("This version has no terms the checks can read.");
  });

  it("renders with no contracts", () => {
    const html = render(createElement(ContractTermsView, { customer, contracts: [], selected: null, names: {} }));
    expect(html).toContain("No contract terms are stored for this customer yet.");
    expect(html).toContain('href="/customers/c1/settings"');
    expect(termRows(catalog[1]!)).toHaveLength(5);
  });
});

describe("customer table In dispute column", () => {
  const slice: ConventionSlice = {
    checks: [{ label: "Free time", reason: "Two days too many" }] as ConventionSlice["checks"],
    amounts: ["250.00"],
    disputable: "250.00",
    recorded: true,
    doNotPursue: false,
    supersededBy: "",
    findingId: "f1",
    daysWarn: false,
    manual: false,
    needsInfo: false,
    notes: [],
    undetermined: false,
  };
  const row: FindingsTableRow = {
    invoiceId: "i1",
    number: "SYN-1002",
    carrier: "Sample Line",
    initials: "SL",
    container: null,
    bl: null,
    pages: 1,
    billed: "900.00",
    currency: "USD",
    invoiceDate: "2026-11-01",
    days: 10,
    refused: false,
    partyNote: null,
    replacesNumber: null,
    replacedByNumber: null,
    day0: slice,
    day1: slice,
  };
  function table(patch: Partial<ConventionSlice>): string {
    const board: FindingsBoard = {
      ranAt: "2026-12-05T14:00:00Z",
      settingsVersion: 1,
      day0Total: null,
      day1Total: null,
      approved: 1,
      waiting: 0,
      rows: [{ ...row, day0: { ...slice, ...patch }, day1: { ...slice, ...patch } }],
    };
    return render(createElement(FindingsTable, { customerId: "c1", board, today: "2026-12-05" }));
  }

  it("shows the amount while nothing is recovered", () => {
    expect(table({})).toContain('<span class="pill">250.00</span>');
  });

  it("shows Recovered once the agreed amount is in, and X of Y while partial", () => {
    const full = table({ recovered: { recovered: "250.00", agreed: "250.00", currency: "USD", partial: false } });
    expect(full).toContain('<span class="pill">Recovered 250.00</span>');
    expect(full).not.toContain('<span class="pill">250.00</span>');
    expect(table({ recovered: { recovered: "100.00", agreed: "1250.00", currency: "USD", partial: true } })).toContain(
      '<span class="pill">100.00 of 1,250.00 recovered</span>',
    );
    expect(recoveredCellText({ recovered: "300.00", agreed: null, currency: "USD", partial: false })).toBe("Recovered 300.00");
  });
});
