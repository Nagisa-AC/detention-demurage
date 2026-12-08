import { ELEMENT_KEYS, type ElementKey } from "dd-core";
import { HEADER_FIELDS, LINE_FIELDS, type HeaderField, type LineField } from "./review-actions";
import type { ReviewSql } from "./review-data";
import type { Blocker, FieldCheck, FieldSnapshot, ReviewReadyInput } from "./review-ready";

/** One checked field as the review screen shows it. */
export type FieldView = {
  value: string;
  page: number | null;
  status: string;
  fieldVersion: number;
  snapshot: FieldSnapshot | null;
  /** extracted, or staff when every part of the value was typed in by staff. */
  source: "extracted" | "staff";
  enteredByName: string | null;
  byName: string | null;
};

export type ElementView = {
  key: ElementKey;
  state: string;
  text: string | null;
  value: string | null;
  page: number | null;
  status: string;
  fieldVersion: number;
  snapshot: FieldSnapshot | null;
};

export type LineView = {
  lineId: string;
  retired: boolean;
  currency: string;
  occurrenceIds: string[] | null;
  fields: Record<LineField, FieldView>;
};

export type PieceView = {
  occurrenceId: string | null;
  kind: string;
  page: number | null;
  suggestedWith: string | null;
  fields: Partial<Record<LineField, string>>;
};

export type DecisionView = {
  seq: number;
  kind: string;
  occurrenceId: string | null;
  lineId: string | null;
  page: number | null;
  amount: string | null;
  basis: string | null;
  basisRef: string | null;
  note: string | null;
  reviewerName: string | null;
  at: string | null;
  targetSeq: number | null;
};

export type ConflictView = { key: string; values: { page: number; text: string }[]; picked: { page: number; value: string; reason: string | null; byName: string | null } | null };

export type ReviewState = {
  invoiceId: string;
  reviewRevision: string;
  extractionPolicy: string | null;
  /** extraction_record.source: "manual_entry" when staff typed the invoice from a scan. Null for a model read. */
  extractionSource?: string | null;
  extractionId: string | null;
  pages: number[];
  acknowledged: number[];
  headers: Record<HeaderField, FieldView & { origin: { value: string | null; page: number | null } | null }>;
  elements: ElementView[];
  lines: LineView[];
  pieces: PieceView[];
  decisions: DecisionView[];
  conflicts: ConflictView[];
  /** From invoice_review_blockers. The screen trusts these. */
  blockers: Blocker[];
  /** The same inputs, for the TypeScript mirror. */
  input: ReviewReadyInput;
};

type InvoiceRow = {
  id: string;
  customer_id: string;
  review_revision: string;
  unresolved: unknown;
  extraction_record: unknown;
  header_verification: unknown;
  header_origin: unknown;
  fragment_decisions: unknown;
  invoice_number: string;
  billing_party: string;
  billed_party: string;
  currency: string;
  page_count: number;
  element_conflicts: unknown;
};

type LineRow = {
  line_id: string;
  retired: boolean;
  container: string | null;
  charge: string | null;
  charged_from: string | null;
  charged_to: string | null;
  days: string | null;
  rate: string | null;
  amount: string | null;
  currency: string;
  container_page: number | null;
  charge_page: number | null;
  from_page: number | null;
  to_page: number | null;
  days_page: number | null;
  rate_page: number | null;
  amount_page: number | null;
  occurrence_ids: string[] | null;
  field_verification: unknown;
};

const LINE_COLUMNS: Record<LineField, { value: keyof LineRow; page: keyof LineRow }> = {
  container: { value: "container", page: "container_page" },
  charge: { value: "charge", page: "charge_page" },
  charged_from: { value: "charged_from", page: "from_page" },
  charged_to: { value: "charged_to", page: "to_page" },
  days: { value: "days", page: "days_page" },
  rate: { value: "rate", page: "rate_page" },
  amount: { value: "amount", page: "amount_page" },
};

/** Everything the review screen and the blocker mirror need, for one reviewer. */
export async function readReviewState(sql: ReviewSql, invoiceId: string, reviewerSub: string): Promise<ReviewState | null> {
  const found = await sql.query<InvoiceRow>(
    `SELECT id, customer_id, review_revision::text AS review_revision, unresolved, extraction_record,
            header_verification, header_origin, fragment_decisions, invoice_number, billing_party, billed_party,
            currency, page_count, element_conflicts
     FROM "Invoice" WHERE id = $1::uuid`,
    [invoiceId],
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  const elements = await sql.query<{
    element_key: string;
    state: string;
    text: string | null;
    value: string | null;
    page: number | null;
    verification_status: string;
    field_version: string;
    verification_snapshot: unknown;
  }>(
    `SELECT element_key, state, text, value, page, verification_status, field_version::text AS field_version,
            verification_snapshot
     FROM "ElementValue" WHERE invoice_id = $1::uuid AND customer_id = $2::uuid`,
    [invoiceId, row.customer_id],
  );
  const lines = await sql.query<LineRow>(
    `SELECT line_id, retired, container, charge, charged_from::text AS charged_from, charged_to::text AS charged_to,
            days::text AS days, money_text(rate) AS rate, money_text(amount) AS amount, currency,
            container_page, charge_page, from_page, to_page, days_page, rate_page, amount_page,
            occurrence_ids, field_verification
     FROM "ChargeLine" WHERE invoice_id = $1::uuid AND customer_id = $2::uuid
     ORDER BY line_id`,
    [invoiceId, row.customer_id],
  );
  const picks = await sql.query<{
    element_key: string;
    page: number;
    value: string;
    reason: string | null;
    picked_by_name: string | null;
  }>(
    `SELECT element_key, page, value, reason, picked_by_name FROM "ElementConflictPick" WHERE invoice_id = $1::uuid`,
    [invoiceId],
  );
  const acknowledgements = await sql.query<{ extraction_id: string; reviewer_sub: string; page: number }>(
    `SELECT extraction_id::text AS extraction_id, reviewer_sub, page
     FROM "PageAcknowledgement" WHERE invoice_id = $1::uuid AND reviewer_sub = $2`,
    [invoiceId, reviewerSub],
  );
  const carrier = await sql.query<{ corrected_at: string | Date | null; chosen_at: string | Date | null }>(
    `SELECT
       (SELECT max(at) FROM "HeaderFieldEvent"
        WHERE invoice_id = $1::uuid AND field = 'billing_party' AND action = 'correct') AS corrected_at,
       (SELECT max(at) FROM "AuditEvent"
        WHERE customer_id = $2::uuid AND action = 'billing_party_set' AND payload->>'invoice_id' = $1::text) AS chosen_at`,
    [invoiceId, row.customer_id],
  );
  const blockers = await sql.query<{ blockers: Blocker[] }>(
    `SELECT invoice_review_blockers($1::uuid, $2) AS blockers`,
    [invoiceId, reviewerSub],
  );

  const record = isRecord(row.extraction_record) ? row.extraction_record : null;
  const pageSet = record !== null && isRecord(record.page_set) ? record.page_set : null;
  const extractionId = record !== null && typeof record.extraction_id === "string" ? record.extraction_id : null;
  const pages = Array.isArray(pageSet?.pages) ? (pageSet.pages as unknown[]).filter(isPage) : [];
  const headerVerification = isRecord(row.header_verification) ? row.header_verification : {};
  const origin = isRecord(row.header_origin) ? row.header_origin : {};
  const headerValues: Record<HeaderField, string> = {
    invoice_number: row.invoice_number,
    billing_party: row.billing_party,
    billed_party: row.billed_party,
    currency: row.currency,
  };
  const headers = Object.fromEntries(
    HEADER_FIELDS.map((field) => {
      const raw = headerVerification[field];
      const first = origin[field];
      return [
        field,
        {
          ...fieldView(raw, headerValues[field], pageOf(isRecord(raw) ? raw.page : null)),
          origin: isRecord(first)
            ? { value: typeof first.value === "string" ? first.value : null, page: pageOf(first.page) }
            : null,
        },
      ];
    }),
  ) as ReviewState["headers"];

  const elementViews: ElementView[] = elements.rows
    .filter((element) => (ELEMENT_KEYS as readonly string[]).includes(element.element_key))
    .map((element) => ({
      key: element.element_key as ElementKey,
      state: element.state,
      text: element.text,
      value: element.value,
      page: element.page,
      status: element.verification_status,
      fieldVersion: Number(element.field_version),
      snapshot: snapshotOf(element.verification_snapshot),
    }));

  const lineViews: LineView[] = lines.rows.map((line) => {
    const stored = isRecord(line.field_verification) ? line.field_verification : {};
    const fields = Object.fromEntries(
      LINE_FIELDS.map((field) => {
        const columns = LINE_COLUMNS[field];
        const value = line[columns.value];
        const page = line[columns.page];
        return [field, fieldView(stored[field], typeof value === "string" ? value : "", typeof page === "number" ? page : null)];
      }),
    ) as Record<LineField, FieldView>;
    return {
      lineId: line.line_id,
      retired: line.retired,
      currency: line.currency,
      occurrenceIds: line.occurrence_ids,
      fields,
    };
  });

  const conflicts: ConflictView[] = Array.isArray(row.element_conflicts)
    ? (row.element_conflicts as unknown[]).filter(isRecord).map((conflict) => {
        const key = typeof conflict.key === "string" ? conflict.key : "";
        const pick = picks.rows.find((item) => item.element_key === key) ?? null;
        return {
          key,
          values: Array.isArray(conflict.values)
            ? (conflict.values as unknown[])
                .filter(isRecord)
                .filter((value) => isPage(value.page) && typeof value.text === "string")
                .map((value) => ({ page: value.page as number, text: value.text as string }))
            : [],
          picked:
            pick === null
              ? null
              : { page: pick.page, value: pick.value, reason: pick.reason, byName: pick.picked_by_name },
        };
      })
    : [];

  const carrierRow = carrier.rows[0];
  const input: ReviewReadyInput = {
    unresolved: row.unresolved,
    extractionPolicy: record !== null && typeof record.extraction_policy === "string" ? record.extraction_policy : null,
    extractionId,
    pageSetComplete: pageSet?.complete === true,
    pageCount: row.page_count,
    pdfPageCount: pageSet?.pdf_page_count ?? null,
    pages: pageSet?.pages ?? null,
    reviewerSub,
    invoiceCurrency: row.currency,
    headers: Object.fromEntries(
      HEADER_FIELDS.map((field) => [field, headerCheck(headerVerification[field], headerValues[field])]),
    ) as ReviewReadyInput["headers"],
    elements: elementViews.map((element) => ({
      key: element.key,
      state: element.state,
      text: element.text,
      value: element.value,
      page: element.page,
      status: element.status,
      fieldVersion: element.fieldVersion,
      snapshot: element.snapshot,
    })),
    lines: lines.rows.map((line) => {
      const stored = isRecord(line.field_verification) ? line.field_verification : {};
      return {
        lineId: line.line_id,
        occurrenceIds: line.occurrence_ids,
        retired: line.retired,
        container: line.container ?? "",
        charge: line.charge ?? "",
        chargedFrom: line.charged_from ?? "",
        chargedTo: line.charged_to ?? "",
        days: line.days ?? "",
        rate: line.rate ?? "",
        amount: line.amount ?? "",
        currency: line.currency,
        containerPage: line.container_page,
        chargePage: line.charge_page,
        fromPage: line.from_page,
        toPage: line.to_page,
        daysPage: line.days_page,
        ratePage: line.rate_page,
        amountPage: line.amount_page,
        fields: Object.fromEntries(LINE_FIELDS.map((field) => [field, lineCheck(stored[field])])),
      };
    }),
    conflicts: row.element_conflicts,
    picks: picks.rows.map((pick) => ({ key: pick.element_key, page: pick.page, value: pick.value })),
    acknowledgements: acknowledgements.rows.map((ack) => ({
      extractionId: ack.extraction_id,
      reviewerSub: ack.reviewer_sub,
      page: ack.page,
    })),
    fragmentDecisions: row.fragment_decisions,
    carrier: {
      correctedAt: instantMs(carrierRow?.corrected_at ?? null),
      chosenAt: instantMs(carrierRow?.chosen_at ?? null),
    },
  };

  return {
    invoiceId: row.id,
    reviewRevision: row.review_revision,
    extractionPolicy: input.extractionPolicy,
    extractionSource: record !== null && typeof record.source === "string" ? record.source : null,
    extractionId,
    pages,
    acknowledged: acknowledgements.rows
      .filter((ack) => ack.extraction_id === extractionId)
      .map((ack) => ack.page)
      .sort((left, right) => left - right),
    headers,
    elements: elementViews,
    lines: lineViews,
    pieces: Array.isArray(row.unresolved) ? (row.unresolved as unknown[]).filter(isRecord).map(pieceView) : [],
    decisions: Array.isArray(row.fragment_decisions)
      ? (row.fragment_decisions as unknown[]).filter(isRecord).map(decisionView)
      : [],
    conflicts,
    blockers: blockers.rows[0]?.blockers ?? [{ kind: "malformed_record" }],
    input,
  };
}

function fieldView(raw: unknown, value: string, page: number | null): FieldView {
  const field = isRecord(raw) ? raw : {};
  return {
    value,
    page,
    status: typeof field.status === "string" ? field.status : "malformed",
    fieldVersion: typeof field.field_version === "number" ? field.field_version : 0,
    snapshot: snapshotOf(field.snapshot),
    source: field.source === "staff" ? "staff" : "extracted",
    enteredByName: typeof field.entered_by_name === "string" ? field.entered_by_name : null,
    byName: typeof field.by_name === "string" ? field.by_name : null,
  };
}

function pieceView(piece: Record<string, unknown>): PieceView {
  const fields: Partial<Record<LineField, string>> = {};
  for (const field of LINE_FIELDS) {
    const value = piece[field];
    if (typeof value === "string") fields[field] = value;
  }
  return {
    occurrenceId: typeof piece.occurrence_id === "string" ? piece.occurrence_id : null,
    kind: typeof piece.kind === "string" ? piece.kind : "",
    page: pageOf(piece.page),
    suggestedWith: typeof piece.suggested_with === "string" ? piece.suggested_with : null,
    fields,
  };
}

function decisionView(entry: Record<string, unknown>): DecisionView {
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  return {
    seq: typeof entry.seq === "number" ? entry.seq : 0,
    kind: text(entry.kind) ?? "",
    occurrenceId: text(entry.occurrence_id),
    lineId: text(entry.line_id),
    page: pageOf(entry.page),
    amount: text(entry.amount),
    basis: text(entry.basis),
    basisRef: text(entry.basis_ref),
    note: text(entry.note),
    reviewerName: text(entry.reviewer_name),
    at: text(entry.at),
    targetSeq: typeof entry.target_seq === "number" ? entry.target_seq : null,
  };
}

function headerCheck(raw: unknown, value: string): FieldCheck | null {
  const check = lineCheck(raw);
  if (check === null || !isRecord(raw)) return null;
  // Same as jsonb_integer: anything but a whole number is no page.
  const page = typeof raw.page === "number" && Number.isInteger(raw.page) && raw.page >= 0 ? raw.page : null;
  return { ...check, page, value };
}

function lineCheck(raw: unknown): { status: string; fieldVersion: number; snapshot: FieldSnapshot | null } | null {
  if (!isRecord(raw) || typeof raw.status !== "string") return null;
  if (typeof raw.field_version !== "number" || !Number.isInteger(raw.field_version) || raw.field_version < 0) return null;
  return { status: raw.status, fieldVersion: raw.field_version, snapshot: snapshotOf(raw.snapshot) };
}

export function snapshotOf(value: unknown): FieldSnapshot | null {
  if (!isRecord(value)) return null;
  if (typeof value.value !== "string") return null;
  if (!("page" in value) || !(value.page === null || (typeof value.page === "number" && Number.isInteger(value.page)))) {
    return null;
  }
  if (typeof value.field_version !== "number" || !Number.isInteger(value.field_version)) return null;
  if (!("extraction_id" in value) || !(value.extraction_id === null || typeof value.extraction_id === "string")) {
    return null;
  }
  return { value: value.value, page: value.page, fieldVersion: value.field_version, extractionId: value.extraction_id };
}

function pageOf(value: unknown): number | null {
  return isPage(value) ? value : null;
}

function isPage(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function instantMs(value: string | Date | null): number | null {
  if (value === null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
