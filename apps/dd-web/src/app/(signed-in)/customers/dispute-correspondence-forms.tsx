"use client";

import { useRef, useState, type FormEvent } from "react";
import { formatDeadlineDay } from "portal/dispute-deadline";
import { Button, Field, Notice } from "ui";
import type { UpdatePreview, UpdateWording } from "../../../dispute-updates";
import { EML_READ_BYTES, readEml, type EmlFacts } from "../../../eml";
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
import { previewUpdateAction } from "./dispute-update-actions";
import { CustomerGroup, PREVIEW_STALE, PreviewPanel, StaffGroup, TextBox, formText, useReady, wordingOf, type Reviewed } from "./dispute-update-forms";
import updates from "./dispute-update.module.css";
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

type Filled = "from" | "subject" | "receivedOn";

/**
 * Records an email that came back about a sent dispute, with the saved email as evidence. Telling the customer is a
 * choice, and then a second step: the preview, which the confirmation sends back. Nothing leaves the browser before
 * the last button but the customer's three fields, for the preview.
 */
export function RecordCorrespondenceForm({ customerId, packageId, sends }: { customerId: string; packageId: string; sends: readonly { id: string; label: string }[] }) {
  const upload = useFileUpload();
  const [tell, setTell] = useState(false);
  const ready = useReady();
  const [reviewed, setReviewed] = useState<Reviewed<UpdateWording> | null>(null);
  /** Counts every change to the customer's fields and the box, so a preview asked for before one is dropped. */
  const edits = useRef(0);
  const [previewing, setPreviewing] = useState(false);
  const [problem, setProblem] = useState("");
  const [failure, setFailure] = useState(false);
  const [bounce, setBounce] = useState(false);
  /** Set at once, so a second click before the page shows the first is dropped. */
  const working = useRef(false);
  /** What the last file filled in. A field that holds anything else was typed by staff. */
  const filled = useRef<Partial<Record<Filled, string>>>({});
  const file = useRef(0);

  async function onFile(input: HTMLInputElement) {
    upload.forget();
    const form = input.form;
    const chosen = input.files?.[0];
    const turn = (file.current += 1);
    let facts: EmlFacts = { from: null, subject: null, receivedOn: null, deliveryFailure: false };
    try {
      if (chosen !== undefined) facts = readEml(new Uint8Array(await chosen.slice(0, EML_READ_BYTES).arrayBuffer()));
    } catch {
      // Unreadable: staff type the fields.
    }
    // Another file was chosen while this one was read.
    if (form === null || turn !== file.current) return;
    for (const name of ["from", "subject", "receivedOn"] as const) {
      const field = form.elements.namedItem(name);
      if (!(field instanceof HTMLInputElement) || (field.value !== "" && field.value !== filled.current[name])) continue;
      field.value = facts[name] ?? "";
      filled.current[name] = field.value;
    }
    setFailure(facts.deliveryFailure);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working.current) return;
    working.current = true;
    try {
      await submit(event.currentTarget);
    } finally {
      working.current = false;
    }
  }

  function changed() {
    edits.current += 1;
    setReviewed(null);
  }

  async function submit(form: HTMLFormElement) {
    const value = (name: string) => formText(form, name);
    setProblem("");
    if (tell && reviewed === null) {
      const wording = wordingOf(form);
      const turn = edits.current;
      setPreviewing(true);
      try {
        const built = await previewUpdateAction({ customerId, packageId, correspondenceId: "", version: 0, kind: "recorded", wording, notify: true });
        if (turn !== edits.current) setProblem(PREVIEW_STALE);
        else if (built.ok) setReviewed({ asked: wording, preview: built.preview });
        else setProblem(built.message);
      } catch {
        setProblem("The preview could not be built. Try again.");
      } finally {
        setPreviewing(false);
      }
      return;
    }
    const answer = await upload.run(form, SAVED_EMAIL, {
      customerId,
      packageId,
      attemptId: value("attemptId"),
      kind: value("kind"),
      receivedOn: value("receivedOn"),
      from: value("from"),
      subject: value("subject"),
      summary: value("summary"),
      tellCustomer: reviewed !== null,
      ...(reviewed === null
        ? {}
        : { customerUpdate: reviewed.asked.update, customerAction: reviewed.asked.action, customerDueOn: reviewed.asked.dueOn, confirmation: reviewed.preview.token }),
      second: value("second") === "on",
    });
    const again = answer?.preview as UpdatePreview | undefined;
    setReviewed(reviewed === null || again === undefined ? null : { asked: reviewed.asked, preview: again });
    if (answer?.accepted === true) {
      setTell(false);
      setFailure(false);
      setBounce(false);
      filled.current = {};
    }
  }

  const busy = upload.busy || previewing;
  const recorded = upload.refused?.duplicate as { kind: string; receivedOn: string; subject: string; summary: string; by: string } | undefined;
  const id = (name: string) => `${name}-${packageId}`;
  return (
    <form className={updates.form} method="post" onSubmit={onSubmit}>
      <div className={updates.step} hidden={reviewed !== null}>
        <StaffGroup>
          <div className={`${updates.field} ${updates.wide}`}>
            <label htmlFor={id("email-file")}>Saved email (.eml)</label>
            <input id={id("email-file")} name="file" type="file" accept=".eml,message/rfc822" aria-describedby={id("email-help")} onChange={(event) => void onFile(event.currentTarget)} />
            <p className={updates.hint} id={id("email-help")}>
              In Gmail: open the email in audits@, then More, Download message. From, Subject and the arrival day are read from it. Check them.
            </p>
            {failure ? (
              <p className={updates.hint} role="status">
                <strong>This looks like a delivery failure report. If it is, choose &quot;Bounce&quot; and the send that bounced.</strong>
              </p>
            ) : null}
          </div>
          <Field kind="select" label="What came back" name="kind" required options={KINDS} onChange={(event) => setBounce(event.currentTarget.value === "bounce")} />
          <Field
            kind="select"
            label="Which send"
            name="attemptId"
            options={[{ value: "", label: "Not sure" }, ...sends.map((send) => ({ value: send.id, label: send.label }))]}
            hint="Required for a bounce."
          />
          <Field kind="text" label="From" name="from" required autoComplete="off" />
          <Field kind="text" type="date" label="Arrived on (New York)" name="receivedOn" required />
          <div className={updates.wide}>
            <Field kind="text" label="Subject" name="subject" required autoComplete="off" />
          </div>
          <TextBox id={id("summary")} label="What it says" name="summary" max={2000} required />
        </StaffGroup>
        <Field
          kind="checkbox"
          label="Also tell the customer"
          name="tellCustomer"
          checked={tell}
          onChange={(event) => {
            setTell(event.currentTarget.checked);
            changed();
            setProblem("");
          }}
        />
        {tell ? <CustomerGroup id={id("record")} onEdit={changed} /> : null}
        {recorded === undefined ? null : (
          <>
            <p className={updates.note}>
              On file: {KINDS.find((item) => item.value === recorded.kind)?.label ?? recorded.kind}, arrived {formatDeadlineDay(recorded.receivedOn)}, recorded by {recorded.by}. {recorded.subject}:{" "}
              {recorded.summary}
            </p>
            <p className={updates.note}>
              To change what the customer sees, use the update on that email instead.{bounce ? " A second bounce record blocks the address again and returns the dispute to Follow-ups due." : ""}
            </p>
            <Field kind="checkbox" label="Record it a second time with these details. Both stay in the history, and a customer update is sent for each." name="second" />
          </>
        )}
        <div className={updates.actions}>
          <Button type="submit" variant="primary" disabled={busy || !ready}>
            {tell ? (previewing ? "Preparing…" : "Review update") : upload.busy ? "Recording…" : "Record email"}
          </Button>
        </div>
      </div>
      {problem === "" ? null : <Notice tone="info" role="status" title={problem} />}
      {upload.message === "" ? null : <Notice tone={upload.done ? "success" : "info"} role="status" title={upload.message} />}
      {reviewed === null ? null : <PreviewPanel preview={reviewed.preview} busy={busy} confirmLabel="Record and send to customer" onBack={() => setReviewed(null)} />}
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
export function AddNoticeRecipientForm({ correspondenceId, version, portalUserId, email, ...ids }: Dispute & { correspondenceId: string; version: number; portalUserId: string; email: string }) {
  const [state, form, pending] = useKeptForm(addNoticeRecipientAction, initial, done);
  return (
    <form {...form}>
      <Ids {...ids} />
      <input type="hidden" name="correspondenceId" value={correspondenceId} />
      <input type="hidden" name="portalUserId" value={portalUserId} />
      <input type="hidden" name="version" value={version} />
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
