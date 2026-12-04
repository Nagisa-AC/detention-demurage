import { createHash, randomUUID } from "node:crypto";
import { trailerEncrypts, type RealPdfLimits } from "dd-core";
import type { Pool } from "pg";

/**
 * Customer portal uploads. The portal checked the file before queueing it; the worker does not trust that.
 * It reads the upload, checks the size and the %PDF- header again, then does what staff intake confirm does:
 * copy onto documents/<customer>/<sha256>.pdf and write the Document, the extract ProcessingRun and the
 * upload_received AuditEvent. The extract run is then claimed and read exactly like a staff upload.
 */
export type ClaimedUpload = {
  id: string;
  customerId: string;
  portalUserId: string;
  storageKey: string;
  byteSize: number;
  attempts: number;
  leaseToken: string;
};

export type UploadObjects = {
  /** The whole object, or null when it is not there. */
  get(key: string): Promise<Uint8Array | null>;
  copy(sourceKey: string, destKey: string): Promise<void>;
};

export type IntakeOutcome = "idle" | "accepted" | "duplicate" | "rejected" | "retry";

type Refusal = "missing" | "checksum" | "too_large" | "malformed" | "encrypted" | "not_synthetic" | "copy";

const MAX_ATTEMPTS = 3;

export async function claimPortalUpload(pool: Pool, leaseSeconds: number): Promise<ClaimedUpload | null> {
  const token = randomUUID();
  const result = await pool.query<{
    id: string;
    customer_id: string;
    portal_user_id: string;
    storage_key: string;
    byte_size: number;
    attempts: number;
    lease_token: string;
  }>(
    `UPDATE "PortalUpload" AS upload
     SET attempts = upload.attempts + 1, lease_token = $1::uuid, leased_at = now()
     WHERE upload.id = (
       SELECT u.id FROM "PortalUpload" u
       WHERE u.state = 'queued'
         AND u.attempts < ${MAX_ATTEMPTS}
         AND (u.lease_token IS NULL OR u.leased_at < now() - make_interval(secs => $2::double precision))
       ORDER BY u.created_at
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     RETURNING upload.id, upload.customer_id, upload.portal_user_id, upload.storage_key, upload.byte_size,
               upload.attempts, upload.lease_token`,
    [token, leaseSeconds],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    customerId: row.customer_id,
    portalUserId: row.portal_user_id,
    storageKey: row.storage_key,
    byteSize: row.byte_size,
    attempts: row.attempts,
    leaseToken: row.lease_token,
  };
}

export async function intakePortalUpload(deps: {
  pool: Pool;
  claimed: ClaimedUpload;
  objects: UploadObjects;
  acceptsReal: (customerId: string) => Promise<boolean>;
  limits: RealPdfLimits;
}): Promise<IntakeOutcome> {
  const { pool, claimed } = deps;
  const expected = `uploads/${claimed.customerId}/${claimed.id}.pdf`;
  if (claimed.storageKey !== expected) return reject(pool, claimed, "missing");
  if (!(await deps.acceptsReal(claimed.customerId))) return reject(pool, claimed, "not_synthetic");
  if (claimed.byteSize > deps.limits.maxBytes) return reject(pool, claimed, "too_large");

  let bytes: Uint8Array | null;
  try {
    bytes = await deps.objects.get(claimed.storageKey);
  } catch {
    return retryOrReject(pool, claimed, "missing");
  }
  if (bytes === null) return reject(pool, claimed, "missing");
  if (bytes.byteLength !== claimed.byteSize) return reject(pool, claimed, "checksum");
  if (bytes.byteLength > deps.limits.maxBytes) return reject(pool, claimed, "too_large");
  if (!pdfHeader(bytes)) return reject(pool, claimed, "malformed");
  if (trailerEncrypts(bytes)) return reject(pool, claimed, "encrypted");

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const existing = await pool.query<{ id: string }>(`SELECT id FROM "Document" WHERE customer_id = $1 AND sha256 = $2`, [
    claimed.customerId,
    sha256,
  ]);
  const found = existing.rows[0]?.id;
  if (found !== undefined) return (await accept(pool, claimed, found)) ? "duplicate" : "idle";

  const storageKey = `documents/${claimed.customerId}/${sha256}.pdf`;
  try {
    await deps.objects.copy(claimed.storageKey, storageKey);
  } catch {
    return retryOrReject(pool, claimed, "copy");
  }
  return saveAccepted(pool, claimed, { sha256, storageKey });
}

/** The same rows staff intake's saveAccepted writes, plus the upload moved to accepted, in one transaction. */
async function saveAccepted(pool: Pool, claimed: ClaimedUpload, row: { sha256: string; storageKey: string }): Promise<IntakeOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (customer_id, sha256) DO NOTHING
       RETURNING id`,
      [claimed.customerId, row.sha256, claimed.byteSize, row.storageKey],
    );
    let documentId = inserted.rows[0]?.id;
    const duplicate = documentId === undefined;
    if (documentId === undefined) {
      const existing = await client.query<{ id: string }>(`SELECT id FROM "Document" WHERE customer_id = $1 AND sha256 = $2`, [
        claimed.customerId,
        row.sha256,
      ]);
      documentId = existing.rows[0]?.id;
      if (documentId === undefined) throw new Error("The document was not stored.");
    } else {
      await client.query(`INSERT INTO "ProcessingRun" (customer_id, document_id, kind) VALUES ($1, $2, 'extract')`, [
        claimed.customerId,
        documentId,
      ]);
      await client.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, $2, 'upload_received', $3::jsonb)`,
        [
          claimed.customerId,
          actorOf(claimed),
          JSON.stringify({ document_id: documentId, sha256: row.sha256, portal_upload_id: claimed.id, portal_user_id: claimed.portalUserId }),
        ],
      );
    }
    if (!(await accept(client, claimed, documentId))) {
      await client.query("ROLLBACK");
      return "idle";
    }
    await client.query("COMMIT");
    return duplicate ? "duplicate" : "accepted";
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Moves the upload this worker holds to accepted. False when the lease was lost. */
async function accept(db: Pick<Pool, "query">, claimed: ClaimedUpload, documentId: string): Promise<boolean> {
  const moved = await db.query(
    `UPDATE "PortalUpload"
     SET state = 'accepted', document_id = $3, finished_at = now(), lease_token = NULL, leased_at = NULL
     WHERE id = $1 AND lease_token = $2::uuid AND state = 'queued'`,
    [claimed.id, claimed.leaseToken, documentId],
  );
  return moved.rowCount === 1;
}

/** A refused upload: the upload_rejected event staff intake writes, with the same reason codes. */
async function reject(pool: Pool, claimed: ClaimedUpload, reason: Refusal): Promise<IntakeOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const moved = await client.query(
      `UPDATE "PortalUpload"
       SET state = 'rejected', reason = $3, finished_at = now(), lease_token = NULL, leased_at = NULL
       WHERE id = $1 AND lease_token = $2::uuid AND state = 'queued'`,
      [claimed.id, claimed.leaseToken, reason],
    );
    if (moved.rowCount !== 1) {
      await client.query("ROLLBACK");
      return "idle";
    }
    await client.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, $2, 'upload_rejected', $3::jsonb)`,
      [claimed.customerId, actorOf(claimed), JSON.stringify({ reason, portal_upload_id: claimed.id, portal_user_id: claimed.portalUserId })],
    );
    await client.query("COMMIT");
    return "rejected";
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** S3 trouble is retried on the next lease. The third attempt refuses the upload. */
async function retryOrReject(pool: Pool, claimed: ClaimedUpload, reason: Refusal): Promise<IntakeOutcome> {
  if (claimed.attempts >= MAX_ATTEMPTS) return reject(pool, claimed, reason);
  await pool.query(`UPDATE "PortalUpload" SET lease_token = NULL, leased_at = NULL WHERE id = $1 AND lease_token = $2::uuid`, [
    claimed.id,
    claimed.leaseToken,
  ]);
  return "retry";
}

function actorOf(claimed: ClaimedUpload): string {
  return `portal:${claimed.portalUserId}`;
}

/** The same header check as staff intake confirm. Page count and a full read happen in processDocument. */
export function pdfHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  return Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-";
}
