import { holdText, type CountedParts, type DayAmount, type HoldReason } from "dd-core";
import { formatAmount, minusAmount, sumAmounts } from "./review-format";
import type { ReviewSql } from "./review-data";

/**
 * What staff see when an invoice's amount can't be proven (money-v2), and how a proven amount was put together.
 * The database decides both; nothing here holds or releases anything.
 */

export type HeldAmount = {
  /** One plain sentence per reason. */
  reasons: string[];
  /** The dispute deadline as the invoice prints it, or that none is known. */
  deadline: string;
};

export type Deadline = { state: string; text: string | null; page: number | null; values: string[] };

/** The holds of one rules run, by invoice and convention: "<invoice id> <convention>". */
export async function loadRunHolds(sql: ReviewSql, customerId: string, runId: string): Promise<Map<string, HeldAmount>> {
  const rows = await sql.query<{ invoice_id: string; convention: string; currency: string; reasons: unknown; deadline: unknown }>(
    `SELECT h.invoice_id, h.convention, i.currency::text AS currency, h.reasons, h.deadline
     FROM run_amount_holds($1::uuid, $2::uuid) h
     JOIN "Invoice" i ON i.id = h.invoice_id AND i.customer_id = $1::uuid`,
    [customerId, runId],
  );
  return new Map(rows.rows.map((row) => [`${row.invoice_id} ${row.convention}`, heldAmount(row.reasons, row.deadline, row.currency)]));
}

export function heldAmount(reasons: unknown, deadline: unknown, currency: string): HeldAmount {
  const known = (Array.isArray(reasons) ? reasons : []).map((item) => reasonOf(item));
  return {
    reasons: known.length === 0 ? [UNKNOWN_HOLD] : known.map((reason) => (reason === null ? UNKNOWN_HOLD : holdText(reason, currency))),
    deadline: heldDeadline(deadlineOf(deadline)),
  };
}

const UNKNOWN_HOLD = "The amount can't be proven from the checks.";

/** A reason this build does not know still holds the invoice. It is shown as such, never dropped. */
function reasonOf(value: unknown): HoldReason | null {
  const code = field(value, "code");
  if (code === "overlap_amount" || code === "overlap_same_date") {
    const invoices = field(value, "invoices");
    return { code, invoices: Array.isArray(invoices) ? invoices.filter((item): item is string => typeof item === "string") : [] };
  }
  if (code === "short_total") {
    const total = field(value, "total");
    const lines = field(value, "lines");
    return typeof total === "string" && typeof lines === "string" ? { code, total, lines } : null;
  }
  return code === "day_records" ? { code } : null;
}

export function deadlineOf(value: unknown): Deadline {
  const page = field(value, "page");
  const state = field(value, "state");
  const values = field(value, "values");
  return {
    state: typeof state === "string" ? state : "unknown",
    text: textOf(field(value, "text")),
    page: typeof page === "number" ? page : null,
    values: (Array.isArray(values) ? values : []).flatMap((item: unknown) => {
      const text = textOf(item) ?? textOf(field(item, "text")) ?? textOf(field(item, "value"));
      return text === null ? [] : [text];
    }),
  };
}

function heldDeadline(deadline: Deadline): string {
  if (deadline.state === "printed" && deadline.text !== null) {
    return `Dispute deadline on the invoice: ${deadline.text}${deadline.page === null ? "" : ` (page ${deadline.page})`}.`;
  }
  if (deadline.state === "conflicting") {
    return `The invoice's pages disagree on the dispute deadline${deadline.values.length === 0 ? "" : `: ${deadline.values.join("; ")}`}.`;
  }
  return "No dispute deadline is known.";
}

/** Finding.day_amounts as stored. Null when it is missing or not in its own shape, which counts as no record. */
export function dayAmountsOf(value: unknown): DayAmount[] | null {
  if (!Array.isArray(value)) return null;
  const days: DayAmount[] = [];
  for (const item of value) {
    const day = field(item, "day");
    const amount = field(item, "amount");
    if (typeof day !== "string" || typeof amount !== "string" || !/^\d+\.\d{2}$/.test(amount)) return null;
    days.push({ day, amount });
  }
  return days;
}

/** "500.00 free time + 300.00 already billed on invoice EXL-A". Null when there is nothing to put together. */
export function calculationText(parts: CountedParts, amount: string, earlier: readonly string[]): string | null {
  const on = earlier.length === 0 ? "an earlier invoice" : `${earlier.length === 1 ? "invoice" : "invoices"} ${earlier.join(", ")}`;
  const overlap = sumAmounts(parts.overlap_days.map((item) => item.amount));
  if (overlap === null) return null;
  const pieces: { amount: string; what: string }[] = [];
  if (parts.free_time === null || parts.used_line_findings) {
    pieces.push({ amount: parts.line_findings, what: `charge arithmetic and days already billed on ${on}` });
  } else {
    pieces.push({ amount: parts.free_time, what: "free time" });
    pieces.push({ amount: overlap.replaceAll(",", ""), what: `already billed on ${on}` });
  }
  pieces.push({ amount: parts.total_mismatch, what: "above the printed lines" });
  const used = pieces.filter((piece) => !isZero(piece.amount));
  const added = sumAmounts(used.map((piece) => piece.amount));
  if (added === null || used.length === 0) return null;
  const text = used.map((piece) => `${formatAmount(piece.amount)} ${piece.what}`).join(" + ");
  const gap = minusAmount(added.replaceAll(",", ""), amount);
  if (gap === null || isZero(gap)) return text;
  return gap.startsWith("-") ? `${text} + ${gap.slice(1)} on other lines` : `${text}, limited to ${formatAmount(amount)} by the printed charges`;
}

function isZero(amount: string): boolean {
  return /^-?0+(?:\.0+)?$/.test(amount);
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
