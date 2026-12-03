import { requireAccount } from "../../../../auth/session";
import { loadReport } from "../../../../reports";
import { MissingReport, PageError, ReportDetailView } from "../../../../views";

export default async function ReportPage({ params }: { params: Promise<{ reportNumber: string }> }) {
  const account = await requireAccount();
  const reportNumber = decodeURIComponent((await params).reportNumber);
  try {
    const report = await loadReport(account.customer, reportNumber);
    if (report === null) return <MissingReport />;
    return <ReportDetailView report={report} />;
  } catch {
    return <PageError />;
  }
}
