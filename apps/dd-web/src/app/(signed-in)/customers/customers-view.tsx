"use client";

import { useMemo, useState } from "react";
import { Button, Money, PageTitle, SearchInput, StatTile, StatTiles, StatusPill, Table, type Column } from "ui";
import { initials } from "../../../initials";
import { formatAmount } from "../../../review-format";
import { RECOVERED_NOTE, recoveredText, type RecoveredAmount } from "../../../recovered-view";
import type { LatestChecks } from "../../../rules-run";
import { AddCustomerDrawer } from "./add-customer-form";
import styles from "./customers.module.css";

export type CustomerListRow = {
  id: string;
  displayName: string;
  configId: string;
  version: number | null;
  fee: string | null;
  validUntil: string | null;
  unreadable: boolean;
  invoiceCount: number;
  approvedCount: number;
  checks: LatestChecks | null;
  /** Recovered for this customer, one total per currency. Empty when nothing was recorded. */
  recovered: RecoveredAmount[];
};

export function CustomersView({ rows, recovered }: { rows: CustomerListRow[]; recovered: RecoveredAmount[] }) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("disputable");
  const [adding, setAdding] = useState(false);
  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => {
    const filtered = rows.filter((row) => {
      if (needle === "") return true;
      return row.displayName.toLowerCase().includes(needle) || row.configId.toLowerCase().includes(needle);
    });
    return filtered.sort((left, right) => compareRows(left, right, sort));
  }, [rows, needle, sort]);
  const stats = portfolio(rows);

  return (
    <>
      <PageTitle
        title="Customers"
        meta={`${rows.length} ${rows.length === 1 ? "customer" : "customers"}`}
        actions={
          <Button variant="primary" aria-expanded={adding} aria-haspopup="dialog" onClick={() => setAdding(true)}>
            Add customer
          </Button>
        }
      />
      <AddCustomerDrawer open={adding} onClose={() => setAdding(false)} />
      <StatTiles className={styles.tiles}>
        <StatTile label="Disputable" value={<TileMoney amount={stats.disputable} currency={stats.currency} />} sub="Day 1 · latest checks" />
        <StatTile
          label="Invoices"
          value={stats.invoices}
          sub={`${stats.approved} approved · ${stats.waiting} waiting for review`}
        />
        <StatTile label="Open cases" value="—" sub="—" />
        <StatTile label="Recovered" value={<RecoveredTile totals={recovered} />} sub={RECOVERED_NOTE} />
      </StatTiles>
      <div className={styles.filters}>
        <div className={styles.filter}>
          <span className={styles.filterLabel} aria-hidden="true">
            Search
          </span>
          <SearchInput
            id="customer-search"
            label="Search"
            name="q"
            className={styles.search}
            value={query}
            placeholder="Customer or config id"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className={styles.filter}>
          <label className={styles.filterLabel} htmlFor="customer-sort">
            Sort by
          </label>
          <select id="customer-sort" className={styles.select} value={sort} onChange={(event) => setSort(event.target.value)}>
            <option value="disputable">Most disputable</option>
            <option value="name">Name</option>
          </select>
        </div>
        <div className={styles.count}>
          {shown.length} {shown.length === 1 ? "customer" : "customers"}
        </div>
      </div>
      <div className={styles.tableCard}>
        <Table
          stack="beside"
          label="Customers"
          columns={COLUMNS}
          rows={shown}
          rowKey={(row) => row.id}
          empty={rows.length === 0 ? "No customers yet." : "No customers match."}
        />
        <div className={styles.foot}>Disputable uses the latest day 1 checks for each customer</div>
      </div>
    </>
  );
}

const dash = <span className={styles.dash}>—</span>;

const COLUMNS: readonly Column<CustomerListRow>[] = [
  {
    key: "customer",
    header: "Customer",
    cell: (row) => (
      <a className={styles.customer} href={`/customers/${row.id}`}>
        <span className={styles.badge} aria-hidden="true">
          {initials(row.displayName)}
        </span>
        <span>
          <span className={styles.name}>{row.displayName}</span>
          <span className={styles.configId}>{row.configId}</span>
        </span>
      </a>
    ),
  },
  { key: "settings", header: "Settings", cell: (row) => settingsCell(row) },
  { key: "invoices", header: "Invoices", kind: "numeric", cell: (row) => row.invoiceCount },
  { key: "disputable", header: "Disputable", kind: "numeric", cell: (row) => disputableCell(row.checks) },
  { key: "recovered", header: "Recovered", kind: "numeric", cell: (row) => recoveredText(row.recovered) },
  { key: "authorization", header: "Authorization", cell: (row) => authorizationCell(row) },
  { key: "deadline", header: "Next deadline", cell: () => dash },
];

function TileMoney({ amount, currency }: { amount: string; currency: string | null }) {
  if (amount === "—") return "—";
  return <Money amount={amount} size="headline" {...(currency === null || currency === "" ? {} : { currency })} />;
}

/** One currency shows like the other money tiles. None is 0.00, and several are listed, as recoveredText writes them. */
function RecoveredTile({ totals }: { totals: readonly RecoveredAmount[] }) {
  const only = totals.length === 1 ? totals[0] : undefined;
  if (only !== undefined) return <Money amount={formatAmount(only.amount)} currency={only.currency} size="headline" />;
  return <span className={totals.length === 0 ? undefined : styles.tileWords}>{recoveredText(totals)}</span>;
}

/** No authorization on file is "Not signed", as on I02. Settings that cannot be read say nothing about it. */
function authorizationCell(row: CustomerListRow) {
  if (row.validUntil !== null) return `Valid to ${row.validUntil}`;
  if (row.unreadable) return dash;
  return <span className={styles.notSigned}>Not signed</span>;
}

/** A checks amount such as "3000.00 USD", written with the shared formatter: "3,000.00 USD". Anything else shows as it is. */
function moneyText(value: string): string {
  const match = /^(-?\d+\.\d{2}) ([A-Z]{3})$/.exec(value);
  if (match === null) return value;
  return `${formatAmount(match[1] ?? "")} ${match[2] ?? ""}`;
}

function settingsCell(row: CustomerListRow) {
  if (row.unreadable) return <StatusPill tone="warn">Cannot be shown</StatusPill>;
  if (row.version === null || row.fee === null) return <StatusPill tone="warn">No settings yet</StatusPill>;
  return `v${row.version} · fee ${row.fee}`;
}

function disputableCell(checks: LatestChecks | null) {
  if (checks?.status === "stale") return <StatusPill tone="warn">Out of date</StatusPill>;
  if (checks === null || checks.status !== "ok") return dash;
  if (checks.day1 === "none") return dash;
  const differs = checks.day1Findings !== checks.day0Findings || checks.day1 !== checks.day0;
  return (
    <span>
      <StatusPill tone="good">{moneyText(checks.day1)}</StatusPill>
      {differs ? <span className={styles.sub}>day 0 {moneyText(checks.day0)}</span> : null}
    </span>
  );
}

function portfolio(rows: readonly CustomerListRow[]): { disputable: string; currency: string | null; invoices: number; approved: number; waiting: number } {
  let invoices = 0;
  let approved = 0;
  let cents = 0;
  let currency: string | null = null;
  let sawCheck = false;
  let blocked = false;
  for (const row of rows) {
    invoices += row.invoiceCount;
    approved += row.approvedCount;
    if (row.checks?.status !== "ok") continue;
    const parsed = parseMoney(row.checks.day1);
    if (parsed === "none") {
      sawCheck = true;
      continue;
    }
    if (parsed === null) {
      blocked = true;
      continue;
    }
    sawCheck = true;
    if (currency === null) currency = parsed.currency;
    else if (currency !== parsed.currency) blocked = true;
    cents += parsed.cents;
  }
  const waiting = invoices - approved;
  if (!sawCheck || blocked) return { disputable: "—", currency: null, invoices, approved, waiting };
  return { disputable: formatCents(cents), currency, invoices, approved, waiting };
}

function parseMoney(value: string): { cents: number; currency: string } | "none" | null {
  if (value === "none") return "none";
  const match = /^(-?)(\d+)\.(\d{2}) ([A-Z]{3})$/.exec(value);
  if (match === null) return null;
  const whole = Number(match[2]);
  const frac = Number(match[3]);
  const cents = whole * 100 + frac;
  return { cents: match[1] === "-" ? -cents : cents, currency: match[4] ?? "" };
}

function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return formatAmount(`${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, "0")}`);
}

function compareRows(left: CustomerListRow, right: CustomerListRow, sort: string): number {
  if (sort === "name") return left.displayName.localeCompare(right.displayName) || left.id.localeCompare(right.id);
  const delta = rank(right) - rank(left);
  if (delta !== 0) return delta;
  return left.displayName.localeCompare(right.displayName) || left.id.localeCompare(right.id);
}

function rank(row: CustomerListRow): number {
  if (row.checks?.status !== "ok") return Number.NEGATIVE_INFINITY;
  const parsed = parseMoney(row.checks.day1);
  if (parsed === "none") return 0;
  if (parsed === null) return Number.NEGATIVE_INFINITY;
  return parsed.cents;
}
