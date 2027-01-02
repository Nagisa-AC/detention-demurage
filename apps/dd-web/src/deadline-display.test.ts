import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { addDays } from "dd-core";
import { FindingsTable } from "./app/(signed-in)/customers/findings-table";
import { sendFileByProblem } from "./finding-status";
import type { FindingsBoard, FindingsTableRow } from "./findings-data";
import type { FindingLimitView } from "./findings-view";

const today = "2026-11-30";

describe("terminal deadline display", () => {
  it("warns at 60 days, stays quiet at 61, and marks the day after", () => {
    const quiet = render(limit("quiet", addDays(today, 61)));
    const soon = render(limit("soon", addDays(today, 60)));
    const past = render(limit("past", addDays(today, -1)));
    expect(quiet).not.toContain("time limit soon");
    expect(quiet).not.toContain("time limit passed");
    expect(quiet).toContain("0 within 60 days · 0 past the estimated file-by");
    expect(soon).toContain(`Legal time limit soon · estimated file by ${addDays(today, 60)}`);
    expect(soon).toContain("1 within 60 days · 0 past the estimated file-by");
    expect(past).toContain("Estimated legal time limit passed. Review required.");
    expect(past).toContain("0 within 60 days · 1 past the estimated file-by");
    expect(soon).toContain("Estimated legal file-by date");
  });

  it("shows a null result as Not checked and never as open", () => {
    const html = render({
      findingId: "old",
      timeLimit: null,
      fileBy: null,
      defenseOnly: false,
      unknownReason: null,
      partyKind: null,
    });
    expect(html).toContain("Legal time limit not checked");
    expect(html).toContain("Outside time limits");
    expect(html).not.toContain(">Open<");
    expect(html).not.toContain("Legal time limit open");
  });

  it("keeps an excluded finding in its group and says why it is excluded", () => {
    const replaced = render(limit("replaced", addDays(today, 61)), { supersededBy: "SYN-9" });
    expect(replaced).toContain("Disputable");
    expect(replaced).toContain("Excluded — replaced by SYN-9");
    const refused = render(limit("refused", addDays(today, 61)), { doNotPursue: true });
    expect(refused).toContain("Disputable");
    expect(refused).toContain("Excluded — do not pursue");
  });

  it("shows whether an invoice is marked unpaid and only the matching action", () => {
    const clear = render(limit("clear", addDays(today, 61)));
    expect(clear).toContain("Not marked unpaid");
    expect(clear).toContain("Still unpaid");
    expect(clear).not.toContain("Withdraw unpaid mark");
    const marked = render(limit("marked", addDays(today, 61)), { unpaid: true });
    expect(marked).toContain("Marked unpaid");
    expect(marked).toContain("Withdraw unpaid mark");
    expect(marked).not.toContain("Still unpaid");
  });
});

describe("terminal file-by send check", () => {
  it("refuses a missing or invalid file-by and allows the deadline day", () => {
    expect(sendFileByProblem(today, null)).toBe("Estimated file-by is missing.");
    expect(sendFileByProblem(today, "not-a-date")).toBe("Estimated file-by is missing.");
    expect(sendFileByProblem(today, "2026-11-29")).toBe("Estimated deadline passed.");
    expect(sendFileByProblem(today, "2026-11-30")).toBeNull();
  });
});

function render(
  item: FindingLimitView,
  extra?: { doNotPursue?: boolean; supersededBy?: string; unpaid?: boolean },
): string {
  return renderToStaticMarkup(createElement(FindingsTable, { customerId: "customer-1", board: board(item, extra), today }));
}

function limit(id: string, fileBy: string): FindingLimitView {
  return { findingId: id, timeLimit: "open", fileBy, defenseOnly: false, unknownReason: null, partyKind: "terminal" };
}

function board(
  item: FindingLimitView,
  extra?: { doNotPursue?: boolean; supersededBy?: string; unpaid?: boolean },
): FindingsBoard {
  const slice = {
    checks: [],
    amounts: [],
    disputable: "10.00",
    recorded: true,
    doNotPursue: extra?.doNotPursue === true,
    supersededBy: extra?.supersededBy ?? "",
    findingId: item.findingId,
    daysWarn: false,
    manual: false,
    needsInfo: false,
    notes: [],
    undetermined: false,
    limits: [item],
  };
  const row: FindingsTableRow = {
    invoiceId: "invoice-1",
    number: "SYN-1",
    carrier: "Terminal",
    initials: "TE",
    container: null,
    bl: null,
    pages: 1,
    billed: "10.00",
    currency: "USD",
    invoiceDate: "2026-02-01",
    days: 1,
    refused: false,
    partyNote: null,
    replacesNumber: null,
    replacedByNumber: null,
    unpaid: extra?.unpaid === true,
    day0: slice,
    day1: slice,
  };
  return {
    ranAt: "2026-11-30T16:00:00.000Z",
    settingsVersion: 1,
    day0Total: { amount: "10.00", currency: "USD" },
    day1Total: { amount: "10.00", currency: "USD" },
    day0Defense: { amount: "0.00", currency: "USD" },
    day1Defense: { amount: "0.00", currency: "USD" },
    approved: 1,
    waiting: 0,
    rows: [row],
  };
}
