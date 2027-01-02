import type { PrintedLine } from "./page-text.js";
import type { Needle } from "./wording.js";

/**
 * Where a finding's amounts, dates and words are printed on an invoice page. A match is always a whole number or a
 * whole date, never part of a longer one. `sure` is false for a date that can be read more than one way: that part of
 * the page is shown, but nothing is marked.
 */
export type Match = { line: PrintedLine; from: number; to: number; needle: Needle; sure: boolean };

/**
 * `others` are the same invoice's other pages in the picture. They can settle how the invoice writes its dates.
 * `charges` are amounts known to be charges on this page: each is found however it is printed, $250 beside $250.00 too.
 */
export function findOnPage(
  lines: readonly PrintedLine[],
  needles: readonly Needle[],
  others: readonly (readonly PrintedLine[])[] = [],
  charges: readonly string[] = [],
): Match[] {
  const all = [lines, ...others].flat();
  const matches: Match[] = [];
  const seen = new Set<string>();
  for (const needle of needles) {
    const key = `${needle.kind}:${needle.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (needle.kind === "amount") matches.push(...findAmount(lines, needle, all, charges.includes(needle.value)));
    else if (needle.kind === "date") matches.push(...findDate(lines, needle, all));
    else matches.push(...findText(lines, needle));
  }
  return matches;
}

function findText(lines: readonly PrintedLine[], needle: Needle): Match[] {
  const value = needle.value.trim();
  if (value.length < 4) return [];
  // A container number is matched whole. A phrase may sit inside a longer sentence.
  const whole = /^[A-Za-z0-9]+$/.test(value);
  const matches: Match[] = [];
  for (const line of lines) {
    for (let from = line.text.indexOf(value); from >= 0; from = line.text.indexOf(value, from + value.length)) {
      const to = from + value.length;
      if (whole && (/[A-Za-z0-9]/.test(line.text.charAt(from - 1)) || /[A-Za-z0-9]/.test(line.text.charAt(to)))) continue;
      matches.push({ line, from, to, needle, sure: true });
    }
  }
  return matches;
}

/** Letters an amount may follow with no space: USD3450.00, but not REF3450.00. */
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

type Printed = { line: PrintedLine; from: number; to: number; digits: string; cents: boolean; /** Looks like a credit or a reference. */ doubt: boolean };

/** "3450.00" is found as 3450.00 or 3,450.00, and as 3,450 or $3,450 only when the invoice does not print it with cents, or it is a charge. */
function findAmount(lines: readonly PrintedLine[], needle: Needle, all: readonly PrintedLine[], charge: boolean): Match[] {
  const [whole, cents] = needle.value.split(".");
  if (whole === undefined || cents?.length !== 2) return [];
  const exact = (item: Printed) => item.cents && item.digits === `${whole}.${cents}`;
  const noCents = cents === "00" && (charge || !amountsIn(all).some((item) => !item.doubt && exact(item)));
  // A credit or a reference is never marked. Where the page prints this amount that way, no place is marked as the
  // charge: "5 days - $250.00" may be the charge itself, and the total below it is not. The same check decides the crop.
  if (uncertain(lines, needle.value)) return [];
  return amountsIn(lines)
    .filter((item) => exact(item) || (noCents && !item.cents && item.digits === whole))
    .map(({ line, from, to }) => ({ line, from, to, needle, sure: true }));
}

/** Every printed amount: a whole run of digits, commas and points. A bare number with no cents, comma or $ is not one. */
function amountsIn(lines: readonly PrintedLine[]): Printed[] {
  const found: Printed[] = [];
  for (const line of lines) {
    for (const match of line.text.matchAll(/\d(?:[\d.,]*\d)?/g)) {
      const number = match[0];
      const before = line.text.slice(0, match.index);
      const dollar = /\$ ?$/.exec(before)?.[0].length ?? 0;
      const to = match.index + number.length;
      const cents = /^(?:\d+|\d{1,3}(?:,\d{3})+)\.\d{2}$/.test(number);
      const grouped = /^\d{1,3}(?:,\d{3})+$/.test(number);
      if (!cents && !grouped && !(dollar > 0 && /^\d+$/.test(number))) continue;
      const doubt = notACharge(before.slice(0, before.length - dollar), line.text.slice(to), true);
      found.push({ line, from: match.index - dollar, to, digits: number.replaceAll(",", ""), cents, doubt });
    }
  }
  return found;
}

/**
 * True for a number that looks like a credit or part of a reference, from the text before it (and before its "$") and
 * after it. Credits: "- 250.00", "-$250", "- USD 250", "(250.00)", "( $250.00 )", "(USD 250.00)", "(250.00 USD)",
 * "250.00-", "250.00 -", "250.00 CR" and "250.00 Credit", with any space or a column gap before the marker. References:
 * "INV-3,450", "REF3450.00", "250.00XYZ". "USD 250.00", "USD250.00", "250.00 USD" and "$250.00" are amounts.
 * It may be wrong: the dash in "5 days - $250.00" only separates. So such a number is never marked and never ignored:
 * it makes its amount uncertain. A bare number ("250", `shaped` false) is judged as a credit only: the 13 in
 * 2026-02-13 and the 250 in INV-250 are not amounts at all.
 */
function notACharge(before: string, after: string, shaped: boolean): boolean {
  // A currency code beside the number is part of the amount: what matters is around both.
  const code = /(?:^|[^A-Za-z])([A-Z]{3})\s?$/.exec(before)?.[1] ?? "";
  const lead = (CURRENCIES.has(code) ? before.slice(0, before.lastIndexOf(code)) : before).trimEnd();
  const next = /^\s?([A-Z]{3})(?![A-Za-z])/.exec(after);
  const tail = next !== null && CURRENCIES.has(next[1] ?? "") ? after.slice(next[0].length) : after;
  // A minus that is not joined to something before it, parentheses, or a credit marker after it, across any gap.
  if (/(?:^|[^A-Za-z0-9])[-\u2212]$/.test(lead)) return true;
  if (/\($/.test(lead) && /^\s*\)/.test(tail)) return true;
  if (/^(?:\s*[-\u2212](?![A-Za-z0-9])|\s*(?:cr|credit)\b)/i.test(tail)) return true;
  if (!shaped) return false;
  if (/[-\u2212#/]$/.test(lead)) return true;
  if (/[A-Za-z]$/.test(before) && !CURRENCIES.has(code)) return true;
  const letters = /^[A-Za-z]+/.exec(after)?.[0] ?? "";
  if (letters !== "" && !CURRENCIES.has(letters)) return true;
  return /^(?:[-\u2212]|%)/.test(tail);
}

/**
 * True when the page prints this amount in a way that looks like a credit or a reference. Then none of its places can
 * be taken for the charge: the page is shown whole (certainCharges) and nothing with this amount is marked (findAmount).
 * Both ask here, so the two never disagree.
 */
function uncertain(lines: readonly PrintedLine[], value: string): boolean {
  return numbersIn(lines).some((item) => item.doubt && item.value === value);
}

/**
 * Where every required amount is printed, or null when one of them can't be told apart. It is certain only when the page
 * prints the number exactly as often as it is required, counting every number that could be it, none of them looks like
 * a credit or a reference, and it is not also a daily rate: 2 x $250.00 may stand in for a $250 charge printed somewhere else.
 */
export function certainCharges(lines: readonly PrintedLine[], required: readonly string[], rates: readonly string[]): Match[] | null {
  const found: Match[] = [];
  for (const value of new Set(required)) {
    const printed = numbersIn(lines).filter((item) => item.value === value);
    if (rates.includes(value) || uncertain(lines, value) || printed.length !== required.filter((item) => item === value).length) return null;
    found.push(...printed.map(({ line, from, to }) => ({ line, from, to, needle: { kind: "amount" as const, value }, sure: false })));
  }
  return found;
}

/** Every number on the page with two decimals, read each way an amount can be written: 250, $250.00, 1,250.00 and 1.250,00. */
function numbersIn(lines: readonly PrintedLine[]): { line: PrintedLine; from: number; to: number; value: string; doubt: boolean }[] {
  return lines.flatMap((line) =>
    [...line.text.matchAll(/\d(?:[\d.,]*\d)?/g)].flatMap((match) => {
      const text = match[0];
      const plain = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text)
        ? text.replaceAll(",", "")
        : /^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{1,2})?$/.test(text) ? text.replaceAll(".", "").replace(",", ".") : null;
      if (plain === null) return [];
      // A number that looks like a credit or a reference is still counted: it may be the charge, so it makes the page uncertain.
      const dollar = /\$ ?$/.exec(line.text.slice(0, match.index))?.[0].length ?? 0;
      const shaped = dollar > 0 || /[.,]/.test(text);
      const doubt = notACharge(line.text.slice(0, match.index - dollar), line.text.slice(match.index + text.length), shaped);
      const [whole = "", cents = ""] = plain.split(".");
      return [{ line, from: match.index, to: match.index + text.length, value: `${whole}.${cents.padEnd(2, "0")}`, doubt }];
    }),
  );
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const FULL_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

type Order = "mdy" | "dmy" | "ymd";
type PrintedDate = { line: PrintedLine; from: number; to: number; shape: string; readings: { order: Order; iso: string }[] };

/** A reading this many years from the date looked for is not a real alternative: 03/02/26 is not in 2003. */
const YEARS_APART = 5;

function findDate(lines: readonly PrintedLine[], needle: Needle, all: readonly PrintedLine[]): Match[] {
  const year = Number(needle.value.slice(0, 4));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(needle.value)) return [];
  // How the invoice writes its numeric dates, where another date on it can be read only one way: 03/15/2026 puts the
  // month first. Two such dates that disagree settle nothing.
  const orders = new Map<string, Set<Order>>();
  for (const date of datesIn(all, year)) {
    const only = new Set(date.readings.map((reading) => reading.order));
    if (only.size !== 1) continue;
    const set = orders.get(date.shape) ?? new Set<Order>();
    for (const order of only) set.add(order);
    orders.set(date.shape, set);
  }
  return datesIn(lines, year).flatMap((date) => {
    const settled = orders.get(date.shape);
    const readings = settled?.size === 1 ? date.readings.filter((reading) => settled.has(reading.order)) : date.readings;
    const days = new Set(readings.map((reading) => reading.iso));
    if (!days.has(needle.value)) return [];
    return [{ line: date.line, from: date.from, to: date.to, needle, sure: days.size === 1 }];
  });
}

/** Every printed date with each way it can be read. */
function datesIn(lines: readonly PrintedLine[], near: number): PrintedDate[] {
  return lines.flatMap((line) => {
    const dates: PrintedDate[] = [];
    const add = (from: number, text: string, shape: string, parts: readonly (readonly [Order, string, number | null, string])[]) => {
      const readings = parts.flatMap(([order, year, month, day]) => {
        const iso = month === null ? null : realDay(year, month, Number(day));
        return iso === null || Math.abs(Number(iso.slice(0, 4)) - near) > YEARS_APART ? [] : [{ order, iso }];
      });
      if (readings.length > 0) dates.push({ line, from, to: from + text.length, shape, readings });
    };
    for (const match of line.text.matchAll(/(?<![\dA-Za-z])(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d|\2\d)/g)) {
      const [text, year = "", separator = "", month = "", day = ""] = match;
      if (endsInSeparator(line.text, match.index, separator)) continue;
      add(match.index, text, "iso", [["ymd", year, Number(month), day]]);
    }
    for (const match of line.text.matchAll(/(?<![\dA-Za-z])(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d|\2\d)/g)) {
      const [text, first = "", separator = "", second = "", last = ""] = match;
      if (endsInSeparator(line.text, match.index, separator)) continue;
      add(match.index, text, `${separator}${last.length}`, [
        ["mdy", last, Number(first), second],
        ["dmy", last, Number(second), first],
        ...(last.length === 2 ? [["ymd", first, Number(second), last] as const] : []),
      ]);
    }
    // Month names. A two-digit year first ("26-MAR-02") is a second reading when it is near enough to be one.
    for (const match of line.text.matchAll(/(?<![\dA-Za-z])(\d{1,2})[- /.]?([A-Za-z]{3,9})\.?,?[- /.]?(\d{4}|\d{2})(?![\dA-Za-z])/g)) {
      const [text, first = "", name = "", last = ""] = match;
      const month = monthOf(name);
      // "5 MAR 20, 2026" is March 20, 2026 after a 5, not March 5, 2020.
      if (last.length === 2 && /^,? ?\d{4}(?!\d)/.test(line.text.slice(match.index + text.length))) continue;
      add(match.index, text, "named", [["dmy", last, month, first], ...(last.length === 2 ? [["ymd", first, month, last] as const] : [])]);
    }
    for (const match of line.text.matchAll(/(?<![\dA-Za-z])([A-Za-z]{3,9})\.? ?(\d{1,2})(?:st|nd|rd|th)?(?:, ?| )(\d{4})(?!\d)/g)) {
      const [text, name = "", day = "", year = ""] = match;
      add(match.index, text, "named", [["mdy", year, monthOf(name), day]]);
    }
    for (const match of line.text.matchAll(/(?<![\dA-Za-z])(\d{4})[- /]([A-Za-z]{3,9})[- /](\d{1,2})(?!\d)/g)) {
      const [text, year = "", name = "", day = ""] = match;
      add(match.index, text, "named", [["ymd", year, monthOf(name), day]]);
    }
    return dates;
  });
}

/** True when the text just before is a digit and the same separator, so the match is the tail of a longer number. */
function endsInSeparator(text: string, at: number, separator: string): boolean {
  return text.charAt(at - 1) === separator && /\d/.test(text.charAt(at - 2));
}

function monthOf(name: string): number | null {
  const lower = name.toLowerCase();
  const at = lower === "sept" ? 8 : lower.length === 3 ? MONTHS.indexOf(lower) : FULL_MONTHS.indexOf(lower);
  return at < 0 ? null : at + 1;
}

function realDay(year: string, month: number, day: number): string | null {
  const full = year.length === 2 ? 2000 + Number(year) : Number(year);
  const date = new Date(Date.UTC(full, month - 1, day));
  if (month < 1 || month > 12 || date.getUTCFullYear() !== full || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}
