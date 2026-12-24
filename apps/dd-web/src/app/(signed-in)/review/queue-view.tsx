"use client";

import { useMemo, useState, type ReactNode } from "react";
import { ButtonLink, PageTitle, SearchInput, StatusPill, Table, Tabs, type Column } from "ui";
import { initials } from "../../../initials";
import { customerAverage, formatAverageMinutes } from "../../../review-clock";
import type { FileClosureView, ReadFailure } from "../../../read-status";
import { ClosurePanel } from "../reads/closure-panel";
import { NOT_AUDITED, REPLACED, RESOLVE_LINK } from "../reads/read-text";
import { COULD_NOT_BE_READ } from "../reads/read-text";
import { ReadFailureDetail } from "../reads/read-failure";
import styles from "./review.module.css";

export type QueueRow = {
  id: string;
  customer: string;
  invoiceNumber: string;
  billingParty: string;
  pageCount: number;
  total: string | null;
  openCount: number;
  received: string;
  note: string | null;
  /** Manual invoices whose entry isn't finished: the entry page. Review stays available from the invoice link. */
  resumeHref?: string;
};

export type ManualRow = {
  id: string;
  customer: string;
  received: string;
  /** No-text-layer files whose page records qualify: the page count, and the manual entry page. */
  pageCount?: number;
  href?: string;
  /** No-text-layer files: the uploaded file name, when one was recorded. */
  fileName?: string;
};

/** A file whose read failed, with why and what to do. */
export type FailedRow = { id: string; customer: string; received: string; fileName: string; failure: ReadFailure };

export type ApprovedRow = {
  id: string;
  customer: string;
  invoiceNumber: string;
  billingParty: string;
  pageCount: number;
  total: string | null;
  received: string;
  note: string | null;
  /** Seconds logged on the review screen, by everyone. Optional: informational only. */
  reviewSeconds?: number | null;
};

/** A replaced original or a set-aside invoice. Kept for history, not waiting for approval. */
export type AsideInvoiceRow = {
  id: string;
  customer: string;
  invoiceNumber: string;
  billingParty: string;
  pageCount: number;
  received: string;
  kind: "replaced" | "set_aside";
  reason: string | null;
};

/** A file staff closed as replaced or not audited. Listed with the invoices above, with Undo. */
export type AsideFileRow = {
  id: string;
  customer: string;
  fileName: string;
  received: string;
  kind: "file";
  closure: FileClosureView;
};

export type AsideRow = AsideInvoiceRow | AsideFileRow;

type Tab = "waiting" | "manual" | "failed" | "approved" | "aside";

export function QueueView({
  waiting,
  manual,
  failed = [],
  approved,
  aside = [],
}: {
  waiting: QueueRow[];
  manual: ManualRow[];
  failed?: FailedRow[];
  approved: ApprovedRow[];
  aside?: AsideRow[];
}) {
  const [tab, setTab] = useState<Tab>("waiting");
  const [query, setQuery] = useState("");
  const [customer, setCustomer] = useState("all");
  const customers = useMemo(() => {
    const names = new Set<string>();
    for (const row of waiting) names.add(row.customer);
    for (const row of manual) names.add(row.customer);
    for (const row of failed) names.add(row.customer);
    for (const row of approved) names.add(row.customer);
    for (const row of aside) names.add(row.customer);
    return [...names].sort((left, right) => left.localeCompare(right));
  }, [waiting, manual, failed, approved, aside]);
  const needle = query.trim().toLowerCase();
  const waitingShown = waiting.filter((row) => matches(needle, customer, row.customer, row.invoiceNumber, row.billingParty));
  const manualShown = manual.filter((row) => matches(needle, customer, row.customer, "no text layer", ""));
  const failedShown = failed.filter((row) => matches(needle, customer, row.customer, row.fileName, ""));
  const approvedShown = approved.filter((row) => matches(needle, customer, row.customer, row.invoiceNumber, row.billingParty));
  const asideShown = aside.filter((row) =>
    row.kind === "file" ? matches(needle, customer, row.customer, row.fileName, "") : matches(needle, customer, row.customer, row.invoiceNumber, row.billingParty),
  );
  // Over the invoices approved today for the chosen customer (or all), each counted once with all its visits.
  const average = customerAverage(approved, customer);
  const visible = { waiting: waitingShown, manual: manualShown, failed: failedShown, approved: approvedShown, aside: asideShown }[tab].length;

  return (
    <>
      <PageTitle title="Review queue" meta="Oldest first" />
      <div className={styles.filters}>
        <div className={styles.filter}>
          <span className={styles.filterLabel} aria-hidden="true">
            Search
          </span>
          <SearchInput
            label="Search"
            name="q"
            className={styles.search}
            value={query}
            placeholder="Invoice or customer"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className={styles.filter}>
          <label className={styles.filterLabel} htmlFor="queue-customer">
            Customer
          </label>
          <select id="queue-customer" className={styles.select} value={customer} onChange={(event) => setCustomer(event.target.value)}>
            <option value="all">All customers</option>
            {customers.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <div className={styles.count}>
          {visible} {visible === 1 ? "item" : "items"}
        </div>
      </div>
      <div className={styles.queueCard}>
        <Tabs
          label="Review queue"
          selected={tab}
          onSelect={(id) => setTab(id as Tab)}
          items={[
            { id: "waiting", label: "Waiting", count: waiting.length, panel: <WaitingTable rows={waitingShown} /> },
            { id: "manual", label: "Needs manual entry", count: manual.length, panel: <ManualTable rows={manualShown} /> },
            { id: "failed", label: COULD_NOT_BE_READ, count: failed.length, panel: <FailedTable rows={failedShown} /> },
            { id: "approved", label: "Approved today", count: approved.length, panel: <ApprovedTable rows={approvedShown} /> },
            { id: "aside", label: "Set aside or replaced", count: aside.length, panel: <AsideTable rows={asideShown} /> },
          ]}
        />
        <div className={styles.queueFoot}>
          An invoice counts only after a person approves it
          {average === null ? null : ` · average review time today: ${formatAverageMinutes(average)}`}
        </div>
      </div>
    </>
  );
}

function InvoiceCell({
  href,
  badge,
  number,
  tag,
  lines,
}: {
  href: string | null;
  badge: string;
  number: string;
  tag: string;
  lines: readonly (string | null | undefined)[];
}) {
  const body: ReactNode = (
    <>
      <span className={styles.badge} aria-hidden="true">
        {badge}
      </span>
      <span>
        <span className={styles.invNumber}>
          <span className={styles.mono}>{number}</span>
          <StatusPill tone="neutral">{tag}</StatusPill>
        </span>
        {lines.map((line, index) =>
          line === null || line === undefined || line === "" ? null : (
            <span key={index} className={styles.sub}>
              {line}
            </span>
          ),
        )}
      </span>
    </>
  );
  return href === null ? <div className={styles.inv}>{body}</div> : <a className={styles.inv} href={href}>{body}</a>;
}

const dash = <span className={styles.dash}>—</span>;

function WaitingTable({ rows }: { rows: QueueRow[] }) {
  const columns: Column<QueueRow>[] = [
    {
      key: "invoice",
      header: "Invoice",
      cell: (row) => (
        <InvoiceCell href={`/review/${row.id}`} badge={initials(row.billingParty)} number={row.invoiceNumber} tag="Waiting" lines={[row.billingParty, row.note]} />
      ),
    },
    { key: "customer", header: "Customer", cell: (row) => row.customer },
    { key: "pages", header: "Pages", kind: "numeric", cell: (row) => row.pageCount },
    { key: "total", header: "Total", kind: "numeric", cell: (row) => row.total ?? dash },
    {
      key: "decision",
      header: "Needs a decision",
      stackLead: true,
      cell: (row) =>
        row.openCount === 0 ? (
          <StatusPill tone="good">Ready</StatusPill>
        ) : (
          <StatusPill tone="warn">
            {row.openCount} {row.openCount === 1 ? "needs" : "need"} a decision
          </StatusPill>
        ),
    },
    { key: "received", header: "Received", cell: (row) => row.received },
    {
      key: "open",
      header: "",
      kind: "numeric",
      cell: (row) =>
        row.resumeHref === undefined ? (
          <ButtonLink variant="secondary" href={`/review/${row.id}`} aria-label={`Review ${row.invoiceNumber}`}>
            Review
          </ButtonLink>
        ) : (
          <ButtonLink variant="secondary" href={row.resumeHref} aria-label={`Resume entry of ${row.invoiceNumber}`}>
            Resume entry
          </ButtonLink>
        ),
    },
  ];
  return <Table stack="beside" label="Waiting for review" columns={columns} rows={rows} rowKey={(row) => row.id} empty="No invoices are waiting for review." />;
}

function AsideTable({ rows }: { rows: AsideRow[] }) {
  const columns: Column<AsideRow>[] = [
    {
      key: "invoice",
      header: "Invoice or file",
      cell: (row) =>
        row.kind === "file" ? (
          <>
            <span className={styles.invNumber}>
              <span className={styles.mono}>{row.fileName}</span>
              <StatusPill tone="neutral">{row.closure.outcome === "replaced" ? REPLACED : NOT_AUDITED}</StatusPill>
            </span>
            <ClosurePanel closure={row.closure} />
          </>
        ) : (
          <InvoiceCell
            href={`/review/${row.id}`}
            badge={initials(row.billingParty)}
            number={row.invoiceNumber}
            tag={row.kind === "replaced" ? "Replaced" : "Set aside"}
            lines={[
              row.kind === "replaced" ? "Replaced by a new read. Kept for history." : "Not audited. Not approved.",
              row.reason === null ? null : `Reason: ${row.reason}`,
            ]}
          />
        ),
    },
    { key: "customer", header: "Customer", cell: (row) => row.customer },
    { key: "pages", header: "Pages", kind: "numeric", cell: (row) => (row.kind === "file" ? dash : row.pageCount) },
    { key: "received", header: "Received", cell: (row) => row.received },
  ];
  return <Table stack="beside" label="Set aside or replaced" columns={columns} rows={rows} rowKey={(row) => row.id} empty="No invoices are set aside or replaced." />;
}

function ManualTable({ rows }: { rows: ManualRow[] }) {
  const columns: Column<ManualRow>[] = [
    {
      key: "document",
      header: "Document",
      cell: (row) => (
        <InvoiceCell
          href={row.href ?? null}
          badge={initials(row.customer)}
          number={row.fileName ?? "No text layer"}
          tag="No text"
          lines={["Carrier unknown"]}
        />
      ),
    },
    { key: "customer", header: "Customer", cell: (row) => row.customer },
    { key: "pages", header: "Pages", kind: "numeric", cell: (row) => row.pageCount ?? dash },
    { key: "total", header: "Total", kind: "numeric", cell: () => dash },
    { key: "decision", header: "Needs a decision", stackLead: true, cell: () => <StatusPill tone="neutral">Needs manual entry</StatusPill> },
    { key: "received", header: "Received", cell: (row) => row.received },
    {
      key: "open",
      header: "",
      kind: "numeric",
      cell: (row) => (
        <span className={styles.rowActions}>
          {row.href === undefined ? null : (
            <ButtonLink variant="secondary" href={row.href} aria-label={`Enter the scanned file for ${row.customer}`}>
              Enter
            </ButtonLink>
          )}
          <a href={`/reads/${row.id}`} aria-label={`Replace or close the scanned file for ${row.customer}`}>
            {RESOLVE_LINK}
          </a>
        </span>
      ),
    },
  ];
  return <Table stack="beside" label="Needs manual entry" columns={columns} rows={rows} rowKey={(row) => row.id} empty="Nothing needs manual entry." />;
}

function FailedTable({ rows }: { rows: FailedRow[] }) {
  const columns: Column<FailedRow>[] = [
    {
      key: "document",
      header: "Document",
      cell: (row) => (
        <>
          <span className={styles.mono}>{row.fileName}</span>
          <ReadFailureDetail failure={row.failure} />
        </>
      ),
    },
    { key: "status", header: "Status", stackLead: true, cell: () => <StatusPill tone="bad">{COULD_NOT_BE_READ}</StatusPill> },
    { key: "customer", header: "Customer", cell: (row) => row.customer },
    { key: "received", header: "Received", cell: (row) => row.received },
  ];
  return <Table stack="beside" label={COULD_NOT_BE_READ} columns={columns} rows={rows} rowKey={(row) => row.id} empty="No failed reads." />;
}

function ApprovedTable({ rows }: { rows: ApprovedRow[] }) {
  const columns: Column<ApprovedRow>[] = [
    {
      key: "invoice",
      header: "Invoice",
      cell: (row) => (
        <InvoiceCell href={`/review/${row.id}`} badge={initials(row.billingParty)} number={row.invoiceNumber} tag="Approved" lines={[row.billingParty, row.note]} />
      ),
    },
    { key: "customer", header: "Customer", cell: (row) => row.customer },
    { key: "pages", header: "Pages", kind: "numeric", cell: (row) => row.pageCount },
    { key: "total", header: "Total", kind: "numeric", cell: (row) => row.total ?? dash },
    { key: "status", header: "Status", stackLead: true, cell: () => <StatusPill tone="good">Approved today</StatusPill> },
    { key: "received", header: "Received", cell: (row) => row.received },
    {
      key: "open",
      header: "",
      kind: "numeric",
      cell: (row) => (
        <ButtonLink variant="secondary" href={`/review/${row.id}`} aria-label={`Review ${row.invoiceNumber}`}>
          Review
        </ButtonLink>
      ),
    },
  ];
  return <Table stack="beside" label="Approved today" columns={columns} rows={rows} rowKey={(row) => row.id} empty="Nothing was approved today." />;
}

function matches(needle: string, customer: string, rowCustomer: string, primary: string, secondary: string): boolean {
  if (customer !== "all" && rowCustomer !== customer) return false;
  if (needle === "") return true;
  return (
    rowCustomer.toLowerCase().includes(needle) ||
    primary.toLowerCase().includes(needle) ||
    secondary.toLowerCase().includes(needle)
  );
}
