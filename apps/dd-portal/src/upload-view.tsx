import { Notice, PageTitle, StatusPill, Table, TableCard, type Column, type PillTone } from "ui";
import type { PortalUploadRow } from "portal";
import { UploadForm } from "./upload-form";
import { FileName } from "./upload-file-name";
import { refusalMessage } from "./upload-messages";
import { RemoveUpload } from "./upload-remove";

export type UploadRow = { id: string; fileName: string; receivedAt: string; status: string; reason: string | null; removable: boolean };

export function toUploadRow(row: PortalUploadRow): UploadRow {
  return {
    id: row.upload_id,
    fileName: row.file_name,
    receivedAt: row.received_at,
    status: row.status,
    reason: row.reason,
    removable: row.removable === true,
  };
}

export const COULD_NOT = "Couldn't process";
export const REMOVED = "Removed";
/** Staff left the file out of the audit with a reason, or other files stand in for it. The report lists the first kind. */
export const NOT_AUDITED = "Not audited";
export const REPLACED = "Replaced";
export const REMOVE_NOTE = "You can remove a file until we start reading it. After that, email us and we'll remove it.";
const TONES: Record<string, PillTone> = {
  Received: "good",
  "Being read": "neutral",
  "In review": "neutral",
  [COULD_NOT]: "bad",
  [REMOVED]: "neutral",
  [NOT_AUDITED]: "warn",
  [REPLACED]: "neutral",
};

/**
 * The status pill, and under it: for a file we couldn't process, the plain reason (never a worker error); for a
 * file not audited, the reason staff wrote for the customer; for a replaced file, the replacing files by name when
 * the customer uploaded them. Staff notes never reach this list.
 */
export function UploadStatus({ status, reason }: { status: string; reason: string | null }) {
  return (
    <span className="upload-status">
      <StatusPill tone={TONES[status] ?? "neutral"}>{status}</StatusPill>
      {status === COULD_NOT ? <span className="upload-refused">{refusalMessage(reason)}</span> : null}
      {status === NOT_AUDITED ? <span className="upload-refused">{reason ?? NOT_AUDITED_FALLBACK}</span> : null}
      {status === REPLACED ? <span className="upload-refused">{reason === null ? REPLACED_NOTE : `Replaced by ${reason}.`}</span> : null}
    </span>
  );
}

export const NOT_AUDITED_FALLBACK = "We could not audit this file. It is listed in your report under Not audited.";
export const REPLACED_NOTE = "Another file stands in for this one, so it is not audited on its own.";

// On a phone the table stacks: name, then status and date (globals.css, .upload-rows).
// A removed upload stays listed, greyed out. Remove shows only while the database says the file is still removable.
const dim = (row: UploadRow) => (row.status === REMOVED ? "upload-removed" : undefined);
const columns: readonly Column<UploadRow>[] = [
  { key: "file", header: "File", cell: (row) => <span className={dim(row)}><FileName name={row.fileName} /></span> },
  { key: "received", header: "Received", cell: (row) => <span className={["nowrap", dim(row)].filter(Boolean).join(" ")}>{formatReceived(row.receivedAt)}</span> },
  {
    key: "status",
    header: "Status",
    cell: (row) => (
      <span className="upload-ready">
        <UploadStatus status={row.status} reason={row.reason} />
        {row.removable && row.status === "Received" ? <RemoveUpload uploadId={row.id} name={row.fileName} /> : null}
      </span>
    ),
  },
];

/** P12. When real documents are off, the form is not offered at all. */
export function UploadView({ accepts, rows }: { accepts: boolean; rows: UploadRow[] }) {
  return (
    <div className="stack upload-page">
      <PageTitle eyebrow="Upload" title="Send us your invoices" />
      {accepts ? (
        <UploadForm />
      ) : (
        <Notice tone="info" title="Uploads are not turned on for your account yet.">
          Email your invoices to your Tidemark contact, and we&apos;ll add them for you.
        </Notice>
      )}
      <TableCard head={<h2 className="card-title">Your uploads</h2>}>
        <Table className="upload-rows" label="Your uploads" columns={columns} rows={rows} rowKey={(row) => row.id} empty="No uploads yet." />
        {rows.length === 0 ? null : <p className="upload-note">{REMOVE_NOTE}</p>}
      </TableCard>
    </div>
  );
}

/** Eastern time, the way the rest of the portal shows dates. */
export function formatReceived(value: string): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
}
