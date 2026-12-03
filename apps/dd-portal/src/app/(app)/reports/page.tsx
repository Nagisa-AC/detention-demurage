import { requireAccount } from "../../../auth/session";
import { loadReports } from "../../../reports";
import { ReportListView } from "../../../views";

export default async function ReportsPage() {
  const account = await requireAccount();
  try {
    const rows = await loadReports(account.customer);
    return <ReportListView rows={rows} />;
  } catch {
    return <p>Something went wrong. Please try again.</p>;
  }
}
