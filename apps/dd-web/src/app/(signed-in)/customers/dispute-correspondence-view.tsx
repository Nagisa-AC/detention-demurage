import { StatusPill } from "ui";
import { formatDeadlineDay } from "portal/dispute-deadline";
import type { CorrespondenceKind, StaffCorrespondence, StaffFollowUp, StaffPackage } from "../../../dispute-packages";
import { formatSavedAt } from "../../../settings";
import { BounceForm, FollowUpDoneForm, FollowUpForm, RecordCorrespondenceForm, ResolveNoticeForm, UpdateNoticeForm } from "./dispute-correspondence-forms";
import styles from "./dispute-draft-preview.module.css";

const KINDS: Readonly<Record<CorrespondenceKind, string>> = {
  carrier_reply: "Carrier's reply",
  bounce: "Bounce",
  delivery_delay: "Delivery delayed",
  documents_requested: "Carrier asks for documents",
  auto_reply: "Automatic reply",
  other: "Other email",
};

type Dispute = { customerId: string; invoiceId: string };

/** What came back about one sent package, and the form to record more. Nothing to show before a confirmed send. */
export function PackageCorrespondence({ customerId, invoiceId, item }: Dispute & { item: StaffPackage }) {
  const sends = item.attempts.filter((attempt) => attempt.state !== "failed" && attempt.submissionWritten);
  if (sends.length === 0 && item.correspondence.length === 0) return null;
  return (
    <div className={styles.came}>
      <p className={styles.cameTitle}>What came back</p>
      {item.correspondence.length === 0 ? <p className={styles.cameNote}>Nothing recorded yet.</p> : null}
      {item.correspondence.map((row) => (
        <Correspondence key={row.id} customerId={customerId} invoiceId={invoiceId} row={row} />
      ))}
      {sends.length === 0 ? null : (
        <details className={styles.more}>
          <summary>Record an email that came back</summary>
          <RecordCorrespondenceForm
            customerId={customerId}
            packageId={item.id}
            sends={sends.map((send) => ({ id: send.id, label: `Sent to ${send.recipientEmail}, ${formatSavedAt(send.startedAt)}` }))}
          />
        </details>
      )}
    </div>
  );
}

function Correspondence({ customerId, invoiceId, row }: Dispute & { row: StaffCorrespondence }) {
  const ids = { customerId, invoiceId };
  const bounce = row.kind === "bounce";
  const outstanding = row.notices.filter((notice) => notice.outstanding);
  return (
    <div className={styles.cameRow}>
      <p className={styles.cameHead}>
        <strong>
          {KINDS[row.kind]}, {formatDeadlineDay(row.receivedOn)}
        </strong>{" "}
        {bounce && row.disputeHandled === null ? <StatusPill tone="bad">Needs handling</StatusPill> : null}
        {bounce && row.addressBlocked ? <StatusPill tone="warn">Address blocked</StatusPill> : null}
      </p>
      <ul>
        <li>
          From {row.from}: {row.subject}. <a href={`/api/dispute-correspondence/${customerId}/${row.id}`}>Download the email</a>
        </li>
        <li>{row.summary}</li>
        {row.customerUpdate === null ? null : <li>Customer update: {row.customerUpdate}</li>}
        {row.customerAction === null ? null : (
          <li>
            Asked of the customer: {row.customerAction}
            {row.customerDueOn === null ? "" : ` Due by ${formatDeadlineDay(row.customerDueOn)}.`}
          </li>
        )}
        <li>
          Recorded by {row.by}, {formatSavedAt(row.at)}
        </li>
        {row.addressVerified === null ? null : (
          <li>
            Address verified by {row.addressVerified.by}, {formatSavedAt(row.addressVerified.at)}: {row.addressVerified.note}
          </li>
        )}
        {row.disputeHandled === null ? null : (
          <li>
            Dispute handled by {row.disputeHandled.by}, {formatSavedAt(row.disputeHandled.at)}: {row.disputeHandled.note}
          </li>
        )}
        {row.notices.map((notice) => (
          <li key={notice.id}>
            {notice.email === null ? "Customer notice" : `Customer notice to ${notice.email}`}: {notice.state === "sent" ? "sent" : `failed (${notice.error ?? "no reason"})`},{" "}
            {formatSavedAt(notice.at)}
            {notice.resolution === null ? "" : `. Resolved by ${notice.resolution.by}: ${notice.resolution.note}`}
          </li>
        ))}
        {row.notNotified ? <li>Customer notice: not sent yet</li> : null}
      </ul>
      {row.notNotified || outstanding.length > 0 ? <UpdateNoticeForm {...ids} correspondenceId={row.id} /> : null}
      {outstanding.map((notice) => (
        <details key={notice.id} className={styles.more}>
          <summary>Resolve the failed notice{notice.email === null ? "" : ` to ${notice.email}`} by hand</summary>
          <ResolveNoticeForm {...ids} noticeId={notice.id} />
        </details>
      ))}
      {bounce ? (
        <>
          {row.disputeHandled === null ? (
            <details className={styles.more}>
              <summary>Mark the dispute handled</summary>
              <BounceForm {...ids} kind="dispute_handled" correspondenceId={row.id} />
            </details>
          ) : null}
          {row.addressBlocked && row.addressVerified === null ? (
            <details className={styles.more}>
              <summary>The address works after all</summary>
              <BounceForm {...ids} kind="address_verified" correspondenceId={row.id} />
            </details>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The dispute's one follow-up: what to do and when. It shows on the Disputes page from that day. */
export function FollowUp({ customerId, invoiceId, followUp }: Dispute & { followUp: StaffFollowUp | null }) {
  const open = followUp !== null && followUp.done === null ? followUp : null;
  return (
    <div className={styles.pad}>
      {open === null ? null : (
        <div className={styles.follow}>
          <p>
            <strong>Follow up {formatDeadlineDay(open.followUpOn)}:</strong> {open.action} <span>Set by {open.by}.</span>
          </p>
          <FollowUpDoneForm customerId={customerId} invoiceId={invoiceId} actionId={open.id} />
        </div>
      )}
      <details className={styles.more}>
        <summary>{open === null ? "Set a follow-up" : "Change the follow-up"}</summary>
        <FollowUpForm customerId={customerId} invoiceId={invoiceId} replaces={followUp?.id ?? null} />
      </details>
    </div>
  );
}
