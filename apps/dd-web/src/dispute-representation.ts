import { randomUUID } from "node:crypto";
import { EVIDENCE_PREFIX_BYTES, evidenceExtension, matchesDeclaredType } from "./evidence";
import { checksumBase64, isSha256, isUuid, MAX_PDF_BYTES } from "./intake/limits";
import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/**
 * Who Tidemark represents, and on what authority (D3a-1, docs/d3-dispute-sending.md 3.2): the customer's verified
 * legal name, the signed standing authorization, the portal users who may approve disputes, and each carrier's
 * acceptance of Tidemark as representative. Every row is append-only and written only by a database function that
 * locks the customer and writes an AuditEvent. dd_app reads none of these tables directly: the page reads
 * staff_dispute_representation(). Nothing here sends anything.
 */

export type AuthorizationState = "none" | "current" | "not_yet_valid" | "expired" | "revoked" | "superseded" | "legal_name_changed";

export type LegalNameRow = {
  id: string;
  legal_name: string;
  aliases: string[];
  source: string;
  verified_by_name: string;
  verified_at: string;
  supersedes_id: string | null;
};

export type AuthorizationRow = {
  id: string;
  legal_name_id: string;
  document_key: string;
  document_version_id: string;
  document_sha256: string;
  document_bytes: number;
  signed_on: string;
  valid_from: string;
  valid_until: string;
  covers: string[];
  signer_name: string;
  signer_title: string;
  recorded_by_name: string;
  recorded_at: string;
  state: AuthorizationState;
  revoked_at: string | null;
  revoked_reason: string | null;
  revoked_by_name: string | null;
};

export type ApproverRow = {
  id: string;
  portal_user_id: string;
  authorization_id: string;
  added_by_name: string;
  added_at: string;
  removed_at: string | null;
  removed_reason: string | null;
  removed_by_name: string | null;
  /** Not removed and listed under the latest authorization. */
  named: boolean;
  /** Named, and the latest authorization is current now (dispute_approver_active). */
  active: boolean;
  /** Why the row is not active: removed, superseded (an earlier authorization), or the latest authorization's state. */
  inactive_reason: "removed" | "superseded" | Exclude<AuthorizationState, "current"> | null;
};

export type EvidenceScope = "general" | "customer_specific";

export type RepresentationEvidenceRow = {
  id: string;
  scope: EvidenceScope;
  carrier_label: string;
  file_key: string;
  file_version_id: string;
  file_sha256: string;
  content_type: string;
  received_on: string;
  recorded_by_name: string;
  recorded_at: string;
};

export type RepresentationChannel = "email" | "carrier_portal";
export type RepresentationRequirement = "general_confirmation" | "customer_registration";

export type RepresentationRow = {
  id: string;
  biller_id: string;
  channel: RepresentationChannel;
  requirement: RepresentationRequirement;
  evidence_id: string;
  accepted_on: string;
  retired: boolean;
  retire_reason: string | null;
  recorded_by_name: string;
  recorded_at: string;
  evidence_confirmed_by_name: string;
  evidence_confirmed_at: string;
  current: boolean;
};

export type RepresentationView = {
  customerId: string;
  customerName: string;
  legalNameId: string | null;
  /** The latest authorization's state now, from customer_authorization_state(). */
  authorization: { state: AuthorizationState; authorization_id: string | null };
  legalNames: LegalNameRow[];
  authorizations: AuthorizationRow[];
  approvers: ApproverRow[];
  evidence: RepresentationEvidenceRow[];
  representations: RepresentationRow[];
  /** The customer's ocean carriers and NVOCCs: the only billers an authorization covers or a record names. */
  carriers: { billerId: string; partyId: string; kind: string }[];
  portalUsers: { id: string; email: string }[];
};

export type RepresentationField =
  | "legalName"
  | "aliases"
  | "source"
  | "reason"
  | "portalUser"
  | "evidence"
  | "evidenceConfirmed"
  | "acceptedOn";

export type RepresentationResult = { ok: true; id: string } | { ok: false; message: string; field?: RepresentationField };

const CHANGED = "This changed since you opened it. Reload.";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The staff page's data. Null when the customer does not exist or is a sample audit prospect. */
export async function readRepresentation(sql: ReviewSql, customerId: string): Promise<RepresentationView | null> {
  if (!isUuid(customerId)) return null;
  const customer = await sql.query<{ id: string; name: string; kind: string }>(
    `SELECT id, display_name AS name, kind FROM "Customer" WHERE id = $1::uuid`,
    [customerId],
  );
  const found = customer.rows[0];
  if (found === undefined || found.kind !== "customer") return null;
  const data = await sql.query<{ v: Record<string, unknown> }>(`SELECT staff_dispute_representation($1::uuid, clock_timestamp()) AS v`, [
    customerId,
  ]);
  const v = data.rows[0]?.v ?? {};
  const billers = await sql.query<{ id: string; party_id: string; kind: string }>(
    `SELECT id, party_id, kind FROM "Biller" WHERE customer_id = $1::uuid AND kind IN ('ocean_carrier', 'nvocc') ORDER BY party_id, id`,
    [customerId],
  );
  const users = await sql.query<{ id: string; email: string }>(
    `SELECT id, email FROM "PortalUser" WHERE customer_id = $1::uuid ORDER BY email, id`,
    [customerId],
  );
  const authorization = (v.authorization ?? {}) as { state?: AuthorizationState; authorization_id?: string | null };
  return {
    customerId: found.id,
    customerName: found.name,
    legalNameId: typeof v.legal_name_id === "string" ? v.legal_name_id : null,
    authorization: { state: authorization.state ?? "none", authorization_id: authorization.authorization_id ?? null },
    legalNames: (v.legal_names ?? []) as LegalNameRow[],
    authorizations: (v.authorizations ?? []) as AuthorizationRow[],
    approvers: (v.approvers ?? []) as ApproverRow[],
    evidence: (v.evidence ?? []) as RepresentationEvidenceRow[],
    representations: (v.representations ?? []) as RepresentationRow[],
    carriers: billers.rows.map((row) => ({ billerId: row.id, partyId: row.party_id, kind: row.kind })),
    portalUsers: users.rows,
  };
}

export async function recordLegalName(
  sql: ReviewSql,
  input: { customerId: string; replaces: string | null; legalName: string; aliases: string; source: string; staff: Reviewer },
): Promise<RepresentationResult> {
  if (!isUuid(input.customerId)) return { ok: false, message: "That customer was not found." };
  if (input.replaces !== null && !isUuid(input.replaces)) return { ok: false, message: CHANGED };
  const legalName = oneLine(input.legalName);
  if (legalName.length < 2 || legalName.length > 200) return { ok: false, message: "Enter the legal name, 2 to 200 characters.", field: "legalName" };
  const aliases = input.aliases
    .split("\n")
    .map(oneLine)
    .filter((alias) => alias !== "");
  if (aliases.length > 10) return { ok: false, message: "List at most 10 other names.", field: "aliases" };
  if (aliases.some((alias) => alias.length < 2 || alias.length > 200)) {
    return { ok: false, message: "Each other name must be 2 to 200 characters.", field: "aliases" };
  }
  const source = oneLine(input.source);
  if (source.length < 3 || source.length > 500) return { ok: false, message: "Say where the legal name was checked.", field: "source" };
  return write(() =>
    sql.query<{ id: string }>(`SELECT record_customer_legal_name($1::uuid, $2::uuid, $3, $4::text[], $5, $6, $7) AS id`, [
      input.customerId,
      input.replaces,
      legalName,
      aliases,
      source,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export async function revokeAuthorization(
  sql: ReviewSql,
  input: { customerId: string; authorizationId: string; reason: string; staff: Reviewer },
): Promise<RepresentationResult> {
  if (!isUuid(input.customerId) || !isUuid(input.authorizationId)) return { ok: false, message: CHANGED };
  const reason = oneLine(input.reason);
  if (reason.length < 3 || reason.length > 500) return { ok: false, message: "Enter why the authorization is revoked.", field: "reason" };
  return write(() =>
    sql.query<{ id: string }>(`SELECT revoke_customer_authorization($1::uuid, $2::uuid, $3, $4, $5) AS id`, [
      input.customerId,
      input.authorizationId,
      reason,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export async function addApprover(
  sql: ReviewSql,
  input: { customerId: string; portalUserId: string; authorizationId: string; staff: Reviewer },
): Promise<RepresentationResult> {
  if (!isUuid(input.customerId) || !isUuid(input.authorizationId)) return { ok: false, message: CHANGED };
  if (!isUuid(input.portalUserId)) return { ok: false, message: "Choose a portal user.", field: "portalUser" };
  return write(() =>
    sql.query<{ id: string }>(`SELECT add_dispute_approver($1::uuid, $2::uuid, $3::uuid, $4, $5) AS id`, [
      input.customerId,
      input.portalUserId,
      input.authorizationId,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export async function removeApprover(
  sql: ReviewSql,
  input: { customerId: string; approverId: string; reason: string; staff: Reviewer },
): Promise<RepresentationResult> {
  if (!isUuid(input.customerId) || !isUuid(input.approverId)) return { ok: false, message: CHANGED };
  const reason = oneLine(input.reason);
  if (reason.length < 3 || reason.length > 500) return { ok: false, message: "Enter why the approver is removed.", field: "reason" };
  return write(() =>
    sql.query<{ id: string }>(`SELECT remove_dispute_approver($1::uuid, $2::uuid, $3, $4, $5) AS id`, [
      input.customerId,
      input.approverId,
      reason,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export async function recordRepresentation(
  sql: ReviewSql,
  input: {
    customerId: string;
    billerId: string;
    channel: string;
    replaces: string | null;
    requirement: string;
    evidenceId: string;
    acceptedOn: string;
    /** Staff ticked "This confirmation is from {biller} for {channel}". The database refuses the write without it. */
    evidenceConfirmed: boolean;
    staff: Reviewer;
  },
): Promise<RepresentationResult> {
  if (!isUuid(input.customerId) || !isUuid(input.billerId)) return { ok: false, message: "That carrier was not found for this customer." };
  if (input.replaces !== null && !isUuid(input.replaces)) return { ok: false, message: CHANGED };
  if (input.channel !== "email" && input.channel !== "carrier_portal") return { ok: false, message: "Choose email or the carrier's portal." };
  if (input.requirement !== "general_confirmation" && input.requirement !== "customer_registration") {
    return { ok: false, message: "Choose what the carrier requires." };
  }
  if (!isUuid(input.evidenceId)) return { ok: false, message: "Choose the carrier's confirmation.", field: "evidence" };
  if (!ISO_DAY.test(input.acceptedOn)) return { ok: false, message: "Enter the date the carrier accepted.", field: "acceptedOn" };
  if (!input.evidenceConfirmed) {
    return { ok: false, message: "Confirm that this confirmation is from this carrier for this channel.", field: "evidenceConfirmed" };
  }
  return write(() =>
    sql.query<{ id: string }>(
      `SELECT record_carrier_representation($1::uuid, $2::uuid, $3, $4::uuid, $5, $6::uuid, $7::date, $8, $9, $10) AS id`,
      [
        input.customerId,
        input.billerId,
        input.channel,
        input.replaces,
        input.requirement,
        input.evidenceId,
        input.acceptedOn,
        input.evidenceConfirmed,
        input.staff.sub,
        input.staff.name,
      ],
    ),
  );
}

export async function retireRepresentation(
  sql: ReviewSql,
  input: { customerId: string; representationId: string; reason: string; staff: Reviewer },
): Promise<RepresentationResult> {
  if (!isUuid(input.customerId) || !isUuid(input.representationId)) return { ok: false, message: CHANGED };
  const reason = oneLine(input.reason);
  if (reason.length < 3 || reason.length > 500) return { ok: false, message: "Enter why the record is retired.", field: "reason" };
  return write(() =>
    sql.query<{ id: string }>(`SELECT retire_carrier_representation($1::uuid, $2::uuid, $3, $4, $5) AS id`, [
      input.customerId,
      input.representationId,
      reason,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

// ---------------------------------------------------------------------------
// Stored files: the signed authorization (PDF) and a carrier's confirmation (PDF, PNG or JPEG). The browser
// hashes the file and PUTs it to incoming/; the server checks size, checksum and type, copies it with
// If-None-Match to its final key, and records the version id S3 gives back. The database row pins key, version
// id and SHA-256.
// ---------------------------------------------------------------------------

/** correspondence (D3a-4a): a saved carrier email. A PDF or an image can join its types later (D3b). */
export type RepresentationFilePurpose = "authorization" | "carrier_evidence" | "correspondence";
export const EMAIL_FILE_TYPE = "message/rfc822";
/** Enough of a saved email to see its first header. */
const EMAIL_PREFIX_BYTES = 512;

export type FileHead = { etag: string; contentLength: number; checksumSha256Base64: string | null; versionId: string | null };

export type RepresentationObjects = {
  head(key: string): Promise<FileHead | null>;
  readPrefix(key: string, etag: string, length: number): Promise<Uint8Array | null>;
  /** Copies only when the destination is empty. Returns the new object's version id. */
  copyIfAbsent(sourceKey: string, destKey: string, sourceEtag: string): Promise<{ kind: "copied"; versionId: string | null } | { kind: "precondition" }>;
};

export type StoredFile = { key: string; versionId: string; sha256: string; byteSize: number; contentType: string };

export type FileRejectReason = "type" | "size" | "checksum" | "missing" | "source_changed" | "checksum_mismatch" | "no_version";

export function representationFileTypes(purpose: RepresentationFilePurpose): readonly string[] {
  if (purpose === "correspondence") return [EMAIL_FILE_TYPE];
  return purpose === "authorization" ? ["application/pdf"] : ["application/pdf", "image/png", "image/jpeg"];
}

/** The final key. Built only here, from values the server checked; a client-supplied key is never used. */
export function representationFileKey(purpose: RepresentationFilePurpose, customerId: string, sha256: string, contentType: string): string | null {
  if (!isSha256(sha256) || !representationFileTypes(purpose).includes(contentType)) return null;
  if (purpose === "authorization") return isUuid(customerId) ? `authorizations/${customerId.toLowerCase()}/${sha256}.pdf` : null;
  if (purpose === "correspondence") return isUuid(customerId) ? `disputes/correspondence/${customerId.toLowerCase()}/${sha256}.eml` : null;
  const ext = evidenceExtension(contentType);
  return ext === null ? null : `disputes/representation/${sha256}.${ext}`;
}

export function representationIncomingKey(customerId: string, uploadId: string): string | null {
  if (!isUuid(customerId) || !isUuid(uploadId)) return null;
  return `incoming/${customerId.toLowerCase()}/${uploadId}`;
}

export function checkUpload(input: { purpose: RepresentationFilePurpose; sha256: string; byteSize: number; contentType: string }): FileRejectReason | null {
  if (!representationFileTypes(input.purpose).includes(input.contentType)) return "type";
  if (!isSha256(input.sha256) || !Number.isSafeInteger(input.byteSize) || input.byteSize < 1) return "checksum";
  if (input.byteSize > MAX_PDF_BYTES) return "size";
  return null;
}

export async function issueRepresentationUpload(input: {
  purpose: RepresentationFilePurpose;
  customerId: string;
  sha256: string;
  byteSize: number;
  contentType: string;
  sign: (request: { key: string; contentType: string; contentLength: number; checksumBase64: string }) => Promise<string>;
  uploadId?: string;
}): Promise<{ kind: "rejected"; reason: FileRejectReason } | { kind: "url"; uploadId: string; url: string }> {
  const refused = checkUpload(input);
  if (refused !== null) return { kind: "rejected", reason: refused };
  const uploadId = input.uploadId ?? randomUUID();
  const key = representationIncomingKey(input.customerId, uploadId);
  if (key === null) return { kind: "rejected", reason: "missing" };
  const url = await input.sign({ key, contentType: input.contentType, contentLength: input.byteSize, checksumBase64: checksumBase64(input.sha256) });
  return { kind: "url", uploadId, url };
}

/** Checks the incoming object against what the browser declared and copies it to its final key. */
export async function storeRepresentationFile(input: {
  purpose: RepresentationFilePurpose;
  customerId: string;
  uploadId: string;
  sha256: string;
  byteSize: number;
  contentType: string;
  objects: RepresentationObjects;
}): Promise<{ kind: "stored"; file: StoredFile } | { kind: "rejected"; reason: FileRejectReason }> {
  const refused = checkUpload(input);
  if (refused !== null) return { kind: "rejected", reason: refused };
  const incoming = representationIncomingKey(input.customerId, input.uploadId);
  const dest = representationFileKey(input.purpose, input.customerId, input.sha256, input.contentType);
  if (incoming === null || dest === null) return { kind: "rejected", reason: "type" };
  const expected = checksumBase64(input.sha256);

  const head = await input.objects.head(incoming);
  if (head === null) return { kind: "rejected", reason: "missing" };
  if (head.etag === "" || head.contentLength !== input.byteSize || head.checksumSha256Base64 !== expected) return { kind: "rejected", reason: "checksum" };
  const prefix = await input.objects.readPrefix(incoming, head.etag, input.purpose === "correspondence" ? Math.min(EMAIL_PREFIX_BYTES, input.byteSize) : EVIDENCE_PREFIX_BYTES);
  if (prefix === null) return { kind: "rejected", reason: "source_changed" };
  if (!(input.purpose === "correspondence" ? looksLikeEmail(prefix) : matchesDeclaredType(prefix, input.contentType))) return { kind: "rejected", reason: "type" };

  const copied = await input.objects.copyIfAbsent(incoming, dest, head.etag);
  let versionId: string | null;
  if (copied.kind === "copied") {
    versionId = copied.versionId;
  } else {
    // The same bytes were stored before (the key is their hash). Pin the version that holds them.
    const existing = await input.objects.head(dest);
    if (existing === null) return { kind: "rejected", reason: "source_changed" };
    if (existing.checksumSha256Base64 !== expected || existing.contentLength !== input.byteSize) return { kind: "rejected", reason: "checksum_mismatch" };
    versionId = existing.versionId;
  }
  // Without a version id the row could not pin the bytes it names. The bucket is versioned, so this is a fault.
  if (versionId === null || versionId === "" || versionId === "null") return { kind: "rejected", reason: "no_version" };
  return { kind: "stored", file: { key: dest, versionId, sha256: input.sha256, byteSize: input.byteSize, contentType: input.contentType } };
}

/** A saved email starts with a header line ("Delivered-To: ..."), or the mbox "From " line some clients keep. */
export function looksLikeEmail(prefix: Uint8Array): boolean {
  const start = new TextDecoder("latin1").decode(prefix).replace(/^\u00ef\u00bb\u00bf/, "");
  return /^(From [^\r\n]*\r?\n)?[!-9;-~]{1,100}:[ \t\r\n]/.test(start);
}

export type AuthorizationFields = {
  replaces: string | null;
  legalNameId: string | null;
  signedOn: string;
  validFrom: string;
  validUntil: string;
  covers: string[];
  signerName: string;
  signerTitle: string;
};

export type EvidenceFields = { scope: string; carrierLabel: string; receivedOn: string };

/** Plain checks before anything is copied, so a form mistake does not leave a stored file behind. */
export function authorizationFieldsProblem(fields: AuthorizationFields): string | null {
  if (fields.replaces !== null && !isUuid(fields.replaces)) return CHANGED;
  if (fields.legalNameId === null || !isUuid(fields.legalNameId)) return "Record the verified legal name first.";
  if (![fields.signedOn, fields.validFrom, fields.validUntil].every((day) => ISO_DAY.test(day))) {
    return "Enter the signing date and the dates the authorization is valid.";
  }
  if (fields.validUntil < fields.validFrom || fields.validUntil < fields.signedOn) return "The authorization must end on or after it starts and after it was signed.";
  if (fields.covers.length === 0) return "Choose at least one carrier the authorization covers.";
  if (oneLine(fields.signerName).length < 2 || oneLine(fields.signerName).length > 200) return "Enter the name of the person who signed.";
  if (oneLine(fields.signerTitle).length < 2 || oneLine(fields.signerTitle).length > 200) return "Enter the signer's title.";
  return null;
}

export function evidenceFieldsProblem(fields: EvidenceFields): string | null {
  if (fields.scope !== "general" && fields.scope !== "customer_specific") return "Choose whether the confirmation is general or for this customer only.";
  const label = oneLine(fields.carrierLabel);
  if (label.length < 2 || label.length > 200) return "Name the carrier, 2 to 200 characters.";
  if (!ISO_DAY.test(fields.receivedOn)) return "Enter the date the carrier's confirmation was received.";
  return null;
}

export async function recordAuthorization(
  sql: ReviewSql,
  input: { customerId: string; file: StoredFile; fields: AuthorizationFields; staff: Reviewer },
): Promise<RepresentationResult> {
  const problem = authorizationFieldsProblem(input.fields);
  if (problem !== null) return { ok: false, message: problem };
  return write(() =>
    sql.query<{ id: string }>(
      `SELECT record_customer_authorization($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::date, $9::date, $10::date, $11::text[], $12, $13, $14, $15) AS id`,
      [
        input.customerId,
        input.fields.replaces,
        input.fields.legalNameId,
        input.file.key,
        input.file.versionId,
        input.file.sha256,
        input.file.byteSize,
        input.fields.signedOn,
        input.fields.validFrom,
        input.fields.validUntil,
        input.fields.covers,
        oneLine(input.fields.signerName),
        oneLine(input.fields.signerTitle),
        input.staff.sub,
        input.staff.name,
      ],
    ),
  );
}

export async function recordRepresentationEvidence(
  sql: ReviewSql,
  input: { customerId: string; file: StoredFile; fields: EvidenceFields; staff: Reviewer },
): Promise<RepresentationResult> {
  const problem = evidenceFieldsProblem(input.fields);
  if (problem !== null) return { ok: false, message: problem };
  return write(() =>
    sql.query<{ id: string }>(
      `SELECT record_carrier_representation_evidence($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11) AS id`,
      [
        input.customerId,
        input.fields.scope,
        oneLine(input.fields.carrierLabel),
        input.file.key,
        input.file.versionId,
        input.file.sha256,
        input.file.byteSize,
        input.file.contentType,
        input.fields.receivedOn,
        input.staff.sub,
        input.staff.name,
      ],
    ),
  );
}

export function fileRejectMessage(reason: FileRejectReason, purpose: RepresentationFilePurpose): string {
  if (reason === "type" && purpose === "correspondence") return "Only a saved email (.eml) can be uploaded.";
  if (reason === "type") return purpose === "authorization" ? "Only a PDF can be uploaded." : "Only a PDF, PNG, or JPEG can be uploaded.";
  if (reason === "size") return "This file is over 20 MB.";
  if (reason === "no_version") return "The file was stored without a version. Nothing was recorded.";
  return "This upload was not accepted. The incoming object expires within a day.";
}

/** The row a stored file belongs to, for streaming it back at its pinned version. Null if it is not this customer's to see. */
export function storedFileOf(
  view: RepresentationView,
  kind: string,
  id: string,
): { key: string; versionId: string; contentType: string } | null {
  if (kind === "authorization") {
    const row = view.authorizations.find((item) => item.id === id);
    if (row === undefined || !row.document_key.startsWith(`authorizations/${view.customerId.toLowerCase()}/`)) return null;
    return { key: row.document_key, versionId: row.document_version_id, contentType: "application/pdf" };
  }
  if (kind === "evidence") {
    const row = view.evidence.find((item) => item.id === id);
    if (row === undefined || !row.file_key.startsWith("disputes/representation/")) return null;
    return { key: row.file_key, versionId: row.file_version_id, contentType: row.content_type };
  }
  return null;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

async function write(run: () => Promise<{ rows: { id: string }[] }>): Promise<RepresentationResult> {
  try {
    const result = await run();
    const id = result.rows[0]?.id;
    if (id === undefined) return { ok: false, message: CHANGED };
    return { ok: true, id };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}
