import { createContext, useContext, type MouseEvent, type ReactNode } from "react";
import { Icon } from "./icons";
import { detailTitle, searchMatches, waitingByDue, type PortalAction } from "./portal-state";
import {
  byStatus, containerData, containerIds, count, emailParagraphs, invoice, invoices, issueText, statusOf, statuses, summary, usd,
  type Approved, type Invoice, type Status,
} from "./sample-data";
import s from "./home.module.css";

/** What every portal view needs: the approvals so far, how to move, and where real invoices go. */
export type PortalContext = { approved: Approved; dispatch: (action: PortalAction) => void; sampleAuditHref: string };
export const Portal = createContext<PortalContext | null>(null);

export function usePortal(): PortalContext {
  const value = useContext(Portal);
  if (!value) throw new Error("Rendered outside the sample portal");
  return value;
}

/** A button that moves the portal to another view. */
export function Go({ to, className = s.textLink, label, children }: { to: string; className?: string | undefined; label?: string; children: ReactNode }) {
  const { dispatch } = usePortal();
  const go = (event: MouseEvent) => {
    event.stopPropagation();
    dispatch({ type: "go", path: to });
  };
  return <button type="button" className={className} aria-label={label} onClick={go}>{children}</button>;
}

/** A table row or line that opens a view when clicked anywhere. The button inside it serves the keyboard. */
export function useOpen(path: string): { onClick: () => void } {
  const { dispatch } = usePortal();
  return { onClick: () => dispatch({ type: "go", path }) };
}

export function Badge({ item }: { item: Invoice }) {
  const status = statusOf(item, usePortal().approved);
  return <span className={`${s.pBadge} ${s[status]}`}>{statuses[status]}</span>;
}

export function Card({ title, side, className, children }: { title: string; side?: ReactNode; className?: string | undefined; children: ReactNode }) {
  return (
    <section className={[s.pCard, className].filter(Boolean).join(" ")}>
      <div className={s.cardTitle}><h3>{title}</h3>{side}</div>
      {children}
    </section>
  );
}

function FileLink({ item }: { item: Invoice }) {
  return <Go to={`detail/${item.id}`} className={s.fileLink}><b>{item.name}</b><small>{item.id}</small></Go>;
}

export function GroupLink({ id }: { id: string }) {
  return <Go to={`container/${id}`} className={s.groupLink}>{id}</Go>;
}

function PageHead({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  return (
    <div className={s.pageHead}>
      <div><h2>{title}</h2>{sub ? <p>{sub}</p> : null}</div>
      {children}
    </div>
  );
}

function BillRow({ item }: { item: Invoice }) {
  const status = statusOf(item, usePortal().approved);
  const tone = item.flagged ? (status === "paid" ? s.green : s.rust) : s.fine;
  return (
    <tr {...useOpen(`detail/${item.id}`)}>
      <td><FileLink item={item} /></td>
      <td><GroupLink id={item.container} /></td>
      <td><Badge item={item} /></td>
      <td><span className={s.mobileLabel}>Billed</span>{usd(item.billed)}</td>
      <td className={`${s.pMoney} ${tone}`}><span className={s.mobileLabel}>Looks wrong</span>{item.flagged === null ? "—" : item.flagged ? usd(item.flagged) : "Nothing"}</td>
    </tr>
  );
}

export function Bills({ files, heading = "All invoices", side }: { files: readonly Invoice[]; heading?: string; side?: ReactNode }) {
  return (
    <Card title={heading} side={side} className={s.billTable}>
      <table className={s.pTable}>
        <thead><tr><th>Invoice</th><th>Container</th><th>Status</th><th>Billed</th><th>Looks wrong</th></tr></thead>
        <tbody>{files.map((item) => <BillRow key={item.id} item={item} />)}</tbody>
      </table>
    </Card>
  );
}

function TaskList() {
  const due = waitingByDue(usePortal().approved);
  return (
    <Card title="Needs your OK" side={<span>{due.length} left</span>} className={s.okCard}>
      {due.length === 0 ? <div className={s.done}><Icon name="CheckCircle2" size={22} />You are all caught up.</div> : null}
      {due.map((item) => (
        <div key={item.id} className={s.okRow}>
          <div className={s.okText}><h4>{item.title}</h4><p>Invoice {item.id}, container <GroupLink id={item.container} /></p></div>
          <span className={s.sendBy}>Send by {item.due}</span><strong>{usd(item.flagged ?? 0)}</strong>
          <Go to={`detail/${item.id}`} className={s.plainBtn} label={`Review ${item.name} dispute, ${item.id}`}>Review</Go>
        </div>
      ))}
    </Card>
  );
}

function Metric({ title, value, note, green }: { title: string; value: number; note: string; green?: boolean }) {
  return <div className={[s.pCard, s.pMetric, green ? s.green : null].filter(Boolean).join(" ")}><dt>{title}</dt><dd>{usd(value)}</dd><dd>{note}</dd></div>;
}

export function Overview() {
  const { approved } = usePortal();
  const waiting = byStatus("waiting", approved).length;
  const totals = summary(approved);
  return (
    <>
      <div className={s.greeting}>
        <div className={s.pWidth}>
          <h2>Good morning, Maya</h2>
          <p>{waiting === 2 ? "2 disputes need your OK." : waiting ? "1 dispute needs your OK." : "No disputes need your OK."}</p>
        </div>
      </div>
      <div className={`${s.pWidth} ${s.overviewBody}`}>
        <TaskList />
        <dl className={s.pMetrics}>
          <Metric title="With carriers" value={totals.sent} note={count(byStatus("sent", approved).length, "dispute")} />
          <Metric title="Money back" value={totals.paid} note={count(byStatus("paid", approved).length, "refund")} green />
          <Metric title="Billed so far" value={totals.billed} note={count(invoices.length, "invoice")} />
        </dl>
        <Bills files={invoices.slice(0, 5)} heading="Recent invoices" side={<Go to="invoices">See all invoices</Go>} />
      </div>
    </>
  );
}

export function InvoicePage() {
  const { approved } = usePortal();
  const totals = summary(approved);
  return (
    <>
      <PageHead title="Invoices" sub={`${count(invoices.length, "invoice")} · ${usd(totals.billed)} billed · ${usd(totals.flagged)} flagged`} />
      <Bills files={invoices} side={<span>{invoices.length - byStatus("pending", approved).length} checked</span>} />
    </>
  );
}

export function Results({ term }: { term: string }) {
  const { approved, dispatch } = usePortal();
  const match = searchMatches(term, approved);
  return (
    <>
      <PageHead title="Search results" sub={count(match.length, "matching invoice")}>
        <button type="button" className={s.textLink} onClick={() => dispatch({ type: "closeSearch" })}>Clear search</button>
      </PageHead>
      {match.length ? <Bills files={match} heading="Invoices" /> : <div className={`${s.pCard} ${s.empty}`}>No matching invoices. Try “Stonebridge”, “NH-1202” or “TSTU3001009”.</div>}
    </>
  );
}

export function Containers() {
  return (
    <>
      <PageHead title="Containers" sub={`${count(containerIds.length, "container")} across ${count(invoices.length, "invoice")}`} />
      <Card title="All containers">
        {containerIds.map((id) => {
          const { files, primary, billed } = containerData(id);
          return (
            <Go key={id} to={`container/${id}`} className={s.pLine}>
              <span className={s.rowMain}><b className={s.serial}>{id}</b><small>{primary.name} · {count(files.length, "invoice")}</small></span>
              <Badge item={primary} /><span className={s.rowNum}>{usd(billed)}<small>Billed</small></span>
            </Go>
          );
        })}
      </Card>
    </>
  );
}

function DisputeRow({ item }: { item: Invoice }) {
  return (
    <div className={`${s.pLine} ${s.disputeRow}`} {...useOpen(`detail/${item.id}`)}>
      <span className={s.rowMain}><Go to={`detail/${item.id}`} className={s.fileLink}><b>{item.name} · {item.id}</b></Go><small><GroupLink id={item.container} /></small></span>
      <Badge item={item} /><span className={s.rowNum}>{usd(item.flagged ?? 0)}</span>
    </div>
  );
}

export function Disputes() {
  const { approved } = usePortal();
  const totals = summary(approved);
  const group = (status: Status, title: string) => {
    const list = byStatus(status, approved);
    return <Card title={title} side={<span>{count(list.length, "dispute")}</span>}>{list.map((item) => <DisputeRow key={item.id} item={item} />)}</Card>;
  };
  return (
    <>
      <PageHead title="Disputes" sub={`${usd(totals.waiting)} needs your OK · ${usd(totals.sent)} with carriers · ${usd(totals.paid)} back`} />
      <TaskList />
      {group("sent", "With carriers")}
      {group("paid", "Money back")}
    </>
  );
}

function DayTable({ item }: { item: Invoice }) {
  const status = statusOf(item, usePortal().approved);
  if (item.state === "pending") {
    return <Card title="Invoice charge"><div className={s.pLine}><span className={s.rowMain}>{item.charge}</span><span className={s.rowNum}>{usd(item.billed)}<small>Billed</small></span></div></Card>;
  }
  const extra = item.billed - item.lines.length * item.rate;
  return (
    <Card title="Billed days" side={<span>{count(item.lines.length, "day")} × {usd(item.rate)}</span>}>
      <table className={s.dayTable}>
        <thead><tr><th>Day</th><th>Billed</th><th>Review</th></tr></thead>
        <tbody>
          {item.lines.map((line) => (
            <tr key={line.date}><td>{line.date}</td><td>{usd(item.rate)}</td><td className={line.issue ? s.rust : undefined}>{line.issue ? issueText[line.issue] : "Correct charge"}</td></tr>
          ))}
          {extra ? <tr><td>Total error</td><td>{usd(extra)}</td><td className={s.rust}>Extra amount in the invoice total</td></tr> : null}
        </tbody>
      </table>
      <div className={s.dayFoot}>
        <div>Billed<strong>{usd(item.billed)}</strong></div>
        <div>After review<strong>{usd(item.checked ?? 0)}</strong></div>
        <div>{status === "paid" ? "Money back" : "Looks wrong"}<strong className={status === "paid" ? s.green : item.flagged ? s.rust : undefined}>{usd(item.flagged ?? 0)}</strong></div>
      </div>
    </Card>
  );
}

const amountNote: Record<Status, string> = { waiting: "", paid: "Money back", sent: "With the carrier", correct: "Billed", pending: "Billed" };

export function Detail({ id }: { id: string }) {
  const { approved, dispatch } = usePortal();
  const item = invoice(id);
  const status = statusOf(item, approved);
  const paragraphs = emailParagraphs(item);
  return (
    <>
      <div className={s.caseHead}>
        <div>
          <Badge item={item} /><h2>{detailTitle(item)}</h2>
          <p>Invoice {item.id}{item.issued ? ` · Issued ${item.issued}` : ""} · Container <GroupLink id={item.container} /></p>
        </div>
        <div className={s.caseAmount}>{usd(item.flagged || item.billed)}<small>{status === "waiting" ? `Send by ${item.due}` : amountNote[status]}</small></div>
      </div>
      <p className={s.reason}>{item.reason}</p>
      <DayTable item={item} />
      {paragraphs.length ? (
        <div className={s.pCard}>
          <details className={s.pMail}>
            <summary><span><Icon name="Mail" size={17} />Read the email</span><Icon name="ChevronDown" size={16} /></summary>
            <article>
              <p><b>To</b> {item.name} billing team</p>
              <p><b>Subject</b> Review of {item.id} · {item.container}</p>
              {paragraphs.map((text) => <p key={text}>{text}</p>)}
            </article>
          </details>
          {status === "waiting" ? (
            <div className={s.choice}>
              <span>Sample only. No email will be sent.</span>
              <button type="button" className={s.mainBtn} onClick={() => dispatch({ type: "approve", id: item.id })}>Approve this dispute</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function Reports({ onDownload }: { onDownload: () => void }) {
  const { approved } = usePortal();
  const totals = summary(approved);
  const rows: [string, number][] = [["Billed so far", totals.billed], ["Looks wrong", totals.flagged], ["Needs your OK", totals.waiting], ["With carriers", totals.sent], ["Money back", totals.paid]];
  return (
    <>
      <PageHead title="Reports" sub={`Sample audit · ${count(invoices.length, "invoice")} across ${count(containerIds.length, "container")}`}>
        <button type="button" className={s.plainBtn} onClick={onDownload}><Icon name="Download" size={17} />Download CSV</button>
      </PageHead>
      <Card title="Audit summary">
        <dl className={s.summaryList}>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{usd(value)}</dd></div>)}</dl>
        <p className={s.pPad}>The flagged total includes pending disputes, disputes with carriers and money already returned. The unaudited trucker invoice is included only in the billed total.</p>
      </Card>
      <Bills files={invoices} />
    </>
  );
}

export function Upload() {
  const { sampleAuditHref } = usePortal();
  return (
    <>
      <PageHead title="Upload invoices" sub="This preview uses sample invoices only." />
      <Card title="Try a sample invoice">
        <div className={s.demoUpload}>
          <Icon name="FileText" size={30} />
          <div><b>Norhaven Line · NH-1202</b><p>See how Tidemark checked the six days on this invoice against the free time dates and NH-1201.</p></div>
          <Go to="detail/NH-1202" className={s.plainBtn}>See the audit</Go>
        </div>
      </Card>
      <Card title="Have invoices of your own?">
        <div className={s.demoUpload}>
          <p>To share real invoices, use Tidemark’s free sample audit on the main site.</p>
          <a href={sampleAuditHref} className={s.mainBtn}>Get a free sample audit</a>
        </div>
      </Card>
    </>
  );
}
