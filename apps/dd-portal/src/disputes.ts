import { createHash } from "node:crypto";
import { withPortalDisputes, type PortalAccount } from "portal";
import type { PortalDisputeStore } from "portal/dispute-store";

/**
 * Dispute package pages and the attachment preview (D3a-2, docs/d3-dispute-sending.md 3.5). The customer comes from
 * the verified session; the database answers only an active approver of that customer.
 */

const PRIVATE = { "cache-control": "private, no-store" };
const FILENAME = /^[A-Za-z0-9._ -]{1,120}\.pdf$/;

export type PreviewDeps = {
  account(): Promise<PortalAccount | null>;
  store(): PortalDisputeStore | null;
  /** Where a hash mismatch is reported for staff. Ids only, never the customer's data. */
  log?: (message: string) => void;
};

/**
 * GET /disputes/<package>/files/<attachment>. 401 signed out; 404 for anything this user may not see, the same as
 * an id that does not exist. The bytes come from the exact pinned version; a size mismatch is refused. The SHA-256
 * is checked while streaming: bytes already sent cannot be taken back, so a mismatch is logged for staff (the hash
 * that matters is checked when the package is made and again before sending).
 */
export async function previewAttachment(packageId: string, attachmentId: string, deps: PreviewDeps): Promise<Response> {
  const account = await deps.account();
  if (account === null) return new Response(null, { status: 401, headers: PRIVATE });
  const store = deps.store();
  if (store === null) return new Response(null, { status: 404, headers: PRIVATE });
  let copy;
  try {
    copy = await withPortalDisputes(account, (disputes) => disputes.attachment(packageId, attachmentId));
  } catch {
    return new Response(null, { status: 500, headers: PRIVATE });
  }
  if (copy === null) return new Response(null, { status: 404, headers: PRIVATE });
  let object;
  try {
    object = await store.getVersion(copy.key, copy.versionId);
  } catch {
    return new Response(null, { status: 500, headers: PRIVATE });
  }
  if (object === null || object.contentLength !== copy.bytes) {
    if (object !== null) await object.body.cancel().catch(() => undefined);
    return new Response(null, { status: 404, headers: PRIVATE });
  }
  const log = deps.log ?? ((message: string) => console.error(message));
  const hash = createHash("sha256");
  const expected = copy.sha256;
  const checked = object.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        hash.update(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        if (hash.digest("hex") !== expected) log(`dispute attachment hash mismatch: package ${packageId} attachment ${attachmentId}`);
      },
    }),
  );
  const filename = FILENAME.test(copy.filename) ? copy.filename : "attachment.pdf";
  return new Response(checked, {
    status: 200,
    headers: {
      ...PRIVATE,
      "content-type": "application/pdf",
      "content-length": String(copy.bytes),
      "content-disposition": `inline; filename="${filename}"`,
      "x-content-type-options": "nosniff",
    },
  });
}

export const PACKAGE_STATE_LABELS: Readonly<Record<string, string>> = {
  awaiting_approval: "Waiting for your approval",
  approved: "Approved",
  on_hold: "On hold",
  expired: "Expired",
  lapsed: "No longer current",
  changes_requested: "Changes requested",
  declined: "Declined",
  withdrawn: "Withdrawn",
  sending: "Being sent",
  // The customer sees an uncertain send as still being sent: staff confirm it from the audits@ copy.
  outcome_unknown: "Being sent",
  submitted: "Sent to the carrier",
};

export const ROLE_LABELS: Readonly<Record<string, string>> = { invoice: "Invoice", related_invoice: "Related invoice", authorization: "Your authorization" };

export function attachmentHref(packageId: string, attachmentId: string): string {
  return `/disputes/${packageId}/files/${attachmentId}`;
}
