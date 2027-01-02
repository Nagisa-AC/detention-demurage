import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConventionSlice, FindingsBoard, FindingsTableRow } from "../../../findings-data";
import { windowLines, type FindingLimitView } from "../../../findings-view";
import { FindingsTable, findingLinks } from "./findings-table";

const today = "2026-12-01";

describe("customer findings table links", () => {
  it("gives each finding its own link, named by what it opens, and keeps the invoice linked to review", () => {
    const html = render(
      row("inv-3", "SYN-1003", {
        checks: [
          {
            label: "Late invoice",
            reason: "issued 2026-04-08",
            findingIds: ["f-late"],
          },
        ],
        limits: [limit("f-late", "open")],
      }),
    );
    const links = anchors(html);
    expect(links).toContainEqual({
      href: "/customers/c-1/findings/f-late",
      label: "Open finding: Late invoice, SYN-1003",
      text: "Late invoice",
      className: "check-link",
    });
    expect(links).toContainEqual(
      expect.objectContaining({
        href: "/review/inv-3",
        label: "Open invoice: SYN-1003",
        className: "inv",
      }),
    );
    // The invoice cell no longer opens a finding.
    expect(links.filter((link) => link.className === "inv").every((link) => link.href === "/review/inv-3")).toBe(true);
  });

  it("shows two links for an invoice with two findings, in the check cell and in the row menu", () => {
    const html = render(
      row("inv-4", "SYN-1004", {
        checks: [
          {
            label: "Late invoice",
            reason: "issued late",
            findingIds: ["f-late"],
          },
          {
            label: "Free time",
            reason: "two days too many",
            findingIds: ["f-free"],
          },
        ],
        limits: [limit("f-late", "expired"), limit("f-free", "open")],
      }),
    );
    const cell = anchors(html).filter((link) => link.className === "check-link");
    expect(cell.map((link) => [link.href, link.label])).toEqual([
      ["/customers/c-1/findings/f-late", "Open finding: Late invoice, SYN-1004"],
      ["/customers/c-1/findings/f-free", "Open finding: Free time, SYN-1004"],
    ]);
    const menu = menuLinks(html);
    expect(menu.map((link) => link.text)).toEqual(["Open finding: Late invoice", "Open finding: Free time", "Invoice"]);
    expect(menu.slice(0, 2).map((link) => link.href)).toEqual(["/customers/c-1/findings/f-late", "/customers/c-1/findings/f-free"]);
    // The finding entries sit above the unpaid controls.
    const panel = html.slice(html.indexOf('class="row-menu-panel"'));
    expect(panel.indexOf("Open finding: Free time")).toBeLessThan(panel.indexOf("Still unpaid"));
  });

  it("links each finding of a check that holds two, in stored order", () => {
    const html = render(
      row("inv-5", "SYN-1005", {
        checks: [
          {
            label: "Free time · 2",
            reason: "a · b",
            findingIds: ["f-a", "f-b"],
          },
        ],
        limits: [limit("f-a", "open"), limit("f-b", "unknown")],
      }),
    );
    const cell = anchors(html).filter((link) => link.className === "check-link");
    expect(cell.map((link) => [link.href, link.text, link.label])).toEqual([
      ["/customers/c-1/findings/f-a", "Free time 1 of 2", "Open finding: Free time 1 of 2, SYN-1005"],
      ["/customers/c-1/findings/f-b", "Free time 2 of 2", "Open finding: Free time 2 of 2, SYN-1005"],
    ]);
    expect(menuLinks(html).map((link) => link.text)).toEqual([
      "Open finding: Free time 1 of 2",
      "Open finding: Free time 2 of 2",
      "Invoice",
    ]);
  });

  it("renders the dispute window as muted text, never as a link", () => {
    const html = render(
      row("inv-6", "SYN-1006", {
        checks: [
          {
            label: "Late invoice",
            reason: "issued late",
            findingIds: ["f-open"],
          },
          {
            label: "Free time",
            reason: "too many days",
            findingIds: ["f-closed"],
          },
          {
            label: "Arithmetic",
            reason: "does not add up",
            findingIds: ["f-unknown"],
          },
        ],
        limits: [limit("f-open", "open"), limit("f-closed", "expired"), limit("f-unknown", "unknown")],
      }),
    );
    expect(html).toContain('<div class="why window">Legal time limit open</div>');
    expect(html).toContain('<div class="why window">Legal time limit passed</div>');
    expect(html).toContain('<div class="why window">Legal time limit unknown · A charge date is missing</div>');
    expect(html).not.toContain(">Open<");
    for (const link of anchors(html)) expect(link.text).not.toMatch(/Legal time limit/);
    // The limit groups above the table use the same wording.
    expect(html).toMatch(/SYN-1006<\/a> · Legal time limit open/);
  });

  it("shows why an amount is held with its deadline, in place of a figure, and how a counted amount was made", () => {
    const check = { label: "Free time", reason: "too many days", findingIds: ["f-held"] };
    const held = render(
      row("inv-7", "SYN-1007", {
        checks: [check],
        limits: [limit("f-held", "open")],
        recorded: true,
        held: { reasons: ["The same days are billed on invoice SYN-1001."], deadline: "Dispute deadline on the invoice: 30 days (page 1)." },
      }),
    );
    expect(held).toContain("Amount held. The same days are billed on invoice SYN-1001. Dispute deadline on the invoice: 30 days (page 1).");
    expect(held).toContain('<span class="none">Held</span>');
    const counted = render(row("inv-8", "SYN-1008", { checks: [check], limits: [limit("f-held", "open")], calculation: "500.00 free time + 300.00 already billed on an earlier invoice" }));
    expect(counted).toContain("500.00 free time + 300.00 already billed on an earlier invoice");
    expect(counted).not.toContain("Amount held");
  });

  it("words every window state as a status", () => {
    expect(windowLines(limit("a", "open"), today)).toEqual(["Legal time limit open"]);
    expect(windowLines(limit("a", "expired"), today)).toEqual(["Legal time limit passed"]);
    expect(windowLines(limit("a", null), today)).toEqual(["Legal time limit not checked"]);
    expect(windowLines({ ...limit("a", "open"), defenseOnly: true }, today)).toEqual(["Defense only — for review", "Legal time limit open"]);
    expect(windowLines(limit("a", "straddles"), today)).toEqual([
      "Legal time limit unknown · Charge dates fall on both sides of a boundary.",
    ]);
    expect(windowLines(limit("a", "contract"), today)).toEqual(["Contract review — FMC eligibility not assessed"]);
    expect(windowLines({ ...limit("a", "open"), partyKind: "terminal", fileBy: "2027-06-01" }, today)).toEqual([
      "Legal time limit open",
      "Estimated legal file-by date 2027-06-01",
    ]);
  });

  it("links nothing for a check with no stored finding", () => {
    expect(findingLinks("c-1", "SYN-1", [{ label: "Late invoice", reason: "", findingIds: [] }])).toEqual([]);
    const html = render(row("inv-7", "SYN-1007", { checks: [], limits: [] }));
    expect(html).not.toContain("/findings/");
    expect(menuLinks(html).map((link) => link.text)).toEqual(["Invoice"]);
  });
});

type Anchor = {
  href: string;
  label: string | null;
  text: string;
  className: string | null;
};

function anchors(html: string): Anchor[] {
  return [...html.matchAll(/<a([^>]*)>([\s\S]*?)<\/a>/g)].map((match) => {
    const attrs = match[1] ?? "";
    return {
      href: /href="([^"]*)"/.exec(attrs)?.[1] ?? "",
      label: /aria-label="([^"]*)"/.exec(attrs)?.[1] ?? null,
      text: (match[2] ?? "").replace(/<[^>]+>/g, "").replace(/<!-- -->/g, ""),
      className: /class="([^"]*)"/.exec(attrs)?.[1] ?? null,
    };
  });
}

function menuLinks(html: string): Anchor[] {
  const start = html.indexOf('class="row-menu-panel"');
  const end = html.indexOf("</div>", start);
  return anchors(html.slice(start, end));
}

function limit(findingId: string, timeLimit: string | null): FindingLimitView {
  return {
    findingId,
    timeLimit,
    fileBy: null,
    defenseOnly: false,
    unknownReason: timeLimit === "unknown" ? "missing_date" : null,
    partyKind: "ocean_carrier",
  };
}

function row(invoiceId: string, number: string, patch: Pick<ConventionSlice, "checks" | "limits"> & Partial<ConventionSlice>): FindingsTableRow {
  const slice: ConventionSlice = {
    amounts: patch.checks.map(() => "10.00"),
    disputable: null,
    recorded: false,
    doNotPursue: false,
    supersededBy: "",
    findingId: patch.checks[0]?.findingIds[0] ?? null,
    daysWarn: false,
    manual: false,
    needsInfo: false,
    notes: [],
    undetermined: false,
    ...patch,
  };
  return {
    invoiceId,
    number,
    carrier: "Sample Line",
    initials: "SL",
    container: null,
    bl: null,
    pages: 1,
    billed: "100.00",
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
}

function render(item: FindingsTableRow): string {
  const board: FindingsBoard = {
    ranAt: "2026-12-01T14:00:00Z",
    settingsVersion: 1,
    day0Total: null,
    day1Total: null,
    approved: 1,
    waiting: 0,
    rows: [item],
  };
  return renderToStaticMarkup(createElement(FindingsTable, { customerId: "c-1", board, today }));
}
