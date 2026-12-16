"use server";

import { revalidatePath } from "next/cache";
import { draftCandidates, generateDisputeDrafts } from "../../../dispute-drafts";
import { withReviewDb } from "../../../review-data";
import { ReviewerRequired, requireSession, reviewerOf, type Reviewer } from "../../../session";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Staff ask for drafts to be written now: one invoice, or every invoice of the customer that needs one (one
 * batch at a time). Nothing is sent. The outcome is read back from the database by the list.
 */
export async function generateDraftsNow(formData: FormData): Promise<void> {
  const session = await requireSession({ path: "/customers/dispute-drafts/generate" });
  // The reviewer role, as the finding actions require it. A session without it writes nothing.
  let reviewer: Reviewer;
  try {
    reviewer = reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return;
    throw error;
  }
  const customerId = formData.get("customerId");
  const invoiceId = formData.get("invoiceId");
  if (typeof customerId !== "string" || !UUID.test(customerId)) return;
  if (invoiceId !== null && (typeof invoiceId !== "string" || !UUID.test(invoiceId))) return;
  try {
    await withReviewDb(async (sql) => {
      const invoiceIds = invoiceId === null ? await draftCandidates(sql, customerId) : [invoiceId];
      await generateDisputeDrafts(sql, { customerId, invoiceIds, trigger: "staff_retry", actor: reviewer.name });
    });
  } catch {
    // A failure on an invoice is recorded on it; the list shows it after the reload.
  }
  revalidatePath(`/customers/${customerId}/dispute-drafts`);
}
