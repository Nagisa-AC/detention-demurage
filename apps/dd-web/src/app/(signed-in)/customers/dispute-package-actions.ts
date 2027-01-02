"use server";

import { revalidatePath } from "next/cache";
import { portalOrigin, sesCarrierMailer, sesDisputeMailer } from "portal/dispute-mail";
import { addNoticeRecipient, finishFollowUp, oneNoticeText, resolveBounce, resolveNotice, sendUpdateNotices, setFollowUp } from "../../../dispute-correspondence";
import { DRAFT_WRITER } from "../../../dispute-drafts";
import { s3PackageObjects } from "../../../dispute-packages-s3";
import {
  NOTICES_STOPPED,
  prepareDisputePackage,
  recordStaffWithdrawal,
  selectDisputeRecipient,
  sendApprovalNotices,
  type ApprovalNotices,
  type PackageResult,
} from "../../../dispute-packages";
import { acknowledgeResendRisk, prepareResendPackage, sendDisputePackage, settleDisputeSend } from "../../../dispute-sending";
import { s3SentObjects } from "../../../dispute-sending-s3";
import { uploadConfig, webS3 } from "../../../intake/aws";
import { isUuid } from "../../../intake/limits";
import { withReviewDb, type ReviewSql } from "../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

export type PackageFormState = { message: string; ok?: boolean };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "This could not be saved.";
const STOPPED = "Sending stopped with an error. Reload and check this notice before trying again.";

/** Prepares a package for the customer's approval, then tells each active approver. Nothing goes to the carrier. */
export async function preparePackageAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const config = uploadConfig();
  if (config === null) return { message: "File storage is not configured." };
  let packageId = "";
  const result = await run("/customers/dispute-packages/prepare", customerId, invoiceId, async (sql, staff) => {
    const prepared = await prepareDisputePackage(
      sql,
      {
        customerId,
        invoiceId,
        versionId: text(formData, "versionId"),
        templateVersion: DRAFT_WRITER.templateVersion,
        relatedDocumentIds: formData.getAll("related").filter((value): value is string => typeof value === "string"),
        deadline: {
          kind: text(formData, "deadlineKind"),
          lastDay: text(formData, "lastDay"),
          timeZone: text(formData, "timeZone"),
          note: text(formData, "deadlineNote"),
          printedGivesNoDay: text(formData, "printedGivesNoDay") === "yes",
          earlierDayReason: text(formData, "earlierDayReason"),
          source: text(formData, "openSource"),
          late: {
            source: text(formData, "lateSource"),
            reason: text(formData, "lateReason"),
            noInvoiceDate: text(formData, "noInvoiceDate") === "yes",
            noInvoiceDateCheck: text(formData, "noInvoiceDateCheck"),
          },
        },
        note: text(formData, "note"),
        from: process.env.DISPUTE_FROM,
        staff,
      },
      s3PackageObjects(webS3(), config.bucket),
    );
    if (prepared.ok) packageId = prepared.id;
    return prepared;
  });
  if (!result.ok) return result.state;
  let notices: ApprovalNotices | null;
  try {
    notices = await withReviewDb((sql) => notify(sql, customerId, packageId, result.staff.name));
  } catch {
    // Nothing may have been recorded, so there may be no failed notice to Send again. Each active approver
    // without a notice or a try gets Send notice on the package instead (staff_dispute_packages unnotified).
    return { ok: true, message: NOTICES_STOPPED };
  }
  revalidatePath(`/customers/${customerId}/dispute-drafts/${invoiceId}`);
  if (notices === null || (notices.sent === 0 && notices.failed === 0 && notices.uncertain === 0)) return { ok: true, message: "Prepared. No active approver to tell." };
  if (notices.uncertain > 0) return { ok: true, message: "Prepared. We don't know whether every approver's email went out. Check each notice on the package." };
  return { ok: true, message: notices.failed === 0 ? "Prepared. The approvers were told." : "Prepared. Some approvers could not be told; use Send again." };
}

export async function selectRecipientAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const replaces = text(formData, "replaces");
  const result = await run("/customers/dispute-packages/recipient", customerId, invoiceId, (sql, staff) =>
    selectDisputeRecipient(sql, {
      customerId,
      invoiceId,
      versionId: text(formData, "versionId"),
      choice: text(formData, "choice"),
      reason: text(formData, "reason"),
      replaces: replaces === "" ? null : replaces,
      staff,
    }),
  );
  return result.ok ? { ok: true, message: "Recipient saved." } : result.state;
}

export async function recordWithdrawalAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const result = await run("/customers/dispute-packages/withdraw", customerId, invoiceId, (sql, staff) =>
    recordStaffWithdrawal(sql, { customerId, packageId: text(formData, "packageId"), instructionRef: text(formData, "instructionRef"), staff }),
  );
  return result.ok ? { ok: true, message: "Withdrawal recorded." } : result.state;
}

/** Sends one approval notice, first try or again. Whether that person may still be told is checked when it is claimed. */
export async function resendNoticeAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const session = await requireSession({ path: "/customers/dispute-packages/notice" });
  let staff: Reviewer;
  try {
    staff = reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return { message: SIGN_IN_AGAIN };
    throw error;
  }
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  if (!isUuid(text(formData, "packageId")) || !isUuid(text(formData, "portalUserId"))) return { message: NOT_SAVED };
  let outcome: ApprovalNotices | null;
  try {
    outcome = await withReviewDb((sql) => notify(sql, customerId, text(formData, "packageId"), staff.name, text(formData, "portalUserId")));
  } catch {
    return { message: STOPPED };
  }
  if (outcome === null) return { message: NOT_CONFIGURED };
  refresh(customerId, invoiceId);
  return { ...(outcome.sent > 0 ? { ok: true } : {}), message: oneNoticeText(outcome) };
}

/**
 * Sends one approved package to the carrier (D3a-3): the gate under locks, then one SES call, then the result.
 * The message says plainly whether SES accepted, refused, or the outcome is uncertain.
 */
export async function sendPackageAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const config = uploadConfig();
  if (config === null) return { message: "File storage is not configured." };
  const staff = await staffOf("/customers/dispute-packages/send");
  if (staff === null) return { message: SIGN_IN_AGAIN };
  let result: Awaited<ReturnType<typeof sendDisputePackage>> | null;
  try {
    result = await withReviewDb((sql) =>
      sendDisputePackage(
        sql,
        { customerId, packageId: text(formData, "packageId"), confirmed: formData.get("confirmed") === "on", staff },
        {
          objects: s3SentObjects(webS3(), config.bucket),
          mailer: sesCarrierMailer(process.env),
          from: process.env.DISPUTE_FROM,
          templateVersion: DRAFT_WRITER.templateVersion,
        },
      ),
    );
  } catch {
    return { message: "Nothing was sent: the send could not start. Reload and check the package's send history." };
  }
  if (result === null) return { message: NOT_CONFIGURED };
  refresh(customerId, invoiceId);
  if (!result.ok) return { message: result.message };
  return { ok: result.state === "submitted", message: result.message };
}

/** Staff found the email in audits@: confirm the send with what ties it to the attempt. */
export async function settleSendAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const result = await run("/customers/dispute-packages/settle", customerId, invoiceId, (sql, staff) =>
    settleDisputeSend(sql, {
      customerId,
      attemptId: text(formData, "attemptId"),
      basis: text(formData, "basis"),
      messageId: text(formData, "messageId"),
      foundIn: text(formData, "foundIn"),
      note: text(formData, "note"),
      staff,
    }),
  );
  return result.ok ? { ok: true, message: "Recorded as sent." } : result.state;
}

export async function acknowledgeResendAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const result = await run("/customers/dispute-packages/acknowledge", customerId, invoiceId, (sql, staff) =>
    acknowledgeResendRisk(sql, { customerId, attemptId: text(formData, "attemptId"), confirmed: formData.get("confirmed") === "on", staff }),
  );
  return result.ok ? { ok: true, message: "Acknowledged. You can prepare the resend." } : result.state;
}

/** Prepares the "Resent: " package for the customer's approval, then tells the approvers. Nothing goes to the carrier. */
export async function prepareResendAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const config = uploadConfig();
  if (config === null) return { message: "File storage is not configured." };
  let packageId = "";
  const result = await run("/customers/dispute-packages/resend", customerId, invoiceId, async (sql, staff) => {
    const prepared = await prepareResendPackage(
      sql,
      { customerId, attemptId: text(formData, "attemptId"), templateVersion: DRAFT_WRITER.templateVersion, staff },
      s3PackageObjects(webS3(), config.bucket),
    );
    if (prepared.ok) packageId = prepared.id;
    return prepared;
  });
  if (!result.ok) return result.state;
  try {
    await withReviewDb((sql) => notify(sql, customerId, packageId, result.staff.name));
  } catch {
    return { ok: true, message: NOTICES_STOPPED };
  }
  return { ok: true, message: "Resend prepared for the customer's approval." };
}

/** What staff did about a bounce: the address was checked, or the dispute was handled another way. */
export async function resolveBounceAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const result = await run("/customers/dispute-packages/bounce", customerId, text(formData, "invoiceId"), (sql, staff) =>
    resolveBounce(sql, { customerId, correspondenceId: text(formData, "correspondenceId"), kind: text(formData, "kind"), note: text(formData, "note"), staff }),
  );
  return result.ok ? { ok: true, message: "Recorded." } : result.state;
}

export async function setFollowUpAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const result = await run("/customers/dispute-packages/follow-up", customerId, invoiceId, (sql, staff) =>
    setFollowUp(sql, { customerId, invoiceId, followUpOn: text(formData, "followUpOn"), action: text(formData, "action"), replaces: text(formData, "replaces"), staff }),
  );
  return result.ok ? { ok: true, message: "Follow-up saved." } : result.state;
}

export async function finishFollowUpAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const result = await run("/customers/dispute-packages/follow-up-done", customerId, text(formData, "invoiceId"), (sql, staff) =>
    finishFollowUp(sql, { customerId, actionId: text(formData, "actionId"), staff }),
  );
  return result.ok ? { ok: true, message: "Done." } : result.state;
}

/** Closes one notice by hand: the customer was told another way, or it no longer matters. */
export async function resolveNoticeAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  const result = await run("/customers/dispute-packages/resolve-notice", customerId, text(formData, "invoiceId"), (sql, staff) =>
    resolveNotice(sql, { customerId, recipientId: text(formData, "recipientId"), noticeId: text(formData, "noticeId"), claimId: text(formData, "claimId"), note: text(formData, "note"), staff }),
  );
  return result.ok ? { ok: true, message: "Resolved." } : result.state;
}

/** Tells one person a customer update is for, and nobody else. */
export async function sendUpdateNoticeAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const staff = await staffOf("/customers/dispute-packages/update-notice");
  if (staff === null) return { message: SIGN_IN_AGAIN };
  return tellOne(formData, staff, text(formData, "recipientId"));
}

/** Adds one active approver to an update nobody could be told about, then tells that person. */
export async function addNoticeRecipientAction(_previous: PackageFormState, formData: FormData): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  let recipientId = "";
  const result = await run("/customers/dispute-packages/add-recipient", customerId, text(formData, "invoiceId"), async (sql, staff) => {
    const added = await addNoticeRecipient(sql, { customerId, correspondenceId: text(formData, "correspondenceId"), portalUserId: text(formData, "portalUserId"), version: Number(text(formData, "version")), staff });
    if (added.ok) recipientId = added.id;
    return added;
  });
  return result.ok ? tellOne(formData, result.staff, recipientId) : result.state;
}

async function tellOne(formData: FormData, staff: Reviewer, recipientId: string): Promise<PackageFormState> {
  const customerId = text(formData, "customerId");
  if (recipientId === "") return { message: NOT_SAVED };
  let outcome: Awaited<ReturnType<typeof sendUpdateNotices>> | null;
  try {
    outcome = await withReviewDb((sql) =>
      sendUpdateNotices(sql, {
        customerId,
        correspondenceId: text(formData, "correspondenceId"),
        only: recipientId,
        actor: staff.name,
        mailer: sesDisputeMailer(process.env),
        origin: portalOrigin(process.env.PORTAL_URL),
      }),
    );
  } catch {
    return { message: STOPPED };
  }
  if (outcome === null) return { message: NOT_CONFIGURED };
  refresh(customerId, text(formData, "invoiceId"));
  return { ...(outcome.sent > 0 ? { ok: true } : {}), message: oneNoticeText(outcome) };
}

async function staffOf(path: string): Promise<Reviewer | null> {
  const session = await requireSession({ path });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return null;
    throw error;
  }
}

async function notify(sql: ReviewSql, customerId: string, packageId: string, actor: string, only?: string): Promise<ApprovalNotices> {
  return sendApprovalNotices(sql, {
    customerId,
    packageId,
    actor,
    mailer: sesDisputeMailer(process.env),
    origin: portalOrigin(process.env.PORTAL_URL),
    ...(only === undefined ? {} : { only }),
  });
}

/** The dispute's page and the Disputes page's lists, which both show it. */
function refresh(customerId: string, invoiceId: string): void {
  revalidatePath(`/customers/${customerId}/dispute-drafts/${invoiceId}`);
  revalidatePath("/disputes");
}

async function run(
  path: string,
  customerId: string,
  invoiceId: string,
  write: (sql: ReviewSql, staff: Reviewer) => Promise<PackageResult>,
): Promise<{ ok: true; staff: Reviewer } | { ok: false; state: PackageFormState }> {
  const session = await requireSession({ path });
  let staff: Reviewer;
  try {
    staff = reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return { ok: false, state: { message: SIGN_IN_AGAIN } };
    throw error;
  }
  let saved: PackageResult | null;
  try {
    saved = await withReviewDb((sql) => write(sql, staff));
  } catch {
    return { ok: false, state: { message: NOT_SAVED } };
  }
  if (saved === null) return { ok: false, state: { message: NOT_CONFIGURED } };
  if (!saved.ok) return { ok: false, state: { message: saved.message } };
  refresh(customerId, invoiceId);
  return { ok: true, staff };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
