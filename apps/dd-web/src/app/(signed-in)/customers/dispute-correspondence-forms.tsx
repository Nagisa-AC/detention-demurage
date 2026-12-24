"use client";

import type { FormEvent } from "react";
import { formatDeadlineDay } from "portal/dispute-deadline";
import { Button, Field, Notice } from "ui";
import { useKeptForm } from "../kept-form";
import styles from "./dispute-contacts.module.css";
import {
  addNoticeRecipientAction,
  finishFollowUpAction,
  resolveBounceAction,
  resolveNoticeAction,
  sendUpdateNoticeAction,
  setFollowUpAction,
  type PackageFormState,
} from "./dispute-package-actions";
import { useFileUpload, type UploadKind } from "./use-file-upload";

const initial: PackageFormState = { message: "" };
const done = (state: PackageFormState) => state.ok === true;

const SAVED_EMAIL: UploadKind = {
  purpose: "correspondence",
  types: ["message/rfc822"],
  confirmPath: "/api/dispute-correspondence/confirm",
  choose: "Choose the saved email (.eml).",
  done: "Recorded.",
};

const KINDS = [
  { value: "", label: "Choose" },
  { value: "carrier_reply", label: "Carrier's reply" },
  { value: "bounce", label: "Bounce: the email was not delivered" },
  { value: "delivery_delay", label: "Delivery delayed" },
  { value: "documents_requested", label: "Carrier asks for documents" },
  { value: "auto_reply", label: "Automatic reply" },
  { value: "other", label: "Something else" },
] as const;

function FormStatus({ state }: { state: PackageFormState }) {
  if (state.message === "") return null;
  return <Notice tone={state.ok === true ? "success" : "error"} role="status" title={state.message} />;
}

type Dispute = { customerId: string; invoiceId: string };

function Ids({ customerId, invoiceId }: Dispute) {
  return (
    <>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
    </>
  );
}

/** Records an email that came back about a sent dispute, with the saved email as evidence. */
export function RecordCorrespondenceForm({ customerId, packageId, sends }: { customerId: string; packageId: string; sends: readonly { id: string; label: string }[] }) {
  const upload = useFileUpload();
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const value = (name: string) => {
      const found = data.get(name);
      return typeof found === "string" ? found : "";
    };
    await upload.run(form, SAVED_EMAIL, {
      customerId,
      packageId,
      attemptId: value("attemptId"),
      kind: value("kind"),
      receivedOn: value("receivedOn"),
      from: value("from"),
      subject: value("subject"),
      summary: value("summary"),
      customerUpdate: value("customerUpdate"),
      customerAction: value("customerAction"),
      customerDueOn: value("customerDueOn"),
      second: value("second") === "on",
    });
  }
  const recorded = upload.refused?.duplicate as { kind: string; receivedOn: string; subject: string; summary: string; by: string } | undefined;
  const id = (name: string) => `${name}-${packageId}`;
  return (
    <form className={styles.form} onSubmit={onSubmit}>
      <div className="fld">
        <label htmlFor={id("email-file")}>Saved email (.eml)</label>
        <input id={id("email-file")} name="file" type="file" accept=".eml,message/rfc822" onChange={upload.forget} />
        <p className="help">In Gmail: open the email in audits@, then More, Download message.</p>
      </div>
      <Field kind="select" label="What came back" name="kind" required options={KINDS} />
      <Field
        kind="select"
        label="Which send"
        name="attemptId"
        options={[{ value: "", label: "Not sure" }, ...sends.map((send) => ({ value: send.id, label: send.label }))]}
        hint="Required for a bounce."
      />
      <Field kind="text" type="date" label="Arrived on" name="receivedOn" required />
      <Field kind="text" label="From" name="from" required autoComplete="off" />
      <Field kind="text" label="Subject" name="subject" required autoComplete="off" />
      <div className="fld">
        <label htmlFor={id("summary")}>What it says (staff only)</label>
        <textarea id={id("summary")} name="summary" rows={3} maxLength={2000} required />
      </div>
      <p className={styles.note}>
        Optional: tell the customer. Their approvers get an email with a link and read this on the dispute&apos;s portal page. They never see the fields above or the saved email.
      </p>
      <div className="fld">
        <label htmlFor={id("customer-update")}>Update for the customer</label>
        <textarea id={id("customer-update")} name="customerUpdate" rows={3} maxLength={1000} />
      </div>
      <Field kind="text" label="What we need from them" name="customerAction" autoComplete="off" maxLength={500} />
      <Field kind="text" type="date" label="Due by" name="customerDueOn" hint="Only with something we need from them." />
      {upload.message === "" ? null : <Notice tone={upload.done ? "success" : "info"} role="status" title={upload.message} />}
      {recorded === undefined ? null : (
        <>
          <p className={styles.note}>
            On file: {KINDS.find((item) => item.value === recorded.kind)?.label ?? recorded.kind}, arrived {formatDeadlineDay(recorded.receivedOn)}, recorded by {recorded.by}. {recorded.subject}:{" "}
            {recorded.summary}
          </p>
          <Field kind="checkbox" label="Record it a second time with these details. Both stay in the history, and a customer update is sent for each." name="second" />
        </>
      )}
      <div className={styles.actions}>
        <Button type="submit" variant="primary" disabled={upload.busy}>
          {upload.busy ? "Recording…" : "Record email"}
        </Button>
      </div>
    </form>
  );
}

/** One of the two facts about a bounce: the address works after all, or the dispute was handled another way. */
export function BounceForm({ kind, correspondenceId, ...ids }: Dispute & { kind: "address_verified" | "dispute_handled"; correspondenceId: string }) {
  const [state, form, pending] = useKeptForm(resolveBounceAction, initial, done);
  const verified = kind === "address_verified";
  return (
    <form className={styles.form} {...form}>
      <Ids {...ids} />
      <input type="hidden" name="correspondenceId" value={correspondenceId} />
      <input type="hidden" name="kind" value={kind} />
      <Field
        kind="text"
        label={verified ? "How you checked the address works" : "How the dispute was handled"}
        name="note"
        required
        autoComplete="off"
        maxLength={1000}
        hint={verified ? "This lets Tidemark email the address again. A reply from the carrier alone does not." : "This takes the bounce off Follow-ups due."}
      />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          {verified ? "Mark address verified" : "Mark dispute handled"}
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

export function FollowUpForm({ replaces, ...ids }: Dispute & { replaces: string | null }) {
  const [state, form, pending] = useKeptForm(setFollowUpAction, initial, done);
  return (
    <form className={styles.form} {...form}>
      <Ids {...ids} />
      <input type="hidden" name="replaces" value={replaces ?? ""} />
      <Field kind="text" type="date" label="Follow up on" name="followUpOn" required />
      <Field kind="text" label="What to do" name="action" required autoComplete="off" maxLength={500} />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          Set follow-up
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}

export function FollowUpDoneForm({ actionId, ...ids }: Dispute & { actionId: string }) {
  const [state, form, pending] = useKeptForm(finishFollowUpAction, initial, done);
  return (
    <form {...form}>
      <Ids {...ids} />
      <input type="hidden" name="actionId" value={actionId} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Done
      </Button>
      <FormStatus state={state} />
    </form>
  );
}

/** Tells one person a customer update is for, and nobody else. */
export function UpdateNoticeForm({ correspondenceId, recipientId, label, ...ids }: Dispute & { correspondenceId: string; recipientId: string; label: string }) {
  const [state, form, pending] = useKeptForm(sendUpdateNoticeAction, initial, done);
  return (
    <form {...form}>
      <Ids {...ids} />
      <input type="hidden" name="correspondenceId" value={correspondenceId} />
      <input type="hidden" name="recipientId" value={recipientId} />
      <Button type="submit" variant="secondary" disabled={pending}>
        {label}
      </Button>
      <FormStatus state={state} />
    </form>
  );
}

/** Nobody the update was for could be told: staff may tell an approver who is active now. */
export function AddNoticeRecipientForm({ correspondenceId, portalUserId, email, ...ids }: Dispute & { correspondenceId: string; portalUserId: string; email: string }) {
  const [state, form, pending] = useKeptForm(addNoticeRecipientAction, initial, done);
  return (
    <form {...form}>
      <Ids {...ids} />
      <input type="hidden" name="correspondenceId" value={correspondenceId} />
      <input type="hidden" name="portalUserId" value={portalUserId} />
      <Button type="submit" variant="secondary" disabled={pending}>
        Send this update to {email}
      </Button>
      <FormStatus state={state} />
    </form>
  );
}

/** Closes one notice by hand: a recipient of a customer update, or a failed approval notice. */
export function ResolveNoticeForm({ recipientId = "", noticeId = "", claimId = "", ...ids }: Dispute & { recipientId?: string; noticeId?: string; claimId?: string }) {
  const [state, form, pending] = useKeptForm(resolveNoticeAction, initial, done);
  return (
    <form className={styles.form} {...form}>
      <Ids {...ids} />
      <input type="hidden" name="recipientId" value={recipientId} />
      <input type="hidden" name="noticeId" value={noticeId} />
      <input type="hidden" name="claimId" value={claimId} />
      <Field kind="text" label="How the customer was told" name="note" required autoComplete="off" maxLength={500} hint="Or why the notice no longer matters." />
      <div className={styles.actions}>
        <Button type="submit" variant="secondary" disabled={pending}>
          Resolve
        </Button>
      </div>
      <FormStatus state={state} />
    </form>
  );
}
