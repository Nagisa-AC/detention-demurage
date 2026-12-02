import { ELEMENT_KEYS, ELEMENTS, type ElementKey } from "dd-core";

/** Same checks as invoice_review_blockers. Movement stays import, matching the stored product rule. */
export type ReviewMovement = "import" | "export";

export type FieldSnapshot = {
  value: string;
  page: number | null;
  fieldVersion: number;
  extractionId: string | null;
};

export type FieldCheck = {
  status: string;
  fieldVersion: number;
  page: number | null;
  value: string;
  snapshot: FieldSnapshot | null;
};

export type ReviewReadyInput = {
  unresolved: unknown;
  extractionPolicy: string | null;
  extractionId: string | null;
  pageSetComplete: boolean;
  pageCount: number;
  pdfPageCount: unknown;
  pages: unknown;
  reviewerSub: string;
  invoiceCurrency: string;
  headers: Record<"invoice_number" | "billing_party" | "billed_party" | "currency", FieldCheck | null>;
  elements: {
    key: string;
    state: string;
    text: string | null;
    value: string | null;
    page: number | null;
    status: string;
    fieldVersion: number;
    snapshot: FieldSnapshot | null;
  }[];
  lines: {
    /** Needed for blocker targets and line piece references. */
    lineId?: string;
    occurrenceIds?: readonly string[] | null;
    retired: boolean;
    container: string;
    charge: string;
    chargedFrom: string;
    chargedTo: string;
    days: string;
    rate: string;
    amount: string;
    currency: string;
    containerPage: number | null;
    chargePage: number | null;
    fromPage: number | null;
    toPage: number | null;
    daysPage: number | null;
    ratePage: number | null;
    amountPage: number | null;
    fields: Record<string, { status: string; fieldVersion: number; snapshot: FieldSnapshot | null } | null>;
  }[];
  /** Invoice.element_conflicts as stored. Null is none. */
  conflicts: unknown;
  picks: { key: string; page: number; value: string }[];
  acknowledgements: { extractionId: string; reviewerSub: string; page: number }[];
  movement?: ReviewMovement;
  /** Invoice.fragment_decisions as stored. */
  fragmentDecisions?: unknown;
  /** Times in ms: the latest billing_party correction, and the latest carrier choice for this invoice. */
  carrier?: { correctedAt: number | null; chosenAt: number | null };
};

export type BlockerKind =
  | "invoice_not_extract_v1"
  | "malformed_record"
  | "page_set_incomplete"
  | "page_not_acknowledged"
  | "element_missing_row"
  | "header_field"
  | "element_field"
  | "line_field"
  | "line_currency"
  | "no_live_lines"
  | "fragment_unresolved"
  | "dismissal_reference_invalid"
  | "conflict_unpicked"
  | "carrier_unconfirmed";

/** Why a field is not ready. */
export type FieldBlocker =
  | "malformed"
  | "needs_reground"
  | "ungrounded"
  | "no_value"
  | "no_page"
  | "bad_page"
  | "changed"
  | "unreadable"
  | "suggested_absent";

export type Blocker = {
  kind: BlockerKind;
  target?: string;
  status?: FieldBlocker;
  pages?: number[];
  count?: number;
  seqs?: number[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PRESENT_STATUS = new Set(["automatic", "verified", "corrected"]);
const HEADER_KEYS = ["invoice_number", "billing_party", "billed_party", "currency"] as const;
const LINE_FIELDS = [
  ["container", "container", "containerPage"],
  ["charge", "charge", "chargePage"],
  ["charged_from", "chargedFrom", "fromPage"],
  ["charged_to", "chargedTo", "toPage"],
  ["days", "days", "daysPage"],
  ["rate", "rate", "ratePage"],
  ["amount", "amount", "amountPage"],
] as const;

export function invoiceReviewReady(input: ReviewReadyInput): boolean {
  return reviewBlockers(input).length === 0;
}

/**
 * Every reason the invoice cannot be approved yet, in the order invoice_review_blockers
 * reports them. An empty list means ready.
 */
export function reviewBlockers(input: ReviewReadyInput): Blocker[] {
  const out: Blocker[] = [];
  if (!Array.isArray(input.unresolved)) {
    out.push({ kind: "malformed_record" });
  } else if (input.unresolved.length !== 0) {
    out.push({ kind: "fragment_unresolved", count: input.unresolved.length });
  }
  if (input.extractionPolicy !== "extract-v1") {
    out.push({ kind: "invoice_not_extract_v1" });
    return out;
  }
  const extractionId = input.extractionId;
  if (extractionId === null || !UUID.test(extractionId)) {
    out.push({ kind: "malformed_record" });
    return out;
  }
  if (!input.pageSetComplete || !pagesExact(input.pages, input.pageCount, input.pdfPageCount) || !Array.isArray(input.pages)) {
    out.push({ kind: "page_set_incomplete" });
    return out;
  }
  const missing = (input.pages as number[])
    .filter(
      (page) =>
        !input.acknowledgements.some(
          (row) => row.extractionId === extractionId && row.reviewerSub === input.reviewerSub && row.page === page,
        ),
    )
    .sort((left, right) => left - right);
  if (missing.length > 0) out.push({ kind: "page_not_acknowledged", pages: missing });

  for (const key of HEADER_KEYS) {
    const field = input.headers[key];
    const status = fieldBlocker(
      field === null ? null : { status: field.status, fieldVersion: field.fieldVersion, snapshot: field.snapshot },
      field?.value ?? "",
      field?.page ?? null,
      extractionId,
      input.pageCount,
    );
    if (status !== null) out.push({ kind: "header_field", target: key, status });
  }

  const movement = input.movement ?? "import";
  for (const key of ELEMENT_KEYS) {
    const element = input.elements.find((row) => row.key === key);
    if (element === undefined) {
      out.push({ kind: "element_missing_row", target: key });
      continue;
    }
    const status = elementBlocker(element, movement, extractionId, input.pageCount);
    if (status !== null) out.push({ kind: "element_field", target: key, status });
  }

  const live = input.lines
    .map((line, index) => ({ line, id: line.lineId ?? `line ${index + 1}` }))
    .filter((entry) => !entry.line.retired)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (const { line, id } of live) {
    if (line.currency !== input.invoiceCurrency) out.push({ kind: "line_currency", target: id });
    for (const [field, valueKey, pageKey] of LINE_FIELDS) {
      const status = fieldBlocker(line.fields[field] ?? null, line[valueKey], line[pageKey], extractionId, input.pageCount);
      if (status !== null) out.push({ kind: "line_field", target: `${id}.${field}`, status });
    }
  }
  if (live.length < 1) out.push({ kind: "no_live_lines" });

  if (input.conflicts !== null && input.conflicts !== undefined) {
    if (!Array.isArray(input.conflicts)) {
      out.push({ kind: "malformed_record" });
    } else {
      for (const conflict of input.conflicts as unknown[]) {
        if (!isRecord(conflict) || !Array.isArray(conflict.values)) {
          out.push({ kind: "malformed_record" });
          continue;
        }
        const values = conflict.values as unknown[];
        const key = typeof conflict.key === "string" ? conflict.key : null;
        const picked = input.picks.some(
          (pick) =>
            pick.key === key &&
            values.some(
              (sighting) =>
                isRecord(sighting) &&
                typeof sighting.text === "string" &&
                sighting.page === pick.page &&
                sighting.text === pick.value,
            ),
        );
        if (!picked) out.push({ kind: "conflict_unpicked", ...(key === null ? {} : { target: key }) });
      }
    }
  }

  const problems = fragmentReferenceProblems(input);
  if (problems.length > 0) out.push({ kind: "dismissal_reference_invalid", seqs: problems });

  const carrier = input.carrier;
  if (carrier !== undefined && carrier.correctedAt !== null && (carrier.chosenAt === null || carrier.chosenAt <= carrier.correctedAt)) {
    out.push({ kind: "carrier_unconfirmed" });
  }
  return out;
}

/** Dismissals and removals whose reference no longer names a live line or piece. Same as fragment_reference_problems. */
export function fragmentReferenceProblems(input: Pick<ReviewReadyInput, "fragmentDecisions" | "lines" | "unresolved">): number[] {
  const entries = Array.isArray(input.fragmentDecisions) ? (input.fragmentDecisions as unknown[]).filter(isRecord) : [];
  const live = input.lines.filter((line) => !line.retired);
  const pieces = Array.isArray(input.unresolved) ? (input.unresolved as unknown[]).filter(isRecord) : [];
  const referenceOk = (ref: string, allowPiece: boolean): boolean =>
    live.some((line) => line.lineId === ref) ||
    (allowPiece &&
      (pieces.some((piece) => piece.occurrence_id === ref) ||
        live.some((line) => (line.occurrenceIds ?? []).includes(ref))));
  const problems: number[] = [];
  for (const entry of entries) {
    if (entry.kind !== "dismiss" && entry.kind !== "remove_line") continue;
    if (entries.some((other) => other.kind === "restore" && other.target_seq === entry.seq)) continue;
    const repoints = entries
      .filter((other) => other.kind === "repoint" && other.target_seq === entry.seq)
      .sort((left, right) => Number(right.seq) - Number(left.seq));
    const latest = repoints[0];
    const raw = latest !== undefined ? latest.basis_ref : entry.basis_ref;
    if (typeof raw !== "string") continue;
    if (!referenceOk(raw, entry.kind === "dismiss" && entry.basis === "printed_twice")) {
      if (typeof entry.seq === "number") problems.push(entry.seq);
    }
  }
  return problems.sort((left, right) => left - right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldBlocker(
  field: { status: string; fieldVersion: number; snapshot: FieldSnapshot | null } | null,
  value: string,
  page: number | null,
  extractionId: string,
  pageCount: number,
): FieldBlocker | null {
  if (field === null) return "malformed";
  if (lineFieldReady(field, value, page, extractionId, pageCount)) return null;
  if (field.status === "needs_reground") return "needs_reground";
  if (field.status === "ungrounded") return "ungrounded";
  if (!PRESENT_STATUS.has(field.status)) return "malformed";
  if (value.trim() === "") return "no_value";
  if (page === null) return "no_page";
  if (!pageInSet(page, pageCount)) return "bad_page";
  return "changed";
}

function elementBlocker(
  element: ReviewReadyInput["elements"][number],
  movement: ReviewMovement,
  extractionId: string,
  pageCount: number,
): FieldBlocker | null {
  if (elementReady(element, movement, extractionId, pageCount)) return null;
  if (element.status === "needs_reground") return "needs_reground";
  if (element.state === "unreadable") return "unreadable";
  if (element.state === "suggested_absent") return "suggested_absent";
  const absent = element.state === "confirmed_absent" || element.state === "not_applicable";
  const value = absent ? element.state : (element.value ?? element.text ?? "");
  if (!snapshotMatches(element.snapshot, value, absent ? null : element.page, element.fieldVersion, extractionId)) {
    return "changed";
  }
  if (element.state === "present" && elementApplies(element.key, movement)) {
    if (element.status === "ungrounded") return "ungrounded";
    if (PRESENT_STATUS.has(element.status) && element.page === null) return "no_page";
    if (PRESENT_STATUS.has(element.status)) return "bad_page";
  }
  return "malformed";
}

function elementApplies(key: string, movement: ReviewMovement): boolean {
  const applicability = ELEMENTS[key as ElementKey]?.applicability;
  return applicability === "both" || applicability === movement;
}

function elementReady(
  element: ReviewReadyInput["elements"][number],
  movement: ReviewMovement,
  extractionId: string,
  pageCount: number,
): boolean {
  const applies = elementApplies(element.key, movement);
  const absent = element.state === "confirmed_absent" || element.state === "not_applicable" || element.state === "suggested_absent";
  const value = absent ? element.state : (element.value ?? element.text ?? "");
  const page = absent ? null : element.page;
  if (!snapshotMatches(element.snapshot, value, page, element.fieldVersion, extractionId)) return false;
  if (element.state === "not_applicable") return !applies && element.status === "not_applicable";
  if (element.state === "confirmed_absent") return applies && element.status === "confirmed_absent";
  if (element.state === "unreadable") return false;
  if (element.state === "present") {
    return applies
      && PRESENT_STATUS.has(element.status)
      && pageInSet(element.page, pageCount);
  }
  return false;
}

function lineFieldReady(
  field: { status: string; fieldVersion: number; snapshot: FieldSnapshot | null },
  value: string,
  page: number | null,
  extractionId: string,
  pageCount: number,
): boolean {
  return PRESENT_STATUS.has(field.status)
    && value.trim() !== ""
    && pageInSet(page, pageCount)
    && snapshotMatches(field.snapshot, value, page, field.fieldVersion, extractionId);
}

function pageInSet(page: number | null, pageCount: number): boolean {
  return page !== null && Number.isInteger(page) && page >= 1 && page <= pageCount;
}

function pagesExact(pages: unknown, pageCount: number, pdfPageCount: unknown): boolean {
  if (!Number.isInteger(pageCount) || pageCount < 1) return false;
  if (typeof pdfPageCount !== "number" || !Number.isInteger(pdfPageCount) || pdfPageCount !== pageCount) return false;
  if (!Array.isArray(pages) || pages.length !== pageCount) return false;
  const seen = new Set<number>();
  for (const page of pages) {
    if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > pageCount || seen.has(page)) return false;
    seen.add(page);
  }
  return seen.size === pageCount;
}

function snapshotMatches(
  snapshot: FieldSnapshot | null,
  value: string,
  page: number | null,
  fieldVersion: number,
  extractionId: string,
): boolean {
  if (snapshot === null) return false;
  return snapshot.value === value
    && snapshot.page === page
    && snapshot.fieldVersion === fieldVersion
    && snapshot.extractionId === extractionId;
}
