import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { confirmEvidence, pgEvidenceDb, type EvidenceObjects } from "./evidence";
import { appDatabaseUrl, testDatabaseUrl } from "./db/guard";
import { seedApproval } from "./db/test-approval";
import { allowDdAppLogin, queryIgnoringDuplicateRole } from "./db/test-role";
import {
  datesDiffer,
  readCustomerTrips,
  readTripPage,
  recordEvent,
  recordUrlEvidence,
  type RecordEventInput,
  type Sql,
} from "./events";
import { checksumBase64 } from "./intake/limits";

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

let owner: Client;
let app: Client;

describe("container events", () => {
  beforeAll(async () => {
    const ownerUrl = eventsDatabaseUrl();
    await ensureDatabase(ownerUrl);
    await ensureAppRole(ownerUrl);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: webRoot,
      env: { ...process.env, DATABASE_URL: ownerUrl },
      stdio: "inherit",
    });
    owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await allowDdAppLogin(owner);
    app = new Client({ connectionString: appDatabaseUrl(ownerUrl) });
    await app.connect();
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE TABLE
      "InvoiceUnpaid", "InvoiceReissue", "ContainerEvent", "EvidenceTrip", "Evidence",
      "ChargeLineLink", "ChargeAllocation", "ContainerTrip", "Shipment",
      "FindingAuthorization", "PageAcknowledgement", "ElementConflictPick", "HeaderFieldEvent",
      "ReportExport", "Finding", "FindingStatus", "ProcessingRun",
      "ChargeLineVersion", "ChargeLineOrigin", "ElementValueVersion", "ElementValueOrigin",
      "ChargeLine", "ElementValue", "Invoice",
      "ContractTerm", "ContractVersion", "Contract", "Biller", "Document",
      "CaseLine", "Case", "Submission", "LedgerEntry", "FeeInvoice", "AuditEvent", "PortalUser",
      "CustomerConfigVersion", "FirmProfileVersion", "Customer" CASCADE`);
  });

  it("keeps two holds and two refused appointments, and does not flag them", async () => {
    const world = await seed();
    await recordEvent(sql(), note(world, { eventType: "hold_placed", occurredOn: "2020-03-01" }));
    await recordEvent(sql(), note(world, { eventType: "hold_placed", occurredOn: "2020-04-01" }));
    await recordEvent(sql(), invoice(world, { eventType: "appointment_refused", occurredOn: "2020-03-02" }));
    await recordEvent(sql(), invoice(world, { eventType: "appointment_refused", occurredOn: "2020-04-02" }));
    const page = await readTripPage(sql(), world.customerId, world.tripId);
    expect(page?.live.filter((event) => event.eventType === "hold_placed")).toHaveLength(2);
    expect(page?.live.filter((event) => event.eventType === "appointment_refused")).toHaveLength(2);
    expect(page?.live.every((event) => event.datesDiffer === false)).toBe(true);
    expect(
      datesDiffer([
        { eventType: "hold_placed", occurredOn: "2020-03-01", live: true },
        { eventType: "hold_placed", occurredOn: "2020-04-01", live: true },
        { eventType: "appointment_refused", occurredOn: "2020-03-02", live: true },
        { eventType: "terminal_closed", occurredOn: "2020-05-01", live: true },
      ]).size,
    ).toBe(0);
  });

  it("flags two live dates and ignores a superseded one", async () => {
    const world = await seed();
    const first = await recordEvent(sql(), note(world, { eventType: "available", occurredOn: "2020-03-01" }));
    if (!first.ok) throw new Error(first.message);
    await recordEvent(sql(), note(world, { eventType: "available", occurredOn: "2020-03-08" }));
    const flagged = await readTripPage(sql(), world.customerId, world.tripId);
    expect(flagged?.live.filter((event) => event.datesDiffer).map((event) => event.eventType)).toEqual([
      "available",
      "available",
    ]);
    const corrected = await recordEvent(
      sql(),
      note(world, { eventType: "gate_out", occurredOn: "2020-03-02", supersedesId: null }),
    );
    if (!corrected.ok) throw new Error(corrected.message);
    await recordEvent(sql(), note(world, { eventType: "gate_out", occurredOn: "2020-03-09", supersedesId: corrected.eventId }));
    const page = await readTripPage(sql(), world.customerId, world.tripId);
    expect(page?.live.filter((event) => event.eventType === "gate_out" && event.datesDiffer)).toEqual([]);
    expect(page?.history.some((event) => event.id === corrected.eventId)).toBe(true);
  });

  it("accepts a future last free day and refuses a future gate out", async () => {
    const world = await seed();
    const saved = await recordEvent(sql(), note(world, { eventType: "last_free_day", occurredOn: "2099-01-01" }));
    expect(saved.ok).toBe(true);
    await expect(
      app.query(
        `INSERT INTO "ContainerEvent" (
           customer_id, trip_id, event_type, occurred_on, source_kind, value_type, entered_by
         ) VALUES ($1, $2, 'gate_out', DATE '2099-01-02', 'staff_note', 'staff_asserted', 'Ada')`,
        [world.customerId, world.tripId],
      ),
    ).rejects.toThrow(/ContainerEvent_occurred_on_check/);
  });

  it("round-trips a date-only event without moving the day", async () => {
    const world = await seed();
    const saved = await recordEvent(sql(), note(world, { eventType: "discharged", occurredOn: "2020-06-15", occurredTime: "14:30" }));
    if (!saved.ok) throw new Error(saved.message);
    const row = await app.query<{ occurred_on: string; occurred_time: string | null }>(
      `SELECT occurred_on::text AS occurred_on, occurred_time::text AS occurred_time
       FROM "ContainerEvent" WHERE id = $1`,
      [saved.eventId],
    );
    expect(row.rows[0]).toMatchObject({ occurred_on: "2020-06-15" });
    expect(row.rows[0]?.occurred_time?.startsWith("14:30")).toBe(true);
    const blank = await recordEvent(sql(), note(world, { eventType: "gate_in", occurredOn: "2020-06-16", occurredTime: null }));
    if (!blank.ok) throw new Error(blank.message);
    const stored = await app.query<{ occurred_on: string; occurred_time: string | null }>(
      `SELECT occurred_on::text AS occurred_on, occurred_time::text AS occurred_time FROM "ContainerEvent" WHERE id = $1`,
      [blank.eventId],
    );
    expect(stored.rows[0]).toEqual({ occurred_on: "2020-06-16", occurred_time: null });
  });

  it("refuses evidence that is linked only to another trip", async () => {
    const world = await seed();
    const other = await addTrip(world.customerId, "MSCU2222222");
    const evidenceId = await fileEvidence(world.customerId, world.tripId);
    await expect(
      recordEvent(sql(), {
        ...note(other, { eventType: "gate_out", occurredOn: "2020-03-03" }),
        sourceKind: "evidence",
        evidenceId,
        linkEvidence: false,
        valueType: "customer_asserted",
      }),
    ).rejects.toThrow(/ContainerEvent_evidence_trip_fkey|evidence_trip/);
  });

  it("refuses an invoice page with no charges on the trip, and a page past the invoice", async () => {
    const world = await seed();
    const outsider = await documentOnly(world.customerId);
    const missing = await recordEvent(
      sql(),
      invoice(world, { eventType: "available", occurredOn: "2020-03-01", documentId: outsider, page: 1 }),
    );
    expect(missing).toEqual({ ok: false, message: "That invoice has no charges on this trip." });
    const high = await recordEvent(sql(), invoice(world, { eventType: "available", occurredOn: "2020-03-01", page: 9 }));
    expect(high).toEqual({ ok: false, message: "That page is not on the invoice." });
  });

  it("refuses verified URL evidence, a verified or extracted staff note, and a staff-note refusal", async () => {
    const world = await seed();
    const linked = await recordUrlEvidence(sql(), {
      customerId: world.customerId,
      tripId: world.tripId,
      url: "https://terminal.example/notice/secret-path",
      capturedOn: "2020-03-01",
      source: "terminal_advisory",
      actor: "Ada",
    });
    if (!linked.ok) throw new Error(linked.message);
    await expect(
      app.query(
        `INSERT INTO "ContainerEvent" (
           customer_id, trip_id, event_type, occurred_on, source_kind, evidence_id, value_type, entered_by
         ) VALUES ($1, $2, 'available', DATE '2020-03-01', 'evidence', $3, 'verified', 'Ada')`,
        [world.customerId, world.tripId, linked.evidenceId],
      ),
    ).rejects.toThrow(/verified event needs a stored file/);
    await expect(rawNote(world, "verified")).rejects.toThrow(/verified event needs a stored file/);
    await expect(rawNote(world, "extracted")).rejects.toThrow(/ContainerEvent_source_shape_check/);
    await expect(
      app.query(
        `INSERT INTO "ContainerEvent" (
           customer_id, trip_id, event_type, occurred_on, source_kind, value_type, entered_by
         ) VALUES ($1, $2, 'appointment_refused', DATE '2020-03-01', 'staff_note', 'staff_asserted', 'Ada')`,
        [world.customerId, world.tripId],
      ),
    ).rejects.toThrow(/ContainerEvent_absence_proof_check/);
    const fileId = await fileEvidence(world.customerId, world.tripId);
    const verified = await recordEvent(sql(), {
      ...note(world, { eventType: "available", occurredOn: "2020-03-04" }),
      sourceKind: "evidence",
      evidenceId: fileId,
      linkEvidence: false,
      valueType: "verified",
    });
    expect(verified.ok).toBe(true);
  });

  it("refuses a correction across trips or types, a self correction, and a second successor", async () => {
    const world = await seed();
    const other = await addTrip(world.customerId, "MSCU3333333");
    const saved = await recordEvent(sql(), note(world, { eventType: "discharged", occurredOn: "2020-03-01" }));
    if (!saved.ok) throw new Error(saved.message);
    await expect(
      app.query(
        `INSERT INTO "ContainerEvent" (
           customer_id, trip_id, event_type, occurred_on, source_kind, value_type, entered_by, supersedes_id
         ) VALUES ($1, $2, 'discharged', DATE '2020-03-02', 'staff_note', 'staff_asserted', 'Ada', $3)`,
        [world.customerId, other.tripId, saved.eventId],
      ),
    ).rejects.toThrow(/same customer, trip, and event type/);
    await expect(
      app.query(
        `INSERT INTO "ContainerEvent" (
           customer_id, trip_id, event_type, occurred_on, source_kind, value_type, entered_by, supersedes_id
         ) VALUES ($1, $2, 'gate_out', DATE '2020-03-02', 'staff_note', 'staff_asserted', 'Ada', $3)`,
        [world.customerId, world.tripId, saved.eventId],
      ),
    ).rejects.toThrow(/same customer, trip, and event type/);
    const self = randomUUID();
    await expect(
      app.query(
        `INSERT INTO "ContainerEvent" (
           id, customer_id, trip_id, event_type, occurred_on, source_kind, value_type, entered_by, supersedes_id
         ) VALUES ($1, $2, $3, 'discharged', DATE '2020-03-02', 'staff_note', 'staff_asserted', 'Ada', $1)`,
        [self, world.customerId, world.tripId],
      ),
    ).rejects.toThrow(/cannot correct itself/);
    const left = new Client({ connectionString: appDatabaseUrl(eventsDatabaseUrl()) });
    const right = new Client({ connectionString: appDatabaseUrl(eventsDatabaseUrl()) });
    await left.connect();
    await right.connect();
    try {
      const results = await Promise.allSettled([
        recordEvent(clientSql(left), note(world, { eventType: "discharged", occurredOn: "2020-03-05", supersedesId: saved.eventId })),
        recordEvent(clientSql(right), note(world, { eventType: "discharged", occurredOn: "2020-03-06", supersedesId: saved.eventId })),
      ]);
      const won = results.filter((result) => result.status === "fulfilled" && result.value.ok);
      expect(won).toHaveLength(1);
      const successors = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "ContainerEvent" WHERE supersedes_id = $1`,
        [saved.eventId],
      );
      expect(successors.rows[0]?.n).toBe(1);
    } finally {
      await left.end();
      await right.end();
    }
  });

  it("refuses updates and deletes for dd_app, and the guard refuses the owner", async () => {
    const world = await seed();
    const saved = await recordEvent(sql(), note(world, { eventType: "available", occurredOn: "2020-03-01" }));
    if (!saved.ok) throw new Error(saved.message);
    await fileEvidence(world.customerId, world.tripId);
    await expect(app.query(`UPDATE "ContainerEvent" SET note = 'x' WHERE id = $1`, [saved.eventId])).rejects.toThrow(/permission denied/);
    await expect(app.query(`DELETE FROM "ContainerEvent" WHERE id = $1`, [saved.eventId])).rejects.toThrow(/permission denied/);
    await expect(app.query(`UPDATE "Evidence" SET source = 'other'`)).rejects.toThrow(/permission denied/);
    await expect(app.query(`DELETE FROM "EvidenceTrip"`)).rejects.toThrow(/permission denied/);
    await expect(owner.query(`UPDATE "ContainerEvent" SET note = 'x' WHERE id = $1`, [saved.eventId])).rejects.toThrow(
      /cannot be edited/,
    );
    await expect(owner.query(`DELETE FROM "Evidence"`)).rejects.toThrow(/cannot be edited/);
  });

  it("hides another customer's trip, document, and evidence", async () => {
    const first = await seed();
    const second = await seed();
    expect(await readTripPage(sql(), second.customerId, first.tripId)).toBeNull();
    const evidenceId = await fileEvidence(first.customerId, first.tripId);
    await expect(
      app.query(
        `INSERT INTO "EvidenceTrip" (customer_id, evidence_id, trip_id) VALUES ($1, $2, $3)`,
        [second.customerId, evidenceId, second.tripId],
      ),
    ).rejects.toThrow(/EvidenceTrip_evidence_id_customer_id_fkey|foreign key/);
    await expect(
      app.query(
        `INSERT INTO "ContainerEvent" (
           customer_id, trip_id, event_type, occurred_on, source_kind, document_id, page, value_type, entered_by
         ) VALUES ($1, $2, 'available', DATE '2020-03-01', 'invoice_page', $3, 1, 'extracted', 'Ada')`,
        [second.customerId, second.tripId, first.documentId],
      ),
    ).rejects.toThrow(/ContainerEvent_document_id_customer_id_fkey|foreign key/);
  });

  it("shows both billers, and not chosen when the invoice has none", async () => {
    const world = await seed({ party: "cobalt_line" });
    await addLine(world, { party: "northbay_line", invoiceNumber: "SYN-2" });
    const both = await readCustomerTrips(sql(), world.customerId);
    expect(both[0]?.billers).toEqual(["cobalt_line", "northbay_line"]);
    const open = await seed();
    await addLine(open, { party: null, invoiceNumber: "SYN-3" });
    const trips = await readCustomerTrips(sql(), open.customerId);
    expect(trips[0]?.billers).toContain("not chosen");
    const page = await readTripPage(sql(), world.customerId, world.tripId);
    expect(new Set(page?.lines.map((line) => line.match))).toEqual(new Set(["confirmed", "suggested"]));
  });

  it("rolls back the event when the audit insert fails, and stores ids only", async () => {
    const world = await seed();
    await owner.query(`
      CREATE OR REPLACE FUNCTION fail_event_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'container_event_recorded' THEN
          RAISE EXCEPTION 'audit failed';
        END IF;
        RETURN NEW;
      END;
      $$`);
    await owner.query(`
      CREATE TRIGGER fail_event_audit
      BEFORE INSERT ON "AuditEvent"
      FOR EACH ROW EXECUTE FUNCTION fail_event_audit()`);
    try {
      await expect(
        recordEvent(sql(), note(world, { eventType: "available", occurredOn: "2020-05-06", note: "SECRET-NOTE-99" })),
      ).rejects.toThrow(/audit failed/);
      const left = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM "ContainerEvent"`);
      expect(left.rows[0]?.n).toBe(0);
    } finally {
      await owner.query(`DROP TRIGGER IF EXISTS fail_event_audit ON "AuditEvent"`);
      await owner.query(`DROP FUNCTION IF EXISTS fail_event_audit()`);
    }
    const saved = await recordEvent(sql(), note(world, { eventType: "available", occurredOn: "2020-05-06", note: "SECRET-NOTE-99" }));
    if (!saved.ok) throw new Error(saved.message);
    const url = await recordUrlEvidence(sql(), {
      customerId: world.customerId,
      tripId: world.tripId,
      url: "https://terminal.example/notice/secret-path",
      capturedOn: "2020-05-06",
      source: "email",
      actor: "Ada",
    });
    if (!url.ok) throw new Error(url.message);
    const audit = await owner.query<{ payload: string }>(`SELECT payload::text AS payload FROM "AuditEvent"`);
    const text = audit.rows.map((row) => row.payload).join("\n");
    expect(text).toContain(saved.eventId);
    expect(text).toContain(world.tripId);
    expect(text).not.toContain("SECRET-NOTE-99");
    expect(text).not.toContain("2020-05-06");
    expect(text).not.toContain("secret-path");
    expect(text).not.toContain("terminal.example");
  });

  it("stores one evidence row for two concurrent confirms and keeps the key per customer", async () => {
    const world = await seed();
    const sha = createHash("sha256").update(`file-${world.customerId}`).digest("hex");
    const objects = readyObjects(sha);
    const uploadId = randomUUID();
    const left = new Client({ connectionString: appDatabaseUrl(eventsDatabaseUrl()) });
    const right = new Client({ connectionString: appDatabaseUrl(eventsDatabaseUrl()) });
    await left.connect();
    await right.connect();
    try {
      const results = await Promise.all([
        confirmEvidence({
          tripId: world.tripId,
          customerId: world.customerId,
          uploadId,
          sha256: sha,
          byteSize: PDF.byteLength,
          contentType: "application/pdf",
          capturedOn: "2020-03-01",
          source: "gate_receipt",
          actor: "Ada",
          objects,
          db: pgEvidenceDb(left),
        }),
        confirmEvidence({
          tripId: world.tripId,
          customerId: world.customerId,
          uploadId,
          sha256: sha,
          byteSize: PDF.byteLength,
          contentType: "application/pdf",
          capturedOn: "2020-03-01",
          source: "gate_receipt",
          actor: "Bea",
          objects,
          db: pgEvidenceDb(right),
        }),
      ]);
      expect(results.every((result) => result.kind === "stored")).toBe(true);
      const rows = await owner.query<{ n: number; storage_key: string }>(
        `SELECT count(*)::int AS n, min(storage_key) AS storage_key FROM "Evidence" WHERE customer_id = $1`,
        [world.customerId],
      );
      expect(rows.rows[0]?.n).toBe(1);
      expect(rows.rows[0]?.storage_key).toBe(`evidence/${world.customerId}/${sha}.pdf`);
    } finally {
      await left.end();
      await right.end();
    }
  });
});

function sql(): Sql {
  return clientSql(app);
}

function clientSql(client: Client): Sql {
  return {
    query: async (text, values) => {
      const result = await client.query(text, values === undefined ? undefined : [...values]);
      return { rows: result.rows };
    },
  };
}

function note(
  world: { customerId: string; tripId: string },
  over: Partial<RecordEventInput> & { eventType: string; occurredOn: string },
): RecordEventInput {
  return {
    customerId: world.customerId,
    tripId: world.tripId,
    eventType: over.eventType,
    occurredOn: over.occurredOn,
    occurredTime: over.occurredTime ?? null,
    sourceKind: over.sourceKind ?? "staff_note",
    documentId: over.documentId ?? null,
    page: over.page ?? null,
    evidenceId: over.evidenceId ?? null,
    linkEvidence: over.linkEvidence ?? false,
    valueType: over.valueType ?? "staff_asserted",
    note: over.note ?? "",
    supersedesId: over.supersedesId ?? null,
    actor: "Ada",
  };
}

function invoice(
  world: { customerId: string; tripId: string; documentId: string },
  over: Partial<RecordEventInput> & { eventType: string; occurredOn: string },
): RecordEventInput {
  return note(world, {
    ...over,
    sourceKind: "invoice_page",
    documentId: over.documentId ?? world.documentId,
    page: over.page ?? 1,
    valueType: over.valueType ?? "extracted",
  });
}

function rawNote(world: { customerId: string; tripId: string }, valueType: string) {
  return app.query(
    `INSERT INTO "ContainerEvent" (
       customer_id, trip_id, event_type, occurred_on, source_kind, value_type, entered_by
     ) VALUES ($1, $2, 'available', DATE '2020-03-01', 'staff_note', $3, 'Ada')`,
    [world.customerId, world.tripId, valueType],
  );
}

async function seed(input: { party?: string } = {}): Promise<{
  customerId: string;
  tripId: string;
  documentId: string;
  invoiceId: string;
}> {
  const customerId = await insertCustomer();
  const party = input.party ?? "sample_line";
  const billerId = await insertBiller(customerId, party);
  const documentId = await insertDocument(customerId, `doc-${customerId}`);
  const invoiceId = await insertInvoice(customerId, documentId, billerId, "SYN-1", 2);
  const tripId = await insertTrip(customerId, invoiceId, "MSCU1234566", "BL1");
  await insertLine(customerId, invoiceId, tripId, "ln_1", "suggested");
  await insertLine(customerId, invoiceId, tripId, "ln_2", "confirmed");
  return { customerId, tripId, documentId, invoiceId };
}

async function addTrip(customerId: string, container: string): Promise<{ customerId: string; tripId: string; documentId: string }> {
  const documentId = await insertDocument(customerId, `doc-${container}`);
  const invoiceId = await insertInvoice(customerId, documentId, null, container, 1);
  const tripId = await insertTrip(customerId, invoiceId, container, null);
  await insertLine(customerId, invoiceId, tripId, "ln_a", "suggested");
  return { customerId, tripId, documentId };
}

async function addLine(
  world: { customerId: string; tripId: string },
  input: { party: string | null; invoiceNumber: string },
): Promise<void> {
  const billerId = input.party === null ? null : await insertBiller(world.customerId, input.party);
  const documentId = await insertDocument(world.customerId, input.invoiceNumber);
  const invoiceId = await insertInvoice(world.customerId, documentId, billerId, input.invoiceNumber, 1);
  await insertLine(world.customerId, invoiceId, world.tripId, input.invoiceNumber, "suggested");
}

async function documentOnly(customerId: string): Promise<string> {
  const documentId = await insertDocument(customerId, `loose-${customerId}`);
  await insertInvoice(customerId, documentId, null, "LOOSE", 2);
  return documentId;
}

async function fileEvidence(customerId: string, tripId: string): Promise<string> {
  const sha = createHash("sha256").update(`evidence-${customerId}-${tripId}-${randomUUID()}`).digest("hex");
  const key = `evidence/${customerId}/${sha}.pdf`;
  const inserted = await app.query<{ id: string }>(
    `INSERT INTO "Evidence" (
       customer_id, sha256, byte_size, storage_key, content_type, captured_at, source, entered_by
     ) VALUES ($1, $2, 8, $3, 'application/pdf', DATE '2020-03-01', 'gate_receipt', 'Ada')
     RETURNING id`,
    [customerId, sha, key],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("no evidence");
  await app.query(`INSERT INTO "EvidenceTrip" (customer_id, evidence_id, trip_id) VALUES ($1, $2, $3)`, [
    customerId,
    id,
    tripId,
  ]);
  return id;
}

async function insertCustomer(): Promise<string> {
  const configId = `events_${randomUUID().slice(0, 8)}`;
  const inserted = await owner.query<{ id: string }>(
    `INSERT INTO "Customer" (config_id, display_name) VALUES ($1, $2) RETURNING id`,
    [configId, configId],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("no customer");
  return id;
}

async function insertBiller(customerId: string, party: string): Promise<string> {
  const inserted = await app.query<{ id: string }>(
    `INSERT INTO "Biller" (customer_id, party_id, kind) VALUES ($1, $2, 'ocean_carrier') RETURNING id`,
    [customerId, party],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("no biller");
  return id;
}

async function insertDocument(customerId: string, label: string): Promise<string> {
  const sha = createHash("sha256").update(label).digest("hex");
  const inserted = await app.query<{ id: string }>(
    `INSERT INTO "Document" (customer_id, sha256, byte_size) VALUES ($1, $2, 8) RETURNING id`,
    [customerId, sha],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("no document");
  return id;
}

async function insertInvoice(
  customerId: string,
  documentId: string,
  billerId: string | null,
  invoiceNumber: string,
  pageCount: number,
): Promise<string> {
  const inserted = await owner.query<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party, currency, page_count, biller_id
     ) VALUES ($1, $2, $3, 'Printed Name', 'Harbor', 'USD', $4, $5)
     RETURNING id`,
    [customerId, documentId, invoiceNumber, pageCount, billerId],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("no invoice");
  return id;
}

async function insertTrip(customerId: string, invoiceId: string, container: string, bl: string | null): Promise<string> {
  const shipment = await app.query<{ id: string }>(
    `INSERT INTO "Shipment" (customer_id, source_invoice_id, bl_number) VALUES ($1, $2, $3) RETURNING id`,
    [customerId, invoiceId, bl],
  );
  const shipmentId = shipment.rows[0]?.id;
  if (shipmentId === undefined) throw new Error("no shipment");
  const trip = await app.query<{ id: string }>(
    `INSERT INTO "ContainerTrip" (customer_id, shipment_id, container) VALUES ($1, $2, $3) RETURNING id`,
    [customerId, shipmentId, container],
  );
  const id = trip.rows[0]?.id;
  if (id === undefined) throw new Error("no trip");
  return id;
}

async function insertLine(
  customerId: string,
  invoiceId: string,
  tripId: string,
  lineId: string,
  match: "suggested" | "confirmed",
): Promise<void> {
  const line = await owner.query<{ id: string }>(
    `INSERT INTO "ChargeLine" (
       customer_id, invoice_id, line_id, container, charge, charged_from, charged_to, days, rate, amount, currency
     ) VALUES ($1, $2, $3, 'MSCU1234566', 'demurrage', DATE '2020-03-01', DATE '2020-03-08', 8, 100, 800, 'USD')
     RETURNING id`,
    [customerId, invoiceId, lineId],
  );
  const id = line.rows[0]?.id;
  if (id === undefined) throw new Error("no line");
  if (match === "confirmed") {
    // A confirmed link exists only with a staff decision in effect on an approved invoice (link_charge_line),
    // for a valid container number (the fixture used MSCU1234567, which fails the ISO 6346 check digit).
    // This fixture's invoice is seeded without a review, so it is approved and the decision is written as the
    // owner, the way link_charge_line would write them. dd_app can no longer insert a confirmed row itself.
    const sha = await owner.query<{ sha256: string }>(
      `SELECT d.sha256 FROM "Invoice" i JOIN "Document" d ON d.id = i.document_id WHERE i.id = $1`,
      [invoiceId],
    );
    await seedApproval(owner, customerId, { document_hash: sha.rows[0]?.sha256, invoice_id: invoiceId, outcome: "approved", review_policy: "review-v1" });
    const allocation = await owner.query<{ id: string }>(
      `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, match, confirmed_by, confirmed_at)
       VALUES ($1, $2, $3, 'confirmed', 'Ada', now()) RETURNING id`,
      [customerId, id, tripId],
    );
    const event = await owner.query<{ id: string }>(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, 'Ada', 'charge_line_link', '{}'::jsonb) RETURNING id`,
      [customerId],
    );
    await owner.query(
      `INSERT INTO "ChargeLineLink" (customer_id, charge_line_id, invoice_id, kind, trip_id, allocation_id, container_key,
         line_revision, invoice_revision, reason, assessment, decided_by_sub, decided_by_name, decided_event_id)
       SELECT $1, l.id, l.invoice_id, 'trip', $3, $4, 'MSCU1234566', l.since_revision, i.review_revision,
              'Seeded link.', '{}'::jsonb, 'sub-ada', 'Ada', $5
       FROM "ChargeLine" l JOIN "Invoice" i ON i.id = l.invoice_id WHERE l.id = $2`,
      [customerId, id, tripId, allocation.rows[0]?.id, event.rows[0]?.id],
    );
    return;
  }
  await app.query(
    `INSERT INTO "ChargeAllocation" (customer_id, charge_line_id, trip_id, match) VALUES ($1, $2, $3, 'suggested')`,
    [customerId, id, tripId],
  );
}

function readyObjects(sha: string): EvidenceObjects {
  const checksum = checksumBase64(sha);
  return {
    async head() {
      return { etag: '"src"', contentLength: PDF.byteLength, checksumSha256Base64: checksum };
    },
    async readPrefix() {
      return PDF;
    },
    async copyIfAbsent() {
      return "copied";
    },
  };
}

function eventsDatabaseUrl(): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = "/dd_events_test";
  return url.toString();
}

async function ensureAppRole(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'dd_app'");
    if ((existing.rowCount ?? 0) > 0) return;
    await queryIgnoringDuplicateRole(client, fs.readFileSync(path.join(webRoot, "prisma/create-app-role.sql"), "utf8"));
  } finally {
    await client.end();
  }
}

async function ensureDatabase(url: string): Promise<void> {
  const name = new URL(url).pathname.replace(/^\//, "");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
}
