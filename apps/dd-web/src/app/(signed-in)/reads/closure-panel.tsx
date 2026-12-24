"use client";

import { useActionState } from "react";
import { Button } from "ui";
import { CUSTOMER_SEES } from "../../../file-closure-text";
import type { FileClosureView } from "../../../read-status";
import { undoClosureAction, type CloseActionState } from "./close-actions";
import { NOT_AUDITED, REPLACED } from "./read-text";
import styles from "./close-file.module.css";

/** How a closed file is described wherever it is listed: the decision, the customer's reason, the staff note. */
export function closureLine(closure: FileClosureView): string {
  return closure.outcome === "replaced"
    ? `${REPLACED}. Left out of the audit; the replacing files stand in for it.`
    : `${NOT_AUDITED}. Listed in the report with the reason. Not approved, and never counted as $0.`;
}

/**
 * One closed file's decision, on every staff page that lists it: what was decided, by whom, what the customer
 * sees, the staff-only note, the replacing files, and Undo. Undo sends the closure id the page showed, so a
 * stale page cannot undo a newer decision.
 */
export function ClosurePanel({ closure, open = true }: { closure: FileClosureView; open?: boolean }) {
  return (
    <div className={styles.summary}>
      <p className={styles.lead}>{closureLine(closure)}</p>
      {closure.reason === null ? null : (
        <p>
          <strong>{CUSTOMER_SEES}:</strong> {closure.reason}
        </p>
      )}
      {closure.staffNote === null ? null : <p className={styles.note}>Staff note (not shown to the customer): {closure.staffNote}</p>}
      {closure.replacements.length === 0 ? null : (
        <p>
          Replaced by{" "}
          {closure.replacements.map((file, index) => (
            <span key={file.documentId}>
              {index === 0 ? "" : ", "}
              <a href={`/reads/${file.documentId}`}>{file.fileName ?? "Name not recorded"}</a>
            </span>
          ))}
          .
        </p>
      )}
      <p>
        By {closure.by}. Before closing it was {closure.priorState === "manual" ? "waiting for manual entry" : "a failed read"}; undo
        returns it there and reads nothing by itself.
      </p>
      {open ? <Undo closure={closure} /> : null}
    </div>
  );
}

function Undo({ closure }: { closure: FileClosureView }) {
  const [state, action, pending] = useActionState<CloseActionState, FormData>(undoClosureAction, { ok: true, message: "" });
  return (
    <form action={action} className={styles.undo}>
      <input type="hidden" name="customerId" value={closure.customerId} />
      <input type="hidden" name="documentId" value={closure.documentId} />
      <input type="hidden" name="closureId" value={closure.id} />
      <Button variant="secondary" type="submit" disabled={pending} aria-busy={pending}>
        {pending ? "Undoing…" : closure.outcome === "replaced" ? "Undo replaced" : "Undo not audited"}
      </Button>
      <span role="status" className={styles.status}>
        {state.message}
      </span>
    </form>
  );
}
