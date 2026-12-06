import { Notice } from "ui";
import type { AsideView } from "../../../set-aside";

/**
 * Re-read state for one invoice. Shown when the invoice was replaced by a new read, or a re-read
 * is queued. The database enforces every rule; this only explains it.
 */
export function AsidePanel({ aside }: { aside: AsideView }) {
  if (aside.status === "replaced") {
    return (
      <Notice tone="info" style={{ marginBottom: 18 }}>
        This invoice was read again and replaced by a new read. It is kept for history and cannot be approved.{" "}
        {aside.replacementId === null ? null : <a href={`/review/${aside.replacementId}`}>Open the new read</a>}
      </Notice>
    );
  }
  if (aside.status === "pending") {
    return (
      <Notice tone="info" style={{ marginBottom: 18 }}>
        A re-read of this invoice is queued.
      </Notice>
    );
  }
  return null;
}
