"use client";

import { useState, type ReactNode } from "react";
import { Button, CarrierLabel, Checkbox, carrierText } from "ui";
import { setBillingParty } from "./actions";
import type { Run } from "./review-forms";
import type { SentCarrier } from "../../../dispute-sent";
import type { ScreenElement } from "./review-screen";
import styles from "./review.module.css";

/** A selected header or line field: its name, its pill, and its Verify and Correct controls. */
export type SelectedField = { label: string; pill: string; form: ReactNode };

/** `label` is the id text. `name` is the display name from settings, when one is stored. */
export type PartyChoice = { id: string; label: string; name?: string | null; doNotPursue?: boolean };

/** Option text: the name, then the id. With no name, the id label as before. */
export function partyText(option: PartyChoice): string {
  if (option.name === undefined || option.name === null || carrierText(option.id, option.name) === option.id) return option.label;
  return `${carrierText(option.id, option.name)}${option.doNotPursue === true ? " (do not pursue)" : ""}`;
}

export function DecisionBar({
  invoiceId,
  reviewRevision,
  customerId,
  selected,
  selectedField = null,
  approved,
  approvedNote = null,
  ready,
  message,
  onMessage,
  onApprove,
  run,
  busy,
  printedName,
  partyOptions,
  chosenPartyId,
  canBackfill,
  partyNote,
  carrierUnconfirmed = false,
  sentTo = null,
}: {
  invoiceId: string;
  /** The revision this page was rendered at. A carrier choice from an older page is refused. */
  reviewRevision: string;
  customerId: string;
  selected: ScreenElement | null;
  /** Set instead of `selected` when a header or line field is selected. */
  selectedField?: SelectedField | null;
  approved: boolean;
  approvedNote?: string | null;
  ready: boolean;
  message: string;
  onMessage: (message: string) => void;
  onApprove: () => Promise<void>;
  run: Run;
  busy: boolean;
  printedName: string;
  partyOptions: readonly PartyChoice[];
  chosenPartyId: string | null;
  canBackfill: boolean;
  partyNote: string | null;
  carrierUnconfirmed?: boolean;
  /** The carrier the invoice's latest dispute was sent to, or null when nothing was sent. */
  sentTo?: SentCarrier | null;
}) {
  const [approving, setApproving] = useState(false);
  // Element decisions stay open after approval. A change clears the approval in the database.
  const showForm = selectedField === null && selected !== null && hasActions(selected);
  // approve_invoice checks all of this again. Until H2c-3 it answers with the pause sentence.
  const canApprove = ready && chosenPartyId !== null && !carrierUnconfirmed && !approving && !busy;

  return (
    <div className={styles.bar} role="region" aria-label="Decision">
      <span className={styles.note}>
        {approved ? (
          (approvedNote ?? "This invoice is approved.")
        ) : selectedField !== null ? (
          <>
            Selected: <strong>{selectedField.label}</strong> · {selectedField.pill}
          </>
        ) : selected === null ? (
          "Select an element."
        ) : (
          <>
            Selected: <strong>{selected.label}</strong> · {selected.pill}
          </>
        )}
      </span>
      {approved && (showForm || selectedField !== null) ? <span className={styles.note}>Saving this clears the approval.</span> : null}
      {message === "" ? null : <span className={styles.message}>{message}</span>}
      {selectedField !== null ? selectedField.form : null}
      {showForm && selected !== null ? <ElementForm key={selected.key} selected={selected} run={run} busy={busy} /> : null}
      <div className={styles.barRight}>
          <BillingParty
            invoiceId={invoiceId}
            reviewRevision={reviewRevision}
            customerId={customerId}
            printedName={printedName}
            partyOptions={partyOptions}
            chosenPartyId={chosenPartyId}
            approved={approved}
            canBackfill={canBackfill}
            partyNote={partyNote}
            carrierUnconfirmed={carrierUnconfirmed}
            sentTo={sentTo}
            onMessage={onMessage}
          />
          {approved ? null : (
            <Button
              variant="primary"
              className={styles.approve}
              disabled={!canApprove}
              onClick={() => {
                if (!canApprove) return;
                setApproving(true);
                onApprove().finally(() => setApproving(false));
              }}
            >
              Approve invoice
            </Button>
          )}
      </div>
    </div>
  );
}

function hasActions(selected: ScreenElement): boolean {
  if (selected.conflictOpen) return false;
  return ["present", "unreadable", "suggested_absent", "confirmed_absent"].includes(selected.storedState);
}

type ElementMode = "buttons" | "enter" | "remove" | "not_printed";

/**
 * The decisions for the selected element. A present value can be verified, corrected, or removed with a note.
 * A suggested or confirmed absence can be marked present. An unreadable item is corrected; only an explicit
 * statement that nothing is printed, with a note, confirms it missing.
 */
function ElementForm({ selected, run, busy }: { selected: ScreenElement; run: Run; busy: boolean }) {
  const state = selected.storedState;
  const [mode, setMode] = useState<ElementMode>(state === "unreadable" ? "enter" : "buttons");
  const [text, setText] = useState(state === "present" ? (selected.text ?? "") : "");
  const [page, setPage] = useState(selected.page === null ? "" : String(selected.page));
  const [note, setNote] = useState("");
  const [attested, setAttested] = useState(false);
  const key = selected.key;
  const absent = state === "suggested_absent" || state === "confirmed_absent";
  const noteReady = note.trim().length >= 10;
  const done = (saved: boolean) => {
    if (saved) setMode(state === "unreadable" ? "enter" : "buttons");
  };
  const noteField = (
    <div className={styles.fld}>
      <label htmlFor={`element-note-${key}`}>Note</label>
      <input id={`element-note-${key}`} className={styles.input} value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
    </div>
  );

  if (mode === "remove") {
    return (
      <form
        className={styles.inline}
        onSubmit={(event) => {
          event.preventDefault();
          void run({ kind: "element", key, action: "remove_value", note: note.trim() }).then(done);
        }}
      >
        <span className={styles.note}>Remove this value only if it is not on the page at all.</span>
        {noteField}
        <Button type="submit" variant="primary" disabled={busy || !noteReady}>
          Not on the page
        </Button>
        <Button variant="secondary" onClick={() => setMode("buttons")}>
          Cancel
        </Button>
      </form>
    );
  }

  if (mode === "not_printed") {
    return (
      <form
        className={styles.inline}
        onSubmit={(event) => {
          event.preventDefault();
          void run({ kind: "element", key, action: "attest_not_printed", note: note.trim() }).then(done);
        }}
      >
        <Checkbox checked={attested} onChange={(event) => setAttested(event.target.checked)}>
          I checked the page and nothing is printed for this item.
        </Checkbox>
        {noteField}
        <Button type="submit" variant="primary" disabled={busy || !attested || !noteReady}>
          Nothing is printed
        </Button>
        <Button variant="secondary" onClick={() => setMode("enter")}>
          Cancel
        </Button>
      </form>
    );
  }

  if (mode === "buttons") {
    return (
      <div className={styles.inline}>
        {absent ? (
          <>
            <Button variant="secondary" onClick={() => setMode("enter")}>
              It&apos;s on the page
            </Button>
            {state === "suggested_absent" ? (
              <Button variant="primary"
                disabled={busy}
                onClick={() => void run({ kind: "element", key, action: "confirm_absent" })}
              >
                {selected.manual === true ? "Not printed anywhere on this scan" : "Confirm missing"}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            {selected.page === null && selected.canVerify ? (
              <span className={styles.fld}>
                <label htmlFor={`verify-page-${key}`}>Page</label>
                <input id={`verify-page-${key}`} className={`${styles.input} ${styles.pageInput}`} inputMode="numeric" value={page} onChange={(event) => setPage(event.target.value)} />
              </span>
            ) : null}
            <Button variant="secondary" onClick={() => setMode("enter")}>
              Correct
            </Button>
            <Button variant="secondary" onClick={() => setMode("remove")}>
              Not on the page
            </Button>
            {selected.canVerify ? (
              <Button variant="primary"
                disabled={busy || (selected.page === null && page.trim() === "")}
                onClick={() =>
                  void run({ kind: "element", key, action: "verify", page: selected.page === null ? Number(page) : null })
                }
              >
                Verify
              </Button>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <form
      className={styles.inline}
      onSubmit={(event) => {
        event.preventDefault();
        void run({ kind: "element", key, action: absent ? "mark_present" : "correct", text, page: Number(page) }).then(done);
      }}
    >
      {state === "unreadable" ? <span className={styles.note}>Something is printed but hard to read. Enter what it says.</span> : null}
      <div className={styles.fld}>
        <label htmlFor={`element-text-${key}`}>Text</label>
        <input id={`element-text-${key}`} className={styles.input} value={text} autoComplete="off" onChange={(event) => setText(event.target.value)} />
      </div>
      <div className={styles.fld}>
        <label htmlFor={`element-page-${key}`}>Page</label>
        <input id={`element-page-${key}`} className={`${styles.input} ${styles.pageInput}`} inputMode="numeric" value={page} autoComplete="off" onChange={(event) => setPage(event.target.value)} />
      </div>
      <Button type="submit" variant="primary" disabled={busy || text.trim() === "" || page.trim() === ""}>
        Save
      </Button>
      {state === "unreadable" ? (
        <Button variant="secondary" onClick={() => setMode("not_printed")}>
          Nothing is printed for this
        </Button>
      ) : (
        <Button variant="secondary" onClick={() => setMode("buttons")}>
          Cancel
        </Button>
      )}
    </form>
  );
}

function NoSettings({ customerId }: { customerId: string }) {
  return (
    <span>
      {" "}No settings yet. Add them in <a href={`/customers/${customerId}/settings`}>customer settings</a>.
    </span>
  );
}

function BillingParty({
  invoiceId,
  reviewRevision,
  customerId,
  printedName,
  partyOptions,
  chosenPartyId,
  approved,
  canBackfill,
  partyNote,
  carrierUnconfirmed,
  sentTo,
  onMessage,
}: {
  invoiceId: string;
  reviewRevision: string;
  customerId: string;
  printedName: string;
  partyOptions: readonly PartyChoice[];
  chosenPartyId: string | null;
  approved: boolean;
  canBackfill: boolean;
  partyNote: string | null;
  carrierUnconfirmed: boolean;
  sentTo: SentCarrier | null;
  onMessage: (message: string) => void;
}) {
  // Shown beside the dropdown only. The change itself is not blocked.
  const sent = sentTo === null || partyOptions.length === 0 ? null : <SentWarning sentTo={sentTo} />;
  const printed = <span>Printed on the invoice: {printedName}</span>;
  const missing = partyNote === null ? null : <span>{partyNote}</span>;
  const known = partyOptions.find((option) => option.id === chosenPartyId);
  if (approved && !canBackfill) {
    // Another carrier moves the review revision, which clears the approval. Approve again to record it.
    return (
      <div className={styles.carrier}>
        <label>
          Carrier
          {partyOptions.length === 0 || known === undefined ? (
            chosenPartyId === null ? (
              <span> not set</span>
            ) : (
              <>
                {" "}
                <CarrierLabel id={chosenPartyId} name={known?.name} />
              </>
            )
          ) : (
            <PartySelect
              invoiceId={invoiceId}
              reviewRevision={reviewRevision}
              partyOptions={partyOptions}
              chosenPartyId={chosenPartyId ?? ""}
              onMessage={onMessage}
            />
          )}
        </label>
        <span className={styles.note}>Choosing another carrier clears the approval.</span>
        {sent}
        {missing}
        {printed}
      </div>
    );
  }
  if (approved && canBackfill) {
    return (
      <div className={styles.carrier}>
        <span>Carrier: not set</span>
        {missing}
        {printed}
        {partyOptions.length === 0 ? (
          <NoSettings customerId={customerId} />
        ) : (
          <Backfill invoiceId={invoiceId} reviewRevision={reviewRevision} partyOptions={partyOptions} onMessage={onMessage} />
        )}
      </div>
    );
  }
  return (
    <div className={styles.carrier}>
      <label>
        Carrier
        {partyOptions.length === 0 ? (
          <NoSettings customerId={customerId} />
        ) : (
          <PartySelect
            invoiceId={invoiceId}
            reviewRevision={reviewRevision}
            partyOptions={partyOptions}
            chosenPartyId={known === undefined ? "" : (chosenPartyId ?? "")}
            onMessage={onMessage}
          />
        )}
      </label>
      {sent}
      {missing}
      {printed}
      {carrierUnconfirmed && known !== undefined && chosenPartyId !== null ? (
        <ConfirmCarrier invoiceId={invoiceId} reviewRevision={reviewRevision} partyId={chosenPartyId} label={carrierText(known.id, known.name)} onMessage={onMessage} />
      ) : null}
    </div>
  );
}

/** A dispute on this invoice was already sent. Names the carrier it went to: the name when settings have one, else the id. */
export function SentWarning({ sentTo }: { sentTo: SentCarrier }) {
  const name = sentTo.name?.trim() ?? "";
  return (
    <span className={styles.sentWarn} role="note">
      A dispute was already sent to {name === "" ? sentTo.id : name}. Changing the carrier means sending it again.
    </span>
  );
}

/** The printed name changed. Choosing the same carrier again is one press. */
function ConfirmCarrier({
  invoiceId,
  reviewRevision,
  partyId,
  label,
  onMessage,
}: {
  invoiceId: string;
  reviewRevision: string;
  partyId: string;
  label: string;
  onMessage: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <span className={styles.actions}>
      <span className={styles.message}>The printed billing party changed. Is the carrier still {label}?</span>
      <Button
        variant="secondary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setBillingParty(invoiceId, reviewRevision, partyId, false)
            .then((result) => onMessage(result.message))
            .finally(() => setBusy(false));
        }}
      >
        Confirm carrier
      </Button>
    </span>
  );
}

function PartySelect({
  invoiceId,
  reviewRevision,
  partyOptions,
  chosenPartyId,
  onMessage,
}: {
  invoiceId: string;
  reviewRevision: string;
  partyOptions: readonly PartyChoice[];
  chosenPartyId: string;
  onMessage: (message: string) => void;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const value = pending ?? chosenPartyId;
  return (
    <>
      <select
        id="review-carrier"
        className={styles.select}
        aria-label="Carrier"
        value={value}
        disabled={busy}
        onChange={(event) => {
          const next = event.target.value;
          if (next === "" || next === chosenPartyId || busy) return;
          setPending(next);
          setStatus("");
          setBusy(true);
          setBillingParty(invoiceId, reviewRevision, next, false)
            .then((result) => {
              const saved = result.message === "";
              setStatus(saved ? "✓ Saved" : result.message);
              onMessage(saved ? "" : result.message);
            })
            .finally(() => {
              setPending(null);
              setBusy(false);
            });
        }}
      >
        <option value="">Choose a billing party</option>
        {partyOptions.map((option) => (
          <option key={option.id} value={option.id}>
            {partyText(option)}
          </option>
        ))}
      </select>
      {status === "" ? null : <span role="status" className={status === "✓ Saved" ? styles.saved : styles.message}>{status}</span>}
    </>
  );
}

function Backfill({
  invoiceId,
  reviewRevision,
  partyOptions,
  onMessage,
}: {
  invoiceId: string;
  reviewRevision: string;
  partyOptions: readonly PartyChoice[];
  onMessage: (message: string) => void;
}) {
  const [partyId, setPartyId] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  return (
    <>
      <select
        id="review-carrier"
        className={styles.select}
        aria-label="Carrier"
        value={partyId}
        disabled={busy}
        onChange={(event) => {
          setPartyId(event.target.value);
          setStatus("");
        }}
      >
        <option value="">Choose a billing party</option>
        {partyOptions.map((option) => (
          <option key={option.id} value={option.id}>
            {partyText(option)}
          </option>
        ))}
      </select>
      <Button
        variant="secondary"
        disabled={partyId === "" || busy}
        onClick={() => {
          if (partyId === "" || busy) return;
          setBusy(true);
          setBillingParty(invoiceId, reviewRevision, partyId, true)
            .then((result) => {
              const saved = result.message === "";
              setStatus(saved ? "✓ Saved" : result.message);
              onMessage(saved ? "" : result.message);
            })
            .finally(() => setBusy(false));
        }}
      >
        Set billing party
      </Button>
      {status === "" ? null : <span role="status" className={status === "✓ Saved" ? styles.saved : styles.message}>{status}</span>}
    </>
  );
}
