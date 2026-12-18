import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

/**
 * The portal's read of a dispute package's frozen attachment copy (D3a-2). Always one exact version: the key and
 * version id come only from portal_dispute_attachment, which returns them to an active approver of that package's
 * customer. The dd-portal IAM user can read disputes/packages/* and nothing else under disputes/; the key alone
 * cannot tell customers apart, so the database decides.
 */
export type DisputeObject = { body: ReadableStream<Uint8Array>; contentLength: number | null };

export type PortalDisputeStore = {
  getVersion(key: string, versionId: string): Promise<DisputeObject | null>;
};

const REGION = "us-east-2";
const PREFIX = "disputes/packages/";

/** Null when the portal is not configured to read the bucket. */
export function portalDisputeStore(): PortalDisputeStore | null {
  const bucket = process.env.PORTAL_REPORT_BUCKET;
  if (bucket === undefined || bucket === "") return null;
  if (!present(process.env.AWS_ACCESS_KEY_ID) || !present(process.env.AWS_SECRET_ACCESS_KEY)) return null;
  return s3DisputeStore(new S3Client({ region: REGION }), bucket);
}

export function s3DisputeStore(client: Pick<S3Client, "send">, bucket: string): PortalDisputeStore {
  return {
    async getVersion(key, versionId) {
      if (!key.startsWith(PREFIX) || key.includes("..") || versionId === "" || versionId === "null") return null;
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }));
        if (out.Body === undefined || out.Body === null || typeof out.Body.transformToWebStream !== "function") return null;
        return { body: out.Body.transformToWebStream(), contentLength: typeof out.ContentLength === "number" ? out.ContentLength : null };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
  };
}

function present(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? String(error.name) : "";
  return name === "NoSuchKey" || name === "NotFound" || name === "NoSuchVersion";
}
