import { numberTrips, resolveHref, tripLabel } from "./trip-links-view";
import type { ReviewSql } from "./review-data";
import { NOT_EXPIRED_PROSPECT_SQL } from "./customer-label";

/**
 * Container matching (I15), read from trips, the allocations in effect ("LiveChargeAllocation"),
 * staff decisions in effect ("ChargeLineLinkLive") and charge lines. Read only. Queued lines and
 * no-trip decisions open the Resolve page; there is still no action to confirm a suggested link.
 */

export type ContainerStatus = "needs_look" | "suggested" | "waiting" | "matched" | "no_trip";

export type ContainerRow = {
  key: string;
  customerId: string;
  customerName: string;
  container: string;
  /** The trip page, or null for queued lines and no-trip decisions. */
  tripId: string | null;
  /** "Trip 1, no B/L, from Jan 1, 2026": the same label the Resolve page uses. Null without a trip. */
  tripLabel: string | null;
  /** Position among this customer's trips for the container, for sorting. 0 without a trip. */
  tripNumber: number;
  invoices: number;
  status: ContainerStatus;
  /** Lines on this trip linked by hand. */
  byHand: number;
  /** Queued rows: how many of the lines came back after an earlier decision expired. */
  expired: number;
  /** No-trip rows: a trip for this container was created after the decision. */
  tripNowExists: boolean;
  /** The Resolve page, for queued rows and no-trip decisions. */
  resolveHref: string | null;
};

export const CONTAINER_STATUS: Record<ContainerStatus, { label: string; tone: "good" | "warn" | "neutral" }> = {
  needs_look: { label: "Needs a look", tone: "warn" },
  suggested: { label: "Suggested", tone: "neutral" },
  waiting: { label: "Waiting", tone: "neutral" },
  matched: { label: "Matched", tone: "good" },
  no_trip: { label: "No trip (by hand)", tone: "neutral" },
};

const ORDER: Record<ContainerStatus, number> = { needs_look: 0, suggested: 1, waiting: 2, matched: 3, no_trip: 4 };

/** What we have, in a short sentence. */
export function haveText(row: ContainerRow): string {
  const invoices = row.invoices === 1 ? "1 invoice" : `${row.invoices} invoices`;
  if (row.status === "needs_look") {
    return row.expired > 0 ? `${invoices}, not linked to a trip. Earlier decision expired` : `${invoices}, not linked to a trip`;
  }
  if (row.status === "no_trip") return `${invoices}, decided by hand: belongs to no trip`;
  const trip = row.tripLabel === null ? "" : `${row.tripLabel}: `;
  const hand = row.byHand === 0 ? "" : `, ${row.byHand === 1 ? "1 line" : `${row.byHand} lines`} linked by hand`;
  if (row.status === "suggested") return `${trip}${invoices}, linked automatically, not confirmed${hand}`;
  if (row.status === "waiting") return `${trip}No invoice linked now`;
  return `${trip}${invoices}${hand}`;
}

export function sortContainers(rows: readonly ContainerRow[]): ContainerRow[] {
  return [...rows].sort(
    (left, right) =>
      ORDER[left.status] - ORDER[right.status] ||
      left.customerName.localeCompare(right.customerName) ||
      left.container.localeCompare(right.container) ||
      left.tripNumber - right.tripNumber ||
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
    by_hand: number;
    bl_number: string | null;
    first_from: string | null;
    created_at: Date | string;
  }>(
    `SELECT t.id, t.customer_id, c.display_name AS customer_name, t.container,
            count(DISTINCT cl.invoice_id)::int AS invoices,
            count(a.id)::int AS live,
            count(a.id) FILTER (WHERE a.match = 'suggested')::int AS suggested,
            count(a.id) FILTER (WHERE a.match = 'confirmed')::int AS by_hand,
            s.bl_number, min(cl.charged_from)::text AS first_from, t.created_at
     FROM "ContainerTrip" t
     JOIN "Customer" c ON c.id = t.customer_id
     JOIN "Shipment" s ON s.id = t.shipment_id AND s.customer_id = t.customer_id
     LEFT JOIN "LiveChargeAllocation" a ON a.trip_id = t.id AND a.customer_id = t.customer_id
     LEFT JOIN "ChargeLine" cl ON cl.id = a.charge_line_id AND cl.customer_id = a.customer_id AND cl.retired = false
     WHERE ${NOT_EXPIRED_PROSPECT_SQL}
     GROUP BY t.id, t.customer_id, c.display_name, t.container, s.bl_number, t.created_at`,
  );
  // Numbered per customer and container, the same way the Resolve page numbers them.
  const groups = new Map<string, { id: string; first: string | null; created: string }[]>();
  for (const row of trips.rows) {
    const group = `${row.customer_id}/${row.container}`;
    const created = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString();
    groups.set(group, [...(groups.get(group) ?? []), { id: row.id, first: row.first_from, created }]);
  }
  const numbers = new Map([...groups.values()].flatMap((group) => [...numberTrips(group)]));
  // Approved charge lines with no link and no staff decision in effect: the matching queue, grouped by container.
  const queued = await sql.query<{ customer_id: string; customer_name: string; container: string; invoices: number; expired: number }>(
    `SELECT cl.customer_id, c.display_name AS customer_name, cl.container, count(DISTINCT cl.invoice_id)::int AS invoices,
            count(*) FILTER (WHERE (
              SELECT k.ended_kind FROM "ChargeLineLink" k
              WHERE k.charge_line_id = cl.id AND k.customer_id = cl.customer_id
              ORDER BY k.decided_at DESC, k.id DESC LIMIT 1
            ) = 'expired')::int AS expired
     FROM "ChargeLine" cl
     JOIN "Customer" c ON c.id = cl.customer_id
     WHERE cl.retired = false
       AND ${NOT_EXPIRED_PROSPECT_SQL}
       AND invoice_is_approved(cl.customer_id, cl.invoice_id) IS TRUE
       AND NOT EXISTS (
         SELECT 1 FROM "LiveChargeAllocation" a
         WHERE a.charge_line_id = cl.id AND a.customer_id = cl.customer_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM "ChargeLineLinkLive" k
         WHERE k.charge_line_id = cl.id AND k.customer_id = cl.customer_id
       )
     GROUP BY cl.customer_id, c.display_name, cl.container`,
  );
  // Lines staff decided belong to no trip. Kept findable so they can be undone.
  const noTrip = await sql.query<{ customer_id: string; customer_name: string; container: string; invoices: number; trip_now: boolean }>(
    `SELECT cl.customer_id, c.display_name AS customer_name, cl.container, count(DISTINCT cl.invoice_id)::int AS invoices,
            bool_or(EXISTS (
              SELECT 1 FROM "ContainerTrip" t
              WHERE t.customer_id = k.customer_id AND t.container = k.container_key AND t.created_at > k.decided_at
            )) AS trip_now
     FROM "ChargeLineLinkLive" k
     JOIN "ChargeLine" cl ON cl.id = k.charge_line_id AND cl.customer_id = k.customer_id
     JOIN "Customer" c ON c.id = cl.customer_id
     WHERE k.kind = 'no_trip' AND ${NOT_EXPIRED_PROSPECT_SQL}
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
        tripLabel: tripLabel(numbers.get(row.id) ?? 0, row.bl_number, row.first_from),
        tripNumber: numbers.get(row.id) ?? 0,
        invoices: row.invoices,
        status: row.live === 0 ? "waiting" : row.suggested > 0 ? "suggested" : "matched",
        byHand: row.by_hand,
        expired: 0,
        tripNowExists: false,
        resolveHref: null,
      }),
    ),
    ...queued.rows.map(
      (row): ContainerRow => ({
        key: `queue-${row.customer_id}-${row.container}`,
        customerId: row.customer_id,
        customerName: row.customer_name,
        container: row.container,
        tripId: null,
        tripLabel: null,
        tripNumber: 0,
        invoices: row.invoices,
        status: "needs_look",
        byHand: 0,
        expired: row.expired,
        tripNowExists: false,
        resolveHref: resolveHref(row.customer_id, row.container),
      }),
    ),
    ...noTrip.rows.map(
      (row): ContainerRow => ({
        key: `none-${row.customer_id}-${row.container}`,
        customerId: row.customer_id,
        customerName: row.customer_name,
        container: row.container,
        tripId: null,
        tripLabel: null,
        tripNumber: 0,
        invoices: row.invoices,
        status: "no_trip",
        byHand: 0,
        expired: 0,
        tripNowExists: row.trip_now === true,
        resolveHref: resolveHref(row.customer_id, row.container),
      }),
    ),
  ];
  return sortContainers(rows);
}
