/**
 * What the workspace pages show, as plain values: no database and no server import, so the list and search
 * components in the browser can use them. Nothing here does arithmetic on money; amounts are the database's
 * and the portal server's two-decimal strings, formatted only.
 */

export type Money = { currency: string; amount: string };

/** Who billed the invoice, as the list filters group them. */
export type BillerGroup = "carrier" | "terminal" | "trucker";

/**
 * The open amount in question on one invoice, from the portal server's existing per-invoice calculation.
 * none: every check finished and found nothing. excluded: not audited. answered: the carrier has answered.
 * not_assessed: no amount was worked out (not pursued, replaced, or not checked to the end yet).
 * no_amount: the invoice is Checked and there is no amount to show.
 * unknown: findings are open and there is no single safe amount to show.
 */
export type MayNotOwe =
  | { kind: "amount"; amount: string; currency: string }
  | { kind: "none" }
  | { kind: "excluded" }
  | { kind: "answered" }
  | { kind: "not_assessed" }
  | { kind: "no_amount" }
  | { kind: "unknown" };

/** One invoice as the portal shows it. Values read from the invoice are null until it is approved. */
export type InvoiceRow = {
  id: string;
  invoiceNumber: string;
  receivedOn: string;
  currency: string;
  status: string;
  recovered: Money[];
  approved: boolean;
  invoiceDate: string | null;
  fromName: string | null;
  fromGroup: BillerGroup | null;
  container: string | null;
  /** The container number when that container has a page this invoice is on. Null otherwise. */
  containerKey: string | null;
  billed: string | null;
  chargedFrom: string | null;
  chargedTo: string | null;
  /** The reason staff recorded when the invoice is Not audited. */
  asideReason: string | null;
  /** Checked, with nothing found, but a free-time check had no contract to read. */
  needsContract: boolean;
  /** A trucker or chassis bill: only the contract checks run on it. */
  contractOnly: boolean;
  mayNotOwe: MayNotOwe;
};

export type Tone = "" | "gold" | "blue" | "teal" | "rust";

export type StatusView = { label: string; tone: Tone };

/** One container on the Containers list and in search results. */
export type ContainerCard = {
  container: string;
  /** "Norhaven Line · Port Newark", with only what the approved invoices agree on. Empty when nothing is known. */
  line: string;
  invoices: number;
  status: StatusView;
  /** Other outcomes and disclosures: "1 being checked", "Contract checks only", "1 shared invoice not in totals". */
  notes: string[];
  billed: { label: string; text: string; note: string | null }[];
  filters: { findings: boolean; dispute: boolean; clean: boolean };
  /** Invoices on it that also cover another container, so their amounts are in no container total. */
  shared: number;
  /** What the list's own search box matches: the number, bills of lading and invoice numbers. */
  search: string[];
  /** What the search at the top also matches. */
  carriers: string[];
};

/** One dispute email waiting for this approver's decision. Only an approver ever gets one. */
export type ApprovalTask = {
  id: string;
  carrier: string;
  invoiceNumber: string;
  reference: string;
  /** Null when the email asks for a review without a dollar amount. */
  requested: Money | null;
  /**
   * "Jan 6, 2027, 11:59 PM ET": the last minute this request can still be approved, in Eastern time. It is the
   * package's own expiry (30 days, the authorization's end or the carrier's cutoff, whichever is first).
   */
  reviewBy: string | null;
  /** A late request: the carrier's dispute window had passed when it was prepared. */
  late: boolean;
};

/** Everything the search at the top looks through: this customer's own invoices and containers. `year` is the current year in Eastern time. */
export type SearchIndex = { invoices: InvoiceRow[]; containers: ContainerCard[]; year: number };

/**
 * What the top search matches on an invoice: its number, its container and who billed it. A search with no
 * letter or digit in it (only punctuation) finds nothing, never everything.
 */
export function searchInvoices(rows: readonly InvoiceRow[], needle: string): InvoiceRow[] {
  if (searchKey(needle) === "") return [];
  return rows.filter((row) => matchesText(needle, [row.invoiceNumber, row.container, row.fromName]));
}

/** What the top search matches on a container: its number, bills of lading, invoice numbers and carriers. */
export function searchContainers(cards: readonly ContainerCard[], needle: string): ContainerCard[] {
  if (searchKey(needle) === "") return [];
  return cards.filter((card) => matchesText(needle, [...card.search, ...card.carriers]));
}

const NOT_AUDITED = "Not audited";

/**
 * The words the customer sees for each status the database gives an invoice.
 * "No issues found" needs every check finished with nothing found: the database's No issues found, and the
 * money calculation agreeing that nothing is open. On a trucker or chassis bill only the contract checks
 * run, so it reads "No contract issues found". "Confirmed savings" stands for any recovery, because an
 * invoice's total does not say whether it was a refund, a credit or a lower bill.
 *
 * The database's Approved means staff recorded the finding as ready to dispute. It does not mean anyone
 * approved a dispute email, so it reads "Dispute being prepared".
 */
export const NO_ISSUES = "No issues found";
export const NO_CONTRACT_ISSUES = "No contract issues found";
export const BEING_PREPARED = "Dispute being prepared";

export function invoiceStatus(row: Pick<InvoiceRow, "status" | "needsContract" | "mayNotOwe" | "contractOnly">): StatusView {
  switch (row.status) {
    case "Validated":
      return { label: "May not owe", tone: "gold" };
    case "Approved":
      return { label: BEING_PREPARED, tone: "blue" };
    case "Under dispute":
      return { label: "With the carrier", tone: "blue" };
    case "Accepted":
      return { label: "Agreed, awaiting proof", tone: "blue" };
    case "Carrier declined":
      return { label: "Carrier declined", tone: "rust" };
    case "Partially recovered":
      return { label: "Partly recovered", tone: "teal" };
    case "Recovered":
      return { label: "Confirmed savings", tone: "teal" };
    case "No issues found":
      if (row.mayNotOwe.kind !== "none") return { label: "Being checked", tone: "blue" };
      return { label: row.contractOnly ? NO_CONTRACT_ISSUES : NO_ISSUES, tone: "" };
    case "Checked":
      return row.needsContract ? { label: "Checked · Contract missing", tone: "gold" } : { label: "Checked", tone: "" };
    case "Being checked":
      return { label: "Being checked", tone: "blue" };
    default:
      return { label: row.status, tone: "" };
  }
}

/** A finding's own status, in the same words as its invoice. */
export function findingStatus(status: string): StatusView {
  return invoiceStatus({ status, needsContract: false, contractOnly: false, mayNotOwe: { kind: "unknown" } });
}

export type StatusFilter = "findings" | "correct" | "in-progress";
export type BillerFilter = BillerGroup;

const STATUS_FILTERS: readonly StatusFilter[] = ["findings", "correct", "in-progress"];
const BILLER_FILTERS: readonly BillerFilter[] = ["carrier", "terminal", "trucker"];

export function isStatusFilter(value: string | undefined): value is StatusFilter {
  return STATUS_FILTERS.some((filter) => filter === value);
}

export function isBillerFilter(value: string | undefined): value is BillerFilter {
  return BILLER_FILTERS.some((filter) => filter === value);
}

/** The labels a finding can carry, in the order a dispute moves. */
export const FINDING_LABELS = ["Validated", "Approved", "Under dispute", "Carrier declined", "Accepted", "Partially recovered", "Recovered", "Closed"] as const;

export function matchesStatus(row: InvoiceRow, filter: StatusFilter): boolean {
  if (filter === "findings") return (FINDING_LABELS as readonly string[]).includes(row.status);
  const label = invoiceStatus(row).label;
  if (filter === "correct") return label === NO_ISSUES || label === NO_CONTRACT_ISSUES;
  // Everything the list shows as "Being checked", whatever the database calls it, and what has only arrived.
  return row.status === "Received" || label === "Being checked";
}

export function isNotAudited(row: Pick<InvoiceRow, "status">): boolean {
  return row.status === NOT_AUDITED;
}

/**
 * Letters and digits only, lower case, so "nh-1202", "NH 1202" and "NH1202" find the same invoice. Letters
 * of every script are kept, so a name typed in Greek or Chinese is matched as typed and never as nothing.
 */
export function searchKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export function matchesText(needle: string, fields: readonly (string | null)[]): boolean {
  const key = searchKey(needle);
  if (key === "") return true;
  return fields.some((field) => field !== null && searchKey(field).includes(key));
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

/** "$2,400" for a whole amount, "$2,400.50" otherwise. Never rounds. */
export function shortMoney(amount: string, currency: string): string {
  return formatMoney(amount, currency).replace(/\.00$/, "");
}

/** Each currency's amount, joined and never added: "$90 · EUR 15". */
export function shortMoneyList(list: readonly Money[]): string {
  return list.map((item) => shortMoney(item.amount, item.currency)).join(" · ");
}

/** Each currency's amount, joined: "$90.00 · EUR 15.00". */
export function formatMoneyList(list: readonly Money[]): string {
  return list.map((item) => formatMoney(item.amount, item.currency)).join(" · ");
}

/** True when any entry is above zero, read from the string. */
export function anyAboveZero(list: readonly Money[]): boolean {
  return list.some((item) => !item.amount.startsWith("-") && /[1-9]/.test(item.amount));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 22" for an ISO day. */
export function formatShortDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return value;
  return `${MONTHS[Number(match[2]) - 1] ?? match[2]} ${Number(match[3])}`;
}

/** "Dec 22, 2026" for an ISO day. */
export function formatDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return value;
  return `${formatShortDate(value)}, ${match[1]}`;
}

/** A day in a list: "Dec 22" in the current Eastern year, "Dec 22, 2025" in any other. */
export function formatListDate(value: string, year: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return value;
  return Number(match[1]) === year ? formatShortDate(value) : formatDate(value);
}

/** The year it is now in Eastern time, for the lists. Run on the server, so the page and the browser agree. */
export function easternYear(now: Date = new Date()): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" }).format(now));
}

/** Always with the year: "Dec 6–11, 2026", "Nov 26 – Dec 1, 2026", "Dec 28, 2025 – Jan 3, 2026", or one day. */
export function formatRange(from: string, to: string | null): string {
  if (to === null || to === from) return formatDate(from);
  const start = /^(\d{4})-(\d{2})-(\d{2})/.exec(from);
  const end = /^(\d{4})-(\d{2})-(\d{2})/.exec(to);
  if (start === null || end === null) return `${formatDate(from)} – ${formatDate(to)}`;
  if (start[1] !== end[1]) return `${formatDate(from)} – ${formatDate(to)}`;
  if (start[2] === end[2]) return `${formatShortDate(from)}–${Number(end[3])}, ${end[1]}`;
  return `${formatShortDate(from)} – ${formatDate(to)}`;
}

export function countOf(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function invoiceHref(id: string): string {
  return `/invoices/${encodeURIComponent(id)}`;
}

export function containerHref(container: string, section?: "invoices" | "findings"): string {
  const base = `/containers/${encodeURIComponent(container)}`;
  return section === undefined ? base : `${base}/${section}`;
}

export const PAGE_SIZE = 15;

/** Morning until noon, afternoon until six, evening after. No name: the portal stores none. */
export function greetingAt(hour: number): string {
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}
