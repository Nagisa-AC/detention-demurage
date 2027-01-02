import { chargeName } from "portal";
import type { Agreed, BillerType, ChargeView, ContainerRecord, FindingView, InvoiceFindings, OverviewMoney, StageTotal, TimelineEntry } from "portal";
import { Icon } from "./icons";
import { containerFindingValue, type ContainerPage, type FindingValue } from "./model";
import { Badge, Box, InvoiceTable } from "./records-view";
import { anyAboveZero, containerHref, countOf, findingStatus, formatRange, invoiceHref, shortMoney, shortMoneyList, type InvoiceRow } from "./records";

/**
 * A container's pages. Every amount here is a result the portal server already built: printed totals and
 * the per-invoice counted amounts, added only for invoices wholly on this container. This file formats
 * them and never adds them up.
 */

export type ContainerSection = "record" | "invoices" | "findings";

export function isContainerSection(value: string): value is "invoices" | "findings" {
  return value === "invoices" || value === "findings";
}

export function ContainerRecordView({ page, section }: { page: ContainerPage; section: ContainerSection }) {
  const { record } = page;
  const companies = new Set(record.invoices.map((invoice) => invoice.fromName ?? invoice.id)).size;
  const eyebrow = ["Container", agreedText(record.carriers, "Multiple carriers"), agreedText(record.ports, "Multiple ports"), record.bls.length === 0 ? "" : `B/L ${record.bls.join(", ")}`]
    .filter((part) => part !== "")
    .join(" · ");
  const findingCount = record.findings.reduce((sum, group) => sum + allFindings(group).length, 0);
  const share = shareLine(record);
  const tabs: { section: ContainerSection; label: string }[] = [
    { section: "record", label: "Record" },
    { section: "invoices", label: `Invoices ${record.invoices.length}` },
    { section: "findings", label: `Findings ${findingCount}` },
  ];
  const notes = recordNotes(record);
  const found = (
    <Box title="Findings">
      {record.findings.length === 0 ? (
        <p className="w-pad">No findings on this container.</p>
      ) : (
        record.findings.map((group) => <FindingGroup key={group.invoiceId} group={group} invoice={page.invoices.find((row) => row.id === group.invoiceId)} />)
      )}
    </Box>
  );
  return (
    <div className="w-wrap w-stack w-page w-record">
      <a className="w-text w-back" href="/containers">
        All containers
      </a>
      <div className="w-title">
        <div>
          <p className="w-eyebrow">{eyebrow}</p>
          <h1>
            <span className="w-serial">{record.container}</span>
          </h1>
          <p className="w-hint">
            {countOf(record.invoices.length, "invoice")} from {countOf(companies, "company", "companies")}.{share === null ? "" : ` ${share}`}
          </p>
        </div>
        <dl className="w-stats">
          <div>
            <dt>Billed</dt>
            <dd className={record.billed.length > 1 ? "w-words" : undefined}>{record.billed.length === 0 ? "—" : shortMoneyList(record.billed)}</dd>
            {record.billedLeftOut > 0 ? <dd className="w-statnote">{countOf(record.billedLeftOut, "invoice")} not included</dd> : null}
          </div>
          {hasStage(record.validated, record.unallocated.validated) ? (
            <div>
              <dt>May not owe</dt>
              <Stage totals={record.validated} unallocated={record.unallocated.validated} tone="w-red" />
            </div>
          ) : null}
          <div>
            <dt>With the carrier</dt>
            {hasStage(record.dispute, record.unallocated.dispute) ? (
              <Stage totals={record.dispute} unallocated={record.unallocated.dispute} />
            ) : (
              <dd>{shortMoney("0.00", record.billed.length === 1 ? (record.billed[0]?.currency ?? "USD") : "USD")}</dd>
            )}
          </div>
          {anyAboveZero(record.recovered) ? (
            <div>
              <dt>Confirmed savings</dt>
              <dd className={record.recovered.length > 1 ? "w-green w-words" : "w-green"}>{shortMoneyList(record.recovered)}</dd>
            </div>
          ) : null}
        </dl>
      </div>
      <div className="w-box w-docs">
        <b>What we have</b>
        {haveLabels(record).map((label) => (
          <span key={label}>
            <Icon name="Check" size={15} />
            {label}
          </span>
        ))}
      </div>
      <nav className="w-tabs" aria-label="Container views">
        {tabs.map((tab) => (
          <a key={tab.section} href={containerHref(record.container, tab.section === "record" ? undefined : tab.section)} aria-current={tab.section === section ? "page" : undefined}>
            {tab.label}
          </a>
        ))}
      </nav>
      {section === "invoices" ? (
        <Box title="Invoices on this container">
          <InvoiceTable rows={page.invoices} year={null} caption={`Invoices on ${record.container}`} />
        </Box>
      ) : section === "findings" ? (
        found
      ) : (
        <div className="w-record-grid">
          <Box title="What happened" side={<span>from {countOf(record.invoices.length, "invoice")}</span>}>
            <History record={record} />
          </Box>
          <div className="w-stack">
            <Box title="Every charge">
              <Charges record={record} />
            </Box>
            {found}
          </div>
        </div>
      )}
      {notes.length === 0 ? null : (
        <div className="w-footnotes">
          {notes.map((note) => (
            <p className="w-note" key={note}>
              {note}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** "$1,000 of $2,300 may not be owed." Only when both are one exact amount in the same currency, with nothing left out. */
function shareLine(record: ContainerRecord): string | null {
  const [billed] = record.billed;
  const [open] = record.validated;
  if (record.billed.length !== 1 || record.validated.length !== 1 || billed === undefined || open === undefined) return null;
  if (record.billedLeftOut > 0 || record.shared > 0 || record.unallocated.validated > 0) return null;
  if (open.invoices === 0 || open.changed > 0 || open.pending > 0 || open.currency !== billed.currency) return null;
  return `${shortMoney(open.amount, open.currency)} of ${shortMoney(billed.amount, billed.currency)} may not be owed.`;
}

function hasStage(totals: readonly StageTotal[], unallocated: number): boolean {
  return unallocated > 0 || totals.some((item) => item.invoices + item.changed + item.pending > 0);
}

/** A stage total per currency. With nothing provable yet it reads "Unknown", never $0. */
function Stage({ totals, unallocated, tone }: { totals: readonly StageTotal[]; unallocated: number; tone?: string }) {
  const known: OverviewMoney[] = totals.filter((item) => item.invoices > 0);
  const waiting = totals.reduce((sum, item) => sum + item.changed + item.pending, 0) + unallocated;
  const classes = [tone ?? "", known.length === 1 ? "" : "w-words"].filter((name) => name !== "").join(" ");
  return (
    <>
      <dd className={classes === "" ? undefined : classes}>{known.length === 0 ? "Unknown" : shortMoneyList(known)}</dd>
      {known.length > 0 && waiting > 0 ? <dd className="w-statnote">+ {countOf(waiting, "invoice")} being confirmed</dd> : null}
    </>
  );
}

function haveLabels(record: ContainerRecord): string[] {
  const kinds: readonly { type: BillerType; one: string; note: string }[] = [
    { type: "carrier", one: "carrier", note: "" },
    { type: "terminal", one: "terminal", note: "" },
    { type: "drayage", one: "trucker", note: " · contract checks only" },
    { type: "chassis", one: "chassis", note: " · contract checks only" },
    { type: "unclassified", one: "other", note: "" },
  ];
  return kinds.flatMap(({ type, one, note }) => {
    const n = record.invoices.filter((invoice) => invoice.type === type).length;
    if (n === 0) return [];
    return [`${n > 1 ? countOf(n, `${one} invoice`) : `${one.charAt(0).toUpperCase()}${one.slice(1)} invoice`}${note}`];
  });
}

/** Dates printed on the invoices and the days they charge for, in order. Each names its invoice. */
function History({ record }: { record: ContainerRecord }) {
  const entries = [...record.invoiceDates.map((entry) => ({ entry, charged: false })), ...record.lineDates.map((entry) => ({ entry, charged: true }))].sort((left, right) =>
    left.entry.date.localeCompare(right.entry.date),
  );
  if (entries.length === 0) return <p className="w-pad">No dates on the approved invoices.</p>;
  // One container number can be on more than one shipment. Then each entry keeps its own bill of lading.
  const several = record.bls.length > 1;
  return (
    <ol className="w-timeline">
      {entries.map(({ entry, charged }, index) => {
        const invoice = invoiceFor(record, entry);
        const flagged = charged && invoice !== null && record.findings.some((group) => group.invoiceId === invoice.id && group.onLines.length > 0);
        const tone = flagged ? "w-flag" : charged && invoice?.type === "terminal" ? "w-storage" : undefined;
        return (
          <li key={index} className={tone}>
            <span>{formatRange(entry.date, entry.until)}</span>
            <div>
              {entry.label}
              <small>
                Invoice{" "}
                {invoice === null ? (
                  entry.invoiceNumber
                ) : (
                  <a className="w-clink" href={invoiceHref(invoice.id)}>
                    {entry.invoiceNumber}
                  </a>
                )}
                {several && entry.bl !== null ? ` · B/L ${entry.bl}` : ""}
                {entry.shared ? " · this invoice also covers another container" : ""}
              </small>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** The invoice an entry names, when exactly one invoice on this container has that number. */
function invoiceFor(record: ContainerRecord, entry: TimelineEntry): ContainerRecord["invoices"][number] | null {
  const matches = record.invoices.filter((invoice) => invoice.number === entry.invoiceNumber);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function tagClass(type: ChargeView["type"]): string {
  if (type === "carrier") return "w-tag w-carrier";
  if (type === "terminal") return "w-tag w-terminal";
  return "w-tag";
}

function Charges({ record }: { record: ContainerRecord }) {
  if (record.charges.length === 0) return <p className="w-pad">No charges.</p>;
  return (
    <table className="w-charges">
      <caption className="w-sr">Charges for {record.container}</caption>
      <thead>
        <tr>
          <th scope="col">From</th>
          <th scope="col">Charge</th>
          <th scope="col" className="w-num">
            Billed
          </th>
        </tr>
      </thead>
      <tbody>
        {record.charges.map((row) => {
          const labels = row.statuses.map((status) => findingStatus(status).label);
          const under = labels.length > 0 ? labels.join(" · ") : row.type === "drayage" || row.type === "chassis" ? "Contract checks only" : null;
          return (
            <tr key={row.key}>
              <th scope="row">
                <a className="w-bill-name" href={invoiceHref(row.invoiceId)}>
                  <span className={tagClass(row.type)}>{row.fromName ?? "Unknown"}</span>
                  <small>{row.invoiceNumber}</small>
                </a>
              </th>
              <td>
                {chargeName(row.charge)}
                <small>{formatRange(row.chargedFrom, row.chargedTo)}</small>
                {under === null ? null : <small>{under}</small>}
              </td>
              <td className="w-num">{shortMoney(row.amount, row.currency)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function allFindings(group: InvoiceFindings): { finding: FindingView; where: string }[] {
  return [
    ...group.onLines.map((finding) => ({ finding, where: "On this container’s charges" })),
    ...group.acrossContainers.map((finding) => ({ finding, where: "On charges for this and other containers" })),
    ...group.invoiceWide.map((finding) => ({ finding, where: "On the whole invoice" })),
    ...group.earlier.map((finding) => ({ finding, where: "Found on an earlier version of this invoice" })),
  ];
}

/**
 * One invoice's findings. An amount is printed here only when it can safely be placed on this container
 * (see containerFindingValue): never from an earlier version of the invoice, never for an invoice that also
 * covers another container, and never for two findings. Otherwise the invoice's page has the amount, once.
 */
function FindingGroup({ group, invoice }: { group: InvoiceFindings; invoice: InvoiceRow | undefined }) {
  const list = allFindings(group);
  const value = containerFindingValue(group, invoice);
  const alone = value !== null;
  return (
    <div className="w-finding-group">
      <div className="w-finding-head">
        Invoice{" "}
        <a className="w-clink" href={invoiceHref(group.invoiceId)}>
          {group.invoiceNumber}
        </a>
        {group.shared ? " · also covers another container" : ""}
        {alone ? "" : " · amounts are on the invoice’s page"}
      </div>
      {list.map(({ finding, where }, index) => (
        <div className="w-finding" key={index}>
          <div>
            <h3>{finding.title}</h3>
            <p>{finding.reason}</p>
            <small>{where}</small>
          </div>
          <div className="w-finding-value">
            {value === null ? null : <FindingAmount value={value} />}
            <Badge status={findingStatus(finding.status)} />
          </div>
        </div>
      ))}
    </div>
  );
}

function FindingAmount({ value }: { value: FindingValue }) {
  if (value.kind === "confirmed") return <b className="w-green">{shortMoneyList(value.list)} confirmed</b>;
  if (value.kind === "amount") return <b className="w-red">{shortMoney(value.amount, value.currency)}</b>;
  if (value.kind === "unknown") return <b className="w-red">Amount unknown</b>;
  return null;
}

function recordNotes(record: ContainerRecord): string[] {
  const notes: string[] = ["This record is grouped by container number and may include invoices from more than one shipment."];
  if (record.shared > 0) {
    notes.push(
      `${record.shared === 1 ? "1 invoice also covers" : `${record.shared} invoices also cover`} another container or has a charge with no container number, so its amounts are not in these totals. Its charges for this container are listed here.`,
    );
  }
  if (record.accepted.findings > 0) {
    const owed = record.accepted.outstanding;
    notes.push(
      owed !== null && owed.length > 0
        ? `${shortMoneyList(owed)} agreed by the carrier, still awaiting proof.`
        : `${countOf(record.accepted.findings, "finding")} agreed by the carrier, still awaiting proof.`,
    );
  }
  if (record.bls.length > 1) {
    // Bills of lading that differ are kept, each with the invoice it comes from.
    const bls = record.invoices.filter((invoice) => invoice.bl !== null).map((invoice) => `${invoice.bl} (invoice ${invoice.number})`);
    notes.push(`The invoices name different bills of lading: ${bls.join(", ")}.`);
  }
  if (record.ports.kind === "many") {
    // Ports that disagree are shown with the invoice each comes from, never merged into one.
    const ports = record.invoices.filter((invoice) => invoice.port !== null).map((invoice) => `${invoice.port} (invoice ${invoice.number})`);
    notes.push(`The invoices name different ports: ${ports.join(", ")}.`);
  }
  if (record.historyLeftOut > 0) {
    notes.push(
      `${record.historyLeftOut === 1 ? "1 invoice was" : `${record.historyLeftOut} invoices were`} corrected after some agreed or confirmed amounts, so those amounts can’t be placed on this container. They are not in these totals and stay on the invoice’s page, under Invoices.`,
    );
  }
  return notes;
}

function agreedText(value: Agreed, many: string): string {
  if (value.kind === "one") return value.value;
  if (value.kind === "many") return many;
  return "";
}
