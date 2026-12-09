import {
  containerOf,
  isInvoiceId,
  loadPortalContainer,
  loadPortalContainers,
  loadPortalOverview,
  withPortalMoney,
  withPortalQuery,
  type ContainerList,
  type ContainerRecord,
  type ContainerRow,
  type PortalAccount,
  type PortalInvoiceFinding,
  type PortalInvoiceSummary,
  type PortalMoney,
  type PortalOverview,
} from "portal";

/** Who billed the invoice, as the filter tabs on P05 group them. */
export type BillerGroup = "carrier" | "terminal" | "trucker";

/** One invoice as the portal shows it. Every amount is the database's two-decimal string. */
export type InvoiceRow = {
  id: string;
  invoiceNumber: string;
  receivedOn: string;
  currency: string;
  status: string;
  recovered: PortalMoney[];
  approved: boolean;
  invoiceDate: string | null;
  fromName: string | null;
  fromGroup: BillerGroup | null;
  container: string | null;
  billed: string | null;
  chargedFrom: string | null;
  chargedTo: string | null;
  /** The reason staff recorded when the invoice is Not audited. */
  asideReason: string | null;
  /** Checked, and No issues found but for a free-time check that has no contract to read. */
  needsContract: boolean;
};

export type FindingRow = {
  title: string;
  rule: string;
  ruleVersion: number;
  reason: string;
  page: number | null;
  status: string;
  amount: string | null;
  amountNote: PortalInvoiceFinding["amount_note"];
  currency: string | null;
  recovered: PortalMoney[];
};

export type InvoiceDetail = { invoice: InvoiceRow; findings: FindingRow[] };

/** The Overview: totals only. The inputs behind them stay inside loadPortalOverview on the server. */
export type OverviewModel = {
  displayName: string | null;
  overview: PortalOverview;
};

/** The labels a finding can carry, in the order a dispute moves. */
export const FINDING_LABELS = [
  "Validated",
  "Approved",
  "Under dispute",
  "Carrier declined",
  "Accepted",
  "Partially recovered",
  "Recovered",
  "Closed",
] as const;

export type StatusFilter = "findings" | "no-issues" | "in-progress";
export type BillerFilter = BillerGroup;

const STATUS_FILTERS: readonly StatusFilter[] = ["findings", "no-issues", "in-progress"];
const BILLER_FILTERS: readonly BillerFilter[] = ["carrier", "terminal", "trucker"];

export function isStatusFilter(value: string | undefined): value is StatusFilter {
  return STATUS_FILTERS.some((filter) => filter === value);
}

export function isBillerFilter(value: string | undefined): value is BillerFilter {
  return BILLER_FILTERS.some((filter) => filter === value);
}

export function matchesStatus(row: InvoiceRow, filter: StatusFilter): boolean {
  if (filter === "findings") return (FINDING_LABELS as readonly string[]).includes(row.status);
  if (filter === "no-issues") return row.status === "No issues found";
  return row.status === "Received" || row.status === "Being checked";
}

export async function loadOverview(account: PortalAccount): Promise<OverviewModel> {
  const overview = await loadPortalOverview(account);
  const profile = await withPortalQuery(account.customer, (views) => views.profile());
  return { displayName: profile?.display_name ?? null, overview };
}

export async function loadInvoiceList(
  account: PortalAccount,
  search: string,
  status: StatusFilter | null,
  biller: BillerFilter | null,
): Promise<{ rows: InvoiceRow[]; total: number }> {
  const rows = (await withPortalMoney(account, (reads) => reads.invoices())).map(toRow);
  const needle = search.trim().toLowerCase();
  const filtered = rows.filter((row) => {
    if (status !== null && !matchesStatus(row, status)) return false;
    if (biller !== null && row.fromGroup !== biller) return false;
    if (needle !== "" && !row.invoiceNumber.toLowerCase().includes(needle) && !(row.container ?? "").toLowerCase().includes(needle)) return false;
    return true;
  });
  return { rows: filtered, total: rows.length };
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
  const found = await withPortalMoney(account, async (reads) => {
    const invoice = await reads.invoice(param);
    return invoice === null ? null : { invoice, findings: await reads.findings(param) };
  });
  if (found === null) return null;
  return { kind: "detail", detail: { invoice: toRow(found.invoice), findings: found.findings.map(toFinding) } };
}

export function invoiceHref(id: string): string {
  return `/invoices/${encodeURIComponent(id)}`;
}

function toRow(invoice: PortalInvoiceSummary): InvoiceRow {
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
    billed: invoice.billed,
    chargedFrom: invoice.charged_from,
    chargedTo: invoice.charged_to,
    asideReason: invoice.aside_reason,
    needsContract: invoice.needs_contract === true,
  };
}

function toFinding(finding: PortalInvoiceFinding): FindingRow {
  return {
    title: finding.title,
    rule: finding.rule,
    ruleVersion: finding.rule_version,
    reason: finding.reason.replace(/\s+/g, " ").trim(),
    page: finding.page,
    status: finding.status,
    amount: finding.amount,
    amountNote: finding.amount_note,
    currency: finding.currency,
    recovered: moneyList(finding.recovered),
  };
}

function billerGroup(kind: string | null): BillerGroup | null {
  if (kind === "ocean_carrier" || kind === "nvocc") return "carrier";
  if (kind === "terminal") return "terminal";
  if (kind === "trucker") return "trucker";
  return null;
}

/** Keeps only well-formed entries. The database writes amounts as strings, so nothing is parsed as a number. */
function moneyList(value: unknown): PortalMoney[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { currency, amount } = item as Record<string, unknown>;
    return typeof currency === "string" && typeof amount === "string" ? [{ currency, amount }] : [];
  });
}

/** Formats a decimal string for display. It adds separators and a symbol; it never does arithmetic. */
export function formatMoney(amount: string, currency: string): string {
  const negative = amount.startsWith("-");
  const body = negative ? amount.slice(1) : amount;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(body);
  if (match === null) return amount;
  const whole = (match[1] ?? "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cents = (match[2] ?? "00").padEnd(2, "0");
  const prefix = currency === "USD" ? "$" : `${currency} `;
  return `${negative ? "-" : ""}${prefix}${whole}.${cents}`;
}

/** Each currency's amount, joined: "$90.00 · EUR 15.00". */
export function formatMoneyList(list: readonly PortalMoney[]): string {
  return list.map((item) => formatMoney(item.amount, item.currency)).join(" · ");
}

/** True when any entry is above zero, read from the string. */
export function anyAboveZero(list: readonly PortalMoney[]): boolean {
  return list.some((item) => !item.amount.startsWith("-") && /[1-9]/.test(item.amount));
}

/** P03. Built on the portal server; only the results reach the page. */
export async function loadContainerList(account: PortalAccount, search: string): Promise<{ list: ContainerList; rows: ContainerRow[] }> {
  const list = await loadPortalContainers(account);
  const needle = search.trim().toLowerCase();
  const rows = needle === "" ? list.rows : list.rows.filter((row) => row.search.some((text) => text.toLowerCase().includes(needle)));
  return { list, rows };
}

/** P04. Null when the number does not parse or is on none of this customer's approved invoices. */
export async function loadContainer(account: PortalAccount, param: string): Promise<ContainerRecord | null> {
  const container = containerOf(param);
  return container === null ? null : loadPortalContainer(account, container);
}

export function containerHref(container: string): string {
  return `/containers/${encodeURIComponent(container)}`;
}
