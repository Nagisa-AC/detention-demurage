import { Decimal } from "decimal.js";
import { addDays, dayCount, isUnreadable, parseDate } from "../normalize/dates.js";
import { parseMoney } from "../normalize/money.js";
import { forRules } from "../presence.js";
import { isConfirmedAbsent, type ConfirmedAbsent } from "../review.js";
import type { DayAmount, ElementValue, Finding } from "../schema.js";

/**
 * The reviewed inputs counted() reads, and nothing else. A RunInvoice and a Finding fit these
 * types as they are, so the rules run passes its own values. A reader outside the rules run (the portal)
 * passes stored values of the same shape and never has to invent the fields counted() does not read.
 */
export type CountedLine = { id: string; charged_from: string; charged_to: string; rate: string; amount: string };

export type CountedInvoice = {
  currency: string;
  lines: readonly CountedLine[];
  elements: { total_due: ElementValue | ConfirmedAbsent };
};

export type CountedFinding = {
  rule: Finding["rule"];
  line_ids: readonly string[];
  disputable_amount: string;
  evidence: readonly { field: string }[];
  /** See findingSchema.day_amounts. Null or absent on a finding stored before money-v2. */
  day_amounts?: readonly DayAmount[] | null;
};

/**
 * Why an invoice's amount can't be proven, so none is counted and no dispute email may go out:
 *   overlap_amount     it overlaps an earlier invoice, and a line's amount is not its days at its rate
 *   overlap_same_date  an invoice with the same date bills the same days
 *   short_total        the printed total is below the printed lines, and an R3, R4 or R5 finding is included
 *   day_records        the days behind an R3 or R5 finding are missing or do not add up
 * The database enforces each one again (dispute_amount_hold).
 */
export type HoldReason =
  | { code: "overlap_amount" | "overlap_same_date"; invoices: string[] }
  | { code: "short_total"; total: string; lines: string }
  | { code: "day_records" };

/** How the R3, R4 and R5 amount was put together, before the limits. */
export type CountedParts = {
  /** The R3 amount, or null when R3 is not included. */
  free_time: string | null;
  /** With R3: each day billed on an earlier invoice, and what R3 still left as owed for it. */
  overlap_days: DayAmount[];
  /** The R4 and R5 findings on lines, on their own. */
  line_findings: string;
  /** True when line_findings was the larger figure, so it was used instead of R3 plus its overlap days. */
  used_line_findings: boolean;
  /** R4's difference between the printed total and the lines. */
  total_mismatch: string;
};

export type Counted = { amount: Decimal; hold: HoldReason | null; parts: CountedParts };

const zero = new Decimal(0);

/**
 * money-v2: each wrongly charged day is counted once.
 *
 * With R3: start with the R3 amount. It already covers the free days, the wrong rate tiers and any R4 line excess,
 * because R3 compares the full printed amount with the correct price. For each day in an R5 finding, add what R3
 * still left as owed for that day; a free day adds nothing. The result is never less than R4 plus R5 on their own:
 * the contract price can be above the billed price on some days. Days billed on an earlier invoice do not move the
 * rate tier of later days.
 * Without R3, R4's excess and R5's days are different dollars and each line is capped at its printed amount.
 * R1 and R2 claim the whole printed total, so they do not add on top of the line count.
 *
 * Every R3 and R5 finding must be proven by its own day records (daysAddUp), on its own or together.
 * Only the findings passed in count. An amount that can't be proven is held: 0.00 with the reason, never a guess.
 * A valid printed total caps the result. Any other total, including a confirmed absence, contributes nothing.
 */
export function counted(invoice: CountedInvoice, findings: readonly CountedFinding[]): Counted {
  return count(invoice, findings, true);
}

function count(invoice: CountedInvoice, findings: readonly CountedFinding[], prove: boolean): Counted {
  const r3 = findings.filter((finding) => finding.rule === "R3");
  const r4Line = findings.filter((finding) => finding.rule === "R4" && !isTotal(finding));
  const r4Total = findings.filter((finding) => finding.rule === "R4" && isTotal(finding));
  const r5 = findings.filter((finding) => finding.rule === "R5");
  const used = new Set<CountedFinding>();
  const parts: CountedParts = {
    free_time: r3.length === 0 ? null : sumAmounts(r3).toFixed(2),
    overlap_days: [],
    line_findings: sumAmounts([...r4Line, ...r5]).toFixed(2),
    used_line_findings: r3.length === 0,
    total_mismatch: sumAmounts(r4Total).toFixed(2),
  };
  const held = (hold: HoldReason): Counted => ({ amount: zero, hold, parts });

  const total = classifyPrintedTotal(invoice);
  if (total.kind === "valid" && r3.length + r4Line.length + r4Total.length + r5.length > 0) {
    const lineSum = lineSumOf(invoice);
    // The customer already owes less than the lines say. Which days the difference covers is not known.
    if (total.amount.lessThan(lineSum)) return held({ code: "short_total", total: total.amount.toFixed(2), lines: lineSum.toFixed(2) });
  }
  if (prove && [...r3, ...r5].some((finding) => !daysAddUp(invoice, finding))) return held({ code: "day_records" });
  if (total.kind !== "valid") return { amount: zero, hold: null, parts };

  let lines = zero;
  for (const finding of r3) {
    const ids = new Set(finding.line_ids);
    const shared = [...r4Line, ...r5].filter((item) => !used.has(item) && overlaps(item, ids));
    for (const item of shared) used.add(item);
    const left = leftAsOwed(finding, shared.filter((item) => item.rule === "R5"));
    if (left === null) return held({ code: "day_records" });
    parts.overlap_days.push(...left);
    const byDay = left.reduce((sum, item) => sum.plus(item.amount), amountOf(finding));
    const alone = sumAmounts(shared);
    parts.used_line_findings = alone.greaterThan(byDay);
    let group = maxDecimal(byDay, alone);
    if (ids.size > 0) {
      const printed = nonnegativeSum(invoice, [...ids]);
      if (printed === null) continue;
      group = minDecimal(group, printed);
    }
    lines = lines.plus(group);
  }

  const extras = new Map<string, Decimal>();
  for (const finding of [...r4Line, ...r5]) {
    if (used.has(finding)) continue;
    const lineId = finding.line_ids[0];
    if (lineId === undefined) continue;
    extras.set(lineId, (extras.get(lineId) ?? zero).plus(amountOf(finding)));
  }
  for (const [lineId, amount] of extras) {
    const printed = nonnegativePrinted(invoice, lineId);
    if (printed === null) continue;
    lines = lines.plus(minDecimal(amount, printed));
  }
  lines = lines.plus(sumAmounts(r4Total));

  const raw = maxDecimal(maxDecimal(wholeInvoice(findings), lines), zero);
  return { amount: minDecimal(raw, total.amount), hold: null, parts };
}

/**
 * Only how the R3, R4 and R5 amounts of these findings go together, for explaining an amount already counted.
 * It applies no limit and holds nothing: the amount itself always comes from counted() in the run.
 */
export function countedParts(findings: readonly CountedFinding[]): CountedParts {
  const total: ElementValue = { state: "present", text: "0.00", value: "0.00", page: 1 };
  return count({ currency: "USD", lines: [], elements: { total_due: total } }, findings, false).parts;
}

/**
 * True only when the day records prove the finding's amount against the printed lines:
 *   R3  every day its lines bill is there once, and the line amounts less the owed amounts is the amount.
 *   R5  each day is there once, inside its one line, at the line's rate, naming the earlier invoice, and they add up.
 * finding_days_add_up in the database is the same check, and also looks at the earlier invoice itself.
 */
function daysAddUp(invoice: CountedInvoice, finding: CountedFinding): boolean {
  const recorded = new Map((finding.day_amounts ?? []).map((item) => [item.day, item]));
  if (recorded.size === 0 || recorded.size !== finding.day_amounts?.length) return false;
  const ids = [...new Set(finding.line_ids)];
  if (ids.length === 0 || (finding.rule === "R5" && ids.length !== 1)) return false;
  const billed = new Map<string, Decimal>();
  for (const id of ids) {
    const line = invoice.lines.find((item) => item.id === id);
    if (line === undefined) return false;
    const from = parseDate(line.charged_from);
    const to = parseDate(line.charged_to);
    const rate = parseMoney(line.rate);
    if (isUnreadable(from) || isUnreadable(to) || from > to || "status" in rate) return false;
    if (rate.currency !== null && rate.currency !== invoice.currency) return false;
    for (let index = 0; index < dayCount(from, to, "day1"); index += 1) {
      const day = addDays(from, index);
      if (billed.has(day)) return false;
      billed.set(day, rate.amount);
    }
  }
  let sum = zero;
  for (const { day, amount, earlier_invoice_id } of recorded.values()) {
    const rate = billed.get(day);
    if (rate === undefined || !/^\d+\.\d{2}$/.test(amount)) return false;
    if (finding.rule === "R5" && (earlier_invoice_id === undefined || !rate.equals(amount))) return false;
    sum = sum.plus(amount);
  }
  if (finding.rule === "R5") return sum.equals(finding.disputable_amount);
  const printed = nonnegativeSum(invoice, ids);
  return printed !== null && recorded.size === billed.size && printed.minus(sum).equals(finding.disputable_amount);
}

/** What R3 still left as owed for each day the R5 findings cover, each day once. Null when a day's record is missing. */
function leftAsOwed(r3: CountedFinding, r5: readonly CountedFinding[]): DayAmount[] | null {
  if (r5.length === 0) return [];
  const owed = new Map((r3.day_amounts ?? []).map((item) => [item.day, item.amount]));
  const left = new Map<string, string>();
  for (const finding of r5) {
    const days = finding.day_amounts ?? [];
    if (days.length === 0) return null;
    for (const { day } of days) {
      const amount = owed.get(day);
      if (amount === undefined) return null;
      left.set(day, amount);
    }
  }
  return [...left.entries()].sort(([one], [other]) => (one < other ? -1 : 1)).map(([day, amount]) => ({ day, amount }));
}

/** The printed lines added up. A line that can't be read is left out: it has no finding either. */
function lineSumOf(invoice: CountedInvoice): Decimal {
  let sum = zero;
  for (const line of invoice.lines) {
    const parsed = parseMoney(line.amount);
    if ("status" in parsed || (parsed.currency !== null && parsed.currency !== invoice.currency)) continue;
    sum = sum.plus(parsed.amount);
  }
  return sum;
}

/** One sentence for staff and reports. The invoices are named as given, so pass printed numbers. */
export function holdText(reason: HoldReason, currency: string): string {
  if (reason.code === "overlap_amount") {
    return `The days also billed on ${listed(reason.invoices)} can't be priced: a line's amount is not its days at its rate.`;
  }
  if (reason.code === "overlap_same_date") {
    return `The same days are billed on ${listed(reason.invoices)} with the same invoice date, so it is not clear which charge is the repeat.`;
  }
  if (reason.code === "short_total") {
    return `The printed total, ${reason.total} ${currency}, is below the printed lines, ${reason.lines} ${currency}. The difference may already cover the charge in question.`;
  }
  return "The days behind the amount are missing or do not add up. Run checks again.";
}

function listed(invoices: readonly string[]): string {
  if (invoices.length === 0) return "another invoice";
  return `${invoices.length === 1 ? "invoice" : "invoices"} ${invoices.join(", ")}`;
}

/**
 * money-v1, kept only for what was published or sent under it: the portal shows a sent dispute at the amount its
 * email asked for. Nothing new is ever counted with it.
 *
 * R4's excess and R5's days are different dollars. R3 is computed from the printed sum, so it already
 * contains the excess and may contain the same days as R5. The total keeps the larger of those two views.
 * R1 and R2 claim the whole printed total, so they do not add on top of the line count.
 * R3 emits at most one finding per invoice, so this reduction does not depend on finding order.
 * A valid printed total caps the result. Any other total, including a confirmed absence, contributes nothing.
 */
export function countedV1(invoice: CountedInvoice, findings: readonly CountedFinding[]): Decimal {
  const r3 = findings.filter((finding) => finding.rule === "R3");
  const r4Line = findings.filter((finding) => finding.rule === "R4" && !isTotal(finding));
  const r4Total = findings.filter((finding) => finding.rule === "R4" && isTotal(finding));
  const r5 = findings.filter((finding) => finding.rule === "R5");
  const used = new Set<CountedFinding>();
  let lines = zero;

  for (const finding of r3) {
    const ids = new Set(finding.line_ids);
    const lineFindings = [...r4Line, ...r5].filter((item) => !used.has(item) && overlaps(item, ids));
    for (const item of lineFindings) used.add(item);
    const lineSum = sumAmounts(lineFindings);
    let group = maxDecimal(amountOf(finding), lineSum);
    if (ids.size > 0) {
      const printed = nonnegativeSum(invoice, [...ids]);
      if (printed === null) continue;
      group = minDecimal(group, printed);
    }
    lines = lines.plus(group);
  }

  const extras = new Map<string, Decimal>();
  for (const finding of [...r4Line, ...r5]) {
    if (used.has(finding)) continue;
    const lineId = finding.line_ids[0];
    if (lineId === undefined) continue;
    extras.set(lineId, (extras.get(lineId) ?? zero).plus(amountOf(finding)));
  }
  for (const [lineId, amount] of extras) {
    const printed = nonnegativePrinted(invoice, lineId);
    if (printed === null) continue;
    lines = lines.plus(minDecimal(amount, printed));
  }
  lines = lines.plus(sumAmounts(r4Total));

  const raw = maxDecimal(maxDecimal(wholeInvoice(findings), lines), zero);
  const total = classifyPrintedTotal(invoice);
  if (total.kind !== "valid") return zero;
  return minDecimal(raw, total.amount);
}

type PrintedTotal =
  | { kind: "valid"; amount: Decimal }
  | { kind: "confirmed_absent" }
  | { kind: "unreadable" }
  | { kind: "negative" }
  | { kind: "unresolved" };

/** An unreadable total is never reported as confirmed absent. */
export function classifyPrintedTotal(invoice: CountedInvoice): PrintedTotal {
  const view = forRules(invoice.elements.total_due);
  if (view.state === "unreadable") return { kind: "unreadable" };
  if (isConfirmedAbsent(view)) return { kind: "confirmed_absent" };
  if (view.state !== "present") return { kind: "unresolved" };
  const parsed = parseMoney(view.value ?? view.text);
  if ("status" in parsed) return { kind: "unreadable" };
  if (parsed.currency !== null && parsed.currency !== invoice.currency) return { kind: "unresolved" };
  if (parsed.amount.lessThan(0)) return { kind: "negative" };
  return { kind: "valid", amount: parsed.amount };
}

export function isTotal(finding: Pick<CountedFinding, "evidence">): boolean {
  return finding.evidence.some((item) => item.field === "total_due");
}

/** R1 and R2 each claim the whole printed total. */
function wholeInvoice(findings: readonly CountedFinding[]): Decimal {
  return maxDecimal(
    sumAmounts(findings.filter((finding) => finding.rule === "R1")),
    sumAmounts(findings.filter((finding) => finding.rule === "R2")),
  );
}

function overlaps(finding: CountedFinding, ids: ReadonlySet<string>): boolean {
  return finding.line_ids.some((id) => ids.has(id));
}

function sumAmounts(findings: readonly CountedFinding[]): Decimal {
  let sum = zero;
  for (const finding of findings) sum = sum.plus(amountOf(finding));
  return sum;
}

export function amountOf(finding: Pick<CountedFinding, "disputable_amount">): Decimal {
  return new Decimal(finding.disputable_amount);
}

export function nonnegativeSum(invoice: CountedInvoice, ids: readonly string[]): Decimal | null {
  let sum = zero;
  for (const id of ids) {
    const printed = nonnegativePrinted(invoice, id);
    if (printed === null) return null;
    sum = sum.plus(printed);
  }
  return sum;
}

export function nonnegativePrinted(invoice: CountedInvoice, id: string): Decimal | null {
  const line = invoice.lines.find((item) => item.id === id);
  if (line === undefined) return null;
  const parsed = parseMoney(line.amount);
  if ("status" in parsed) return null;
  if (parsed.currency !== null && parsed.currency !== invoice.currency) return null;
  if (parsed.amount.lessThan(0)) return null;
  return parsed.amount;
}

export function minDecimal(left: Decimal, right: Decimal): Decimal {
  return left.comparedTo(right) <= 0 ? left : right;
}

function maxDecimal(left: Decimal, right: Decimal): Decimal {
  return left.comparedTo(right) >= 0 ? left : right;
}
