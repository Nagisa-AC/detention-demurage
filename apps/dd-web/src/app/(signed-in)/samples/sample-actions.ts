"use server";

import { revalidatePath } from "next/cache";
import { withReviewDb } from "../../../review-data";
import {
  createSampleReportLink,
  declineSample,
  portalOrigin,
  processSample,
  requestConversion,
  updateConversion,
  updateSampleReportLink,
} from "../../../samples";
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

export type LinkFormState = { message: string; ok: boolean; url: string | null };

/**
 * A private link to the prospect's latest report. Staff must tick that they will send it only to the requester's
 * email; the form sends that address back and the database checks it is the submission's. The URL comes back once,
 * in this state, to be copied. It is not stored and not logged.
 */
export async function createReportLink(_previous: LinkFormState, formData: FormData): Promise<LinkFormState> {
  const reviewer = await reviewerOrNull("/samples/link");
  if (reviewer === null) return { message: "Sign in again to share a sample report.", ok: false, url: null };
  const submissionId = text(formData, "submissionId");
  if (text(formData, "confirm") !== "yes") return { message: "Tick the box to confirm who you will send it to.", ok: false, url: null };
  const made = await withReviewDb((sql) =>
    createSampleReportLink(sql, {
      submissionId,
      reviewerSub: reviewer.sub,
      actor: reviewer.name,
      recipient: text(formData, "recipient"),
      origin: portalOrigin(),
    }),
  );
  revalidatePath(`/samples/${submissionId}`);
  if (made === null) return { message: "The database is not configured.", ok: false, url: null };
  if (!made.ok) return { message: made.message, ok: false, url: null };
  return { message: "Link made. Copy it now: it is shown only once.", ok: true, url: made.url };
}

export async function markReportLinkSent(_previous: SampleFormState, formData: FormData): Promise<SampleFormState> {
  return updateLink(formData, "sent", "Marked sent.");
}

export async function revokeReportLink(_previous: SampleFormState, formData: FormData): Promise<SampleFormState> {
  return updateLink(formData, "revoke", "Revoked. The link no longer opens.");
}

async function updateLink(formData: FormData, step: "sent" | "revoke", done: string): Promise<SampleFormState> {
  const reviewer = await reviewerOrNull("/samples/link");
  if (reviewer === null) return { message: "Sign in again to share a sample report.", ok: false };
  const submissionId = text(formData, "submissionId");
  const saved = await withReviewDb((sql) =>
    updateSampleReportLink(sql, { linkId: text(formData, "linkId"), step, reviewerSub: reviewer.sub, actor: reviewer.name }),
  );
  revalidatePath(`/samples/${submissionId}`);
  if (saved === null) return { message: "The database is not configured.", ok: false };
  if (!saved.ok) return { message: saved.message, ok: false };
  return { message: done, ok: true };
}

/**
 * Make customer (E3b-1b): staff name the customer and its config id, say where the agreement is recorded, and
 * confirm the prospect agreed. The worker copies the files; the page shows its progress.
 */
export async function makeCustomer(_previous: SampleFormState, formData: FormData): Promise<SampleFormState> {
  const reviewer = await reviewerOrNull("/samples/convert");
  if (reviewer === null) return { message: "Sign in again to make a customer.", ok: false };
  const submissionId = text(formData, "submissionId");
  const saved = await withReviewDb((sql) =>
    requestConversion(sql, {
      submissionId,
      reviewerSub: reviewer.sub,
      actor: reviewer.name,
      displayName: text(formData, "displayName"),
      configId: text(formData, "configId"),
      agreement: text(formData, "agreement"),
      agreed: text(formData, "agreed") === "yes",
    }),
  );
  revalidatePath("/samples");
  revalidatePath(`/samples/${submissionId}`);
  if (saved === null) return { message: "The database is not configured.", ok: false };
  if (!saved.ok) return { message: saved.message, ok: false };
  return { message: "Started. The files are being copied.", ok: true };
}

export async function cancelConversion(_previous: SampleFormState, formData: FormData): Promise<SampleFormState> {
  return changeConversion(formData, "cancel", "Cancelled. The sample audit is open again.");
}

export async function retryConversion(_previous: SampleFormState, formData: FormData): Promise<SampleFormState> {
  return changeConversion(formData, "retry", "Retrying. The files are being copied.");
}

async function changeConversion(formData: FormData, step: "cancel" | "retry", done: string): Promise<SampleFormState> {
  const reviewer = await reviewerOrNull("/samples/convert");
  if (reviewer === null) return { message: "Sign in again to make a customer.", ok: false };
  const submissionId = text(formData, "submissionId");
  const saved = await withReviewDb((sql) =>
    updateConversion(sql, { conversionId: text(formData, "conversionId"), step, reviewerSub: reviewer.sub, actor: reviewer.name }),
  );
  revalidatePath("/samples");
  revalidatePath(`/samples/${submissionId}`);
  if (saved === null) return { message: "The database is not configured.", ok: false };
  if (!saved.ok) return { message: saved.message, ok: false };
  return { message: done, ok: true };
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
