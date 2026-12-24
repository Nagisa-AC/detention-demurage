"use server";

import { revalidatePath } from "next/cache";
import { portalOrigin, sesDisputeMailer } from "portal/dispute-mail";
import { noticesText, sendUpdateNotices } from "../../../dispute-correspondence";
import { changeUpdate, previewUpdate, type PreviewResult, type UpdatePreview, type UpdateRequest } from "../../../dispute-updates";
import { logCorrespondenceFailure } from "../../../log";
import { withReviewDb } from "../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

const NOT_CONFIGURED = "The database is not configured.";
const NOT_VALID = "The request is not valid. Reload.";
const UNKNOWN = "We don't know whether this was saved. Reload this page and check before trying again.";

/** What the customer would see and get. Writes and sends nothing. */
export async function previewUpdateAction(input: UpdateRequest): Promise<PreviewResult> {
  const staff = await staffOf("/customers/dispute-packages/update-preview");
  if (staff === null) return { ok: false, message: SIGN_IN_AGAIN };
  const request = requestOf(input);
  if (request === null) return { ok: false, message: NOT_VALID };
  try {
    return (await withReviewDb((sql) => previewUpdate(sql, request, staff, process.env))) ?? { ok: false, message: NOT_CONFIGURED };
  } catch (error) {
    logCorrespondenceFailure("preview", error);
    return { ok: false, message: "The preview could not be built. Try again." };
  }
}

export type ChangeUpdateState = { ok: boolean; message: string; preview?: UpdatePreview };

/** Saves a new update, a correction or a withdrawal whose preview staff confirmed, then tells the approvers. */
export async function changeUpdateAction(input: UpdateRequest, token: string, reason: string, invoiceId: string): Promise<ChangeUpdateState> {
  const staff = await staffOf("/customers/dispute-packages/update-change");
  if (staff === null) return { ok: false, message: SIGN_IN_AGAIN };
  const request = requestOf(input);
  if (request === null || typeof token !== "string" || typeof reason !== "string" || typeof invoiceId !== "string") return { ok: false, message: NOT_VALID };
  let saved: Awaited<ReturnType<typeof changeUpdate>> | null;
  try {
    saved = await withReviewDb((sql) => changeUpdate(sql, { request, token, reason, staff, env: process.env }));
  } catch (error) {
    logCorrespondenceFailure("change", error);
    return { ok: false, message: UNKNOWN };
  }
  if (saved === null) return { ok: false, message: NOT_CONFIGURED };
  if (!saved.ok) return { ok: false, message: saved.message, ...(saved.preview === undefined ? {} : { preview: saved.preview }) };
  const done = request.kind === "withdrawn" ? "Withdrawn." : request.kind === "corrected" ? "Corrected." : "Saved.";
  let told = request.notify ? "" : " Nobody was emailed.";
  if (saved.existing) {
    told = " It was already saved, so nothing was sent again.";
  } else if (request.notify) {
    try {
      const result = await withReviewDb((sql) =>
        sendUpdateNotices(sql, {
          customerId: request.customerId,
          correspondenceId: request.correspondenceId,
          actor: staff.name,
          mailer: sesDisputeMailer(process.env),
          origin: portalOrigin(process.env.PORTAL_URL),
        }),
      );
      told = result === null ? "" : ` ${noticesText(result)}`;
    } catch (error) {
      logCorrespondenceFailure("notify", error);
      // The change and who it is for are saved. Everyone not told is listed on the update and on Disputes.
      told = " Telling the approvers stopped with an error. Check each one on the update and retry.";
    }
  }
  revalidatePath(`/customers/${request.customerId}/dispute-drafts/${invoiceId}`);
  revalidatePath("/disputes");
  return { ok: true, message: `${done}${told}` };
}

/** The arguments come from the browser, so their types are checked again. */
function requestOf(input: unknown): UpdateRequest | null {
  if (typeof input !== "object" || input === null) return null;
  const { customerId, packageId, correspondenceId, version, kind, wording, notify } = input as Record<string, unknown>;
  if (typeof wording !== "object" || wording === null) return null;
  const { update, action, dueOn } = wording as Record<string, unknown>;
  if (typeof customerId !== "string" || typeof packageId !== "string" || typeof correspondenceId !== "string" || typeof version !== "number" || typeof notify !== "boolean") return null;
  if (kind !== "recorded" && kind !== "written" && kind !== "corrected" && kind !== "withdrawn") return null;
  if (typeof update !== "string" || typeof action !== "string" || typeof dueOn !== "string") return null;
  return { customerId, packageId, correspondenceId, version, kind, wording: { update, action, dueOn }, notify };
}

async function staffOf(path: string): Promise<Reviewer | null> {
  const session = await requireSession({ path });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return null;
    throw error;
  }
}
