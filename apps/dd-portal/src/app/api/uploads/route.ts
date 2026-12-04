import { cookies } from "next/headers";
import { resolvePortalRequest } from "portal";
import { portalUploadStore } from "portal/upload-store";
import { ID_COOKIE } from "../../../auth/cookies";
import { signUploads } from "../../../uploads";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return signUploads(request, {
    account: async () => resolvePortalRequest((await cookies()).get(ID_COOKIE)?.value ?? null),
    store: portalUploadStore,
  });
}
