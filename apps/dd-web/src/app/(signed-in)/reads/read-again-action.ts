"use server";

import { revalidatePath } from "next/cache";
import { readAgain } from "../../../read-again";
import { withReviewDb } from "../../../review-data";
import { requireSession, reviewerOf, ReviewerRequired } from "../../../session";

export type ReadAgainState = { ok: boolean; message: string };

export async function readAgainAction(_previous: ReadAgainState, formData: FormData): Promise<ReadAgainState> {
  const session = await requireSession({ path: "/reads/again" });
  const field = (name: string) => {
    const value = formData.get(name);
    return typeof value === "string" ? value : "";
  };
  let reviewer;
  try {
    reviewer = reviewerOf(session);
  } catch (error) {
    if (!(error instanceof ReviewerRequired)) throw error;
    return { ok: false, message: "Sign in again to read a file again." };
  }
  const saved = await withReviewDb((sql) =>
    readAgain(sql, { customerId: field("customerId"), runId: field("runId"), stamp: field("stamp"), reviewer }),
  );
  if (saved === null) return { ok: false, message: "The database is not configured." };
  // Every page that shows a failed file. A refusal means the page may be out of date, so it is drawn again too.
  revalidatePath("/", "layout");
  return saved;
}
