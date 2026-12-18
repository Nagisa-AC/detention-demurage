import { cookies } from "next/headers";
import { resolvePortalRequest } from "portal";
import { portalDisputeStore } from "portal/dispute-store";
import { ID_COOKIE } from "../../../../../../auth/cookies";
import { previewAttachment } from "../../../../../../disputes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ packageId: string; attachmentId: string }> }): Promise<Response> {
  const { packageId, attachmentId } = await context.params;
  return previewAttachment(packageId, attachmentId, {
    account: async () => resolvePortalRequest((await cookies()).get(ID_COOKIE)?.value ?? null),
    store: portalDisputeStore,
  });
}
