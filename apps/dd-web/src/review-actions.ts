import { ELEMENT_KEYS, parseContainer, isUnreadable, reviewElementValue, ReviewError, type ElementKey } from "dd-core";
import type { ReviewSql } from "./review-data";
import type { Reviewer } from "./session";

/** The four header fields staff check against the page. */
export const HEADER_FIELDS = ["invoice_number", "billing_party", "billed_party", "currency"] as const;
export type HeaderField = (typeof HEADER_FIELDS)[number];

/** The seven fields on each live charge line. */
export const LINE_FIELDS = ["container", "charge", "charged_from", "charged_to", "days", "rate", "amount"] as const;
export type LineField = (typeof LINE_FIELDS)[number];

const PAGE_COLUMN: Record<LineField, string> = {
  container: "container_page",
  charge: "charge_page",
  charged_from: "from_page",
  charged_to: "to_page",
  days: "days_page",
  rate: "rate_page",
  amount: "amount_page",
};

export type ElementAction =
  | "verify"
  | "correct"
  | "confirm_absent"
  | "mark_present"
  | "pick"
  | "remove_value"
  | "attest_not_printed";
export type DismissBasis = "not_a_charge" | "already_counted" | "printed_twice";
export type RemoveBasis = "not_a_charge" | "printed_twice";

/** One staff review action. Every one of them names the reviewer through the session, never the form. */
export type ReviewCommand =
  | { kind: "element"; key: ElementKey; action: "verify"; page: number | null }
  | { kind: "element"; key: ElementKey; action: "correct" | "mark_present"; text: string; page: number }
  | { kind: "element"; key: ElementKey; action: "confirm_absent" }
  /** remove_value: a value the read invented. attest_not_printed: nothing is printed for an unreadable item. */
  | { kind: "element"; key: ElementKey; action: "remove_value" | "attest_not_printed"; note: string }
  | { kind: "element"; key: ElementKey; action: "pick"; text: string; page: number; reason: string }
  | { kind: "header"; field: HeaderField; action: "verify"; page: number }
  | { kind: "header"; field: HeaderField; action: "correct"; value: string; page: number }
  | { kind: "line_verify"; lineId: string; field: LineField; page: number | null }
  | { kind: "line_correct"; lineId: string; field: LineField; value: string; page: number }
  | { kind: "add_line"; fields: Record<LineField, { value: string; page: number }> }
  | { kind: "remove_line"; lineId: string; basis: RemoveBasis; basisRef: string | null; note: string }
  | {
      kind: "join";
      head: string;
      tail: string;
      choose: Partial<Record<LineField, "head" | "tail">>;
      fill: Partial<Record<LineField, { value: string; page: number }>>;
    }
  | { kind: "dismiss"; occurrence: string; basis: DismissBasis; basisRef: string | null; note: string }
  | { kind: "restore"; seq: number; note: string }
  | { kind: "repoint"; seq: number; basisRef: string }
  /** No line fits any more: the dismissal or removal becomes "not a charge", with a note. */
  | { kind: "repoint"; seq: number; basis: "not_a_charge"; note: string };

export type ReviewResult = { ok: true } | { ok: false; message: string };

const NOT_FOUND = "That invoice was not found.";
const STALE_INVOICE = "This invoice changed. Reload it and try again.";

/**
 * Runs one review action through the controlled database functions, in one transaction.
 * The database checks the value, the page, the revision, and the reviewer again.
 */
export async function runReviewCommand(
  sql: ReviewSql,
  input: { invoiceId: string; reviewer: Reviewer; expectedRevision: number; command: ReviewCommand },
): Promise<ReviewResult> {
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    return { ok: false, message: STALE_INVOICE };
  }
  try {
    await sql.query("BEGIN");
    const found = await sql.query<{ customer_id: string; currency: string }>(
      `SELECT customer_id, currency FROM "Invoice" WHERE id = $1::uuid`,
      [input.invoiceId],
    );
    const invoice = found.rows[0];
    if (invoice === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, message: NOT_FOUND };
    }
    await applyReviewCommand(sql, {
      customerId: invoice.customer_id,
      currency: invoice.currency,
      invoiceId: input.invoiceId,
      expectedRevision: input.expectedRevision,
      command: input.command,
      reviewer: input.reviewer,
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

/**
 * Calls the review writer for one command inside the caller's transaction: record_element_state for an
 * element, apply_line_edits for everything else. Manual entry uses it after manual_entry_guard.
 */
export async function applyReviewCommand(
  sql: ReviewSql,
  input: {
    customerId: string;
    currency: string;
    invoiceId: string;
    expectedRevision: number;
    command: ReviewCommand;
    reviewer: Reviewer;
  },
): Promise<void> {
  const command = input.command;
  if (command.kind === "element") {
    await sql.query(
      `SELECT record_element_state($1::uuid, $2::uuid, $3::bigint, $4, $5, $6, $7, $8::integer, $9::jsonb, $10, $11, $12)`,
      elementArgs(input.customerId, input.invoiceId, input.expectedRevision, command, input.currency, input.reviewer),
    );
  } else {
    await sql.query(`SELECT apply_line_edits($1::uuid, $2::jsonb)`, [
      input.customerId,
      JSON.stringify(lineEdits(input.invoiceId, input.expectedRevision, command, input.reviewer)),
    ]);
  }
}

/** Marks one page reviewed by this reviewer for the current extraction. A repeat changes nothing. */
export async function acknowledgePage(
  sql: ReviewSql,
  input: { invoiceId: string; reviewer: Reviewer; page: number },
): Promise<ReviewResult> {
  if (!Number.isInteger(input.page) || input.page < 1) return { ok: false, message: "That page is not in this extraction." };
  try {
    const found = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1::uuid`, [
      input.invoiceId,
    ]);
    const invoice = found.rows[0];
    if (invoice === undefined) return { ok: false, message: NOT_FOUND };
    await sql.query(`SELECT acknowledge_invoice_page($1::uuid, $2::uuid, $3, $4::integer)`, [
      invoice.customer_id,
      input.invoiceId,
      input.reviewer.sub,
      input.page,
    ]);
    return { ok: true };
  } catch (error) {
    const message = reviewMessage(error);
    if (message !== null) return { ok: false, message };
    throw error;
  }
}

function elementArgs(
  customerId: string,
  invoiceId: string,
  expected: number,
  command: Extract<ReviewCommand, { kind: "element" }>,
  currency: string,
  reviewer: Reviewer,
): unknown[] {
  let text: string | null = null;
  let value: string | null = null;
  let page: number | null = null;
  let pick: string | null = null;
  let reason: string | null = null;
  if (command.action === "verify") {
    page = command.page;
  } else if (command.action === "correct" || command.action === "mark_present") {
    const parsed = reviewElementValue(command.key, command.text, currency);
    text = parsed.text;
    value = parsed.value ?? null;
    page = command.page;
  } else if (command.action === "pick") {
    // A pick saves the stored candidate exactly. Its value is checked like a correction.
    text = command.text;
    const parsed = reviewElementValue(command.key, command.text, currency);
    value = parsed.value ?? null;
    page = command.page;
    pick = JSON.stringify({ page: command.page, value: command.text });
    reason = command.reason;
  } else if (command.action === "remove_value" || command.action === "attest_not_printed") {
    reason = command.note;
  }
  return [
    customerId,
    invoiceId,
    expected,
    command.key,
    command.action,
    text,
    value,
    page,
    pick,
    reason,
    reviewer.sub,
    reviewer.name,
  ];
}

function lineEdits(invoiceId: string, expected: number, command: Exclude<ReviewCommand, { kind: "element" }>, reviewer: Reviewer) {
  const base = {
    actor: reviewer.name,
    reviewer_sub: reviewer.sub,
    expected: [{ invoice_id: invoiceId, review_revision: expected }],
  };
  switch (command.kind) {
    case "header":
      return {
        ...base,
        header: [
          command.action === "verify"
            ? { invoice_id: invoiceId, field: command.field, action: "verify", page: command.page }
            : { invoice_id: invoiceId, field: command.field, action: "correct", value: command.value, page: command.page },
        ],
      };
    case "line_verify":
      return {
        ...base,
        verify: [{ invoice_id: invoiceId, line_id: command.lineId, field: command.field, page: command.page }],
      };
    case "line_correct":
      return {
        ...base,
        updates: [
          {
            invoice_id: invoiceId,
            line_id: command.lineId,
            verification: "correct",
            [command.field]: lineValue(command.field, command.value),
            [PAGE_COLUMN[command.field]]: command.page,
          },
        ],
      };
    case "add_line": {
      const item: Record<string, unknown> = { invoice_id: invoiceId, verification: "correct" };
      for (const field of LINE_FIELDS) {
        item[field] = lineValue(field, command.fields[field].value);
        item[PAGE_COLUMN[field]] = command.fields[field].page;
      }
      return { ...base, insert: [item] };
    }
    case "remove_line":
      return {
        ...base,
        retire: [
          {
            invoice_id: invoiceId,
            line_id: command.lineId,
            basis: command.basis,
            basis_ref: command.basisRef,
            note: command.note,
          },
        ],
      };
    case "join": {
      const fill: Record<string, { value: string; page: number }> = {};
      for (const field of LINE_FIELDS) {
        const entry = command.fill[field];
        if (entry !== undefined) fill[field] = { value: lineValue(field, entry.value), page: entry.page };
      }
      return {
        ...base,
        fragments: [
          { invoice_id: invoiceId, action: "join", head: command.head, tail: command.tail, choose: command.choose, fill },
        ],
      };
    }
    case "dismiss":
      return {
        ...base,
        fragments: [
          {
            invoice_id: invoiceId,
            action: "dismiss",
            occurrence: command.occurrence,
            basis: command.basis,
            basis_ref: command.basisRef,
            note: command.note,
          },
        ],
      };
    case "restore":
      return { ...base, fragments: [{ invoice_id: invoiceId, action: "restore", seq: command.seq, note: command.note }] };
    case "repoint":
      return {
        ...base,
        fragments: [
          "basis" in command
            ? { invoice_id: invoiceId, action: "repoint", seq: command.seq, basis: command.basis, note: command.note }
            : { invoice_id: invoiceId, action: "repoint", seq: command.seq, basis_ref: command.basisRef },
        ],
      };
  }
}

/** Container numbers go through the shared normalizer. The database checks every field again. */
function lineValue(field: LineField, raw: string): string {
  const text = raw.trim();
  if (field === "container") {
    const parsed = parseContainer(text);
    return isUnreadable(parsed) ? text : parsed;
  }
  return text;
}

/** A refusal from a review function is a plain sentence for staff. Anything else is not shown. */
export function reviewMessage(error: unknown): string | null {
  if (error instanceof ReviewError) return error.message;
  if (typeof error !== "object" || error === null) return null;
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : "";
  if (code === "P0001" && message !== "") return message;
  if (message.includes(STALE_INVOICE)) return STALE_INVOICE;
  return null;
}

export async function rollback(sql: ReviewSql): Promise<void> {
  try {
    await sql.query("ROLLBACK");
  } catch {
    // The connection is already gone. Nothing was committed.
  }
}

export function isElementKey(value: string): value is ElementKey {
  return (ELEMENT_KEYS as readonly string[]).includes(value);
}

export function isHeaderField(value: string): value is HeaderField {
  return (HEADER_FIELDS as readonly string[]).includes(value);
}

export function isLineField(value: string): value is LineField {
  return (LINE_FIELDS as readonly string[]).includes(value);
}

const DISMISS_BASES = ["not_a_charge", "already_counted", "printed_twice"] as const;
const REMOVE_BASES = ["not_a_charge", "printed_twice"] as const;

/**
 * Reads one review command sent by the browser. Anything not in the exact shape is refused.
 * The reviewer never comes from here.
 */
export function parseReviewCommand(raw: unknown): ReviewCommand | null {
  if (!isRecord(raw)) return null;
  switch (raw.kind) {
    case "element": {
      const key = str(raw.key);
      if (key === null || !isElementKey(key)) return null;
      const action = raw.action;
      if (action === "verify") {
        const page = raw.page === null ? null : pageOf(raw.page);
        if (page === undefined) return null;
        return { kind: "element", key, action, page };
      }
      if (action === "confirm_absent") return { kind: "element", key, action };
      if (action === "remove_value" || action === "attest_not_printed") {
        const note = str(raw.note);
        if (note === null) return null;
        return { kind: "element", key, action, note };
      }
      if (action === "correct" || action === "mark_present") {
        const text = str(raw.text);
        const page = pageOf(raw.page);
        if (text === null || page === undefined) return null;
        return { kind: "element", key, action, text, page };
      }
      if (action === "pick") {
        const text = str(raw.text);
        const page = pageOf(raw.page);
        const reason = str(raw.reason);
        if (text === null || page === undefined || reason === null) return null;
        return { kind: "element", key, action, text, page, reason };
      }
      return null;
    }
    case "header": {
      const field = str(raw.field);
      const page = pageOf(raw.page);
      if (field === null || !isHeaderField(field) || page === undefined) return null;
      if (raw.action === "verify") return { kind: "header", field, action: "verify", page };
      const value = str(raw.value);
      if (raw.action === "correct" && value !== null) return { kind: "header", field, action: "correct", value, page };
      return null;
    }
    case "line_verify": {
      const lineId = str(raw.lineId);
      const field = str(raw.field);
      const page = raw.page === null ? null : pageOf(raw.page);
      if (lineId === null || field === null || !isLineField(field) || page === undefined) return null;
      return { kind: "line_verify", lineId, field, page };
    }
    case "line_correct": {
      const lineId = str(raw.lineId);
      const field = str(raw.field);
      const value = str(raw.value);
      const page = pageOf(raw.page);
      if (lineId === null || field === null || !isLineField(field) || value === null || page === undefined) return null;
      return { kind: "line_correct", lineId, field, value, page };
    }
    case "add_line": {
      if (!isRecord(raw.fields)) return null;
      const fields = {} as Record<LineField, { value: string; page: number }>;
      for (const field of LINE_FIELDS) {
        const entry = valuePage(raw.fields[field]);
        if (entry === null) return null;
        fields[field] = entry;
      }
      return { kind: "add_line", fields };
    }
    case "remove_line": {
      const lineId = str(raw.lineId);
      const basis = oneOf(raw.basis, REMOVE_BASES);
      const note = str(raw.note);
      const basisRef = raw.basisRef === null || raw.basisRef === undefined ? null : str(raw.basisRef);
      if (lineId === null || basis === null || note === null || basisRef === undefined) return null;
      return { kind: "remove_line", lineId, basis, basisRef, note };
    }
    case "join": {
      const head = str(raw.head);
      const tail = str(raw.tail);
      if (head === null || tail === null) return null;
      const choose: Partial<Record<LineField, "head" | "tail">> = {};
      const fill: Partial<Record<LineField, { value: string; page: number }>> = {};
      if (raw.choose !== undefined) {
        if (!isRecord(raw.choose)) return null;
        for (const [field, side] of Object.entries(raw.choose)) {
          if (!isLineField(field) || (side !== "head" && side !== "tail")) return null;
          choose[field] = side;
        }
      }
      if (raw.fill !== undefined) {
        if (!isRecord(raw.fill)) return null;
        for (const [field, entry] of Object.entries(raw.fill)) {
          const parsed = valuePage(entry);
          if (!isLineField(field) || parsed === null) return null;
          fill[field] = parsed;
        }
      }
      return { kind: "join", head, tail, choose, fill };
    }
    case "dismiss": {
      const occurrence = str(raw.occurrence);
      const basis = oneOf(raw.basis, DISMISS_BASES);
      const note = str(raw.note);
      const basisRef = raw.basisRef === null || raw.basisRef === undefined ? null : str(raw.basisRef);
      if (occurrence === null || basis === null || note === null || basisRef === undefined) return null;
      return { kind: "dismiss", occurrence, basis, basisRef, note };
    }
    case "restore": {
      const seq = raw.seq;
      const note = str(raw.note);
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || note === null) return null;
      return { kind: "restore", seq, note };
    }
    case "repoint": {
      const seq = raw.seq;
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) return null;
      if (raw.basis !== undefined) {
        const note = str(raw.note);
        if (raw.basis !== "not_a_charge" || note === null || raw.basisRef !== undefined) return null;
        return { kind: "repoint", seq, basis: "not_a_charge", note };
      }
      const basisRef = str(raw.basisRef);
      if (basisRef === null) return null;
      return { kind: "repoint", seq, basisRef };
    }
    default:
      return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length <= 2000 ? value : null;
}

/** A page number, or undefined when it is not a whole number of at least 1. */
function pageOf(value: unknown): number | undefined {
  const page = typeof value === "string" && /^\d{1,6}$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof page === "number" && Number.isInteger(page) && page >= 1 ? page : undefined;
}

function valuePage(raw: unknown): { value: string; page: number } | null {
  if (!isRecord(raw)) return null;
  const value = str(raw.value);
  const page = pageOf(raw.page);
  return value === null || page === undefined ? null : { value, page };
}

function oneOf<T extends string>(value: unknown, options: readonly T[]): T | null {
  return typeof value === "string" && (options as readonly string[]).includes(value) ? (value as T) : null;
}


