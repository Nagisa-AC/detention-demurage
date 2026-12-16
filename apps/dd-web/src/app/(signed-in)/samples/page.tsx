import { withReviewDb } from "../../../review-data";
import { readPurgeDeadline, readSampleList } from "../../../samples";
import { requireSession } from "../../../session";
import { shellFrame } from "../../../shell-frame";
import { StaffFrame } from "../../../staff-frame";
import { SamplesView } from "./samples-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function SamplesPage({ searchParams }: { searchParams: Promise<{ show?: string | string[] }> }) {
  const session = await requireSession({ path: "/samples" });
  const frame = await shellFrame();
  const { show } = await searchParams;
  const data = await withReviewDb(async (sql) => ({ rows: await readSampleList(sql), purge: await readPurgeDeadline(sql) }));
  return (
    <StaffFrame session={session} active="samples" theme={frame.theme} waiting={frame.waiting}>
      <SamplesView rows={data?.rows ?? []} all={show === "all"} purgeDeadline={data?.purge ?? null} />
    </StaffFrame>
  );
}
