import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { isUuid } from "./intake/limits";
import { uploadConfig, webS3 } from "./intake/aws";
import type { ReviewSql } from "./review-data";

export type PdfSource = {
  findKey(customerId: string, invoiceId: string): Promise<string | null>;
  /** The stored key of one document of this customer. Manual entry reads the file before any invoice exists. */
  findDocumentKey?(customerId: string, documentId: string): Promise<string | null>;
  /**
   * For a sample audit file (a key under samples/kept/, or a converted customer's staged copy under
   * samples/converting/): the S3 VersionId stored on this customer's document,
   * or null when there is none or the prospect has expired. The file is opened only at that version.
   */
  sampleVersion?(customerId: string, key: string): Promise<string | null>;
  open(key: string, version?: string): Promise<ReadableStream<Uint8Array> | null>;
};

let source: PdfSource | null = null;

/** Test seam. Production reads Postgres and streams the object from S3. */
export function setPdfSource(next: PdfSource | null): void {
  source = next;
}

export async function openInvoicePdf(customerId: string, invoiceId: string): Promise<ReadableStream<Uint8Array> | null> {
  if (!isUuid(customerId) || !isUuid(invoiceId)) return null;
  const active = source ?? productionSource();
  const key = await active.findKey(customerId, invoiceId);
  return openKey(active, customerId, key);
}

/** A customer's file under documents/<customer>/, or a sample audit prospect's file at its exact stored version. */
async function openKey(active: PdfSource, customerId: string, key: string | null): Promise<ReadableStream<Uint8Array> | null> {
  if (key === null) return null;
  if (isDocumentKey(customerId, key)) return active.open(key);
  if (!isSampleKey(key) || active.sampleVersion === undefined) return null;
  const version = await active.sampleVersion(customerId, key);
  if (version === null || version === "") return null;
  return active.open(key, version);
}

/**
 * The PDF of one stored document, for the manual entry page. Scoped to the customer and the document id;
 * it never takes a storage key from the request, and the key must be under that customer's documents/.
 */
export async function openDocumentPdf(customerId: string, documentId: string): Promise<ReadableStream<Uint8Array> | null> {
  if (!isUuid(customerId) || !isUuid(documentId)) return null;
  const active = source ?? productionSource();
  if (active.findDocumentKey === undefined) return null;
  const key = await active.findDocumentKey(customerId, documentId);
  return openKey(active, customerId, key);
}

/**
 * The stored version of a sample audit file, only while its prospect is active. Read from this customer's own
 * Document row; an expired prospect's files are not shown.
 */
export async function findSampleVersion(sql: ReviewSql, customerId: string, key: string): Promise<string | null> {
  const result = await sql.query<{ storage_version: string | null }>(
    `SELECT d.storage_version
     FROM "Document" d
     WHERE d.customer_id = $1 AND d.storage_key = $2 AND d.storage_version IS NOT NULL
       AND (
         sample_prospect_state(d.customer_id) = 'active'
         -- A converted customer's document reads its staged copy until the worker moves it (E3b-1b).
         OR (sample_prospect_state(d.customer_id) = 'converted' AND d.storage_key LIKE 'samples/converting/%')
       )`,
    [customerId, key],
  );
  return result.rows[0]?.storage_version ?? null;
}

export async function findStoredDocumentKey(sql: ReviewSql, customerId: string, documentId: string): Promise<string | null> {
  const result = await sql.query<{ storage_key: string | null }>(
    `SELECT d.storage_key FROM "Document" d WHERE d.id = $1 AND d.customer_id = $2`,
    [documentId, customerId],
  );
  return result.rows[0]?.storage_key ?? null;
}

export async function findDocumentKey(sql: ReviewSql, customerId: string, invoiceId: string): Promise<string | null> {
  const result = await sql.query<{ storage_key: string | null }>(
    `SELECT d.storage_key
     FROM "Invoice" i
     JOIN "Document" d ON d.id = i.document_id
     WHERE i.id = $1 AND i.customer_id = $2 AND d.customer_id = $2`,
    [invoiceId, customerId],
  );
  return result.rows[0]?.storage_key ?? null;
}

export function isDocumentKey(customerId: string, key: string): boolean {
  const prefix = `documents/${customerId}/`;
  return key.startsWith(prefix) && !key.includes("..") && key.length > prefix.length;
}

export function isSampleKey(key: string): boolean {
  return (key.startsWith("samples/kept/") || key.startsWith("samples/converting/")) && !key.includes("..") && key.endsWith(".pdf");
}

function productionSource(): PdfSource {
  return {
    async findKey(customerId, invoiceId) {
      const { withReviewDb } = await import("./review-data");
      const key = await withReviewDb((sql) => findDocumentKey(sql, customerId, invoiceId));
      return key ?? null;
    },
    async findDocumentKey(customerId, documentId) {
      const { withReviewDb } = await import("./review-data");
      const key = await withReviewDb((sql) => findStoredDocumentKey(sql, customerId, documentId));
      return key ?? null;
    },
    async sampleVersion(customerId, key) {
      const { withReviewDb } = await import("./review-data");
      const version = await withReviewDb((sql) => findSampleVersion(sql, customerId, key));
      return version ?? null;
    },
    open: openStoredObject,
  };
}

async function openStoredObject(key: string, version?: string): Promise<ReadableStream<Uint8Array> | null> {
  const config = uploadConfig();
  if (config === null) return null;
  // A sample audit file is never read without its version.
  if (isSampleKey(key) && (version === undefined || version === "")) return null;
  const body = await getObject(webS3(), config.bucket, key, version);
  if (body === null || typeof body.transformToWebStream !== "function") return null;
  return body.transformToWebStream();
}

async function getObject(client: S3Client, bucket: string, key: string, version?: string) {
  try {
    const out = await client.send(
      new GetObjectCommand(version === undefined ? { Bucket: bucket, Key: key } : { Bucket: bucket, Key: key, VersionId: version }),
    );
    return out.Body ?? null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return record.name === "NotFound" || record.name === "NoSuchKey" || record.name === "NoSuchVersion" || record.$metadata?.httpStatusCode === 404;
}
