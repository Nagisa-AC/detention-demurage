import { cookies } from "next/headers";
import { resolvePortalRequest } from "portal";
import { portalUploadStore } from "portal/upload-store";
import { ID_COOKIE } from "../../../../auth/cookies";
import { confirmUpload } from "../../../../uploads";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return confirmUpload(request, {
    account: async () => resolvePortalRequest((await cookies()).get(ID_COOKIE)?.value ?? null),
    store: portalUploadStore,
  });
}
