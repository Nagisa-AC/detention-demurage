import { realizedNet, reversalRoom } from "dd-core";
import type { LedgerEntryView, ReplyView } from "../../../finding-status";
import type { FindingDetail } from "../../../findings-data";
import { MONEY_KIND_NAMES } from "../../../recovered-view";
import { formatAmount } from "../../../review-format";
import { formatSavedAt } from "../../../settings";
import {
  ApproveFindingForm,
  DropFindingForm,
  ReauthorizeForm,
  RecordMoneyForm,
  RecordReplyForm,
  ReverseEntryForm,
  SendFindingForm,
  ValidateFindingForm,
} from "./finding-status-forms";

const STATUS_LABELS: Record<string, string> = {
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
  // Send needs a current authorization. Send again from disputed needs one newer than the last send.
  const canSend =
    view.state === "current" &&
    (status === "approved" || status === "rejected" || (status === "disputed" && !view.sentIsCurrent));
  const sends = view.sends.map((send) => ({
    id: send.id,
    label: `${amount(send.amount, send.currency)}, sent ${formatSavedAt(send.at)} by ${send.byName}`,
  }));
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
      {sends.map((send) => (
        <p key={send.id} className="why-body">
          {send.label}.
        </p>
      ))}
      {view.reply === null ? null : <ReplyLines reply={view.reply} sends={sends} amount={amount} />}
      {status === "accepted" || status === "realized" || view.ledger.length > 0 ? (
        <MoneyReceived ids={ids} status={status} reply={view.reply} ledger={view.ledger} />
      ) : null}
      {status === "identified" ? <ValidateFindingForm {...ids} /> : null}
      {status === "validated" ? <ApproveFindingForm {...ids} runId={finding.runId} choices={finding.approveChoices} /> : null}
      {canSend ? <SendFindingForm {...ids} again={status === "disputed"} /> : null}
      {status === "disputed" && sends.length > 0 ? <RecordReplyForm {...ids} sends={sends} /> : null}
      {view.state === "changed" && view.latestRunId !== null && ["approved", "disputed", "rejected"].includes(status) ? (
        <ReauthorizeForm customerId={customerId} findingStatusId={findingStatusId} runId={view.latestRunId} />
      ) : null}
      {view.state === "not_found" && status === "approved" ? (
        <DropFindingForm customerId={customerId} findingStatusId={findingStatusId} />
      ) : null}
    </section>
  );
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
