/**
 * SQL fragments for staff lists that join "Customer" as c.
 *
 * A sample audit prospect is shown as "Sample audit · <company>" wherever staff see a customer name beside
 * an invoice, so it is never taken for a customer. Once its 30 days have passed, its invoices leave the
 * queues: the database refuses every further write for it.
 */
export const CUSTOMER_LABEL_SQL = `CASE WHEN c.kind = 'prospect' THEN 'Sample audit · ' || c.display_name ELSE c.display_name END AS display_name`;

export const NOT_EXPIRED_PROSPECT_SQL = `sample_prospect_state(c.id) IS DISTINCT FROM 'expired'`;
