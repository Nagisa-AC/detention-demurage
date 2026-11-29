import { Client } from "pg";
import { issueEvidence, pgEvidenceDb, EVIDENCE_TYPES, type EvidenceRejectReason } from "../../../evidence";
import { uploadConfig, webS3 } from "../../../intake/aws";
import { json, readBody } from "../../../intake/http";
import { isSha256, isUuid } from "../../../intake/limits";
import { signPut } from "../../../intake/presign";
import { isSessionRequired, requireSession } from "../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  let actor: string;
  try {
    const session = await requireSession({ path: "/api/evidence", kind: "route" });
    actor = session.name;
  } catch (error) {
    if (isSessionRequired(error)) return new Response(null, { status: 401, headers: { "cache-control": "no-store" } });
    throw error;
  }
  const body = await readBody(request);
  if (!body.ok) return json(400, { error: "The request is not valid." });
  const fields = readIssue(body.value);
  if (fields === null) return json(400, { error: "The request is not valid." });
  const config = uploadConfig();
  if (config === null) return json(503, { error: "Upload is not configured." });
  const client = new Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    const result = await issueEvidence({
      ...fields,
      actor,
      db: pgEvidenceDb(client),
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
    if (result.kind === "rejected") return json(result.reason === "size" ? 400 : 404, { error: rejectMessage(result.reason) });
    if (result.kind === "duplicate") return json(200, { evidenceId: result.evidenceId, duplicate: true });
    return json(201, { uploadId: result.uploadId, url: result.url });
  } finally {
    await client.end();
  }
}

function readIssue(body: unknown): { tripId: string; customerId: string; sha256: string; byteSize: number; contentType: string } | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const tripId = record.tripId;
  const customerId = record.customerId;
  const sha256 = record.sha256;
  const byteSize = record.byteSize;
  const contentType = record.contentType;
  if (typeof tripId !== "string" || !isUuid(tripId)) return null;
  if (typeof customerId !== "string" || !isUuid(customerId)) return null;
  if (typeof sha256 !== "string" || !isSha256(sha256)) return null;
  if (typeof byteSize !== "number" || !Number.isSafeInteger(byteSize)) return null;
  if (typeof contentType !== "string" || !EVIDENCE_TYPES.includes(contentType as (typeof EVIDENCE_TYPES)[number])) return null;
  return { tripId, customerId, sha256, byteSize, contentType };
}

function rejectMessage(reason: EvidenceRejectReason): string {
  if (reason === "size") return "This file is over 20 MB.";
  if (reason === "type") return "Only a PDF, PNG, or JPEG can be uploaded.";
  return "That trip was not found.";
}
