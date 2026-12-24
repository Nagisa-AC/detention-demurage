import { Decimal } from "decimal.js";
import { CONTRACT_MISSING } from "../contracts.js";
import type { ElementKey } from "../elements.js";
import { addDays, dayCount, isUnreadable, parseDate } from "../normalize/dates.js";
import { forRules } from "../presence.js";
import type { ConfirmedAbsent } from "../review.js";
import { findingSchema, type DayAmount, type ElementValue, type Finding } from "../schema.js";

/**
 * Why R3 could not use the free time printed on the invoice. Each is stored next to the contract reason
 * (R3 stays needs_info with the contract `missing`), so readers keyed on the contract reason keep working.
 */
export const PRINTED_MISSING = {
  none: "the invoice does not print its free time",
  conflict: "the free time printed on the invoice does not add up",
  business: "free time is printed in business days",
  charged: "the dates charged do not match the charge lines",
  lines: "a charge line's days and rate do not match its amount",
  rates: "the rates printed do not match the rates billed",
  currency: "the rates printed name another currency",
  early: "the free time printed starts before the container was available",
  before: "the invoice charges days before its printed free time starts",
  dayZero: "the invoice charges the printed free time's start, which may be day 0 rather than a free day",
} as const;

export type PrintedMissing = (typeof PRINTED_MISSING)[keyof typeof PRINTED_MISSING];

/** The version stored on an R3 finding priced from printed free time. A contract finding has its own (freeTime.ts). */
export const PRINTED_RULE_VERSION = 4;

/** Contract reasons that let R3 fall back to the printed free time. Any other contract question stays open. */
export type FallbackReason = typeof CONTRACT_MISSING.noContract | typeof CONTRACT_MISSING.uncovered;

export function printedFallback(missing: string): missing is FallbackReason {
  return missing === CONTRACT_MISSING.noContract || missing === CONTRACT_MISSING.uncovered;
}

/** "tiers": the invoice prints its rate tiers. "billed": only days inside printed free time, at the billed rate. */
export type PrintedMethod = "tiers" | "billed";

export type PrintedLine = {
  id: string;
  charged_from: string;
  charged_to: string;
  amount: Decimal;
  days: string | undefined;
  rate: string | undefined;
  from_page: number;
  to_page: number;
  amount_page: number;
  rate_page: number | undefined;
};

/** The elements the calculation reads, and nothing else. */
export type PrintedElementKey = "free_time_start" | "free_time_end" | "free_time_days" | "charged_dates" | "rates";

/** What the calculation reads. The rule and the dispute email both pass the reviewed invoice. */
export type PrintedFacts = {
  currency: string;
  elements: Record<PrintedElementKey, ElementValue | ConfirmedAbsent>;
  /** Contiguous, one container, demurrage only, ordered by start. */
  lines: readonly Pick<PrintedLine, "charged_from" | "charged_to" | "amount" | "days" | "rate">[];
  availability: string;
};

export type PrintedInput = Omit<PrintedFacts, "elements" | "lines"> & {
  invoice_number: string;
  elements: Record<ElementKey, ElementValue | ConfirmedAbsent>;
  lines: readonly PrintedLine[];
  availabilityPage: number;
  citation: string;
  citationPage: number;
  convention: "day0" | "day1";
  contractMissing: FallbackReason;
};

export type PrintedResult =
  | { outcome: "finding"; findings: Finding[]; method: PrintedMethod; flag?: PrintedMissing }
  | { outcome: "none"; method: PrintedMethod; flag?: PrintedMissing }
  | { outcome: "needs_info"; missing: FallbackReason; printed: PrintedMissing };

export type RateTier = { from_day: number; to_day?: number; per_day: string };

const moneyText = /^\d+\.\d{2}$/;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

/** One day and its rate. */
export type PrintedDay = { day: string; rate: string };

/** The day-by-day result, from the reviewed invoice alone. */
export type PrintedFigures = {
  /** The printed free time as read. */
  printed: Printed;
  method: PrintedMethod;
  first: string;
  last: string;
  billedDays: number;
  billed: Decimal;
  /** What is left of the billed amount. */
  expected: Decimal;
  /** The charged days inside printed free time, at the rate billed for them. */
  free: PrintedDay[];
  /** The other charged days, at the rate used: the printed tier's, or the billed one. */
  kept: PrintedDay[];
  /** Every billed day and what is still owed for it. They add up to `expected`. */
  owed: DayAmount[];
  /** Days charged before the printed start. */
  before: { from: string; to: string } | null;
  /** The charged printed start that may be day 0. */
  dayZero: string | null;
  early: { start: string; availability: string } | null;
  /** Every open question about the printed dates, most important first. */
  flags: PrintedMissing[];
  /** The finding's own fixed formats. */
  expectedText: string;
  actualText: string;
  disputable: string;
};

/**
 * The one calculation behind a printed free-time finding. The rule stores its result, and the dispute email and the
 * staff checks run it again on the reviewed invoice, so they can't drift apart.
 *
 * The carrier's own printed free time is the only basis:
 * a day charged on or before the printed last free day is inside the carrier's stated free time.
 * The day after that is chargeable day 1, so no Day 0 / Day 1 convention is assumed.
 * Rate tiers are re-applied only when the invoice prints them; otherwise only the days inside
 * printed free time are removed, at the rate billed for them. Tier boundaries are never read from the lines.
 */
export function printedFigures(input: PrintedFacts): PrintedFigures | { missing: PrintedMissing } {
  const stop = (missing: PrintedMissing) => ({ missing });
  const printed = readPrinted(input);
  if ("missing" in printed) return printed;
  const first = input.lines[0];
  const last = input.lines[input.lines.length - 1];
  if (first === undefined || last === undefined) return stop(PRINTED_MISSING.lines);

  // Only the printed free days are counted: with no printed start, the window is the stated number of days
  // ending on the printed last free day. A charge before that window cannot be placed reliably.
  if (printed.floor !== undefined && first.charged_from < printed.floor) return stop(PRINTED_MISSING.conflict);

  const charged = printedChargedDates(input.elements.charged_dates);
  if (charged !== null && (charged.from !== first.charged_from || charged.to !== last.charged_to)) return stop(PRINTED_MISSING.charged);

  const rated: { line: PrintedFacts["lines"][number]; rate: Decimal }[] = [];
  for (const line of input.lines) {
    const rate = lineRate(line);
    if (rate === null) return stop(PRINTED_MISSING.lines);
    rated.push({ line, rate });
  }

  // Free time printed as starting before availability is flagged. No amount rests on re-counting it, but the
  // free days may really run past the printed end, so the balance is unresolved until the start is verified.
  const early = printed.start !== undefined && printed.start < input.availability
    ? { start: printed.start, availability: input.availability }
    : null;
  // Days charged before a printed start are not inside printed free time: flagged, never counted as free.
  // The window is only the printed start to the printed end, so only that overlap is counted.
  const start = printed.start;
  const before = start !== undefined && first.charged_from < start ? { from: first.charged_from, to: minDate(addDays(start, -1), last.charged_to) } : null;
  // A printed window one day longer than its stated free days may count its start as day 0. A charge on that
  // start day is flagged and kept as billed: only the clearly free days after it are counted.
  const dayZero = printed.dayZero && start !== undefined && first.charged_from <= start && start <= last.charged_to ? start : null;
  const flags = [
    ...(before === null ? [] : [PRINTED_MISSING.before]),
    ...(dayZero === null ? [] : [PRINTED_MISSING.dayZero]),
    ...(early === null ? [] : [PRINTED_MISSING.early]),
  ];
  const tiers = flags.length > 0 ? null : printed.tiers;
  if (tiers !== null && rated.some(({ rate }) => !tiers.some((tier) => new Decimal(tier.per_day).equals(rate)))) {
    return stop(PRINTED_MISSING.rates);
  }

  let billed = new Decimal("0");
  let expected = new Decimal("0");
  const free: PrintedDay[] = [];
  const kept: PrintedDay[] = [];
  const owed: DayAmount[] = [];
  for (const { line, rate } of rated) {
    billed = billed.plus(line.amount);
    let cursor = line.charged_from;
    while (cursor <= line.charged_to) {
      const insideWindow = cursor <= printed.end && (start === undefined || cursor >= start) && cursor !== dayZero;
      if (insideWindow) {
        free.push({ day: cursor, rate: rate.toFixed(2) });
        owed.push({ day: cursor, amount: "0.00" });
      } else {
        const perDay = tiers === null ? rate.toFixed(2) : tierRate(dayCount(printed.end, cursor, "day0"), tiers);
        if (perDay === null) return stop(PRINTED_MISSING.rates);
        expected = expected.plus(perDay);
        kept.push({ day: cursor, rate: perDay });
        owed.push({ day: cursor, amount: perDay });
      }
      const next = addDays(cursor, 1);
      if (next <= cursor) return stop(PRINTED_MISSING.lines);
      cursor = next;
    }
  }

  const billedDays = dayCount(first.charged_from, last.charged_to, "day1");
  const money = expected.toFixed(2);
  return {
    printed,
    method: tiers === null ? "billed" : "tiers",
    first: first.charged_from,
    last: last.charged_to,
    billedDays,
    billed,
    expected,
    free,
    kept,
    owed,
    before,
    dayZero,
    early,
    flags,
    // With an unresolved day 0, charges before the printed start, or a start before availability, the kept
    // balance is not called chargeable: some of it may still be free.
    expectedText: flags.length === 0
      ? `${count(kept.length, "chargeable day", "chargeable days")}, ${money} ${input.currency} (after the last free day printed, ${printed.end})`
      : `${money} ${input.currency} remaining after identified overcharges (last free day printed ${printed.end}${unresolvedNote(before, dayZero, early)})`,
    actualText: `billed ${count(billedDays, "day", "days")}, ${billed.toFixed(2)} ${input.currency}`,
    disputable: billed.minus(expected).toFixed(2),
  };
}

/** R3 without contract terms, from printedFigures(). */
export function printedFreeTime(input: PrintedInput): PrintedResult {
  const stop = (printed: PrintedMissing): PrintedResult => ({ outcome: "needs_info", missing: input.contractMissing, printed });
  const figures = printedFigures(input);
  if ("missing" in figures) return stop(figures.missing);
  const { printed, method, before, dayZero, early } = figures;
  const flagged = figures.flags[0];
  const flag = flagged === undefined ? {} : { flag: flagged };
  // No billed day inside printed free time: nothing here is a free-time charge. A difference from the printed
  // rate tiers alone is not reported as one, and a flagged mismatch is reported for review with no amount.
  if (figures.free.length === 0) return flagged === undefined ? { outcome: "none", method } : stop(flagged);
  if (!figures.billed.greaterThan(figures.expected)) return { outcome: "none", method, ...flag };

  const expectedText = figures.expected.toFixed(2);
  const billedText = figures.billed.toFixed(2);
  if (!moneyText.test(expectedText) || !moneyText.test(billedText) || !moneyText.test(figures.disputable)) return stop(PRINTED_MISSING.lines);
  const start = printed.start;

  return {
    outcome: "finding",
    method,
    ...flag,
    findings: [
      findingSchema.parse({
        rule: "R3",
        rule_version: PRINTED_RULE_VERSION,
        ground: "billing_error",
        citations: [input.citation],
        invoice_id: input.invoice_number,
        line_ids: input.lines.map((line) => line.id),
        expected: figures.expectedText,
        actual: figures.actualText,
        disputable_amount: figures.disputable,
        currency: input.currency,
        evidence: evidence(input, printed, method, early !== null),
        explain: printedExplain({
          end: printed.end,
          contractMissing: input.contractMissing,
          lastTo: figures.last,
          chargeable: figures.kept.length,
          expected: expectedText,
          billed: billedText,
          currency: input.currency,
          method,
          early,
          before: before === null || start === undefined ? null : { ...before, start },
          dayZero: dayZero === null || printed.days === undefined ? null : { start: dayZero, days: printed.days },
        }),
        convention: input.convention,
        day_amounts: figures.owed,
      }),
    ],
  };
}

export const PRINTED_BASIS_OPENING = "Based on the free time printed on the invoice";

const METHOD_PHRASE: Record<PrintedMethod, string> = {
  tiers: "at the rate tiers printed on the invoice",
  billed: "removing only the days charged inside the printed free time, at the rates billed for them",
};

const CONTRACT_NOTE: Record<FallbackReason, string> = {
  [CONTRACT_MISSING.noContract]: "No contract terms are on file",
  [CONTRACT_MISSING.uncovered]: "The contract terms on file do not cover these dates",
};

function printedExplain(facts: {
  end: string;
  contractMissing: FallbackReason;
  lastTo: string;
  chargeable: number;
  expected: string;
  billed: string;
  currency: string;
  method: PrintedMethod;
  early: { start: string; availability: string } | null;
  before: { from: string; to: string; start: string } | null;
  dayZero: { start: string; days: number } | null;
}): string {
  const early = facts.early === null
    ? ""
    : ` The printed free time starts ${facts.early.start}, before the container was available on ${facts.early.availability}. That start date is flagged for review${
      // Only said when a day was charged after the printed end: with none, there is nothing more to be free.
      facts.lastTo > facts.end ? ": some of the days charged after the printed free time may also be free once it is verified" : ""
    }.`;
  const before = facts.before === null
    ? ""
    : ` The invoice charges ${facts.before.from} to ${facts.before.to}, before its printed free time starts on ${facts.before.start}. ${UNRESOLVED_FLAG}`;
  const dayZero = facts.dayZero === null
    ? ""
    : ` The printed free time starts ${facts.dayZero.start}, one day more than its ${count(facts.dayZero.days, "free day", "free days")}, so that day may be day 0. The invoice charges it. ${UNRESOLVED_FLAG}`;
  // An unresolved charge (day 0, before the printed start, or after free time that starts before availability)
  // stays in the balance, so the balance is what remains, never "chargeable" or "expected".
  const balance = facts.dayZero === null && facts.before === null && facts.early === null
    ? ` is ${count(facts.chargeable, "chargeable day", "chargeable days")}, expected ${facts.expected} ${facts.currency}`
    : `, ${facts.expected} ${facts.currency} remains after the identified overcharges,`;
  return `${PRINTED_BASIS_OPENING}, last free day ${facts.end}. ${CONTRACT_NOTE[facts.contractMissing]}. Charged through ${facts.lastTo}${balance} ${METHOD_PHRASE[facts.method]}. Billed ${facts.billed} ${facts.currency}.${before}${dayZero}${early}`;
}

/** Said of a charge kept in the balance pending review: day 0, or charged before the printed start. */
const UNRESOLVED_FLAG = "That charge is flagged for review: no amount is based on it yet, and it may warrant additional recovery once verified.";

function unresolvedNote(
  before: { from: string; to: string } | null,
  dayZero: string | null,
  early: { start: string; availability: string } | null,
): string {
  const notes = [
    ...(before === null ? [] : [`the ${before.from === before.to ? before.from : `${before.from} to ${before.to}`} charge before the printed start is unresolved`]),
    ...(dayZero === null ? [] : [`the ${dayZero} charge may be day 0`]),
    ...(early === null ? [] : [`the printed start ${early.start}, before availability on ${early.availability}, is unresolved`]),
  ];
  return notes.map((note) => `; ${note}`).join("");
}

export type Printed = {
  end: string;
  endPage: number;
  start: string | undefined;
  startPage: number | undefined;
  /** No printed start but printed days: the first of the stated free days, counted back from the printed end. */
  floor: string | undefined;
  /** The printed days, when printed. */
  days: number | undefined;
  /** Start to end, counting both, is one day more than the printed days: the start may be day 0. */
  dayZero: boolean;
  tiers: RateTier[] | null;
  /** The rates text as printed. Quoted only when `tiers` was used. */
  ratesText: string | undefined;
  ratesPage: number | undefined;
};

function readPrinted(input: PrintedFacts): Printed | { missing: PrintedMissing } {
  const endView = forRules(input.elements.free_time_end);
  if (endView.state !== "present") return { missing: PRINTED_MISSING.none };
  const end = dateOf(endView.value, endView.text);
  if (end === null) return { missing: PRINTED_MISSING.conflict };

  let start: string | undefined;
  let startPage: number | undefined;
  const startView = forRules(input.elements.free_time_start);
  if (startView.state === "present") {
    const parsed = dateOf(startView.value, startView.text);
    if (parsed === null) return { missing: PRINTED_MISSING.conflict };
    start = parsed;
    startPage = startView.page;
  }

  let days: number | undefined;
  const daysView = forRules(input.elements.free_time_days);
  if (daysView.state === "present") {
    const parsed = freeDays(daysView.text);
    if (parsed === "business") return { missing: PRINTED_MISSING.business };
    // Zero free days leaves no free day to charge inside, so a printed last free day contradicts it.
    if (parsed === null || parsed === 0) return { missing: PRINTED_MISSING.conflict };
    days = parsed;
  }

  // Free time ending before the container was available contradicts itself, whatever the printed start says.
  if (end < input.availability) return { missing: PRINTED_MISSING.conflict };
  let dayZero = false;
  let floor: string | undefined;
  if (start === undefined && days !== undefined) {
    floor = addDays(end, 1 - days);
    // The stated days ending on the printed end would start before availability under either counting convention.
    if (floor < input.availability) return { missing: PRINTED_MISSING.conflict };
  }
  if (start !== undefined) {
    if (end < start) return { missing: PRINTED_MISSING.conflict };
    // A window printed start to end holds `days` counting both ends (Day 1), or counting the start as Day 0.
    if (days !== undefined) {
      const span = dayCount(start, end, "day1");
      if (span !== days && span - 1 !== days) return { missing: PRINTED_MISSING.conflict };
      dayZero = span - 1 === days;
    }
  }

  const ratesView = forRules(input.elements.rates);
  // Never priced at the billed rates instead: which currency the rates are in is a person's question.
  if (ratesView.state === "present" && rateCurrencyConflict(ratesView.text, input.currency)) return { missing: PRINTED_MISSING.currency };
  const tiers = ratesView.state === "present" ? parseRateTiers(ratesView.text, input.currency) : null;
  return {
    end,
    endPage: endView.page,
    start,
    startPage,
    floor,
    days,
    dayZero,
    tiers,
    ratesText: ratesView.state === "present" ? ratesView.text : undefined,
    ratesPage: ratesView.state === "present" ? ratesView.page : undefined,
  };
}

function dateOf(value: string | undefined, text: string): string | null {
  const parsed = value !== undefined && isoDate.test(value) ? value : parseDate(text);
  return isUnreadable(parsed) ? null : parsed;
}

/** "5 days", "5 calendar days", "5". Business or working days are refused: counting them needs a holiday calendar. */
export function freeDays(text: string): number | "business" | null {
  const value = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (/\b(business|working)\b/.test(value)) return "business";
  const match = /^(\d{1,3})(?: (?:calendar |free )?days?)?(?: free)?$/.exec(value);
  if (match?.[1] === undefined) return null;
  return Number(match[1]);
}

/** The printed "dates charged" as one range. Null when the text is not a plain two-date range: nothing is compared then. */
function printedChargedDates(element: ElementValue | ConfirmedAbsent): { from: string; to: string } | null {
  const view = forRules(element);
  if (view.state !== "present") return null;
  const parts = view.text.trim().split(/\s+(?:through|thru|to|until|-|–)\s+/i);
  if (parts.length !== 2) return null;
  const from = parseDate(parts[0] ?? "");
  const to = parseDate(parts[1] ?? "");
  if (isUnreadable(from) || isUnreadable(to)) return null;
  return { from, to };
}

/** The line's per-day rate, when its printed days match its dates and days × rate is its amount. */
function lineRate(line: Pick<PrintedLine, "charged_from" | "charged_to" | "amount" | "days" | "rate">): Decimal | null {
  if (line.days === undefined || line.rate === undefined) return null;
  if (!/^\d+$/.test(line.days.trim())) return null;
  const days = Number(line.days.trim());
  if (days !== dayCount(line.charged_from, line.charged_to, "day1")) return null;
  const rate = moneyOf(line.rate);
  if (rate === null) return null;
  if (!rate.times(days).equals(line.amount)) return null;
  return rate;
}

function moneyOf(text: string): Decimal | null {
  const match = /^(?:[A-Z]{3}\s*|\$)?(\d{1,3}(?:,\d{3})*|\d+)(\.\d{1,2})?(?:\s*[A-Z]{3})?$/.exec(text.trim());
  if (match?.[1] === undefined) return null;
  return new Decimal(`${match[1].replaceAll(",", "")}${match[2] ?? ""}`);
}

/** ISO 4217 codes. ALL is left out: "for all 5 days" is not Albanian money. */
const CURRENCY_CODES = new Set(
  (
    "AED AFN AMD AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK "
    + "DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS "
    + "KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD "
    + "OMR PAB PEN PGK PHP PKR PLN PYG QAR RMB RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND "
    + "TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL"
  ).split(" "),
);
const DOLLARS = new Set(["USD", "CAD", "AUD", "NZD", "HKD", "SGD", "TWD", "MXN"]);

/**
 * True when the printed rates name a currency other than the invoice's next to an amount: "USD 150.00 EUR per day"
 * or "150.00 EUR per day" on a USD invoice. A dollar sign fits any dollar currency; other symbols name their own.
 */
export function rateCurrencyConflict(text: string, currency: string): boolean {
  const value = text.toUpperCase();
  const named = new Set<string>();
  for (const match of value.matchAll(/(?<![A-Z])([A-Z]{3})\s*(?=[\d$€£])/g)) named.add(match[1] ?? "");
  for (const match of value.matchAll(/(?<=[\d$€£])\s*([A-Z]{3})(?![A-Z])/g)) named.add(match[1] ?? "");
  if ([...named].some((code) => CURRENCY_CODES.has(code) && code !== currency)) return true;
  if (/€/.test(value) && currency !== "EUR") return true;
  if (/£/.test(value) && currency !== "GBP") return true;
  if (/US\$/.test(value) && currency !== "USD") return true;
  return value.includes("$") && !DOLLARS.has(currency);
}

/**
 * The rate tiers the invoice prints, from chargeable day 1 with no gap and only the last open-ended.
 * Null when the text is anything else. Examples read:
 * "150.00 USD per day for the first 4 charged days, then 250.00 USD per day",
 * "USD 100.00 per day days 1-3; USD 200.00 per day day 4 onwards", "150.00 USD per day".
 */
export function parseRateTiers(text: string, currency: string): RateTier[] | null {
  const value = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (value === "") return null;
  const segments = value
    .split(/;|,(?!\d)|\bthen\b/)
    .map((part) => part.trim().replace(/^(?:and|then)\s+/, "").trim())
    .filter((part) => part !== "");
  const tiers: RateTier[] = [];
  let next = 1;
  for (const [index, segment] of segments.entries()) {
    const match = /^(?:(usd|[a-z]{3})\s*|\$)?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?\s*(?:(usd|[a-z]{3})\s*)?(?:per|\/|a) ?day\b\s*(.*)$/.exec(segment);
    if (match?.[2] === undefined) return null;
    // Both labels count: "USD 150.00 EUR per day" is not a USD rate.
    if ([match[1], match[4]].some((named) => named !== undefined && named.toUpperCase() !== currency)) return null;
    if (segment.startsWith("$") && currency !== "USD") return null;
    const perDay = new Decimal(`${match[2].replaceAll(",", "")}.${match[3] ?? "00"}`).toFixed(2);
    const range = rangeOf((match[5] ?? "").trim(), next);
    if (range === null || range.from !== next) return null;
    const isLast = index === segments.length - 1;
    if (range.to === undefined) {
      if (!isLast) return null;
      tiers.push({ from_day: range.from, per_day: perDay });
      return tiers;
    }
    if (range.to < range.from) return null;
    tiers.push({ from_day: range.from, to_day: range.to, per_day: perDay });
    next = range.to + 1;
  }
  // The last tier must be open-ended, or a day past it would have no printed rate.
  return null;
}

function rangeOf(rest: string, next: number): { from: number; to?: number } | null {
  const tail = rest.replace(/\.$/, "").trim();
  if (tail === "" || /^(?:thereafter|after that|for each (?:additional |further )?day after(?: that)?|after)$/.test(tail)) return { from: next };
  const first = /^for (?:the )?first (\d+) (?:charged |chargeable )?days?$/.exec(tail);
  if (first?.[1] !== undefined) return next === 1 ? { from: 1, to: Number(first[1]) } : null;
  const nextN = /^for (?:the )?next (\d+) (?:charged |chargeable )?days?$/.exec(tail);
  if (nextN?.[1] !== undefined) return { from: next, to: next + Number(nextN[1]) - 1 };
  const between = /^(?:for )?days? (\d+) ?(?:-|–|to|through) ?(\d+)$/.exec(tail);
  if (between?.[1] !== undefined && between[2] !== undefined) return { from: Number(between[1]), to: Number(between[2]) };
  const onward = /^(?:for )?(?:from )?days? (\d+) ?(?:\+|and after|and later|and thereafter|onwards?|on)$/.exec(tail);
  if (onward?.[1] !== undefined) return { from: Number(onward[1]) };
  return null;
}

function tierRate(day: number, tiers: readonly RateTier[]): string | null {
  for (const tier of tiers) {
    if (day < tier.from_day) continue;
    if (tier.to_day !== undefined && day > tier.to_day) continue;
    return tier.per_day;
  }
  return null;
}

function evidence(input: PrintedInput, printed: Printed, method: PrintedMethod, early: boolean): Finding["evidence"] {
  const pages: Finding["evidence"] = [{ page: printed.endPage, field: "free_time_end" }];
  if (early && printed.startPage !== undefined) {
    pages.push({ page: printed.startPage, field: "free_time_start" }, { page: input.availabilityPage, field: "container_availability_date" });
  }
  if (method === "tiers" && printed.ratesPage !== undefined) pages.push({ page: printed.ratesPage, field: "rates" });
  pages.push({ page: input.citationPage, field: "applicable_rule" });
  for (const line of input.lines) {
    pages.push(
      { page: line.from_page, field: "charged_from" },
      { page: line.to_page, field: "charged_to" },
      { page: line.amount_page, field: "amount" },
    );
    if (method === "billed" && line.rate_page !== undefined) pages.push({ page: line.rate_page, field: "rate" });
  }
  return pages;
}

function minDate(left: string, right: string): string {
  return left < right ? left : right;
}

function count(value: number, singular: string, plural: string): string {
  return `${value} ${value === 1 ? singular : plural}`;
}
