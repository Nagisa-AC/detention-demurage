"use client";

import { useState } from "react";
import { Button, ButtonLink, FactList, Field, Notice, PageTitle, StatusPill } from "ui";
import { formatAmount } from "../../../../review-format";
import type { HistoryItem, ResolveLine, ResolvePage } from "../../../../trip-links";
import { saveDecision, undoDecision, type ResolveState } from "./actions";
import styles from "./resolve.module.css";

const NO_TRIP = "none";

/** Containers → Resolve, in the INTERNAL theme. Staff only. */
export function ResolveView({ page }: { page: ResolvePage }) {
  const open = page.lines.filter((line) => line.open === null);
  const decided = page.lines.filter((line) => line.open !== null);
  return (
    <>
      <PageTitle eyebrow={`Containers · ${page.customerName}`} title={`Match ${page.container} by hand`} />
      <p className={styles.lead}>
        Link each line to one trip for this customer, or say it belongs to no trip. A decision never changes amounts,
        findings or the customer&apos;s totals. It can be undone later, and every decision stays in History.
      </p>
      <p className={styles.back}>
        <ButtonLink variant="quiet" href="/containers">
          Back to Containers
        </ButtonLink>
      </p>
      {page.lines.length === 0 ? (
        <Notice tone="info" className={styles.notice}>
          Nothing to match here. Every approved line with this container number is linked by the checks.
        </Notice>
      ) : null}
      {open.length > 0 ? (
        <section aria-labelledby="queue-heading" className={styles.section}>
          <h2 id="queue-heading" className={styles.heading}>
            Not linked ({open.length})
          </h2>
          {open.map((line) => (
            <LineCard key={line.id} page={page} line={line} />
          ))}
        </section>
      ) : null}
      {decided.length > 0 ? (
        <section aria-labelledby="decided-heading" className={styles.section}>
          <h2 id="decided-heading" className={styles.heading}>
            Decided by hand ({decided.length})
          </h2>
          {decided.map((line) => (
            <LineCard key={line.id} page={page} line={line} />
          ))}
        </section>
      ) : null}
      <History items={page.history} />
    </>
  );
}

function LineCard({ page, line }: { page: ResolvePage; line: ResolveLine }) {
  const [choice, setChoice] = useState("");
  const [reason, setReason] = useState("");
  const [undoReason, setUndoReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResolveState | null>(null);
  const run = (pending: Promise<ResolveState>, reset: () => void) => {
    setBusy(true);
    setResult(null);
    pending
      .then((state) => {
        setResult(state);
        if (state.ok) reset();
      })
      .finally(() => setBusy(false));
  };
  const name = `choice-${line.id}`;
  const isCurrent = (value: string) =>
    line.open !== null && (line.open.kind === "no_trip" ? value === NO_TRIP : value === line.open.tripId);

  return (
    <article className={styles.card} aria-labelledby={`line-${line.id}`}>
      <header className={styles.cardHead}>
        <h3 id={`line-${line.id}`} className={styles.cardTitle}>
          {line.invoiceNumber} · line {line.lineId}
        </h3>
        {line.open === null ? (
          <StatusPill tone="warn">Needs a look</StatusPill>
        ) : (
          <StatusPill tone={line.open.kind === "trip" ? "good" : "neutral"}>
            {line.open.kind === "trip" ? "Linked by hand" : "No trip (by hand)"}
          </StatusPill>
        )}
      </header>
      <div className={styles.grid}>
        <FactList
          label={`Line ${line.lineId} on ${line.invoiceNumber}`}
          facts={[
            { label: "Invoice", value: <a href={`/review/${line.invoiceId}`}>{line.invoiceNumber}</a> },
            { label: "Page", value: line.page === null ? "Not recorded" : String(line.page) },
            {
              label: "Container",
              value: (
                <>
                  <code>{line.container}</code>
                  {line.containerValid ? null : <span className={styles.bad}> Not a valid number</span>}
                </>
              ),
            },
            { label: "Charge", value: line.charge },
            { label: "Dates", value: `${line.from} to ${line.to}` },
            { label: "Days", value: String(line.days) },
            { label: "Amount", value: `${formatAmount(line.amount)} ${line.currency}` },
          ]}
        />
        <div>
          {line.expired === null ? null : (
            <Notice tone="warn" className={styles.notice}>
              {line.expired.note} <a href={`#decision-${line.expired.linkId}`}>See it in History</a>
            </Notice>
          )}
          {line.open === null ? null : (
            <div className={styles.current}>
              <p className={styles.currentText}>
                <strong>{line.open.text}.</strong> By {line.open.by}, {line.open.at}. Reason: {line.open.reason}
              </p>
              {line.open.tripNowExists ? (
                <Notice tone="warn" className={styles.notice} title="A trip now exists">
                  A trip for this container was added after this decision. Nothing changed on its own. Keep the decision,
                  or link the line below.
                </Notice>
              ) : null}
            </div>
          )}
          {line.assessment === null ? null : (
            <div className={styles.assessment}>
              <h4 className={styles.subheading}>Current assessment</h4>
              <p className={styles.muted}>What the automatic checks would do with this line now.</p>
              {line.assessment.map((sentence) => (
                <p key={sentence} className={styles.sentence}>
                  {sentence}
                </p>
              ))}
            </div>
          )}
        </div>
      </div>

      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || choice === "") return;
          run(
            saveDecision({
              customerId: page.customerId,
              lineId: line.id,
              invoiceRevision: line.invoiceRevision,
              lineRevision: line.lineRevision,
              openLinkId: line.open?.id ?? null,
              kind: choice === NO_TRIP ? "no_trip" : "trip",
              tripId: choice === NO_TRIP ? null : choice,
              reason,
            }),
            () => {
              setReason("");
              setChoice("");
            },
          );
        }}
      >
        <fieldset className={styles.fieldset}>
          <legend className={styles.subheading}>{line.open === null ? "Link this line" : "Change the decision"}</legend>
          {line.candidates.length === 0 ? (
            <p className={styles.muted}>No trip for this customer has this container number.</p>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.trips}>
                <caption className={styles.srOnly}>Trips for {line.container}</caption>
                <thead>
                  <tr>
                    <th scope="col">
                      <span className={styles.srOnly}>Choose</span>
                    </th>
                    <th scope="col">Trip</th>
                    <th scope="col">Port</th>
                    <th scope="col">Lines on it now</th>
                    <th scope="col">Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {line.candidates.map((trip) => {
                    const id = `${name}-${trip.id}`;
                    const disabled = !line.containerValid || isCurrent(trip.id);
                    return (
                      <tr key={trip.id}>
                        <td>
                          <input
                            type="radio"
                            id={id}
                            name={name}
                            value={trip.id}
                            className={styles.radio}
                            checked={choice === trip.id}
                            disabled={disabled}
                            onChange={() => setChoice(trip.id)}
                          />
                        </td>
                        <td>
                          <label htmlFor={id}>{trip.label}</label>
                        </td>
                        <td>{trip.port ?? "Not on the invoice"}</td>
                        <td>
                          {trip.lines.length === 0
                            ? "None"
                            : trip.lines.map((item) => (
                                <span key={`${item.invoiceNumber}-${item.from}`} className={styles.span}>
                                  {item.invoiceNumber}: {item.from} to {item.to}
                                  {item.byHand ? " (by hand)" : ""}
                                </span>
                              ))}
                        </td>
                        <td>
                          {[
                            isCurrent(trip.id) ? "Current decision" : null,
                            line.sameBl.includes(trip.id) ? "Same B/L" : null,
                            line.overlapping.includes(trip.id) ? "Dates overlap" : null,
                          ]
                            .filter((note) => note !== null)
                            .join(" · ") || "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <label className={styles.noTrip}>
            <input
              type="radio"
              name={name}
              value={NO_TRIP}
              className={styles.radio}
              checked={choice === NO_TRIP}
              disabled={isCurrent(NO_TRIP)}
              onChange={() => setChoice(NO_TRIP)}
            />
            Belongs to no trip
          </label>
          <Field
            kind="text"
            label="Reason"
            name={`reason-${line.id}`}
            hint="Required. Up to 500 characters. Kept with the decision."
            value={reason}
            maxLength={500}
            required
            onChange={(event) => setReason(event.target.value)}
          />
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={busy || choice === "" || reason.trim() === ""}>
              {line.open === null ? "Save decision" : "Replace decision"}
            </Button>
          </div>
        </fieldset>
      </form>

      {line.open === null ? null : (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || line.open === null) return;
            run(
              undoDecision({
                customerId: page.customerId,
                linkId: line.open.id,
                invoiceRevision: line.invoiceRevision,
                lineRevision: line.lineRevision,
                reason: undoReason,
              }),
              () => setUndoReason(""),
            );
          }}
        >
          <fieldset className={styles.fieldset}>
            <legend className={styles.subheading}>Undo</legend>
            <p className={styles.muted}>
              The line goes back to the queue, and the checks may link it again on their next run.
            </p>
            <Field
              kind="text"
              label="Reason for undoing"
              name={`undo-${line.id}`}
              value={undoReason}
              maxLength={500}
              required
              onChange={(event) => setUndoReason(event.target.value)}
            />
            <div className={styles.actions}>
              <Button type="submit" variant="secondary" disabled={busy || undoReason.trim() === ""}>
                Undo decision
              </Button>
            </div>
          </fieldset>
        </form>
      )}
      {result === null ? null : (
        <p role="status" className={result.ok ? styles.ok : styles.bad}>
          {result.message}
        </p>
      )}
    </article>
  );
}

function History({ items }: { items: readonly HistoryItem[] }) {
  return (
    <section aria-labelledby="history-heading" className={styles.section}>
      <h2 id="history-heading" className={styles.heading}>
        History
      </h2>
      {items.length === 0 ? (
        <p className={styles.muted}>No decisions yet.</p>
      ) : (
        <ol className={styles.history}>
          {items.map((item) => (
            <li key={item.id} id={`decision-${item.id}`} className={styles.historyItem}>
              <div className={styles.historyHead}>
                <strong>{item.text}</strong>
                <StatusPill tone={item.live ? "good" : "neutral"}>{item.live ? "In effect" : "Ended"}</StatusPill>
              </div>
              <p className={styles.sentence}>
                {item.line}. By {item.by}, {item.at}. Reason: {item.reason}
              </p>
              {item.ended === null ? null : <p className={styles.sentence}>{item.ended}</p>}
              {item.assessment.length === 0 ? null : (
                <details className={styles.details}>
                  <summary>Assessment when decided</summary>
                  {item.assessment.map((sentence) => (
                    <p key={sentence} className={styles.sentence}>
                      {sentence}
                    </p>
                  ))}
                </details>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
