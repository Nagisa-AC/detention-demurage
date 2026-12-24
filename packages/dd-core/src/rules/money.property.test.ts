import path from "node:path";
import { fileURLToPath } from "node:url";
import { Decimal } from "decimal.js";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadCustomerConfig, type CustomerConfig } from "../config.js";
import { catalogFromConfig } from "../contracts.js";
import { ELEMENT_KEYS } from "../elements.js";
import { addDays, dayCount } from "../normalize/dates.js";
import { startReview } from "../review.js";
import type { ElementRecord } from "../schema.js";
import type { Finding } from "../schema.js";
import { counted, runRules, type RunInvoice, type RunLine, type RunReport } from "./runRules.js";

const harborPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/config/harbor_home.yaml");
const config = withKinds(loadCustomerConfig(harborPath));
const catalog = catalogFromConfig(config);

type TotalKind = "valid" | "zero" | "absent" | "unreadable" | "negative";
type Relation = "exact" | "surcharge" | "discount" | "zero";

type DrawnLine = { amountCents: number; rateCents: number; start: number; span: number; charge: "demurrage" | "detention" };

type Drawn = {
  hostLines: DrawnLine[];
  laterExtras: DrawnLine[];
  hostTotalCents: number;
  laterTotalCents: number;
  skipTotalCents: number;
  oldTotalCents: number;
  eurTotalCents: number;
  eurAmountCents: number;
  fragmentOnZero: boolean;
  overlapExtraCents: number;
  overlapTotalCents: number;
};

type Built = {
  invoices: RunInvoice[];
  parties: Record<string, string>;
  reissues: { invoice_number: string; reissue_of: string }[];
  kinds: Record<string, TotalKind>;
  zeroLineIds: string[];
  mismatchLineIds: string[];
  defenseIds: string[];
};

const INVOICE_COUNT = 11;
const MAX_LINES = 12;
const MAX_FINDINGS = 48;
const DEFENSE_CANDIDATES = ["SYN-HOST", "SYN-LATER", "SYN-EUR", "SYN-SKIP"];

type Sample = {
  drawn: Drawn;
  invoicePerm: number[];
  linePerm: number[];
  findingPerm: number[];
  defenseExtra: string[];
};

const drawnArb: fc.Arbitrary<Drawn> = fc.record({
  hostLines: fc.array(lineArb(), { minLength: 1, maxLength: 5 }),
  laterExtras: fc.array(lineArb(), { minLength: 0, maxLength: 4 }),
  hostTotalCents: fc.integer({ min: 1, max: 80_000 }),
  laterTotalCents: fc.integer({ min: 1, max: 80_000 }),
  // At or above their 80.00 line: below it both are held at 0.00 (money-v2), and assertExcluded needs an amount left out.
  skipTotalCents: fc.integer({ min: 8_000, max: 20_000 }),
  oldTotalCents: fc.integer({ min: 8_000, max: 20_000 }),
  eurTotalCents: fc.integer({ min: 1, max: 20_000 }),
  eurAmountCents: fc.integer({ min: 0, max: 20_000 }),
  fragmentOnZero: fc.boolean(),
  overlapExtraCents: fc.integer({ min: 100, max: 50_000 }),
  overlapTotalCents: fc.integer({ min: 100, max: 800_000 }),
});

const caseArb: fc.Arbitrary<Sample> = fc.record({
  drawn: drawnArb,
  invoicePerm: permArb(INVOICE_COUNT),
  linePerm: permArb(MAX_LINES),
  findingPerm: permArb(MAX_FINDINGS),
  defenseExtra: fc.subarray(DEFENSE_CANDIDATES, { minLength: 0 }),
});

describe("money properties", () => {
  it("holds the money invariants on invoices run through the checks", () => {
    fc.assert(
      fc.property(caseArb, (sample) => {
        const built = build(sample.drawn, ["SYN-DEF", ...sample.defenseExtra]);
        const shuffled = reorderBuilt(built, sample.invoicePerm, sample.linePerm);
        for (const convention of ["day0", "day1"] as const) {
          const report = execute(built, convention);
          expect(signature(execute(shuffled, convention))).toEqual(signature(report));
          assertNonnegative(report);
          assertCeilings(built, report);
          assertTotals(report);
          assertHeld(report);
          assertExcluded(report);
          assertFindingOrder(built, report, sample.findingPerm);
          assertDefense(built, report);
          assertOverlap(sample.drawn, convention);
          assertR5Lines(built, report);
        }
      }),
      { numRuns: 300 },
    );
  });
});

function assertNonnegative(report: RunReport): void {
  for (const finding of report.findings) {
    expect(finding.disputable_amount).toMatch(/^\d+\.\d{2}$/);
    expect(new Decimal(finding.disputable_amount).greaterThanOrEqualTo(0)).toBe(true);
  }
  for (const invoice of report.invoices) {
    expect(new Decimal(invoice.disputable).greaterThanOrEqualTo(0)).toBe(true);
    expect(new Decimal(invoice.defense).greaterThanOrEqualTo(0)).toBe(true);
  }
  for (const total of [...report.total_disputable, ...report.total_defense]) {
    expect(new Decimal(total.amount).greaterThanOrEqualTo(0)).toBe(true);
  }
}

function assertCeilings(built: Built, report: RunReport): void {
  for (const invoice of built.invoices) {
    const row = report.invoices.find((item) => item.invoice_id === invoice.invoice_number);
    if (row === undefined) throw new Error(`Missing ${invoice.invoice_number}`);
    const kind = built.kinds[invoice.invoice_number];
    if (kind === "unreadable" || kind === "negative" || kind === "absent") {
      expect(row.disputable).toBe("0.00");
      expect(row.defense).toBe("0.00");
      expect(report.findings.some((finding) => finding.invoice_id === invoice.invoice_number)).toBe(false);
    }
    if (kind === "zero" || kind === "valid") {
      const cap = kind === "zero" ? new Decimal(0) : printedTotal(invoice);
      expect(new Decimal(row.disputable).lessThanOrEqualTo(cap)).toBe(true);
      expect(new Decimal(row.defense).lessThanOrEqualTo(cap)).toBe(true);
    }
    for (const finding of report.findings.filter((item) => item.invoice_id === invoice.invoice_number)) {
      const amount = new Decimal(finding.disputable_amount);
      if (kind === "valid" || kind === "zero") {
        expect(amount.lessThanOrEqualTo(kind === "zero" ? new Decimal(0) : printedTotal(invoice))).toBe(true);
      }
      if (isLine(finding)) {
        const line = invoice.lines.find((item) => item.id === finding.line_ids[0]);
        if (line === undefined) throw new Error("A line finding names a missing line.");
        expect(amount.lessThanOrEqualTo(new Decimal(moneyDigits(line.amount)))).toBe(true);
      }
      if (isGroup(finding)) {
        let sum = new Decimal(0);
        for (const id of finding.line_ids) {
          const line = invoice.lines.find((item) => item.id === id);
          if (line === undefined) throw new Error("A group finding names a missing line.");
          const printed = new Decimal(moneyDigits(line.amount));
          expect(printed.greaterThanOrEqualTo(0)).toBe(true);
          sum = sum.plus(printed);
        }
        expect(amount.lessThanOrEqualTo(sum)).toBe(true);
      }
    }
  }
}

/** A held invoice counts nothing and says why. */
function assertHeld(report: RunReport): void {
  for (const invoice of report.invoices) {
    if (invoice.hold === null) continue;
    expect(invoice.disputable).toBe("0.00");
    expect(invoice.hold.reasons.length).toBeGreaterThan(0);
  }
}

function assertTotals(report: RunReport): void {
  const currencies = new Set(report.invoices.map((invoice) => invoice.currency));
  for (const currency of currencies) {
    const eligible = report.invoices
      .filter((invoice) => invoice.currency === currency && !invoice.do_not_pursue && invoice.superseded_by === "")
      .reduce((sum, invoice) => sum.plus(invoice.disputable), new Decimal(0));
    const shown = report.total_disputable.find((total) => total.currency === currency);
    expect(new Decimal(shown?.amount ?? "0").equals(eligible)).toBe(true);
    const eligibleDefense = report.invoices
      .filter((invoice) => invoice.currency === currency && !invoice.do_not_pursue && invoice.superseded_by === "")
      .reduce((sum, invoice) => sum.plus(invoice.defense), new Decimal(0));
    const shownDefense = report.total_defense.find((total) => total.currency === currency);
    expect(new Decimal(shownDefense?.amount ?? "0").equals(eligibleDefense)).toBe(true);
  }
}

function assertExcluded(report: RunReport): void {
  for (const currency of new Set(report.invoices.map((invoice) => invoice.currency))) {
    const excludedInvoices = report.invoices.filter(
      (invoice) => invoice.currency === currency && (invoice.do_not_pursue || invoice.superseded_by !== ""),
    );
    if (excludedInvoices.length === 0) continue;
    const excluded = excludedInvoices.reduce((sum, invoice) => sum.plus(invoice.disputable), new Decimal(0));
    const eligible = report.invoices
      .filter((invoice) => invoice.currency === currency && !invoice.do_not_pursue && invoice.superseded_by === "")
      .reduce((sum, invoice) => sum.plus(invoice.disputable), new Decimal(0));
    const shown = new Decimal(report.total_disputable.find((total) => total.currency === currency)?.amount ?? "0");
    expect(shown.equals(eligible)).toBe(true);
    expect(excluded.greaterThan(0)).toBe(true);
  }
}

function assertFindingOrder(built: Built, report: RunReport, findingPerm: readonly number[]): void {
  for (const invoice of built.invoices) {
    const findings = report.findings.filter((finding) => finding.invoice_id === invoice.invoice_number);
    if (findings.length <= 1) continue;
    expect(counted(invoice, reorder(findings, findingPerm)).amount.toFixed(2)).toBe(counted(invoice, findings).amount.toFixed(2));
  }
}

function assertOverlap(drawn: Drawn, convention: "day0" | "day1"): void {
  const rate = money(20_000);
  const exact = charge({
    id: "ln_early",
    container: "SLLU0000088",
    charged_from: "2026-02-13",
    charged_to: "2026-02-17",
    days: "5",
    rate,
    amount: money(20_000 * 5),
  });
  const extra = charge({
    id: "ln_extra",
    container: "SLLU0000088",
    charged_from: "2026-02-18",
    charged_to: "2026-02-20",
    days: "3",
    rate,
    amount: money(20_000 * 3 + drawn.overlapExtraCents),
  });
  const lineSumCents = 20_000 * 5 + 20_000 * 3 + drawn.overlapExtraCents;
  const totalCents = Math.min(drawn.overlapTotalCents, lineSumCents);
  const early = withAvailability(makeInvoice("SYN-EARLY", "USD", "2026-03-01", "valid", 20_000 * 5, [exact], false));
  const late = withAvailability(
    makeInvoice("SYN-LATE", "USD", "2026-03-21", "valid", totalCents, [{ ...exact, id: "ln_same" }, extra], false),
  );
  const report = execute(
    {
      invoices: [early, late],
      parties: { "SYN-EARLY": "sample_line", "SYN-LATE": "sample_line" },
      reissues: [],
      kinds: {},
      zeroLineIds: [],
      mismatchLineIds: [],
      defenseIds: [],
    },
    convention,
  );
  const row = report.invoices.find((invoice) => invoice.invoice_id === "SYN-LATE");
  if (row === undefined) throw new Error("Missing the overlap invoice.");
  const printed = new Decimal(moneyDigits(exact.amount)).plus(moneyDigits(extra.amount));
  const total = printedTotal(late);
  const own = report.findings.filter((finding) => finding.invoice_id === "SYN-LATE");
  const amount = counted(late, own).amount;
  expect(amount.lessThanOrEqualTo(printed)).toBe(true);
  expect(amount.lessThanOrEqualTo(total)).toBe(true);
  expect(new Decimal(row.disputable).lessThanOrEqualTo(printed)).toBe(true);
  expect(new Decimal(row.disputable).lessThanOrEqualTo(total)).toBe(true);
  expect(new Decimal(row.defense).lessThanOrEqualTo(printed)).toBe(true);
  expect(new Decimal(row.defense).lessThanOrEqualTo(total)).toBe(true);
  const rules = report.findings.filter((finding) => finding.invoice_id === "SYN-LATE").map((finding) => finding.rule);
  expect(rules).toContain("R3");
  expect(rules).toContain("R4");
  expect(rules).toContain("R5");
}

function assertR5Lines(built: Built, report: RunReport): void {
  const duplicates = report.findings.filter((finding) => finding.rule === "R5");
  for (const id of built.zeroLineIds) {
    expect(duplicates.some((finding) => finding.line_ids.includes(id))).toBe(false);
    expect(report.findings.some((finding) => finding.line_ids.length === 1 && finding.line_ids[0] === id)).toBe(false);
  }
  for (const id of built.mismatchLineIds) {
    expect(duplicates.some((finding) => finding.line_ids.includes(id))).toBe(false);
  }
}

function assertDefense(built: Built, report: RunReport): void {
  const invoice = built.invoices.find((item) => item.invoice_number === "SYN-DEF");
  const row = report.invoices.find((item) => item.invoice_id === "SYN-DEF");
  if (invoice === undefined || row === undefined) throw new Error("Missing the defense invoice.");
  const defense = new Decimal(row.defense);
  expect(defense.greaterThan(0)).toBe(true);
  expect(defense.lessThanOrEqualTo(printedTotal(invoice))).toBe(true);
  expect(row.disputable).toBe("0.00");
  const own = report.findings.filter((finding) => finding.invoice_id === "SYN-DEF" && finding.defense_only);
  expect(counted(invoice, own).amount.toFixed(2)).toBe(row.defense);
}

function build(drawn: Drawn, defenseIds: readonly string[]): Built {
  const hostLine = drawn.hostLines[0];
  if (hostLine === undefined) throw new Error("A host line is required.");
  const hostFrom = addDays("2026-02-10", hostLine.start);
  const hostTo = addDays(hostFrom, hostLine.span - 1);
  const host = drawn.hostLines.map((item, index) => drawnLine(`ln_h${index + 1}`, "SLLU0000048", item));
  const exact = hostLine.rateCents * dayCount(hostFrom, hostTo, "day1");
  const relations: { id: string; relation: Relation }[] = [
    { id: "ln_exact", relation: "exact" },
    { id: "ln_surcharge", relation: "surcharge" },
    { id: "ln_discount", relation: "discount" },
    { id: "ln_zero", relation: "zero" },
  ];
  const overlapLines = relations.map((item) =>
    charge({
      id: item.id,
      container: "SLLU0000048",
      charge: hostLine.charge,
      charged_from: hostFrom,
      charged_to: hostTo,
      rate: money(hostLine.rateCents),
      amount: money(relatedCents(exact, item.relation)),
    }),
  );
  const extras = drawn.laterExtras.map((item, index) => drawnLine(`ln_x${index + 1}`, "SLLU0000048", item));
  const skipLine = charge({
    id: "ln_skip",
    container: "SLLU0000077",
    amount: "80.00",
    rate: "10.00",
    charged_from: "2026-02-13",
    charged_to: "2026-02-17",
    days: "5",
  });
  const oldLine = charge({
    id: "ln_old",
    container: "SLLU0000066",
    amount: "80.00",
    rate: "10.00",
    charged_from: "2026-02-13",
    charged_to: "2026-02-17",
    days: "5",
  });
  const invoices = [
    makeInvoice("SYN-HOST", "USD", "2026-03-01", "valid", drawn.hostTotalCents, host, false),
    makeInvoice("SYN-LATER", "USD", "2026-03-15", "valid", drawn.laterTotalCents, [...overlapLines, ...extras], false),
    makeInvoice("SYN-ZERO", "USD", "2026-03-02", "zero", 0, [charge({ id: "ln_z", container: "SLLU0000055", amount: "0.00" })], drawn.fragmentOnZero),
    makeInvoice("SYN-ABSENT", "USD", "2026-03-03", "absent", 0, [charge({ id: "ln_abs", container: "SLLU0000054", amount: "40.00" })], false),
    makeInvoice("SYN-UNREAD", "USD", "2026-03-04", "unreadable", 0, [charge({ id: "ln_bad", container: "SLLU0000053" })], true),
    makeInvoice("SYN-NEG", "USD", "2026-03-05", "negative", 100, [charge({ id: "ln_neg", container: "SLLU0000052", amount: "40.00" })], false),
    makeInvoice("SYN-SKIP", "USD", "2026-03-06", "valid", drawn.skipTotalCents, [skipLine], false),
    makeInvoice("SYN-OLD", "USD", "2026-03-07", "valid", drawn.oldTotalCents, [oldLine], false),
    makeInvoice("SYN-NEW", "USD", "2026-03-16", "valid", 100, [charge({ id: "ln_new", container: "SLLU0000066", amount: "10.00", rate: "10.00" })], false),
    makeInvoice(
      "SYN-EUR",
      "EUR",
      "2026-03-09",
      "valid",
      drawn.eurTotalCents,
      [charge({ id: "ln_eur", container: "SLLU0000051", amount: money(drawn.eurAmountCents), rate: "10.00" })],
      false,
    ),
    makeInvoice(
      "SYN-DEF",
      "USD",
      "2026-03-11",
      "valid",
      100_000,
      [
        charge({
          id: "ln_def",
          container: "SLLU0000040",
          amount: "80.00",
          rate: "10.00",
          charged_from: "2026-02-13",
          charged_to: "2026-02-17",
          days: "5",
        }),
      ],
      false,
    ),
  ];
  if (invoices.length !== INVOICE_COUNT) throw new Error(`Expected ${INVOICE_COUNT} invoices.`);
  return {
    invoices,
    parties: {
      "SYN-HOST": "sample_line",
      "SYN-LATER": "sample_line",
      "SYN-ZERO": "sample_line",
      "SYN-ABSENT": "sample_line",
      "SYN-UNREAD": "sample_line",
      "SYN-NEG": "sample_line",
      "SYN-SKIP": "northbay_line",
      "SYN-OLD": "sample_line",
      "SYN-NEW": "sample_line",
      "SYN-EUR": "sample_line",
      "SYN-DEF": "cobalt_line",
    },
    reissues: [{ invoice_number: "SYN-NEW", reissue_of: "SYN-OLD" }],
    kinds: {
      "SYN-HOST": "valid",
      "SYN-LATER": "valid",
      "SYN-ZERO": "zero",
      "SYN-ABSENT": "absent",
      "SYN-UNREAD": "unreadable",
      "SYN-NEG": "negative",
      "SYN-SKIP": "valid",
      "SYN-OLD": "valid",
      "SYN-NEW": "valid",
      "SYN-EUR": "valid",
      "SYN-DEF": "valid",
    },
    zeroLineIds: ["ln_zero", "ln_z"],
    mismatchLineIds: ["ln_surcharge", "ln_discount"],
    defenseIds: [...defenseIds],
  };
}

function execute(built: Built, convention: "day0" | "day1"): RunReport {
  return runRules(built.invoices, config, convention, built.parties, built.reissues, catalog, {
    asOf: "2030-01-01",
    defenseInvoiceIds: built.defenseIds,
  });
}

function signature(report: RunReport): unknown {
  return {
    totals: report.total_disputable,
    defense: report.total_defense,
    invoices: [...report.invoices]
      .map((invoice) => [invoice.invoice_id, invoice.disputable, invoice.defense, invoice.do_not_pursue, invoice.superseded_by])
      .sort(),
    findings: report.findings.map((finding) => [finding.invoice_id, finding.rule, finding.disputable_amount, finding.currency, [...finding.line_ids].sort().join(",")]).sort(),
  };
}

function permArb(length: number): fc.Arbitrary<number[]> {
  return fc.shuffledSubarray(
    Array.from({ length }, (_, index) => index),
    { minLength: length, maxLength: length },
  );
}

function reorder<T>(items: readonly T[], perm: readonly number[]): T[] {
  const place = new Map(perm.map((index, order) => [index, order]));
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => (place.get(left.index) ?? 0) - (place.get(right.index) ?? 0) || left.index - right.index)
    .map((entry) => entry.item);
}

function reorderBuilt(built: Built, invoicePerm: readonly number[], linePerm: readonly number[]): Built {
  return {
    ...built,
    invoices: reorder(built.invoices, invoicePerm).map((invoice) => ({ ...invoice, lines: reorder(invoice.lines, linePerm) })),
  };
}

function withAvailability(invoice: RunInvoice): RunInvoice {
  return {
    ...invoice,
    elements: {
      ...invoice.elements,
      container_availability_date: { state: "present", text: "2026-02-10", value: "2026-02-10", page: 1 },
    },
  };
}

function makeInvoice(
  number: string,
  currency: string,
  invoiceDate: string,
  kind: TotalKind,
  totalCents: number,
  lines: RunLine[],
  fragments: boolean,
): RunInvoice {
  const elements = {} as RunInvoice["elements"];
  for (const key of ELEMENT_KEYS) {
    elements[key] = { state: "present", text: "shown", value: "shown", page: 1 };
  }
  elements.invoice_date = { state: "present", text: invoiceDate, value: invoiceDate, page: 1 };
  elements.applicable_rule = { state: "present", text: "Sample schedule", value: "Sample schedule", page: 1 };
  elements.container_availability_date = { state: "present", text: "2026-02-10", value: "2026-02-10", page: 1 };
  const total = kind === "zero" ? "0.00" : kind === "negative" ? "-5.00" : money(Math.max(totalCents, 1));
  elements.total_due = { state: "present", text: total, value: total, page: 1 };
  if (kind === "unreadable") elements.total_due = { state: "unreadable", text: "see attached", page: 1 };
  const invoice: RunInvoice = {
    invoice_number: number,
    currency,
    elements: kind === "absent" ? confirmAbsentTotal(elements) : elements,
    lines,
    unresolved: fragments ? [{ page: 1 }] : [],
  };
  return invoice;
}

function confirmAbsentTotal(elements: RunInvoice["elements"]): RunInvoice["elements"] {
  const session = startReview({
    documentHash: "hash-property",
    pages: 1,
    name: "Reviewer",
    at: "2026-11-09T21:13:00Z",
    invoice: { elements: {}, conflicts: [], header_conflicts: [], charge_lines: [], unresolved: [] },
    elements: { ...elements, total_due: { state: "suggested_absent", page: null } } as ElementRecord,
  });
  session.acknowledge(1);
  session.confirmAbsent("total_due");
  return session.view().elements;
}

function drawnLine(id: string, container: string, item: DrawnLine): RunLine {
  const from = addDays("2026-02-10", item.start);
  const to = addDays(from, item.span - 1);
  return charge({
    id,
    container,
    charge: item.charge,
    charged_from: from,
    charged_to: to,
    days: String(dayCount(from, to, "day1")),
    rate: money(item.rateCents),
    amount: money(item.amountCents),
  });
}

function relatedCents(exact: number, relation: Relation): number {
  if (relation === "exact") return exact;
  if (relation === "surcharge") return exact + 250;
  if (relation === "zero") return 0;
  return exact <= 1 ? 0 : Math.floor(exact / 2);
}

function charge(overrides: Partial<RunLine> = {}): RunLine {
  return {
    id: "ln_1",
    container: "SLLU0000048",
    charge: "demurrage",
    charged_from: "2026-02-13",
    charged_to: "2026-02-17",
    days: "5",
    rate: "10.00",
    amount: "50.00",
    container_page: 1,
    from_page: 1,
    to_page: 1,
    days_page: 1,
    rate_page: 1,
    amount_page: 1,
    ...overrides,
  };
}

function lineArb(): fc.Arbitrary<DrawnLine> {
  return fc.record({
    amountCents: fc.integer({ min: 0, max: 20_000 }),
    rateCents: fc.integer({ min: 1, max: 5_000 }),
    start: fc.integer({ min: 0, max: 12 }),
    span: fc.integer({ min: 1, max: 8 }),
    charge: fc.constantFrom("demurrage" as const, "detention" as const),
  });
}

function withKinds(loaded: CustomerConfig): CustomerConfig {
  return {
    ...loaded,
    billing_party_kinds: {
      ...(loaded.billing_party_kinds ?? {}),
      sample_line: "ocean_carrier",
      northbay_line: "ocean_carrier",
      cobalt_line: "terminal",
    },
  };
}

function printedTotal(invoice: RunInvoice): Decimal {
  const view = invoice.elements.total_due;
  if (!("value" in view) || view.value === undefined) return new Decimal(0);
  return new Decimal(view.value);
}

function moneyDigits(amount: string): string {
  const match = /^(-?\d+\.\d{2})/.exec(amount.trim());
  return match?.[1] ?? "0.00";
}

function money(cents: number): string {
  return new Decimal(cents).dividedBy(100).toFixed(2);
}

function isLine(finding: Finding): boolean {
  return finding.rule !== "R1" && finding.rule !== "R2" && finding.line_ids.length === 1 && !finding.evidence.some((item) => item.field === "total_due");
}

function isGroup(finding: Finding): boolean {
  return finding.rule !== "R1" && finding.rule !== "R2" && finding.line_ids.length > 1 && !finding.evidence.some((item) => item.field === "total_due");
}
