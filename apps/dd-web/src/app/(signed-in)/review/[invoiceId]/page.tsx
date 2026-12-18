import { notFound } from "next/navigation";
import { ELEMENT_KEYS } from "dd-core";
import { readSentCarrier } from "../../../../dispute-sent";
import { readManualOrigin } from "../../../../manual-entry";
import { readReissueChoice } from "../../../../reissue";
import type { CurrentApproval } from "../../../../billing-party";
import { readBillingChoice, readInvoice, readQueue, withReviewDb } from "../../../../review-data";
import { formatAmount, sumAmounts } from "../../../../review-format";
import { screenModel } from "../../../../review-screen-model";
import { readReviewState } from "../../../../review-state";
import { readInvoiceReviewTime } from "../../../../review-time";
import { readAside } from "../../../../set-aside";
import { reviewLabel } from "../../../../review-view";
import { SIGN_IN_AGAIN, requireSession } from "../../../../session";
import { shellFrame } from "../../../../shell-frame";
import { StaffFrame } from "../staff-frame";
import { ExpiredSample, expiredSample } from "../../expired-sample";
import { ReviewScreen, type ScreenElement } from "../review-screen";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function InvoiceReviewPage({ params }: { params: Promise<{ invoiceId: string }> }) {
  const session = await requireSession({ path: "/review/invoice" });
  const frame = await shellFrame();
  const { invoiceId } = await params;
  if (await expiredSample({ invoiceId })) return <ExpiredSample session={session} frame={frame} />;
  const loaded = await withReviewDb(async (sql) => {
    const invoice = await readInvoice(sql, invoiceId);
    if (invoice === null) return null;
    const queue = await readQueue(sql);
    const billing = await readBillingChoice(sql, invoice);
    const reissue = invoice.approved ? await readReissueChoice(sql, invoice.id) : null;
    // A session from before reviewer ids can read, but its acknowledgements are empty and every write asks to sign in again.
    const state = await readReviewState(sql, invoice.id, session.sub ?? "");
    const aside = await readAside(sql, invoice.id);
    const sentTo = await readSentCarrier(sql, invoice.customerId, invoice.id);
    const manual = await readManualOrigin(sql, invoice.id);
    const reviewSeconds = await readInvoiceReviewTime(sql, invoice.id);
    return { invoice, queue, billing, reissue, state, aside, sentTo, manual, reviewSeconds };
  });
  if (loaded === null || loaded.state === null) notFound();
  const { invoice, queue, billing, reissue, state, aside, sentTo, manual, reviewSeconds } = loaded;
  const model = screenModel(state);
  const conflicts = new Map(model.conflicts.map((conflict) => [conflict.key, conflict]));
  const elements: ScreenElement[] = ELEMENT_KEYS.flatMap((key) => {
    const field = model.elements[key];
    if (field === undefined) return [];
    const conflict = conflicts.get(key);
    const conflictOpen = conflict !== undefined && conflict.picked === null;
    return [
      {
        key,
        label: reviewLabel(key),
        pill: manual !== null && field.state === "suggested_absent" ? "Not entered" : field.label,
        tone: field.tone,
        needsDecision: field.open || conflictOpen,
        text: field.state === "confirmed_absent" ? null : field.value === "" ? null : field.value,
        page: field.state === "confirmed_absent" ? null : field.page,
        storedState: field.state,
        canVerify: field.canVerify,
        conflictOpen,
        ...(manual === null ? {} : { manual: true }),
      },
    ];
  });
  elements.sort((left, right) => {
    if (left.needsDecision !== right.needsDecision) return left.needsDecision ? -1 : 1;
    return ELEMENT_KEYS.indexOf(left.key as (typeof ELEMENT_KEYS)[number]) - ELEMENT_KEYS.indexOf(right.key as (typeof ELEMENT_KEYS)[number]);
  });
  const index = queue.invoices.findIndex((item) => item.id === invoice.id);
  const position = invoice.approved
    ? "Approved"
    : aside?.status === "replaced"
      ? "Replaced"
      : aside?.setAside != null
        ? "Set aside"
        : index === -1
      ? "Review queue"
      : `${index + 1} of ${queue.invoices.length}`;
  const totalDue = invoice.rows.find((row) => row.elementKey === "total_due");
  const total =
    totalDue?.value !== null && totalDue?.value !== undefined && totalDue.value !== ""
      ? formatAmount(totalDue.value)
      : sumAmounts(invoice.lines.map((line) => line.amount));
  return (
    <StaffFrame session={session} theme={frame.theme} waiting={frame.waiting}>
      <ReviewScreen
        invoiceId={invoice.id}
        customerId={invoice.customerId}
        customer={invoice.customer}
        invoiceNumber={invoice.invoiceNumber}
        billingParty={invoice.billingParty}
        pageCount={invoice.pageCount}
        invoiceDate={invoice.invoiceDate}
        total={total}
        currency={invoice.currency}
        position={position}
        elements={elements}
        model={model}
        signInAgain={session.sub === null ? SIGN_IN_AGAIN : null}
        approved={invoice.approved}
        partyOptions={billing.options}
        chosenPartyId={billing.chosenPartyId}
        canBackfill={billing.canBackfill}
        partyNote={billing.partyNote}
        settingsVersion={billing.settingsVersion}
        approvedNote={approvedNote(invoice.approval)}
        reissue={reissue}
        rereadNote={queue.rereadNotes[invoice.id] ?? null}
        aside={aside === null || (aside.status === null && aside.setAside === null) ? null : aside}
        sentTo={sentTo}
        manual={manual}
        reviewSeconds={reviewSeconds}
      />
    </StaffFrame>
  );
}

/** From the current approval only. An older approval is never shown. */
function approvedNote(approval: CurrentApproval | null): string | null {
  if (approval === null) return null;
  const revision = typeof approval.review_revision === "number" ? approval.review_revision : null;
  const name = typeof approval.decided_by === "string" ? approval.decided_by : null;
  if (revision === null || name === null) return null;
  return `Approved at revision ${revision} by ${name}.`;
}
