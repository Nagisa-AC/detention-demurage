"use client";

import { useState } from "react";
import { CHANNEL_NAMES } from "../../../delivery-input";
import { formatAmount } from "../../../review-format";
import { MONEY_KIND_NAMES } from "../../../recovered-view";
import { useKeptForm } from "../kept-form";
import {
  approveFindingAction,
  dropFindingAction,
  reauthorizeAction,
  recordDeliveryAction,
  recordMoneyAction,
  recordReplyAction,
  reverseEntryAction,
  setFindingBackAction,
  validateFindingAction,
  type FindingStatusFormState,
} from "./finding-status-actions";

const initial: FindingStatusFormState = { message: "" };

/** Every finding action returns an empty message on success. Only then is the form cleared. */
const saved = (state: FindingStatusFormState) => state.message === "";

export function ReauthorizeForm({
  customerId,
  findingStatusId,
  runId,
}: {
  customerId: string;
  findingStatusId: string;
  runId: string;
}) {
  const [state, form, pending] = useKeptForm(reauthorizeAction, initial, saved);
  return (
    <form className="firm-form" {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="findingStatusId" value={findingStatusId} />
      <input type="hidden" name="runId" value={runId} />
      <div className="fld">
        <label htmlFor="reauthorize-source">Instruction from</label>
        <select id="reauthorize-source" name="source" defaultValue="">
          <option value="">Choose who gave the instruction</option>
          <option value="customer">The customer</option>
          <option value="staff">Staff</option>
        </select>
      </div>
      <div className="fld">
        <label htmlFor="reauthorize-reference">Reference</label>
        <input id="reauthorize-reference" name="reference" maxLength={2000} required />
        <p className="help">Where the instruction came from, for example the email or call.</p>
      </div>
      <button type="submit" className="btn primary" disabled={pending}>
        Re-authorize
      </button>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}

export function DropFindingForm({ customerId, findingStatusId }: { customerId: string; findingStatusId: string }) {
  const [state, form, pending] = useKeptForm(dropFindingAction, initial, saved);
  return (
    <form className="firm-form" {...form}>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="findingStatusId" value={findingStatusId} />
      <div className="fld">
        <label htmlFor="drop-reason">Reason</label>
        <input id="drop-reason" name="reason" maxLength={2000} required />
      </div>
      <button type="submit" className="btn" disabled={pending}>
        Drop
      </button>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}

/** For a finding no dispute email can be written for. It keeps its history and can be validated again once corrected. */
export function SetBackForm({ customerId, findingStatusId, runId }: StatusIds & { runId: string }) {
  const [state, form, pending] = useKeptForm(setFindingBackAction, initial, saved);
  return (
    <form className="firm-form" {...form}>
      <Ids customerId={customerId} findingStatusId={findingStatusId} />
      <input type="hidden" name="runId" value={runId} />
      <div className="fld">
        <label htmlFor="set-back-reason">Reason</label>
        <input id="set-back-reason" name="reason" maxLength={2000} required />
        <p className="help">The approval history is kept. An open package with this finding ends, and the email is written again without it.</p>
      </div>
      <button type="submit" className="btn primary" disabled={pending}>
        Set back to Identified
      </button>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}

type StatusIds = { customerId: string; findingStatusId: string };

function Ids({ customerId, findingStatusId }: StatusIds) {
  return (
    <>
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="findingStatusId" value={findingStatusId} />
    </>
  );
}

/** One button for a step that needs nothing but the finding: Mark validated, Send, Send again. */
function StepButton({
  ids,
  action: run,
  label,
  primary,
}: {
  ids: StatusIds;
  action: typeof validateFindingAction;
  label: string;
  primary: boolean;
}) {
  const [state, form, pending] = useKeptForm(run, initial, saved);
  return (
    <form className="firm-form" {...form}>
      <Ids {...ids} />
      <button type="submit" className={primary ? "btn primary" : "btn"} disabled={pending}>
        {label}
      </button>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}

export function ValidateFindingForm(ids: StatusIds) {
  return <StepButton ids={ids} action={validateFindingAction} label="Mark validated" primary={false} />;
}

/** What a delivery form starts with: the dispute contact or the corrected record, and today in New York. */
export type DeliveryDefaults = {
  channel?: string;
  recipient: string;
  sentOn: string;
  reference?: string;
  note?: string;
};

/**
 * Channel, recipient, date sent, reference and note. The date can't be after `today` (New York).
 * `prefix` keeps the field ids unique when several delivery forms are on the page.
 */
function DeliveryFields({ prefix, defaults, today }: { prefix: string; defaults: DeliveryDefaults; today: string }) {
  return (
    <>
      <div className="field-row">
        <div className="fld">
          <label htmlFor={`${prefix}-channel`}>Sent by</label>
          <select id={`${prefix}-channel`} name="channel" defaultValue={defaults.channel ?? ""}>
            <option value="">Choose how it was sent</option>
            {Object.entries(CHANNEL_NAMES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="fld">
          <label htmlFor={`${prefix}-sent-on`}>Sent on</label>
          <input id={`${prefix}-sent-on`} name="sentOn" type="date" max={today} defaultValue={defaults.sentOn} required />
        </div>
      </div>
      <div className="fld">
        <label htmlFor={`${prefix}-recipient`}>Sent to</label>
        <input id={`${prefix}-recipient`} name="recipient" maxLength={1000} defaultValue={defaults.recipient} required />
        <p className="help">The email address, the portal&apos;s name, or the postal address.</p>
      </div>
      <div className="fld">
        <label htmlFor={`${prefix}-reference`}>Reference</label>
        <input id={`${prefix}-reference`} name="reference" maxLength={2000} defaultValue={defaults.reference ?? ""} required />
        <p className="help">The email subject or message id, the portal ticket number, or the tracking number.</p>
      </div>
      <div className="fld">
        <label htmlFor={`${prefix}-note`}>Note (optional)</label>
        <input id={`${prefix}-note`} name="note" maxLength={2000} defaultValue={defaults.note ?? ""} />
      </div>
    </>
  );
}

/**
 * Add a delivery record to a send that has none, or correct an earlier record. A correction is a new row
 * naming the one it corrects; both stay listed. Opens from a button, like Reverse.
 */
export function DeliveryRecordForm({
  findingSubmissionId,
  correctsId,
  defaults,
  today,
  ...ids
}: StatusIds & { findingSubmissionId: string; correctsId?: string; defaults: DeliveryDefaults; today: string }) {
  const [open, setOpen] = useState(false);
  const [state, form, pending] = useKeptForm(recordDeliveryAction, initial, saved);
  const label = correctsId === undefined ? "Add delivery record" : "Correct";
  if (!open) {
    return (
      <div style={{ padding: "8px 16px" }}>
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          {label}
        </button>
      </div>
    );
  }
  return (
    <form className="firm-form" aria-label={correctsId === undefined ? "Add a delivery record" : "Correct this delivery record"} {...form}>
      <Ids {...ids} />
      <input type="hidden" name="findingSubmissionId" value={findingSubmissionId} />
      {correctsId === undefined ? null : <input type="hidden" name="correctsId" value={correctsId} />}
      {correctsId === undefined ? null : <p className="help">The record you correct stays listed.</p>}
      <DeliveryFields prefix={`delivery-${correctsId ?? findingSubmissionId}`} defaults={defaults} today={today} />
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" className="btn primary" disabled={pending}>
          {correctsId === undefined ? "Save delivery record" : "Save correction"}
        </button>
        <button type="button" className="btn" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}

export type ApproveChoice = { convention: "day0" | "day1"; amount: string; currency: string };

const CONVENTION_NAMES = { day0: "Day 0", day1: "Day 1" } as const;

/**
 * Approves from the run this page shows, under the convention staff choose. The choices are the conventions
 * that run has a finding for, this page's first. The form says which one it approves and sends only that one.
 */
export function ApproveFindingForm({
  runId,
  choices,
  ...ids
}: StatusIds & { runId: string; choices: readonly ApproveChoice[] }) {
  const [state, form, pending] = useKeptForm(approveFindingAction, initial, saved);
  const [convention, setConvention] = useState(choices[0]?.convention ?? null);
  const chosen = choices.find((choice) => choice.convention === convention) ?? null;
  if (chosen === null) return <p className="why-body">These checks have no Day 0 or Day 1 finding to approve.</p>;
  const missing = chosen.convention === "day0" ? "day1" : "day0";
  return (
    <form className="firm-form" {...form}>
      <Ids {...ids} />
      <input type="hidden" name="runId" value={runId} />
      {choices.length === 1 ? (
        <>
          <input type="hidden" name="convention" value={chosen.convention} />
          <p>
            Approves {CONVENTION_NAMES[chosen.convention]}: {formatAmount(chosen.amount)} {chosen.currency}.{" "}
            {CONVENTION_NAMES[missing]} has no finding in these checks.
          </p>
        </>
      ) : (
        <fieldset className="fld">
          <legend>Approve under</legend>
          {choices.map((choice) => (
            <label key={choice.convention} className="choice">
              <input
                type="radio"
                name="convention"
                value={choice.convention}
                checked={choice.convention === chosen.convention}
                onChange={() => setConvention(choice.convention)}
              />{" "}
              {CONVENTION_NAMES[choice.convention]}: {formatAmount(choice.amount)} {choice.currency}
            </label>
          ))}
          <p className="help">
            Approves {CONVENTION_NAMES[chosen.convention]}: {formatAmount(chosen.amount)} {chosen.currency}.
          </p>
        </fieldset>
      )}
      <div className="fld">
        <label htmlFor="approve-source">Instruction from</label>
        <select id="approve-source" name="source" defaultValue="">
          <option value="">Choose who gave the instruction</option>
          <option value="customer">The customer</option>
          <option value="staff">Staff</option>
        </select>
      </div>
      <div className="fld">
        <label htmlFor="approve-reference">Reference</label>
        <input id="approve-reference" name="reference" maxLength={2000} required />
        <p className="help">Where the instruction came from, for example the email or call.</p>
      </div>
      <button type="submit" className="btn primary" disabled={pending}>
        Approve {CONVENTION_NAMES[chosen.convention]} finding
      </button>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}

export type SendChoice = { id: string; label: string };

/** The reply names the send it answers. The newest send is listed first. */
export function RecordReplyForm({ sends, replies = [], ...ids }: StatusIds & { sends: readonly SendChoice[]; replies?: readonly SendChoice[] }) {
  const [state, form, pending] = useKeptForm(recordReplyAction, initial, saved);
  // The recorded reply becomes the reference, so there is nothing to type while one is chosen.
  const [chosen, setChosen] = useState("");
  return (
    <form className="firm-form" {...form} onReset={() => setChosen("")}>
      <Ids {...ids} />
      <div className="fld">
        <label htmlFor="reply-send">Reply to</label>
        <select id="reply-send" name="findingSubmissionId" defaultValue="">
          <option value="">Choose the send this reply answers</option>
          {sends.map((send) => (
            <option key={send.id} value={send.id}>
              {send.label}
            </option>
          ))}
        </select>
      </div>
      <div className="fld">
        <label htmlFor="reply-outcome">The carrier</label>
        <select id="reply-outcome" name="outcome" defaultValue="">
          <option value="">Choose the answer</option>
          <option value="accepted">Accepted</option>
          <option value="rejected">Rejected</option>
        </select>
      </div>
      <div className="fld">
        <label htmlFor="reply-amount">Agreed amount</label>
        <input id="reply-amount" name="agreedAmount" inputMode="decimal" placeholder="125.00" />
        <p className="help">Only for an acceptance. It cannot be more than the amount that send claimed.</p>
      </div>
      {replies.length === 0 ? null : (
        <div className="fld">
          <label htmlFor="reply-email">Recorded reply</label>
          <select id="reply-email" name="correspondenceId" defaultValue="" onChange={(event) => setChosen(event.currentTarget.value)}>
            <option value="">None, type a reference</option>
            {replies.map((reply) => (
              <option key={reply.id} value={reply.id}>
                {reply.label}
              </option>
            ))}
          </select>
          <p className="help">The carrier email recorded on the dispute. It becomes the reference.</p>
        </div>
      )}
      {chosen !== "" ? null : (
        <div className="fld">
          <label htmlFor="reply-ref">Reply reference</label>
          <input id="reply-ref" name="replyRef" maxLength={2000} required />
        </div>
      )}
      <button type="submit" className="btn primary" disabled={pending}>
        Record reply
      </button>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}


/**
 * Money received on an accepted or realized finding. The first entry moves the finding to Realized.
 * The total can't pass the agreed amount, and the currency must be the agreement's.
 */
export function RecordMoneyForm({ currency, room, ...ids }: StatusIds & { currency: string; room: string }) {
  const [state, form, pending] = useKeptForm(recordMoneyAction, initial, saved);
  return (
    <form className="firm-form" aria-label="Record money received" {...form}>
      <Ids {...ids} />
      <div className="fld">
        <label htmlFor="money-kind">Kind</label>
        <select id="money-kind" name="kind" defaultValue="">
          <option value="">Choose what was received</option>
          {Object.entries(MONEY_KIND_NAMES).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="field-row">
        <div className="fld">
          <label htmlFor="money-amount">Amount</label>
          <input id="money-amount" name="amount" inputMode="decimal" placeholder="125.00" />
          <p className="help">
            Up to {formatAmount(room)} {currency} is left under the agreed amount.
          </p>
        </div>
        <div className="fld">
          <label htmlFor="money-currency">Currency</label>
          <input id="money-currency" name="currency" maxLength={3} defaultValue={currency} autoCapitalize="characters" />
          <p className="help">The agreement is in {currency}.</p>
        </div>
      </div>
      <div className="fld">
        <label htmlFor="money-proof">Proof reference</label>
        <input id="money-proof" name="proofRef" maxLength={2000} required />
        <p className="help">For example the wire reference or the credit note number.</p>
      </div>
      <button type="submit" className="btn primary" disabled={pending}>
        Record money received
      </button>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}

/** Reverse part or all of one entry, with a reason. Shown only while some of the entry is left. */
export function ReverseEntryForm({
  entryId,
  left,
  currency,
  ...ids
}: StatusIds & { entryId: string; left: string; currency: string }) {
  const [open, setOpen] = useState(false);
  const [state, form, pending] = useKeptForm(reverseEntryAction, initial, saved);
  if (!open) {
    return (
      <div style={{ padding: "8px 16px" }}>
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Reverse
        </button>
      </div>
    );
  }
  return (
    <form className="firm-form" aria-label="Reverse this entry" {...form}>
      <Ids {...ids} />
      <input type="hidden" name="entryId" value={entryId} />
      <div className="fld">
        <label htmlFor={`reverse-amount-${entryId}`}>Amount to reverse</label>
        <input id={`reverse-amount-${entryId}`} name="amount" inputMode="decimal" defaultValue={left} />
        <p className="help">
          Up to {formatAmount(left)} {currency}.
        </p>
      </div>
      <div className="fld">
        <label htmlFor={`reverse-reason-${entryId}`}>Reason</label>
        <input id={`reverse-reason-${entryId}`} name="reason" maxLength={2000} required />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" className="btn primary" disabled={pending}>
          Reverse
        </button>
        <button type="button" className="btn" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {state.message === "" ? null : <p role="status">{state.message}</p>}
    </form>
  );
}
