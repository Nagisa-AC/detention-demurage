import { createHash, randomUUID } from "node:crypto";
import { trailerEncrypts, type RealPdfLimits } from "dd-core";
import type { Pool } from "pg";

/**
 * Customer portal uploads. The portal checked the file before queueing it; the worker does not trust that.
 * It reads the upload once, checks the size and the %PDF- header again, hashes those bytes, and writes those
 * same bytes to documents/<customer>/<sha256>.pdf. It never copies from the upload key: the presigned POST
 * can overwrite that key until it expires, so a copy could store bytes nobody checked.
 * Then it writes the Document, the extract ProcessingRun and the upload_received AuditEvent that staff intake
 * confirm writes. The extract run is then claimed and read exactly like a staff upload.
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
  /** PutObject of exactly these bytes, AES256. */
  put(key: string, bytes: Uint8Array): Promise<void>;
};

export type IntakeOutcome = "idle" | "accepted" | "duplicate" | "rejected" | "retry";

/** "failed" is the customer-safe catch-all: the file could not be processed. */
type Refusal = "missing" | "checksum" | "too_large" | "malformed" | "encrypted" | "not_synthetic" | "failed";

const MAX_ATTEMPTS = 3;

/**
 * An upload whose last attempt crashed holds an expired lease and has no attempts left, so it can never be
 * claimed again. Move it to rejected ("failed") with the audit event. A live lease is never touched.
 */
export async function recoverStuckUploads(pool: Pool, leaseSeconds: number): Promise<number> {
  const result = await pool.query(
    `WITH stuck AS (
       UPDATE "PortalUpload" AS upload
       SET state = 'rejected', reason = 'failed', finished_at = now(), lease_token = NULL, leased_at = NULL
       WHERE upload.state = 'queued'
         AND upload.attempts >= ${MAX_ATTEMPTS}
         AND (upload.lease_token IS NULL OR upload.leased_at < now() - make_interval(secs => $1::double precision))
       RETURNING upload.id, upload.customer_id, upload.portal_user_id
     )
     INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
     SELECT customer_id, 'portal:' || portal_user_id::text, 'upload_rejected',
            jsonb_build_object('reason', 'failed', 'portal_upload_id', id, 'portal_user_id', portal_user_id)
     FROM stuck`,
    [leaseSeconds],
  );
  return result.rowCount ?? 0;
}

/**
 * One loop iteration: at most one portal intake, one sample audit file, then one normal run. Neither queue can starve the other.
 * Returns idle only when both had nothing to do.
 */
export async function serveOnce(deps: {
  intake: () => Promise<IntakeOutcome>;
  /** Sample audit files (E3): at most one per iteration, after the portal upload. */
  samples?: () => Promise<IntakeOutcome>;
  run: () => Promise<"idle" | "finished">;
  log: (line: string) => void;
}): Promise<"idle" | "worked"> {
  let intake: IntakeOutcome;
  try {
    intake = await deps.intake();
  } catch (error) {
    deps.log(`upload failed ${error instanceof Error ? error.name : "Error"}`);
    intake = "retry";
  }
  let samples: IntakeOutcome = "idle";
  if (deps.samples !== undefined) {
    try {
      samples = await deps.samples();
    } catch (error) {
      deps.log(`sample failed ${error instanceof Error ? error.name : "Error"}`);
      samples = "retry";
    }
  }
  const run = await deps.run();
  return intake === "idle" && samples === "idle" && run === "idle" ? "idle" : "worked";
}

/** Recover stuck uploads, claim one, and take it in. Idle when there is none. */
export async function intakeNext(deps: {
  pool: Pool;
  leaseSeconds: number;
  objects: UploadObjects;
  acceptsReal: (customerId: string) => Promise<boolean>;
  limits: RealPdfLimits;
  log: (line: string) => void;
}): Promise<IntakeOutcome> {
  const recovered = await recoverStuckUploads(deps.pool, deps.leaseSeconds);
  if (recovered > 0) deps.log(`upload recovered ${recovered}`);
  const claimed = await claimPortalUpload(deps.pool, deps.leaseSeconds);
  if (claimed === null) return "idle";
  const outcome = await intakePortalUpload({ ...deps, claimed });
  deps.log(`upload ${claimed.id} ${outcome}`);
  return outcome;
}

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
    return retryOrReject(pool, claimed, "failed");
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
    // The bytes checked and hashed above, never a second read of the upload key.
    await deps.objects.put(storageKey, bytes);
  } catch {
    return retryOrReject(pool, claimed, "failed");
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
  await pool.query(`UPDATE "PortalUpload" SET lease_token = NULL, leased_at = NULL WHERE id = $1 AND lease_token = $2::uuid AND state = 'queued'`, [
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
