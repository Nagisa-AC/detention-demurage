import { cookies } from "next/headers";
import { resolvePortalRequest } from "portal";
import { portalReportStore } from "portal/report-store";
import { ID_COOKIE } from "../../../../auth/cookies";
import { downloadReport } from "../../../../reports";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** PDF and CSV both come through here: GET /api/reports/<number>?format=pdf|csv. */
export async function GET(request: Request, context: { params: Promise<{ reportNumber: string }> }): Promise<Response> {
  const { reportNumber } = await context.params;
  return downloadReport(request.url, reportNumber, {
    account: async () => resolvePortalRequest((await cookies()).get(ID_COOKIE)?.value ?? null),
    store: portalReportStore,
  });
}
