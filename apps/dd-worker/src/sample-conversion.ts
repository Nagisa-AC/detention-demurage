import { createHash, randomUUID } from "node:crypto";
import type { PurgeObjects } from "./sample-purge.js";

/**
 * Sample audit conversion (E3b-1b). Staff press "Make customer"; the database queues a SampleConversion and freezes
 * the prospect. This job does the S3 side, in two parts the database hands out one at a time:
 *
 *   stage  Copy every file of the prospect under samples/converting/<submission>/, each checked against its sha256.
 *          The database wrote a SampleConversionCopy row for each file before the claim returned, so every object put
 *          here has a row. Before each PUT the worker asks the database whether it may still stage (lease held, the
 *          prospect still converting, before day 29). Then sample_conversion_finish converts the customer in one
 *          transaction, before day 30, with its documents and reports pointing at the staged copies.
 *   move   For the customer it now is: copy each staged file to documents/<customer>/ or reports/<customer>/, repoint
 *          that one row, and when every file is moved delete the staged copies and record it.
 *
 * Nothing is written outside samples/ before the conversion commits, so a prospect that never becomes a customer has
 * nothing the day-30 purge cannot delete. Every write is If-None-Match: an object already at the key is accepted only
 * when its bytes hash the same. A failure releases the lease; the database retries a stage at most three times and a
 * move until it succeeds.
 */

export type ConversionCopy = {
  id: string;
  kind: "document" | "report_pdf" | "report_csv";
  source_key: string;
  source_version: string | null;
  stage_key: string;
  staged_version: string | null;
  final_key: string;
  sha256: string;
  staged: boolean;
  missing: boolean;
  moved: boolean;
};

export type ClaimedConversion = {
  id: string;
  kind: "stage" | "move";
  customer_id: string;
  submission_id: string;
  moved: boolean;
  copies: ConversionCopy[];
};

export type ConversionObjects = PurgeObjects & {
  /** The object at exactly this version (a sample key), or null when that version is not there. */
  getVersion(key: string, version: string): Promise<Uint8Array | null>;
  /**
   * The current object and its version, null when S3 says the key holds none, or "denied" when S3 refused the read.
   * Without s3:ListBucket a GET of a missing key is a 403, not a 404, so "denied" says nothing about the file.
   */
  getCurrent(key: string): Promise<{ bytes: Uint8Array; versionId: string | null } | null | "denied">;
  /** Whether a current object (not a delete marker) is at the key, by the scoped version listing the purge has. */
  hasCurrent(key: string): Promise<boolean>;
  /** PutObject with If-None-Match: *, AES256. "exists" when the key already holds an object. */
  putOnce(key: string, bytes: Uint8Array, contentType: string): Promise<{ versionId: string | null } | "exists">;
};

export type ConversionSql = {
  query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>;
};

export type ConversionOutcome = "idle" | "staged" | "converted" | "stopped" | "moved" | "retry";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const STAGING_PREFIX = new RegExp(`^samples/converting/${UUID}/$`);

/** The only prefix the worker deletes after a move: one submission's staged copies. */
export function stagingPrefixAllowed(prefix: string): boolean {
  return STAGING_PREFIX.test(prefix);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function contentType(kind: ConversionCopy["kind"]): string {
  return kind === "report_csv" ? "text/csv; charset=utf-8" : "application/pdf";
}

/** Claims one conversion and does its part. Idle when there is none. */
export async function conversionNext(deps: {
  pool: ConversionSql;
  objects: ConversionObjects;
  log: (line: string) => void;
  lease?: string;
}): Promise<ConversionOutcome> {
  const lease = deps.lease ?? randomUUID();
  const claimed = await deps.pool.query<{ claimed: ClaimedConversion | null }>(`SELECT sample_conversion_claim($1::uuid) AS claimed`, [lease]);
  const job = claimed.rows[0]?.claimed ?? null;
  if (job === null) return "idle";
  const label = `sample conversion ${job.id} ${job.kind}`;
  try {
    const outcome = job.kind === "stage" ? await stage(deps, job, lease) : await move(deps, job, lease);
    deps.log(`${label}: ${outcome}`);
    return outcome;
  } catch (error) {
    // The message only: database and S3 errors name keys and ids, never file contents or contact details.
    const message = error instanceof Error ? error.message : String(error);
    deps.log(`${label}: failed, retried. ${message}`);
    await deps.pool.query(`SELECT sample_conversion_release($1::uuid, $2::uuid, $3)`, [job.id, lease, message]);
    return "retry";
  }
}

async function mayStage(pool: ConversionSql, conversion: string, lease: string): Promise<boolean> {
  const result = await pool.query<{ ok: boolean | null }>(`SELECT sample_conversion_may_stage($1::uuid, $2::uuid) AS ok`, [conversion, lease]);
  return result.rows[0]?.ok === true;
}

/** Stage every file not yet staged, then finish. Stops, writing nothing more, once staging is no longer allowed. */
async function stage(deps: { pool: ConversionSql; objects: ConversionObjects }, job: ClaimedConversion, lease: string): Promise<ConversionOutcome> {
  const prefix = `samples/converting/${job.submission_id}/`;
  for (const copy of job.copies) {
    if (copy.staged || copy.missing) continue;
    if (!copy.stage_key.startsWith(prefix)) throw new Error("A staged copy is outside this sample's staging prefix.");
    if (!(await mayStage(deps.pool, job.id, lease))) return "stopped";
    let bytes: Uint8Array | null;
    if (copy.kind === "document") {
      if (copy.source_version === null || copy.source_version === "") throw new Error("A sample file has no stored version.");
      bytes = await deps.objects.getVersion(copy.source_key, copy.source_version);
      if (bytes === null) throw new Error("A sample file is missing.");
    } else {
      const found = await deps.objects.getCurrent(copy.source_key);
      if (found === null || (found === "denied" && !(await deps.objects.hasCurrent(copy.source_key)))) {
        // The sample report's 14-day lifecycle came first. The report stays listed with no file. A refused read
        // counts as missing only when the version listing shows no current object at the key.
        await deps.pool.query(`SELECT sample_conversion_staged($1::uuid, $2::uuid, $3::uuid, NULL, true)`, [job.id, lease, copy.id]);
        continue;
      }
      if (found === "denied") throw new Error("S3 refused to read a sample report file that is still there.");
      bytes = found.bytes;
    }
    if (sha256Hex(bytes) !== copy.sha256) throw new Error("A file does not match its recorded sha256.");
    const version = await writeOnce(deps.objects, copy.stage_key, bytes, copy.sha256, contentType(copy.kind), true);
    await deps.pool.query(`SELECT sample_conversion_staged($1::uuid, $2::uuid, $3::uuid, $4, false)`, [job.id, lease, copy.id, version]);
  }
  if (!(await mayStage(deps.pool, job.id, lease))) return "stopped";
  await deps.pool.query(`SELECT sample_conversion_finish($1::uuid, $2::uuid)`, [job.id, lease]);
  return "converted";
}

/** Move every staged copy to its final key, then delete the staged copies. */
async function move(deps: { pool: ConversionSql; objects: ConversionObjects }, job: ClaimedConversion, lease: string): Promise<ConversionOutcome> {
  for (const copy of job.copies) {
    if (!copy.staged || copy.moved) continue;
    const final = copy.kind === "document" ? `documents/${job.customer_id}/` : `reports/${job.customer_id}/`;
    if (!copy.final_key.startsWith(final)) throw new Error("A final key is outside this customer's files.");
    if (copy.staged_version === null) throw new Error("A staged copy has no stored version.");
    const bytes = await deps.objects.getVersion(copy.stage_key, copy.staged_version);
    if (bytes === null) throw new Error("A staged copy is missing.");
    if (sha256Hex(bytes) !== copy.sha256) throw new Error("A staged copy does not match its recorded sha256.");
    await writeOnce(deps.objects, copy.final_key, bytes, copy.sha256, contentType(copy.kind), false);
    await deps.pool.query(`SELECT sample_conversion_moved($1::uuid, $2::uuid, $3::uuid)`, [job.id, lease, copy.id]);
  }
  const prefix = `samples/converting/${job.submission_id}/`;
  if (!stagingPrefixAllowed(prefix)) throw new Error("The staging prefix is not one sample's.");
  const listed = await deps.objects.listVersions(prefix);
  for (const item of listed) {
    if (!item.key.startsWith(prefix)) throw new Error("S3 listed a key outside the prefix.");
  }
  if (listed.length > 0) await deps.objects.deleteVersions(listed);
  const left = await deps.objects.listVersions(prefix);
  if (left.length > 0) throw new Error(`${left.length} staged versions are still there.`);
  await deps.pool.query(`SELECT sample_conversion_staging_cleared($1::uuid, $2::uuid)`, [job.id, lease]);
  return "moved";
}

/**
 * Puts the bytes at the key unless something is already there. An existing object is accepted only when its bytes
 * hash the same. Returns the S3 version of the object now at the key (required for a staged copy).
 */
async function writeOnce(
  objects: ConversionObjects,
  key: string,
  bytes: Uint8Array,
  sha256: string,
  type: string,
  needVersion: boolean,
): Promise<string | null> {
  const put = await objects.putOnce(key, bytes, type);
  let version: string | null;
  if (put === "exists") {
    const existing = await objects.getCurrent(key);
    if (existing === "denied") throw new Error("S3 refused to read the object already at a conversion key.");
    if (existing === null || sha256Hex(existing.bytes) !== sha256) throw new Error("A different file is already stored at a conversion key.");
    version = existing.versionId;
  } else {
    version = put.versionId;
  }
  if (needVersion && (version === null || version === "")) throw new Error("S3 returned no version for a staged copy.");
  return version;
}
