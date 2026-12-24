import type { DisputePackageDetail, DisputePackageList, DisputePackageSummary, DisputeSendState, DisputeUpdate } from "portal";
import { cutoffBasis, formatDeadlineDay, mustBeSentBy } from "portal/dispute-deadline";
import { PageTitle } from "ui";
import { DecisionForms, WithdrawForm } from "./dispute-forms";
import { attachmentHref, PACKAGE_STATE_LABELS, ROLE_LABELS } from "./disputes";
import { formatMoney } from "./model";

const DEADLINES: Readonly<Record<string, string>> = {
  printed_open: "As printed on the invoice",
  conflicting_resolved: "From the sources Tidemark checked",
  no_deadline_found: "No deadline was found",
};

/** "Must be sent by Jan 6, 2027, 11:59 PM ET. As printed on the invoice. Last day to dispute: Jan 7, 2027. …" */
function deadlineText(detail: DisputePackageDetail): string {
  const kind = DEADLINES[detail.deadline.kind] ?? detail.deadline.kind;
  const by = mustBeSentBy(detail.deadline);
  if (by === null) return `${kind}.`;
  return [`${by}.`, `${kind}.`, cutoffBasis(detail.deadline)].filter((part) => part !== null).join(" ");
}

function amount(item: DisputePackageSummary): string {
  return item.amountState === "established" && item.requestedAmount !== null ? formatMoney(item.requestedAmount, item.currency) : "No dollar amount is requested";
}

function stateText(item: DisputePackageSummary): string {
  return PACKAGE_STATE_LABELS[item.state.state] ?? item.state.state;
}

export function DisputeListView({ list }: { list: DisputePackageList }) {
  if (!list.approver) {
    return (
      <>
        <PageTitle eyebrow="Disputes" title="Disputes" />
        <p className="lede">Only the approvers named in your company&apos;s authorization can see dispute emails. Ask Tidemark to add you.</p>
      </>
    );
  }
  return (
    <>
      <PageTitle eyebrow="Disputes" title="Dispute emails" />
      <p className="lede">Tidemark sends a dispute email to a carrier only after an approver here approves it.</p>
      {list.packages.length === 0 ? (
        <div className="box empty">Nothing to approve yet.</div>
      ) : (
        <ul className="box dispute-list">
          {list.packages.map((item) => (
            <li key={item.id}>
              <a href={`/disputes/${item.id}`}>
                <strong>Invoice {item.invoiceNumber}</strong> · {item.carrier}
              </a>
              <span>
                {stateText(item)} · {amount(item)} · {item.reference}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function MissingDispute() {
  return <PageTitle eyebrow="Disputes" title="That dispute isn't here." />;
}

const NEW_YORK_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });

type SendStates = Pick<DisputePackageDetail, "sendState" | "otherSendState">;

/** What withdrawing does now, by what this email's own send came to. It never recalls an email, and an uncertain send is never said to have arrived. */
const WITHDRAWING: Readonly<Record<Exclude<DisputeSendState, "none">, string>> = {
  sending: "This email is being sent now. Withdrawing stops any further emails about this dispute. It does not recall this one.",
  uncertain:
    "Tidemark tried to send this email and does not know whether the carrier has it. Withdrawing stops any further emails about this dispute. It does not recall the first one if it was sent.",
  sent: "This email was sent to the carrier. Withdrawing stops any further emails about this dispute. It does not recall the first one.",
};

/** The same for an email that was not sent, by what the dispute's other emails came to: never that this one was sent. */
const WITHDRAWING_UNSENT: Readonly<Record<DisputeSendState, string>> = {
  none: "This email has not been sent. Withdrawing stops Tidemark from sending it.",
  sending: "This email has not been sent, but another email about this dispute is being sent now. Withdrawing stops any further emails about this dispute. It does not recall that one.",
  uncertain:
    "This email has not been sent. Tidemark tried to send another email about this dispute and does not know whether the carrier has it. Withdrawing stops any further emails about this dispute. It does not recall that one if it was sent.",
  sent: "This email has not been sent, but another email about this dispute was sent to the carrier. Withdrawing stops any further emails about this dispute. It does not recall that one.",
};

/** After a withdrawal that came once sending had begun, by what this email's own send came to. */
const WITHDRAWN_AFTER: Readonly<Record<Exclude<DisputeSendState, "none">, string>> = {
  sending: "The email was already being sent, and it is not recalled.",
  uncertain: "We do not know whether the carrier has the email, and it is not recalled if it does.",
  sent: "The email was already sent to the carrier, and it is not recalled.",
};

const WITHDRAWN_AFTER_UNSENT: Readonly<Record<DisputeSendState, string>> = {
  none: "The send was refused, so the carrier did not get the email.",
  sending: "This email was not sent. Another email about this dispute was already being sent, and it is not recalled.",
  uncertain: "This email was not sent. We do not know whether the carrier has another email about this dispute, and it is not recalled if it does.",
  sent: "This email was not sent. Another email about this dispute was already sent to the carrier, and it is not recalled.",
};

function withdrawing({ sendState, otherSendState }: SendStates): string {
  return sendState === "none" ? WITHDRAWING_UNSENT[otherSendState] : WITHDRAWING[sendState];
}

function withdrawnAfter({ sendState, otherSendState }: SendStates): string {
  return sendState === "none" ? WITHDRAWN_AFTER_UNSENT[otherSendState] : WITHDRAWN_AFTER[sendState];
}

/**
 * What Tidemark wrote for the customer after the email was sent: the update, what is asked of them, how to send it,
 * and by when. replyTo is null when no address is configured; the reference still says which dispute it is about.
 */
function Updates({ updates, reference, replyTo }: { updates: DisputeUpdate[]; reference: string; replyTo: string | null }) {
  if (updates.length === 0) return null;
  return (
    <section className="box box-body stack dispute-box" aria-labelledby="dispute-updates">
      <h2 id="dispute-updates">Updates from Tidemark</h2>
      {updates.map((item) => (
        <div key={item.id} className="dispute-update">
          <p className="dispute-update-day">{NEW_YORK_DAY.format(new Date(item.at))}</p>
          <p>{item.update}</p>
          {item.action === null ? null : (
            <p>
              <strong>What we need from you:</strong> {item.action}
            </p>
          )}
          {item.action === null ? null : (
            <p>
              <strong>How to send it:</strong>{" "}
              {replyTo === null ? "Email it to your Tidemark contact" : <>Email it to <a href={`mailto:${replyTo}?subject=${encodeURIComponent(reference)}`}>{replyTo}</a></>} and quote the dispute reference {reference}.
            </p>
          )}
          {item.dueOn === null ? null : (
            <p>
              <strong>Due by:</strong> {formatDeadlineDay(item.dueOn)}
            </p>
          )}
        </div>
      ))}
    </section>
  );
}

export function DisputeDetailView({ detail, replyTo }: { detail: DisputePackageDetail; replyTo: string | null }) {
  const waiting = detail.state.state === "awaiting_approval";
  const withdrawable = detail.approval !== null && detail.withdrawal === null;
  return (
    <div className="stack">
      <a className="back-link" href="/disputes">
        <span aria-hidden="true">← </span>
        All disputes
      </a>
      <PageTitle eyebrow={`Dispute · ${stateText(detail)}`} title={waiting ? "Dispute ready for your approval" : `Invoice ${detail.invoiceNumber}`} meta={detail.reference} />
      <Updates updates={detail.updates} reference={detail.reference} replyTo={replyTo} />
      <div className="box box-body stack dispute-box">
        <p>
          <strong>To:</strong> {detail.recipientEmail}
        </p>
        <p>
          <strong>Subject:</strong> {detail.subject}
        </p>
        <pre className="dispute-email">{detail.body}</pre>
      </div>
      <div className="box box-body stack dispute-box">
        <p>
          <strong>Requested:</strong> {amount(detail)}
          {detail.amountState === "not_established" ? ". We ask the carrier to review the charges." : ""}
        </p>
        <p>
          <strong>Sent on behalf of:</strong> {detail.legalName}
        </p>
        <p>
          <strong>Deadline:</strong> {deadlineText(detail)}
        </p>
        <p>
          <strong>Attachments</strong>
        </p>
        <ul>
          {detail.attachments.map((file) => (
            <li key={file.id}>
              {ROLE_LABELS[file.role] ?? file.role}: {file.filename}{" "}
              <a href={attachmentHref(detail.id, file.id)} target="_blank" rel="noopener noreferrer">
                Preview
              </a>
            </li>
          ))}
        </ul>
      </div>
      {detail.approval === null ? null : <p className="lede">Approved by {detail.approval.email}.</p>}
      {detail.changeRequest === null ? null : <p className="lede">{detail.changeRequest.email} asked for changes: {detail.changeRequest.note}</p>}
      {detail.decline === null ? null : <p className="lede">Declined by {detail.decline.email}.</p>}
      {detail.withdrawal === null ? null : (
        <p className="lede">
          {detail.withdrawal.afterSendStarted
            ? `Approval withdrawn after sending began. ${withdrawnAfter(detail)} Tidemark sends no further dispute emails about it, and will tell the carrier it is withdrawn.`
            : "Approval withdrawn."}
        </p>
      )}
      {waiting ? <DecisionForms packageId={detail.id} sha={detail.materialSha256} carrier={detail.carrier} /> : null}
      {withdrawable ? <WithdrawForm packageId={detail.id} sha={detail.materialSha256} effect={withdrawing(detail)} /> : null}
    </div>
  );
}
