import {
  AmountRow,
  Button,
  ButtonLink,
  Chip,
  CodeText,
  FactList,
  ListPanel,
  Notice,
  PageTitle,
  SearchInput,
  SegmentLinks,
  StatusDot,
  Steps,
  Table,
  TableCard,
  type Column,
  type DotTone,
  type Fact,
  type Step,
} from "ui";
import type { BillerFilter, FindingRow, InvoiceDetail, InvoiceRow, StatusFilter } from "./model";
import { anyAboveZero, formatMoney, formatMoneyList, invoiceHref } from "./model";
import { ReportViewer } from "./report-viewer";
import { reportHref, reportPageHref, type ReportRow } from "./reports";

const statusFilters: readonly { value: StatusFilter | null; label: string }[] = [
  { value: null, label: "Any status" },
  { value: "findings", label: "Findings" },
  { value: "no-issues", label: "No issues found" },
  { value: "in-progress", label: "Being checked" },
];

const billerFilters: readonly { value: BillerFilter | null; label: string }[] = [
  { value: null, label: "All" },
  { value: "carrier", label: "Carrier" },
  { value: "terminal", label: "Terminal" },
  { value: "trucker", label: "Trucker" },
];

export type ListFilters = { search: string; status: StatusFilter | null; biller: BillerFilter | null };

/** The list URL for a set of filters. */
export function invoicesHref(filters: ListFilters): string {
  const params = new URLSearchParams();
  if (filters.search !== "") params.set("q", filters.search);
  if (filters.biller !== null) params.set("from", filters.biller);
  if (filters.status !== null) params.set("status", filters.status);
  const query = params.toString();
  return query === "" ? "/invoices" : `/invoices?${query}`;
}

export function InvoiceListView({ rows, total, filters }: { rows: InvoiceRow[]; total: number; filters: ListFilters }) {
  return (
    <div className="stack">
      <PageTitle
        eyebrow={`Invoices · ${total}`}
        title="Every bill you've sent us"
        actions={
          <form className="search-form" action="/invoices" method="get" role="search">
            <SearchInput label="Search invoice or container" name="q" defaultValue={filters.search} placeholder="Invoice or container" />
            {filters.biller === null ? null : <input type="hidden" name="from" value={filters.biller} />}
            {filters.status === null ? null : <input type="hidden" name="status" value={filters.status} />}
            <button className="sr-only" type="submit">
              Search
            </button>
          </form>
        }
      />
      <TableCard
        head={
          <div className="filters">
            <SegmentLinks
              label="Billed by"
              links={billerFilters.map((filter) => ({
                href: invoicesHref({ ...filters, biller: filter.value }),
                label: filter.label,
                current: filter.value === filters.biller,
              }))}
            />
            <SegmentLinks
              label="Status"
              links={statusFilters.map((filter) => ({
                href: invoicesHref({ ...filters, status: filter.value }),
                label: filter.label,
                current: filter.value === filters.status,
              }))}
            />
          </div>
        }
      >
        <InvoiceTable label="Invoices" rows={rows} empty="No invoices match." />
      </TableCard>
    </div>
  );
}

export function InvoiceDetailView({ detail }: { detail: InvoiceDetail }) {
  const { invoice, findings } = detail;
  const shown = invoiceStatus(invoice);
  const eyebrow = ["Invoice", invoice.fromName, `received ${formatDate(invoice.receivedOn)}`].filter(Boolean).join(" · ");
  return (
    <div className="stack">
      <DetailNav list="invoices" current={invoice.invoiceNumber} />
      <PageTitle
        eyebrow={eyebrow}
        title={<span className="mono-title">{invoice.invoiceNumber}</span>}
        meta={<StatusDot tone={shown.tone}>{shown.label}</StatusDot>}
        actions={
          <div className="downloads">
            <Button variant="secondary" disabled aria-describedby="pdf-soon">
              Download PDF
            </Button>
            <span id="pdf-soon" className="sr-only">
              Coming soon.
            </span>
          </div>
        }
      />
      <div className="detail-grid">
        <ListPanel title="Where this invoice stands" side={shown.label}>
          <div className="box-body">
            {invoice.status === NOT_AUDITED ? null : <Steps label="Invoice progress" steps={progress(invoice, findings.length > 0)} />}
            <p className="stand-note">{standNote(invoice, findings.length > 0)}</p>
            <p className="stand-note">The PDF download is coming soon.</p>
          </div>
        </ListPanel>
        <div className="stack">
          {invoice.approved ? (
            <ListPanel title="Read from this invoice" side="confirmed by a reviewer">
              <FactList label="Read from this invoice" facts={facts(invoice)} />
            </ListPanel>
          ) : null}
          <ListPanel title="Findings on this invoice">
            {findings.length === 0 ? (
              <AmountRow title={emptyTitle(invoice)} sub={emptySub(invoice)} />
            ) : (
              findings.map((finding, index) => (
                <AmountRow
                  key={`${finding.rule}-${index}`}
                  title={finding.title}
                  sub={findingSub(finding)}
                  amount={findingAmount(finding)}
                  amountNote={amountNote(finding)}
                >
                  <div className="finding-status">
                    <StatusDot tone={statusTone(finding.status)}>{finding.status}</StatusDot>
                    <span>{findingCaption(finding)}</span>
                  </div>
                </AmountRow>
              ))
            )}
          </ListPanel>
        </div>
      </div>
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
      <a className="code-link" href={invoiceHref(row.id)}>
        <CodeText>{row.invoiceNumber}</CodeText>
      </a>
    ),
  },
  {
    key: "from",
    header: "From",
    cell: (row) => (row.fromName === null ? "—" : <Chip tone={row.fromGroup ?? "tag"}>{row.fromName}</Chip>),
  },
  { key: "container", header: "Container", cell: (row) => (row.container === null ? "—" : <CodeText>{row.container}</CodeText>) },
  { key: "received", header: "Received", cell: (row) => <span className="muted nowrap">{formatShortDate(row.receivedOn)}</span> },
  { key: "billed", header: "Billed", kind: "numeric", cell: (row) => (row.billed === null ? "—" : formatMoney(row.billed, row.currency)) },
  {
    key: "status",
    header: "Status",
    cell: (row) => {
      const shown = invoiceStatus(row);
      return (
        <>
          <StatusDot tone={shown.tone}>{shown.label}</StatusDot>
          {row.status === NOT_AUDITED && row.asideReason !== null ? <div className="aside-reason">{row.asideReason}</div> : null}
        </>
      );
    },
  },
];

function InvoiceTable({ label, rows, empty }: { label: string; rows: InvoiceRow[]; empty: string }) {
  return <Table className="invoice-rows" label={label} columns={invoiceColumns} rows={rows} rowKey={(row) => row.id} empty={empty} />;
}

const DISPUTE_STEPS: readonly { label: string; sub: string; reached: readonly string[] }[] = [
  { label: "Validated", sub: "Our team checked the finding", reached: ["Validated"] },
  { label: "Approved", sub: "The dispute was authorized", reached: ["Approved"] },
  { label: "Under dispute", sub: "Sent to the carrier", reached: ["Under dispute", "Carrier declined", "Accepted", "Closed"] },
  { label: "Recovered", sub: "Recovery confirmed", reached: ["Partially recovered", "Recovered"] },
];

const CHECK_STEPS: readonly { label: string; sub: string; reached: readonly string[] }[] = [
  { label: "Received", sub: "We have the invoice", reached: ["Received"] },
  { label: "Being checked", sub: "A person reviews every invoice", reached: ["Being checked"] },
  { label: "Checked", sub: "Findings below, if any", reached: ["Checked", "No issues found", "Not pursued", "Replaced"] },
];

/** Earlier steps are done. The invoice's own step is current, or done once it is the last or fully recovered. */
export function progress(invoice: Pick<InvoiceRow, "status">, hasFindings: boolean): Step[] {
  const steps = hasFindings ? DISPUTE_STEPS : CHECK_STEPS;
  const current = steps.findIndex((step) => step.reached.includes(invoice.status));
  return steps.map((step, index) => ({
    label: step.label,
    sub: step.sub,
    state:
      index < current || (index === current && (index === steps.length - 1 && invoice.status !== "Partially recovered"))
        ? "done"
        : index === current
          ? "current"
          : "todo",
  }));
}

const TONES: Record<string, DotTone> = {
  Validated: "warn",
  Approved: "info",
  "Under dispute": "info",
  Accepted: "good",
  "Partially recovered": "good",
  Recovered: "good",
  "No issues found": "good",
  "Carrier declined": "bad",
};

export function statusTone(label: string): DotTone {
  return TONES[label] ?? "neutral";
}

/** Shown after Checked when the only thing short of No issues found is a free-time check with no contract. */
export const NEEDS_CONTRACT_NOTE = "free-time check needs your contract";

/** The status column: the label, and what came back once money was recovered or a contract is needed. */
export function invoiceStatus(row: Pick<InvoiceRow, "status" | "recovered"> & Partial<Pick<InvoiceRow, "needsContract">>): { label: string; tone: DotTone } {
  const tone = statusTone(row.status);
  if ((row.status === "Recovered" || row.status === "Partially recovered") && anyAboveZero(row.recovered)) {
    return { label: `${row.status} · ${formatMoneyList(row.recovered)}`, tone };
  }
  if (row.status === "Checked" && row.needsContract === true) return { label: `Checked · ${NEEDS_CONTRACT_NOTE}`, tone };
  return { label: row.status, tone };
}

function facts(invoice: InvoiceRow): Fact[] {
  const list: Fact[] = [];
  if (invoice.invoiceDate !== null) list.push({ label: "Invoice date", value: formatDate(invoice.invoiceDate) });
  if (invoice.chargedFrom !== null && invoice.chargedTo !== null) {
    list.push({ label: "Charged", value: `${formatDate(invoice.chargedFrom)} – ${formatDate(invoice.chargedTo)}` });
  }
  if (invoice.billed !== null) list.push({ label: "Total", value: formatMoney(invoice.billed, invoice.currency) });
  return list;
}

function findingSub(finding: FindingRow): string {
  return [finding.reason, `Rule ${finding.rule} v${finding.ruleVersion}`, finding.page === null ? null : `page ${finding.page}`]
    .filter(Boolean)
    .join(" · ");
}

/** Recovered findings show what came back. Every other finding shows the amount of its own step. */
function findingAmount(finding: FindingRow): string | null {
  if (finding.status === "Recovered" || finding.status === "Partially recovered") return formatMoneyList(finding.recovered);
  if (finding.amount === null || finding.currency === null) return null;
  return formatMoney(finding.amount, finding.currency);
}

function amountNote(finding: FindingRow): string | null {
  if (finding.amountNote === "being_reviewed") return "Being reviewed";
  if (finding.amountNote === "to_be_confirmed") return "Amount to be confirmed";
  return null;
}

function findingCaption(finding: FindingRow): string {
  const agreed = finding.amount === null || finding.currency === null ? null : formatMoney(finding.amount, finding.currency);
  switch (finding.status) {
    case "Validated":
      return "Potential recovery. Nothing is counted as recovered until the recovery is confirmed.";
    case "Approved":
      return "This dispute is approved. We haven't sent it yet.";
    case "Under dispute":
      return "Sent to the carrier. We're waiting for their answer.";
    case "Accepted":
      return finding.recovered.length > 0
        ? `The carrier agreed. ${formatMoneyList(finding.recovered)} recovered so far.`
        : "The carrier agreed. Nothing has come back yet.";
    case "Partially recovered":
      return agreed === null ? "Part of the recovery is confirmed." : `Recovered so far, of ${agreed} agreed.`;
    case "Recovered":
      return "Recovery confirmed.";
    case "Carrier declined":
      return "The carrier declined this dispute.";
    case "Closed":
      return "This dispute is closed.";
    default:
      return "";
  }
}

/** A set-aside invoice. Never No issues found, and never in a total. */
const NOT_AUDITED = "Not audited";

function standNote(invoice: InvoiceRow, hasFindings: boolean): string {
  if (invoice.status === NOT_AUDITED) return notAuditedText(invoice);
  if (hasFindings && anyAboveZero(invoice.recovered)) return `Recovered on this invoice: ${formatMoneyList(invoice.recovered)}.`;
  if (hasFindings) return "Each finding below shows its own step.";
  if (invoice.status === "Received") return "We have this invoice and will check it soon.";
  if (invoice.status === "Being checked") return "A person checks every invoice before anything shows here.";
  return emptySub(invoice);
}

function notAuditedText(invoice: InvoiceRow): string {
  const reason = invoice.asideReason?.trim() ?? "";
  return reason === ""
    ? "We couldn't audit this invoice, so it isn't counted in any total."
    : `We couldn't audit this invoice, so it isn't counted in any total. Reason: ${reason}`;
}

function emptyTitle(invoice: InvoiceRow): string {
  if (invoice.status === NOT_AUDITED) return NOT_AUDITED;
  if (invoice.status === "No issues found") return "No issues found";
  if (invoice.status === "Received" || invoice.status === "Being checked") return "Nothing to show yet";
  return "Nothing to dispute";
}

function emptySub(invoice: InvoiceRow): string {
  switch (invoice.status) {
    case NOT_AUDITED:
      return notAuditedText(invoice);
    case "No issues found":
      return "We checked this invoice and found nothing to dispute.";
    case "Not pursued":
      return "This biller is on your do-not-pursue list, so we don't dispute its invoices.";
    case "Replaced":
      return "A newer invoice replaced this one.";
    case "Checked":
      return "We checked this invoice. Nothing on it is ready to dispute.";
    default:
      return "Findings show here once our team has checked them.";
  }
}

export function formatShortDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return value;
  return `${MONTHS[Number(match[2]) - 1] ?? match[2]} ${Number(match[3])}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return value;
  const month = MONTHS[Number(match[2]) - 1] ?? match[2];
  return `${month} ${Number(match[3])}, ${match[1]}`;
}
