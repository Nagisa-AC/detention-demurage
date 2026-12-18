import { notFound } from "next/navigation";
import { readDraftPreview } from "../../../../../../dispute-draft-preview";
import { withReviewDb } from "../../../../../../review-data";
import { requireSession } from "../../../../../../session";
import { readCustomerSettings } from "../../../../../../settings";
import { shellFrame } from "../../../../../../shell-frame";
import { StaffFrame } from "../../../../../../staff-frame";
import { DisputeDraftPreviewView } from "../../../dispute-draft-preview-view";
import { ExpiredSample, expiredSample } from "../../../../expired-sample";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Reads only. Opening or refreshing this page never writes a draft or an event. */
export default async function DisputeDraftPreviewPage({ params }: { params: Promise<{ customerId: string; invoiceId: string }> }) {
  const session = await requireSession({ path: "/customers/dispute-drafts" });
  const { customerId, invoiceId } = await params;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const customer = (await readCustomerSettings()).find((item) => item.id === customerId);
  if (customer === undefined) notFound();
  const preview = await withReviewDb((sql) => readDraftPreview(sql, customer.id, invoiceId));
  if (preview === null) notFound();
  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <DisputeDraftPreviewView customerName={customer.displayName} preview={preview} />
    </StaffFrame>
  );
}
