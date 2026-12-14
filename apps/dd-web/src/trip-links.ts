import { blKey, type LineAssessment } from "dd-core";
import { assessLines } from "./allocate";
import { reviewMessage, rollback } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";
import { formatSavedAt } from "./settings";
import {
  decisionText,
  endedText,
  expiredNote,
  explainAssessment,
  formatDay,
  lineText,
  numberTrips,
  tripLabel as tripText,
  type EndedKind,
  type LinkKind,
} from "./trip-links-view";

/**
 * Staff matching: link a charge line the checks left unlinked to one trip, or decide it belongs to no
 * trip, and undo or move that decision later. Writes go only through link_charge_line and
 * undo_charge_line_link, which check everything again under the customer lock. Reads use
 * "ChargeLineLinkLive" and "LiveChargeAllocation", the one rule for what is in effect.
 * Nothing here reads or changes money, findings, rules runs, reports or portal totals.
 */

export const LINK_REASON_MAX = 500;

/** A line's position among its invoice's active lines, in the review screen's order. Null once removed. */
const LINE_POSITION = `CASE WHEN cl.retired THEN NULL ELSE (
              SELECT count(*) FROM "ChargeLine" o
              WHERE o.customer_id = cl.customer_id AND o.invoice_id = cl.invoice_id AND o.retired = false AND o.line_id <= cl.line_id
            ) END::int AS position`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STALE = "This line changed since you opened it. Reload and try again.";

export type CandidateTrip = {
  id: string;
  label: string;
  blNumber: string | null;
  port: string | null;
  createdAt: string;
  lines: { invoiceNumber: string; from: string; to: string; byHand: boolean }[];
};

export type OpenDecision = {
  id: string;
  kind: LinkKind;
  tripId: string | null;
  text: string;
  reason: string;
  by: string;
  at: string;
  /** no_trip only: a trip for this container that was created after the decision. */
  tripNowExists: boolean;
};

export type ResolveLine = {
  id: string;
  /** "SYN-1001 · line 2, page 1": the line's position on the invoice, in the review screen's order. */
  label: string;
  invoiceId: string;
  invoiceNumber: string;
  page: number | null;
  container: string;
  containerValid: boolean;
  charge: string;
  from: string;
  to: string;
  days: number;
  amount: string;
  currency: string;
  invoiceRevision: string;
  lineRevision: string;
  open: OpenDecision | null;
  /** For a line back in the queue after its decision expired. */
  expired: { linkId: string; note: string } | null;
  /** The current assessment: what the checks would do now. Null for a line with a decision in effect. */
  assessment: string[] | null;
  /** Trips the line may be linked to: same customer, same valid container number. */
  candidates: CandidateTrip[];
  /** Candidate trip ids whose linked lines' dates overlap this line. */
  overlapping: string[];
  /** Candidate trip ids on a shipment with this invoice's B/L. */
  sameBl: string[];
};

export type HistoryItem = {
  id: string;
  /** The line as it was named when decided, from the saved snapshot. Null for a decision saved without one. */
  lineThen: string | null;
  /** The line as it is named now. Positions move when lines are added or removed. */
  lineNow: string;
  text: string;
  reason: string;
  by: string;
  at: string;
  ended: string | null;
  live: boolean;
  /** The assessment saved with the decision, as it stood then. */
  assessment: string[];
};

export type ResolvePage = {
  customerId: string;
  customerName: string;
  container: string;
  lines: ResolveLine[];
  history: HistoryItem[];
};

type LineRow = {
  id: string;
  line_id: string;
  position: number | null;
  invoice_id: string;
  invoice_number: string;
  invoice_revision: string;
  line_revision: string;
  container: string;
  container_key: string | null;
  container_page: number | null;
  charge: string;
  charged_from: string;
  charged_to: string;
  days: number;
  amount: string;
  currency: string;
  auto_linked: boolean;
  open_id: string | null;
};

export async function readResolvePage(sql: ReviewSql, customerId: string, container: string): Promise<ResolvePage | null> {
  if (!UUID.test(customerId) || container.trim() === "" || container.length > 64) return null;
  const customer = await sql.query<{ display_name: string }>(`SELECT display_name FROM "Customer" WHERE id = $1::uuid`, [customerId]);
  const customerName = customer.rows[0]?.display_name;
  if (customerName === undefined) return null;

  const lines = await sql.query<LineRow>(
    `SELECT cl.id, cl.line_id, ${LINE_POSITION}, cl.invoice_id, i.invoice_number, i.review_revision::text AS invoice_revision,
            cl.since_revision::text AS line_revision, cl.container, container_number_key(cl.container) AS container_key,
            cl.container_page, cl.charge, cl.charged_from::text AS charged_from, cl.charged_to::text AS charged_to,
            cl.days, cl.amount::text AS amount, cl.currency,
            EXISTS (
              SELECT 1 FROM "LiveChargeAllocation" a
              WHERE a.charge_line_id = cl.id AND a.customer_id = cl.customer_id AND a.match = 'suggested'
            ) AS auto_linked,
            (SELECT k.id FROM "ChargeLineLinkLive" k WHERE k.charge_line_id = cl.id AND k.customer_id = cl.customer_id) AS open_id
     FROM "ChargeLine" cl
     JOIN "Invoice" i ON i.id = cl.invoice_id AND i.customer_id = cl.customer_id
     WHERE cl.customer_id = $1::uuid AND cl.container = $2 AND cl.retired = false
       AND invoice_is_approved(cl.customer_id, cl.invoice_id) IS TRUE
     ORDER BY i.invoice_number, cl.line_id`,
    [customerId, container],
  );
  // The checks' own links are not staff matching's to change.
  const shown = lines.rows.filter((row) => !row.auto_linked);
  const key = shown.find((row) => row.container_key !== null)?.container_key ?? null;

  const trips = key === null ? [] : await readCandidates(sql, customerId, key);
  const tripLabel = labeller(trips);

  const links = await readLinks(sql, customerId, container);
  const queued = shown.filter((row) => row.open_id === null).map((row) => row.id);
  const assessments = queued.length === 0 ? new Map<string, LineAssessment>() : await assessLines(sql, customerId, queued);
  const invoiceNumbers = await readInvoiceNumbers(sql, customerId, [...assessments.values()].flatMap((a) => a.overlappingInvoiceIds));
  const invoiceBl = await readInvoiceBl(sql, customerId, shown.map((row) => row.invoice_id));

  const resolveLines = shown.map((row): ResolveLine => {
    const open = row.open_id === null ? null : (links.find((link) => link.id === row.open_id) ?? null);
    const lastEnded = links.find((link) => link.charge_line_id === row.id);
    const assessment = assessments.get(row.id);
    const bl = invoiceBl.get(row.invoice_id) ?? null;
    return {
      id: row.id,
      label: lineText(row.invoice_number, row.position, row.container_page),
      invoiceId: row.invoice_id,
      invoiceNumber: row.invoice_number,
      page: row.container_page,
      container: row.container,
      containerValid: row.container_key !== null,
      charge: row.charge,
      from: row.charged_from,
      to: row.charged_to,
      days: row.days,
      amount: row.amount,
      currency: row.currency,
      invoiceRevision: row.invoice_revision,
      lineRevision: row.line_revision,
      open:
        open === null
          ? null
          : {
              id: open.id,
              kind: open.kind,
              tripId: open.trip_id,
              text: decisionText(open.kind, open.trip_id === null ? null : tripLabel(open.trip_id)),
              reason: open.reason,
              by: open.decided_by_name,
              at: formatSavedAt(open.decided_at),
              tripNowExists: open.kind === "no_trip" && trips.some((trip) => trip.createdAt > open.decided_at),
            },
      expired:
        open === null && lastEnded !== undefined && lastEnded.ended_kind === "expired" && lastEnded.ended_at !== null
          ? { linkId: lastEnded.id, note: expiredNote(lastEnded.ended_reason, formatDay(lastEnded.ended_at)) }
          : null,
      assessment:
        assessment === undefined
          ? null
          : explainAssessment(assessment, { trip: tripLabel, invoice: (id) => invoiceNumbers.get(id) ?? "another invoice" }),
      candidates: trips,
      overlapping: trips
        .filter((trip) => trip.lines.some((line) => line.from <= row.charged_to && row.charged_from <= line.to))
        .map((trip) => trip.id),
      sameBl: bl === null ? [] : trips.filter((trip) => trip.blNumber !== null && blKey(trip.blNumber) === blKey(bl)).map((trip) => trip.id),
    };
  });

  const history = links.map(
    (link): HistoryItem => ({
      id: link.id,
      lineThen: savedLabels(link.assessment).line,
      lineNow: lineText(link.invoice_number, link.position, link.container_page),
      text: decisionText(link.kind, link.trip_id === null ? null : historicalTrip(link.assessment, link.trip_id, tripLabel)),
      reason: link.reason,
      by: link.decided_by_name,
      at: formatSavedAt(link.decided_at),
      ended:
        link.ended_kind === null || link.ended_at === null
          ? null
          : endedText({ kind: link.ended_kind, reason: link.ended_reason, by: link.ended_by_name, when: formatSavedAt(link.ended_at) }),
      live: link.ended_kind === null,
      assessment: savedAssessment(link.assessment),
    }),
  );

  return { customerId, customerName, container, lines: resolveLines, history };
}

type LinkRow = {
  id: string;
  charge_line_id: string;
  invoice_number: string;
  position: number | null;
  container_page: number | null;
  kind: LinkKind;
  trip_id: string | null;
  reason: string;
  assessment: unknown;
  decided_by_name: string;
  decided_at: string;
  ended_kind: EndedKind | null;
  ended_at: string | null;
  ended_by_name: string | null;
  ended_reason: string | null;
};

/** Every decision for this customer's lines printed with this container number, newest first. */
async function readLinks(sql: ReviewSql, customerId: string, container: string): Promise<LinkRow[]> {
  const rows = await sql.query<LinkRow & { decided_at: Date | string; ended_at: Date | string | null }>(
    `SELECT k.id, k.charge_line_id, i.invoice_number, ${LINE_POSITION}, cl.container_page, k.kind, k.trip_id, k.reason, k.assessment,
            k.decided_by_name, k.decided_at, k.ended_kind, k.ended_at, k.ended_by_name, k.ended_reason
     FROM "ChargeLineLink" k
     JOIN "ChargeLine" cl ON cl.id = k.charge_line_id AND cl.customer_id = k.customer_id
     JOIN "Invoice" i ON i.id = k.invoice_id AND i.customer_id = k.customer_id
     WHERE k.customer_id = $1::uuid AND cl.container = $2
     ORDER BY k.decided_at DESC, COALESCE(k.ended_at, k.decided_at) DESC, k.id`,
    [customerId, container],
  );
  return rows.rows.map((row) => ({ ...row, decided_at: iso(row.decided_at), ended_at: row.ended_at === null ? null : iso(row.ended_at) }));
}

async function readCandidates(sql: ReviewSql, customerId: string, key: string): Promise<CandidateTrip[]> {
  const trips = await sql.query<{ id: string; bl_number: string | null; port: string | null; created_at: Date | string }>(
    `SELECT t.id, s.bl_number, s.port_of_discharge AS port, t.created_at
     FROM "ContainerTrip" t
     JOIN "Shipment" s ON s.id = t.shipment_id AND s.customer_id = t.customer_id
     WHERE t.customer_id = $1::uuid AND t.container = $2
     ORDER BY t.created_at, t.id`,
    [customerId, key],
  );
  const lines = await sql.query<{ trip_id: string; invoice_number: string; charged_from: string; charged_to: string; match: string }>(
    `SELECT a.trip_id, i.invoice_number, cl.charged_from::text AS charged_from, cl.charged_to::text AS charged_to, a.match
     FROM "LiveChargeAllocation" a
     JOIN "ChargeLine" cl ON cl.id = a.charge_line_id AND cl.customer_id = a.customer_id AND cl.retired = false
     JOIN "Invoice" i ON i.id = cl.invoice_id AND i.customer_id = cl.customer_id
     JOIN "ContainerTrip" t ON t.id = a.trip_id AND t.customer_id = a.customer_id
     WHERE a.customer_id = $1::uuid AND t.container = $2
     ORDER BY cl.charged_from, i.invoice_number`,
    [customerId, key],
  );
  // Numbered by their earliest linked charge date, then by when they were made, so the labels are stable.
  const withLines = trips.rows.map((trip) => ({ trip, own: lines.rows.filter((line) => line.trip_id === trip.id), created: iso(trip.created_at) }));
  const numbers = numberTrips(withLines.map(({ trip, own, created }) => ({ id: trip.id, first: own[0]?.charged_from ?? null, created })));
  return withLines
    .sort((left, right) => (numbers.get(left.trip.id) ?? 0) - (numbers.get(right.trip.id) ?? 0))
    .map(({ trip, own, created }) => ({
      id: trip.id,
      label: tripText(numbers.get(trip.id) ?? 0, trip.bl_number, own[0]?.charged_from ?? null),
      blNumber: trip.bl_number,
      port: trip.port,
      createdAt: created,
      lines: own.map((line) => ({ invoiceNumber: line.invoice_number, from: line.charged_from, to: line.charged_to, byHand: line.match === "confirmed" })),
    }));
}

function labeller(trips: readonly CandidateTrip[]): (id: string) => string {
  const byId = new Map(trips.map((trip) => [trip.id, trip.label]));
  return (id) => byId.get(id) ?? "another trip";
}

async function readInvoiceNumbers(sql: ReviewSql, customerId: string, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await sql.query<{ id: string; invoice_number: string }>(
    `SELECT id, invoice_number FROM "Invoice" WHERE customer_id = $1::uuid AND id = ANY ($2::uuid[])`,
    [customerId, [...new Set(ids)]],
  );
  return new Map(rows.rows.map((row) => [row.id, row.invoice_number]));
}

/** The reviewed B/L text per invoice, as the review screen stores it. */
async function readInvoiceBl(sql: ReviewSql, customerId: string, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await sql.query<{ invoice_id: string; text: string | null }>(
    `SELECT invoice_id, text FROM "ElementValue"
     WHERE customer_id = $1::uuid AND invoice_id = ANY ($2::uuid[]) AND element_key = 'bl_number' AND state = 'present'`,
    [customerId, [...new Set(ids)]],
  );
  const out = new Map<string, string>();
  for (const row of rows.rows) if (row.text !== null && row.text.trim() !== "") out.set(row.invoice_id, row.text);
  return out;
}

/** The labels saved with a decision: the line and the chosen trip as staff saw them then. */
function savedLabels(value: unknown): { line: string | null; trip: string | null; trips: Map<string, string> } {
  const out = { line: null as string | null, trip: null as string | null, trips: new Map<string, string>() };
  if (typeof value !== "object" || value === null) return out;
  const saved = value as { decided?: unknown; trips?: unknown };
  if (typeof saved.decided === "object" && saved.decided !== null) {
    const decided = saved.decided as { line?: unknown; trip?: unknown };
    if (typeof decided.line === "string") out.line = decided.line;
    if (typeof decided.trip === "string") out.trip = decided.trip;
  }
  if (Array.isArray(saved.trips)) {
    for (const item of saved.trips) {
      if (typeof item === "object" && item !== null && typeof item.id === "string" && typeof item.label === "string") out.trips.set(item.id, item.label);
    }
  }
  return out;
}

/** The trip as labelled when the decision was made; today's label, marked as such, when none was saved. */
function historicalTrip(assessment: unknown, tripId: string, current: (id: string) => string): string {
  const saved = savedLabels(assessment);
  return saved.trip ?? saved.trips.get(tripId) ?? `${current(tripId)} (as numbered now)`;
}

function savedAssessment(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  const text = (value as { explanation?: unknown }).explanation;
  return Array.isArray(text) ? text.filter((item): item is string => typeof item === "string") : [];
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export type LinkInput = {
  customerId: string;
  lineId: string;
  invoiceRevision: string;
  lineRevision: string;
  /** The decision in effect the form showed, or null. Set means this is a move. */
  openLinkId: string | null;
  kind: LinkKind;
  tripId: string | null;
  reason: string;
};

export type WriteResult = { ok: true } | { ok: false; message: string };

/**
 * Records a decision. In one transaction: take the customer lock (the allocator's), compute the current
 * assessment from the planner, then call link_charge_line, which checks the form's revisions and decision,
 * approval, ownership, container number and eligibility again and writes the decision, the confirmed
 * allocation and the audit event. A move ends the earlier decision in the same call, or nothing happens.
 */
export async function linkLine(sql: ReviewSql, input: LinkInput, reviewer: Reviewer): Promise<WriteResult> {
  const reason = input.reason.trim();
  if (reason === "") return { ok: false, message: "Enter a reason for this decision." };
  if (reason.length > LINK_REASON_MAX) return { ok: false, message: "Keep the reason to 500 characters." };
  if (input.kind !== "trip" && input.kind !== "no_trip") return { ok: false, message: "Choose a trip or no trip." };
  if (input.kind === "trip" && (input.tripId === null || !UUID.test(input.tripId))) return { ok: false, message: "Choose a trip or no trip." };
  if (!UUID.test(input.customerId) || !UUID.test(input.lineId) || !revision(input.invoiceRevision) || !revision(input.lineRevision)) {
    return { ok: false, message: STALE };
  }
  if (input.openLinkId !== null && !UUID.test(input.openLinkId)) return { ok: false, message: STALE };

  await sql.query("BEGIN");
  try {
    const locked = await sql.query<{ id: string }>(`SELECT id FROM "Customer" WHERE id = $1::uuid FOR UPDATE`, [input.customerId]);
    if (locked.rows[0] === undefined) {
      await rollback(sql);
      return { ok: false, message: "That customer was not found." };
    }
    await sql.query(`SELECT expire_charge_line_links($1::uuid, NULL)`, [input.customerId]);
    const assessed = await assessLines(sql, input.customerId, [input.lineId], {
      asUndecided: input.openLinkId === null ? [] : [input.lineId],
    });
    const assessment = assessed.get(input.lineId);
    const decided = await decidedLabels(sql, input.customerId, input.lineId, input.kind === "trip" ? input.tripId : null);
    const snapshot = await snapshotOf(sql, input.customerId, assessment, decided);
    await sql.query(
      `SELECT link_charge_line($1::uuid, $2::uuid, $3::bigint, $4::bigint, $5::uuid, $6, $7::uuid, $8, $9::jsonb, $10, $11)`,
      [
        input.customerId,
        input.lineId,
        input.invoiceRevision,
        input.lineRevision,
        input.openLinkId,
        input.kind,
        input.kind === "trip" ? input.tripId : null,
        reason,
        JSON.stringify(snapshot),
        reviewer.sub,
        reviewer.name,
      ],
    );
    await sql.query("COMMIT");
    return { ok: true };
  } catch (error) {
    await rollback(sql);
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

export type UndoInput = {
  customerId: string;
  linkId: string;
  invoiceRevision: string;
  lineRevision: string;
  reason: string;
};

/** Undoes the decision the form showed. It stays in History; the line goes back to the queue. */
export async function undoLink(sql: ReviewSql, input: UndoInput, reviewer: Reviewer): Promise<WriteResult> {
  const reason = input.reason.trim();
  if (reason === "") return { ok: false, message: "Enter a reason for undoing this decision." };
  if (reason.length > LINK_REASON_MAX) return { ok: false, message: "Keep the reason to 500 characters." };
  if (!UUID.test(input.customerId) || !UUID.test(input.linkId) || !revision(input.invoiceRevision) || !revision(input.lineRevision)) {
    return { ok: false, message: STALE };
  }
  try {
    await sql.query(`SELECT undo_charge_line_link($1::uuid, $2::uuid, $3::bigint, $4::bigint, $5, $6, $7)`, [
      input.customerId,
      input.linkId,
      input.invoiceRevision,
      input.lineRevision,
      reason,
      reviewer.sub,
      reviewer.name,
    ]);
    return { ok: true };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

/** The assessment saved with a decision: the planner's facts and the sentences staff saw, as they stood. */
/** How the line and the chosen trip were named on the form, saved so History never renumbers them. */
async function decidedLabels(sql: ReviewSql, customerId: string, lineId: string, tripId: string | null): Promise<{ line: string | null; trip: string | null }> {
  const row = await sql.query<{ invoice_number: string; position: number | null; container_page: number | null; container_key: string | null }>(
    `SELECT i.invoice_number, ${LINE_POSITION}, cl.container_page, container_number_key(cl.container) AS container_key
     FROM "ChargeLine" cl JOIN "Invoice" i ON i.id = cl.invoice_id AND i.customer_id = cl.customer_id
     WHERE cl.id = $1::uuid AND cl.customer_id = $2::uuid`,
    [lineId, customerId],
  );
  const found = row.rows[0];
  if (found === undefined) return { line: null, trip: null };
  const trips = tripId === null || found.container_key === null ? [] : await readCandidates(sql, customerId, found.container_key);
  return {
    line: lineText(found.invoice_number, found.position, found.container_page),
    trip: trips.find((trip) => trip.id === tripId)?.label ?? null,
  };
}

async function snapshotOf(
  sql: ReviewSql,
  customerId: string,
  assessment: LineAssessment | undefined,
  decided: { line: string | null; trip: string | null },
): Promise<Record<string, unknown>> {
  if (assessment === undefined) {
    return { version: 1, assessed: false, decided, explanation: ["The checks had nothing to place for this line when it was decided."] };
  }
  const tripIds = [
    ...new Set([...assessment.sameContainerTripIds, ...assessment.blTripIds, ...assessment.overlappingTripIds, ...(assessment.tripId === null ? [] : [assessment.tripId])]),
  ];
  const key = assessment.containerValid ? assessment.containerKey : null;
  const trips = key === null ? [] : await readCandidates(sql, customerId, key);
  const invoiceNumbers = await readInvoiceNumbers(sql, customerId, assessment.overlappingInvoiceIds);
  const tripLabel = labeller(trips);
  return {
    version: 1,
    assessed: true,
    ...assessment,
    decided,
    trips: tripIds.map((id) => ({ id, label: tripLabel(id) })),
    invoices: assessment.overlappingInvoiceIds.map((id) => ({ id, number: invoiceNumbers.get(id) ?? null })),
    explanation: explainAssessment(assessment, { trip: tripLabel, invoice: (id) => invoiceNumbers.get(id) ?? "another invoice" }),
  };
}

function revision(value: string): boolean {
  return /^\d{1,18}$/.test(value);
}
