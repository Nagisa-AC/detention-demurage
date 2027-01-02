"use server";

import { revalidatePath } from "next/cache";
import { PortalDisputeRefused, withPortalDisputes, type PortalDisputes } from "portal";
import { requireAccount } from "../auth/session";

/** What the page shows after an action. ok: the database recorded it. */
export type DisputeFormState = { message: string; ok?: boolean };

const FAILED = "That didn't go through. Please try again.";

export async function approveDispute(_previous: DisputeFormState, formData: FormData): Promise<DisputeFormState> {
  return act(formData, "Approved. Tidemark can now send this email.", (disputes, id, sha) => disputes.approve(id, sha, formData.get("confirm") === "yes", formData.get("late") === "yes"));
}

export async function requestDisputeChanges(_previous: DisputeFormState, formData: FormData): Promise<DisputeFormState> {
  return act(formData, "Sent to Tidemark. We'll prepare a new email.", (disputes, id, sha) => disputes.requestChanges(id, sha, text(formData, "note")));
}

export async function declineDispute(_previous: DisputeFormState, formData: FormData): Promise<DisputeFormState> {
  const reason = text(formData, "reason").trim();
  return act(formData, "Declined. Nothing will be sent.", (disputes, id, sha) => disputes.decline(id, sha, reason === "" ? null : reason));
}

export async function withdrawDispute(_previous: DisputeFormState, formData: FormData): Promise<DisputeFormState> {
  return act(formData, "Approval withdrawn. Nothing more will be sent for this email.", (disputes, id, sha) => disputes.withdraw(id, sha));
}

async function act(
  formData: FormData,
  done: string,
  run: (disputes: PortalDisputes, packageId: string, sha: string) => Promise<void>,
): Promise<DisputeFormState> {
  const account = await requireAccount();
  const packageId = text(formData, "packageId");
  const sha = text(formData, "materialSha256");
  try {
    await withPortalDisputes(account, (disputes) => run(disputes, packageId, sha), "write");
  } catch (error) {
    if (error instanceof PortalDisputeRefused) return { message: error.message };
    return { message: FAILED };
  }
  revalidatePath(`/disputes/${packageId}`);
  revalidatePath("/disputes");
  return { ok: true, message: done };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}
