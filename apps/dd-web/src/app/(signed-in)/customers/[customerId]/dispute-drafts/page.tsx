import { notFound } from "next/navigation";
import { draftStates } from "../../../../../dispute-drafts";
import { withReviewDb } from "../../../../../review-data";
import { readSentDisputes } from "../../../../../sent-disputes";
import { requireSession } from "../../../../../session";
import { readCustomerSettings } from "../../../../../settings";
import { shellFrame } from "../../../../../shell-frame";
import { StaffFrame } from "../../../../../staff-frame";
import { DisputeDraftsView } from "../../dispute-drafts-view";
import { ExpiredSample, expiredSample } from "../../../expired-sample";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Reads only. Opening this page never writes a draft or an event. */
export default async function DisputeDraftsPage({ params }: { params: Promise<{ customerId: string }> }) {
  const session = await requireSession({ path: "/customers/dispute-drafts" });
  const { customerId } = await params;
  const frame = await shellFrame();
  if (await expiredSample({ customerId })) return <ExpiredSample session={session} frame={frame} />;
  const customer = (await readCustomerSettings()).find((item) => item.id === customerId);
  if (customer === undefined) notFound();
  const read = await withReviewDb(async (sql) => ({ rows: await draftStates(sql, customer.id), sent: await readSentDisputes(sql, { customerId: customer.id, search: "" }) }));
  if (read === null) notFound();
  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <DisputeDraftsView customerId={customer.id} customerName={customer.displayName} rows={read.rows} sent={read.sent} />
    </StaffFrame>
  );
}
