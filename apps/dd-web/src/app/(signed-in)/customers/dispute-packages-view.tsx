import { FactList, ListPanel, Notice, StatusPill, type PillTone } from "ui";
import { candidateLimits } from "../../../contact-routing";
import type { DraftPreview, PreviewDeadline } from "../../../dispute-draft-preview";
import { recipientText } from "../../../dispute-correspondence";
import type { PackageStateName, StaffAttempt, StaffPackage } from "../../../dispute-packages";
import { cutoffBasis, formatDeadlineDay, mustBeSentBy, sendByText } from "portal/dispute-deadline";
import { formatSavedAt } from "../../../settings";
import { FollowUp, PackageCorrespondence } from "./dispute-correspondence-view";
import { amountText, excludedText } from "./dispute-draft-preview-view";
import {
  AcknowledgeResendForm,
  PrepareForm,
  PrepareResendForm,
  RecipientForm,
  ResendNoticeForm,
  SendForm,
  SettleForm,
  WithdrawalForm,
  type RecipientChoice,
} from "./dispute-package-forms";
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
  sending: { label: "Sending", tone: "warn" },
  outcome_unknown: { label: "Send outcome uncertain", tone: "bad" },
  submitted: { label: "Sent to the carrier", tone: "good" },
};

const ATTEMPT_STATES: Readonly<Record<StaffAttempt["state"], string>> = {
  sending: "sending",
  submitted: "accepted by SES",
  failed: "refused by SES, nothing was sent",
  outcome_unknown: "outcome uncertain",
};

const BASES: Readonly<Record<string, string>> = {
  message_id: "Message-ID matches",
  subject: "Subject identifies the send",
  only_attempt: "Only send for this reference",
  reference_only: "Reference found, send not identified",
};

/** States where a send was started: no new package may be prepared for the invoice's communication. */
const SEND_STARTED: ReadonlySet<PackageStateName> = new Set(["sending", "outcome_unknown", "submitted"]);

const LAPSES: Readonly<Record<string, string>> = {
  material_changed: "The draft was written again with a different email.",
  draft_withdrawn: "The draft was withdrawn: nothing on the invoice can be disputed now.",
  finding_changed: "A finding in the email changed status.",
  authorization_changed: "The customer's authorization, or a finding's authorization, changed.",
  recipient_changed: "The recipient's contact or the chosen recipient changed.",
  legal_name_changed: "The customer's legal name changed.",
  approver_removed: "The approver who approved it was removed.",
  template_changed: "Tidemark's email wording changed, so this version can't be sent. Prepare a new package for the customer to approve.",
  dispute_withdrawn: "The customer withdrew the dispute. Nothing more is sent to the carrier.",
  deadline_changed: "The invoice's dispute time frame or date changed after this was prepared, so it can't be sent. Check the deadline and prepare it again for the customer to approve.",
};

/** Staff only, and not a block. It never goes in the email or the portal. */
export const PRINTED_REMINDER = "No contract is on file for these dates. Ask the customer if one applies before you send this.";

const DEADLINES: Readonly<Record<string, string>> = {
  printed_open: "Printed on the invoice",
  conflicting_resolved: "Sources disagree, resolved by staff",
  carrier_open: "From the carrier, not printed on the invoice",
  no_deadline_found: "No deadline found",
};

const LATE_SOURCES: Readonly<Record<string, string>> = {
  invoice: "Printed on the invoice",
  carrier_terms: "The carrier's tariff or terms",
  carrier_told_us: "The carrier told us",
  other: "Another source",
};

const ROLES: Readonly<Record<string, string>> = { invoice: "Invoice", related_invoice: "Related invoice", authorization: "Authorization" };

/** A resend package whose one send was made: the database allows one resend attempt per uncertain send. */
export function resendUsed(item: StaffPackage): boolean {
  return item.kind === "resend" && item.attempts.length > 0;
}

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
  if (item.hold && item.state !== "submitted") notes.push("On hold: the customer's authorization is not current or no longer covers this carrier. Nothing can be sent.");
  if (item.recipientBounced && (item.state === "awaiting_approval" || item.state === "approved" || item.state === "on_hold")) {
    notes.push(`An email to ${item.recipientEmail} bounced, so this email can't be sent. ${bouncedSteps(item)}`);
  }
  if (item.kind === "resend") notes.push("Resend of an uncertain send. The subject starts with \"Resent: \" and keeps the same reference.");
  if (resendUsed(item) && item.attempts.every((attempt) => attempt.state === "failed")) {
    notes.push("SES refused this resend. A dispute is resent only once, so it cannot be sent again. Keep searching audits@ for the first send.");
  }
  if (item.withdrawal?.afterSendStarted === true) {
    notes.push("The withdrawal came after a send of this dispute started, so nothing more is prepared or sent. Tell the carrier by hand from audits@ that the dispute is withdrawn.");
  }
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

/** What works when an open package's address bounced: the same three cases as dispute_bounced_message() in SQL. */
function bouncedSteps(item: StaffPackage): string {
  if (item.kind === "resend") return "A resend goes to the same address, so verify the address on its latest bounce first.";
  if (item.recipientSource === "directory") return "Verify the address on its latest bounce, or correct it on Dispute contacts and prepare the email again.";
  return "Verify the address on its latest bounce, or prepare the email again to another recipient, which ends this package.";
}

function deadlineText(item: StaffPackage): string {
  if (item.late !== null) return `Late request. The last day to dispute was ${formatDeadlineDay(item.deadline.lastDay ?? "")}.`;
  const kind = DEADLINES[item.deadline.kind] ?? item.deadline.kind;
  const by = mustBeSentBy(item.deadline);
  if (by === null) return `${kind}.`;
  return [`${by}.`, `${kind}.`, cutoffBasis(item.deadline)].filter((part) => part !== null).join(" ");
}

function attemptLine(attempt: StaffAttempt): string {
  // A submitted attempt with an error was uncertain first and confirmed by staff from the email they found.
  const state = attempt.state === "submitted" && attempt.errorCode !== null ? "confirmed sent from the email found" : ATTEMPT_STATES[attempt.state];
  const parts = [`Sent by ${attempt.startedBy}, ${formatSavedAt(attempt.startedAt)}, to ${attempt.recipientEmail}: ${state}`];
  if (attempt.sesMessageId !== null) parts.push(`SES id ${attempt.sesMessageId}`);
  if (attempt.observedMessageId !== null) parts.push(`Message-ID ${attempt.observedMessageId}`);
  if (attempt.errorCode !== null) parts.push(`SES answer: ${attempt.errorCode}${attempt.errorText === null ? "" : `, ${attempt.errorText}`}`);
  return `${parts.join(". ")}.`;
}

/**
 * An uncertain send (3.8): staff look for the reference in audits@ and say what they found. After 24 hours with no
 * copy, one resend: acknowledge the duplicate risk, then prepare a "Resent: " package for fresh approval.
 */
function UncertainPanel({ customerId, invoiceId, item, attempt, withdrawn }: { customerId: string; invoiceId: string; item: StaffPackage; attempt: StaffAttempt; withdrawn: boolean }) {
  // The settle's own count: a resend that SES refused leaves the original the only send (only_attempt).
  const twoSends = attempt.otherSends > 0;
  // A normal dispute is not resent once its deadline has passed (dispute_resend_refusal). Confirming the send stays.
  const deadlinePassed = item.deadline.cutoffAt !== null && Date.parse(item.deadline.cutoffAt) <= Date.now();
  const resendable = !deadlinePassed && !withdrawn && attempt.resendOfAttemptId === null && attempt.resentByAttemptId === null && !attempt.submissionWritten;
  return (
    <div className={styles.pad}>
      <p className={styles.text}>
        <strong>We don&apos;t know whether this email reached the carrier.</strong> Do not send it another way.
      </p>
      <ol className={styles.text}>
        <li>
          In the audits@ mailbox, search All Mail and Spam for <span className={styles.ref}>{item.reference}</span>. Every send is copied there.
        </li>
        <li>If a copy is there, compare its Message-ID{attempt.sesMessageId === null ? "" : ` with ${attempt.sesMessageId}`} and confirm below.</li>
        {resendable ? (
          <li>
            If no copy turns up after 24 hours ({sendByText(attempt.resendAfter) ?? formatSavedAt(attempt.resendAfter)}), you may resend once, with the customer&apos;s fresh
            approval.
          </li>
        ) : null}
      </ol>
      {deadlinePassed && attempt.resendOfAttemptId === null && !attempt.submissionWritten ? (
        <p className={styles.text}>The deadline for this dispute has passed, so it cannot be resent. You can still confirm the first send.</p>
      ) : null}
      {attempt.submissionWritten ? (
        <p className={`${styles.text} ${styles.mute}`}>The dispute is already confirmed as sent. Confirming this send too records which emails went out; the findings do not change.</p>
      ) : null}
      <SettleForm customerId={customerId} invoiceId={invoiceId} attemptId={attempt.id} twoSends={twoSends} />
      {attempt.canAcknowledge ? <AcknowledgeResendForm customerId={customerId} invoiceId={invoiceId} attemptId={attempt.id} /> : null}
      {attempt.acknowledgment === null ? null : (
        <p className={`${styles.text} ${styles.mute}`}>
          Duplicate risk acknowledged by {attempt.acknowledgment.by}, {formatSavedAt(attempt.acknowledgment.at)}.
        </p>
      )}
      {attempt.canPrepareResend ? <PrepareResendForm customerId={customerId} invoiceId={invoiceId} attemptId={attempt.id} /> : null}
    </div>
  );
}

function Package({ customerId, invoiceId, item, withdrawn }: { customerId: string; invoiceId: string; item: StaffPackage; withdrawn: boolean }) {
  const state = PACKAGE_STATES[item.state];
  const withdrawable = item.approval !== null && item.withdrawal === null;
  // Send again only for a person's outstanding failed notice on a package still awaiting approval, to an active
  // approver: the reader decides (resend), and the send checks again.
  const retry = item.notices.filter((notice) => notice.resend);
  // A resend package sends once: after a send of it was refused, the database refuses another (one resend only).
  const sendable = item.state === "approved" && !item.waitingForChecks && !item.hold && !item.recipientBounced && !resendUsed(item);
  // Every uncertain send keeps its confirmation form, even once another send confirmed the dispute.
  const uncertain = item.attempts.filter((attempt) => attempt.state === "outcome_unknown");
  return (
    <li>
      <strong>
        {item.reference} <StatusPill tone={state.tone}>{state.label}</StatusPill>
        {item.late === null ? null : (
          <>
            {" "}
            <StatusPill tone="warn">Late request</StatusPill>
          </>
        )}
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
          ...(item.late === null
            ? []
            : [
                { label: "Last day from", value: LATE_SOURCES[item.deadline.source ?? ""] ?? "Another source" },
                { label: "Why it is worth sending (staff only)", value: <span className={styles.wrap}>{item.late.reason}</span> },
                ...(item.late.noInvoiceDateCheck === null ? [] : [{ label: "No invoice date, checked by (staff only)", value: <span className={styles.wrap}>{item.late.noInvoiceDateCheck}</span> }]),
              ]),
          ...(item.late === null && item.deadline.kind === "carrier_open" ? [{ label: "Last day from", value: LATE_SOURCES[item.deadline.source ?? ""] ?? "The carrier" }] : []),
          ...(item.noDeadlineReason === null ? [] : [{ label: "Why the earlier last day was wrong (staff only)", value: <span className={styles.wrap}>{item.noDeadlineReason}</span> }]),
          ...(item.deadline.note === null ? [] : [{ label: item.late === null ? "Deadline sources" : "Source details (staff only)", value: <span className={styles.wrap}>{item.deadline.note}</span> }]),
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
        {item.unfinishedNotices.map((tried) => (
          <li key={tried.id}>
            Approval notice to {tried.email}: {recipientText(tried.status, null)}, {formatSavedAt(tried.at)}
          </li>
        ))}
        {item.unnotified.map((person) => (
          <li key={`unnotified-${person.portalUserId}`}>Approval notice to {person.email}: not sent yet</li>
        ))}
        {item.attempts.map((attempt) => (
          <li key={attempt.id}>{attemptLine(attempt)}</li>
        ))}
        {item.attempts.flatMap((attempt) =>
          attempt.evidence.map((found) => (
            <li key={`${attempt.id}-${found.at}`}>
              Confirmed by {found.by}, {formatSavedAt(found.at)}: {BASES[found.basis] ?? found.basis}, found in {found.foundIn === "bcc_copy" ? "the audits@ copy" : "the carrier's email"}
              {found.note === null ? "." : `. ${found.note}${/[.!?]$/.test(found.note) ? "" : "."}`}
            </li>
          )),
        )}
      </ul>
      {sendable ? <SendForm customerId={customerId} invoiceId={invoiceId} packageId={item.id} recipient={item.recipientEmail} /> : null}
      {uncertain.map((attempt) => (
        <UncertainPanel key={attempt.id} customerId={customerId} invoiceId={invoiceId} item={item} attempt={attempt} withdrawn={withdrawn} />
      ))}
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
      {item.unfinishedNotices
        .filter((tried) => tried.canSend)
        .map((tried) => (
          <ResendNoticeForm key={tried.id} customerId={customerId} invoiceId={invoiceId} packageId={item.id} portalUserId={tried.portalUserId} label={`Retry notice to ${tried.email}`} />
        ))}
      {withdrawable ? <WithdrawalForm customerId={customerId} invoiceId={invoiceId} packageId={item.id} /> : null}
      <PackageCorrespondence customerId={customerId} invoiceId={invoiceId} item={item} />
    </li>
  );
}

/** What recipientOptions allows, with what staff need to tell the choices apart. */
export function recipientChoices(preview: DraftPreview): RecipientChoice[] {
  const contact = preview.version?.contact;
  if (contact === undefined || preview.recipientOptions === null) return [];
  const onFile = [...(contact.chosen === null ? [] : [contact.chosen]), ...contact.others];
  return preview.recipientOptions.options.flatMap((option): RecipientChoice[] => {
    if (option.kind === "invoice_address") return [{ value: `invoice:${option.email}`, label: option.email, note: "Address on the invoice" }];
    const item = onFile.find((found) => found.id === option.contactId);
    if (item === undefined) return [];
    return [{ value: `contact:${item.id ?? ""}`, label: item.destination, note: `Dispute contact on file · ${candidateLimits(item)}${item.scopeNote === null ? "" : ` · ${item.scopeNote}`}` }];
  });
}

/** What a bounce means for the draft's recipient, and the steps that work. Null when none of its addresses is blocked. */
function BouncedRecipient({ preview }: { preview: DraftPreview }) {
  const options = preview.recipientOptions;
  const contact = preview.version?.contact;
  if (options === null || contact === undefined) return null;
  const contacts = <a href={`/customers/${preview.customerId}/dispute-contacts`}>Dispute contacts</a>;
  const blocked = contact.invoiceEmails.filter((email) => preview.packages.blockedAddresses.includes(email.toLowerCase()));
  if (options.afterBounce) {
    return (
      <p className={styles.text}>
        <strong>
          {blocked.length === 1 ? "The address printed on the invoice bounced" : "Every address the invoice gives bounced"}: {blocked.join(", ")}.
        </strong>{" "}
        {options.options.length > 0 ? (
          "Choose a dispute contact on file for this carrier below. If the printed address works after all, verify it on its latest bounce instead."
        ) : (
          <>
            No dispute contact on file fits this invoice. Add and verify one on {contacts}, wait for the draft to be written again, then choose it here. If the printed address works after all, verify it on its latest bounce
            instead.
          </>
        )}
      </p>
    );
  }
  if (options.mode === "invoice_addresses" && blocked.length > 0) {
    return <p className={styles.text}>An email to {blocked.join(", ")} bounced. Choose one of the invoice&apos;s other addresses.</p>;
  }
  if (options.mode === "none" && options.blockedRecipient !== null) {
    return (
      <p className={styles.text}>
        <strong>The dispute contact on file bounced: {options.blockedRecipient}.</strong> Correct it on {contacts} and wait for the draft to be written again, or verify the address on its latest bounce.
      </p>
    );
  }
  return null;
}

/**
 * Customer approval (D3a-2). Staff choose the recipient when the draft needs a person to, prepare the exact
 * email with frozen attachment copies, and see what the customer did. Staff cannot approve. Sending (D3a-3): an
 * approved package is sent once through SES; an uncertain send is settled from the audits@ copy.
 */
/** What staff need to know before they prepare or send. Nothing here is a block, and none of it is in the email. */
function BeforePrepare({ preview }: { preview: DraftPreview }) {
  // Dropped and already sent findings are settled: leaving them out is not a choice made here.
  const leftOut = preview.excluded.filter((item) => item.reason !== "status_dropped" && item.reason !== "already_sent");
  const printed = preview.version?.findings.some((item) => item.printedFreeTime) === true;
  return (
    <>
      {leftOut.length === 0 ? null : (
        <div className={styles.pad}>
          <Notice tone="warn" title={leftOut.length === 1 ? "1 finding is left out of this email." : `${leftOut.length} findings are left out of this email.`}>
            Only one initial dispute can be sent per invoice, so a finding left out now can&apos;t be sent on its own later.
            <ul className={styles.rows}>
              {leftOut.map((item) => (
                <li key={item.findingId}>
                  <a href={`/customers/${preview.customerId}/findings/${item.findingId}`}>
                    {item.rule} · {amountText(item.amount, item.currency)}
                  </a>{" "}
                  <span>
                    {excludedText(item.reason)}
                    {item.problem === null ? "" : ` ${item.problem}`}
                  </span>
                </li>
              ))}
            </ul>
          </Notice>
        </div>
      )}
      {printed ? (
        <div className={styles.pad}>
          <Notice tone="info" title={PRINTED_REMINDER} />
        </div>
      ) : null}
    </>
  );
}

/** The invoice's own words on when to dispute, or null when none are on file. */
function printedTimeFrame(deadline: PreviewDeadline): string | null {
  if (deadline.state === "printed") return `"${deadline.text ?? ""}"`;
  return deadline.state === "conflicting" ? deadline.values.map((value) => `"${value}"`).join(" and ") : null;
}

export function DisputePackagesSection({ preview, current }: { preview: DraftPreview; current: boolean }) {
  const { customerId, invoiceId, version, packages, prepareProblems } = preview;
  const open = packages.packages.find((item) => item.state === "awaiting_approval" || item.state === "approved" || item.state === "on_hold");
  const recipient = preview.state?.recipient ?? null;
  const selection = packages.selection !== null && version !== null && packages.selection.draftVersionId === version.id ? packages.selection : null;
  const options = preview.recipientOptions;
  const toChoose = options !== null && options.mode !== "none";
  // A choice made before a bounce, or before an address was verified, may no longer be allowed. The database checks again.
  const chosenFits = selection !== null && options !== null && options.options.some((option) => option.email === selection.email.toLowerCase() && option.contactId === selection.contactId);
  const recipientReady = toChoose ? chosenFits : recipient?.kind !== "missing" && options?.blockedRecipient === null;
  const related = (version?.attachments ?? []).filter((item) => item.role === "related_invoice").map((item) => ({ documentId: item.documentId, invoiceNumber: item.invoiceNumber }));
  const afterDecline = packages.packages[0]?.state === "declined";
  const sendStarted = packages.packages.some((item) => SEND_STARTED.has(item.state));
  // The billed party matters until the dispute is sent, an open package included: the send gate refuses it. The
  // firm profile matters only for a package not made yet: a prepared one keeps its own signature.
  // Withdrawn after a send started: the database refuses any package, even once that send was refused.
  const withdrawn = packages.packages.some((item) => item.withdrawal?.afterSendStarted === true);
  // An open package whose address bounced can never be sent as it is, so preparing again replaces it.
  const replaces = open?.recipientBounced === true ? open : undefined;
  const preparable = open === undefined || replaces !== undefined;
  const problems = sendStarted || withdrawn || version === null ? [] : [prepareProblems.billedParty, preparable ? prepareProblems.sender : null].filter((item) => item !== null);
  return (
    <ListPanel title="Customer approval" side={`${packages.packages.length} ${packages.packages.length === 1 ? "package" : "packages"}`} className={styles.below}>
      <p className={`${styles.text} ${styles.mute}`}>
        A package is the exact email, with copies of its attachments, that an approver named in the customer&apos;s authorization approves in the portal. Once approved, staff send it to the carrier from here, once.
      </p>
      {current && version !== null && !sendStarted && !withdrawn ? <BouncedRecipient preview={preview} /> : null}
      {current && version !== null && !sendStarted && !withdrawn && toChoose && options.options.length > 0 ? (
        <div className={styles.pad}>
          {selection === null ? null : (
            <p className={styles.text}>
              Chosen: {selection.email} by {selection.by}, {formatSavedAt(selection.at)}. {selection.reason}
              {chosenFits ? null : <strong> This choice can no longer be used. Choose again.</strong>}
            </p>
          )}
          <RecipientForm customerId={customerId} invoiceId={invoiceId} versionId={version.id} choices={recipientChoices(preview)} replaces={packages.selection?.id ?? null} />
        </div>
      ) : null}
      {current && version !== null && !sendStarted && !withdrawn && toChoose && options.options.length === 0 && !options.afterBounce ? (
        <p className={styles.text}>No dispute contact on file fits this invoice&apos;s charges. Add and verify one on Dispute contacts, then choose it here.</p>
      ) : null}
      {current && version !== null && recipient?.kind === "missing" ? (
        <p className={styles.text}>No dispute contact on file fits this invoice. Add and verify one on Dispute contacts before preparing a package.</p>
      ) : null}
      {current && version !== null && !sendStarted && !withdrawn ? <BeforePrepare preview={preview} /> : null}
      {problems.map((problem) => (
        <div key={problem} className={styles.pad}>
          <Notice tone="warn" title={problem} />
        </div>
      ))}
      {current && version !== null && preparable && !sendStarted && !withdrawn && problems.length === 0 && recipientReady ? (
        <div className={styles.pad}>
          {replaces === undefined ? null : (
            <p className={styles.text}>
              <strong>An email to {replaces.recipientEmail} bounced.</strong> Preparing again ends package {replaces.reference} and asks the customer to approve the email to {toChoose ? selection?.email : version.contact.recipientEmail}.
            </p>
          )}
          <PrepareForm customerId={customerId} invoiceId={invoiceId} versionId={version.id} related={related} afterDecline={afterDecline} printedTimeFrame={printedTimeFrame(version.deadline)} invoiceUndated={packages.invoiceUndated} earlierLastDay={packages.earlierLastDay} />
        </div>
      ) : null}
      {!current && !sendStarted ? <p className={styles.text}>A package can be prepared only from a current draft.</p> : null}
      {packages.packages.length === 0 ? null : <FollowUp customerId={customerId} invoiceId={invoiceId} followUp={packages.followUp} />}
      <ul className={styles.rows}>
        {packages.packages.map((item) => (
          <Package key={item.id} customerId={customerId} invoiceId={invoiceId} item={item} withdrawn={withdrawn} />
        ))}
      </ul>
    </ListPanel>
  );
}
