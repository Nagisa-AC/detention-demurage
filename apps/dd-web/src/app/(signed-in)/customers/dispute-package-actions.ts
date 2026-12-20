"use server";

import { revalidatePath } from "next/cache";
import { portalOrigin, sesDisputeMailer } from "portal/dispute-mail";
import { DRAFT_WRITER } from "../../../dispute-drafts";
import { s3PackageObjects } from "../../../dispute-packages-s3";
import {
  NOTICES_STOPPED,
  prepareDisputePackage,
  recordStaffWithdrawal,
  selectDisputeRecipient,
  sendApprovalNotices,
  type PackageResult,
} from "../../../dispute-packages";
import { uploadConfig, webS3 } from "../../../intake/aws";
import { withReviewDb, type ReviewSql } from "../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

export type PackageFormState = { message: string; ok?: boolean };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "This could not be saved.";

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
        },
        note: text(formData, "note"),
        staff,
      },
      s3PackageObjects(webS3(), config.bucket),
    );
    if (prepared.ok) packageId = prepared.id;
    return prepared;
  });
  if (!result.ok) return result.state;
  let notices: { sent: number; failed: number } = { sent: 0, failed: 0 };
  try {
    notices = (await withReviewDb((sql) => notify(sql, customerId, packageId, result.staff.name))) ?? notices;
  } catch {
    // Nothing may have been recorded, so there may be no failed notice to Send again. Each active approver
    // without a recorded notice gets Send notice on the package instead (staff_dispute_packages unnotified).
    return { ok: true, message: NOTICES_STOPPED };
  }
  revalidatePath(`/customers/${customerId}/dispute-drafts/${invoiceId}`);
  if (notices.sent === 0 && notices.failed === 0) return { ok: true, message: "Prepared. No active approver to tell." };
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

/** Sends one failed approval notice again, as a new attempt. */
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
  let outcome: { sent: number; failed: number } | null;
  try {
    outcome = await withReviewDb((sql) => notify(sql, customerId, text(formData, "packageId"), staff.name, text(formData, "portalUserId")));
  } catch {
    return { message: NOT_SAVED };
  }
  if (outcome === null) return { message: NOT_CONFIGURED };
  revalidatePath(`/customers/${customerId}/dispute-drafts/${invoiceId}`);
  if (outcome.sent > 0) return { ok: true, message: "Sent." };
  if (outcome.failed > 0) return { message: "It failed. The failure is recorded." };
  return { message: "Nothing was sent. The package is no longer waiting for approval, or that person is no longer an active approver." };
}

async function notify(sql: ReviewSql, customerId: string, packageId: string, actor: string, only?: string): Promise<{ sent: number; failed: number }> {
  return sendApprovalNotices(sql, {
    customerId,
    packageId,
    actor,
    mailer: sesDisputeMailer(process.env),
    origin: portalOrigin(process.env.PORTAL_URL),
    ...(only === undefined ? {} : { only }),
  });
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
  revalidatePath(`/customers/${customerId}/dispute-drafts/${invoiceId}`);
  return { ok: true, staff };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
