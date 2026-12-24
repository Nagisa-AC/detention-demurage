import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ClaimedReport } from "../queue.js";
import { renderReport, sha256 } from "./assemble.js";
import { nextSequence, parseReportRequest, prepareReport, reportObjectKey, REPORT_PDF_BYTE_CAP, type ReportRequest, type Sql } from "./load.js";
import { buildReport, issuedYear, reportNumber } from "./model.js";
import { LeaseLost, REPORT_FAILURES, ReportJobError, type ReportFailure } from "./reasons.js";
import { REPORT_SERIES } from "./wording.js";

export async function runReport(input: {
  pool: Pool;
  claimed: ClaimedReport;
  download: (key: string, version: string | null) => Promise<Uint8Array>;
  put: (key: string, body: Uint8Array, contentType: string) => Promise<void>;
  maxPdfBytes?: number;
}): Promise<"finished" | "retry"> {
  try {
    await finishReport(input);
    return "finished";
  } catch (error) {
    if (error instanceof LeaseLost) return "finished";
    const reason = failureOf(error);
    const permanent = reason !== "store" || input.claimed.attempts >= 3;
    if (!permanent) {
      await releaseLease(input.pool, input.claimed);
      return "retry";
    }
    try {
      await failReport(input.pool, input.claimed, reason);
    } catch (failed) {
      // A sample audit that expired while its report was building: the database refuses every write for it,
      // this one too. Nothing is stored and the run is not claimed again (the queue skips an expired prospect).
      if (sqlState(failed) === "55000") return "finished";
      throw failed;
    }
    return "finished";
  }
}

async function finishReport(input: {
  pool: Pool;
  claimed: ClaimedReport;
  download: (key: string, version: string | null) => Promise<Uint8Array>;
  put: (key: string, body: Uint8Array, contentType: string) => Promise<void>;
  maxPdfBytes?: number;
}): Promise<void> {
  const request = await readRequest(input.pool, input.claimed);
  // A sample audit prospect's report is built only in its first 16 days: nothing is downloaded after that.
  await assertReportAllowed(input.pool, input.claimed.customerId);
  const prepared = await prepareReport(
    input.pool,
    input.claimed.customerId,
    request,
    input.download,
    input.maxPdfBytes ?? REPORT_PDF_BYTE_CAP,
  );
  const client = await input.pool.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query(`SELECT assert_fresh_rules_run($1::uuid, $2::uuid, $3, NULL)`, [
        input.claimed.customerId,
        request.rulesRunId,
        "Checks have not run on every approved invoice. Run checks again.",
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("authorizing an amount")) throw new ReportJobError("money");
      throw new ReportJobError("stale");
    }
    // Coverage decision: a report covers the scope captured when it was queued (export.ts). Under the
    // customer lock assert_fresh_rules_run took, the approvals, set-aside decisions and replacements
    // must still be exactly that scope, or the build is refused. A new upload or a new unapproved
    // invoice is not in the scope, so it does not refuse the build; the report states its queue time
    // and that later invoices will be in a later report.
    const scope = await client.query<{ same: boolean }>(`SELECT report_scope($1::uuid) = $2::jsonb AS same`, [
      input.claimed.customerId,
      JSON.stringify(request.scope ?? null),
    ]);
    if (request.scope === undefined || request.scope === null || scope.rows[0]?.same !== true) throw new ReportJobError("changed");
    const locked = await client.query<{ page_records: unknown }>(
      `SELECT page_records FROM "ProcessingRun"
       WHERE id = $1::uuid AND lease_token = $2::uuid AND kind = 'report' AND finished_at IS NULL
       FOR UPDATE`,
      [input.claimed.id, input.claimed.leaseToken],
    );
    const row = locked.rows[0];
    const current = row === undefined ? null : parseReportRequest(row.page_records);
    if (current === null || current.rulesRunId !== request.rulesRunId || current.firmVersion !== request.firmVersion || current.actor !== request.actor) {
      throw new LeaseLost();
    }
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`dd-report-${REPORT_SERIES}`]);
    // Again just before anything is stored: a run claimed before day 16 and written after it stores nothing.
    // The ReportExport insert checks it a last time on the database's clock.
    await assertReportAllowed(client, input.claimed.customerId);
    const year = issuedYear(prepared.finishedAt);
    const sequence = await nextSequence(client, year);
    const number = reportNumber(year, sequence);
    const model = buildReport({ ...prepared.build, reportNumber: number });
    const pdf = await renderReport(model);
    const csv = new TextEncoder().encode(model.csv);
    const pdfSha = sha256(pdf);
    const csvSha = sha256(csv);
    const id = randomUUID();
    const pdfKey = reportObjectKey(input.claimed.customerId, id, "pdf", prepared.sample);
    const csvKey = reportObjectKey(input.claimed.customerId, id, "csv", prepared.sample);
    try {
      await input.put(pdfKey, pdf, "application/pdf");
      await input.put(csvKey, csv, "text/csv; charset=utf-8");
    } catch {
      throw new ReportJobError("store");
    }
    await client.query(
      `INSERT INTO "ReportExport" (
         id, customer_id, processing_run_id, firm_profile_id, report_number, series, year, sequence,
         settings_version, firm_version, convention, pdf_sha256, csv_sha256, pdf_key, csv_key, created_by, not_audited
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7::int, $8::int,
         $9::int, $10::int, $11, $12, $13, $14, $15, $16, $17::jsonb
       )`,
      [
        id,
        input.claimed.customerId,
        prepared.runId,
        prepared.firmId,
        number,
        REPORT_SERIES,
        year,
        sequence,
        prepared.settingsVersion,
        prepared.firmVersion,
        model.convention,
        pdfSha,
        csvSha,
        pdfKey,
        csvKey,
        request.actor,
        // The issued report's exact Not audited list: set-aside invoices and files closed as not audited. The
        // customer's reason only; a closure's staff note is never recorded here.
        JSON.stringify(
          prepared.notAudited.map((item) =>
            item.kind === "invoice"
              ? { invoice_id: item.invoiceId, set_aside_id: item.decisionId, invoice_number: item.invoiceNumber, reason: item.reason }
              : { document_id: item.documentId, closure_id: item.closureId, file_name: item.fileName, reason: item.reason },
          ),
        ),
      ],
    );
    await client.query(
      `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
       VALUES ($1::uuid, $2, 'report_exported', $3::jsonb)`,
      [
        input.claimed.customerId,
        request.actor,
        JSON.stringify({
          run_id: prepared.runId,
          settings_version: prepared.settingsVersion,
          firm_profile_version: prepared.firmVersion,
          convention: model.convention,
          pdf_sha256: pdfSha,
          csv_sha256: csvSha,
          report_number: number,
          not_audited: prepared.notAudited.map((item) => (item.kind === "invoice" ? item.invoiceId : item.documentId)),
        }),
      ],
    );
    const finished = await client.query(
      `UPDATE "ProcessingRun"
       SET finished_at = now(),
           lease_token = NULL,
           leased_at = NULL,
           page_records = $3::jsonb
       WHERE id = $1::uuid AND lease_token = $2::uuid`,
      [
        input.claimed.id,
        input.claimed.leaseToken,
        JSON.stringify({
          rules_run_id: request.rulesRunId,
          firm_profile_version: request.firmVersion,
          actor: request.actor,
          failed: false,
          export_id: id,
        }),
      ],
    );
    if ((finished.rowCount ?? 0) === 0) throw new LeaseLost();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function assertReportAllowed(sql: Sql, customerId: string): Promise<void> {
  const allowed = await sql.query<{ allowed: boolean | null }>(`SELECT sample_report_allowed($1::uuid) AS allowed`, [customerId]);
  if (allowed.rows[0]?.allowed !== true) throw new ReportJobError("closed");
}

async function readRequest(pool: Pool, claimed: ClaimedReport): Promise<ReportRequest> {
  const result = await pool.query<{ page_records: unknown; started_at: Date | null }>(
    `SELECT page_records, started_at FROM "ProcessingRun" WHERE id = $1::uuid AND lease_token = $2::uuid AND kind = 'report'`,
    [claimed.id, claimed.leaseToken],
  );
  const request = parseReportRequest(result.rows[0]?.page_records);
  const queuedAt = result.rows[0]?.started_at;
  if (request === null || !(queuedAt instanceof Date)) throw new ReportJobError("build");
  return { ...request, queuedAt };
}

async function releaseLease(pool: Pool, claimed: ClaimedReport): Promise<void> {
  await pool.query(
    `UPDATE "ProcessingRun"
     SET lease_token = NULL, leased_at = NULL
     WHERE id = $1::uuid AND lease_token = $2::uuid AND finished_at IS NULL`,
    [claimed.id, claimed.leaseToken],
  );
}

async function failReport(pool: Pool, claimed: ClaimedReport, reason: ReportFailure): Promise<void> {
  const current = await pool.query<{ page_records: unknown }>(
    `SELECT page_records FROM "ProcessingRun" WHERE id = $1::uuid AND lease_token = $2::uuid`,
    [claimed.id, claimed.leaseToken],
  );
  const request = parseReportRequest(current.rows[0]?.page_records);
  const record = {
    ...(request === null
      ? {}
      : { rules_run_id: request.rulesRunId, firm_profile_version: request.firmVersion, actor: request.actor }),
    failed: true,
    reason: REPORT_FAILURES[reason],
  };
  await pool.query(
    `UPDATE "ProcessingRun"
     SET finished_at = now(),
         lease_token = NULL,
         leased_at = NULL,
         page_records = $3::jsonb
     WHERE id = $1::uuid AND lease_token = $2::uuid AND finished_at IS NULL`,
    [claimed.id, claimed.leaseToken, JSON.stringify(record)],
  );
}

function failureOf(error: unknown): ReportFailure {
  if (error instanceof ReportJobError) return error.reason;
  // The ReportExport insert's own check of the day-16 window, on the database's clock.
  if (sqlState(error) === "55000") return "closed";
  const status = httpStatus(error);
  if (status !== undefined && (status >= 500 || status === 429)) return "store";
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "NetworkingError") return "store";
  return "build";
}

function sqlState(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
}

function httpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("$metadata" in error)) return undefined;
  const metadata = (error as { $metadata: unknown }).$metadata;
  if (typeof metadata !== "object" || metadata === null || !("httpStatusCode" in metadata)) return undefined;
  const status = (metadata as { httpStatusCode: unknown }).httpStatusCode;
  return typeof status === "number" ? status : undefined;
}
