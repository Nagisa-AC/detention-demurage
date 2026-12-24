"use client";

import { useState } from "react";
import { CarrierLabel, Money, StatTile, StatTiles } from "ui";
import { useKeptForm } from "../kept-form";
import { deadlineState, newYorkDate } from "dd-core/time-limits";
import { amountsDiffer, groupOf, ruleLabel, windowLines, type CheckCell, type FindingLimitView } from "../../../findings-view";
import { RECOVERED_NOTE, recoveredText, type RecoveredAmount } from "../../../recovered-view";
import type { RecoveredState } from "../../../recovered-state";
import { formatAmount, minusAmount } from "../../../review-format";
import type { FindingsBoard, FindingsTableRow } from "../../../findings-data";
import { saveUnpaidAction, type UnpaidFormState } from "./unpaid-action";

const UNPAID_CHECKS_AGAIN = "Run the checks again to update totals.";

type Tab = "all" | "findings" | "clear" | "review" | "manual" | "refused";
type Sort = "dispute" | "number" | "date" | "days";

export function FindingsTable({
  customerId,
  board,
  recovered = [],
  recoveredMissing,
  today,
}: {
  customerId: string;
  board: FindingsBoard;
  /** Recovered for this customer only, one total per currency. */
  recovered?: readonly RecoveredAmount[];
  /** Set when the customer has no settings: Recovered shows a dash with this note instead of 0.00. */
  recoveredMissing?: string | undefined;
  today?: string;
}) {
  const asOf = today ?? newYorkDate();
  const [query, setQuery] = useState("");
  const [carrier, setCarrier] = useState("all");
  const [check, setCheck] = useState("any");
  const [sort, setSort] = useState<Sort>("dispute");
  const [findingsOnly, setFindingsOnly] = useState(false);
  const [day0, setDay0] = useState(false);
  const [tab, setTab] = useState<Tab>("all");
  const convention = day0 ? "day0" : "day1";
  const carriers = unique(board.rows.map((row) => row.carrier));
  const checks = unique(board.rows.flatMap((row) => [...row.day0.checks, ...row.day1.checks].map((item) => item.label.split(" · ")[0] ?? item.label)));
  const searched = board.rows.filter((row) => matches(row, query, carrier, check, convention));
  const narrowed = findingsOnly ? searched.filter((row) => slice(row, convention).checks.length > 0) : searched;
  const counts = {
    all: narrowed.length,
    findings: narrowed.filter((row) => slice(row, convention).checks.length > 0).length,
    clear: narrowed.filter((row) => slice(row, convention).checks.length === 0).length,
    review: narrowed.filter((row) => {
      const view = slice(row, convention);
      return view.needsInfo || view.notes.length > 0 || isHeld(view);
    }).length,
    manual: narrowed.filter((row) => slice(row, convention).manual).length,
    refused: narrowed.filter((row) => isRefused(row, convention)).length,
  };
  const visible = narrowed.filter((row) => inTab(row, tab, convention)).slice().sort((left, right) => compareRows(left, right, sort, convention));
  const total = convention === "day0" ? board.day0Total : board.day1Total;
  const other = convention === "day0" ? board.day1Total : board.day0Total;
  const defense = convention === "day0" ? (board.day0Defense ?? null) : (board.day1Defense ?? null);
  const deadlines = deadlineCounts(board.rows, convention, asOf);
  const largest = largestFinding(board.rows, convention);

  return (
    <>
      <StatTiles className="stat-tiles">
        <StatTile
          label="Disputable"
          value={board.outOfDate ? <span className="v word">Out of date</span> : <StatMoney total={total} />}
          sub={
            <>
              {board.outOfDate ? "These checks are out of date. Run them again." : dayNote(convention, total, other)}
              <span className="s">
                {deadlines.soon} within 60 days · {deadlines.past} past the estimated file-by
              </span>
            </>
          }
        />
        <StatTile label="Defense only — for review" value={<StatMoney total={defense} />} sub="Not savings" />
        <StatTile label="Invoices" value={board.approved + board.waiting} sub={`${board.approved} approved · ${board.waiting} waiting for review`} />
        <StatTile
          label="Largest finding"
          value={largest === null ? "—" : <span className="v word mono">{largest.number}</span>}
          sub={largest === null ? "—" : `${largest.label} · ${formatAmount(largest.amount)}`}
        />
        <StatTile
          label="Recovered"
          value={recoveredMissing === undefined ? <RecoveredTile totals={recovered} /> : "—"}
          sub={recoveredMissing ?? RECOVERED_NOTE}
        />
      </StatTiles>
      <div className="filters">
        <div className="f" style={{ width: 340 }}>
          <label className="mono" htmlFor="finding-search">
            Search
          </label>
          <div className="input">
            <SearchIcon />
            <input
              id="finding-search"
              value={query}
              placeholder="Invoice, container or B/L"
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>
        <div className="f" style={{ width: 220 }}>
          <label className="mono" htmlFor="finding-carrier">
            Carrier
          </label>
          <div className="input">
            <select id="finding-carrier" value={carrier} onChange={(event) => setCarrier(event.target.value)}>
              <option value="all">All carriers</option>
              {carriers.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="f" style={{ width: 200 }}>
          <label className="mono" htmlFor="finding-check">
            Check
          </label>
          <div className="input">
            <select id="finding-check" value={check} onChange={(event) => setCheck(event.target.value)}>
              <option value="any">Any</option>
              {checks.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="f" style={{ width: 240 }}>
          <label className="mono" htmlFor="finding-sort">
            Sort by
          </label>
          <div className="input">
            <select id="finding-sort" value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
              <option value="dispute">Largest dispute</option>
              <option value="number">Invoice number</option>
              <option value="date">Invoice date</option>
              <option value="days">Days to invoice</option>
            </select>
          </div>
        </div>
        <div className="f">
          <label className="mono">Show</label>
          <div className="show">
            <label>
              <input type="checkbox" checked={findingsOnly} onChange={(event) => setFindingsOnly(event.target.checked)} />
              Findings only
            </label>
            <label>
              <input type="checkbox" checked={day0} onChange={(event) => setDay0(event.target.checked)} />
              Day 0 count
            </label>
          </div>
        </div>
        <div className="right">
          {visible.length} {visible.length === 1 ? "invoice" : "invoices"}
        </div>
      </div>
      <LimitGroups customerId={customerId} rows={visible} convention={convention} today={asOf} />
      <div className="card">
        <div className="tabs" role="tablist">
          <TabButton id="all" current={tab} count={counts.all} onSelect={setTab}>
            All
          </TabButton>
          <TabButton id="findings" current={tab} count={counts.findings} onSelect={setTab}>
            Findings
          </TabButton>
          <TabButton id="clear" current={tab} count={counts.clear} onSelect={setTab}>
            No findings
          </TabButton>
          <TabButton id="review" current={tab} count={counts.review} onSelect={setTab}>
            Needs review
          </TabButton>
          <TabButton id="manual" current={tab} count={counts.manual} onSelect={setTab}>
            Manual entry
          </TabButton>
          <TabButton id="refused" current={tab} count={counts.refused} onSelect={setTab}>
            Do not pursue
          </TabButton>
        </div>
        <table>
          <thead>
            <tr>
              <th>Invoice</th>
              <th>Check</th>
              <th className="r">Billed</th>
              <th className="r">In dispute</th>
              <th className="r">Invoice date</th>
              <th className="r">Days to invoice</th>
              <th>Status</th>
              <th>
                <span className="sr">More</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={8} className="none">
                  No invoices in this view.
                </td>
              </tr>
            ) : null}
            {visible.map((row) => (
              <FindingRow key={row.invoiceId} customerId={customerId} row={row} convention={convention} today={asOf} />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function FindingRow({
  customerId,
  row,
  convention,
  today,
}: {
  customerId: string;
  row: FindingsTableRow;
  convention: "day0" | "day1";
  today: string;
}) {
  const view = slice(row, convention);
  const other = slice(row, convention === "day0" ? "day1" : "day0");
  const warn = disputeDiffers(view, other);
  const shown = disputeOf(view);
  const correct = shown !== null && row.billed !== null ? minusAmount(row.billed, shown) : null;
  const links = findingLinks(customerId, row.number, view.checks);
  const limits = new Map((view.limits ?? []).map((limit) => [limit.findingId, limit]));
  const linked = new Set(links.map((link) => link.findingId));
  const sub = [
    row.carrier,
    row.container,
    row.pages > 1 ? `${row.pages} pages` : null,
    row.unpaid === true ? "Marked unpaid" : null,
    row.replacedByNumber === null ? null : `Replaced by ${row.replacedByNumber}`,
    row.replacesNumber === null ? null : `Replaces ${row.replacesNumber}`,
  ]
    .filter((part) => part !== null && part !== "")
    .join(" · ");
  return (
    <tr>
      <td>
        <a className="inv" href={`/review/${row.invoiceId}`} aria-label={`Open invoice: ${row.number}`}>
          <span className="badge">{row.initials}</span>
          <span>
            <span className="n">
              <span className="mono2">{row.number}</span>
              <span className="tag">Approved</span>
            </span>
            <span className="sub">{sub}</span>
            {row.party === undefined || row.party === null ? null : (
              <span className="sub approved-carrier">
                Carrier <CarrierLabel id={row.party.id} name={row.party.name} />
              </span>
            )}
          </span>
        </a>
      </td>
      <td>
        {row.partyNote !== null ? <span className="check none">{row.partyNote}</span> : null}
        {view.checks.length === 0 && row.partyNote === null ? <span className="check none">No findings</span> : null}
        {view.checks.map((item) => (
          <CheckItem key={item.label} item={item} links={links} limits={limits} today={today} />
        ))}
        {view.notes.map((note) => (
          <div key={note} className="why">
            {note}
          </div>
        ))}
        {view.held === undefined || view.held === null ? null : (
          <div className="why held">
            Amount held. {view.held.reasons.join(" ")} {view.held.deadline}
          </div>
        )}
        {(view.limits ?? [])
          .filter((limit) => !linked.has(limit.findingId))
          .map((limit) => (
            <div key={limit.findingId} className="why window">
              {windowLines(limit, today).join(" · ")}
            </div>
          ))}
      </td>
      <td className="r">
        {correct !== null && row.billed !== null ? (
          <>
            <div className="strike">{formatAmount(row.billed)}</div>
            <div className="amt">{correct}</div>
          </>
        ) : (
          <div className="amt">{row.billed === null ? "—" : formatAmount(row.billed)}</div>
        )}
      </td>
      <td className="r">
        {view.recovered !== undefined && view.recovered !== null && view.amounts.length <= 1 ? (
          <span className="pill">{recoveredCellText(view.recovered)}</span>
        ) : view.recorded ? (
          shown !== null ? (
            <span className={warn ? "pill warn" : "pill"}>{formatAmount(shown)}</span>
          ) : isHeld(view) ? (
            <span className="none">Held</span>
          ) : view.undetermined && view.amounts.length === 0 ? (
            <span className="none">Undetermined</span>
          ) : (
            <span className="none">—</span>
          )
        ) : view.undetermined && view.amounts.length === 0 ? (
          <span className="none">Undetermined</span>
        ) : view.amounts.length === 0 ? (
          <span className="none">—</span>
        ) : (
          view.amounts.map((amount, index) => (
            <span key={`${amount}-${index}`} className={warn ? "pill warn" : "pill"}>
              {formatAmount(amount)}
            </span>
          ))
        )}
        {view.recovered !== undefined && view.recovered !== null && view.amounts.length > 1 ? (
          <div className="why recovered-note">{recoveredNoteText(row.number, view.leadRule ?? null, view.recovered)}</div>
        ) : null}
        {view.calculation === undefined || view.calculation === null ? null : <div className="why">{view.calculation}</div>}
      </td>
      <td className="r">{row.invoiceDate ?? "—"}</td>
      <td className={view.daysWarn ? "r days-warn" : "r"}>{row.days ?? "—"}</td>
      <td className={statusOf(row, view, warn) === "Passed every check" ? "none" : undefined}>{statusOf(row, view, warn)}</td>
      <td className="row-menu-cell">
        <RowMenu customerId={customerId} row={row} links={links} />
      </td>
    </tr>
  );
}

/** One link per finding on the row, named by what it opens: "Open finding: Late invoice, SYN-1003". */
export type FindingLink = { findingId: string; text: string; href: string; name: string };

/**
 * Each finding of each check gets its own link. A check with one finding is linked by its label; a check
 * with several shows one link per finding, "Free time 1 of 2", in stored order.
 */
export function findingLinks(customerId: string, number: string, checks: readonly CheckCell[]): FindingLink[] {
  return checks.flatMap((item) => {
    const base = item.label.split(" · ")[0] ?? item.label;
    const count = item.findingIds.length;
    return item.findingIds.map((findingId, index) => {
      const text = count === 1 ? item.label : `${base} ${index + 1} of ${count}`;
      return { findingId, text, href: `/customers/${customerId}/findings/${findingId}`, name: `Open finding: ${text}, ${number}` };
    });
  });
}

/** A check in the Check column: its finding link or links, the reason, and each finding's dispute window as plain text. */
function CheckItem({
  item,
  links,
  limits,
  today,
}: {
  item: CheckCell;
  links: readonly FindingLink[];
  limits: ReadonlyMap<string, FindingLimitView>;
  today: string;
}) {
  const own = links.filter((link) => item.findingIds.includes(link.findingId));
  const windowOf = (findingId: string): string | null => {
    const limit = limits.get(findingId);
    return limit === undefined ? null : windowLines(limit, today).join(" · ");
  };
  const only = own.length === 1 ? own[0] : undefined;
  if (own.length <= 1) {
    const window = only === undefined ? null : windowOf(only.findingId);
    return (
      <div className="check">
        {only === undefined ? (
          item.label
        ) : (
          <a className="check-link" href={only.href} aria-label={only.name}>
            {only.text}
          </a>
        )}
        <div className="why">{item.reason}</div>
        {window === null ? null : <div className="why window">{window}</div>}
      </div>
    );
  }
  return (
    <div className="check">
      {own.map((link) => {
        const window = windowOf(link.findingId);
        return (
          <div key={link.findingId} className="check-finding">
            <a className="check-link" href={link.href} aria-label={link.name}>
              {link.text}
            </a>
            {window === null ? null : <div className="why window">{window}</div>}
          </div>
        );
      })}
      <div className="why">{item.reason}</div>
    </div>
  );
}

/** The row's own actions, behind a menu so the row reads as I03: open a finding, open the invoice, and the unpaid mark. */
function RowMenu({ customerId, row, links }: { customerId: string; row: FindingsTableRow; links: readonly FindingLink[] }) {
  return (
    <details className="row-menu">
      <summary aria-label={`More for ${row.number}`}>
        <span aria-hidden="true">⋯</span>
      </summary>
      <div className="row-menu-panel">
        {links.map((link) => (
          <a key={link.findingId} href={link.href} aria-label={link.name}>
            Open finding: {link.text}
          </a>
        ))}
        <a href={`/review/${row.invoiceId}`}>Invoice</a>
        <UnpaidForm customerId={customerId} invoiceId={row.invoiceId} number={row.number} unpaid={row.unpaid === true} />
      </div>
    </details>
  );
}

/**
 * With several findings on the invoice, the cell keeps the checks amount and this labelled note names
 * what the lead finding recovered: "SYN-1004 free time: recovered 500.00". No invoice-level outstanding amount.
 */
export function recoveredNoteText(number: string, rule: string | null, state: RecoveredState): string {
  const label = rule === null ? "lead finding" : ruleLabel(rule).toLowerCase();
  const text =
    state.partial && state.agreed !== null
      ? `${formatAmount(state.recovered)} of ${formatAmount(state.agreed)} recovered`
      : `recovered ${formatAmount(state.recovered)}`;
  return `${number} ${label}: ${text}`;
}

/** The lead finding's recovered state, worded as the finding header: "Recovered 250.00", or "100.00 of 250.00 recovered" when partial. */
export function recoveredCellText(state: RecoveredState): string {
  if (state.partial && state.agreed !== null) return `${formatAmount(state.recovered)} of ${formatAmount(state.agreed)} recovered`;
  return `Recovered ${formatAmount(state.recovered)}`;
}

function TabButton({
  id,
  current,
  count,
  onSelect,
  children,
}: {
  id: Tab;
  current: Tab;
  count: number;
  onSelect: (tab: Tab) => void;
  children: string;
}) {
  const on = current === id;
  return (
    <button type="button" className={on ? "tab on" : "tab"} role="tab" aria-selected={on} onClick={() => onSelect(id)}>
      {children} <span className="count">{count}</span>
    </button>
  );
}

function StatMoney({ total }: { total: { amount: string; currency: string } | null }) {
  if (total === null) return "—";
  return <Money amount={formatAmount(total.amount)} currency={total.currency} size="headline" />;
}

/** One currency shows like the other money tiles. None is 0.00, and several are listed. */
function RecoveredTile({ totals }: { totals: readonly RecoveredAmount[] }) {
  const only = totals.length === 1 ? totals[0] : undefined;
  if (only !== undefined) return <Money amount={formatAmount(only.amount)} currency={only.currency} size="headline" />;
  return <span className={totals.length === 0 ? undefined : "v word"}>{recoveredText(totals)}</span>;
}

function dayNote(
  convention: "day0" | "day1",
  current: { amount: string; currency: string } | null,
  other: { amount: string; currency: string } | null,
): string {
  const name = convention === "day0" ? "Day 0 count" : "Day 1 count";
  const otherName = convention === "day0" ? "day 1" : "day 0";
  if (current === null || other === null || (current.amount === other.amount && current.currency === other.currency)) return name;
  return `${name} · ${otherName} gives ${formatAmount(other.amount)}`;
}

function largestFinding(rows: readonly FindingsTableRow[], convention: "day0" | "day1"): { number: string; label: string; amount: string } | null {
  const ranked = rows.flatMap((row) => {
    const view = slice(row, convention);
    if (view.recorded && (view.doNotPursue || view.supersededBy !== "")) return [];
    const stored = view.recorded ? view.disputable : null;
    if (stored !== null) {
      const cents = centsOf(stored);
      if (cents === null || cents <= 0) return [];
      return [{ number: row.number, label: view.checks[0]?.label.split(" · ")[0] ?? "Finding", amount: stored, cents }];
    }
    return view.amounts.flatMap((amount, index) => {
      const cents = centsOf(amount);
      if (cents === null) return [];
      const label = view.checks[index]?.label.split(" · ")[0] ?? view.checks[0]?.label ?? "Finding";
      return [{ number: row.number, label, amount, cents }];
    });
  });
  const best = ranked.reduce<(typeof ranked)[number] | null>((current, item) => (current === null || item.cents > current.cents ? item : current), null);
  return best === null ? null : { number: best.number, label: best.label, amount: best.amount };
}

function statusOf(row: FindingsTableRow, view: ReturnType<typeof slice>, warn: boolean): string {
  if (row.partyNote !== null) return row.partyNote;
  if (view.recorded ? view.doNotPursue : row.refused) return "Do not pursue";
  if (view.supersededBy !== "") return `Superseded by ${view.supersededBy}`;
  if (view.manual) return "Needs manual entry";
  if (isHeld(view)) return "Amount held";
  if ((view.needsInfo || view.notes.length > 0) && view.checks.length === 0) return "Needs review";
  if (warn && view.checks.length > 0) return "Changes with day count";
  if (view.checks.length > 0) return "Ready for a case";
  return "Passed every check";
}

function inTab(row: FindingsTableRow, tab: Tab, convention: "day0" | "day1"): boolean {
  const view = slice(row, convention);
  if (tab === "findings") return view.checks.length > 0;
  if (tab === "clear") return view.checks.length === 0;
  if (tab === "review") return view.needsInfo || view.notes.length > 0 || isHeld(view);
  if (tab === "manual") return view.manual;
  if (tab === "refused") return isRefused(row, convention);
  return true;
}

function matches(row: FindingsTableRow, query: string, carrier: string, check: string, convention: "day0" | "day1"): boolean {
  if (carrier !== "all" && row.carrier !== carrier) return false;
  const view = slice(row, convention);
  if (check !== "any" && !view.checks.some((item) => (item.label.split(" · ")[0] ?? item.label) === check)) return false;
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return [row.number, row.container ?? "", row.bl ?? ""].some((value) => value.toLowerCase().includes(needle));
}

function compareRows(left: FindingsTableRow, right: FindingsTableRow, sort: Sort, convention: "day0" | "day1"): number {
  if (sort === "number") return left.number.localeCompare(right.number);
  if (sort === "date") return (left.invoiceDate ?? "").localeCompare(right.invoiceDate ?? "");
  if (sort === "days") return (right.days ?? -1) - (left.days ?? -1);
  return disputeCents(slice(right, convention)) - disputeCents(slice(left, convention)) || left.number.localeCompare(right.number);
}

function disputeOf(view: ReturnType<typeof slice>): string | null {
  if (view.recorded && view.disputable !== null && view.disputable !== "0.00") return view.disputable;
  if (view.recorded) return null;
  return view.amounts.length === 1 ? (view.amounts[0] ?? null) : null;
}

function disputeDiffers(view: ReturnType<typeof slice>, other: ReturnType<typeof slice>): boolean {
  if (view.recorded && other.recorded && view.disputable !== null && other.disputable !== null) return view.disputable !== other.disputable;
  return amountsDiffer(view.amounts, other.amounts);
}

function disputeCents(view: ReturnType<typeof slice>): number {
  if (view.recorded && view.disputable !== null) return centsOf(view.disputable) ?? -1;
  return maxCents(view.amounts);
}

function isHeld(view: ReturnType<typeof slice>): boolean {
  return view.held !== undefined && view.held !== null;
}

function isRefused(row: FindingsTableRow, convention: "day0" | "day1"): boolean {
  const view = slice(row, convention);
  return view.recorded ? view.doNotPursue : row.refused;
}

function slice(row: FindingsTableRow, convention: "day0" | "day1") {
  return convention === "day0" ? row.day0 : row.day1;
}

function LimitGroups({
  customerId,
  rows,
  convention,
  today,
}: {
  customerId: string;
  rows: readonly FindingsTableRow[];
  convention: "day0" | "day1";
  today: string;
}) {
  const groups = [
    ["disputable", "Disputable"],
    ["defense", "Defense only — for review"],
    ["outside", "Outside time limits"],
  ] as const;
  return (
    <div className="limit-groups">
      {groups.map(([id, title]) => {
        const items = rows.flatMap((row) => {
          const view = slice(row, convention);
          const links = findingLinks(customerId, row.number, view.checks);
          return (view.limits ?? [])
            .filter((limit) => groupOf(limit) === id)
            .map((limit) => ({ row, limit, link: links.find((item) => item.findingId === limit.findingId) }));
        });
        return (
          <section key={id} aria-label={title}>
            <h2>{title}</h2>
            {items.length === 0 ? <p>None</p> : null}
            <ul>
              {items.map(({ row, limit, link }) => {
                const excluded = exclusionLabel(slice(row, convention));
                return (
                  <li key={limit.findingId}>
                    <a
                      href={`/customers/${customerId}/findings/${limit.findingId}`}
                      aria-label={link?.name ?? `Open finding: ${row.number}`}
                    >
                      {row.number}
                    </a>
                    {" · "}
                    {windowLines(limit, today).join(" · ")}
                    {excluded === null ? null : ` · ${excluded}`}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const unpaidInitial: UnpaidFormState = { message: "" };

function exclusionLabel(view: { doNotPursue: boolean; supersededBy: string }): string | null {
  if (view.supersededBy !== "") return `Excluded — replaced by ${view.supersededBy}`;
  if (view.doNotPursue) return "Excluded — do not pursue";
  return null;
}

export function UnpaidForm({
  customerId,
  invoiceId,
  number,
  unpaid,
}: {
  customerId: string;
  invoiceId: string;
  number: string;
  unpaid: boolean;
}) {
  const [state, form] = useKeptForm(saveUnpaidAction, unpaidInitial, (done) => done.message === UNPAID_CHECKS_AGAIN);
  return (
    <form {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="invoiceId" value={invoiceId} />
      <p>{unpaid ? "Marked unpaid" : "Not marked unpaid"}</p>
      <input name="note" aria-label={`Unpaid note for ${number}`} placeholder="Who said it is unpaid, and how they know" />
      {unpaid ? (
        <button type="submit" name="intent" value="withdraw">
          Withdraw unpaid mark
        </button>
      ) : (
        <button type="submit" name="intent" value="mark">
          Still unpaid
        </button>
      )}
      {state.message === "" ? null : (
        <p className={`form-status ${state.message === UNPAID_CHECKS_AGAIN ? "ok" : "err"}`} role="status">
          {state.message}
        </p>
      )}
    </form>
  );
}

function deadlineCounts(rows: readonly FindingsTableRow[], convention: "day0" | "day1", today: string): { soon: number; past: number } {
  let soon = 0;
  let past = 0;
  for (const row of rows) {
    for (const limit of slice(row, convention).limits ?? []) {
      if (limit.partyKind !== "terminal" || limit.timeLimit !== "open") continue;
      const fileBy = limit.fileBy?.slice(0, 10) ?? "";
      if (fileBy === "") continue;
      const state = deadlineState(fileBy, today);
      if (state === "soon") soon += 1;
      if (state === "passed") past += 1;
    }
  }
  return { soon, past };
}

function maxCents(amounts: readonly string[]): number {
  let best = -1;
  for (const amount of amounts) {
    const cents = centsOf(amount);
    if (cents !== null && cents > best) best = cents;
  }
  return best;
}

function centsOf(amount: string): number | null {
  const match = /^(-?)(\d+)\.(\d{2})$/.exec(amount.trim());
  if (match === null) return null;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 100 + Number(match[3]));
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
      <circle cx="7" cy="7" r="4.25" />
      <path d="M10.5 10.5 13.5 13.5" />
    </svg>
  );
}
