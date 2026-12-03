/** Report URLs. No server imports, so the client viewer can use them too. */
export type ReportFormat = "pdf" | "csv";

export function reportHref(reportNumber: string, format: ReportFormat): string {
  return `/api/reports/${encodeURIComponent(reportNumber)}?format=${format}`;
}

/** The viewer's copy of the PDF: the same route and check as the download, served inline. */
export function reportViewHref(reportNumber: string): string {
  return `${reportHref(reportNumber, "pdf")}&view=1`;
}

/** The report's own page, opened from a row on Reports. */
export function reportPageHref(reportNumber: string): string {
  return `/reports/${encodeURIComponent(reportNumber)}`;
}
