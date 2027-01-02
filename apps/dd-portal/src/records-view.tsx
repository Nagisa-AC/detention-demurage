import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import {
  containerHref,
  countOf,
  formatDate,
  formatListDate,
  invoiceHref,
  invoiceStatus,
  isNotAudited,
  shortMoney,
  type ContainerCard,
  type InvoiceRow,
  type MayNotOwe,
  type StatusView,
} from "./records";

/**
 * The pieces the workspace pages and the search results share. No state and no server import, so they draw
 * the same on the server and in the browser.
 */

export function Badge({ status }: { status: StatusView }) {
  return <span className={status.tone === "" ? "w-badge" : `w-badge w-${status.tone}`}>{status.label}</span>;
}

export function Box({ title, side, className, children, level = 2 }: { title?: ReactNode; side?: ReactNode; className?: string; children: ReactNode; level?: 2 | 3 }) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <section className={className === undefined ? "w-box" : `w-box ${className}`}>
      {title === undefined ? null : (
        <div className="w-boxhead">
          <Heading>{title}</Heading>
          {side ?? null}
        </div>
      )}
      {children}
    </section>
  );
}

export function Empty({ title, children, action, level = 2 }: { title: string; children?: ReactNode; action?: ReactNode; level?: 1 | 2 }) {
  const Heading = level === 1 ? "h1" : "h2";
  return (
    <div className="w-empty">
      <Heading>{title}</Heading>
      {children === undefined ? null : <p>{children}</p>}
      {action ?? null}
    </div>
  );
}

export function Info({ children, tone }: { children: ReactNode; tone?: "danger" }) {
  const icon: IconName = tone === "danger" ? "CircleAlert" : "Info";
  return (
    <div className={tone === "danger" ? "w-notice w-danger" : "w-notice"} role={tone === "danger" ? "alert" : undefined}>
      <Icon name={icon} size={19} />
      <div>{children}</div>
    </div>
  );
}

/** The amount in question, in the design's words. An amount someone may not owe is never called recovered. */
export function MayNotOweText({ value }: { value: MayNotOwe }) {
  switch (value.kind) {
    case "amount":
      return <strong className="w-red">{shortMoney(value.amount, value.currency)}</strong>;
    case "none":
      return <>None</>;
    case "excluded":
      return <>Excluded</>;
    case "answered":
      return (
        <>
          <span aria-hidden="true">—</span>
          <span className="w-sr">No open amount to dispute</span>
        </>
      );
    case "not_assessed":
      return <>Not assessed</>;
    case "no_amount":
      return <>No amount available</>;
    default:
      return <>Unknown</>;
  }
}

export function ContainerLink({ row }: { row: Pick<InvoiceRow, "container" | "containerKey"> }) {
  if (row.container === null) return <>—</>;
  if (row.containerKey === null) return <span className="w-mono">{row.container}</span>;
  return (
    <a className="w-mono w-clink" href={containerHref(row.containerKey)}>
      {row.containerKey}
    </a>
  );
}

function billedText(row: InvoiceRow): string {
  if (isNotAudited(row)) return "Excluded";
  return row.billed === null ? "Unknown" : shortMoney(row.billed, row.currency);
}

function underName(row: InvoiceRow): string | null {
  if (row.fromName !== null) return row.invoiceNumber;
  if (isNotAudited(row)) return "Outside this audit";
  return row.approved ? null : "Awaiting review";
}

/**
 * Invoices as a table on a wide screen and as stacked rows on a phone. The name opens the invoice.
 * `year` is the current year in Eastern time: a date in another year is written with its year. Null writes
 * the year on every date, as a container's pages do.
 */
export function InvoiceTable({
  rows,
  year,
  showMayNotOwe = true,
  caption = "Invoice records",
}: {
  rows: readonly InvoiceRow[];
  year: number | null;
  showMayNotOwe?: boolean;
  caption?: string;
}) {
  return (
    <table className={showMayNotOwe ? "w-bills w-has-potential" : "w-bills"}>
      <caption className="w-sr">{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Invoice</th>
          <th scope="col">Container</th>
          <th scope="col">Status</th>
          <th scope="col">Received</th>
          <th scope="col" className="w-num">
            Billed
          </th>
          {showMayNotOwe ? (
            <th scope="col" className="w-num">
              May not owe
            </th>
          ) : null}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const small = underName(row);
          return (
            <tr key={row.id}>
              <th scope="row">
                <a className="w-bill-name" href={invoiceHref(row.id)}>
                  <b>{row.fromName ?? row.invoiceNumber}</b>
                  {small === null ? null : <small>{small}</small>}
                </a>
              </th>
              <td>
                <ContainerLink row={row} />
              </td>
              <td>
                <Badge status={invoiceStatus(row)} />
              </td>
              <td>
                <span className="w-mobile-label">Received </span>
                {year === null ? formatDate(row.receivedOn) : formatListDate(row.receivedOn, year)}
              </td>
              <td className="w-num w-billed">
                <span className="w-mobile-label">Billed </span>
                {billedText(row)}
              </td>
              {showMayNotOwe ? (
                <td className="w-num w-potential">
                  <span className="w-mobile-label">May not owe </span>
                  <MayNotOweText value={row.mayNotOwe} />
                </td>
              ) : null}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** One card per container. The whole card opens the container's record. */
export function ContainerCards({ cards }: { cards: readonly ContainerCard[] }) {
  return (
    <ul className="w-cards">
      {cards.map((card) => (
        <li key={card.container}>
          <a className="w-box w-ccard" href={containerHref(card.container)}>
            <div className="w-cname">
              <Icon name="Container" size={24} />
              <b className="w-mono">{card.container}</b>
            </div>
            {card.line === "" ? null : <p>{card.line}</p>}
            <div className="w-cardfoot">
              <span>{countOf(card.invoices, "invoice")}</span>
              <Badge status={card.status} />
            </div>
            {card.notes.length === 0 ? null : <p className="w-cnotes">{card.notes.join(" · ")}</p>}
            {card.billed.length === 0 ? null : (
              <dl className="w-rowfacts">
                {card.billed.map((cell) => (
                  <div key={cell.label}>
                    <dt>{cell.label}</dt>
                    <dd>{cell.text}</dd>
                    {cell.note === null ? null : <dd className="w-factnote">{cell.note}</dd>}
                  </div>
                ))}
              </dl>
            )}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** Previous and Next under a long list. Shown only when there is more than one page. */
export function Pager({ page, size, total, unit, onPage }: { page: number; size: number; total: number; unit: string; onPage: (page: number) => void }) {
  if (total <= size) return null;
  const start = (page - 1) * size;
  const end = Math.min(total, start + size);
  return (
    <div className="w-pager">
      <button type="button" className="w-btn" disabled={page === 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span>
        {start + 1}–{end} of {total} {unit}
      </span>
      <button type="button" className="w-btn" disabled={end >= total} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </div>
  );
}
