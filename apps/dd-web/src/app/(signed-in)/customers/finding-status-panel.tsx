import { newYorkDate, realizedNet, reversalRoom } from "dd-core";
import { formatDeadlineDay } from "portal/dispute-deadline";
import { CHANNEL_NAMES } from "../../../delivery-input";
import type { DeliveryView, LedgerEntryView, ReplyView, SentView } from "../../../finding-status";
import type { FindingDetail } from "../../../findings-data";
import { MONEY_KIND_NAMES } from "../../../recovered-view";
import { formatAmount } from "../../../review-format";
import { formatSavedAt } from "../../../settings";
import {
  ApproveFindingForm,
  DeliveryRecordForm,
  DropFindingForm,
  ReauthorizeForm,
  RecordMoneyForm,
  RecordReplyForm,
  ReverseEntryForm,
  SetBackForm,
  ValidateFindingForm,
} from "./finding-status-forms";

export const STATUS_LABELS: Record<string, string> = {
  identified: "Identified",
  validated: "Validated",
  approved: "Approved",
  disputed: "Sent",
  accepted: "Accepted",
  rejected: "Rejected",
  realized: "Realized",
  dropped: "Dropped",
};

/**
 * The finding's status, its authorization against the latest finished run, and the next staff step.
 * Each button goes through its server action, and the database function decides.
 */
export function StatusPanel({ customerId, finding }: { customerId: string; finding: FindingDetail }) {
  const view = finding.authorization;
  const findingStatusId = finding.findingStatusId;
  if (view === null || findingStatusId === null) return null;
  const ids = { customerId, findingStatusId };
  const status = view.status;
  const authorized = view.authorized;
  const amount = (value: string | null, currency?: string) =>
    value === null ? "no amount" : `${formatAmount(value)} ${currency ?? authorized?.currency ?? finding.currency}`;
  // Sending happens only through a dispute email the customer approved (D3a-3), on the invoice's Dispute email page.
  // Printed free time no email can be written for: the reason replaces the step it would refuse. A finding that is
  // gone from the checks already says so, and can be dropped.
  const problem = view.state === "not_found" ? null : (finding.printedProblem ?? null);
  const setBack = problem?.kind === "conflicts" && (status === "validated" || status === "approved");
  const sendHere = view.state === "current" && status === "approved" && problem === null;
  const sends = view.sends.map((send) => ({
    id: send.id,
    label: `${amount(send.amount, send.currency)}, sent ${formatSavedAt(send.at)} by ${send.byName}`,
  }));
  const replies = view.replies.map((reply) => ({ id: reply.id, label: `${formatDeadlineDay(reply.receivedOn)}, ${reply.from}: ${reply.subject}` }));
  const today = newYorkDate();
  const recipient = finding.disputeContact ?? "";
  return (
    <section className="panel">
      <div className="ph">
        <h2>Status</h2>
        <div className="side">{STATUS_LABELS[status] ?? status}</div>
      </div>
      {authorized === null ? null : (
        <p className="why-body">
          Authorized {amount(authorized.amount)} by {authorized.byName}, {formatSavedAt(authorized.at)}.
        </p>
      )}
      {view.message === "" ? null : <p className="why-body">{view.message}</p>}
      {view.state === "changed" && view.latestAmount !== null ? (
        <p className="why-body">The latest checks find {amount(view.latestAmount)}.</p>
      ) : null}
      {view.sends.map((send, index) => (
        <SendDeliveries
          key={send.id}
          ids={ids}
          send={send}
          label={sends[index]?.label ?? ""}
          recipient={recipient}
          today={today}
        />
      ))}
      {view.reply === null ? null : <ReplyLines reply={view.reply} sends={sends} amount={amount} />}
      {status === "accepted" || status === "realized" || view.ledger.length > 0 ? (
        <MoneyReceived ids={ids} status={status} reply={view.reply} ledger={view.ledger} />
      ) : null}
      {problem === null || !["identified", "validated", "approved"].includes(status) ? null : <p className="why-body">{problemText(problem, status)}</p>}
      {setBack && view.latestRunId !== null ? <SetBackForm {...ids} runId={view.latestRunId} /> : null}
      {status === "identified" && problem === null ? <ValidateFindingForm {...ids} /> : null}
      {status === "validated" && problem === null ? <ApproveFindingForm {...ids} runId={finding.runId} choices={finding.approveChoices} /> : null}
      {sendHere ? (
        <p className="why-body">To send, prepare the invoice's dispute email for the customer's approval. It is sent from the Dispute email page.</p>
      ) : null}
      {status === "disputed" && sends.length > 0 ? <RecordReplyForm {...ids} sends={sends} replies={replies} /> : null}
      {view.state === "changed" && problem === null && view.latestRunId !== null && ["approved", "disputed", "rejected"].includes(status) ? (
        <ReauthorizeForm customerId={customerId} findingStatusId={findingStatusId} runId={view.latestRunId} />
      ) : null}
      {view.state === "not_found" && status === "approved" ? (
        <DropFindingForm customerId={customerId} findingStatusId={findingStatusId} />
      ) : null}
    </section>
  );
}

function problemText(problem: NonNullable<FindingDetail["printedProblem"]>, status: string): string {
  if (problem.kind === "stale") return problem.text;
  if (status === "identified") return `${problem.text} It can't be validated or go in a dispute email. It stays Identified, and its amount is not requested.`;
  return `${problem.text} It can't go in a dispute email, and it can hold back the invoice's other findings. Set it back to Identified to leave it out.`;
}

/**
 * One send and how it was delivered: every delivery record newest first, with who recorded it and when.
 * A correction is its own row and names the record it corrects; the corrected record stays and is marked.
 */
function SendDeliveries({
  ids,
  send,
  label,
  recipient,
  today,
}: {
  ids: { customerId: string; findingStatusId: string };
  send: SentView;
  label: string;
  recipient: string;
  today: string;
}) {
  const corrected = new Set(send.deliveries.map((delivery) => delivery.correctsId).filter((id) => id !== null));
  const byId = new Map(send.deliveries.map((delivery) => [delivery.id, delivery]));
  return (
    <div className="send-deliveries">
      <p className="why-body">{label}.</p>
      {send.deliveries.length === 0 ? (
        <div className="row">
          <span className="l">Not recorded as delivered.</span>
          <span className="st warn">No delivery record</span>
        </div>
      ) : null}
      {send.deliveries.map((delivery) => (
        <div key={delivery.id}>
          <div className="row">
            <span className="l">
              {deliveryLine(delivery)}
              <span className="s">
                {deliveryDetail(delivery, delivery.correctsId === null ? undefined : byId.get(delivery.correctsId))}
              </span>
            </span>
            {corrected.has(delivery.id) ? <span className="st warn">Corrected</span> : null}
            {delivery.correctsId === null ? null : <span className="st">Correction</span>}
          </div>
          <DeliveryRecordForm
            key={`${delivery.id}-${send.deliveries.length}`}
            {...ids}
            findingSubmissionId={send.id}
            correctsId={delivery.id}
            defaults={{
              channel: delivery.channel,
              recipient: delivery.recipient,
              sentOn: delivery.sentOn,
              reference: delivery.reference,
              note: delivery.note ?? "",
            }}
            today={today}
          />
        </div>
      ))}
      {send.deliveries.length === 0 ? (
        <DeliveryRecordForm
          key={`${send.id}-new`}
          {...ids}
          findingSubmissionId={send.id}
          defaults={{ recipient, sentOn: today }}
          today={today}
        />
      ) : null}
    </div>
  );
}

/** "Email to disputes@carrier.example on 2026-12-03, reference Re: SYN-1008". */
function deliveryLine(delivery: DeliveryView): string {
  const channel = CHANNEL_NAMES[delivery.channel] ?? delivery.channel;
  return `${channel} to ${delivery.recipient} on ${delivery.sentOn}, reference ${delivery.reference}`;
}

function deliveryDetail(delivery: DeliveryView, corrects: DeliveryView | undefined): string {
  const parts = [];
  if (delivery.correctsId !== null) {
    parts.push(
      corrects === undefined
        ? "Corrects an earlier record."
        : `Corrects the record by ${corrects.byName}, ${formatSavedAt(corrects.at)}.`,
    );
  }
  if (delivery.note !== null) parts.push(`Note: ${delivery.note}.`);
  parts.push(`Recorded by ${delivery.byName}, ${formatSavedAt(delivery.at)}.`);
  return parts.join(" ");
}

/** The recorded reply: the agreed amount for an acceptance, the reference, who recorded it and when, and the send it answers. */
function ReplyLines({
  reply,
  sends,
  amount,
}: {
  reply: ReplyView;
  sends: readonly { id: string; label: string }[];
  amount: (value: string | null, currency?: string) => string;
}) {
  const answered = sends.find((send) => send.id === reply.sendId);
  const recorded =
    reply.byName === null || reply.at === null ? "" : ` Recorded by ${reply.byName}, ${formatSavedAt(reply.at)}.`;
  return (
    <>
      <p className="why-body">
        {reply.outcome === "accepted"
          ? `Accepted at ${amount(reply.agreedAmount, reply.agreedCurrency ?? undefined)}.`
          : "Rejected by the carrier."}{" "}
        Reply reference {reply.ref}.{recorded}
      </p>
      {answered === undefined ? null : <p className="why-body">Answers the send of {answered.label}.</p>}
    </>
  );
}

/**
 * Money received on the finding: every entry with its proof, who recorded it and when, and each reversal
 * beside the entry it undoes. Nothing here edits or deletes an entry. The form is shown while the finding
 * is accepted or realized and something is left under the agreed amount.
 */
function MoneyReceived({
  ids,
  status,
  reply,
  ledger,
}: {
  ids: { customerId: string; findingStatusId: string };
  status: string;
  reply: ReplyView | null;
  ledger: readonly LedgerEntryView[];
}) {
  const agreed = reply?.agreedAmount ?? null;
  const currency = reply?.agreedCurrency ?? ledger[0]?.currency ?? "";
  const recovered = realizedNet(ledger);
  const room = agreed === null ? null : reversalRoom(agreed, [recovered]);
  const open = status === "accepted" || status === "realized";
  const entries = ledger.filter((entry) => entry.kind !== "reversed");
  const reversalsOf = (id: string) => ledger.filter((entry) => entry.kind === "reversed" && entry.reversesId === id);
  return (
    <>
      <div className="ph">
        <h2>Money received</h2>
        <div className="side">
          Recovered {formatAmount(recovered)} {currency}
          {agreed === null ? "" : ` of ${formatAmount(agreed)} agreed`}
        </div>
      </div>
      {entries.length === 0 ? <p className="why-body">No money recorded yet.</p> : null}
      {entries.map((entry) => (
        <div key={entry.id}>
          <div className="row">
            <span className="l">
              {MONEY_KIND_NAMES[entry.kind] ?? entry.kind}: {formatAmount(entry.amount)} {entry.currency}
              <span className="s">
                {entry.proofRef === null ? "No proof reference" : `Proof ${entry.proofRef}`}. Recorded by {entry.byName},{" "}
                {formatSavedAt(entry.at)}.
              </span>
            </span>
            {entry.left === "0.00" ? <span className="st out">Reversed</span> : null}
            {entry.left !== null && entry.left !== "0.00" && entry.left !== entry.amount ? (
              <span className="st warn">Partly reversed</span>
            ) : null}
          </div>
          {reversalsOf(entry.id).map((reversal) => (
            <div key={reversal.id} className="row">
              <span className="l">
                Reversed {formatAmount(reversal.amount)} {reversal.currency} of this entry
                <span className="s">
                  Reason: {reversal.reason ?? "none recorded"}. Recorded by {reversal.byName}, {formatSavedAt(reversal.at)}.
                </span>
              </span>
            </div>
          ))}
          {open && entry.left !== null && entry.left !== "0.00" ? (
            // Keyed by what is left, so a saved reversal closes the form.
            <ReverseEntryForm key={`${entry.id}-${entry.left}`} {...ids} entryId={entry.id} left={entry.left} currency={entry.currency} />
          ) : null}
        </div>
      ))}
      {open && room !== null && room !== "0.00" ? <RecordMoneyForm {...ids} currency={currency} room={room} /> : null}
      {open && room === "0.00" ? <p className="why-body">The agreed amount has been recovered in full.</p> : null}
    </>
  );
}
