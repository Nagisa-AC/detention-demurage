import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Client } from "pg";
import { uploadConfig, webS3 } from "./intake/aws";
import { isUuid } from "./intake/limits";
import { isEvidenceKey } from "./evidence";

const TYPES = new Set(["application/pdf", "image/png", "image/jpeg"]);

export async function openEvidenceDownload(
  customerId: string,
  evidenceId: string,
): Promise<{ stream: ReadableStream<Uint8Array>; contentType: string } | null> {
  if (!isUuid(customerId) || !isUuid(evidenceId)) return null;
  const config = uploadConfig();
  if (config === null) return null;
  const client = new Client({ connectionString: config.databaseUrl });
  await client.connect();
  let row: { storage_key: string | null; content_type: string | null } | undefined;
  try {
    const result = await client.query<{ storage_key: string | null; content_type: string | null }>(
      `SELECT storage_key, content_type FROM "Evidence" WHERE id = $1 AND customer_id = $2`,
      [evidenceId, customerId],
    );
    row = result.rows[0];
  } finally {
    await client.end();
  }
  if (row === undefined || row.storage_key === null || row.content_type === null) return null;
  if (!TYPES.has(row.content_type) || !isEvidenceKey(customerId, row.storage_key)) return null;
  const stream = await openStored(webS3(), config.bucket, row.storage_key);
  if (stream === null) return null;
  return { stream, contentType: row.content_type };
}

async function openStored(client: S3Client, bucket: string, key: string): Promise<ReadableStream<Uint8Array> | null> {
  try {
    const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const body = out.Body;
    if (body === undefined || typeof body.transformToWebStream !== "function") return null;
    return body.transformToWebStream();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return record.name === "NotFound" || record.name === "NoSuchKey" || record.$metadata?.httpStatusCode === 404;
}
