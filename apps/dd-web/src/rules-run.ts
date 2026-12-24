import { Client } from "pg";
import {
  DATE_BASIS,
  ReviewError,
  REVIEW_POLICY,
  MONEY_POLICY,
  TIME_LIMIT_POLICY,
  customerConfigSchema,
  contractVersionUsed,
  newYorkDate,
  runRules,
  type CustomerConfig,
  type HoldReason,
  type InvoiceHold,
  type ReportFinding,
  type RunReport,
} from "dd-core";
import { loadContractCatalog } from "./contracts";
import { approvalOf, shownPartyId } from "./billing-party";
import { linkFinding } from "./finding-status";
import { loadLiveLinks, orderLinks, sharesNumberOutsideChain } from "./reissue";
import { loadLiveUnpaid } from "./unpaid";
import type { ReviewSql } from "./review-data";
import { buildRunInvoice, RulesInputError, type StoredChargeLine, type StoredRulesInvoice } from "./rules-input";
import { readDecisions, type StoredElement } from "./review-view";

export type RulesInvoiceAmount = {
  invoice_id: string;
  disputable: string;
  do_not_pursue: boolean;
  superseded_by: string;
  /** Set when no amount could be proven: disputable is then 0.00 and a person has to look. */
  hold: StoredHold | null;
};

/** `invoices` holds printed numbers; `invoice_ids` the same invoices' database ids, in the same order. */
export type StoredHold = { reasons: (HoldReason & { invoice_ids?: string[] })[]; ceiling: string };

/** One invoice's result for one of R1–R5 in one count. `missing` is the rule's own reason, when it gave one. */
export type RulesOutcome = {
  invoice_id: string;
  rule: RunReport["invoices"][number]["outcomes"][number]["rule"];
  outcome: RunReport["invoices"][number]["outcomes"][number]["outcome"];
  missing?: string;
  /** R3: "contract" or "printed" when the check ran. */
  basis?: "contract" | "printed";
  /** R3: why printed free time could not be used, or a printed mismatch flagged for review. */
  printed?: string;
};

export type RulesSummary = {
  failed: false;
  settings_version: number;
  invoice_ids: string[];
  not_evaluable: { day0: RunReport["not_evaluable"]; day1: RunReport["not_evaluable"] };
  needs_info: { day0: RunReport["needs_info"]; day1: RunReport["needs_info"] };
  /** Every invoice's R1–R5 outcome, so a report can say which checks ran and which could not. */
  outcomes: { day0: RulesOutcome[]; day1: RulesOutcome[] };
  total_disputable: { day0: RunReport["total_disputable"]; day1: RunReport["total_disputable"] };
  invoices: { day0: RulesInvoiceAmount[]; day1: RulesInvoiceAmount[] };
  reissue_link_ids: string[];
  run_date: string;
  time_limit_policy: string;
  money_policy: string;
  review_policy: string;
  /** Invoice id to review_revision, read with the other inputs and checked again before the run is stored. */
  invoice_revisions: Record<string, string>;
  date_basis: typeof DATE_BASIS;
  /** clock_timestamp() taken before settings, invoices, links, unpaid marks, or contracts were read. Display only. */
  inputs_loaded_at: string;
  /** Customer.eligibility_revision read with the clock, before those inputs. */
  eligibility_revision: string;
  unpaid_decision_ids: string[];
  total_defense: { day0: RunReport["total_defense"]; day1: RunReport["total_defense"] };
};

export type RulesFailure = {
  failed: true;
  message: string;
};

export type LatestChecks =
  | { status: "failed"; message: string }
  | { status: "stale"; message: string }
  | {
      status: "ok";
      ranAt: string;
      day0Findings: number;
      day1Findings: number;
      day0: string;
      day1: string;
    };

const OUT_OF_DATE = "These checks are out of date. Run them again.";

type Prepared = {
  summary: RulesSummary;
  findings: {
    invoiceId: string;
    finding: ReportFinding;
    convention: "day0" | "day1";
    contractVersionId: string | null;
    /** R3 only. Null on every other rule. */
    freeTimeBasis: "contract" | "printed" | null;
  }[];
};

const NO_PARTY = "Choose a billing party before the checks can run.";
const NO_SETTINGS = "This customer has no settings.";
const NO_INVOICES = "No approved invoices.";
const SHARED_NUMBER = "Two approved invoices share a number.";

/** Test seam. Runs after the input clock and eligibility revision are read, and before those inputs are loaded. */
let afterInputsLoaded: (() => Promise<void>) | undefined;

export function setAfterInputsLoadedForTests(hook: (() => Promise<void>) | undefined): void {
  afterInputsLoaded = hook;
}

/** After an approval commits, check every approved invoice for that customer. A failure is its own finished run. */
export async function runChecksForInvoice(sql: ReviewSql, invoiceId: string): Promise<void> {
  const found = await sql.query<{ customer_id: string }>(`SELECT customer_id FROM "Invoice" WHERE id = $1`, [invoiceId]);
  const customerId = found.rows[0]?.customer_id;
  if (customerId === undefined) return;
  await runCustomerChecks(sql, customerId);
}

export async function runCustomerChecks(sql: ReviewSql, customerId: string): Promise<void> {
  try {
    const prepared = await prepareChecks(sql, customerId);
    await writeSuccess(sql, customerId, prepared);
  } catch (error) {
    await writeFailure(sql, customerId, messageOf(error));
  }
}

export async function readLatestChecks(): Promise<Map<string, LatestChecks>> {
  const url = process.env.DATABASE_URL;
  const checks = new Map<string, LatestChecks>();
  if (url === undefined || url === "") return checks;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const result = await client.query<{
      id: string;
      customer_id: string;
      finished_at: Date;
      page_records: unknown;
      day0_findings: number;
      day1_findings: number;
      fresh: boolean;
    }>(
      `SELECT DISTINCT ON (r.customer_id)
              r.id, r.customer_id, r.finished_at, r.page_records,
              (rules_run_is_fresh(r.customer_id, r.id) AND r.page_records->>'money_policy' = $1) AS fresh,
              (SELECT count(*)::int FROM "Finding" f
                WHERE f.processing_run_id = r.id AND f.convention = 'day0') AS day0_findings,
              (SELECT count(*)::int FROM "Finding" f
                WHERE f.processing_run_id = r.id AND f.convention = 'day1') AS day1_findings
       FROM "ProcessingRun" r
       WHERE r.kind = 'rules' AND r.finished_at IS NOT NULL
       ORDER BY r.customer_id, r.finished_at DESC, r.id DESC`,
      [MONEY_POLICY],
    );
    for (const row of result.rows) {
      const shown = presentChecks(row.page_records, row.finished_at, countOf(row.day0_findings), countOf(row.day1_findings));
      checks.set(row.customer_id, shown.status === "ok" && row.fresh !== true ? { status: "stale", message: OUT_OF_DATE } : shown);
    }
    return checks;
  } finally {
    await client.end();
  }
}

export function formatDisputable(totals: readonly { currency: string; amount: string }[]): string {
  if (totals.length === 0) return "none";
  return totals.map((total) => `${total.amount} ${total.currency}`).join(", ");
}

async function prepareChecks(sql: ReviewSql, customerId: string): Promise<Prepared> {
  const clock = await sql.query<{ loaded_at: Date | string; eligibility_revision: string }>(
    `SELECT clock_timestamp() AS loaded_at, eligibility_revision::text AS eligibility_revision
     FROM "Customer"
     WHERE id = $1`,
    [customerId],
  );
  const clockRow = clock.rows[0];
  const loadedAt = clockRow?.loaded_at;
  const eligibilityRevision = clockRow?.eligibility_revision;
  if (loadedAt === undefined || eligibilityRevision === undefined || !/^\d+$/.test(eligibilityRevision)) {
    throw new RulesInputError("The database clock could not be read.");
  }
  const inputsLoadedAt = loadedAt instanceof Date ? loadedAt.toISOString() : new Date(loadedAt).toISOString();
  if (afterInputsLoaded !== undefined) await afterInputsLoaded();
  const settings = await currentSettings(sql, customerId);
  if (settings === null) throw new RulesInputError(NO_SETTINGS);
  const invoices = await approvedInvoices(sql, customerId);
  if (invoices.length === 0) throw new RulesInputError(NO_INVOICES);
  const approvedIds = new Set(invoices.map((invoice) => invoice.id));
  const links = orderLinks(
    (await loadLiveLinks(sql, customerId)).filter(
      (link) => approvedIds.has(link.originalInvoiceId) && approvedIds.has(link.reissueInvoiceId),
    ),
  );
  if (sharesNumberOutsideChain(invoices, links)) throw new RulesInputError(SHARED_NUMBER);
  const parties: Record<string, string> = {};
  const built = invoices.map((invoice) => {
    if (invoice.partyId === null) throw new RulesInputError(NO_PARTY);
    parties[invoice.id] = invoice.partyId;
    const run = buildRunInvoice(invoice.stored);
    return {
      id: invoice.id,
      number: invoice.invoiceNumber,
      reviewRevision: invoice.reviewRevision,
      run: { ...run, invoice_number: invoice.id },
    };
  });
  const printed = new Map(built.map((invoice) => [invoice.id, invoice.number]));
  const reissues = links.map((link) => ({ invoice_number: link.reissueInvoiceId, reissue_of: link.originalInvoiceId }));
  const unpaid = await loadLiveUnpaid(sql, customerId);
  const defenseInvoiceIds = unpaid.map((mark) => mark.invoiceId);
  const catalog = await loadContractCatalog(sql, customerId);
  const runs = built.map((invoice) => invoice.run);
  const runDate = newYorkDate(new Date(inputsLoadedAt));
  const options = { asOf: runDate, defenseInvoiceIds };
  const day0 = runRules(runs, settings.config, "day0", parties, reissues, catalog, options);
  const day1 = runRules(runs, settings.config, "day1", parties, reissues, catalog, options);
  rewriteReport(day0, printed);
  rewriteReport(day1, printed);
  const byNumber = new Map(built.map((invoice) => [invoice.run.invoice_number, invoice.id]));
  const byRun = new Map(built.map((invoice) => [invoice.run.invoice_number, invoice.run]));
  return {
    summary: {
      failed: false,
      settings_version: settings.version,
      invoice_ids: built.map((invoice) => invoice.id),
      not_evaluable: { day0: day0.not_evaluable, day1: day1.not_evaluable },
      needs_info: { day0: day0.needs_info, day1: day1.needs_info },
      outcomes: { day0: outcomesOf(day0, byNumber), day1: outcomesOf(day1, byNumber) },
      total_disputable: { day0: day0.total_disputable, day1: day1.total_disputable },
      total_defense: { day0: day0.total_defense, day1: day1.total_defense },
      invoices: { day0: invoiceAmounts(day0, byNumber, printed), day1: invoiceAmounts(day1, byNumber, printed) },
      reissue_link_ids: links.map((link) => link.id),
      run_date: runDate,
      time_limit_policy: TIME_LIMIT_POLICY,
      money_policy: MONEY_POLICY,
      review_policy: REVIEW_POLICY,
      invoice_revisions: Object.fromEntries(built.map((invoice) => [invoice.id, invoice.reviewRevision])),
      date_basis: DATE_BASIS,
      inputs_loaded_at: inputsLoadedAt,
      eligibility_revision: eligibilityRevision,
      unpaid_decision_ids: unpaid.map((mark) => mark.id),
    },
    findings: [...rowsOf(day0, byNumber, byRun, parties, catalog), ...rowsOf(day1, byNumber, byRun, parties, catalog)],
  };
}

function rewriteReport(report: RunReport, printed: ReadonlyMap<string, string>): void {
  for (const finding of report.findings) {
    finding.expected = rewriteExact(finding.expected, printed);
    finding.actual = rewriteExact(finding.actual, printed);
    finding.explain = rewriteExact(finding.explain, printed);
    finding.superseded_by = rewriteExact(finding.superseded_by, printed);
  }
  for (const invoice of report.invoices) {
    invoice.superseded_by = rewriteExact(invoice.superseded_by, printed);
  }
  for (const item of report.not_evaluable) keepPrintedNumber(item, printed);
  for (const item of report.needs_info) keepPrintedNumber(item, printed);
}

function keepPrintedNumber(item: RunReport["needs_info"][number], printed: ReadonlyMap<string, string>): void {
  const databaseId = item.invoice_id;
  item.invoice_db_id = databaseId;
  item.invoice_id = rewriteExact(databaseId, printed);
}

function rewriteExact(text: string, printed: ReadonlyMap<string, string>): string {
  const exact = printed.get(text);
  if (exact !== undefined) return exact;
  let next = text;
  for (const [id, number] of printed) {
    if (id !== "" && next.includes(id)) next = next.split(id).join(number);
  }
  return next;
}

function outcomesOf(report: RunReport, byNumber: ReadonlyMap<string, string>): RulesOutcome[] {
  const rows = report.invoices.flatMap((invoice) => {
    const invoiceId = byNumber.get(invoice.invoice_id);
    if (invoiceId === undefined) throw new RulesInputError(`No invoice for ${invoice.invoice_id}.`);
    return invoice.outcomes.map((item): RulesOutcome => ({
      invoice_id: invoiceId,
      rule: item.rule,
      outcome: item.outcome,
      ...(item.missing === undefined ? {} : { missing: item.missing }),
      ...(item.basis === undefined ? {} : { basis: item.basis }),
      ...(item.printed === undefined ? {} : { printed: item.printed }),
    }));
  });
  rows.sort((left, right) => left.invoice_id.localeCompare(right.invoice_id) || left.rule.localeCompare(right.rule));
  return rows;
}

function invoiceAmounts(report: RunReport, byNumber: ReadonlyMap<string, string>, printed: ReadonlyMap<string, string>): RulesInvoiceAmount[] {
  const rows = report.invoices.map((invoice) => {
    const invoiceId = byNumber.get(invoice.invoice_id);
    if (invoiceId === undefined) throw new RulesInputError(`No invoice for ${invoice.invoice_id}.`);
    return {
      invoice_id: invoiceId,
      disputable: invoice.disputable,
      do_not_pursue: invoice.do_not_pursue,
      superseded_by: invoice.superseded_by,
      hold: storedHold(invoice.hold, printed),
    };
  });
  rows.sort((left, right) => left.invoice_id.localeCompare(right.invoice_id));
  return rows;
}

/** The hold as the run stores it: other invoices by printed number, with their database ids beside them. */
function storedHold(hold: InvoiceHold | null, printed: ReadonlyMap<string, string>): StoredHold | null {
  if (hold === null) return null;
  return {
    ceiling: hold.ceiling,
    reasons: hold.reasons.map((reason) =>
      "invoices" in reason
        ? { ...reason, invoice_ids: reason.invoices, invoices: reason.invoices.map((id) => printed.get(id) ?? id) }
        : reason,
    ),
  };
}

function rowsOf(
  report: RunReport,
  byNumber: ReadonlyMap<string, string>,
  byRun: ReadonlyMap<string, ReturnType<typeof buildRunInvoice>>,
  parties: Readonly<Record<string, string>>,
  catalog: Awaited<ReturnType<typeof loadContractCatalog>>,
): Prepared["findings"] {
  return report.findings.map((finding) => {
    const invoiceId = byNumber.get(finding.invoice_id);
    if (invoiceId === undefined) throw new RulesInputError(`No invoice for ${finding.invoice_id}.`);
    const contractVersionId = versionUsed(finding, byRun.get(finding.invoice_id), parties[finding.invoice_id] ?? "", catalog);
    return {
      invoiceId,
      finding,
      convention: report.convention,
      contractVersionId,
      freeTimeBasis: freeTimeBasisOf(report, finding, contractVersionId),
    };
  });
}

/**
 * The basis R3 recorded for this invoice. A contract basis needs the stored version it priced from, and a
 * printed basis has none: anything else is refused here rather than stored with a wrong basis.
 */
function freeTimeBasisOf(report: RunReport, finding: ReportFinding, contractVersionId: string | null): "contract" | "printed" | null {
  if (finding.rule !== "R3") return null;
  const basis = report.invoices
    .find((invoice) => invoice.invoice_id === finding.invoice_id)
    ?.outcomes.find((outcome) => outcome.rule === "R3")?.basis;
  if (basis === "printed" && contractVersionId === null) return "printed";
  if (basis === "contract" && contractVersionId !== null) return "contract";
  throw new RulesInputError(`The free-time basis for ${finding.invoice_id} does not match its contract version.`);
}

function versionUsed(
  finding: ReportFinding,
  invoice: ReturnType<typeof buildRunInvoice> | undefined,
  partyId: string,
  catalog: Awaited<ReturnType<typeof loadContractCatalog>>,
): string | null {
  if (finding.rule !== "R3" || invoice === undefined) return null;
  const versionId = contractVersionUsed(invoice, catalog, partyId);
  if (versionId === null || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(versionId)) {
    return null;
  }
  return versionId;
}

async function writeSuccess(sql: ReviewSql, customerId: string, prepared: Prepared): Promise<void> {
  await sql.query("BEGIN");
  try {
    const summary = await recheckedSummary(sql, customerId, prepared.summary);
    const runId = await insertRun(sql, customerId, summary);
    for (const row of prepared.findings) await insertFinding(sql, customerId, runId, row);
    await sql.query("COMMIT");
  } catch (error) {
    await rollback(sql);
    throw error;
  }
}

/** Customer lock first, then invoices in id order. Store the run only when the re-read matches the prepared snapshot. */
async function recheckedSummary(sql: ReviewSql, customerId: string, prepared: RulesSummary): Promise<RulesSummary> {
  const locked = await sql.query<{ eligibility_revision: string }>(
    `SELECT eligibility_revision::text AS eligibility_revision FROM "Customer" WHERE id = $1::uuid FOR UPDATE`,
    [customerId],
  );
  const eligibility = locked.rows[0]?.eligibility_revision;
  const live = await approvedInvoices(sql, customerId);
  const ids = [...live.map((invoice) => invoice.id), ...prepared.invoice_ids].sort();
  if (ids.length > 0) {
    await sql.query(`SELECT id FROM "Invoice" WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids]);
  }
  const again = await approvedInvoices(sql, customerId);
  const revisions = Object.fromEntries(again.map((invoice) => [invoice.id, invoice.reviewRevision]));
  const sameIds =
    again.map((invoice) => invoice.id).sort().join() === [...prepared.invoice_ids].sort().join();
  const sameRevisions = JSON.stringify(revisions) === JSON.stringify(prepared.invoice_revisions);
  if (eligibility === undefined || eligibility !== prepared.eligibility_revision || !sameIds || !sameRevisions) {
    throw new RulesInputError("The invoices changed while the checks were running.");
  }
  return { ...prepared, eligibility_revision: eligibility, invoice_revisions: revisions, review_policy: REVIEW_POLICY };
}

async function writeFailure(sql: ReviewSql, customerId: string, message: string): Promise<void> {
  const payload: RulesFailure = { failed: true, message };
  await sql.query("BEGIN");
  try {
    await insertRun(sql, customerId, payload);
    await sql.query("COMMIT");
  } catch (error) {
    await rollback(sql);
    throw error;
  }
}

async function insertRun(sql: ReviewSql, customerId: string, payload: RulesSummary | RulesFailure): Promise<string> {
  const inserted = await sql.query<{ id: string }>(
    `INSERT INTO "ProcessingRun" (customer_id, kind, finished_at, page_records)
     VALUES ($1::uuid, 'rules', now(), $2::jsonb)
     RETURNING id`,
    [customerId, JSON.stringify(payload)],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) throw new Error("The rules run was not saved.");
  return id;
}

async function insertFinding(
  sql: ReviewSql,
  customerId: string,
  runId: string,
  row: Prepared["findings"][number],
): Promise<void> {
  const finding = row.finding;
  const statusId = await linkFinding(sql, {
    customerId,
    invoiceId: row.invoiceId,
    rule: finding.rule,
    ground: finding.ground,
    lineIds: finding.line_ids,
    evidence: finding.evidence,
  });
  await sql.query(
    `INSERT INTO "Finding" (
       customer_id, invoice_id, processing_run_id, rule, rule_version, ground,
       citations, line_ids, expected, actual, disputable_amount, currency,
       evidence, explain, convention, rule_set, finding_status_id, contract_version_id,
       time_limit, file_by, defense_only, unknown_reason, party_kind, free_time_basis, day_amounts
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
       $7::jsonb, $8::jsonb, $9, $10, $11::numeric, $12,
       $13::jsonb, $14, $15, $16, $17::uuid, $18::uuid,
       $19, $20::date, $21, $22, $23, $24, $25::jsonb
     )`,
    [
      customerId,
      row.invoiceId,
      runId,
      finding.rule,
      finding.rule_version,
      finding.ground,
      JSON.stringify(finding.citations),
      JSON.stringify(finding.line_ids),
      finding.expected,
      finding.actual,
      finding.disputable_amount,
      finding.currency,
      JSON.stringify(finding.evidence),
      finding.explain,
      row.convention,
      finding.rule_set ?? null,
      statusId,
      row.contractVersionId,
      finding.time_limit,
      finding.file_by,
      finding.defense_only,
      finding.unknown_reason,
      finding.party_kind,
      row.freeTimeBasis,
      finding.day_amounts === undefined ? null : JSON.stringify(finding.day_amounts),
    ],
  );
}

type Approved = {
  id: string;
  invoiceNumber: string;
  reviewRevision: string;
  billerId: string | null;
  partyId: string | null;
  stored: StoredRulesInvoice;
};

async function approvedInvoices(sql: ReviewSql, customerId: string): Promise<Approved[]> {
  const headers = await sql.query<{
    id: string;
    invoice_number: string;
    billing_party: string;
    billed_party: string;
    currency: string;
    page_count: number;
    unresolved: unknown;
    sha256: string;
    biller_id: string | null;
    review_revision: string;
    approved: boolean;
    approval: unknown;
  }>(
    `SELECT i.id, i.invoice_number, i.billing_party, i.billed_party, i.currency,
            i.page_count, i.unresolved, d.sha256, i.biller_id, i.review_revision::text AS review_revision,
            invoice_is_approved(i.customer_id, i.id) AS approved, current_approval(i.customer_id, i.id) AS approval
     FROM "Invoice" i
     JOIN "Document" d ON d.id = i.document_id
     WHERE i.customer_id = $1 AND invoice_replaced(i.id) IS NOT TRUE
     ORDER BY i.invoice_number, i.id`,
    [customerId],
  );
  const elements = await sql.query<ElementRow>(
    `SELECT invoice_id, element_key, state, text, value, page, grounded
     FROM "ElementValue"
     WHERE customer_id = $1
     ORDER BY invoice_id, element_key`,
    [customerId],
  );
  const lines = await sql.query<LineRow>(
    `SELECT invoice_id, line_id, container, charge,
            charged_from::text AS charged_from, charged_to::text AS charged_to,
            days, rate::text AS rate, amount::text AS amount,
            container_page, from_page, to_page, days_page, rate_page, amount_page
     FROM "ChargeLine"
     WHERE customer_id = $1 AND retired = false
     ORDER BY invoice_id, line_id`,
    [customerId],
  );
  const decisions = await sql.query<{ payload: unknown }>(
    `SELECT payload FROM "AuditEvent"
     WHERE customer_id = $1 AND action = 'review_decision'
     ORDER BY at, id`,
    [customerId],
  );
  const parties = await sql.query<{ payload: unknown }>(
    `SELECT payload FROM "AuditEvent"
     WHERE customer_id = $1 AND action = 'billing_party_set'
     ORDER BY at, id`,
    [customerId],
  );
  const elementsByInvoice = group(elements.rows, (row) => row.invoice_id);
  const linesByInvoice = group(lines.rows, (row) => row.invoice_id);
  const approved: Approved[] = [];
  for (const header of headers.rows) {
    const saved = readDecisions(
      decisions.rows.map((row) => row.payload),
      header.sha256,
    );
    if (header.approved !== true) continue;
    approved.push({
      id: header.id,
      invoiceNumber: header.invoice_number,
      reviewRevision: header.review_revision,
      billerId: header.biller_id,
      partyId: shownPartyId(header.id, approvalOf(header.approval), parties.rows),
      stored: {
        invoiceNumber: header.invoice_number,
        billingParty: header.billing_party,
        billedParty: header.billed_party,
        currency: header.currency,
        pageCount: header.page_count,
        documentHash: header.sha256,
        elements: (elementsByInvoice.get(header.id) ?? []).map(storedElement),
        lines: (linesByInvoice.get(header.id) ?? []).map(storedLine),
        unresolved: header.unresolved,
        decisions: saved,
      },
    });
  }
  return approved;
}

type ElementRow = {
  invoice_id: string;
  element_key: string;
  state: string;
  text: string | null;
  value: string | null;
  page: number | null;
  grounded: boolean | null;
};

type LineRow = {
  invoice_id: string;
  line_id: string;
  container: string;
  charge: string;
  charged_from: string;
  charged_to: string;
  days: number | string;
  rate: string;
  amount: string;
  container_page: number | null;
  from_page: number | null;
  to_page: number | null;
  days_page: number | null;
  rate_page: number | null;
  amount_page: number | null;
};

function storedElement(row: ElementRow): StoredElement {
  return {
    elementKey: row.element_key,
    state: row.state,
    text: row.text,
    value: row.value,
    page: row.page,
    grounded: row.grounded,
  };
}

function storedLine(row: LineRow): StoredChargeLine {
  return {
    lineId: row.line_id,
    container: row.container,
    charge: row.charge,
    chargedFrom: row.charged_from,
    chargedTo: row.charged_to,
    days: row.days,
    rate: row.rate,
    amount: row.amount,
    containerPage: row.container_page,
    fromPage: row.from_page,
    toPage: row.to_page,
    daysPage: row.days_page,
    ratePage: row.rate_page,
    amountPage: row.amount_page,
  };
}

async function currentSettings(
  sql: ReviewSql,
  customerId: string,
): Promise<{ version: number; config: CustomerConfig } | null> {
  const result = await sql.query<{ version: number | string; config: unknown }>(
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

function presentChecks(payload: unknown, finishedAt: Date, day0Findings: number, day1Findings: number): LatestChecks {
  if (!isRecord(payload) || payload.failed === true) return { status: "failed", message: savedReason(payload) };
  const totals = payload.total_disputable;
  if (!isRecord(totals) || !Array.isArray(totals.day0) || !Array.isArray(totals.day1)) {
    return { status: "failed", message: savedReason(payload) };
  }
  return {
    status: "ok",
    ranAt: finishedAt.toISOString(),
    day0Findings,
    day1Findings,
    day0: formatDisputable(moneyList(totals.day0)),
    day1: formatDisputable(moneyList(totals.day1)),
  };
}

function savedReason(payload: unknown): string {
  if (isRecord(payload) && typeof payload.message === "string" && payload.message.trim() !== "") return payload.message;
  return "Checks failed.";
}

function countOf(value: number | string): number {
  const count = typeof value === "number" ? value : Number(value);
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

/** Day 1 is the count on the line. Day 0 is added only when its count or total differs. */
export function formatChecksLine(checks: Extract<LatestChecks, { status: "ok" }>): string {
  const day1 = findingWord(checks.day1Findings);
  if (checks.day1Findings === checks.day0Findings && checks.day1 === checks.day0) {
    return `${day1} · day 1 ${checks.day1}`;
  }
  return `day 1 ${day1} · ${checks.day1} · day 0 ${findingWord(checks.day0Findings)} · ${checks.day0}`;
}

function findingWord(count: number): string {
  return count === 1 ? "1 finding" : `${count} findings`;
}

function moneyList(value: readonly unknown[]): { currency: string; amount: string }[] {
  const totals: { currency: string; amount: string }[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.currency !== "string" || typeof item.amount !== "string") continue;
    totals.push({ currency: item.currency, amount: item.amount });
  }
  return totals;
}

function group<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const list = grouped.get(id) ?? [];
    list.push(row);
    grouped.set(id, list);
  }
  return grouped;
}

function messageOf(error: unknown): string {
  if (error instanceof RulesInputError || error instanceof ReviewError) return error.message;
  return "Checks failed.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function rollback(sql: ReviewSql): Promise<void> {
  try {
    await sql.query("ROLLBACK");
  } catch {
    // The connection may already have rolled back.
  }
}
