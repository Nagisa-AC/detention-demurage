"use server";

import { revalidatePath } from "next/cache";
import { scheduleDisputeDrafts } from "../../../dispute-drafts-hook";
import { addDisputeContact, retireDisputeContact, type ContactChargeType, type ContactField } from "../../../dispute-contacts";
import { withReviewDb } from "../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

/** field names the form field a refusal belongs to. Without it the message is about the whole form. */
export type ContactFormState = { message: string; field?: ContactField };

const NOT_CONFIGURED = "The database is not configured.";
const NOT_SAVED = "The contact could not be saved.";

/** Adds a contact, or replaces the current row the form names. The staff identity comes from the session only. */
export async function saveDisputeContact(_previous: ContactFormState, formData: FormData): Promise<ContactFormState> {
  const staff = await staffFor("/customers/dispute-contacts/save");
  if (staff === null) return { message: SIGN_IN_AGAIN };
  const customerId = text(formData, "customerId");
  const channel = text(formData, "channel") === "carrier_portal" ? "carrier_portal" : "email";
  const scope = text(formData, "scope") === "limited" ? "limited" : "all_invoices";
  const destination = text(formData, "destination");
  const replaces = text(formData, "replaces");
  const chargeType = chargeTypeOf(text(formData, "chargeType"));
  if (chargeType === null) return { message: "Choose demurrage, detention or both." };
  try {
    const saved = await withReviewDb((sql) =>
      addDisputeContact(sql, {
        customerId,
        billerId: text(formData, "billerId"),
        replaces: replaces === "" ? null : replaces,
        channel,
        email: channel === "email" ? destination : null,
        portalUrl: channel === "carrier_portal" ? destination : null,
        scope,
        scopeNote: scope === "limited" ? text(formData, "scopeNote") : null,
        chargeType,
        office: text(formData, "office"),
        sourceRef: text(formData, "sourceRef"),
        staff,
      }),
    );
    if (saved === null) return { message: NOT_CONFIGURED };
    if (!saved.ok) return saved.field === undefined ? { message: saved.message } : { message: saved.message, field: saved.field };
  } catch {
    return { message: NOT_SAVED };
  }
  // A contact is part of every draft's inputs for this carrier: those drafts are written again.
  scheduleDisputeDrafts({ customerId, trigger: "contact", actor: staff.name });
  revalidatePath(`/customers/${customerId}/dispute-contacts`);
  return { message: "Contact saved." };
}

export async function retireContact(_previous: ContactFormState, formData: FormData): Promise<ContactFormState> {
  const staff = await staffFor("/customers/dispute-contacts/retire");
  if (staff === null) return { message: SIGN_IN_AGAIN };
  const customerId = text(formData, "customerId");
  try {
    const saved = await withReviewDb((sql) =>
      retireDisputeContact(sql, { customerId, contactId: text(formData, "contactId"), reason: text(formData, "reason"), staff }),
    );
    if (saved === null) return { message: NOT_CONFIGURED };
    if (!saved.ok) return saved.field === undefined ? { message: saved.message } : { message: saved.message, field: saved.field };
  } catch {
    return { message: NOT_SAVED };
  }
  // A contact is part of every draft's inputs for this carrier: those drafts are written again.
  scheduleDisputeDrafts({ customerId, trigger: "contact", actor: staff.name });
  revalidatePath(`/customers/${customerId}/dispute-contacts`);
  return { message: "Contact retired." };
}

async function staffFor(path: string): Promise<Reviewer | null> {
  const session = await requireSession({ path });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return null;
    throw error;
  }
}

/** Null for anything but the three choices, so a missing or altered field is refused, never read as "both". */
function chargeTypeOf(value: string): ContactChargeType | null {
  return value === "demurrage" || value === "detention" || value === "both" ? value : null;
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
