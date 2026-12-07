import { newYorkDate } from "dd-core/time-limits";
import { readCases, type CaseTab } from "../../../cases-data";
import { withReviewDb } from "../../../review-data";
import { requireSession } from "../../../session";
import { shellFrame } from "../../../shell-frame";
import { StaffFrame } from "../../../staff-frame";
import { CasesView } from "./cases-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const TABS = new Set<CaseTab>(["open", "waiting", "closed"]);

export default async function CasesPage({ searchParams }: { searchParams: Promise<{ tab?: string; case?: string }> }) {
  const session = await requireSession({ path: "/cases" });
  const frame = await shellFrame();
  const params = await searchParams;
  const tab = TABS.has(params.tab as CaseTab) ? (params.tab as CaseTab) : "open";
  const rows = (await withReviewDb((sql) => readCases(sql))) ?? [];
  return (
    <StaffFrame session={session} active="cases" theme={frame.theme} waiting={frame.waiting}>
      <CasesView rows={rows} tab={tab} selected={params.case ?? null} today={newYorkDate()} />
    </StaffFrame>
  );
}
