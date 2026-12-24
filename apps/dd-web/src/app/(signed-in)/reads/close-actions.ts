"use server";

import { revalidatePath } from "next/cache";
import { closeFile, undoFileClosure, type CloseOutcome } from "../../../file-closure";
import { withReviewDb } from "../../../review-data";
import { requireSession, reviewerOf, ReviewerRequired } from "../../../session";

export type CloseActionState = { ok: boolean; message: string };

const NOT_CONFIGURED = "The database is not configured.";

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

async function reviewerFor(path: string) {
  const session = await requireSession({ path });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (!(error instanceof ReviewerRequired)) throw error;
    return null;
  }
}

/** Closes one file as replaced or not audited. The database checks every condition under the customer lock. */
export async function closeFileAction(_previous: CloseActionState, formData: FormData): Promise<CloseActionState> {
  const reviewer = await reviewerFor("/reads/close");
  if (reviewer === null) return { ok: false, message: "Sign in again to close a file." };
  const outcome: CloseOutcome = field(formData, "outcome") === "replaced" ? "replaced" : "not_audited";
  const replacements = formData.getAll("replacement").filter((value): value is string => typeof value === "string");
  const saved = await withReviewDb((sql) =>
    closeFile(sql, {
      customerId: field(formData, "customerId"),
      documentId: field(formData, "documentId"),
      outcome,
      reason: field(formData, "reason"),
      staffNote: field(formData, "staffNote"),
      replacements,
      coversAll: field(formData, "coversAll") === "on",
      reviewer,
    }),
  );
  if (saved === null) return { ok: false, message: NOT_CONFIGURED };
  // Every page that shows this file: the customer page, the review queue, the manual entry page, the sample page.
  revalidatePath("/", "layout");
  return saved.ok ? { ok: true, message: "" } : { ok: false, message: saved.message };
}

/** Undoes the closure the page showed. The file returns to Could not be read or Needs manual entry. */
export async function undoClosureAction(_previous: CloseActionState, formData: FormData): Promise<CloseActionState> {
  const reviewer = await reviewerFor("/reads/close");
  if (reviewer === null) return { ok: false, message: "Sign in again to undo this." };
  const saved = await withReviewDb((sql) =>
    undoFileClosure(sql, {
      customerId: field(formData, "customerId"),
      documentId: field(formData, "documentId"),
      closureId: field(formData, "closureId"),
      reviewer,
    }),
  );
  if (saved === null) return { ok: false, message: NOT_CONFIGURED };
  revalidatePath("/", "layout");
  return saved.ok ? { ok: true, message: "" } : { ok: false, message: saved.message };
}
