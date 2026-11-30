"use server";

import { revalidatePath } from "next/cache";
import { requireSession } from "../../../session";
import { saveUnpaidMark } from "../../../unpaid";
import { withReviewDb } from "../../../review-data";

export async function saveUnpaidAction(formData: FormData): Promise<void> {
  const session = await requireSession({ path: "/customers/unpaid" });
  const customerId = text(formData, "customerId");
  const invoiceId = text(formData, "invoiceId");
  const note = text(formData, "note");
  const withdraw = formData.get("intent") === "withdraw";
  if (customerId === "" || invoiceId === "") return;
  await withReviewDb((sql) => saveUnpaidMark(sql, { invoiceId, note, actor: session.name, withdraw }));
  revalidatePath(`/customers/${customerId}`);
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}
