import { Decimal } from "decimal.js";
import { pickContract, type ContractCatalog } from "../contracts.js";
import { ELEMENT_KEYS, type ElementKey } from "../elements.js";
import { addDays, dayCount, isUnreadable, parseDate, type DayConvention } from "../normalize/dates.js";
import { parseMoney } from "../normalize/money.js";
import { forRules } from "../presence.js";
import type { ConfirmedAbsent } from "../review.js";
import { findingSchema, type DayAmount, type ElementValue, type Finding } from "../schema.js";
import { FRAGMENTS_UNRESOLVED } from "./moneyPolicy.js";
import { printedFallback, printedFreeTime, type FallbackReason, type PrintedMethod, type PrintedMissing } from "./printedFreeTime.js";

export type FreeLine = {
  id: string;
  container: string;
  charge: string;
  charged_from: string;
  charged_to: string;
  amount: string;
  from_page: number;
  to_page: number;
  amount_page: number;
  /** Printed days and per-day rate. Only the printed-free-time fallback reads them. */
  days?: string;
  rate?: string;
  rate_page?: number;
};

export type FreeInvoice = {
  invoice_number: string;
  currency: string;
  elements: Record<ElementKey, ElementValue | ConfirmedAbsent>;
  lines: readonly FreeLine[];
  unresolved?: readonly { page: number }[];
};

/**
 * `basis` says where the free time came from. "contract": a contract version (contractVersionId).
 * "printed": the free time printed on the invoice, used only with no contract terms for these dates.
 * A printed result carries its pricing method, and `flag` when the printed free time starts before availability.
 * needs_info with `printed` is a contract reason plus why the printed free time could not be used.
 */
export type FreeResult =
  | ({ outcome: "finding"; findings: Finding[]; convention_sensitive: boolean } & FreeBasis)
  | ({ outcome: "none"; convention_sensitive: boolean } & FreeBasis)
  | { outcome: "needs_info"; missing: string; printed?: PrintedMissing }
  | { outcome: "not_evaluable"; missing?: string };

type FreeBasis =
  | { basis: "contract"; contractVersionId: string }
  | { basis: "printed"; contractVersionId: null; method: PrintedMethod; flag?: PrintedMissing };

const notEvaluable = { outcome: "not_evaluable" } as const;
const moneyText = /^\d+\.\d{2}$/;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

/**
 * R3. Compare the billed demurrage with the contract free time.
 * The party id is already resolved. This function does not match printed names.
 * Day 0 and day 1 are both judged so one call can say whether they disagree.
 * Detention has no pickup date, so a detention line is not evaluable.
 */
/** The version R3 would price from. Null when R3 would not price. */
export function contractVersionUsed(invoice: FreeInvoice, catalog: ContractCatalog, partyId: string): string | null {
  const facts = readFacts(invoice, catalog, partyId);
  if (facts === null || "missing" in facts || "printed" in facts) return null;
  return facts.versionId;
}

export function freeTime(
  invoice: FreeInvoice,
  catalog: ContractCatalog,
  billingPartyId: string,
  convention: DayConvention,
): FreeResult {
  if (convention !== "day0" && convention !== "day1") throw new TypeError("convention must be day0 or day1");
  if ((invoice.unresolved ?? []).length > 0) return { outcome: "not_evaluable", missing: FRAGMENTS_UNRESOLVED };
  const facts = readFacts(invoice, catalog, billingPartyId);
  if (facts === null) return notEvaluable;
  if ("printed" in facts) return fromPrinted(facts.printed, invoice, convention);
  if ("missing" in facts) return { outcome: "needs_info", missing: facts.missing };

  const judged = price(facts, convention);
  const other = price(facts, convention === "day0" ? "day1" : "day0");
  if (judged === null || other === null) return notEvaluable;

  const conventionSensitive = verdictKey(facts.billed, judged.expected) !== verdictKey(facts.billed, other.expected);
  if (!facts.billed.greaterThan(judged.expected)) {
    return { outcome: "none", convention_sensitive: conventionSensitive, basis: "contract", contractVersionId: facts.versionId };
  }

  const countedAs = convention === "day0" ? "day 0" : "day 1";
  const expectedText = judged.expected.toFixed(2);
  const billedText = facts.billed.toFixed(2);
  const disputable = facts.billed.minus(judged.expected).toFixed(2);
  if (!moneyText.test(expectedText) || !moneyText.test(billedText) || !moneyText.test(disputable)) return notEvaluable;

  return {
    outcome: "finding",
    convention_sensitive: conventionSensitive,
    basis: "contract",
    contractVersionId: facts.versionId,
    findings: [
      findingSchema.parse({
        rule: "R3",
        rule_version: 3,
        ground: "billing_error",
        citations: [facts.citation],
        invoice_id: invoice.invoice_number,
        line_ids: facts.lines.map((line) => line.id),
        expected: `${countLabel(judged.days, "chargeable day", "chargeable days")}, ${expectedText} ${invoice.currency} (counting ${facts.availability} as ${countedAs})`,
        actual: `billed ${countLabel(facts.billedDays, "day", "days")}, ${billedText} ${invoice.currency}`,
        disputable_amount: disputable,
        currency: invoice.currency,
        evidence: evidence(facts),
        explain: explain(facts, judged, invoice.currency),
        convention,
        day_amounts: judged.owed,
      }),
    ],
  };
}

type ReadyLine = {
  id: string;
  container: string;
  charged_from: string;
  charged_to: string;
  amount: Decimal;
  from_page: number;
  to_page: number;
  amount_page: number;
  days: string | undefined;
  rate: string | undefined;
  rate_page: number | undefined;
};

/** Everything R3 has read before it looks for a contract. The printed fallback starts from here. */
type PrintedStart = {
  contractMissing: FallbackReason;
  availability: string;
  availabilityPage: number;
  citation: string;
  citationPage: number;
  lines: ReadyLine[];
};

function fromPrinted(start: PrintedStart, invoice: FreeInvoice, convention: DayConvention): FreeResult {
  const result = printedFreeTime({
    invoice_number: invoice.invoice_number,
    currency: invoice.currency,
    elements: invoice.elements,
    lines: start.lines,
    availability: start.availability,
    availabilityPage: start.availabilityPage,
    citation: start.citation,
    citationPage: start.citationPage,
    convention,
    contractMissing: start.contractMissing,
  });
  if (result.outcome === "needs_info") return result;
  const basis = {
    basis: "printed" as const,
    contractVersionId: null,
    method: result.method,
    ...(result.flag === undefined ? {} : { flag: result.flag }),
  };
  // The printed window already says how the carrier counted, so both conventions give one answer.
  if (result.outcome === "none") return { outcome: "none", convention_sensitive: false, ...basis };
  return { outcome: "finding", findings: result.findings, convention_sensitive: false, ...basis };
}

type ReadyRate = {
  from_day: number;
  to_day?: number;
  per_day: string;
};

type Facts = {
  versionId: string;
  availability: string;
  availabilityPage: number;
  citation: string;
  citationPage: number;
  lines: ReadyLine[];
  billed: Decimal;
  billedDays: number;
  lastTo: string;
  freeDays: number;
  rates: readonly ReadyRate[];
};

type Priced = {
  days: number;
  expected: Decimal;
  lastFree: string;
  /** Every billed day and what the contract still charges for it. They add up to `expected`. */
  owed: DayAmount[];
};

function readFacts(
  invoice: FreeInvoice,
  catalog: ContractCatalog,
  billingPartyId: string,
): Facts | { missing: string } | { printed: PrintedStart } | null {
  if (!/^[A-Z]{3}$/.test(invoice.currency) || invoice.invoice_number.trim() === "") return null;
  const cited = readElements(invoice);
  if (cited === null) return null;
  const lines = readLines(invoice);
  if (lines === null) return null;
  const lastTo = [...lines].sort(byStart).at(-1)?.charged_to;
  if (lastTo === undefined || cited.availability > lastTo) return null;
  const picked = pickContract(catalog, billingPartyId, { from: cited.availability, to: lastTo }, invoice.currency);
  if (picked.status === "needs_info" && printedFallback(picked.missing)) {
    return {
      printed: {
        contractMissing: picked.missing,
        availability: cited.availability,
        availabilityPage: cited.availabilityPage,
        citation: cited.citation,
        citationPage: cited.citationPage,
        lines: [...lines].sort(byStart),
      },
    };
  }
  if (picked.status === "needs_info") return { missing: picked.missing };
  if (picked.status !== "priced") return null;

  const ordered = [...lines].sort(byStart);
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  if (first === undefined || last === undefined) return null;

  let billed = new Decimal("0");
  for (const line of lines) billed = billed.plus(line.amount);

  return {
    availability: cited.availability,
    availabilityPage: cited.availabilityPage,
    citation: cited.citation,
    citationPage: cited.citationPage,
    lines,
    billed,
    billedDays: dayCount(first.charged_from, last.charged_to, "day1"),
    lastTo: last.charged_to,
    freeDays: picked.freeDays,
    rates: picked.rates,
    versionId: picked.versionId,
  };
}

function readElements(invoice: FreeInvoice): { availability: string; availabilityPage: number; citation: string; citationPage: number } | null {
  let availability: string | undefined;
  let availabilityPage: number | undefined;
  let citation: string | undefined;
  let citationPage: number | undefined;

  for (const key of ELEMENT_KEYS) {
    const view = forRules(invoice.elements[key]);
    if (view.state === "suggested_absent" || view.state === "unreadable") return null;
    if (view.state !== "present") continue;
    if (key === "container_availability_date") {
      const parsed = view.value !== undefined && isoDate.test(view.value) ? view.value : parseDate(view.text);
      if (isUnreadable(parsed)) return null;
      availability = parsed;
      availabilityPage = view.page;
    }
    if (key === "applicable_rule") {
      if (view.text.trim() === "") return null;
      citation = view.text;
      citationPage = view.page;
    }
  }

  if (availability === undefined || availabilityPage === undefined || citation === undefined || citationPage === undefined) {
    return null;
  }
  return { availability, availabilityPage, citation, citationPage };
}

function readLines(invoice: FreeInvoice): ReadyLine[] | null {
  if (invoice.lines.length === 0) return null;
  const ready: ReadyLine[] = [];
  const containers = new Set<string>();

  for (const line of invoice.lines) {
    if (line.id.trim() === "" || line.container.trim() === "") return null;
    if (line.charge !== "demurrage") return null;
    if (!validPage(line.from_page) || !validPage(line.to_page) || !validPage(line.amount_page)) return null;
    const chargedFrom = parseDate(line.charged_from);
    const chargedTo = parseDate(line.charged_to);
    if (isUnreadable(chargedFrom) || isUnreadable(chargedTo) || chargedFrom > chargedTo) return null;
    const amount = parseMoney(line.amount);
    if ("status" in amount) return null;
    if (amount.currency !== null && amount.currency !== invoice.currency) return null;
    containers.add(line.container);
    ready.push({
      id: line.id,
      container: line.container,
      charged_from: chargedFrom,
      charged_to: chargedTo,
      amount: amount.amount,
      from_page: line.from_page,
      to_page: line.to_page,
      amount_page: line.amount_page,
      days: line.days,
      rate: line.rate,
      rate_page: line.rate_page !== undefined && validPage(line.rate_page) ? line.rate_page : undefined,
    });
  }

  if (containers.size !== 1) return null;
  if (!oneBlock(ready)) return null;
  return ready;
}

/**
 * Touching or nested ranges are an overlap. A hole between lines is a gap.
 * Either one would make the chargeable-day count a guess.
 */
function oneBlock(lines: readonly ReadyLine[]): boolean {
  const ordered = [...lines].sort(byStart);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const next = ordered[index];
    if (previous === undefined || next === undefined) return false;
    if (next.charged_from !== addDays(previous.charged_to, 1)) return false;
  }
  return true;
}

function byStart(left: ReadyLine, right: ReadyLine): number {
  if (left.charged_from !== right.charged_from) return left.charged_from < right.charged_from ? -1 : 1;
  if (left.charged_to === right.charged_to) return 0;
  return left.charged_to < right.charged_to ? -1 : 1;
}

/**
 * Price only calendar days that appear on a charge line.
 * The chargeable-day index still starts at availability, so a billed day keeps its tariff tier.
 * Days inside free time add nothing. Days the invoice did not charge are not priced.
 */
function price(facts: Facts, convention: DayConvention): Priced | null {
  const offset = convention === "day0" ? facts.freeDays : facts.freeDays - 1;
  const lastFree = addDays(facts.availability, offset);
  let expected = new Decimal("0");
  let days = 0;
  const owed: DayAmount[] = [];
  for (const line of facts.lines) {
    let cursor = line.charged_from;
    while (cursor <= line.charged_to) {
      const index = chargeableIndex(facts.availability, cursor, facts.freeDays, convention);
      if (index > 0) {
        const perDay = rateFor(index, facts.rates);
        if (perDay === null) return null;
        expected = expected.plus(new Decimal(perDay));
        days += 1;
        owed.push({ day: cursor, amount: new Decimal(perDay).toFixed(2) });
      } else {
        owed.push({ day: cursor, amount: "0.00" });
      }
      const next = addDays(cursor, 1);
      if (next <= cursor) return null;
      cursor = next;
    }
  }
  return { days, expected, lastFree, owed: owed.sort((left, right) => (left.day < right.day ? -1 : 1)) };
}

/** 0 while the day is still free. Otherwise the tariff day number, starting at 1. */
function chargeableIndex(availability: string, day: string, freeDays: number, convention: DayConvention): number {
  const count = dayCount(availability, day, convention);
  if (count <= freeDays) return 0;
  return count - freeDays;
}

function rateFor(day: number, rates: readonly ReadyRate[]): string | null {
  let found: string | undefined;
  for (const rate of rates) {
    if (day < rate.from_day) continue;
    if (rate.to_day !== undefined && day > rate.to_day) continue;
    if (found !== undefined) return null;
    found = rate.per_day;
  }
  return found ?? null;
}

function verdictKey(billed: Decimal, expected: Decimal): string {
  if (!billed.greaterThan(expected)) return "none";
  return billed.minus(expected).toFixed(2);
}

function explain(facts: Facts, priced: Priced, currency: string): string {
  const free = countLabel(facts.freeDays, "free day", "free days");
  const chargeable = countLabel(priced.days, "chargeable day", "chargeable days");
  const tail = `Charged through ${facts.lastTo} is ${chargeable}, expected ${priced.expected.toFixed(2)} ${currency}. Billed ${facts.billed.toFixed(2)} ${currency}.`;
  if (facts.freeDays === 0) return `Availability ${facts.availability}, ${free}. ${tail}`;
  return `Availability ${facts.availability}, ${free}, last free day ${priced.lastFree}. ${tail}`;
}

function evidence(facts: Facts): Finding["evidence"] {
  const pages: Finding["evidence"] = [
    { page: facts.availabilityPage, field: "container_availability_date" },
    { page: facts.citationPage, field: "applicable_rule" },
  ];
  for (const line of facts.lines) {
    pages.push(
      { page: line.from_page, field: "charged_from" },
      { page: line.to_page, field: "charged_to" },
      { page: line.amount_page, field: "amount" },
    );
  }
  return pages;
}

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function validPage(page: number): boolean {
  return Number.isInteger(page) && page >= 1;
}
