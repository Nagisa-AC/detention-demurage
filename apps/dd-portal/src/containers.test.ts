import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildContainerList, buildContainerRecord, buildWorkspace, openMoneyOf, type ContainerList as ContainerListData, type ContainerRecord, type WorkspaceInvoiceRow } from "portal";
import { ContainerList } from "./container-list";
import { ContainerRecordView } from "./containers-view";
import { toCard, toRow } from "./model";

// The builder and the views on hand-made rows, shaped exactly as the five portal functions return them.
// The database side (who may read what, and from which invoices) is in dd-web's portal-containers test.

const here = path.dirname(fileURLToPath(import.meta.url));

const A = "SLLU0000048";
const B = "CBLU2201874";
const C = "NBLU7729947";

type Line = { id: string; container: string; amount?: string; from?: string; to?: string };
type Finding = {
  status: string;
  rule?: string;
  amount?: string | null;
  lines?: string[] | null;
  wide?: boolean;
  bucket?: "validated" | "dispute" | "accepted";
  recovered?: { currency: string; amount: string }[];
  currency?: string;
  /** Found on revision 2; the invoice is now approved at revision 3 (corrected and approved again). */
  stale?: boolean;
};
type Spec = {
  id: string;
  kind?: string;
  status?: string;
  stage?: string;
  approved?: boolean;
  currency?: string;
  billed?: string | null;
  lines: Line[];
  findings?: Finding[];
  facts?: Record<string, string>;
};

function inputs(specs: Spec[], extra: { notAudited?: number } = {}) {
  const lines = specs.flatMap((spec) =>
    spec.approved === false
      ? []
      : spec.lines.map((line) => ({
          invoice_id: spec.id,
          line_id: line.id,
          container: line.container,
          charge: "demurrage",
          charged_from: line.from ?? "2026-02-13",
          charged_to: line.to ?? "2026-02-16",
          amount: line.amount ?? "500.00",
          currency: spec.currency ?? "USD",
        })),
  );
  const facts = specs.flatMap((spec) => Object.entries(spec.facts ?? {}).map(([fact, value]) => ({ invoice_id: spec.id, fact, value })));
  const findings = specs.flatMap((spec) =>
    (spec.findings ?? []).map((finding, index) => ({
      invoice_id: spec.id,
      finding_status_id: `${spec.id}-f${index}`,
      title: "Charged during free time",
      rule: finding.rule ?? "R3",
      rule_version: 2,
      reason: "Carrier billed inside free time.",
      status: finding.status,
      amount: finding.amount === undefined ? "100.00" : finding.amount,
      amount_note: null,
      currency: finding.currency ?? spec.currency ?? "USD",
      recovered: finding.recovered ?? [],
      // As portal_container_findings: no line ids unless the finding's own run saw the current revision.
      line_ids: finding.stale === true ? null : finding.lines === undefined ? [spec.lines[0]?.id ?? "ln_1"] : finding.lines,
      invoice_wide: finding.wide ?? false,
    })),
  );
  const invoices = [
    ...specs.map((spec) => ({
      invoice_id: spec.id,
      invoice_number: `INV-${spec.id}`,
      status: spec.status ?? "Checked",
      approved: spec.approved !== false,
      from_name: spec.kind === "terminal" ? "PNCT" : spec.kind === "trucker" ? "Rivera Trucking" : "Sample Line",
    })),
    ...Array.from({ length: extra.notAudited ?? 0 }, (_, index) => ({
      invoice_id: `aside-${index}`,
      invoice_number: `ASIDE-${index}`,
      status: "Not audited",
      approved: false,
      from_name: null,
    })),
  ];
  const overview = specs.map((spec) => ({
    invoice_id: spec.id,
    currency: spec.currency ?? "USD",
    received_on: "2026-02-25",
    status: spec.status ?? "Checked",
    stage: spec.stage ?? "Checked",
    biller_kind: spec.kind ?? "ocean_carrier",
    billed: spec.billed === undefined ? "2050.00" : spec.billed,
    review_revision: "3",
    total_due: { state: "present", text: "2,050.00", value: "2050.00", page: 1 },
    lines: spec.lines.map((line) => ({ id: line.id, charged_from: "2026-02-13", charged_to: "2026-02-13", rate: line.amount ?? "500.00", amount: line.amount ?? "500.00" })),
    findings: (spec.findings ?? [])
      .filter((finding) => finding.bucket !== undefined)
      .map((finding, index) => ({
        bucket: finding.bucket,
        finding_status_id: `${spec.id}-f${index}`,
        run_id: "run-1",
        convention: "day1",
        run_revision: finding.stale === true ? "2" : "3",
        published_equivalent: true,
        published_revision: "3",
        rule: finding.rule ?? "R3",
        line_ids: finding.lines ?? [spec.lines[0]?.id ?? "ln_1"],
        evidence_fields: finding.wide === true ? ["total_due"] : ["amount"],
        amount: finding.amount === undefined ? "100.00" : finding.amount,
        currency: finding.currency ?? spec.currency ?? "USD",
        recovered: finding.recovered ?? [],
        money_policy: "money-v2",
        // Every line is one day. What free time leaves of it is still owed.
        day_amounts: (finding.rule ?? "R3") === "R3" ? [{ day: "2026-02-13", amount: owed(spec, finding) }] : null,
        held: false,
      })),
  }));
  return { lines, facts, findings, invoices, overview };
}

/** The finding's lines less its amount. */
function owed(spec: Spec, finding: NonNullable<Spec["findings"]>[number]): string {
  const cited = finding.lines ?? [spec.lines[0]?.id ?? "ln_1"];
  const billed = spec.lines.filter((line) => cited.includes(line.id)).reduce((sum, line) => sum + Number(line.amount ?? "500.00"), 0);
  return (billed - Number(finding.amount ?? "100.00")).toFixed(2);
}

function html(node: ReactElement): string {
  return renderToStaticMarkup(node).replace(/\b_([A-Za-z]+)_[a-z0-9]+\b/g, "$1");
}

/** The invoice rows beside the records: the same builder the Invoices page uses, on the same inputs. */
function workspace(specs: Spec[], extra: Partial<WorkspaceInvoiceRow>[] = []) {
  const built = inputs(specs);
  const invoices: WorkspaceInvoiceRow[] = built.invoices.map((invoice, index) => {
    const spec = specs[index];
    return {
      ...invoice,
      received_on: "2026-02-25",
      currency: spec?.currency ?? "USD",
      recovered: [],
      invoice_date: "2026-02-25",
      from_kind: spec?.kind ?? "ocean_carrier",
      container: invoice.approved ? (spec?.lines[0]?.container ?? null) : null,
      billed: invoice.approved ? (spec?.billed === undefined ? "2050.00" : spec.billed) : null,
      charged_from: null,
      charged_to: null,
      aside_reason: null,
      needs_contract: false,
      ...extra[index],
    };
  });
  return buildWorkspace({ invoices, overview: built.overview, realized: [], lines: built.lines, facts: built.facts, findings: built.findings });
}

/** A container's page as the portal draws it: the record with its invoices' rows from the same inputs. */
function recordView(found: ContainerRecord, specs: Spec[] = [], section: "record" | "findings" | "invoices" = "record"): ReactElement {
  const ids = new Set(found.invoices.map((invoice) => invoice.id));
  const invoices = specs.length === 0 ? [] : workspace(specs).invoices.filter((invoice) => ids.has(invoice.invoice_id)).map(toRow);
  return createElement(ContainerRecordView, { page: { record: found, invoices }, section });
}

function listView(list: ContainerListData, invoices = list.rows.length): ReactElement {
  return createElement(ContainerList, { cards: list.rows.map(toCard), unplaced: list.unplaced, invoices });
}

function record(specs: Spec[], container: string): ContainerRecord {
  const found = buildContainerRecord(inputs(specs), container);
  if (found === null) throw new Error("no record");
  return found;
}

describe("container money", () => {
  it("adds no whole-invoice money from an invoice that covers two containers", () => {
    const specs: Spec[] = [
      { id: "1", lines: [{ id: "ln_1", container: A }, { id: "ln_2", container: B }], findings: [{ status: "Validated", bucket: "validated" }] },
    ];
    const list = buildContainerList(inputs(specs));
    expect(list.rows.map((row) => row.container)).toEqual([B, A].sort());
    for (const row of list.rows) {
      expect(row.billed.carrier).toEqual({ amounts: [], leftOut: 1 });
      expect(row.validated).toEqual([]);
      expect(row.shared).toBe(1);
    }
    const a = record(specs, A);
    expect(a.billed).toEqual([]);
    expect(a.billedLeftOut).toBe(1);
    // The line on this container is still shown, with its invoice.
    expect(a.charges.map((charge) => [charge.invoiceNumber, charge.amount])).toEqual([["INV-1", "500.00"]]);
    const page = html(recordView(a));
    expect(page).toContain("1 invoice also covers another container or has a charge with no container number");
    expect(page).not.toContain("$2,050");
  });

  it("does not attribute whole-invoice money when one line's container is unknown", () => {
    const specs: Spec[] = [{ id: "1", lines: [{ id: "ln_1", container: A }, { id: "ln_2", container: "not a number" }], findings: [{ status: "Validated", bucket: "validated" }] }];
    const [row] = buildContainerList(inputs(specs)).rows;
    expect(row?.container).toBe(A);
    expect(row?.billed.carrier).toEqual({ amounts: [], leftOut: 1 });
    expect(row?.validated).toEqual([]);
    expect(row?.shared).toBe(1);
  });

  it("adds whole invoices from two billers per column, keeps currencies apart and uses counted() per invoice", () => {
    const specs: Spec[] = [
      // R3 300 and R4 40 on one line overlap: counted() keeps 300, never 340.
      {
        id: "1",
        lines: [{ id: "ln_1", container: A }, { id: "ln_2", container: A }],
        findings: [
          { status: "Validated", bucket: "validated", amount: "300.00" },
          { status: "Validated", bucket: "validated", amount: "40.00", rule: "R4" },
        ],
      },
      { id: "2", kind: "terminal", lines: [{ id: "ln_1", container: A }] },
      { id: "3", kind: "terminal", currency: "EUR", billed: "450.00", lines: [{ id: "ln_1", container: A }] },
    ];
    const [row] = buildContainerList(inputs(specs)).rows;
    expect(row?.billed.carrier.amounts).toEqual([{ currency: "USD", amount: "2050.00" }]);
    expect(row?.billed.terminal.amounts).toEqual([
      { currency: "USD", amount: "2050.00" },
      { currency: "EUR", amount: "450.00" },
    ]);
    expect(row?.validated).toEqual([{ currency: "USD", amount: "300.00", invoices: 1, changed: 0, pending: 0 }]);
    const page = html(listView(buildContainerList(inputs(specs))));
    // The card shows what each kind of biller charged, each currency by itself. "May not owe" is on the container's page.
    expect(page).toContain("<dt>Carrier</dt><dd>$2,050</dd>");
    expect(page).toContain("<dt>Terminal</dt><dd>$2,050 · EUR 450</dd>");
    expect(page).not.toContain("2,500");
    const detail = html(recordView(record(specs, A), specs));
    expect(detail).toContain('<dt>May not owe</dt><dd class="w-red">$300</dd>');
    expect(detail).not.toContain("$340");
  });

  it("shows Unknown, never $0, when nothing can be calculated", () => {
    const specs: Spec[] = [{ id: "1", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Validated", bucket: "validated", amount: null }] }];
    const list = buildContainerList(inputs(specs));
    expect(list.rows[0]?.validated).toEqual([{ currency: "USD", amount: "0.00", invoices: 0, changed: 0, pending: 1 }]);
    const page = html(listView(list));
    expect(page).not.toMatch(/\$0\b/);
    const detail = html(recordView(record(specs, A), specs));
    expect(detail).toContain('<dt>May not owe</dt><dd class="w-red w-words">Unknown</dd>');
    expect(detail).toContain("Amount unknown");
    // Nothing is with the carrier, which is a true zero; the unproven amount is never one.
    expect(detail.split("$0").length - 1).toBe(1);
    expect(detail).toContain("<dt>With the carrier</dt><dd>$0</dd>");
  });
});

describe("container status", () => {
  it("never calls Not pursued Clean; only all No issues found is Clean", () => {
    const list = buildContainerList(
      inputs([
        { id: "1", status: "Not pursued", lines: [{ id: "ln_1", container: A }] },
        { id: "2", status: "No issues found", lines: [{ id: "ln_1", container: B }] },
      ]),
    );
    const byContainer = Object.fromEntries(list.rows.map((row) => [row.container, row]));
    expect(byContainer[A]?.status.primary).toBe("Not pursued");
    expect(byContainer[A]?.filters.clean).toBe(false);
    expect(byContainer[B]?.status.primary).toBe("No issues found");
    expect(byContainer[B]?.filters.clean).toBe(true);
  });

  it("shows Contract checks only on a trucker-only container and keeps its real status", () => {
    const specs: Spec[] = [{ id: "1", kind: "trucker", lines: [{ id: "ln_1", container: C }], findings: [{ status: "Validated", bucket: "validated" }] }];
    const list = buildContainerList(inputs(specs));
    expect(list.rows[0]?.status).toMatchObject({ primary: "With findings", contractChecksOnly: true });
    const page = html(listView(list));
    expect(page).toContain('<span class="w-badge w-gold">May not owe</span>');
    expect(page).toContain("Contract checks only");
    expect(html(recordView(record(specs, C), specs))).toContain("Trucker invoice · contract checks only");
  });

  it("never shows a container as recovered while another dispute or a check is still open", () => {
    const list = buildContainerList(
      inputs([
        // portal_invoices gives an invoice with shown findings its furthest finding status, never Checked.
        { id: "1", status: "Recovered", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }] }] },
        { id: "2", status: "Under dispute", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Under dispute", bucket: "dispute" }] },
        { id: "3", stage: "Being checked", status: "Being checked", lines: [{ id: "ln_1", container: A }] },
      ]),
    );
    const status = list.rows[0]?.status;
    expect(status?.primary).toBe("In dispute");
    expect(status?.others).toEqual([
      { label: "Being checked", count: 1 },
      { label: "Recovered", count: 1 },
    ]);
    expect(list.rows[0]?.filters).toEqual({ findings: false, dispute: true, clean: false });
  });
});

describe("container record", () => {
  it("never shows an invoice-wide finding as an amount on each line, and shows a multi-line finding once", () => {
    const r = record(
      [
        {
          id: "1",
          lines: [{ id: "ln_1", container: A }, { id: "ln_2", container: A }],
          findings: [
            { status: "Validated", rule: "R1", lines: [], wide: true, amount: "700.00" },
            { status: "Validated", lines: ["ln_1", "ln_2"], amount: "250.00" },
          ],
        },
      ],
      A,
    );
    expect(r.charges.map((charge) => charge.statuses)).toEqual([["Validated"], ["Validated"]]);
    expect(r.findings[0]?.invoiceWide.map((finding) => finding.amount)).toEqual(["700.00"]);
    expect(r.findings[0]?.onLines.map((finding) => finding.amount)).toEqual(["250.00"]);
    const page = html(recordView(r));
    // Two findings on one invoice can cover the same day, so neither amount is printed here: the invoice's page counts them once.
    expect(page).not.toContain("$700");
    expect(page).not.toContain("$250");
    expect(page).toContain("amounts are on the invoice’s page");
    expect(page).toContain("On the whole invoice");
  });

  it("does not attach a finding from an earlier revision to a current line", () => {
    const r = record([{ id: "1", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Under dispute", lines: null }] }], A);
    expect(r.charges[0]?.statuses).toEqual([]);
    expect(r.findings[0]?.earlier).toHaveLength(1);
    expect(html(recordView(r))).toContain("Found on an earlier version of this invoice");
  });

  it("does not present two shipments of one container as one confirmed trip", () => {
    const specs: Spec[] = [
      { id: "1", lines: [{ id: "ln_1", container: A }], facts: { bl_number: "SLLB2602114", container_availability_date: "2026-02-10", port_of_discharge: "Newark" } },
      { id: "2", lines: [{ id: "ln_1", container: A, from: "2026-06-01", to: "2026-06-03" }], facts: { bl_number: "SLLB2606001", container_availability_date: "2026-05-28", port_of_discharge: "Elizabeth" } },
    ];
    const [row] = buildContainerList(inputs(specs)).rows;
    expect(row?.bls).toEqual(["SLLB2602114", "SLLB2606001"]);
    expect(row?.available.kind).toBe("many");
    expect(row?.ports.kind).toBe("many");
    const list = buildContainerList(inputs(specs));
    const listPage = html(listView(list));
    expect(listPage).toContain("Multiple ports");
    const r = record(specs, A);
    const page = html(recordView(r));
    expect(page).toContain("may include invoices from more than one shipment");
    expect(page).not.toContain("Trip 1");
    // Each value with its source.
    expect(r.invoiceDates.map((entry) => [entry.date, entry.invoiceNumber, entry.bl])).toEqual([
      ["2026-02-10", "INV-1", "SLLB2602114"],
      ["2026-05-28", "INV-2", "SLLB2606001"],
    ]);
    expect(page).toContain("The invoices name different ports: Newark (invoice INV-1), Elizabeth (invoice INV-2).");
  });

  it("marks invoice-level dates of a shared invoice and keeps line dates apart", () => {
    const r = record([{ id: "1", lines: [{ id: "ln_1", container: A }, { id: "ln_2", container: B }], facts: { free_time_end: "2026-02-14" } }], A);
    expect(r.invoiceDates).toEqual([{ date: "2026-02-14", until: null, label: "Free time ends", invoiceNumber: "INV-1", bl: null, shared: true }]);
    expect(r.lineDates.map((entry) => entry.label)).toEqual(["Demurrage billed"]);
    expect(html(recordView(r))).toContain("this invoice also covers another container");
  });

  it("adds Recovered from whole invoices only, and refuses an unknown or malformed container", () => {
    const specs: Spec[] = [{ id: "1", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Partially recovered", bucket: "accepted", recovered: [{ currency: "USD", amount: "40.00" }] }] }];
    expect(record(specs, A).recovered).toEqual([{ currency: "USD", amount: "40.00" }]);
    expect(record(specs, A).accepted).toEqual({ findings: 1, outstanding: [{ currency: "USD", amount: "60.00" }] });
    expect(buildContainerRecord(inputs(specs), B)).toBeNull();
    expect(buildContainerRecord(inputs(specs), "'; DROP")).toBeNull();
  });
});

describe("container list notes", () => {
  it("counts Not audited invoices and past disputes that can't be placed, and places neither", () => {
    const list = buildContainerList(
      inputs(
        [
          { id: "1", lines: [{ id: "ln_1", container: A }] },
          // Corrected after the send: not approved now, so its lines and money are on no container.
          { id: "2", approved: false, lines: [{ id: "ln_1", container: A }], findings: [{ status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }] }] },
        ],
        { notAudited: 2 },
      ),
    );
    expect(list.rows.map((row) => [row.container, row.invoices])).toEqual([[A, 1]]);
    expect(list.unplaced).toBe(1);
    expect(list.notAudited).toBe(2);
    const page = html(listView(list));
    expect(page).toContain("Some past disputes or recoveries can’t be placed on a container right now (1 invoice)");
    expect(page).toContain("includes bills without a valid number and bills we couldn’t audit.");
    expect(page).not.toContain("$90");
  });
});

describe("review round 1 regressions", () => {
  // Invoice 1 was on A when its finding was accepted or recovered. Staff corrected its line to B and it was
  // approved again, so the finding's run saw revision 2 and the invoice is now at revision 3, whole on B.
  it("keeps recovered money found before a correction and reapproval off the new container", () => {
    const specs: Spec[] = [
      { id: "1", lines: [{ id: "ln_1", container: B }], findings: [{ status: "Recovered", stale: true, recovered: [{ currency: "USD", amount: "90.00" }] }] },
    ];
    const found = record(specs, B);
    expect(found.recovered).toEqual([]);
    expect(found.historyLeftOut).toBe(1);
    expect(buildContainerRecord(inputs(specs), A)).toBeNull();
    const page = html(recordView(found));
    expect(page).toContain("1 invoice was corrected after some agreed or confirmed amounts");
    expect(page).toContain("stay on the invoice’s page, under Invoices.");
    // The finding itself stays visible, as found on an earlier version, without moving its money to B.
    expect(page).toContain("Found on an earlier version of this invoice");
    // No money from an earlier version is printed on this container, on the Record or the Findings view.
    const withRows = html(recordView(found, specs));
    const findingsView = html(recordView(found, specs, "findings"));
    for (const markup of [page, withRows, findingsView]) {
      expect(markup).not.toContain("$90");
      expect(markup).not.toContain("confirmed</b>");
    }
    expect(findingsView).toContain("amounts are on the invoice’s page");
  });

  it("keeps accepted money found before a correction and reapproval off the new container", () => {
    const specs: Spec[] = [
      {
        id: "1",
        lines: [{ id: "ln_1", container: B }],
        findings: [{ status: "Partially recovered", bucket: "accepted", stale: true, recovered: [{ currency: "USD", amount: "40.00" }] }],
      },
    ];
    const found = record(specs, B);
    expect(found.accepted).toEqual({ findings: 0, outstanding: [] });
    expect(found.recovered).toEqual([]);
    expect(found.historyLeftOut).toBe(1);
    const page = html(recordView(found));
    expect(page).not.toContain("agreed by the carrier");
    expect(page).not.toContain("$60");
  });

  it("still counts accepted and recovered money found at the current revision", () => {
    const specs: Spec[] = [
      {
        id: "1",
        lines: [{ id: "ln_1", container: B }],
        findings: [
          { status: "Partially recovered", bucket: "accepted", recovered: [{ currency: "USD", amount: "40.00" }] },
          { status: "Recovered", stale: true, recovered: [{ currency: "USD", amount: "90.00" }] },
        ],
      },
    ];
    const found = record(specs, B);
    expect(found.recovered).toEqual([{ currency: "USD", amount: "40.00" }]);
    expect(found.accepted).toEqual({ findings: 1, outstanding: [{ currency: "USD", amount: "60.00" }] });
    expect(found.historyLeftOut).toBe(1);
  });

  it("never shows a finding across two containers as this container's amount on either record", () => {
    const specs: Spec[] = [
      {
        id: "1",
        lines: [
          { id: "ln_1", container: A },
          { id: "ln_2", container: B },
        ],
        findings: [
          { status: "Validated", amount: "321.00", lines: ["ln_1", "ln_2"] },
          { status: "Validated", amount: "45.00", lines: ["ln_1"] },
        ],
      },
    ];
    const onA = record(specs, A).findings[0];
    expect(onA?.onLines.map((finding) => finding.amount)).toEqual(["45.00"]);
    expect(onA?.acrossContainers.map((finding) => finding.amount)).toEqual(["321.00"]);
    const onB = record(specs, B).findings[0];
    expect(onB?.onLines).toEqual([]);
    expect(onB?.acrossContainers.map((finding) => finding.amount)).toEqual(["321.00"]);
    for (const container of [A, B]) {
      const page = html(recordView(record(specs, container), specs));
      expect(page).not.toContain("$321");
      expect(page).toContain("On charges for this and other containers");
      expect(page).toContain("amounts are on the invoice’s page");
    }
  });

  it("counts history on an approved invoice whose container numbers are all invalid as unplaced", () => {
    const list = buildContainerList(
      inputs([
        { id: "1", lines: [{ id: "ln_1", container: A }] },
        { id: "2", lines: [{ id: "ln_1", container: "NOT-A-BOX" }], findings: [{ status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }] }] },
      ]),
    );
    expect(list.rows.map((row) => row.container)).toEqual([A]);
    expect(list.unplaced).toBe(1);
  });

  it("keeps an ordinary Checked invoice in the secondary outcomes beside a Recovered one", () => {
    const list = buildContainerList(
      inputs([
        { id: "1", status: "Recovered", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Recovered", recovered: [{ currency: "USD", amount: "90.00" }] }] },
        { id: "2", status: "Checked", lines: [{ id: "ln_1", container: A }] },
      ]),
    );
    expect(list.rows[0]?.status.primary).toBe("Recovered");
    expect(list.rows[0]?.status.others).toEqual([{ label: "Checked", count: 1 }]);
  });

  it("lists an invoice-wide finding from an earlier revision as earlier, not as a current invoice-wide one", () => {
    const specs: Spec[] = [
      {
        id: "1",
        lines: [{ id: "ln_1", container: A }],
        findings: [
          { status: "Validated", rule: "R1", wide: true, stale: true },
          { status: "Validated", rule: "R1", wide: true },
        ],
      },
    ];
    const group = record(specs, A).findings[0];
    expect(group?.earlier).toHaveLength(1);
    expect(group?.invoiceWide).toHaveLength(1);
  });

  it("keeps an ordinary Checked invoice in the secondary outcomes beside a Not pursued one", () => {
    const list = buildContainerList(
      inputs([
        { id: "1", status: "Not pursued", lines: [{ id: "ln_1", container: A }] },
        { id: "2", status: "Checked", lines: [{ id: "ln_1", container: A }] },
      ]),
    );
    expect(list.rows[0]?.status.primary).toBe("Not pursued");
    expect(list.rows[0]?.status.others).toEqual([{ label: "Checked", count: 1 }]);
  });
});

// The rows of the Invoices list, the Overview's recent invoices and search: "May not owe" per invoice.
describe("may not owe, per invoice", () => {
  const owe = (specs: Spec[], extra: Partial<WorkspaceInvoiceRow>[] = []) => workspace(specs, extra).invoices.map((invoice) => invoice.may_not_owe);
  const one = (values: Partial<Spec>): Spec => ({ id: "1", lines: [{ id: "ln_1", container: A }], ...values });

  it("shows an ordinary invoice's counted amount, in the invoice's own currency", () => {
    expect(owe([one({ status: "Validated", findings: [{ status: "Validated", bucket: "validated", amount: "300.00" }] })])).toEqual([{ kind: "amount", amount: "300.00", currency: "USD" }]);
    expect(owe([one({ status: "Under dispute", findings: [{ status: "Under dispute", bucket: "dispute", amount: "200.00" }] })])).toEqual([{ kind: "amount", amount: "200.00", currency: "USD" }]);
  });

  it("counts overlapping days once and never adds two findings", () => {
    // R3 300 and R4 40 on the same day of one line: the existing calculation keeps 300.
    const specs = [
      one({
        status: "Validated",
        findings: [
          { status: "Validated", bucket: "validated", amount: "300.00" },
          { status: "Validated", bucket: "validated", amount: "40.00", rule: "R4" },
        ],
      }),
    ];
    expect(owe(specs)).toEqual([{ kind: "amount", amount: "300.00", currency: "USD" }]);
    expect(JSON.stringify(workspace(specs).invoices)).not.toContain("340.00");
  });

  it("says unknown when there is no safe amount", () => {
    // No amount on the finding.
    expect(owe([one({ status: "Validated", findings: [{ status: "Validated", bucket: "validated", amount: null }] })])).toEqual([{ kind: "unknown" }]);
    // Unsent and sent findings on one invoice can cover the same day, so the two are never added.
    expect(
      owe([
        one({
          status: "Under dispute",
          lines: [{ id: "ln_1", container: A }, { id: "ln_2", container: A }],
          findings: [
            { status: "Validated", bucket: "validated", amount: "120.00", lines: ["ln_2"] },
            { status: "Under dispute", bucket: "dispute", amount: "200.00" },
          ],
        }),
      ]),
    ).toEqual([{ kind: "unknown" }]);
    // The finding was authorized in another currency than the invoice now has.
    expect(owe([one({ status: "Under dispute", currency: "EUR", findings: [{ status: "Under dispute", bucket: "dispute", amount: "200.00", currency: "USD" }] })])).toEqual([{ kind: "unknown" }]);
    // Checks are stale: an unsent finding is not a safe amount, and a clean result is not final.
    expect(owe([one({ status: "Validated", stage: "Being checked", findings: [{ status: "Validated", bucket: "validated", amount: "300.00" }] })])).toEqual([{ kind: "unknown" }]);
    // A clean result whose checks are running again has not been assessed yet. That is not an unknown amount.
    expect(owe([one({ status: "No issues found", stage: "Being checked" })])).toEqual([{ kind: "not_assessed" }]);
    // A status the money rows don't agree with is never guessed.
    expect(owe([one({ status: "Validated" })], [{ status: "Under dispute" }])).toEqual([{ kind: "unknown" }]);
    expect(openMoneyOf({ invoice_id: "1", currency: "USD", status: "Validated" }, undefined).mayNotOwe).toEqual({ kind: "unknown" });
  });

  it("says none only for a finished clean check, a dash once the carrier answered, and excludes what we didn't audit", () => {
    expect(owe([one({ status: "No issues found" })])).toEqual([{ kind: "none" }]);
    // No amount was worked out for these: "Not assessed", never "Unknown".
    // Checked was checked to the end: "No amount available".
    expect(owe([one({ status: "Checked" })], [{ needs_contract: true }])).toEqual([{ kind: "no_amount" }]);
    expect(owe([one({ status: "Checked" })])).toEqual([{ kind: "no_amount" }]);
    expect(openMoneyOf({ invoice_id: "1", currency: "USD", status: "Checked" }, undefined).mayNotOwe).toEqual({ kind: "no_amount" });
    for (const status of ["Not pursued", "Replaced", "Being checked", "Received"]) {
      expect(owe([one({ status })]), status).toEqual([{ kind: "not_assessed" }]);
      expect(openMoneyOf({ invoice_id: "1", currency: "USD", status }, undefined).mayNotOwe, status).toEqual({ kind: "not_assessed" });
    }
    for (const status of ["Accepted", "Carrier declined", "Partially recovered", "Recovered", "Closed"]) {
      expect(owe([one({ status })]), status).toEqual([{ kind: "answered" }]);
    }
    const built = buildWorkspace({
      invoices: [
        {
          invoice_id: "aside",
          invoice_number: "ASIDE-1",
          received_on: "2026-02-25",
          currency: "USD",
          status: "Not audited",
          recovered: [],
          approved: false,
          invoice_date: null,
          from_name: null,
          from_kind: null,
          container: null,
          billed: null,
          charged_from: null,
          charged_to: null,
          aside_reason: "Pages 2 and 3 are unreadable.",
          needs_contract: false,
        },
      ],
      overview: [],
      realized: [],
      lines: [],
      facts: [],
      findings: [],
    });
    expect(built.invoices.map((invoice) => [invoice.may_not_owe, invoice.container_key])).toEqual([[{ kind: "excluded" }, null]]);
    // Not audited is outside every total on purpose, so its missing total is not a gap.
    expect(built.billed).toEqual({ totals: [], missing: 0 });
  });

  it("keeps two currencies apart in Billed so far, and leaves out a bill with no valid printed total", () => {
    const built = workspace([
      one({ id: "1", status: "No issues found" }),
      one({ id: "2", status: "No issues found", currency: "EUR", billed: "450.00" }),
      one({ id: "3", status: "No issues found" }),
      one({ id: "4", status: "No issues found", billed: null }),
    ]);
    // Invoice 4 has no readable total: it is counted as missing and is never a $0 in the sum.
    expect(built.billed).toEqual({
      totals: [
        { currency: "USD", amount: "4100.00", invoices: 2 },
        { currency: "EUR", amount: "450.00", invoices: 1 },
      ],
      missing: 1,
    });
  });

  it("keeps a real zero total as an amount, and never counts a missing one as zero", () => {
    const built = workspace([one({ id: "1", status: "No issues found", billed: "0.00" }), one({ id: "2", status: "No issues found", billed: null })]);
    expect(built.billed).toEqual({ totals: [{ currency: "USD", amount: "0.00", invoices: 1 }], missing: 1 });
    const none = workspace([one({ id: "1", status: "No issues found", billed: null })]);
    expect(none.billed).toEqual({ totals: [], missing: 1 });
  });

  it("links an invoice to a container only when that container has a page and the invoice's own line is on it", () => {
    const built = workspace(
      [
        one({ id: "1", status: "No issues found" }),
        one({ id: "2", status: "No issues found", lines: [{ id: "ln_1", container: "not a number" }] }),
        one({ id: "3", status: "Being checked", approved: false }),
      ],
      [{}, {}, {}],
    );
    expect(built.invoices.map((invoice) => invoice.container_key)).toEqual([A, null, null]);
  });
});

describe("PR 158 review: what a container's page may print", () => {
  /** The Findings box alone. The totals at the top of the record are the container's own and are tested above. */
  const findingsBox = (markup: string): string => markup.slice(markup.indexOf("<h2>Findings</h2>"), markup.indexOf('<div class="w-footnotes">'));

  const wide = (status: string, bucket: "validated" | "dispute"): Spec[] => [
    {
      id: "1",
      status,
      lines: [{ id: "ln_1", container: A }, { id: "ln_2", container: B }],
      findings: [{ status, bucket, rule: "R1", lines: [], wide: true, amount: "700.00" }],
    },
  ];

  it("never repeats a $700 invoice-wide amount on the two containers the invoice covers", () => {
    for (const specs of [wide("Validated", "validated"), wide("Under dispute", "dispute")]) {
      for (const container of [A, B]) {
        for (const section of ["record", "findings"] as const) {
          const page = html(recordView(record(specs, container), specs, section));
          expect(page, `${container} ${section}`).toContain("On the whole invoice");
          expect(page, `${container} ${section}`).not.toContain("$700");
          expect(page, `${container} ${section}`).not.toContain("Amount unknown");
          expect(page, `${container} ${section}`).toContain("also covers another container · amounts are on the invoice’s page");
        }
      }
    }
  });

  it("prints a single finding's amount when the whole invoice is on this container, as the invoice's own counted amount", () => {
    const specs: Spec[] = [{ id: "1", status: "Validated", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Validated", bucket: "validated", amount: "300.00" }] }];
    const page = html(recordView(record(specs, A), specs, "findings"));
    expect(page).toContain('<b class="w-red">$300</b>');
    expect(page).not.toContain("amounts are on the invoice’s page");
    // An invoice-wide finding on an invoice wholly on this container is placed here too, once.
    const whole: Spec[] = [{ id: "1", status: "Validated", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Validated", bucket: "validated", rule: "R1", lines: [], wide: true, amount: "700.00" }] }];
    expect(findingsBox(html(recordView(record(whole, A), whole, "findings"))).match(/\$700/g)).toHaveLength(1);
  });

  it("prints no amount without the invoice's own row, or when a second finding or an earlier one is beside it", () => {
    const specs: Spec[] = [{ id: "1", status: "Validated", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Validated", bucket: "validated", amount: "300.00" }] }];
    // No row from the same snapshot: nothing to agree with, so nothing is printed.
    expect(findingsBox(html(recordView(record(specs, A), [], "findings")))).not.toContain("$300");
    const withEarlier: Spec[] = [
      {
        id: "1",
        status: "Validated",
        lines: [{ id: "ln_1", container: A }],
        findings: [
          { status: "Validated", bucket: "validated", amount: "300.00" },
          { status: "Recovered", stale: true, recovered: [{ currency: "USD", amount: "90.00" }] },
        ],
      },
    ];
    const page = findingsBox(html(recordView(record(withEarlier, A), withEarlier, "findings")));
    expect(page).not.toContain("$300");
    expect(page).not.toContain("$90");
    expect(page).toContain("amounts are on the invoice’s page");
  });

  it("shows the finding amount an unsent finding's stale checks can't prove as unknown, never the old number", () => {
    const specs: Spec[] = [{ id: "1", status: "Validated", stage: "Being checked", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Validated", bucket: "validated", amount: "300.00" }] }];
    const page = findingsBox(html(recordView(record(specs, A), specs, "findings")));
    expect(page).not.toContain("$300");
    expect(page).toContain("Amount unknown");
  });
});

describe("PR 158 review: one snapshot", () => {
  it("reads a container's record and its invoice rows in one transaction", () => {
    const model = readFileSync(path.join(here, "model.ts"), "utf8");
    const load = model.slice(model.indexOf("export async function loadContainer("), model.indexOf("const OPEN_LABELS"));
    expect(load).toContain("await loadPortalContainerPage(account, param)");
    expect(load).not.toMatch(/loadPortalWorkspace|loadPortalContainer\(|withPortal/);
    const query = readFileSync(path.join(here, "../../../packages/portal/src/workspace-query.ts"), "utf8");
    const page = query.slice(query.indexOf("export async function loadPortalContainerPage("), query.indexOf("export type PortalInvoicePage"));
    expect(page.match(/inSnapshot\(/g)).toHaveLength(1);
    expect(query).toContain('await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");');
  });
});

describe("PR 158 review: container statuses, notes and dates", () => {
  it("says Dispute being prepared for a container whose findings are all recorded as ready, and never Approved", () => {
    const specs: Spec[] = [{ id: "1", status: "Approved", lines: [{ id: "ln_1", container: A }], findings: [{ status: "Approved", bucket: "validated", amount: "300.00" }] }];
    const list = buildContainerList(inputs(specs));
    expect(list.rows[0]?.status).toMatchObject({ primary: "With findings", preparing: true });
    const page = html(listView(list));
    expect(page).toContain('<span class="w-badge w-blue">Dispute being prepared</span>');
    const detail = html(recordView(record(specs, A), specs));
    expect(detail).toContain("Dispute being prepared");
    for (const markup of [page, detail]) expect(markup).not.toMatch(/>Approved<|gave the OK/);
    // One finding still only found keeps the container at "May not owe".
    const mixed: Spec[] = [{ ...(specs[0] as Spec), findings: [{ status: "Approved", bucket: "validated" }, { status: "Validated", bucket: "validated", rule: "R4" }] }];
    expect(buildContainerList(inputs(mixed)).rows[0]?.status.preparing).toBe(false);
    expect(html(listView(buildContainerList(inputs(mixed))))).toContain('<span class="w-badge w-gold">May not owe</span>');
  });

  it("says No issues found, and No contract issues found where only contract checks ran; never Correct bill", () => {
    const carrier = html(listView(buildContainerList(inputs([{ id: "1", status: "No issues found", lines: [{ id: "ln_1", container: A }] }]))));
    expect(carrier).toContain('<span class="w-badge">No issues found</span>');
    const trucker = html(listView(buildContainerList(inputs([{ id: "1", kind: "trucker", status: "No issues found", lines: [{ id: "ln_1", container: A }] }]))));
    expect(trucker).toContain('<span class="w-badge">No contract issues found</span>');
    for (const page of [carrier, trucker]) {
      expect(page).not.toContain("Correct bill");
      expect(page).toContain('<option value="clean">No issues found</option>');
    }
  });

  it("keeps the note about invoices without a usable container number when there are no container cards", () => {
    const list = buildContainerList(inputs([{ id: "1", lines: [{ id: "ln_1", container: "NOT-A-BOX" }] }]));
    expect(list.rows).toHaveLength(0);
    const page = html(listView(list, 1));
    expect(page).toContain("<h2>No containers yet</h2>");
    expect(page).toContain("Only verified container numbers appear here.");
    expect(page).toContain("includes bills without a valid number and bills we couldn’t audit.");
    // An account with no invoices at all has nothing to explain.
    expect(html(listView(list, 0))).not.toContain("Only verified container numbers appear here.");
  });

  it("keeps each bill of lading when one container number is on two shipments", () => {
    const specs: Spec[] = [
      { id: "1", lines: [{ id: "ln_1", container: A }], facts: { bl_number: "SLLB2602114", container_availability_date: "2026-02-10" } },
      { id: "2", lines: [{ id: "ln_1", container: A, from: "2026-06-01", to: "2026-06-03" }], facts: { bl_number: "SLLB2606001", container_availability_date: "2026-05-28" } },
    ];
    const card = html(listView(buildContainerList(inputs(specs))));
    expect(card).toContain("B/L SLLB2602114, SLLB2606001");
    const page = html(recordView(record(specs, A), specs));
    expect(page).toContain("B/L SLLB2602114, SLLB2606001");
    expect(page).toContain("The invoices name different bills of lading: SLLB2602114 (invoice INV-1), SLLB2606001 (invoice INV-2).");
    expect(page).toContain(" · B/L SLLB2606001");
    // One shipment: the bill of lading is in the heading once and is not repeated on every line.
    const one: Spec[] = [specs[0] as Spec];
    expect(html(recordView(record(one, A), one))).not.toContain("different bills of lading");
  });

  it("writes the year on every date of a container's pages, and both years on a range across New Year", () => {
    const specs: Spec[] = [
      { id: "1", lines: [{ id: "ln_1", container: A, from: "2025-12-28", to: "2026-01-03" }], facts: { container_availability_date: "2025-12-20" } },
      { id: "2", lines: [{ id: "ln_1", container: A, from: "2026-02-13", to: "2026-02-16" }] },
    ];
    const page = html(recordView(record(specs, A), specs));
    expect(page).toContain("Dec 28, 2025 – Jan 3, 2026");
    expect(page).toContain("Feb 13–16, 2026");
    expect(page).toContain("Dec 20, 2025");
    const invoices = html(recordView(record(specs, A), specs, "invoices"));
    expect(invoices).toContain("Feb 25, 2026");
    // No date on these pages is left without its year.
    for (const markup of [page, invoices]) {
      const bare = markup.replace(/<[^>]+>/g, " ").match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}(?!\d)(?!(–\d{1,2})?, \d{4})(?! – )/g);
      expect(bare).toBeNull();
    }
  });
});
