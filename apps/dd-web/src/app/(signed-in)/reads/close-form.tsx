"use client";

import { useActionState, useState } from "react";
import { Button, Checkbox, Notice } from "ui";
import type { ReplacementCandidate } from "../../../file-closure";
import { CLOSE_NOTE_MAX, CLOSE_REASON_MAX, COVERS_ALL, CUSTOMER_SEES } from "../../../file-closure-text";
import { closeFileAction, type CloseActionState } from "./close-actions";
import { NOT_AUDITED, REPLACED } from "./read-text";
import styles from "./close-file.module.css";

const STAFF_ONLY = "Staff only. Never shown to the customer or printed in a report.";

/**
 * The two ways to close a file that will not read. Both forms post to the same action; the database checks the
 * file's state again under the customer lock, so a file that was read or entered meanwhile is refused.
 */
export function CloseForms({
  customerId,
  documentId,
  prospect,
  candidates,
}: {
  customerId: string;
  documentId: string;
  prospect: boolean;
  candidates: readonly ReplacementCandidate[];
}) {
  return (
    <div className={styles.choice}>
      <Notice tone="info" title={`Mark it ${REPLACED.toLowerCase()}`}>
        <ReplaceForm customerId={customerId} documentId={documentId} prospect={prospect} candidates={candidates} />
      </Notice>
      <Notice tone="warn" title={`Close it as ${NOT_AUDITED.toLowerCase()}`}>
        <NotAuditedForm customerId={customerId} documentId={documentId} />
      </Notice>
    </div>
  );
}

function ReplaceForm({
  customerId,
  documentId,
  prospect,
  candidates,
}: {
  customerId: string;
  documentId: string;
  prospect: boolean;
  candidates: readonly ReplacementCandidate[];
}) {
  const [state, action, pending] = useActionState<CloseActionState, FormData>(closeFileAction, { ok: true, message: "" });
  const [chosen, setChosen] = useState<string[]>([]);
  const [covers, setCovers] = useState(false);
  return (
    <form action={action} className={styles.form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="documentId" value={documentId} />
      <input type="hidden" name="outcome" value="replaced" />
      <p>
        Other stored files cover everything in this one, so it is left out of the audit. Each replacement keeps blocking
        reports until it is approved, set aside or closed.{" "}
        {prospect ? "A sample audit's replacements can only be other files from the same request." : "An earlier file can be a replacement too."}
      </p>
      {candidates.length === 0 ? (
        <p>
          <strong>No other file can replace this one.</strong>{" "}
          {prospect ? "Every other file of this request is closed, or there is none." : "Upload the new copy first, or close this file as not audited."}
        </p>
      ) : (
        <ul className={styles.list} aria-label="Files that replace this one">
          {candidates.map((file) => (
            <li key={file.documentId}>
              <Checkbox
                name="replacement"
                value={file.documentId}
                checked={chosen.includes(file.documentId)}
                onChange={(event) =>
                  setChosen((current) => (event.target.checked ? [...current, file.documentId] : current.filter((id) => id !== file.documentId)))
                }
              >
                {file.fileName ?? "Name not recorded"} <span className={styles.state}>· {file.state}</span>
              </Checkbox>
            </li>
          ))}
        </ul>
      )}
      <Checkbox name="coversAll" checked={covers} onChange={(event) => setCovers(event.target.checked)} disabled={candidates.length === 0}>
        {COVERS_ALL}
      </Checkbox>
      <div className={styles.fld}>
        <label htmlFor="replace-note">Staff note (optional)</label>
        <textarea id="replace-note" name="staffNote" rows={2} maxLength={CLOSE_NOTE_MAX} placeholder={STAFF_ONLY} />
      </div>
      <div className={styles.actions}>
        <Button variant="secondary" type="submit" disabled={pending || chosen.length === 0 || !covers} aria-busy={pending}>
          {pending ? "Saving…" : `Mark ${REPLACED.toLowerCase()}`}
        </Button>
        <span role="status" className={styles.status}>
          {state.message}
        </span>
      </div>
    </form>
  );
}

function NotAuditedForm({ customerId, documentId }: { customerId: string; documentId: string }) {
  const [state, action, pending] = useActionState<CloseActionState, FormData>(closeFileAction, { ok: true, message: "" });
  const [reason, setReason] = useState("");
  return (
    <form action={action} className={styles.form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="documentId" value={documentId} />
      <input type="hidden" name="outcome" value="not_audited" />
      <p>
        The file is left out of the audit and listed in the customer&apos;s report under Not audited, with this reason. Its
        amount is unknown, never $0, and it never counts in any total. A scan can be closed this way even when it could
        be typed, if a person cannot read it.
      </p>
      <div className={styles.fld}>
        <label htmlFor="close-reason">
          Reason · <strong>{CUSTOMER_SEES}</strong>
        </label>
        <textarea
          id="close-reason"
          name="reason"
          rows={3}
          required
          maxLength={CLOSE_REASON_MAX}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Plain words for the customer. No raw errors or internal notes."
        />
      </div>
      <div className={styles.fld}>
        <label htmlFor="close-note">Staff note (optional)</label>
        <textarea id="close-note" name="staffNote" rows={2} maxLength={CLOSE_NOTE_MAX} placeholder={STAFF_ONLY} />
      </div>
      <div className={styles.actions}>
        <Button variant="secondary" type="submit" disabled={pending || reason.trim() === ""} aria-busy={pending}>
          {pending ? "Saving…" : `Close as ${NOT_AUDITED.toLowerCase()}`}
        </Button>
        <span role="status" className={styles.status}>
          {state.message}
        </span>
      </div>
    </form>
  );
}
