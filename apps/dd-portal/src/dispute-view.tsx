import type { DisputePackageDetail, DisputePackageList, DisputePackageSummary, DisputeUpdate } from "portal";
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

/** What Tidemark wrote for the customer after the email was sent: the update, what is asked of them, and by when. */
function Updates({ updates }: { updates: DisputeUpdate[] }) {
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

export function DisputeDetailView({ detail }: { detail: DisputePackageDetail }) {
  const waiting = detail.state.state === "awaiting_approval";
  const withdrawable = detail.approval !== null && detail.withdrawal === null;
  return (
    <div className="stack">
      <a className="back-link" href="/disputes">
        <span aria-hidden="true">← </span>
        All disputes
      </a>
      <PageTitle eyebrow={`Dispute · ${stateText(detail)}`} title={waiting ? "Dispute ready for your approval" : `Invoice ${detail.invoiceNumber}`} meta={detail.reference} />
      <Updates updates={detail.updates} />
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
            ? "Approval withdrawn after sending began. The carrier may already have this email. We will tell them it is withdrawn."
            : "Approval withdrawn."}
        </p>
      )}
      {waiting ? <DecisionForms packageId={detail.id} sha={detail.materialSha256} carrier={detail.carrier} /> : null}
      {withdrawable ? <WithdrawForm packageId={detail.id} sha={detail.materialSha256} /> : null}
    </div>
  );
}
