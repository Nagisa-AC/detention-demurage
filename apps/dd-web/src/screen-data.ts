import { CUSTOMER_LABEL_SQL, NOT_EXPIRED_PROSPECT_SQL } from "./customer-label";
import { Client } from "pg";

export type ListedInvoice = {
  id: string;
  customerId: string;
  customer: string;
  number: string;
  billingParty: string;
  pageCount: number;
  currency: string;
  receivedAt: string;
  total: string | null;
  approved: boolean;
  approvedAt: string | null;
  /** Set aside: not audited and not waiting for approval. */
  setAside: boolean;
};

/** Every saved invoice except a replaced original (see invoice_replaced()). Approval and its time come from current_approval() only. Null when the database is not configured. */
export async function listInvoices(): Promise<ListedInvoice[] | null> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return null;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const invoices = await client.query<{
      id: string;
      customer_id: string;
      display_name: string;
      invoice_number: string;
      billing_party: string;
      page_count: number;
      currency: string;
      created_at: Date;
      sha256: string;
      total: string | null;
      approved: boolean;
      approved_at: string | null;
      set_aside: boolean;
    }>(
      `SELECT i.id, i.customer_id, ${CUSTOMER_LABEL_SQL}, i.invoice_number, i.billing_party, i.page_count, i.currency,
              i.created_at, d.sha256, ev.value AS total, invoice_is_approved(i.customer_id, i.id) AS approved,
              current_approval(i.customer_id, i.id)->>'decided_at' AS approved_at,
              invoice_set_aside_id(i.id) IS NOT NULL AS set_aside
       FROM "Invoice" i
       JOIN "Customer" c ON c.id = i.customer_id
       JOIN "Document" d ON d.id = i.document_id
       LEFT JOIN "ElementValue" ev ON ev.invoice_id = i.id AND ev.element_key = 'total_due'
       WHERE invoice_replaced(i.id) IS NOT TRUE AND ${NOT_EXPIRED_PROSPECT_SQL}
       ORDER BY i.created_at ASC, i.id ASC`,
    );
    return invoices.rows.map((row) => {
      const approvedAt = row.approved === true ? row.approved_at : null;
      return {
        id: row.id,
        customerId: row.customer_id,
        customer: row.display_name,
        number: row.invoice_number,
        billingParty: row.billing_party,
        pageCount: row.page_count,
        currency: row.currency,
        receivedAt: row.created_at.toISOString(),
        total: row.total,
        approved: row.approved === true,
        approvedAt,
        setAside: row.set_aside === true,
      };
    });
  } finally {
    await client.end();
  }
}

/** True when both instants fall on the same calendar day in Eastern Time. */
export function isSameEtDay(iso: string, now: Date = new Date()): boolean {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return false;
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return day.format(parsed) === day.format(now);
}
