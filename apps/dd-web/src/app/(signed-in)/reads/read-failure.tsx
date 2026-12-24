"use client";

import { useActionState } from "react";
import { Button } from "ui";
import type { ReadFailure } from "../../../read-status";
import { readAgainAction, type ReadAgainState } from "./read-again-action";
import { BLOCKS_REPORTS, RESOLVE_LINK, TRIES_USED } from "./read-text";
import styles from "./read-failure.module.css";

/** Why a file could not be read and what to do about it. Staff only: it shows the run id. */
export function ReadFailureDetail({ failure, open = true }: { failure: ReadFailure; open?: boolean }) {
  return (
    <div className={styles.detail}>
      <p className={styles.reason}>
        {failure.reason}
        {failure.exhausted ? ` ${TRIES_USED}` : null}
      </p>
      {failure.note === null ? null : <p>{failure.note}</p>}
      {failure.conflicts.length === 0 ? null : (
        <p>{failure.conflicts.map((conflict) => `${conflict.field} on page ${conflict.page}: ${conflict.text}`).join(" · ")}</p>
      )}
      {open ? (
        <>
          <p>
            <strong>Next:</strong> {failure.next} <a href={`/reads/${failure.documentId}`}>{RESOLVE_LINK}</a>
          </p>
          <p className={styles.blocks}>{BLOCKS_REPORTS}</p>
        </>
      ) : null}
      <p>
        Run ID <span className={styles.run}>{failure.runId}</span>
      </p>
      {open && failure.retry ? <ReadAgain failure={failure} /> : null}
    </div>
  );
}

function ReadAgain({ failure }: { failure: ReadFailure }) {
  const [state, action, pending] = useActionState<ReadAgainState, FormData>(readAgainAction, { ok: true, message: "" });
  return (
    <form action={action} className={styles.form}>
      <input type="hidden" name="customerId" value={failure.customerId} />
      <input type="hidden" name="runId" value={failure.runId} />
      <input type="hidden" name="stamp" value={failure.stamp} />
      <Button variant="secondary" type="submit" disabled={pending} aria-busy={pending}>
        {pending ? "Queuing…" : "Read again"}
      </Button>
      <span role="status">{state.message}</span>
    </form>
  );
}
