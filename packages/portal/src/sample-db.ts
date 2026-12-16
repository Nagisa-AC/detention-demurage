import type { Client } from "pg";
import { portalClient } from "./query";
import type { SampleEmailDetails } from "./sample-mail";

export type { SampleEmailDetails } from "./sample-mail";

export type SampleFileInput = { name: string; size: number };
export type SampleOpened =
  | { outcome: "opened"; submissionId: string; files: { id: string; name: string; size: number }[] }
  | { outcome: "limited_ip" | "limited_email" | "limited_global" };
export type SampleSign = { outcome: "ok"; declaredSize: number } | { outcome: "unknown" | "closed" | "limit" };
export type SampleClaim = { outcome: "claimed"; lease: string } | { outcome: "busy" | "done" | "expired" | "unknown" };
export type SampleRejection = "missing" | "too_large" | "malformed";
export type SampleFileCheck =
  | { passed: true; byteSize: number; incomingVersion: string; keptVersion: string; keptAttempt: string }
  | { passed: false; reason: SampleRejection; byteSize: number | null; incomingVersion: string | null };
export type SampleResult = {
  status: "open" | "finalizing" | "received" | "rejected";
  files: { id: string; name: string; state: "open" | "passed" | "rejected"; reason: SampleRejection | null }[];
};
export type SampleEmailKind = "notify" | "confirm";
/** Who is calling: the submission id and the sha256 of its token. Every call after open needs both. */
export type SampleKey = { submissionId: string; tokenHash: Buffer };

/**
 * The public sample audit's database calls. dd_portal cannot touch the tables: each method is one
 * SECURITY DEFINER function, and each checks the token hash again.
 */
export type SampleDb = {
  open(input: {
    tokenHash: Buffer;
    email: string;
    name: string;
    company: string;
    ipHash: string;
    statementVersion: string;
    files: SampleFileInput[];
    dailyLimit: number;
  }): Promise<SampleOpened>;
  sign(key: SampleKey, fileId: string): Promise<SampleSign>;
  claimFinalize(key: SampleKey): Promise<SampleClaim>;
  uncheckedFiles(key: SampleKey, lease: string): Promise<{ fileId: string; declaredSize: number }[]>;
  recordFile(key: SampleKey, lease: string, fileId: string, check: SampleFileCheck): Promise<boolean>;
  releaseFinalize(key: SampleKey, lease: string): Promise<void>;
  /** The final status, or null when the lease was lost or a file is still unchecked. */
  finish(key: SampleKey, lease: string, confirm: boolean): Promise<"received" | "rejected" | null>;
  result(key: SampleKey): Promise<SampleResult | null>;
  /** Null when that email is not waiting to be sent. A claimed email is never claimed again here. */
  claimEmail(key: SampleKey, kind: SampleEmailKind): Promise<SampleEmailDetails | null>;
  recordEmail(key: SampleKey, kind: SampleEmailKind, sent: boolean): Promise<void>;
};

/** One connection as dd_portal for one request. Each call commits on its own, so a crash loses no recorded check. */
export async function withSampleDb<T>(run: (db: SampleDb) => Promise<T>): Promise<T> {
  const client = portalClient();
  await client.connect();
  try {
    return await run(pgSampleDb(client));
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function pgSampleDb(client: Pick<Client, "query">): SampleDb {
  return {
    async open(input) {
      const result = await client.query<{ opened: SampleOpenRow }>(
        `SELECT portal_sample_open($1::bytea, $2, $3, $4, $5, $6, $7::jsonb, $8::integer) AS opened`,
        [input.tokenHash, input.email, input.name, input.company, input.ipHash, input.statementVersion, JSON.stringify(input.files), input.dailyLimit],
      );
      const row = result.rows[0]?.opened;
      if (row === undefined || row === null) throw new Error("portal_sample_open returned nothing.");
      if (row.outcome === "opened" && typeof row.submission_id === "string" && Array.isArray(row.files)) {
        return { outcome: "opened", submissionId: row.submission_id, files: row.files };
      }
      if (row.outcome === "limited_ip" || row.outcome === "limited_email" || row.outcome === "limited_global") return { outcome: row.outcome };
      throw new Error("portal_sample_open returned an unknown outcome.");
    },
    async sign(key, fileId) {
      const result = await client.query<{ outcome: string; declared_size: number | null }>(
        `SELECT outcome, declared_size FROM portal_sample_sign($1::uuid, $2::bytea, $3::uuid)`,
        [key.submissionId, key.tokenHash, fileId],
      );
      const row = result.rows[0];
      if (row?.outcome === "ok" && typeof row.declared_size === "number") return { outcome: "ok", declaredSize: row.declared_size };
      if (row?.outcome === "unknown" || row?.outcome === "closed" || row?.outcome === "limit") return { outcome: row.outcome };
      throw new Error("portal_sample_sign returned an unknown outcome.");
    },
    async claimFinalize(key) {
      const result = await client.query<{ outcome: string; lease: string | null }>(
        `SELECT outcome, lease::text AS lease FROM portal_sample_claim_finalize($1::uuid, $2::bytea)`,
        [key.submissionId, key.tokenHash],
      );
      const row = result.rows[0];
      if (row?.outcome === "claimed" && typeof row.lease === "string") return { outcome: "claimed", lease: row.lease };
      if (row?.outcome === "busy" || row?.outcome === "done" || row?.outcome === "expired" || row?.outcome === "unknown") return { outcome: row.outcome };
      throw new Error("portal_sample_claim_finalize returned an unknown outcome.");
    },
    async uncheckedFiles(key, lease) {
      const result = await client.query<{ file_id: string; declared_size: number }>(
        `SELECT file_id::text AS file_id, declared_size FROM portal_sample_unchecked_files($1::uuid, $2::bytea, $3::uuid)`,
        [key.submissionId, key.tokenHash, lease],
      );
      return result.rows.map((row) => ({ fileId: row.file_id, declaredSize: row.declared_size }));
    },
    async recordFile(key, lease, fileId, check) {
      const result = await client.query<{ recorded: boolean | null }>(
        `SELECT portal_sample_record_file($1::uuid, $2::bytea, $3::uuid, $4::uuid, $5, $6::integer, $7, $8, $9::uuid) AS recorded`,
        [
          key.submissionId,
          key.tokenHash,
          lease,
          fileId,
          check.passed ? null : check.reason,
          check.byteSize,
          check.incomingVersion,
          check.passed ? check.keptVersion : null,
          check.passed ? check.keptAttempt : null,
        ],
      );
      return result.rows[0]?.recorded === true;
    },
    async releaseFinalize(key, lease) {
      await client.query(`SELECT portal_sample_release_finalize($1::uuid, $2::bytea, $3::uuid)`, [key.submissionId, key.tokenHash, lease]);
    },
    async finish(key, lease, confirm) {
      const result = await client.query<{ status: string | null }>(
        `SELECT portal_sample_finish($1::uuid, $2::bytea, $3::uuid, $4::boolean) AS status`,
        [key.submissionId, key.tokenHash, lease, confirm],
      );
      const status = result.rows[0]?.status;
      return status === "received" || status === "rejected" ? status : null;
    },
    async result(key) {
      const found = await client.query<{ result: SampleResult | null }>(`SELECT portal_sample_result($1::uuid, $2::bytea) AS result`, [
        key.submissionId,
        key.tokenHash,
      ]);
      return found.rows[0]?.result ?? null;
    },
    async claimEmail(key, kind) {
      const result = await client.query<{ details: SampleEmailDetails | null }>(
        `SELECT portal_sample_claim_email($1::uuid, $2::bytea, $3) AS details`,
        [key.submissionId, key.tokenHash, kind],
      );
      return result.rows[0]?.details ?? null;
    },
    async recordEmail(key, kind, sent) {
      await client.query(`SELECT portal_sample_record_email($1::uuid, $2::bytea, $3, $4::boolean)`, [key.submissionId, key.tokenHash, kind, sent]);
    },
  };
}

type SampleOpenRow = { outcome: string; submission_id?: string; files?: { id: string; name: string; size: number }[] } | null;
