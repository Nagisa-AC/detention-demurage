import { GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { SentObjects } from "./dispute-sending";

/**
 * The S3 side of sending: read a pinned copy at its exact version, and store the email under
 * disputes/sent/<attempt>.eml only when nothing is there yet. dd-web may write and read that prefix, never delete.
 */
export function s3SentObjects(client: S3Client, bucket: string): SentObjects {
  return {
    async read({ key, versionId }) {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }));
      if (out.Body === undefined) throw new Error("The stored file is empty.");
      return out.Body.transformToByteArray();
    },
    async put({ key, bytes }) {
      const out = await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, IfNoneMatch: "*", ContentType: "message/rfc822", ChecksumAlgorithm: "SHA256" }),
      );
      return { versionId: out.VersionId ?? null };
    },
  };
}
