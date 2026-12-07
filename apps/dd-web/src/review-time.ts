import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";
import { reviewMessage } from "./review-actions";

/**
 * Review time per invoice and reviewer. Informational only: approval, readiness and money never read it.
 * Writes go through record_review_time, which checks the invoice belongs to the customer named.
 */

export type ReviewTimeResult = { ok: true; stored: number } | { ok: false; message: string };

/** Postgres codes for a table or function that is not there yet: a new dd-web before the migration. */
const NOT_MIGRATED = new Set(["42P01", "42883"]);

function notMigrated(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return NOT_MIGRATED.has(String((error as { code?: unknown }).code));
}

export async function recordReviewTime(
  sql: ReviewSql,
  input: { customerId: string; invoiceId: string; reviewer: Reviewer; visitId: string; seq: number; seconds: number },
): Promise<ReviewTimeResult> {
  if (!Number.isSafeInteger(input.seq) || input.seq < 1) return { ok: false, message: "Review time needs a visit." };
  if (!Number.isInteger(input.seconds) || input.seconds < 1 || input.seconds > 60) {
    return { ok: false, message: "That review time is not valid." };
  }
  try {
    const result = await sql.query<{ stored: number }>(
      `SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, $5::integer, $6::integer) AS stored`,
      [input.customerId, input.invoiceId, input.reviewer.sub, input.visitId, input.seq, input.seconds],
    );
    return { ok: true, stored: Number(result.rows[0]?.stored ?? 0) };
  } catch (error) {
    if (notMigrated(error)) return { ok: false, message: "Review time is not set up yet." };
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

/**
 * Review time counts only up to approval: for an approved invoice, time recorded after its approval is left
 * out. record_review_time already stores nothing while an invoice is approved; this also covers a heartbeat
 * that raced the approval.
 */
const REVIEW_SECONDS = `
  SELECT r.invoice_id, COALESCE(sum(r.seconds), 0)::text AS seconds
  FROM "ReviewTime" r
  JOIN "Invoice" i ON i.id = r.invoice_id AND i.customer_id = r.customer_id
  WHERE r.invoice_id = ANY($1::uuid[])
    AND (invoice_is_approved(i.customer_id, i.id) IS NOT TRUE OR i.approved_at IS NULL OR r.recorded_at <= i.approved_at)
  GROUP BY r.invoice_id`;

/** Seconds of review on one invoice, by everyone. Null before the migration. */
export async function readInvoiceReviewTime(sql: ReviewSql, invoiceId: string): Promise<number | null> {
  try {
    const result = await sql.query<{ seconds: string }>(REVIEW_SECONDS, [[invoiceId]]);
    return Number(result.rows[0]?.seconds ?? 0);
  } catch (error) {
    if (notMigrated(error)) return null;
    throw error;
  }
}

/** Seconds of review per invoice, by everyone, for the invoices given. Invoices with no time are left out. */
export async function readReviewTimes(sql: ReviewSql, invoiceIds: readonly string[]): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  if (invoiceIds.length === 0) return totals;
  try {
    const result = await sql.query<{ invoice_id: string; seconds: string }>(REVIEW_SECONDS, [invoiceIds]);
    for (const row of result.rows) totals.set(row.invoice_id, Number(row.seconds));
    return totals;
  } catch (error) {
    if (notMigrated(error)) return totals;
    throw error;
  }
}
