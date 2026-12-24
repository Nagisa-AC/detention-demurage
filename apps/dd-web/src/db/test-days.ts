import type { Client } from "pg";
import type { DayAmount } from "dd-core";

/**
 * Day records for findings a test stages itself: the days of the finding's own stored lines, adding up to the
 * amount the test chose. R3 takes the amount off the first days; R5 lists the first days at the billed rate, each
 * naming an earlier invoice (earlierInvoice below).
 * Null when no days can add up to that amount, which the database then refuses, as it should.
 */
export async function testDayAmounts(owner: Client, statusId: string, amount: string): Promise<string | null> {
  const found = await owner.query<{ rule: string; day: string; cents: number }>(
    `SELECT s.rule, to_char(d, 'YYYY-MM-DD') AS day, (l.rate * 100)::int AS cents
     FROM "FindingStatus" s
     JOIN "ChargeLine" l ON l.invoice_id = s.invoice_id AND l.retired = false AND l.line_id = ANY (string_to_array(s.line_key, '|'))
     CROSS JOIN LATERAL generate_series(l.charged_from::timestamp, l.charged_to::timestamp, interval '1 day') d
     WHERE s.id = $1 AND s.rule IN ('R3', 'R5')
     ORDER BY d`,
    [statusId],
  );
  const earlier = found.rows[0]?.rule === "R5" ? await earlierInvoice(owner, statusId) : null;
  let left = Math.round(Number(amount) * 100);
  const days: DayAmount[] = [];
  for (const row of found.rows) {
    const taken = Math.min(left, row.cents);
    if (row.rule === "R5") {
      if (left === 0) break;
      days.push({ day: row.day, amount: money(row.cents), ...(earlier === null ? {} : { earlier_invoice_id: earlier }) });
    } else {
      days.push({ day: row.day, amount: money(row.cents - taken) });
    }
    left -= taken;
  }
  return days.length === 0 || left !== 0 ? null : JSON.stringify(days);
}

/**
 * Another approved invoice of the same customer, made the earlier one: the staged invoices all bill the same
 * container and days and are stored with no readable invoice date. Null when the customer has only one.
 */
export async function earlierInvoice(owner: Client, statusId: string): Promise<string | null> {
  const found = await owner.query<{ own: string; other: string }>(
    `SELECT s.invoice_id AS own, i.id AS other
     FROM "FindingStatus" s
     JOIN "Invoice" i ON i.customer_id = s.customer_id AND i.id <> s.invoice_id AND invoice_is_approved(i.customer_id, i.id)
     WHERE s.id = $1
     ORDER BY i.id LIMIT 1`,
    [statusId],
  );
  const pair = found.rows[0];
  if (pair === undefined) return null;
  await setInvoiceDate(owner, pair.own, "2026-02-25");
  await setInvoiceDate(owner, pair.other, "2026-02-21");
  return pair.other;
}

/** Sets the reviewed invoice date without a new review revision, so the staged checks stay fresh. */
export async function setInvoiceDate(owner: Client, invoiceId: string, date: string): Promise<void> {
  await owner.query("SET session_replication_role = replica");
  try {
    await owner.query(`UPDATE "ElementValue" SET state = 'present', text = $2, value = $2 WHERE invoice_id = $1 AND element_key = 'invoice_date'`, [invoiceId, date]);
  } finally {
    await owner.query("SET session_replication_role = origin");
  }
}

function money(cents: number): string {
  return (cents / 100).toFixed(2);
}
