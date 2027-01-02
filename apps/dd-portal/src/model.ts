import { Decimal } from "decimal.js";
import {
  isInvoiceId,
  loadPortalContainerPage,
  loadPortalInvoicePage,
  loadPortalWorkspace,
  withPortalDisputes,
  withPortalMoney,
  withPortalQuery,
  withPortalUploads,
  type Agreed,
  type Billed,
  type BillerType,
  type ContainerRecord,
  type ContainerRow,
  type DisputePackageList,
  type DisputePackageSummary,
  type InvoiceFindings,
  type InvoiceOpenMoney,
  type PortalAccount,
  type PortalInvoiceFinding,
  type PortalOverview,
  type WorkspaceInvoice,
} from "portal";
import { sendByText } from "portal/dispute-deadline";
import {
  anyAboveZero,
  easternYear,
  NO_CONTRACT_ISSUES,
  NO_ISSUES,
  countOf,
  findingStatus,
  invoiceHref,
  shortMoneyList,
  type ApprovalTask,
  type BillerGroup,
  type ContainerCard,
  type InvoiceRow,
  type Money,
  type SearchIndex,
  type StatusView,
} from "./records";

export { anyAboveZero, containerHref, formatMoney, formatMoneyList, invoiceHref, isBillerFilter, isStatusFilter } from "./records";
export type { ApprovalTask, BillerFilter, BillerGroup, InvoiceRow, StatusFilter } from "./records";

export type FindingRow = {
  title: string;
  reason: string;
  page: number | null;
  status: string;
  amount: string | null;
  amountNote: PortalInvoiceFinding["amount_note"];
  currency: string | null;
  recovered: Money[];
  /** What the invoice page prints beside this finding. */
  value: FindingValue;
};

/**
 * confirmed: proof of savings came back. amount: this finding's own amount, safe to print by itself.
 * unknown: open, with no amount proven. none: nothing is printed.
 */
export type FindingValue = { kind: "confirmed"; list: Money[] } | { kind: "amount"; amount: string; currency: string } | { kind: "unknown" } | { kind: "none" };

/** Several open findings whose amounts can't be printed one by one: the amount the invoice counts for them together. */
export type Together = { kind: "amount"; amount: string; currency: string } | { kind: "unknown" };

export type InvoiceDetail = { invoice: InvoiceRow; findings: FindingRow[]; together: Together[] };

/**
 * approver false: the database gave this user no dispute package, so none of their content is here.
 * waiting: every waiting request the database returned, soonest expiry first.
 * cutOff: the database returns only its newest packages. When it returned a full page, older requests may be
 * waiting that are not in `waiting`, so the page may not say "caught up" or give a definite count.
 */
export type Approvals = { approver: boolean; waiting: ApprovalTask[]; cutOff: boolean };

export type OverviewModel = {
  displayName: string | null;
  overview: PortalOverview;
  billed: Billed;
  /** The five most recently received invoices. */
  recent: InvoiceRow[];
  invoices: number;
  approvals: Approvals;
  /** Only read when there are no invoices yet: whether the customer has sent a file, and may upload here. */
  firstDay: { uploads: number; acceptsUploads: boolean } | null;
};

/** How many waiting requests the Overview lists before "Show more". */
export const TASK_LIMIT = 20;

/** portal_dispute_packages returns the newest 200 packages and no more. A full page may have left some out. */
export const PACKAGE_LIMIT = 200;

export async function loadOverview(account: PortalAccount): Promise<OverviewModel> {
  const workspace = await loadPortalWorkspace(account, { containers: false });
  const profile = await withPortalQuery(account.customer, (views) => views.profile());
  const approvals = await loadApprovals(account);
  const firstDay =
    workspace.invoices.length > 0
      ? null
      : await withPortalUploads(account, async (uploads) => ({
          acceptsUploads: await uploads.accepts(),
          uploads: (await uploads.list()).filter((row) => row.status !== "Removed").length,
        }));
  return {
    displayName: profile === null || profile.display_name.trim() === "" ? null : profile.display_name,
    overview: workspace.overview,
    billed: workspace.billed,
    recent: workspace.invoices.slice(0, 5).map(toRow),
    invoices: workspace.invoices.length,
    approvals,
    firstDay,
  };
}

/**
 * The dispute emails waiting for this user. The database answers only an active approver of this customer;
 * for anyone else the list comes back empty with approver false, and nothing about a dispute is read.
 */
export async function loadApprovals(account: PortalAccount): Promise<Approvals> {
  return withPortalDisputes(account, async (disputes) => approvalsOf(await disputes.list()));
}

/**
 * Every waiting request, sorted by when its approval expires before anything is cut, so the one due first is
 * first however recently the others were prepared. A request with no readable expiry goes last.
 */
export function approvalsOf(list: DisputePackageList): Approvals {
  if (!list.approver) return { approver: false, waiting: [], cutOff: false };
  const waiting = list.packages
    .filter((item) => item.state.state === "awaiting_approval")
    .map((item) => ({ item, expires: expiryOf(item) }))
    .sort((left, right) => left.expires - right.expires || left.item.preparedAt.localeCompare(right.item.preparedAt) || left.item.id.localeCompare(right.item.id));
  return { approver: true, waiting: waiting.map(({ item }) => toTask(item)), cutOff: list.packages.length >= PACKAGE_LIMIT };
}

function expiryOf(item: DisputePackageSummary): number {
  const at = item.state.expiresAt === null ? Number.NaN : Date.parse(item.state.expiresAt);
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
}

function toTask(item: DisputePackageSummary): ApprovalTask {
  return {
    id: item.id,
    carrier: item.carrier,
    invoiceNumber: item.invoiceNumber,
    reference: item.reference,
    requested: item.amountState === "established" && item.requestedAmount !== null ? { currency: item.currency, amount: item.requestedAmount } : null,
    reviewBy: sendByText(item.state.expiresAt),
    late: item.late,
  };
}

export async function loadInvoiceList(account: PortalAccount): Promise<InvoiceRow[]> {
  return (await loadPortalWorkspace(account, { containers: false })).invoices.map(toRow);
}

/**
 * The invoice at /invoices/<id>. An older link by invoice number redirects to the id, when exactly one
 * of the customer's invoices has that number.
 */
export async function loadInvoice(
  account: PortalAccount,
  param: string,
): Promise<{ kind: "detail"; detail: InvoiceDetail } | { kind: "redirect"; to: string } | null> {
  if (!isInvoiceId(param)) {
    const matches = (await withPortalMoney(account, (reads) => reads.invoices())).filter((row) => row.invoice_number === param);
    const only = matches.length === 1 ? matches[0] : undefined;
    return only === undefined ? null : { kind: "redirect", to: invoiceHref(only.invoice_id) };
  }
  const found = await loadPortalInvoicePage(account, param);
  if (found === null) return null;
  return { kind: "detail", detail: { invoice: toRow(found.invoice), ...findingValues(found.findings.map(toFinding), found.money) } };
}

/**
 * Everything the search at the top of every page looks through: this customer's own invoices and containers,
 * from the same reads as the Invoices and Containers pages, for the verified session.
 */
export async function loadSearchIndex(account: PortalAccount): Promise<SearchIndex> {
  const workspace = await loadPortalWorkspace(account, { containers: true });
  return { invoices: workspace.invoices.map(toRow), containers: (workspace.containers?.rows ?? []).map(toCard), year: easternYear() };
}

export function toRow(invoice: WorkspaceInvoice): InvoiceRow {
  return {
    id: invoice.invoice_id,
    invoiceNumber: invoice.invoice_number,
    receivedOn: invoice.received_on,
    currency: invoice.currency,
    status: invoice.status,
    recovered: moneyList(invoice.recovered),
    approved: invoice.approved,
    invoiceDate: invoice.invoice_date,
    fromName: invoice.from_name,
    fromGroup: billerGroup(invoice.from_kind),
    container: invoice.container,
    containerKey: invoice.container_key,
    billed: invoice.billed,
    chargedFrom: invoice.charged_from,
    chargedTo: invoice.charged_to,
    asideReason: invoice.aside_reason,
    needsContract: invoice.needs_contract === true,
    contractOnly: invoice.from_kind === "trucker" || invoice.from_kind === "chassis_provider",
    mayNotOwe: invoice.may_not_owe,
  };
}

function toFinding(finding: PortalInvoiceFinding): FindingRow {
  return {
    title: finding.title,
    reason: finding.reason.replace(/\s+/g, " ").trim(),
    page: finding.page,
    status: finding.status,
    amount: finding.amount,
    amountNote: finding.amount_note,
    currency: finding.currency,
    recovered: moneyList(finding.recovered),
    value: { kind: "none" },
  };
}

const OPEN_STAGES = [
  { key: "validated", labels: ["Validated", "Approved"] },
  { key: "dispute", labels: ["Under dispute"] },
] as const;

/**
 * Decides which amounts the invoice page may print. Findings can cover the same day, so open findings are
 * never added up for display. The invoice's counted amount for a stage is the existing calculation's; a
 * finding's own amount is printed beside it only when the findings of that stage add up to exactly that
 * counted amount, which means no day is shared and nothing was capped. Otherwise only the counted amount is
 * printed, once, for the findings together.
 */
export function findingValues(findings: readonly FindingRow[], money: InvoiceOpenMoney): { findings: FindingRow[]; together: Together[] } {
  const values = new Map<FindingRow, FindingValue>();
  const together: Together[] = [];
  for (const { key, labels } of OPEN_STAGES) {
    const group = findings.filter((finding) => (labels as readonly string[]).includes(finding.status));
    if (group.length === 0) continue;
    const stage = money[key];
    const counted = stage !== null && stage.kind === "counted" ? stage : null;
    const only = group.length === 1 ? group[0] : undefined;
    if (only !== undefined) {
      values.set(only, counted === null ? { kind: "unknown" } : { kind: "amount", amount: counted.amount, currency: counted.currency });
    } else if (counted !== null && addsUpTo(group, counted)) {
      for (const finding of group) values.set(finding, { kind: "amount", amount: finding.amount ?? counted.amount, currency: counted.currency });
    } else {
      together.push(counted === null ? { kind: "unknown" } : { kind: "amount", amount: counted.amount, currency: counted.currency });
    }
  }
  return {
    findings: findings.map((finding) => ({ ...finding, value: values.get(finding) ?? settledValue(finding) })),
    together,
  };
}

const AMOUNT = /^\d+\.\d{2}$/;

function addsUpTo(group: readonly FindingRow[], counted: { amount: string; currency: string }): boolean {
  let sum = new Decimal(0);
  for (const finding of group) {
    if (finding.amount === null || !AMOUNT.test(finding.amount) || finding.currency !== counted.currency) return false;
    sum = sum.plus(finding.amount);
  }
  return AMOUNT.test(counted.amount) && sum.equals(counted.amount);
}

/** A finding the carrier has answered, or one with no open stage. Its amount is its own; nothing is combined. */
function settledValue(finding: FindingRow): FindingValue {
  if (finding.status === "Recovered" || finding.status === "Partially recovered") {
    return anyAboveZero(finding.recovered) ? { kind: "confirmed", list: finding.recovered } : { kind: "none" };
  }
  if (finding.status === "Accepted" && finding.amount !== null && finding.currency !== null) {
    return { kind: "amount", amount: finding.amount, currency: finding.currency };
  }
  return { kind: "none" };
}

function billerGroup(kind: string | null): BillerGroup | null {
  if (kind === "ocean_carrier" || kind === "nvocc") return "carrier";
  if (kind === "terminal") return "terminal";
  if (kind === "trucker") return "trucker";
  return null;
}

/** Keeps only well-formed entries. The database writes amounts as strings, so nothing is parsed as a number. */
function moneyList(value: unknown): Money[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { currency, amount } = item as Record<string, unknown>;
    return typeof currency === "string" && typeof amount === "string" ? [{ currency, amount }] : [];
  });
}

/**
 * The Containers list. Built on the portal server; only the results reach the page. `invoices` is how many
 * invoices the account has at all, so the page can still explain itself when none of them is on a container.
 */
export async function loadContainerList(account: PortalAccount): Promise<{ cards: ContainerCard[]; notAudited: number; unplaced: number; invoices: number }> {
  const workspace = await loadPortalWorkspace(account, { containers: true });
  const list = workspace.containers;
  return { cards: (list?.rows ?? []).map(toCard), notAudited: list?.notAudited ?? 0, unplaced: list?.unplaced ?? 0, invoices: workspace.invoices.length };
}

export type ContainerPage = { record: ContainerRecord; invoices: InvoiceRow[] };

/**
 * Null when the number does not parse or is on none of this customer's approved invoices. The record and the
 * invoice rows come from one database snapshot.
 */
export async function loadContainer(account: PortalAccount, param: string): Promise<ContainerPage | null> {
  const page = await loadPortalContainerPage(account, param);
  return page === null ? null : { record: page.record, invoices: page.invoices.map(toRow) };
}

const OPEN_LABELS: readonly string[] = ["Validated", "Approved", "Under dispute"];

/**
 * The amount a container's page may print beside one invoice's findings, or null when the page must point to
 * the invoice's page instead. An amount is placed on a container only when all of this holds:
 * - the whole invoice is on this container, so an invoice-wide amount is never repeated on a second container;
 * - the invoice has exactly one finding, found on the invoice as it stands now. A finding from an earlier
 *   version of the invoice never carries money here, and two findings can cover the same day;
 * - for an open finding, the amount is the invoice's own counted amount, the same one its page and the list show.
 */
export function containerFindingValue(group: InvoiceFindings, invoice: InvoiceRow | undefined): FindingValue | null {
  const current = [...group.onLines, ...group.invoiceWide];
  const [only] = current;
  if (group.shared || invoice === undefined || invoice.id !== group.invoiceId) return null;
  if (only === undefined || current.length !== 1 || group.acrossContainers.length > 0 || group.earlier.length > 0) return null;
  if (OPEN_LABELS.includes(only.status)) {
    const open = invoice.mayNotOwe;
    return open.kind === "amount" ? { kind: "amount", amount: open.amount, currency: open.currency } : { kind: "unknown" };
  }
  if (only.status === "Recovered" || only.status === "Partially recovered") {
    return anyAboveZero(only.recovered) ? { kind: "confirmed", list: only.recovered } : { kind: "none" };
  }
  if (only.status === "Accepted" && only.amount !== null && only.currency !== null) return { kind: "amount", amount: only.amount, currency: only.currency };
  return { kind: "none" };
}

const BILLER_LABELS: readonly { type: BillerType; label: string }[] = [
  { type: "carrier", label: "Carrier" },
  { type: "terminal", label: "Terminal" },
  { type: "drayage", label: "Trucker" },
  { type: "chassis", label: "Chassis" },
  { type: "unclassified", label: "Other" },
];

/** A container's leading status, in the invoice list's words. Only contract checks run on trucker and chassis bills. */
export function containerStatus(primary: string, contractChecksOnly = false, preparing = false): StatusView {
  if (primary === "With findings") return findingStatus(preparing ? "Approved" : "Validated");
  if (primary === "In dispute") return findingStatus("Under dispute");
  if (primary === "No issues found") return { label: contractChecksOnly ? NO_CONTRACT_ISSUES : NO_ISSUES, tone: "" };
  return findingStatus(primary);
}

export function toCard(row: ContainerRow): ContainerCard {
  const notes = row.status.others.map((item) => `${item.count} ${findingStatus(item.label).label.toLowerCase()}`);
  if (row.status.contractChecksOnly) notes.push("Contract checks only");
  if (row.shared > 0) notes.push(`${countOf(row.shared, "shared invoice")} not in totals`);
  return {
    container: row.container,
    // A container number on more than one shipment keeps each bill of lading it has.
    line: [agreedText(row.carriers, "Multiple carriers"), agreedText(row.ports, "Multiple ports"), row.bls.length > 1 ? `B/L ${row.bls.join(", ")}` : ""]
      .filter((part) => part !== "")
      .join(" · "),
    invoices: row.invoices,
    status: containerStatus(row.status.primary, row.status.contractChecksOnly, row.status.preparing),
    notes,
    billed: BILLER_LABELS.flatMap(({ type, label }) => {
      const cell = row.billed[type];
      if (cell.amounts.length === 0 && cell.leftOut === 0) return [];
      return [
        {
          label,
          text: cell.amounts.length === 0 ? "Not included" : shortMoneyList(cell.amounts),
          note: cell.leftOut > 0 ? `${countOf(cell.leftOut, "invoice")} not included` : null,
        },
      ];
    }),
    filters: row.filters,
    shared: row.shared,
    search: row.search,
    carriers: row.carriers.kind === "one" ? [row.carriers.value] : row.carriers.kind === "many" ? row.carriers.values : [],
  };
}

export function agreedText(value: Agreed, many: string): string {
  if (value.kind === "one") return value.value;
  if (value.kind === "many") return many;
  return "";
}
