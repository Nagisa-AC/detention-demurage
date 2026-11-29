import { Client } from "pg";
import { uploadConfig, webS3 } from "../../../../intake/aws";
import { json, readBody } from "../../../../intake/http";
import { EXPIRES_MESSAGE, isSha256, isUuid } from "../../../../intake/limits";
import { isSessionRequired, requireSession } from "../../../../session";
import { EVIDENCE_SOURCES, type EvidenceSource } from "../../../../events";
import {
  EVIDENCE_TYPES,
  confirmEvidence,
  pgEvidenceDb,
  type EvidenceRejectReason,
} from "../../../../evidence";
import { s3EvidenceStore } from "../../../../evidence-s3";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  let actor: string;
  try {
    const session = await requireSession({ path: "/api/evidence/confirm", kind: "route" });
    actor = session.name;
  } catch (error) {
    if (isSessionRequired(error)) return new Response(null, { status: 401, headers: { "cache-control": "no-store" } });
    throw error;
  }
  const body = await readBody(request);
  if (!body.ok) return json(400, { error: "The request is not valid." });
  const fields = readConfirm(body.value);
  if (fields === null) return json(400, { error: "The request is not valid." });
  const config = uploadConfig();
  if (config === null) return json(503, { error: "Upload is not configured." });
  const client = new Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    const result = await confirmEvidence({
      ...fields,
      actor,
      objects: s3EvidenceStore(webS3(), config.bucket),
      db: pgEvidenceDb(client),
    });
    if (result.kind === "rejected") {
      const status = result.reason === "missing_trip" || result.reason === "wrong_customer" ? 404 : 422;
      return json(status, { accepted: false, error: rejectMessage(result.reason) });
    }
    return json(200, { accepted: true, evidenceId: result.evidenceId, duplicate: result.duplicate });
  } finally {
    await client.end();
  }
}

function readConfirm(body: unknown): {
  tripId: string;
  customerId: string;
  uploadId: string;
  sha256: string;
  byteSize: number;
  contentType: string;
  capturedOn: string;
  source: string;
} | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const tripId = record.tripId;
  const customerId = record.customerId;
  const uploadId = record.uploadId;
  const sha256 = record.sha256;
  const byteSize = record.byteSize;
  const contentType = record.contentType;
  const capturedOn = record.capturedOn;
  const source = record.source;
  if (typeof tripId !== "string" || !isUuid(tripId)) return null;
  if (typeof customerId !== "string" || !isUuid(customerId)) return null;
  if (typeof uploadId !== "string" || !isUuid(uploadId)) return null;
  if (typeof sha256 !== "string" || !isSha256(sha256)) return null;
  if (typeof byteSize !== "number" || !Number.isSafeInteger(byteSize)) return null;
  if (typeof contentType !== "string" || !EVIDENCE_TYPES.includes(contentType as (typeof EVIDENCE_TYPES)[number])) return null;
  if (typeof capturedOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(capturedOn)) return null;
  if (typeof source !== "string" || !EVIDENCE_SOURCES.includes(source as EvidenceSource)) return null;
  return { tripId, customerId, uploadId, sha256, byteSize, contentType, capturedOn, source };
}

function rejectMessage(reason: EvidenceRejectReason): string {
  if (reason === "missing_trip" || reason === "wrong_customer") return "That trip was not found.";
  if (reason === "size") return "This file is over 20 MB.";
  if (reason === "type") return "This file is not a PDF, PNG, or JPEG.";
  return EXPIRES_MESSAGE;
}
