"use server";

import { revalidatePath } from "next/cache";
import { FindingStatusError } from "dd-core";
import { reauthorizeFinding, transitionFinding } from "../../../finding-status";
import { withReviewDb } from "../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

export type FindingStatusFormState = { message: string };

const NOT_SAVED = "The finding could not be saved.";

/** Re-authorize a changed finding from the run the page showed. An older page is refused. */
export async function reauthorizeAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/reauthorize");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const customerId = text(formData, "customerId");
  const findingStatusId = text(formData, "findingStatusId");
  const runId = text(formData, "runId");
  const source = text(formData, "source");
  if (customerId === "" || findingStatusId === "" || runId === "") return { message: NOT_SAVED };
  if (source !== "customer" && source !== "staff") return { message: "Say whether the customer or staff gave the instruction." };
  return save(customerId, (sql) =>
    reauthorizeFinding(sql, {
      customerId,
      findingStatusId,
      runId,
      reviewer,
      source,
      reference: text(formData, "reference"),
    }),
  );
}

/** Drop an approved finding the latest checks no longer find. */
export async function dropFindingAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/drop");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const customerId = text(formData, "customerId");
  const findingStatusId = text(formData, "findingStatusId");
  if (customerId === "" || findingStatusId === "") return { message: NOT_SAVED };
  return save(customerId, (sql) =>
    transitionFinding(sql, {
      customerId,
      findingStatusId,
      step: { to: "dropped", actor: reviewer.name, reason: text(formData, "reason") },
    }),
  );
}

async function save(
  customerId: string,
  run: Parameters<typeof withReviewDb<void>>[0],
): Promise<FindingStatusFormState> {
  try {
    const done = await withReviewDb(run);
    if (done === null) return { message: "The database is not configured." };
  } catch (error) {
    if (error instanceof FindingStatusError) return { message: error.message };
    return { message: NOT_SAVED };
  }
  revalidatePath(`/customers/${customerId}`, "layout");
  return { message: "" };
}

async function reviewerFor(path: string): Promise<Reviewer | null> {
  const session = await requireSession({ path });
  try {
    return reviewerOf(session);
  } catch (error) {
    if (error instanceof ReviewerRequired) return null;
    throw error;
  }
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}
