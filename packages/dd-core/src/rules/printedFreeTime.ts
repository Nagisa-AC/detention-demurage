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
  early: "the free time printed starts before the container was available",
  before: "the invoice charges days before its printed free time starts",
  dayZero: "the invoice charges the printed free time's start, which may be day 0 rather than a free day",
} as const;

export type PrintedMissing = (typeof PRINTED_MISSING)[keyof typeof PRINTED_MISSING];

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

export type PrintedInput = {
  invoice_number: string;
  currency: string;
  elements: Record<ElementKey, ElementValue | ConfirmedAbsent>;
  /** Contiguous, one container, demurrage only, ordered by start. */
  lines: readonly PrintedLine[];
  availability: string;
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

/**
 * R3 without contract terms. The carrier's own printed free time is the only basis:
 * a day charged on or before the printed last free day is inside the carrier's stated free time.
 * The day after that is chargeable day 1, so no Day 0 / Day 1 convention is assumed.
 * Rate tiers are re-applied only when the invoice prints them; otherwise only the days inside
 * printed free time are removed, at the rate billed for them. Tier boundaries are never read from the lines.
 */
export function printedFreeTime(input: PrintedInput): PrintedResult {
  const stop = (printed: PrintedMissing): PrintedResult => ({ outcome: "needs_info", missing: input.contractMissing, printed });
  const printed = readPrinted(input);
  if ("missing" in printed) return stop(printed.missing);
  const first = input.lines[0];
  const last = input.lines[input.lines.length - 1];
  if (first === undefined || last === undefined) return stop(PRINTED_MISSING.lines);

  // Only the printed free days are counted: with no printed start, the window is the stated number of days
  // ending on the printed last free day. A charge before that window cannot be placed reliably.
  if (printed.floor !== undefined && first.charged_from < printed.floor) return stop(PRINTED_MISSING.conflict);

  const charged = printedChargedDates(input.elements);
  if (charged !== null && (charged.from !== first.charged_from || charged.to !== last.charged_to)) return stop(PRINTED_MISSING.charged);

  const rated: { line: PrintedLine; rate: Decimal }[] = [];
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
  const tiers = early !== null || before !== null || dayZero !== null ? null : printed.tiers;
  if (tiers !== null && rated.some(({ rate }) => !tiers.some((tier) => new Decimal(tier.per_day).equals(rate)))) {
    return stop(PRINTED_MISSING.rates);
  }
  const method: PrintedMethod = tiers === null ? "billed" : "tiers";

  let billed = new Decimal("0");
  let expected = new Decimal("0");
  let chargeable = 0;
  let inside = 0;
  // Every billed day and what is still owed for it. They add up to `expected`.
  const owed: DayAmount[] = [];
  for (const { line, rate } of rated) {
    billed = billed.plus(line.amount);
    let cursor = line.charged_from;
    while (cursor <= line.charged_to) {
      const insideWindow = cursor <= printed.end && (start === undefined || cursor >= start) && cursor !== dayZero;
      if (!insideWindow) {
        chargeable += 1;
        if (tiers === null) {
          expected = expected.plus(rate);
          owed.push({ day: cursor, amount: rate.toFixed(2) });
        } else {
          const perDay = tierRate(dayCount(printed.end, cursor, "day0"), tiers);
          if (perDay === null) return stop(PRINTED_MISSING.rates);
          expected = expected.plus(new Decimal(perDay));
          owed.push({ day: cursor, amount: new Decimal(perDay).toFixed(2) });
        }
      } else {
        inside += 1;
        owed.push({ day: cursor, amount: "0.00" });
      }
      const next = addDays(cursor, 1);
      if (next <= cursor) return stop(PRINTED_MISSING.lines);
      cursor = next;
    }
  }

  const flagged = before !== null
    ? PRINTED_MISSING.before
    : dayZero !== null
    ? PRINTED_MISSING.dayZero
    : early !== null
    ? PRINTED_MISSING.early
    : undefined;
  const flag = flagged === undefined ? {} : { flag: flagged };
  // No billed day inside printed free time: nothing here is a free-time charge. A difference from the printed
  // rate tiers alone is not reported as one, and a flagged mismatch is reported for review with no amount.
  if (inside === 0) return flagged === undefined ? { outcome: "none", method } : stop(flagged);
  if (!billed.greaterThan(expected)) return { outcome: "none", method, ...flag };

  const expectedText = expected.toFixed(2);
  const billedText = billed.toFixed(2);
  const disputable = billed.minus(expected).toFixed(2);
  if (!moneyText.test(expectedText) || !moneyText.test(billedText) || !moneyText.test(disputable)) return stop(PRINTED_MISSING.lines);
  const billedDays = dayCount(first.charged_from, last.charged_to, "day1");
  const currency = input.currency;

  return {
    outcome: "finding",
    method,
    ...flag,
    findings: [
      findingSchema.parse({
        rule: "R3",
        rule_version: 3,
        ground: "billing_error",
        citations: [input.citation],
        invoice_id: input.invoice_number,
        line_ids: input.lines.map((line) => line.id),
        // With an unresolved day 0, charges before the printed start, or a start before availability, the kept
        // balance is not called chargeable: some of it may still be free.
        expected: dayZero === null && before === null && early === null
          ? `${count(chargeable, "chargeable day", "chargeable days")}, ${expectedText} ${currency} (after the last free day printed, ${printed.end})`
          : `${expectedText} ${currency} remaining after identified overcharges (last free day printed ${printed.end}${unresolvedNote(before, dayZero, early)})`,
        actual: `billed ${count(billedDays, "day", "days")}, ${billedText} ${currency}`,
        disputable_amount: disputable,
        currency,
        evidence: evidence(input, printed, method, early !== null),
        explain: printedExplain({
          end: printed.end,
          contractMissing: input.contractMissing,
          lastTo: last.charged_to,
          chargeable,
          expected: expectedText,
          billed: billedText,
          currency,
          method,
          early,
          before: before === null || start === undefined ? null : { ...before, start },
          dayZero: dayZero === null || printed.days === undefined ? null : { start: dayZero, days: printed.days },
        }),
        convention: input.convention,
        day_amounts: owed,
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

type Printed = {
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
  ratesPage: number | undefined;
};

function readPrinted(input: PrintedInput): Printed | { missing: PrintedMissing } {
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
function printedChargedDates(elements: Record<ElementKey, ElementValue | ConfirmedAbsent>): { from: string; to: string } | null {
  const view = forRules(elements.charged_dates);
  if (view.state !== "present") return null;
  const parts = view.text.trim().split(/\s+(?:through|thru|to|until|-|–)\s+/i);
  if (parts.length !== 2) return null;
  const from = parseDate(parts[0] ?? "");
  const to = parseDate(parts[1] ?? "");
  if (isUnreadable(from) || isUnreadable(to)) return null;
  return { from, to };
}

/** The line's per-day rate, when its printed days match its dates and days × rate is its amount. */
function lineRate(line: PrintedLine): Decimal | null {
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
    const named = match[1] ?? match[4];
    if (named !== undefined && named.toUpperCase() !== currency) return null;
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
