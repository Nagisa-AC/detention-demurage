import { Client } from "pg";
import { issueRepresentationUpload, fileRejectMessage } from "../../../dispute-representation";
import { uploadConfig, webS3 } from "../../../intake/aws";
import { json, readBody } from "../../../intake/http";
import { isSha256, isUuid } from "../../../intake/limits";
import { signPut } from "../../../intake/presign";
import { isCustomer, purposeOf, sqlOf, refusal } from "../../../representation-routes";
import { requireSession, reviewerOf } from "../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Issues a presigned PUT to incoming/ for a signed authorization or a carrier's confirmation. Nothing is recorded yet. */
export async function POST(request: Request): Promise<Response> {
  try {
    // Only staff who can record the file may start an upload.
    reviewerOf(await requireSession({ path: "/api/representation-files", kind: "route" }));
  } catch (error) {
    const refused = refusal(error);
    if (refused !== null) return refused;
    throw error;
  }
  const body = await readBody(request);
  if (!body.ok || body.value === null || typeof body.value !== "object" || Array.isArray(body.value)) return json(400, { error: "The request is not valid." });
  const record = body.value as Record<string, unknown>;
  const purpose = purposeOf(record.purpose);
  const { customerId, sha256, byteSize, contentType } = record;
  if (purpose === null || typeof customerId !== "string" || !isUuid(customerId) || typeof sha256 !== "string" || !isSha256(sha256)) {
    return json(400, { error: "The request is not valid." });
  }
  if (typeof byteSize !== "number" || !Number.isSafeInteger(byteSize) || typeof contentType !== "string") return json(400, { error: "The request is not valid." });
  const config = uploadConfig();
  if (config === null) return json(503, { error: "Upload is not configured." });
  const client = new Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    if (!(await isCustomer(sqlOf(client), customerId))) return json(404, { error: "That customer was not found." });
  } finally {
    await client.end();
  }
  const result = await issueRepresentationUpload({
    purpose,
    customerId,
    sha256,
    byteSize,
    contentType,
    sign: (signed) =>
      signPut({
        client: webS3(),
        bucket: config.bucket,
        key: signed.key,
        contentType: signed.contentType,
        contentLength: signed.contentLength,
        checksumBase64: signed.checksumBase64,
      }),
  });
  if (result.kind === "rejected") return json(400, { error: fileRejectMessage(result.reason, purpose) });
  return json(201, { uploadId: result.uploadId, url: result.url });
}
