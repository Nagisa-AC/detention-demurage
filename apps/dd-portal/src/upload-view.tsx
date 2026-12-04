import { Notice, PageTitle, StatusPill, Table, TableCard, type Column, type PillTone } from "ui";
import type { PortalUploadRow } from "portal";
import { UploadForm } from "./upload-form";
import { FileName } from "./upload-file-name";
import { refusalMessage } from "./upload-messages";

export type UploadRow = { id: string; fileName: string; receivedAt: string; status: string; reason: string | null };

export function toUploadRow(row: PortalUploadRow): UploadRow {
  return { id: row.upload_id, fileName: row.file_name, receivedAt: row.received_at, status: row.status, reason: row.reason };
}

const TONES: Record<string, PillTone> = { Received: "good", "Being read": "neutral", "In review": "neutral", "Not accepted": "bad" };

const columns: readonly Column<UploadRow>[] = [
  { key: "file", header: "File", cell: (row) => <FileName name={row.fileName} /> },
  { key: "received", header: "Received", cell: (row) => <span className="nowrap">{formatReceived(row.receivedAt)}</span> },
  {
    key: "status",
    header: "Status",
    cell: (row) =>
      row.status === "Not accepted" ? (
        <span className="upload-refused">{refusalMessage(row.reason)}</span>
      ) : (
        <StatusPill tone={TONES[row.status] ?? "neutral"}>{row.status}</StatusPill>
      ),
  },
];

/** P12. When real documents are off, the form is not offered at all. */
export function UploadView({ accepts, rows }: { accepts: boolean; rows: UploadRow[] }) {
  return (
    <div className="stack upload-page">
      <PageTitle eyebrow="Upload" title="Send us invoices and records" />
      {accepts ? (
        <UploadForm />
      ) : (
        <Notice tone="info" title="Uploads are not turned on for your account yet.">
          Email your invoices to your Tidemark contact, and we&apos;ll add them for you.
        </Notice>
      )}
      <TableCard head={<h2 className="card-title">Your uploads</h2>}>
        <Table className="upload-rows" label="Your uploads" columns={columns} rows={rows} rowKey={(row) => row.id} empty="No uploads yet." />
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
