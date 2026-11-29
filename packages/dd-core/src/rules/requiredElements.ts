import { Decimal } from "decimal.js";
import { ELEMENTS, type Applicability, type ElementKey } from "../elements.js";
import { parseMoney } from "../normalize/money.js";
import { forRules, type Movement } from "../presence.js";
import { isConfirmedAbsent, type ConfirmedAbsent } from "../review.js";
import { findingSchema, type ElementValue, type Finding } from "../schema.js";
import { part541Elements, type ListedElement } from "./elementLists.js";

export type RuleInvoice = {
  invoice_number: string;
  currency: string;
  lines: readonly { id: string; amount: string }[];
  elements: Record<ElementKey, ElementValue | ConfirmedAbsent>;
};

export type RequiredElementsResult =
  | { outcome: "finding"; finding: Finding }
  | { outcome: "not_evaluable" }
  | { outcome: "none" };

const notEvaluable = { outcome: "not_evaluable" } as const;
const moneyText = /^\d+\.\d{2}$/;

/**
 * R1. One finding lists every confirmed absence on the active element list.
 * A suggested absence or an unreadable element on that list blocks the rule.
 * The amount is the printed total, or the sum of the charge lines when that total is confirmed absent.
 * The default list is 46 CFR 541.6. A caller passes the 13-item list for the 2022 statute.
 */
export function requiredElements(
  invoice: RuleInvoice,
  list: readonly ListedElement[] = part541Elements(),
  movement: Movement = "import",
): RequiredElementsResult {
  const absent: ListedElement[] = [];
  let totalValue: string | undefined;
  let totalAbsent = false;

  for (const item of list) {
    if (!listedFor(item.applicability, movement)) continue;
    const view = forRules(invoice.elements[item.key]);
    if (view.state === "suggested_absent" || view.state === "unreadable") return notEvaluable;
    if (view.state === "not_applicable") return notEvaluable;
    if (isConfirmedAbsent(view)) {
      absent.push(item);
      if (item.key === "total_due") totalAbsent = true;
      continue;
    }
    if (view.state === "present") {
      if (item.key === "total_due") totalValue = view.value;
      continue;
    }
    throw new Error("That element is not a rule input.");
  }

  if (absent.length === 0) return { outcome: "none" };
  if (!/^[A-Z]{3}$/.test(invoice.currency) || invoice.invoice_number.trim() === "") return notEvaluable;
  if (invoice.lines.some((line) => line.id.trim() === "")) return notEvaluable;

  const amount = totalAbsent ? sumLines(invoice.lines, invoice.currency) : printedTotal(totalValue);
  if (amount === null) return notEvaluable;

  const labels = absent.map((item) => ELEMENTS[item.key].label).join("; ");
  const ending = totalAbsent
    ? `Invoice total not printed; charge lines sum to ${amount} ${invoice.currency}.`
    : `Invoice total ${amount} ${invoice.currency}.`;
  return {
    outcome: "finding",
    finding: findingSchema.parse({
      rule: "R1",
      rule_version: 2,
      ground: "missing_information",
      citations: absent.map((item) => item.citation),
      invoice_id: invoice.invoice_number,
      line_ids: invoice.lines.map((line) => line.id),
      expected: labels,
      actual: "confirmed absent",
      disputable_amount: amount,
      currency: invoice.currency,
      evidence: absent.map((item) => ({ page: null, field: item.key })),
      explain: `Confirmed absent: ${labels}. ${ending}`,
    }),
  };
}

function listedFor(applicability: Applicability, movement: Movement): boolean {
  if (applicability === "both") return true;
  return applicability === movement;
}

function printedTotal(value: string | undefined): string | null {
  if (value === undefined || !moneyText.test(value)) return null;
  return value;
}

function sumLines(lines: readonly { amount: string }[], currency: string): string | null {
  if (lines.length === 0) return null;
  let sum = new Decimal("0");
  for (const line of lines) {
    const parsed = parseMoney(line.amount);
    if ("status" in parsed) return null;
    if (parsed.currency !== null && parsed.currency !== currency) return null;
    sum = sum.plus(parsed.amount);
  }
  const amount = sum.toFixed(2);
  if (!moneyText.test(amount)) return null;
  return amount;
}
