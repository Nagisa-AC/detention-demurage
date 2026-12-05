import { cookies } from "next/headers";
import { resolvePortalRequest } from "portal";
import { ID_COOKIE } from "../../../../auth/cookies";
import { removeUpload } from "../../../../uploads";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return removeUpload(request, {
    account: async () => resolvePortalRequest((await cookies()).get(ID_COOKIE)?.value ?? null),
  });
}
