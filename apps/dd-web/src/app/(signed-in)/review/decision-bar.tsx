"use client";

import { useState } from "react";
import { setBillingParty } from "./actions";
import type { Run } from "./review-forms";
import type { ScreenElement } from "./review-screen";

export type PartyChoice = { id: string; label: string };

export function DecisionBar({
  invoiceId,
  customerId,
  selected,
  approved,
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
}: {
  invoiceId: string;
  customerId: string;
  selected: ScreenElement | null;
  approved: boolean;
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
}) {
  const [approving, setApproving] = useState(false);
  const paused = "Approval is paused while review checks are updated.";
  const showForm = !approved && selected !== null && hasActions(selected);

  return (
    <div className="bar">
      <span className="bar-note">
        {approved ? (
          "This invoice is approved."
        ) : selected === null ? (
          "Select an element."
        ) : (
          <>
            Selected: <strong>{selected.label}</strong> · {selected.pill}
          </>
        )}
      </span>
      {approved ? null : <span className="bar-message">{paused}</span>}
      {message === "" ? null : <span className="bar-message">{message}</span>}
      {showForm && selected !== null ? <ElementForm key={selected.key} selected={selected} run={run} busy={busy} /> : null}
      <div className="bar-approve grow">
          <BillingParty
            invoiceId={invoiceId}
            customerId={customerId}
            printedName={printedName}
            partyOptions={partyOptions}
            chosenPartyId={chosenPartyId}
            approved={approved}
            canBackfill={canBackfill}
            partyNote={partyNote}
            onMessage={onMessage}
          />
          {approved ? null : (
            <button
              type="button"
              className="btn primary dis"
              title={paused}
              disabled
              onClick={() => {
                if (!ready || approving) return;
                setApproving(true);
                onApprove().finally(() => setApproving(false));
              }}
            >
              Approve invoice
            </button>
          )}
      </div>
    </div>
  );
}

function hasActions(selected: ScreenElement): boolean {
  if (selected.conflictOpen) return false;
  return selected.storedState === "present" || selected.storedState === "unreadable" || selected.storedState === "suggested_absent";
}

/** Verify, Correct, Confirm missing, or It's on the page, for the selected element. */
function ElementForm({ selected, run, busy }: { selected: ScreenElement; run: Run; busy: boolean }) {
  const [entering, setEntering] = useState(selected.storedState === "unreadable");
  const [text, setText] = useState(selected.storedState === "present" ? (selected.text ?? "") : "");
  const [page, setPage] = useState(selected.page === null ? "" : String(selected.page));
  const absent = selected.storedState === "suggested_absent";
  const key = selected.key;
  if (!entering) {
    return (
      <div className="bar-form">
        {absent ? (
          <>
            <button type="button" className="btn" onClick={() => setEntering(true)}>
              It&apos;s on the page
            </button>
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => void run({ kind: "element", key, action: "confirm_absent" })}
            >
              Confirm missing
            </button>
          </>
        ) : (
          <>
            {selected.page === null && selected.canVerify ? (
              <span className="fld bar-field page">
                <label htmlFor={`verify-page-${key}`}>Page</label>
                <input id={`verify-page-${key}`} inputMode="numeric" value={page} onChange={(event) => setPage(event.target.value)} />
              </span>
            ) : null}
            <button type="button" className="btn" onClick={() => setEntering(true)}>
              Correct
            </button>
            {selected.canVerify ? (
              <button
                type="button"
                className="btn primary"
                disabled={busy || (selected.page === null && page.trim() === "")}
                onClick={() =>
                  void run({ kind: "element", key, action: "verify", page: selected.page === null ? Number(page) : null })
                }
              >
                Verify
              </button>
            ) : null}
          </>
        )}
      </div>
    );
  }
  return (
    <form
      className="bar-form"
      onSubmit={(event) => {
        event.preventDefault();
        void run({ kind: "element", key, action: absent ? "mark_present" : "correct", text, page: Number(page) }).then((saved) => {
          if (saved) setEntering(false);
        });
      }}
    >
      <div className="fld bar-field">
        <label htmlFor={`element-text-${key}`}>Text</label>
        <input id={`element-text-${key}`} value={text} autoComplete="off" onChange={(event) => setText(event.target.value)} />
      </div>
      <div className="fld bar-field page">
        <label htmlFor={`element-page-${key}`}>Page</label>
        <input id={`element-page-${key}`} inputMode="numeric" value={page} autoComplete="off" onChange={(event) => setPage(event.target.value)} />
      </div>
      <button type="submit" className="btn primary" disabled={busy || text.trim() === "" || page.trim() === ""}>
        Save
      </button>
      {selected.storedState === "unreadable" ? (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void run({ kind: "element", key, action: "confirm_absent" })}
        >
          Confirm missing
        </button>
      ) : (
        <button type="button" className="btn" onClick={() => setEntering(false)}>
          Cancel
        </button>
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
  customerId,
  printedName,
  partyOptions,
  chosenPartyId,
  approved,
  canBackfill,
  partyNote,
  onMessage,
}: {
  invoiceId: string;
  customerId: string;
  printedName: string;
  partyOptions: readonly PartyChoice[];
  chosenPartyId: string | null;
  approved: boolean;
  canBackfill: boolean;
  partyNote: string | null;
  onMessage: (message: string) => void;
}) {
  const printed = <span>Printed on the invoice: {printedName}</span>;
  const missing = partyNote === null ? null : <span>{partyNote}</span>;
  const known = partyOptions.find((option) => option.id === chosenPartyId);
  if (approved && !canBackfill) {
    return (
      <div className="billing-party">
        <span>Carrier: {known?.label ?? chosenPartyId ?? "not set"}</span>
        {missing}
        {printed}
      </div>
    );
  }
  if (approved && canBackfill) {
    return (
      <div className="billing-party">
        <span>Carrier: not set</span>
        {missing}
        {printed}
        {partyOptions.length === 0 ? (
          <NoSettings customerId={customerId} />
        ) : (
          <Backfill invoiceId={invoiceId} partyOptions={partyOptions} onMessage={onMessage} />
        )}
      </div>
    );
  }
  return (
    <div className="billing-party">
      <label>
        Carrier
        {partyOptions.length === 0 ? (
          <NoSettings customerId={customerId} />
        ) : (
          <PartySelect
            invoiceId={invoiceId}
            partyOptions={partyOptions}
            chosenPartyId={known === undefined ? "" : (chosenPartyId ?? "")}
            onMessage={onMessage}
          />
        )}
      </label>
      {missing}
      {printed}
    </div>
  );
}

function PartySelect({
  invoiceId,
  partyOptions,
  chosenPartyId,
  onMessage,
}: {
  invoiceId: string;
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
        aria-label="Carrier"
        value={value}
        disabled={busy}
        onChange={(event) => {
          const next = event.target.value;
          if (next === "" || next === chosenPartyId || busy) return;
          setPending(next);
          setStatus("");
          setBusy(true);
          setBillingParty(invoiceId, next, false)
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
            {option.label}
          </option>
        ))}
      </select>
      {status === "" ? null : <span role="status">{status}</span>}
    </>
  );
}

function Backfill({
  invoiceId,
  partyOptions,
  onMessage,
}: {
  invoiceId: string;
  partyOptions: readonly PartyChoice[];
  onMessage: (message: string) => void;
}) {
  const [partyId, setPartyId] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  return (
    <>
      <select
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
            {option.label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="btn"
        disabled={partyId === "" || busy}
        onClick={() => {
          if (partyId === "" || busy) return;
          setBusy(true);
          setBillingParty(invoiceId, partyId, true)
            .then((result) => {
              const saved = result.message === "";
              setStatus(saved ? "✓ Saved" : result.message);
              onMessage(saved ? "" : result.message);
            })
            .finally(() => setBusy(false));
        }}
      >
        Set billing party
      </button>
      {status === "" ? null : <span role="status">{status}</span>}
    </>
  );
}
