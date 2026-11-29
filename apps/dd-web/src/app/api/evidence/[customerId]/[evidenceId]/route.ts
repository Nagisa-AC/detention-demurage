import { openEvidenceDownload } from "../../../../../evidence-download";
import { isSessionRequired, requireSession } from "../../../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRIVATE = { "cache-control": "private, no-store" };

export async function GET(
  _request: Request,
  context: { params: Promise<{ customerId: string; evidenceId: string }> },
): Promise<Response> {
  try {
    await requireSession({ path: "/api/evidence/file", kind: "route" });
  } catch (error) {
    if (isSessionRequired(error)) return new Response(null, { status: 401, headers: PRIVATE });
    throw error;
  }
  const { customerId, evidenceId } = await context.params;
  const file = await openEvidenceDownload(customerId, evidenceId);
  if (file === null) return new Response(null, { status: 404, headers: PRIVATE });
  return new Response(file.stream, {
    status: 200,
    headers: {
      ...PRIVATE,
      "content-type": file.contentType,
      "content-disposition": "inline",
      "x-content-type-options": "nosniff",
    },
  });
}
