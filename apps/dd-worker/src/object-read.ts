import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";

/**
 * Reads a document's PDF. A sample audit file (under samples/) is read only at its stored VersionId, so a later
 * object under the same key is never read in its place. Any other document has no version and reads the current object.
 */
export function documentReader(s3: S3Client, bucket: string): (key: string, version: string | null) => Promise<Uint8Array> {
  return async (key, version) => {
    const out = await s3.send(versionedGet(bucket, key, version));
    const bytes = await out.Body?.transformToByteArray();
    if (bytes === undefined) throw new Error("The document object is empty.");
    return bytes;
  };
}

/** The GetObject for a document. Refuses a sample key without a version, and a version on any other key. */
export function versionedGet(bucket: string, key: string, version: string | null): GetObjectCommand {
  const sample = key.startsWith("samples/");
  if (sample && (version === null || version === "")) throw new Error("A sample audit file needs its stored version.");
  if (!sample && version !== null) throw new Error("Only sample audit files are read by version.");
  return new GetObjectCommand(version === null ? { Bucket: bucket, Key: key } : { Bucket: bucket, Key: key, VersionId: version });
}
