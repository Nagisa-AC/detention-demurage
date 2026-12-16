import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { SAMPLE_MIN_BYTES } from "./sample-limits";
import { PDF_CONTENT_TYPE, UPLOAD_EXPIRES_SECONDS, codeOf, isMissing, statusOf, type SignedUploadPost } from "./upload-store";

const REGION = "us-east-2";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INCOMING = /^samples\/incoming\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/;
const KEPT = /^samples\/kept\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/;

/** One stored version of an incoming object. Every later read names `versionId`, never "the latest". */
export type SampleObject = { size: number; versionId: string; etag: string };

/**
 * The portal's S3 access for sample audits.
 * The browser posts to samples/incoming/. A presigned POST can be used again until it expires, so that key
 * can change after it was checked. Finalize therefore checks one version and copies that exact version to
 * samples/kept/, where nothing is ever signed. The database stores the kept copy's version id.
 * Nothing here reads more than the first five bytes, and nothing reads samples/kept/ at all.
 */
export type SampleStore = {
  /** A POST for one incoming key, capped at the file's declared size. */
  sign(key: string, maxBytes: number): Promise<SignedUploadPost>;
  /** The current version at an incoming key, or null when nothing is there. Any other failure throws. */
  head(key: string): Promise<SampleObject | null>;
  /** Bytes 0 to 4 of that version, or null when the version is gone. Any other failure throws. */
  firstBytes(key: string, versionId: string): Promise<Uint8Array | null>;
  /** Copies that exact version to the kept key. Returns the copy's version id. */
  keep(from: string, object: SampleObject, to: string): Promise<{ versionId: string }>;
};

/** samples/incoming/<submission id>/<file id>.pdf. Both ids come from the database. */
export function sampleIncomingKey(submissionId: string, fileId: string): string {
  return `samples/incoming/${ids(submissionId, fileId)}.pdf`;
}

/** samples/kept/<submission id>/<file id>.pdf. The same text the database CHECK builds. */
export function sampleKeptKey(submissionId: string, fileId: string): string {
  return `samples/kept/${ids(submissionId, fileId)}.pdf`;
}

function ids(submissionId: string, fileId: string): string {
  const submission = submissionId.toLowerCase();
  const file = fileId.toLowerCase();
  if (!UUID.test(submission) || !UUID.test(file)) throw new Error("A sample key needs a server submission id and file id.");
  return `${submission}/${file}`;
}

export function isSampleId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** Null when the portal is not configured for S3. The same bucket and keys as portal uploads. */
export function sampleStore(): SampleStore | null {
  const bucket = process.env.PORTAL_REPORT_BUCKET;
  if (bucket === undefined || bucket === "") return null;
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) return null;
  return s3SampleStore(new S3Client({ region: REGION }), bucket);
}

export function s3SampleStore(client: S3Client, bucket: string): SampleStore {
  const incoming = (key: string) => {
    if (!INCOMING.test(key)) throw new Error("Only a sample incoming key is signed or read.");
  };
  /** True when nothing is at the key: NoSuchKey, or AccessDenied, which S3 gives without s3:ListBucket. */
  const absent = async (key: string): Promise<boolean> => {
    try {
      await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: "bytes=0-0" }));
      return false;
    } catch (error) {
      if (isMissing(error) || codeOf(error) === "AccessDenied") return true;
      throw error;
    }
  };
  return {
    async sign(key, maxBytes) {
      incoming(key);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < SAMPLE_MIN_BYTES) throw new Error("The size cap is not valid.");
      const post = await createPresignedPost(client, {
        Bucket: bucket,
        Key: key,
        Expires: UPLOAD_EXPIRES_SECONDS,
        Fields: { "Content-Type": PDF_CONTENT_TYPE, "x-amz-server-side-encryption": "AES256" },
        Conditions: [
          ["content-length-range", SAMPLE_MIN_BYTES, maxBytes],
          ["eq", "$Content-Type", PDF_CONTENT_TYPE],
          ["eq", "$x-amz-server-side-encryption", "AES256"],
        ],
      });
      return { url: post.url, fields: post.fields };
    },
    async head(key) {
      incoming(key);
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        if (typeof out.ContentLength !== "number") throw new Error("S3 gave no size for the object.");
        // No version id means the bucket is not versioned. Then nothing could pin what was checked. Fail closed.
        if (!out.VersionId || out.VersionId === "null" || !out.ETag) throw new Error("The bucket must be versioned for sample audits.");
        return { size: out.ContentLength, versionId: out.VersionId, etag: out.ETag };
      } catch (error) {
        if (isMissing(error)) return null;
        // A HEAD error carries no code, so a 403 could be a missing key or a credential problem. The read tells them apart.
        if (statusOf(error) === 403 && (await absent(key))) return null;
        throw error;
      }
    },
    async firstBytes(key, versionId) {
      incoming(key);
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId, Range: "bytes=0-4" }));
        if (out.Body === undefined) throw new Error("S3 gave no body for the object.");
        return (await out.Body.transformToByteArray()).subarray(0, 5);
      } catch (error) {
        if (codeOf(error) === "NoSuchVersion" || codeOf(error) === "NoSuchKey") return null;
        throw error;
      }
    },
    async keep(from, object, to) {
      incoming(from);
      if (!KEPT.test(to)) throw new Error("A checked sample is kept only under samples/kept/.");
      const out = await client.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: to,
          CopySource: `${bucket}/${from}?versionId=${encodeURIComponent(object.versionId)}`,
          CopySourceIfMatch: object.etag,
          ServerSideEncryption: "AES256",
          ContentType: PDF_CONTENT_TYPE,
          MetadataDirective: "REPLACE",
        }),
      );
      if (!out.VersionId || out.VersionId === "null") throw new Error("The bucket must be versioned for sample audits.");
      return { versionId: out.VersionId };
    },
  };
}
