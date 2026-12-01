import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ExtractionRecord, StoredPage } from "./process.js";
import type { SavedRead } from "./read.js";

export type ClaimedExtract = {
  kind: "extract";
  id: string;
  customerId: string;
  documentId: string;
  attempts: number;
  leaseToken: string;
  storageKey: string;
  sha256: string;
};

export type ClaimedReport = {
  kind: "report";
  id: string;
  customerId: string;
  attempts: number;
  leaseToken: string;
};

export type ClaimedRun = ClaimedExtract | ClaimedReport;

export async function claimNext(pool: Pool, leaseSeconds: number): Promise<ClaimedRun | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const token = randomUUID();
    const updated = await client.query<{
      id: string;
      customer_id: string;
      document_id: string | null;
      kind: string;
      attempts: number;
      lease_token: string;
    }>(
      `UPDATE "ProcessingRun" AS run
       SET attempts = run.attempts + 1,
           lease_token = $1::uuid,
           leased_at = now()
       WHERE run.id = (
         SELECT r.id
         FROM "ProcessingRun" r
         LEFT JOIN "Document" d ON d.id = r.document_id
         WHERE r.finished_at IS NULL
           AND r.attempts < 3
           AND (r.lease_token IS NULL OR r.leased_at < now() - make_interval(secs => $2::double precision))
           AND (
             (r.kind = 'extract' AND d.storage_key IS NOT NULL)
             OR r.kind = 'report'
           )
         ORDER BY r.started_at
         FOR UPDATE OF r SKIP LOCKED
         LIMIT 1
       )
       RETURNING run.id, run.customer_id, run.document_id, run.kind, run.attempts, run.lease_token`,
      [token, leaseSeconds],
    );
    const row = updated.rows[0];
    if (row === undefined) {
      await client.query("COMMIT");
      return null;
    }
    if (row.kind === "report") {
      await client.query("COMMIT");
      return {
        kind: "report",
        id: row.id,
        customerId: row.customer_id,
        attempts: row.attempts,
        leaseToken: row.lease_token,
      };
    }
    if (row.kind !== "extract" || row.document_id === null) {
      await client.query("ROLLBACK");
      return null;
    }
    const document = await client.query<{ storage_key: string | null; sha256: string }>(
      `SELECT storage_key, sha256 FROM "Document" WHERE id = $1`,
      [row.document_id],
    );
    const stored = document.rows[0];
    if (stored === undefined || stored.storage_key === null) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    return {
      kind: "extract",
      id: row.id,
      customerId: row.customer_id,
      documentId: row.document_id,
      attempts: row.attempts,
      leaseToken: row.lease_token,
      storageKey: stored.storage_key,
      sha256: stored.sha256,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function loadRunDocument(
  pool: Pool,
  runId: string,
): Promise<{ storageKey: string; sha256: string; customerId: string } | null> {
  const result = await pool.query<{ storage_key: string | null; sha256: string; customer_id: string }>(
    `SELECT d.storage_key, d.sha256, r.customer_id
     FROM "ProcessingRun" r
     JOIN "Document" d ON d.id = r.document_id
     WHERE r.id = $1::uuid`,
    [runId],
  );
  const row = result.rows[0];
  if (row === undefined || row.storage_key === null) return null;
  return { storageKey: row.storage_key, sha256: row.sha256, customerId: row.customer_id };
}

export const REREAD_PAUSED = "This document already has a read. Re-reading is paused until a later update.";

export async function requeueRun(pool: Pool, runId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query<{ kind: string; invoice_id: string | null }>(
      `SELECT kind, invoice_id FROM "ProcessingRun" WHERE id = $1::uuid FOR UPDATE`,
      [runId],
    );
    const row = locked.rows[0];
    if (row === undefined) {
      await client.query("ROLLBACK");
      return false;
    }
    if (row.kind === "extract" && row.invoice_id !== null && (await hasStoredExtraction(client, row.invoice_id))) {
      await client.query("ROLLBACK");
    } else {
      const updated = await client.query(
        `UPDATE "ProcessingRun"
         SET finished_at = NULL,
             attempts = 0,
             lease_token = NULL,
             leased_at = NULL,
             page_records = NULL
         WHERE id = $1::uuid`,
        [runId],
      );
      await client.query("COMMIT");
      return (updated.rowCount ?? 0) === 1;
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  throw new Error(REREAD_PAUSED);
}

export async function finishRun(
  pool: Pool,
  claimed: ClaimedExtract,
  input: {
    permanent: boolean;
    finish?: "ok" | "failed";
    pages: StoredPage[];
    read?: SavedRead;
    extraction?: ExtractionRecord;
    identityConflicts?: readonly { field: string; page: number; text: string }[];
    modelVersion: string | null;
    promptVersion: string | null;
    schemaVersion: string | null;
  },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query<{ invoice_id: string | null }>(
      `SELECT invoice_id FROM "ProcessingRun" WHERE id = $1::uuid AND lease_token = $2::uuid FOR UPDATE`,
      [claimed.id, claimed.leaseToken],
    );
    const row = locked.rows[0];
    if (row === undefined) throw new Error("The run lease was lost.");
    let invoiceId = row.invoice_id;
    let pages = input.pages;
    if (input.identityConflicts !== undefined && input.identityConflicts.length > 0) {
      for (const conflict of input.identityConflicts) {
        await client.query(
          `INSERT INTO "DocumentConflict" (customer_id, document_id, processing_run_id, field, page, value)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::int, $6)`,
          [claimed.customerId, claimed.documentId, claimed.id, conflict.field, conflict.page, conflict.text],
        );
      }
    }
    if (input.finish === "ok" && input.read !== undefined && invoiceId === null) {
      invoiceId = await insertRead(client, claimed, input.read, input.extraction);
    } else if (input.finish === "ok" && input.read !== undefined && invoiceId !== null) {
      if (await hasStoredExtraction(client, invoiceId)) {
        pages = [{ page: 1, status: "failed", reason: "reread_refused", ungrounded: [] }];
      }
    }
    const updated = await client.query(
      `UPDATE "ProcessingRun"
       SET finished_at = CASE WHEN $3::boolean THEN now() ELSE NULL END,
           lease_token = NULL,
           leased_at = NULL,
           page_records = $4::jsonb,
           model_version = $5,
           prompt_version = $6,
           schema_version = $7,
           invoice_id = $8::uuid
       WHERE id = $1::uuid AND lease_token = $2::uuid`,
      [
        claimed.id,
        claimed.leaseToken,
        input.permanent,
        JSON.stringify(pages),
        input.modelVersion,
        input.promptVersion,
        input.schemaVersion,
        invoiceId,
      ],
    );
    if ((updated.rowCount ?? 0) === 0) throw new Error("The run lease was lost.");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function insertRead(
  client: PoolClient,
  claimed: ClaimedExtract,
  read: SavedRead,
  extraction: ExtractionRecord | undefined,
): Promise<string> {
  const invoice = await client.query<{ id: string }>(
    `INSERT INTO "Invoice" (
       customer_id, document_id, invoice_number, billing_party, billed_party,
       currency, invoice_date, due_date, page_count, unresolved, extraction_record, element_conflicts
     )
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::date, $8::date, $9, $10::jsonb, $11::jsonb, $12::jsonb)
     RETURNING id`,
    [
      claimed.customerId,
      claimed.documentId,
      read.invoiceNumber,
      read.billingParty,
      read.billedParty,
      read.currency,
      read.invoiceDate,
      read.dueDate,
      read.pageCount,
      JSON.stringify(read.unresolved),
      extraction === undefined ? null : JSON.stringify(extraction),
      read.elementConflicts.length === 0 ? null : JSON.stringify(read.elementConflicts),
    ],
  );
  const invoiceId = invoice.rows[0]?.id;
  if (invoiceId === undefined) throw new Error("The invoice was not saved.");
  for (const element of read.elements) {
    await client.query(
      `INSERT INTO "ElementValue" (
         customer_id, invoice_id, element_key, state, text, value, page,
         region_x, region_y, region_w, region_h, grounded
       )
       VALUES (
         $1::uuid, $2::uuid, $3, $4, $5, $6, $7,
         $8::numeric, $9::numeric, $10::numeric, $11::numeric, $12
       )`,
      [
        claimed.customerId,
        invoiceId,
        element.key,
        element.state,
        element.text,
        element.value,
        element.page,
        element.region?.x ?? null,
        element.region?.y ?? null,
        element.region?.w ?? null,
        element.region?.h ?? null,
        element.grounded,
      ],
    );
  }
  for (const line of read.lines) {
    await client.query(
      `INSERT INTO "ChargeLine" (
         customer_id, invoice_id, line_id, container, charge,
         charged_from, charged_to, days, rate, amount, currency, grounded,
         container_page, from_page, to_page, days_page, rate_page, amount_page
       )
       VALUES (
         $1::uuid, $2::uuid, $3, $4, $5,
         $6::date, $7::date, $8, $9::numeric, $10::numeric, $11, $12,
         $13, $14, $15, $16, $17, $18
       )`,
      [
        claimed.customerId,
        invoiceId,
        line.lineId,
        line.container,
        line.charge,
        line.chargedFrom,
        line.chargedTo,
        line.days,
        line.rate,
        line.amount,
        line.currency,
        line.grounded,
        line.containerPage,
        line.fromPage,
        line.toPage,
        line.daysPage,
        line.ratePage,
        line.amountPage,
      ],
    );
  }
  return invoiceId;
}

/** A previous read already stored this invoice. H2a does not overwrite it. Re-reading is H4. */
async function hasStoredExtraction(client: PoolClient, invoiceId: string): Promise<boolean> {
  const found = await client.query(
    `SELECT 1
     FROM "Invoice" i
     WHERE i.id = $1::uuid
       AND (
         i.unresolved IS NOT NULL
         OR i.extraction_record IS NOT NULL
         OR EXISTS (SELECT 1 FROM "ElementValue" e WHERE e.invoice_id = i.id)
         OR EXISTS (SELECT 1 FROM "ChargeLine" l WHERE l.invoice_id = i.id)
       )`,
    [invoiceId],
  );
  return (found.rowCount ?? 0) > 0;
}
