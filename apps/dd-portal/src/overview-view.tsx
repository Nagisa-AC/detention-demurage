import { Decimal } from "decimal.js";
import type { BillerType, BillerTypeTable, OverviewMoney, PortalOverview, StageTotal } from "portal";
import { Button, Chip, ListPanel, MoneyBars, PageTitle, Table, type ChipTone, type Column, type MoneyBar } from "ui";
import { formatMoney, type OverviewModel } from "./model";

/**
 * P01. Every amount here is a total the portal server already built with money-v1's counted(). This file
 * only formats them, and sizes the bars against the largest amount in the same currency.
 */
export function OverviewView({ model }: { model: OverviewModel }) {
  const { overview } = model;
  const eyebrow = ["Overview", model.displayName, overview.since === null ? null : `since ${monthYear(overview.since)}`]
    .filter((part) => part !== null && part !== "")
    .join(" · ");
  const currencies = currenciesOf(overview);
  return (
    <div className="stack">
      <PageTitle
        eyebrow={eyebrow}
        title={headline(overview)}
        actions={
          <div className="downloads">
            <Button variant="secondary" disabled aria-describedby="summary-soon">
              Download summary
            </Button>
            <span id="summary-soon" className="sr-only">
              Coming soon.
            </span>
          </div>
        }
      />
      <section className="box money-box" aria-labelledby="money-heading">
        <h2 id="money-heading" className="box-eyebrow">
          Where the money is
        </h2>
        {currencies.map((currency) => (
          <MoneyBars key={currency} title={currencies.length > 1 ? currency : undefined} bars={barsFor(overview, currency)} />
        ))}
        {unallocatedLine(overview) === null ? null : <p className="money-note">{unallocatedLine(overview)}</p>}
        {acceptedLine(overview) === null ? null : <p className="money-note">{acceptedLine(overview)}</p>}
        {overview.checking === 0 ? null : <p className="money-note">{checkingLine(overview.checking)}</p>}
      </section>
      <ListPanel title="By biller type" className="biller-types">
        {overview.billerTypes.length === 0 ? (
          <p className="box-body muted">Nothing billed on a checked invoice yet.</p>
        ) : (
          overview.billerTypes.map((table) => <BillerTypes key={table.currency} table={table} many={overview.billerTypes.length > 1} />)
        )}
        <p className="box-body biller-note">
          Validated counts only findings a reviewer validated on the latest checks.
        </p>
      </ListPanel>
    </div>
  );
}

/** "$X in confirmed savings. $Y still under dispute." Never adds currencies together. */
export function headline(overview: PortalOverview): string {
  const saved = overview.realized.filter((money) => !isZero(money.amount));
  const savedText = saved.length === 0 ? "$0" : saved.map((money) => short(money.amount, money.currency)).join(" and ");
  const known = overview.dispute.filter((stage) => stage.invoices > 0);
  const unknown = overview.dispute.some((stage) => left(stage) > 0) || overview.unallocated.dispute > 0;
  let disputeText: string;
  if (overview.dispute.length === 0 && overview.unallocated.dispute === 0) {
    disputeText = "$0 still under dispute.";
  } else if (known.length === 0) {
    disputeText = "The amount under dispute is being confirmed.";
  } else {
    const amounts = known.map((stage) => short(stage.amount, stage.currency)).join(" and ");
    disputeText = unknown ? `At least ${amounts} still under dispute. The rest is being confirmed.` : `${amounts} still under dispute.`;
  }
  return `${savedText} in confirmed savings. ${disputeText}`;
}

function barsFor(overview: PortalOverview, currency: string): MoneyBar[] {
  const validated = overview.validated.find((stage) => stage.currency === currency);
  const dispute = overview.dispute.find((stage) => stage.currency === currency);
  const realized = overview.realized.find((money) => money.currency === currency);
  const shown = [validated?.invoices ? validated.amount : null, dispute?.invoices ? dispute.amount : null, realized?.amount ?? null];
  const largest = shown.reduce<Decimal>((max, value) => (value === null ? max : Decimal.max(max, new Decimal(value))), new Decimal(0));
  return [
    stageBar("Validated by a reviewer", validated, currency, "ink", largest, "after review", overview.unallocated.validated),
    { label: "Approved by you", amount: null, note: "— Coming soon", share: null, tone: "ink", track: false },
    stageBar("Under dispute", dispute, currency, "warn", largest, "after they were sent", overview.unallocated.dispute),
    realized === undefined || isZero(realized.amount)
      ? noneYet("Realized", "good")
      : { label: "Realized", amount: short(realized.amount, currency), share: shareOf(realized.amount, largest), tone: "good" },
  ];
}

function stageBar(
  label: string,
  stage: StageTotal | undefined,
  currency: string,
  tone: MoneyBar["tone"],
  largest: Decimal,
  changedWhen: string,
  unallocated: number,
): MoneyBar {
  // Invoices whose currency isn't known yet could belong here, so an empty total is not shown as zero.
  if (stage === undefined && unallocated > 0) return { label, amount: null, note: "Amount being confirmed", share: null, tone };
  if (stage === undefined) return noneYet(label, tone);
  const caption = leftOutCaption(stage, changedWhen);
  if (stage.invoices === 0) return { label, amount: null, note: "Amount being confirmed", share: null, tone, caption };
  if (isZero(stage.amount) && caption === undefined) return noneYet(label, tone);
  return { label, amount: short(stage.amount, currency), share: shareOf(stage.amount, largest), tone, caption };
}

/** A stage with nothing in it: a plain note and no bar, as "Approved by you" is drawn, never an empty $0 bar. */
function noneYet(label: string, tone: MoneyBar["tone"]): MoneyBar {
  return { label, amount: null, note: "— None yet", share: null, tone, track: false };
}

/** What a total leaves out, said plainly. Null when it leaves nothing out. */
export function leftOutCaption(stage: Pick<StageTotal, "invoices" | "changed" | "pending">, changedWhen: string): string | undefined {
  const parts: string[] = [];
  if (stage.changed > 0) parts.push(`${invoices(stage.changed)} changed ${changedWhen}.`);
  if (stage.pending > 0) parts.push(`${invoices(stage.pending)} not counted yet.`);
  if (parts.length === 0) return undefined;
  const lead = stage.invoices > 0 ? "Not included: " : "";
  return `${lead}${parts.join(" ")} The amount is being confirmed.`;
}

/**
 * Invoices left out of a total whose findings don't share one currency, so no currency's total carries
 * them. Said apart from every currency, so no currency reads as complete. Null when there are none.
 */
export function unallocatedLine(overview: PortalOverview): string | null {
  const parts: string[] = [];
  if (overview.unallocated.dispute > 0) parts.push(`${invoices(overview.unallocated.dispute)} under dispute`);
  if (overview.unallocated.validated > 0) parts.push(`${invoices(overview.unallocated.validated)} validated`);
  if (parts.length === 0) return null;
  return `Not included above: ${parts.join(" and ")}. The currency and amount are being confirmed.`;
}

/** Only current unsent findings wait on the checks; sent disputes and recoveries stay in the totals. */
export function checkingLine(count: number): string {
  return `${invoices(count)} ${count === 1 ? "is" : "are"} still being checked. ${count === 1 ? "Its" : "Their"} current unsent findings aren't in these totals yet.`;
}

/** Agreed amounts can overlap, so a money amount shows only when the server could make it exact. */
export function acceptedLine(overview: PortalOverview): string | null {
  const { accepted } = overview;
  if (accepted.findings === 0) return null;
  if (accepted.outstanding !== null && accepted.outstanding.length > 0) {
    return `${accepted.outstanding.map((money) => formatMoney(money.amount, money.currency)).join(" and ")} agreed by carriers, awaiting recovery.`;
  }
  return `${accepted.findings} ${accepted.findings === 1 ? "finding" : "findings"} accepted, awaiting recovery.`;
}

const TYPE_LABELS: Record<BillerType, { label: string; tone: ChipTone; note?: string }> = {
  carrier: { label: "Carrier D&D", tone: "carrier" },
  terminal: { label: "Terminal", tone: "terminal" },
  drayage: { label: "Drayage", tone: "trucker", note: "Contract checks only" },
  chassis: { label: "Chassis", tone: "tag", note: "Contract checks only" },
  unclassified: { label: "Unclassified", tone: "tag" },
};

type TypeRow = { key: string; type: BillerType | "total"; billed: string; validated: StageTotal };

function BillerTypes({ table, many }: { table: BillerTypeTable; many: boolean }) {
  const rows: TypeRow[] = [
    ...table.rows.map((row) => ({ key: row.type, type: row.type, billed: row.billed, validated: row.validated })),
    { key: "total", type: "total", billed: table.total.billed, validated: table.total.validated },
  ];
  const columns: readonly Column<TypeRow>[] = [
    {
      key: "type",
      header: many ? `Biller type · ${table.currency}` : "Biller type",
      cell: (row) =>
        row.type === "total" ? (
          <span className="muted">Total</span>
        ) : (
          <>
            <Chip tone={TYPE_LABELS[row.type].tone}>{TYPE_LABELS[row.type].label}</Chip>
            {TYPE_LABELS[row.type].note === undefined ? null : <span className="cell-note">{TYPE_LABELS[row.type].note}</span>}
          </>
        ),
    },
    { key: "billed", header: "Billed", kind: "numeric", cell: (row) => formatMoney(row.billed, table.currency) },
    { key: "validated", header: "Validated", kind: "numeric", cell: (row) => <ValidatedCell stage={row.validated} currency={table.currency} /> },
  ];
  return <Table className="biller-rows" label={`By biller type, ${table.currency}`} columns={columns} rows={rows} rowKey={(row) => row.key} empty="" />;
}

/** Red is for an actual validated amount. Nothing validated shows a neutral dash, never a red $0.00. */
function ValidatedCell({ stage, currency }: { stage: StageTotal; currency: string }) {
  const out = left(stage);
  if (stage.invoices === 0 && out > 0) return <span className="muted">Being confirmed</span>;
  if (isZero(stage.amount) && out === 0) return <span className="muted" aria-label="None">—</span>;
  return (
    <>
      <span className="found">{formatMoney(stage.amount, currency)}</span>
      {out > 0 ? <span className="cell-note">+ {invoices(out)} being confirmed</span> : null}
    </>
  );
}

function currenciesOf(overview: PortalOverview): string[] {
  const all = new Set<string>([
    ...overview.validated.map((stage) => stage.currency),
    ...overview.dispute.map((stage) => stage.currency),
    ...overview.realized.map((money: OverviewMoney) => money.currency),
  ]);
  if (all.size === 0) all.add("USD");
  return [...all].sort((a, b) => (a === b ? 0 : a === "USD" ? -1 : b === "USD" ? 1 : a < b ? -1 : 1));
}

function shareOf(amount: string, largest: Decimal): number {
  if (largest.isZero()) return 0;
  return new Decimal(amount).dividedBy(largest).times(100).toDecimalPlaces(1).toNumber();
}

function left(stage: Pick<StageTotal, "changed" | "pending">): number {
  return stage.changed + stage.pending;
}

function invoices(count: number): string {
  return `${count} ${count === 1 ? "invoice" : "invoices"}`;
}

function isZero(amount: string): boolean {
  return !/[1-9]/.test(amount);
}

/** "$2,400" for a whole amount, "$2,400.50" otherwise, as P01 draws the headline and bars. Never rounds. */
function short(amount: string, currency: string): string {
  return formatMoney(amount, currency).replace(/\.00$/, "");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function monthYear(value: string): string {
  const match = /^(\d{4})-(\d{2})/.exec(value);
  if (match === null) return value;
  return `${MONTHS[Number(match[2]) - 1] ?? match[2]} ${match[1]}`;
}
