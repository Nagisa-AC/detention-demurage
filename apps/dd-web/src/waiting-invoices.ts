import type { ReviewSql } from "./review-data";
import { MAX_READ_TRIES, readFileStatuses, type ReadFailure, type ReadStatus } from "./read-status";

/** One invoice the customer page lists as not yet approved, with why it waits. */
export type WaitingItem = {
  key: string;
  label: string;
  /** "Received Dec 5, 2026, 9:14 AM" and the like. */
  sub: string;
  status: "Uploading" | "Being read" | "Could not be read" | "Needs manual entry" | "Waiting for review";
  /** The invoice's review screen, or the review queue for a file that needs manual entry. Null when there is nothing to open yet. */
  href: string | null;
  /** Why the read failed and what to do. Only for "Could not be read". */
  failure?: ReadFailure;
  /** The page that marks the file replaced or closes it as not audited. For a scan waiting for manual entry. */
  resolveHref?: string;
};

/**
 * Everything for one customer that is not an approved invoice yet, oldest first:
 * - customer uploads still queued (Uploading, or Being read once a worker holds them),
 * - stored files with no invoice yet (Being read, Needs manual entry for a scan, or Could not be read), except a file
 *   staff closed as replaced or not audited, which no longer waits (readClosedFiles lists those),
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
  const statuses = documents.rows.length === 0 ? new Map<string, ReadStatus>() : await readFileStatuses(sql, { customerId });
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
    ...documents.rows.flatMap((row): WaitingItem[] => {
      const status = statuses.get(row.id);
      if (status?.kind === "closed") return [];
      const when = `received ${at(instant(row.received_at))}`;
      const file = {
        key: `document-${row.id}`,
        // Files stored before names were recorded have none.
        label: row.file_name ?? "Name not recorded",
      };
      if (status?.kind === "failed") return [{ ...file, sub: when, status: "Could not be read", href: null, failure: status.failure }];
      if (status?.kind === "manual") {
        return [{ ...file, sub: `Not read yet · ${when}`, status: "Needs manual entry", href: `/review/manual/${row.id}`, resolveHref: `/reads/${row.id}` }];
      }
      const tries = status?.failedTries ?? 0;
      const progress = tries === 0 ? "Not read yet" : `${tries} of ${MAX_READ_TRIES} tries failed, trying again`;
      return [{ ...file, sub: `${progress} · ${when}`, status: "Being read", href: null }];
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
