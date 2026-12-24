import { Client } from "pg";
import { portalOrigin, sesDisputeMailer } from "portal/dispute-mail";
import { checkCorrespondence, correspondenceFieldsProblem, noticesText, readUpdateRecipients, recordCorrespondence, sendUpdateNotices, type CorrespondenceFields } from "../../../../dispute-correspondence";
import { fileRejectMessage, storeRepresentationFile } from "../../../../dispute-representation";
import { s3RepresentationStore } from "../../../../dispute-representation-s3";
import { uploadConfig, webS3 } from "../../../../intake/aws";
import { json, readBody } from "../../../../intake/http";
import { isSha256, isUuid } from "../../../../intake/limits";
import { logCorrespondenceFailure } from "../../../../log";
import { isCustomer, refusal, sqlOf } from "../../../../representation-routes";
import { requireSession, reviewerOf, type Reviewer } from "../../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Checks the uploaded .eml, copies it to disputes/correspondence/<customer>/, records what came back with the
 * version id it pins, then tells the customer's active approvers when staff wrote an update for them. An update needs
 * the token of the preview staff confirmed: without one that still fits, nothing is copied, recorded or sent, and the
 * preview to review comes back. The same email recorded again with the same details answers with the record on file and
 * sends nothing.
 *
 * Every check runs before the copy. The approvers can still change during it; then the copy stays with no record.
 * Its key is the file's hash, so confirming the new preview uses that copy (docs/launch-gaps.md).
 */
export async function POST(request: Request): Promise<Response> {
  let staff: Reviewer;
  try {
    staff = reviewerOf(await requireSession({ path: "/api/dispute-correspondence/confirm", kind: "route" }));
  } catch (error) {
    const refused = refusal(error);
    if (refused !== null) return refused;
    throw error;
  }
  const body = await readBody(request);
  if (!body.ok || body.value === null || typeof body.value !== "object" || Array.isArray(body.value)) return json(400, { error: "The request is not valid." });
  const record = body.value as Record<string, unknown>;
  const { customerId, uploadId, sha256, byteSize, contentType } = record;
  if (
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
  const fields: CorrespondenceFields = {
    packageId: text(record.packageId),
    attemptId: text(record.attemptId),
    kind: text(record.kind),
    receivedOn: text(record.receivedOn),
    from: text(record.from),
    subject: text(record.subject),
    summary: text(record.summary),
    tellCustomer: record.tellCustomer === true,
    customerUpdate: text(record.customerUpdate),
    customerAction: text(record.customerAction),
    customerDueOn: text(record.customerDueOn),
  };
  const token = text(record.confirmation);
  const problem = correspondenceFieldsProblem(fields);
  if (problem !== null) return json(422, { error: problem });

  const config = uploadConfig();
  if (config === null) return json(503, { error: "Upload is not configured." });
  const client = new Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    const sql = sqlOf(client);
    if (!(await isCustomer(sql, customerId))) return json(404, { error: "That customer was not found." });
    const input = { customerId, fields, second: record.second === true, token, staff };
    let saved = await checkCorrespondence(sql, { ...input, file: { sha256, byteSize, contentType } });
    if (saved === null) {
      const stored = await storeRepresentationFile({
        purpose: "correspondence",
        customerId,
        uploadId,
        sha256,
        byteSize,
        contentType,
        objects: s3RepresentationStore(webS3(), config.bucket),
      });
      if (stored.kind === "rejected") return json(422, { error: fileRejectMessage(stored.reason, "correspondence") });
      saved = await recordCorrespondence(sql, { ...input, file: stored.file });
    }
    if (!saved.ok && saved.preview !== undefined) return json(409, { error: saved.message, preview: saved.preview });
    if (!saved.ok) return saved.duplicate === undefined ? json(422, { error: saved.message }) : json(409, { error: saved.message, duplicate: saved.duplicate });
    if (saved.existing) {
      const waiting = (await readUpdateRecipients(sql, customerId, saved.id)).some((person) => person.outstanding);
      const message = `This email was already recorded, so nothing was recorded or sent again.${waiting ? " Its customer notice still needs someone: see it under the email." : ""}`;
      return json(200, { accepted: true, id: saved.id, message });
    }
    if (!fields.tellCustomer) return json(200, { accepted: true, id: saved.id, message: "Recorded." });
    let told: string;
    try {
      told = noticesText(
        await sendUpdateNotices(sql, {
          customerId,
          correspondenceId: saved.id,
          actor: staff.name,
          mailer: sesDisputeMailer(process.env),
          origin: portalOrigin(process.env.PORTAL_URL),
        }),
      );
    } catch (error) {
      logCorrespondenceFailure("notify", error);
      // The email and who it is for are recorded. Everyone not told is listed on the update and on Disputes.
      told = "Telling the approvers stopped with an error. Check each one on the update and retry.";
    }
    return json(200, { accepted: true, id: saved.id, message: `Recorded. ${told}` });
  } catch (error) {
    logCorrespondenceFailure("record", error);
    // No reason in the answer, so the form says the result is unknown.
    return json(500, {});
  } finally {
    await client.end();
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
