import { withPortalDisputes } from "portal";
import { requireAccount } from "../../../auth/session";
import { DisputeListView } from "../../../dispute-view";
import { PageError } from "../../../views";

export const dynamic = "force-dynamic";

export default async function DisputesPage() {
  const account = await requireAccount();
  try {
    const list = await withPortalDisputes(account, (disputes) => disputes.list());
    return <DisputeListView list={list} />;
  } catch {
    return <PageError />;
  }
}
