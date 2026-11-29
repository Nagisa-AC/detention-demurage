"use server";

import { revalidatePath } from "next/cache";
import { saveEvent, saveUrlEvidence, type RecordEventInput } from "../../../events";
import { requireSession } from "../../../session";

export type TripFormState = { message: string };

export async function addEvent(_previous: TripFormState, formData: FormData): Promise<TripFormState> {
  const session = await requireSession({ path: "/customers" });
  const input = eventInput(formData, session.name);
  const saved = await saveEvent(input);
  if (saved.ok) {
    revalidatePath(`/customers/${input.customerId}`);
    revalidatePath(`/customers/${input.customerId}/trips/${input.tripId}`);
    return { message: "Event saved." };
  }
  return { message: saved.message };
}

export async function addUrlEvidence(_previous: TripFormState, formData: FormData): Promise<TripFormState> {
  const session = await requireSession({ path: "/customers" });
  const customerId = text(formData, "customerId");
  const tripId = text(formData, "tripId");
  const saved = await saveUrlEvidence({
    customerId,
    tripId,
    url: text(formData, "url"),
    capturedOn: text(formData, "capturedOn"),
    source: text(formData, "source"),
    actor: session.name,
  });
  if (saved.ok) {
    revalidatePath(`/customers/${customerId}`);
    revalidatePath(`/customers/${customerId}/trips/${tripId}`);
    return { message: "Evidence saved." };
  }
  return { message: saved.message };
}

function eventInput(formData: FormData, actor: string): RecordEventInput {
  const page = text(formData, "page");
  const parsedPage = page === "" ? null : Number(page);
  const time = text(formData, "occurredTime");
  return {
    customerId: text(formData, "customerId"),
    tripId: text(formData, "tripId"),
    eventType: text(formData, "eventType"),
    occurredOn: text(formData, "occurredOn"),
    occurredTime: time === "" ? null : time,
    sourceKind: text(formData, "sourceKind"),
    documentId: emptyToNull(text(formData, "documentId")),
    page: parsedPage !== null && Number.isInteger(parsedPage) ? parsedPage : null,
    evidenceId: emptyToNull(text(formData, "evidenceId")),
    linkEvidence: formData.get("linkEvidence") === "yes",
    valueType: text(formData, "valueType"),
    note: text(formData, "note"),
    supersedesId: emptyToNull(text(formData, "supersedesId")),
    actor,
  };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function emptyToNull(value: string): string | null {
  return value === "" ? null : value;
}
