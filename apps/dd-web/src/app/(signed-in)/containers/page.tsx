import { readContainers } from "../../../containers-data";
import { withReviewDb } from "../../../review-data";
import { requireSession } from "../../../session";
import { shellFrame } from "../../../shell-frame";
import { StaffFrame } from "../../../staff-frame";
import { ContainersView } from "./containers-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function ContainersPage() {
  const session = await requireSession({ path: "/containers" });
  const frame = await shellFrame();
  const rows = (await withReviewDb((sql) => readContainers(sql))) ?? [];
  return (
    <StaffFrame session={session} active="containers" theme={frame.theme} waiting={frame.waiting}>
      <ContainersView rows={rows} />
    </StaffFrame>
  );
}
