import { Notice } from "ui";
import type { ReadStatus } from "../../../../read-status";
import { COULD_NOT_BE_READ } from "../../reads/read-text";
import { ReadFailureDetail } from "../../reads/read-failure";

/** A file that is not waiting for manual entry, and why. A null status means it already has an invoice. */
export function ManualClosed({ fileName, status }: { fileName: string | null; status: ReadStatus | null }) {
  const name = fileName ?? "Scanned file";
  const back = <a href="/review">Back to the review queue</a>;
  if (status?.kind === "failed") {
    return (
      <Notice tone="error" title={`${name}: ${COULD_NOT_BE_READ.toLowerCase()}`}>
        <ReadFailureDetail failure={status.failure} />
        {back}
      </Notice>
    );
  }
  return (
    <Notice tone="info" title={name}>
      This file is not waiting for manual entry.{" "}
      {status === null
        ? "It already has an invoice."
        : status.kind === "reading"
          ? "It is still being read."
          : "Its page records are not complete, so it can't be typed here."}{" "}
      {back}
    </Notice>
  );
}
