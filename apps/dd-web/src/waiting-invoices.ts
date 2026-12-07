import type { ReviewSql } from "./review-data";
import { manualEntries, type FinishedRun } from "./review-view";

/** One invoice the customer page lists as not yet approved, with why it waits. */
export type WaitingItem = {
  key: string;
  label: string;
  /** "Received Dec 5, 2026, 9:14 AM" and the like. */
  sub: string;
  status: "Uploading" | "Being read" | "Needs manual entry" | "Waiting for review";
  /** The invoice's review screen, or the review queue for a file that needs manual entry. Null when there is nothing to open yet. */
  href: string | null;
};

/**
 * Everything for one customer that is not an approved invoice yet, oldest first:
 * - customer uploads still queued (Uploading, or Being read once a worker holds them),
 * - stored files with no invoice yet (Being read, or Needs manual entry when the read could not save one),
 * - invoices that are not approved (Waiting for review), except a replaced original or a set-aside invoice (H4), which no longer wait.
 * Stored files with no invoice and unapproved invoices are exactly what the export gate counts.
 * Queued customer uploads do not block the export yet; they become stored files once read. Read only.
 */
export async function readWaitingInvoices(sql: ReviewSql, customerId: string, at: (iso: string) => string): Promise<WaitingItem[]> {
  const uploads = await sql.query<{ id: string; file_name: string; created_at: string | Date; leased: boolean }>(
    `SELECT id, file_name, created_at, lease_token IS NOT NULL AS leased
     FROM "PortalUpload"
     WHERE customer_id = $1::uuid AND state = 'queued'
     ORDER BY created_at, id`,
    [customerId],
  );
  const documents = await sql.query<{ id: string; received_at: string | Date; file_name: string | null }>(
    `SELECT d.id, d.received_at,
            COALESCE(
              (SELECT u.file_name FROM "PortalUpload" u WHERE u.document_id = d.id AND u.customer_id = d.customer_id LIMIT 1),
              (SELECT e.payload->>'file_name' FROM "AuditEvent" e
               WHERE e.customer_id = d.customer_id AND e.action = 'upload_received' AND e.payload->>'document_id' = d.id::text
               ORDER BY e.at, e.id LIMIT 1)
            ) AS file_name
     FROM "Document" d
     WHERE d.customer_id = $1::uuid
       AND NOT EXISTS (SELECT 1 FROM "Invoice" i WHERE i.document_id = d.id)
     ORDER BY d.received_at, d.id`,
    [customerId],
  );
  const ids = documents.rows.map((row) => row.id);
  const runs =
    ids.length === 0
      ? { rows: [] }
      : await sql.query<{ document_id: string; invoice_id: string | null; finished_at: string | Date; page_records: unknown }>(
          `SELECT document_id, invoice_id, finished_at, page_records
           FROM "ProcessingRun"
           WHERE customer_id = $1::uuid AND document_id = ANY($2::uuid[]) AND finished_at IS NOT NULL`,
          [customerId, ids],
        );
  const invoices = await sql.query<{ id: string; invoice_number: string; billing_party: string; created_at: string | Date }>(
    `SELECT i.id, i.invoice_number, i.billing_party, i.created_at
     FROM "Invoice" i
     WHERE i.customer_id = $1::uuid
       AND invoice_is_approved(i.customer_id, i.id) IS NOT TRUE
       AND invoice_replaced(i.id) IS NOT TRUE
       AND invoice_set_aside_id(i.id) IS NULL
     ORDER BY i.created_at, i.id`,
    [customerId],
  );
  const received = new Map(documents.rows.map((row) => [row.id, instant(row.received_at)]));
  const finished: FinishedRun[] = runs.rows.map((run) => ({
    documentId: run.document_id,
    customer: "",
    receivedAt: received.get(run.document_id) ?? "",
    invoiceId: run.invoice_id,
    finishedAt: instant(run.finished_at),
    pageRecords: run.page_records,
  }));
  const manual = new Map(manualEntries(finished).map((entry) => [entry.id, entry]));
  return [
    ...uploads.rows.map(
      (row): WaitingItem => ({
        key: `upload-${row.id}`,
        label: row.file_name,
        sub: `Customer upload · received ${at(instant(row.created_at))}`,
        status: row.leased ? "Being read" : "Uploading",
        href: null,
      }),
    ),
    ...documents.rows.map((row): WaitingItem => {
      const entry = manual.get(row.id);
      const when = `received ${at(instant(row.received_at))}`;
      return {
        key: `document-${row.id}`,
        // Files stored before names were recorded have none.
        label: row.file_name ?? "Name not recorded",
        sub: entry?.label === undefined ? `Not read yet · ${when}` : `${entry.label} · ${when}`,
        status: entry === undefined ? "Being read" : "Needs manual entry",
        href: entry === undefined ? null : entry.label === undefined ? `/review/manual/${row.id}` : "/review",
      };
    }),
    ...invoices.rows.map(
      (row): WaitingItem => ({
        key: `invoice-${row.id}`,
        label: row.invoice_number,
        sub: `${row.billing_party} · received ${at(instant(row.created_at))}`,
        status: "Waiting for review",
        href: `/review/${row.id}`,
      }),
    ),
  ];
}

function instant(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}
