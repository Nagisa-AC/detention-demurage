import type { ReactNode } from "react";
import { formatAmount } from "./review-format";
import type { TripEventView, TripEvidenceView, TripLine, TripPage, TripSummary } from "./events";

export function TripTable({ customerId, trips }: { customerId: string; trips: TripSummary[] }) {
  if (trips.length === 0) return <p className="empty">No container trips yet.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Container</th>
          <th>B/L</th>
          <th>Biller</th>
          <th className="r">Charge lines</th>
        </tr>
      </thead>
      <tbody>
        {trips.map((trip) => (
          <tr key={trip.id}>
            <td>
              <a href={`/customers/${customerId}/trips/${trip.id}`}>{trip.container}</a>
            </td>
            <td>{trip.blNumber ?? "Not on the invoice"}</td>
            <td>{trip.billers.length === 0 ? "—" : trip.billers.join(", ")}</td>
            <td className="r">{trip.lineCount}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function TripDetail({
  page,
  renderCorrect,
}: {
  page: TripPage;
  renderCorrect?: (event: TripEventView) => ReactNode;
}) {
  return (
    <>
      <div className="title">
        <h1>{page.container}</h1>
        <div className="meta">
          {page.blNumber ?? "B/L not on the invoice"}
          {page.billers.length === 0 ? "" : ` · ${page.billers.join(", ")}`}
        </div>
      </div>
      <section className="panel" aria-label="Charge lines">
        <div className="ph">
          <h2>Charge lines</h2>
        </div>
        {page.lines.length === 0 ? (
          <p className="empty">No charge lines on this trip.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Charge</th>
                <th>From</th>
                <th>To</th>
                <th className="r">Days</th>
                <th className="r">Amount</th>
                <th>Allocation</th>
              </tr>
            </thead>
            <tbody>
              {page.lines.map((line) => (
                <tr key={line.id}>
                  <td>{line.invoiceNumber}</td>
                  <td>{line.charge}</td>
                  <td>{line.chargedFrom}</td>
                  <td>{line.chargedTo}</td>
                  <td className="r">{line.days}</td>
                  <td className="r">
                    {formatAmount(line.amount)} {line.currency}
                  </td>
                  <td>
                    {line.resolveHref === null ? allocationLabel(line) : <a href={line.resolveHref}>{allocationLabel(line)}</a>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="panel" aria-label="Events">
        <div className="ph">
          <h2>Events</h2>
        </div>
        {page.live.length === 0 ? (
          <p className="empty">No events yet.</p>
        ) : renderCorrect === undefined ? (
          <EventList events={page.live} />
        ) : (
          <EventList events={page.live} renderCorrect={renderCorrect} />
        )}
        <details>
          <summary>History</summary>
          {page.history.length === 0 ? <p className="empty">No earlier events.</p> : <EventList events={page.history} />}
        </details>
      </section>
      <section className="panel" aria-label="Evidence">
        <div className="ph">
          <h2>Evidence</h2>
        </div>
        {page.evidence.length === 0 ? (
          <p className="empty">No evidence yet.</p>
        ) : (
          <ul className="history">
            {page.evidence.map((item) => (
              <li key={item.id}>
                <EvidenceLink item={item} /> · {item.capturedOn} · {item.enteredBy}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function EventList({
  events,
  renderCorrect,
}: {
  events: TripEventView[];
  renderCorrect?: (event: TripEventView) => ReactNode;
}) {
  return (
    <ul className="history">
      {events.map((event) => (
        <li key={event.id}>
          <strong>{event.label}</strong> {event.occurredOn}
          {event.occurredTime === null ? "" : ` ${event.occurredTime}`}
          {" · "}
          {event.valueLabel}
          {" · "}
          <SourceLink event={event} />
          {" · "}
          {event.enteredBy}
          {event.note === "" ? "" : ` · ${event.note}`}
          {event.datesDiffer ? " · Dates differ: review" : ""}
          {renderCorrect === undefined ? null : renderCorrect(event)}
        </li>
      ))}
    </ul>
  );
}

function SourceLink({ event }: { event: TripEventView }) {
  if (event.sourceHref === null) return event.sourceLabel;
  if (event.external) {
    return (
      <a href={event.sourceHref} rel="noopener noreferrer" target="_blank">
        {event.sourceLabel}
      </a>
    );
  }
  return <a href={event.sourceHref}>{event.sourceLabel}</a>;
}

function EvidenceLink({ item }: { item: TripEvidenceView }) {
  if (item.href === null) return item.fileType;
  if (item.external) {
    return (
      <a href={item.href} rel="noopener noreferrer" target="_blank">
        {item.fileType}
      </a>
    );
  }
  return <a href={item.href}>{item.fileType}</a>;
}

function allocationLabel(line: TripLine): string {
  return line.match === "confirmed" ? "Linked by hand" : "Suggested";
}
