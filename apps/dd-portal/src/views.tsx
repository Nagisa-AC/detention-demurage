import { ButtonLink, CodeText, Notice, PageTitle, Table, type Column } from "ui";
import { formatDate, formatMoney } from "./records";
import { ReportViewer } from "./report-viewer";
import { reportHref, reportPageHref, type ReportRow } from "./reports";

/**
 * The Reports pages, which keep the kit's page styles inside the new frame. The Overview, Invoices and
 * Containers pages are in overview-view, invoice-list, invoice-view, container-list and containers-view.
 */

const reportColumns: readonly Column<ReportRow>[] = [
  {
    key: "report",
    header: "Report",
    cell: (row) => (
      <>
        <a className="code-link report-link" href={reportPageHref(row.reportNumber)}>
          <CodeText>{row.reportNumber}</CodeText>
        </a>
        <div className="report-date nowrap">{formatDate(row.issuedOn)}</div>
      </>
    ),
  },
  {
    key: "total",
    header: "Total disputable",
    kind: "numeric",
    cell: (row) => <span className="found">{formatMoney(row.totalAmount, row.currency)}</span>,
  },
  {
    key: "downloads",
    header: "Download",
    kind: "numeric",
    cell: (row) => (
      <div className="downloads">
        <ButtonLink variant="secondary" href={reportHref(row.reportNumber, "pdf")} aria-label={`Download PDF of ${row.reportNumber}`}>
          PDF
        </ButtonLink>
        <ButtonLink variant="secondary" href={reportHref(row.reportNumber, "csv")} aria-label={`Download CSV of ${row.reportNumber}`}>
          CSV
        </ButtonLink>
      </div>
    ),
  },
];

export function ReportListView({ rows }: { rows: ReportRow[] }) {
  return (
    <>
      <PageTitle eyebrow="Reports" title="One report per audit" />
      <p className="lede">Each report appears here once we&apos;ve published it.</p>
      {rows.length === 0 ? (
        <div className="box empty">No reports yet.</div>
      ) : (
        <Table className="report-rows" label="Reports" columns={reportColumns} rows={rows} rowKey={(row) => row.reportNumber} empty="No reports yet." />
      )}
    </>
  );
}

export function ReportDetailView({ report }: { report: ReportRow }) {
  return (
    <div className="stack">
      <DetailNav list="reports" current={report.reportNumber} />
      <PageTitle
        eyebrow={`Report · ${formatDate(report.issuedOn)}`}
        title={<span className="mono-title">{report.reportNumber}</span>}
        meta={
          <span className="title-total">
            <span className="found">{formatMoney(report.totalAmount, report.currency)}</span> disputable
          </span>
        }
        actions={
          <div className="downloads">
            <ButtonLink variant="primary" href={reportHref(report.reportNumber, "pdf")}>
              Download PDF
            </ButtonLink>
            <ButtonLink variant="secondary" href={reportHref(report.reportNumber, "csv")}>
              Download CSV
            </ButtonLink>
          </div>
        }
      />
      <ReportViewer reportNumber={report.reportNumber} />
    </div>
  );
}

const LISTS = {
  invoices: { href: "/invoices", back: "All invoices", crumb: "Invoices" },
  reports: { href: "/reports", back: "All reports", crumb: "Reports" },
  containers: { href: "/containers", back: "All containers", crumb: "Containers" },
} as const;

/** "← All invoices" at the top left above the title, and the breadcrumb ("Invoices / SYN-1005"). */
export function DetailNav({ list, current }: { list: keyof typeof LISTS; current: string | null }) {
  const target = LISTS[list];
  return (
    <div className="detail-nav">
      <a className="back-link" href={target.href}>
        <span aria-hidden="true">← </span>
        {target.back}
      </a>
      <nav className="crumbs" aria-label="Breadcrumb">
        <ol>
          <li>
            <a href={target.href}>{target.crumb}</a>
          </li>
          {current === null ? null : (
            <li aria-current="page">
              <span className="crumb-code">{current}</span>
            </li>
          )}
        </ol>
      </nav>
    </div>
  );
}

export function MissingReport() {
  return (
    <div className="stack">
      <DetailNav list="reports" current={null} />
      <PageTitle eyebrow="Reports" title="That report isn't in your account." />
    </div>
  );
}

/** Shown in place of a page whose data could not be read. */
export function PageError() {
  return (
    <Notice tone="error" role="alert" title="Something went wrong.">
      Please try again.
    </Notice>
  );
}
