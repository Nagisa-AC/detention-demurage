import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { Icon } from "./icons";
import type { RecordTab } from "./portal-state";
import { Badge, Bills, Card, Go, useOpen, usePortal } from "./portal-views";
import { containerData, count, statusOf, usd, type ContainerData, type Invoice, type Issue } from "./sample-data";
import s from "./home.module.css";

/** The first container has the fullest story: three companies, a gate receipt and a contract that was not sent. */
const featured = "TSTU3001009";

type Happening = { date: string; name: string; source: string; type?: "flag" | "storage" };

function happenings({ id, primary, flagged }: ContainerData, paid: boolean): Happening[] {
  if (id === featured) {
    return [
      { date: "Dec 3", name: "Ready for pickup", source: "Invoice NH-1202" },
      { date: "Dec 6", name: "Carrier starts charging demurrage", source: "Invoice NH-1202", type: "flag" },
      { date: "Dec 7", name: "Free time ends (5 days)", source: "Printed on invoice NH-1202" },
      { date: "Dec 8–9", name: "Terminal storage billed", source: "Invoice T-40912", type: "storage" },
      { date: "Dec 11", name: "Picked up", source: "Gate receipt" },
      { date: "Dec 13", name: "First carrier invoice bills Dec 10–11", source: "Invoice NH-1201" },
      { date: "Dec 14", name: "Second carrier invoice bills Dec 10–11 again", source: "Invoice NH-1202", type: "flag" },
    ];
  }
  const source = `Invoice ${primary.id}`;
  if (primary.id === "ST-3924") {
    return [
      { date: "Nov 26", name: "Carrier starts charging during free time", source, type: "flag" },
      { date: "Nov 30", name: "Free time ends", source: "Printed on invoice ST-3924" },
      { date: "Dec 1", name: "Last day billed", source },
    ];
  }
  if (primary.id === "CB-2207") {
    return [
      { date: "Oct 29", name: "Billing starts", source },
      { date: "Nov 1", name: "Last day billed", source },
      { date: "Dec 12", name: "Invoice issued 41 days after the last charge", source, type: "flag" },
    ];
  }
  const history: Happening[] = primary.lines.map((day) => ({ date: day.date, name: `${usd(primary.rate)} billed`, source }));
  if (paid && primary.refunded) history.push({ date: primary.refunded, name: `${usd(flagged)} refunded`, source: primary.name });
  return history;
}

function History({ data, paid, sources }: { data: ContainerData; paid: boolean; sources: number }) {
  return (
    <section className={`${s.recBox} ${s.historyBox}`}>
      <div className={s.recTitle}><h3>What happened</h3><span>from {count(sources, "source")}</span></div>
      <ol className={s.recordEvents}>
        {happenings(data, paid).map((event) => (
          <li key={event.date + event.name} className={event.type ? s[event.type] : undefined}><span>{event.date}</span><div>{event.name}<small>{event.source}</small></div></li>
        ))}
      </ol>
    </section>
  );
}

/** "Demurrage Dec 6–11" over "6 days × $250". */
function ChargeText({ item }: { item: Invoice }) {
  if (item.state === "pending") return <>{item.charge}</>;
  const first = item.dates[0];
  const last = item.dates.at(-1);
  const rate = `${count(item.lines.length, "day")} × ${usd(item.rate)}`;
  if (!first || !last) return <>{rate}</>;
  const [firstMonth] = first.split(" ");
  const [lastMonth, lastDay] = last.split(" ");
  const dates = `${first}–${lastMonth === firstMonth ? lastDay : last}`;
  return <>{[item.charge, dates].filter(Boolean).join(" ")}<small>{rate}</small></>;
}

function ChargeRow({ item }: { item: Invoice }) {
  return (
    <tr {...useOpen(`detail/${item.id}`)}>
      <td><Go to={`detail/${item.id}`} className={s.chargeLink}><span className={`${s.companyTag} ${s[item.kind.toLowerCase()]}`}>{item.name}</span><small>{item.id}</small></Go></td>
      <td><ChargeText item={item} /></td>
      <td><span className={s.chargeLabel}>Billed</span>{usd(item.billed)}</td>
      <td className={item.flagged ? s.rust : undefined}><span className={s.chargeLabel}>Should be</span>{item.checked === null ? <small>Not audited</small> : usd(item.checked)}</td>
    </tr>
  );
}

function Charges({ files }: { files: readonly Invoice[] }) {
  return (
    <section className={s.recBox}>
      <div className={s.recTitle}><h3>Every charge</h3></div>
      <table className={s.chargeList} aria-label="Every charge">
        <thead><tr><th>From</th><th>Charge</th><th>Billed</th><th>Should be</th></tr></thead>
        <tbody>{files.map((item) => <ChargeRow key={item.id} item={item} />)}</tbody>
      </table>
    </section>
  );
}

type Finding = { heading: string; note: string; cite?: string; issue?: Exclude<Issue, ""> };

function Findings({ data, paid }: { data: ContainerData; paid: boolean }) {
  const { approved } = usePortal();
  const { id, primary, disputes } = data;
  const issues: Finding[] = id === featured
    ? [
        { heading: "Charged during free time", note: "Dec 6 and 7 were free. The invoice says free time ended Dec 7.", cite: "46 CFR 545.5", issue: "free" },
        { heading: "Billed twice", note: "Dec 10 and 11 were already on NH-1201.", issue: "duplicate" },
      ]
    : disputes.map((item) => ({ heading: item.title ?? "", note: item.reason, cite: item.id }));
  return (
    <section className={`${s.recBox} ${s.findingsBox}`}>
      <div className={s.recTitle}>
        <h3>Findings</h3>
        {disputes.length ? <Go to={`detail/${primary.id}`} className={s.recordReview}>{statusOf(primary, approved) === "waiting" ? "Review the dispute" : "View the dispute"}</Go> : null}
      </div>
      {issues.length === 0 ? <div className={s.recFinding}><div><b>Correct bill</b><p>{primary.reason}</p></div></div> : null}
      {issues.map((finding) => {
        const amount = finding.issue ? primary.lines.filter((line) => line.issue === finding.issue).length * primary.rate : primary.flagged ?? 0;
        return (
          <div key={finding.heading} className={s.recFinding}>
            <div><b>{finding.heading}</b><p>{finding.note}</p>{finding.cite ? <span className={s.evidenceRef}>{finding.cite}</span> : null}</div>
            <div className={s.findingPrice}><strong className={paid ? s.green : s.rust}>{usd(amount)}</strong><Badge item={primary} /></div>
          </div>
        );
      })}
    </section>
  );
}

function Evidence({ data, sources }: { data: ContainerData; sources: number }) {
  return (
    <Card title="Evidence" side={<span>{count(sources, "source")}</span>}>
      {data.files.map((item) => (
        <Go key={item.id} to={`detail/${item.id}`} className={`${s.pLine} ${s.sourceLine}`}>
          <Icon name="FileText" size={19} />
          <span className={s.rowMain}><b>{item.kind} invoice {item.id}</b><small>{item.name}{item.issued ? ` · Issued ${item.issued}` : ""} · {item.charge || "Invoice charges"}{item.state === "pending" ? " · Not audited" : ""}</small></span>
          <Icon name="ChevronRight" size={16} />
        </Go>
      ))}
      {data.id === featured ? (
        <div className={`${s.pLine} ${s.sourceLine}`}>
          <Icon name="FileCheck2" size={19} />
          <span className={s.rowMain}><b>Gate receipt</b><small>{data.id} · Picked up at Port Newark on Dec 11</small></span>
        </div>
      ) : null}
    </Card>
  );
}

function DisputeList({ data }: { data: ContainerData }) {
  const { approved } = usePortal();
  return (
    <Card title="Disputes">
      {data.disputes.length === 0 ? <p className={s.pPad}>No disputes for this container.</p> : null}
      {data.disputes.map((item) => (
        <Go key={item.id} to={`detail/${item.id}`} className={`${s.pLine} ${s.caseLine}`}>
          <span className={s.rowMain}><b>{item.name} · {item.id}</b><small>{item.title}{statusOf(item, approved) === "waiting" ? ` · Send by ${item.due}` : ""}</small></span>
          <Badge item={item} /><span className={s.rowNum}>{usd(item.flagged ?? 0)}</span><Icon name="ChevronRight" size={17} />
        </Go>
      ))}
    </Card>
  );
}

const tabOrder: readonly RecordTab[] = ["record", "invoices", "evidence", "disputes"];

/** One record layout for all six containers. */
export function ContainerRecord({ id, tab, preview }: { id: string; tab: RecordTab; preview: boolean }) {
  const { approved, dispatch } = usePortal();
  const tabs = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const data = containerData(id);
  const { files, primary, disputes, billed, should, flagged } = data;
  const newark = id === featured;
  const companies = new Set(files.map((item) => item.name)).size;
  const sources = files.length + (newark ? 1 : 0);
  const paid = statusOf(primary, approved) === "paid";
  const totals: [string, number][] = [["Billed", billed], ["Should be", should], [paid ? "Money back" : "May not owe", flagged]];
  const outcome = paid ? `${usd(flagged)} refunded.` : flagged ? `${usd(flagged)} of ${usd(billed)} may not be owed.` : "No billing errors found.";
  const documents = newark ? ["2 carrier invoices", "Terminal invoice", "Trucker invoice · not audited", "Gate receipt"] : ["Carrier invoice"];
  const unaudited = files.find((item) => item.checked === null);
  const labels: [RecordTab, string, number?][] = [["record", "Record"], ["invoices", "Invoices", files.length], ["evidence", "Evidence", sources], ["disputes", "Disputes", disputes.length]];

  // Arrow keys, Home and End move between the tabs, as the tab pattern expects. Focus follows the selection.
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = tabOrder.indexOf(tab);
    const size = tabOrder.length;
    const moves: Record<string, number> = { ArrowRight: (at + 1) % size, ArrowLeft: (at + size - 1) % size, Home: 0, End: size - 1 };
    const next = tabOrder[moves[event.key] ?? -1];
    if (!next) return;
    event.preventDefault();
    dispatch({ type: "tab", tab: next });
    tabs.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus({ preventScroll: true });
  };
  const showMore = () => {
    dispatch({ type: "more" });
    panel.current?.focus({ preventScroll: true });
  };

  const panels: Record<RecordTab, () => ReactNode> = {
    record: () => (
      <>
        {preview ? <button type="button" className={`${s.plainBtn} ${s.recordMore}`} aria-expanded="false" aria-controls="recordDetails" onClick={showMore}>Show more <Icon name="ChevronDown" size={16} /></button> : null}
        <div className={s.recordGrid} id="recordDetails">
          <History data={data} paid={paid} sources={sources} />
          <div className={s.chargeColumn}><Charges files={files} /><Findings data={data} paid={paid} /></div>
        </div>
      </>
    ),
    invoices: () => <Bills files={files} heading="Invoices for this container" />,
    evidence: () => <Evidence data={data} sources={sources} />,
    disputes: () => <DisputeList data={data} />,
  };

  return (
    <div className={s.containerView}>
      <div className={s.recordIntro}>
        <div>
          <p className={s.recordKicker}>Container · {primary.name}{newark ? <><span className={s.billRefs}> · NH-1201 / NH-1202</span> · Port Newark</> : null}</p>
          <h2>{id}</h2>
          <p>{newark ? "December · " : ""}{companies} {companies === 1 ? "company" : "companies"} billed this container. {outcome}</p>
        </div>
        <dl className={s.recordStats}>
          {totals.map(([name, value], index) => <div key={name}><dt>{name}</dt><dd className={index === 2 && value ? (paid ? s.green : s.rust) : undefined}>{usd(value)}</dd></div>)}
        </dl>
      </div>
      <div className={s.recordDocs}>
        <div>
          <b>What we have</b>
          {documents.map((name) => <span key={name}><Icon name="Check" size={14} />{name}</span>)}
          {newark ? <span className={s.notSent}>− Contract · not sent</span> : null}
        </div>
        {newark && unaudited ? <p>“Should be” includes the {usd(unaudited.billed)} trucker invoice at its billed amount.</p> : null}
      </div>
      <div className={s.recordTabs} role="tablist" aria-label={`Container ${id}`} ref={tabs} onKeyDown={onTabKey}>
        {labels.map(([key, label, total]) => (
          <button key={key} type="button" role="tab" tabIndex={tab === key ? 0 : -1} aria-selected={tab === key} aria-controls="recordPanel" id={`tab-${key}`} data-tab={key} onClick={() => dispatch({ type: "tab", tab: key })}>
            {label}{total === undefined ? "" : ` ${total}`}
          </button>
        ))}
      </div>
      <div id="recordPanel" role="tabpanel" tabIndex={0} aria-labelledby={`tab-${tab}`} ref={panel}>{panels[tab]()}</div>
    </div>
  );
}
