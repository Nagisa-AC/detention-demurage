import { FactList, ListPanel, StatusPill, type PillTone } from "ui";
import { candidateLimits } from "../../../contact-routing";
import type { DraftPreview } from "../../../dispute-draft-preview";
import type { PackageStateName, StaffPackage } from "../../../dispute-packages";
import { cutoffBasis, mustBeSentBy, sendByText } from "portal/dispute-deadline";
import { formatSavedAt } from "../../../settings";
import { amountText } from "./dispute-draft-preview-view";
import { PrepareForm, RecipientForm, ResendNoticeForm, WithdrawalForm, type RecipientChoice } from "./dispute-package-forms";
import styles from "./dispute-draft-preview.module.css";

export const PACKAGE_STATES: Readonly<Record<PackageStateName, { label: string; tone: PillTone }>> = {
  awaiting_approval: { label: "Awaiting customer approval", tone: "warn" },
  approved: { label: "Approved by the customer", tone: "good" },
  on_hold: { label: "On hold: authorization not current", tone: "warn" },
  expired: { label: "Expired", tone: "neutral" },
  lapsed: { label: "Lapsed", tone: "neutral" },
  changes_requested: { label: "Changes requested", tone: "bad" },
  declined: { label: "Declined", tone: "bad" },
  withdrawn: { label: "Withdrawn", tone: "neutral" },
};

const LAPSES: Readonly<Record<string, string>> = {
  material_changed: "The draft was written again with a different email.",
  draft_withdrawn: "The draft was withdrawn: nothing on the invoice can be disputed now.",
  finding_changed: "A finding in the email changed status.",
  authorization_changed: "The customer's authorization, or a finding's authorization, changed.",
  recipient_changed: "The recipient's contact or the chosen recipient changed.",
  legal_name_changed: "The customer's legal name changed.",
  approver_removed: "The approver who approved it was removed.",
};

const DEADLINES: Readonly<Record<string, string>> = {
  printed_open: "Printed on the invoice",
  conflicting_resolved: "Sources disagree, resolved by staff",
  no_deadline_found: "No deadline found",
};

const ROLES: Readonly<Record<string, string>> = { invoice: "Invoice", related_invoice: "Related invoice", authorization: "Authorization" };

/** The lines that say where a package stands. */
export function packageNotes(item: StaffPackage): string[] {
  const notes: string[] = [];
  if (item.state === "lapsed" && item.lapseReason !== null) notes.push(LAPSES[item.lapseReason] ?? "Something in the email changed.");
  if (item.waitingForChecks && (item.state === "approved" || item.state === "awaiting_approval" || item.state === "on_hold")) {
    notes.push("Waiting for checks: the current draft is not yet written from the latest checks with this exact email. Nothing can be sent until it is.");
  }
  if (item.amountState === "not_established") notes.push("No dollar amount is requested. The email asks the carrier to review the charges.");
  if (item.approval !== null) notes.push(`Approved by ${item.approval.email}, ${formatSavedAt(item.approval.at)}.`);
  if (item.changeRequest !== null) notes.push(`${item.changeRequest.email} asked for changes, ${formatSavedAt(item.changeRequest.at)}: ${item.changeRequest.note}`);
  if (item.decline !== null) notes.push(`${item.decline.email} declined, ${formatSavedAt(item.decline.at)}${item.decline.reason === null ? "." : `: ${item.decline.reason}`}`);
  if (item.withdrawal !== null) {
    notes.push(
      item.withdrawal.byStaff
        ? `Withdrawal recorded by staff, ${formatSavedAt(item.withdrawal.at)}. Instruction: ${item.withdrawal.reference ?? ""}`
        : `Withdrawn by ${item.withdrawal.email ?? "the customer"}, ${formatSavedAt(item.withdrawal.at)}.`,
    );
  }
  if (item.expiresAt !== null && (item.state === "awaiting_approval" || item.state === "approved")) notes.push(`Expires unless sent by ${sendByText(item.expiresAt) ?? formatSavedAt(item.expiresAt)}.`);
  return notes;
}

function deadlineText(item: StaffPackage): string {
  const kind = DEADLINES[item.deadline.kind] ?? item.deadline.kind;
  const by = mustBeSentBy(item.deadline);
  if (by === null) return `${kind}.`;
  return [`${by}.`, `${kind}.`, cutoffBasis(item.deadline)].filter((part) => part !== null).join(" ");
}

function Package({ customerId, invoiceId, item }: { customerId: string; invoiceId: string; item: StaffPackage }) {
  const state = PACKAGE_STATES[item.state];
  const withdrawable = item.approval !== null && item.withdrawal === null;
  // Send again only for a person's outstanding failed notice on a package still awaiting approval, to an active
  // approver: the reader decides (resend), and the send checks again.
  const retry = item.notices.filter((notice) => notice.resend);
  return (
    <li>
      <strong>
        {item.reference} <StatusPill tone={state.tone}>{state.label}</StatusPill>
      </strong>
      <span>
        Prepared by {item.preparedBy}, {formatSavedAt(item.preparedAt)}
      </span>
      <FactList
        label={`Package ${item.reference}`}
        facts={[
          { label: "Recipient", value: <span className={styles.wrap}>{item.recipientEmail}</span> },
          { label: "Requested", value: item.amountState === "established" ? amountText(item.requestedAmount, item.currency) : "No dollar amount (review only)" },
          { label: "Legal name", value: <span className={styles.wrap}>{item.legalName}</span> },
          { label: "Deadline", value: <span className={styles.wrap}>{deadlineText(item)}</span> },
          ...(item.deadline.note === null ? [] : [{ label: "Deadline sources", value: <span className={styles.wrap}>{item.deadline.note}</span> }]),
          ...(item.staffNote === null ? [] : [{ label: "Staff note", value: <span className={styles.wrap}>{item.staffNote}</span> }]),
          { label: "Attachments", value: <span className={styles.wrap}>{item.attachments.map((file) => `${ROLES[file.role] ?? file.role}: ${file.filename}`).join(", ")}</span> },
        ]}
      />
      <ul>
        {packageNotes(item).map((note) => (
          <li key={note}>{note}</li>
        ))}
        {item.notices.map((notice) => (
          <li key={notice.id}>
            Approval notice to {notice.email}: {notice.state === "sent" ? "sent" : `failed (${notice.error ?? "no reason"})`}, {formatSavedAt(notice.at)}
          </li>
        ))}
        {item.unnotified.map((person) => (
          <li key={`unnotified-${person.portalUserId}`}>Approval notice to {person.email}: not sent yet</li>
        ))}
      </ul>
      {item.unnotified.map((person) => (
        <ResendNoticeForm
          key={`unnotified-${person.portalUserId}`}
          customerId={customerId}
          invoiceId={invoiceId}
          packageId={item.id}
          portalUserId={person.portalUserId}
          label={`Send notice to ${person.email}`}
        />
      ))}
      {retry.map((notice) => (
        <ResendNoticeForm key={notice.portalUserId} customerId={customerId} invoiceId={invoiceId} packageId={item.id} portalUserId={notice.portalUserId} />
      ))}
      {withdrawable ? <WithdrawalForm customerId={customerId} invoiceId={invoiceId} packageId={item.id} /> : null}
    </li>
  );
}

/** Choices for a "confirm" recipient: the invoice's own addresses first; the directory only when the invoice gives none. */
export function recipientChoices(preview: DraftPreview): RecipientChoice[] {
  const contact = preview.version?.contact;
  if (contact === undefined) return [];
  if (contact.invoiceEmails.length > 0) {
    return contact.invoiceEmails.map((email) => ({ value: `invoice:${email}`, label: email, note: "Address on the invoice" }));
  }
  return [...(contact.chosen === null ? [] : [contact.chosen]), ...contact.others]
    .filter((item) => item.channel === "email" && item.id !== null)
    .map((item) => ({ value: `contact:${item.id ?? ""}`, label: item.destination, note: `Dispute contact on file · ${candidateLimits(item)}${item.scopeNote === null ? "" : ` · ${item.scopeNote}`}` }));
}

/**
 * Customer approval (D3a-2). Staff choose the recipient when the draft needs a person to, prepare the exact
 * email with frozen attachment copies, and see what the customer did. Staff cannot approve. Nothing is sent.
 */
export function DisputePackagesSection({ preview, current }: { preview: DraftPreview; current: boolean }) {
  const { customerId, invoiceId, version, packages } = preview;
  const open = packages.packages.find((item) => item.state === "awaiting_approval" || item.state === "approved" || item.state === "on_hold");
  const recipient = preview.state?.recipient ?? null;
  const selection = packages.selection !== null && version !== null && packages.selection.draftVersionId === version.id ? packages.selection : null;
  const related = (version?.attachments ?? []).filter((item) => item.role === "related_invoice").map((item) => ({ documentId: item.documentId, invoiceNumber: item.invoiceNumber }));
  const afterDecline = packages.packages[0]?.state === "declined";
  return (
    <ListPanel title="Customer approval" side={`${packages.packages.length} ${packages.packages.length === 1 ? "package" : "packages"}`} className={styles.below}>
      <p className={`${styles.text} ${styles.mute}`}>
        A package is the exact email, with copies of its attachments, that an approver named in the customer&apos;s authorization approves in the portal. Nothing is sent to the carrier from here.
      </p>
      {current && version !== null && recipient?.kind === "confirm" ? (
        <div className={styles.pad}>
          {selection === null ? null : (
            <p className={styles.text}>
              Chosen: {selection.email} by {selection.by}, {formatSavedAt(selection.at)}. {selection.reason}
            </p>
          )}
          <RecipientForm customerId={customerId} invoiceId={invoiceId} versionId={version.id} choices={recipientChoices(preview)} replaces={packages.selection?.id ?? null} />
        </div>
      ) : null}
      {current && version !== null && recipient?.kind === "missing" ? (
        <p className={styles.text}>No dispute contact on file fits this invoice. Add and verify one on Dispute contacts before preparing a package.</p>
      ) : null}
      {current && version !== null && open === undefined && recipient?.kind !== "missing" && (recipient?.kind !== "confirm" || selection !== null) ? (
        <div className={styles.pad}>
          <PrepareForm customerId={customerId} invoiceId={invoiceId} versionId={version.id} related={related} afterDecline={afterDecline} />
        </div>
      ) : null}
      {!current ? <p className={styles.text}>A package can be prepared only from a current draft.</p> : null}
      <ul className={styles.rows}>
        {packages.packages.map((item) => (
          <Package key={item.id} customerId={customerId} invoiceId={invoiceId} item={item} />
        ))}
      </ul>
    </ListPanel>
  );
}
