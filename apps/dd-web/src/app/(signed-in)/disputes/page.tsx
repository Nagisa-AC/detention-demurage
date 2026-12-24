import { readDisputeLists } from "../../../dispute-correspondence";
import { withReviewDb } from "../../../review-data";
import { requireSession } from "../../../session";
import { shellFrame } from "../../../shell-frame";
import { StaffFrame } from "../../../staff-frame";
import { DisputesView } from "./disputes-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function DisputesPage() {
  const session = await requireSession({ path: "/disputes" });
  const frame = await shellFrame();
  const lists = await withReviewDb(readDisputeLists);
  return (
    <StaffFrame session={session} active="disputes" theme={frame.theme} waiting={frame.waiting}>
      <DisputesView lists={lists ?? { followUps: [], uncertain: [], notices: [], authorizations: [] }} />
    </StaffFrame>
  );
}
