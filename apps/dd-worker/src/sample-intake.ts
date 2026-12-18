import { createHash, randomUUID } from "node:crypto";
import { trailerEncrypts, type RealPdfLimits } from "dd-core";
import type { Pool } from "pg";
import { pdfHeader, type IntakeOutcome } from "./portal-intake.js";

/**
 * Sample audit files (E3). When staff press "Accept & process", staff_sample_process queues one SampleIntake
 * per file that passed the public form's checks. The worker reads that file's kept key at its exact kept
 * S3 version, checks the size, the %PDF- header and encryption again, hashes those bytes and writes the
 * Document pointing at the same key and version. It never copies the file and never reads another version.
 * Then it writes the extract ProcessingRun and the upload_received AuditEvent, so the run is claimed and
 * read exactly like any other upload, at the same stored version.
 */
export type ClaimedSample = {
  fileId: string;
  submissionId: string;
  customerId: string;
  storageKey: string;
  keptVersion: string;
  byteSize: number;
  attempts: number;
  leaseToken: string;
};

export type SampleObjects = {
  /** The whole object at exactly this version, or null when that version is not there. */
  getVersion(key: string, version: string): Promise<Uint8Array | null>;
};

type Refusal = "missing" | "checksum" | "too_large" | "malformed" | "encrypted" | "failed";

const MAX_ATTEMPTS = 3;

/**
 * The database refuses every write for a sample audit whose 30 days have passed, including this queue's own
 * rows. A file claimed before day 30 and finished after it therefore changes nothing: the worker drops it and
 * reports idle. Nothing is recorded, not even a refusal.
 */
export function sampleExpired(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "55000" &&
    error instanceof Error &&
    error.message.startsWith("This sample audit has expired.")
  );
}

async function idleWhenExpired<T>(work: () => Promise<T>, idle: T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (sampleExpired(error)) return idle;
    throw error;
  }
}

/** A file whose last attempt crashed holds an expired lease and no attempts: it is moved to rejected ("failed"). */
export async function recoverStuckSamples(pool: Pool, leaseSeconds: number): Promise<number> {
  return idleWhenExpired(() => recoverStuck(pool, leaseSeconds), 0);
}

async function recoverStuck(pool: Pool, leaseSeconds: number): Promise<number> {
  const result = await pool.query(
    `WITH stuck AS (
       UPDATE "SampleIntake" AS intake
       SET state = 'rejected', reason = 'failed', finished_at = now(), lease_token = NULL, leased_at = NULL
       WHERE intake.state = 'queued'
         AND intake.attempts >= ${MAX_ATTEMPTS}
         AND (intake.lease_token IS NULL OR intake.leased_at < now() - make_interval(secs => $1::double precision))
         AND sample_prospect_state(intake.customer_id) = 'active'
       RETURNING intake.file_id, intake.submission_id, intake.customer_id
     )
     INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
     SELECT customer_id, 'sample:' || submission_id::text, 'upload_rejected',
            jsonb_build_object('reason', 'failed', 'sample_file_id', file_id)
     FROM stuck`,
    [leaseSeconds],
  );
  return result.rowCount ?? 0;
}

/** Recover stuck files, claim one, and take it in. Idle when there is none. */
export async function sampleIntakeNext(deps: {
  pool: Pool;
  leaseSeconds: number;
  objects: SampleObjects;
  limits: RealPdfLimits;
  log: (line: string) => void;
}): Promise<IntakeOutcome> {
  const recovered = await recoverStuckSamples(deps.pool, deps.leaseSeconds);
  if (recovered > 0) deps.log(`sample recovered ${recovered}`);
  const claimed = await idleWhenExpired(() => claimSampleFile(deps.pool, deps.leaseSeconds), null);
  if (claimed === null) return "idle";
  const outcome = await intakeSampleFile({ ...deps, claimed });
  deps.log(`sample ${claimed.fileId} ${outcome}`);
  return outcome;
}

/** Claims the oldest queued file of an active prospect. An expired prospect's files are never read. */
export async function claimSampleFile(pool: Pool, leaseSeconds: number): Promise<ClaimedSample | null> {
  const token = randomUUID();
  const result = await pool.query<{
    file_id: string;
    submission_id: string;
    customer_id: string;
    attempts: number;
    lease_token: string;
    storage_key: string | null;
    kept_version: string | null;
    byte_size: number | null;
  }>(
    `WITH claimed AS (
       UPDATE "SampleIntake" AS intake
       SET attempts = intake.attempts + 1, lease_token = $1::uuid, leased_at = now()
       WHERE intake.file_id = (
         SELECT i.file_id FROM "SampleIntake" i
         WHERE i.state = 'queued'
           AND i.attempts < ${MAX_ATTEMPTS}
           AND (i.lease_token IS NULL OR i.leased_at < now() - make_interval(secs => $2::double precision))
           AND sample_prospect_state(i.customer_id) = 'active'
         -- A file that just failed waits behind files not tried yet.
         ORDER BY i.attempts, i.created_at, i.file_id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING intake.file_id, intake.submission_id, intake.customer_id, intake.attempts, intake.lease_token
     )
     SELECT c.file_id, c.submission_id, c.customer_id, c.attempts, c.lease_token,
            f.storage_key, f.kept_version, f.byte_size
     FROM claimed c
     JOIN "SampleFile" f ON f.id = c.file_id AND f.submission_id = c.submission_id AND f.state = 'passed'`,
    [token, leaseSeconds],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    fileId: row.file_id,
    submissionId: row.submission_id,
    customerId: row.customer_id,
    storageKey: row.storage_key ?? "",
    keptVersion: row.kept_version ?? "",
    byteSize: row.byte_size ?? -1,
    attempts: row.attempts,
    leaseToken: row.lease_token,
  };
}

export async function intakeSampleFile(deps: {
  pool: Pool;
  claimed: ClaimedSample;
  objects: SampleObjects;
  limits: RealPdfLimits;
}): Promise<IntakeOutcome> {
  const { pool, claimed } = deps;
  // Only this file's own write-once kept copy (samples/kept/<submission>/<file>/<attempt>.pdf), at its version.
  const prefix = `samples/kept/${claimed.submissionId}/${claimed.fileId}/`;
  if (!claimed.storageKey.startsWith(prefix) || claimed.keptVersion === "" || claimed.byteSize < 0) {
    return reject(pool, claimed, "missing");
  }
  if (claimed.byteSize > deps.limits.maxBytes) return reject(pool, claimed, "too_large");

  // Day 30 may have passed since the claim. Check again on the wall clock right before the read, so an
  // expired sample's file is never fetched, not only never written.
  if (!(await stillActive(pool, claimed.customerId))) return "idle";

  let bytes: Uint8Array | null;
  try {
    bytes = await deps.objects.getVersion(claimed.storageKey, claimed.keptVersion);
  } catch {
    // S3 trouble (including a 403) is never read as "missing": retry, and only the last attempt refuses.
    return retryOrReject(pool, claimed, "failed");
  }
  if (bytes === null) return reject(pool, claimed, "missing");
  if (bytes.byteLength !== claimed.byteSize) return reject(pool, claimed, "checksum");
  if (bytes.byteLength > deps.limits.maxBytes) return reject(pool, claimed, "too_large");
  if (!pdfHeader(bytes)) return reject(pool, claimed, "malformed");
  if (trailerEncrypts(bytes)) return reject(pool, claimed, "encrypted");

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return idleWhenExpired(() => saveAccepted(pool, claimed, sha256), "idle");
}

/** True only while the prospect is active. sample_prospect_state reads clock_timestamp(), not the transaction start. */
async function stillActive(pool: Pool, customerId: string): Promise<boolean> {
  const result = await pool.query<{ active: boolean | null }>(`SELECT sample_prospect_state($1::uuid) = 'active' AS active`, [
    customerId,
  ]);
  return result.rows[0]?.active === true;
}

/** The Document (same key, same version), its extract run and the upload_received event, in one transaction. */
async function saveAccepted(pool: Pool, claimed: ClaimedSample, sha256: string): Promise<IntakeOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO "Document" (customer_id, sha256, byte_size, storage_key, storage_version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (customer_id, sha256) DO NOTHING
       RETURNING id`,
      [claimed.customerId, sha256, claimed.byteSize, claimed.storageKey, claimed.keptVersion],
    );
    let documentId = inserted.rows[0]?.id;
    const duplicate = documentId === undefined;
    if (documentId === undefined) {
      // The same PDF sent twice in one sample: the second file points at the first file's document.
      const existing = await client.query<{ id: string }>(`SELECT id FROM "Document" WHERE customer_id = $1 AND sha256 = $2`, [
        claimed.customerId,
        sha256,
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
          JSON.stringify({ document_id: documentId, sha256, sample_file_id: claimed.fileId }),
        ],
      );
    }
    const moved = await client.query(
      `UPDATE "SampleIntake"
       SET state = 'accepted', document_id = $3, finished_at = now(), lease_token = NULL, leased_at = NULL
       WHERE file_id = $1 AND lease_token = $2::uuid AND state = 'queued'`,
      [claimed.fileId, claimed.leaseToken, documentId],
    );
    if (moved.rowCount !== 1) {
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

async function reject(pool: Pool, claimed: ClaimedSample, reason: Refusal): Promise<IntakeOutcome> {
  return idleWhenExpired(() => recordRejection(pool, claimed, reason), "idle");
}

async function recordRejection(pool: Pool, claimed: ClaimedSample, reason: Refusal): Promise<IntakeOutcome> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const moved = await client.query(
      `UPDATE "SampleIntake"
       SET state = 'rejected', reason = $3, finished_at = now(), lease_token = NULL, leased_at = NULL
       WHERE file_id = $1 AND lease_token = $2::uuid AND state = 'queued'`,
      [claimed.fileId, claimed.leaseToken, reason],
    );
    if (moved.rowCount !== 1) {
      await client.query("ROLLBACK");
      return "idle";
    }
    await client.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload) VALUES ($1, $2, 'upload_rejected', $3::jsonb)`,
      [claimed.customerId, actorOf(claimed), JSON.stringify({ reason, sample_file_id: claimed.fileId })],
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

async function retryOrReject(pool: Pool, claimed: ClaimedSample, reason: Refusal): Promise<IntakeOutcome> {
  if (claimed.attempts >= MAX_ATTEMPTS) return reject(pool, claimed, reason);
  return idleWhenExpired<IntakeOutcome>(async () => {
    await pool.query(
      `UPDATE "SampleIntake" SET lease_token = NULL, leased_at = NULL WHERE file_id = $1 AND lease_token = $2::uuid AND state = 'queued'`,
      [claimed.fileId, claimed.leaseToken],
    );
    return "retry";
  }, "idle");
}

function actorOf(claimed: ClaimedSample): string {
  return `sample:${claimed.submissionId}`;
}
