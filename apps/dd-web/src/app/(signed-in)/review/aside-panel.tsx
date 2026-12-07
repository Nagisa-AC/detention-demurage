"use client";

import { useState } from "react";
import { Button, Notice } from "ui";
import type { AsideView } from "../../../set-aside";
import { setAside, undoAside } from "./actions";
import styles from "./review.module.css";

/**
 * Re-read and set-aside state for one invoice. Shown only when the stored read is incomplete,
 * the invoice was replaced, or it is set aside. The database checks every condition again.
 */
export function AsidePanel({
  invoiceId,
  aside,
  onMessage,
}: {
  invoiceId: string;
  aside: AsideView;
  onMessage: (message: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const act = (pending: Promise<{ message: string }>) => {
    setBusy(true);
    pending.then((result) => onMessage(result.message)).finally(() => setBusy(false));
  };

  if (aside.status === "replaced") {
    return (
      <Notice tone="info" style={{ marginBottom: 18 }}>
        This invoice was read again and replaced by a new read. It is kept for history and is view-only.{" "}
        {aside.replacementId === null ? null : <a href={`/review/${aside.replacementId}`}>Open the new read</a>}
      </Notice>
    );
  }
  if (aside.setAside !== null) {
    const decisionId = aside.setAside.id;
    return (
      <Notice
        tone="warn"
        style={{ marginBottom: 18 }}
        title="Set aside"
        action={
          <Button variant="secondary" disabled={busy} onClick={() => !busy && act(undoAside(invoiceId, decisionId))}>
            Undo set aside
          </Button>
        }
      >
        Set aside by {aside.setAside.by}. Reason: {aside.setAside.reason}. It is not audited and is listed in the report
        as Not audited. It cannot be approved or read again until this is undone.
      </Notice>
    );
  }
  if (aside.status === "pending") {
    return (
      <Notice tone="info" style={{ marginBottom: 18 }}>
        A re-read of this invoice is queued. Wait for it to finish before setting it aside.
      </Notice>
    );
  }
  if (aside.status !== "eligible" && aside.status !== "no_document") return null;
  return (
    <Notice tone="warn" style={{ marginBottom: 18 }}>
      <form
        className={styles.formBox}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) act(setAside(invoiceId, reason));
        }}
      >
        <p className={styles.note}>
          {aside.lastReread === "failed"
            ? "A re-read of this invoice failed. "
            : "This invoice's stored read is incomplete. "}
          If it still can't be read, set it aside. Set aside means not audited. It is not approved and is not counted
          as $0.
        </p>
        <p className={styles.note}>
          Explain why this invoice couldn&apos;t be audited. This reason will appear in the customer&apos;s report.
          Don&apos;t paste raw errors or internal notes.
        </p>
        <span className={styles.inline}>
          <input
            aria-label="Reason for setting aside"
            className={styles.input}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Reason"
            maxLength={500}
            required
          />
          <Button type="submit" variant="secondary" disabled={busy || reason.trim() === ""}>
            Set aside
          </Button>
        </span>
      </form>
    </Notice>
  );
}
