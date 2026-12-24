import { Decimal } from "decimal.js";
import { ELEMENTS, type ElementKey } from "../elements.js";
import { addDays, dayCount, isUnreadable, parseDate } from "../normalize/dates.js";
import { confirmedAbsentFromStore, type ConfirmedAbsent } from "../review.js";
import { classifyPrintedTotal, counted, holdText, isTotal, type CountedFinding, type CountedInvoice, type CountedParts } from "../rules/counted.js";
import { PRINTED_RULE_VERSION, printedFigures, type PrintedDay, type PrintedElementKey, type PrintedFigures } from "../rules/printedFreeTime.js";
import type { DayAmount, ElementValue } from "../schema.js";
import {
  DISPUTE_ELEMENT_PHRASES,
  DISPUTE_MONTHS,
  DISPUTE_TEMPLATE_VERSION,
  fillTemplate,
  type DisputeTemplateName,
} from "./templates.js";

/**
 * Builds one dispute email draft from reviewed data. Pure: the same input gives the same bytes.
 *
 * Nothing here reads a finding's explanation, a reviewer's note or model output. A rule's `expected` and
 * `actual` are fixed formats written by the rule; each is read by a strict parser for that rule version and
 * then checked against the reviewed charge lines, elements and contract terms. Any mismatch stops the draft
 * with `facts_unavailable`: a partial or guessed statement is never written.
 *
 * Money is dd-core's counted(), called here and nowhere re-implemented. The database checks the result
 * against its limits when the draft is stored.
 */

export type DraftElement = {
  key: string;
  state: string;
  text: string | null;
  value: string | null;
  page: number | null;
  verification: string;
  fieldVersion: string;
};

export type DraftLine = {
  /** The stored row id, for evidence. */
  id: string;
  /** The line id the rules and findings use. */
  lineId: string;
  container: string;
  charge: string;
  from: string;
  to: string;
  days: number;
  rate: string;
  amount: string;
  sinceRevision: string;
};

export type DraftInvoice = {
  id: string;
  number: string;
  currency: string;
  documentId: string;
  documentSha256: string;
  elements: readonly DraftElement[];
  lines: readonly DraftLine[];
};

export type DraftFinding = {
  findingStatusId: string;
  findingId: string;
  rule: string;
  ruleVersion: number;
  lineIds: readonly string[];
  evidence: readonly { page: number | null; field: string }[];
  expected: string;
  actual: string;
  amount: string;
  currency: string;
  convention: string | null;
  contractVersionId: string | null;
  /** R3 and R5: the stored days behind the amount (Finding.day_amounts). Null or absent on older rows. */
  dayAmounts?: readonly DayAmount[] | null;
  /** R3: "printed" when the free time came from the invoice itself. Absent or null on older rows. */
  freeTimeBasis?: string | null;
};

export type DraftContractTerm = {
  id: string;
  termType: string;
  charge: string;
  freeDays: number | null;
  sourceSection: string;
  sourcePage: number | null;
  status: string;
};

export type DraftContract = {
  versionId: string;
  reference: string;
  sourceKind: string;
  terms: readonly DraftContractTerm[];
};

export type DisputeDraftInput = {
  invoice: DraftInvoice;
  findings: readonly DraftFinding[];
  contracts: readonly DraftContract[];
  /** Other invoices approved in the same checks, for the same carrier and currency. R5 names only these. */
  related: readonly DraftInvoice[];
  /** The customer's display name from the customer record. Used only while no legal name is verified. */
  customerName: string | null;
  /**
   * The customer's current verified legal name (dispute-email-v2). The email names it; with none, the draft
   * is still written with the display name and records `legal_name: null`, and no package can be made from it.
   */
  legalName: { id: string; name: string } | null;
  /** The run's own figure for this invoice, or null when the run recorded none. */
  runFigure: string | null;
};

export type DraftEvidence = Record<string, string | number>;

export type DraftAttachment = {
  source_invoice_id: string;
  document_id: string;
  document_sha256: string;
  role: "invoice" | "related_invoice";
  suggested: boolean;
  reason: "disputed_invoice" | "may_disclose_other_charges";
  finding_status_ids: string[];
};

export type DisputeAmounts = {
  original_total: string | null;
  original_total_state: "complete" | "excludes_manual" | "not_calculable";
  requested_amount: string | null;
  amount_state: "established" | "not_established";
  amount_reason:
    | null
    | "whole_invoice_only"
    | "manual_finding_not_combined"
    | "currency_mismatch"
    | "printed_total_not_valid"
    | "calculated_amount_zero"
    | "calculated_amount_unknown";
};

export type DisputeDraftPayload = DisputeAmounts & {
  template_version: string;
  subject: string;
  body: string;
  facts: Record<string, unknown>;
  findings: { finding_status_id: string; finding_id: string; position: number; facts: Record<string, unknown> }[];
  evidence: DraftEvidence[];
  attachments: DraftAttachment[];
};

export type DisputeDraftFailure = "facts_unavailable" | "unknown_rule_version";

export type DisputeDraftResult =
  | { ok: true; payload: DisputeDraftPayload }
  | { ok: false; reason: DisputeDraftFailure; detail: string };

class FactsError extends Error {
  constructor(
    readonly reason: DisputeDraftFailure,
    message: string,
  ) {
    super(message);
    this.name = "FactsError";
  }
}

type Item = {
  heading: string;
  text: string;
  facts: Record<string, unknown>;
  evidence: DraftEvidence[];
  /** Related invoices this item names, for the attachment list. */
  related: DraftInvoice[];
  information: boolean;
};

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^\d+\.\d{2}$/;
const REVIEWED = new Set(["automatic", "verified", "corrected"]);
const RULE_ORDER = ["R1", "R2", "R3", "R4", "R5", "manual"];
/** The rule versions whose fixed formats this template can read. Any other version stops the draft. */
const RULE_VERSIONS: Record<string, number> = { R1: 2, R2: 2, R3: 3, R4: 1, R5: 1 };

function knownVersion(finding: DraftFinding): number | undefined {
  return finding.rule === "R3" && finding.freeTimeBasis === "printed" ? PRINTED_RULE_VERSION : RULE_VERSIONS[finding.rule];
}

export function buildDisputeDraft(input: DisputeDraftInput): DisputeDraftResult {
  try {
    return { ok: true, payload: build(input) };
  } catch (error) {
    if (error instanceof FactsError) return { ok: false, reason: error.reason, detail: error.message.slice(0, 500) };
    throw error;
  }
}

function build(input: DisputeDraftInput): DisputeDraftPayload {
  const { invoice } = input;
  if (input.findings.length === 0) throw new FactsError("facts_unavailable", "There is no finding to write about.");
  if (invoice.number.trim() === "" || !/^[A-Z]{3}$/.test(invoice.currency)) {
    throw new FactsError("facts_unavailable", "The invoice number or currency is missing.");
  }
  const legal = input.legalName === null ? "" : oneLine(input.legalName.name);
  const customer = legal !== "" ? legal : oneLine(input.customerName ?? "");
  if (customer === "") throw new FactsError("facts_unavailable", "The customer's legal name is missing from the customer record.");
  const ordered = [...input.findings].sort(byRuleThenLine);
  const amounts = disputeAmounts(input);
  const requested = amounts.amount_state === "established";
  const items = ordered.map((finding) => itemFor(finding, input, { ordered, requested }));
  const header = headerFacts(invoice);

  const lines: string[] = [fillTemplate("greeting"), "", fillTemplate("sender", { customer }), "", opening(header), ""];
  lines.push(fillTemplate(items.length === 1 ? "intro_one" : "intro_many"), "");
  items.forEach((item, index) => {
    lines.push(fillTemplate("item", { number: String(index + 1), heading: item.heading, text: item.text }), "");
  });
  const explained = amountNote(input, ordered, amounts);
  if (explained !== null) lines.push(explained, "");
  lines.push(closing(amounts, invoice.currency, items), "", fillTemplate("thanks"));

  const information = items.some((item) => item.information);
  const subject = fillTemplate("subject", {
    invoice_number: header.number,
    bl: header.bl === null ? "" : fillTemplate("subject_bl", { bl: header.bl }),
    request: fillTemplate(information ? "subject_information" : "subject_review"),
  });

  const evidence: DraftEvidence[] = [];
  items.forEach((item) => evidence.push(...item.evidence));
  return {
    template_version: DISPUTE_TEMPLATE_VERSION,
    subject,
    body: lines.join("\n"),
    facts: {
      invoice_number: header.number,
      invoice_date: header.date,
      bl_number: header.bl,
      containers: header.containers,
      charges: header.charges,
      invoice_total: header.total,
      currency: invoice.currency,
      left_out: header.leftOut,
      customer_name: customer,
      // The verified legal name the email uses, or null when none is on file and the display name stands in.
      legal_name: legal === "" || input.legalName === null ? null : { id: input.legalName.id, name: legal },
      // The wording says an authorization exists and is attached. Nothing here checks either, so the draft
      // only marks that one is required before it can be submitted. No document is recorded as present.
      authorization: { required_before_submission: true, document: null },
      calculation: calculation(input, amounts),
    },
    findings: ordered.map((finding, index) => ({
      finding_status_id: finding.findingStatusId,
      finding_id: finding.findingId,
      position: index + 1,
      facts: items[index]?.facts ?? {},
    })),
    evidence,
    attachments: attachments(invoice, ordered, items),
    ...amounts,
  };
}

// ---------------------------------------------------------------------------
// Money. counted() decides every figure; this only says which findings go in and why none came out.
// ---------------------------------------------------------------------------

/**
 * original_total is counted() over every included finding (overlap-adjusted, never a sum). requested_amount
 * is counted() over the R3, R4 and R5 findings only: R1 and R2 keep their own amounts and ask for a review.
 * An amount that can't be established is null with its reason, never 0.00.
 */
export function disputeAmounts(input: Pick<DisputeDraftInput, "invoice" | "findings" | "runFigure">): DisputeAmounts {
  const { invoice, findings } = input;
  const mixed = findings.some((finding) => finding.currency !== invoice.currency);
  const manual = findings.some((finding) => finding.rule === "manual");
  const dollars = findings.filter((finding) => finding.rule === "R3" || finding.rule === "R4" || finding.rule === "R5");
  if (mixed) {
    return { original_total: null, original_total_state: "not_calculable", requested_amount: null, amount_state: "not_established", amount_reason: "currency_mismatch" };
  }
  const countedInvoice = countedInvoiceOf(invoice);
  const printed = countedInvoice === null ? null : classifyPrintedTotal(countedInvoice);
  const run = input.runFigure !== null && MONEY.test(input.runFigure) ? new Decimal(input.runFigure) : null;
  const known = countedInvoice !== null && printed !== null && printed.kind === "valid" && run !== null;
  const original = known ? provenAmount(countedInvoice, findings) : null;
  const total: Pick<DisputeAmounts, "original_total" | "original_total_state"> =
    original === null
      ? { original_total: null, original_total_state: "not_calculable" }
      : { original_total: original.toFixed(2), original_total_state: manual ? "excludes_manual" : "complete" };
  const none = (amount_reason: DisputeAmounts["amount_reason"]): DisputeAmounts => ({
    ...total,
    requested_amount: null,
    amount_state: "not_established",
    amount_reason,
  });
  if (manual) return none("manual_finding_not_combined");
  if (dollars.length === 0) return none("whole_invoice_only");
  if (countedInvoice === null || printed === null || printed.kind !== "valid") return none("printed_total_not_valid");
  if (run === null) return none("calculated_amount_unknown");
  const requested = provenAmount(countedInvoice, dollars);
  if (!requested.greaterThan(0)) return none("calculated_amount_zero");
  return { ...total, requested_amount: requested.toFixed(2), amount_state: "established", amount_reason: null };
}

/** The database refuses a held invoice before a draft is built, so a hold here stops the draft rather than ask for less. */
function provenAmount(invoice: CountedInvoice, findings: readonly DraftFinding[]): Decimal {
  const { amount, hold } = counted(invoice, findings.map(countedFinding));
  if (hold !== null) throw new FactsError("facts_unavailable", holdText(hold, invoice.currency));
  return amount;
}

/** counted()'s own parts of the requested amount, and whether it is the listed R3, R4 and R5 amounts added up. */
function requestedParts(input: DisputeDraftInput, amounts: DisputeAmounts): { parts: CountedParts; added: Decimal; differs: boolean } | null {
  const invoice = countedInvoiceOf(input.invoice);
  if (invoice === null || amounts.requested_amount === null) return null;
  const dollars = input.findings.filter((finding) => finding.rule === "R3" || finding.rule === "R4" || finding.rule === "R5");
  const { parts } = counted(invoice, dollars.map(countedFinding));
  const added = sum(dollars.map((finding) => finding.amount));
  return { parts, added, differs: !added.equals(amounts.requested_amount) };
}

/**
 * How the requested amount was put together, for staff. Recorded with the draft and never part of the email.
 * differs_from_findings: the amount is not the listed R3, R4 and R5 amounts added up. The email says how it is made up
 * then, and in some other cases (amountNote).
 */
function calculation(input: DisputeDraftInput, amounts: DisputeAmounts): Record<string, unknown> | null {
  const read = requestedParts(input, amounts);
  return read === null ? null : { ...read.parts, findings_added_up: read.added.toFixed(2), differs_from_findings: read.differs };
}

/**
 * How the requested amount is made up: when it is not the listed findings' amounts added up, and whenever printed
 * free time and an overlap are asked for together, since the overlap's item names its days and not its dollars. Null otherwise.
 * The parts are counted()'s own. If they don't add up to the requested amount, the email can't explain it and
 * the draft stops.
 */
function amountNote(input: DisputeDraftInput, ordered: readonly DraftFinding[], amounts: DisputeAmounts): string | null {
  const { invoice } = input;
  const read = requestedParts(input, amounts);
  const free = ordered.find((finding) => finding.rule === "R3");
  const both = free?.freeTimeBasis === "printed" && ordered.some((finding) => finding.rule === "R5");
  if (read === null || amounts.requested_amount === null || !(read.differs || both)) return null;
  const { parts } = read;
  const numbered = ordered.map((finding, index) => ({ finding, number: index + 1 }));
  const money = numbered.filter(({ finding }) => finding.rule === "R3" || finding.rule === "R4" || finding.rule === "R5");
  const shares = (finding: DraftFinding): boolean =>
    free !== undefined && finding !== free && !(finding.rule === "R4" && isTotal(finding)) && finding.lineIds.some((id) => free.lineIds.includes(id));
  const pieces: { amount: Decimal; text: (amount: string) => string; numbers: number[] }[] = [];
  const own = (chosen: typeof money): void => {
    if (chosen.length === 0) return;
    const numbers = chosen.map((item) => item.number);
    pieces.push({
      amount: sum(chosen.map((item) => item.finding.amount)),
      numbers,
      text: (amount) => fillTemplate("amount_part", { amount, items: itemsText(numbers) }),
    });
  };
  const shared = money.filter(({ finding }) => shares(finding));
  if (free !== undefined && !parts.used_line_findings) {
    const number = numbered.find((item) => item.finding === free)?.number ?? 0;
    own(money.filter(({ finding }) => finding === free));
    const left = sum(parts.overlap_days.map((item) => item.amount));
    const owing = new Set(parts.overlap_days.filter((item) => !new Decimal(item.amount).isZero()).map((item) => item.day));
    const overlaps = shared.filter(({ finding }) => finding.rule === "R5" && (finding.dayAmounts ?? []).some((item) => owing.has(item.day)));
    // Free time takes nothing from these overlaps: each is asked for in full.
    if (left.greaterThan(0) && left.equals(sum(overlaps.map((item) => item.finding.amount)))) own(overlaps);
    else if (left.greaterThan(0)) {
      const numbers = overlaps.map((item) => item.number);
      pieces.push({
        amount: left,
        numbers,
        text: (amount) => fillTemplate("amount_part_overlap", { amount, free_time: itemsText([number]), items: itemsText(numbers) }),
      });
    }
  } else own(shared);
  own(money.filter(({ finding }) => finding !== free && !shares(finding)));
  pieces.sort((left, right) => (left.numbers[0] ?? 0) - (right.numbers[0] ?? 0));
  const total = pieces.reduce((added, piece) => added.plus(piece.amount), new Decimal(0));
  const only = pieces[0];
  if (only === undefined || !total.equals(amounts.requested_amount)) {
    throw new FactsError("facts_unavailable", "The requested amount can't be explained from the findings in this email.");
  }
  const requested = moneyText(invoice.currency, amounts.requested_amount);
  const sentences = [
    pieces.length === 1
      ? fillTemplate("amount_one", { amount: requested, items: itemsText(only.numbers) })
      : fillTemplate("amount_many", { total: requested, parts: list(pieces.map((piece) => piece.text(moneyText(invoice.currency, piece.amount.toFixed(2))))) }),
  ];
  const named = new Set(pieces.flatMap((piece) => piece.numbers));
  const covered = money.map((item) => item.number).filter((number) => !named.has(number));
  if (covered.length > 0) sentences.push(fillTemplate(covered.length === 1 ? "amount_covered_one" : "amount_covered_many", { items: itemsText(covered, true) }));
  if (money.some(({ finding }) => finding.rule === "R5")) sentences.push(fillTemplate("amount_once"));
  return sentences.join(" ");
}

/** "item 2", "items 2 and 3". */
function itemsText(numbers: readonly number[], first = false): string {
  if (numbers.length === 1) return fillTemplate(first ? "item_one_first" : "item_one", { number: String(numbers[0]) });
  return fillTemplate(first ? "item_many_first" : "item_many", { numbers: list(numbers.map(String)) });
}

function countedFinding(finding: DraftFinding): CountedFinding {
  return {
    rule: finding.rule as CountedFinding["rule"],
    line_ids: finding.lineIds,
    disputable_amount: finding.amount,
    evidence: finding.evidence.map((item) => ({ field: item.field })),
    day_amounts: finding.dayAmounts ?? null,
  };
}

/** The stored rows as counted() reads them. Null when the total row is not one of the stored shapes. */
function countedInvoiceOf(invoice: DraftInvoice): CountedInvoice | null {
  const row = invoice.elements.find((element) => element.key === "total_due");
  if (row === undefined) return null;
  let total: ElementValue | ConfirmedAbsent;
  if (row.state === "confirmed_absent") total = confirmedAbsentFromStore();
  else if (row.state === "suggested_absent" || row.state === "not_applicable") total = { state: row.state, page: null };
  else if ((row.state === "present" || row.state === "unreadable") && row.text !== null && row.text !== "" && row.page !== null) {
    // The database accepts a printed total only from its stored canonical value ("1234.56"), never from
    // the printed text. counted() would fall back to the text, so a total without that value stops here.
    if (row.state === "present" && (row.value === null || !MONEY.test(row.value))) return null;
    total = { state: row.state, text: row.text, page: row.page };
    if (row.value !== null && row.value !== "") total.value = row.value;
  } else return null;
  return {
    currency: invoice.currency,
    lines: invoice.lines.map((line) => ({ id: line.lineId, charged_from: line.from, charged_to: line.to, rate: line.rate, amount: line.amount })),
    elements: { total_due: total },
  };
}

// ---------------------------------------------------------------------------
// The invoice header: only reviewed, present values are stated. A missing one drops its clause.
// ---------------------------------------------------------------------------

type Header = {
  number: string;
  date: string | null;
  bl: string | null;
  containers: string[];
  charges: string[];
  total: string | null;
  currency: string;
  leftOut: string[];
};

function headerFacts(invoice: DraftInvoice): Header {
  const leftOut: string[] = [];
  const dateRow = reviewedValue(invoice, "invoice_date", leftOut);
  const blRow = reviewedValue(invoice, "bl_number", leftOut);
  const totalRow = reviewedValue(invoice, "total_due", leftOut);
  const date = dateRow !== null && dateRow.value !== null && ISO.test(dateRow.value) ? dateRow.value : null;
  const bl = blRow === null ? null : oneLine(blRow.value ?? blRow.text ?? "");
  const total = totalRow !== null && totalRow.value !== null && MONEY.test(totalRow.value) ? totalRow.value : null;
  return {
    number: oneLine(invoice.number),
    date,
    bl: bl === "" ? null : bl,
    containers: unique(invoice.lines.map((line) => line.container)),
    charges: unique(invoice.lines.map((line) => line.charge)).sort(),
    total,
    currency: invoice.currency,
    leftOut,
  };
}

function opening(header: Header): string {
  const charges = header.charges.map(chargeWord);
  let bl = "";
  if (header.bl !== null) bl = fillTemplate(charges.length > 0 ? "opening_bl_after_charges" : "opening_bl", { bl: header.bl });
  let containers = "";
  if (header.containers.length === 1) containers = fillTemplate("opening_container", { containers: list(header.containers) });
  if (header.containers.length > 1) containers = fillTemplate("opening_containers", { containers: list(header.containers) });
  return fillTemplate("opening", {
    invoice_number: header.number,
    dated: header.date === null ? "" : fillTemplate("opening_dated", { date: dateText(header.date) }),
    charges: charges.length === 0 ? "" : fillTemplate("opening_charges", { charges: list(charges) }),
    bl,
    containers,
    total: header.total === null ? "" : fillTemplate("opening_total", { total: moneyText(header.currency, header.total) }),
  });
}

function closing(amounts: DisputeAmounts, currency: string, items: readonly Item[]): string {
  if (amounts.amount_state === "established" && amounts.requested_amount !== null) {
    return fillTemplate("closing_amount", { amount: moneyText(currency, amounts.requested_amount) });
  }
  const many = items.length > 1;
  if (items.some((item) => item.information)) return fillTemplate(many ? "closing_information_many" : "closing_information_one");
  return fillTemplate(many ? "closing_review_many" : "closing_review_one");
}

function attachments(invoice: DraftInvoice, findings: readonly DraftFinding[], items: readonly Item[]): DraftAttachment[] {
  const out: DraftAttachment[] = [
    {
      source_invoice_id: invoice.id,
      document_id: invoice.documentId,
      document_sha256: invoice.documentSha256,
      role: "invoice",
      suggested: true,
      reason: "disputed_invoice",
      finding_status_ids: findings.map((finding) => finding.findingStatusId),
    },
  ];
  // A related invoice may show charges the customer does not want to disclose: listed, never suggested.
  const related = new Map<string, DraftAttachment>();
  items.forEach((item, index) => {
    const statusId = findings[index]?.findingStatusId;
    if (statusId === undefined) return;
    for (const other of item.related) {
      if (other.documentId === invoice.documentId) continue;
      const existing = related.get(other.documentId);
      if (existing !== undefined) {
        if (!existing.finding_status_ids.includes(statusId)) existing.finding_status_ids.push(statusId);
        continue;
      }
      related.set(other.documentId, {
        source_invoice_id: other.id,
        document_id: other.documentId,
        document_sha256: other.documentSha256,
        role: "related_invoice",
        suggested: false,
        reason: "may_disclose_other_charges",
        finding_status_ids: [statusId],
      });
    }
  });
  return [...out, ...[...related.values()].sort((left, right) => cmp(left.document_id, right.document_id))];
}

// ---------------------------------------------------------------------------
// One item per finding.
// ---------------------------------------------------------------------------

/** The email an item goes into: its findings in order, and whether an amount is requested. */
type Around = { ordered: readonly DraftFinding[]; requested: boolean };

function itemFor(finding: DraftFinding, input: DisputeDraftInput, around: Around): Item {
  if (finding.rule === "manual") return manualItem(finding, input.invoice);
  const version = knownVersion(finding);
  if (version === undefined || version !== finding.ruleVersion) {
    throw new FactsError("unknown_rule_version", `No template reads ${finding.rule} version ${finding.ruleVersion}.`);
  }
  if (finding.rule === "R1") return missingInformation(finding, input.invoice);
  if (finding.rule === "R2") return invoiceDate(finding, input.invoice);
  if (finding.rule === "R3") return finding.freeTimeBasis === "printed" ? printedFreeTimeItem(finding, input.invoice, around) : freeTime(finding, input);
  if (finding.rule === "R4") return isTotal(finding) ? totalMismatch(finding, input.invoice) : lineMismatch(finding, input.invoice);
  return overlap(finding, input);
}

/**
 * R1. The run lists the elements it found confirmed absent. Each is read again from the reviewed row:
 * confirmed absent is listed as not located, unreadable as not legible, not applicable is never mentioned,
 * and anything not verified is left out (and recorded in the facts), never stated.
 */
function missingInformation(finding: DraftFinding, invoice: DraftInvoice): Item {
  const keys = finding.evidence.map((item) => item.field);
  const labels = keys.map((key) => (key in ELEMENTS ? ELEMENTS[key as ElementKey].label : ""));
  if (keys.length === 0 || labels.includes("") || finding.expected !== labels.join("; ") || finding.actual !== "confirmed absent") {
    throw mismatch(finding, "the missing-information list is not in the expected form");
  }
  const absent: string[] = [];
  const unreadable: string[] = [];
  const leftOut: string[] = [];
  const evidence: DraftEvidence[] = baseEvidence(finding, invoice, false);
  for (const key of keys) {
    const row = invoice.elements.find((element) => element.key === key);
    const phrase = DISPUTE_ELEMENT_PHRASES[key];
    if (row === undefined || phrase === undefined) throw mismatch(finding, `${key} is not a stored element`);
    const state = informationState(row);
    if (state === "not_applicable") continue;
    if (state === "confirmed_absent") absent.push(key);
    else if (state === "unreadable") unreadable.push(key);
    else {
      leftOut.push(key);
      continue;
    }
    evidence.push({ finding_status_id: finding.findingStatusId, kind: "element", source_invoice_id: invoice.id, element_key: key, element_field_version: row.fieldVersion });
  }
  if (absent.length === 0 && unreadable.length === 0) throw mismatch(finding, "no listed information is confirmed absent or unreadable now");
  const parts: string[] = [];
  if (absent.length > 0) parts.push(fillTemplate("r1_absent", { invoice_number: oneLine(invoice.number), list: bullets(absent) }));
  if (unreadable.length > 0) parts.push(fillTemplate("r1_unreadable", { invoice_number: oneLine(invoice.number), list: bullets(unreadable) }));
  parts.push(fillTemplate("r1_ask"));
  return {
    heading: fillTemplate(absent.length > 0 ? "r1_heading" : "r1_heading_legible"),
    text: parts.join("\n"),
    facts: { kind: "missing_information", confirmed_absent: absent, unreadable, not_verified_left_out: leftOut },
    evidence,
    related: [],
    information: true,
  };
}

/**
 * R2. States the invoice's own date and its own last charge date, and the days between them. No deadline,
 * period or rule is named. A reissue's finding is the reissue's own dates in the same form, so the original
 * is never named here. Any other form stops the draft.
 */
function invoiceDate(finding: DraftFinding, invoice: DraftInvoice): Item {
  const expected = /^issued by (\d{4}-\d{2}-\d{2}) \(counting (\d{4}-\d{2}-\d{2}) as day ([01])\)$/.exec(finding.expected);
  const actual = /^issued (\d{4}-\d{2}-\d{2})$/.exec(finding.actual);
  const dated = reviewedValue(invoice, "invoice_date", []);
  const last = [...invoice.lines].map((line) => line.to).sort().at(-1);
  if (expected === null || actual === null || dated === null || last === undefined) throw mismatch(finding, "the invoice date or last charge date is not available");
  const [, , start, day] = expected;
  if (dated.value !== actual[1] || start !== last || `day${day ?? ""}` !== finding.convention) {
    throw mismatch(finding, "the dates do not match the reviewed invoice");
  }
  if (!sameIds(finding.lineIds, invoice.lines.map((line) => line.lineId))) throw mismatch(finding, "the charge lines changed");
  const gap = dayCount(last, actual[1] ?? "", "day0");
  if (!(gap > 0)) throw mismatch(finding, "the invoice date is not after the last charge date");
  return {
    heading: fillTemplate("r2_heading"),
    text: fillTemplate("r2_text", {
      invoice_number: oneLine(invoice.number),
      invoice_date: dateText(actual[1] ?? ""),
      last_charge: dateText(last),
      gap: days(gap),
    }),
    facts: { kind: "invoice_date", invoice_date: actual[1], last_charge_date: last, days_between: gap },
    evidence: [...baseEvidence(finding, invoice, true), elementEvidence(finding, invoice, "invoice_date")],
    related: [],
    information: false,
  };
}

const PRINTED_KEYS: readonly PrintedElementKey[] = ["free_time_start", "free_time_end", "free_time_days", "charged_dates", "rates"];

/**
 * R3 from the free time printed on the invoice: the rule's own calculation (printedFigures), run again on the reviewed
 * invoice. The finding's stored text, amount and days must be exactly its result, so a finding from before a
 * correction never matches. Anything else is a reason for staff.
 */
function readPrintedFinding(finding: DraftFinding, invoice: DraftInvoice): { figures: PrintedFigures; lines: DraftLine[]; container: string } | { problem: string } {
  const again = { problem: PRINTED_RUN_AGAIN };
  if (finding.ruleVersion !== PRINTED_RULE_VERSION) return again;
  const lines = invoice.lines.filter((line) => finding.lineIds.includes(line.lineId)).sort((left, right) => cmp(left.from, right.from));
  const containers = unique(lines.map((line) => line.container));
  const availability = elementDate(reviewedValue(invoice, "container_availability_date", []));
  // The rule prices only an invoice whose lines are all demurrage for one container, on consecutive days.
  if (
    lines.length === 0
    || lines.length !== invoice.lines.length
    || !sameIds(finding.lineIds, lines.map((line) => line.lineId))
    || containers.length !== 1
    || lines.some((line, index) => line.charge !== "demurrage" || !validLine(line) || (index > 0 && line.from !== addDays(lines[index - 1]?.to ?? "", 1)))
    || finding.currency !== invoice.currency
    || finding.contractVersionId !== null
    || availability === null
  ) return again;
  const elements: Partial<Record<PrintedElementKey, ElementValue | ConfirmedAbsent>> = {};
  for (const key of PRINTED_KEYS) {
    const element = storedElement(invoice.elements.find((row) => row.key === key));
    if (element === null) return again;
    elements[key] = element;
  }
  const figures = printedFigures({
    currency: invoice.currency,
    availability,
    elements: elements as Record<PrintedElementKey, ElementValue | ConfirmedAbsent>,
    lines: lines.map((line) => ({ charged_from: line.from, charged_to: line.to, amount: new Decimal(line.amount), days: String(line.days), rate: line.rate })),
  });
  if ("missing" in figures) return again;
  const days = finding.dayAmounts ?? [];
  if (
    figures.free.length === 0
    || finding.expected !== figures.expectedText
    || finding.actual !== figures.actualText
    || finding.amount !== figures.disputable
    || days.length !== figures.owed.length
    || figures.owed.some((owed, index) => days[index]?.day !== owed.day || days[index]?.amount !== owed.amount)
  ) return again;
  return { figures, lines, container: containers[0] ?? "" };
}

export const PRINTED_RUN_AGAIN = "the free time printed on the invoice no longer gives this finding. Run the checks again";

/** A reviewed element as the rule reads it. Null when it is missing or not verified. */
function storedElement(row: DraftElement | undefined): ElementValue | ConfirmedAbsent | null {
  if (row === undefined) return null;
  const state = informationState(row);
  if (state === "confirmed_absent") return confirmedAbsentFromStore();
  if (state === "not_applicable") return { state, page: null };
  if ((state === "present" || state === "unreadable") && row.text !== null && row.text !== "" && row.page !== null) {
    return { state, text: row.text, page: row.page, ...(row.value === null || row.value === "" ? {} : { value: row.value }) };
  }
  return null;
}

/** The printed dates conflict in two or more ways: the email would ask for money and question the same dates. */
function conflictText(figures: PrintedFigures): string | null {
  return figures.flags.length < 2 ? null : `the free time printed on the invoice conflicts in more than one way: ${figures.flags.join("; ")}`;
}

/**
 * Why a finding can't go in a dispute email, or null. Only a finding based on printed free time can have one. "Mark
 * validated", approval and the staff pages ask this; the draft refuses the same findings itself.
 *   conflicts  the printed dates conflict in two or more ways. It stays Identified until the invoice is corrected.
 *   stale      the reviewed invoice no longer gives this finding. The checks have to run again.
 */
export function printedFindingProblem(finding: DraftFinding, invoice: DraftInvoice): { kind: "conflicts" | "stale"; text: string } | null {
  if (finding.rule !== "R3" || finding.freeTimeBasis !== "printed") return null;
  const read = readPrintedFinding(finding, invoice);
  if ("problem" in read) return { kind: "stale", text: `${sentence(read.problem)}.` };
  const conflicts = conflictText(read.figures);
  return conflicts === null ? null : { kind: "conflicts", text: `${sentence(conflicts)}.` };
}

function sentence(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

/**
 * R3 without contract terms. States only what the carrier's invoice prints, and arithmetic on it. The rates are quoted
 * only when the calculation used them. A day the invoice leaves in doubt gets a question, and one sentence says
 * whether the requested amount holds it: it does only when an overlap in the same email covers that day.
 */
function printedFreeTimeItem(finding: DraftFinding, invoice: DraftInvoice, around: Around): Item {
  const read = readPrintedFinding(finding, invoice);
  if ("problem" in read) throw mismatch(finding, read.problem);
  const { figures, lines, container } = read;
  const conflicts = conflictText(figures);
  if (conflicts !== null) throw mismatch(finding, conflicts);
  const { printed, before, dayZero, early } = figures;
  const money = (amount: string): string => moneyText(invoice.currency, amount);

  let window = fillTemplate("r3p_ending", { end: dateText(printed.end) });
  if (printed.start !== undefined && dayZero !== null && printed.days !== undefined) {
    window = fillTemplate("r3p_window_days", { days: days(printed.days), range: rangeText(printed.start, printed.end) });
  } else if (printed.start !== undefined) {
    window = fillTemplate("r3p_window", { range: rangeText(printed.start, printed.end) });
  } else if (printed.days !== undefined) {
    window = fillTemplate("r3p_days_ending", { days: days(printed.days), end: dateText(printed.end) });
  }
  const billed = fillTemplate("r3p_billed", {
    charge: chargeWord("demurrage"),
    container: oneLine(container),
    billed_days: days(figures.billedDays),
    span: spanText(figures.first, figures.last),
    billed: money(figures.billed.toFixed(2)),
  });
  const freeCount = figures.free.length;
  const freeSpans = spansText(figures.free.map((item) => item.day));
  const free = freeCount === 1
    ? fillTemplate("r3p_free_one", { span: freeSpans, days: days(1) })
    : fillTemplate("r3p_free_many", { spans: freeSpans, days: days(freeCount) });
  // With no day left to price, the printed rates decide nothing and are not quoted.
  const usesRates = figures.method === "tiers" && figures.kept.length > 0;
  const priced = usesRates
    ? fillTemplate("r3p_at_tiers", {
        free,
        rates: oneLine(printed.ratesText ?? ""),
        next: dateText(addDays(printed.end, 1)),
        breakdown: breakdown(figures.kept, invoice.currency),
        expected: money(figures.expected.toFixed(2)),
      })
    : fillTemplate(freeCount === 1 ? "r3p_at_billed_one" : "r3p_at_billed_many", {
        free,
        breakdown: breakdown(figures.free, invoice.currency),
        amount: money(finding.amount),
      });
  const paragraphs = [[window, billed, priced].join(" ")];

  if (early !== null) paragraphs.push(fillTemplate("r3p_early", { availability: dateText(early.availability) }));
  const open: string[] = [];
  if (before !== null) {
    for (let day = before.from; day <= before.to; day = addDays(day, 1)) open.push(day);
    paragraphs.push(fillTemplate(open.length === 1 ? "r3p_before_one" : "r3p_before_many", { span: spanText(before.from, before.to), days: days(open.length) }));
  }
  if (dayZero !== null && printed.days !== undefined) {
    open.push(dayZero);
    paragraphs.push(fillTemplate("r3p_day_zero", { span_days: days(printed.days + 1), days: days(printed.days), date: dateText(dayZero) }));
  }
  if (around.requested && open.length > 0) {
    const overlaps = around.ordered.map((other, index) => ({ days: new Set((other.dayAmounts ?? []).map((item) => item.day)), number: index + 1, rule: other.rule })).filter((other) => other.rule === "R5");
    const claimed = open.filter((day) => overlaps.some((other) => other.days.has(day)));
    const left = open.filter((day) => !claimed.includes(day));
    const items = claimed.length === 0 ? "" : itemsText(overlaps.filter((other) => claimed.some((day) => other.days.has(day))).map((other) => other.number));
    let says = fillTemplate(dayZero !== null ? "r3p_out_day_zero" : open.length === 1 ? "r3p_out_before_one" : "r3p_out_before_many");
    if (claimed.length > 0) {
      says = left.length === 0
        ? fillTemplate(open.length === 1 ? "r3p_in_one" : "r3p_in_many", { items })
        : fillTemplate("r3p_in_some", { claimed: spansText(claimed), items, left: spansText(left) });
    }
    paragraphs[paragraphs.length - 1] = `${paragraphs[paragraphs.length - 1] ?? ""} ${says}`;
  }

  const keys: string[] = [
    "free_time_end",
    ...(printed.start === undefined ? [] : ["free_time_start"]),
    ...(printed.days === undefined ? [] : ["free_time_days"]),
    ...(usesRates ? ["rates"] : []),
    ...(early === null ? [] : ["container_availability_date"]),
  ];
  return {
    heading: fillTemplate("r3p_heading"),
    text: paragraphs.join("\n"),
    facts: {
      kind: "printed_free_time",
      method: figures.method,
      container,
      lines: lines.map((line) => line.lineId),
      free_time: { start: printed.start ?? null, end: printed.end, days: printed.days ?? null },
      billed_days: figures.billedDays,
      billed: figures.billed.toFixed(2),
      expected: figures.expected.toFixed(2),
      free: figures.free,
      kept: figures.kept,
      rates_quoted: usesRates ? oneLine(printed.ratesText ?? "") : null,
      days_in_question: open,
      starts_before_availability: early?.availability ?? null,
    },
    evidence: [...baseEvidence(finding, invoice, true), ...keys.map((key) => elementEvidence(finding, invoice, key))],
    related: [],
    information: false,
  };
}

/** "4 days at USD 150.00 and 2 days at USD 250.00", in date order. */
function breakdown(items: readonly PrintedDay[], currency: string): string {
  const runs: { rate: string; count: number }[] = [];
  for (const { rate } of items) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.rate === rate) last.count += 1;
    else runs.push({ rate, count: 1 });
  }
  return list(runs.map((run) => fillTemplate("r3p_rate", { days: days(run.count), rate: moneyText(currency, run.rate) })));
}

function spansText(sorted: readonly string[]): string {
  return list(blocks(sorted).map((block) => spanText(block.from, block.to)));
}

function elementDate(row: DraftElement | null): string | null {
  if (row === null) return null;
  const parsed = row.value !== null && ISO.test(row.value) ? row.value : parseDate(row.text ?? "");
  return isUnreadable(parsed) ? null : parsed;
}

/** R3. The contract's free time against the billed demurrage days, with the day count the run chose. */
function freeTime(finding: DraftFinding, input: DisputeDraftInput): Item {
  const { invoice } = input;
  const expected = /^(\d+) chargeable days?, (\d+\.\d{2}) ([A-Z]{3}) \(counting (\d{4}-\d{2}-\d{2}) as day ([01])\)$/.exec(finding.expected);
  const actual = /^billed (\d+) days?, (\d+\.\d{2}) ([A-Z]{3})$/.exec(finding.actual);
  if (expected === null || actual === null) throw mismatch(finding, "the free-time figures are not in the expected form");
  const lines = linesOf(finding, invoice).sort((left, right) => cmp(left.from, right.from));
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) throw mismatch(finding, "no charge line is named");
  const container = unique(lines.map((line) => line.container));
  const billed = sum(lines.map((line) => line.amount));
  const chargeable = Number(expected[1]);
  const billedDays = Number(actual[1]);
  const availability = expected[4] ?? "";
  const available = reviewedValue(invoice, "container_availability_date", []);
  const availableDate = available === null ? null : available.value !== null && ISO.test(available.value) ? available.value : parseDate(available.text ?? "");
  if (
    container.length !== 1
    || lines.some((line) => line.charge !== "demurrage")
    || expected[3] !== invoice.currency
    || actual[3] !== invoice.currency
    || finding.currency !== invoice.currency
    || !billed.equals(new Decimal(actual[2] ?? "0"))
    || dayCount(first.from, last.to, "day1") !== billedDays
    || availableDate === null
    || isUnreadable(availableDate)
    || availableDate !== availability
    || `day${expected[5] ?? ""}` !== finding.convention
    || chargeable > billedDays
    || !billed.minus(new Decimal(expected[2] ?? "0")).equals(new Decimal(finding.amount))
  ) {
    throw mismatch(finding, "the free-time figures do not match the reviewed invoice");
  }
  const contract = input.contracts.find((item) => item.versionId === finding.contractVersionId);
  if (contract === undefined) throw mismatch(finding, "the contract version is not available");
  const terms = contract.terms.filter((term) => term.termType === "free_time" && term.charge === "demurrage" && term.status === "confirmed");
  const term = terms[0];
  if (terms.length !== 1 || term === undefined || term.freeDays === null) throw mismatch(finding, "the contract does not have one confirmed free-time term");
  const sourceName = `r3_source_${contract.sourceKind}`;
  if (sourceName !== "r3_source_service_contract" && sourceName !== "r3_source_carrier_tariff" && sourceName !== "r3_source_nvocc_terms") {
    throw mismatch(finding, "the contract is not a carrier contract");
  }
  // Terms imported from customer settings carry the settings field ("demurrage.free_days") as their source.
  // That is not a place in the contract, so it is never printed as a section.
  const section = term.sourceSection === "demurrage.free_days" ? "" : oneLine(term.sourceSection);
  let chargeableText = fillTemplate("r3_chargeable_none");
  if (chargeable === 1) chargeableText = fillTemplate("r3_chargeable_one", { expected: moneyText(invoice.currency, expected[2] ?? "") });
  if (chargeable > 1) {
    chargeableText = fillTemplate("r3_chargeable_many", { count: String(chargeable), expected: moneyText(invoice.currency, expected[2] ?? "") });
  }
  const text = [
    fillTemplate("r3_provides", {
      source: fillTemplate(sourceName, { reference: oneLine(contract.reference) }),
      section: section === "" ? "" : fillTemplate("r3_section", { section }),
      free_days: term.freeDays === 1 ? fillTemplate("free_day_one") : fillTemplate("free_day_many", { count: String(term.freeDays) }),
      charge: chargeWord("demurrage"),
    }),
    fillTemplate("r3_billed", {
      charge: chargeWord("demurrage"),
      container: oneLine(container[0] ?? ""),
      billed_days: days(billedDays),
      span: spanText(first.from, last.to),
      billed: moneyText(invoice.currency, actual[2] ?? ""),
    }),
    fillTemplate(finding.convention === "day0" ? "r3_counting_day0" : "r3_counting_day1", {
      availability: dateText(availability),
      chargeable: chargeableText,
    }),
    fillTemplate("r3_ask"),
  ].join(" ");
  const evidence = [
    ...baseEvidence(finding, invoice, true),
    elementEvidence(finding, invoice, "container_availability_date"),
    {
      finding_status_id: finding.findingStatusId,
      kind: "contract_term",
      contract_version_id: contract.versionId,
      contract_term_id: term.id,
      source_section: term.sourceSection,
      ...(term.sourcePage === null ? {} : { source_page: term.sourcePage }),
    },
  ];
  return {
    heading: fillTemplate("r3_heading"),
    text,
    facts: {
      kind: "free_time",
      contract_reference: contract.reference,
      contract_section: term.sourceSection,
      free_days: term.freeDays,
      container: container[0],
      billed_days: billedDays,
      billed_from: first.from,
      billed_to: last.to,
      billed_amount: actual[2],
      availability_date: availability,
      convention: finding.convention,
      chargeable_days: chargeable,
      expected_amount: expected[2],
    },
    evidence,
    related: [],
    information: false,
  };
}

/** R4 on one line: the printed amount against the date span times the rate. */
function lineMismatch(finding: DraftFinding, invoice: DraftInvoice): Item {
  const expected = /^(\d+) days?, (\d+\.\d{2}) ([A-Z]{3})$/.exec(finding.expected);
  const actual = /^printed (\d+) days?, (\d+\.\d{2}) ([A-Z]{3})$/.exec(finding.actual);
  const lines = linesOf(finding, invoice);
  const line = lines[0];
  if (expected === null || actual === null || lines.length !== 1 || line === undefined) throw mismatch(finding, "the line figures are not in the expected form");
  const span = Number(expected[1]);
  const printed = Number(actual[1]);
  const product = new Decimal(line.rate).times(span);
  if (
    expected[3] !== invoice.currency
    || actual[3] !== invoice.currency
    || dayCount(line.from, line.to, "day1") !== span
    || line.days !== printed
    || !new Decimal(line.amount).equals(new Decimal(actual[2] ?? "0"))
    || !product.equals(new Decimal(expected[2] ?? "0"))
    || !new Decimal(line.amount).minus(product).equals(new Decimal(finding.amount))
  ) {
    throw mismatch(finding, "the line figures do not match the reviewed charge line");
  }
  const parts = [
    fillTemplate("r4_line_text", {
      charge: chargeWord(line.charge),
      container: oneLine(line.container),
      range: rangeText(line.from, line.to),
      span: days(span),
      rate: moneyText(invoice.currency, line.rate),
      amount: moneyText(invoice.currency, line.amount),
      product: moneyText(invoice.currency, product.toFixed(2)),
    }),
  ];
  if (printed !== span) parts.push(fillTemplate("r4_line_days", { span: days(span), printed: days(printed) }));
  parts.push(fillTemplate("r4_line_ask"));
  return {
    heading: fillTemplate("r4_line_heading"),
    text: parts.join(" "),
    facts: {
      kind: "line_amount",
      container: line.container,
      charge: line.charge,
      from: line.from,
      to: line.to,
      span_days: span,
      printed_days: printed,
      rate: line.rate,
      printed_amount: line.amount,
      days_times_rate: product.toFixed(2),
    },
    evidence: baseEvidence(finding, invoice, true),
    related: [],
    information: false,
  };
}

/** R4 on the total: the printed total against the sum of the charge lines. */
function totalMismatch(finding: DraftFinding, invoice: DraftInvoice): Item {
  const expected = /^(\d+\.\d{2}) ([A-Z]{3})$/.exec(finding.expected);
  const actual = /^(\d+\.\d{2}) ([A-Z]{3})$/.exec(finding.actual);
  const total = reviewedValue(invoice, "total_due", []);
  if (expected === null || actual === null || total === null || total.value === null) throw mismatch(finding, "the total figures are not in the expected form");
  const lineSum = sum(invoice.lines.map((line) => line.amount));
  if (
    expected[2] !== invoice.currency
    || actual[2] !== invoice.currency
    || !sameIds(finding.lineIds, invoice.lines.map((line) => line.lineId))
    || !lineSum.equals(new Decimal(expected[1] ?? "0"))
    || total.value !== actual[1]
    || !new Decimal(total.value).minus(lineSum).equals(new Decimal(finding.amount))
  ) {
    throw mismatch(finding, "the total figures do not match the reviewed invoice");
  }
  return {
    heading: fillTemplate("r4_total_heading"),
    text: fillTemplate("r4_total_text", {
      invoice_number: oneLine(invoice.number),
      sum: moneyText(invoice.currency, lineSum.toFixed(2)),
      total: moneyText(invoice.currency, total.value),
    }),
    facts: { kind: "invoice_total", line_sum: lineSum.toFixed(2), printed_total: total.value },
    evidence: [...baseEvidence(finding, invoice, true), elementEvidence(finding, invoice, "total_due")],
    related: [],
    information: false,
  };
}

/**
 * R5. Overlapping dates with one or more earlier invoices, each with one or more ranges. Every reference is
 * found again in the reviewed data: one invoice with that number among the invoices approved in the same
 * checks for the same carrier and currency, with a line for the same container and charge on exactly those
 * dates. The overlapping days are counted once however many earlier lines cover them, and must price to the
 * finding's own amount. Anything else stops the draft. The wording never says the charge was billed twice.
 */
function overlap(finding: DraftFinding, input: DisputeDraftInput): Item {
  const { invoice } = input;
  const lines = linesOf(finding, invoice);
  const line = lines[0];
  const actual = /^(.+), at (\d+\.\d{2}) ([A-Z]{3}) per day$/.exec(finding.actual);
  const prefix = "no overlapping charge with ";
  if (lines.length !== 1 || line === undefined || actual === null || !finding.expected.startsWith(prefix)) {
    throw mismatch(finding, "the overlap is not in the expected form");
  }
  const notes = earlierNotes(finding.expected.slice(prefix.length), input.related);
  if (notes === null || notes.length === 0) throw mismatch(finding, "an earlier invoice could not be identified");
  const overlapDays = new Set<string>();
  const evidence: DraftEvidence[] = baseEvidence(finding, invoice, true);
  const sentences: string[] = [];
  const facts: { invoice_number: string; invoice_date: string | null; ranges: { from: string; to: string }[] }[] = [];
  const thisDate = reviewedValue(invoice, "invoice_date", [])?.value ?? null;
  for (const note of notes) {
    const earlierDate = reviewedValue(note.invoice, "invoice_date", [])?.value ?? null;
    if (note.invoice.id === invoice.id || note.invoice.currency !== invoice.currency) throw mismatch(finding, "an earlier invoice is not a different invoice in this currency");
    if (thisDate === null || earlierDate === null || !ISO.test(earlierDate) || !(earlierDate < thisDate)) throw mismatch(finding, "an earlier invoice is not dated before this one");
    evidence.push({
      finding_status_id: finding.findingStatusId,
      kind: "related_invoice",
      source_invoice_id: note.invoice.id,
      document_id: note.invoice.documentId,
      document_sha256: note.invoice.documentSha256,
    });
    for (const range of note.ranges) {
      const matches = note.invoice.lines.filter(
        (other) => other.container === line.container && other.charge === line.charge && other.from === range.from && other.to === range.to,
      );
      if (matches.length === 0) throw mismatch(finding, "an earlier charge line was not found on the reviewed invoice");
      for (const other of matches) {
        evidence.push({
          finding_status_id: finding.findingStatusId,
          kind: "related_line",
          source_invoice_id: note.invoice.id,
          charge_line_id: other.id,
          line_since_revision: other.sinceRevision,
        });
      }
      const start = range.from > line.from ? range.from : line.from;
      const end = range.to < line.to ? range.to : line.to;
      if (start > end) throw mismatch(finding, "an earlier charge does not overlap this one");
      for (let day = start; day <= end; day = addDays(day, 1)) overlapDays.add(day);
    }
    facts.push({ invoice_number: note.invoice.number, invoice_date: earlierDate, ranges: note.ranges });
    sentences.push(
      fillTemplate("r5_earlier", {
        number: oneLine(note.invoice.number),
        dated: fillTemplate("opening_dated", { date: dateText(earlierDate) }),
        charge: chargeWord(line.charge),
        ranges: list(note.ranges.map((range) => rangeText(range.from, range.to))),
      }),
    );
  }
  const dayList = [...overlapDays].sort();
  const priced = new Decimal(line.rate).times(dayList.length);
  if (
    actual[3] !== invoice.currency
    || actual[2] !== line.rate
    || actual[1] !== dayPhrase(dayList)
    || !priced.equals(new Decimal(finding.amount))
  ) {
    throw mismatch(finding, "the overlapping days do not match the finding");
  }
  const text = [
    fillTemplate("r5_this", { charge: chargeWord(line.charge), container: oneLine(line.container), range: rangeText(line.from, line.to) }),
    ...sentences,
    fillTemplate("r5_overlap", { overlap: list(blocks(dayList).map((block) => spanText(block.from, block.to))), days: days(dayList.length) }),
    fillTemplate(notes.length === 1 && notes[0]?.ranges.length === 1 ? "r5_ask_two" : "r5_ask_many"),
  ].join(" ");
  return {
    heading: fillTemplate("r5_heading"),
    text,
    facts: {
      kind: "overlapping_dates",
      container: line.container,
      charge: line.charge,
      from: line.from,
      to: line.to,
      earlier: facts,
      overlap_days: dayList,
    },
    evidence,
    related: notes.map((note) => note.invoice),
    information: false,
  };
}

type EarlierNote = { invoice: DraftInvoice; ranges: { from: string; to: string }[] };

/**
 * Reads "NUMBER (FROM through TO; FROM through TO); NUMBER (...)". An invoice number is free text, so the
 * string is not split on punctuation: each candidate invoice is tried at the current position, and the
 * whole string must be consumed. No match, or more than one way to read it, is null.
 */
function earlierNotes(text: string, related: readonly DraftInvoice[]): EarlierNote[] | null {
  const readings: EarlierNote[][] = [];
  const walk = (rest: string, soFar: EarlierNote[]): void => {
    if (readings.length > 1) return;
    for (const invoice of related) {
      if (!rest.startsWith(`${invoice.number} (`)) continue;
      const ranges = /^\((\d{4}-\d{2}-\d{2} through \d{4}-\d{2}-\d{2}(?:; \d{4}-\d{2}-\d{2} through \d{4}-\d{2}-\d{2})*)\)/.exec(rest.slice(invoice.number.length + 1));
      if (ranges === null) continue;
      const note: EarlierNote = {
        invoice,
        ranges: (ranges[1] ?? "").split("; ").map((range) => ({ from: range.slice(0, 10), to: range.slice(-10) })),
      };
      const after = rest.slice(invoice.number.length + 1 + ranges[0].length);
      if (after === "") readings.push([...soFar, note]);
      else if (after.startsWith("; ")) walk(after.slice(2), [...soFar, note]);
    }
  };
  walk(text, []);
  const only = readings[0];
  if (readings.length !== 1 || only === undefined) return null;
  // The same number on two invoices is two readings above, so each number here names exactly one invoice.
  return only;
}

/** A reviewer-recorded finding. Only the reviewed charge lines are stated; the reviewer's wording is not used. */
function manualItem(finding: DraftFinding, invoice: DraftInvoice): Item {
  const lines = linesOf(finding, invoice);
  if (lines.length === 0) throw mismatch(finding, "a reviewer-recorded finding needs a charge line to state");
  const many = lines.length > 1;
  const text = [
    ...lines.map((line) =>
      fillTemplate("manual_line", {
        charge: chargeWord(line.charge),
        container: oneLine(line.container),
        range: rangeText(line.from, line.to),
        amount: moneyText(invoice.currency, line.amount),
      }),
    ),
    fillTemplate(many ? "manual_ask_many" : "manual_ask_one"),
  ].join(" ");
  return {
    heading: fillTemplate(many ? "manual_heading_many" : "manual_heading_one"),
    text,
    facts: { kind: "reviewer_recorded", lines: lines.map((line) => ({ container: line.container, charge: line.charge, from: line.from, to: line.to, amount: line.amount })) },
    evidence: baseEvidence(finding, invoice, true),
    related: [],
    information: false,
  };
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

type InformationState = "present" | "confirmed_absent" | "unreadable" | "not_applicable" | "not_verified";

/** The four states are never interchangeable. Anything else is not verified and is never stated. */
export function informationState(row: Pick<DraftElement, "state" | "verification">): InformationState {
  if (row.state === "confirmed_absent") return "confirmed_absent";
  if (row.state === "unreadable") return "unreadable";
  if (row.state === "not_applicable") return "not_applicable";
  if (row.state === "present" && REVIEWED.has(row.verification)) return "present";
  return "not_verified";
}

function reviewedValue(invoice: DraftInvoice, key: string, leftOut: string[]): DraftElement | null {
  const row = invoice.elements.find((element) => element.key === key);
  if (row === undefined) return null;
  const state = informationState(row);
  if (state === "present") return row;
  if (state === "not_verified" || state === "unreadable") leftOut.push(key);
  return null;
}

function linesOf(finding: DraftFinding, invoice: DraftInvoice): DraftLine[] {
  const lines: DraftLine[] = [];
  for (const id of finding.lineIds) {
    const line = invoice.lines.find((item) => item.lineId === id);
    if (line === undefined || !validLine(line)) {
      throw mismatch(finding, "a charge line named by the finding is not on the reviewed invoice");
    }
    lines.push(line);
  }
  return lines;
}

function validLine(line: DraftLine): boolean {
  return ISO.test(line.from) && ISO.test(line.to) && line.from <= line.to && MONEY.test(line.amount) && MONEY.test(line.rate);
}

/** The invoice pages the finding points at and, when asked, its charge lines. */
function baseEvidence(finding: DraftFinding, invoice: DraftInvoice, withLines: boolean): DraftEvidence[] {
  const out: DraftEvidence[] = [];
  const pages = unique(finding.evidence.flatMap((item) => (item.page === null ? [] : [String(item.page)])));
  for (const page of pages.map(Number).sort((left, right) => left - right)) {
    out.push({
      finding_status_id: finding.findingStatusId,
      kind: "invoice_page",
      source_invoice_id: invoice.id,
      document_id: invoice.documentId,
      document_sha256: invoice.documentSha256,
      page,
    });
  }
  if (!withLines) return out;
  for (const line of linesOf(finding, invoice)) {
    out.push({
      finding_status_id: finding.findingStatusId,
      kind: "charge_line",
      source_invoice_id: invoice.id,
      charge_line_id: line.id,
      line_since_revision: line.sinceRevision,
    });
  }
  return out;
}

function elementEvidence(finding: DraftFinding, invoice: DraftInvoice, key: string): DraftEvidence {
  const row = invoice.elements.find((element) => element.key === key);
  if (row === undefined) throw mismatch(finding, `${key} is not a stored element`);
  return { finding_status_id: finding.findingStatusId, kind: "element", source_invoice_id: invoice.id, element_key: key, element_field_version: row.fieldVersion };
}

function mismatch(finding: DraftFinding, what: string): FactsError {
  return new FactsError("facts_unavailable", `${finding.rule}: ${what}.`);
}

function byRuleThenLine(left: DraftFinding, right: DraftFinding): number {
  const rule = RULE_ORDER.indexOf(left.rule) - RULE_ORDER.indexOf(right.rule);
  if (rule !== 0) return rule;
  const total = Number(isTotal(left)) - Number(isTotal(right));
  if (total !== 0) return total;
  return cmp(left.lineIds[0] ?? "", right.lineIds[0] ?? "") || cmp(left.findingStatusId, right.findingStatusId);
}

function bullets(keys: readonly string[]): string {
  return keys.map((key) => fillTemplate("bullet", { text: DISPUTE_ELEMENT_PHRASES[key] ?? "" })).join("\n");
}

function chargeWord(charge: string): string {
  if (charge === "demurrage") return fillTemplate("charge_demurrage");
  if (charge === "detention") return fillTemplate("charge_detention");
  throw new FactsError("facts_unavailable", "A charge type is not demurrage or detention.");
}

function days(count: number): string {
  return count === 1 ? fillTemplate("day_one") : fillTemplate("day_many", { count: String(count) });
}

/** "A", "A and B", "A, B and C". */
function list(items: readonly string[]): string {
  const last = items[items.length - 1];
  if (last === undefined) return "";
  if (items.length === 1) return last;
  if (items.length === 2) return fillTemplate("list_two", { first: items[0] ?? "", last });
  return fillTemplate("list_many", { head: items.slice(0, -1).join(", "), last });
}

/** "March 3, 2026". */
export function dateText(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = match === null ? undefined : DISPUTE_MONTHS[Number(match[2]) - 1];
  if (match === null || month === undefined) throw new FactsError("facts_unavailable", "A date is not a calendar date.");
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

function dayMonth(iso: string): string {
  return dateText(iso).replace(/, \d{4}$/, "");
}

/** "March 3 through March 14, 2026", with the first year only when it differs. */
function spanText(from: string, to: string): string {
  if (from === to) return fillTemplate("span_one", { date: dateText(from) });
  return fillTemplate("span_same_year", { from: from.slice(0, 4) === to.slice(0, 4) ? dayMonth(from) : dateText(from), to: dateText(to) });
}

/** "on March 3, 2026" or "from March 3 through March 14, 2026". */
function rangeText(from: string, to: string): string {
  if (from === to) return fillTemplate("range_one", { date: dateText(from) });
  return fillTemplate("range_many", { from: from.slice(0, 4) === to.slice(0, 4) ? dayMonth(from) : dateText(from), to: dateText(to) });
}

/** "USD 1,175.00". */
export function moneyText(currency: string, amount: string): string {
  const match = /^(\d+)\.(\d{2})$/.exec(amount);
  if (match === null || !/^[A-Z]{3}$/.test(currency)) throw new FactsError("facts_unavailable", "An amount is not a money value.");
  return `${currency} ${(match[1] ?? "").replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${match[2]}`;
}

/** Consecutive days as ranges. */
function blocks(sorted: readonly string[]): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const day of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && addDays(last.to, 1) === day) last.to = day;
    else out.push({ from: day, to: day });
  }
  return out;
}

/** The rule's own phrase for a set of overlap days, rebuilt to check the finding against the reviewed lines. */
function dayPhrase(sorted: readonly string[]): string {
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (first === undefined || last === undefined) return "0 days";
  if (sorted.length === 1) return `1 day, ${first}`;
  if (dayCount(first, last, "day1") === sorted.length) return `${sorted.length} days, ${first} through ${last}`;
  return `${sorted.length} days (${sorted.join(", ")})`;
}

function sum(amounts: readonly string[]): Decimal {
  let total = new Decimal(0);
  for (const amount of amounts) total = total.plus(new Decimal(amount));
  return total;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && [...left].sort().join("\u0000") === [...right].sort().join("\u0000");
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

/** Reviewed text is used as one line: a subject can't hold a line break, and a body item shouldn't. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cmp(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export type { DisputeTemplateName };
