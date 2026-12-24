"use client";

import { useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { Button, Field, Notice, StatusPill } from "ui";
import type { UpdatePreview, UpdateRequest, UpdateWording } from "../../../dispute-updates";
import { changeUpdateAction, previewUpdateAction } from "./dispute-update-actions";
import panel from "./dispute-draft-preview.module.css";
import styles from "./dispute-update.module.css";

const UNKNOWN = "We don't know whether this was saved. Reload this page and check before trying again.";

export function formText(form: HTMLFormElement, name: string): string {
  const found = new FormData(form).get(name);
  return typeof found === "string" ? found : "";
}

export function wordingOf(form: HTMLFormElement): UpdateWording {
  return { update: formText(form, "customerUpdate"), action: formText(form, "customerAction"), dueOn: formText(form, "customerDueOn") };
}

/** What staff read when they changed the update while its preview was loading. */
export const PREVIEW_STALE = "The update changed while its preview was loading. Review it again.";

const never = () => () => undefined;

/**
 * False in the server's HTML and until React runs the form. The submit buttons stay disabled until then, because a
 * submit before that would leave the page instead of asking for a preview.
 */
export function useReady(): boolean {
  return useSyncExternalStore(never, () => true, () => false);
}

/** A preview, and exactly what was asked for. The confirmation sends this again, never what the fields hold by then. */
export type Reviewed<Asked> = { asked: Asked; preview: UpdatePreview };

/** Fields the customer never sees. */
export function StaffGroup({ children }: { children: ReactNode }) {
  return (
    <div className={styles.group} role="group" aria-label="Staff only">
      <p className={styles.groupHead}>
        Staff only <StatusPill tone="neutral">The customer never sees this</StatusPill>
      </p>
      <div className={styles.fields}>{children}</div>
    </div>
  );
}

export function TextBox({ id, label, name, max, required = false, value = "", rows = 3, hint }: { id: string; label: string; name: string; max: number; required?: boolean; value?: string; rows?: number; hint?: string }) {
  return (
    <div className={`${styles.field} ${styles.wide}`}>
      <label htmlFor={id}>{label}</label>
      <textarea id={id} name={name} rows={rows} maxLength={max} required={required} defaultValue={value} aria-describedby={hint === undefined ? undefined : `${id}-hint`} />
      {hint === undefined ? null : (
        <p className={styles.hint} id={`${id}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

/** The only three fields a customer ever reads. onEdit runs on every change, which ends a preview. */
export function CustomerGroup({ id, wording, onEdit }: { id: string; wording?: UpdateWording; onEdit: (event: FormEvent<HTMLDivElement>) => void }) {
  return (
    <div className={`${styles.group} ${styles.shared}`} role="group" aria-label="The customer will see this" onInput={onEdit} onChange={onEdit}>
      <p className={styles.groupHead}>
        For the customer <StatusPill tone="warn">The customer will see this</StatusPill>
      </p>
      <p className={styles.groupNote}>These words go on the dispute&apos;s portal page exactly as you write them.</p>
      <div className={styles.fields}>
        <TextBox id={`customer-update-${id}`} label="Update for the customer" name="customerUpdate" max={1000} required value={wording?.update ?? ""} />
        <Field kind="text" label="What we need from them (optional)" name="customerAction" autoComplete="off" maxLength={500} defaultValue={wording?.action ?? ""} />
        <Field kind="text" type="date" label="Due by (optional)" name="customerDueOn" hint="Only with something we need from them." defaultValue={wording?.dueOn ?? ""} />
      </div>
    </div>
  );
}

/** Exactly what the customer would see and get. Everything here came from the server; nothing is rebuilt. */
export function PreviewPanel({ preview, busy, confirmLabel, onBack }: { preview: UpdatePreview; busy: boolean; confirmLabel: string; onBack: () => void }) {
  const { view, email, recipients } = preview;
  return (
    <>
      <div className={styles.preview} role="group" aria-label="What the customer will get">
        <h4>On the customer&apos;s portal page</h4>
        <div className={styles.sheet}>
          <p className={styles.day}>
            {view.day}
            {view.corrected === null ? null : <strong> · {view.corrected}</strong>}
          </p>
          {view.lines.map((line) => (
            <p key={line.label ?? ""}>
              {line.label === null ? null : <strong>{line.label}</strong>}
              {line.label === null ? "" : " "}
              {line.text}
              {line.mail?.address}
              {line.after}
            </p>
          ))}
        </div>
        <h4>Who will be emailed</h4>
        {!preview.notify ? <p className={styles.note}>Nobody. You chose not to email the approvers. The portal still changes.</p> : null}
        {preview.notify && recipients.length === 0 ? (
          <p className={styles.note}>Nobody: this customer has no active approver. The portal still changes, and the notice is listed on Disputes until you tell the customer another way.</p>
        ) : null}
        {recipients.length === 0 ? null : (
          <ul className={styles.people}>
            {recipients.map((person) => (
              <li key={person.portalUserId}>{person.email}</li>
            ))}
          </ul>
        )}
        {preview.problem === null ? null : <p className={styles.note}>{preview.problem} The notices will be listed on Disputes as not sent.</p>}
        {email === null ? null : (
          <>
            <h4>The email they get</h4>
            <div className={styles.sheet}>
              <p>
                <strong>{email.subject}</strong>
              </p>
              <p className={styles.email}>{email.text}</p>
            </div>
          </>
        )}
      </div>
      <p className={styles.note}>Nothing has been recorded or sent yet.</p>
      <div className={styles.actions}>
        <Button type="button" variant="secondary" disabled={busy} onClick={onBack}>
          Back
        </Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? "Saving…" : confirmLabel}
        </Button>
      </div>
    </>
  );
}

type Ids = { customerId: string; invoiceId: string; packageId: string; correspondenceId: string };

export type CustomerUpdateProps = Ids & {
  version: number;
  /** The words the customer sees now. Null when there are none: never written, or withdrawn. */
  current: UpdateWording | null;
  /** Someone the update was for was never told any version of it. */
  untold: boolean;
  /** An email about it went out, or may have. */
  delivered: boolean;
};

/** What staff can do about the customer update of one recorded email. Stays mounted, so its message outlives a change. */
export function CustomerUpdateForms(props: CustomerUpdateProps) {
  const [message, setMessage] = useState<string | null>(null);
  const forms = (kind: "written" | "corrected" | "withdrawn", title: string) => (
    <details className={panel.more} key={`${kind}-${props.version}`}>
      <summary>{title}</summary>
      <ChangeForm {...props} kind={kind} onDone={setMessage} />
    </details>
  );
  return (
    <>
      {message === null ? null : <Notice tone="success" role="status" title={message} />}
      {props.current === null ? (
        forms("written", "Write a customer update")
      ) : (
        <>
          {forms("corrected", "Correct the customer update")}
          {forms("withdrawn", "Withdraw the customer update")}
        </>
      )}
    </>
  );
}

const CONFIRM = {
  written: { send: "Save and send to customer", quiet: "Save without emailing" },
  corrected: { send: "Correct and send to customer", quiet: "Correct without emailing" },
  withdrawn: { send: "Withdraw and tell the approvers", quiet: "Withdraw without emailing" },
} as const;

function ChangeForm({ kind, current, untold, delivered, version, invoiceId, onDone, ...ids }: CustomerUpdateProps & { kind: "written" | "corrected" | "withdrawn"; onDone: (message: string) => void }) {
  const ready = useReady();
  const [reviewed, setReviewed] = useState<Reviewed<UpdateRequest> | null>(null);
  /** Counts every change to what a preview shows, so one that was asked for before the change is dropped. */
  const edits = useRef(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  /** Null until staff decide: then the default follows what they change. */
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [asksDiffer, setAsksDiffer] = useState(false);
  const notify = chosen ?? (kind === "written" || (kind === "withdrawn" ? delivered : untold || asksDiffer));
  const id = `${kind}-${ids.correspondenceId}`;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working.current) return;
    const form = event.currentTarget;
    working.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (reviewed === null) {
        const asked: UpdateRequest = { ...ids, version, kind, wording: kind === "withdrawn" ? { update: "", action: "", dueOn: "" } : wordingOf(form), notify };
        const turn = edits.current;
        const built = await previewUpdateAction(asked);
        if (turn !== edits.current) setMessage(PREVIEW_STALE);
        else if (built.ok) setReviewed({ asked, preview: built.preview });
        else setMessage(built.message);
        return;
      }
      const saved = await changeUpdateAction(reviewed.asked, reviewed.preview.token, formText(form, "reason"), invoiceId);
      if (saved.ok) return onDone(saved.message);
      setMessage(saved.message);
      setReviewed(saved.preview === undefined ? null : { asked: reviewed.asked, preview: saved.preview });
    } catch {
      setMessage(reviewed === null ? "The preview could not be built. Try again." : UNKNOWN);
      setReviewed(null);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  function changed() {
    edits.current += 1;
    setReviewed(null);
  }

  function edited(event: FormEvent<HTMLDivElement>) {
    changed();
    const form = event.currentTarget.closest("form");
    if (form === null) return;
    const now = wordingOf(form);
    setAsksDiffer(now.action.trim() !== (current?.action ?? "") || now.dueOn !== (current?.dueOn ?? ""));
  }

  return (
    <form className={styles.form} method="post" onSubmit={onSubmit}>
      <div className={styles.step} hidden={reviewed !== null}>
        {kind === "withdrawn" ? (
          <p className={styles.note}>
            The portal will say that Tidemark withdrew this update, and no longer show its words. A withdrawal cannot recall an email that was already delivered.
          </p>
        ) : null}
        {kind === "withdrawn" ? null : (
          <CustomerGroup id={id} {...(current === null ? {} : { wording: current })} onEdit={edited} />
        )}
        {kind === "written" ? null : (
          <StaffGroup>
            <TextBox id={`reason-${id}`} label={kind === "corrected" ? "Why you are correcting it" : "Why you are withdrawing it"} name="reason" max={500} required rows={2} />
          </StaffGroup>
        )}
        <Field
          kind="checkbox"
          label={kind === "written" ? "Email the approvers about it" : kind === "corrected" ? "Email the approvers about the correction" : "Email the approvers about the withdrawal"}
          name="notify"
          checked={notify}
          onChange={(event) => {
            setChosen(event.currentTarget.checked);
            changed();
          }}
        />
        <div className={styles.actions}>
          <Button type="submit" variant="primary" disabled={busy || !ready}>
            {busy ? "Preparing…" : kind === "withdrawn" ? "Review withdrawal" : "Review update"}
          </Button>
        </div>
      </div>
      {message === "" ? null : <Notice tone="info" role="status" title={message} />}
      {reviewed === null ? null : <PreviewPanel preview={reviewed.preview} busy={busy} confirmLabel={CONFIRM[kind][reviewed.asked.notify ? "send" : "quiet"]} onBack={() => setReviewed(null)} />}
    </form>
  );
}
