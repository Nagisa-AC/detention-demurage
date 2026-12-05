"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "ui";
import { REFUSED } from "./upload-messages";

export function removeQuestion(name: string): string {
  return `Remove ${name}?`;
}

export const REMOVE_BODY = "We won't read this file, and it won't be part of your audit. It's deleted within 7 days. You can upload it again later.";

/**
 * The Remove link on a Received upload, and its confirm dialog. Nothing is sent until Remove in the dialog is clicked.
 * The database decides: once a worker has claimed the file, the remove is refused and the list refreshes.
 */
export function RemoveUpload({ uploadId, name }: { uploadId: string; name: string }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = () => {
    setError(null);
    const element = dialog.current;
    if (element === null) return;
    if (typeof element.showModal === "function") element.showModal();
    else element.setAttribute("open", "");
  };
  const close = () => {
    const element = dialog.current;
    if (element === null) return;
    if (typeof element.close === "function") element.close();
    else element.removeAttribute("open");
  };

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/uploads/remove", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uploadId }),
      });
      if (response.ok) {
        close();
        router.refresh();
        return;
      }
      setError(await messageOf(response));
      // A refusal means the list is out of date: the file was claimed, or is gone.
      if (response.status === 409 || response.status === 404) router.refresh();
    } catch {
      setError(REFUSED.removeFailed);
    } finally {
      setBusy(false);
    }
  }

  const titleId = `remove-title-${uploadId}`;
  const bodyId = `remove-body-${uploadId}`;
  return (
    <>
      <button type="button" className="link-button" onClick={open} aria-label={`Remove ${name}`}>
        Remove
      </button>
      <dialog ref={dialog} className="remove-dialog" aria-labelledby={titleId} aria-describedby={bodyId} onClose={() => setError(null)}>
        <h2 id={titleId} className="remove-title">
          {removeQuestion(name)}
        </h2>
        <p id={bodyId} className="remove-body">
          {REMOVE_BODY}
        </p>
        {error === null ? null : (
          <p className="upload-refused" role="alert">
            {error}
          </p>
        )}
        <div className="remove-actions">
          <Button variant="secondary" onClick={close} disabled={busy} autoFocus>
            Keep it
          </Button>
          <Button variant="primary" onClick={() => void remove()} disabled={busy}>
            Remove
          </Button>
        </div>
      </dialog>
    </>
  );
}

async function messageOf(response: Response): Promise<string> {
  if (response.status === 401) return "Your session ended. Sign in again.";
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : REFUSED.removeFailed;
  } catch {
    return REFUSED.removeFailed;
  }
}
