import { Decimal } from "decimal.js";
import { parseMoney } from "../normalize/money.js";
import { forRules } from "../presence.js";
import { isConfirmedAbsent, type ConfirmedAbsent } from "../review.js";
import type { ElementValue, Finding } from "../schema.js";

/**
 * The reviewed inputs money-v1's counted() reads, and nothing else. A RunInvoice and a Finding fit these
 * types as they are, so the rules run passes its own values. A reader outside the rules run (the portal)
 * passes stored values of the same shape and never has to invent the fields counted() does not read.
 */
export type CountedInvoice = {
  currency: string;
  lines: readonly { id: string; amount: string }[];
  elements: { total_due: ElementValue | ConfirmedAbsent };
};

export type CountedFinding = {
  rule: Finding["rule"];
  line_ids: readonly string[];
  disputable_amount: string;
  evidence: readonly { field: string }[];
};

const zero = new Decimal(0);

/**
 * R4's excess and R5's days are different dollars. R3 is computed from the printed sum, so it already
 * contains the excess and may contain the same days as R5. The total keeps the larger of those two views.
 * R1 and R2 claim the whole printed total, so they do not add on top of the line count.
 * R3 emits at most one finding per invoice, so this reduction does not depend on finding order.
 * A valid printed total caps the result. Any other total, including a confirmed absence, contributes nothing.
 */
export function counted(invoice: CountedInvoice, findings: readonly CountedFinding[]): Decimal {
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
      const printed = printedSum(invoice, [...ids]);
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

  const whole = maxDecimal(
    sumAmounts(findings.filter((finding) => finding.rule === "R1")),
    sumAmounts(findings.filter((finding) => finding.rule === "R2")),
  );
  const raw = maxDecimal(maxDecimal(whole, lines), zero);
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

function printedSum(invoice: CountedInvoice, ids: readonly string[]): Decimal | null {
  return nonnegativeSum(invoice, ids);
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
