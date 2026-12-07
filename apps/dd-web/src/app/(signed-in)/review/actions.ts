"use server";

import { revalidatePath } from "next/cache";
import { allocateInvoice } from "../../../allocate";
import { logAllocateFailure } from "../../../log";
import { saveReissueChoice } from "../../../reissue";
import { acknowledgePage, parseReviewCommand, runReviewCommand } from "../../../review-actions";
import { recordApproval, recordBillingParty, withReviewDb } from "../../../review-data";
import { runChecksForInvoice } from "../../../rules-run";
import { setInvoiceAside, undoInvoiceAside } from "../../../set-aside";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

export type ReviewActionState = { message: string };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "The decision could not be saved.";
const STALE_REVISION = "This invoice changed. Reload it and try again.";

/**
 * Runs one review action for the signed-in reviewer. The reviewer comes from the session only.
 * The command is checked again here and in the database.
 */
export async function reviewAction(
  invoiceId: string,
  reviewRevision: string,
  command: unknown,
): Promise<ReviewActionState> {
  const reviewer = await reviewerFor("/review/action");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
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
  const reviewer = await reviewerFor("/review/page");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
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

/**
 * Approves the revision the page was rendered at, under the carrier the form shows.
 * approve_invoice checks all of it again under the customer lock. The reviewer comes from the session only.
 */
export async function approveInvoice(
  invoiceId: string,
  reviewRevision: string,
  partyId: string,
  settingsVersion: number,
): Promise<ReviewActionState> {
  const reviewer = await reviewerFor("/review/approve");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const expectedRevision = Number(reviewRevision);
  if (!/^\d+$/.test(reviewRevision) || !Number.isSafeInteger(expectedRevision)) {
    return { message: STALE_REVISION };
  }
  if (!Number.isSafeInteger(settingsVersion) || settingsVersion < 1) {
    return { message: "That billing party is not in the current settings." };
  }
  try {
    const result = await withReviewDb((sql) =>
      recordApproval(sql, { invoiceId, reviewer, expectedRevision, partyId, settingsVersion }),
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
  const reviewer = await reviewerFor("/review/reissue");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  try {
    const result = await withReviewDb((sql) =>
      saveReissueChoice(sql, {
        reissueInvoiceId: invoiceId,
        originalInvoiceId,
        note,
        actor: reviewer.name,
        actorSub: reviewer.sub,
      }),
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
  reviewRevision: string,
  partyId: string,
  backfill: boolean,
): Promise<ReviewActionState> {
  const reviewer = await reviewerFor("/review/billing-party");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const expectedRevision = Number(reviewRevision);
  if (!/^\d+$/.test(reviewRevision) || !Number.isSafeInteger(expectedRevision)) {
    return { message: STALE_REVISION };
  }
  const at = new Date().toISOString();
  try {
    const result = await withReviewDb((sql) =>
      recordBillingParty(sql, {
        invoiceId,
        expectedRevision,
        partyId,
        actor: reviewer.name,
        reviewerSub: reviewer.sub,
        at,
        backfill,
      }),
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

/** The signed-in reviewer, or null for a session from before reviewer ids. Never from the form. */
/**
 * Sets an invoice whose stored read is incomplete aside, with a required reason. The reviewer comes from the
 * session only. set_invoice_aside checks every condition again under the customer lock and writes the audit event.
 */
export async function setAside(invoiceId: string, reason: string): Promise<ReviewActionState> {
  const reviewer = await reviewerFor("/review/set-aside");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  try {
    const result = await withReviewDb((sql) => setInvoiceAside(sql, { invoiceId, reason, reviewer }));
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath("/review");
  revalidatePath(`/review/${invoiceId}`);
  return { message: "" };
}

/**
 * Undoes the set-aside decision the page showed (decisionId). The database refuses if a different
 * decision is active now. The decision and its reason stay on record.
 */
export async function undoAside(invoiceId: string, decisionId: string): Promise<ReviewActionState> {
  const reviewer = await reviewerFor("/review/set-aside");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  try {
    const result = await withReviewDb((sql) => undoInvoiceAside(sql, { invoiceId, decisionId, reviewer }));
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath("/review");
  revalidatePath(`/review/${invoiceId}`);
  return { message: "" };
}

async function reviewerFor(path: string): Promise<Reviewer | null> {
  const session = await requireSession({ path });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return null;
    throw error;
  }
}
