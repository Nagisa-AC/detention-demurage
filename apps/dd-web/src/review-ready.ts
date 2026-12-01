import { ELEMENT_KEYS, ELEMENTS, type ElementKey } from "dd-core";

/** Same checks as invoice_review_ready. Movement stays import, matching the stored product rule. */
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
  conflicts: { key: string; values: { page: number; text: string }[] }[];
  picks: { key: string; page: number; value: string }[];
  acknowledgements: { extractionId: string; reviewerSub: string; page: number }[];
  movement?: ReviewMovement;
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
  if (!Array.isArray(input.unresolved) || input.unresolved.length !== 0) return false;
  if (input.extractionPolicy !== "extract-v1" || input.extractionId === null || !UUID.test(input.extractionId)) return false;
  if (!input.pageSetComplete || !pagesExact(input.pages, input.pageCount, input.pdfPageCount)) return false;
  if (!Array.isArray(input.pages)) return false;
  for (const page of input.pages) {
    const covered = input.acknowledgements.some(
      (row) => row.extractionId === input.extractionId && row.reviewerSub === input.reviewerSub && row.page === page,
    );
    if (!covered) return false;
  }
  for (const key of HEADER_KEYS) {
    const field = input.headers[key];
    if (field === null || !presentFieldReady(field, input.extractionId, input.pageCount)) return false;
  }
  const movement = input.movement ?? "import";
  for (const key of ELEMENT_KEYS) {
    const element = input.elements.find((row) => row.key === key);
    if (element === undefined) return false;
    if (!elementReady(element, movement, input.extractionId, input.pageCount)) return false;
  }
  let live = 0;
  for (const line of input.lines) {
    if (line.retired) continue;
    live += 1;
    if (line.currency !== input.invoiceCurrency) return false;
    for (const [field, valueKey, pageKey] of LINE_FIELDS) {
      const stored = line.fields[field] ?? null;
      const value = line[valueKey];
      const page = line[pageKey];
      if (stored === null || !lineFieldReady(stored, value, page, input.extractionId, input.pageCount)) return false;
    }
  }
  if (live < 1) return false;
  for (const conflict of input.conflicts) {
    const picked = input.picks.some(
      (pick) =>
        pick.key === conflict.key &&
        conflict.values.some((sighting) => sighting.page === pick.page && sighting.text === pick.value),
    );
    if (!picked) return false;
  }
  return true;
}

function elementReady(
  element: ReviewReadyInput["elements"][number],
  movement: ReviewMovement,
  extractionId: string,
  pageCount: number,
): boolean {
  const applies = ELEMENTS[element.key as ElementKey]?.applicability === "both"
    || ELEMENTS[element.key as ElementKey]?.applicability === movement;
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

function presentFieldReady(field: FieldCheck, extractionId: string, pageCount: number): boolean {
  return lineFieldReady(
    { status: field.status, fieldVersion: field.fieldVersion, snapshot: field.snapshot },
    field.value,
    field.page,
    extractionId,
    pageCount,
  );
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
