"use server";

import { revalidatePath } from "next/cache";
import { saveManualValues, startManualEntry } from "../../../../manual-entry";
import { parseReviewCommand, type ReviewCommand } from "../../../../review-actions";
import { recordBillingParty, withReviewDb } from "../../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../../session";

export type ManualActionState = { message: string };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "The values could not be saved.";
const STALE_REVISION = "This invoice changed. Reload it and try again.";

/**
 * Starts manual entry for one stored file: creates the invoice and saves its typed header, in one
 * transaction. runId and stamp are the read the page showed. The reviewer comes from the session only.
 */
export async function startManual(
  documentId: string,
  runId: string,
  stamp: string,
  header: Record<"invoice_number" | "billing_party" | "billed_party" | "currency", { value: string; page: number }>,
): Promise<ManualActionState> {
  const reviewer = await reviewerFor("/review/manual/start");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  try {
    const result = await withReviewDb((sql) =>
      startManualEntry(sql, {
        documentId,
        runId,
        stamp,
        header: {
          invoice_number: typedValue(header?.invoice_number),
          billing_party: typedValue(header?.billing_party),
          billed_party: typedValue(header?.billed_party),
          currency: typedValue(header?.currency),
        },
        reviewer,
      }),
    );
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath("/review");
  revalidatePath(`/review/manual/${documentId}`);
  return { message: "" };
}

/**
 * Saves the values typed on one page. Each command is checked here and again by the review writers.
 * Nothing here marks a page reviewed or approves.
 */
export async function saveManual(
  documentId: string,
  invoiceId: string,
  reviewRevision: string,
  commands: unknown[],
): Promise<ManualActionState> {
  const reviewer = await reviewerFor("/review/manual/save");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const expectedRevision = Number(reviewRevision);
  if (!/^\d+$/.test(reviewRevision) || !Number.isSafeInteger(expectedRevision)) return { message: STALE_REVISION };
  if (!Array.isArray(commands)) return { message: "That review action is not known." };
  const parsed: ReviewCommand[] = [];
  for (const raw of commands) {
    const command = parseReviewCommand(raw);
    if (command === null) return { message: "That review action is not known." };
    parsed.push(command);
  }
  try {
    const result = await withReviewDb((sql) => saveManualValues(sql, { invoiceId, expectedRevision, commands: parsed, reviewer }));
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath("/review");
  revalidatePath(`/review/manual/${documentId}`);
  revalidatePath(`/review/${invoiceId}`);
  return { message: "" };
}

/** Chooses the carrier from settings, behind manual_entry_guard in the same transaction. */
export async function chooseManualCarrier(
  documentId: string,
  invoiceId: string,
  reviewRevision: string,
  partyId: string,
): Promise<ManualActionState> {
  const reviewer = await reviewerFor("/review/manual/carrier");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const expectedRevision = Number(reviewRevision);
  if (!/^\d+$/.test(reviewRevision) || !Number.isSafeInteger(expectedRevision)) return { message: STALE_REVISION };
  try {
    const result = await withReviewDb((sql) =>
      recordBillingParty(sql, {
        invoiceId,
        expectedRevision,
        partyId,
        actor: reviewer.name,
        reviewerSub: reviewer.sub,
        at: new Date().toISOString(),
        backfill: false,
        manual: true,
      }),
    );
    if (result === null) return { message: NOT_CONFIGURED };
    if (!result.ok) return { message: result.message };
  } catch {
    return { message: NOT_SAVED };
  }
  revalidatePath(`/review/manual/${documentId}`);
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

/** A header value from the browser, with the page it was typed from. The database checks the page. */
function typedValue(input: unknown): { value: string; page: number } {
  const item = (typeof input === "object" && input !== null ? input : {}) as { value?: unknown; page?: unknown };
  return { value: typeof item.value === "string" ? item.value : "", page: typeof item.page === "number" ? item.page : 0 };
}
