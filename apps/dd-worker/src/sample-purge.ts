import { DeleteObjectsCommand, ListObjectVersionsCommand, S3Client } from "@aws-sdk/client-s3";

/**
 * The sample data purge: "We delete sample audit files, and the data we read from them, after about 30 days unless
 * you become a customer", and the submission details after 12 months.
 *
 * For each step the database lists as due, every object version under its prefixes is deleted first and the
 * prefix is listed again to prove it is empty. Only then does sample_purge_finish delete the rows and write the
 * proof row, all in one transaction. A failed or partial S3 deletion never reaches the database, so nothing is
 * recorded as done; the next run lists the same step and deletes what is left (deleting a version that is gone
 * is harmless). This file has no relative imports, so the staff CLI (dd samples purge) runs the same code.
 */

/** One stored object version or delete marker. */
export type StoredVersion = { key: string; versionId: string };

export type PurgeObjects = {
  /** Every version and delete marker under the prefix, across all pages. */
  listVersions(prefix: string): Promise<StoredVersion[]>;
  /** Deletes exactly these versions, permanently. Throws unless every one was deleted. */
  deleteVersions(versions: StoredVersion[]): Promise<void>;
};

/** A database connection as dd_app: the worker's pool, or the CLI's client. */
export type PurgeSql = {
  query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>;
};

export type PurgeOutcome = { purged: number; done: number; failed: number };

/**
 * The only prefixes the purge may empty: one submission's kept sample files, one prospect's sample reports
 * (E3b-1a), and one submission's conversion staging (E3b-1b). Checked here as well as in the database, so a wrong
 * target can never reach documents/ or reports/.
 */
const PURGE_PREFIX = /^samples\/(kept|reports|converting)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/$/;

export function purgePrefixAllowed(prefix: string): boolean {
  return PURGE_PREFIX.test(prefix);
}

/** Runs every step that is due. One failure is logged and skipped; the others still run. */
export async function purgeDueSamples(input: { pool: PurgeSql; objects: PurgeObjects; log: (line: string) => void }): Promise<PurgeOutcome> {
  const outcome: PurgeOutcome = { purged: 0, done: 0, failed: 0 };
  const targets = await input.pool.query<{ target_submission: string; target_stage: string; target_prefixes: string[] }>(
    `SELECT target_submission::text AS target_submission, target_stage, target_prefixes FROM sample_purge_targets()`,
  );
  for (const target of targets.rows) {
    const label = `sample purge ${target.target_stage} ${target.target_submission}`;
    try {
      let versions = 0;
      for (const prefix of target.target_prefixes) {
        if (!purgePrefixAllowed(prefix)) throw new Error("The purge was given a prefix outside one sample's files.");
        versions += await emptyPrefix(input.objects, prefix);
      }
      const result = await input.pool.query<{ result: string }>(
        `SELECT sample_purge_finish($1::uuid, $2, $3::text[], $4::int) AS result`,
        [target.target_submission, target.target_stage, target.target_prefixes, versions],
      );
      const said = result.rows[0]?.result;
      if (said === "purged") outcome.purged += 1;
      else outcome.done += 1;
      input.log(`${label}: ${said ?? "no answer"} (${versions} stored versions deleted)`);
    } catch (error) {
      outcome.failed += 1;
      // The message only: database and S3 errors name ids, never file contents or contact details.
      input.log(`${label}: failed, retried next run. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Sample report attempts whose token matched no link (E3b-1a): kept 24 hours for the rate limit, then deleted.
  // A failure here is logged and retried next run; it never stops the steps above.
  try {
    const attempts = await input.pool.query<{ deleted: number }>(`SELECT sample_purge_report_attempts() AS deleted`);
    const deleted = Number(attempts.rows[0]?.deleted ?? 0);
    if (deleted > 0) input.log(`sample purge: ${deleted} unmatched report attempts deleted`);
  } catch (error) {
    input.log(`sample purge: unmatched report attempts failed, retried next run. ${error instanceof Error ? error.message : String(error)}`);
  }
  return outcome;
}

/** Deletes every version under the prefix, then lists it again. Returns how many versions this run deleted. */
async function emptyPrefix(objects: PurgeObjects, prefix: string): Promise<number> {
  const listed = await objects.listVersions(prefix);
  for (const item of listed) {
    if (!item.key.startsWith(prefix)) throw new Error("S3 listed a key outside the prefix.");
  }
  if (listed.length > 0) await objects.deleteVersions(listed);
  const left = await objects.listVersions(prefix);
  if (left.length > 0) throw new Error(`${left.length} stored versions are still there.`);
  return listed.length;
}

/** The worker's step: at most once an hour. Never throws; a failure waits for the next hour. */
export function hourlyPurge(run: () => Promise<PurgeOutcome>, log: (line: string) => void, now: () => number = Date.now) {
  let next = 0;
  return async (): Promise<void> => {
    if (now() < next) return;
    next = now() + 60 * 60 * 1000;
    try {
      const outcome = await run();
      if (outcome.purged + outcome.failed > 0) log(`sample purge: ${outcome.purged} done, ${outcome.failed} failed`);
    } catch (error) {
      log(`sample purge: could not run. ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/** S3 for the purge: list object versions (s3:ListBucketVersions) and delete them (s3:DeleteObjectVersion). */
export function s3PurgeObjects(s3: S3Client, bucket: string): PurgeObjects {
  return {
    async listVersions(prefix) {
      const found: StoredVersion[] = [];
      let keyMarker: string | undefined;
      let versionMarker: string | undefined;
      for (let page = 0; page < 1000; page += 1) {
        const out = await s3.send(
          new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker: keyMarker, VersionIdMarker: versionMarker }),
        );
        for (const item of [...(out.Versions ?? []), ...(out.DeleteMarkers ?? [])]) {
          if (item.Key === undefined || item.VersionId === undefined) throw new Error("S3 listed a version with no id.");
          found.push({ key: item.Key, versionId: item.VersionId });
        }
        if (out.IsTruncated !== true) return found;
        keyMarker = out.NextKeyMarker;
        versionMarker = out.NextVersionIdMarker;
      }
      throw new Error("Too many stored versions under one sample.");
    },
    async deleteVersions(versions) {
      for (let start = 0; start < versions.length; start += 1000) {
        const chunk = versions.slice(start, start + 1000);
        const out = await s3.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: chunk.map((item) => ({ Key: item.key, VersionId: item.versionId })), Quiet: true },
          }),
        );
        const errors = (out.Errors ?? []).filter((error) => error.Code !== "NoSuchVersion");
        if (errors.length > 0) throw new Error(`S3 did not delete ${errors.length} stored versions (${errors[0]?.Code ?? "error"}).`);
      }
    },
  };
}

/** The same, with the default AWS credentials: the staff CLI's own. */
export function s3PurgeObjectsFor(bucket: string, region: string): PurgeObjects {
  return s3PurgeObjects(new S3Client({ region }), bucket);
}
