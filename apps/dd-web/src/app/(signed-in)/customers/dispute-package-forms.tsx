"use client";

import { useState } from "react";
import { formatDeadlineDay } from "portal/dispute-deadline";
import { Button, Field, Notice } from "ui";
import { useKeptForm } from "../kept-form";
import {
  acknowledgeResendAction,
  preparePackageAction,
  prepareResendAction,
  recordWithdrawalAction,
  resendNoticeAction,
  selectRecipientAction,
  sendPackageAction,
  settleSendAction,
  type PackageFormState,
} from "./dispute-package-actions";
import styles from "./dispute-contacts.module.css";

const initial: PackageFormState = { message: "" };
const done = (state: PackageFormState) => state.ok === true;

function FormStatus({ state }: { state: PackageFormState }) {
  if (state.message === "") return null;
  return <Notice tone={state.ok === true ? "success" : "error"} role="status" title={state.message} />;
}

export type RecipientChoice = { value: string; label: string; note: string };

/** Staff choose the recipient when the draft needs a person to. The database refuses a choice that does not fit. */
export function RecipientForm({
  customerId,
  invoiceId,
  versionId,
  choices,
  replaces,
}: {
  customerId: string;
  invoiceId: string;
  versionId: string;
  choices: RecipientChoice[];
  replaces: string | null;
}) {
  const [state, form, pending] = useKeptForm(selectRecipientAction, initial, done);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="versionId" value={versionId} />
      <input type="hidden" name="replaces" value={replaces ?? ""} />
      <fieldset className={styles.picker}>
        <legend>Recipient</legend>
        {choices.map((choice) => (
          <label key={choice.value} className={styles.option}>
            <input type="radio" name="choice" value={choice.value} required />
            <span>
              <span className={styles.optionLabel}>{choice.label}</span>
              {choice.note === "" ? null : <span className={styles.optionNote}>{choice.note}</span>}
            </span>
          </label>
        ))}
      </fieldset>
      <Field kind="text" label="Why this recipient" name="reason" required autoComplete="off" hint="Such as the carrier's dispute instructions you followed." />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          {replaces === null ? "Save recipient" : "Choose again"}
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

const DEADLINES = [
  { value: "", label: "Choose" },
  { value: "printed_open", label: "Printed on the invoice, still open" },
  { value: "carrier_open", label: "From the carrier's terms or the carrier, still open" },
  { value: "conflicting_resolved", label: "Sources disagree, resolved" },
  { value: "no_deadline_found", label: "No deadline found" },
  { value: "late_request", label: "Passed: prepare a late request" },
] as const;

const LATE_SOURCES = [
  { value: "", label: "Choose" },
  { value: "invoice", label: "Printed on the invoice" },
  { value: "carrier_terms", label: "The carrier's tariff or terms" },
  { value: "carrier_told_us", label: "The carrier told us" },
  { value: "other", label: "Another source" },
] as const;

const OPEN_SOURCES = LATE_SOURCES.filter((item) => item.value === "" || item.value === "carrier_terms" || item.value === "carrier_told_us");

/**
 * Prepares the exact email for the customer's approval. Nothing goes to the carrier. The fields follow the deadline
 * chosen: a passed deadline asks for the facts of a late request, and "No deadline found" has no last day to enter.
 * Every deadline field is emptied when staff choose another type, so nothing typed for one type is sent with another.
 * The database checks every rule again.
 */
export function PrepareForm({
  customerId,
  invoiceId,
  versionId,
  related,
  afterDecline,
  printedTimeFrame,
  invoiceUndated,
  earlierLastDay,
}: {
  customerId: string;
  invoiceId: string;
  versionId: string;
  /** The time frame for disputes as the invoice prints it. Null when none is on file. */
  printedTimeFrame: string | null;
  invoiceUndated: boolean;
  /** The last day an earlier package of this invoice recorded, as an ISO day. Null when none did. */
  earlierLastDay: string | null;
  related: { documentId: string; invoiceNumber: string }[];
  afterDecline: boolean;
}) {
  const [state, form, pending] = useKeptForm(preparePackageAction, initial, done);
  const [kind, setKind] = useState("");
  const late = kind === "late_request";
  const fromCarrier = kind === "carrier_open";
  const none = kind === "no_deadline_found";
  return (
    <form className={styles.form} {...form} onReset={() => setKind("")}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="versionId" value={versionId} />
      {related.length === 0 ? null : (
        <fieldset className={styles.plain}>
          <legend className={styles.note}>Related invoices to attach (each may show the carrier other charges)</legend>
          {related.map((item) => (
            <label key={item.documentId} className={styles.note}>
              <input type="checkbox" name="related" value={item.documentId} /> Invoice {item.invoiceNumber}
            </label>
          ))}
        </fieldset>
      )}
      <Field
        kind="select"
        label="Dispute deadline"
        name="deadlineKind"
        required
        options={printedTimeFrame === null ? DEADLINES.filter((item) => item.value !== "printed_open") : DEADLINES}
        onChange={(event) => setKind(event.currentTarget.value)}
      />
      {/* Keyed by the type: choosing another type mounts new, empty fields. */}
      <div key={kind} style={{ display: "contents" }}>
        {late ? (
          <Notice tone="warn" title="This prepares a late request.">
            The email says the time frame has passed. The customer sees that the carrier may refuse it, and approves it as a late request.
          </Notice>
        ) : null}
        {none && printedTimeFrame !== null ? (
          <Field
            kind="checkbox"
            name="printedGivesNoDay"
            value="yes"
            required
            label="The time frame printed on the invoice does not give a last day."
            hint={`The invoice prints: ${printedTimeFrame}. If the deadline has passed, choose Passed.`}
          />
        ) : null}
        {none && earlierLastDay !== null ? (
          <Field
            kind="text"
            label={`Why ${formatDeadlineDay(earlierLastDay)} was wrong`}
            name="earlierDayReason"
            required
            autoComplete="off"
            hint="An earlier package for this invoice recorded that day as the last day to dispute. Staff only."
          />
        ) : null}
        {none ? null : (
          <Field
            kind="text"
            type="date"
            label="Last day to dispute"
            name="lastDay"
            required={late || fromCarrier}
            hint={late ? "The real last day, already passed." : "For a printed or resolved deadline."}
          />
        )}
        {late ? <Field kind="select" label="Where the last day comes from" name="lateSource" required options={printedTimeFrame === null ? LATE_SOURCES.filter((item) => item.value !== "invoice") : LATE_SOURCES} /> : null}
        {fromCarrier ? <Field kind="select" label="Where the last day comes from" name="openSource" required options={OPEN_SOURCES} /> : null}
        {none ? null : (
          <Field
            kind="text"
            label="Carrier's time zone (optional)"
            name="timeZone"
            autoComplete="off"
            hint={
              late
                ? "Only if the carrier states one, such as America/Los_Angeles. Without it, a late request waits until the last day has ended everywhere."
                : "Only if the carrier states one, such as America/Los_Angeles. Without it, the cutoff is the start of the last day in New York."
            }
          />
        )}
        <Field
          kind="text"
          label={late || fromCarrier ? "Source details" : "Deadline sources"}
          name="deadlineNote"
          autoComplete="off"
          required={late || fromCarrier}
          hint={
            late || fromCarrier
              ? "What the source says and where you found it. Staff only."
              : "Required unless the deadline is printed: which sources you checked and what you followed."
          }
        />
        {late ? <Field kind="text" label="Why it is worth sending" name="lateReason" required autoComplete="off" hint="Staff only. The customer and the carrier never see it." /> : null}
        {late && invoiceUndated ? (
          <>
            <Field kind="checkbox" name="noInvoiceDate" value="yes" required label="This invoice has no date, so I checked another way that the dispute window has passed" />
            <Field kind="text" label="How you checked" name="noInvoiceDateCheck" required autoComplete="off" hint="Staff only." />
          </>
        ) : null}
      </div>
      <Field
        kind="text"
        label={afterDecline ? "Why a new package is right" : "Note (optional)"}
        name="note"
        autoComplete="off"
        required={afterDecline}
        {...(afterDecline ? { hint: "The customer declined the last package." } : {})}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          {late ? "Prepare late request for approval" : "Prepare for customer approval"}
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

export function WithdrawalForm({ customerId, invoiceId, packageId }: { customerId: string; invoiceId: string; packageId: string }) {
  const [state, form, pending] = useKeptForm(recordWithdrawalAction, initial, done);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="packageId" value={packageId} />
      <Field kind="text" label="Customer's instruction" name="instructionRef" required autoComplete="off" hint="Where the customer asked to withdraw, such as the email's date and sender." />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          Record withdrawal
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

export function ResendNoticeForm({
  customerId,
  invoiceId,
  packageId,
  portalUserId,
  label = "Send again",
}: {
  customerId: string;
  invoiceId: string;
  packageId: string;
  portalUserId: string;
  label?: string;
}) {
  const [state, form, pending] = useKeptForm(resendNoticeAction, initial, done);
  return (
    <form {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="packageId" value={packageId} />
      <input type="hidden" name="portalUserId" value={portalUserId} />
      <Button type="submit" variant="secondary" disabled={pending}>
        {label}
      </Button>
      <FormStatus state={state} />
    </form>
  );
}

/**
 * Sends an approved package to the carrier (D3a-3). The box names the recipient; the database runs every check
 * again under its locks, and SES is called once.
 */
export function SendForm({ customerId, invoiceId, packageId, recipient }: { customerId: string; invoiceId: string; packageId: string; recipient: string }) {
  const [state, form, pending] = useKeptForm(sendPackageAction, initial, done);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="packageId" value={packageId} />
      <Field kind="checkbox" label={`Send this approved email to ${recipient} now`} name="confirmed" required />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          {pending ? "Sending…" : "Send to carrier"}
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

const BASES = [
  { value: "", label: "Choose" },
  { value: "message_id", label: "Its Message-ID matches this send" },
  { value: "only_attempt", label: "Its reference matches, and this is the only send" },
  { value: "subject", label: "Its subject shows which send (\"Resent: \" or not)" },
  { value: "reference_only", label: "Only the reference shows; it could be either send" },
] as const;

const FOUND_IN = [
  { value: "bcc_copy", label: "The copy in audits@" },
  { value: "carrier_email", label: "A carrier email that quotes it" },
] as const;

/** Staff found the email: record what ties it to this send. There is no "not sent". */
export function SettleForm({ customerId, invoiceId, attemptId, twoSends }: { customerId: string; invoiceId: string; attemptId: string; twoSends: boolean }) {
  const [state, form, pending] = useKeptForm(settleSendAction, initial, done);
  const bases = BASES.filter((item) => item.value === "" || item.value === "message_id" || (twoSends ? item.value !== "only_attempt" : item.value === "only_attempt"));
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="attemptId" value={attemptId} />
      <Field kind="select" label="Found in" name="foundIn" required options={FOUND_IN} />
      <Field kind="select" label="What ties it to this send" name="basis" required options={bases} />
      <Field kind="text" label="Message-ID header (if you can see it)" name="messageId" autoComplete="off" hint="Copy it from the message's headers, angle brackets included." />
      <Field kind="text" label="Note (optional)" name="note" autoComplete="off" />
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={pending}>
          Confirm it was sent
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

/** After 24 hours with no copy found: staff accept the duplicate risk before a resend can be prepared. */
export function AcknowledgeResendForm({ customerId, invoiceId, attemptId }: { customerId: string; invoiceId: string; attemptId: string }) {
  const [state, form, pending] = useKeptForm(acknowledgeResendAction, initial, done);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="attemptId" value={attemptId} />
      <Field
        kind="checkbox"
        label="This email may already have reached the carrier. Sending again may create a duplicate dispute."
        name="confirmed"
        required
      />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          Acknowledge the risk
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

export function PrepareResendForm({ customerId, invoiceId, attemptId }: { customerId: string; invoiceId: string; attemptId: string }) {
  const [state, form, pending] = useKeptForm(prepareResendAction, initial, done);
  return (
    <form className={styles.form} {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <input type="hidden" name="attemptId" value={attemptId} />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          Prepare a resend for customer approval
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}
