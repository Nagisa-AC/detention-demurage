import { classifyPrintedTotal, customerConfigSchema, dayAmountsFromStore, holdText, isRuleSetId, MONEY_POLICY, ruleSetLabel, type CustomerConfig } from "dd-core";
import { invoiceLabels, type NotAuditedItem, type ReportFindingSource, type ReportOutcome, type SourceInvoice } from "./model.js";
import { ReportJobError } from "./reasons.js";
import { REPORT_SERIES, type RateBand } from "./wording.js";

export type Sql = {
  query<T extends Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>;
};

export type ReportRequest = {
  rulesRunId: string;
  firmVersion: number;
  actor: string;
  /**
   * report_scope() captured when the export was queued. Null on a run queued before H4: the
   * job refuses to issue it (run.ts). A preview with no scope lists nothing as Not audited.
   */
  scope?: unknown;
  /**
   * When the export was queued: the report run's started_at. The report covers the scope captured
   * then, and its cover and CSV say so. The report job always sets it; callers that build a report
   * outside the job (tests) may leave it out, and the rules run's finish time is used.
   */
  queuedAt?: Date;
};

/**
 * One thing the report lists under Not audited: an invoice a staff member set aside, or a stored file staff closed
 * as not audited (a file replaced by other files is left out of the report instead). The reason is staff-entered
 * text the customer sees; a closure's staff note is never loaded here.
 */
export type NotAudited =
  | { kind: "invoice"; invoiceId: string; decisionId: string; invoiceNumber: string; carrier: string; invoiceDate: string | null; reason: string }
  | { kind: "file"; documentId: string; closureId: string; fileName: string | null; reason: string };

/** Source PDFs above this are refused. The 8-fixture report is far under it; a larger set is capped so the 768M worker is not killed. */
export const REPORT_PDF_BYTE_CAP = 8 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Where a report's files are stored. A sample audit prospect's go under samples/reports/, which the bucket
 * lifecycle deletes after 14 days; the database refuses any other key for a prospect, and samples/ for a customer.
 */
export function reportObjectKey(customerId: string, exportId: string, ext: "pdf" | "csv", sample = false): string {
  return `${sample ? "samples/reports" : "reports"}/${customerId}/${exportId}.${ext}`;
}

export function parseReportRequest(value: unknown): ReportRequest | null {
  if (!isRecord(value)) return null;
  if (typeof value.rules_run_id !== "string" || !UUID.test(value.rules_run_id)) return null;
  if (typeof value.firm_profile_version !== "number" || !Number.isInteger(value.firm_profile_version) || value.firm_profile_version < 1) {
    return null;
  }
  if (typeof value.actor !== "string" || value.actor.trim() === "" || value.actor.length > 200) return null;
  return {
    rulesRunId: value.rules_run_id,
    firmVersion: value.firm_profile_version,
    actor: value.actor,
    scope: isRecord(value.scope) ? value.scope : null,
  };
}

export type PreparedReport = {
  request: ReportRequest;
  customerName: string;
  /** A sample audit prospect: its report says potential overcharges and is stored under samples/reports/. */
  sample: boolean;
  runId: string;
  finishedAt: Date;
  settingsVersion: number | null;
  firmId: string;
  firmVersion: number;
  pdfBytes: number;
  notAudited: NotAudited[];
  build: {
    firmName: string;
    cityState: string;
    replyTo: string;
    signerName: string;
    signerTitle: string;
    customerName: string;
    sample: boolean;
    runId: string;
    finishedAt: string;
    feeLabel: string;
    rates: { partyId: string; bands: RateBand[] }[];
    ratesRecorded: boolean;
    versionRates: { versionId: string; bands: RateBand[] }[];
    timeLimitPolicy: string | null;
    day0: Convention;
    day1: Convention;
    invoices: SourceInvoice[];
    notAudited: NotAuditedItem[];
    coveredAt: string;
  };
};

type Convention = {
  total: { currency: string; amount: string }[];
  invoices: { invoiceId: string; disputable: string; currency: string; doNotPursue: boolean; supersededBy: string; held: string[] }[];
  findings: ReportFindingSource[];
  outcomes: ReportOutcome[];
};

type Summary = {
  timeLimitPolicy: string | null;
  moneyPolicy: string | null;
  settingsVersion: number | null;
  invoice_ids: string[];
  total: { day0: { currency: string; amount: string }[]; day1: { currency: string; amount: string }[] };
  invoices: { day0: AmountRow[]; day1: AmountRow[] };
  /** Stored R1–R5 outcomes. A run saved before they were stored is refused: checks must run again. */
  outcomes: { day0: OutcomeRow[]; day1: OutcomeRow[] };
};

type OutcomeRow = {
  invoice_id: string;
  rule: string;
  outcome: ReportOutcome["outcome"];
  missing?: string;
  basis?: "contract" | "printed";
  printed?: string;
};

const OUTCOMES = ["finding", "none", "not_evaluable", "not_applicable", "needs_info"] as const;

type AmountRow = {
  invoice_id: string;
  disputable: string;
  do_not_pursue: boolean;
  superseded_by: string;
  /** The stored hold's reasons. Empty when nothing holds the invoice. */
  hold: readonly unknown[];
};

type LoadedInvoice = {
  id: string;
  number: string;
  carrier: string;
  container: string;
  billed: string | null;
  currency: string;
  invoiceDate: string | null;
  partyId: string | null;
  storageKey: string | null;
  storageVersion: string | null;
  lines: SourceInvoice["lines"];
  pdf: Uint8Array | null;
};

export async function prepareReport(
  sql: Sql,
  customerId: string,
  request: ReportRequest,
  download: (key: string, version: string | null) => Promise<Uint8Array>,
  maxPdfBytes: number = REPORT_PDF_BYTE_CAP,
): Promise<PreparedReport> {
  const customer = await sql.query<{ display_name: string; kind: string }>(`SELECT display_name, kind FROM "Customer" WHERE id = $1::uuid`, [customerId]);
  const customerName = customer.rows[0]?.display_name;
  const sample = customer.rows[0]?.kind === "prospect";
  if (customerName === undefined) throw new ReportJobError("build");
  const run = await rulesRun(sql, customerId, request.rulesRunId);
  const firm = await firmAt(sql, request.firmVersion);
  const settings = run.settingsVersion === null ? null : await configAt(sql, customerId, run.settingsVersion);
  const invoices = await loadInvoices(sql, customerId);
  const findings = await loadFindings(sql, run.id, invoices);
  await refuseUnprovenAmounts(sql, customerId, run);
  const notAudited = await loadNotAudited(sql, customerId, request.scope);
  // Only the audited invoices' PDFs. A replaced, set-aside or unapproved invoice is never downloaded.
  const audited = new Set(run.invoice_ids);
  let pdfBytes = 0;
  for (const invoice of invoices) {
    if (!audited.has(invoice.id)) continue;
    const key = invoice.storageKey;
    if (key === null) continue;
    // A customer's file is read as stored. A sample audit file only at the exact version its Document names.
    let version: string | null;
    if (key.startsWith("documents/")) version = null;
    else if (key.startsWith("samples/kept/") && invoice.storageVersion !== null) version = invoice.storageVersion;
    else continue;
    const pdf = await download(key, version);
    pdfBytes += pdf.byteLength;
    if (pdfBytes > maxPdfBytes) throw new ReportJobError("large");
    invoice.pdf = pdf;
  }
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const sources = run.invoice_ids.flatMap((id) => {
    const invoice = byId.get(id);
    return invoice === undefined ? [] : [toSource(invoice)];
  });
  const notAuditedItems = notAudited.map((item): NotAuditedItem =>
    item.kind === "invoice"
      ? { invoice: item.invoiceNumber, reason: item.reason, carrier: item.carrier, invoiceDate: item.invoiceDate }
      : { invoice: item.fileName ?? UNNAMED_FILE, reason: item.reason, file: true },
  );
  const labels = invoiceLabels(sources, notAuditedItems).byId;
  return {
    request,
    customerName,
    sample,
    runId: run.id,
    finishedAt: run.finishedAt,
    settingsVersion: settings?.version ?? null,
    firmId: firm.id,
    firmVersion: firm.version,
    pdfBytes,
    notAudited,
    build: {
      firmName: firm.firmName,
      cityState: firm.cityState,
      replyTo: firm.replyTo,
      signerName: firm.signerName,
      signerTitle: firm.signerTitle,
      customerName,
      sample,
      runId: run.id,
      finishedAt: run.finishedAt.toISOString(),
      feeLabel: settings === null ? "—" : feePercent(settings.config.fee_pct),
      rates: settings === null ? [] : ratesOf(settings.config),
      ratesRecorded: settings !== null,
      versionRates: await versionRatesOf(sql, findings),
      timeLimitPolicy: run.timeLimitPolicy,
      day0: conventionOf(run, "day0", findings, byId, labels),
      day1: conventionOf(run, "day1", findings, byId, labels),
      invoices: sources,
      notAudited: notAuditedItems,
      coveredAt: (request.queuedAt ?? run.finishedAt).toISOString(),
    },
  };
}

/**
 * The database checks the stored days again. An amount it can't prove, on an invoice the run did not hold, means the
 * run no longer matches its own records: no report is built from it, rather than one with an unproven amount.
 */
async function refuseUnprovenAmounts(sql: Sql, customerId: string, run: Summary & { id: string }): Promise<void> {
  const held = await sql.query<{ invoice_id: string; convention: string }>(
    `SELECT invoice_id, convention FROM run_amount_holds($1::uuid, $2::uuid)`,
    [customerId, run.id],
  );
  for (const row of held.rows) {
    const stored = run.invoices[row.convention === "day0" ? "day0" : "day1"].find((item) => item.invoice_id === row.invoice_id);
    if (stored === undefined || stored.hold.length === 0) throw new ReportJobError("held");
  }
}

/** The set-aside decisions named in the queued scope, with their recorded reasons. */
/** A closed file whose name was never recorded, as the report names it. */
export const UNNAMED_FILE = "Unnamed file";

/** The file name a person uploaded: the portal upload, the staff upload audit, or the sample audit file. Needs Document as `d`. */
const FILE_NAME = `COALESCE(
  (SELECT u.file_name FROM "PortalUpload" u WHERE u.document_id = d.id AND u.customer_id = d.customer_id LIMIT 1),
  (SELECT e.payload->>'file_name' FROM "AuditEvent" e
   WHERE e.customer_id = d.customer_id AND e.action = 'upload_received' AND e.payload->>'document_id' = d.id::text
   ORDER BY e.at, e.id LIMIT 1),
  (SELECT f.file_name FROM "SampleIntake" si JOIN "SampleFile" f ON f.id = si.file_id
   WHERE si.document_id = d.id AND si.customer_id = d.customer_id ORDER BY f.position LIMIT 1)
)`;

/**
 * The Not audited list, from the scope captured when the export was queued: the set-aside decisions and the file
 * closures by id. Each must still exist exactly; otherwise the scope changed and the build is refused. A file closed
 * as replaced is in the scope (so undoing it refuses the build) but is not listed.
 */
async function loadNotAudited(sql: Sql, customerId: string, scope: unknown): Promise<NotAudited[]> {
  if (scope === undefined || scope === null) return [];
  if (!isRecord(scope) || !Array.isArray(scope.set_aside) || !Array.isArray(scope.closed)) throw new ReportJobError("changed");
  const ids: string[] = [];
  for (const item of scope.set_aside) {
    if (!Array.isArray(item) || typeof item[1] !== "string" || !UUID.test(item[1])) throw new ReportJobError("changed");
    ids.push(item[1]);
  }
  const closureIds: string[] = [];
  for (const item of scope.closed) {
    if (!Array.isArray(item) || typeof item[1] !== "string" || !UUID.test(item[1]) || typeof item[2] !== "string") throw new ReportJobError("changed");
    if (item[2] === "not_audited") closureIds.push(item[1]);
  }
  const listed: NotAudited[] = [];
  if (ids.length > 0) {
    const result = await sql.query<{ id: string; invoice_id: string; invoice_number: string; billing_party: string; invoice_date: string | null; reason: string }>(
      `SELECT s.id, s.invoice_id, i.invoice_number, i.billing_party, i.invoice_date::text AS invoice_date, s.reason
       FROM "InvoiceSetAside" s
       JOIN "Invoice" i ON i.id = s.invoice_id AND i.customer_id = s.customer_id
       WHERE s.customer_id = $1::uuid AND s.id = ANY($2::uuid[])
       ORDER BY i.invoice_number, s.id`,
      [customerId, ids],
    );
    if (result.rows.length !== ids.length) throw new ReportJobError("changed");
    for (const row of result.rows) listed.push({ kind: "invoice", invoiceId: row.invoice_id, decisionId: row.id, invoiceNumber: row.invoice_number, carrier: row.billing_party, invoiceDate: row.invoice_date, reason: row.reason });
  }
  if (closureIds.length > 0) {
    // Only the customer's reason. The staff note stays on the staff pages.
    const result = await sql.query<{ id: string; document_id: string; file_name: string | null; reason: string | null }>(
      `SELECT fc.id, fc.document_id, ${FILE_NAME} AS file_name, fc.reason
       FROM "FileClosure" fc
       JOIN "Document" d ON d.id = fc.document_id AND d.customer_id = fc.customer_id
       WHERE fc.customer_id = $1::uuid AND fc.id = ANY($2::uuid[]) AND fc.outcome = 'not_audited'
       ORDER BY d.received_at, fc.id`,
      [customerId, closureIds],
    );
    if (result.rows.length !== closureIds.length) throw new ReportJobError("changed");
    for (const row of result.rows) {
      if (row.reason === null) throw new ReportJobError("changed");
      listed.push({ kind: "file", documentId: row.document_id, closureId: row.id, fileName: row.file_name, reason: row.reason });
    }
  }
  return listed;
}

export async function nextSequence(sql: Sql, year: number): Promise<number> {
  const result = await sql.query<{ sequence: number }>(
    `SELECT COALESCE(MAX(sequence), 0)::int AS sequence FROM "ReportExport" WHERE series = $1 AND year = $2::int`,
    [REPORT_SERIES, year],
  );
  return (result.rows[0]?.sequence ?? 0) + 1;
}

async function rulesRun(sql: Sql, customerId: string, runId: string): Promise<Summary & { id: string; finishedAt: Date }> {
  const result = await sql.query<{ id: string; finished_at: Date | null; page_records: unknown }>(
    `SELECT id, finished_at, page_records
     FROM "ProcessingRun"
     WHERE id = $1::uuid AND customer_id = $2::uuid AND kind = 'rules'`,
    [runId, customerId],
  );
  const row = result.rows[0];
  if (row === undefined || row.finished_at === null) throw new ReportJobError("build");
  // A run saved before per-check outcomes were stored cannot say which checks ran. Nothing is assumed:
  // checks must run again.
  if (isRecord(row.page_records) && row.page_records.failed === false && row.page_records.outcomes === undefined) {
    throw new ReportJobError("results");
  }
  const summary = parseSummary(row.page_records);
  if (summary === null) throw new ReportJobError("build");
  if (summary.moneyPolicy !== MONEY_POLICY) throw new ReportJobError("money");
  return { ...summary, id: row.id, finishedAt: row.finished_at };
}

async function firmAt(sql: Sql, version: number): Promise<{
  id: string;
  version: number;
  firmName: string;
  cityState: string;
  replyTo: string;
  signerName: string;
  signerTitle: string;
}> {
  const result = await sql.query<{
    id: string;
    version: number;
    firm_name: string;
    city_state: string;
    reply_to: string;
    signer_name: string;
    signer_title: string;
  }>(
    `SELECT id, version, firm_name, city_state, reply_to, signer_name, signer_title
     FROM "FirmProfileVersion" WHERE version = $1::int`,
    [version],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ReportJobError("build");
  return {
    id: row.id,
    version: row.version,
    firmName: row.firm_name,
    cityState: row.city_state,
    replyTo: row.reply_to,
    signerName: row.signer_name,
    signerTitle: row.signer_title,
  };
}

async function configAt(sql: Sql, customerId: string, version: number): Promise<{ version: number; config: CustomerConfig }> {
  const result = await sql.query<{ version: number; config: unknown }>(
    `SELECT version, config FROM "CustomerConfigVersion" WHERE customer_id = $1::uuid AND version = $2::int`,
    [customerId, version],
  );
  const row = result.rows[0];
  if (row === undefined) throw new ReportJobError("build");
  const parsed = customerConfigSchema.safeParse(row.config);
  if (!parsed.success) throw new ReportJobError("build");
  return { version: row.version, config: parsed.data };
}

async function loadInvoices(sql: Sql, customerId: string): Promise<LoadedInvoice[]> {
  const headers = await sql.query<{
    id: string;
    invoice_number: string;
    billing_party: string;
    currency: string;
    sha256: string;
    invoice_date: string | null;
    storage_key: string | null;
    storage_version: string | null;
    party_id: string | null;
  }>(
    `SELECT i.id, i.invoice_number, i.billing_party, i.currency, d.sha256, i.invoice_date::text AS invoice_date, d.storage_key, d.storage_version,
            current_approval(i.customer_id, i.id)->>'party_id' AS party_id
     FROM "Invoice" i
     JOIN "Document" d ON d.id = i.document_id
     WHERE i.customer_id = $1::uuid
     ORDER BY i.invoice_number, i.id`,
    [customerId],
  );
  const elements = await sql.query<{ invoice_id: string; element_key: string; state: string; text: string | null; value: string | null }>(
    `SELECT invoice_id, element_key, state, text, value FROM "ElementValue" WHERE customer_id = $1::uuid`,
    [customerId],
  );
  const lines = await sql.query<{
    invoice_id: string;
    line_id: string;
    container: string;
    charge: string;
    charged_from: string;
    charged_to: string;
    days: number;
    rate: string;
    amount: string;
    amount_page: number | null;
  }>(
    `SELECT invoice_id, line_id, container, charge, charged_from::text AS charged_from, charged_to::text AS charged_to,
            days, rate::text AS rate, amount::text AS amount, amount_page
     FROM "ChargeLine" WHERE customer_id = $1::uuid AND retired = false
     ORDER BY invoice_id, line_id`,
    [customerId],
  );
  const elementsByInvoice = group(elements.rows, (row) => row.invoice_id);
  const linesByInvoice = group(lines.rows, (row) => row.invoice_id);
  return headers.rows.map((header) => {
    // The current approval's carrier only. An older approval is never read.
    const partyId = header.party_id;
    const stored = elementsByInvoice.get(header.id) ?? [];
    const chargeLines = linesByInvoice.get(header.id) ?? [];
    const container = chargeLines[0]?.container ?? textOf(stored, "container_number") ?? "";
    return {
      id: header.id,
      number: header.invoice_number,
      carrier: header.billing_party,
      container,
      billed: printedTotalOf(stored, header.currency),
      currency: header.currency,
      invoiceDate: isoOf(textOf(stored, "invoice_date")) ?? isoOf(header.invoice_date),
      partyId,
      storageKey: header.storage_key,
      storageVersion: header.storage_version,
      pdf: null,
      lines: chargeLines.map((line) => ({
        id: line.line_id,
        container: line.container,
        charge: line.charge,
        chargedFrom: line.charged_from.slice(0, 10),
        chargedTo: line.charged_to.slice(0, 10),
        days: line.days,
        rate: twoDecimals(line.rate),
        amount: twoDecimals(line.amount),
        page: line.amount_page,
      })),
    };
  });
}

async function loadFindings(sql: Sql, runId: string, invoices: readonly LoadedInvoice[]): Promise<(ReportFindingSource & { convention: string | null })[]> {
  const known = new Set(invoices.map((invoice) => invoice.id));
  const result = await sql.query<{
    invoice_id: string;
    rule: string;
    rule_set: string | null;
    citations: unknown;
    line_ids: unknown;
    expected: string;
    actual: string;
    amount: string;
    explain: string;
    convention: string | null;
    evidence: unknown;
    contract_version_id: string | null;
    free_time_basis: string | null;
    time_limit: string | null;
    day_amounts: unknown;
  }>(
    `SELECT invoice_id, rule, rule_set, citations, line_ids, expected, actual, disputable_amount::text AS amount, explain, convention, evidence, contract_version_id, free_time_basis, time_limit, day_amounts
     FROM "Finding"
     WHERE processing_run_id = $1::uuid
     ORDER BY invoice_id, rule, id`,
    [runId],
  );
  return result.rows.flatMap((row) => {
    if (!known.has(row.invoice_id)) return [];
    const finding: ReportFindingSource & { convention: string | null } = {
      invoiceId: row.invoice_id,
      rule: row.rule,
      citations: stringList(row.citations),
      lineIds: stringList(row.line_ids),
      expected: row.expected,
      actual: row.actual,
      amount: twoDecimals(row.amount),
      explain: row.explain,
      evidence: evidenceList(row.evidence),
      convention: row.convention,
      contractVersionId: row.contract_version_id,
      freeTimeBasis: row.free_time_basis === "contract" || row.free_time_basis === "printed" ? row.free_time_basis : null,
      timeLimit: row.time_limit,
      dayAmounts: dayAmountsFromStore(row.day_amounts),
    };
    const label = ruleSetOf(row.rule_set);
    if (label !== undefined) finding.ruleSet = label;
    return [finding];
  });
}

function ruleSetOf(value: string | null): string | undefined {
  if (value === null || value.trim() === "") return undefined;
  return isRuleSetId(value) ? ruleSetLabel(value) : value;
}

function toSource(invoice: LoadedInvoice): SourceInvoice {
  return {
    id: invoice.id,
    number: invoice.number,
    carrier: invoice.carrier,
    container: invoice.container,
    billed: invoice.billed,
    currency: invoice.currency,
    invoiceDate: invoice.invoiceDate,
    partyId: invoice.partyId,
    lines: invoice.lines,
    pdf: invoice.pdf,
  };
}

function conventionOf(
  summary: Summary,
  convention: "day0" | "day1",
  findings: readonly (ReportFindingSource & { convention: string | null })[],
  invoices: ReadonlyMap<string, LoadedInvoice>,
  labels: ReadonlyMap<string, string>,
): Convention {
  return {
    total: summary.total[convention],
    invoices: summary.invoices[convention].flatMap((row) => {
      const invoice = invoices.get(row.invoice_id);
      if (invoice === undefined) return [];
      return [{
        invoiceId: invoice.id,
        disputable: row.disputable,
        currency: invoice.currency,
        doNotPursue: row.do_not_pursue,
        supersededBy: row.superseded_by,
        held: row.hold.map((reason) => heldReason(reason, invoice.currency, labels)),
      }];
    }),
    findings: findings.flatMap((finding) => {
      const { convention: chosen, ...rest } = finding;
      return chosen === convention ? [rest] : [];
    }),
    outcomes: outcomesOf(summary, convention, invoices),
  };
}

/** The report's outcomes for a stored rules run summary, as the report job reads them. Null when the summary is refused. */
export function runOutcomes(
  pageRecords: unknown,
  convention: "day0" | "day1",
  invoices: readonly { id: string }[],
): ReportOutcome[] | null {
  const summary = parseSummary(pageRecords);
  if (summary === null) return null;
  return outcomesOf(summary, convention, new Map(invoices.map((invoice) => [invoice.id, invoice])));
}

/** The run's stored R1–R5 outcomes for one count, by invoice id. */
function outcomesOf(summary: Summary, convention: "day0" | "day1", invoices: ReadonlyMap<string, { id: string }>): ReportOutcome[] {
  return summary.outcomes[convention].flatMap((row) => {
    const invoice = invoices.get(row.invoice_id);
    if (invoice === undefined) return [];
    return [{
      invoiceId: invoice.id,
      rule: row.rule,
      outcome: row.outcome,
      ...(row.missing === undefined ? {} : { missing: row.missing }),
      ...(row.basis === undefined ? {} : { basis: row.basis }),
      ...(row.printed === undefined ? {} : { printed: row.printed }),
    }];
  });
}

async function versionRatesOf(
  sql: Sql,
  findings: readonly { contractVersionId?: string | null }[],
): Promise<{ versionId: string; bands: RateBand[] }[]> {
  const ids = [...new Set(findings.flatMap((finding) => (typeof finding.contractVersionId === "string" ? [finding.contractVersionId] : [])))];
  if (ids.length === 0) return [];
  const rows = await sql.query<{ version_id: string; from_day: number; to_day: number | null; per_day: string }>(
    `SELECT version_id, from_day, to_day, per_day::text AS per_day
     FROM "ContractTerm"
     WHERE version_id = ANY($1::uuid[]) AND term_type = 'rate' AND charge = 'demurrage'
     ORDER BY version_id, from_day`,
    [ids],
  );
  const byVersion = new Map<string, RateBand[]>();
  for (const id of ids) byVersion.set(id, []);
  for (const row of rows.rows) {
    const band: RateBand = { fromDay: row.from_day, perDay: row.per_day };
    if (row.to_day !== null) band.toDay = row.to_day;
    byVersion.get(row.version_id)?.push(band);
  }
  return [...byVersion.entries()].map(([versionId, bands]) => ({ versionId, bands }));
}

function ratesOf(config: CustomerConfig): { partyId: string; bands: RateBand[] }[] {
  return (config.contract_terms ?? []).map((term) => ({
    partyId: term.billing_party,
    bands: term.rates
      .filter((rate) => rate.charge === "demurrage")
      .map((rate) => {
        const band: RateBand = { fromDay: rate.from_day, perDay: rate.per_day };
        if (rate.to_day !== undefined) band.toDay = rate.to_day;
        return band;
      }),
  }));
}

function feePercent(fee: string): string {
  if (/^1(?:\.0+)?$/.test(fee)) return "100%";
  const fraction = fee.split(".")[1] ?? "";
  const padded = `${fraction}00`;
  const head = padded.slice(0, 2);
  const tail = padded.slice(2).replace(/0+$/, "");
  const whole = head.replace(/^0+/, "") || "0";
  return tail === "" ? `${whole}%` : `${whole}.${tail}%`;
}

function parseSummary(value: unknown): Summary | null {
  if (!isRecord(value) || value.failed !== false) return null;
  if (!Array.isArray(value.invoice_ids)) return null;
  const settingsVersion = typeof value.settings_version === "number" ? value.settings_version : null;
  if (!value.invoice_ids.every((id) => typeof id === "string")) return null;
  if (!isRecord(value.total_disputable) || !isRecord(value.invoices)) return null;
  const day0 = parseTotals(value.total_disputable.day0);
  const day1 = parseTotals(value.total_disputable.day1);
  const invoices0 = parseAmounts(value.invoices.day0);
  const invoices1 = parseAmounts(value.invoices.day1);
  if (day0 === null || day1 === null || invoices0 === null || invoices1 === null) return null;
  if (!isRecord(value.outcomes)) return null;
  const outcomes0 = parseOutcomes(value.outcomes.day0);
  const outcomes1 = parseOutcomes(value.outcomes.day1);
  if (outcomes0 === null || outcomes1 === null) return null;
  return {
    outcomes: { day0: outcomes0, day1: outcomes1 },
    settingsVersion,
    invoice_ids: value.invoice_ids,
    total: { day0, day1 },
    invoices: { day0: invoices0, day1: invoices1 },
    timeLimitPolicy: typeof value.time_limit_policy === "string" ? value.time_limit_policy : null,
    moneyPolicy: typeof value.money_policy === "string" ? value.money_policy : null,
  };
}

function parseTotals(value: unknown): { currency: string; amount: string }[] | null {
  if (!Array.isArray(value)) return null;
  const totals: { currency: string; amount: string }[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.currency !== "string" || typeof item.amount !== "string") return null;
    totals.push({ currency: item.currency, amount: item.amount });
  }
  return totals;
}

function parseOutcomes(value: unknown): OutcomeRow[] | null {
  if (!Array.isArray(value)) return null;
  const rows: OutcomeRow[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.invoice_id !== "string" || typeof item.rule !== "string") return null;
    const outcome = OUTCOMES.find((known) => known === item.outcome);
    if (outcome === undefined) return null;
    if (item.missing !== undefined && typeof item.missing !== "string") return null;
    if (item.printed !== undefined && typeof item.printed !== "string") return null;
    if (item.basis !== undefined && item.basis !== "contract" && item.basis !== "printed") return null;
    rows.push({
      invoice_id: item.invoice_id,
      rule: item.rule,
      outcome,
      ...(typeof item.missing === "string" ? { missing: item.missing } : {}),
      ...(item.basis === "contract" || item.basis === "printed" ? { basis: item.basis } : {}),
      ...(typeof item.printed === "string" ? { printed: item.printed } : {}),
    });
  }
  return rows;
}

function parseAmounts(value: unknown): AmountRow[] | null {
  if (!Array.isArray(value)) return null;
  const rows: AmountRow[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.invoice_id !== "string" || typeof item.disputable !== "string") return null;
    if (typeof item.do_not_pursue !== "boolean" || typeof item.superseded_by !== "string") return null;
    const hold = holdOf(item.hold);
    if (hold === null) return null;
    rows.push({
      invoice_id: item.invoice_id,
      disputable: item.disputable,
      do_not_pursue: item.do_not_pursue,
      superseded_by: item.superseded_by,
      hold,
    });
  }
  return rows;
}

/** A run must say for every invoice whether it is held. Null when it does not. */
function holdOf(value: unknown): readonly unknown[] | null {
  if (value === null) return [];
  return isRecord(value) && Array.isArray(value.reasons) && value.reasons.length > 0 ? value.reasons : null;
}

/** The reason in words. One this worker does not know still reads as held. */
function heldReason(value: unknown, currency: string, labels: ReadonlyMap<string, string>): string {
  if (isRecord(value)) {
    const { code, total, lines, invoice_ids: ids } = value;
    // The run stores the other invoices' printed numbers and their ids in the same order. The id gives the report's name for it.
    const invoices = Array.isArray(value.invoices)
      ? value.invoices.map((number: unknown, at): unknown => {
          const id: unknown = Array.isArray(ids) ? ids[at] : undefined;
          return (typeof id === "string" ? labels.get(id) : undefined) ?? number;
        })
      : value.invoices;
    if ((code === "overlap_amount" || code === "overlap_same_date") && Array.isArray(invoices)) return holdText({ code, invoices: stringList(invoices) }, currency);
    if (code === "short_total" && typeof total === "string" && typeof lines === "string") return holdText({ code, total, lines }, currency);
    if (code === "day_records") return holdText({ code }, currency);
  }
  return "The amount can't be proven from the checks.";
}

function group<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const list = map.get(id) ?? [];
    list.push(row);
    map.set(id, list);
  }
  return map;
}

function textOf(rows: readonly { element_key: string; text: string | null; value: string | null }[], key: string): string | null {
  const row = rows.find((item) => item.element_key === key);
  if (row === undefined) return null;
  return row.value ?? row.text;
}

/** The printed total as the checks read it, or null when there is none to read. An unknown total is never 0.00. */
function printedTotalOf(rows: readonly { element_key: string; state: string; text: string | null; value: string | null }[], currency: string): string | null {
  const row = rows.find((item) => item.element_key === "total_due");
  if (row === undefined || row.state !== "present" || row.text === null) return null;
  const total = classifyPrintedTotal({
    currency,
    lines: [],
    elements: { total_due: { state: "present", text: row.text, ...(row.value === null ? {} : { value: row.value }), page: 1 } },
  });
  return total.kind === "valid" ? total.amount.toFixed(2) : null;
}

function isoOf(value: string | null): string | null {
  if (value === null) return null;
  return ISO.test(value) ? value : null;
}

function twoDecimals(value: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (match?.[2] === undefined) return value;
  const frac = (match[3] ?? "00").slice(0, 2).padEnd(2, "0");
  return `${match[1] ?? ""}${match[2]}.${frac}`;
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
