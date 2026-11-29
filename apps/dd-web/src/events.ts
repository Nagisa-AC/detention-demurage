import { Client } from "pg";

export const EVENT_TYPES = [
  "discharged",
  "available",
  "gate_out",
  "gate_in",
  "empty_returned",
  "hold_placed",
  "hold_released",
  "last_free_day",
  "appointment_refused",
  "terminal_closed",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_LABELS: Record<EventType, string> = {
  discharged: "Discharged",
  available: "Available",
  gate_out: "Gate out",
  gate_in: "Gate in",
  empty_returned: "Empty returned",
  hold_placed: "Hold placed",
  hold_released: "Hold released",
  last_free_day: "Last free day",
  appointment_refused: "Appointment refused",
  terminal_closed: "Terminal closed",
};

/** These types record one fact. Repeats of the others are ordinary. */
const DATED_ONCE = new Set<EventType>([
  "discharged",
  "available",
  "gate_out",
  "gate_in",
  "empty_returned",
  "last_free_day",
]);

export const VALUE_TYPES = ["extracted", "customer_asserted", "staff_asserted", "verified"] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

export const VALUE_LABELS: Record<ValueType, string> = {
  extracted: "Extracted",
  customer_asserted: "Customer asserted",
  staff_asserted: "Staff asserted",
  verified: "Verified",
};

export const VERIFIED_HELP = "Verified means you checked the recorded date against the source.";

export const EVIDENCE_SOURCES = [
  "gate_receipt",
  "terminal_advisory",
  "email",
  "portal_screenshot",
  "other",
] as const;

export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

export const EVIDENCE_SOURCE_LABELS: Record<EvidenceSource, string> = {
  gate_receipt: "Gate receipt",
  terminal_advisory: "Terminal advisory",
  email: "Email",
  portal_screenshot: "Portal screenshot",
  other: "Other",
};

const ABSENCE = new Set<EventType>(["appointment_refused", "terminal_closed"]);
const STAFF_NOTE_VALUES = new Set<ValueType>(["customer_asserted", "staff_asserted"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type Sql = {
  query: <T extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<{ rows: T[] }>;
};

export type RecordEventInput = {
  customerId: string;
  tripId: string;
  eventType: string;
  occurredOn: string;
  occurredTime: string | null;
  sourceKind: string;
  documentId: string | null;
  page: number | null;
  evidenceId: string | null;
  linkEvidence: boolean;
  valueType: string;
  note: string;
  supersedesId: string | null;
  actor: string;
};

export type RecordResult = { ok: true; eventId: string } | { ok: false; message: string };

export type UrlEvidenceInput = {
  customerId: string;
  tripId: string;
  url: string;
  capturedOn: string;
  source: string;
  actor: string;
};

export type TripSummary = {
  id: string;
  container: string;
  blNumber: string | null;
  lineCount: number;
  billers: string[];
};

export type TripLine = {
  id: string;
  invoiceNumber: string;
  charge: string;
  chargedFrom: string;
  chargedTo: string;
  days: number;
  amount: string;
  currency: string;
  match: "suggested" | "confirmed";
};

export type TripEventView = {
  id: string;
  eventType: EventType;
  label: string;
  occurredOn: string;
  occurredTime: string | null;
  sourceKind: string;
  sourceLabel: string;
  sourceHref: string | null;
  external: boolean;
  valueType: ValueType;
  valueLabel: string;
  enteredBy: string;
  note: string;
  datesDiffer: boolean;
};

export type TripEvidenceView = {
  id: string;
  sourceLabel: string;
  capturedOn: string;
  href: string | null;
  external: boolean;
  enteredBy: string;
};

export type TripChoice = { id: string; label: string };

export type TripPage = {
  container: string;
  blNumber: string | null;
  billers: string[];
  lines: TripLine[];
  live: TripEventView[];
  history: TripEventView[];
  evidence: TripEvidenceView[];
  documents: TripChoice[];
  evidenceChoices: TripChoice[];
};

type EventRow = {
  id: string;
  event_type: string;
  occurred_on: string;
  occurred_time: string | null;
  source_kind: string;
  value_type: string;
  entered_by: string;
  note: string;
  document_id: string | null;
  page: number | null;
  invoice_id: string | null;
  evidence_id: string | null;
  evidence_url: string | null;
  storage_key: string | null;
  superseded: boolean;
};

/** Event types whose live rows carry more than one date. Holds and refusals are left out. */
export function datesDiffer(events: readonly { eventType: string; occurredOn: string; live: boolean }[]): Set<string> {
  const dates = new Map<string, Set<string>>();
  for (const event of events) {
    if (!event.live || !DATED_ONCE.has(event.eventType as EventType)) continue;
    const seen = dates.get(event.eventType) ?? new Set<string>();
    seen.add(event.occurredOn);
    dates.set(event.eventType, seen);
  }
  const flagged = new Set<string>();
  for (const [eventType, seen] of dates) {
    if (seen.size > 1) flagged.add(eventType);
  }
  return flagged;
}

export async function readCustomerTrips(sql: Sql, customerId: string): Promise<TripSummary[]> {
  if (!UUID.test(customerId)) return [];
  const trips = await sql.query<{
    id: string;
    container: string;
    bl_number: string | null;
    line_count: number;
  }>(
    `SELECT t.id, t.container, s.bl_number, count(a.id)::int AS line_count
     FROM "ContainerTrip" t
     JOIN "Shipment" s ON s.id = t.shipment_id AND s.customer_id = t.customer_id
     LEFT JOIN "ChargeAllocation" a ON a.trip_id = t.id AND a.customer_id = t.customer_id
     WHERE t.customer_id = $1
     GROUP BY t.id, t.container, s.bl_number
     ORDER BY t.container, t.id`,
    [customerId],
  );
  const billers = await sql.query<{ trip_id: string; label: string }>(
    `SELECT DISTINCT a.trip_id,
            CASE WHEN i.biller_id IS NULL OR b.party_id IS NULL THEN 'not chosen' ELSE b.party_id END AS label
     FROM "ChargeAllocation" a
     JOIN "ChargeLine" cl ON cl.id = a.charge_line_id AND cl.customer_id = a.customer_id
     JOIN "Invoice" i ON i.id = cl.invoice_id AND i.customer_id = cl.customer_id
     LEFT JOIN "Biller" b ON b.id = i.biller_id AND b.customer_id = i.customer_id
     WHERE a.customer_id = $1`,
    [customerId],
  );
  const byTrip = new Map<string, string[]>();
  for (const row of billers.rows) {
    const labels = byTrip.get(row.trip_id) ?? [];
    labels.push(row.label);
    byTrip.set(row.trip_id, labels);
  }
  return trips.rows.map((trip) => ({
    id: trip.id,
    container: trip.container,
    blNumber: trip.bl_number,
    lineCount: trip.line_count,
    billers: sortBillers(byTrip.get(trip.id) ?? []),
  }));
}

export async function readTripPage(sql: Sql, customerId: string, tripId: string): Promise<TripPage | null> {
  if (!UUID.test(customerId) || !UUID.test(tripId)) return null;
  const header = await sql.query<{ container: string; bl_number: string | null }>(
    `SELECT t.container, s.bl_number
     FROM "ContainerTrip" t
     JOIN "Shipment" s ON s.id = t.shipment_id AND s.customer_id = t.customer_id
     WHERE t.id = $1 AND t.customer_id = $2`,
    [tripId, customerId],
  );
  const trip = header.rows[0];
  if (trip === undefined) return null;
  const summaries = await readCustomerTrips(sql, customerId);
  const summary = summaries.find((item) => item.id === tripId);
  const lines = await sql.query<{
    id: string;
    invoice_number: string;
    charge: string;
    charged_from: string;
    charged_to: string;
    days: number;
    amount: string;
    currency: string;
    match: string;
  }>(
    `SELECT cl.id, i.invoice_number, cl.charge,
            cl.charged_from::text AS charged_from, cl.charged_to::text AS charged_to,
            cl.days, cl.amount::text AS amount, cl.currency, a.match
     FROM "ChargeAllocation" a
     JOIN "ChargeLine" cl ON cl.id = a.charge_line_id AND cl.customer_id = a.customer_id
     JOIN "Invoice" i ON i.id = cl.invoice_id AND i.customer_id = cl.customer_id
     WHERE a.trip_id = $1 AND a.customer_id = $2
     ORDER BY i.invoice_number, cl.line_id`,
    [tripId, customerId],
  );
  const events = await sql.query<EventRow>(
    `SELECT e.id, e.event_type, e.occurred_on::text AS occurred_on, e.occurred_time::text AS occurred_time,
            e.source_kind, e.value_type, e.entered_by, e.note, e.document_id, e.page, e.evidence_id,
            ev.url AS evidence_url, ev.storage_key,
            EXISTS (SELECT 1 FROM "ContainerEvent" s WHERE s.supersedes_id = e.id) AS superseded,
            (
              SELECT i.id FROM "Invoice" i
              JOIN "ChargeLine" cl ON cl.invoice_id = i.id AND cl.customer_id = i.customer_id
              JOIN "ChargeAllocation" a ON a.charge_line_id = cl.id AND a.customer_id = cl.customer_id
              WHERE i.document_id = e.document_id AND i.customer_id = e.customer_id AND a.trip_id = e.trip_id
              ORDER BY i.invoice_number
              LIMIT 1
            ) AS invoice_id
     FROM "ContainerEvent" e
     LEFT JOIN "Evidence" ev ON ev.id = e.evidence_id AND ev.customer_id = e.customer_id
     WHERE e.trip_id = $1 AND e.customer_id = $2
     ORDER BY e.occurred_on, e.entered_at, e.id`,
    [tripId, customerId],
  );
  const flagged = datesDiffer(
    events.rows.map((row) => ({
      eventType: row.event_type,
      occurredOn: row.occurred_on,
      live: !row.superseded,
    })),
  );
  const viewed = events.rows.map((row) => toEventView(row, customerId, flagged));
  const evidence = await sql.query<{
    id: string;
    source: string;
    captured_at: string;
    url: string | null;
    storage_key: string | null;
    entered_by: string;
  }>(
    `SELECT ev.id, ev.source, ev.captured_at::text AS captured_at, ev.url, ev.storage_key, ev.entered_by
     FROM "EvidenceTrip" link
     JOIN "Evidence" ev ON ev.id = link.evidence_id AND ev.customer_id = link.customer_id
     WHERE link.trip_id = $1 AND link.customer_id = $2
     ORDER BY ev.captured_at, ev.entered_at, ev.id`,
    [tripId, customerId],
  );
  const documents = await sql.query<{ id: string; invoice_number: string; page_count: number }>(
    `SELECT DISTINCT d.id, i.invoice_number, i.page_count
     FROM "ChargeAllocation" a
     JOIN "ChargeLine" cl ON cl.id = a.charge_line_id AND cl.customer_id = a.customer_id
     JOIN "Invoice" i ON i.id = cl.invoice_id AND i.customer_id = cl.customer_id
     JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
     WHERE a.trip_id = $1 AND a.customer_id = $2
     ORDER BY i.invoice_number`,
    [tripId, customerId],
  );
  const choices = await sql.query<{ id: string; source: string; captured_at: string }>(
    `SELECT id, source, captured_at::text AS captured_at
     FROM "Evidence"
     WHERE customer_id = $1
     ORDER BY captured_at, entered_at, id`,
    [customerId],
  );
  return {
    container: trip.container,
    blNumber: trip.bl_number,
    billers: summary?.billers ?? [],
    lines: lines.rows.map((line) => ({
      id: line.id,
      invoiceNumber: line.invoice_number,
      charge: line.charge,
      chargedFrom: line.charged_from,
      chargedTo: line.charged_to,
      days: line.days,
      amount: line.amount,
      currency: line.currency,
      match: line.match === "confirmed" ? "confirmed" : "suggested",
    })),
    live: viewed.filter((event) => events.rows.find((row) => row.id === event.id)?.superseded !== true),
    history: viewed.filter((event) => events.rows.find((row) => row.id === event.id)?.superseded === true),
    evidence: evidence.rows.map((item) => ({
      id: item.id,
      sourceLabel: EVIDENCE_SOURCE_LABELS[item.source as EvidenceSource] ?? item.source,
      capturedOn: item.captured_at,
      href: evidenceHref(customerId, item.id, item.url, item.storage_key),
      external: item.url !== null && item.storage_key === null,
      enteredBy: item.entered_by,
    })),
    documents: documents.rows.map((document) => ({
      id: document.id,
      label: `${document.invoice_number} · ${document.page_count} pages`,
    })),
    evidenceChoices: choices.rows.map((item) => ({
      id: item.id,
      label: `${EVIDENCE_SOURCE_LABELS[item.source as EvidenceSource] ?? item.source} · ${item.captured_at}`,
    })),
  };
}

export async function recordEvent(sql: Sql, input: RecordEventInput): Promise<RecordResult> {
  const parsed = parseEvent(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  try {
    await sql.query("BEGIN");
    const trip = await sql.query<{ id: string }>(
      `SELECT id FROM "ContainerTrip" WHERE id = $1 AND customer_id = $2 FOR UPDATE`,
      [value.tripId, value.customerId],
    );
    if (trip.rows[0] === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, message: "That trip was not found." };
    }
    const day = await sql.query<{ day: string; today: string }>(
      `SELECT $1::date::text AS day, current_date::text AS today`,
      [value.occurredOn],
    );
    const dates = day.rows[0];
    if (dates === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, message: "Enter a date." };
    }
    if (value.eventType !== "last_free_day" && dates.day > dates.today) {
      await sql.query("ROLLBACK");
      return { ok: false, message: "A date in the future is only allowed for a last free day." };
    }
    if (value.occurredTime !== null) {
      const time = await sql.query<{ t: string }>(`SELECT $1::time::text AS t`, [value.occurredTime]);
      if (time.rows[0] === undefined) {
        await sql.query("ROLLBACK");
        return { ok: false, message: "Enter a time as HH:MM." };
      }
    }
    if (value.supersedesId !== null) {
      const prior = await sql.query<{ id: string }>(
        `SELECT id FROM "ContainerEvent" WHERE supersedes_id = $1`,
        [value.supersedesId],
      );
      if (prior.rows[0] !== undefined) {
        await sql.query("ROLLBACK");
        return { ok: false, message: "That event was already corrected." };
      }
    }
    if (value.sourceKind === "invoice_page") {
      const pages = await sql.query<{ page_count: number }>(
        `SELECT i.page_count
         FROM "Invoice" i
         JOIN "ChargeLine" cl ON cl.invoice_id = i.id AND cl.customer_id = i.customer_id
         JOIN "ChargeAllocation" a ON a.charge_line_id = cl.id AND a.customer_id = cl.customer_id
         WHERE i.document_id = $1 AND i.customer_id = $2 AND a.trip_id = $3`,
        [value.documentId, value.customerId, value.tripId],
      );
      if (pages.rows.length === 0) {
        await sql.query("ROLLBACK");
        return { ok: false, message: "That invoice has no charges on this trip." };
      }
      const page = value.page ?? 0;
      const fits = pages.rows.some((row) => page >= 1 && page <= row.page_count);
      if (!fits) {
        await sql.query("ROLLBACK");
        return { ok: false, message: "That page is not on the invoice." };
      }
    }
    if (value.sourceKind === "evidence" && value.linkEvidence) {
      await sql.query(
        `INSERT INTO "EvidenceTrip" (customer_id, evidence_id, trip_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (evidence_id, trip_id, customer_id) DO NOTHING`,
        [value.customerId, value.evidenceId, value.tripId],
      );
    }
    const inserted = await sql.query<{ id: string }>(
      `INSERT INTO "ContainerEvent" (
         customer_id, trip_id, event_type, occurred_on, occurred_time, source_kind,
         document_id, page, evidence_id, value_type, entered_by, note, supersedes_id
       ) VALUES (
         $1, $2, $3, $4::date, $5::time, $6,
         $7, $8, $9, $10, $11, $12, $13
       ) RETURNING id`,
      [
        value.customerId,
        value.tripId,
        value.eventType,
        value.occurredOn,
        value.occurredTime,
        value.sourceKind,
        value.documentId,
        value.page,
        value.evidenceId,
        value.valueType,
        value.actor,
        value.note,
        value.supersedesId,
      ],
    );
    const eventId = inserted.rows[0]?.id;
    if (eventId === undefined) throw new Error("The event was not stored.");
    const payload: Record<string, string> = { event_id: eventId, trip_id: value.tripId };
    if (value.supersedesId !== null) payload.supersedes_id = value.supersedesId;
    if (value.evidenceId !== null) payload.evidence_id = value.evidenceId;
    if (value.documentId !== null) payload.document_id = value.documentId;
    await sql.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, $2, 'container_event_recorded', $3::jsonb)`,
      [value.customerId, value.actor, JSON.stringify(payload)],
    );
    await sql.query("COMMIT");
    return { ok: true, eventId };
  } catch (error) {
    await sql.query("ROLLBACK");
    if (pgCode(error) === "23505") return { ok: false, message: "That event was already corrected." };
    if (pgCode(error) === "22007" || pgCode(error) === "22008") return { ok: false, message: "Enter a date." };
    throw error;
  }
}

export async function recordUrlEvidence(sql: Sql, input: UrlEvidenceInput): Promise<RecordResult & { evidenceId?: string }> {
  const customerId = input.customerId.trim();
  const tripId = input.tripId.trim();
  const actor = input.actor.trim();
  const url = input.url.trim();
  if (!UUID.test(customerId) || !UUID.test(tripId)) return { ok: false, message: "That trip was not found." };
  if (actor.length < 1 || actor.length > 120) return { ok: false, message: "Enter who recorded this." };
  if (!isHttpUrl(url)) return { ok: false, message: "Enter an http or https link." };
  if (!EVIDENCE_SOURCES.includes(input.source as EvidenceSource)) return { ok: false, message: "Choose a source." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.capturedOn)) return { ok: false, message: "Enter the date on the source." };
  try {
    await sql.query("BEGIN");
    const trip = await sql.query<{ id: string }>(
      `SELECT id FROM "ContainerTrip" WHERE id = $1 AND customer_id = $2 FOR UPDATE`,
      [tripId, customerId],
    );
    if (trip.rows[0] === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, message: "That trip was not found." };
    }
    const inserted = await sql.query<{ id: string }>(
      `INSERT INTO "Evidence" (customer_id, url, captured_at, source, entered_by)
       VALUES ($1, $2, $3::date, $4, $5)
       RETURNING id`,
      [customerId, url, input.capturedOn, input.source, actor],
    );
    const evidenceId = inserted.rows[0]?.id;
    if (evidenceId === undefined) throw new Error("The evidence was not stored.");
    await sql.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1, $2, 'evidence_recorded', $3::jsonb)`,
      [customerId, actor, JSON.stringify({ evidence_id: evidenceId })],
    );
    const link = await sql.query<{ id: string }>(
      `INSERT INTO "EvidenceTrip" (customer_id, evidence_id, trip_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (evidence_id, trip_id, customer_id) DO NOTHING
       RETURNING id`,
      [customerId, evidenceId, tripId],
    );
    if (link.rows[0] !== undefined) {
      await sql.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, $2, 'evidence_linked', $3::jsonb)`,
        [customerId, actor, JSON.stringify({ evidence_id: evidenceId, trip_id: tripId })],
      );
    }
    await sql.query("COMMIT");
    return { ok: true, eventId: evidenceId, evidenceId };
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

export async function loadCustomerTrips(customerId: string): Promise<TripSummary[]> {
  return withDatabase((sql) => readCustomerTrips(sql, customerId), []);
}

export async function loadTripPage(customerId: string, tripId: string): Promise<TripPage | null> {
  return withDatabase((sql) => readTripPage(sql, customerId, tripId), null);
}

export async function saveEvent(input: RecordEventInput): Promise<RecordResult> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return { ok: false, message: "The database is not configured." };
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await recordEvent(clientSql(client), input);
  } finally {
    await client.end();
  }
}

export async function saveUrlEvidence(input: UrlEvidenceInput): Promise<RecordResult> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return { ok: false, message: "The database is not configured." };
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const saved = await recordUrlEvidence(clientSql(client), input);
    if (!saved.ok) return saved;
    return { ok: true, eventId: saved.evidenceId ?? saved.eventId };
  } finally {
    await client.end();
  }
}

function parseEvent(input: RecordEventInput): { ok: true; value: RecordEventInput } | { ok: false; message: string } {
  const customerId = input.customerId.trim();
  const tripId = input.tripId.trim();
  const actor = input.actor.trim();
  const note = input.note.trim();
  if (!UUID.test(customerId) || !UUID.test(tripId)) return { ok: false, message: "That trip was not found." };
  if (!EVENT_TYPES.includes(input.eventType as EventType)) return { ok: false, message: "Choose an event type." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn)) return { ok: false, message: "Enter a date." };
  if (input.occurredTime !== null && input.occurredTime !== "" && !/^\d{2}:\d{2}(:\d{2})?$/.test(input.occurredTime)) {
    return { ok: false, message: "Enter a time as HH:MM." };
  }
  if (!VALUE_TYPES.includes(input.valueType as ValueType)) return { ok: false, message: "Choose how this date is known." };
  if (actor.length < 1 || actor.length > 120) return { ok: false, message: "Enter who recorded this." };
  if (note.length > 2000 || note.includes("\u0000")) return { ok: false, message: "Shorten the note." };
  const eventType = input.eventType as EventType;
  const valueType = input.valueType as ValueType;
  const sourceKind = input.sourceKind;
  if (sourceKind === "staff_note") {
    if (!STAFF_NOTE_VALUES.has(valueType)) return { ok: false, message: "A staff note can only be customer asserted or staff asserted." };
    if (ABSENCE.has(eventType)) return { ok: false, message: "A refused appointment or a terminal closure needs a document or a file." };
  } else if (sourceKind === "invoice_page") {
    if (input.documentId === null || !UUID.test(input.documentId)) return { ok: false, message: "Choose the invoice." };
    if (input.page === null || !Number.isInteger(input.page) || input.page < 1) {
      return { ok: false, message: "That page is not on the invoice." };
    }
  } else if (sourceKind === "evidence") {
    if (input.evidenceId === null || !UUID.test(input.evidenceId)) return { ok: false, message: "Choose the evidence." };
  } else {
    return { ok: false, message: "Choose a source." };
  }
  if (input.supersedesId !== null && !UUID.test(input.supersedesId)) return { ok: false, message: "That event was not found." };
  return {
    ok: true,
    value: {
      ...input,
      customerId,
      tripId,
      actor,
      note,
      occurredTime: input.occurredTime === null || input.occurredTime === "" ? null : input.occurredTime,
      documentId: sourceKind === "invoice_page" ? input.documentId : null,
      page: sourceKind === "invoice_page" ? input.page : null,
      evidenceId: sourceKind === "evidence" ? input.evidenceId : null,
      linkEvidence: sourceKind === "evidence" && input.linkEvidence,
    },
  };
}

function toEventView(row: EventRow, customerId: string, flagged: Set<string>): TripEventView {
  const eventType = row.event_type as EventType;
  const valueType = row.value_type as ValueType;
  let sourceLabel = "Staff note";
  let sourceHref: string | null = null;
  let external = false;
  if (row.source_kind === "invoice_page" && row.invoice_id !== null) {
    sourceLabel = `Invoice page ${row.page ?? ""}`.trim();
    sourceHref = `/review/${row.invoice_id}`;
  } else if (row.source_kind === "invoice_page") {
    sourceLabel = `Invoice page ${row.page ?? ""}`.trim();
  } else if (row.source_kind === "evidence" && row.evidence_id !== null) {
    sourceLabel = "Evidence";
    sourceHref = evidenceHref(customerId, row.evidence_id, row.evidence_url, row.storage_key);
    external = row.evidence_url !== null && row.storage_key === null;
  }
  return {
    id: row.id,
    eventType,
    label: EVENT_LABELS[eventType] ?? row.event_type,
    occurredOn: row.occurred_on,
    occurredTime: row.occurred_time,
    sourceKind: row.source_kind,
    sourceLabel,
    sourceHref,
    external,
    valueType,
    valueLabel: VALUE_LABELS[valueType] ?? row.value_type,
    enteredBy: row.entered_by,
    note: row.note,
    datesDiffer: flagged.has(row.event_type) && !row.superseded,
  };
}

function evidenceHref(customerId: string, evidenceId: string, url: string | null, storageKey: string | null): string | null {
  if (storageKey !== null) return `/api/evidence/${customerId}/${evidenceId}`;
  if (url !== null && isHttpUrl(url)) return url;
  return null;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function sortBillers(labels: string[]): string[] {
  return [...new Set(labels)].sort((left, right) => {
    if (left === "not chosen") return 1;
    if (right === "not chosen") return -1;
    return left.localeCompare(right);
  });
}

function clientSql(client: Client): Sql {
  return {
    query: async (text, values) => {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows };
    },
  };
}

async function withDatabase<T>(run: (sql: Sql) => Promise<T>, empty: T): Promise<T> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return empty;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run(clientSql(client));
  } finally {
    await client.end();
  }
}

function pgCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") return error.code;
  return null;
}
