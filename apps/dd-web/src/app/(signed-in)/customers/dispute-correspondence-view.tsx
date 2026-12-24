import { StatusPill } from "ui";
import { formatDeadlineDay } from "portal/dispute-deadline";
import { CORRESPONDENCE_KINDS } from "../../../correspondence-kinds";
import { recipientText } from "../../../dispute-correspondence";
import type { RecipientStatus, StaffCorrespondence, StaffFollowUp, StaffPackage, UpdateVersion } from "../../../dispute-packages";
import { formatSavedAt } from "../../../settings";
import { AddNoticeRecipientForm, BounceForm, FollowUpDoneForm, FollowUpForm, RecordCorrespondenceForm, ResolveNoticeForm, UpdateNoticeForm } from "./dispute-correspondence-forms";
import { CustomerUpdateForms, type CustomerUpdateProps } from "./dispute-update-forms";
import updates from "./dispute-update.module.css";
import styles from "./dispute-draft-preview.module.css";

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
        <Correspondence key={row.id} customerId={customerId} invoiceId={invoiceId} packageId={item.id} row={row} />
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

function Correspondence({ customerId, invoiceId, packageId, row }: Dispute & { packageId: string; row: StaffCorrespondence }) {
  const ids = { customerId, invoiceId };
  const bounce = row.kind === "bounce";
  const outstanding = row.recipients.filter((person) => person.outstanding);
  return (
    <div className={styles.cameRow}>
      <p className={styles.cameHead}>
        <strong>
          {CORRESPONDENCE_KINDS[row.kind]}, {formatDeadlineDay(row.receivedOn)}
        </strong>{" "}
        {row.duplicate ? <StatusPill tone="neutral">Second record of the same email</StatusPill> : null}
        {bounce && row.disputeHandled === null ? <StatusPill tone="bad">Needs handling</StatusPill> : null}
        {bounce && row.addressBlocked ? <StatusPill tone="warn">Address blocked</StatusPill> : null}
      </p>
      <ul>
        <li>
          From {row.from}: {row.subject}. <a href={`/api/dispute-correspondence/${customerId}/${row.id}`}>Download the email</a>
        </li>
        <li>{row.summary}</li>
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
      </ul>
      <Versions row={row} />
      <CustomerUpdateForms customerId={customerId} invoiceId={invoiceId} packageId={packageId} correspondenceId={row.id} version={row.version} {...updateStanding(row)} />
      {outstanding
        .filter((person) => person.canSend)
        .map((person) => (
          <UpdateNoticeForm key={person.id} {...ids} correspondenceId={row.id} recipientId={person.id} label={`${person.status === "not_sent" ? "Send" : "Retry"} notice to ${person.email ?? ""}`} />
        ))}
      {row.addable.map((person) => (
        <AddNoticeRecipientForm key={person.portalUserId} {...ids} correspondenceId={row.id} version={row.version} {...person} />
      ))}
      {outstanding
        .filter((person) => person.status !== "sending")
        .map((person) => (
          <details key={person.id} className={styles.more}>
            <summary>Resolve the notice{person.email === null ? "" : ` to ${person.email}`} by hand</summary>
            <ResolveNoticeForm {...ids} recipientId={person.id} />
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
          {row.addressBlocked && row.latestBounce ? (
            <details className={styles.more}>
              <summary>The address works after all</summary>
              <BounceForm {...ids} kind="address_verified" correspondenceId={row.id} />
            </details>
          ) : null}
          {row.addressBlocked && !row.latestBounce ? <p className={styles.cameNote}>This address bounced again later. To unblock it, verify it on its latest bounce.</p> : null}
        </>
      ) : null}
    </div>
  );
}

const VERSIONS: Readonly<Record<UpdateVersion["kind"], string>> = { recorded: "Customer update", written: "New customer update", corrected: "Corrected", withdrawn: "Withdrawn" };

/** Every version of the customer update, newest first, with who was told about each. Only the first is on the portal. */
function Versions({ row }: { row: StaffCorrespondence }) {
  if (row.versions.length === 0) return null;
  return (
    <ul className={updates.versions} aria-label="Customer update history">
      {row.versions.map((item) => (
        <li key={item.version} className={item.version === row.version ? updates.now : undefined}>
          <p>
            <strong>{VERSIONS[item.kind]}</strong>, by {item.by}, {formatSavedAt(item.at)}{" "}
            {item.version !== row.version ? <StatusPill tone="neutral">No longer on the portal</StatusPill> : item.kind === "withdrawn" ? null : <StatusPill tone="warn">The customer sees this</StatusPill>}
          </p>
          {item.update === null ? null : <p>{item.update}</p>}
          {item.action === null ? null : (
            <p>
              Asked of the customer: {item.action}
              {item.dueOn === null ? "" : ` Due by ${formatDeadlineDay(item.dueOn)}.`}
            </p>
          )}
          {item.reason === null ? null : <p className={updates.mute}>Reason (staff only): {item.reason}</p>}
          {item.notify ? null : <p className={updates.mute}>Staff chose not to email the approvers.</p>}
          {row.recipients
            .filter((person) => person.version === item.version && (person.email !== null || person.outstanding || person.resolution !== null))
            .map((person) => (
              <p key={person.id} className={updates.mute}>
                {person.email === null ? "Customer notice" : `Customer notice to ${person.email}`}: {recipientText(person.status, person.error)}, {formatSavedAt(person.at)}
                {person.resolution === null ? "" : `. Resolved by ${person.resolution.by}: ${person.resolution.note}`}
              </p>
            ))}
        </li>
      ))}
    </ul>
  );
}

/**
 * Where the current update stands: its words, whether an email about it went or may have gone out, and whether anyone
 * it was for was never told. Counted since the update was written; an earlier, withdrawn one does not matter.
 */
export function updateStanding(row: Pick<StaffCorrespondence, "versions" | "recipients">): Pick<CustomerUpdateProps, "current" | "untold" | "delivered"> {
  const latest = row.versions[0];
  if (latest === undefined || latest.update === null) return { current: null, untold: false, delivered: false };
  const start = row.versions.find((item) => item.kind === "recorded" || item.kind === "written")?.version ?? 0;
  const people = row.recipients.filter((person) => person.version >= start);
  const reached = people.filter((person) => REACHED.has(person.status));
  const told = new Set(reached.map((person) => person.email));
  const someone = reached.length > 0;
  return {
    current: { update: latest.update, action: latest.action ?? "", dueOn: latest.dueOn ?? "" },
    untold: people.some((person) => (person.email === null ? !someone && person.status !== "resolved" : !told.has(person.email))),
    delivered: people.some((person) => person.status !== "resolved" && REACHED.has(person.status)),
  };
}

/** Told, told another way, or possibly told. */
const REACHED: ReadonlySet<RecipientStatus> = new Set(["sent", "resolved", "sending", "interrupted", "interrupted_inactive", "replaced_uncertain"]);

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
