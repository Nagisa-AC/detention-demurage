import { createHash, randomUUID } from "node:crypto";
import { buildDisputeMime } from "dd-core";
import { carrierSendOutcome, type CarrierMailer } from "portal/dispute-mail";
import { SENDER_NAME, isAddress, mailbox } from "portal/sample-mail";
import { isUuid } from "./intake/limits";
import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/**
 * Sending a dispute email to the carrier (D3a-3, docs/d3-dispute-sending.md 3.6 and 3.7):
 *
 * 1. Read the package's text and pinned copies, re-read each copy by version id and hash it.
 * 2. Build the email (dd-core buildDisputeMime) and store its bytes at disputes/sent/<attempt>.eml.
 * 3. begin_dispute_send: locks, the gate at one clock read after the locks, and the attempt committed as sending.
 * 4. Call SES once (the client never retries).
 * 5. record_dispute_send_result, retried a few times. If it cannot be saved, the attempt reads as uncertain after
 *    5 minutes and the attempt id and SES message id are logged. Nothing ever calls SES again for this attempt.
 */

/** Reads one pinned version, and stores the email under a key nothing has used yet. */
export type SentObjects = {
  read(input: { key: string; versionId: string }): Promise<Uint8Array>;
  put(input: { key: string; bytes: Uint8Array }): Promise<{ versionId: string | null }>;
};

export type SendPorts = {
  objects: SentObjects;
  /** Null when DISPUTE_FROM is not set. */
  mailer: CarrierMailer | null;
  /** DISPUTE_FROM, the bare address. */
  from: string | undefined;
  /** The template this build writes with. */
  templateVersion: string;
  now?: () => Date;
  log?: (line: string) => void;
};

export type SendResult =
  | { ok: true; attemptId: string; state: "submitted" | "failed" | "outcome_unknown" | "unrecorded"; message: string }
  | { ok: false; message: string };

export type StaffWrite = { ok: true; id: string } | { ok: false; message: string };

type Material = {
  id: string;
  kind: string;
  reference: string;
  subject: string;
  body: string;
  recipient_email: string;
  template_version: string;
  resend_of_attempt_id: string | null;
  attachments: { id: string; role: string; copy_key: string; copy_version_id: string; copy_sha256: string; filename: string; bytes: number }[];
};

const CHANGED = "This changed since you opened it. Reload.";
export const NOT_SET_UP = "Carrier email is not set up. Nothing was sent.";
export const FILE_MISMATCH = "A file in this email does not match its pinned copy. Nothing was sent.";
export const RESULT_NOT_SAVED =
  "SES answered, but the result could not be saved. The send will show as uncertain in a few minutes. Do not send again; check audits@ for the reference.";
const RECORD_TRIES = 3;

export async function sendDisputePackage(
  sql: ReviewSql,
  input: { customerId: string; packageId: string; confirmed: boolean; staff: Reviewer },
  ports: SendPorts,
  attemptId: string = randomUUID(),
): Promise<SendResult> {
  if (!isUuid(input.customerId) || !isUuid(input.packageId) || !isUuid(attemptId)) return { ok: false, message: CHANGED };
  if (!input.confirmed) return { ok: false, message: "Tick the box to confirm you are sending this email to the carrier." };
  if (ports.mailer === null || !isAddress(ports.from)) return { ok: false, message: NOT_SET_UP };
  const log = ports.log ?? ((line: string) => console.error(line));

  const found = await sql.query<{ v: Material | null }>(`SELECT staff_dispute_send_material($1::uuid, $2::uuid) AS v`, [input.customerId, input.packageId]);
  const material = found.rows[0]?.v ?? null;
  if (material === null) return { ok: false, message: CHANGED };

  // Re-read every pinned copy now; the database compares the hashes again under its locks.
  const hashes: { id: string; sha256: string }[] = [];
  const files: { filename: string; bytes: Uint8Array }[] = [];
  for (const attachment of material.attachments) {
    const bytes = await ports.objects.read({ key: attachment.copy_key, versionId: attachment.copy_version_id });
    const sha256 = sha256Hex(bytes);
    if (sha256 !== attachment.copy_sha256 || bytes.length !== attachment.bytes) return { ok: false, message: FILE_MISMATCH };
    hashes.push({ id: attachment.id, sha256 });
    files.push({ filename: attachment.filename, bytes });
  }

  const raw = buildDisputeMime({
    attemptId,
    from: mailbox(SENDER_NAME, ports.from),
    to: material.recipient_email,
    replyTo: ports.from,
    date: (ports.now ?? (() => new Date()))(),
    subject: material.subject,
    body: material.body,
    attachments: files,
  });
  const mimeKey = sentKey(attemptId);
  const stored = await ports.objects.put({ key: mimeKey, bytes: raw });
  if (stored.versionId === null || stored.versionId === "" || stored.versionId === "null") {
    return { ok: false, message: "The email was stored without a version. Nothing was sent." };
  }

  try {
    await sql.query(`SELECT begin_dispute_send($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)`, [
      attemptId,
      input.customerId,
      input.packageId,
      material.resend_of_attempt_id,
      mimeKey,
      stored.versionId,
      sha256Hex(raw),
      raw.length,
      JSON.stringify(hashes),
      ports.templateVersion,
      input.staff.sub,
      input.staff.name,
    ]);
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }

  // Exactly one SES call. Whatever happens next, this attempt is never sent again.
  let outcome: "accepted" | "rejected" | "unknown";
  let messageId: string | null = null;
  let code: string | null = null;
  try {
    messageId = await ports.mailer({ raw, to: material.recipient_email, attemptId, reference: material.reference });
    outcome = "accepted";
  } catch (error) {
    const classified = carrierSendOutcome(error);
    outcome = classified.outcome;
    code = classified.code;
  }

  for (let attempt = 1; attempt <= RECORD_TRIES; attempt += 1) {
    try {
      const saved = await sql.query<{ state: "submitted" | "failed" | "outcome_unknown" }>(
        `SELECT record_dispute_send_result($1::uuid, $2::uuid, $3, $4, $5, $6) AS state`,
        [attemptId, input.customerId, outcome, messageId, code, outcome === "rejected" ? "SES refused the email" : outcome === "unknown" ? "no certain answer from SES" : null],
      );
      const state = saved.rows[0]?.state ?? "outcome_unknown";
      return { ok: true, attemptId, state, message: resultMessage(state, material.reference) };
    } catch {
      // Retried below; the SES call is not repeated.
    }
  }
  log(`dispute send result not saved: attempt ${attemptId}, outcome ${outcome}, SES message id ${messageId ?? "none"}`);
  return { ok: true, attemptId, state: "unrecorded", message: RESULT_NOT_SAVED };
}

export function resultMessage(state: string, reference: string): string {
  if (state === "submitted") return `Sent. SES accepted the email (${reference}).`;
  if (state === "failed") return "SES refused the email, so it was not sent. Fix the cause and send again.";
  return `The outcome is uncertain. Search audits@ for ${reference} in All Mail and Spam before doing anything else.`;
}

/** The key of a stored email. begin_dispute_send checks it. */
export function sentKey(attemptId: string): string {
  return `disputes/sent/${attemptId.toLowerCase()}.eml`;
}

/** Staff found the email in audits@ (or a carrier email): confirm the send. There is no "not sent". */
export async function settleDisputeSend(
  sql: ReviewSql,
  input: { customerId: string; attemptId: string; basis: string; messageId: string; foundIn: string; note: string; staff: Reviewer },
): Promise<StaffWrite> {
  if (!isUuid(input.customerId) || !isUuid(input.attemptId)) return { ok: false, message: CHANGED };
  const note = oneLine(input.note);
  return write(() =>
    sql.query<{ id: string }>(`SELECT settle_dispute_send($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8) AS id`, [
      input.customerId,
      input.attemptId,
      input.basis,
      oneLine(input.messageId) === "" ? null : oneLine(input.messageId),
      input.foundIn,
      note === "" ? null : note,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export async function acknowledgeResendRisk(
  sql: ReviewSql,
  input: { customerId: string; attemptId: string; confirmed: boolean; staff: Reviewer },
): Promise<StaffWrite> {
  if (!isUuid(input.customerId) || !isUuid(input.attemptId)) return { ok: false, message: CHANGED };
  return write(() =>
    sql.query<{ id: string }>(`SELECT record_dispute_resend_acknowledgment($1::uuid, $2::uuid, $3, $4, $5) AS id`, [
      input.customerId,
      input.attemptId,
      input.confirmed,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

/** Copies one pinned file to a new key, as for preparing a package. */
export type ResendObjects = {
  copy(input: { sourceKey: string; sourceVersionId: string | null; destKey: string }): Promise<{ versionId: string | null; sha256: string | null; bytes: number | null }>;
};

type ResendSource = {
  role: string;
  source_document_id: string | null;
  authorization_id: string | null;
  source_sha256: string;
  source_key: string;
  source_version_id: string;
  bytes: number;
  filename: string;
};

/**
 * Prepares the resend package of an uncertain send: the first package again with "Resent: " before its subject,
 * its attachments copied from the first package's pinned copies. The customer approves it in the portal.
 */
export async function prepareResendPackage(
  sql: ReviewSql,
  input: { customerId: string; attemptId: string; templateVersion: string; staff: Reviewer },
  objects: ResendObjects,
  packageId: string = randomUUID(),
): Promise<StaffWrite> {
  if (!isUuid(input.customerId) || !isUuid(input.attemptId) || !isUuid(packageId)) return { ok: false, message: CHANGED };
  const found = await sql.query<{ v: unknown }>(`SELECT staff_dispute_resend_sources($1::uuid, $2::uuid) AS v`, [input.customerId, input.attemptId]);
  const sources = (Array.isArray(found.rows[0]?.v) ? found.rows[0]?.v : []) as ResendSource[];
  if (sources.length === 0) return { ok: false, message: CHANGED };
  // The database says whether this resend is allowed before any file is copied: the cutoff, a changed time frame or
  // invoice date, and every other reason that needs no copied file. prepare_dispute_resend_package checks again under its locks.
  const allowed = await write(() =>
    sql.query<{ id: string }>(`SELECT check_dispute_resend($1::uuid, $2::uuid, $3, $4, $5)::text AS id`, [
      input.customerId,
      input.attemptId,
      input.templateVersion,
      input.staff.sub,
      input.staff.name,
    ]),
  );
  if (!allowed.ok) return allowed;
  const attachments: Record<string, unknown>[] = [];
  for (const source of sources) {
    const destKey = `disputes/packages/${input.customerId.toLowerCase()}/${packageId.toLowerCase()}/${source.role}-${source.source_sha256}.pdf`;
    const copied = await objects.copy({ sourceKey: source.source_key, sourceVersionId: source.source_version_id, destKey });
    if (copied.versionId === null || copied.versionId === "" || copied.versionId === "null") {
      return { ok: false, message: "A copy was stored without a version. Nothing was prepared." };
    }
    if (copied.sha256 !== source.source_sha256 || (copied.bytes !== null && copied.bytes !== source.bytes)) {
      return { ok: false, message: "A copied file does not match its source. Nothing was prepared." };
    }
    attachments.push({
      role: source.role,
      source_document_id: source.source_document_id,
      authorization_id: source.authorization_id,
      source_sha256: source.source_sha256,
      copy_key: destKey,
      copy_version_id: copied.versionId,
      copy_sha256: copied.sha256,
      filename: source.filename,
      bytes: source.bytes,
    });
  }
  return write(() =>
    sql.query<{ id: string }>(`SELECT (prepare_dispute_resend_package($1::uuid, $2::uuid, $3::uuid, $4::jsonb, $5, $6, $7))->>'package_id' AS id`, [
      packageId,
      input.customerId,
      input.attemptId,
      JSON.stringify(attachments),
      input.templateVersion,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

async function write(run: () => Promise<{ rows: { id: string }[] }>): Promise<StaffWrite> {
  try {
    const result = await run();
    const id = result.rows[0]?.id;
    if (id === undefined || id === null) return { ok: false, message: CHANGED };
    return { ok: true, id };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}
