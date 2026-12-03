import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

/** Reads a stored report file. Null when the object is missing. */
export type PortalReportStore = {
  get(key: string): Promise<Uint8Array | null>;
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
        if (out.Body === undefined || out.Body === null || typeof out.Body.transformToByteArray !== "function") return null;
        return await out.Body.transformToByteArray();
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
