import { Client } from "pg";
import {
  authorizationFieldsProblem,
  evidenceFieldsProblem,
  fileRejectMessage,
  recordAuthorization,
  recordRepresentationEvidence,
  storeRepresentationFile,
  type AuthorizationFields,
  type EvidenceFields,
} from "../../../../dispute-representation";
import { s3RepresentationStore } from "../../../../dispute-representation-s3";
import { scheduleDisputeDrafts } from "../../../../dispute-drafts-hook";
import { uploadConfig, webS3 } from "../../../../intake/aws";
import { json, readBody } from "../../../../intake/http";
import { isSha256, isUuid } from "../../../../intake/limits";
import { isCustomer, purposeOf, sqlOf, refusal } from "../../../../representation-routes";
import { requireSession, reviewerOf, type Reviewer } from "../../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Checks the uploaded file, copies it to its final key, reads back the S3 version id, and records the row that
 * pins key, version id and SHA-256 (record_customer_authorization or record_carrier_representation_evidence).
 */
export async function POST(request: Request): Promise<Response> {
  let staff: Reviewer;
  try {
    staff = reviewerOf(await requireSession({ path: "/api/representation-files/confirm", kind: "route" }));
  } catch (error) {
    const refused = refusal(error);
    if (refused !== null) return refused;
    throw error;
  }
  const body = await readBody(request);
  if (!body.ok || body.value === null || typeof body.value !== "object" || Array.isArray(body.value)) return json(400, { error: "The request is not valid." });
  const record = body.value as Record<string, unknown>;
  const purpose = purposeOf(record.purpose);
  const { customerId, uploadId, sha256, byteSize, contentType } = record;
  if (
    purpose === null ||
    typeof customerId !== "string" ||
    !isUuid(customerId) ||
    typeof uploadId !== "string" ||
    !isUuid(uploadId) ||
    typeof sha256 !== "string" ||
    !isSha256(sha256) ||
    typeof byteSize !== "number" ||
    !Number.isSafeInteger(byteSize) ||
    typeof contentType !== "string"
  ) {
    return json(400, { error: "The request is not valid." });
  }
  const authorization = purpose === "authorization" ? authorizationFields(record) : null;
  const evidence = purpose === "carrier_evidence" ? evidenceFields(record) : null;
  const problem = authorization !== null ? authorizationFieldsProblem(authorization) : evidence !== null ? evidenceFieldsProblem(evidence) : "The request is not valid.";
  if (problem !== null) return json(422, { error: problem });

  const config = uploadConfig();
  if (config === null) return json(503, { error: "Upload is not configured." });
  const client = new Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    const sql = sqlOf(client);
    if (!(await isCustomer(sql, customerId))) return json(404, { error: "That customer was not found." });
    const stored = await storeRepresentationFile({
      purpose,
      customerId,
      uploadId,
      sha256,
      byteSize,
      contentType,
      objects: s3RepresentationStore(webS3(), config.bucket),
    });
    if (stored.kind === "rejected") return json(422, { error: fileRejectMessage(stored.reason, purpose) });
    const saved =
      authorization !== null
        ? await recordAuthorization(sql, { customerId, file: stored.file, fields: authorization, staff })
        : await recordRepresentationEvidence(sql, { customerId, file: stored.file, fields: evidence as EvidenceFields, staff });
    if (!saved.ok) return json(422, { error: saved.message });
    // A new authorization is part of every draft's basis: those drafts are written again, as a reconcile run
    // would (the draft tables allow no other trigger name, and this PR does not change them).
    if (authorization !== null) scheduleDisputeDrafts({ customerId, trigger: "reconcile", actor: staff.name });
    return json(200, { accepted: true, id: saved.id });
  } finally {
    await client.end();
  }
}

function authorizationFields(record: Record<string, unknown>): AuthorizationFields {
  const covers = Array.isArray(record.covers) ? record.covers.filter((item): item is string => typeof item === "string") : [];
  return {
    replaces: typeof record.replaces === "string" && record.replaces !== "" ? record.replaces : null,
    legalNameId: typeof record.legalNameId === "string" && record.legalNameId !== "" ? record.legalNameId : null,
    signedOn: text(record.signedOn),
    validFrom: text(record.validFrom),
    validUntil: text(record.validUntil),
    covers,
    signerName: text(record.signerName),
    signerTitle: text(record.signerTitle),
  };
}

function evidenceFields(record: Record<string, unknown>): EvidenceFields {
  return { scope: text(record.scope), carrierLabel: text(record.carrierLabel), receivedOn: text(record.receivedOn) };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
