import { sampleReportStore, withSampleReportDb } from "portal/sample-report";
import { openSampleReport } from "../../../sample-report";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The private sample report link. Public: no cookie or session is read (see isPublicPath). */
export async function POST(request: Request): Promise<Response> {
  return openSampleReport(request, { env: process.env, db: withSampleReportDb, store: sampleReportStore });
}
