import { requireAccount } from "../../../auth/session";
import { loadReports } from "../../../reports";
import { ReportListView, PageError } from "../../../views";

export default async function ReportsPage() {
  const account = await requireAccount();
  try {
    const rows = await loadReports(account.customer);
    return <ReportListView rows={rows} />;
  } catch {
    return <PageError />;
  }
}
