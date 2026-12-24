import { Client } from "pg";
import { FILE_NAME } from "./manual-entry";
import { readClosedFiles, type ClosedFile } from "./file-closure";
import {
  UNCONFIGURED_BILLING_PARTY,
  billingPartyListed,
  customerConfigSchema,
  type CustomerConfig,
  type SavedDecision,
} from "dd-core";
import {
  approvalOf,
  latestParty,
  partyInConfig,
  partyOptions,
  shownPartyId,
  type BillingPartyPayload,
  type CurrentApproval,
  type PartyOption,
} from "./billing-party";
import { readFindingMismatches } from "./finding-status";
import { reviewMessage } from "./review-actions";
import type { Reviewer } from "./session";
import {
  readDecisions,
  rereadNotes,
  reviewQueue,
  type FinishedRun,
  type QueueInvoice,
  type QueueSource,
  type StoredElement,
} from "./review-view";
import { readFileStatuses, type ReadFailure } from "./read-status";
import { CUSTOMER_LABEL_SQL, NOT_EXPIRED_PROSPECT_SQL } from "./customer-label";

/** A scanned file waiting to be typed by hand. */
export type ManualDocument = {
  id: string;
  customer: string;
  receivedAt: string;
  /** The uploaded file name, when one was recorded. */
  fileName?: string;
  /** From the stored page records, when they qualify for manual entry (manual_entry_pages). */
  pageCount?: number;
  /** True when they qualify. The queue offers Enter. */
  enterable: boolean;
};

/** A file whose read failed. */
export type FailedDocument = { id: string; customer: string; receivedAt: string; fileName?: string; failure: ReadFailure };

export type ReviewSql = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: T[] }>;
};

export type ChargeLineView = {
  id: string;
  container: string;
  from: string;
  to: string;
  days: number;
  rate: string;
  amount: string;
  currency: string;
  grounded: boolean | null;
};

export type LoadedInvoice = {
  id: string;
  customerId: string;
  customer: string;
  invoiceNumber: string;
  billingParty: string;
  billedParty: string;
  currency: string;
  invoiceDate: string | null;
  pageCount: number;
  documentHash: string;
  reviewRevision: string;
  rows: StoredElement[];
  lines: ChargeLineView[];
  decisions: SavedDecision[];
  approved: boolean;
  /** The current approval's event payload, from current_approval(). Null when not currently approved. */
  approval: CurrentApproval | null;
};

type HeaderRow = {
  customer_id: string;
  invoice_number: string;
  billing_party: string;
  billed_party: string;
  currency: string;
  invoice_date: string | null;
  page_count: number;
  display_name: string;
  sha256: string;
  review_revision: string;
  approved: boolean;
  approval: unknown;
};

const NOT_FOUND = "That invoice was not found.";
const NO_SETTINGS = "This customer has no settings.";
const NO_SETTINGS_YET = "No settings yet. Add them in customer settings.";
const NO_PARTY = "Choose a billing party before approving.";
const STALE_REVISION = "This invoice changed. Reload it and try again.";
const NOT_IN_SETTINGS = "That billing party is not in the current settings.";
const ALREADY_SET = "A billing party is already set.";
const NOT_APPROVED = "That invoice is not approved.";

export type BillingChoice = {
  options: PartyOption[];
  /** The settings version the options came from. The approve form sends it back. Null with no settings. */
  settingsVersion: number | null;
  chosenPartyId: string | null;
  canBackfill: boolean;
  /** The chosen party is not named in the current settings. Null when it is, or when none is chosen. */
  partyNote: string | null;
};

/** A replaced original or a set-aside invoice. Kept for history, never waiting for approval. */
export type AsideInvoice = {
  id: string;
  customer: string;
  invoiceNumber: string;
  billingParty: string;
  pageCount: number;
  createdAt: string;
  kind: "replaced" | "set_aside";
  reason: string | null;
};

export const REREAD_QUEUED_NOTE = "A re-read is queued.";
export const MANUAL_OPEN_NOTE = "Typed from a scan. Entry not finished.";
export const MANUAL_DONE_NOTE = "Typed from a scan.";
export const REREAD_FAILED_NOTE = "A re-read failed. If it still can't be read, set it aside.";

export async function withReviewDb<T>(run: (sql: ReviewSql) => Promise<T>): Promise<T | null> {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === "") return null;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run({
      query: async <T extends Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
        const result = await client.query(text, values === undefined ? undefined : [...values]);
        return { rows: result.rows as T[] };
      },
    });
  } finally {
    await client.end();
  }
}

export async function readQueue(
  sql: ReviewSql,
): Promise<{
  invoices: QueueInvoice[];
  manual: ManualDocument[];
  failed: FailedDocument[];
  mismatches: { customerId: string; invoiceId: string; message: string }[];
  rereadNotes: Record<string, string>;
  aside: AsideInvoice[];
  /** Files staff closed as replaced or not audited. Listed with the set-aside invoices, with Undo. */
  closed: ClosedFile[];
  /** Invoice id to document id, for manual invoices whose entry isn't finished. The queue offers Resume entry. */
  resume: Record<string, string>;
}> {
  const invoices = await sql.query<{
    id: string;
    customer_id: string;
    invoice_number: string;
    billing_party: string;
    billed_party: string;
    currency: string;
    page_count: number;
    created_at: string | Date;
    display_name: string;
    sha256: string;
    approved: boolean;
    aside_reason: string | null;
    reread_outcome: string | null;
    has_reread: boolean;
  }>(
    `SELECT i.id, i.customer_id, i.invoice_number, i.billing_party, i.billed_party, i.currency,
            i.page_count, i.created_at, ${CUSTOMER_LABEL_SQL}, d.sha256,
            invoice_is_approved(i.customer_id, i.id) AS approved,
            sa.reason AS aside_reason, rr.outcome AS reread_outcome, rr.id IS NOT NULL AS has_reread
     FROM "Invoice" i
     JOIN "Customer" c ON c.id = i.customer_id
     JOIN "Document" d ON d.id = i.document_id
     LEFT JOIN "InvoiceSetAside" sa ON sa.invoice_id = i.id AND sa.undone_at IS NULL
     LEFT JOIN LATERAL (
       SELECT r.id, r.outcome FROM "InvoiceReread" r WHERE r.invoice_id = i.id ORDER BY r.queued_at DESC, r.id DESC LIMIT 1
     ) rr ON true
     WHERE ${NOT_EXPIRED_PROSPECT_SQL}
     ORDER BY i.created_at ASC, i.id ASC`,
  );
  // A replaced original and a set-aside invoice are not waiting for approval. They are listed apart.
  const aside: AsideInvoice[] = invoices.rows
    .filter((row) => row.reread_outcome === "replaced" || row.aside_reason !== null)
    .map((row) => ({
      id: row.id,
      customer: row.display_name,
      invoiceNumber: row.invoice_number,
      billingParty: row.billing_party,
      pageCount: row.page_count,
      createdAt: instant(row.created_at),
      kind: row.reread_outcome === "replaced" ? "replaced" : "set_aside",
      reason: row.reread_outcome === "replaced" ? null : row.aside_reason,
    }));
  const asideIds = new Set(aside.map((row) => row.id));
  const rereadState = new Map<string, string>();
  for (const row of invoices.rows) {
    if (asideIds.has(row.id) || !row.has_reread) continue;
    rereadState.set(row.id, row.reread_outcome === null ? REREAD_QUEUED_NOTE : REREAD_FAILED_NOTE);
  }
  // Every invoice the queue may show, before the set-aside split. The runs below are read for these only.
  const listedIds = invoices.rows.map((row) => row.id);
  invoices.rows = invoices.rows.filter((row) => !asideIds.has(row.id));
  const ids = invoices.rows.map((row) => row.id);
  const elements = ids.length === 0 ? [] : await elementRows(sql, ids);
  const customerIds = [...new Set(invoices.rows.map((row) => row.customer_id))];
  const events = customerIds.length === 0 ? [] : await decisionRows(sql, customerIds);
  const byInvoice = group(elements, (row) => row.invoice_id);
  const sources: QueueSource[] = invoices.rows.map((row) => ({
    id: row.id,
    customerId: row.customer_id,
    customer: row.display_name,
    invoiceNumber: row.invoice_number,
    billingParty: row.billing_party,
    billedParty: row.billed_party,
    currency: row.currency,
    pageCount: row.page_count,
    createdAt: instant(row.created_at),
    documentHash: row.sha256,
    rows: (byInvoice.get(row.id) ?? []).map(storedElement),
    decisions: events.filter((event) => event.customer_id === row.customer_id).map((event) => event.payload),
    approved: row.approved,
  }));
  // Only runs of the invoices selected above, so an expired sample audit's runs never reach the page.
  const runs =
    listedIds.length === 0
      ? { rows: [] as { invoice_id: string; page_records: unknown }[] }
      : await sql.query<{ invoice_id: string; page_records: unknown }>(
          `SELECT invoice_id, page_records FROM "ProcessingRun" WHERE finished_at IS NOT NULL AND invoice_id = ANY($1::uuid[])`,
          [listedIds],
        );
  const finished: FinishedRun[] = runs.rows.map((row) => ({ invoiceId: row.invoice_id, pageRecords: row.page_records }));
  const { manual, failed } = await unreadFiles(sql);
  // Files whose manual entry has started. Their invoice waits for review.
  const manualRows = await sql.query<{ document_id: string; invoice_id: string; incomplete: boolean }>(
    `SELECT document_id, invoice_id, manual_entry_incomplete(invoice_id) AS incomplete FROM "ManualEntry"`,
  );
  const manualNotes = new Map(
    manualRows.rows.map((row) => [row.invoice_id, row.incomplete ? MANUAL_OPEN_NOTE : MANUAL_DONE_NOTE]),
  );
  const queued = reviewQueue(sources, finished).map((invoice) => ({
    ...invoice,
    note: rereadState.get(invoice.id) ?? manualNotes.get(invoice.id) ?? invoice.note,
  }));
  return {
    invoices: queued,
    manual,
    failed,
    mismatches: await readFindingMismatches(sql),
    rereadNotes: { ...rereadNotes(finished), ...Object.fromEntries(rereadState) },
    aside,
    closed: await readClosedFiles(sql),
    resume: Object.fromEntries(manualRows.rows.filter((row) => row.incomplete).map((row) => [row.invoice_id, row.document_id])),
  };
}

/** Files with no invoice that a person has to act on: scans to type, and failed reads. Oldest first. A closed file is neither. */
async function unreadFiles(sql: ReviewSql): Promise<{ manual: ManualDocument[]; failed: FailedDocument[] }> {
  const statuses = await readFileStatuses(sql);
  const ids = [...statuses].filter(([, status]) => status.kind === "failed" || status.kind === "manual").map(([id]) => id);
  const manual: ManualDocument[] = [];
  const failed: FailedDocument[] = [];
  if (ids.length === 0) return { manual, failed };
  const files = await sql.query<{ id: string; display_name: string; received_at: string | Date; file_name: string | null }>(
    `SELECT d.id, ${CUSTOMER_LABEL_SQL}, d.received_at, ${FILE_NAME} AS file_name
     FROM "Document" d
     JOIN "Customer" c ON c.id = d.customer_id
     WHERE d.id = ANY($1::uuid[])
     ORDER BY d.received_at, d.id`,
    [ids],
  );
  for (const row of files.rows) {
    const status = statuses.get(row.id);
    const file = {
      id: row.id,
      customer: row.display_name,
      receivedAt: instant(row.received_at),
      ...(row.file_name === null ? {} : { fileName: row.file_name }),
    };
    if (status?.kind === "failed") failed.push({ ...file, failure: status.failure });
    if (status?.kind === "manual") {
      manual.push({ ...file, ...(status.pageCount === null ? { enterable: false } : { pageCount: status.pageCount, enterable: true }) });
    }
  }
  return { manual, failed };
}

/** Null for an invoice that is not there, and for one of an expired sample audit (see sampleExpiredFor). */
export async function readInvoice(sql: ReviewSql, invoiceId: string): Promise<LoadedInvoice | null> {
  const header = await sql.query<HeaderRow>(
    `SELECT i.customer_id, i.invoice_number, i.billing_party, i.billed_party, i.currency,
            i.invoice_date::text AS invoice_date, i.page_count, i.review_revision::text AS review_revision, invoice_is_approved(i.customer_id, i.id) AS approved,
            current_approval(i.customer_id, i.id) AS approval, ${CUSTOMER_LABEL_SQL}, d.sha256
     FROM "Invoice" i
     JOIN "Customer" c ON c.id = i.customer_id
     JOIN "Document" d ON d.id = i.document_id
     WHERE i.id = $1 AND ${NOT_EXPIRED_PROSPECT_SQL}`,
    [invoiceId],
  );
  const row = header.rows[0];
  if (row === undefined) return null;
  return loadBody(sql, invoiceId, row);
}

/**
 * Approves through approve_invoice, which re-checks the revision, readiness, and carrier under the customer lock.
 * The checks here are early messages only.
 */
export async function recordApproval(
  sql: ReviewSql,
  input: { invoiceId: string; reviewer: Reviewer; expectedRevision: number; partyId: string; settingsVersion: number },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const partyId = input.partyId.trim();
  if (partyId === "") return { ok: false, message: NO_PARTY };
  const found = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1::uuid`, [
    input.invoiceId,
  ]);
  const customerId = found.rows[0]?.customer_id;
  if (customerId === undefined) return { ok: false, message: NOT_FOUND };
  const settings = await currentSettings(sql, customerId);
  if (settings === null) return { ok: false, message: NO_SETTINGS_YET };
  if (settings.version !== input.settingsVersion || !partyInConfig(settings.config, partyId)) {
    return { ok: false, message: NOT_IN_SETTINGS };
  }
  try {
    await sql.query(`SELECT approve_invoice($1::uuid, $2::uuid, $3, $4, $5::bigint, $6, $7::integer)`, [
      customerId,
      input.invoiceId,
      input.reviewer.sub,
      input.reviewer.name,
      input.expectedRevision,
      partyId,
      input.settingsVersion,
    ]);
    return { ok: true };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

export async function recordBillingParty(
  sql: ReviewSql,
  input: {
    invoiceId: string;
    /** The review revision the page showed. A choice made on an older page is refused. */
    expectedRevision: number;
    partyId: string;
    actor: string;
    reviewerSub: string;
    at: string;
    backfill: boolean;
    /** From the manual entry page: manual_entry_guard runs first, in this transaction. */
    manual?: boolean;
  },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const partyId = input.partyId.trim();
  if (input.reviewerSub.trim() === "") return { ok: false, message: "Sign in again to review invoices." };
  if (partyId === "") return { ok: false, message: "Choose a billing party." };
  try {
    await sql.query("BEGIN");
    // Lock order is customer, then invoice, the same as every review write.
    const owner = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1::uuid`, [
      input.invoiceId,
    ]);
    const customerId = owner.rows[0]?.customer_id;
    if (customerId !== undefined) {
      await sql.query(`SELECT 1 FROM "Customer" WHERE id = $1::uuid FOR UPDATE`, [customerId]);
      if (input.manual === true) {
        await sql.query(`SELECT manual_entry_guard($1::uuid, $2::uuid)`, [customerId, input.invoiceId]);
      }
    }
    const locked = await lockInvoice(sql, input.invoiceId);
    if (locked === null || locked.customer_id !== customerId) {
      await sql.query("ROLLBACK");
      return { ok: false, message: NOT_FOUND };
    }
    if (String(input.expectedRevision) !== String(locked.review_revision)) {
      await sql.query("ROLLBACK");
      return { ok: false, message: STALE_REVISION };
    }
    const body = await loadBody(sql, input.invoiceId, locked);
    const settings = await currentSettings(sql, body.customerId);
    if (settings === null) {
      await sql.query("ROLLBACK");
      return { ok: false, message: NO_SETTINGS };
    }
    if (!partyInConfig(settings.config, partyId)) {
      await sql.query("ROLLBACK");
      return { ok: false, message: NOT_IN_SETTINGS };
    }
    const existing = latestParty(await partyEventRows(sql, body.customerId), input.invoiceId);
    const hasParty = existing !== null || typeof body.approval?.party_id === "string";
    if (input.backfill) {
      if (!body.approved) {
        await sql.query("ROLLBACK");
        return { ok: false, message: NOT_APPROVED };
      }
      if (hasParty) {
        await sql.query("ROLLBACK");
        return { ok: false, message: ALREADY_SET };
      }
    } else if (body.approved) {
      // A different carrier on an approved invoice moves the review revision, which clears the approval.
      await sql.query(`SELECT change_approved_carrier($1::uuid, $2::uuid, $3::bigint, $4, $5, $6)`, [
        body.customerId,
        input.invoiceId,
        input.expectedRevision,
        partyId,
        input.reviewerSub,
        input.actor,
      ]);
      await sql.query("COMMIT");
      return { ok: true };
    }
    await insertParty(sql, body.customerId, input.actor, input.at, {
      invoice_id: input.invoiceId,
      party_id: partyId,
      settings_version: settings.version,
      reviewer_sub: input.reviewerSub,
    });
    await sql.query("COMMIT");
    return { ok: true };
  } catch (error) {
    await rollback(sql);
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

export async function readBillingChoice(sql: ReviewSql, invoice: LoadedInvoice): Promise<BillingChoice> {
  const settings = await currentSettings(sql, invoice.customerId);
  const events = await partyEventRows(sql, invoice.customerId);
  const chosenPartyId = shownPartyId(invoice.id, invoice.approval, events);
  return {
    options: settings === null ? [] : partyOptions(settings.config),
    settingsVersion: settings?.version ?? null,
    chosenPartyId,
    canBackfill: invoice.approved && chosenPartyId === null,
    partyNote:
      chosenPartyId !== null && (settings === null || !billingPartyListed(settings.config, chosenPartyId))
        ? UNCONFIGURED_BILLING_PARTY
        : null,
  };
}

async function lockInvoice(sql: ReviewSql, invoiceId: string): Promise<HeaderRow | null> {
  const header = await sql.query<HeaderRow>(
    `SELECT i.customer_id, i.invoice_number, i.billing_party, i.billed_party, i.currency,
            i.invoice_date::text AS invoice_date, i.page_count, i.review_revision::text AS review_revision, invoice_is_approved(i.customer_id, i.id) AS approved,
            current_approval(i.customer_id, i.id) AS approval, ${CUSTOMER_LABEL_SQL}, d.sha256
     FROM "Invoice" i
     JOIN "Customer" c ON c.id = i.customer_id
     JOIN "Document" d ON d.id = i.document_id
     WHERE i.id = $1 AND ${NOT_EXPIRED_PROSPECT_SQL}
     FOR UPDATE OF i`,
    [invoiceId],
  );
  return header.rows[0] ?? null;
}

async function loadBody(sql: ReviewSql, invoiceId: string, row: HeaderRow): Promise<LoadedInvoice> {
  const elements = await sql.query<ElementSql & { invoice_id?: string }>(
    `SELECT element_key, state, text, value, page, grounded
     FROM "ElementValue"
     WHERE customer_id = $1 AND invoice_id = $2
     ORDER BY element_key`,
    [row.customer_id, invoiceId],
  );
  const lines = await sql.query<{
    line_id: string;
    container: string;
    charged_from: string | Date;
    charged_to: string | Date;
    days: number;
    rate: string;
    amount: string;
    currency: string;
    grounded: boolean | null;
  }>(
    `SELECT line_id, container, charged_from::text AS charged_from, charged_to::text AS charged_to,
            days, rate::text AS rate, amount::text AS amount, currency, grounded
     FROM "ChargeLine"
     WHERE customer_id = $1 AND invoice_id = $2 AND retired = false
     ORDER BY line_id`,
    [row.customer_id, invoiceId],
  );
  const events = await sql.query<{ payload: unknown }>(
    `SELECT payload FROM "AuditEvent"
     WHERE customer_id = $1 AND action = 'review_decision'
     ORDER BY at, id`,
    [row.customer_id],
  );
  const decisions = readDecisions(
    events.rows.map((event) => event.payload),
    row.sha256,
  );
  return {
    id: invoiceId,
    customerId: row.customer_id,
    customer: row.display_name,
    invoiceNumber: row.invoice_number,
    billingParty: row.billing_party,
    billedParty: row.billed_party,
    currency: row.currency,
    invoiceDate: row.invoice_date === null ? null : row.invoice_date.slice(0, 10),
    pageCount: row.page_count,
    documentHash: row.sha256,
    reviewRevision: row.review_revision,
    rows: elements.rows.map(storedElement),
    lines: lines.rows.map((line) => ({
      id: line.line_id,
      container: line.container,
      from: calendarDay(line.charged_from),
      to: calendarDay(line.charged_to),
      days: line.days,
      rate: line.rate,
      amount: line.amount,
      currency: line.currency,
      grounded: line.grounded,
    })),
    decisions,
    approved: row.approved === true,
    approval: row.approved === true ? approvalOf(row.approval) : null,
  };
}

async function insertParty(
  sql: ReviewSql,
  customerId: string,
  actor: string,
  at: string,
  payload: BillingPartyPayload,
): Promise<void> {
  await sql.query(
    `INSERT INTO "AuditEvent" (customer_id, at, actor, action, payload)
     VALUES ($1, $2::timestamptz, $3, 'billing_party_set', $4::jsonb)`,
    [customerId, at, actor, JSON.stringify(payload)],
  );
}

type SettingsRow = { version: number | string; config: unknown };

async function currentSettings(
  sql: ReviewSql,
  customerId: string,
): Promise<{ version: number; config: CustomerConfig } | null> {
  const result = await sql.query<SettingsRow>(
    `SELECT version, config FROM "CustomerConfigVersion"
     WHERE customer_id = $1
     ORDER BY version DESC
     LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const version = typeof row.version === "number" ? row.version : Number(row.version);
  const parsed = customerConfigSchema.safeParse(row.config);
  if (!Number.isInteger(version) || version < 1 || !parsed.success) return null;
  return { version, config: parsed.data };
}

async function partyEventRows(sql: ReviewSql, customerId: string): Promise<{ payload: unknown }[]> {
  const result = await sql.query<{ payload: unknown }>(
    `SELECT payload FROM "AuditEvent"
     WHERE customer_id = $1 AND action = 'billing_party_set'
     ORDER BY at, id`,
    [customerId],
  );
  return result.rows;
}

async function elementRows(sql: ReviewSql, invoiceIds: readonly string[]): Promise<(ElementSql & { invoice_id: string })[]> {
  const result = await sql.query<ElementSql & { invoice_id: string }>(
    `SELECT invoice_id, element_key, state, text, value, page, grounded
     FROM "ElementValue"
     WHERE invoice_id = ANY($1::uuid[])`,
    [invoiceIds],
  );
  return result.rows;
}

async function decisionRows(
  sql: ReviewSql,
  customerIds: readonly string[],
): Promise<{ customer_id: string; payload: unknown }[]> {
  const result = await sql.query<{ customer_id: string; payload: unknown }>(
    `SELECT customer_id, payload FROM "AuditEvent"
     WHERE customer_id = ANY($1::uuid[]) AND action = 'review_decision'
     ORDER BY at, id`,
    [customerIds],
  );
  return result.rows;
}

type ElementSql = {
  element_key: string;
  state: string;
  text: string | null;
  value: string | null;
  page: number | null;
  grounded: boolean | null;
};

function storedElement(row: ElementSql): StoredElement {
  return {
    elementKey: row.element_key,
    state: row.state,
    text: row.text,
    value: row.value,
    page: row.page,
    grounded: row.grounded,
  };
}

function group<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const list = grouped.get(id);
    if (list === undefined) grouped.set(id, [row]);
    else list.push(row);
  }
  return grouped;
}

function instant(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function calendarDay(value: string | Date): string {
  if (value instanceof Date) {
    const month = String(value.getUTCMonth() + 1).padStart(2, "0");
    const day = String(value.getUTCDate()).padStart(2, "0");
    return `${value.getUTCFullYear()}-${month}-${day}`;
  }
  return value.slice(0, 10);
}

async function rollback(sql: ReviewSql): Promise<void> {
  try {
    await sql.query("ROLLBACK");
  } catch {
    // The original error is the one the caller sees.
  }
}
