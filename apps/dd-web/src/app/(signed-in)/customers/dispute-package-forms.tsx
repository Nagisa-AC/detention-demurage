"use client";

import { Button, Field, Notice } from "ui";
import { useKeptForm } from "../kept-form";
import {
  preparePackageAction,
  recordWithdrawalAction,
  resendNoticeAction,
  selectRecipientAction,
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
  { value: "conflicting_resolved", label: "Sources disagree, resolved" },
  { value: "no_deadline_found", label: "No deadline found" },
  { value: "missed", label: "Passed" },
] as const;

/** Prepares the exact email for the customer's approval. Nothing goes to the carrier. */
export function PrepareForm({
  customerId,
  invoiceId,
  versionId,
  related,
  afterDecline,
}: {
  customerId: string;
  invoiceId: string;
  versionId: string;
  related: { documentId: string; invoiceNumber: string }[];
  afterDecline: boolean;
}) {
  const [state, form, pending] = useKeptForm(preparePackageAction, initial, done);
  return (
    <form className={styles.form} {...form}>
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
      <Field kind="select" label="Dispute deadline" name="deadlineKind" required options={DEADLINES} />
      <Field kind="text" type="date" label="Last day to dispute" name="lastDay" hint="For a printed or resolved deadline." />
      <Field
        kind="text"
        label="Carrier's time zone (optional)"
        name="timeZone"
        autoComplete="off"
        hint="Only if the carrier states one, such as America/Los_Angeles. Without it, the cutoff is the start of the last day in New York."
      />
      <Field kind="text" label="Deadline sources" name="deadlineNote" autoComplete="off" hint="Required unless the deadline is printed: which sources you checked and what you followed." />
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
          Prepare for customer approval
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
