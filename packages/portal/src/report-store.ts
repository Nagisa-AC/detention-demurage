import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

/**
 * Opens a stored report file as a stream. Null when the object is missing.
 * The body is never read into memory here: Vercel caps a buffered function response at 4.5 MB.
 */
export type PortalReportStore = {
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
};

const REGION = "us-east-2";

/**
 * The portal's read of stored reports. The keys come from the portal_report view only.
 * The credentials are the dd-portal IAM user's, which can only GetObject under reports/.
 * The SDK reads them from the environment. Null when the portal is not configured for downloads.
 */
export function portalReportStore(): PortalReportStore | null {
  const bucket = process.env.PORTAL_REPORT_BUCKET;
  if (bucket === undefined || bucket === "") return null;
  if (!present(process.env.AWS_ACCESS_KEY_ID) || !present(process.env.AWS_SECRET_ACCESS_KEY)) return null;
  return s3ReportStore(new S3Client({ region: REGION }), bucket);
}

export function s3ReportStore(client: S3Client, bucket: string): PortalReportStore {
  return {
    async get(key) {
      if (!key.startsWith("reports/")) return null;
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (out.Body === undefined || out.Body === null || typeof out.Body.transformToWebStream !== "function") return null;
        return out.Body.transformToWebStream();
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
  return name === "NoSuchKey" || name === "NotFound";
}
