import { randomUUID } from "node:crypto";
import { sendByText } from "portal/dispute-deadline";
import { approvalRequestedNotice, carrierSendOutcome, type DisputeMailer, type DisputeNotice } from "portal/dispute-mail";
import { isAddress } from "portal/sample-mail";
import { isUuid } from "./intake/limits";
import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/**
 * Dispute packages (D3a-2, docs/d3-dispute-sending.md 3.3 to 3.5): the exact email a customer approves, with
 * frozen copies of its attachments. Staff choose a recipient when the draft needs one, prepare the package, and
 * record a customer's withdrawal. Staff never approve: only an active approver does, in the portal. Every write
 * goes through a database function that locks in one order and writes an AuditEvent; dd_app reads none of the
 * package tables directly. Nothing here sends anything to a carrier. Customer notices carry a portal link only.
 */

export type PackageStateName =
  | "awaiting_approval"
  | "approved"
  | "on_hold"
  | "expired"
  | "lapsed"
  | "changes_requested"
  | "declined"
  | "withdrawn"
  | "sending"
  | "outcome_unknown"
  | "submitted";

/** One send of a package to the carrier (D3a-3). state reads a stale 'sending' as outcome_unknown. */
export type StaffAttempt = {
  id: string;
  state: "sending" | "submitted" | "failed" | "outcome_unknown";
  resendOfAttemptId: string | null;
  recipientEmail: string;
  startedBy: string;
  startedAt: string;
  finishedAt: string | null;
  sesMessageId: string | null;
  observedMessageId: string | null;
  errorCode: string | null;
  errorText: string | null;
  /** The logical submission already wrote its findings' history (they are disputed). */
  submissionWritten: boolean;
  resendAfter: string;
  acknowledgment: { by: string; at: string } | null;
  resentByAttemptId: string | null;
  /** Other sends of the same logical submission that did not fail (dispute_other_sends, as the settle counts). */
  otherSends: number;
  canAcknowledge: boolean;
  canPrepareResend: boolean;
  evidence: { basis: string; foundIn: string; observedMessageId: string | null; note: string | null; by: string; at: string }[];
};

export type StaffNotice = { id: string; portalUserId: string; email: string; state: "sent" | "failed"; error: string | null; at: string; resend: boolean };

export type StaffNote = { note: string; by: string; at: string };

export type CorrespondenceKind = "carrier_reply" | "bounce" | "delivery_delay" | "documents_requested" | "auto_reply" | "other";

/**
 * One version of a customer update. recorded: written with the email. written: a new one, later. A withdrawn version
 * has no words. The reason is for staff only.
 */
export type UpdateVersion = {
  version: number;
  kind: "recorded" | "written" | "corrected" | "withdrawn";
  update: string | null;
  action: string | null;
  dueOn: string | null;
  reason: string | null;
  /** Staff chose to email the approvers about it. */
  notify: boolean;
  by: string;
  at: string;
};

/** One email that came back about a sent dispute (D3a-4a). Internal, except the words of the latest version. */
export type StaffCorrespondence = {
  id: string;
  kind: CorrespondenceKind;
  receivedOn: string;
  from: string;
  subject: string;
  summary: string;
  bouncedEmail: string | null;
  /** Nothing can be sent to the bounced address until staff verify it. A later reply does not lift this. */
  addressBlocked: boolean;
  addressVerified: StaffNote | null;
  disputeHandled: StaffNote | null;
  /** The version of the customer update: 0 until it is changed after recording. A change names the one staff saw. */
  version: number;
  /** Every version, newest first. Empty when no update was ever written. */
  versions: UpdateVersion[];
  by: string;
  at: string;
  /** The latest bounce of its address: the only one an address can be verified on. */
  latestBounce: boolean;
  /** Staff confirmed a second record of an email already recorded on the dispute. */
  duplicate: boolean;
  /** Who each version is for, written with it. Empty without an update. */
  recipients: UpdateRecipient[];
  /** Active approvers staff may add, only while nobody the update is for could be told. */
  addable: { portalUserId: string; email: string }[];
};

/**
 * sent, resolved: done. sending: a try is under way. interrupted: a try ended with no result; the email may have gone
 * out; interrupted_inactive when the person is no longer an active approver either. inactive: no longer an active
 * approver. nobody: the customer had no active approver when it was recorded. replaced: a newer version stands, so
 * it is never sent; replaced_uncertain when a try had no result, so the old wording may have been delivered.
 */
export type RecipientStatus = "sent" | "resolved" | "sending" | "interrupted" | "interrupted_inactive" | "failed" | "not_sent" | "inactive" | "nobody" | "replaced" | "replaced_uncertain";

export type UpdateRecipient = {
  id: string;
  /** The version of the update this person was to be told about. */
  version: number;
  email: string | null;
  status: RecipientStatus;
  canSend: boolean;
  /** An email about this went out or may have, counting every try, also after a retry failed or staff resolved it. */
  reached: boolean;
  /** Still needs someone. */
  outstanding: boolean;
  error: string | null;
  at: string;
  resolution: StaffNote | null;
};

/** The dispute's latest follow-up, open or done. */
export type StaffFollowUp = { id: string; followUpOn: string; action: string; by: string; at: string; done: { by: string; at: string } | null };

export type UnfinishedNotice = { id: string; portalUserId: string; email: string; at: string; status: "sending" | "interrupted"; canSend: boolean };

export type StaffPackage = {
  id: string;
  reference: string;
  state: PackageStateName;
  waitingForChecks: boolean;
  expiresAt: string | null;
  lapseReason: string | null;
  preparedAt: string;
  preparedBy: string;
  recipientEmail: string;
  recipientSource: string;
  requestedAmount: string | null;
  currency: string;
  amountState: string;
  /** source: for a late request, where the missed last day comes from. */
  deadline: { kind: string; lastDay: string | null; timeZone: string | null; cutoffAt: string | null; source: string | null; note: string | null };
  /** A late request's staff-only facts: never in the portal, the email or the audit log. Null for a normal dispute. */
  late: { reason: string; noInvoiceDateCheck: string | null } | null;
  /** With "No deadline found": why the last day an earlier package recorded was wrong. Staff only. */
  noDeadlineReason: string | null;
  legalName: string;
  staffNote: string | null;
  attachments: { id: string; role: string; filename: string; bytes: number }[];
  approval: { email: string; at: string } | null;
  changeRequest: { email: string; at: string; note: string } | null;
  decline: { email: string; at: string; reason: string | null } | null;
  withdrawal: { email: string | null; byStaff: boolean; at: string; reference: string | null; afterSendStarted: boolean } | null;
  notices: StaffNotice[];
  /** Active approvers with no notice recorded for a package still awaiting approval. The page offers Send notice. */
  unnotified: { portalUserId: string; email: string }[];
  /** Approval notice tries without a result: under way, or stopped, so the email may have gone out. */
  unfinishedNotices: UnfinishedNotice[];
  kind: "initial" | "resend";
  resendOfAttemptId: string | null;
  /** Authorization hold (3.10): the customer's authorization is not current or no longer covers the carrier. */
  hold: boolean;
  attempts: StaffAttempt[];
  /** An email to this package's recipient bounced and staff have not verified the address since. */
  recipientBounced: boolean;
  correspondence: StaffCorrespondence[];
};

export type StaffSelection = { id: string; draftVersionId: string; kind: string; contactId: string | null; email: string; reason: string; by: string; at: string };

export type StaffPackages = {
  selection: StaffSelection | null;
  packages: StaffPackage[];
  followUp: StaffFollowUp | null;
  /** Addresses in the latest draft's contact that a bounce blocks for this customer, lower case. */
  blockedAddresses: string[];
  /** The invoice has no date on file, so a late request needs staff to say how they checked that the window has passed. */
  invoiceUndated: boolean;
  /** The last day the newest earlier package of this invoice recorded. "No deadline found" then needs staff to say why it was wrong. */
  earlierLastDay: string | null;
};

/**
 * Telling the approvers threw after the package was prepared. Some notices may not be recorded, so there may be no
 * failed notice to Send again; each active approver without one gets Send notice on the package (unnotified).
 */
export const NOTICES_STOPPED =
  "Prepared, but telling the approvers stopped with an error. Use Send notice or Send again on the package for anyone not told yet.";

/** What stops a package before anyone presses Prepare: the sentence to show, or null. */
export type PrepareProblems = {
  /** The invoice is billed to a name that is not the customer's legal name or an alias (the send gate's rule). */
  billedParty: string | null;
  /** The firm profile cannot sign the email: a placeholder address, or a reply-to that is not DISPUTE_FROM. */
  sender: string | null;
};

export type PackageResult = { ok: true; id: string } | { ok: false; message: string };

export type DeadlineInput = {
  kind: string;
  lastDay: string;
  timeZone: string;
  note: string;
  /** For a late request. noInvoiceDate: staff ticked that they checked an invoice with no date another way. */
  late?: { source: string; reason: string; noInvoiceDate: boolean; noInvoiceDateCheck: string };
  /** With "No deadline found": staff ticked that the time frame printed on the invoice gives no last day. */
  printedGivesNoDay?: boolean;
  /** With "No deadline found" after an earlier package recorded a last day: why that day was wrong. Staff only. */
  earlierDayReason?: string;
  /** For an open deadline from the carrier's terms or the carrier itself: which of the two. */
  source?: string;
};

/** Said by the form, the server and the database alike: a last day is never dropped by choosing "No deadline found". */
export const LAST_DAY_ENTERED = "You entered a last day, so a deadline was found. Choose the deadline type that fits it. If the day has passed, choose Passed.";

/** Copies one stored file into a package. The copy must not exist yet; returns its version id and SHA-256. */
export type PackageObjects = {
  copy(input: { sourceKey: string; sourceVersionId: string | null; destKey: string }): Promise<{ versionId: string | null; sha256: string | null; bytes: number | null }>;
};

type Source = {
  role: string;
  source_document_id: string | null;
  authorization_id: string | null;
  source_sha256: string;
  source_key: string | null;
  source_version_id: string | null;
  bytes: number;
  filename: string;
};

const CHANGED = "This changed since you opened it. Reload.";
const DEADLINE_KINDS: ReadonlySet<string> = new Set(["printed_open", "conflicting_resolved", "carrier_open", "no_deadline_found", "late_request"]);
/** Where an open deadline that is not printed on the invoice comes from. */
const OPEN_SOURCES: ReadonlySet<string> = new Set(["carrier_terms", "carrier_told_us"]);
const LATE_SOURCES: ReadonlySet<string> = new Set(["invoice", "carrier_terms", "carrier_told_us", "other"]);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const ZONE = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/;

/** The staff view of an invoice's packages, read at the database's clock. Writes nothing. */
export async function readStaffPackages(sql: ReviewSql, customerId: string, invoiceId: string): Promise<StaffPackages> {
  const result = await sql.query<{ v: unknown }>(`SELECT staff_dispute_packages($1::uuid, $2::uuid, clock_timestamp()) AS v`, [customerId, invoiceId]);
  return parseStaffPackages(result.rows[0]?.v);
}

/** from: DISPUTE_FROM. Read when the page opens and before any file is copied; prepare_dispute_package checks again. */
export async function readPrepareProblems(sql: ReviewSql, customerId: string, invoiceId: string, from: string | undefined): Promise<PrepareProblems> {
  const result = await sql.query<{ v: unknown }>(`SELECT staff_dispute_prepare_problems($1::uuid, $2::uuid, $3) AS v`, [customerId, invoiceId, isAddress(from) ? from : null]);
  const found = result.rows[0]?.v;
  return { billedParty: text(found, "billed_party"), sender: text(found, "sender") };
}

export function parseStaffPackages(value: unknown): StaffPackages {
  const raw = field(value, "selection");
  const selectionId = text(raw, "id");
  return {
    followUp: followUpOf(field(value, "follow_up")),
    invoiceUndated: field(value, "invoice_undated") === true,
    earlierLastDay: text(value, "earlier_last_day"),
    blockedAddresses: list(field(value, "blocked_addresses")).filter((item): item is string => typeof item === "string"),
    selection:
      selectionId === null
        ? null
        : {
            id: selectionId,
            draftVersionId: text(raw, "draft_version_id") ?? "",
            kind: text(raw, "kind") ?? "",
            contactId: text(raw, "contact_id"),
            email: text(raw, "email") ?? "",
            reason: text(raw, "reason") ?? "",
            by: text(raw, "by") ?? "",
            at: text(raw, "at") ?? "",
          },
    packages: list(field(value, "packages")).flatMap((item) => {
      const parsed = packageOf(item);
      return parsed === null ? [] : [parsed];
    }),
  };
}

function packageOf(item: unknown): StaffPackage | null {
  const id = text(item, "id");
  const reference = text(item, "reference");
  const state = field(item, "state");
  const name = text(state, "state");
  if (id === null || reference === null || name === null) return null;
  const deadline = field(item, "deadline");
  const amount = field(item, "requested_amount");
  const approval = field(item, "approval");
  const change = field(item, "change_request");
  const decline = field(item, "decline");
  const withdrawal = field(item, "withdrawal");
  return {
    id,
    reference,
    state: name as PackageStateName,
    waitingForChecks: field(state, "waiting_for_checks") === true,
    expiresAt: text(state, "expires_at"),
    lapseReason: text(state, "lapse_reason"),
    preparedAt: text(item, "prepared_at") ?? "",
    preparedBy: text(item, "prepared_by") ?? "",
    recipientEmail: text(item, "recipient_email") ?? "",
    recipientSource: text(item, "recipient_source") ?? "",
    requestedAmount: typeof amount === "number" || typeof amount === "string" ? String(amount) : null,
    currency: text(item, "requested_currency") ?? "",
    amountState: text(item, "amount_state") ?? "",
    deadline: {
      kind: text(deadline, "kind") ?? "",
      lastDay: text(deadline, "last_day"),
      timeZone: text(deadline, "time_zone"),
      cutoffAt: text(deadline, "cutoff_at"),
      source: text(deadline, "source"),
      note: text(item, "deadline_note"),
    },
    late: text(deadline, "kind") === "late_request" ? { reason: text(item, "late_reason") ?? "", noInvoiceDateCheck: text(item, "no_invoice_date_check") } : null,
    noDeadlineReason: text(item, "no_deadline_reason"),
    legalName: text(item, "legal_name") ?? "",
    staffNote: text(item, "staff_note"),
    attachments: list(field(item, "attachments")).flatMap((row) => {
      const attachmentId = text(row, "id");
      const bytes = field(row, "bytes");
      return attachmentId === null || typeof bytes !== "number"
        ? []
        : [{ id: attachmentId, role: text(row, "role") ?? "", filename: text(row, "filename") ?? "", bytes }];
    }),
    approval: text(approval, "at") === null ? null : { email: text(approval, "email") ?? "", at: text(approval, "at") ?? "" },
    changeRequest: text(change, "at") === null ? null : { email: text(change, "email") ?? "", at: text(change, "at") ?? "", note: text(change, "note") ?? "" },
    decline: text(decline, "at") === null ? null : { email: text(decline, "email") ?? "", at: text(decline, "at") ?? "", reason: text(decline, "reason") },
    withdrawal:
      text(withdrawal, "at") === null
        ? null
        : {
            email: text(withdrawal, "email"),
            byStaff: field(withdrawal, "by_staff") === true,
            at: text(withdrawal, "at") ?? "",
            reference: text(item, "withdrawal_ref"),
            afterSendStarted: field(withdrawal, "after_send_started") === true,
          },
    notices: list(field(item, "notices")).flatMap((row) => {
      const noticeId = text(row, "id");
      const noticeState = text(row, "state");
      if (noticeId === null || (noticeState !== "sent" && noticeState !== "failed")) return [];
      return [{ id: noticeId, portalUserId: text(row, "portal_user_id") ?? "", email: text(row, "email") ?? "", state: noticeState, error: text(row, "error"), at: text(row, "at") ?? "", resend: field(row, "resend") === true }];
    }),
    unnotified: list(field(item, "unnotified")).flatMap((row) => {
      const portalUserId = text(row, "portal_user_id");
      const email = text(row, "email");
      return portalUserId === null || email === null ? [] : [{ portalUserId, email }];
    }),
    unfinishedNotices: list(field(item, "unfinished_notices")).flatMap((row) => {
      const claimId = text(row, "id");
      const portalUserId = text(row, "portal_user_id");
      if (claimId === null || portalUserId === null) return [];
      return [{ id: claimId, portalUserId, email: text(row, "email") ?? "", at: text(row, "at") ?? "", status: text(row, "status") === "sending" ? "sending" : "interrupted", canSend: field(row, "can_send") === true }];
    }),
    kind: text(item, "kind") === "resend" ? "resend" : "initial",
    resendOfAttemptId: text(item, "resend_of_attempt_id"),
    hold: field(state, "hold") === true,
    attempts: list(field(item, "attempts")).flatMap((row) => {
      const parsed = attemptOf(row);
      return parsed === null ? [] : [parsed];
    }),
    recipientBounced: field(item, "recipient_bounced") === true,
    correspondence: list(field(item, "correspondence")).flatMap((row) => {
      const parsed = correspondenceOf(row);
      return parsed === null ? [] : [parsed];
    }),
  };
}

function followUpOf(raw: unknown): StaffFollowUp | null {
  const id = text(raw, "id");
  if (id === null) return null;
  const done = field(raw, "done");
  return {
    id,
    followUpOn: text(raw, "follow_up_on") ?? "",
    action: text(raw, "action") ?? "",
    by: text(raw, "by") ?? "",
    at: text(raw, "at") ?? "",
    done: text(done, "at") === null ? null : { by: text(done, "by") ?? "", at: text(done, "at") ?? "" },
  };
}

function noteOf(raw: unknown): StaffNote | null {
  const at = text(raw, "at");
  return at === null ? null : { note: text(raw, "note") ?? "", by: text(raw, "by") ?? "", at };
}

const RECIPIENT_STATUSES: ReadonlySet<string> = new Set(["sent", "resolved", "sending", "interrupted", "interrupted_inactive", "failed", "not_sent", "inactive", "nobody", "replaced", "replaced_uncertain"]);

export function updateRecipients(raw: unknown): UpdateRecipient[] {
  return list(raw).flatMap((item) => {
    const id = text(item, "id");
    const status = text(item, "status");
    if (id === null || status === null || !RECIPIENT_STATUSES.has(status)) return [];
    return [
      {
        id,
        version: Number(field(item, "version") ?? 0),
        email: text(item, "email"),
        status: status as RecipientStatus,
        canSend: field(item, "can_send") === true,
        reached: field(item, "reached") === true,
        outstanding: field(item, "outstanding") === true,
        error: text(item, "error"),
        at: text(item, "at") ?? "",
        resolution: noteOf(field(item, "resolution")),
      },
    ];
  });
}

export function addablePeople(raw: unknown): { portalUserId: string; email: string }[] {
  return list(raw).flatMap((item) => {
    const portalUserId = text(item, "portal_user_id");
    const email = text(item, "email");
    return portalUserId === null || email === null ? [] : [{ portalUserId, email }];
  });
}

function correspondenceOf(row: unknown): StaffCorrespondence | null {
  const id = text(row, "id");
  const kind = text(row, "kind");
  if (id === null || kind === null) return null;
  return {
    id,
    kind: kind as CorrespondenceKind,
    receivedOn: text(row, "received_on") ?? "",
    from: text(row, "from") ?? "",
    subject: text(row, "subject") ?? "",
    summary: text(row, "summary") ?? "",
    bouncedEmail: text(row, "bounced_email"),
    addressBlocked: field(row, "address_blocked") === true,
    addressVerified: noteOf(field(row, "address_verified")),
    disputeHandled: noteOf(field(row, "dispute_handled")),
    version: Number(field(row, "version") ?? 0),
    versions: list(field(row, "versions")).map((item) => ({
      version: Number(field(item, "version") ?? 0),
      kind: (text(item, "kind") ?? "recorded") as UpdateVersion["kind"],
      update: text(item, "customer_update"),
      action: text(item, "customer_action"),
      dueOn: text(item, "customer_due_on"),
      reason: text(item, "reason"),
      notify: field(item, "notify") === true,
      by: text(item, "by") ?? "",
      at: text(item, "at") ?? "",
    })),
    by: text(row, "by") ?? "",
    at: text(row, "at") ?? "",
    latestBounce: field(row, "latest_bounce") === true,
    duplicate: text(row, "duplicate_of") !== null,
    recipients: updateRecipients(field(row, "recipients")),
    addable: addablePeople(field(row, "addable")),
  };
}

const ATTEMPT_STATES: ReadonlySet<string> = new Set(["sending", "submitted", "failed", "outcome_unknown"]);

function attemptOf(row: unknown): StaffAttempt | null {
  const id = text(row, "id");
  const state = text(row, "state");
  if (id === null || state === null || !ATTEMPT_STATES.has(state)) return null;
  const acknowledgment = field(row, "acknowledgment");
  return {
    id,
    state: state as StaffAttempt["state"],
    resendOfAttemptId: text(row, "resend_of_attempt_id"),
    recipientEmail: text(row, "recipient_email") ?? "",
    startedBy: text(row, "started_by") ?? "",
    startedAt: text(row, "started_at") ?? "",
    finishedAt: text(row, "finished_at"),
    sesMessageId: text(row, "ses_message_id"),
    observedMessageId: text(row, "observed_message_id"),
    errorCode: text(row, "error_code"),
    errorText: text(row, "error_text"),
    submissionWritten: field(row, "submission_written") === true,
    resendAfter: text(row, "resend_after") ?? "",
    acknowledgment: text(acknowledgment, "at") === null ? null : { by: text(acknowledgment, "by") ?? "", at: text(acknowledgment, "at") ?? "" },
    resentByAttemptId: text(row, "resent_by_attempt_id"),
    otherSends: typeof field(row, "other_sends") === "number" ? (field(row, "other_sends") as number) : 0,
    canAcknowledge: field(row, "can_acknowledge") === true,
    canPrepareResend: field(row, "can_prepare_resend") === true,
    evidence: list(field(row, "evidence")).map((item) => ({
      basis: text(item, "basis") ?? "",
      foundIn: text(item, "found_in") ?? "",
      observedMessageId: text(item, "observed_message_id"),
      note: text(item, "note"),
      by: text(item, "by") ?? "",
      at: text(item, "at") ?? "",
    })),
  };
}

/** The key of one frozen copy. prepare_dispute_package checks the prefix; the role and hash keep keys unique. */
export function packageCopyKey(customerId: string, packageId: string, role: string, sha256: string): string {
  return `disputes/packages/${customerId.toLowerCase()}/${packageId.toLowerCase()}/${role}-${sha256}.pdf`;
}

/** Plain checks before anything is copied, so a form mistake leaves no copy behind. Null when fine. */
export function deadlineProblem(deadline: DeadlineInput): string | null {
  if (!DEADLINE_KINDS.has(deadline.kind)) return "Choose what the deadline is.";
  if (deadline.kind === "no_deadline_found" && deadline.lastDay.trim() !== "") return LAST_DAY_ENTERED;
  const note = oneLine(deadline.note);
  if (deadline.kind !== "printed_open" && (note.length < 3 || note.length > 1000)) {
    return deadline.kind === "late_request" || deadline.kind === "carrier_open"
      ? "Say where the last day comes from, 3 to 1,000 characters."
      : "Say which sources you checked and what you followed, 3 to 1,000 characters.";
  }
  if (note.length > 1000) return "Keep the deadline note to 1,000 characters.";
  if (deadline.kind !== "no_deadline_found") {
    if (!ISO_DAY.test(deadline.lastDay)) return "Enter the last day to dispute as a date.";
    const zone = deadline.timeZone.trim();
    if (zone !== "" && !ZONE.test(zone)) return "Enter the time zone the carrier states, such as America/Los_Angeles, or leave it empty.";
  }
  if (deadline.kind === "carrier_open" && !OPEN_SOURCES.has(deadline.source ?? "")) return "Choose where the last day comes from.";
  if (deadline.kind === "no_deadline_found" && oneLine(deadline.earlierDayReason ?? "") !== "" && !fits(deadline.earlierDayReason ?? "")) {
    return "Say why the earlier last day was wrong, 3 to 1,000 characters.";
  }
  if (deadline.kind === "late_request") {
    const { late } = deadline;
    if (late === undefined || !LATE_SOURCES.has(late.source)) return "Choose where the last day comes from.";
    if (!fits(late.reason)) return "Say why this is worth sending late, 3 to 1,000 characters.";
    if (late.noInvoiceDate && !fits(late.noInvoiceDateCheck)) return "Say how you checked that the dispute window has passed, 3 to 1,000 characters.";
  }
  return null;
}

function fits(value: string): boolean {
  const line = oneLine(value);
  return line.length >= 3 && line.length <= 1000;
}

/**
 * Prepares a package from the current draft. The package id is made here, so the copies can live under it
 * before the row exists. Each source file is copied with If-None-Match to disputes/packages/<customer>/<package>/
 * and S3's SHA-256 of the copy must equal the source's. The database checks the copies against the draft again,
 * under its locks. A refusal after copying leaves the copies unreferenced; nothing reads them. The deadline decision is
 * checked in the database before the first copy, so a deadline the database refuses leaves no copy at all; the database
 * makes the same decision again when it stores the package.
 */
export async function prepareDisputePackage(
  sql: ReviewSql,
  input: {
    customerId: string;
    invoiceId: string;
    versionId: string;
    templateVersion: string;
    relatedDocumentIds: string[];
    deadline: DeadlineInput;
    note: string;
    /** DISPUTE_FROM. The signature's address must be the address the email is sent from. */
    from: string | undefined;
    staff: Reviewer;
  },
  objects: PackageObjects,
  packageId: string = randomUUID(),
): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.invoiceId) || !isUuid(input.versionId) || !isUuid(packageId)) return { ok: false, message: CHANGED };
  if (!input.relatedDocumentIds.every(isUuid)) return { ok: false, message: CHANGED };
  const problem = deadlineProblem(input.deadline);
  if (problem !== null) return { ok: false, message: problem };
  const note = oneLine(input.note);
  if (note !== "" && (note.length < 3 || note.length > 1000)) return { ok: false, message: "Keep the note to 3 to 1,000 characters." };

  const sources = await sql.query<{ v: unknown }>(`SELECT staff_dispute_package_sources($1::uuid, $2::uuid, $3::uuid, $4::uuid[]) AS v`, [
    input.customerId,
    input.invoiceId,
    input.versionId,
    input.relatedDocumentIds,
  ]);
  const rows = list(sources.rows[0]?.v) as Source[];
  if (!rows.some((row) => row.role === "authorization")) return { ok: false, message: "The customer's authorization is not on file for this draft." };
  const problems = await readPrepareProblems(sql, input.customerId, input.invoiceId, input.from);
  const blocked = problems.billedParty ?? problems.sender;
  if (blocked !== null) return { ok: false, message: blocked };
  const deadline = JSON.stringify({
    kind: input.deadline.kind,
    last_day: input.deadline.lastDay === "" ? null : input.deadline.lastDay,
    time_zone: input.deadline.timeZone.trim() === "" ? null : input.deadline.timeZone.trim(),
    note: oneLine(input.deadline.note) === "" ? null : oneLine(input.deadline.note),
    ...(input.deadline.kind === "no_deadline_found" && input.deadline.printedGivesNoDay === true ? { printed_gives_no_day: true } : {}),
    ...(input.deadline.kind === "no_deadline_found" && oneLine(input.deadline.earlierDayReason ?? "") !== "" ? { earlier_day_reason: oneLine(input.deadline.earlierDayReason ?? "") } : {}),
    ...(input.deadline.kind === "carrier_open" ? { source: input.deadline.source ?? null } : {}),
    ...(input.deadline.kind !== "late_request" || input.deadline.late === undefined
      ? {}
      : {
          source: input.deadline.late.source,
          late_reason: oneLine(input.deadline.late.reason),
          no_invoice_date: input.deadline.late.noInvoiceDate,
          no_invoice_date_check: oneLine(input.deadline.late.noInvoiceDateCheck),
        }),
  });
  try {
    await sql.query(`SELECT check_dispute_deadline($1::uuid, $2::uuid, $3::jsonb, $4, $5)`, [input.customerId, input.invoiceId, deadline, input.staff.sub, input.staff.name]);
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
  const attachments: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (row.source_key === null || row.source_key === "") return { ok: false, message: "A file in this draft is not stored. Nothing was prepared." };
    const destKey = packageCopyKey(input.customerId, packageId, row.role, row.source_sha256);
    const copied = await objects.copy({ sourceKey: row.source_key, sourceVersionId: row.source_version_id, destKey });
    if (copied.versionId === null || copied.versionId === "" || copied.versionId === "null") {
      return { ok: false, message: "A copy was stored without a version. Nothing was prepared." };
    }
    if (copied.sha256 !== row.source_sha256 || (copied.bytes !== null && copied.bytes !== row.bytes)) {
      return { ok: false, message: "A copied file does not match its source. Nothing was prepared." };
    }
    attachments.push({
      role: row.role,
      source_document_id: row.source_document_id,
      authorization_id: row.authorization_id,
      source_sha256: row.source_sha256,
      copy_key: destKey,
      copy_version_id: copied.versionId,
      copy_sha256: copied.sha256,
      filename: row.filename,
      bytes: row.bytes,
    });
  }
  return write(() =>
    sql.query<{ id: string }>(
      `SELECT (prepare_dispute_package($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::uuid[], $7::jsonb, $8::jsonb, $9, $10, $11, $12))->>'package_id' AS id`,
      [
        packageId,
        input.customerId,
        input.invoiceId,
        input.versionId,
        input.templateVersion,
        input.relatedDocumentIds,
        deadline,
        JSON.stringify(attachments),
        note === "" ? null : note,
        input.staff.sub,
        input.staff.name,
        isAddress(input.from) ? input.from : null,
      ],
    ),
  );
}

/** Staff choose the recipient of a draft whose recipient reads "confirm". The database applies the rules. */
export async function selectDisputeRecipient(
  sql: ReviewSql,
  input: {
    customerId: string;
    invoiceId: string;
    versionId: string;
    /** "invoice:<email>" for one of the invoice's own addresses, "contact:<id>" for a directory contact. */
    choice: string;
    reason: string;
    replaces: string | null;
    staff: Reviewer;
  },
): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.invoiceId) || !isUuid(input.versionId)) return { ok: false, message: CHANGED };
  if (input.replaces !== null && !isUuid(input.replaces)) return { ok: false, message: CHANGED };
  const reason = oneLine(input.reason);
  if (reason.length < 3 || reason.length > 500) return { ok: false, message: "Say why this recipient, 3 to 500 characters." };
  let kind: "invoice_address" | "directory";
  let contactId: string | null = null;
  let email: string | null = null;
  if (input.choice.startsWith("invoice:")) {
    kind = "invoice_address";
    email = input.choice.slice("invoice:".length);
  } else if (input.choice.startsWith("contact:") && isUuid(input.choice.slice("contact:".length))) {
    kind = "directory";
    contactId = input.choice.slice("contact:".length);
  } else {
    return { ok: false, message: "Choose a recipient." };
  }
  return write(() =>
    sql.query<{ id: string }>(`SELECT select_dispute_recipient($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7, $8::uuid, $9, $10) AS id`, [
      input.customerId,
      input.invoiceId,
      input.versionId,
      kind,
      contactId,
      email,
      reason,
      input.replaces,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

/** Records the customer's instruction to withdraw an approval, with where it came from. Staff never approve. */
export async function recordStaffWithdrawal(
  sql: ReviewSql,
  input: { customerId: string; packageId: string; instructionRef: string; staff: Reviewer },
): Promise<PackageResult> {
  if (!isUuid(input.customerId) || !isUuid(input.packageId)) return { ok: false, message: CHANGED };
  const reference = oneLine(input.instructionRef);
  if (reference.length < 3 || reference.length > 500) return { ok: false, message: "Say where the customer's instruction came from, 3 to 500 characters." };
  return write(() =>
    sql.query<{ id: string }>(`SELECT staff_record_dispute_withdrawal($1::uuid, $2::uuid, $3, $4, $5) AS id`, [
      input.customerId,
      input.packageId,
      reference,
      input.staff.sub,
      input.staff.name,
    ]),
  );
}

export const NOTICES_NOT_SET_UP = "Customer emails are not set up.";

/** Who a round of notices reached. skipped: people the claim refused, with why (told already, resolved, being told now). */
export type Notices<Skipped extends string> = { sent: number; failed: number; uncertain: number; skipped: Skipped[] };

/** closed: the package no longer waits for approval. */
export type ApprovalNotices = Notices<RecipientStatus | "closed">;

/**
 * Tells each active approver not told yet that a package is ready, or the one named (first try or again). Each person
 * is claimed right before their email: claim_dispute_approval_notice checks at that moment, under the customer's lock,
 * that the package still waits for approval, that they are an active approver, not told, not resolved by hand, and not
 * being told by someone else. A failed notice can be sent again; a carrier email never can.
 */
export async function sendApprovalNotices(
  sql: ReviewSql,
  input: { customerId: string; packageId: string; actor: string; mailer: DisputeMailer | null; origin: string | null; only?: string },
): Promise<ApprovalNotices> {
  let people = [input.only ?? ""];
  if (input.only === undefined) {
    const recipients = await sql.query<{ v: unknown }>(`SELECT staff_dispute_notice_recipients($1::uuid, $2::uuid, clock_timestamp()) AS v`, [input.customerId, input.packageId]);
    people = list(field(recipients.rows[0]?.v, "approvers")).flatMap((item) => text(item, "portal_user_id") ?? []);
  }
  const result: ApprovalNotices = { sent: 0, failed: 0, uncertain: 0, skipped: [] };
  for (const person of people) {
    const claimed = (
      await sql.query<{ v: unknown }>(`SELECT claim_dispute_approval_notice($1::uuid, $2::uuid, $3::uuid, $4) AS v`, [input.customerId, input.packageId, person, input.actor])
    ).rows[0]?.v;
    const claimId = text(claimed, "claim_id");
    const email = text(claimed, "email");
    if (claimId === null || email === null) {
      result.skipped.push((text(claimed, "status") ?? "inactive") as RecipientStatus | "closed");
      continue;
    }
    const outcome = await sendNotice(input, (origin) => approvalRequestedNotice(origin, input.packageId, email, sendByText(text(claimed, "cutoff_at")), field(claimed, "late") === true));
    if (outcome.state !== "uncertain") await recordNotice(sql, "record_dispute_approval_notice", input, claimId, email, outcome);
    result[outcome.state] += 1;
  }
  return result;
}

export type NoticeOutcome = { state: "sent"; messageId: string } | { state: "failed"; error: string } | { state: "uncertain" };

/**
 * One notice, one SES call. failed only when the email certainly did not go out: nothing is configured, or SES refused
 * it. A timeout, a lost connection, a 5xx, throttling or an answer without a message id is uncertain, by the same rule
 * as a carrier email. An uncertain claim is left without a result: it reads as being sent for 5 minutes, then as
 * stopped with no result, and staff are told that a retry may be a second copy.
 */
export async function sendNotice(via: { mailer: DisputeMailer | null; origin: string | null }, notice: (origin: string) => DisputeNotice): Promise<NoticeOutcome> {
  if (via.mailer === null || via.origin === null) return { state: "failed", error: NOTICES_NOT_SET_UP };
  try {
    return { state: "sent", messageId: await via.mailer(notice(via.origin)) };
  } catch (error) {
    const { outcome, code } = carrierSendOutcome(error);
    return outcome === "rejected" ? { state: "failed", error: `SES refused: ${code}` } : { state: "uncertain" };
  }
}

/** Three tries: a result lost here would let staff email the person a second time. The email itself is never retried. */
export async function recordNotice(
  sql: ReviewSql,
  writer: "record_dispute_approval_notice" | "record_dispute_update_notice",
  input: { customerId: string; actor: string },
  claimId: string,
  email: string,
  outcome: Exclude<NoticeOutcome, { state: "uncertain" }>,
): Promise<void> {
  const values = [input.customerId, claimId, email, outcome.state, outcome.state === "sent" ? outcome.messageId : null, outcome.state === "failed" ? outcome.error : null, input.actor];
  for (let left = 2; ; left -= 1) {
    try {
      await sql.query(`SELECT ${writer}($1::uuid, $2::uuid, $3, $4, $5, $6, $7)`, values);
      return;
    } catch (error) {
      if (left === 0 || reviewMessage(error) !== null) throw error;
    }
  }
}

export function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Runs one database writer: its id, or its refusal in plain words. */
export async function write(run: () => Promise<{ rows: { id: string }[] }>): Promise<PackageResult> {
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

export function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

export function text(value: unknown, key: string): string | null {
  const found = field(value, key);
  return typeof found === "string" && found !== "" ? found : null;
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
