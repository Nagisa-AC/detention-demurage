import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { EvidenceHead, EvidenceObjects } from "./evidence";

export function s3EvidenceStore(client: S3Client, bucket: string): EvidenceObjects {
  return {
    async head(key) {
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }));
        const head: EvidenceHead = {
          etag: out.ETag ?? "",
          contentLength: out.ContentLength ?? 0,
          checksumSha256Base64: out.ChecksumSHA256 ?? null,
        };
        return head;
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async readPrefix(key, etag, length) {
      try {
        const out = await client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            Range: `bytes=0-${length - 1}`,
            IfMatch: etag,
          }),
        );
        const bytes = await out.Body?.transformToByteArray();
        return bytes === undefined ? null : bytes;
      } catch (error) {
        if (isMissing(error) || isPrecondition(error)) return null;
        throw error;
      }
    },
    async copyIfAbsent(sourceKey, destKey, sourceEtag) {
      try {
        await client.send(
          new CopyObjectCommand({
            Bucket: bucket,
            Key: destKey,
            CopySource: copySource(bucket, sourceKey),
            CopySourceIfMatch: sourceEtag,
            IfNoneMatch: "*",
            ChecksumAlgorithm: "SHA256",
          }),
        );
        return "copied";
      } catch (error) {
        if (isPrecondition(error)) return "precondition";
        throw error;
      }
    },
  };
}

function copySource(bucket: string, key: string): string {
  return `${bucket}/${key.split("/").map((part) => encodeURIComponent(part)).join("/")}`;
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return record.name === "NotFound" || record.name === "NoSuchKey" || record.$metadata?.httpStatusCode === 404;
}

function isPrecondition(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return record.name === "PreconditionFailed" || record.$metadata?.httpStatusCode === 412;
}
