import { disputeUpdateNotice, type DisputeMailer, type UpdateNoticeKind } from "portal/dispute-mail";
import type { StoredFile } from "./dispute-representation";
import {
  addablePeople,
  field,
  list,
  oneLine,
  recordNotice,
  sendNotice,
  text,
  updateRecipients,
  write,
  type Notices,
  type PackageResult,
  type RecipientStatus,
  type UpdateRecipient,
} from "./dispute-packages";
import { isUuid } from "./intake/limits";
import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";
import { approversJson, confirmPreview, reviewAgain, wordingProblem, type UpdateEnv, type UpdatePreview, type UpdateRequest } from "./dispute-updates";

/**
 * What comes back after a dispute is sent (D3a-4a, docs/d3-dispute-sending.md 3.9, 3.12 and 0b): replies, bounces
 * and other correspondence with the saved email, follow-ups, customer updates and their notices, and the lists on
 * the staff Disputes page. Nothing here sends anything to a carrier, and nothing here needs the customer's
 * authorization to be current: that gates sending only.
 */

const CHANGED = "This changed since you opened it. Reload.";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const KINDS: ReadonlySet<string> = new Set(["carrier_reply", "bounce", "delivery_delay", "documents_requested", "auto_reply", "other"]);

export type CorrespondenceFields = {
  packageId: string;
  /** The send it answers. Empty when staff cannot tell; a bounce always names one. */
  attemptId: string;
  kind: string;
  receivedOn: string;
  from: string;
  subject: string;
  summary: string;
  /** Staff ticked "Also tell the customer". Without it the three customer fields must be empty. */
  tellCustomer: boolean;
  customerUpdate: string;
  customerAction: string;
  customerDueOn: string;
};

export const NOT_TICKED = 'Nothing was recorded. The customer fields were sent without "Also tell the customer".';

/** Plain checks before the file is copied, so a form mistake leaves no stored file behind. Null when fine. */
export function correspondenceFieldsProblem(fields: CorrespondenceFields): string | null {
  if (!isUuid(fields.packageId) || (fields.attemptId !== "" && !isUuid(fields.attemptId))) return CHANGED;
  if (!KINDS.has(fields.kind)) return "Choose what came back.";
  if (fields.kind === "bounce" && fields.attemptId === "") return "Choose the send that bounced.";
  if (!ISO_DAY.test(fields.receivedOn)) return "Enter the day it arrived.";
  if (outside(fields.from, 3, 320)) return "Enter the address it came from.";
  if (outside(fields.subject, 1, 500)) return "Enter the email's subject, up to 500 characters.";
  if (outside(fields.summary, 3, 2000)) return "Say in 3 to 2,000 characters what it says.";
  if (!fields.tellCustomer) return [fields.customerUpdate, fields.customerAction, fields.customerDueOn].some((value) => value.trim() !== "") ? NOT_TICKED : null;
  return wordingProblem({ update: fields.customerUpdate, action: fields.customerAction, dueOn: fields.customerDueOn });
}

/** The preview request for an update that goes in with a new email. */
export function recordedUpdate(customerId: string, fields: Pick<CorrespondenceFields, "packageId" | "customerUpdate" | "customerAction" | "customerDueOn">): UpdateRequest {
  const wording = { update: fields.customerUpdate, action: fields.customerAction, dueOn: fields.customerDueOn };
  return { customerId, packageId: fields.packageId, correspondenceId: "", version: 0, kind: "recorded", wording, notify: true };
}

function outside(value: string, min: number, max: number): boolean {
  const length = oneLine(value).length;
  return length < min || length > max;
}

/** The record already on file, as staff see it when they record the same saved email again. */
export type RecordedEmail = { id: string; kind: string; receivedOn: string; from: string; subject: string; summary: string; customerUpdate: string | null; by: string; at: string };

/** existing: the same email with the same details was already recorded, and nothing was written. */
export type CorrespondenceResult = { ok: true; id: string; existing: boolean } | { ok: false; message: string; duplicate?: RecordedEmail; preview?: UpdatePreview };

/**
 * Records one email that came back, and who its customer update is for. The database ties it to one dispute and refuses
 * a send of another. The same saved email is recorded once per dispute: again with the same details returns the record
 * on file; with other details it is refused with that record, unless staff confirmed a second one.
 *
 * With a customer update, token must confirm its preview (dispute-updates.ts). Otherwise nothing is recorded and the
 * preview to review comes back.
 */
export async function recordCorrespondence(sql: ReviewSql, input: RecordInput & { file: StoredFile }): Promise<CorrespondenceResult> {
  const result = await submitCorrespondence(sql, input, false);
  if (result === null) throw new Error("record_dispute_correspondence recorded nothing.");
  return result;
}

/**
 * Every check recordCorrespondence makes, before the saved email is copied. Null when it would be recorded now. Anything
 * else is the answer already, and there is nothing to copy. Writes nothing.
 */
export async function checkCorrespondence(sql: ReviewSql, input: RecordInput & { file: Omit<StoredFile, "key" | "versionId"> }): Promise<CorrespondenceResult | null> {
  return submitCorrespondence(sql, { ...input, file: { ...input.file, key: "", versionId: "" } }, true);
}

type RecordInput = { customerId: string; fields: CorrespondenceFields; second?: boolean; token?: string; staff: Reviewer; env?: UpdateEnv };

async function submitCorrespondence(sql: ReviewSql, input: RecordInput & { file: StoredFile }, check: boolean): Promise<CorrespondenceResult | null> {
  const { fields, file } = input;
  const problem = correspondenceFieldsProblem(fields);
  if (problem !== null) return { ok: false, message: problem };
  const env = input.env ?? process.env;
  const update = recordedUpdate(input.customerId, fields);
  let approvers: string | null = null;
  if (fields.tellCustomer) {
    const confirmed = await confirmPreview(sql, update, input.token ?? "", input.staff, env);
    if (!confirmed.ok) return { ok: false, message: confirmed.message, ...(confirmed.preview === undefined ? {} : { preview: confirmed.preview }) };
    approvers = approversJson(confirmed.preview.recipients);
  }
  let value: unknown;
  try {
    const result = await sql.query<{ v: unknown }>(
      `SELECT record_dispute_correspondence($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6, $7, $8, $9::jsonb, $10, $11, $12::date, $13::boolean, $14, $15, $16::boolean, $17::jsonb, $18::boolean) AS v`,
      [
        input.customerId,
        fields.packageId,
        orNull(fields.attemptId),
        fields.kind,
        fields.receivedOn,
        oneLine(fields.from),
        oneLine(fields.subject),
        oneLine(fields.summary),
        JSON.stringify({ key: file.key, version_id: file.versionId, sha256: file.sha256, bytes: file.byteSize, type: file.contentType }),
        orNull(oneLine(fields.customerUpdate)),
        orNull(oneLine(fields.customerAction)),
        orNull(fields.customerDueOn),
        input.second === true,
        input.staff.sub,
        input.staff.name,
        fields.tellCustomer,
        approvers,
        check,
      ],
    );
    value = result.rows[0]?.v;
  } catch (error) {
    const message = reviewMessage(error);
    if (message === null) throw error;
    return { ok: false, message };
  }
  const id = text(value, "id");
  const outcome = text(value, "outcome");
  if (outcome === "ready" && check) return null;
  if (outcome === "approvers_changed") return reviewAgain(sql, update, input.staff, env);
  if (id === null) throw new Error("record_dispute_correspondence returned no id.");
  if (outcome === "duplicate") return { ok: false, message: ALREADY_RECORDED, duplicate: recordedEmail(field(value, "record")) };
  return { ok: true, id, existing: outcome === "existing" };
}

export const ALREADY_RECORDED = "This saved email is already on this dispute with other details. Nothing was recorded.";

function recordedEmail(row: unknown): RecordedEmail {
  return {
    id: text(row, "id") ?? "",
    kind: text(row, "kind") ?? "",
    receivedOn: text(row, "received_on") ?? "",
    from: text(row, "from") ?? "",
    subject: text(row, "subject") ?? "",
    summary: text(row, "summary") ?? "",
    customerUpdate: text(row, "customer_update"),
    by: text(row, "by") ?? "",
    at: text(row, "at") ?? "",
  };
}

/** address_verified lifts the block on the address, and only on its latest bounce; dispute_handled takes the bounce off Follow-ups due. */
export async function resolveBounce(
  sql: ReviewSql,
  input: { customerId: string; correspondenceId: string; kind: string; note: string; staff: Reviewer },
): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.correspondenceId)) return { ok: false, message: CHANGED };
  return write(() =>
    sql.query<{ id: string }>(`SELECT record_dispute_bounce_resolution($1::uuid, $2::uuid, $3, $4, $5, $6) AS id`, [
      input.customerId,
      input.correspondenceId,
      input.kind,
      oneLine(input.note),
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

/** Sets the dispute's follow-up. replaces is the latest one the page showed, so a stale tab is refused. */
export async function setFollowUp(
  sql: ReviewSql,
  input: { customerId: string; invoiceId: string; followUpOn: string; action: string; replaces: string; staff: Reviewer },
): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.invoiceId) || (input.replaces !== "" && !isUuid(input.replaces))) return { ok: false, message: CHANGED };
  if (!ISO_DAY.test(input.followUpOn)) return { ok: false, message: "Choose a follow-up day." };
  return write(() =>
    sql.query<{ id: string }>(`SELECT record_dispute_next_action($1::uuid, $2::uuid, $3::date, $4, $5::uuid, $6, $7) AS id`, [
      input.customerId,
      input.invoiceId,
      input.followUpOn,
      oneLine(input.action),
      orNull(input.replaces),
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export async function finishFollowUp(sql: ReviewSql, input: { customerId: string; actionId: string; staff: Reviewer }): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.actionId)) return { ok: false, message: CHANGED };
  return write(() =>
    sql.query<{ id: string }>(`SELECT finish_dispute_next_action($1::uuid, $2::uuid, $3, $4) AS id`, [input.customerId, input.actionId, input.staff.sub, input.staff.name]),
  );
}

/**
 * Staff told the customer another way, or the notice no longer matters: one recipient of a customer update, or one
 * failed approval notice, or one approval notice whose try has no result. Exactly one of the three ids is set.
 */
export async function resolveNotice(
  sql: ReviewSql,
  input: { customerId: string; recipientId: string; noticeId: string; claimId: string; note: string; staff: Reviewer },
): Promise<PackageResult> {
  const given = [input.recipientId, input.noticeId, input.claimId].filter((id) => id !== "");
  if (!isUuid(input.customerId) || given.length !== 1 || !given.every(isUuid)) return { ok: false, message: CHANGED };
  return write(() =>
    sql.query<{ id: string }>(`SELECT resolve_dispute_notice($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7) AS id`, [
      input.customerId,
      orNull(input.recipientId),
      orNull(input.noticeId),
      orNull(input.claimId),
      oneLine(input.note),
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

/** Adds one active approver to the latest version of an update, which must be the one staff saw, when nobody it was for could be told. Returns the recipient's id; sends nothing. */
export async function addNoticeRecipient(
  sql: ReviewSql,
  input: { customerId: string; correspondenceId: string; portalUserId: string; version?: number; staff: Reviewer },
): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.correspondenceId) || !isUuid(input.portalUserId)) return { ok: false, message: CHANGED };
  return write(() =>
    sql.query<{ id: string }>(`SELECT add_dispute_notice_recipient($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::integer) AS id`, [
      input.customerId,
      input.correspondenceId,
      input.portalUserId,
      input.staff.sub,
      input.staff.name,
      input.version ?? 0,
    ]),
  );
}

export type UpdateNotices = Notices<RecipientStatus>;

export async function readUpdateRecipients(sql: ReviewSql, customerId: string, correspondenceId: string): Promise<UpdateRecipient[]> {
  const read = await sql.query<{ v: unknown }>(`SELECT staff_dispute_update_recipients($1::uuid, $2::uuid, clock_timestamp()) AS v`, [customerId, correspondenceId]);
  return updateRecipients(read.rows[0]?.v);
}

/**
 * Tells the people one customer update is for: all who were not told, or only the one named. Each is claimed right
 * before their email, which checks again that they are an active approver, not told, not resolved, and not being told
 * by someone else. Whatever stops this half way, everyone not told keeps their row and can be tried again.
 */
export async function sendUpdateNotices(
  sql: ReviewSql,
  input: { customerId: string; correspondenceId: string; only?: string; actor: string; mailer: DisputeMailer | null; origin: string | null },
): Promise<UpdateNotices> {
  const people = (await readUpdateRecipients(sql, input.customerId, input.correspondenceId)).filter((person) =>
    input.only === undefined ? person.outstanding : person.id === input.only,
  );
  const result: UpdateNotices = { sent: 0, failed: 0, uncertain: 0, skipped: [] };
  for (const person of people) {
    const claimed = (await sql.query<{ v: unknown }>(`SELECT claim_dispute_notice($1::uuid, $2::uuid, $3) AS v`, [input.customerId, person.id, input.actor])).rows[0]?.v;
    const claimId = text(claimed, "claim_id");
    const packageId = text(claimed, "package_id");
    const email = text(claimed, "email");
    if (claimId === null || packageId === null || email === null) {
      result.skipped.push((text(claimed, "status") ?? "inactive") as RecipientStatus);
      continue;
    }
    const said = text(claimed, "kind");
    const kind: UpdateNoticeKind = said === "action_required" || said === "update_corrected" || said === "update_withdrawn" ? said : "carrier_response";
    const outcome = await sendNotice(input, (origin) => disputeUpdateNotice(origin, packageId, email, kind, text(claimed, "due_on")));
    if (outcome.state !== "uncertain") await recordNotice(sql, "record_dispute_update_notice", input, claimId, email, outcome);
    result[outcome.state] += 1;
  }
  return result;
}

/** What staff read when SES gave no clear answer about one person's notice. */
export const NOTICE_UNCERTAIN = "We don't know whether the email went out: SES gave no clear answer. You can retry in 5 minutes, but a retry may be a second copy.";

/** What staff read after one person's notice was tried or refused. */
export function oneNoticeText(result: Notices<RecipientStatus | "closed">): string {
  if (result.sent > 0) return "Sent.";
  if (result.failed > 0) return "It failed. The failure is recorded.";
  if (result.uncertain > 0) return NOTICE_UNCERTAIN;
  switch (result.skipped[0]) {
    case "sent":
      return "That person was already told, so nothing was sent.";
    case "resolved":
      return "This notice was already resolved by hand, so nothing was sent.";
    case "sending":
      return "That notice is already being sent. Reload in a few minutes.";
    case "closed":
      return "Nothing was sent. The package is no longer waiting for approval.";
    case "replaced":
    case "replaced_uncertain":
      return "Nothing was sent. The update was changed since. Reload.";
    case "nobody":
      return "No active approver to tell. Tell the customer another way, then resolve the notice.";
    case "inactive":
    case "interrupted_inactive":
      return "That person is no longer an active approver, so nothing was sent to them. Tell the customer another way, then resolve the notice.";
    default:
      return "Nobody is left to tell.";
  }
}

/** What staff read after an update's notices were tried. */
export function noticesText(result: UpdateNotices): string {
  if (result.uncertain > 0) return "We don't know whether every notice went out. Check each one on the update; a retry may be a second copy.";
  if (result.failed > 0) return "Some approvers could not be told. Retry each one on the update.";
  if (result.skipped.includes("nobody")) return "No active approver to tell. Tell the customer another way, then resolve the notice.";
  if (result.skipped.includes("sending")) return "That notice is already being sent. Reload in a few minutes.";
  if (result.skipped.some((status) => status === "replaced" || status === "replaced_uncertain")) return "The update was changed again before everyone was told. Reload.";
  if (result.skipped.includes("inactive")) return "That person is no longer an active approver, so nothing was sent to them. Tell the customer another way, then resolve the notice.";
  if (result.sent > 0) return "The approvers were told.";
  return "Nobody is left to tell.";
}

/** Where one recipient of an update stands, in words. */
export function recipientText(status: RecipientStatus, error: string | null, reached = false): string {
  const text = statusText(status, error);
  // The status speaks of the latest try. An earlier one with no result may still have reached the person.
  return reached && (status === "failed" || status === "resolved" || status === "inactive") ? `${text}. An earlier email may have been delivered` : text;
}

function statusText(status: RecipientStatus, error: string | null): string {
  switch (status) {
    case "sent":
      return "sent";
    case "resolved":
      return "not sent";
    case "sending":
      return "being sent now";
    case "interrupted":
      return "sending stopped with no result. The email may have gone out, so a retry may be a second copy";
    case "interrupted_inactive":
      return "sending stopped with no result. The email may have gone out. No longer an active approver, so not emailed again";
    case "failed":
      return `failed (${error ?? "no reason"})`;
    case "not_sent":
      return "not sent yet";
    case "inactive":
      return "not sent. No longer an active approver, so not emailed";
    case "nobody":
      return "not sent. The customer had no active approver";
    case "replaced":
      return "closed, never sent. A newer version replaced it";
    case "replaced_uncertain":
      return "closed. It may have been delivered: a try had no result. It is not sent again";
  }
}

// ---------------------------------------------------------------------------
// The staff Disputes page.
// ---------------------------------------------------------------------------
export type DeadlineState = "none" | "open" | "close" | "passed";

/** The dispute one row is about. */
export type DisputeRowRef = { customerId: string; customer: string; invoiceId: string; invoiceNumber: string; carrier: string };

/** late: a late request. It has no cutoff, so a reader must check late before it says that no deadline was found. */
export type RowDeadline = { cutoffAt: string | null; deadlineState: DeadlineState; late: boolean; lastDay: string | null };

export type FollowUpRow = DisputeRowRef & {
  type: "next_action" | "bounce";
  id: string;
  dueOn: string;
  /** What to do, or the address that bounced. */
  text: string;
  addressBlocked: boolean;
} & RowDeadline;

export type UncertainRow = DisputeRowRef & {
  id: string;
  reference: string;
  recipientEmail: string;
  startedAt: string;
  /** Another send already confirmed the dispute. */
  confirmed: boolean;
} & RowDeadline;

export type NoticeRow = DisputeRowRef & {
  /** The package the notice is about is a late request. */
  late: boolean;
  /** A failed approval notice, or the approval notice try that has no result. Both null for a customer update's recipient. */
  noticeId: string | null;
  claimId: string | null;
  /** One person a customer update is for, or its no-approver row. Null for an approval notice. */
  recipientId: string | null;
  status: RecipientStatus;
  kind: string;
  correspondenceId: string | null;
  packageId: string;
  portalUserId: string | null;
  email: string | null;
  error: string | null;
  at: string;
  canSend: boolean;
  /** An email about this went out or may have, counting every try. */
  reached: boolean;
  /** The version of the update the notice is about. */
  version: number;
  /** Active approvers staff may add to the update instead. */
  addable: { portalUserId: string; email: string }[];
};

export type AuthorizationRow = { customerId: string; customer: string; state: string; validUntil: string; openDisputes: number };

export type DisputeLists = { followUps: FollowUpRow[]; uncertain: UncertainRow[]; notices: NoticeRow[]; authorizations: AuthorizationRow[] };

export async function readDisputeLists(sql: ReviewSql): Promise<DisputeLists> {
  const result = await sql.query<{ v: unknown }>(`SELECT staff_dispute_lists(clock_timestamp()) AS v`);
  return parseDisputeLists(result.rows[0]?.v);
}

export function parseDisputeLists(value: unknown): DisputeLists {
  return {
    followUps: list(field(value, "follow_ups")).map((row) => ({
      ...refOf(row),
      type: text(row, "type") === "bounce" ? "bounce" : "next_action",
      id: text(row, "id") ?? "",
      dueOn: text(row, "due_on") ?? "",
      text: text(row, "text") ?? "",
      addressBlocked: field(row, "address_blocked") === true,
      ...deadlineOf(row),
    })),
    uncertain: list(field(value, "uncertain")).map((row) => ({
      ...refOf(row),
      id: text(row, "id") ?? "",
      reference: text(row, "reference") ?? "",
      recipientEmail: text(row, "recipient_email") ?? "",
      startedAt: text(row, "started_at") ?? "",
      confirmed: field(row, "confirmed") === true,
      ...deadlineOf(row),
    })),
    notices: list(field(value, "notices")).map((row) => ({
      ...refOf(row),
      late: field(row, "late") === true,
      noticeId: text(row, "notice_id"),
      claimId: text(row, "claim_id"),
      recipientId: text(row, "recipient_id"),
      status: (text(row, "status") ?? "failed") as RecipientStatus,
      kind: text(row, "kind") ?? "",
      correspondenceId: text(row, "correspondence_id"),
      packageId: text(row, "package_id") ?? "",
      portalUserId: text(row, "portal_user_id"),
      email: text(row, "email"),
      error: text(row, "error"),
      at: text(row, "at") ?? "",
      canSend: field(row, "can_send") === true,
      reached: field(row, "reached") === true,
      version: Number(field(row, "version") ?? 0),
      addable: addablePeople(field(row, "addable")),
    })),
    authorizations: list(field(value, "authorizations")).map((row) => ({
      customerId: text(row, "customer_id") ?? "",
      customer: text(row, "customer") ?? "",
      state: text(row, "state") ?? "",
      validUntil: text(row, "valid_until") ?? "",
      openDisputes: Number(field(row, "open_disputes") ?? 0),
    })),
  };
}

function refOf(row: unknown): DisputeRowRef {
  return {
    customerId: text(row, "customer_id") ?? "",
    customer: text(row, "customer") ?? "",
    invoiceId: text(row, "invoice_id") ?? "",
    invoiceNumber: text(row, "invoice_number") ?? "",
    carrier: text(row, "carrier") ?? "",
  };
}

function deadlineOf(row: unknown): RowDeadline {
  const state = text(row, "deadline_state");
  return { cutoffAt: text(row, "cutoff_at"), deadlineState: state === "open" || state === "close" || state === "passed" ? state : "none", late: field(row, "late") === true, lastDay: text(row, "last_day") };
}

/** The stored email of one row, at the version it pins. Null when it is not this customer's. */
export async function readCorrespondenceFile(sql: ReviewSql, customerId: string, id: string): Promise<{ key: string; versionId: string; contentType: string } | null> {
  if (!isUuid(customerId) || !isUuid(id)) return null;
  const found = await sql.query<{ v: unknown }>(`SELECT staff_dispute_correspondence_file($1::uuid, $2::uuid) AS v`, [customerId, id]);
  const key = text(found.rows[0]?.v, "key");
  const versionId = text(found.rows[0]?.v, "version_id");
  const contentType = text(found.rows[0]?.v, "type");
  return key === null || versionId === null || contentType === null ? null : { key, versionId, contentType };
}

function orNull(value: string): string | null {
  return value === "" ? null : value;
}
