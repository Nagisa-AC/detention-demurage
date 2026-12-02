"use server";

import { revalidatePath } from "next/cache";
import { APPROVAL_PAUSED, approvalPaused } from "dd-core";
import { allocateInvoice } from "../../../allocate";
import { logAllocateFailure } from "../../../log";
import { saveReissueChoice } from "../../../reissue";
import { acknowledgePage, parseReviewCommand, runReviewCommand } from "../../../review-actions";
import { recordApproval, recordBillingParty, withReviewDb } from "../../../review-data";
import { runChecksForInvoice } from "../../../rules-run";
import { ReviewerRequired, SIGN_IN_AGAIN, requireReviewer, requireSession, type Reviewer } from "../../../session";

export type ReviewActionState = { message: string };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "The decision could not be saved.";

/**
 * Runs one review action for the signed-in reviewer. The reviewer comes from the session only.
 * The command is checked again here and in the database.
 */
export async function reviewAction(
  invoiceId: string,
  reviewRevision: string,
  command: unknown,
): Promise<ReviewActionState> {
  let reviewer: Reviewer;
  try {
    reviewer = await requireReviewer({ path: "/review/action" });
  } catch (error) {
    if (error instanceof ReviewerRequired) return { message: SIGN_IN_AGAIN };
    throw error;
  }
  const parsed = parseReviewCommand(command);
  if (parsed === null) return { message: "That review action is not known." };
  const expectedRevision = Number(reviewRevision);
  if (!/^\d+$/.test(reviewRevision) || !Number.isSafeInteger(expectedRevision)) {
    return { message: "This invoice changed. Reload it and try again." };
  }
  try {
    const result = await withReviewDb((sql) =>
      runReviewCommand(sql, { invoiceId, reviewer, expectedRevision, command: parsed }),
    );
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath("/review");
  revalidatePath(`/review/${invoiceId}`);
  return { message: "" };
}

/** Records that this reviewer checked one page of the current extraction. */
export async function markPageReviewed(invoiceId: string, page: number): Promise<ReviewActionState> {
  let reviewer: Reviewer;
  try {
    reviewer = await requireReviewer({ path: "/review/page" });
  } catch (error) {
    if (error instanceof ReviewerRequired) return { message: SIGN_IN_AGAIN };
    throw error;
  }
  try {
    const result = await withReviewDb((sql) => acknowledgePage(sql, { invoiceId, reviewer, page }));
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath(`/review/${invoiceId}`);
  return { message: "" };
}

export async function approveInvoice(invoiceId: string): Promise<ReviewActionState> {
  if (approvalPaused()) return { message: APPROVAL_PAUSED };
  let reviewer: Reviewer;
  try {
    reviewer = await requireReviewer({ path: "/review/approve" });
  } catch (error) {
    if (error instanceof ReviewerRequired) return { message: SIGN_IN_AGAIN };
    throw error;
  }
  const at = new Date().toISOString();
  try {
    const result = await withReviewDb((sql) =>
      recordApproval(sql, { invoiceId, actor: reviewer.name, reviewerSub: reviewer.sub, at }),
    );
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  try {
    await withReviewDb((sql) => allocateInvoice(sql, invoiceId));
  } catch (error) {
    // The approval is already committed. The log is ids only, so the operator can run pnpm allocate.
    let customerId: string | null = null;
    try {
      const found = await withReviewDb((sql) =>
        sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1::uuid`, [invoiceId]),
      );
      customerId = found?.rows[0]?.customer_id ?? null;
    } catch {
      // The lookup failed. The log still names the invoice.
    }
    logAllocateFailure(invoiceId, customerId, error);
  }
  try {
    await withReviewDb((sql) => runChecksForInvoice(sql, invoiceId));
  } catch {
    // The approval is already committed. The customer page shows the failed run.
  }
  revalidatePath("/review");
  revalidatePath(`/review/${invoiceId}`);
  revalidatePath("/customers");
  return { message: "" };
}

export async function setReissueLink(invoiceId: string, originalInvoiceId: string, note: string): Promise<ReviewActionState> {
  const session = await requireSession({ path: "/review/reissue" });
  try {
    const result = await withReviewDb((sql) =>
      saveReissueChoice(sql, { reissueInvoiceId: invoiceId, originalInvoiceId, note, actor: session.name }),
    );
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  try {
    await withReviewDb((sql) => runChecksForInvoice(sql, invoiceId));
  } catch {
    // The link is already committed. The customer page shows the failed run.
  }
  revalidatePath("/review");
  revalidatePath(`/review/${invoiceId}`);
  revalidatePath("/customers");
  return { message: "" };
}

export async function setBillingParty(
  invoiceId: string,
  partyId: string,
  backfill: boolean,
): Promise<ReviewActionState> {
  const session = await requireSession({ path: "/review/billing-party" });
  const at = new Date().toISOString();
  try {
    const result = await withReviewDb((sql) =>
      recordBillingParty(sql, { invoiceId, partyId, actor: session.name, at, backfill }),
    );
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath("/review");
  revalidatePath(`/review/${invoiceId}`);
  return { message: "" };
}
