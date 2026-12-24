import { CUSTOMER_LABEL_SQL, NOT_EXPIRED_PROSPECT_SQL } from "./customer-label";
import { ELEMENT_KEYS, ELEMENTS, type ElementKey } from "dd-core";
import {
  applyReviewCommand,
  HEADER_FIELDS,
  LINE_FIELDS,
  reviewMessage,
  rollback,
  type HeaderField,
  type LineField,
  type ReviewCommand,
} from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/**
 * Manual entry for a scanned invoice (I08). A file whose read saved no invoice because a page has no
 * text layer is typed by a person from the page image. Every value goes through the review writers.
 */

/** The finished read that made a file eligible, as the entry page shows it. */
export type ManualSource = {
  customerId: string;
  customer: string;
  documentId: string;
  fileName: string | null;
  receivedAt: string;
  runId: string;
  /** manual_entry_run_stamp() for that read. start_manual_entry refuses if it changed. */
  stamp: string;
  /** From the stored worker page records, never from the browser. */
  pages: number[];
};

/** Where one stored file stands for manual entry. */
export type ManualFile =
  | { kind: "started"; invoiceId: string }
  | { kind: "eligible"; source: ManualSource }
  | { kind: "not_eligible"; customer: string; fileName: string | null };

/** The value states staff choose between. "Unreadable" is not one of them: an unreadable value stays Not entered. */
export type EntryState = "not_entered" | "present" | "not_printed" | "not_applicable";

export type EntryElement = {
  key: ElementKey;
  label: string;
  state: EntryState;
  text: string | null;
  page: number | null;
};

export type EntryLine = {
  lineId: string;
  container: string;
  charge: string;
  chargedFrom: string;
  chargedTo: string;
  days: string;
  rate: string;
  amount: string;
};

export type ManualInvoice = {
  invoiceId: string;
  customerId: string;
  customer: string;
  documentId: string;
  fileName: string | null;
  pageCount: number;
  reviewRevision: string;
  startedBy: string;
  startedAt: string;
  header: Record<HeaderField, { value: string; page: number | null }>;
  elements: EntryElement[];
  lines: EntryLine[];
  /** Applicable elements that are Present or Confirmed not printed. */
  entered: number;
  applicable: number;
  /** Null when entry is open. Otherwise the reason it is view-only here. */
  locked: "replaced" | "set_aside" | "approved" | null;
  setAside: { id: string; reason: string; by: string } | null;
  incomplete: boolean;
};

/** The file name a person uploaded: the portal upload, the staff upload audit, or the sample audit file. Needs Document as `d`. */
export const FILE_NAME = `COALESCE(
  (SELECT u.file_name FROM "PortalUpload" u WHERE u.document_id = d.id AND u.customer_id = d.customer_id LIMIT 1),
  (SELECT e.payload->>'file_name' FROM "AuditEvent" e
   WHERE e.customer_id = d.customer_id AND e.action = 'upload_received' AND e.payload->>'document_id' = d.id::text
   ORDER BY e.at, e.id LIMIT 1),
  (SELECT f.file_name FROM "SampleIntake" si JOIN "SampleFile" f ON f.id = si.file_id
   WHERE si.document_id = d.id AND si.customer_id = d.customer_id ORDER BY f.position LIMIT 1)
)`;

/** Reads one stored file for the entry page. Null when it does not exist. */
export async function readManualFile(sql: ReviewSql, documentId: string): Promise<ManualFile | null> {
  if (!isUuid(documentId)) return null;
  const found = await sql.query<{
    customer_id: string;
    display_name: string;
    file_name: string | null;
    received_at: string | Date;
    manual_invoice: string | null;
    has_invoice: boolean;
    active: boolean;
    closed: boolean;
  }>(
    `SELECT d.customer_id, ${CUSTOMER_LABEL_SQL}, ${FILE_NAME} AS file_name, d.received_at,
            (SELECT m.invoice_id FROM "ManualEntry" m WHERE m.document_id = d.id) AS manual_invoice,
            EXISTS (SELECT 1 FROM "Invoice" i WHERE i.document_id = d.id) AS has_invoice,
            EXISTS (SELECT 1 FROM "ProcessingRun" r WHERE r.document_id = d.id AND r.finished_at IS NULL) AS active,
            file_closure_id(d.id) IS NOT NULL AS closed
     FROM "Document" d
     JOIN "Customer" c ON c.id = d.customer_id
     WHERE d.id = $1::uuid AND ${NOT_EXPIRED_PROSPECT_SQL}`,
    [documentId],
  );
  const doc = found.rows[0];
  if (doc === undefined) return null;
  if (doc.manual_invoice !== null) return { kind: "started", invoiceId: doc.manual_invoice };
  const notEligible: ManualFile = { kind: "not_eligible", customer: doc.display_name, fileName: doc.file_name };
  // A file staff closed (replaced or not audited) is not entered until the closure is undone.
  if (doc.has_invoice || doc.active || doc.closed) return notEligible;
  const runs = await sql.query<{ id: string; stamp: string; pages: number[] | null; invoice_id: string | null }>(
    `SELECT r.id, manual_entry_run_stamp(r.id) AS stamp, manual_entry_pages(r.page_records) AS pages, r.invoice_id
     FROM "ProcessingRun" r
     WHERE r.document_id = $1::uuid AND r.customer_id = $2::uuid AND r.kind = 'extract' AND r.finished_at IS NOT NULL
     ORDER BY r.finished_at DESC, r.id DESC
     LIMIT 1`,
    [documentId, doc.customer_id],
  );
  const run = runs.rows[0];
  if (run === undefined || run.invoice_id !== null || run.pages === null) return notEligible;
  return {
    kind: "eligible",
    source: {
      customerId: doc.customer_id,
      customer: doc.display_name,
      documentId,
      fileName: doc.file_name,
      receivedAt: instant(doc.received_at),
      runId: run.id,
      stamp: run.stamp,
      pages: run.pages.map(Number),
    },
  };
}

/**
 * Entry can't start without all four header values. Nothing is ever filled in for a value a person
 * can't read, so such a file stays under Needs manual entry.
 */
export const HEADER_UNREADABLE =
  "Enter the invoice number, carrier, billed party and currency first. If one of them can't be read on any page, this file can't be entered by hand yet. Leave it under Needs manual entry.";

export type StartInput = {
  documentId: string;
  runId: string;
  stamp: string;
  /** Each header value with the page it was typed from. */
  header: Record<HeaderField, { value: string; page: number }>;
  reviewer: Reviewer;
};

/** Creates the invoice shell and saves its typed header in one transaction, through start_manual_entry. */
export async function startManualEntry(
  sql: ReviewSql,
  input: StartInput,
): Promise<{ ok: true; invoiceId: string } | { ok: false; message: string }> {
  if (!isUuid(input.documentId) || !isUuid(input.runId)) return { ok: false, message: "That file was not found." };
  for (const field of HEADER_FIELDS) {
    const typed = input.header[field];
    if (typed === undefined || typeof typed.value !== "string" || typed.value.trim() === "") {
      return { ok: false, message: HEADER_UNREADABLE };
    }
    if (!Number.isInteger(typed.page) || typed.page < 1) return { ok: false, message: "That page is not in this file." };
  }
  try {
    const owner = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Document" WHERE id = $1::uuid`, [
      input.documentId,
    ]);
    const customerId = owner.rows[0]?.customer_id;
    if (customerId === undefined) return { ok: false, message: "That file was not found." };
    const created = await sql.query<{ id: string }>(
      `SELECT start_manual_entry($1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, $6, $7) AS id`,
      [
        customerId,
        input.documentId,
        input.runId,
        input.stamp,
        JSON.stringify({
          invoice_number: { value: input.header.invoice_number.value.trim(), page: input.header.invoice_number.page },
          billing_party: { value: input.header.billing_party.value.trim(), page: input.header.billing_party.page },
          billed_party: { value: input.header.billed_party.value.trim(), page: input.header.billed_party.page },
          currency: { value: input.header.currency.value.trim().toUpperCase(), page: input.header.currency.page },
        }),
        input.reviewer.sub,
        input.reviewer.name,
      ],
    );
    const id = created.rows[0]?.id;
    if (id === undefined) return { ok: false, message: "The invoice was not saved." };
    return { ok: true, invoiceId: id };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

/**
 * The only review commands manual entry sends: a typed value with its page, Confirmed not printed,
 * a header correction, and a typed charge line. Never verify, pick, remove or "nothing is printed".
 */
export function isManualCommand(command: ReviewCommand): boolean {
  if (command.kind === "element") {
    return command.action === "mark_present" || command.action === "correct" || command.action === "confirm_absent";
  }
  if (command.kind === "header") return command.action === "correct";
  return command.kind === "add_line" || command.kind === "line_correct";
}

/**
 * Saves the values typed on one page, in one transaction. manual_entry_guard runs first, under the
 * customer and invoice locks the writers take, so a set-aside or replacement in between is refused.
 * The first write must match the revision the page showed. Nothing here acknowledges a page or approves.
 */
export async function saveManualValues(
  sql: ReviewSql,
  input: { invoiceId: string; expectedRevision: number; commands: readonly ReviewCommand[]; reviewer: Reviewer },
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!isUuid(input.invoiceId)) return { ok: false, message: "That invoice was not found." };
  if (input.commands.length === 0) return { ok: false, message: "Type a value or mark one missing first." };
  if (input.commands.length > 40) return { ok: false, message: "Save fewer values at once." };
  if (!input.commands.every(isManualCommand)) return { ok: false, message: "That review action is not known." };
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    return { ok: false, message: "This invoice changed. Reload it and try again." };
  }
  try {
    await sql.query("BEGIN");
    const owner = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1::uuid`, [
      input.invoiceId,
    ]);
    const customerId = owner.rows[0]?.customer_id;
    if (customerId === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, message: "That invoice was not found." };
    }
    await sql.query(`SELECT manual_entry_guard($1::uuid, $2::uuid)`, [customerId, input.invoiceId]);
    let expected = input.expectedRevision;
    for (const [index, command] of input.commands.entries()) {
      const current = await sql.query<{ currency: string; review_revision: string }>(
        `SELECT currency, review_revision::text AS review_revision FROM "Invoice" WHERE id = $1::uuid`,
        [input.invoiceId],
      );
      const row = current.rows[0];
      if (row === undefined) throw new Error("The invoice disappeared.");
      // Later writes in this save follow the revision the earlier ones made, under the same locks.
      if (index > 0) expected = Number(row.review_revision);
      try {
        await applyReviewCommand(sql, {
          customerId,
          currency: row.currency,
          invoiceId: input.invoiceId,
          expectedRevision: expected,
          command,
          reviewer: input.reviewer,
        });
      } catch (error) {
        const message = reviewMessage(error);
        if (message === null) throw error;
        await rollback(sql);
        return { ok: false, message: `${commandLabel(command)}: ${message} Nothing on this page was saved.` };
      }
    }
    await sql.query("COMMIT");
    return { ok: true };
  } catch (error) {
    await rollback(sql);
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

/** Reads a manual invoice for the entry page. Null when the invoice is not a manual one. */
export async function readManualInvoice(sql: ReviewSql, invoiceId: string): Promise<ManualInvoice | null> {
  if (!isUuid(invoiceId)) return null;
  const found = await sql.query<{
    customer_id: string;
    display_name: string;
    document_id: string;
    file_name: string | null;
    page_count: number;
    review_revision: string;
    started_by_name: string;
    started_at: string | Date;
    invoice_number: string;
    billing_party: string;
    billed_party: string;
    currency: string;
    header_verification: unknown;
    replaced: boolean;
    approved: boolean;
    aside_id: string | null;
    aside_reason: string | null;
    aside_by: string | null;
    incomplete: boolean;
  }>(
    `SELECT i.customer_id, ${CUSTOMER_LABEL_SQL}, i.document_id, ${FILE_NAME} AS file_name, i.page_count,
            i.review_revision::text AS review_revision, m.started_by_name, m.started_at,
            i.invoice_number, i.billing_party, i.billed_party, i.currency, i.header_verification,
            invoice_replaced(i.id) AS replaced, invoice_is_approved(i.customer_id, i.id) AS approved,
            sa.id AS aside_id, sa.reason AS aside_reason, sa.set_by_name AS aside_by,
            manual_entry_incomplete(i.id) AS incomplete
     FROM "ManualEntry" m
     JOIN "Invoice" i ON i.id = m.invoice_id AND i.customer_id = m.customer_id
     JOIN "Document" d ON d.id = i.document_id AND d.customer_id = i.customer_id
     JOIN "Customer" c ON c.id = i.customer_id
     LEFT JOIN "InvoiceSetAside" sa ON sa.invoice_id = i.id AND sa.undone_at IS NULL
     WHERE m.invoice_id = $1::uuid`,
    [invoiceId],
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  const values = await sql.query<{ element_key: string; state: string; text: string | null; page: number | null }>(
    `SELECT element_key, state, text, page FROM "ElementValue" WHERE invoice_id = $1::uuid`,
    [invoiceId],
  );
  const byKey = new Map(values.rows.map((value) => [value.element_key, value]));
  const elements: EntryElement[] = ELEMENT_KEYS.map((key) => {
    const stored = byKey.get(key);
    return {
      key,
      label: ELEMENTS[key].label,
      state: entryState(stored?.state),
      text: stored?.state === "present" ? (stored.text ?? null) : null,
      page: stored?.state === "present" ? (stored.page ?? null) : null,
    };
  });
  const lines = await sql.query<{
    line_id: string;
    container: string;
    charge: string;
    charged_from: string;
    charged_to: string;
    days: number;
    rate: string;
    amount: string;
  }>(
    `SELECT line_id, container, charge, charged_from::text AS charged_from, charged_to::text AS charged_to,
            days, rate::text AS rate, amount::text AS amount
     FROM "ChargeLine"
     WHERE invoice_id = $1::uuid AND retired = false
     ORDER BY line_id`,
    [invoiceId],
  );
  const applicable = elements.filter((element) => element.state !== "not_applicable");
  return {
    invoiceId,
    customerId: row.customer_id,
    customer: row.display_name,
    documentId: row.document_id,
    fileName: row.file_name,
    pageCount: row.page_count,
    reviewRevision: row.review_revision,
    startedBy: row.started_by_name,
    startedAt: instant(row.started_at),
    header: headerOf(row),
    elements,
    lines: lines.rows.map((line) => ({
      lineId: line.line_id,
      container: line.container,
      charge: line.charge,
      chargedFrom: line.charged_from,
      chargedTo: line.charged_to,
      days: String(line.days),
      rate: line.rate,
      amount: line.amount,
    })),
    entered: applicable.filter((element) => element.state === "present" || element.state === "not_printed").length,
    applicable: applicable.length,
    locked: row.replaced ? "replaced" : row.aside_id !== null ? "set_aside" : row.approved ? "approved" : null,
    setAside: row.aside_id === null ? null : { id: row.aside_id, reason: row.aside_reason ?? "", by: row.aside_by ?? "" },
    incomplete: row.incomplete,
  };
}

/** Who started manual entry on an invoice, for the review screen. Null when it was read automatically. */
export async function readManualOrigin(sql: ReviewSql, invoiceId: string): Promise<{ by: string } | null> {
  if (!isUuid(invoiceId)) return null;
  const found = await sql.query<{ started_by_name: string }>(
    `SELECT started_by_name FROM "ManualEntry" WHERE invoice_id = $1::uuid`,
    [invoiceId],
  );
  const row = found.rows[0];
  return row === undefined ? null : { by: row.started_by_name };
}

function entryState(state: string | undefined): EntryState {
  if (state === "present") return "present";
  if (state === "confirmed_absent") return "not_printed";
  if (state === "not_applicable") return "not_applicable";
  // suggested_absent on a manual invoice is the shell's undecided state, never a decision.
  return "not_entered";
}

function headerOf(row: {
  invoice_number: string;
  billing_party: string;
  billed_party: string;
  currency: string;
  header_verification: unknown;
}): ManualInvoice["header"] {
  const verification = isRecord(row.header_verification) ? row.header_verification : {};
  const pageOf = (field: HeaderField): number | null => {
    const entry = verification[field];
    if (!isRecord(entry)) return null;
    return typeof entry.page === "number" ? entry.page : null;
  };
  return {
    invoice_number: { value: row.invoice_number, page: pageOf("invoice_number") },
    billing_party: { value: row.billing_party, page: pageOf("billing_party") },
    billed_party: { value: row.billed_party, page: pageOf("billed_party") },
    currency: { value: row.currency, page: pageOf("currency") },
  };
}

const HEADER_LABELS: Record<HeaderField, string> = {
  invoice_number: "Invoice number",
  billing_party: "Carrier",
  billed_party: "Billed party",
  currency: "Currency",
};

const LINE_LABELS: Record<LineField, string> = {
  container: "Container",
  charge: "Charge",
  charged_from: "From",
  charged_to: "To",
  days: "Days",
  rate: "Rate",
  amount: "Amount",
};

export { HEADER_LABELS, LINE_LABELS, LINE_FIELDS };

function commandLabel(command: ReviewCommand): string {
  if (command.kind === "element") return ELEMENTS[command.key].label;
  if (command.kind === "header") return HEADER_LABELS[command.field];
  if (command.kind === "line_correct") return `${command.lineId} ${LINE_LABELS[command.field].toLowerCase()}`;
  return "New charge line";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function instant(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}
