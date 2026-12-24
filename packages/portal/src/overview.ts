import { Decimal } from "decimal.js";
import {
  confirmedAbsentFromStore,
  counted,
  countedV1,
  type ConfirmedAbsent,
  type CountedFinding,
  type CountedInvoice,
  type DayAmount,
  type ElementValue,
  MONEY_POLICY,
  MONEY_POLICY_V1,
} from "dd-core";

/**
 * The Overview totals, built on the portal server from portal_overview's reviewed inputs.
 * Every total is dd-core's counted() per invoice, then a sum of whole invoices in one currency. A stage whose
 * findings were all found under money-v1 is counted as money-v1 counted it, so a dispute sent then still shows
 * what its email asked for. An amount the rules hold as unproven is Pending, never 0.00.
 * Every finding's own run must have recorded the invoice's current review revision; otherwise the invoice
 * changed after that finding (Changed), or that can't be shown (Pending). Only then are findings on one
 * invoice combined, and only when they come from one rules run and convention, or all have an equivalent
 * finding in the latest published run, which also saw that revision. Anything else leaves that invoice out
 * of that one total, in the currency its findings were authorized in, and is counted, so a partial total
 * is never shown as complete. Nothing here uses floating point.
 */

/** One row of portal_overview, as pg returns it. */
export type OverviewInvoiceRow = {
  invoice_id: string;
  currency: string;
  received_on: string | null;
  status: string;
  stage: string;
  biller_kind: string | null;
  billed: string | null;
  review_revision: string;
  total_due: unknown;
  lines: unknown;
  findings: unknown;
};

export type OverviewMoney = { currency: string; amount: string };

/** One stage total in one currency. amount covers `invoices`; `changed` and `pending` invoices are left out. */
export type StageTotal = {
  currency: string;
  amount: string;
  invoices: number;
  /** Left out: the invoice was corrected after the run its findings come from. */
  changed: number;
  /** Left out: an amount is not known yet, or the findings cannot be combined safely. */
  pending: number;
};

export type BillerType = "carrier" | "terminal" | "drayage" | "chassis" | "unclassified";

export type BillerTypeRow = { type: BillerType; billed: string; validated: StageTotal };

export type BillerTypeTable = { currency: string; rows: BillerTypeRow[]; total: { billed: string; validated: StageTotal } };

export type AcceptedNote = {
  /** Accepted or partially recovered findings that are still waiting for money. */
  findings: number;
  /** What is still owed, per currency, when it is exact for every one of them. Null otherwise. */
  outstanding: OverviewMoney[] | null;
};

/** Invoices left out of a stage whose findings do not share one known currency, so no currency total can carry them. */
export type Unallocated = { validated: number; dispute: number };

export type PortalOverview = {
  /** The earliest received date, for "since". Null with no invoices. */
  since: string | null;
  /** Invoices not Checked on the latest checks (stale or still running), other than Not audited. Unsent findings on them are in no total. */
  checking: number;
  validated: StageTotal[];
  dispute: StageTotal[];
  unallocated: Unallocated;
  realized: OverviewMoney[];
  accepted: AcceptedNote;
  billerTypes: BillerTypeTable[];
};

type Bucket = "validated" | "dispute" | "accepted";

export type Item = {
  bucket: Bucket;
  runId: string | null;
  convention: string | null;
  runRevision: string | null;
  publishedEquivalent: boolean;
  publishedRevision: string | null;
  rule: CountedFinding["rule"];
  lineIds: string[];
  evidenceFields: string[];
  amount: string | null;
  currency: string | null;
  recovered: OverviewMoney[];
  moneyPolicy: string | null;
  dayAmounts: DayAmount[] | null;
  /** The finding's own run could not tell which overlapping days to count on this invoice. */
  unclearOverlap: boolean;
};

type Invoice = {
  id: string;
  currency: string;
  type: BillerType;
  billed: string | null;
  revision: string;
  totalDue: ElementValue | ConfirmedAbsent | null;
  lines: { id: string; amount: string }[] | null;
  items: Item[];
};

/**
 * The outcome of one stage on one invoice. currency is the one its findings were authorized in, which can
 * differ from the invoice's current currency after a correction; null when they don't share one.
 */
export type InvoiceStage =
  | { kind: "counted"; currency: string; amount: Decimal }
  | { kind: "changed"; currency: string | null }
  | { kind: "pending"; currency: string | null };

const RULES: readonly string[] = ["R1", "R2", "R3", "R4", "R5", "manual"];
const MONEY = /^-?\d+\.\d{2}$/;

export function buildOverview(rows: readonly OverviewInvoiceRow[], realized: readonly OverviewMoney[]): PortalOverview {
  const money = rows.map(invoiceMoneyOf);
  const totals = moneyTotals(money);
  const validated = new Map<string, InvoiceStage>();
  for (const item of money) if (item.validated !== undefined) validated.set(item.invoice.id, item.validated);
  const received = rows.map((row) => row.received_on).filter((value): value is string => typeof value === "string" && value !== "");
  return {
    since: received.length === 0 ? null : [...received].sort()[0] ?? null,
    checking: rows.filter((row) => row.stage !== "Checked" && row.status !== "Not audited").length,
    validated: totals.validated,
    dispute: totals.dispute,
    unallocated: totals.unallocated,
    realized: realized
      .filter((item) => MONEY.test(item.amount))
      .map((item): [string, string] => [item.currency, item.amount])
      .sort(byCurrencyKey)
      .map(([currency, amount]) => ({ currency, amount })),
    accepted: totals.accepted,
    billerTypes: billerTypesOf(
      money.map((item) => item.invoice),
      validated,
    ),
  };
}

/**
 * One invoice's own results: its Validated and Under dispute stages, each counted() on that invoice alone
 * under the checks below. Shared with the Containers pages, so they add exactly the same per-invoice
 * amounts the Overview adds, and never a part of one.
 */
export type InvoiceMoney = {
  invoice: { id: string; currency: string; type: BillerType; billed: string | null; revision: string; items: readonly Item[] };
  validated?: InvoiceStage;
  dispute?: InvoiceStage;
};

export function invoiceMoneyOf(row: OverviewInvoiceRow): InvoiceMoney {
  const invoice = toInvoice(row);
  const forValidated = invoice.items.filter((item) => item.bucket === "validated");
  const forDispute = invoice.items.filter((item) => item.bucket === "dispute");
  const money: InvoiceMoney = { invoice };
  if (forValidated.length > 0) money.validated = stageOf(invoice, forValidated);
  if (forDispute.length > 0) money.dispute = stageOf(invoice, forDispute);
  return money;
}

/** Stage totals per currency, the unallocated counts and the accepted note, over whole invoices only. */
export function moneyTotals(list: readonly InvoiceMoney[]): {
  validated: StageTotal[];
  dispute: StageTotal[];
  unallocated: Unallocated;
  accepted: AcceptedNote;
} {
  const validated = new Map<string, InvoiceStage>();
  const dispute = new Map<string, InvoiceStage>();
  for (const item of list) {
    if (item.validated !== undefined) validated.set(item.invoice.id, item.validated);
    if (item.dispute !== undefined) dispute.set(item.invoice.id, item.dispute);
  }
  const invoices = list.map((item) => item.invoice);
  return {
    validated: totalsOf(invoices, validated),
    dispute: totalsOf(invoices, dispute),
    unallocated: { validated: unallocatedOf(validated), dispute: unallocatedOf(dispute) },
    accepted: acceptedOf(invoices),
  };
}

/**
 * counted() over one stage's findings on one invoice, or why it can't be. The printed lines and total are
 * the invoice's current reviewed rows, so every finding's own run must have seen this same revision. That
 * is checked first, finding by finding: a newer published run with an equivalent finding never stands in
 * for the revision the finding was originally found on.
 */
function stageOf(invoice: Invoice, items: readonly Item[]): InvoiceStage {
  const currency = sharedCurrency(items);
  if (items.length === 0) return { kind: "pending", currency };
  if (items.some((item) => item.runRevision !== null && item.runRevision !== invoice.revision)) return { kind: "changed", currency };
  if (items.some((item) => item.runRevision === null)) return { kind: "pending", currency };
  if (currency === null || currency !== invoice.currency) return { kind: "pending", currency };
  const priced = items.flatMap((item) => (item.amount === null ? [] : [{ ...item, amount: item.amount }]));
  if (priced.length !== items.length) return { kind: "pending", currency };
  const first = priced[0];
  if (first === undefined) return { kind: "pending", currency };
  const oneRun = priced.every(
    (item) => item.runId !== null && item.convention !== null && item.runId === first.runId && item.convention === first.convention,
  );
  const equivalent = priced.every((item) => item.publishedEquivalent && item.publishedRevision === invoice.revision);
  if (!oneRun && !equivalent) return { kind: "pending", currency };
  if (invoice.totalDue === null || invoice.lines === null) return { kind: "pending", currency };
  const input: CountedInvoice = { currency: invoice.currency, lines: invoice.lines, elements: { total_due: invoice.totalDue } };
  const findings: CountedFinding[] = priced.map((item) => ({
    rule: item.rule,
    line_ids: item.lineIds,
    disputable_amount: item.amount,
    evidence: item.evidenceFields.map((field) => ({ field })),
    day_amounts: item.dayAmounts,
  }));
  if (priced.every((item) => item.moneyPolicy === MONEY_POLICY_V1)) return { kind: "counted", currency, amount: countedV1(input, findings) };
  if (!priced.every((item) => item.moneyPolicy === MONEY_POLICY || item.moneyPolicy === MONEY_POLICY_V1)) return { kind: "pending", currency };
  if (priced.some((item) => item.unclearOverlap)) return { kind: "pending", currency };
  const { amount, hold } = counted(input, findings);
  return hold === null ? { kind: "counted", currency, amount } : { kind: "pending", currency };
}

/** The one currency every finding was authorized in, or null. */
function sharedCurrency(items: readonly Item[]): string | null {
  const first = items[0]?.currency ?? null;
  if (first === null) return null;
  return items.every((item) => item.currency === first) ? first : null;
}

function unallocatedOf(stages: ReadonlyMap<string, InvoiceStage>): number {
  let count = 0;
  for (const stage of stages.values()) if (stage.kind !== "counted" && stage.currency === null) count += 1;
  return count;
}

function totalsOf(invoices: readonly Pick<Invoice, "id">[], stages: ReadonlyMap<string, InvoiceStage>): StageTotal[] {
  const byCurrency = new Map<string, Tally>();
  for (const invoice of invoices) {
    const stage = stages.get(invoice.id);
    if (stage === undefined || stage.currency === null) continue;
    const tally = byCurrency.get(stage.currency) ?? emptyTally();
    add(tally, stage);
    byCurrency.set(stage.currency, tally);
  }
  return [...byCurrency.entries()].sort(byCurrencyKey).map(([currency, tally]) => toStage(currency, tally));
}

/**
 * Rows add the very same per-invoice results the Validated bar adds, in the same currency, so they sum to
 * it exactly. Billed is in the invoice's own currency.
 */
function billerTypesOf(invoices: readonly Pick<Invoice, "id" | "currency" | "type" | "billed">[], validated: ReadonlyMap<string, InvoiceStage>): BillerTypeTable[] {
  const tables = new Map<string, Map<BillerType, { billed: Decimal; tally: Tally }>>();
  for (const invoice of invoices) {
    const found = validated.get(invoice.id);
    const stage = found === undefined || found.currency === null ? undefined : { ...found, currency: found.currency };
    if (invoice.billed !== null) {
      const row = rowOf(tables, invoice.currency, invoice.type);
      row.billed = row.billed.plus(invoice.billed);
    }
    if (stage !== undefined) add(rowOf(tables, stage.currency, invoice.type).tally, stage);
  }
  return [...tables.entries()].sort(byCurrencyKey).map(([currency, table]) => {
    const rows = BILLER_TYPES.flatMap((type) => {
      const row = table.get(type);
      return row === undefined ? [] : [{ type, billed: row.billed.toFixed(2), validated: toStage(currency, row.tally) }];
    });
    let billed = new Decimal(0);
    const total = emptyTally();
    for (const row of table.values()) {
      billed = billed.plus(row.billed);
      total.amount = total.amount.plus(row.tally.amount);
      total.invoices += row.tally.invoices;
      total.changed += row.tally.changed;
      total.pending += row.tally.pending;
    }
    return { currency, rows, total: { billed: billed.toFixed(2), validated: toStage(currency, total) } };
  });
}

function rowOf(tables: Map<string, Map<BillerType, { billed: Decimal; tally: Tally }>>, currency: string, type: BillerType): { billed: Decimal; tally: Tally } {
  const table = tables.get(currency) ?? new Map<BillerType, { billed: Decimal; tally: Tally }>();
  tables.set(currency, table);
  const row = table.get(type) ?? { billed: new Decimal(0), tally: emptyTally() };
  table.set(type, row);
  return row;
}

const BILLER_TYPES: readonly BillerType[] = ["carrier", "terminal", "drayage", "chassis", "unclassified"];

/**
 * Agreed amounts can overlap like any findings, so they are never added up across findings on one invoice.
 * What is still owed is exact only when each invoice has one such finding with a known agreed amount.
 */
function acceptedOf(invoices: readonly { items: readonly Item[] }[]): AcceptedNote {
  let findings = 0;
  let exact = true;
  const owed = new Map<string, Decimal>();
  for (const invoice of invoices) {
    const items = invoice.items.filter((item) => item.bucket === "accepted");
    if (items.length === 0) continue;
    findings += items.length;
    const only = items[0];
    if (items.length !== 1 || only === undefined || only.amount === null || only.currency === null) {
      exact = false;
      continue;
    }
    const back = only.recovered.find((money) => money.currency === only.currency);
    const net = back === undefined ? new Decimal(0) : Decimal.max(new Decimal(back.amount), 0);
    const left = Decimal.max(new Decimal(only.amount).minus(net), 0);
    owed.set(only.currency, (owed.get(only.currency) ?? new Decimal(0)).plus(left));
  }
  return {
    findings,
    outstanding: exact
      ? [...owed.entries()].sort(byCurrencyKey).map(([currency, amount]) => ({ currency, amount: amount.toFixed(2) }))
      : null,
  };
}

type Tally = { amount: Decimal; invoices: number; changed: number; pending: number };

function emptyTally(): Tally {
  return { amount: new Decimal(0), invoices: 0, changed: 0, pending: 0 };
}

function add(tally: Tally, stage: InvoiceStage): void {
  if (stage.kind === "counted") {
    tally.amount = tally.amount.plus(stage.amount);
    tally.invoices += 1;
  } else if (stage.kind === "changed") {
    tally.changed += 1;
  } else {
    tally.pending += 1;
  }
}

function toStage(currency: string, tally: Tally): StageTotal {
  return { currency, amount: tally.amount.toFixed(2), invoices: tally.invoices, changed: tally.changed, pending: tally.pending };
}

/** USD first, then the rest by code. */
export function byCurrencyKey(left: [string, unknown], right: [string, unknown]): number {
  if (left[0] === right[0]) return 0;
  if (left[0] === "USD") return -1;
  if (right[0] === "USD") return 1;
  return left[0] < right[0] ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Reading the database row. Anything malformed makes that finding or invoice pending, never a guess.
// ---------------------------------------------------------------------------

function toInvoice(row: OverviewInvoiceRow): Invoice {
  return {
    id: row.invoice_id,
    currency: row.currency,
    type: billerType(row.biller_kind),
    billed: row.billed !== null && MONEY.test(row.billed) ? row.billed : null,
    revision: row.review_revision,
    totalDue: totalDueOf(row.total_due),
    lines: linesOf(row.lines),
    items: Array.isArray(row.findings) ? row.findings.flatMap(itemOf) : [],
  };
}

function billerType(kind: string | null): BillerType {
  if (kind === "ocean_carrier" || kind === "nvocc") return "carrier";
  if (kind === "terminal") return "terminal";
  if (kind === "trucker") return "drayage";
  if (kind === "chassis_provider") return "chassis";
  return "unclassified";
}

function itemOf(value: unknown): Item[] {
  if (!isRecord(value)) return [];
  const bucket = value.bucket;
  if (bucket !== "validated" && bucket !== "dispute" && bucket !== "accepted") return [];
  const rule = value.rule;
  if (typeof rule !== "string" || !RULES.includes(rule)) return [];
  const amount = typeof value.amount === "string" && MONEY.test(value.amount) ? value.amount : null;
  return [
    {
      bucket,
      runId: stringOrNull(value.run_id),
      convention: stringOrNull(value.convention),
      runRevision: stringOrNull(value.run_revision),
      publishedEquivalent: value.published_equivalent === true,
      publishedRevision: stringOrNull(value.published_revision),
      rule: rule as CountedFinding["rule"],
      lineIds: stringList(value.line_ids),
      evidenceFields: stringList(value.evidence_fields),
      amount,
      currency: stringOrNull(value.currency),
      recovered: Array.isArray(value.recovered)
        ? value.recovered.flatMap((money: unknown) =>
            isRecord(money) && typeof money.currency === "string" && typeof money.amount === "string" && MONEY.test(money.amount)
              ? [{ currency: money.currency, amount: money.amount }]
              : [],
          )
        : [],
      moneyPolicy: stringOrNull(value.money_policy),
      dayAmounts: dayAmountsOf(value.day_amounts),
      unclearOverlap: value.unclear_overlap !== false,
    },
  ];
}

/** The stored element row, as the rules read it. Null when it is not one of the stored shapes. */
function totalDueOf(value: unknown): ElementValue | ConfirmedAbsent | null {
  if (!isRecord(value)) return null;
  const state = value.state;
  if (state === "confirmed_absent") return confirmedAbsentFromStore();
  if (state === "suggested_absent" || state === "not_applicable") return { state, page: null };
  if (state === "present" || state === "unreadable") {
    const text = value.text;
    const page = value.page;
    if (typeof text !== "string" || text === "" || typeof page !== "number" || !Number.isInteger(page) || page < 1) return null;
    const element: ElementValue = { state, text, page };
    if (typeof value.value === "string" && value.value !== "") element.value = value.value;
    return element;
  }
  return null;
}

function linesOf(value: unknown): { id: string; amount: string }[] | null {
  if (!Array.isArray(value)) return null;
  const lines: { id: string; amount: string }[] = [];
  for (const line of value) {
    if (!isRecord(line) || typeof line.id !== "string" || typeof line.amount !== "string") return null;
    lines.push({ id: line.id, amount: line.amount });
  }
  return lines;
}

/** Null when the record is missing or malformed. counted() then holds the amount instead of guessing. */
function dayAmountsOf(value: unknown): DayAmount[] | null {
  if (!Array.isArray(value)) return null;
  const days: DayAmount[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.day !== "string" || typeof item.amount !== "string" || !MONEY.test(item.amount)) return null;
    days.push({ day: item.day, amount: item.amount });
  }
  return days;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
