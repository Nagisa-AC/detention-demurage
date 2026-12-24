import { notFound } from "next/navigation";
import { withReviewDb } from "../../../../review-data";
import { readSampleReads } from "../../../../sample-reads";
import { requireSession } from "../../../../session";
import { shellFrame } from "../../../../shell-frame";
import { StaffFrame } from "../../../../staff-frame";
import { SampleDetailView } from "../samples-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function SamplePage({ params }: { params: Promise<{ submissionId: string }> }) {
  const session = await requireSession({ path: "/samples/sample" });
  const { submissionId } = await params;
  const frame = await shellFrame();
  const detail = await withReviewDb((sql) => readSampleReads(sql, submissionId));
  if (detail === null || detail === undefined) notFound();
  return (
    <StaffFrame session={session} active="samples" theme={frame.theme} waiting={frame.waiting}>
      <SampleDetailView detail={detail} />
    </StaffFrame>
  );
}
