"use client";

import { useEffect, useState } from "react";
import { Button, ListPanel, Notice, PageTitle, StatusPill } from "ui";
import { elementStateSummary } from "../../../review-format";
import type { BlockerTarget, ScreenField, ScreenModel } from "../../../review-screen-model";
import { approveInvoice, markPageReviewed, setReissueLink } from "./actions";
import type { SentCarrier } from "../../../dispute-sent";
import type { ReissueChoice } from "../../../reissue";
import { PdfPane } from "./pdf-pane";
import type { AsideView } from "../../../set-aside";
import { AsidePanel } from "./aside-panel";
import { ReviewTimer, flushReviewTime } from "./review-timer";
import { DecisionBar, type PartyChoice, type SelectedField } from "./decision-bar";
import {
  BlockerList,
  CHARGE_CHOICES,
  ConflictPick,
  DecisionsPanel,
  FieldActions,
  HeaderPanel,
  LinesPanel,
  PANEL_IDS,
  PiecesPanel,
  lineValue,
  pillTone,
  selectionId,
  useRun,
  type Run,
  type Selection,
} from "./review-forms";
import styles from "./review.module.css";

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
  /** The invoice was typed from a scan. An undecided element reads "Not entered", never a suggestion. */
  manual?: boolean;
};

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
  aside,
  sentTo = null,
  manual = null,
  reviewSeconds = null,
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
  /** Re-read and set-aside state. Null when there is nothing to show. */
  aside?: AsideView | null;
  /** Where the invoice's latest dispute was sent. Null when no finding on it was sent. */
  sentTo?: SentCarrier | null;
  /** Set when staff typed this invoice from a scan: who started the entry. */
  manual?: { by: string } | null;
  /** Seconds logged on this invoice by everyone. Null hides the timer (before the review-time migration). */
  reviewSeconds?: number | null;
}) {
  // A replaced original is view-only: PDF, values, history and the link to the new read stay; every
  // edit control is left out. The database refuses review writes on it too (replaced_invoice_view_only).
  const viewOnly = aside?.status === "replaced";
  const [page, setPage] = useState(1);
  const firstKey = elements.find((element) => element.needsDecision)?.key ?? elements[0]?.key;
  const [selection, setSelection] = useState<Selection | null>(firstKey === undefined ? null : { kind: "element", key: firstKey });
  // The row a "Before approval" click asked for. Scrolled to after the render that shows it.
  const [scrollTo, setScrollTo] = useState<string | null>(null);
  const [message, setMessage] = useState(signInAgain ?? "");
  const [marking, setMarking] = useState(false);
  const [run, busy] = useRun(invoiceId, model.reviewRevision, setMessage);
  const selectedElement = selection?.kind === "element" ? (elements.find((element) => element.key === selection.key) ?? null) : null;
  const selectedField = fieldOf(model, selection);
  const query = selectedElement?.text ?? selectedField?.value ?? "";
  const summary = elementStateSummary(elements.map((element) => element.storedState));
  const openCount = elements.filter((element) => element.needsDecision).length;
  const showPage = (next: number): void => {
    if (next >= 1 && next <= pageCount) setPage(next);
  };
  const conflict = selectedElement === null ? undefined : model.conflicts.find((item) => item.key === selectedElement.key);

  useEffect(() => {
    if (scrollTo === null) return;
    const target = document.getElementById(scrollTo);
    target?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    target?.focus({ preventScroll: true });
    setScrollTo(null);
  }, [scrollTo]);

  /** Selects a field and shows the page its value was read from. */
  function select(next: Selection): void {
    setSelection(next);
    if (next.kind === "lineRow") {
      // The page the line was read from, when its fields agree on one.
      const shown = model.lines.find((line) => line.lineId === next.lineId)?.fields[0]?.suggestedPage ?? null;
      if (shown !== null) showPage(shown);
      return;
    }
    const field = next.kind === "element" ? elements.find((element) => element.key === next.key) : fieldOf(model, next);
    const shown = field === undefined || field === null ? null : "suggestedPage" in field ? (field.page ?? field.suggestedPage) : field.page;
    if (shown !== null) showPage(shown);
  }

  function jump(target: BlockerTarget): void {
    switch (target.kind) {
      case "lineRow": {
        const next: Selection = { kind: "lineRow", lineId: target.lineId };
        select(next);
        setScrollTo(selectionId(next));
        return;
      }
      case "header":
      case "element":
      case "line": {
        const next: Selection =
          target.kind === "header"
            ? { kind: "header", field: target.field }
            : target.kind === "element"
              ? { kind: "element", key: target.key }
              : { kind: "line", lineId: target.lineId, field: target.field };
        select(next);
        setScrollTo(selectionId(next));
        return;
      }
      case "page":
        showPage(target.page);
        setScrollTo(PANEL_IDS.pdf);
        return;
      case "panel":
        if (target.page !== null) showPage(target.page);
        setScrollTo(PANEL_IDS[target.panel]);
        return;
      case "carrier":
        setScrollTo("review-carrier");
        return;
    }
  }

  return (
    <div className={styles.reviewPage}>
      <div className={styles.crumb}>
        <a href="/review">Review queue</a> / {customer} / {position}
      </div>
      <PageTitle
        title={invoiceNumber}
        meta={
          <>
            {billingParty} · {pageCount} {pageCount === 1 ? "page" : "pages"}
            {invoiceDate === null ? "" : ` · invoice date ${invoiceDate}`}
            {total === null ? "" : ` · ${total} ${currency}`}
            {manual === null ? "" : ` · Typed from a scan by ${manual.by}`}
          </>
        }
        actions={
          <>
            {reviewSeconds === null ? null : (
              <ReviewTimer
                customerId={customerId}
                invoiceId={invoiceId}
                savedSeconds={reviewSeconds}
                // Review time stops at approval and never runs on a replaced or set-aside invoice.
                running={!approved && !viewOnly && (aside?.setAside ?? null) === null}
              />
            )}
            {viewOnly ? (
              <StatusPill tone="neutral">Replaced · view only</StatusPill>
            ) : model.blockers.length === 0 ? (
              <StatusPill tone="good">Ready for approval</StatusPill>
            ) : (
              // The same count as the "Before approval" panel. Readiness still comes from `blockers`.
              <StatusPill tone="warn">
                {model.blockerItems.length} {model.blockerItems.length === 1 ? "item" : "items"} before approval
              </StatusPill>
            )}
          </>
        }
      />
      {rereadNote === null ? null : (
        <Notice tone="warn" style={{ marginBottom: 18 }}>
          {rereadNote}
        </Notice>
      )}
      {aside === null || aside === undefined ? null : <AsidePanel invoiceId={invoiceId} aside={aside} onMessage={setMessage} />}
      <div className={styles.grid}>
        <div className={styles.pdfCol} id={PANEL_IDS.pdf} tabIndex={-1} aria-label="Invoice pages">
          <PdfPane
            url={`/api/review/${customerId}/invoices/${invoiceId}/pdf`}
            pageCount={pageCount}
            page={page}
            query={query}
            onPage={showPage}
            {...(viewOnly
              ? {}
              : {
                  review: {
                    reviewed: model.acknowledged,
                    total: model.pages.length,
                    busy: marking,
                    onMark: (mark: number) => {
                      if (marking) return;
                      setMarking(true);
                      markPageReviewed(invoiceId, mark)
                        .then((result) => setMessage(result.message))
                        .finally(() => setMarking(false));
                    },
                  },
                })}
          />
        </div>
        <div className={styles.stack}>
          {viewOnly ? null : <BlockerList items={model.blockerItems} onJump={jump} />}
          <HeaderPanel headers={model.headers} selected={selection} onSelect={(field) => select({ kind: "header", field })} />
          <ListPanel
            aria-label="Required elements"
            title="20 required elements"
            side={openCount === 0 ? summary : `${openCount} to check · ${summary}`}
          >
            {elements.map((element) => {
              const on = selection?.kind === "element" && selection.key === element.key;
              return (
                <button
                  key={element.key}
                  id={selectionId({ kind: "element", key: element.key })}
                  type="button"
                  className={styles.row}
                  onClick={() => select({ kind: "element", key: element.key })}
                  aria-pressed={on}
                >
                  <span className={styles.rowText}>
                    <span className={styles.rowName}>{element.label}</span>
                    {element.text === null || element.text === "" ? (
                      element.storedState === "suggested_absent" || element.storedState === "confirmed_absent" ? (
                        <span className={styles.rowSub}>{absentText(element)}</span>
                      ) : null
                    ) : (
                      <span className={styles.rowSub}>{element.text}</span>
                    )}
                  </span>
                  <StatusPill tone={element.conflictOpen ? "warn" : pillTone(element.tone)}>
                    {element.conflictOpen ? "Pages disagree" : element.pill}
                  </StatusPill>
                </button>
              );
            })}
            {!viewOnly && selectedElement !== null && conflict !== undefined ? (
              <ConflictPick conflict={conflict} elementKey={selectedElement.key} run={run} busy={busy} onShowPage={showPage} />
            ) : null}
          </ListPanel>
          <LinesPanel
            lines={model.lines}
            liveLineIds={model.liveLineIds}
            run={run}
            busy={busy}
            selected={selection}
            onSelect={(lineId, field) => select({ kind: "line", lineId, field })}
            readOnly={viewOnly}
          />
          {viewOnly ? null : (
            <PiecesPanel pieces={model.pieces} liveLineIds={model.liveLineIds} run={run} busy={busy} onShowPage={showPage} />
          )}
          <DecisionsPanel
            dismissed={model.dismissed}
            removed={model.removed}
            showDismissed={model.dismissed.length > 0 || model.pieces.length > 0}
            dismissedReferences={[...model.liveLineIds, ...model.pieces.map((piece) => piece.occurrenceId)]}
            removedReferences={model.liveLineIds}
            run={run}
            busy={busy}
            readOnly={viewOnly}
          />
          {viewOnly || reissue === null ? null : <ReissueForm invoiceId={invoiceId} choice={reissue} onMessage={setMessage} />}
        </div>
      </div>
      {viewOnly ? null : (
        <DecisionBar
          invoiceId={invoiceId}
          reviewRevision={model.reviewRevision}
          customerId={customerId}
          selected={selectedElement}
          selectedField={barField(selection, selectedField, run, busy)}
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
            // The last few counted seconds go first, so they count before the approval stops the timer.
            await flushReviewTime();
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
          sentTo={sentTo}
        />
      )}
    </div>
  );
}

/** The header or line field a selection names, from the model. */
function fieldOf(model: ScreenModel, selection: Selection | null): (ScreenField & { name: string }) | null {
  if (selection === null || selection.kind === "element" || selection.kind === "lineRow") return null;
  if (selection.kind === "header") return model.headers.find((header) => header.field === selection.field) ?? null;
  const line = model.lines.find((item) => item.lineId === selection.lineId);
  return line?.fields.find((item) => item.field === selection.field) ?? null;
}

/** The bar's Verify and Correct for a selected header or line field. The commands are the ones the panels sent before. */
function barField(selection: Selection | null, field: (ScreenField & { name: string }) | null, run: Run, busy: boolean): SelectedField | null {
  if (selection?.kind === "lineRow") {
    // A whole line, from a line-currency blocker. Its actions stay on the line in Charge lines.
    return { label: `Line ${selection.lineId}`, pill: "Currency does not match the invoice", form: null };
  }
  if (selection === null || selection.kind === "element" || field === null) return null;
  if (selection.kind === "header") {
    const id = `header-${selection.field}`;
    return {
      label: field.name,
      pill: field.label,
      form: (
        <FieldActions
          key={id}
          id={id}
          field={field}
          run={run}
          busy={busy}
          onVerify={(page) => ({ kind: "header", field: selection.field, action: "verify", page: page ?? field.page })}
          onCorrect={(value, page) => ({ kind: "header", field: selection.field, action: "correct", value, page })}
        />
      ),
    };
  }
  const id = `${selection.lineId}-${selection.field}`;
  return {
    label: `${selection.lineId} · ${field.name}`,
    pill: `${lineValue({ field: selection.field, value: field.value })} · ${field.label}`,
    form: (
      <FieldActions
        key={id}
        id={id}
        field={field}
        run={run}
        busy={busy}
        choices={selection.field === "charge" ? CHARGE_CHOICES : undefined}
        onVerify={(page) => ({ kind: "line_verify", lineId: selection.lineId, field: selection.field, page })}
        onCorrect={(value, page) => ({ kind: "line_correct", lineId: selection.lineId, field: selection.field, value, page })}
      />
    ),
  };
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
    <ListPanel aria-label="Replaces invoice" title="Replaces invoice">
      <form
        className={styles.formBox}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setReissueLink(invoiceId, originalId, note)
            .then((result) => onMessage(result.message))
            .finally(() => setBusy(false));
        }}
      >
        <p className={styles.note}>Set this on the corrected invoice. Choose the invoice it replaces.</p>
        <span className={styles.fld}>
          <label htmlFor="replaces-invoice">Replaces</label>
          <select id="replaces-invoice" className={styles.select} value={originalId} onChange={(event) => setOriginalId(event.target.value)}>
          <option value="">Does not replace an invoice</option>
          {choice.candidates.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.number}
              {candidate.invoiceDate === null ? "" : ` · ${candidate.invoiceDate}`}
            </option>
          ))}
          </select>
        </span>
        <span className={styles.inline}>
          <input
            aria-label="Reason"
            className={styles.input}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Reason"
            maxLength={500}
          />
          <Button type="submit" variant="secondary" disabled={busy}>
            Save link
          </Button>
        </span>
        {replaced === null ? null : <span className={styles.note}>{replaced}</span>}
      </form>
    </ListPanel>
  );
}

/** On a scan typed by staff, an undecided element was never read, and a confirmed one is not printed anywhere on it. */
function absentText(element: ScreenElement): string {
  if (element.manual !== true) return "Not on the page";
  return element.storedState === "suggested_absent" ? "Not entered" : "Not printed anywhere on this scan";
}
