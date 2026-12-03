import {
  ButtonLink,
  CodeText,
  Notice,
  PageTitle,
  SearchInput,
  SegmentLinks,
  StatTile,
  StatTiles,
  StatusDot,
  Steps,
  Table,
  TableCard,
  type Column,
  type DotTone,
  type Step,
} from "ui";
import type { HomeModel, InvoiceDetail, InvoiceRow, Status } from "./model";
import { formatMoney } from "./model";
import { ReportViewer } from "./report-viewer";
import { reportHref, reportPageHref, type ReportRow } from "./reports";

export function HomeView({ model }: { model: HomeModel }) {
  return (
    <div className="stack">
      <PageTitle
        eyebrow={model.displayName === null || model.displayName === "" ? "Overview" : `Overview · ${model.displayName}`}
        title="Welcome back"
        meta="Here's where your container fee invoices stand."
      />
      <StatTiles>
        <StatTile label="Invoices received" value={model.received} sub="in your account" />
        <StatTile label="Being checked" value={model.checking} sub="usually 2–3 business days" />
        <StatTile label="Disputable" value={model.disputableLabel} sub={model.disputableNote} />
      </StatTiles>
      <section>
        <div className="section-head">
          <h2>Recent invoices</h2>
          <a href="/invoices">All invoices</a>
        </div>
        <InvoiceTable label="Recent invoices" rows={model.recent} empty="No invoices yet." />
      </section>
    </div>
  );
}

const statusFilters: readonly { value: Status | null; label: string }[] = [
  { value: null, label: "Any status" },
  { value: "Received", label: "Received" },
  { value: "Being checked", label: "Being checked" },
  { value: "Checked", label: "Checked" },
];

/** The list URL for a filter. The search is kept. */
export function invoicesHref(search: string, status: Status | null): string {
  const params = new URLSearchParams();
  if (search !== "") params.set("q", search);
  if (status !== null) params.set("status", status);
  const query = params.toString();
  return query === "" ? "/invoices" : `/invoices?${query}`;
}

export function InvoiceListView({
  rows,
  total,
  search,
  status,
}: {
  rows: InvoiceRow[];
  total: number;
  search: string;
  status: Status | null;
}) {
  return (
    <div className="stack">
      <PageTitle
        eyebrow={`Invoices · ${total}`}
        title="Every bill you've sent us"
        actions={
          <form className="search-form" action="/invoices" method="get" role="search">
            <SearchInput label="Search invoice number" name="q" defaultValue={search} placeholder="Invoice number" />
            {status === null ? null : <input type="hidden" name="status" value={status} />}
            <button className="sr-only" type="submit">
              Search
            </button>
          </form>
        }
      />
      <TableCard
        head={
          <SegmentLinks
            label="Status"
            links={statusFilters.map((filter) => ({
              href: invoicesHref(search, filter.value),
              label: filter.label,
              current: filter.value === status,
            }))}
          />
        }
      >
        <InvoiceTable label="Invoices" rows={rows} empty="No invoices match." />
      </TableCard>
    </div>
  );
}

export function InvoiceDetailView({ detail }: { detail: InvoiceDetail }) {
  const { invoice } = detail;
  const date = invoice.invoiceDate === null ? "Date not shown" : formatDate(invoice.invoiceDate);
  return (
    <div className="stack">
      <DetailNav list="invoices" current={invoice.invoiceNumber} />
      <PageTitle
        eyebrow={`Invoice · ${date} · ${invoice.currency}`}
        title={<span className="mono-title">{invoice.invoiceNumber}</span>}
        meta={<StatusDot tone={invoiceStatus(invoice).tone}>{invoiceStatus(invoice).label}</StatusDot>}
      />
      <section className="box" aria-label="Progress">
        <div className="box-body">
          <Steps label="Invoice progress" steps={progress(invoice.status)} />
        </div>
      </section>
      {detail.reviewing ? (
        <Notice tone="info" title="We're reviewing this invoice.">
          A person checks every invoice before anything is marked checked.
        </Notice>
      ) : null}
      {invoice.status === "Checked" ? (
        <section className="box">
          <div className="box-head">
            <h2>What we found</h2>
            {invoiceStatus(invoice).tone !== "warn" || invoice.disputable === null ? null : (
              <span className="box-side">{formatMoney(invoice.disputable, invoice.currency)} disputable</span>
            )}
          </div>
          {detail.findings.length === 0 ? (
            <div className="finding">
              <h3>We checked this invoice</h3>
              <p>Nothing here needs a dispute.</p>
            </div>
          ) : (
            detail.findings.map((finding) => (
              <div className="finding" key={`${finding.title}-${finding.plainText}`}>
                <h3>{finding.title}</h3>
                <p>{finding.plainText}</p>
              </div>
            ))
          )}
        </section>
      ) : null}
    </div>
  );
}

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

export function MissingInvoice() {
  return (
    <div className="stack">
      <DetailNav list="invoices" current={null} />
      <PageTitle eyebrow="Invoices" title="That invoice isn't in your account." />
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

const invoiceColumns: readonly Column<InvoiceRow>[] = [
  {
    key: "invoice",
    header: "Invoice",
    cell: (row) => (
      <a className="code-link" href={`/invoices/${encodeURIComponent(row.invoiceNumber)}`}>
        <CodeText>{row.invoiceNumber}</CodeText>
      </a>
    ),
  },
  { key: "date", header: "Date", cell: (row) => (row.invoiceDate === null ? "—" : formatDate(row.invoiceDate)) },
  {
    key: "status",
    header: "Status",
    cell: (row) => {
      const shown = invoiceStatus(row);
      return <StatusDot tone={shown.tone}>{shown.label}</StatusDot>;
    },
  },
];

function InvoiceTable({ label, rows, empty }: { label: string; rows: InvoiceRow[]; empty: string }) {
  return <Table label={label} columns={invoiceColumns} rows={rows} rowKey={(row) => row.invoiceNumber} empty={empty} />;
}

const STEPS: readonly { status: Status; sub: string }[] = [
  { status: "Received", sub: "We have the invoice" },
  { status: "Being checked", sub: "A person reviews every invoice" },
  { status: "Checked", sub: "Findings below, if any" },
];

/** Earlier steps are done. The invoice's own step is current, or done once it is the last. */
export function progress(status: Status): Step[] {
  const current = STEPS.findIndex((step) => step.status === status);
  return STEPS.map((step, index) => ({
    label: step.status,
    sub: step.sub,
    state: index < current || (index === current && index === STEPS.length - 1) ? "done" : index === current ? "current" : "todo",
  }));
}

/**
 * The status as drawn on P05. A checked invoice with an amount above zero has findings; one with zero
 * or no amount passed. An amount that is not a plain decimal shows as "Checked", so nothing is guessed.
 */
export function invoiceStatus(row: InvoiceRow): { label: string; tone: DotTone } {
  if (row.status !== "Checked") return { label: row.status, tone: "neutral" };
  if (row.disputable === null) return { label: "Passed", tone: "good" };
  if (!/^\d+(\.\d+)?$/.test(row.disputable)) return { label: "Checked", tone: "neutral" };
  if (!/[1-9]/.test(row.disputable)) return { label: "Passed", tone: "good" };
  return { label: `Findings · ${formatMoney(row.disputable, row.currency)}`, tone: "warn" };
}

function formatDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return value;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = months[Number(match[2]) - 1] ?? match[2];
  return `${month} ${Number(match[3])}, ${match[1]}`;
}
