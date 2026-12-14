"use server";

import { revalidatePath } from "next/cache";
import { withReviewDb } from "../../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../../session";
import { linkLine, undoLink, type LinkInput, type UndoInput } from "../../../../trip-links";

export type ResolveState = { ok: boolean; message: string };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "The decision could not be saved.";

/**
 * Links a line to a trip or records no trip, for the signed-in staff member. The reviewer comes from the
 * session only. link_charge_line checks the form's revisions and decision again under the customer lock.
 */
export async function saveDecision(input: LinkInput): Promise<ResolveState> {
  const reviewer = await reviewerFor();
  if (reviewer === null) return { ok: false, message: SIGN_IN_AGAIN };
  try {
    const result = await withReviewDb((sql) => linkLine(sql, input, reviewer));
    if (result === null) return { ok: false, message: NOT_CONFIGURED };
    if (!result.ok) return { ok: false, message: result.message };
  } catch {
    return { ok: false, message: NOT_SAVED };
  }
  revalidatePath("/containers");
  revalidatePath("/containers/resolve");
  revalidatePath(`/customers/${input.customerId}`);
  return { ok: true, message: "Decision saved." };
}

/** Undoes the decision the page showed. It stays in History. */
export async function undoDecision(input: UndoInput): Promise<ResolveState> {
  const reviewer = await reviewerFor();
  if (reviewer === null) return { ok: false, message: SIGN_IN_AGAIN };
  try {
    const result = await withReviewDb((sql) => undoLink(sql, input, reviewer));
    if (result === null) return { ok: false, message: NOT_CONFIGURED };
    if (!result.ok) return { ok: false, message: result.message };
  } catch {
    return { ok: false, message: NOT_SAVED };
  }
  revalidatePath("/containers");
  revalidatePath("/containers/resolve");
  revalidatePath(`/customers/${input.customerId}`);
  return { ok: true, message: "Decision undone. The line is back in the queue." };
}

async function reviewerFor(): Promise<Reviewer | null> {
  const session = await requireSession({ path: "/containers" });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return null;
    throw error;
  }
}
