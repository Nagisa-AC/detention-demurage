import type { ReviewSql } from "./review-data";

/** What the review screen shows about re-reading this invoice. */
export type AsideView = {
  /** From invoice_reread_status(): eligible, replaced, pending, history, no_document. Null when the read is complete. */
  status: string | null;
  replacementId: string | null;
  /** The latest re-read's outcome: active, failed or replaced. Null when there was none. */
  lastReread: "active" | "failed" | "replaced" | null;
};

export async function readAside(sql: ReviewSql, invoiceId: string): Promise<AsideView | null> {
  const result = await sql.query<{
    status: string | null;
    outcome: string | null;
    has_reread: boolean;
    replacement_invoice_id: string | null;
  }>(
    `SELECT invoice_reread_status(i.id) AS status,
            rr.outcome, rr.id IS NOT NULL AS has_reread, rr.replacement_invoice_id
     FROM "Invoice" i
     LEFT JOIN LATERAL (
       SELECT r.id, r.outcome, r.replacement_invoice_id FROM "InvoiceReread" r
       WHERE r.invoice_id = i.id ORDER BY r.queued_at DESC, r.id DESC LIMIT 1
     ) rr ON true
     WHERE i.id = $1::uuid`,
    [invoiceId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    status: row.status,
    replacementId: row.replacement_invoice_id,
    lastReread: !row.has_reread ? null : row.outcome === null ? "active" : row.outcome === "replaced" ? "replaced" : "failed",
  };
}
