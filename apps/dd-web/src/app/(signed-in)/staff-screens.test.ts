import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ContractCatalog } from "dd-core";
import type { ContainerRow } from "../../containers-data";
import type { ConventionSlice, FindingsBoard, FindingsTableRow } from "../../findings-data";

vi.mock("./firm/save-firm", () => ({ saveFirm: async () => ({ message: "" }) }));
vi.mock("./customers/unpaid-action", () => ({ saveUnpaidAction: async () => ({ message: "" }) }));
vi.mock("./containers/resolve/actions", () => ({ saveDecision: async () => ({ ok: true, message: "" }), undoDecision: async () => ({ ok: true, message: "" }) }));

const { ContainersView } = await import("./containers/containers-view");
const { ResolveView } = await import("./containers/resolve/resolve-view");
const { FirmView } = await import("./firm/firm-view");
const { ContractTermsView } = await import("./customers/contract-terms-view");
const { FindingsTable, recoveredCellText, recoveredNoteText } = await import("./customers/findings-table");
const { contractsOf, termRows } = await import("../../contract-terms");

/** Kit and module class names without their build hashes. */
function markup(html: string): string {
  return html.replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

function render(node: Parameters<typeof renderToStaticMarkup>[0]): string {
  return markup(renderToStaticMarkup(node));
}

describe("Containers (I15)", () => {
  const rows: ContainerRow[] = [
    {
      key: "queue-1", customerId: "c2", customerName: "Acme Imports", container: "CBLU2210044", tripId: null, tripLabel: null, tripNumber: 0, invoices: 2, status: "needs_look",
      byHand: 0, expired: 0, tripNowExists: false, resolveHref: "/containers/resolve?customer=c2&container=CBLU2210044",
    },
    {
      key: "trip-1", customerId: "c1", customerName: "Harbor Home Goods", container: "SLLU0000048", tripId: "t1", tripLabel: "Trip 1, no B/L, from Jan 1, 2026", tripNumber: 1, invoices: 3, status: "matched",
      byHand: 1, expired: 0, tripNowExists: false, resolveHref: null,
    },
    {
      key: "trip-2", customerId: "c1", customerName: "Harbor Home Goods", container: "SLLU0004502", tripId: "t2", tripLabel: "Trip 2, B/L MEDU1, from Mar 2, 2026", tripNumber: 2, invoices: 1, status: "suggested",
      byHand: 0, expired: 0, tripNowExists: false, resolveHref: null,
    },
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
    // Each trip row names its trip, so two trips for one container are told apart.
    expect(html).toContain("Trip 2, B/L MEDU1, from Mar 2, 2026: 1 invoice, linked automatically, not confirmed");
    expect(html).toMatch(/href="\/customers\/c1\/trips\/t1"[^>]*>Open</);
    expect(html).toMatch(/href="\/customers\/c1\/trips\/t2"[^>]*>Review</);
    // Resolve opens staff matching. It used to be a disabled button with "Linking by hand is not built yet."
    expect(html).toMatch(/href="\/containers\/resolve\?customer=c2&amp;container=CBLU2210044"[^>]*>Resolve</);
    expect(html).not.toContain("Linking by hand is not built yet.");
    expect(html).toContain("Trip 1, no B/L, from Jan 1, 2026: 3 invoices, 1 line linked by hand");
    expect(html).not.toContain("Decided no trip, but a trip now exists");
    expect(html).toContain('class="table tableStack"');
  });

  it("renders with no data", () => {
    const html = render(createElement(ContainersView, { rows: [] }));
    expect(html).toContain("No containers yet. They appear once an approved invoice names one.");
    expect(html).not.toContain("Linking by hand is not built yet.");
  });

  it("lists no-trip decisions to reopen, and a separate section when a trip now exists for one", () => {
    const noTrip: ContainerRow = {
      key: "none-1", customerId: "c2", customerName: "Acme Imports", container: "CBLU2210044", tripId: null, tripLabel: null, tripNumber: 0, invoices: 1, status: "no_trip",
      byHand: 0, expired: 0, tripNowExists: true, resolveHref: "/containers/resolve?customer=c2&container=CBLU2210044",
    };
    const expired: ContainerRow = { ...required(rows[0]), key: "queue-2", expired: 1, invoices: 1 };
    const html = render(createElement(ContainersView, { rows: [noTrip, expired] }));
    expect(html).toContain("Decided no trip, but a trip now exists");
    expect(html).toContain("1 invoice, decided by hand: belongs to no trip");
    expect(html).toContain("No trip (by hand)");
    expect(html).toContain("1 invoice, not linked to a trip. Earlier decision expired");
    // Listed in its own section and in the full list.
    expect(html.split("decided by hand: belongs to no trip").length - 1).toBe(2);
  });
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing");
  return value;
}

describe("Containers → Resolve", () => {
  const trip = { id: "t1", label: "Trip 1, no B/L, from 2026-01-01", blNumber: null, port: "Newark", createdAt: "2026-12-01T00:00:00.000Z", lines: [{ invoiceNumber: "SYN-1", from: "2026-01-01", to: "2026-01-10", byHand: false }] };
  const line = {
    id: "l1", label: "SYN-3 · line 1, page 2", invoiceId: "i1", invoiceNumber: "SYN-3", page: 2, container: "SLLU0000027", containerValid: true,
    charge: "demurrage", from: "2026-01-08", to: "2026-03-05", days: 2, amount: "20.00", currency: "USD", invoiceRevision: "3", lineRevision: "1",
    open: null, expired: { linkId: "k0", note: "Earlier decision expired: line was edited on Dec 14, 2026." },
    assessment: ["The invoice has no B/L. Its charge dates overlap 2 trips (Trip 1, Trip 2) for this container, so the checks can't pick one."],
    candidates: [trip], overlapping: ["t1"], sameBl: [],
  };

  it("shows the line, why it is queued as a current assessment, the trips, no trip, a required reason, and History", () => {
    const html = render(
      createElement(ResolveView, {
        page: {
          customerId: "c1", customerName: "Harbor Home Goods", container: "SLLU0000027",
          lines: [
            line,
            { ...line, id: "l2", label: "SYN-3 · line 2, page 2", expired: null, assessment: null,
              open: { id: "k1", kind: "no_trip" as const, tripId: null, text: "Belongs to no trip", reason: "Storage charge.", by: "Ada", at: "Dec 14, 2026, 1:00 PM ET", tripNowExists: true } },
          ],
          history: [
            { id: "k1", lineThen: "SYN-3 · line 2, page 2", lineNow: "SYN-3 · line 2, page 2", text: "Belongs to no trip", reason: "Storage charge.", by: "Ada", at: "Dec 14, 2026, 1:00 PM ET", ended: null, live: true, assessment: ["Saved then."] },
            { id: "k0", lineThen: "SYN-3 · line 3, page 2", lineNow: "SYN-3 · line 1, page 2", text: "Linked to Trip 1", reason: "Same booking.", by: "Bea", at: "Dec 13, 2026, 9:00 AM ET", ended: "Expired Dec 14, 2026, 10:00 AM ET: line was edited.", live: false, assessment: [] },
          ],
        },
      }),
    );
    expect(html).toContain("Match SLLU0000027 by hand");
    // Lines are named by their place on the invoice, never by the internal line id.
    expect(html).toContain("SYN-3 · line 1, page 2");
    expect(html).not.toContain("ln_");
    // History tells the line's number when decided from its number now.
    expect(html).toContain("Line when decided: SYN-3 · line 3, page 2 (now SYN-3 · line 1, page 2)");
    expect(html).toContain("Line when decided: SYN-3 · line 2, page 2. By Ada");
    // The trip choices use the kit table that stacks labels beside values on phones.
    expect(html).toContain("tableBeside");
    expect(html).toContain('<a href="/review/i1">SYN-3</a>');
    expect(html).toContain("Current assessment");
    expect(html).toContain("overlap 2 trips");
    expect(html).toContain("Earlier decision expired: line was edited on Dec 14, 2026.");
    expect(html).toContain('href="#decision-k0"');
    expect(html).toContain('id="decision-k0"');
    expect(html).toContain("Trip 1, no B/L, from 2026-01-01");
    expect(html).toContain("Dates overlap");
    expect(html).toContain("Belongs to no trip");
    expect(html).toMatch(/<input[^>]*required=""[^>]*>/);
    expect(html).toContain("Save decision");
    // The decided line: what was decided, the trip-now-exists warning, move and undo.
    expect(html).toContain("A trip now exists");
    expect(html).toContain("Replace decision");
    expect(html).toContain("Undo decision");
    expect(html).toContain("Assessment when decided");
    // Nothing on this page speaks of money changing.
    expect(html).toContain("A decision never changes amounts, findings or the customer&#x27;s totals.");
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

  it("renders with data: the highest version, its stored terms with sources and statuses, and the contract picker", () => {
    const contracts = contractsOf(catalog);
    // Superseded version 1 stays hidden.
    expect(contracts.map((item) => `${item.reference} ${item.versions.map((version) => `v${version.version}`).join(",")}`)).toEqual([
      "CB-TARIFF v1",
      "SC-2026-HHG v2",
    ]);
    const html = render(
      createElement(ContractTermsView, { customer, contracts, selected: "k1", names: { sample_line: "Sample Line", cobalt: null } }),
    );
    expect(html).toContain("Contract terms · SC-2026-HHG");
    expect(html).toContain("Sample Line · sample_line service contract · version 2 · effective Jan 1, 2026 – Dec 31, 2026");
    expect(html).toContain("Demurrage free time");
    expect(html).toContain("Demurrage weekends and holidays");
    expect(html).toContain("Counted");
    expect(html).toContain("Demurrage rate, days 1–4");
    expect(html).toContain("Demurrage rate, day 5+");
    expect(html).toContain("1,250.00 USD");
    expect(html).toContain("§ 4.2 · p.14");
    expect(html).toContain("§ 5.2</code>");
    expect(html).toContain("<h2>Stored terms for this version</h2>");
    expect(html).not.toContain("Terms the checks will use");
    expect(html).toContain("Version 2 · Jan 1, 2026 – Dec 31, 2026");
    // A term that needs a second look is not presented as accepted.
    expect(html).toContain('<span class="pill pillWarn">Not confirmed · needs second look</span>');
    expect(html).toContain("1 term is not confirmed.");
    expect(html.match(/pillGood">Confirmed</g)).toHaveLength(4);
    // One version in effect: no version picker.
    expect(html).not.toContain('aria-label="Version"');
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
    expect(html).toContain("This version has no stored terms.");
    expect(html).not.toContain("not confirmed.");
  });

  it("makes every non-superseded version selectable, defaulting to the highest, and labels the one shown", () => {
    const amended: ContractCatalog = [
      { ...catalog[0]!, id: "old", version: 1, supersededBy: "w2" },
      {
        ...catalog[1]!,
        id: "w2",
        version: 2,
        effectiveFrom: "2025-01-01",
        effectiveTo: "2025-12-31",
        supersededBy: null,
        terms: [catalog[1]!.terms[0]!],
      },
      {
        ...catalog[1]!,
        id: "w3",
        version: 3,
        effectiveFrom: "2026-01-01",
        effectiveTo: null,
        supersededBy: null,
        terms: [{ ...catalog[1]!.terms[0]!, freeDays: 7 } as ContractCatalog[number]["terms"][number]],
      },
    ];
    const contracts = contractsOf(amended);
    expect(contracts[0]!.versions.map((version) => version.version)).toEqual([3, 2]);
    const view = (selectedVersion: number | null) =>
      render(createElement(ContractTermsView, { customer, contracts, selected: "k1", selectedVersion, names: {} }));

    const latest = view(null);
    expect(latest).toContain('aria-label="Version"');
    expect(latest).toMatch(/href="\/customers\/c1\/contracts\?contract=k1&amp;version=3"[^>]*aria-current="page">Version 3 · from Jan 1, 2026</);
    expect(latest).toMatch(/href="\/customers\/c1\/contracts\?contract=k1&amp;version=2"[^>]*>Version 2 · Jan 1, 2025 – Dec 31, 2025</);
    expect(latest).not.toContain("version=1");
    expect(latest).toContain("version 3 · effective from Jan 1, 2026");
    expect(latest).toMatch(/>7<\/span>/);
    expect(latest).toMatch(/<button[^>]*disabled=""[^>]*>Save version 4<\/button>/);

    const earlier = view(2);
    expect(earlier).toMatch(/href="[^"]*version=2"[^>]*aria-current="page">Version 2/);
    expect(earlier).toContain("version 2 · effective Jan 1, 2025 – Dec 31, 2025");
    expect(earlier).toContain("Version 2 · Jan 1, 2025 – Dec 31, 2025</span>");
    expect(earlier).toMatch(/>5<\/span>/);
    expect(earlier).not.toMatch(/>7<\/span>/);

    // A superseded or unknown version number shows the highest.
    expect(view(1)).toContain("version 3 · effective from Jan 1, 2026");
    expect(view(9)).toContain("version 3 · effective from Jan 1, 2026");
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
    checks: [{ label: "Free time", reason: "Two days too many", findingIds: ["f1"] }],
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

  it("with several findings, keeps the checks amount and adds a labelled note for the lead finding", () => {
    const several = {
      checks: [
        { label: "Free time", reason: "Two days too many", findingIds: ["f1"] },
        { label: "Arithmetic", reason: "Total does not add up", findingIds: ["f2"] },
      ] as ConventionSlice["checks"],
      amounts: ["500.00", "250.00"],
      disputable: "750.00",
      leadRule: "R3",
    };
    const full = table({ ...several, recovered: { recovered: "500.00", agreed: "500.00", currency: "USD", partial: false } });
    expect(full).toContain('<span class="pill">750.00</span>');
    expect(full).not.toContain("Recovered 500.00");
    expect(full).toContain('<div class="why recovered-note">SYN-1002 free time: recovered 500.00</div>');
    const partial = table({ ...several, recovered: { recovered: "100.00", agreed: "500.00", currency: "USD", partial: true } });
    expect(partial).toContain('<span class="pill">750.00</span>');
    expect(partial).toContain('<div class="why recovered-note">SYN-1002 free time: 100.00 of 500.00 recovered</div>');
    // Nothing recovered: no note.
    expect(table(several)).not.toContain("recovered-note");
    expect(recoveredNoteText("SYN-1004", null, { recovered: "1.00", agreed: null, currency: "USD", partial: false })).toBe(
      "SYN-1004 lead finding: recovered 1.00",
    );
  });
});
