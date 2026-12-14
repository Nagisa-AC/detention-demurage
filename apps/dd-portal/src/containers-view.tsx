import { chargeName } from "portal";
import type {
  Agreed,
  BilledCell,
  ChargeView,
  ContainerList,
  ContainerRecord,
  ContainerRow,
  FindingView,
  InvoiceFindings,
  OverviewMoney,
  StageTotal,
  TimelineEntry,
} from "portal";
import {
  AmountRow,
  Button,
  Chip,
  CodeText,
  ListPanel,
  PageTitle,
  SearchInput,
  SegmentLinks,
  StatTile,
  StatTiles,
  StatusDot,
  Table,
  TableCard,
  TabLinks,
  Timeline,
  type ChipTone,
  type Column,
} from "ui";
import { containerHref, formatMoney, invoiceHref } from "./model";
import { DetailNav, formatShortDate, statusTone } from "./views";

/**
 * P03 and P04. Every amount here is a result the portal server already built: billed printed totals and
 * the Overview's own per-invoice counted() results, added only for invoices wholly on one container. This
 * file formats them and never adds them up.
 */

export type ContainerFilter = "findings" | "dispute" | "clean";

const FILTERS: readonly { value: ContainerFilter | null; label: string }[] = [
  { value: null, label: "All" },
  { value: "findings", label: "With findings" },
  { value: "dispute", label: "In dispute" },
  { value: "clean", label: "Clean" },
];

export function isContainerFilter(value: string | undefined): value is ContainerFilter {
  return value === "findings" || value === "dispute" || value === "clean";
}

type Column3 = "carrier" | "terminal" | "drayage" | "chassis" | "unclassified";

const BILLER_COLUMNS: readonly { type: Column3; header: string; always: boolean }[] = [
  { type: "carrier", header: "Carrier", always: true },
  { type: "terminal", header: "Terminal", always: true },
  { type: "drayage", header: "Trucker", always: true },
  { type: "chassis", header: "Chassis", always: false },
  { type: "unclassified", header: "Other", always: false },
];

export function ContainerListView({
  list,
  rows,
  search,
  filter,
}: {
  list: ContainerList;
  rows: ContainerRow[];
  search: string;
  filter: ContainerFilter | null;
}) {
  const shown = filter === null ? rows : rows.filter((row) => row.filters[filter]);
  const shared = list.rows.filter((row) => row.shared > 0).length;
  const columns: Column<ContainerRow>[] = [
    {
      key: "container",
      header: "Container",
      cell: (row) => (
        <>
          <a className="code-link" href={containerHref(row.container)}>
            <CodeText>{row.container}</CodeText>
          </a>
          {row.bls.length === 0 ? null : <div className="cell-sub mono-sub">{row.bls.join(" · ")}</div>}
        </>
      ),
    },
    {
      key: "carrier",
      header: "Carrier · port",
      cell: (row) => (
        <>
          <div>{agreedText(row.carriers, "Multiple carriers")}</div>
          <div className="cell-sub">{agreedText(row.ports, "Multiple ports")}</div>
        </>
      ),
    },
    {
      key: "available",
      header: "Available",
      cell: (row) => (row.available.kind === "one" ? formatShortDate(row.available.value) : row.available.kind === "many" ? "Dates differ" : "—"),
    },
    ...BILLER_COLUMNS.filter((column) => column.always || list.rows.some((row) => hasCell(row.billed[column.type]))).map(
      (column): Column<ContainerRow> => ({
        key: column.type,
        header: column.header,
        kind: "numeric",
        cell: (row) => <BilledText cell={row.billed[column.type]} contractOnly={column.type === "drayage" || column.type === "chassis"} />,
      }),
    ),
    { key: "owe", header: "May not owe", kind: "numeric", cell: (row) => <StageText totals={row.validated} unallocated={row.unallocated} /> },
    {
      key: "status",
      header: "Status",
      stackLead: true,
      cell: (row) => (
        <>
          <StatusDot tone={primaryTone(row.status.primary)}>{row.status.primary}</StatusDot>
          {row.status.others.length === 0 ? null : (
            <div className="cell-sub">{row.status.others.map((item) => `${item.count} ${item.label.toLowerCase()}`).join(" · ")}</div>
          )}
          {row.status.contractChecksOnly ? <div className="cell-sub">Contract checks only</div> : null}
          {row.shared > 0 ? <div className="cell-sub">{sharedLine(row.shared)}</div> : null}
        </>
      ),
    },
  ];
  return (
    <div className="stack">
      <PageTitle
        eyebrow={`Containers · ${list.rows.length}`}
        title="Every container, every charge"
        actions={
          <form className="search-form" action="/containers" method="get" role="search">
            <SearchInput label="Search container, B/L or invoice" name="q" defaultValue={search} placeholder="Container, B/L or invoice" />
            {filter === null ? null : <input type="hidden" name="show" value={filter} />}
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
              label="Show"
              links={FILTERS.map((item) => ({
                href: listHref(search, item.value),
                label: `${item.label} ${item.value === null ? rows.length : rows.filter((row) => row.filters[item.value as ContainerFilter]).length}`,
                current: item.value === filter,
              }))}
            />
            <span className="party-key">
              <Chip tone="carrier">Carrier</Chip>
              <Chip tone="terminal">Terminal</Chip>
              <Chip tone="trucker">Trucker</Chip>
            </span>
          </div>
        }
      >
        <Table stack="beside" className="container-rows beside-rows" label="Containers" columns={columns} rows={shown} rowKey={(row) => row.container} empty="No containers match." />
      </TableCard>
      <ListNotes list={list} shared={shared} />
    </div>
  );
}

function ListNotes({ list, shared }: { list: ContainerList; shared: number }) {
  const notes: string[] = [];
  if (shared > 0) {
    notes.push(
      `${count(shared, "container has", "containers have")} an invoice that also covers another container or has a charge with no container number. That invoice's amounts are in no container total; they are on its invoice page.`,
    );
  }
  if (list.unplaced > 0) {
    notes.push(
      `Some past disputes or recoveries can't be placed on a container right now (${count(list.unplaced, "invoice", "invoices")}). They stay on the Invoices page.`,
    );
  }
  if (list.notAudited > 0) notes.push(`${count(list.notAudited, "invoice is", "invoices are")} not audited and on no container. The reasons are on the Invoices page.`);
  if (notes.length === 0) return null;
  return (
    <div className="list-notes">
      {notes.map((note) => (
        <p key={note}>
          {note} <a href="/invoices">Invoices</a>
        </p>
      ))}
      <p>Containers are grouped by container number. One container can include invoices from more than one shipment.</p>
    </div>
  );
}

export function ContainerRecordView({ record }: { record: ContainerRecord }) {
  const companies = new Set(record.invoices.map((invoice) => invoice.fromName ?? invoice.id)).size;
  const eyebrow = [
    "Container",
    agreedText(record.carriers, "Multiple carriers", ""),
    record.bls.length === 0 ? "" : `B/L ${record.bls.join(", ")}`,
    agreedText(record.ports, "Multiple ports", ""),
  ]
    .filter((part) => part !== "")
    .join(" · ");
  return (
    <div className="stack">
      <DetailNav list="containers" current={record.container} />
      <PageTitle
        eyebrow={eyebrow}
        title={<span className="mono-title">{record.container}</span>}
        meta={
          <span className="muted">
            {count(record.invoices.length, "invoice", "invoices")} from {count(companies, "company", "companies")}. This record is grouped by
            container number and may include invoices from more than one shipment.
          </span>
        }
      />
      <StatTiles aria-label="Container totals">
        <StatTile label="Billed" value={moneyText(record.billed)} sub={record.billedLeftOut > 0 ? `${count(record.billedLeftOut, "invoice", "invoices")} not included` : undefined} />
        <StatTile label="Validated" value={<StageText totals={record.validated} unallocated={record.unallocated.validated} />} />
        <StatTile label="Under dispute" value={<StageText totals={record.dispute} unallocated={record.unallocated.dispute} />} />
        <StatTile label="Recovered" value={moneyText(record.recovered)} />
      </StatTiles>
      <RecordNotes record={record} />
      <div className="have" aria-label="What we have">
        <b>What we have</b>
        {haveChips(record).map((chip) => (
          <Chip key={chip.label} tone={chip.tone}>
            {chip.label}
          </Chip>
        ))}
      </div>
      <TabLinks
        label="Container record"
        links={[
          { href: containerHref(record.container), label: "Record", current: true },
          { href: "#invoices", label: "Invoices", count: record.invoices.length },
          { href: "#evidence", label: "Evidence", soon: true },
          { href: "#disputes", label: "Disputes", soon: true },
        ]}
      />
      <div className="record-grid">
        <ListPanel title="What happened" side={`from ${count(record.invoices.length, "invoice", "invoices")}`}>
          <TimelineGroup title="Dates on the invoices" entries={record.invoiceDates} />
          <TimelineGroup title="Charged dates" entries={record.lineDates} />
          <p className="panel-note">Tracking events (discharge, gate, delivery and empty return) are coming soon.</p>
        </ListPanel>
        <div className="stack">
          <ListPanel title="Every charge">
            <Table stack="beside" className="charge-rows beside-rows" label="Every charge" columns={chargeColumns} rows={record.charges} rowKey={(row) => row.key} empty="No charges." />
          </ListPanel>
          <ListPanel
            title="Findings"
            side={
              <>
                <Button variant="primary" disabled aria-describedby="approve-soon">
                  Approve disputes
                </Button>
                <span id="approve-soon" className="sr-only">
                  Coming soon.
                </span>
              </>
            }
          >
            {record.findings.length === 0 ? <AmountRow title="No findings on this container." /> : record.findings.map((group) => <FindingGroup key={group.invoiceId} group={group} />)}
          </ListPanel>
          <ListPanel title="Contract terms used">
            <p className="panel-note">Coming soon.</p>
          </ListPanel>
          <ListPanel id="invoices" title="Invoices on this container">
            <Table
              stack="beside"
              className="beside-rows"
              label="Invoices on this container"
              columns={invoiceColumns}
              rows={record.invoices}
              rowKey={(row) => row.id}
              empty="No invoices."
            />
          </ListPanel>
        </div>
      </div>
    </div>
  );
}

export function MissingContainer() {
  return (
    <div className="stack">
      <DetailNav list="containers" current={null} />
      <PageTitle eyebrow="Containers" title="That container isn't in your account." />
    </div>
  );
}

const chargeColumns: readonly Column<ChargeView>[] = [
  {
    key: "from",
    header: "From",
    cell: (row) => (
      <>
        <Chip tone={toneOf(row.type)}>{row.fromName ?? "Unknown"}</Chip>
        <div className="cell-sub">
          <a className="code-link" href={invoiceHref(row.invoiceId)}>
            <CodeText>{row.invoiceNumber}</CodeText>
          </a>
        </div>
      </>
    ),
  },
  {
    key: "charge",
    header: "Charge",
    cell: (row) => (
      <>
        <div>{chargeName(row.charge)}</div>
        <div className="cell-sub">{rangeText(row.chargedFrom, row.chargedFrom === row.chargedTo ? null : row.chargedTo)}</div>
      </>
    ),
  },
  { key: "billed", header: "Billed", kind: "numeric", cell: (row) => formatMoney(row.amount, row.currency) },
  {
    key: "findings",
    header: "Findings",
    cell: (row) =>
      row.statuses.length > 0 ? (
        <span className="dots">
          {row.statuses.map((label) => (
            <StatusDot key={label} tone={statusTone(label)}>
              {label}
            </StatusDot>
          ))}
        </span>
      ) : row.type === "drayage" || row.type === "chassis" ? (
        <span className="muted">Contract checks only</span>
      ) : (
        <span className="muted">—</span>
      ),
  },
];

const invoiceColumns: readonly Column<ContainerRecord["invoices"][number]>[] = [
  {
    key: "invoice",
    header: "Invoice",
    cell: (row) => (
      <a className="code-link" href={invoiceHref(row.id)}>
        <CodeText>{row.number}</CodeText>
      </a>
    ),
  },
  { key: "from", header: "From", cell: (row) => <Chip tone={toneOf(row.type)}>{row.fromName ?? "Unknown"}</Chip> },
  {
    key: "shipment",
    header: "B/L · port",
    cell: (row) => (
      <>
        <div className="mono-sub">{row.bl ?? "—"}</div>
        <div className="cell-sub">{row.port ?? "—"}</div>
      </>
    ),
  },
  {
    key: "status",
    header: "Status",
    stackLead: true,
    cell: (row) => (
      <>
        <StatusDot tone={statusTone(row.status)}>{row.status}</StatusDot>
        {row.type === "drayage" || row.type === "chassis" ? <div className="cell-sub">Contract checks only</div> : null}
        {row.shared ? <div className="cell-sub">Also covers another container. Not in these totals.</div> : null}
      </>
    ),
  },
];

function RecordNotes({ record }: { record: ContainerRecord }) {
  const notes: string[] = [];
  if (record.shared > 0) {
    notes.push(
      `${count(record.shared, "invoice also covers", "invoices also cover")} another container or has a charge with no container number, so its amounts are not in these totals. Its charges for this container are listed below.`,
    );
  }
  const confirming = [...record.validated, ...record.dispute].reduce((sum, item) => sum + item.changed + item.pending, 0) + record.unallocated.validated + record.unallocated.dispute;
  if (confirming > 0) notes.push(`${count(confirming, "invoice's amount is", "invoices' amounts are")} being confirmed and not included yet.`);
  if (record.accepted.findings > 0) {
    notes.push(
      record.accepted.outstanding !== null && record.accepted.outstanding.length > 0
        ? `${count(record.accepted.findings, "finding", "findings")} accepted, awaiting recovery: ${moneyText(record.accepted.outstanding)}.`
        : `${count(record.accepted.findings, "finding", "findings")} accepted, awaiting recovery.`,
    );
  }
  const history =
    record.historyLeftOut > 0
      ? `${count(record.historyLeftOut, "invoice was", "invoices were")} corrected after some accepted or recovered amounts, so those amounts can't be placed on this container. They are not in these totals and stay on the invoice's page.`
      : null;
  if (notes.length === 0 && history === null) return null;
  return (
    <div className="list-notes">
      {notes.map((note) => (
        <p key={note}>{note}</p>
      ))}
      {history === null ? null : (
        <p>
          {history} <a href="/invoices">Invoices</a>
        </p>
      )}
    </div>
  );
}

function TimelineGroup({ title, entries }: { title: string; entries: readonly TimelineEntry[] }) {
  return (
    <section className="timeline-group" aria-label={title}>
      <h3>{title}</h3>
      {entries.length === 0 ? (
        <p className="panel-note">None on the approved invoices.</p>
      ) : (
        <Timeline
          label={title}
          items={entries.map((entry, index) => ({
            key: `${entry.invoiceNumber}-${entry.label}-${index}`,
            when: rangeText(entry.date, entry.until),
            title: entry.label,
            source: [`Invoice ${entry.invoiceNumber}`, entry.bl === null ? null : `B/L ${entry.bl}`, entry.shared ? "this invoice also covers another container" : null]
              .filter(Boolean)
              .join(" · "),
            tone: entry.shared ? "neutral" : "info",
          }))}
        />
      )}
    </section>
  );
}

function FindingGroup({ group }: { group: InvoiceFindings }) {
  const head = (
    <div className="finding-group-head">
      Invoice{" "}
      <a className="code-link" href={invoiceHref(group.invoiceId)}>
        <CodeText>{group.invoiceNumber}</CodeText>
      </a>
      {group.shared ? <span className="muted"> · also covers another container</span> : null}
    </div>
  );
  return (
    <div className="finding-group">
      {head}
      {group.onLines.map((finding, index) => (
        <FindingLine key={`l${index}`} finding={finding} where="On this container's charges" />
      ))}
      {group.acrossContainers.map((finding, index) => (
        <FindingLine key={`a${index}`} finding={finding} where="On charges for this and other containers" hideAmount />
      ))}
      {group.invoiceWide.map((finding, index) => (
        <FindingLine key={`w${index}`} finding={finding} where="On the whole invoice" />
      ))}
      {group.earlier.map((finding, index) => (
        <FindingLine key={`e${index}`} finding={finding} where="Found on an earlier version of this invoice" />
      ))}
    </div>
  );
}

function FindingLine({ finding, where, hideAmount = false }: { finding: FindingView; where: string; hideAmount?: boolean }) {
  const recovered = finding.status === "Recovered" || finding.status === "Partially recovered";
  // A finding across containers has one amount for all of them, so it is shown on the invoice page only.
  const amount = hideAmount
    ? null
    : recovered
    ? moneyText(finding.recovered)
    : finding.amount === null || finding.currency === null
      ? null
      : formatMoney(finding.amount, finding.currency);
  return (
    <AmountRow
      title={finding.title}
      sub={[finding.reason, `Rule ${finding.rule} v${finding.ruleVersion}`].filter(Boolean).join(" · ")}
      amount={amount}
      amountNote={hideAmount ? "Amount on the invoice page" : amount === null ? (finding.amountNote === "being_reviewed" ? "Being reviewed" : "Amount being confirmed") : null}
    >
      <div className="finding-status">
        <StatusDot tone={statusTone(finding.status)}>{finding.status}</StatusDot>
        <span>{where}</span>
      </div>
    </AmountRow>
  );
}

function BilledText({ cell, contractOnly }: { cell: BilledCell; contractOnly: boolean }) {
  // "nil": on a phone the stacked list leaves out a biller column with nothing in it (globals.css).
  if (!hasCell(cell)) return <span className="muted nil">—</span>;
  return (
    <>
      <div>{cell.amounts.length === 0 ? "Not included" : moneyText(cell.amounts)}</div>
      {cell.leftOut > 0 ? <div className="cell-sub">{count(cell.leftOut, "invoice", "invoices")} not included</div> : null}
      {contractOnly ? <div className="cell-sub">Contract checks only</div> : null}
    </>
  );
}

/** A stage total per currency. Nothing calculable yet reads "Amount being confirmed", never $0. */
function StageText({ totals, unallocated }: { totals: readonly StageTotal[]; unallocated: number }) {
  const known = totals.filter((item) => item.invoices > 0);
  const waiting = totals.reduce((sum, item) => sum + item.changed + item.pending, 0) + unallocated;
  if (known.length === 0 && waiting === 0) return <span className="muted nil">—</span>;
  if (known.length === 0) return <span className="confirming">Amount being confirmed</span>;
  return (
    <>
      <span className="found">{known.map((item) => formatMoney(item.amount, item.currency)).join(" · ")}</span>
      {waiting > 0 ? <span className="cell-sub block">+ {count(waiting, "invoice", "invoices")} being confirmed</span> : null}
    </>
  );
}

function haveChips(record: ContainerRecord): { label: string; tone: ChipTone }[] {
  const types = new Set(record.invoices.map((invoice) => invoice.type));
  const chips: { label: string; tone: ChipTone }[] = [];
  if (types.has("carrier")) chips.push({ label: "✓ Carrier invoice", tone: "carrier" });
  if (types.has("terminal")) chips.push({ label: "✓ Terminal invoice", tone: "terminal" });
  if (types.has("drayage")) chips.push({ label: "✓ Trucker invoice · contract checks only", tone: "trucker" });
  if (types.has("chassis")) chips.push({ label: "✓ Chassis invoice · contract checks only", tone: "trucker" });
  if (types.has("unclassified")) chips.push({ label: "✓ Other invoice", tone: "tag" });
  return chips;
}

function hasCell(cell: BilledCell): boolean {
  return cell.amounts.length > 0 || cell.leftOut > 0;
}

function toneOf(type: ChargeView["type"]): ChipTone {
  if (type === "carrier") return "carrier";
  if (type === "terminal") return "terminal";
  if (type === "drayage" || type === "chassis") return "trucker";
  return "tag";
}

function primaryTone(label: string) {
  if (label === "In dispute") return statusTone("Under dispute");
  if (label === "With findings") return statusTone("Validated");
  return statusTone(label);
}

function agreedText(value: Agreed, many: string, none = "—"): string {
  if (value.kind === "one") return value.value;
  if (value.kind === "many") return many;
  return none;
}

function moneyText(list: readonly OverviewMoney[]): string {
  return list.length === 0 ? "—" : list.map((item) => formatMoney(item.amount, item.currency)).join(" · ");
}

function rangeText(from: string, until: string | null): string {
  return until === null ? formatShortDate(from) : `${formatShortDate(from)} – ${formatShortDate(until)}`;
}

function sharedLine(shared: number): string {
  return `${count(shared, "shared invoice", "shared invoices")} not in totals`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function listHref(search: string, filter: ContainerFilter | null): string {
  const params = new URLSearchParams();
  if (search !== "") params.set("q", search);
  if (filter !== null) params.set("show", filter);
  const query = params.toString();
  return query === "" ? "/containers" : `/containers?${query}`;
}
