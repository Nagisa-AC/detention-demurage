import { after } from "next/server";
import { draftCandidates, generateDisputeDrafts, invoiceOfFindingStatus, type DraftTrigger } from "./dispute-drafts";
import { withReviewDb } from "./review-data";

/**
 * Generates dispute drafts once the staff action's response is sent. The action has already committed, so a
 * failure here never undoes it; a failure on one invoice is recorded on that invoice, and anything this run
 * does not reach stays on the Dispute drafts list and is picked up by `pnpm disputes reconcile`.
 *
 * With findingStatusId, only that finding's invoice is looked at. Without it, the customer's invoices that
 * need a draft now, up to one batch.
 */
export function scheduleDisputeDrafts(args: { customerId: string; trigger: DraftTrigger; actor: string; findingStatusId?: string }): void {
  after(async () => {
    try {
      await withReviewDb(async (sql) => {
        let invoiceIds: string[];
        if (args.findingStatusId === undefined) invoiceIds = await draftCandidates(sql, args.customerId);
        else {
          const invoiceId = await invoiceOfFindingStatus(sql, args.customerId, args.findingStatusId);
          invoiceIds = invoiceId === null ? [] : [invoiceId];
        }
        await generateDisputeDrafts(sql, { customerId: args.customerId, invoiceIds, trigger: args.trigger, actor: args.actor });
      });
    } catch {
      // Nothing to undo and nothing to show here: the list reads the stored state.
    }
  });
}
