"use server";

import { withReviewDb } from "../../../review-data";
import { readSentDisputes, type SentDisputes } from "../../../sent-disputes";
import { requireSession } from "../../../session";

/** What the last search found, or why it could not run. Null: nothing is searched, so the page's own list shows. */
export type SentSearch = { result: SentDisputes } | { message: string } | null;

const FAILED = "The search could not run. Try again.";

/**
 * Searches sent disputes, over every customer or one. Reads only. A server action, not a GET form, because the text
 * can hold an email address or a customer name: it travels in the request body, never in a URL, and is never logged.
 */
export async function searchSentDisputes(_previous: SentSearch, formData: FormData): Promise<SentSearch> {
  await requireSession({ path: "/disputes/search" });
  const search = formData.get("search");
  if (typeof search !== "string" || search.trim() === "" || formData.has("clear")) return null;
  const customerId = formData.get("customerId");
  try {
    const result = await withReviewDb((sql) => readSentDisputes(sql, { customerId: customerId === null ? null : String(customerId), search }));
    return result === null ? { message: FAILED } : { result };
  } catch {
    return { message: FAILED };
  }
}
