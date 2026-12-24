import { CUSTOMER_LABEL_SQL, NOT_EXPIRED_PROSPECT_SQL } from "./customer-label";
import { CLOSE_NOTE_MAX, CLOSE_REASON_MAX } from "./file-closure-text";
import { FILE_NAME } from "./manual-entry";
import { readClosures, readFileStatuses, type FileClosureView, type ReadStatus } from "./read-status";
import { reviewMessage } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/**
 * Closing a stored file that will not read (the closure PR after PR 146). Staff mark it replaced by other
 * files of the same customer, or close it as not audited with a reason the customer sees. The database
 * function close_file checks every condition under the customer lock; undo_file_closure undoes one decision.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CloseOutcome = "replaced" | "not_audited";

export type CloseInput = {
  customerId: string;
  documentId: string;
  outcome: CloseOutcome;
  /** The customer-visible reason. Required for not_audited. */
  reason: string;
  /** Staff only. */
  staffNote: string;
  /** The files that replace this one. Required for replaced. */
  replacements: readonly string[];
  /** Staff's confirmation that the replacements cover everything in the original. Required for replaced. */
  coversAll: boolean;
  reviewer: Reviewer;
};

export type CloseResult = { ok: true; closureId: string } | { ok: false; message: string };

/** Closes one file through close_file(). Every refusal is the database's own sentence. */
export async function closeFile(sql: ReviewSql, input: CloseInput): Promise<CloseResult> {
  if (!UUID.test(input.customerId) || !UUID.test(input.documentId)) return { ok: false, message: "That file was not found." };
  if (input.replacements.some((id) => !UUID.test(id))) return { ok: false, message: "That replacement file was not found." };
  const reason = input.reason.trim();
  const note = input.staffNote.trim();
  if (input.outcome === "not_audited" && reason === "") return { ok: false, message: "Enter the reason the customer will see." };
  if (reason.length > CLOSE_REASON_MAX) return { ok: false, message: "Keep the reason to 500 characters." };
  if (note.length > CLOSE_NOTE_MAX) return { ok: false, message: "Keep the staff note to 2,000 characters." };
  try {
    const result = await sql.query<{ id: string }>(
      `SELECT close_file($1::uuid, $2::uuid, $3, $4, $5, $6::uuid[], $7::boolean, $8, $9) AS id`,
      [
        input.customerId,
        input.documentId,
        input.outcome,
        input.outcome === "not_audited" ? reason : null,
        note === "" ? null : note,
        [...input.replacements],
        input.coversAll,
        input.reviewer.sub,
        input.reviewer.name,
      ],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) return { ok: false, message: "The file was not closed." };
    return { ok: true, closureId: id };
  } catch (error) {
    const message = refusal(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

/**
 * Undoes the closure the page showed (closureId). The database refuses if a different closure is live now.
 * The file returns to Could not be read or Needs manual entry; nothing is read again by itself.
 */
export async function undoFileClosure(
  sql: ReviewSql,
  input: { customerId: string; documentId: string; closureId: string; reviewer: Reviewer },
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!UUID.test(input.customerId) || !UUID.test(input.documentId)) return { ok: false, message: "That file was not found." };
  if (!UUID.test(input.closureId)) return { ok: false, message: "This changed since you opened it. Reload." };
  try {
    await sql.query(`SELECT undo_file_closure($1::uuid, $2::uuid, $3::uuid, $4, $5)`, [
      input.customerId,
      input.documentId,
      input.closureId,
      input.reviewer.sub,
      input.reviewer.name,
    ]);
    return { ok: true };
  } catch (error) {
    const message = refusal(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

/** The database's refusals: its own RAISE sentences, and the state codes the guards use. */
function refusal(error: unknown): string | null {
  if (error instanceof Error && "code" in error && error.code === "55000") return error.message;
  return reviewMessage(error);
}

/** A stored file of the customer that could stand in for a closed one, as the picker lists it. */
export type ReplacementCandidate = {
  documentId: string;
  fileName: string | null;
  receivedAt: string;
  /** Where it stands: Approved, In review, Being read, Needs manual entry, Could not be read. */
  state: string;
};

/** The page that closes one file: the file, where it stands, and the other files that could replace it. */
export type CloseView = {
  customerId: string;
  customer: string;
  prospect: boolean;
  documentId: string;
  fileName: string | null;
  receivedAt: string;
  /** Null when the file has an invoice: it cannot be closed. */
  status: ReadStatus | null;
  candidates: ReplacementCandidate[];
};

export async function readCloseView(sql: ReviewSql, documentId: string): Promise<CloseView | null> {
  if (!UUID.test(documentId)) return null;
  const found = await sql.query<{ customer_id: string; display_name: string; kind: string; file_name: string | null; received_at: string | Date }>(
    `SELECT d.customer_id, ${CUSTOMER_LABEL_SQL}, c.kind, ${FILE_NAME} AS file_name, d.received_at
     FROM "Document" d JOIN "Customer" c ON c.id = d.customer_id
     WHERE d.id = $1::uuid AND ${NOT_EXPIRED_PROSPECT_SQL}`,
    [documentId],
  );
  const doc = found.rows[0];
  if (doc === undefined) return null;
  const prospect = doc.kind === "prospect";
  const status = (await readFileStatuses(sql, { documentId })).get(documentId.toLowerCase()) ?? null;
  // Every other stored file of the customer that is not closed now. A sample audit's come from the same request,
  // which is every file of the prospect. Each is shown with where it stands, so staff can tell what they choose.
  const others = await sql.query<{ id: string; file_name: string | null; received_at: string | Date; approved: boolean | null; has_invoice: boolean }>(
    `SELECT d.id, ${FILE_NAME} AS file_name, d.received_at,
            (SELECT bool_or(invoice_is_approved(i.customer_id, i.id)) FROM "Invoice" i WHERE i.document_id = d.id) AS approved,
            EXISTS (SELECT 1 FROM "Invoice" i WHERE i.document_id = d.id) AS has_invoice
     FROM "Document" d
     WHERE d.customer_id = $1::uuid AND d.id <> $2::uuid AND file_closure_id(d.id) IS NULL
       AND ($3::boolean IS NOT TRUE OR EXISTS (
         SELECT 1 FROM "SampleIntake" a JOIN "SampleIntake" b ON b.submission_id = a.submission_id
         WHERE a.document_id = $2::uuid AND b.document_id = d.id))
     ORDER BY d.received_at, d.id`,
    [doc.customer_id, documentId, prospect],
  );
  const statuses = others.rows.length === 0 ? new Map<string, ReadStatus>() : await readFileStatuses(sql, { customerId: doc.customer_id });
  return {
    customerId: doc.customer_id,
    customer: doc.display_name,
    prospect,
    documentId,
    fileName: doc.file_name,
    receivedAt: instant(doc.received_at),
    status,
    candidates: others.rows.map((row) => ({
      documentId: row.id,
      fileName: row.file_name,
      receivedAt: instant(row.received_at),
      state: row.has_invoice ? (row.approved === true ? "Approved" : "In review") : stateLabel(statuses.get(row.id)),
    })),
  };
}

function stateLabel(status: ReadStatus | undefined): string {
  if (status === undefined || status.kind === "reading") return "Being read";
  if (status.kind === "manual") return "Needs manual entry";
  if (status.kind === "failed") return "Could not be read";
  return status.closure.outcome === "replaced" ? "Replaced" : "Not audited";
}

/** A closed file, as the review queue's "Set aside or replaced" tab and the customer page list it. */
export type ClosedFile = {
  documentId: string;
  customerId: string;
  customer: string;
  fileName: string | null;
  receivedAt: string;
  closure: FileClosureView;
};

/** Every file with a live closure: one customer's, or all. An expired sample audit's are left out. */
export async function readClosedFiles(sql: ReviewSql, by: { customerId?: string } = {}): Promise<ClosedFile[]> {
  const files = await sql.query<{ id: string; customer_id: string; display_name: string; file_name: string | null; received_at: string | Date }>(
    `SELECT d.id, d.customer_id, ${CUSTOMER_LABEL_SQL}, ${FILE_NAME} AS file_name, d.received_at
     FROM "Document" d
     JOIN "Customer" c ON c.id = d.customer_id
     JOIN "FileClosure" fc ON fc.document_id = d.id AND fc.undone_at IS NULL
     WHERE ($1::uuid IS NULL OR d.customer_id = $1::uuid) AND ${NOT_EXPIRED_PROSPECT_SQL}
     ORDER BY fc.closed_at DESC, d.id`,
    [by.customerId ?? null],
  );
  if (files.rows.length === 0) return [];
  const closures = await readClosures(sql, files.rows.map((row) => row.id));
  return files.rows.flatMap((row) => {
    const closure = closures.get(row.id);
    if (closure === undefined) return [];
    return [{ documentId: row.id, customerId: row.customer_id, customer: row.display_name, fileName: row.file_name, receivedAt: instant(row.received_at), closure }];
  });
}

function instant(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}
