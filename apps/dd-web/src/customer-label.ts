/**
 * SQL fragments for staff lists that join "Customer" as c.
 *
 * A sample audit prospect is shown as "Sample audit · <company>" wherever staff see a customer name beside
 * an invoice, so it is never taken for a customer. Once its 30 days have passed, its invoices leave the
 * queues: the database refuses every further write for it.
 */
export const CUSTOMER_LABEL_SQL = `CASE WHEN c.kind = 'prospect' THEN 'Sample audit · ' || c.display_name ELSE c.display_name END AS display_name`;

export const NOT_EXPIRED_PROSPECT_SQL = `sample_prospect_state(c.id) IS DISTINCT FROM 'expired'`;

type Sql = { query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }> };

export const SAMPLE_EXPIRED_TITLE = "This sample audit has expired";
export const SAMPLE_EXPIRED_TEXT = "Its 30 days have passed. Its invoices, findings and files are no longer shown or used.";

/**
 * True when the id names an expired sample audit prospect: by customer, or by one of its invoices or
 * documents. Staff pages ask this before reading anything else, and show "expired" instead of the data.
 * Anything that is not a UUID, and anything not found, is not expired (the page's own not-found applies).
 */
export async function sampleExpiredFor(sql: Sql, by: { customerId: string } | { invoiceId: string } | { documentId: string }): Promise<boolean> {
  const [text, id] =
    "customerId" in by
      ? [`SELECT sample_prospect_state($1::uuid) = 'expired' AS expired`, by.customerId]
      : "invoiceId" in by
        ? [`SELECT sample_prospect_state(i.customer_id) = 'expired' AS expired FROM "Invoice" i WHERE i.id = $1::uuid`, by.invoiceId]
        : [`SELECT sample_prospect_state(d.customer_id) = 'expired' AS expired FROM "Document" d WHERE d.id = $1::uuid`, by.documentId];
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return false;
  const result = await sql.query<{ expired: boolean | null }>(text, [id]);
  return result.rows[0]?.expired === true;
}
