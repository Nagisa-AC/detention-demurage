import { NOT_EXPIRED_PROSPECT_SQL } from "./customer-label";
import { rejectionLabel } from "./intake/reasons";
import { FILE_NAME } from "./manual-entry";
import type { ReviewSql } from "./review-data";

/**
 * Where the read of one stored file stands, for a file that has no invoice yet. Every staff page that shows a
 * read uses this, so a failure never looks like a slow read. Staff only: a customer sees portal_upload_rows().
 */

/** The worker claims a run at most this many times (claimNext). */
export const MAX_READ_TRIES = 3;

/**
 * The worker's extraction lease is 15 minutes (main.ts: alternatingClaim(pool, 900)) and is not renewed. A
 * long PDF can still be reading when it runs out. After the last try nothing claims the run again, so a run
 * is called stopped only once its lease has been over for 5 minutes.
 */
export const STOPPED_AFTER_SECONDS = 20 * 60;

/** A run (as `r`) that crashed on its last try: not finished, no tries left, and no worker holds it. */
const STOPPED_SQL = `(r.finished_at IS NULL AND r.attempts >= ${MAX_READ_TRIES}
  AND (r.lease_token IS NULL OR r.leased_at IS NULL OR r.leased_at < now() - make_interval(secs => ${STOPPED_AFTER_SECONDS})))`;

export type ReadConflict = { field: string; page: number; text: string };

/** One extract run, as the classification needs it. */
export type ReadRun = {
  id: string;
  finishedAt: string | null;
  attempts: number;
  leased: boolean;
  stopped: boolean;
  pageRecords: unknown;
  /** manual_entry_pages() of the page records. Null when they don't qualify for manual entry. */
  manualPages: readonly number[] | null;
  /**
   * The run as the page saw it: manual_entry_run_stamp() plus the lease time. "Read again" sends it back, so
   * a page that is out of date is refused. The lease time is in it because two crashes in a row leave the
   * same finished_at, attempts, invoice and page records; only the lease differs.
   */
  stamp: string;
};

export type ReadFailure = {
  customerId: string;
  documentId: string;
  runId: string;
  stamp: string;
  /** A plain sentence. Never a raw worker code. */
  reason: string;
  /** More about the reason: which pages, or that the file holds several invoices. */
  note: string | null;
  conflicts: ReadConflict[];
  /** All the automatic tries were used on something that trying again could have fixed. */
  exhausted: boolean;
  next: string;
  /** Whether reading the same file again can help. */
  retry: boolean;
};

/** A staff decision that closed a file: replaced by other files, or not audited. From FileClosure. */
export type FileClosureView = {
  id: string;
  customerId: string;
  documentId: string;
  outcome: "replaced" | "not_audited";
  /** What the customer sees. Only for not_audited. */
  reason: string | null;
  /** Staff only. Never leaves the staff pages. */
  staffNote: string | null;
  /** What the pages showed before closing, and show again after an undo. */
  priorState: "failed" | "manual";
  by: string;
  at: string;
  replacements: { documentId: string; fileName: string | null }[];
};

export type ReadStatus =
  | { kind: "reading"; failedTries: number }
  | { kind: "manual"; pageCount: number | null }
  | { kind: "failed"; failure: ReadFailure }
  | { kind: "closed"; closure: FileClosureView };

export type ReadFile = { customerId: string; documentId: string; prospect: boolean };

/** The file is the problem, so the same bytes fail the same way every time. */
const NEEDS_NEW_FILE: Record<string, string> = {
  encrypted: "Get a copy without a password and upload it.",
  malformed: "Get a working copy and upload it.",
  too_large: "Get a smaller copy, or split it, and upload it.",
  too_many_pages: "Split it and upload each part.",
  identity_conflict: "Split it and upload each invoice as its own file.",
};

/** Refusals of a stored file that a second read can get past. */
const REFUSED: Record<string, string> = {
  not_synthetic: "Turn on Real documents in this customer's settings, then read it again.",
  checksum: "Read it again.",
  missing: "Read it again.",
  copy: "Read it again.",
  page_set: "Read it again.",
};

/** What resolves a file that will not read: the choices the file's page offers (/reads/<document>). */
export const RESOLVE_NEXT = "Mark it replaced by other files, or close it as not audited.";
const SAMPLE_NEXT = `A sample audit can't take a new copy of a file. Mark it replaced by another file from the same request, or close it as not audited.`;
const NOT_CLEARED = `The new upload does not clear this file by itself. ${RESOLVE_NEXT}`;

/** The run that says where the file stands: one still waiting or being read, otherwise the last one to end. */
export function currentRun(runs: readonly ReadRun[]): ReadRun | null {
  const live = runs.find((run) => run.finishedAt === null && !run.stopped);
  if (live !== undefined) return live;
  let latest: ReadRun | null = null;
  for (const run of runs) {
    // A stopped run has no end time. It ended after any run that finished before it could be claimed.
    if (latest === null || (run.finishedAt ?? "~") > (latest.finishedAt ?? "~")) latest = run;
  }
  return latest;
}

/** Classifies a file that has no invoice, from its extract runs. */
export function readStatus(file: ReadFile, runs: readonly ReadRun[]): ReadStatus {
  const run = currentRun(runs);
  if (run === null) return { kind: "reading", failedTries: 0 };
  if (run.finishedAt === null && !run.stopped) {
    return { kind: "reading", failedTries: Math.max(0, run.leased ? run.attempts - 1 : run.attempts) };
  }
  // A page with no text layer is typed by a person, even when another page failed. It has to have finished.
  if (run.finishedAt !== null && hasNoTextLayer(run.pageRecords)) return { kind: "manual", pageCount: run.manualPages?.length ?? null };
  return { kind: "failed", failure: failureOf(file, run) };
}

function failureOf(file: ReadFile, run: ReadRun): ReadFailure {
  const stored = failedReason(run.pageRecords);
  const code = run.stopped ? null : stored === "process PageLimitError" ? "too_many_pages" : stored;
  const base = { customerId: file.customerId, documentId: file.documentId, runId: run.id, stamp: run.stamp, conflicts: [] };
  const replace = code === null ? undefined : NEEDS_NEW_FILE[code];
  if (code !== null && replace !== undefined) {
    return {
      ...base,
      reason: sentence(rejectionLabel(code)),
      note: null,
      exhausted: false,
      next: file.prospect ? SAMPLE_NEXT : `${replace} ${NOT_CLEARED}`,
      retry: false,
    };
  }
  const refused = code === null ? undefined : REFUSED[code];
  const known = code !== null && refused !== undefined;
  return {
    ...base,
    reason: known ? sentence(rejectionLabel(code)) : run.stopped ? "The worker stopped during its last try." : failureSentence(code),
    note: code === "page_set" ? pageSetNote(run.pageRecords) : null,
    exhausted: run.attempts >= MAX_READ_TRIES,
    next: `${refused ?? "Read it again. If it keeps failing, use the run ID to check the run."} ${RESOLVE_NEXT}`,
    retry: true,
  };
}

/** What a stored failure means, by the stage the worker recorded. The code itself is not shown. */
function failureSentence(code: string | null): string {
  if (code === null) return "The read finished without an invoice.";
  if (code.startsWith("download ")) return "The file could not be fetched from storage.";
  if (/^process (ModelOutputError|GroundingError|StitchFailure|NormalizeError)\b/.test(code)) {
    return "The read did not produce a usable invoice.";
  }
  return "The read stopped with an error.";
}

function sentence(label: string): string {
  return label.endsWith(".") ? label : `${label}.`;
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object");
}

function hasNoTextLayer(value: unknown): boolean {
  return records(value).some((record) => record.status === "no_text_layer");
}

/** A refusal the pages know by name wins over another page's failure. */
function failedReason(value: unknown): string | null {
  const reasons = records(value).flatMap((record) =>
    record.status === "failed" && typeof record.reason === "string" ? [record.reason] : [],
  );
  return reasons.find((reason) => reason in NEEDS_NEW_FILE || reason in REFUSED) ?? reasons[0] ?? null;
}

function pageSetNote(value: unknown): string {
  const record = records(value).find((item) => item.reason === "page_set");
  const parts: string[] = [];
  const add = (label: string, pages: unknown) => {
    const list = Array.isArray(pages) ? pages.filter((page) => Number.isInteger(page)) : [];
    if (list.length > 0) parts.push(`${label}: ${list.join(", ")}.`);
  };
  add("Duplicate pages", record?.duplicate);
  add("Missing pages", record?.missing);
  add("Pages outside the PDF", record?.out_of_range);
  return parts.length === 0 ? "The page set does not match the PDF." : parts.join(" ");
}

/**
 * The read status of every stored file with no invoice, by document: one customer's, one file's, or all.
 * A file staff closed (replaced or not audited) is "closed", whatever its runs say. An expired sample
 * audit's files are always left out: nothing read from them, not even a conflicting invoice number, is
 * shown once the sample expired, whether or not the purge has run yet.
 */
export async function readFileStatuses(
  sql: ReviewSql,
  by: { customerId?: string; documentId?: string } = {},
): Promise<Map<string, ReadStatus>> {
  const scope = `NOT EXISTS (SELECT 1 FROM "Invoice" i WHERE i.document_id = d.id)
       AND ($1::uuid IS NULL OR d.customer_id = $1::uuid)
       AND ($2::uuid IS NULL OR d.id = $2::uuid)
       AND ${NOT_EXPIRED_PROSPECT_SQL}`;
  const values = [by.customerId ?? null, by.documentId ?? null];
  const files = await sql.query<{ id: string; customer_id: string; kind: string }>(
    `SELECT d.id, d.customer_id, c.kind
     FROM "Document" d
     JOIN "Customer" c ON c.id = d.customer_id
     WHERE ${scope}`,
    values,
  );
  if (files.rows.length === 0) return new Map();
  const ids = files.rows.map((row) => row.id);
  const found = await sql.query<{
    id: string;
    document_id: string;
    finished_at: string | Date | null;
    attempts: number;
    leased: boolean;
    stopped: boolean;
    page_records: unknown;
    manual_pages: number[] | null;
    stamp: string;
  }>(
    `SELECT r.id, r.document_id, r.finished_at, r.attempts, r.lease_token IS NOT NULL AS leased,
            -- A run that crashed on its last try, or one that staff ended by closing its file (close_file).
            (${STOPPED_SQL} OR EXISTS (SELECT 1 FROM "FileClosure" fc WHERE fc.ended_run_id = r.id)) AS stopped,
            r.page_records, manual_entry_pages(r.page_records) AS manual_pages,
            md5(concat_ws('|', manual_entry_run_stamp(r.id), r.leased_at::text)) AS stamp
     FROM "ProcessingRun" r
     WHERE r.kind = 'extract' AND r.document_id = ANY($1::uuid[])
     ORDER BY r.started_at DESC, r.id DESC`,
    [ids],
  );
  const conflicts = await sql.query<{ processing_run_id: string; field: string; page: number; value: string }>(
    `SELECT processing_run_id, field, page, value FROM "DocumentConflict" WHERE document_id = ANY($1::uuid[]) ORDER BY page, field, id`,
    [ids],
  );
  const runs = new Map<string, ReadRun[]>();
  for (const row of found.rows) {
    const list = runs.get(row.document_id) ?? [];
    list.push({
      id: row.id,
      finishedAt: row.finished_at === null ? null : instant(row.finished_at),
      attempts: Number(row.attempts),
      leased: row.leased === true,
      stopped: row.stopped === true,
      pageRecords: row.page_records,
      manualPages: row.manual_pages?.map(Number) ?? null,
      stamp: row.stamp,
    });
    runs.set(row.document_id, list);
  }
  const closures = await readClosures(sql, ids);
  const statuses = new Map<string, ReadStatus>();
  for (const row of files.rows) {
    const closure = closures.get(row.id);
    if (closure !== undefined) {
      statuses.set(row.id, { kind: "closed", closure });
      continue;
    }
    const status = readStatus({ customerId: row.customer_id, documentId: row.id, prospect: row.kind === "prospect" }, runs.get(row.id) ?? []);
    if (status.kind === "failed") {
      status.failure.conflicts = conflicts.rows
        .filter((conflict) => conflict.processing_run_id === status.failure.runId)
        .map((conflict) => ({ field: conflict.field, page: conflict.page, text: conflict.value }));
    }
    statuses.set(row.id, status);
  }
  return statuses;
}

/** The live closure of each of these files, with the files that replace it. */
export async function readClosures(sql: ReviewSql, documentIds: readonly string[]): Promise<Map<string, FileClosureView>> {
  if (documentIds.length === 0) return new Map();
  const found = await sql.query<{
    id: string;
    customer_id: string;
    document_id: string;
    outcome: string;
    reason: string | null;
    staff_note: string | null;
    prior_state: string;
    closed_by_name: string;
    closed_at: string | Date;
    replacements: { document_id: string; file_name: string | null }[] | null;
  }>(
    `SELECT fc.id, fc.customer_id, fc.document_id, fc.outcome, fc.reason, fc.staff_note, fc.prior_state, fc.closed_by_name, fc.closed_at,
            (SELECT jsonb_agg(jsonb_build_object('document_id', d.id, 'file_name', ${FILE_NAME}) ORDER BY d.received_at, d.id)
             FROM "FileReplacement" fr JOIN "Document" d ON d.id = fr.replacement_document_id
             WHERE fr.closure_id = fc.id) AS replacements
     FROM "FileClosure" fc
     WHERE fc.document_id = ANY($1::uuid[]) AND fc.undone_at IS NULL`,
    [documentIds],
  );
  const closures = new Map<string, FileClosureView>();
  for (const row of found.rows) {
    closures.set(row.document_id, {
      id: row.id,
      customerId: row.customer_id,
      documentId: row.document_id,
      outcome: row.outcome === "replaced" ? "replaced" : "not_audited",
      reason: row.reason,
      staffNote: row.staff_note,
      priorState: row.prior_state === "manual" ? "manual" : "failed",
      by: row.closed_by_name,
      at: instant(row.closed_at),
      replacements: (row.replacements ?? []).map((item) => ({ documentId: item.document_id, fileName: item.file_name })),
    });
  }
  return closures;
}

function instant(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}
