import { GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { UPLOAD_MAX_BYTES, UPLOAD_MIN_BYTES } from "./upload-limits";

export { UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES, UPLOAD_MIN_BYTES } from "./upload-limits";
export const UPLOAD_EXPIRES_SECONDS = 300;
export const PDF_CONTENT_TYPE = "application/pdf";

const REGION = "us-east-2";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CUSTOMER = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The form the browser posts to S3. The policy inside `fields` fixes the key, type, size range and encryption. */
export type SignedUploadPost = { url: string; fields: Record<string, string> };

/**
 * The portal's S3 access for uploads: sign one POST, then check what arrived.
 * The credentials are the dd-portal IAM user's: PutObject and GetObject under uploads/ only.
 * Nothing here reads more than the first five bytes of an upload.
 */
export type PortalUploadStore = {
  sign(key: string): Promise<SignedUploadPost>;
  /** Size of the object, or null when it is not there. */
  head(key: string): Promise<{ size: number } | null>;
  /** Bytes 0 to 4, or null when the object is not there. */
  firstBytes(key: string): Promise<Uint8Array | null>;
};

/** uploads/<customer id>/<upload id>.pdf. The customer id comes from the verified session, the upload id from the server. */
export function uploadKey(customerId: string, uploadId: string): string {
  const customer = customerId.toLowerCase();
  const upload = uploadId.toLowerCase();
  if (!CUSTOMER.test(customer) || !UUID.test(upload)) throw new Error("The upload key needs a customer id and a server upload id.");
  return `uploads/${customer}/${upload}.pdf`;
}

export function isUploadId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** Null when the portal is not configured for uploads. Uses the same bucket and keys as report downloads. */
export function portalUploadStore(): PortalUploadStore | null {
  const bucket = process.env.PORTAL_REPORT_BUCKET;
  if (bucket === undefined || bucket === "") return null;
  if (!present(process.env.AWS_ACCESS_KEY_ID) || !present(process.env.AWS_SECRET_ACCESS_KEY)) return null;
  return s3UploadStore(new S3Client({ region: REGION }), bucket);
}

export function s3UploadStore(client: S3Client, bucket: string): PortalUploadStore {
  /** Bytes 0-4. Null for a missing key: NoSuchKey, or AccessDenied, which S3 gives without s3:ListBucket.
   * Any other error (bad or expired keys, a signature problem, an outage) is thrown. */
  const readFirst = async (key: string): Promise<Uint8Array | null> => {
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: "bytes=0-4" }));
      if (out.Body === undefined) return null;
      return (await out.Body.transformToByteArray()).subarray(0, 5);
    } catch (error) {
      if (isMissing(error) || codeOf(error) === "AccessDenied") return null;
      throw error;
    }
  };
  const own = (key: string) => {
    if (!/^uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/.test(key)) throw new Error("Only an upload key is signed or read.");
  };
  return {
    async sign(key) {
      own(key);
      const post = await createPresignedPost(client, {
        Bucket: bucket,
        Key: key,
        Expires: UPLOAD_EXPIRES_SECONDS,
        Fields: { "Content-Type": PDF_CONTENT_TYPE, "x-amz-server-side-encryption": "AES256" },
        Conditions: [
          ["content-length-range", UPLOAD_MIN_BYTES, UPLOAD_MAX_BYTES],
          ["eq", "$Content-Type", PDF_CONTENT_TYPE],
          ["eq", "$x-amz-server-side-encryption", "AES256"],
        ],
      });
      return { url: post.url, fields: post.fields };
    },
    async head(key) {
      own(key);
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return typeof out.ContentLength === "number" ? { size: out.ContentLength } : null;
      } catch (error) {
        if (isMissing(error)) return null;
        // Without s3:ListBucket, S3 answers a missing key with 403, and a HEAD error has no code to tell
        // that from a credential problem. The ranged read below returns the code.
        if (statusOf(error) === 403 && (await readFirst(key)) === null) return null;
        throw error;
      }
    },
    async firstBytes(key) {
      own(key);
      return readFirst(key);
    },
  };
}

function present(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

export function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: unknown };
  return record.name === "NoSuchKey" || record.name === "NotFound" || statusOf(error) === 404;
}

export function statusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  return typeof status === "number" ? status : null;
}

export function codeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as { Code?: unknown; name?: unknown };
  if (typeof record.Code === "string") return record.Code;
  return typeof record.name === "string" ? record.name : null;
}
