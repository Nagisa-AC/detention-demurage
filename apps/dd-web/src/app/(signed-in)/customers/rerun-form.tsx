"use client";

import { useFormStatus } from "react-dom";
import { Button } from "ui";
import { rerunChecks } from "./rerun-checks";

export function RerunForm({ customerId }: { customerId: string }) {
  return (
    <form action={rerunChecks}>
      <input type="hidden" name="customerId" value={customerId} />
      <RerunButton />
    </form>
  );
}

function RerunButton() {
  const { pending } = useFormStatus();
  return (
    <Button id="run-checks" variant="secondary" type="submit" disabled={pending} aria-busy={pending}>
      {pending ? "Running…" : "Run checks"}
    </Button>
  );
}
