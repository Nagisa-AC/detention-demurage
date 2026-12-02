"use client";

import { useActionState } from "react";
import { dropFindingAction, reauthorizeAction, type FindingStatusFormState } from "./finding-status-actions";

const initial: FindingStatusFormState = { message: "" };

export function ReauthorizeForm({
  customerId,
  findingStatusId,
  runId,
}: {
  customerId: string;
  findingStatusId: string;
  runId: string;
}) {
  const [state, action, pending] = useActionState(reauthorizeAction, initial);
  return (
    <form className="firm-form" action={action}>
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
  const [state, action, pending] = useActionState(dropFindingAction, initial);
  return (
    <form className="firm-form" action={action}>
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
