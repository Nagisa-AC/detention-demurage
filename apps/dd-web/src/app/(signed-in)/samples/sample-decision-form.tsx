"use client";

import { useId } from "react";
import { Button, Field, Notice } from "ui";
import { DECLINE_REASONS } from "../../../samples";
import { useKeptForm } from "../kept-form";
import { acceptSample, declineSampleRequest, type SampleFormState } from "./sample-actions";
import styles from "./samples.module.css";

const initial: SampleFormState = { message: "", ok: false };
const done = (state: SampleFormState) => state.ok;

/** One decision per request: Accept & process, or Decline with a reason. A repeat match warns; it never blocks. */
export function SampleDecisionForm({ submissionId, canProcess, seen }: { submissionId: string; canProcess: boolean; seen: string }) {
  const [accepted, acceptForm, accepting] = useKeptForm(acceptSample, initial, done);
  const [declined, declineForm, declining] = useKeptForm(declineSampleRequest, initial, done);
  const base = useId();
  return (
    <>
      <form className={styles.form} {...acceptForm}>
        <input type="hidden" name="submissionId" value={submissionId} />
        <input type="hidden" name="seen" value={seen} />
        <div>
          <label className={styles.label} htmlFor={`${base}-accept-note`}>
            Note (optional)
          </label>
          <textarea id={`${base}-accept-note`} className={styles.textarea} name="note" maxLength={1000} />
        </div>
        <p className={styles.note}>
          Creates a sample audit prospect and reads the files. The decision is recorded with your name and the repeat
          check above.
        </p>
        <div className={styles.actions}>
          <Button type="submit" variant="primary" disabled={!canProcess || accepting || declining}>
            Accept &amp; process
          </Button>
        </div>
        {accepted.message === "" ? null : <Notice tone={accepted.ok ? "success" : "error"} role="status" title={accepted.message} />}
      </form>
      <form className={styles.form} {...declineForm}>
        <input type="hidden" name="submissionId" value={submissionId} />
        <input type="hidden" name="seen" value={seen} />
        <Field kind="select" label="Reason" name="reason" options={[{ value: "", label: "Choose a reason" }, ...DECLINE_REASONS]} defaultValue="" />
        <div>
          <label className={styles.label} htmlFor={`${base}-decline-note`}>
            Note (needed for Other)
          </label>
          <textarea id={`${base}-decline-note`} className={styles.textarea} name="note" maxLength={1000} />
        </div>
        <p className={styles.note}>Nothing is created and nothing is sent to the requester.</p>
        <div className={styles.actions}>
          <Button type="submit" variant="secondary" disabled={accepting || declining}>
            Decline
          </Button>
        </div>
        {declined.message === "" ? null : <Notice tone={declined.ok ? "success" : "error"} role="status" title={declined.message} />}
      </form>
    </>
  );
}
