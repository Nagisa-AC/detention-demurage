import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Client } from "pg";
import { portalClient } from "./query";

/**
 * The public sample report link (E3b-1a). dd_portal cannot read the tables: portal_sample_report_open looks the
 * link up by the token's sha256 alone, records the attempt, applies the rate limits and returns one PDF key.
 */
export type SampleReportOpened =
  | { outcome: "opened"; key: string; company: string; reportNumber: string }
  | { outcome: "refused" | "limited" };

export type SampleReportDb = {
  open(tokenHash: Buffer, ipHash: string): Promise<SampleReportOpened>;
};

/** A sample report key: samples/reports/<customer id>/<export id>.pdf. Nothing else is ever read. */
const SAMPLE_REPORT = /^samples\/reports\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/;

/** One connection as dd_portal for one request. */
export async function withSampleReportDb<T>(run: (db: SampleReportDb) => Promise<T>): Promise<T> {
  const client = portalClient();
  await client.connect();
  try {
    return await run(pgSampleReportDb(client));
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function pgSampleReportDb(client: Pick<Client, "query">): SampleReportDb {
  return {
    async open(tokenHash, ipHash) {
      const result = await client.query<{ opened: Record<string, unknown> | null }>(
        `SELECT portal_sample_report_open($1::bytea, $2) AS opened`,
        [tokenHash, ipHash],
      );
      const row = result.rows[0]?.opened;
      if (row?.outcome === "opened" && typeof row.key === "string" && typeof row.company === "string" && typeof row.report_number === "string") {
        return { outcome: "opened", key: row.key, company: row.company, reportNumber: row.report_number };
      }
      if (row?.outcome === "refused" || row?.outcome === "limited") return { outcome: row.outcome };
      throw new Error("portal_sample_report_open returned an unknown outcome.");
    },
  };
}

/** Opens one stored sample report as a stream. Null when the object is missing or the key is not a sample report's. */
export type SampleReportStore = {
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
};

const REGION = "us-east-2";

/** Null when the portal is not configured for S3. The dd-portal IAM user may only GetObject under samples/reports/ here. */
export function sampleReportStore(): SampleReportStore | null {
  const bucket = process.env.PORTAL_REPORT_BUCKET;
  if (bucket === undefined || bucket === "") return null;
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) return null;
  return s3SampleReportStore(new S3Client({ region: REGION }), bucket);
}

export function s3SampleReportStore(client: S3Client, bucket: string): SampleReportStore {
  return {
    async get(key) {
      if (!SAMPLE_REPORT.test(key)) return null;
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (out.Body === undefined || out.Body === null || typeof out.Body.transformToWebStream !== "function") return null;
        return out.Body.transformToWebStream();
      } catch (error) {
        const name = typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
        if (name === "NoSuchKey" || name === "NotFound") return null;
        throw error;
      }
    },
  };
}
