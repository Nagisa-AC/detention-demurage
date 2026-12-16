import { finalizeSample } from "../../../../sample-audit";
import { sampleDeps } from "../../../../sample-routes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return finalizeSample(request, sampleDeps());
}
