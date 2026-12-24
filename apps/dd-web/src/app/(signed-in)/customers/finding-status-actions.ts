"use server";

import { revalidatePath } from "next/cache";
import { FindingStatusError, newYorkDate } from "dd-core";
import { normalizeAmount } from "../../../amount-input";
import { parseDelivery } from "../../../delivery-input";
import { scheduleDisputeDrafts } from "../../../dispute-drafts-hook";
import { reauthorizeFinding, recordDelivery, recordLedgerEntry, recordedReplyRef, setFindingBack, transitionFinding } from "../../../finding-status";
import { withReviewDb } from "../../../review-data";
import { ReviewerRequired, SIGN_IN_AGAIN, requireSession, reviewerOf, type Reviewer } from "../../../session";

export type FindingStatusFormState = { message: string };

const NOT_SAVED = "The finding could not be saved.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Mark an identified finding validated, so it can be approved. */
export async function validateFindingAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/validate");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const ids = statusIds(formData);
  if (ids === null) return { message: NOT_SAVED };
  return save(ids.customerId, (sql) =>
    transitionFinding(sql, { ...ids, step: { to: "validated", actor: reviewer.name } }),
    { findingStatusId: ids.findingStatusId, actor: reviewer.name },
  );
}

/**
 * Approve a validated finding from the run the page showed, with who gave the instruction and its reference.
 * approve_finding moves the status and writes the first authorization together.
 */
export async function approveFindingAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/approve");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const ids = statusIds(formData);
  const runId = text(formData, "runId");
  const convention = text(formData, "convention");
  const source = text(formData, "source");
  if (ids === null || !UUID.test(runId)) return { message: NOT_SAVED };
  if (convention !== "day0" && convention !== "day1") return { message: "Approval names day 0 or day 1." };
  if (source !== "customer" && source !== "staff") return { message: "Say whether the customer or staff gave the instruction." };
  return save(ids.customerId, (sql) =>
    transitionFinding(sql, {
      ...ids,
      step: {
        to: "approved",
        actor: reviewer.name,
        sub: reviewer.sub,
        runId,
        source,
        convention,
        instructionNote: text(formData, "reference"),
      },
    }),
    { findingStatusId: ids.findingStatusId, actor: reviewer.name },
  );
}

/**
 * Record how an existing send was delivered, for a send made before delivery records, or correct an earlier
 * record. A correction is a new row naming the one it corrects. Nothing is overwritten.
 */
export async function recordDeliveryAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/delivery");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const ids = statusIds(formData);
  const findingSubmissionId = text(formData, "findingSubmissionId");
  const correctsId = text(formData, "correctsId");
  if (ids === null || !UUID.test(findingSubmissionId)) return { message: NOT_SAVED };
  if (correctsId !== "" && !UUID.test(correctsId)) return { message: NOT_SAVED };
  const parsed = deliveryOf(formData);
  if (!parsed.ok) return { message: parsed.message };
  return save(ids.customerId, async (sql) => {
    await recordDelivery(sql, {
      ...ids,
      findingSubmissionId,
      delivery: parsed.delivery,
      ...(correctsId === "" ? {} : { correctsId }),
      recorder: reviewer,
    });
  });
}

/** Record the carrier's reply to one send: accepted with the agreed amount, or rejected. */
export async function recordReplyAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/reply");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const ids = statusIds(formData);
  const findingSubmissionId = text(formData, "findingSubmissionId");
  const outcome = text(formData, "outcome");
  if (ids === null) return { message: NOT_SAVED };
  if (!UUID.test(findingSubmissionId)) return { message: "Choose the send this reply answers." };
  const typedRef = text(formData, "replyRef");
  const correspondenceId = text(formData, "correspondenceId");
  if (correspondenceId !== "" && !UUID.test(correspondenceId)) return { message: "Choose the recorded reply again." };
  // A recorded reply names itself; the database refuses one that answers another dispute.
  const reference = async (sql: Parameters<typeof transitionFinding>[0]) =>
    correspondenceId === "" ? typedRef : recordedReplyRef(sql, { customerId: ids.customerId, findingSubmissionId, correspondenceId });
  if (outcome === "rejected") {
    return save(ids.customerId, async (sql) =>
      transitionFinding(sql, {
        ...ids,
        step: { to: "rejected", actor: reviewer.name, sub: reviewer.sub, findingSubmissionId, replyRef: await reference(sql) },
      }),
    );
  }
  if (outcome !== "accepted") return { message: "Say whether the carrier accepted or rejected it." };
  // 350 and 350.5 are stored as 350.00 and 350.50. dd-core still checks two decimals.
  const agreed = normalizeAmount(text(formData, "agreedAmount"));
  if (!agreed.ok) return { message: agreed.message };
  return save(ids.customerId, async (sql) =>
    transitionFinding(sql, {
      ...ids,
      step: {
        to: "accepted",
        actor: reviewer.name,
        sub: reviewer.sub,
        findingSubmissionId,
        replyRef: await reference(sql),
        agreedAmount: agreed.amount,
      },
    }),
  );
}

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
    { findingStatusId, actor: reviewer.name },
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
    { findingStatusId, actor: reviewer.name },
  );
}

/** Set a validated or approved finding back to Identified, when its printed free time conflicts in more than one way. */
export async function setFindingBackAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/set-back");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const ids = statusIds(formData);
  const runId = text(formData, "runId");
  if (ids === null || !UUID.test(runId)) return { message: NOT_SAVED };
  const reason = text(formData, "reason").trim();
  if (reason === "") return { message: "Setting a finding back needs a reason." };
  return save(ids.customerId, (sql) => setFindingBack(sql, { ...ids, runId, reviewer, reason }), {
    findingStatusId: ids.findingStatusId,
    actor: reviewer.name,
  });
}

const MONEY_KINDS = ["refund_confirmed", "credit_issued", "prepayment_reduction_confirmed"] as const;

/**
 * Record money received on an accepted or realized finding: a refund, a credit, or a prepayment reduction,
 * with its proof. record_ledger_entry checks the cap, the currency, the proof, and the customer.
 */
export async function recordMoneyAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/money");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const ids = statusIds(formData);
  if (ids === null) return { message: NOT_SAVED };
  const kind = text(formData, "kind");
  if (!(MONEY_KINDS as readonly string[]).includes(kind)) {
    return { message: "Choose a refund, a credit, or a prepayment reduction." };
  }
  // 350 and 350.5 are stored as 350.00 and 350.50. dd-core and the database still check two decimals.
  const amount = normalizeAmount(text(formData, "amount"));
  if (!amount.ok) return { message: amount.message };
  const currency = text(formData, "currency").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { message: "A currency is three letters, for example USD." };
  return save(ids.customerId, async (sql) => {
    await recordLedgerEntry(sql, {
      ...ids,
      kind,
      amount: amount.amount,
      currency,
      proofRef: text(formData, "proofRef"),
      recordedBy: reviewer.name,
      recordedBySub: reviewer.sub,
    });
  });
}

/** Reverse part or all of one entry, with a reason. The reversal is a new entry; nothing is deleted. */
export async function reverseEntryAction(
  _previous: FindingStatusFormState,
  formData: FormData,
): Promise<FindingStatusFormState> {
  const reviewer = await reviewerFor("/customers/finding/reverse");
  if (reviewer === null) return { message: SIGN_IN_AGAIN };
  const ids = statusIds(formData);
  const entryId = text(formData, "entryId");
  if (ids === null || !UUID.test(entryId)) return { message: NOT_SAVED };
  const amount = normalizeAmount(text(formData, "amount"));
  if (!amount.ok) return { message: amount.message };
  return save(ids.customerId, async (sql) => {
    await recordLedgerEntry(sql, {
      ...ids,
      kind: "reversed",
      // The database writes the reversal in the currency of the entry it undoes.
      amount: amount.amount,
      reversesEntryId: entryId,
      reason: text(formData, "reason"),
      recordedBy: reviewer.name,
      recordedBySub: reviewer.sub,
    });
  });
}

/**
 * drafts: the step can change which findings a dispute draft holds, so the invoice's draft is written again
 * after the response. The step is already saved by then; a draft that fails never undoes it.
 */
async function save(
  customerId: string,
  run: Parameters<typeof withReviewDb<void>>[0],
  drafts?: { findingStatusId: string; actor: string },
): Promise<FindingStatusFormState> {
  try {
    const done = await withReviewDb(run);
    if (done === null) return { message: "The database is not configured." };
  } catch (error) {
    if (error instanceof FindingStatusError) return { message: error.message };
    return { message: NOT_SAVED };
  }
  if (drafts !== undefined) scheduleDisputeDrafts({ customerId, trigger: "finding_status", ...drafts });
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

function statusIds(formData: FormData): { customerId: string; findingStatusId: string } | null {
  const customerId = text(formData, "customerId");
  const findingStatusId = text(formData, "findingStatusId");
  if (!UUID.test(customerId) || !UUID.test(findingStatusId)) return null;
  return { customerId, findingStatusId };
}

function deliveryOf(formData: FormData) {
  return parseDelivery(
    {
      channel: text(formData, "channel"),
      recipient: text(formData, "recipient"),
      sentOn: text(formData, "sentOn"),
      reference: text(formData, "reference"),
      note: text(formData, "note"),
    },
    newYorkDate(),
  );
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}
