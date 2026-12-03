import type { ReplyView } from "../../../finding-status";
import type { FindingDetail } from "../../../findings-data";
import { formatAmount } from "../../../review-format";
import { formatSavedAt } from "../../../settings";
import {
  ApproveFindingForm,
  DropFindingForm,
  ReauthorizeForm,
  RecordReplyForm,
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
