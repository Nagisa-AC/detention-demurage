import { withPortalDisputes } from "portal";
import { disputeAddress } from "portal/dispute-mail";
import { requireAccount } from "../../../../auth/session";
import { DisputeDetailView, MissingDispute } from "../../../../dispute-view";
import { PageError } from "../../../../views";

export const dynamic = "force-dynamic";

/** Only an active approver of this customer gets the package; anyone else sees the same page as for an unknown id. */
export default async function DisputePage({ params }: { params: Promise<{ packageId: string }> }) {
  const account = await requireAccount();
  const { packageId } = await params;
  try {
    const detail = await withPortalDisputes(account, (disputes) => disputes.get(packageId));
    return detail === null ? <MissingDispute /> : <DisputeDetailView detail={detail} replyTo={disputeAddress(process.env)} />;
  } catch {
    return <PageError />;
  }
}
