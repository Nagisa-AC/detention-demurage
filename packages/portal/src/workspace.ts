import { Decimal } from "decimal.js";
import { buildContainerList, containerOf, type ContainerFactRow, type ContainerFindingRow, type ContainerLineRow, type ContainerList } from "./containers";
import { buildOverview, byCurrencyKey, invoiceMoneyOf, type InvoiceStage, type OverviewInvoiceRow, type OverviewMoney, type PortalOverview } from "./overview";

/**
 * What the portal's Overview, Invoices and search show per invoice, built on the portal server from one
 * snapshot. No new money calculation: "May not owe" is the invoice's own stage from invoiceMoneyOf (the
 * Overview's and the Containers pages' per-invoice result), matched by invoice id and currency. Findings
 * are never added together here, and two stages are never added together.
 */

/** The columns of portal_invoices these pages use, as pg returns them. */
export type WorkspaceInvoiceRow = {
  invoice_id: string;
  invoice_number: string;
  received_on: string;
  currency: string;
  status: string;
  recovered: unknown;
  approved: boolean;
  invoice_date: string | null;
  from_name: string | null;
  from_kind: string | null;
  container: string | null;
  billed: string | null;
  charged_from: string | null;
  charged_to: string | null;
  aside_reason: string | null;
  needs_contract: boolean;
};

/**
 * The open amount in question on one invoice.
 * amount: one stage, counted by the existing calculation, in the invoice's own currency.
 * none: every check finished and found nothing. excluded: the invoice was not audited.
 * answered: the carrier has answered and nothing is open. not_assessed: no amount was worked out for this
 * invoice (not pursued, replaced, or not checked to the end yet). unknown: findings are open and no single
 * safe amount can be proven.
 */
export type MayNotOwe =
  | { kind: "amount"; amount: string; currency: string }
  | { kind: "none" }
  | { kind: "excluded" }
  | { kind: "answered" }
  | { kind: "not_assessed" }
  | { kind: "no_amount" }
  | { kind: "unknown" };

/** One stage on one invoice: the counted amount, or unknown when the existing calculation could not prove one. */
export type OpenStage = { kind: "counted"; amount: string; currency: string } | { kind: "unknown" };

export type InvoiceOpenMoney = {
  mayNotOwe: MayNotOwe;
  /** Findings not sent yet (Validated or Approved). Null when the invoice has none. */
  validated: OpenStage | null;
  /** Findings sent and waiting for the carrier. Null when the invoice has none. */
  dispute: OpenStage | null;
};

export type WorkspaceInvoice = WorkspaceInvoiceRow & {
  may_not_owe: MayNotOwe;
  /** The container's page, when this invoice is on one. Null otherwise. */
  container_key: string | null;
};

/** Valid printed totals of approved, audited invoices in one currency, and how many invoices that is. */
export type BilledTotal = { currency: string; amount: string; invoices: number };

/** What was billed, per currency, and how many audited invoices have no readable total and so are in none of them. */
export type Billed = { totals: BilledTotal[]; missing: number };

export type PortalWorkspace = {
  /** Most recent first, as portal_invoices returns them. */
  invoices: WorkspaceInvoice[];
  overview: PortalOverview;
  billed: Billed;
  /** Null unless the container facts and findings were read. */
  containers: ContainerList | null;
};

export type WorkspaceInputs = {
  invoices: readonly WorkspaceInvoiceRow[];
  overview: readonly OverviewInvoiceRow[];
  realized: readonly OverviewMoney[];
  lines: readonly ContainerLineRow[];
  /** With findings, builds the Containers list. Null leaves it out. */
  facts: readonly ContainerFactRow[] | null;
  findings: readonly ContainerFindingRow[] | null;
};

const MONEY = /^\d+\.\d{2}$/;
const ANSWERED: readonly string[] = ["Accepted", "Carrier declined", "Partially recovered", "Recovered", "Closed"];
/** Statuses with no amount worked out: nothing is open, and nothing was found to be wrong or right to the end. */
const NOT_ASSESSED: readonly string[] = ["Received", "Being checked", "Not pursued", "Replaced"];
/** Invoices that are in no total on purpose, so a missing total on one is not a gap in "Billed so far". */
const OUTSIDE_TOTALS: readonly string[] = ["Not audited", "Replaced"];

export function buildWorkspace(inputs: WorkspaceInputs): PortalWorkspace {
  const rows = new Map(inputs.overview.map((row) => [row.invoice_id, row]));
  const placement = { lines: inputs.lines, invoices: inputs.invoices, overview: inputs.overview };
  const full = inputs.facts === null || inputs.findings === null ? null : buildContainerList({ ...placement, facts: inputs.facts, findings: inputs.findings });
  const keys = new Set((full ?? buildContainerList({ ...placement, facts: [], findings: [] })).rows.map((row) => row.container));
  // An invoice links to a container's page only when that page exists and one of its own lines is on it.
  const own = new Map<string, Set<string>>();
  for (const line of inputs.lines) {
    const key = containerOf(line.container);
    if (key === null || !keys.has(key)) continue;
    own.set(line.invoice_id, (own.get(line.invoice_id) ?? new Set<string>()).add(key));
  }
  return {
    invoices: inputs.invoices.map((invoice) => ({
      ...invoice,
      may_not_owe: openMoneyOf(invoice, rows.get(invoice.invoice_id)).mayNotOwe,
      container_key: invoice.approved && invoice.container !== null && own.get(invoice.invoice_id)?.has(invoice.container) === true ? invoice.container : null,
    })),
    overview: buildOverview(inputs.overview, inputs.realized),
    billed: billedOf(inputs.overview),
    containers: full,
  };
}

/**
 * One invoice's open money from the existing per-invoice calculation. The row must be this invoice's own
 * (same id and currency); anything else is unknown, never a guess.
 */
export function openMoneyOf(
  invoice: Pick<WorkspaceInvoiceRow, "invoice_id" | "currency" | "status">,
  row: OverviewInvoiceRow | undefined,
): InvoiceOpenMoney {
  if (invoice.status === "Not audited") return { mayNotOwe: { kind: "excluded" }, validated: null, dispute: null };
  if (row === undefined || row.invoice_id !== invoice.invoice_id || row.currency !== invoice.currency || row.status !== invoice.status) {
    return { mayNotOwe: unassessed(invoice.status), validated: null, dispute: null };
  }
  const money = invoiceMoneyOf(row);
  const fresh = row.stage === "Checked";
  // An unsent finding waits on the latest checks; a sent dispute keeps the amount it was sent with.
  const validated = money.validated === undefined ? null : fresh ? stageOf(money.validated, invoice.currency) : ({ kind: "unknown" } as const);
  const dispute = money.dispute === undefined ? null : stageOf(money.dispute, invoice.currency);
  return { mayNotOwe: mayNotOwe(invoice.status, fresh, validated, dispute, money.invoice.items.length), validated, dispute };
}

function mayNotOwe(status: string, fresh: boolean, validated: OpenStage | null, dispute: OpenStage | null, items: number): MayNotOwe {
  // Two stages can cover the same day, so they are never added: there is no single safe amount.
  if (validated !== null && dispute !== null) return { kind: "unknown" };
  const open = validated ?? dispute;
  if (open !== null) return open.kind === "counted" ? { kind: "amount", amount: open.amount, currency: open.currency } : { kind: "unknown" };
  // A clean result waits on the latest checks: until they finish, nothing has been assessed.
  if (status === "No issues found") return fresh && items === 0 ? { kind: "none" } : { kind: "not_assessed" };
  if (ANSWERED.includes(status)) return { kind: "answered" };
  return unassessed(status);
}

/** No amount was worked out. A Checked invoice was checked to the end, so it reads "No amount available", not "Not assessed". */
function unassessed(status: string): MayNotOwe {
  if (status === "Checked") return { kind: "no_amount" };
  return NOT_ASSESSED.includes(status) ? { kind: "not_assessed" } : { kind: "unknown" };
}

function stageOf(stage: InvoiceStage, currency: string): OpenStage {
  if (stage.kind !== "counted" || stage.currency !== currency || !stage.amount.isFinite() || !stage.amount.greaterThan(0)) return { kind: "unknown" };
  return { kind: "counted", amount: stage.amount.toFixed(2), currency };
}

/**
 * Per currency, never across currencies. An invoice without a valid printed total is in no total: it is
 * counted as missing, never as zero. A printed total of 0.00 is a real amount and is added.
 */
function billedOf(rows: readonly OverviewInvoiceRow[]): Billed {
  const sums = new Map<string, { amount: Decimal; invoices: number }>();
  let missing = 0;
  for (const row of rows) {
    if (row.billed === null || !MONEY.test(row.billed)) {
      if (!OUTSIDE_TOTALS.includes(row.status)) missing += 1;
      continue;
    }
    const sum = sums.get(row.currency) ?? { amount: new Decimal(0), invoices: 0 };
    sum.amount = sum.amount.plus(row.billed);
    sum.invoices += 1;
    sums.set(row.currency, sum);
  }
  const totals = [...sums.entries()]
    .map(([currency, sum]): [string, { amount: Decimal; invoices: number }] => [currency, sum])
    .sort(byCurrencyKey)
    .map(([currency, sum]) => ({ currency, amount: sum.amount.toFixed(2), invoices: sum.invoices }));
  return { totals, missing };
}
