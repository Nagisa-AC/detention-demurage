/**
 * The sample portal's fixed records: nine made-up invoices on six containers for a made-up importer.
 * Every name, date, rate and amount is from the approved design (version 7). Totals are computed from
 * the days and rates below, in whole dollars, never typed in. Nothing here is read from or sent anywhere.
 */
export type Status = "waiting" | "correct" | "sent" | "paid" | "pending";
export type Kind = "Carrier" | "Terminal" | "Trucker";
export type Issue = "" | "free" | "duplicate" | "late";

export const statuses: Record<Status, string> = {
  waiting: "Needs your OK",
  correct: "Correct bill",
  sent: "With the carrier",
  paid: "Money back",
  pending: "Not audited",
};

/** What each flagged day says in the day-by-day table. */
export const issueText: Record<Exclude<Issue, "">, string> = {
  free: "Billed during free time",
  duplicate: "Already billed on NH-1201",
  late: "Billed after the 30-day limit",
};

type Source = {
  id: string;
  name: string;
  container: string;
  state: Status;
  reason: string;
  dates: readonly string[];
  kind?: Kind;
  issued?: string;
  charge?: string;
  rate?: number;
  flags?: readonly Issue[];
  due?: string;
  title?: string;
  /** The printed total, when it is not days times rate. */
  billed?: number;
  refunded?: string;
  /** The dispute email's paragraphs, between the shared opening and sign-off. */
  email?: readonly string[];
};

const late: readonly Issue[] = ["late", "late", "late", "late"];

const source: readonly Source[] = [
  {
    id: "NH-1202", issued: "Dec 14", charge: "Demurrage", name: "Norhaven Line", container: "TSTU3001009", rate: 250,
    dates: ["Dec 6", "Dec 7", "Dec 8", "Dec 9", "Dec 10", "Dec 11"],
    flags: ["free", "free", "", "", "duplicate", "duplicate"], state: "waiting", due: "Jan 13",
    title: "Norhaven Line charged 4 days it should not have",
    reason: "NH-1202 shows free time from Dec 3 through Dec 7. Dec 6 and 7 were free. NH-1201 already billed Dec 10 and 11. Only Dec 8 and 9 belong on this bill.",
    email: [
      "The invoice shows free time from December 3 through December 7, but charges for December 6 and 7. At $250 per day, that adds $500.",
      "Invoice NH-1201 already billed December 10 and 11 for the same container. Those two days add another $500. Please remove the four days and reduce this invoice by $1,000, from $1,500 to $500.",
    ],
  },
  {
    id: "NH-1201", issued: "Dec 13", charge: "Demurrage", name: "Norhaven Line", container: "TSTU3001009", rate: 250,
    dates: ["Dec 10", "Dec 11"], state: "correct",
    reason: "Both days fall after free time. This is the original charge for Dec 10 and 11. We flagged the repeat on NH-1202.",
  },
  {
    id: "T-40912", kind: "Terminal", name: "Newark terminal", container: "TSTU3001009", rate: 150,
    dates: ["Dec 8", "Dec 9"], charge: "Storage", state: "correct",
    reason: "Newark terminal billed storage on Dec 8 and 9. Two days at $150 add up to the $300 billed.",
  },
  {
    id: "RT-7731", kind: "Trucker", name: "Local trucker", container: "TSTU3001009",
    dates: [], charge: "Drayage and chassis", billed: 855, state: "pending", title: "Local trucker · Drayage and chassis",
    reason: "The $855 trucking bill is included in the container total. Tidemark has not audited it.",
  },
  {
    id: "CB-2207", issued: "Dec 12", name: "Cobalt Line", container: "CBLU4410027", rate: 150,
    dates: ["Oct 29", "Oct 30", "Oct 31", "Nov 1"], flags: late, state: "sent",
    title: "Cobalt Line billed 41 days after the last charge",
    reason: "The last charge was Nov 1. The invoice was issued Dec 12, 41 days later. That exceeds the 30-day limit by 11 days.",
    email: [
      "It covers October 29 through November 1 at $150 per day. The invoice was issued December 12, 41 days after the last charge. This is beyond the 30-day billing limit. Please waive all four days, a total of $600.",
    ],
  },
  {
    id: "CB-3091", name: "Cobalt Line", container: "NBYU2209416", rate: 400,
    dates: ["Dec 1", "Dec 2", "Dec 3", "Dec 4", "Dec 5", "Dec 6"], refunded: "Dec 22", billed: 3000, state: "paid",
    title: "Cobalt Line refunded a $600 billing error",
    reason: "Six days at $400 come to $2,400. The invoice total was $3,000. Cobalt Line refunded the $600 difference.",
    email: ["Six days at $400 per day add up to $2,400. The total billed was $3,000. Please refund the $600 difference."],
  },
  {
    id: "AF-6188", name: "Ashford Line", container: "MERU3301827", rate: 300, dates: ["Dec 2", "Dec 3", "Dec 4"], state: "correct",
    reason: "Three days at $300 add up to the $900 billed.",
  },
  {
    id: "ST-3924", name: "Stonebridge Line", container: "ORCU1273612", rate: 380,
    dates: ["Nov 26", "Nov 27", "Nov 28", "Nov 29", "Nov 30", "Dec 1"],
    flags: ["free", "free", "free", "free", "free", ""], state: "waiting", due: "Jan 3",
    title: "Stonebridge Line charged 5 free days",
    reason: "The invoice says free time ended Nov 30. Nov 26 through Nov 30 were free. Only Dec 1 should have been billed.",
    email: [
      "The invoice shows that free time ended November 30. It includes five free days, November 26 through November 30, at $380 per day. Please remove $1,900 from the $2,280 billed, leaving $380 for December 1.",
    ],
  },
  {
    id: "AF-0195", name: "Ashford Line", container: "EWLU1426023", rate: 320, dates: ["Nov 25", "Nov 26"], state: "correct",
    reason: "Two days at $320 add up to the $640 billed.",
  },
];

export type Invoice = Omit<Source, "kind" | "billed" | "rate" | "email"> & {
  kind: Kind;
  rate: number;
  billed: number;
  lines: readonly { date: string; issue: Issue }[];
  /** What the bill should be after review. `null` for a bill Tidemark has not audited. */
  checked: number | null;
  /** Billed minus checked. `null` for a bill Tidemark has not audited. */
  flagged: number | null;
  email: readonly string[] | null;
};

export const invoices: readonly Invoice[] = source.map((item) => {
  const kind = item.kind ?? "Carrier";
  const rate = item.rate ?? 0;
  const email = item.email ?? null;
  if (item.state === "pending") return { ...item, kind, rate, email, billed: item.billed ?? 0, lines: [], checked: null, flagged: null };
  const billed = item.billed ?? item.dates.length * rate;
  const lines = item.dates.map((date, index) => ({ date, issue: item.flags?.[index] ?? "" }));
  const checked = lines.filter((line) => !line.issue).length * rate;
  return { ...item, kind, rate, email, billed, lines, checked, flagged: billed - checked };
});

/** Invoice ids the visitor has approved in this visit. It lives in page state, so a reload starts over. */
export type Approved = ReadonlySet<string>;

export function invoice(id: string): Invoice {
  const found = invoices.find((item) => item.id === id);
  if (!found) throw new Error(`No sample invoice ${id}`);
  return found;
}

export function statusOf(item: Invoice, approved: Approved): Status {
  return approved.has(item.id) ? "sent" : item.state;
}

export function byStatus(status: Status, approved: Approved): Invoice[] {
  return invoices.filter((item) => statusOf(item, approved) === status);
}

export function total(list: readonly Invoice[], key: "flagged" | "billed" = "flagged"): number {
  return list.reduce((sum, item) => sum + (item[key] ?? 0), 0);
}

export const containerIds: readonly string[] = [...new Set(invoices.map((item) => item.container))];

const kindOrder: Record<Kind, number> = { Carrier: 0, Terminal: 1, Trucker: 2 };

export type ContainerData = {
  id: string;
  files: Invoice[];
  disputes: Invoice[];
  primary: Invoice;
  billed: number;
  flagged: number;
  should: number;
};

export function containerData(id: string): ContainerData {
  const files = invoices.filter((item) => item.container === id).sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.id.localeCompare(b.id));
  const disputes = files.filter((item) => (item.flagged ?? 0) > 0);
  const primary = disputes[0] ?? files[0];
  if (!primary) throw new Error(`No sample container ${id}`);
  const billed = total(files, "billed");
  const flagged = total(files);
  return { id, files, disputes, primary, billed, flagged, should: billed - flagged };
}

export type Summary = { billed: number; flagged: number; waiting: number; sent: number; paid: number };

export function summary(approved: Approved): Summary {
  return {
    billed: total(invoices, "billed"),
    flagged: total(invoices),
    waiting: total(byStatus("waiting", approved)),
    sent: total(byStatus("sent", approved)),
    paid: total(byStatus("paid", approved)),
  };
}

/** Only a dispute that still needs the visitor's OK can be approved. */
export function canApprove(id: string, approved: Approved): boolean {
  const found = invoices.find((item) => item.id === id);
  return found !== undefined && statusOf(found, approved) === "waiting";
}

export const customer = "Harbor Home Goods";

/** The dispute email as shown: the shared opening, the invoice's own paragraphs, the shared sign-off. */
export function emailParagraphs(item: Invoice): string[] {
  if (!item.email) return [];
  return [`We are writing on behalf of ${customer} about invoice ${item.id}, for container ${item.container}.`, ...item.email, `Tidemark, on behalf of ${customer}`];
}

export function usd(value: number): string {
  return `$${value.toLocaleString("en-US")}`;
}

export function count(value: number, label: string): string {
  return `${value} ${label}${value === 1 ? "" : "s"}`;
}

/** The CSV behind "Download CSV": built in the browser from the records above. */
export function sampleCsv(approved: Approved): string {
  const rows: (string | number | null)[][] = [
    ["Company", "Invoice", "Container", "Status", "Billed (USD)", "Looks wrong (USD)"],
    ...invoices.map((item) => [item.name, item.id, item.container, statuses[statusOf(item, approved)], item.billed, item.flagged]),
  ];
  return rows.map((row) => row.map((cell) => cell ?? "").join(",")).join("\r\n");
}
