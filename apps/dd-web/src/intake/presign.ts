import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { PDF_CONTENT_TYPE } from "./limits";

const SIGNED = new Set(["content-type", "content-length", "x-amz-checksum-sha256"]);

/** Sign a 60-second PUT. The caller supplies the client. Production uses the dd-web access key. */
export async function presignPdfPut(input: {
  client: S3Client;
  bucket: string;
  key: string;
  contentLength: number;
  checksumBase64: string;
}): Promise<string> {
  return signPut({
    client: input.client,
    bucket: input.bucket,
    key: input.key,
    contentType: PDF_CONTENT_TYPE,
    contentLength: input.contentLength,
    checksumBase64: input.checksumBase64,
  });
}

/** Sign a 60-second PUT for a content type the caller has already allowed. */
export async function signPut(input: {
  client: S3Client;
  bucket: string;
  key: string;
  contentType: string;
  contentLength: number;
  checksumBase64: string;
}): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: input.bucket,
    Key: input.key,
    ContentType: input.contentType,
    ContentLength: input.contentLength,
    ChecksumSHA256: input.checksumBase64,
  });
  return getSignedUrl(input.client, command, {
    expiresIn: 60,
    signableHeaders: SIGNED,
    unhoistableHeaders: SIGNED,
  });
}
