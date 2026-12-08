import { requireAccount } from "../../auth/session";
import { loadOverview } from "../../model";
import { OverviewView } from "../../overview-view";
import { PageError } from "../../views";

export default async function HomePage() {
  const account = await requireAccount();
  try {
    const model = await loadOverview(account);
    return <OverviewView model={model} />;
  } catch {
    return <PageError />;
  }
}
