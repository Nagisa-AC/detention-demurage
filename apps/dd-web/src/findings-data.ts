import {
  AMOUNT_UNDETERMINED,
  MONEY_POLICY,
  countedParts,
  customerConfigSchema,
  dayAmountsFromStore,
  dayCount,
  partyName,
  ELEMENTS,
  isRuleSetId,
  ruleSetLabel,
  UNCONFIGURED_BILLING_PARTY,
  type CountedFinding,
  type CustomerConfig,
  type ElementKey,
} from "dd-core";
import { readAuthorization, type AuthorizationView } from "./finding-status";
import { recoveredState, type RecoveredState } from "./recovered-state";
import { printedProblems, type PrintedProblem } from "./printed-finding";
import { calculationText, loadRunHolds, type HeldAmount } from "./amount-holds";
import { initials } from "./initials";
import { loadLiveLinks } from "./reissue";
import { loadLiveUnpaid } from "./unpaid";
import { minusAmount } from "./review-format";
import { withReviewDb, type ReviewSql } from "./review-data";
import { readDecisions } from "./review-view";
import {
  checkCells,
  leadFinding,
  limitView,
  type CheckCell,
  type FindingLimitView,
  type StoredFindingView,
} from "./findings-view";

export type MoneyTotal = { amount: string; currency: string };

export type ConventionSlice = {
  checks: CheckCell[];
  /** Each finding's amount. Used only when this run did not store a per-invoice total. */
  amounts: string[];
  /** The stored counted amount. Null on a run that predates the per-invoice list. */
  disputable: string | null;
  recorded: boolean;
  doNotPursue: boolean;
  supersededBy: string;
  findingId: string | null;
  daysWarn: boolean;
  manual: boolean;
  needsInfo: boolean;
  /** Reasons from needs_info and not_evaluable. Empty when this run stored none. */
  notes: string[];
  /** True when R1 reported a required element and no recoverable amount. */
  undetermined: boolean;
  limits?: FindingLimitView[];
  /** What the lead finding recovered, as on its finding page header. Absent or null while nothing was recovered. */
  recovered?: RecoveredState | null;
  /** The lead finding's rule, to label its recovery note when the slice holds several findings. */
  leadRule?: string | null;
  /** Why no amount is counted, with the dispute deadline. Absent or null when nothing holds the invoice. */
  held?: HeldAmount | null;
  /** How free time and days billed twice were put together, when the invoice has both. */
  calculation?: string | null;
};

/** A carrier id with the display name staff typed in settings, or null when none is stored. */
export type ApprovedCarrier = { id: string; name: string | null };

export type FindingsTableRow = {
  invoiceId: string;
  number: string;
  carrier: string;
  initials: string;
  container: string | null;
  bl: string | null;
  pages: number;
  billed: string | null;
  currency: string;
  invoiceDate: string | null;
  days: number | null;
  refused: boolean;
  /** The current approval's carrier and its name from the latest settings. Null when none. */
  party?: ApprovedCarrier | null;
  /** Set when the invoice's billing party is not in the customer's config. */
  partyNote: string | null;
  replacesNumber: string | null;
  replacedByNumber: string | null;
  /** True when this invoice has a live unpaid mark. */
  unpaid?: boolean;
  day0: ConventionSlice;
  day1: ConventionSlice;
};

export type FindingsBoard = {
  ranAt: string;
  settingsVersion: number | null;
  day0Total: MoneyTotal | null;
  day1Total: MoneyTotal | null;
  day0Defense?: MoneyTotal | null;
  day1Defense?: MoneyTotal | null;
  approved: number;
  /** Invoices not approved yet, without replaced originals and set-aside invoices: the waiting list's "Waiting for review" rows. */
  waiting: number;
  outOfDate?: boolean;
  rows: FindingsTableRow[];
};

export type FindingInput = {
  label: string;
  detail: string;
  value: string;
  confirmed: boolean;
};

export type FindingDetail = {
  id: string;
  customerName: string;
  invoiceId: string;
  invoiceNumber: string;
  pageCount: number;
  page: number;
  highlights: string[];
  title: string;
  rule: string;
  ruleVersion: number;
  /** Null when the finding was stored before rule sets. */
  ruleSetLabel: string | null;
  citations: string[];
  explain: string;
  expected: string;
  actual: string;
  amount: string;
  currency: string;
  convention: "day0" | "day1";
  otherAmount: string | null;
  otherConvention: "day0" | "day1";
  ranAt: string;
  settingsVersion: number | null;
  inputs: FindingInput[];
  timeLimit: string | null;
  fileBy: string | null;
  defenseOnly: boolean;
  unknownReason: string | null;
  partyKind: string | null;
  /** "Includes a line entered by <name> from page N", once per staff-entered line in this finding. */
  staffLines: string[];
  /** Dismissed line pieces that carried an amount. None of them is in any check or claim. */
  dismissedPieces: string[];
  /** The rules run this finding belongs to. Approve finding sends it back, so a newer run refuses. */
  runId: string;
  findingStatusId: string | null;
  /** The status's authorization, compared against the latest finished run only. */
  authorization: AuthorizationView | null;
  /** Why the latest checks' finding can't go in a dispute email. Only for printed free time. */
  printedProblem?: PrintedProblem | null;
  /**
   * What Approve finding can approve from this run: one entry per convention that has a finding for this status,
   * picked the way set_finding_authorization picks it. This page's convention comes first.
   */
  approveChoices: ApproveChoice[];
  /** The invoice's dispute contact as read, to pre-fill a delivery record's recipient. Null when none was read. */
  disputeContact: string | null;
  /** The invoice's current approval carrier, with its name from the latest settings. Null when not approved now. */
  party?: ApprovedCarrier | null;
};

export type ApproveChoice = { convention: "day0" | "day1"; amount: string; currency: string };

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const MONEY = /^\d+\.\d{2}$/;
const LINE_LABELS: Record<string, string> = {
  id: "Line",
  container: "Container",
  charge: "Charge",
  charged_from: "Charged from",
  charged_to: "Charged to",
  days: "Days",
  rate: "Rate",
  amount: "Amount",
};

/** The latest finished rules run, and one row per approved invoice. Null when the database is not configured. */
export async function readFindingsBoard(customerId: string): Promise<FindingsBoard | null> {
  return withReviewDb(async (sql) => {
    const run = await latestRun(sql, customerId);
    const fresh = run === null ? true : await runIsFresh(sql, customerId, run.id);
    const invoices = await loadInvoices(sql, customerId);
    const refused = await refusedParties(sql, customerId, run?.settingsVersion ?? null);
    const latest = await latestSettings(sql, customerId);
    const listed = latest === null ? null : listedPartyIds(latest);
    const approved = invoices.filter((invoice) => invoice.approved);
    const findings = run === null || run.failed ? [] : await loadFindings(sql, run.id);
    const links = await loadLiveLinks(sql, customerId);
    const unpaid = new Set((await loadLiveUnpaid(sql, customerId)).map((mark) => mark.invoiceId));
    const recovered = await loadRecoveredStates(sql, customerId, findings);
    const holds = run === null || run.failed ? new Map<string, HeldAmount>() : await loadRunHolds(sql, customerId, run.id);
    const numbers = new Map(invoices.map((invoice) => [invoice.id, invoice.number]));
    const replaces = new Map(links.map((link) => [link.reissueInvoiceId, numbers.get(link.originalInvoiceId) ?? null]));
    const replacedBy = new Map(links.map((link) => [link.originalInvoiceId, numbers.get(link.reissueInvoiceId) ?? null]));
    return {
      ranAt: run?.ranAt ?? "",
      settingsVersion: run?.settingsVersion ?? null,
      day0Total: provenTotal(run, "day0", holds),
      day1Total: provenTotal(run, "day1", holds),
      day0Defense: run?.day0Defense ?? null,
      day1Defense: run?.day1Defense ?? null,
      approved: approved.length,
      waiting: invoices.filter((invoice) => !invoice.approved && !invoice.replaced && !invoice.setAside).length,
      outOfDate: run !== null && !fresh,
      rows: approved.map((invoice) =>
        toRow(
          invoice,
          findings,
          run,
          refused,
          listed,
          replaces.get(invoice.id) ?? null,
          replacedBy.get(invoice.id) ?? null,
          unpaid.has(invoice.id),
          latest,
          recovered,
          holds,
        ),
      ),
    };
  });
}

export async function readFindingDetail(customerId: string, findingId: string): Promise<FindingDetail | null> {
  const loaded = await withReviewDb((sql) => loadFindingDetail(sql, customerId, findingId));
  return loaded ?? null;
}

export async function loadFindingDetail(sql: ReviewSql, customerId: string, findingId: string): Promise<FindingDetail | null> {
  const found = await sql.query<{
    id: string;
    customer_name: string;
    invoice_id: string;
    invoice_number: string;
    page_count: number;
    sha256: string;
    rule: string;
    rule_version: number;
    rule_set: string | null;
    citations: unknown;
    line_ids: unknown;
    expected: string;
    actual: string;
    amount: string;
    currency: string;
    explain: string;
    convention: string | null;
    evidence: unknown;
    time_limit: string | null;
    file_by: string | null;
    defense_only: boolean | null;
    unknown_reason: string | null;
    party_kind: string | null;
    processing_run_id: string;
    finished_at: Date;
    page_records: unknown;
    finding_status_id: string | null;
    fragment_decisions: unknown;
  }>(
    `SELECT f.id, c.display_name AS customer_name, f.invoice_id, i.invoice_number, i.page_count, d.sha256,
            f.rule, f.rule_version, f.rule_set, f.citations, f.line_ids, f.expected, f.actual,
            f.disputable_amount::text AS amount, f.currency, f.explain, f.convention, f.evidence,
            f.time_limit, f.file_by::text AS file_by, f.defense_only, f.unknown_reason, f.party_kind,
            f.processing_run_id, r.finished_at, r.page_records, f.finding_status_id, i.fragment_decisions
     FROM "Finding" f
     JOIN "Invoice" i ON i.id = f.invoice_id
     JOIN "Customer" c ON c.id = f.customer_id
     JOIN "Document" d ON d.id = i.document_id
     JOIN "ProcessingRun" r ON r.id = f.processing_run_id
     WHERE f.id = $1 AND f.customer_id = $2
       AND sample_prospect_state(f.customer_id) IS DISTINCT FROM 'expired'`,
    [findingId, customerId],
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  const finding = toFinding(row);
  const siblings = await sql.query<{
    id: string;
    rule: string;
    line_ids: unknown;
    expected: string;
    actual: string;
    amount: string;
    convention: string | null;
  }>(
    `SELECT id, rule, line_ids, expected, actual, disputable_amount::text AS amount, convention
     FROM "Finding"
     WHERE processing_run_id = $1 AND invoice_id = $2 AND id <> $3`,
    [row.processing_run_id, row.invoice_id, row.id],
  );
  const other = siblingAmount(
    finding,
    siblings.rows.map((item) => ({
      rule: item.rule,
      lineIds: stringList(item.line_ids),
      expected: item.expected,
      actual: item.actual,
      amount: item.amount,
      convention: item.convention === "day0" ? "day0" : "day1",
    })),
  );
  const elements = await sql.query<{ element_key: string; state: string; text: string | null; value: string | null; page: number | null }>(
    `SELECT element_key, state, text, value, page FROM "ElementValue" WHERE invoice_id = $1`,
    [row.invoice_id],
  );
  const lines = await sql.query<{
    line_id: string;
    container: string;
    charge: string;
    charged_from: string;
    charged_to: string;
    days: number;
    rate: string;
    amount: string;
    field_verification: unknown;
  }>(
    `SELECT line_id, container, charge, charged_from::text AS charged_from, charged_to::text AS charged_to,
            days, rate::text AS rate, amount::text AS amount, field_verification
     FROM "ChargeLine" WHERE invoice_id = $1`,
    [row.invoice_id],
  );
  const events = await sql.query<{ payload: unknown }>(
    `SELECT payload FROM "AuditEvent"
     WHERE customer_id = $1 AND action = 'review_decision'
     ORDER BY at, id`,
    [customerId],
  );
  const decisions = readDecisions(events.rows.map((event) => event.payload), row.sha256);
  const approval = await sql.query<{ approved: boolean; party_id: string | null }>(
    `SELECT invoice_is_approved($1::uuid, $2::uuid) AS approved,
            current_approval($1::uuid, $2::uuid)->>'party_id' AS party_id`,
    [customerId, row.invoice_id],
  );
  const approved = approval.rows[0]?.approved === true;
  // The current approval's carrier only. An older approval is never read.
  const party = approved ? approvedCarrier(approval.rows[0]?.party_id ?? null, await latestSettings(sql, customerId)) : null;
  const linesApproved = approved;
  const inputs = inputsOf(finding, elements.rows, lines.rows, decisions, approved, linesApproved);
  const contact = elements.rows.find((element) => element.element_key === "dispute_contact" && element.state === "present");
  const page = citedPage(finding, row.page_count);
  const run = parseRun(row.page_records);
  return {
    id: finding.id,
    customerName: row.customer_name,
    invoiceId: row.invoice_id,
    invoiceNumber: row.invoice_number,
    pageCount: row.page_count,
    page,
    highlights: inputs.map((input) => input.value).filter((text) => text.length >= 3 && text !== "confirmed absent"),
    title: checkCells([finding])[0]?.label.split(" · ")[0] ?? finding.rule,
    rule: finding.rule,
    ruleVersion: finding.ruleVersion,
    ruleSetLabel: ruleSetText(row.rule_set),
    citations: finding.citations,
    explain: finding.explain,
    expected: finding.expected,
    actual: finding.actual,
    amount: finding.amount,
    currency: finding.currency,
    convention: finding.convention === "day0" ? "day0" : "day1",
    otherAmount: other.amount,
    otherConvention: other.convention,
    ranAt: row.finished_at.toISOString(),
    settingsVersion: run.settingsVersion,
    inputs,
    timeLimit: finding.timeLimit ?? null,
    fileBy: finding.fileBy ?? null,
    defenseOnly: finding.defenseOnly === true,
    unknownReason: finding.unknownReason ?? null,
    partyKind: finding.partyKind ?? null,
    staffLines: staffLines(finding.lineIds, lines.rows),
    dismissedPieces: dismissedPieces(row.fragment_decisions, finding.currency),
    runId: row.processing_run_id,
    findingStatusId: row.finding_status_id,
    authorization:
      row.finding_status_id === null ? null : await readAuthorization(sql, customerId, row.finding_status_id),
    printedProblem:
      row.finding_status_id === null ? null : ((await printedProblems(sql, customerId, row.invoice_id)).get(row.finding_status_id) ?? null),
    approveChoices:
      row.finding_status_id === null
        ? []
        : await approveChoices(sql, customerId, row.processing_run_id, row.finding_status_id, finding.convention),
    disputeContact: contact?.value?.trim() || contact?.text?.trim() || null,
    party,
  };
}

/** The finding set_finding_authorization would use for each convention: same run, same status, lowest id. */
async function approveChoices(
  sql: ReviewSql,
  customerId: string,
  runId: string,
  findingStatusId: string,
  shown: string | null | undefined,
): Promise<ApproveChoice[]> {
  const found = await sql.query<{ convention: string; amount: string; currency: string }>(
    `SELECT DISTINCT ON (convention) convention, disputable_amount::text AS amount, currency
     FROM "Finding"
     WHERE customer_id = $1::uuid AND processing_run_id = $2::uuid AND finding_status_id = $3::uuid
       AND convention IN ('day0', 'day1')
     ORDER BY convention, id`,
    [customerId, runId, findingStatusId],
  );
  const choices = found.rows.map((item) => ({
    convention: item.convention === "day0" ? ("day0" as const) : ("day1" as const),
    amount: item.amount,
    currency: item.currency,
  }));
  return choices.sort((left, right) => Number(right.convention === shown) - Number(left.convention === shown));
}

const LINE_FIELD_ORDER = ["container", "charge", "charged_from", "charged_to", "days", "rate", "amount"];

/** One sentence per line in the finding that has a field staff entered, with who entered it and its page. */
export function staffLines(lineIds: readonly string[], lines: readonly { line_id: string; field_verification: unknown }[]): string[] {
  const out: string[] = [];
  for (const id of lineIds) {
    const line = lines.find((item) => item.line_id === id);
    if (line === undefined || !isRecord(line.field_verification)) continue;
    const checks = line.field_verification;
    for (const field of LINE_FIELD_ORDER) {
      const check = checks[field];
      if (!isRecord(check) || check.source !== "staff") continue;
      const name = typeof check.entered_by_name === "string" && check.entered_by_name !== "" ? check.entered_by_name : "staff";
      const page = typeof check.page === "number" ? ` from page ${check.page}` : "";
      out.push(`Includes a line entered by ${name}${page}.`);
      break;
    }
  }
  return out;
}

/** Dismissed pieces that carried an amount and were not restored. They are left out of every check. */
export function dismissedPieces(decisions: unknown, currency: string): string[] {
  if (!Array.isArray(decisions)) return [];
  const restored = new Set(
    decisions.filter((entry) => isRecord(entry) && entry.kind === "restore").map((entry) => String((entry as { target_seq?: unknown }).target_seq)),
  );
  const out: string[] = [];
  for (const entry of decisions) {
    if (!isRecord(entry) || entry.kind !== "dismiss" || restored.has(String(entry.seq))) continue;
    const amount = typeof entry.amount === "string" ? entry.amount : typeof entry.amount === "number" ? entry.amount.toFixed(2) : null;
    if (amount === null || amount === "") continue;
    const page = typeof entry.page === "number" ? `page ${entry.page}` : "no page";
    const who = typeof entry.reviewer_name === "string" ? ` by ${entry.reviewer_name}` : "";
    out.push(`A dismissed line piece on ${page} carried ${amount} ${currency}. It was dismissed${who} and is not in this finding.`);
  }
  return out;
}

type InvoiceFacts = {
  id: string;
  number: string;
  carrier: string;
  pages: number;
  currency: string;
  hash: string;
  approved: boolean;
  /** Replaced by a re-read (H4). It no longer waits for review. */
  replaced: boolean;
  /** Set aside by staff (H4). It no longer waits for review. */
  setAside: boolean;
  partyId: string | null;
  container: string | null;
  bl: string | null;
  billed: string | null;
  invoiceDate: string | null;
  lastCharge: string | null;
};

type StoredInvoiceAmount = {
  disputable: string;
  doNotPursue: boolean;
  supersededBy: string;
};

type RunFacts = {
  id: string;
  ranAt: string;
  failed: boolean;
  settingsVersion: number | null;
  day0Total: MoneyTotal | null;
  day1Total: MoneyTotal | null;
  day0Defense: MoneyTotal | null;
  day1Defense: MoneyTotal | null;
  needsDay0: unknown;
  needsDay1: unknown;
  blockedDay0: unknown;
  blockedDay1: unknown;
  day0Invoices: Map<string, StoredInvoiceAmount> | null;
  day1Invoices: Map<string, StoredInvoiceAmount> | null;
};

async function runIsFresh(sql: ReviewSql, customerId: string, runId: string): Promise<boolean> {
  const result = await sql.query<{ fresh: boolean }>(
    `SELECT rules_run_is_fresh($1::uuid, $2::uuid)
        AND page_records->>'money_policy' = $3 AS fresh
     FROM "ProcessingRun" WHERE id = $2::uuid AND customer_id = $1::uuid`,
    [customerId, runId, MONEY_POLICY],
  );
  return result.rows[0]?.fresh === true;
}

async function latestRun(sql: ReviewSql, customerId: string): Promise<RunFacts | null> {
  const result = await sql.query<{ id: string; finished_at: Date; page_records: unknown }>(
    `SELECT id, finished_at, page_records
     FROM "ProcessingRun"
     WHERE customer_id = $1 AND kind = 'rules' AND finished_at IS NOT NULL
     ORDER BY finished_at DESC, id DESC
     LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const parsed = parseRun(row.page_records);
  return { id: row.id, ranAt: row.finished_at.toISOString(), ...parsed };
}

async function loadFindings(sql: ReviewSql, runId: string): Promise<StoredFindingView[]> {
  const result = await sql.query<{
    id: string;
    invoice_id: string;
    rule: string;
    rule_version: number;
    citations: unknown;
    line_ids: unknown;
    expected: string;
    actual: string;
    amount: string;
    currency: string;
    explain: string;
    convention: string | null;
    evidence: unknown;
    time_limit: string | null;
    file_by: string | null;
    defense_only: boolean | null;
    unknown_reason: string | null;
    party_kind: string | null;
    finding_status_id: string | null;
    day_amounts: unknown;
  }>(
    `SELECT id, invoice_id, rule, rule_version, citations, line_ids, expected, actual,
            disputable_amount::text AS amount, currency, explain, convention, evidence,
            time_limit, file_by::text AS file_by, defense_only, unknown_reason, party_kind, finding_status_id, day_amounts
     FROM "Finding"
     WHERE processing_run_id = $1
     ORDER BY invoice_id, rule, id`,
    [runId],
  );
  return result.rows.map((row) => toFinding(row));
}

async function loadInvoices(sql: ReviewSql, customerId: string): Promise<InvoiceFacts[]> {
  const headers = await sql.query<{
    id: string;
    invoice_number: string;
    billing_party: string;
    currency: string;
    page_count: number;
    sha256: string;
    invoice_date: string | null;
    approved: boolean;
    replaced: boolean | null;
    set_aside: boolean | null;
    party_id: string | null;
  }>(
    `SELECT i.id, i.invoice_number, i.billing_party, i.currency, i.page_count, d.sha256, i.invoice_date::text AS invoice_date,
            invoice_is_approved(i.customer_id, i.id) AS approved,
            invoice_replaced(i.id) AS replaced,
            invoice_set_aside_id(i.id) IS NOT NULL AS set_aside,
            current_approval(i.customer_id, i.id)->>'party_id' AS party_id
     FROM "Invoice" i
     JOIN "Document" d ON d.id = i.document_id
     WHERE i.customer_id = $1
     ORDER BY i.invoice_number, i.id`,
    [customerId],
  );
  const elements = await sql.query<{ invoice_id: string; element_key: string; text: string | null; value: string | null }>(
    `SELECT invoice_id, element_key, text, value FROM "ElementValue" WHERE customer_id = $1`,
    [customerId],
  );
  const lines = await sql.query<{ invoice_id: string; charged_to: string }>(
    `SELECT invoice_id, charged_to::text AS charged_to FROM "ChargeLine" WHERE customer_id = $1`,
    [customerId],
  );
  const byInvoice = new Map<string, { key: string; text: string | null; value: string | null }[]>();
  for (const element of elements.rows) {
    const list = byInvoice.get(element.invoice_id) ?? [];
    list.push({ key: element.element_key, text: element.text, value: element.value });
    byInvoice.set(element.invoice_id, list);
  }
  const lastCharge = new Map<string, string>();
  for (const line of lines.rows) {
    const current = lastCharge.get(line.invoice_id);
    if (current === undefined || line.charged_to > current) lastCharge.set(line.invoice_id, line.charged_to);
  }
  return headers.rows.map((header) => {
    const stored = byInvoice.get(header.id) ?? [];
    const approved = header.approved === true;
    // The current approval's carrier only. An older approval is never read.
    const partyId = approved ? header.party_id : null;
    const date = elementText(stored, "invoice_date");
    return {
      id: header.id,
      number: header.invoice_number,
      carrier: header.billing_party,
      pages: header.page_count,
      currency: header.currency,
      hash: header.sha256,
      approved,
      replaced: header.replaced === true,
      setAside: header.set_aside === true,
      partyId,
      container: elementText(stored, "container_number"),
      bl: elementText(stored, "bl_number"),
      billed: moneyText(stored, "total_due"),
      invoiceDate: isoText(date) ?? isoText(header.invoice_date),
      lastCharge: lastCharge.get(header.id) ?? null,
    };
  });
}

async function refusedParties(sql: ReviewSql, customerId: string, version: number | null): Promise<Set<string>> {
  if (version === null) return new Set();
  const result = await sql.query<{ config: unknown }>(
    `SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1 AND version = $2`,
    [customerId, version],
  );
  const parsed = customerConfigSchema.safeParse(result.rows[0]?.config);
  if (!parsed.success) return new Set();
  return new Set(parsed.data.billing_parties.do_not_pursue);
}

/** The latest settings version, the one carrier names are read from. Null when there is none or it cannot be read. */
async function latestSettings(sql: ReviewSql, customerId: string): Promise<CustomerConfig | null> {
  const result = await sql.query<{ config: unknown }>(
    `SELECT config FROM "CustomerConfigVersion" WHERE customer_id = $1 ORDER BY version DESC LIMIT 1`,
    [customerId],
  );
  const parsed = customerConfigSchema.safeParse(result.rows[0]?.config);
  return parsed.success ? parsed.data : null;
}

/** The current approval's carrier, with its name from the latest settings. Null when the invoice is not approved now. */
function approvedCarrier(partyId: string | null, config: CustomerConfig | null): ApprovedCarrier | null {
  if (partyId === null || partyId === "") return null;
  return { id: partyId, name: config === null ? null : partyName(config, partyId) };
}

function listedPartyIds(config: CustomerConfig): Set<string> {
  const ids = new Set<string>();
  for (const id of config.authorization?.covers ?? []) ids.add(id);
  for (const id of config.billing_parties.pursue) ids.add(id);
  for (const id of config.billing_parties.do_not_pursue) ids.add(id);
  for (const id of config.audit_parties ?? []) ids.add(id);
  return ids;
}

function toRow(
  invoice: InvoiceFacts,
  findings: readonly StoredFindingView[],
  run: RunFacts | null,
  refused: Set<string>,
  listed: Set<string> | null,
  replacesNumber: string | null,
  replacedByNumber: string | null,
  unpaid: boolean,
  latest: CustomerConfig | null,
  recovered: ReadonlyMap<string, RecoveredState> = new Map(),
  holds: ReadonlyMap<string, HeldAmount> = new Map(),
): FindingsTableRow {
  const own = findings.filter((finding) => finding.invoiceId === invoice.id);
  const day0 = own.filter((finding) => finding.convention === "day0");
  const day1 = own.filter((finding) => finding.convention !== "day0");
  const date = invoice.invoiceDate;
  const from = invoice.lastCharge;
  let days: number | null = null;
  if (date !== null && from !== null && ISO.test(date) && ISO.test(from)) {
    try {
      days = dayCount(from, date, "day0");
    } catch {
      days = null;
    }
  }
  return {
    invoiceId: invoice.id,
    number: invoice.number,
    carrier: invoice.carrier,
    initials: initials(invoice.carrier),
    container: invoice.container,
    bl: invoice.bl,
    pages: invoice.pages,
    billed: invoice.billed,
    currency: invoice.currency,
    invoiceDate: date,
    days,
    refused: invoice.partyId !== null && refused.has(invoice.partyId),
    party: approvedCarrier(invoice.partyId, latest),
    partyNote: partyNote(invoice.partyId, listed),
    replacesNumber,
    replacedByNumber,
    unpaid,
    day0: sliceOf(day0, reviewOf(run, "day0", invoice), run?.day0Invoices?.get(invoice.id) ?? null, recovered, holds.get(`${invoice.id} day0`) ?? null),
    day1: sliceOf(day1, reviewOf(run, "day1", invoice), run?.day1Invoices?.get(invoice.id) ?? null, recovered, holds.get(`${invoice.id} day1`) ?? null),
  };
}

function partyNote(partyId: string | null, listed: Set<string> | null): string | null {
  if (partyId === null || partyId === "") return null;
  if (listed !== null && listed.has(partyId)) return null;
  return UNCONFIGURED_BILLING_PARTY;
}

function sliceOf(
  findings: readonly StoredFindingView[],
  review: { needsInfo: boolean; notes: string[] },
  stored: StoredInvoiceAmount | null,
  recovered: ReadonlyMap<string, RecoveredState> = new Map(),
  held: HeldAmount | null = null,
): ConventionSlice {
  const lead = leadFinding(findings);
  const statusId = lead?.findingStatusId ?? null;
  const undetermined = review.notes.some((note) => note.includes(AMOUNT_UNDETERMINED));
  return {
    checks: findings.length === 0 ? [] : checkCells(findings),
    amounts: findings.map((finding) => finding.amount),
    // The database's hold wins over an amount the run stored.
    disputable: stored === null ? null : held === null ? stored.disputable : "0.00",
    recorded: stored !== null,
    doNotPursue: stored?.doNotPursue ?? false,
    supersededBy: stored?.supersededBy ?? "",
    findingId: lead?.id ?? null,
    daysWarn: findings.some((finding) => finding.rule === "R2"),
    manual: findings.some((finding) => finding.rule === "manual"),
    needsInfo: review.needsInfo || review.notes.length > 0,
    notes: review.notes,
    undetermined,
    limits: findings.map(limitView),
    recovered: statusId === null ? null : (recovered.get(statusId) ?? null),
    leadRule: lead?.rule ?? null,
    held,
    calculation: held === null && stored !== null ? overlapCalculation(findings, stored.disputable) : null,
  };
}

/** The run's total without any invoice the database holds. The checks already count those as 0.00. */
function provenTotal(run: RunFacts | null, convention: "day0" | "day1", holds: ReadonlyMap<string, HeldAmount>): MoneyTotal | null {
  const total = run === null ? null : convention === "day0" ? run.day0Total : run.day1Total;
  const stored = run === null ? null : convention === "day0" ? run.day0Invoices : run.day1Invoices;
  if (total === null || stored === null) return total;
  let amount: string | null = total.amount;
  for (const [invoiceId, item] of stored) {
    if (!holds.has(`${invoiceId} ${convention}`) || item.doNotPursue || item.supersededBy !== "" || item.disputable === "0.00") continue;
    amount = amount === null ? null : (minusAmount(amount, item.disputable)?.replaceAll(",", "") ?? null);
  }
  return amount === null ? null : { ...total, amount };
}

/** With a free-time and an overlap finding on one invoice, how the stored amount is made up of both. */
function overlapCalculation(findings: readonly StoredFindingView[], disputable: string): string | null {
  const open = findings.filter((finding) => finding.timeLimit === "open" || finding.timeLimit === "contract");
  if (!["R3", "R5"].every((rule) => open.some((finding) => finding.rule === rule)) || disputable === "0.00") return null;
  // R1 and R2 claim the whole invoice, so the amount is not made of days then.
  if (open.some((finding) => finding.rule === "R1" || finding.rule === "R2")) return null;
  const parts = countedParts(
    open.map((finding) => ({
      rule: finding.rule as CountedFinding["rule"],
      line_ids: finding.lineIds,
      disputable_amount: finding.amount,
      evidence: finding.evidence,
      day_amounts: finding.dayAmounts ?? null,
    })),
  );
  return calculationText(parts, disputable, []);
}

/**
 * The recovered state of each finding status that leads a row and has money recorded or is realized.
 * Read through readAuthorization, the same read as the finding page header. Read only.
 */
async function loadRecoveredStates(
  sql: ReviewSql,
  customerId: string,
  findings: readonly StoredFindingView[],
): Promise<Map<string, RecoveredState>> {
  const ids = [...new Set(findings.map((finding) => finding.findingStatusId).filter((id): id is string => typeof id === "string"))];
  const states = new Map<string, RecoveredState>();
  if (ids.length === 0) return states;
  const moved = await sql.query<{ id: string }>(
    `SELECT s.id FROM "FindingStatus" s
     WHERE s.customer_id = $1::uuid AND s.id = ANY($2::uuid[])
       AND (s.status = 'realized'
            OR EXISTS (SELECT 1 FROM "LedgerEntry" l WHERE l.customer_id = s.customer_id AND l.finding_status_id = s.id))`,
    [customerId, ids],
  );
  for (const row of moved.rows) {
    const currency = findings.find((finding) => finding.findingStatusId === row.id)?.currency ?? "";
    const state = recoveredState(await readAuthorization(sql, customerId, row.id), currency);
    if (state !== null) states.set(row.id, state);
  }
  return states;
}

function reviewOf(
  run: RunFacts | null,
  convention: "day0" | "day1",
  invoice: { id: string; number: string },
): { needsInfo: boolean; notes: string[] } {
  if (run === null) return { needsInfo: false, notes: [] };
  const needs = convention === "day0" ? run.needsDay0 : run.needsDay1;
  const blocked = convention === "day0" ? run.blockedDay0 : run.blockedDay1;
  return {
    needsInfo: invoiceNeedsInfo(needs, invoice),
    notes: invoiceReviewNotes(needs, blocked, invoice),
  };
}

function ruleSetText(value: string | null): string | null {
  if (value === null || value.trim() === "") return null;
  return isRuleSetId(value) ? ruleSetLabel(value) : value;
}

function toFinding(row: {
  id: string;
  invoice_id: string;
  rule: string;
  rule_version: number;
  citations: unknown;
  line_ids: unknown;
  expected: string;
  actual: string;
  amount: string;
  currency: string;
  explain: string;
  convention: string | null;
  evidence: unknown;
  time_limit?: string | null;
  file_by?: string | null;
  defense_only?: boolean | null;
  unknown_reason?: string | null;
  party_kind?: string | null;
  finding_status_id?: string | null;
  day_amounts?: unknown;
}): StoredFindingView {
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    rule: row.rule,
    ruleVersion: row.rule_version,
    citations: stringList(row.citations),
    lineIds: stringList(row.line_ids),
    expected: row.expected,
    actual: row.actual,
    amount: row.amount,
    currency: row.currency,
    explain: row.explain,
    convention: row.convention === "day0" ? "day0" : "day1",
    evidence: evidenceList(row.evidence),
    timeLimit: row.time_limit ?? null,
    fileBy: row.file_by ?? null,
    defenseOnly: row.defense_only === true,
    unknownReason: row.unknown_reason ?? null,
    partyKind: row.party_kind ?? null,
    findingStatusId: row.finding_status_id ?? null,
    dayAmounts: dayAmountsFromStore(row.day_amounts),
  };
}

function parseRun(payload: unknown): Omit<RunFacts, "id" | "ranAt"> {
  const record = isRecord(payload) ? payload : {};
  const totals = isRecord(record.total_disputable) ? record.total_disputable : {};
  const defense = isRecord(record.total_defense) ? record.total_defense : {};
  const needs = isRecord(record.needs_info) ? record.needs_info : {};
  const invoices = isRecord(record.invoices) ? record.invoices : null;
  return {
    failed: record.failed === true,
    settingsVersion: typeof record.settings_version === "number" ? record.settings_version : null,
    day0Total: moneyTotal(totals.day0),
    day1Total: moneyTotal(totals.day1),
    day0Defense: moneyTotal(defense.day0),
    day1Defense: moneyTotal(defense.day1),
    needsDay0: needs.day0,
    needsDay1: needs.day1,
    blockedDay0: isRecord(record.not_evaluable) ? record.not_evaluable.day0 : undefined,
    blockedDay1: isRecord(record.not_evaluable) ? record.not_evaluable.day1 : undefined,
    day0Invoices: invoices === null ? null : invoiceAmounts(invoices.day0),
    day1Invoices: invoices === null ? null : invoiceAmounts(invoices.day1),
  };
}

function invoiceAmounts(value: unknown): Map<string, StoredInvoiceAmount> | null {
  if (!Array.isArray(value)) return null;
  const amounts = new Map<string, StoredInvoiceAmount>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.invoice_id !== "string" || typeof item.disputable !== "string") continue;
    if (typeof item.do_not_pursue !== "boolean" || typeof item.superseded_by !== "string") continue;
    amounts.set(item.invoice_id, {
      disputable: item.disputable,
      doNotPursue: item.do_not_pursue,
      supersededBy: item.superseded_by,
    });
  }
  return amounts;
}

function moneyTotal(value: unknown): MoneyTotal | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const totals: MoneyTotal[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.amount !== "string" || typeof item.currency !== "string") continue;
    totals.push({ amount: item.amount, currency: item.currency });
  }
  return totals[0] ?? null;
}

/** Match on invoice_db_id when that field is present. Older summaries match the printed invoice_id. */
export function invoiceNeedsInfo(entries: unknown, invoice: { id: string; number: string }): boolean {
  if (!Array.isArray(entries)) return false;
  for (const item of entries) {
    if (!isRecord(item) || typeof item.invoice_id !== "string") continue;
    if (Object.prototype.hasOwnProperty.call(item, "invoice_db_id")) {
      if (item.invoice_db_id === invoice.id) return true;
      continue;
    }
    if (item.invoice_id === invoice.number) return true;
  }
  return false;
}

/** Sentences stored on needs_info and not_evaluable for this invoice. */
export function invoiceReviewNotes(
  needs: unknown,
  blocked: unknown,
  invoice: { id: string; number: string },
): string[] {
  const notes: string[] = [];
  for (const entries of [needs, blocked]) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      if (!isRecord(item) || typeof item.missing !== "string" || item.missing.trim() === "") continue;
      if (!invoiceNeedsInfo([item], invoice)) continue;
      if (!notes.includes(item.missing)) notes.push(item.missing);
    }
  }
  return notes;
}

function inputsOf(
  finding: StoredFindingView,
  elements: readonly { element_key: string; state: string; text: string | null; value: string | null; page: number | null }[],
  lines: readonly { line_id: string; container: string; charge: string; charged_from: string; charged_to: string; days: number; rate: string; amount: string }[],
  decisions: readonly { element_key: string; outcome: string }[],
  approved: boolean,
  linesApproved: boolean,
): FindingInput[] {
  const seen = new Set<string>();
  const inputs: FindingInput[] = [];
  for (const item of finding.evidence) {
    const key = `${item.field}:${item.page ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const element = elements.find((row) => row.element_key === item.field);
    if (element !== undefined) {
      const decided = decisions.find((decision) => decision.element_key === item.field);
      const absent = decided?.outcome === "confirmed_absent";
      const value = absent ? "confirmed absent" : (firstText(element.value, element.text) ?? "");
      inputs.push({
        label: elementLabel(item.field),
        value,
        detail: describe(value === "" ? null : value, item.page ?? element.page),
        confirmed: absent || decided?.outcome === "present" || decided?.outcome === "edited" || (approved && element.state === "present"),
      });
      continue;
    }
    const line = lines.find((row) => finding.lineIds.includes(row.line_id));
    const value = lineValue(line, item.field) ?? "";
    inputs.push({
      label: LINE_LABELS[item.field] ?? item.field,
      value,
      detail: describe(value === "" ? null : value, item.page),
      confirmed: linesApproved,
    });
  }
  return inputs;
}

function citedPage(finding: StoredFindingView, pageCount: number): number {
  const page = finding.evidence.find((item) => item.page !== null)?.page ?? 1;
  if (page < 1) return 1;
  if (page > pageCount) return pageCount;
  return page;
}

function siblingAmount(
  finding: StoredFindingView,
  others: readonly { rule: string; lineIds: string[]; expected: string; actual: string; amount: string; convention: "day0" | "day1" }[],
): { convention: "day0" | "day1"; amount: string | null } {
  const wanted = finding.convention === "day0" ? "day1" : "day0";
  const matches = others.filter(
    (other) => other.convention === wanted && other.rule === finding.rule && sameIds(other.lineIds, finding.lineIds),
  );
  const exact = matches.find((other) => other.expected === finding.expected && other.actual === finding.actual) ?? matches[0];
  if (exact === undefined) return { convention: wanted, amount: null };
  if (exact.amount === finding.amount) return { convention: wanted, amount: finding.amount };
  return { convention: wanted, amount: exact.amount };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const ordered = [...left].sort();
  return [...right].sort().every((id, index) => id === ordered[index]);
}

function elementText(rows: readonly { key: string; text: string | null; value: string | null }[], key: string): string | null {
  const row = rows.find((item) => item.key === key);
  return row === undefined ? null : firstText(row.text, row.value);
}

function moneyText(rows: readonly { key: string; text: string | null; value: string | null }[], key: string): string | null {
  const row = rows.find((item) => item.key === key);
  if (row === undefined) return null;
  if (row.value !== null && MONEY.test(row.value)) return row.value;
  const match = row.text?.match(/(\d+\.\d{2})/);
  return match?.[1] ?? null;
}

function elementLabel(field: string): string {
  if (field in ELEMENTS) return ELEMENTS[field as ElementKey].label;
  return LINE_LABELS[field] ?? field;
}

function lineValue(
  line: { line_id: string; container: string; charge: string; charged_from: string; charged_to: string; days: number; rate: string; amount: string } | undefined,
  field: string,
): string | null {
  if (line === undefined) return null;
  if (field === "id") return line.line_id;
  if (field === "container") return line.container;
  if (field === "charge") return line.charge;
  if (field === "charged_from") return line.charged_from;
  if (field === "charged_to") return line.charged_to;
  if (field === "days") return String(line.days);
  if (field === "rate") return line.rate;
  if (field === "amount") return line.amount;
  return null;
}

function describe(value: string | null, page: number | null): string {
  const shown = value === null || value.trim() === "" ? "—" : value;
  if (page === null) return shown;
  return `${shown} · page ${page}`;
}

function firstText(left: string | null, right: string | null): string | null {
  if (left !== null && left.trim() !== "") return left;
  if (right !== null && right.trim() !== "") return right;
  return null;
}

function isoText(value: string | null): string | null {
  if (value === null) return null;
  return ISO.test(value) ? value : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function evidenceList(value: unknown): { page: number | null; field: string }[] {
  if (!Array.isArray(value)) return [];
  const items: { page: number | null; field: string }[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.field !== "string") continue;
    const page = typeof item.page === "number" && Number.isInteger(item.page) && item.page > 0 ? item.page : null;
    items.push({ page, field: item.field });
  }
  return items;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
