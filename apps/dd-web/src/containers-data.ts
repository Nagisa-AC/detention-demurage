import type { ReviewSql } from "./review-data";

/**
 * Container matching (I15), read from trips, charge allocations and charge lines. Read only.
 * There is no staff action yet to confirm a suggested link or to link a queued line by hand.
 */

export type ContainerStatus = "needs_look" | "suggested" | "waiting" | "matched";

export type ContainerRow = {
  key: string;
  customerId: string;
  customerName: string;
  container: string;
  /** The trip page, or null for queued lines that have no trip yet. */
  tripId: string | null;
  invoices: number;
  status: ContainerStatus;
};

export const CONTAINER_STATUS: Record<ContainerStatus, { label: string; tone: "good" | "warn" | "neutral" }> = {
  needs_look: { label: "Needs a look", tone: "warn" },
  suggested: { label: "Suggested", tone: "neutral" },
  waiting: { label: "Waiting", tone: "neutral" },
  matched: { label: "Matched", tone: "good" },
};

const ORDER: Record<ContainerStatus, number> = { needs_look: 0, suggested: 1, waiting: 2, matched: 3 };

/** What we have, in a short sentence. */
export function haveText(row: ContainerRow): string {
  const invoices = row.invoices === 1 ? "1 invoice" : `${row.invoices} invoices`;
  if (row.status === "needs_look") return `${invoices}, not linked to a trip`;
  if (row.status === "suggested") return `${invoices}, linked automatically, not confirmed`;
  if (row.status === "waiting") return "No invoice linked now";
  return invoices;
}

export function sortContainers(rows: readonly ContainerRow[]): ContainerRow[] {
  return [...rows].sort(
    (left, right) =>
      ORDER[left.status] - ORDER[right.status] ||
      left.customerName.localeCompare(right.customerName) ||
      left.container.localeCompare(right.container) ||
      left.key.localeCompare(right.key),
  );
}

export async function readContainers(sql: ReviewSql): Promise<ContainerRow[]> {
  const trips = await sql.query<{
    id: string;
    customer_id: string;
    customer_name: string;
    container: string;
    invoices: number;
    live: number;
    suggested: number;
  }>(
    `SELECT t.id, t.customer_id, c.display_name AS customer_name, t.container,
            count(DISTINCT cl.invoice_id)::int AS invoices,
            count(a.id)::int AS live,
            count(a.id) FILTER (WHERE a.match = 'suggested')::int AS suggested
     FROM "ContainerTrip" t
     JOIN "Customer" c ON c.id = t.customer_id
     LEFT JOIN "ChargeAllocation" a ON a.trip_id = t.id AND a.customer_id = t.customer_id AND a.stale = false
     LEFT JOIN "ChargeLine" cl ON cl.id = a.charge_line_id AND cl.customer_id = a.customer_id AND cl.retired = false
     GROUP BY t.id, t.customer_id, c.display_name, t.container`,
  );
  // Approved charge lines with no live allocation: the matching queue, grouped by container.
  const queued = await sql.query<{ customer_id: string; customer_name: string; container: string; invoices: number }>(
    `SELECT cl.customer_id, c.display_name AS customer_name, cl.container, count(DISTINCT cl.invoice_id)::int AS invoices
     FROM "ChargeLine" cl
     JOIN "Customer" c ON c.id = cl.customer_id
     WHERE cl.retired = false
       AND invoice_is_approved(cl.customer_id, cl.invoice_id) IS TRUE
       AND NOT EXISTS (
         SELECT 1 FROM "ChargeAllocation" a
         WHERE a.charge_line_id = cl.id AND a.customer_id = cl.customer_id AND a.stale = false
       )
     GROUP BY cl.customer_id, c.display_name, cl.container`,
  );
  const rows: ContainerRow[] = [
    ...trips.rows.map(
      (row): ContainerRow => ({
        key: `trip-${row.id}`,
        customerId: row.customer_id,
        customerName: row.customer_name,
        container: row.container,
        tripId: row.id,
        invoices: row.invoices,
        status: row.live === 0 ? "waiting" : row.suggested > 0 ? "suggested" : "matched",
      }),
    ),
    ...queued.rows.map(
      (row): ContainerRow => ({
        key: `queue-${row.customer_id}-${row.container}`,
        customerId: row.customer_id,
        customerName: row.customer_name,
        container: row.container,
        tripId: null,
        invoices: row.invoices,
        status: "needs_look",
      }),
    ),
  ];
  return sortContainers(rows);
}
