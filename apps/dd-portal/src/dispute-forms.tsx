"use client";

import { useActionState } from "react";
import { Button, Field, Notice } from "ui";
import { approveDispute, declineDispute, requestDisputeChanges, withdrawDispute, type DisputeFormState } from "./app/dispute-actions";

const initial: DisputeFormState = { message: "" };

function Status({ state }: { state: DisputeFormState }) {
  if (state.message === "") return null;
  return <Notice tone={state.ok === true ? "success" : "error"} role="status" title={state.message} />;
}

function Hidden({ packageId, sha }: { packageId: string; sha: string }) {
  return (
    <>
      <input type="hidden" name="packageId" value={packageId} />
      <input type="hidden" name="materialSha256" value={sha} />
    </>
  );
}

/** Approve, Request changes and Decline, while the email waits for approval. Each names the exact email shown. */
export function DecisionForms({ packageId, sha, carrier }: { packageId: string; sha: string; carrier: string }) {
  const [approved, approve, approving] = useActionState(approveDispute, initial);
  const [changed, change, changing] = useActionState(requestDisputeChanges, initial);
  const [declined, decline, declining] = useActionState(declineDispute, initial);
  const busy = approving || changing || declining;
  return (
    <div className="stack">
      <form action={approve} className="box box-body stack dispute-box">
        <Hidden packageId={packageId} sha={sha} />
        <Field kind="checkbox" name="confirm" value="yes" required label={`I approve Tidemark sending this email to ${carrier === "" ? "the carrier" : carrier} on our behalf.`} />
        <div>
          <Button type="submit" variant="primary" disabled={busy}>
            Approve
          </Button>
        </div>
        <Status state={approved} />
      </form>
      <form action={change} className="box box-body stack dispute-box">
        <Hidden packageId={packageId} sha={sha} />
        <Field kind="text" name="note" required label="What should change?" autoComplete="off" />
        <div>
          <Button type="submit" variant="secondary" disabled={busy}>
            Request changes
          </Button>
        </div>
        <Status state={changed} />
      </form>
      <form action={decline} className="box box-body stack dispute-box">
        <Hidden packageId={packageId} sha={sha} />
        <Field kind="text" name="reason" label="Reason (optional)" autoComplete="off" />
        <div>
          <Button type="submit" variant="destructive" disabled={busy}>
            Decline
          </Button>
        </div>
        <Status state={declined} />
      </form>
    </div>
  );
}

/** Withdraw an approval. Before sending, nothing goes to the carrier; after, Tidemark tells the carrier by hand. */
export function WithdrawForm({ packageId, sha }: { packageId: string; sha: string }) {
  const [state, withdraw, pending] = useActionState(withdrawDispute, initial);
  return (
    <form action={withdraw} className="box box-body stack dispute-box">
      <Hidden packageId={packageId} sha={sha} />
      <p className="lede">Withdrawing stops Tidemark from sending this email.</p>
      <div>
        <Button type="submit" variant="secondary" disabled={pending}>
          Withdraw approval
        </Button>
      </div>
      <Status state={state} />
    </form>
  );
}
