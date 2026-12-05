import { UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES, UPLOAD_MIN_BYTES } from "portal/upload-limits";
import { REFUSED, refusalMessage } from "./upload-messages";

/**
 * "This upload" before anything is sent. Picking files only builds this list: nothing is signed or posted
 * until the customer clicks Upload. Shared by the browser form and the sign route, so both refuse the same files.
 */
export type FileMeta = { name: string; size: number; type: string };

/** A file the browser will send, or one it refused at once. Refused files are never counted or sent. */
export type Picked = { key: string; name: string; size: number; ready: true } | { key: string; name: string; ready: false; message: string };

export const NOT_INCLUDED = "Not included.";

/** The plain reason a file can't be sent, or null when it can. */
export function fileProblem(file: FileMeta): string | null {
  const pdfName = file.name.toLowerCase().endsWith(".pdf");
  if (!pdfName || (file.type !== "" && file.type !== "application/pdf")) return REFUSED.notPdf;
  if (file.size > UPLOAD_MAX_BYTES) return refusalMessage("too_large");
  if (file.size < UPLOAD_MIN_BYTES) return REFUSED.empty;
  return null;
}

/**
 * Adds picked files to the list. Each is Ready, or Not included with its reason. Once 20 files are Ready,
 * the rest are Not included. `keyOf(i)` names the i-th new row.
 */
export function addPicked(list: readonly Picked[], files: readonly FileMeta[], keyOf: (index: number) => string): Picked[] {
  let ready = list.filter((row) => row.ready).length;
  const added = files.map((file, index): Picked => {
    const key = keyOf(index);
    const problem = fileProblem(file);
    if (problem !== null) return { key, name: file.name, ready: false, message: problem };
    if (ready >= UPLOAD_MAX_FILES) return { key, name: file.name, ready: false, message: REFUSED.tooMany };
    ready += 1;
    return { key, name: file.name, size: file.size, ready: true };
  });
  return [...list, ...added];
}

export function removePicked(list: readonly Picked[], key: string): Picked[] {
  return list.filter((row) => row.key !== key);
}

/** The footer: how many Ready files, and their total size. */
export function pickedSummary(list: readonly Picked[]): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const row of list) {
    if (!row.ready) continue;
    count += 1;
    bytes += row.size;
  }
  return { count, bytes };
}

/** "3 invoices · 4.2 MB" */
export function summaryText(summary: { count: number; bytes: number }): string {
  return `${summary.count} ${summary.count === 1 ? "invoice" : "invoices"} · ${formatSize(summary.bytes)}`;
}

/** "Upload 3 invoices" */
export function uploadLabel(count: number): string {
  return `Upload ${count} ${count === 1 ? "invoice" : "invoices"}`;
}

/** Sizes as the drop area states the limit: MB with one decimal, KB under a tenth of a MB. */
export function formatSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
