import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FindingsTable } from "./app/(signed-in)/customers/findings-table";
import { invoiceNeedsInfo, type FindingsBoard, type FindingsTableRow } from "./findings-data";

const printed = "SYN-1006";
const originalId = "00000000-0000-4000-8000-0000000000a1";
const reissueId = "00000000-0000-4000-8000-0000000000a2";
const otherId = "00000000-0000-4000-8000-0000000000a3";

describe("needs info for two invoices with one printed number", () => {
  it("shows the state on the reissue only, for both day counts", () => {
    const day0 = [{ invoice_id: printed, invoice_db_id: reissueId, rule: "R2" }];
    const day1 = [{ invoice_id: printed, invoice_db_id: reissueId, rule: "R2" }];
    const html = renderBoard([
      row(originalId, printed, invoiceNeedsInfo(day0, { id: originalId, number: printed }), invoiceNeedsInfo(day1, { id: originalId, number: printed })),
      row(reissueId, printed, invoiceNeedsInfo(day0, { id: reissueId, number: printed }), invoiceNeedsInfo(day1, { id: reissueId, number: printed })),
    ]);
    expect(invoiceNeedsInfo(day0, { id: reissueId, number: printed })).toBe(true);
    expect(invoiceNeedsInfo(day1, { id: reissueId, number: printed })).toBe(true);
    expect(invoiceNeedsInfo(day0, { id: originalId, number: printed })).toBe(false);
    expect(invoiceNeedsInfo(day1, { id: originalId, number: printed })).toBe(false);
    expect(statuses(html)).toEqual(["Passed every check", "Needs review"]);
    expect(shownNumbers(html)).toEqual([printed, printed]);
  });

  it("shows the state on one party when another biller printed the same number", () => {
    const day0 = [{ invoice_id: printed, invoice_db_id: otherId, rule: "R2" }];
    const day1 = [{ invoice_id: printed, invoice_db_id: otherId, rule: "R2" }];
    const html = renderBoard([
      row(originalId, printed, invoiceNeedsInfo(day0, { id: originalId, number: printed }), invoiceNeedsInfo(day1, { id: originalId, number: printed })),
      row(otherId, printed, invoiceNeedsInfo(day0, { id: otherId, number: printed }), invoiceNeedsInfo(day1, { id: otherId, number: printed })),
    ]);
    expect(invoiceNeedsInfo(day0, { id: otherId, number: printed })).toBe(true);
    expect(invoiceNeedsInfo(day1, { id: otherId, number: printed })).toBe(true);
    expect(invoiceNeedsInfo(day0, { id: originalId, number: printed })).toBe(false);
    expect(invoiceNeedsInfo(day1, { id: originalId, number: printed })).toBe(false);
    expect(statuses(html)).toEqual(["Passed every check", "Needs review"]);
    expect(shownNumbers(html)).toEqual([printed, printed]);
  });

  it("renders an older summary that stored only the printed number", () => {
    const day0 = [{ invoice_id: printed, rule: "R2" }];
    const day1 = [{ invoice_id: printed, rule: "R2" }];
    const html = renderBoard([
      row(originalId, printed, invoiceNeedsInfo(day0, { id: originalId, number: printed }), invoiceNeedsInfo(day1, { id: originalId, number: printed })),
      row(otherId, "SYN-9", invoiceNeedsInfo(day0, { id: otherId, number: "SYN-9" }), invoiceNeedsInfo(day1, { id: otherId, number: "SYN-9" })),
    ]);
    expect(invoiceNeedsInfo(day0, { id: originalId, number: printed })).toBe(true);
    expect(invoiceNeedsInfo(day1, { id: originalId, number: printed })).toBe(true);
    expect(invoiceNeedsInfo(day0, { id: otherId, number: "SYN-9" })).toBe(false);
    expect(invoiceNeedsInfo(day1, { id: otherId, number: "SYN-9" })).toBe(false);
    expect(statuses(html)).toEqual(["Needs review", "Passed every check"]);
    expect(shownNumbers(html)).toEqual([printed, "SYN-9"]);
  });

  it("shows an undetermined amount and a reason even when another finding is present", () => {
    const reason = "Confirmed absent: Total amount due. The disputable amount is undetermined.";
    const overlap = "The overlapping charge amount cannot be established from the printed invoice. Additional billing information is required.";
    const html = renderBoard([
      {
        ...row(originalId, printed, false, false),
        day0: { ...slice(false), undetermined: true, notes: [reason], needsInfo: true },
        day1: { ...slice(false), undetermined: true, notes: [reason], needsInfo: true },
      },
      {
        ...row(otherId, "SYN-9", true, true),
        day0: {
          ...slice(true),
          checks: [{ label: "Arithmetic", reason: "The line is high.", findingIds: ["f-arith"] }],
          amounts: ["40.00"],
          notes: [overlap],
        },
        day1: {
          ...slice(true),
          checks: [{ label: "Arithmetic", reason: "The line is high.", findingIds: ["f-arith"] }],
          amounts: ["40.00"],
          notes: [overlap],
        },
      },
    ]);
    expect(html).toContain("Undetermined");
    expect(html).toContain("Total amount due");
    expect(html).toContain(overlap);
    expect(html).not.toContain("Passed every check");
    expect(html).toContain("Needs review");
  });
});

function statuses(html: string): string[] {
  return [...html.matchAll(/<td(?: class="none")?>(Passed every check|Needs review)<\/td>/g)].map((match) => match[1] ?? "");
}

function shownNumbers(html: string): string[] {
  return [...html.matchAll(/<span class="mono2">([^<]*)<\/span>/g)].map((match) => match[1] ?? "");
}

function renderBoard(rows: FindingsTableRow[]): string {
  const board: FindingsBoard = {
    ranAt: "",
    settingsVersion: 1,
    day0Total: null,
    day1Total: null,
    approved: rows.length,
    waiting: 0,
    rows,
  };
  return renderToStaticMarkup(createElement(FindingsTable, { customerId: "customer-1", board }));
}

function row(id: string, number: string, day0: boolean, day1: boolean): FindingsTableRow {
  return {
    invoiceId: id,
    number,
    carrier: "Sample",
    initials: "S",
    container: null,
    bl: null,
    pages: 1,
    billed: "100.00",
    currency: "USD",
    invoiceDate: "2026-02-20",
    days: null,
    refused: false,
    partyNote: null,
    replacesNumber: null,
    replacedByNumber: null,
    day0: slice(day0),
    day1: slice(day1),
  };
}

function slice(needsInfo: boolean): FindingsTableRow["day0"] {
  return {
    checks: [],
    amounts: [],
    disputable: "0.00",
    recorded: true,
    doNotPursue: false,
    supersededBy: "",
    findingId: null,
    daysWarn: false,
    manual: false,
    needsInfo,
    notes: [],
    undetermined: false,
  };
}
