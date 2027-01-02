import { Decimal } from "decimal.js";
import { blText, parseContainer } from "dd-core";
import {
  byCurrencyKey,
  invoiceMoneyOf,
  moneyTotals,
  type AcceptedNote,
  type BillerType,
  type InvoiceMoney,
  type OverviewInvoiceRow,
  type OverviewMoney,
  type StageTotal,
  type Unallocated,
} from "./overview";

/**
 * The Containers pages (P03, P04), built on the portal server from one snapshot.
 *
 * Membership: a reviewed, active charge line of an invoice approved at its current revision places that
 * invoice on the line's container, when the number parses. Nothing else does: no trip matching, no
 * unapproved value. An invoice is "whole" on a container only when every active line has that one number.
 * Only whole invoices bring their invoice-wide money (billed, Validated, Under dispute, accepted, Recovered)
 * to a container, and each is the Overview's own per-invoice result (invoiceMoneyOf), added by currency.
 * Any other invoice ("shared") adds nothing and is disclosed by count. No amount is split or allocated.
 */

export type ContainerLineRow = {
  invoice_id: string;
  line_id: string;
  container: string;
  charge: string;
  charged_from: string;
  charged_to: string;
  amount: string;
  currency: string;
};

export type ContainerFactRow = { invoice_id: string; fact: string; value: string };

export type ContainerFindingRow = {
  invoice_id: string;
  finding_status_id: string;
  title: string;
  rule: string;
  rule_version: number;
  reason: string;
  status: string;
  amount: string | null;
  amount_note: string | null;
  currency: string | null;
  recovered: unknown;
  line_ids: unknown;
  invoice_wide: boolean;
};

/** The columns of portal_invoices the pages use. */
export type ContainerInvoiceRow = {
  invoice_id: string;
  invoice_number: string;
  status: string;
  approved: boolean;
  from_name: string | null;
};

export type ContainerInputs = {
  lines: readonly ContainerLineRow[];
  facts: readonly ContainerFactRow[];
  findings: readonly ContainerFindingRow[];
  invoices: readonly ContainerInvoiceRow[];
  overview: readonly OverviewInvoiceRow[];
};

export type BilledCell = { amounts: OverviewMoney[]; leftOut: number };

export type ContainerStatus = {
  /** The status that leads. Never a settled one while a dispute or a check is still open. */
  primary: string;
  /** Every other outcome on the container, so a mixed one is never shown as one. */
  others: { label: string; count: number }[];
  /** True when every invoice on it is from a trucker or chassis provider. */
  contractChecksOnly: boolean;
  /** With findings, and every open unsent one is recorded as ready to dispute (Approved): none is only Validated. */
  preparing: boolean;
};

/** One value, several (each shown with its source on P04), or none. */
export type Agreed = { kind: "none" } | { kind: "one"; value: string } | { kind: "many"; values: string[] };

export type ContainerRow = {
  container: string;
  bls: string[];
  carriers: Agreed;
  ports: Agreed;
  available: Agreed;
  billed: Record<BillerType, BilledCell>;
  validated: StageTotal[];
  unallocated: number;
  invoices: number;
  /** Invoices on this container that also cover another container or have a line with no number. */
  shared: number;
  status: ContainerStatus;
  filters: { findings: boolean; dispute: boolean; clean: boolean };
  search: string[];
};

export type ContainerList = {
  rows: ContainerRow[];
  /** Invoices set aside (Not audited). They are on no container and count in nothing. */
  notAudited: number;
  /** Invoices with past disputes or recoveries that are not approved now, so they can't be placed. */
  unplaced: number;
};

export type FindingView = {
  title: string;
  rule: string;
  ruleVersion: number;
  reason: string;
  status: string;
  amount: string | null;
  amountNote: string | null;
  currency: string | null;
  recovered: OverviewMoney[];
};

export type ChargeView = {
  key: string;
  invoiceId: string;
  invoiceNumber: string;
  fromName: string | null;
  type: BillerType;
  charge: string;
  chargedFrom: string;
  chargedTo: string;
  amount: string;
  currency: string;
  /** The statuses of findings that cite this very line at the invoice's current revision. Never an amount. */
  statuses: string[];
};

export type InvoiceFindings = {
  invoiceId: string;
  invoiceNumber: string;
  shared: boolean;
  /** Findings whose lines, at the current revision, are all on this container. */
  onLines: FindingView[];
  /** Findings that cite this container's lines and another container's too. Shown without an amount. */
  acrossContainers: FindingView[];
  /** Findings on the whole invoice. */
  invoiceWide: FindingView[];
  /** Findings from an earlier revision of the invoice, which can't be tied to a current line. */
  earlier: FindingView[];
};

export type TimelineEntry = { date: string; until: string | null; label: string; invoiceNumber: string; bl: string | null; shared: boolean };

export type ContainerRecord = {
  container: string;
  bls: string[];
  carriers: Agreed;
  ports: Agreed;
  /** Each invoice with its own B/L and port, so values that disagree are shown with their source. */
  invoices: { id: string; number: string; fromName: string | null; type: BillerType; status: string; shared: boolean; bl: string | null; port: string | null }[];
  billed: OverviewMoney[];
  billedLeftOut: number;
  validated: StageTotal[];
  dispute: StageTotal[];
  unallocated: Unallocated;
  recovered: OverviewMoney[];
  accepted: AcceptedNote;
  /**
   * Whole invoices with accepted or recovered money that is left out of recovered and accepted above,
   * because the invoice was corrected after that finding's run, so its original container can't be shown.
   */
  historyLeftOut: number;
  shared: number;
  charges: ChargeView[];
  findings: InvoiceFindings[];
  invoiceDates: TimelineEntry[];
  lineDates: TimelineEntry[];
};

const MONEY = /^-?\d+\.\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FINDING_ORDER = ["Under dispute", "Validated", "Approved", "Accepted", "Partially recovered", "Carrier declined", "Recovered", "Closed"];
const DATE_LABELS: Record<string, string> = {
  container_availability_date: "Available for pickup",
  free_time_start: "Free time starts",
  free_time_end: "Free time ends",
  earliest_return_date: "Earliest return date",
  invoice_date: "Invoice issued",
};

type Placed = {
  money: InvoiceMoney;
  number: string;
  status: string;
  stage: string;
  fromName: string | null;
  /** The one container every active line names, or null. */
  whole: string | null;
  containers: Set<string>;
  lines: (ContainerLineRow & { key: string | null })[];
  facts: Map<string, string>;
  findings: ContainerFindingRow[];
};

function place(inputs: ContainerInputs): { placed: Map<string, Placed>; byContainer: Map<string, Placed[]> } {
  const overview = new Map(inputs.overview.map((row) => [row.invoice_id, row]));
  const invoices = new Map(inputs.invoices.map((row) => [row.invoice_id, row]));
  const placed = new Map<string, Placed>();
  for (const line of inputs.lines) {
    const row = overview.get(line.invoice_id);
    const invoice = invoices.get(line.invoice_id);
    // Every source must agree the invoice is shown and approved now; otherwise it is placed nowhere.
    if (row === undefined || invoice === undefined || !invoice.approved) continue;
    let entry = placed.get(line.invoice_id);
    if (entry === undefined) {
      entry = {
        money: invoiceMoneyOf(row),
        number: invoice.invoice_number,
        status: invoice.status,
        stage: row.stage,
        fromName: invoice.from_name,
        whole: null,
        containers: new Set(),
        lines: [],
        facts: new Map(),
        findings: [],
      };
      placed.set(line.invoice_id, entry);
    }
    const key = containerOf(line.container);
    entry.lines.push({ ...line, key });
    if (key !== null) entry.containers.add(key);
  }
  for (const entry of placed.values()) {
    const first = entry.lines[0]?.key ?? null;
    entry.whole = first !== null && entry.lines.every((line) => line.key === first) ? first : null;
  }
  for (const fact of inputs.facts) placed.get(fact.invoice_id)?.facts.set(fact.fact, fact.value);
  for (const finding of inputs.findings) placed.get(finding.invoice_id)?.findings.push(finding);
  const byContainer = new Map<string, Placed[]>();
  for (const entry of placed.values()) {
    for (const container of entry.containers) {
      const list = byContainer.get(container) ?? [];
      list.push(entry);
      byContainer.set(container, list);
    }
  }
  return { placed, byContainer };
}

export function buildContainerList(inputs: ContainerInputs): ContainerList {
  const { byContainer } = place(inputs);
  const rows = [...byContainer.entries()].map(([container, list]) => rowOf(container, list));
  rows.sort((left, right) => left.container.localeCompare(right.container));
  const onContainer = new Set([...byContainer.values()].flatMap((list) => list.map((entry) => entry.money.invoice.id)));
  const findingInvoices = new Set(inputs.findings.filter((row) => isHistory(row.status)).map((row) => row.invoice_id));
  return {
    rows,
    notAudited: inputs.invoices.filter((row) => row.status === "Not audited").length,
    // On a container = at least one active line with a valid number. Approved invoices whose numbers
    // are all invalid are on none, so their history is unplaced too.
    unplaced: [...findingInvoices].filter((id) => !onContainer.has(id)).length,
  };
}

export function buildContainerRecord(inputs: ContainerInputs, requested: string): ContainerRecord | null {
  const container = containerOf(requested);
  if (container === null) return null;
  const list = place(inputs).byContainer.get(container);
  if (list === undefined) return null;
  const whole = list.filter((entry) => entry.whole === container);
  const history = whole.map((entry) => historyOf(entry, container));
  const totals = moneyTotals(history.map((item) => item.money));
  const billed = billedOf(whole);
  return {
    container,
    bls: distinct(list.map((entry) => blOf(entry))),
    carriers: agreed(list.filter((entry) => entry.money.invoice.type === "carrier").map((entry) => entry.fromName)),
    ports: agreed(list.map((entry) => entry.facts.get("port_of_discharge") ?? null)),
    invoices: list
      .map((entry) => ({
        id: entry.money.invoice.id,
        number: entry.number,
        fromName: entry.fromName,
        type: entry.money.invoice.type,
        status: entry.status,
        shared: entry.whole !== container,
        bl: blOf(entry),
        port: entry.facts.get("port_of_discharge") ?? null,
      }))
      .sort((left, right) => left.number.localeCompare(right.number)),
    billed: billed.amounts,
    billedLeftOut: billed.leftOut + list.length - whole.length,
    validated: totals.validated,
    dispute: totals.dispute,
    unallocated: totals.unallocated,
    recovered: recoveredOf(history.flatMap((item) => item.recovered)),
    accepted: totals.accepted,
    historyLeftOut: history.filter((item) => item.leftOut).length,
    shared: list.length - whole.length,
    charges: list
      .flatMap((entry) =>
        entry.lines
          .filter((line) => line.key === container)
          .map((line) => ({
            key: `${entry.money.invoice.id}:${line.line_id}`,
            invoiceId: entry.money.invoice.id,
            invoiceNumber: entry.number,
            fromName: entry.fromName,
            type: entry.money.invoice.type,
            charge: line.charge,
            chargedFrom: line.charged_from,
            chargedTo: line.charged_to,
            amount: line.amount,
            currency: line.currency,
            statuses: lineStatuses(entry, line.line_id),
          })),
      )
      .sort((left, right) => left.chargedFrom.localeCompare(right.chargedFrom) || left.invoiceNumber.localeCompare(right.invoiceNumber)),
    findings: list
      .map((entry) => findingsOf(entry, container))
      .filter((item) => item.onLines.length + item.acrossContainers.length + item.invoiceWide.length + item.earlier.length > 0),
    invoiceDates: list
      .flatMap((entry) =>
        Object.keys(DATE_LABELS).flatMap((fact) => {
          const value = entry.facts.get(fact);
          return value === undefined || !DATE.test(value)
            ? []
            : [{ date: value, until: null, label: DATE_LABELS[fact] ?? fact, invoiceNumber: entry.number, bl: blOf(entry), shared: entry.whole !== container }];
        }),
      )
      .sort(byDate),
    lineDates: list
      .flatMap((entry) =>
        entry.lines
          .filter((line) => line.key === container && DATE.test(line.charged_from) && DATE.test(line.charged_to))
          .map((line) => ({
            date: line.charged_from,
            until: line.charged_to === line.charged_from ? null : line.charged_to,
            label: `${chargeName(line.charge)} billed`,
            invoiceNumber: entry.number,
            bl: blOf(entry),
            shared: false,
          })),
      )
      .sort(byDate),
  };
}

/** The ISO container number, or null when the reviewed value does not parse. */
export function containerOf(text: string): string | null {
  const parsed = parseContainer(text);
  return typeof parsed === "string" ? parsed : null;
}

function rowOf(container: string, list: readonly Placed[]): ContainerRow {
  const whole = list.filter((entry) => entry.whole === container);
  const totals = moneyTotals(whole.map((entry) => entry.money));
  const billed = Object.fromEntries(
    (["carrier", "terminal", "drayage", "chassis", "unclassified"] as const).map((type) => {
      const cell = billedOf(whole.filter((entry) => entry.money.invoice.type === type));
      const shared = list.filter((entry) => entry.whole !== container && entry.money.invoice.type === type).length;
      return [type, { amounts: cell.amounts, leftOut: cell.leftOut + shared }];
    }),
  ) as Record<BillerType, BilledCell>;
  const status = statusOf(list, container);
  const labels = relevantFindings(list, container).map((row) => row.status);
  return {
    container,
    bls: distinct(list.map((entry) => blOf(entry))),
    carriers: agreed(list.filter((entry) => entry.money.invoice.type === "carrier").map((entry) => entry.fromName)),
    ports: agreed(list.map((entry) => entry.facts.get("port_of_discharge") ?? null)),
    available: agreed(whole.map((entry) => entry.facts.get("container_availability_date") ?? null)),
    billed,
    validated: totals.validated,
    unallocated: totals.unallocated.validated,
    invoices: list.length,
    shared: list.length - whole.length,
    status,
    filters: {
      findings: labels.some((label) => label === "Validated" || label === "Approved"),
      dispute: labels.includes("Under dispute"),
      clean: status.primary === "No issues found",
    },
    search: [container, ...list.flatMap((entry) => [entry.number, blOf(entry) ?? ""])].filter((text) => text !== ""),
  };
}

/**
 * Findings that may concern this container: every finding on a whole invoice; on a shared invoice, those
 * citing this container's lines, and any that can't be tied to a line (so an open dispute is never hidden).
 */
function relevantFindings(list: readonly Placed[], container: string): ContainerFindingRow[] {
  return list.flatMap((entry) => {
    if (entry.whole === container) return entry.findings;
    const mine = new Set(entry.lines.filter((line) => line.key === container).map((line) => line.line_id));
    return entry.findings.filter((row) => {
      const ids = lineIdsOf(row);
      return row.invoice_wide || ids === null || ids.some((id) => mine.has(id));
    });
  });
}

function statusOf(list: readonly Placed[], container: string): ContainerStatus {
  const counts = new Map<string, number>();
  for (const row of relevantFindings(list, container)) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  const checking = list.filter((entry) => entry.stage !== "Checked" || entry.status === "Being checked" || entry.status === "Received").length;
  const notPursued = list.filter((entry) => entry.status === "Not pursued").length;
  // An ordinary Checked invoice still counts, so a settled one never hides an incomplete check beside it.
  const checked = list.filter((entry) => entry.stage === "Checked" && entry.status === "Checked").length;
  const outcomes: { label: string; count: number }[] = [];
  const ordered = ["Under dispute", "Validated", "Approved"].map((label) => ({ label, count: counts.get(label) ?? 0 }));
  outcomes.push(...ordered);
  if (checking > 0) outcomes.push({ label: "Being checked", count: checking });
  for (const label of FINDING_ORDER.slice(3)) outcomes.push({ label, count: counts.get(label) ?? 0 });
  if (notPursued > 0) outcomes.push({ label: "Not pursued", count: notPursued });
  const anyOther = outcomes.some((item) => item.count > 0);
  // With no other outcome the fallback below says Checked; with one, Checked is a secondary count.
  if (anyOther && checked > 0) outcomes.push({ label: "Checked", count: checked });
  const present = outcomes.filter((item) => item.count > 0);
  let primary: string;
  const lead = present[0];
  if (lead === undefined) {
    primary = list.every((entry) => entry.status === "No issues found") ? "No issues found" : "Checked";
  } else {
    primary = lead.label === "Under dispute" ? "In dispute" : lead.label === "Validated" || lead.label === "Approved" ? "With findings" : lead.label;
  }
  const skip = primary === "With findings" ? ["Validated", "Approved"] : primary === "In dispute" ? ["Under dispute"] : [primary];
  return {
    primary,
    others: present.filter((item) => !skip.includes(item.label)),
    contractChecksOnly: list.every((entry) => entry.money.invoice.type === "drayage" || entry.money.invoice.type === "chassis"),
    preparing: primary === "With findings" && (counts.get("Validated") ?? 0) === 0 && (counts.get("Approved") ?? 0) > 0,
  };
}

function lineStatuses(entry: Placed, lineId: string): string[] {
  const labels = entry.findings
    .filter((row) => !row.invoice_wide && (lineIdsOf(row) ?? []).includes(lineId))
    .map((row) => row.status);
  return distinct(labels);
}

function findingsOf(entry: Placed, container: string): InvoiceFindings {
  const mine = new Set(entry.lines.filter((line) => line.key === container).map((line) => line.line_id));
  const shared = entry.whole !== container;
  const result: InvoiceFindings = {
    invoiceId: entry.money.invoice.id,
    invoiceNumber: entry.number,
    shared,
    onLines: [],
    acrossContainers: [],
    invoiceWide: [],
    earlier: [],
  };
  for (const row of entry.findings) {
    const ids = lineIdsOf(row);
    // Revision first: a finding whose run saw another revision is from an earlier version, invoice-wide or not.
    if (ids === null) result.earlier.push(findingView(row));
    else if (row.invoice_wide) result.invoiceWide.push(findingView(row));
    else if (ids.length > 0 && ids.every((id) => mine.has(id))) result.onLines.push(findingView(row));
    else if (ids.some((id) => mine.has(id))) result.acrossContainers.push(findingView(row));
  }
  return result;
}

function findingView(row: ContainerFindingRow): FindingView {
  return {
    title: row.title,
    rule: row.rule,
    ruleVersion: row.rule_version,
    reason: row.reason.replace(/\s+/g, " ").trim(),
    status: row.status,
    amount: row.amount !== null && MONEY.test(row.amount) ? row.amount : null,
    amountNote: row.amount_note,
    currency: row.currency,
    recovered: moneyList(row.recovered),
  };
}

/** Valid printed totals of whole invoices, per currency. An invoice without one is left out and counted. */
function billedOf(whole: readonly Placed[]): { amounts: OverviewMoney[]; leftOut: number } {
  const sums = new Map<string, Decimal>();
  let leftOut = 0;
  for (const entry of whole) {
    const { billed, currency } = entry.money.invoice;
    if (billed === null) {
      leftOut += 1;
      continue;
    }
    sums.set(currency, (sums.get(currency) ?? new Decimal(0)).plus(billed));
  }
  return { amounts: moneyOf(sums), leftOut };
}

/** Ledger recovery (qualifying entries less exact reversals) of the given findings, per currency. */
function recoveredOf(rows: readonly ContainerFindingRow[]): OverviewMoney[] {
  const sums = new Map<string, Decimal>();
  for (const row of rows) {
    for (const money of moneyList(row.recovered)) sums.set(money.currency, (sums.get(money.currency) ?? new Decimal(0)).plus(money.amount));
  }
  return moneyOf(sums).filter((money) => new Decimal(money.amount).greaterThan(0));
}

/**
 * A whole invoice's money for this container, with past accepted and recovered money kept only where its
 * original container is known: the finding's own run saw the invoice's current revision, and every line it
 * cites is an active line on this container now. Anything else (say, the lines were corrected from another
 * container and the invoice approved again) stays on the invoice's own page and is disclosed by count here.
 * Validated and Under dispute are unchanged: invoiceMoneyOf already leaves out a changed invoice.
 */
function historyOf(entry: Placed, container: string): { money: InvoiceMoney; recovered: ContainerFindingRow[]; leftOut: boolean } {
  const mine = new Set(entry.lines.filter((line) => line.key === container).map((line) => line.line_id));
  const known = (revision: string | null, ids: readonly string[] | null): boolean =>
    revision === entry.money.invoice.revision && ids !== null && ids.every((id) => mine.has(id));
  const items = entry.money.invoice.items.filter((item) => item.bucket !== "accepted" || known(item.runRevision, item.lineIds));
  // portal_container_findings returns line_ids only at the finding's own revision, so null means unknown.
  const recovered = entry.findings.filter((row) => moneyList(row.recovered).some((money) => new Decimal(money.amount).greaterThan(0)));
  const kept = recovered.filter((row) => known(entry.money.invoice.revision, lineIdsOf(row)));
  return {
    money: { ...entry.money, invoice: { ...entry.money.invoice, items } },
    recovered: kept,
    leftOut: items.length !== entry.money.invoice.items.length || kept.length !== recovered.length,
  };
}

function moneyOf(sums: ReadonlyMap<string, Decimal>): OverviewMoney[] {
  return [...sums.entries()].sort(byCurrencyKey).map(([currency, amount]) => ({ currency, amount: amount.toFixed(2) }));
}

function moneyList(value: unknown): OverviewMoney[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { currency, amount } = item as Record<string, unknown>;
    return typeof currency === "string" && typeof amount === "string" && MONEY.test(amount) ? [{ currency, amount }] : [];
  });
}

function lineIdsOf(row: ContainerFindingRow): string[] | null {
  if (!Array.isArray(row.line_ids)) return null;
  return row.line_ids.filter((id): id is string => typeof id === "string");
}

function blOf(entry: Placed): string | null {
  const value = entry.facts.get("bl_number");
  if (value === undefined) return null;
  return blText(value) ?? value;
}

function isHistory(label: string): boolean {
  return ["Under dispute", "Carrier declined", "Accepted", "Partially recovered", "Recovered", "Closed"].includes(label);
}

function agreed(values: readonly (string | null)[]): Agreed {
  const list = distinct(values);
  if (list.length === 0) return { kind: "none" };
  if (list.length === 1) return { kind: "one", value: list[0] ?? "" };
  return { kind: "many", values: list };
}

function distinct(values: readonly (string | null)[]): string[] {
  return [...new Set(values.filter((value): value is string => value !== null && value.trim() !== ""))].sort();
}

/** The reviewed charge kind, as a word: "demurrage" reads "Demurrage". */
export function chargeName(charge: string): string {
  return charge === "" ? charge : `${charge[0]?.toUpperCase() ?? ""}${charge.slice(1)}`;
}

function byDate(left: TimelineEntry, right: TimelineEntry): number {
  return left.date.localeCompare(right.date) || left.invoiceNumber.localeCompare(right.invoiceNumber) || left.label.localeCompare(right.label);
}
