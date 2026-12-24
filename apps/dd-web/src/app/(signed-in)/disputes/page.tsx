import { readDisputeLists } from "../../../dispute-correspondence";
import { withReviewDb } from "../../../review-data";
import { readSentDisputes } from "../../../sent-disputes";
import { requireSession } from "../../../session";
import { shellFrame } from "../../../shell-frame";
import { StaffFrame } from "../../../staff-frame";
import { DisputesView } from "./disputes-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function DisputesPage() {
  const session = await requireSession({ path: "/disputes" });
  const frame = await shellFrame();
  const read = await withReviewDb(async (sql) => ({ lists: await readDisputeLists(sql), sent: await readSentDisputes(sql, { customerId: null, search: "" }) }));
  return (
    <StaffFrame session={session} active="disputes" theme={frame.theme} waiting={frame.waiting}>
      <DisputesView lists={read?.lists ?? { followUps: [], uncertain: [], notices: [], authorizations: [] }} sent={read?.sent ?? { total: 0, rows: [] }} />
    </StaffFrame>
  );
}
