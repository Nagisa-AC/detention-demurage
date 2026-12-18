import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { RepresentationObjects } from "./dispute-representation";

/** The S3 side of storing an authorization or a carrier's confirmation. Same checks as evidence/, plus version ids. */
export function s3RepresentationStore(client: S3Client, bucket: string): RepresentationObjects {
  return {
    async head(key) {
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }));
        return {
          etag: out.ETag ?? "",
          contentLength: out.ContentLength ?? 0,
          checksumSha256Base64: out.ChecksumSHA256 ?? null,
          versionId: out.VersionId ?? null,
        };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async readPrefix(key, etag, length) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${length - 1}`, IfMatch: etag }));
        const bytes = await out.Body?.transformToByteArray();
        return bytes === undefined ? null : bytes;
      } catch (error) {
        if (isMissing(error) || isPrecondition(error)) return null;
        throw error;
      }
    },
    async copyIfAbsent(sourceKey, destKey, sourceEtag) {
      try {
        const out = await client.send(
          new CopyObjectCommand({
            Bucket: bucket,
            Key: destKey,
            CopySource: `${bucket}/${sourceKey.split("/").map((part) => encodeURIComponent(part)).join("/")}`,
            CopySourceIfMatch: sourceEtag,
            IfNoneMatch: "*",
            ChecksumAlgorithm: "SHA256",
          }),
        );
        return { kind: "copied", versionId: out.VersionId ?? null };
      } catch (error) {
        if (isPrecondition(error)) return { kind: "precondition" };
        throw error;
      }
    },
  };
}

/** Streams a stored file at the exact version its row pins. Null if that version is gone. */
export async function openRepresentationFile(
  client: S3Client,
  bucket: string,
  key: string,
  versionId: string,
): Promise<ReadableStream<Uint8Array> | null> {
  try {
    const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }));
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
  return record.name === "NotFound" || record.name === "NoSuchKey" || record.name === "NoSuchVersion" || record.$metadata?.httpStatusCode === 404;
}

function isPrecondition(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return record.name === "PreconditionFailed" || record.$metadata?.httpStatusCode === 412;
}
