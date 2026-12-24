import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { customerConfigSchema, MONEY_POLICY, RUN_CHECKS_FOR_MONEY, RUN_CHECKS_FOR_RESULTS, type CustomerConfig } from "dd-core";
import { readLatestFirm, type FirmProfile } from "../firm";
import { uploadConfig, webS3 } from "../intake/aws";
import { isUuid } from "../intake/limits";
import { withReviewDb, type ReviewSql } from "../review-data";
import { exportRefusal, type ExportGate } from "./gate";

export type ReportStore = {
  get(key: string): Promise<Uint8Array | null>;
};

export type EnqueueResult = { ok: true } | { ok: false; reason: string };

export type ExportPhase = "blocked" | "ready" | "generating" | "failed";

export type ExportView = {
  phase: ExportPhase;
  reason: string | null;
  latest: { id: string; number: string } | null;
};

/** The worker's and the database's sentence for a sample audit report past day 16. */
export const SAMPLE_REPORT_CLOSED = "A sample audit report can only be built in the first 16 days.";

/** The worker's sentence when the firm profile's reply-to is a reserved placeholder address. */
export const FIRM_PLACEHOLDER = "Set a real reply-to email on the Firm page, then build the report again.";

const FAILURES = new Set([
  "The report could not be built.",
  "The report could not be stored.",
  "This report is too large to build at once.",
  "An invoice was approved, set aside or replaced after the export was queued. Export again.",
  RUN_CHECKS_FOR_MONEY,
  RUN_CHECKS_FOR_RESULTS,
  SAMPLE_REPORT_CLOSED,
  FIRM_PLACEHOLDER,
]);

/** The worker's key for a report file. A sample audit prospect's report is under samples/reports/. */
export function reportObjectKey(customerId: string, exportId: string, ext: "pdf" | "csv", sample = false): string {
  return `${sample ? "samples/reports" : "reports"}/${customerId}/${exportId}.${ext}`;
}

export function isReportObjectKey(customerId: string, key: string, sample = false): boolean {
  const prefix = `${sample ? "samples/reports" : "reports"}/${customerId}/`;
  return key.startsWith(prefix) && !key.includes("..") && key.length > prefix.length;
}

export function knownFailure(reason: unknown): string {
  return typeof reason === "string" && FAILURES.has(reason) ? reason : "The report could not be built.";
}

export function s3ReportStore(): ReportStore | null {
  const config = uploadConfig();
  if (config === null) return null;
  return objectStore(webS3(), config.bucket);
}

export function objectStore(client: S3Client, bucket: string): ReportStore {
  return {
    async get(key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (out.Body === undefined || out.Body === null || typeof out.Body.transformToByteArray !== "function") return null;
        return out.Body.transformToByteArray();
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
  };
}

export async function exportStatus(customerId: string): Promise<ExportView> {
  const view = await withReviewDb((sql) => readExportView(sql, customerId));
  return view ?? { phase: "blocked", reason: "The database is not configured.", latest: null };
}

export async function readExportView(sql: ReviewSql, customerId: string): Promise<ExportView> {
  const customer = await sql.query<{ display_name: string }>(`SELECT display_name FROM "Customer" WHERE id = $1::uuid`, [customerId]);
  const latest = await latestExport(sql, customerId);
  if (customer.rows[0] === undefined) return { phase: "blocked", reason: "This customer was not found.", latest };
  const job = await latestReportJob(sql, customerId);
  if (job !== null && job.finishedAt === null) return { phase: "generating", reason: null, latest };
  const loaded = await loadGate(sql, customerId);
  if (loaded.kind === "missing") return { phase: "blocked", reason: "This customer was not found.", latest };
  const reason = exportRefusal(loaded.gate) ?? (await sampleWindowRefusal(sql, customerId));
  if (reason !== null) return { phase: "blocked", reason, latest };
  if (job?.failed === true) return { phase: "failed", reason: job.reason, latest };
  return { phase: "ready", reason: null, latest };
}

export async function enqueueReport(sql: ReviewSql, input: { customerId: string; actor: string }): Promise<EnqueueResult> {
  if (!isUuid(input.customerId)) return { ok: false, reason: "This customer was not found." };
  if (input.actor.trim() === "" || input.actor.length > 200) return { ok: false, reason: "The report could not be built." };
  await sql.query("BEGIN");
  try {
    const customer = await sql.query<{ display_name: string }>(
      `SELECT display_name FROM "Customer" WHERE id = $1::uuid FOR UPDATE`,
      [input.customerId],
    );
    if (customer.rows[0] === undefined) {
      await sql.query("ROLLBACK");
      return { ok: false, reason: "This customer was not found." };
    }
    const loaded = await loadGate(sql, input.customerId);
    if (loaded.kind === "missing") {
      await sql.query("ROLLBACK");
      return { ok: false, reason: "This customer was not found." };
    }
    if (loaded.kind === "blocked") {
      await sql.query("ROLLBACK");
      return { ok: false, reason: exportRefusal(loaded.gate) ?? "The report could not be built." };
    }
    // Under the customer lock taken above. The run insert checks it again (prospect_report_run_refused).
    const closed = await sampleWindowRefusal(sql, input.customerId);
    if (closed !== null) {
      await sql.query("ROLLBACK");
      return { ok: false, reason: closed };
    }
    const open = await sql.query<{ id: string }>(
      `SELECT id FROM "ProcessingRun"
       WHERE customer_id = $1::uuid AND kind = 'report' AND finished_at IS NULL
       LIMIT 1`,
      [input.customerId],
    );
    if (open.rows[0] !== undefined) {
      await sql.query("COMMIT");
      return { ok: true };
    }
    // Coverage decision: a report covers the scope captured here, when it is queued. The scope is the
    // approvals, set-aside decisions and replacements, read under the customer lock; the run's
    // started_at (this transaction's time) is the queue time the report prints as "approved as of".
    // The worker compares the scope again under the same lock and refuses the build if it changed.
    // Uploads and unapproved invoices that arrive after this point are not in the scope and do not
    // block the build; they go in a later report.
    await sql.query(
      `INSERT INTO "ProcessingRun" (customer_id, kind, page_records)
       VALUES ($1::uuid, 'report', jsonb_build_object(
         'rules_run_id', $2::text, 'firm_profile_version', $3::int, 'actor', $4::text, 'scope', report_scope($1::uuid)))`,
      [input.customerId, loaded.runId, loaded.firmVersion, input.actor],
    );
    await sql.query("COMMIT");
    return { ok: true };
  } catch (error) {
    await sql.query("ROLLBACK");
    throw error;
  }
}

export async function openReport(sql: ReviewSql, store: ReportStore, customerId: string, exportId: string, ext: "pdf" | "csv"): Promise<{ bytes: Uint8Array; filename: string; contentType: string } | null> {
  if (!isUuid(customerId) || !isUuid(exportId)) return null;
  // An expired sample audit's report is never read again. The key comes from report_export_file, the one reader of
  // a report's stored key: after a conversion it is where the file was moved, or NULL when the sample report file
  // had already expired. A converted report still waiting under samples/converting/ is not served until it is moved.
  const result = await sql.query<{ report_number: string; file_key: string | null; kind: string; expired: boolean | null }>(
    `SELECT e.report_number, report_export_file(e.id, $3) AS file_key, c.kind, sample_prospect_state(c.id) = 'expired' AS expired
     FROM "ReportExport" e JOIN "Customer" c ON c.id = e.customer_id
     WHERE e.id = $1::uuid AND e.customer_id = $2::uuid`,
    [exportId, customerId, ext],
  );
  const row = result.rows[0];
  if (row === undefined || row.expired !== false || row.file_key === null) return null;
  const sample = row.kind === "prospect";
  const key = row.file_key;
  const expected = reportObjectKey(customerId, exportId, ext, sample);
  if (key !== expected || !isReportObjectKey(customerId, key, sample)) return null;
  const bytes = await store.get(key);
  if (bytes === null) return null;
  return {
    bytes,
    filename: `${row.report_number}.${ext}`,
    contentType: ext === "pdf" ? "application/pdf" : "text/csv; charset=utf-8",
  };
}

/** Null unless this is a sample audit prospect past its report window (day 16, or expired). */
async function sampleWindowRefusal(sql: ReviewSql, customerId: string): Promise<string | null> {
  const result = await sql.query<{ allowed: boolean | null }>(`SELECT sample_report_allowed($1::uuid) AS allowed`, [customerId]);
  return result.rows[0]?.allowed === true ? null : SAMPLE_REPORT_CLOSED;
}

type Loaded =
  | { kind: "missing" }
  | { kind: "blocked"; gate: ExportGate }
  | { kind: "ready"; gate: ExportGate; runId: string; firmVersion: number };

async function loadGate(sql: ReviewSql, customerId: string): Promise<Loaded> {
  const customer = await sql.query<{ display_name: string }>(`SELECT display_name FROM "Customer" WHERE id = $1::uuid`, [customerId]);
  if (customer.rows[0] === undefined) return { kind: "missing" };
  const firm = await readLatestFirm(sql);
  const settings = await currentConfig(sql, customerId);
  const run = await latestRulesRun(sql, customerId);
  const invoices = await loadInvoices(sql, customerId);
  const pending = await pendingFiles(sql, customerId);
  const gate = gateOf({ firm, settings, run, invoices, pending });
  if (exportRefusal(gate) !== null || firm === null || settings === null || run === null || run.summary === null) {
    return { kind: "blocked", gate };
  }
  return { kind: "ready", gate, runId: run.id, firmVersion: firm.version };
}

function gateOf(input: {
  firm: FirmProfile | null;
  settings: { version: number } | null;
  run: RulesRun | null;
  invoices: readonly { id: string; state: string }[];
  pending: PendingFiles;
}): ExportGate {
  const inScope = input.invoices.filter((invoice) => invoice.state !== "replaced");
  const recorded = input.run?.summary !== null && input.run?.summary !== undefined;
  return {
    firmReady: input.firm !== null,
    hasSettings: input.settings !== null,
    checks: input.run === null ? "missing" : input.run.state,
    recorded: input.run?.state === "ok" && recorded,
    checksCurrent: input.run?.state === "ok" && recorded && input.run.fresh,
    moneyCurrent: input.run?.state === "ok" && input.run.moneyPolicy === MONEY_POLICY,
    resultsRecorded: input.run?.state === "ok" && input.run.results,
    invoiceCount: inScope.length,
    approved: inScope.filter((invoice) => invoice.state === "approved").length,
    // Anything not approved and not set aside blocks, including an unknown state.
    unapproved: inScope.filter((invoice) => invoice.state !== "approved" && invoice.state !== "set_aside").length,
    setAside: inScope.filter((invoice) => invoice.state === "set_aside").length,
    pendingFiles: { reading: input.pending.reading, manual: input.pending.manual, failed: input.pending.failed },
    notAuditedFiles: input.pending.notAudited,
  };
}

async function latestExport(sql: ReviewSql, customerId: string): Promise<{ id: string; number: string } | null> {
  const result = await sql.query<{ id: string; report_number: string }>(
    `SELECT id, report_number FROM "ReportExport" WHERE customer_id = $1::uuid ORDER BY created_at DESC, sequence DESC LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return { id: row.id, number: row.report_number };
}

type ReportJob = { finishedAt: Date | null; failed: boolean; reason: string };

async function latestReportJob(sql: ReviewSql, customerId: string): Promise<ReportJob | null> {
  const result = await sql.query<{ finished_at: Date | null; page_records: unknown }>(
    `SELECT finished_at, page_records
     FROM "ProcessingRun"
     WHERE customer_id = $1::uuid AND kind = 'report'
     ORDER BY started_at DESC, id DESC
     LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const failed = isRecord(row.page_records) && row.page_records.failed === true;
  return {
    finishedAt: row.finished_at,
    failed,
    reason: knownFailure(isRecord(row.page_records) ? row.page_records.reason : null),
  };
}

type RulesRun = {
  id: string;
  finishedAt: Date;
  state: "running" | "failed" | "ok";
  summary: Summary | null;
  moneyPolicy: string | null;
  /** True when the run stored each check's outcome per invoice. An older run did not. */
  results: boolean;
  fresh: boolean;
};

type Summary = {
  settingsVersion: number;
  invoice_ids: string[];
  total: { day0: { currency: string; amount: string }[]; day1: { currency: string; amount: string }[] };
  invoices: { day0: AmountRow[]; day1: AmountRow[] };
};

type AmountRow = { invoice_id: string; disputable: string; do_not_pursue: boolean; superseded_by: string };

async function latestRulesRun(sql: ReviewSql, customerId: string): Promise<RulesRun | null> {
  const result = await sql.query<{ id: string; finished_at: Date; page_records: unknown; fresh: boolean }>(
    `SELECT id, finished_at, page_records, rules_run_is_fresh(customer_id, id) AS fresh
     FROM "ProcessingRun"
     WHERE customer_id = $1::uuid AND kind = 'rules' AND finished_at IS NOT NULL
     ORDER BY finished_at DESC, id DESC
     LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const moneyPolicy = isRecord(row.page_records) && typeof row.page_records.money_policy === "string" ? row.page_records.money_policy : null;
  if (isRecord(row.page_records) && row.page_records.failed === true) {
    return { id: row.id, finishedAt: row.finished_at, state: "failed", summary: null, moneyPolicy, results: false, fresh: false };
  }
  return {
    id: row.id,
    finishedAt: row.finished_at,
    state: "ok",
    summary: parseSummary(row.page_records),
    moneyPolicy,
    results: hasOutcomes(row.page_records),
    fresh: row.fresh === true,
  };
}

async function currentConfig(sql: ReviewSql, customerId: string): Promise<{ version: number; config: CustomerConfig } | null> {
  const result = await sql.query<{ version: number; config: unknown }>(
    `SELECT version, config FROM "CustomerConfigVersion" WHERE customer_id = $1::uuid ORDER BY version DESC LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const parsed = customerConfigSchema.safeParse(row.config);
  if (!parsed.success) return null;
  return { version: row.version, config: parsed.data };
}

/** Each invoice's export state from invoice_export_state(): approved, set_aside, replaced or blocks. */
async function loadInvoices(sql: ReviewSql, customerId: string): Promise<{ id: string; state: string }[]> {
  const headers = await sql.query<{ id: string; state: string | null }>(
    `SELECT i.id, invoice_export_state(i.customer_id, i.id) AS state
     FROM "Invoice" i
     WHERE i.customer_id = $1::uuid
     ORDER BY i.invoice_number, i.id`,
    [customerId],
  );
  return headers.rows.map((header) => ({ id: header.id, state: header.state ?? "blocks" }));
}

type PendingFiles = { reading: number; manual: number; failed: number; notAudited: number };

/**
 * Stored files with no invoice, by where their read stands (file_read_state, the database's twin of readStatus).
 * A file staff closed is not pending: replaced is left out of the report, not audited is listed in it.
 */
async function pendingFiles(sql: ReviewSql, customerId: string): Promise<PendingFiles> {
  const result = await sql.query<{ state: string; n: number }>(
    `SELECT CASE WHEN fc.outcome IS NOT NULL THEN fc.outcome ELSE file_read_state(d.id) END AS state, count(*)::int AS n
     FROM "Document" d
     LEFT JOIN "FileClosure" fc ON fc.document_id = d.id AND fc.undone_at IS NULL
     WHERE d.customer_id = $1::uuid
       AND NOT EXISTS (SELECT 1 FROM "Invoice" i WHERE i.document_id = d.id)
     GROUP BY 1`,
    [customerId],
  );
  const counts: PendingFiles = { reading: 0, manual: 0, failed: 0, notAudited: 0 };
  for (const row of result.rows) {
    if (row.state === "manual") counts.manual += row.n;
    else if (row.state === "failed") counts.failed += row.n;
    else if (row.state === "not_audited") counts.notAudited += row.n;
    else if (row.state !== "replaced") counts.reading += row.n;
  }
  return counts;
}

/** Whether a rules run stored each check's outcome per invoice, for both counts. */
function hasOutcomes(value: unknown): boolean {
  return isRecord(value) && isRecord(value.outcomes) && Array.isArray(value.outcomes.day0) && Array.isArray(value.outcomes.day1);
}

function parseSummary(value: unknown): Summary | null {
  if (!isRecord(value) || value.failed !== false) return null;
  if (typeof value.settings_version !== "number" || !Array.isArray(value.invoice_ids)) return null;
  if (!value.invoice_ids.every((id) => typeof id === "string")) return null;
  if (!isRecord(value.total_disputable) || !isRecord(value.invoices)) return null;
  const day0 = parseTotals(value.total_disputable.day0);
  const day1 = parseTotals(value.total_disputable.day1);
  const invoices0 = parseAmounts(value.invoices.day0);
  const invoices1 = parseAmounts(value.invoices.day1);
  if (day0 === null || day1 === null || invoices0 === null || invoices1 === null) return null;
  return {
    settingsVersion: value.settings_version,
    invoice_ids: value.invoice_ids,
    total: { day0, day1 },
    invoices: { day0: invoices0, day1: invoices1 },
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

function parseAmounts(value: unknown): AmountRow[] | null {
  if (!Array.isArray(value)) return null;
  const rows: AmountRow[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.invoice_id !== "string" || typeof item.disputable !== "string") return null;
    if (typeof item.do_not_pursue !== "boolean" || typeof item.superseded_by !== "string") return null;
    rows.push({
      invoice_id: item.invoice_id,
      disputable: item.disputable,
      do_not_pursue: item.do_not_pursue,
      superseded_by: item.superseded_by,
    });
  }
  return rows;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return record.name === "NotFound" || record.name === "NoSuchKey" || record.$metadata?.httpStatusCode === 404;
}

/**
 * A report already built from the latest finished rules run and the current settings version, or null.
 * The customer page warns before building another one. A report whose settings version was not recorded
 * never matches. Read only: the export gate and the database guards are unchanged.
 */
export async function readSameRunExport(sql: ReviewSql, customerId: string): Promise<{ number: string; settingsVersion: number } | null> {
  if (!isUuid(customerId)) return null;
  const result = await sql.query<{ report_number: string; settings_version: number }>(
    `WITH latest AS (
       SELECT id FROM "ProcessingRun"
       WHERE customer_id = $1::uuid AND kind = 'rules' AND finished_at IS NOT NULL
       ORDER BY finished_at DESC, id DESC
       LIMIT 1
     ), current_settings AS (
       SELECT version FROM "CustomerConfigVersion"
       WHERE customer_id = $1::uuid
       ORDER BY version DESC
       LIMIT 1
     )
     SELECT re.report_number, re.settings_version
     FROM "ReportExport" re
     JOIN "ProcessingRun" named ON named.id = re.processing_run_id AND named.customer_id = re.customer_id
     JOIN latest ON latest.id::text = CASE named.kind
                                        WHEN 'rules' THEN named.id::text
                                        WHEN 'report' THEN named.page_records->>'rules_run_id'
                                      END
     JOIN current_settings ON current_settings.version = re.settings_version
     WHERE re.customer_id = $1::uuid
     ORDER BY re.created_at DESC, re.sequence DESC
     LIMIT 1`,
    [customerId],
  );
  const row = result.rows[0];
  return row === undefined ? null : { number: row.report_number, settingsVersion: row.settings_version };
}
