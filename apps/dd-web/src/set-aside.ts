import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

export const SET_ASIDE_REASON_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the review screen shows about re-reading and setting this invoice aside. */
export type AsideView = {
  /** From invoice_reread_status(): eligible, replaced, set_aside, pending, history, no_document. Null when the read is complete. */
  status: string | null;
  /** The active set-aside decision. id is its InvoiceSetAside id, which undo passes back. */
  setAside: { id: string; reason: string; by: string; at: string } | null;
  replacementId: string | null;
  /** The latest re-read's outcome: active, failed or replaced. Null when there was none. */
  lastReread: "active" | "failed" | "replaced" | null;
};

export async function readAside(sql: ReviewSql, invoiceId: string): Promise<AsideView | null> {
  const result = await sql.query<{
    status: string | null;
    set_aside_id: string | null;
    reason: string | null;
    set_by_name: string | null;
    set_at: Date | string | null;
    outcome: string | null;
    has_reread: boolean;
    replacement_invoice_id: string | null;
  }>(
    `SELECT invoice_reread_status(i.id) AS status, sa.id AS set_aside_id, sa.reason, sa.set_by_name, sa.set_at,
            rr.outcome, rr.id IS NOT NULL AS has_reread, rr.replacement_invoice_id
     FROM "Invoice" i
     LEFT JOIN "InvoiceSetAside" sa ON sa.invoice_id = i.id AND sa.undone_at IS NULL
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
    setAside:
      row.set_aside_id === null || row.reason === null
        ? null
        : { id: row.set_aside_id, reason: row.reason, by: row.set_by_name ?? "", at: row.set_at instanceof Date ? row.set_at.toISOString() : String(row.set_at ?? "") },
    replacementId: row.replacement_invoice_id,
    lastReread: !row.has_reread ? null : row.outcome === null ? "active" : row.outcome === "replaced" ? "replaced" : "failed",
  };
}

/** Sets an invoice aside through set_invoice_aside(), which checks every condition under the customer lock. */
export async function setInvoiceAside(
  sql: ReviewSql,
  input: { invoiceId: string; reason: string; reviewer: Reviewer },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const reason = input.reason.trim();
  if (reason === "") return { ok: false, message: "Enter a reason for setting this invoice aside." };
  if (reason.length > SET_ASIDE_REASON_MAX) return { ok: false, message: "Keep the reason to 500 characters." };
  return write(sql, input.invoiceId, (customerId) =>
    sql.query(`SELECT set_invoice_aside($1::uuid, $2::uuid, $3, $4, $5)`, [
      customerId,
      input.invoiceId,
      reason,
      input.reviewer.sub,
      input.reviewer.name,
    ]),
  );
}

/**
 * Undoes the set-aside decision the reviewer saw (decisionId). The database refuses if that decision
 * is no longer the active one. The decision and its reason are kept.
 */
export async function undoInvoiceAside(
  sql: ReviewSql,
  input: { invoiceId: string; decisionId: string; reviewer: Reviewer },
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!UUID.test(input.decisionId)) return { ok: false, message: "This changed since you opened it. Reload." };
  return write(sql, input.invoiceId, (customerId) =>
    sql.query(`SELECT undo_invoice_aside($1::uuid, $2::uuid, $3::uuid, $4, $5)`, [
      customerId,
      input.invoiceId,
      input.decisionId,
      input.reviewer.sub,
      input.reviewer.name,
    ]),
  );
}

async function write(
  sql: ReviewSql,
  invoiceId: string,
  run: (customerId: string) => Promise<unknown>,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const found = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1::uuid`, [invoiceId]);
  const customerId = found.rows[0]?.customer_id;
  if (customerId === undefined) return { ok: false, message: "That invoice was not found." };
  try {
    await run(customerId);
    return { ok: true };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}
