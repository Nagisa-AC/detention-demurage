"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button, DropZone, Notice, StatusPill, Table, TableCard, type Column } from "ui";
import { NOT_INCLUDED, addPicked, pickedSummary, summaryText, uploadLabel, type Picked } from "./upload-batch";
import { FileName } from "./upload-file-name";
import { REFUSED } from "./upload-messages";
import { inPool } from "./upload-pool";

/**
 * ready: picked, nothing sent yet. excluded: refused at once, never counted or sent.
 * The rest happen only after the customer clicks Upload.
 */
type RowState = "ready" | "excluded" | "uploading" | "checking" | "received" | "refused" | "unconfirmed";
type Row = { key: string; name: string; size: number; state: RowState; percent: number; message: string | null; uploadId: string | null };
type Signed = { name: string; ok: true; uploadId: string; post: { url: string; fields: Record<string, string> } } | { name: string; ok: false; message: string };

export const CHECK_LIST = "Check the list. Nothing is sent until you click Upload.";

/**
 * The drop area and "This upload". Dropping or choosing files only lists them as Ready. Nothing is signed
 * or sent until Upload is clicked. Then the browser posts each file straight to S3 and asks the portal to confirm it.
 */
export function UploadForm() {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const files = useRef(new Map<string, File>());
  const counter = useRef(0);
  const update = (key: string, change: Partial<Row>) => setRows((all) => all.map((row) => (row.key === key ? { ...row, ...change } : row)));

  /** List the files. A pick after a finished upload starts a new list, keeping only rows that can still be retried. */
  function pick(chosen: File[]) {
    setError(null);
    const batch = (counter.current += 1);
    const picking = rows.some((row) => row.state === "ready" || row.state === "excluded");
    const kept = picking ? rows : rows.filter((row) => row.state === "unconfirmed");
    if (!picking) files.current.clear();
    const ready: Picked[] = kept.filter((row) => row.state === "ready").map((row) => ({ key: row.key, name: row.name, size: row.size, ready: true }));
    const added = addPicked(ready, chosen, (index) => `${batch}-${index}`).slice(ready.length);
    added.forEach((entry, index) => {
      const file = chosen[index];
      if (entry.ready && file !== undefined) files.current.set(entry.key, file);
    });
    const newRows = added.map(
      (entry): Row =>
        entry.ready
          ? { key: entry.key, name: entry.name, size: entry.size, state: "ready", percent: 0, message: null, uploadId: null }
          : { key: entry.key, name: entry.name, size: 0, state: "excluded", percent: 0, message: entry.message, uploadId: null },
    );
    setRows([...kept, ...newRows]);
  }

  function removeReady(key: string) {
    files.current.delete(key);
    setRows((all) => all.filter((row) => row.key !== key));
  }

  function clear() {
    for (const row of rows) files.current.delete(row.key);
    setRows((all) => all.filter((row) => row.state !== "ready" && row.state !== "excluded"));
  }

  /** Confirm one posted file. A network failure leaves the row retryable with the same upload id. */
  async function confirm(key: string, uploadId: string, name: string) {
    update(key, { state: "checking", message: null });
    try {
      const response = await postJson("/api/uploads/confirm", { uploadId, fileName: name });
      if (response.ok) {
        update(key, { state: "received" });
        router.refresh();
      } else if (response.status >= 500) {
        update(key, { state: "unconfirmed", message: REFUSED.confirmFailed });
      } else {
        update(key, { state: "refused", message: await errorOf(response) });
      }
    } catch {
      update(key, { state: "unconfirmed", message: REFUSED.confirmFailed });
    }
  }

  /** The only place anything is signed or sent: the Upload button. */
  async function upload() {
    const ready = rows.filter((row) => row.state === "ready" && files.current.has(row.key));
    if (ready.length === 0) return;
    setError(null);
    setBusy(true);
    try {
      let response: Response;
      try {
        response = await postJson("/api/uploads", {
          files: ready.map((row) => {
            const file = files.current.get(row.key);
            return { name: row.name, size: file?.size ?? row.size, type: file?.type ?? "" };
          }),
        });
      } catch {
        setError(REFUSED.failed);
        return;
      }
      if (!response.ok) {
        setError(await errorOf(response));
        return;
      }
      const signed = ((await response.json()) as { files: Signed[] }).files;
      const batch = ready.map((row, index) => ({ row, entry: signed[index], file: files.current.get(row.key) }));
      setRows((all) =>
        all.map((row): Row => {
          // A refusal stays listed after Upload, still Not included, but no longer part of a list being checked.
          if (row.state === "excluded") return { ...row, state: "refused", message: `${row.message ?? ""} ${NOT_INCLUDED}` };
          const sent = batch.find((item) => item.row.key === row.key);
          if (sent === undefined) return row;
          const entry = sent.entry;
          if (entry === undefined) return { ...row, state: "refused", message: REFUSED.failed };
          return entry.ok
            ? { ...row, state: "uploading", percent: 0, message: null, uploadId: entry.uploadId }
            : { ...row, state: "refused", message: entry.message };
        }),
      );
      // Each file settles on its own: one failure never leaves the other rows stuck.
      await inPool(3, batch, async ({ row, entry, file }) => {
        files.current.delete(row.key);
        if (entry === undefined || !entry.ok || file === undefined) return;
        try {
          const posted = await postToS3(entry.post, file, (percent) => update(row.key, { percent }));
          if (!posted) {
            update(row.key, { state: "refused", message: REFUSED.failed });
            return;
          }
          await confirm(row.key, entry.uploadId, entry.name);
        } catch {
          update(row.key, { state: "refused", message: REFUSED.failed });
        }
      });
    } finally {
      setBusy(false);
    }
  }

  const summary = pickedSummary(
    rows.filter((row) => row.state === "ready").map((row): Picked => ({ key: row.key, name: row.name, size: row.size, ready: true })),
  );
  const picking = rows.some((row) => row.state === "ready" || row.state === "excluded");

  const columns: readonly Column<Row>[] = [
    { key: "file", header: "File", cell: (row) => <FileName name={row.name} /> },
    {
      key: "status",
      header: "Status",
      cell: (row) => (
        <RowStatus
          row={row}
          disabled={busy}
          onRemove={() => removeReady(row.key)}
          onRetry={row.uploadId === null ? null : () => void confirm(row.key, row.uploadId ?? "", row.name)}
        />
      ),
    },
  ];

  return (
    <>
      <DropZone
        title="Drop carrier, terminal and trucker invoices"
        hint="PDFs up to 25 MB · up to 20 at a time"
        chooseLabel="choose files"
        accept="application/pdf,.pdf"
        disabled={busy}
        onFiles={pick}
      />
      {error === null ? null : <Notice tone="error" role="alert" title={error} />}
      {rows.length === 0 ? null : (
        <TableCard
          head={
            <>
              <h2 className="card-title">This upload</h2>
              {summary.count > 0 ? <p className="upload-hint">{CHECK_LIST}</p> : null}
            </>
          }
        >
          <Table className="upload-rows upload-batch" label="This upload" columns={columns} rows={rows} rowKey={(row) => row.key} empty="" aria-live="polite" />
          {picking ? (
            <div className="upload-foot">
              <span className="upload-count">{summaryText(summary)}</span>
              <span className="upload-actions">
                <Button variant="secondary" onClick={clear} disabled={busy}>
                  Clear
                </Button>
                <Button variant="primary" onClick={() => void upload()} disabled={busy || summary.count === 0}>
                  {uploadLabel(summary.count)}
                </Button>
              </span>
            </div>
          ) : null}
        </TableCard>
      )}
    </>
  );
}

function RowStatus({ row, disabled, onRemove, onRetry }: { row: Row; disabled: boolean; onRemove: () => void; onRetry: (() => void) | null }) {
  if (row.state === "ready") {
    return (
      <span className="upload-ready">
        <StatusPill tone="neutral">Ready</StatusPill>
        <button type="button" className="link-button" onClick={onRemove} disabled={disabled} aria-label={`Remove ${row.name}`}>
          Remove
        </button>
      </span>
    );
  }
  if (row.state === "excluded") return <span className="upload-refused">{`${row.message ?? ""} ${NOT_INCLUDED}`}</span>;
  if (row.state === "refused") return <span className="upload-refused">{row.message}</span>;
  if (row.state === "unconfirmed") {
    return (
      <span className="upload-status">
        <span className="upload-refused">{row.message}</span>
        {onRetry === null ? null : (
          <Button variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        )}
      </span>
    );
  }
  if (row.state === "received") return <StatusPill tone="good">Received</StatusPill>;
  if (row.state === "checking") return <StatusPill tone="neutral">Checking</StatusPill>;
  return <StatusPill tone="neutral">{`Uploading ${row.percent}%`}</StatusPill>;
}

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

export async function errorOf(response: Response): Promise<string> {
  if (response.status === 401) return "Your session ended. Sign in again.";
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : REFUSED.failed;
  } catch {
    return REFUSED.failed;
  }
}

/** S3 POST: the signed fields first, the file last. XHR, so the row shows progress while the body is sent. */
export function postToS3(post: { url: string; fields: Record<string, string> }, file: File, progress: (percent: number) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(post.fields)) form.append(name, value);
    form.append("file", file);
    const request = new XMLHttpRequest();
    request.open("POST", post.url);
    request.upload.onprogress = (event) => {
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
      if (total > 0) progress(Math.min(99, Math.floor((event.loaded / total) * 100)));
    };
    request.onload = () => resolve(request.status >= 200 && request.status < 300);
    request.onerror = () => resolve(false);
    request.onabort = () => resolve(false);
    request.send(form);
  });
}
