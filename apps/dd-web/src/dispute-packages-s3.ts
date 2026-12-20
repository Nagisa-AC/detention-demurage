import { CopyObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { PackageObjects } from "./dispute-packages";

/**
 * The S3 side of preparing a package: copy a stored file to its frozen key under disputes/packages/, only when
 * nothing is there yet, and read back S3's own SHA-256 of the copy. A source with a pinned version (the
 * authorization) is copied at that version.
 */
export function s3PackageObjects(client: S3Client, bucket: string): PackageObjects {
  return {
    async copy({ sourceKey, sourceVersionId, destKey }) {
      const path = sourceKey.split("/").map((part) => encodeURIComponent(part)).join("/");
      const version = sourceVersionId === null || sourceVersionId === "" ? "" : `?versionId=${encodeURIComponent(sourceVersionId)}`;
      const out = await client.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: destKey,
          CopySource: `${bucket}/${path}${version}`,
          IfNoneMatch: "*",
          ChecksumAlgorithm: "SHA256",
          ContentType: "application/pdf",
          MetadataDirective: "REPLACE",
        }),
      );
      const versionId = out.VersionId ?? null;
      let checksum = out.CopyObjectResult?.ChecksumSHA256 ?? null;
      let bytes: number | null = null;
      if (versionId !== null) {
        const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: destKey, VersionId: versionId, ChecksumMode: "ENABLED" }));
        checksum = head.ChecksumSHA256 ?? checksum;
        bytes = head.ContentLength ?? null;
      }
      return { versionId, sha256: checksum === null ? null : hexOf(checksum), bytes };
    },
  };
}

/** S3 gives the SHA-256 as base64. Null when it is not one. */
export function hexOf(base64: string): string | null {
  const bytes = Buffer.from(base64, "base64");
  return bytes.length === 32 ? bytes.toString("hex") : null;
}
