"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, DropZone, Notice, StatusPill, Table, TableCard, type Column } from "ui";
import { FileName } from "./upload-file-name";
import { REFUSED } from "./upload-messages";
import { inPool } from "./upload-pool";

type RowState = "uploading" | "checking" | "received" | "refused" | "unconfirmed";
type Row = { key: string; name: string; state: RowState; percent: number; message: string | null; uploadId: string | null };
type Signed = { name: string; ok: true; uploadId: string; post: { url: string; fields: Record<string, string> } } | { name: string; ok: false; message: string };

/** The drop area and "This upload". The browser posts each file straight to S3, then asks the portal to confirm it. */
export function UploadForm() {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const update = (key: string, change: Partial<Row>) => setRows((all) => all.map((row) => (row.key === key ? { ...row, ...change } : row)));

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

  async function send(files: File[]) {
    setError(null);
    setBusy(true);
    try {
      let response: Response;
      try {
        response = await postJson("/api/uploads", { files: files.map((file) => ({ name: file.name, size: file.size, type: file.type })) });
      } catch {
        setError(REFUSED.failed);
        return;
      }
      if (!response.ok) {
        setError(await errorOf(response));
        return;
      }
      const signed = ((await response.json()) as { files: Signed[] }).files;
      const stamp = Date.now();
      const batch = signed.map((entry, index) => ({ entry, file: files[index], key: `${stamp}-${index}` }));
      setRows((all) => [
        ...batch.map(({ entry, key }): Row =>
          entry.ok
            ? { key, name: entry.name, state: "uploading", percent: 0, message: null, uploadId: entry.uploadId }
            : { key, name: entry.name, state: "refused", percent: 0, message: entry.message, uploadId: null },
        ),
        ...all,
      ]);
      // Each file settles on its own: one failure never leaves the other rows stuck.
      await inPool(3, batch, async ({ entry, file, key }) => {
        if (!entry.ok || file === undefined) return;
        try {
          const posted = await postToS3(entry.post, file, (percent) => update(key, { percent }));
          if (!posted) {
            update(key, { state: "refused", message: REFUSED.failed });
            return;
          }
          await confirm(key, entry.uploadId, entry.name);
        } catch {
          update(key, { state: "refused", message: REFUSED.failed });
        }
      });
    } finally {
      setBusy(false);
    }
  }

  const columns: readonly Column<Row>[] = [
    { key: "file", header: "File", cell: (row) => <FileName name={row.name} /> },
    {
      key: "status",
      header: "Status",
      cell: (row) => <RowStatus row={row} onRetry={row.uploadId === null ? null : () => void confirm(row.key, row.uploadId ?? "", row.name)} />,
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
        onFiles={(files) => void send(files)}
      />
      {error === null ? null : <Notice tone="error" role="alert" title={error} />}
      {rows.length === 0 ? null : (
        <TableCard head={<h2 className="card-title">This upload</h2>}>
          <Table className="upload-rows upload-batch" label="This upload" columns={columns} rows={rows} rowKey={(row) => row.key} empty="" aria-live="polite" />
        </TableCard>
      )}
    </>
  );
}

function RowStatus({ row, onRetry }: { row: Row; onRetry: (() => void) | null }) {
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

async function errorOf(response: Response): Promise<string> {
  if (response.status === 401) return "Your session ended. Sign in again.";
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : REFUSED.failed;
  } catch {
    return REFUSED.failed;
  }
}

/** S3 POST: the signed fields first, the file last. XHR, so the row shows progress while the body is sent. */
function postToS3(post: { url: string; fields: Record<string, string> }, file: File, progress: (percent: number) => void): Promise<boolean> {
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
