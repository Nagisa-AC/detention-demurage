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
  /** The S3 VersionId to read. Set only for a sample audit file, which is read at its exact kept version. */
  storageVersion: string | null;
  sha256: string;
  /** The original invoice when this run is a re-read. Null for a normal upload. */
  rereadOf: string | null;
};

export type ClaimedReport = {
  kind: "report";
  id: string;
  customerId: string;
  attempts: number;
  leaseToken: string;
};

export type ClaimedRun = ClaimedExtract | ClaimedReport;

export type WorkClass = "normal" | "reread";

/**
 * Claims the next run, alternating re-reads and normal work (uploads and reports) when both wait.
 * When only one kind waits, it runs back to back, so neither queue starves the other.
 */
export function alternatingClaim(pool: Pool, leaseSeconds: number): () => Promise<ClaimedRun | null> {
  let prefer: WorkClass = "normal";
  return async () => {
    const claimed = await claimNext(pool, leaseSeconds, prefer);
    if (claimed !== null) prefer = claimed.kind === "extract" && claimed.rereadOf !== null ? "normal" : "reread";
    return claimed;
  };
}

export async function claimNext(pool: Pool, leaseSeconds: number, prefer: WorkClass = "normal"): Promise<ClaimedRun | null> {
  // A re-read whose final attempt crashed is moved to a visible failed state, never left pending.
  await pool.query(`SELECT fail_abandoned_rereads($1::double precision)`, [leaseSeconds]);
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
      reread_of: string | null;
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
           -- An expired sample audit prospect is never worked on again (its writes are refused anyway).
           AND sample_prospect_state(r.customer_id) IS DISTINCT FROM 'expired'
         ORDER BY (EXISTS (SELECT 1 FROM "InvoiceReread" rr WHERE rr.run_id = r.id) = ($3::text = 'reread')) DESC,
                  r.started_at
         FOR UPDATE OF r SKIP LOCKED
         LIMIT 1
       )
       RETURNING run.id, run.customer_id, run.document_id, run.kind, run.attempts, run.lease_token,
                 (SELECT rr.invoice_id FROM "InvoiceReread" rr WHERE rr.run_id = run.id) AS reread_of`,
      [token, leaseSeconds, prefer],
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
    const document = await client.query<{ storage_key: string | null; storage_version: string | null; sha256: string }>(
      `SELECT storage_key, storage_version, sha256 FROM "Document" WHERE id = $1`,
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
      storageVersion: stored.storage_version,
      sha256: stored.sha256,
      rereadOf: row.reread_of,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * False for an expired sample audit prospect, read on the wall clock (sample_prospect_state uses
 * clock_timestamp()), and for a customer id that no longer exists (a prospect the sample purge deleted).
 * Customers, converted customers and active prospects are live, as the claim query has it.
 */
export async function runCustomerLive(pool: Pool, customerId: string): Promise<boolean> {
  const result = await pool.query<{ live: boolean | null }>(
    // Live only for a known state that is not expired. A prospect the purge deleted reads NULL: not live.
    `SELECT sample_prospect_state($1::uuid) IN ('active', 'converted', 'customer') AS live`,
    [customerId],
  );
  return result.rows[0]?.live === true;
}

export async function loadRunDocument(
  pool: Pool,
  runId: string,
): Promise<{ storageKey: string; storageVersion: string | null; sha256: string; customerId: string; expired: boolean } | null> {
  const result = await pool.query<{
    storage_key: string | null;
    storage_version: string | null;
    sha256: string;
    customer_id: string;
    expired: boolean | null;
  }>(
    `SELECT d.storage_key, d.storage_version, d.sha256, r.customer_id,
            sample_prospect_state(r.customer_id) = 'expired' AS expired
     FROM "ProcessingRun" r
     JOIN "Document" d ON d.id = r.document_id
     WHERE r.id = $1::uuid`,
    [runId],
  );
  const row = result.rows[0];
  if (row === undefined || row.storage_key === null) return null;
  return {
    storageKey: row.storage_key,
    storageVersion: row.storage_version,
    sha256: row.sha256,
    customerId: row.customer_id,
    // An expired sample audit's document is never fetched again, not even to diagnose a run.
    expired: row.expired === true,
  };
}

export const REREAD_PAUSED = "This document already has a read. Re-reading is paused until a later update.";

export const REREAD_RUN = "This run is a re-read. Queue a new one with pnpm dd reread instead.";

export async function requeueRun(pool: Pool, runId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query<{ kind: string; invoice_id: string | null; reread: boolean }>(
      `SELECT kind, invoice_id, EXISTS (SELECT 1 FROM "InvoiceReread" rr WHERE rr.run_id = r.id) AS reread
       FROM "ProcessingRun" r WHERE id = $1::uuid FOR UPDATE`,
      [runId],
    );
    const row = locked.rows[0];
    if (row === undefined) {
      await client.query("ROLLBACK");
      return false;
    }
    if (row.reread) {
      await client.query("ROLLBACK");
      throw new Error(REREAD_RUN);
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
    const reread = claimed.rereadOf !== null;
    if (reread) {
      // Customer, original invoice, then this run under its lease token.
      const lock = await client.query<{ ok: boolean }>(`SELECT reread_claim_lock($1::uuid, $2::uuid) AS ok`, [
        claimed.id,
        claimed.leaseToken,
      ]);
      if (lock.rows[0]?.ok !== true) throw new Error("The run lease was lost.");
    }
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
    let rereadFailure: string | null = null;
    if (reread && input.finish === "ok" && input.read !== undefined) {
      // One database operation checks the original, stores the new read, links it and finishes the run.
      await client.query(`SELECT complete_reread($1::uuid, $2::uuid, $3::jsonb, $4::jsonb, $5, $6, $7)`, [
        claimed.id,
        claimed.leaseToken,
        JSON.stringify(extractionPayload(claimed, input.read, input.extraction)),
        JSON.stringify(pages),
        input.modelVersion,
        input.promptVersion,
        input.schemaVersion,
      ]);
      await client.query("COMMIT");
      return;
    } else if (reread && input.permanent) {
      rereadFailure = rereadReason(input);
    } else if (input.finish === "ok" && input.read !== undefined && invoiceId === null) {
      invoiceId = await insertRead(client, claimed, input.read, input.extraction);
    } else if (input.finish === "ok" && input.read !== undefined && invoiceId !== null) {
      if (await hasStoredExtraction(client, invoiceId)) {
        pages = [{ page: 1, status: "failed", reason: "reread_refused", ungrounded: [] }];
      }
    }
    if (rereadFailure !== null) {
      // Before the run's lease is cleared: fail_reread checks the same lease token.
      await client.query(`SELECT fail_reread($1::uuid, $2::uuid, $3)`, [claimed.id, claimed.leaseToken, rereadFailure]);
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

/** A short code for why a re-read ended without a replacement. Never page text or an error message. */
function rereadReason(input: { pages: readonly StoredPage[]; finish?: "ok" | "failed" }): string {
  const failed = input.pages.find((page) => page.status !== "ok");
  const reason = failed?.status === "no_text_layer" ? "no_text_layer" : failed?.reason;
  if (reason !== null && reason !== undefined && /^[A-Za-z0-9_. -]{1,64}$/.test(reason)) return reason;
  return input.finish === "ok" ? "no_read" : "failed";
}

async function insertRead(
  client: PoolClient,
  claimed: ClaimedExtract,
  read: SavedRead,
  extraction: ExtractionRecord | undefined,
): Promise<string> {
  const invoice = await client.query<{ id: string }>(`SELECT store_extraction($1::jsonb) AS id`, [
    JSON.stringify(extractionPayload(claimed, read, extraction)),
  ]);
  const invoiceId = invoice.rows[0]?.id;
  if (invoiceId === undefined) throw new Error("The invoice was not saved.");
  return invoiceId;
}

/** The store_extraction payload for one read. complete_reread replaces customer_id and document_id with the re-read's own. */
function extractionPayload(claimed: ClaimedExtract, read: SavedRead, extraction: ExtractionRecord | undefined) {
  return {
    customer_id: claimed.customerId,
    document_id: claimed.documentId,
    invoice_number: read.invoiceNumber,
    billing_party: read.billingParty,
    billed_party: read.billedParty,
    currency: read.currency,
    invoice_date: read.invoiceDate,
    due_date: read.dueDate,
    page_count: read.pageCount,
    unresolved: read.unresolved,
    extraction_record: extraction ?? null,
    element_conflicts: read.elementConflicts,
    header_fields: read.headerFields,
    elements: read.elements.map((element) => ({
      key: element.key,
      state: element.state,
      text: element.text ?? null,
      value: element.value ?? null,
      page: element.page,
      grounded: element.grounded,
      region_x: element.region?.x ?? null,
      region_y: element.region?.y ?? null,
      region_w: element.region?.w ?? null,
      region_h: element.region?.h ?? null,
    })),
    lines: read.lines.map((line) => ({
      line_id: line.lineId,
      container: line.container,
      charge: line.charge,
      charged_from: line.chargedFrom,
      charged_to: line.chargedTo,
      days: line.days,
      rate: line.rate,
      amount: line.amount,
      currency: line.currency,
      grounded: line.grounded,
      container_page: line.containerPage,
      charge_page: line.chargePage,
      from_page: line.fromPage,
      to_page: line.toPage,
      days_page: line.daysPage,
      rate_page: line.ratePage,
      amount_page: line.amountPage,
      field_grounded: line.fieldGrounded,
      occurrence_ids: line.occurrenceIds,
      predecessor_line_ids: line.predecessorLineIds,
    })),
  };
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
