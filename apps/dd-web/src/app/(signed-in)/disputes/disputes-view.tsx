import type { ReactNode } from "react";
import { formatDeadlineDay, sendByText } from "portal/dispute-deadline";
import { ListPanel, PageTitle, StatusPill } from "ui";
import { recipientText, type AuthorizationRow, type DisputeLists, type DisputeRowRef, type FollowUpRow, type NoticeRow, type RowDeadline } from "../../../dispute-correspondence";
import { formatSavedAt } from "../../../settings";
import { AddNoticeRecipientForm, FollowUpDoneForm, ResolveNoticeForm, UpdateNoticeForm } from "../customers/dispute-correspondence-forms";
import { ResendNoticeForm } from "../customers/dispute-package-forms";
import type { SentDisputes } from "../../../sent-disputes";
import styles from "./disputes.module.css";
import { SentDisputesList } from "./sent-disputes-list";

const NOTICES: Readonly<Record<string, string>> = {
  approval_requested: "Approval request",
  carrier_response: "Carrier answered",
  action_required: "Something needed from the customer",
  update_corrected: "Corrected update",
  update_withdrawn: "Withdrawn update",
};

const AUTHORIZATIONS: Readonly<Record<string, string>> = {
  current: "Ends soon",
  not_yet_valid: "Ends soon",
  expired: "Expired",
  revoked: "Revoked",
  superseded: "Replaced",
  legal_name_changed: "Legal name changed",
};

/**
 * Everything about sent disputes that needs a person, over all customers. The lists come from staff_dispute_lists().
 * The headline counts the first three lists; authorization reminders are named on their own, never added in.
 * Sent disputes, below them, is for finding a dispute. It is no work list, so the headline never counts it.
 */
export function DisputesView({ lists, sent }: { lists: DisputeLists; sent: SentDisputes }) {
  const open = lists.followUps.length + lists.uncertain.length + lists.notices.length;
  const reminders = lists.authorizations.length;
  const meta = `${open === 1 ? "1 item needs" : `${open} items need`} someone, plus ${reminders} authorization ${reminders === 1 ? "reminder" : "reminders"}`;
  return (
    <>
      <PageTitle eyebrow="Disputes" title="Disputes" meta={meta} />
      <div className={styles.lists}>
        <List title="Follow-ups due" count={lists.followUps.length} empty="No follow-up is due and no bounce is waiting.">
          {lists.followUps.map((row) => (
            <FollowUpItem key={row.id} row={row} />
          ))}
        </List>
        <List title="Uncertain sends" count={lists.uncertain.length} empty="Every send has a known outcome.">
          {lists.uncertain.map((row) => (
            <li key={row.id}>
              <DisputeLink row={row}>
                <Deadline row={row} />
              </DisputeLink>
              <p>
                We don&apos;t know whether {row.reference} reached {row.recipientEmail}. Started {formatSavedAt(row.startedAt)}. Search audits@, then confirm it on the dispute.
              </p>
              {row.confirmed ? <p className={styles.mute}>Another send already confirmed this dispute.</p> : null}
              <DeadlineLine row={row} />
            </li>
          ))}
        </List>
        <List title="Notices not sent" count={lists.notices.length} empty="Every customer notice was sent or resolved.">
          {lists.notices.map((row) => (
            <NoticeItem key={row.noticeId ?? row.recipientId} row={row} />
          ))}
        </List>
        <List title="Authorizations ending soon" count={lists.authorizations.length} empty="No authorization ends in the next 30 days, and none has ended with disputes open.">
          {lists.authorizations.map((row) => (
            <AuthorizationItem key={row.customerId} row={row} />
          ))}
        </List>
        <SentDisputesList initial={sent} />
      </div>
    </>
  );
}

function List({ title, count, empty, children }: { title: string; count: number; empty: string; children: ReactNode }) {
  return (
    <ListPanel title={title} side={String(count)}>
      {count === 0 ? <p className={styles.empty}>{empty}</p> : <ul className={styles.rows}>{children}</ul>}
    </ListPanel>
  );
}

function DisputeLink({ row, children }: { row: DisputeRowRef; children?: ReactNode }) {
  return (
    <p className={styles.head}>
      <a href={`/customers/${row.customerId}/dispute-drafts/${row.invoiceId}`}>
        {row.customer} · Invoice {row.invoiceNumber}
      </a>
      <span className={styles.mute}>{row.carrier}</span>
      {children}
    </p>
  );
}

function Deadline({ row: { deadlineState: state, late } }: { row: RowDeadline }) {
  if (late) return <StatusPill tone="warn">Late request</StatusPill>;
  if (state === "close") return <StatusPill tone="bad">Deadline close</StatusPill>;
  if (state === "passed") return <StatusPill tone="neutral">Deadline passed</StatusPill>;
  return null;
}

function DeadlineLine({ row: { deadlineState: state, cutoffAt, late, lastDay } }: { row: RowDeadline }) {
  if (late) return <p className={styles.mute}>Late request. The last day to dispute was {formatDeadlineDay(lastDay ?? "")}.</p>;
  const by = sendByText(cutoffAt);
  return <p className={styles.mute}>{by === null ? "No dispute deadline was found." : `Dispute deadline: ${by}${state === "passed" ? " (passed)" : ""}.`}</p>;
}

function FollowUpItem({ row }: { row: FollowUpRow }) {
  if (row.type === "bounce") {
    return (
      <li>
        <DisputeLink row={row}>
          <StatusPill tone="bad">Bounced</StatusPill>
          <Deadline row={row} />
        </DisputeLink>
        <p>
          The dispute email to {row.text} bounced, {formatDeadlineDay(row.dueOn)}. The carrier may not have it. Tidemark cannot send this dispute again; contact the carrier another way, then mark the
          dispute handled.
        </p>
        {row.addressBlocked ? <p className={styles.mute}>Nothing new can be sent to this address until staff verify it.</p> : null}
        <DeadlineLine row={row} />
      </li>
    );
  }
  return (
    <li>
      <DisputeLink row={row}>
        <Deadline row={row} />
      </DisputeLink>
      <p>
        {formatDeadlineDay(row.dueOn)}: {row.text}
      </p>
      <DeadlineLine row={row} />
      <FollowUpDoneForm customerId={row.customerId} invoiceId={row.invoiceId} actionId={row.id} />
    </li>
  );
}

function NoticeItem({ row }: { row: NoticeRow }) {
  const ids = { customerId: row.customerId, invoiceId: row.invoiceId };
  return (
    <li>
      <DisputeLink row={row}>{row.late ? <StatusPill tone="warn">Late request</StatusPill> : null}</DisputeLink>
      <p>
        {NOTICES[row.kind] ?? row.kind}
        {row.email === null ? "" : `, to ${row.email}`}: {recipientText(row.status, row.error, row.reached)}. {formatSavedAt(row.at)}
      </p>
      {row.canSend && row.correspondenceId !== null && row.recipientId !== null ? (
        <UpdateNoticeForm {...ids} correspondenceId={row.correspondenceId} recipientId={row.recipientId} label={row.status === "not_sent" ? "Send notice" : "Retry notice"} />
      ) : null}
      {row.correspondenceId === null
        ? null
        : row.addable.map((person) => <AddNoticeRecipientForm key={person.portalUserId} {...ids} correspondenceId={row.correspondenceId ?? ""} version={row.version} {...person} />)}
      {row.canSend && row.correspondenceId === null && row.portalUserId !== null ? <ResendNoticeForm {...ids} packageId={row.packageId} portalUserId={row.portalUserId} /> : null}
      {row.status === "sending" ? null : (
        <details className={styles.more}>
          <summary>Resolve by hand</summary>
          <ResolveNoticeForm {...ids} recipientId={row.recipientId ?? ""} noticeId={row.noticeId ?? ""} claimId={row.claimId ?? ""} />
        </details>
      )}
    </li>
  );
}

function AuthorizationItem({ row }: { row: AuthorizationRow }) {
  const active = row.state === "current" || row.state === "not_yet_valid";
  const disputes = row.openDisputes === 1 ? "1 open dispute" : `${row.openDisputes} open disputes`;
  const until = row.validUntil === "" ? null : formatDeadlineDay(row.validUntil);
  return (
    <li>
      <p className={styles.head}>
        <a href={`/customers/${row.customerId}/representation`}>{row.customer}</a>
        <StatusPill tone={active ? "warn" : "bad"}>{AUTHORIZATIONS[row.state] ?? row.state}</StatusPill>
      </p>
      <p>
        {until === null ? "" : row.state === "revoked" || row.state === "legal_name_changed" || row.state === "superseded" ? `It was valid until ${until}. ` : active ? `Last day: ${until}. ` : `Ended ${until}. `}
        {disputes}.{" "}
        {active ? "Ask for a new one before then." : "Nothing new can be sent. Replies and money can still be recorded."}
      </p>
    </li>
  );
}
