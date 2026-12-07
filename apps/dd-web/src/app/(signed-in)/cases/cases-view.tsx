import { Button, ButtonLink, Notice, PageTitle, Panel, StatusPill, Steps, Table, TabLinks, type Column } from "ui";
import { STAGES, caseSteps, caseTab, daysUntil, deadlinesThisWeek, groundsText, nextDeadline, type CaseRow, type CaseTab } from "../../../cases-data";
import { formatAmount } from "../../../review-format";
import styles from "./cases.module.css";

const TABS: readonly { id: CaseTab; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "waiting", label: "Waiting on carrier" },
  { id: "closed", label: "Closed" },
];

/** I09 in the INTERNAL theme. Each finding status is its own case until case grouping exists. */
export function CasesView({
  rows,
  tab,
  selected,
  today,
}: {
  rows: readonly CaseRow[];
  tab: CaseTab;
  selected: string | null;
  today: string;
}) {
  const shown = rows.filter((row) => caseTab(row.status) === tab);
  const open = shown.find((row) => row.id === selected) ?? shown[0] ?? null;
  const soon = deadlinesThisWeek(rows, today);
  const columns: readonly Column<CaseRow>[] = [
    {
      key: "case",
      header: "Case",
      cell: (row) => (
        <a className={styles.caseLink} href={`/cases?tab=${tab}&case=${row.id}`} aria-current={row.id === open?.id ? "true" : undefined}>
          <span className={styles.mono}>{row.invoiceNumber}</span>
          <span className={styles.sub}>
            {row.customerName} · {row.carrier}
          </span>
        </a>
      ),
    },
    { key: "grounds", header: "Grounds", cell: (row) => groundsText(row) },
    { key: "amount", header: "Amount", kind: "numeric", cell: (row) => amountText(row) },
    {
      key: "stage",
      header: "Stage",
      cell: (row) => {
        const stage = STAGES[row.status];
        return stage === undefined ? row.status : <StatusPill tone={stage.tone}>{stage.label}</StatusPill>;
      },
    },
    { key: "deadline", header: "Next deadline", cell: (row) => <Deadline row={row} today={today} /> },
  ];
  return (
    <div className={styles.page}>
      <PageTitle
        title="Cases"
        meta="One case per customer, carrier and ground"
        actions={soon === 0 ? undefined : <StatusPill tone="warn">{soon === 1 ? "1 deadline in the next 7 days" : `${soon} deadlines in the next 7 days`}</StatusPill>}
      />
      <Notice tone="info" className={styles.notice} title="Each finding is its own case for now.">
        Grouping by customer, carrier and ground, and dispute packages, are not built yet.
      </Notice>
      <div className={styles.grid}>
        <section className={styles.card} aria-label="Cases">
          <div className={styles.tabs}>
            <TabLinks
              label="Case stage"
              links={TABS.map((item) => ({
                href: `/cases?tab=${item.id}`,
                label: item.label,
                current: item.id === tab,
                count: rows.filter((row) => caseTab(row.status) === item.id).length,
              }))}
            />
          </div>
          <Table
            label="Cases"
            stack
            columns={columns}
            rows={shown}
            rowKey={(row) => row.id}
            {...(open === null ? {} : { selected: open.id })}
            empty={rows.length === 0 ? "No cases yet. A finding becomes a case once it is validated." : "No cases in this view."}
          />
        </section>
        {open === null ? null : <CasePanel row={open} />}
      </div>
    </div>
  );
}

function CasePanel({ row }: { row: CaseRow }) {
  const stage = STAGES[row.status]?.label ?? row.status;
  return (
    <aside className={styles.side} aria-label="Selected case">
      <Panel title={`${row.invoiceNumber} · ${amountText(row)}`} side={row.carrier}>
        <Steps label="Case steps" layout="list" steps={caseSteps(row.status)} />
      </Panel>
      <Panel title="This case">
        <dl className={styles.facts}>
          {[
            ["Customer", row.customerName],
            ["Invoice", <span key="n" className={styles.mono}>{row.invoiceNumber}</span>],
            ["Grounds", groundsText(row)],
            ["Stage", stage],
            ["Approved by", row.approvalSource === null ? "—" : row.approvalSource === "customer" ? "Client" : "Staff"],
            ["Sent", row.sentOn ?? "Not sent"],
          ].map(([label, value]) => (
            <div key={String(label)} className={styles.fact}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p className={styles.note}>The send checks and the send itself are on the finding page.</p>
        <div className={styles.actions}>
          {row.findingId === null ? (
            <ButtonLink variant="secondary" href={`/customers/${row.customerId}`}>
              Open customer
            </ButtonLink>
          ) : (
            <ButtonLink variant="secondary" href={`/customers/${row.customerId}/findings/${row.findingId}`}>
              Open finding
            </ButtonLink>
          )}
          <Button variant="primary" disabled aria-describedby="package-note">
            Approve package
          </Button>
        </div>
        <p id="package-note" className={styles.note}>
          Dispute packages are not built yet.
        </p>
      </Panel>
    </aside>
  );
}

function Deadline({ row, today }: { row: CaseRow; today: string }) {
  const date = nextDeadline(row);
  if (date === null) return <span className={styles.dash}>—</span>;
  const days = daysUntil(date, today);
  if (days < 0) return <span className={styles.warn}>File-by passed {shortDate(date)}</span>;
  return <span className={days <= 7 ? styles.warn : undefined}>File by {shortDate(date)}</span>;
}

function amountText(row: CaseRow): string {
  return row.amount === null ? "—" : formatAmount(row.amount);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-20" as "Dec 20, 2026". */
export function shortDate(date: string): string {
  const [year, month, day] = date.split("-");
  return `${MONTHS[Number(month) - 1] ?? month} ${Number(day)}, ${year}`;
}
