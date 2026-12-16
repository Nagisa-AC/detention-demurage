import {
  ReviewError,
  assessLine,
  blKey,
  blText,
  containerKey,
  customerConfigSchema,
  isConfirmedAbsent,
  planAllocations,
  type CustomerConfig,
  type LineAssessment,
  type PendingLine,
  type ReviewedElement,
  type ShipmentRow,
} from "dd-core";
import type { BillerSql } from "./billers";
import { syncBillers } from "./billers";
import { approvalOf, shownPartyId } from "./billing-party";
import type { ReviewSql } from "./review-data";
import { elementsFromRows, readDecisions, type StoredElement } from "./review-view";
import type { SavedDecision } from "dd-core";

export type AllocateCounts = {
  suggested: number;
  queued: number;
};

type InvoiceHeader = {
  id: string;
  invoice_number: string;
  billing_party: string;
  billed_party: string;
  currency: string;
  page_count: number;
  sha256: string;
  biller_id: string | null;
  approved: boolean;
  approval: unknown;
};

type LineRow = {
  id: string;
  invoice_id: string;
  container: string;
  charged_from: string | Date;
  charged_to: string | Date;
};

/**
 * Link every approved, still-unlinked charge line for one customer.
 * A second call adds nothing for a line that already has an allocation in effect.
 * A line with a staff decision in effect (a trip or no trip) is left alone. Confirmed links count as
 * trip dates, so they can shape later suggestions for other lines on the same container.
 * Lines on invoices that are not approved are left alone.
 */
export async function allocateCustomer(
  sql: ReviewSql,
  customerId: string,
  onlyInvoiceId?: string,
): Promise<AllocateCounts> {
  await sql.query("BEGIN");
  try {
    const counts = await allocateLocked(sql, customerId, onlyInvoiceId);
    await sql.query("COMMIT");
    return counts;
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

/** After an approval commits, link that invoice's lines. */
export async function allocateInvoice(sql: ReviewSql, invoiceId: string): Promise<AllocateCounts> {
  const found = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1::uuid`, [
    invoiceId,
  ]);
  const customerId = found.rows[0]?.customer_id;
  if (customerId === undefined) return { suggested: 0, queued: 0 };
  return allocateCustomer(sql, customerId, invoiceId);
}

export async function allocateAll(sql: ReviewSql): Promise<AllocateCounts & { customers: number }> {
  const customers = await sql.query<{ id: string }>(`SELECT id FROM "Customer" WHERE sample_prospect_state(id) IS DISTINCT FROM 'expired' ORDER BY id`);
  const totals = { customers: customers.rows.length, suggested: 0, queued: 0 };
  for (const customer of customers.rows) {
    const counts = await allocateCustomer(sql, customer.id);
    totals.suggested += counts.suggested;
    totals.queued += counts.queued;
  }
  return totals;
}

/** Approved charge lines that still have no allocation. That is the matching queue. */
export async function matchingQueue(sql: ReviewSql, customerId: string): Promise<{ chargeLineId: string; invoiceId: string }[]> {
  const loaded = await loadCustomer(sql, customerId);
  const allocated = new Set(loaded.spans.map((span) => span.lineId));
  const rows: { chargeLineId: string; invoiceId: string }[] = [];
  for (const line of loaded.lines) {
    if (!loaded.approvedIds.has(line.invoice_id)) continue;
    if (allocated.has(line.id)) continue;
    if (loaded.decided.has(line.id)) continue;
    rows.push({ chargeLineId: line.id, invoiceId: line.invoice_id });
  }
  return rows;
}

async function allocateLocked(sql: ReviewSql, customerId: string, onlyInvoiceId?: string): Promise<AllocateCounts> {
  const locked = await sql.query<{ id: string }>(`SELECT id FROM "Customer" WHERE id = $1::uuid FOR UPDATE`, [customerId]);
  if (locked.rows[0] === undefined) return { suggested: 0, queued: 0 };
  // Decisions that stopped holding are ended (and their links stale) before anything is read.
  await sql.query(`SELECT expire_charge_line_links($1::uuid, NULL)`, [customerId]);

  const config = await latestConfig(sql, customerId);
  if (config !== null) await syncBillers(sql, customerId, config);

  const loaded = await loadCustomer(sql, customerId);
  const pending = pendingLines(loaded).filter((line) => onlyInvoiceId === undefined || line.invoiceId === onlyInvoiceId);

  const plan = planAllocations(loaded.shipments, loaded.trips, loaded.spans, pending);
  const shipmentIds = new Map<string, string>();
  for (const shipment of plan.shipments) {
    const inserted = await sql.query<{ id: string }>(
      `INSERT INTO "Shipment" (
         customer_id, source_invoice_id, bl_number, bl_page, port_of_discharge, port_page
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
       RETURNING id`,
      [customerId, shipment.sourceInvoiceId, shipment.blText, shipment.blPage, shipment.portText, shipment.portPage],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error(`Shipment for invoice ${shipment.sourceInvoiceId} was not stored.`);
    shipmentIds.set(shipment.id, id);
  }

  const tripIds = new Map<string, string>();
  for (const trip of plan.trips) {
    const shipmentId = shipmentIds.get(trip.shipmentId) ?? trip.shipmentId;
    const inserted = await sql.query<{ id: string }>(
      `INSERT INTO "ContainerTrip" (customer_id, shipment_id, container)
       VALUES ($1::uuid, $2::uuid, $3)
       RETURNING id`,
      [customerId, shipmentId, trip.containerKey],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error(`Trip ${trip.containerKey} was not stored.`);
    tripIds.set(trip.id, id);
  }

  for (const allocation of plan.allocations) {
    const tripId = tripIds.get(allocation.tripId) ?? allocation.tripId;
    await sql.query(
      `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, "match")
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'suggested')`,
      [customerId, allocation.lineId, tripId],
    );
  }

  await linkBillers(sql, customerId, loaded);
  return { suggested: plan.allocations.length, queued: plan.queue.length };
}

/**
 * An approved invoice's biller follows its current approval's carrier, and moves when a re-approval names another.
 * Historical allocations, submissions, and ledger rows are not touched.
 */
async function linkBillers(sql: ReviewSql, customerId: string, loaded: Loaded): Promise<void> {
  const billers = await sql.query<{ id: string; party_id: string }>(
    `SELECT id, party_id FROM "Biller" WHERE customer_id = $1::uuid`,
    [customerId],
  );
  const byParty = new Map(billers.rows.map((row) => [row.party_id, row.id]));
  for (const invoice of loaded.invoices) {
    if (!loaded.approvedIds.has(invoice.id)) continue;
    const partyId = loaded.parties.get(invoice.id);
    if (partyId === undefined) continue;
    const billerId = byParty.get(partyId);
    if (billerId === undefined || billerId === invoice.biller_id) continue;
    await sql.query(`UPDATE "Invoice" SET biller_id = $3::uuid WHERE id = $2::uuid AND customer_id = $1::uuid`, [
      customerId,
      invoice.id,
      billerId,
    ]);
  }
}

type ReviewedInvoice = {
  blText: string | null;
  blPage: number | null;
  portText: string | null;
  portPage: number | null;
};

type Loaded = {
  invoices: InvoiceHeader[];
  lines: LineRow[];
  approvedIds: Set<string>;
  parties: Map<string, string>;
  reviewed: Map<string, ReviewedInvoice>;
  shipments: ShipmentRow[];
  trips: { id: string; shipmentId: string; containerKey: string }[];
  spans: { lineId: string; tripId: string; from: string; to: string }[];
  /** Lines with a staff decision in effect (a trip or no trip). The checks leave them alone. */
  decided: Set<string>;
};

async function loadCustomer(sql: ReviewSql, customerId: string, asUndecided: ReadonlySet<string> = new Set()): Promise<Loaded> {
  const invoices = await sql.query<InvoiceHeader>(
    `SELECT i.id, i.invoice_number, i.billing_party, i.billed_party, i.currency,
            i.page_count, i.biller_id, d.sha256, invoice_is_approved(i.customer_id, i.id) AS approved,
            current_approval(i.customer_id, i.id) AS approval
     FROM "Invoice" i
     JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
     WHERE i.customer_id = $1::uuid
     ORDER BY i.id`,
    [customerId],
  );
  const elements = await sql.query<{
    invoice_id: string;
    element_key: string;
    state: string;
    text: string | null;
    value: string | null;
    page: number | null;
    grounded: boolean | null;
  }>(
    `SELECT invoice_id, element_key, state, text, value, page, grounded
     FROM "ElementValue"
     WHERE customer_id = $1::uuid
     ORDER BY invoice_id, element_key`,
    [customerId],
  );
  const lines = await sql.query<LineRow>(
    `SELECT id, invoice_id, container, charged_from::text AS charged_from, charged_to::text AS charged_to
     FROM "ChargeLine"
     WHERE customer_id = $1::uuid AND retired = false
     ORDER BY invoice_id, line_id`,
    [customerId],
  );
  const decisions = await sql.query<{ payload: unknown }>(
    `SELECT payload FROM "AuditEvent"
     WHERE customer_id = $1::uuid AND action = 'review_decision'
     ORDER BY at, id`,
    [customerId],
  );
  const partyEvents = await sql.query<{ payload: unknown }>(
    `SELECT payload FROM "AuditEvent"
     WHERE customer_id = $1::uuid AND action = 'billing_party_set'
     ORDER BY at, id`,
    [customerId],
  );
  const shipments = await sql.query<{
    id: string;
    bl_number: string | null;
    source_invoice_id: string;
  }>(
    `SELECT id, bl_number, source_invoice_id FROM "Shipment" WHERE customer_id = $1::uuid`,
    [customerId],
  );
  const trips = await sql.query<{ id: string; shipment_id: string; container: string }>(
    `SELECT id, shipment_id, container FROM "ContainerTrip" WHERE customer_id = $1::uuid`,
    [customerId],
  );
  const spans = await sql.query<{ charge_line_id: string; trip_id: string; charged_from: string | Date; charged_to: string | Date }>(
    `SELECT a.charge_line_id, a.trip_id, l.charged_from::text AS charged_from, l.charged_to::text AS charged_to
     FROM "LiveChargeAllocation" a
     JOIN "ChargeLine" l ON l.id = a.charge_line_id AND l.customer_id = a.customer_id
     WHERE a.customer_id = $1::uuid AND l.retired = false`,
    [customerId],
  );
  const decided = await sql.query<{ charge_line_id: string }>(
    `SELECT charge_line_id FROM "ChargeLineLinkLive" WHERE customer_id = $1::uuid`,
    [customerId],
  );

  const elementsByInvoice = new Map<string, StoredElement[]>();
  for (const row of elements.rows) {
    const list = elementsByInvoice.get(row.invoice_id) ?? [];
    list.push({
      elementKey: row.element_key,
      state: row.state,
      text: row.text,
      value: row.value,
      page: row.page,
      grounded: row.grounded,
    });
    elementsByInvoice.set(row.invoice_id, list);
  }

  const liveSpans = spans.rows.filter((row) => !asUndecided.has(row.charge_line_id));
  const allocatedIds = new Set(liveSpans.map((row) => row.charge_line_id));
  const decidedIds = new Set(decided.rows.map((row) => row.charge_line_id).filter((id) => !asUndecided.has(id)));
  const openInvoices = new Set(
    lines.rows.filter((line) => !allocatedIds.has(line.id) && !decidedIds.has(line.id)).map((line) => line.invoice_id),
  );
  const approvedIds = new Set<string>();
  const parties = new Map<string, string>();
  const reviewed = new Map<string, ReviewedInvoice>();
  const payloads = decisions.rows.map((row) => row.payload);
  for (const invoice of invoices.rows) {
    const saved = readDecisions(payloads, invoice.sha256);
    if (invoice.approved !== true) continue;
    approvedIds.add(invoice.id);
    const partyId = shownPartyId(invoice.id, approvalOf(invoice.approval), partyEvents.rows);
    if (partyId !== null) parties.set(invoice.id, partyId);
    if (!openInvoices.has(invoice.id)) continue;
    reviewed.set(invoice.id, readReviewed(invoice, elementsByInvoice.get(invoice.id) ?? [], saved));
  }

  return {
    invoices: invoices.rows,
    lines: lines.rows,
    approvedIds,
    parties,
    reviewed,
    shipments: shipments.rows.map((row) => ({
      id: row.id,
      blKey: row.bl_number === null ? null : blKey(row.bl_number),
      sourceInvoiceId: row.source_invoice_id,
    })),
    trips: trips.rows.map((row) => ({
      id: row.id,
      shipmentId: row.shipment_id,
      containerKey: row.container,
    })),
    spans: liveSpans.map((row) => ({
      lineId: row.charge_line_id,
      tripId: row.trip_id,
      from: calendarDay(row.charged_from),
      to: calendarDay(row.charged_to),
    })),
    decided: decidedIds,
  };
}

/** Approved, unlinked lines with no staff decision in effect: what the checks would try to place. */
function pendingLines(loaded: Loaded): PendingLine[] {
  const allocated = new Set(loaded.spans.map((span) => span.lineId));
  const pending: PendingLine[] = [];
  for (const line of loaded.lines) {
    if (!loaded.approvedIds.has(line.invoice_id)) continue;
    if (allocated.has(line.id) || loaded.decided.has(line.id)) continue;
    const reviewed = loaded.reviewed.get(line.invoice_id);
    if (reviewed === undefined) continue;
    pending.push(pendingLine(line, reviewed));
  }
  return pending;
}

/**
 * The current matching assessment for unlinked lines, from the same inputs and planner the checks use.
 * Call it inside the transaction that holds the customer lock when the result is saved with a decision.
 */
export async function assessLines(
  sql: ReviewSql,
  customerId: string,
  lineIds: readonly string[],
  options: { asUndecided?: readonly string[] } = {},
): Promise<Map<string, LineAssessment>> {
  // A line staff decided is assessed as the checks would see it without that decision.
  const loaded = await loadCustomer(sql, customerId, new Set(options.asUndecided ?? []));
  const pending = pendingLines(loaded);
  const out = new Map<string, LineAssessment>();
  for (const id of lineIds) {
    const assessment = assessLine(loaded.shipments, loaded.trips, loaded.spans, pending, id);
    if (assessment !== null) out.set(id, assessment);
  }
  return out;
}

function readReviewed(
  invoice: InvoiceHeader,
  rows: readonly StoredElement[],
  _decisions: readonly SavedDecision[],
): ReviewedInvoice {
  try {
    void _decisions;
    const elements = elementsFromRows(rows);
    const bl = presentText(elements.bl_number);
    const port = presentText(elements.port_of_discharge);
    return {
      blText: bl === null ? null : blText(bl.text),
      blPage: bl?.page ?? null,
      portText: port === null ? null : port.text.trim(),
      portPage: port?.page ?? null,
    };
  } catch (error) {
    const message = error instanceof ReviewError ? error.message : "The invoice could not be read.";
    throw new Error(`Invoice ${invoice.invoice_number} could not be matched: ${message}`, { cause: error });
  }
}

function presentText(element: ReviewedElement): { text: string; page: number } | null {
  if (isConfirmedAbsent(element) || element.state !== "present") return null;
  if (element.text === undefined || element.text.trim() === "" || element.page === null) return null;
  return { text: element.text, page: element.page };
}

function pendingLine(line: LineRow, reviewed: ReviewedInvoice): PendingLine {
  const bl = reviewed.blText === null ? null : blText(reviewed.blText);
  return {
    id: line.id,
    invoiceId: line.invoice_id,
    containerKey: containerKey(line.container),
    from: calendarDay(line.charged_from),
    to: calendarDay(line.charged_to),
    blKey: bl === null ? null : blKey(bl),
    blText: bl,
    blPage: bl === null ? null : reviewed.blPage,
    portText: reviewed.portText,
    portPage: reviewed.portText === null ? null : reviewed.portPage,
  };
}

async function latestConfig(sql: BillerSql, customerId: string): Promise<CustomerConfig | null> {
  const result = await sql.query<{ config: unknown }>(
    `SELECT config FROM "CustomerConfigVersion"
     WHERE customer_id = $1::uuid
     ORDER BY version DESC
     LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const parsed = customerConfigSchema.safeParse(row.config);
  return parsed.success ? parsed.data : null;
}

function calendarDay(value: string | Date): string {
  if (value instanceof Date) {
    const month = String(value.getUTCMonth() + 1).padStart(2, "0");
    const day = String(value.getUTCDate()).padStart(2, "0");
    return `${value.getUTCFullYear()}-${month}-${day}`;
  }
  return value.slice(0, 10);
}
