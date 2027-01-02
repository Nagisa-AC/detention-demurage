import { requireAccount } from "../../auth/session";
import { loadOverview } from "../../model";
import { OverviewView } from "../../overview-view";
import { easternYear } from "../../records";
import { LoadError } from "../../state-views";

/** The hour in Eastern time, for the greeting the server sends. The browser corrects it to the reader's clock. */
function easternHour(): number {
  const hour = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(new Date());
  return Number(hour);
}

export default async function HomePage() {
  const account = await requireAccount();
  try {
    const model = await loadOverview(account);
    return <OverviewView model={model} hour={easternHour()} year={easternYear()} />;
  } catch {
    return <LoadError retry="/" />;
  }
}
