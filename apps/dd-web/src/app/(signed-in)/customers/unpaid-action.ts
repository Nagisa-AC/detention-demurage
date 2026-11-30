"use server";

import { revalidatePath } from "next/cache";
import { requireSession } from "../../../session";
import { saveUnpaidMark } from "../../../unpaid";
import { withReviewDb } from "../../../review-data";

export const UNPAID_CHECKS_AGAIN = "Run the checks again to update totals.";

export type UnpaidFormState = { message: string };

export async function saveUnpaidAction(_previous: UnpaidFormState, formData: FormData): Promise<UnpaidFormState> {
  const session = await requireSession({ path: "/customers/unpaid" });
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const note = text(formData, "note");
  const withdraw = formData.get("intent") === "withdraw";
  if (customerId === "" || invoiceId === "") return { message: "The unpaid mark could not be saved." };
  const result = await withReviewDb((sql) => saveUnpaidMark(sql, { invoiceId, note, actor: session.name, withdraw }));
  if (result === null) return { message: "The unpaid mark could not be saved." };
  if (!result.ok) return { message: result.message };
  revalidatePath(`/customers/${customerId}`);
  return { message: UNPAID_CHECKS_AGAIN };
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}
