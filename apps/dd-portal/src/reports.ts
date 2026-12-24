import { withPortalQuery, type PortalAccount, type PortalCustomer, type PortalReport } from "portal";
import type { PortalReportStore } from "portal/report-store";
import type { ReportFormat } from "./report-links";

export { reportHref, reportPageHref, reportViewHref, type ReportFormat } from "./report-links";

export type ReportRow = {
  reportNumber: string;
  issuedOn: string;
  totalAmount: string;
  currency: string;
};

/** The body is the S3 object's stream, passed to the response as is. */
export type ReportFile = { body: ReadableStream<Uint8Array>; filename: string; contentType: string };

const NUMBER = /^[A-Z][A-Z0-9]{0,15}-\d{4}-\d{3,6}$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PRIVATE = { "cache-control": "private, no-store" };

/** The Reports page reads the customer's reports from views.reports() only. */
export async function loadReports(customer: PortalCustomer): Promise<ReportRow[]> {
  const rows = await withPortalQuery(customer, (views) => views.reports());
  return rows.map(toRow).sort((left, right) => (left.reportNumber < right.reportNumber ? 1 : -1));
}

export function isReportFormat(value: string | null): value is ReportFormat {
  return value === "pdf" || value === "csv";
}

/** One report for its page, from the same view as the list. Null when the customer can't see it. */
export async function loadReport(customer: PortalCustomer, reportNumber: string): Promise<ReportRow | null> {
  if (!NUMBER.test(reportNumber)) return null;
  const row = await withPortalQuery(customer, (views) => views.report(reportNumber));
  if (row === null || row.report_number !== reportNumber) return null;
  return toRow(row);
}

/**
 * The one check for both formats. The customer comes from the verified portal session.
 * The row is read at request time from the same portal_report view the page lists,
 * so another customer's report, or one that is unpublished, failed, unfinished or under an unknown money policy, is not found.
 * The storage key comes only from that row, and must be this customer's report key for that format.
 */
export async function openCustomerReport(
  customer: PortalCustomer,
  reportNumber: string,
  format: ReportFormat,
  store: PortalReportStore,
): Promise<ReportFile | null> {
  if (!NUMBER.test(reportNumber)) return null;
  const row = await withPortalQuery(customer, (views) => views.report(reportNumber));
  if (row === null || row.report_number !== reportNumber) return null;
  const key = format === "pdf" ? row.storage_key : row.csv_key;
  if (!isCustomerReportKey(customer.customerId, key, format)) return null;
  const body = await store.get(key);
  if (body === null) return null;
  return {
    body,
    filename: `${row.report_number}.${format}`,
    contentType: format === "pdf" ? "application/pdf" : "text/csv; charset=utf-8",
  };
}

/** The worker writes reports/<customer id>/<export id>.<format>. Nothing else is read. */
export function isCustomerReportKey(customerId: string, key: string, format: ReportFormat): boolean {
  return new RegExp(`^reports/${uuidChars(customerId.toLowerCase())}/${UUID}\\.${format}$`).test(key);
}

export type DownloadDeps = {
  account(): Promise<PortalAccount | null>;
  store(): PortalReportStore | null;
  open?: typeof openCustomerReport;
};

/**
 * The download route. 401 signed out, 404 for anything the customer can't see, the same as a missing report.
 * `view=1` asks for the PDF inline, for the report viewer. It goes through the same check; any other view value,
 * or view with CSV, is 404.
 */
export async function downloadReport(url: string, reportNumber: string, deps: DownloadDeps): Promise<Response> {
  const account = await deps.account();
  if (account === null) return new Response(null, { status: 401, headers: PRIVATE });
  const params = new URL(url).searchParams;
  const format = params.get("format");
  if (!isReportFormat(format)) return new Response(null, { status: 404, headers: PRIVATE });
  const view = params.get("view");
  const inline = view === "1" && format === "pdf";
  if (view !== null && !inline) return new Response(null, { status: 404, headers: PRIVATE });
  const store = deps.store();
  if (store === null) return new Response(null, { status: 404, headers: PRIVATE });
  let file: ReportFile | null;
  try {
    file = await (deps.open ?? openCustomerReport)(account.customer, reportNumber, format, store);
  } catch {
    return new Response(null, { status: 500, headers: PRIVATE });
  }
  if (file === null) return new Response(null, { status: 404, headers: PRIVATE });
  // Streamed: the S3 body goes straight into the response, never buffered.
  return new Response(file.body, {
    status: 200,
    headers: {
      ...PRIVATE,
      "content-type": file.contentType,
      "content-disposition": `${inline ? "inline" : "attachment"}; filename="${file.filename}"`,
      "x-content-type-options": "nosniff",
    },
  });
}

function toRow(report: PortalReport): ReportRow {
  return {
    reportNumber: report.report_number,
    issuedOn: report.issued_on,
    totalAmount: report.total_amount,
    currency: report.currency,
  };
}

function uuidChars(value: string): string {
  return value.replace(/[^0-9a-f-]/g, "");
}
