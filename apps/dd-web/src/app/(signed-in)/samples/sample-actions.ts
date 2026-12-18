"use server";

import { revalidatePath } from "next/cache";
import { withReviewDb } from "../../../review-data";
import { declineSample, processSample } from "../../../samples";
import { requireSession, reviewerOf, ReviewerRequired, type Reviewer } from "../../../session";

export type SampleFormState = { message: string; ok: boolean };

/**
 * Accept & process: one staff decision, recorded with the repeat summary staff saw. The form sends the hash of the
 * warnings its page showed; the database refuses the decision when they have changed since.
 */
export async function acceptSample(_previous: SampleFormState, formData: FormData): Promise<SampleFormState> {
  const reviewer = await reviewerOrNull("/samples/accept");
  if (reviewer === null) return { message: "Sign in again to decide on sample audits.", ok: false };
  const submissionId = text(formData, "submissionId");
  const saved = await withReviewDb((sql) =>
    processSample(sql, { submissionId, reviewerSub: reviewer.sub, actor: reviewer.name, note: text(formData, "note"), seen: text(formData, "seen") }),
  );
  if (saved === null) return { message: "The database is not configured.", ok: false };
  if (!saved.ok) {
    // A refusal may mean the page is out of date (the warnings changed, or someone else decided): show it afresh.
    revalidatePath(`/samples/${submissionId}`);
    return { message: saved.message, ok: false };
  }
  revalidatePath("/samples");
  revalidatePath(`/samples/${submissionId}`);
  return { message: "Accepted. The files are being read.", ok: true };
}

export async function declineSampleRequest(_previous: SampleFormState, formData: FormData): Promise<SampleFormState> {
  const reviewer = await reviewerOrNull("/samples/decline");
  if (reviewer === null) return { message: "Sign in again to decide on sample audits.", ok: false };
  const submissionId = text(formData, "submissionId");
  const saved = await withReviewDb((sql) =>
    declineSample(sql, {
      submissionId,
      reviewerSub: reviewer.sub,
      actor: reviewer.name,
      reason: text(formData, "reason"),
      note: text(formData, "note"),
      seen: text(formData, "seen"),
    }),
  );
  if (saved === null) return { message: "The database is not configured.", ok: false };
  if (!saved.ok) {
    // A refusal may mean the page is out of date (the warnings changed, or someone else decided): show it afresh.
    revalidatePath(`/samples/${submissionId}`);
    return { message: saved.message, ok: false };
  }
  revalidatePath("/samples");
  revalidatePath(`/samples/${submissionId}`);
  return { message: "Declined. Nothing was sent.", ok: true };
}

/** A decision is recorded under the staff member's sign-in id, so a session without one cannot decide. */
async function reviewerOrNull(path: string): Promise<Reviewer | null> {
  const session = await requireSession({ path });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return null;
    throw error;
  }
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
