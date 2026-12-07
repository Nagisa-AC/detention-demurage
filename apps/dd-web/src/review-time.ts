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
  input: { customerId: string; invoiceId: string; reviewer: Reviewer; visitId: string; seconds: number },
): Promise<ReviewTimeResult> {
  if (!Number.isInteger(input.seconds) || input.seconds < 1 || input.seconds > 60) {
    return { ok: false, message: "That review time is not valid." };
  }
  try {
    const result = await sql.query<{ stored: number }>(
      `SELECT record_review_time($1::uuid, $2::uuid, $3, $4::uuid, $5::integer) AS stored`,
      [input.customerId, input.invoiceId, input.reviewer.sub, input.visitId, input.seconds],
    );
    return { ok: true, stored: Number(result.rows[0]?.stored ?? 0) };
  } catch (error) {
    if (notMigrated(error)) return { ok: false, message: "Review time is not set up yet." };
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

/** Seconds logged on one invoice, by everyone. Null before the migration. */
export async function readInvoiceReviewTime(sql: ReviewSql, invoiceId: string): Promise<number | null> {
  try {
    const result = await sql.query<{ seconds: string }>(
      `SELECT COALESCE(sum(seconds), 0)::text AS seconds FROM "ReviewTime" WHERE invoice_id = $1::uuid`,
      [invoiceId],
    );
    return Number(result.rows[0]?.seconds ?? 0);
  } catch (error) {
    if (notMigrated(error)) return null;
    throw error;
  }
}

/** Seconds logged per invoice, by everyone, for the invoices given. Invoices with no time are left out. */
export async function readReviewTimes(sql: ReviewSql, invoiceIds: readonly string[]): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  if (invoiceIds.length === 0) return totals;
  try {
    const result = await sql.query<{ invoice_id: string; seconds: string }>(
      `SELECT invoice_id, sum(seconds)::text AS seconds FROM "ReviewTime"
       WHERE invoice_id = ANY($1::uuid[]) GROUP BY invoice_id`,
      [invoiceIds],
    );
    for (const row of result.rows) totals.set(row.invoice_id, Number(row.seconds));
    return totals;
  } catch (error) {
    if (notMigrated(error)) return totals;
    throw error;
  }
}
