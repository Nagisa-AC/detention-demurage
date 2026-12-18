"use server";

import { revalidatePath } from "next/cache";
import { scheduleDisputeDrafts } from "../../../dispute-drafts-hook";
import {
  addApprover,
  recordLegalName,
  recordRepresentation,
  removeApprover,
  retireRepresentation,
  revokeAuthorization,
  type RepresentationField,
  type RepresentationResult,
} from "../../../dispute-representation";
import { withReviewDb, type ReviewSql } from "../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

/** field names the form field a refusal belongs to. Without it the message is about the whole form. */
export type RepresentationFormState = { message: string; field?: RepresentationField };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "This could not be saved.";

export async function saveLegalName(_previous: RepresentationFormState, formData: FormData): Promise<RepresentationFormState> {
  const customerId = text(formData, "customerId");
  const replaces = text(formData, "replaces");
  const result = await run("/customers/representation/legal-name", customerId, (sql, staff) =>
    recordLegalName(sql, {
      customerId,
      replaces: replaces === "" ? null : replaces,
      legalName: text(formData, "legalName"),
      aliases: text(formData, "aliases"),
      source: text(formData, "source"),
      staff,
    }),
  );
  if (result.ok) {
    // The legal name is part of every draft's basis: those drafts are written again, with the new name.
    scheduleDisputeDrafts({ customerId, trigger: "reconcile", actor: result.staff.name });
    return { message: "Legal name saved." };
  }
  return result.state;
}

export async function revokeAuthorizationAction(_previous: RepresentationFormState, formData: FormData): Promise<RepresentationFormState> {
  const customerId = text(formData, "customerId");
  const result = await run("/customers/representation/revoke", customerId, (sql, staff) =>
    revokeAuthorization(sql, { customerId, authorizationId: text(formData, "authorizationId"), reason: text(formData, "reason"), staff }),
  );
  return result.ok ? { message: "Authorization revoked." } : result.state;
}

export async function addApproverAction(_previous: RepresentationFormState, formData: FormData): Promise<RepresentationFormState> {
  const customerId = text(formData, "customerId");
  const result = await run("/customers/representation/approver-add", customerId, (sql, staff) =>
    addApprover(sql, { customerId, portalUserId: text(formData, "portalUserId"), authorizationId: text(formData, "authorizationId"), staff }),
  );
  return result.ok ? { message: "Approver added." } : result.state;
}

export async function removeApproverAction(_previous: RepresentationFormState, formData: FormData): Promise<RepresentationFormState> {
  const customerId = text(formData, "customerId");
  const result = await run("/customers/representation/approver-remove", customerId, (sql, staff) =>
    removeApprover(sql, { customerId, approverId: text(formData, "approverId"), reason: text(formData, "reason"), staff }),
  );
  return result.ok ? { message: "Approver removed." } : result.state;
}

export async function saveRepresentation(_previous: RepresentationFormState, formData: FormData): Promise<RepresentationFormState> {
  const customerId = text(formData, "customerId");
  const replaces = text(formData, "replaces");
  const result = await run("/customers/representation/record", customerId, (sql, staff) =>
    recordRepresentation(sql, {
      customerId,
      billerId: text(formData, "billerId"),
      channel: text(formData, "channel"),
      replaces: replaces === "" ? null : replaces,
      requirement: text(formData, "requirement"),
      evidenceId: text(formData, "evidenceId"),
      acceptedOn: text(formData, "acceptedOn"),
      evidenceConfirmed: text(formData, "evidenceConfirmed") === "yes",
      staff,
    }),
  );
  return result.ok ? { message: "Representation saved." } : result.state;
}

export async function retireRepresentationAction(_previous: RepresentationFormState, formData: FormData): Promise<RepresentationFormState> {
  const customerId = text(formData, "customerId");
  const result = await run("/customers/representation/retire", customerId, (sql, staff) =>
    retireRepresentation(sql, { customerId, representationId: text(formData, "representationId"), reason: text(formData, "reason"), staff }),
  );
  return result.ok ? { message: "Representation retired." } : result.state;
}

async function run(
  path: string,
  customerId: string,
  write: (sql: ReviewSql, staff: Reviewer) => Promise<RepresentationResult>,
): Promise<{ ok: true; staff: Reviewer } | { ok: false; state: RepresentationFormState }> {
  const session = await requireSession({ path });
  let staff: Reviewer;
  try {
    staff = reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return { ok: false, state: { message: SIGN_IN_AGAIN } };
    throw error;
  }
  let saved: RepresentationResult | null;
  try {
    saved = await withReviewDb((sql) => write(sql, staff));
  } catch {
    return { ok: false, state: { message: NOT_SAVED } };
  }
  if (saved === null) return { ok: false, state: { message: NOT_CONFIGURED } };
  if (!saved.ok) return { ok: false, state: saved.field === undefined ? { message: saved.message } : { message: saved.message, field: saved.field } };
  revalidatePath(`/customers/${customerId}/representation`);
  return { ok: true, staff };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
