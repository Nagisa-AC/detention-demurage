"use client";

import { useState } from "react";
import { elementStateSummary } from "../../../review-format";
import type { ScreenModel } from "../../../review-screen-model";
import { approveInvoice, markPageReviewed, setReissueLink } from "./actions";
import type { ReissueChoice } from "../../../reissue";
import { PdfPane } from "./pdf-pane";
import { DecisionBar, type PartyChoice } from "./decision-bar";
import { BlockerList, ConflictPick, DecisionList, HeaderPanel, LinesPanel, PiecesPanel, useRun } from "./review-forms";

export type ScreenElement = {
  key: string;
  label: string;
  pill: string;
  tone: "settled" | "flag" | "export";
  needsDecision: boolean;
  text: string | null;
  page: number | null;
  storedState: string;
  canVerify: boolean;
  /** Pages disagree and nobody picked yet. */
  conflictOpen: boolean;
};

function pillClass(tone: ScreenElement["tone"]): string {
  if (tone === "flag") return "st warn";
  if (tone === "export") return "st out";
  return "st";
}

export function ReviewScreen({
  invoiceId,
  customerId,
  customer,
  invoiceNumber,
  billingParty,
  pageCount,
  invoiceDate,
  total,
  currency,
  position,
  elements,
  model,
  signInAgain,
  approved,
  partyOptions,
  chosenPartyId,
  canBackfill,
  partyNote,
  settingsVersion,
  approvedNote,
  reissue,
  rereadNote,
}: {
  invoiceId: string;
  customerId: string;
  customer: string;
  invoiceNumber: string;
  billingParty: string;
  pageCount: number;
  invoiceDate: string | null;
  total: string | null;
  currency: string;
  position: string;
  elements: ScreenElement[];
  model: ScreenModel;
  signInAgain: string | null;
  approved: boolean;
  partyOptions: readonly PartyChoice[];
  chosenPartyId: string | null;
  canBackfill: boolean;
  partyNote: string | null;
  /** The settings version the carrier options came from. Sent back with the approval. */
  settingsVersion: number | null;
  /** "Approved at revision N by <name>." from the current approval. Null when not approved. */
  approvedNote: string | null;
  reissue: ReissueChoice | null;
  rereadNote: string | null;
}) {
  const [page, setPage] = useState(1);
  const [selectedKey, setSelectedKey] = useState(elements.find((element) => element.needsDecision)?.key ?? elements[0]?.key ?? "");
  const [message, setMessage] = useState(signInAgain ?? "");
  const [marking, setMarking] = useState(false);
  const [run, busy] = useRun(invoiceId, model.reviewRevision, setMessage);
  const selected = elements.find((element) => element.key === selectedKey) ?? null;
  const query = selected?.text ?? "";
  const summary = elementStateSummary(elements.map((element) => element.storedState));
  const openCount = elements.filter((element) => element.needsDecision).length;
  const showPage = (next: number): void => {
    if (next >= 1 && next <= pageCount) setPage(next);
  };
  const conflict = selected === null ? undefined : model.conflicts.find((item) => item.key === selected.key);

  function choose(element: ScreenElement): void {
    setSelectedKey(element.key);
    if (element.page !== null) setPage(element.page);
  }

  return (
    <div className="review">
      <div className="crumb">
        <a href="/review">Review queue</a> / {customer} / {position}
      </div>
      <div className="title">
        <h1 className="mono">{invoiceNumber}</h1>
        <div className="meta">
          {billingParty} · {pageCount} {pageCount === 1 ? "page" : "pages"}
          {invoiceDate === null ? "" : ` · invoice date ${invoiceDate}`}
          {total === null ? "" : ` · ${total} ${currency}`}
        </div>
        {rereadNote === null ? null : <p className="meta">{rereadNote}</p>}
        <div className="actions">
          <span className={model.blockers.length === 0 ? "st" : "st warn"}>
            {model.blockers.length === 0
              ? "Ready for approval"
              : `${model.blockers.length} ${model.blockers.length === 1 ? "item" : "items"} before approval`}
          </span>
        </div>
      </div>
      <div className="grid2">
        <PdfPane
          url={`/api/review/${customerId}/invoices/${invoiceId}/pdf`}
          pageCount={pageCount}
          page={page}
          query={query}
          onPage={showPage}
          review={{
            reviewed: model.acknowledged,
            total: model.pages.length,
            busy: marking,
            onMark: (mark) => {
              if (marking) return;
              setMarking(true);
              markPageReviewed(invoiceId, mark)
                .then((result) => setMessage(result.message))
                .finally(() => setMarking(false));
            },
          }}
        />
        <div className="stack">
          <BlockerList blockers={model.blockers} />
          <HeaderPanel headers={model.headers} run={run} busy={busy} onShowPage={showPage} />
          <section className="panel" aria-label="Required elements">
            <div className="ph">
              <h2>20 required elements</h2>
              <div className="side">
                {openCount === 0 ? summary : `${openCount} to check · ${summary}`}
              </div>
            </div>
            {elements.map((element) => (
              <button
                key={element.key}
                type="button"
                className={element.key === selectedKey ? "row sel" : "row"}
                onClick={() => choose(element)}
                aria-pressed={element.key === selectedKey}
              >
                <span className="l">
                  {element.label}
                  {element.text === null || element.text === "" ? (
                    element.storedState === "suggested_absent" || element.storedState === "confirmed_absent" ? (
                      <span className="s">Not on the page</span>
                    ) : null
                  ) : (
                    <span className="s">{element.text}</span>
                  )}
                </span>
                <span className={pillClass(element.conflictOpen ? "flag" : element.tone)}>
                  {element.conflictOpen ? "Pages disagree" : element.pill}
                </span>
              </button>
            ))}
            {selected !== null && conflict !== undefined ? (
              <div className="row">
                <ConflictPick conflict={conflict} elementKey={selected.key} run={run} busy={busy} onShowPage={showPage} />
              </div>
            ) : null}
          </section>
          <LinesPanel lines={model.lines} liveLineIds={model.liveLineIds} run={run} busy={busy} onShowPage={showPage} />
          <PiecesPanel pieces={model.pieces} liveLineIds={model.liveLineIds} run={run} busy={busy} onShowPage={showPage} />
          {model.dismissed.length === 0 && model.pieces.length === 0 ? null : (
            <DecisionList
              title="Dismissed pieces"
              empty="No pieces were dismissed."
              decisions={model.dismissed}
              references={[...model.liveLineIds, ...model.pieces.map((piece) => piece.occurrenceId)]}
              run={run}
              busy={busy}
            />
          )}
          {model.removed.length === 0 ? null : (
            <DecisionList
              title="Removed lines"
              empty="No lines were removed."
              decisions={model.removed}
              references={model.liveLineIds}
              run={run}
              busy={busy}
            />
          )}
          {reissue === null ? null : <ReissueForm invoiceId={invoiceId} choice={reissue} onMessage={setMessage} />}
        </div>
      </div>
      <DecisionBar
        invoiceId={invoiceId}
        reviewRevision={model.reviewRevision}
        customerId={customerId}
        selected={selected}
        approved={approved}
        ready={model.blockers.length === 0}
        message={message}
        onMessage={setMessage}
        approvedNote={approvedNote}
        onApprove={async () => {
          if (chosenPartyId === null || settingsVersion === null) {
            setMessage("Choose a billing party before approving.");
            return;
          }
          // The revision rendered with this page. An older tab carries an older number and is refused.
          const result = await approveInvoice(invoiceId, model.reviewRevision, chosenPartyId, settingsVersion);
          setMessage(result.message);
        }}
        run={run}
        busy={busy}
        printedName={billingParty}
        partyOptions={partyOptions}
        chosenPartyId={chosenPartyId}
        canBackfill={canBackfill}
        partyNote={partyNote}
        carrierUnconfirmed={model.carrierUnconfirmed}
      />
    </div>
  );
}

function ReissueForm({
  invoiceId,
  choice,
  onMessage,
}: {
  invoiceId: string;
  choice: ReissueChoice;
  onMessage: (message: string) => void;
}) {
  const [originalId, setOriginalId] = useState(choice.currentOriginalId ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const replaced = choice.replacedByNumber === null ? null : `Replaced by ${choice.replacedByNumber}`;
  return (
    <section className="panel" style={{ marginTop: 20 }} aria-label="Replaces invoice">
      <div className="ph">
        <h2>Replaces invoice</h2>
      </div>
      <p className="why-body">Set this on the corrected invoice. Choose the invoice it replaces.</p>
      <form
        className="bar-form"
        style={{ padding: 16 }}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setReissueLink(invoiceId, originalId, note)
            .then((result) => onMessage(result.message))
            .finally(() => setBusy(false));
        }}
      >
        <label className="mono" htmlFor="replaces-invoice">
          Replaces
        </label>
        <select id="replaces-invoice" value={originalId} onChange={(event) => setOriginalId(event.target.value)}>
          <option value="">Does not replace an invoice</option>
          {choice.candidates.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.number}
              {candidate.invoiceDate === null ? "" : ` · ${candidate.invoiceDate}`}
            </option>
          ))}
        </select>
        <input
          aria-label="Reason"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          placeholder="Reason"
          maxLength={500}
        />
        <button type="submit" className={busy ? "btn dis" : "btn"} disabled={busy}>
          Save link
        </button>
        {replaced === null ? null : <span className="bar-note">{replaced}</span>}
      </form>
    </section>
  );
}
