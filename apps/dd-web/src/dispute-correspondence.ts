import { disputeUpdateNotice, type DisputeMailer } from "portal/dispute-mail";
import type { StoredFile } from "./dispute-representation";
import { NOTICES_NOT_SET_UP, field, list, oneLine, sesError, text, write, type PackageResult } from "./dispute-packages";
import { isUuid } from "./intake/limits";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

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
  customerUpdate: string;
  customerAction: string;
  customerDueOn: string;
};

/** Plain checks before the file is copied, so a form mistake leaves no stored file behind. Null when fine. */
export function correspondenceFieldsProblem(fields: CorrespondenceFields): string | null {
  if (!isUuid(fields.packageId) || (fields.attemptId !== "" && !isUuid(fields.attemptId))) return CHANGED;
  if (!KINDS.has(fields.kind)) return "Choose what came back.";
  if (fields.kind === "bounce" && fields.attemptId === "") return "Choose the send that bounced.";
  if (!ISO_DAY.test(fields.receivedOn)) return "Enter the day it arrived.";
  if (outside(fields.from, 3, 320)) return "Enter the address it came from.";
  if (outside(fields.subject, 1, 500)) return "Enter the email's subject, up to 500 characters.";
  if (outside(fields.summary, 3, 2000)) return "Say in 3 to 2,000 characters what it says.";
  const update = oneLine(fields.customerUpdate);
  const action = oneLine(fields.customerAction);
  if (update !== "" && outside(update, 3, 1000)) return "Keep the customer update to 3 to 1,000 characters.";
  if (action !== "" && outside(action, 3, 500)) return "Keep the requested action to 3 to 500 characters.";
  if (action !== "" && update === "") return "Write the customer update that goes with the requested action.";
  if (fields.customerDueOn !== "" && action === "") return "A due date needs a requested action.";
  if (fields.customerDueOn !== "" && !ISO_DAY.test(fields.customerDueOn)) return "Enter the due date as a date.";
  return null;
}

function outside(value: string, min: number, max: number): boolean {
  const length = oneLine(value).length;
  return length < min || length > max;
}

/** Records one email that came back. The database ties it to one dispute and refuses a send of another. */
export async function recordCorrespondence(
  sql: ReviewSql,
  input: { customerId: string; file: StoredFile; fields: CorrespondenceFields; staff: Reviewer },
): Promise<PackageResult> {
  const { fields, file } = input;
  const problem = correspondenceFieldsProblem(fields);
  if (problem !== null) return { ok: false, message: problem };
  return write(() =>
    sql.query<{ id: string }>(
      `SELECT record_dispute_correspondence($1::uuid, $2::uuid, $3::uuid, $4, $5::date, $6, $7, $8, $9::jsonb, $10, $11, $12::date, $13, $14) AS id`,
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
        input.staff.sub,
        input.staff.name,
      ],
    ),
  );
}

/** address_verified lifts the block on the address; dispute_handled takes the bounce off Follow-ups due. */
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

/** Staff told the customer another way, or the notice no longer matters. */
export async function resolveNotice(sql: ReviewSql, input: { customerId: string; noticeId: string; note: string; staff: Reviewer }): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.noticeId)) return { ok: false, message: CHANGED };
  return write(() =>
    sql.query<{ id: string }>(`SELECT resolve_dispute_notice($1::uuid, $2::uuid, $3, $4, $5) AS id`, [
      input.customerId,
      input.noticeId,
      oneLine(input.note),
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export type UpdateNotices = { sent: number; failed: number; noApprover: boolean };

/**
 * Tells each active approver who has not been told about one customer update. One row per try, sent or failed. With
 * no active approver (the authorization ended, or nobody is named) nothing is sent, least of all to an inactive
 * approver: one failed row without a recipient is kept, for staff to tell the customer another way and resolve.
 */
export async function sendUpdateNotices(
  sql: ReviewSql,
  input: { customerId: string; correspondenceId: string; actor: string; mailer: DisputeMailer | null; origin: string | null },
): Promise<UpdateNotices> {
  const read = await sql.query<{ v: unknown }>(`SELECT staff_dispute_update_recipients($1::uuid, $2::uuid, clock_timestamp()) AS v`, [input.customerId, input.correspondenceId]);
  const found = read.rows[0]?.v;
  const packageId = text(found, "package_id");
  if (packageId === null) return { sent: 0, failed: 0, noApprover: false };
  const record = (portalUserId: string | null, messageId: string | null, error: string | null) =>
    sql.query(`SELECT record_dispute_update_notice($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)`, [
      input.customerId,
      input.correspondenceId,
      portalUserId,
      messageId === null ? "failed" : "sent",
      messageId,
      error,
      input.actor,
    ]);
  if (field(found, "active") !== true) {
    if (field(found, "recorded") !== true) await record(null, null, null);
    return { sent: 0, failed: 0, noApprover: true };
  }
  const kind = text(found, "kind") === "action_required" ? "action_required" : "carrier_response";
  let sent = 0;
  let failed = 0;
  for (const person of list(field(found, "approvers"))) {
    const id = text(person, "portal_user_id");
    const email = text(person, "email");
    if (id === null || email === null) continue;
    let messageId: string | null = null;
    let error: string | null = null;
    if (input.mailer === null || input.origin === null) {
      error = NOTICES_NOT_SET_UP;
    } else {
      try {
        messageId = await input.mailer(disputeUpdateNotice(input.origin, packageId, email, kind, text(found, "due_on")));
      } catch (caught) {
        error = sesError(caught);
      }
    }
    await record(id, messageId, error);
    if (messageId === null) failed += 1;
    else sent += 1;
  }
  return { sent, failed, noApprover: false };
}

/** What staff read after an update's notices were tried. */
export function noticesText(result: UpdateNotices): string {
  if (result.noApprover) return "No active approver to tell. Tell the customer another way, then resolve the notice.";
  if (result.failed > 0) return "Some approvers could not be told. Use Send notice again.";
  return result.sent > 0 ? "The approvers were told." : "Every active approver was already told.";
}

// ---------------------------------------------------------------------------
// The staff Disputes page.
// ---------------------------------------------------------------------------
export type DeadlineState = "none" | "open" | "close" | "passed";

/** The dispute one row is about. */
export type DisputeRowRef = { customerId: string; customer: string; invoiceId: string; invoiceNumber: string; carrier: string };

export type FollowUpRow = DisputeRowRef & {
  type: "next_action" | "bounce";
  id: string;
  dueOn: string;
  /** What to do, or the address that bounced. */
  text: string;
  addressBlocked: boolean;
  cutoffAt: string | null;
  deadlineState: DeadlineState;
};

export type UncertainRow = DisputeRowRef & {
  id: string;
  reference: string;
  recipientEmail: string;
  startedAt: string;
  /** Another send already confirmed the dispute. */
  confirmed: boolean;
  cutoffAt: string | null;
  deadlineState: DeadlineState;
};

export type NoticeRow = DisputeRowRef & {
  /** Null for a customer update no notice was recorded for. */
  noticeId: string | null;
  kind: string;
  correspondenceId: string | null;
  packageId: string;
  portalUserId: string | null;
  email: string | null;
  error: string;
  at: string;
  canSend: boolean;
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
      noticeId: text(row, "notice_id"),
      kind: text(row, "kind") ?? "",
      correspondenceId: text(row, "correspondence_id"),
      packageId: text(row, "package_id") ?? "",
      portalUserId: text(row, "portal_user_id"),
      email: text(row, "email"),
      error: text(row, "error") ?? "",
      at: text(row, "at") ?? "",
      canSend: field(row, "can_send") === true,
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

function deadlineOf(row: unknown): { cutoffAt: string | null; deadlineState: DeadlineState } {
  const state = text(row, "deadline_state");
  return { cutoffAt: text(row, "cutoff_at"), deadlineState: state === "open" || state === "close" || state === "passed" ? state : "none" };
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
