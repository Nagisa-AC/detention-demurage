import { randomUUID } from "node:crypto";
import type { Client } from "pg";

/**
 * Test setup only: records a review_decision for every invoice of the customer with the payload's document hash
 * (and invoice_id, when given), and points each invoice at it the way approve_invoice does. approve_invoice needs a
 * fully reviewed invoice, so tests that only need an approved one seed it here as the owner, with triggers off.
 */
export async function seedApproval(owner: Pick<Client, "query">, customerId: string, payload: unknown): Promise<void> {
  const body = payload as { document_hash?: unknown; invoice_id?: unknown };
  await owner.query("BEGIN");
  try {
    await owner.query("SET LOCAL session_replication_role = replica");
    const invoices = await owner.query<{ id: string; review_revision: string; extraction_id: string | null }>(
      `SELECT i.id, i.review_revision::text AS review_revision, i.extraction_record->>'extraction_id' AS extraction_id
       FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
       WHERE i.customer_id = $1 AND d.sha256 = $2 AND ($3::uuid IS NULL OR i.id = $3::uuid)
       ORDER BY i.id`,
      [customerId, typeof body.document_hash === "string" ? body.document_hash : null, typeof body.invoice_id === "string" ? body.invoice_id : null],
    );
    if (invoices.rows.length === 0) {
      await owner.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'review_decision', $2::jsonb)`,
        [customerId, JSON.stringify(payload)],
      );
    }
    for (const invoice of invoices.rows) {
      let extractionId = invoice.extraction_id;
      if (extractionId === null) {
        extractionId = randomUUID();
        // Seeded invoices have no read. An approval names the read it approved, so give it a complete one.
        await owner.query(
          `UPDATE "Invoice"
           SET extraction_record = jsonb_build_object(
             'extraction_policy', 'extract-v1',
             'extraction_id', $2::text,
             'page_set', jsonb_build_object(
               'complete', true,
               'pages', (SELECT jsonb_agg(n) FROM generate_series(1, GREATEST(page_count, 1)) n),
               'pdf_page_count', GREATEST(page_count, 1),
               'missing', '[]'::jsonb, 'duplicate', '[]'::jsonb, 'out_of_range', '[]'::jsonb))
           WHERE id = $1`,
          [invoice.id, extractionId],
        );
      }
      const event = await owner.query<{ id: string }>(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, 'Ada', 'review_decision', $2::jsonb) RETURNING id`,
        [
          customerId,
          JSON.stringify({
            reviewer_sub: "sub-ada",
            acknowledged_pages: [],
            ...(payload as Record<string, unknown>),
            invoice_id: invoice.id,
            review_revision: Number(invoice.review_revision),
            extraction_id: extractionId,
          }),
        ],
      );
      await owner.query(
        `UPDATE "Invoice" SET approved_revision = review_revision, approved_event_id = $2::uuid WHERE id = $1`,
        [invoice.id, event.rows[0]?.id],
      );
    }
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
