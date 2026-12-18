import { readRepresentation, storedFileOf } from "../../../../../../dispute-representation";
import { openRepresentationFile } from "../../../../../../dispute-representation-s3";
import { uploadConfig, webS3 } from "../../../../../../intake/aws";
import { withReviewDb } from "../../../../../../review-data";
import { isSessionRequired, requireSession } from "../../../../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRIVATE = { "cache-control": "private, no-store" };

/** Streams a stored authorization or carrier confirmation at the version its row pins. Staff only. */
export async function GET(_request: Request, context: { params: Promise<{ customerId: string; kind: string; id: string }> }): Promise<Response> {
  try {
    await requireSession({ path: "/api/representation-files/file", kind: "route" });
  } catch (error) {
    if (isSessionRequired(error)) return new Response(null, { status: 401, headers: PRIVATE });
    throw error;
  }
  const { customerId, kind, id } = await context.params;
  const config = uploadConfig();
  if (config === null) return new Response(null, { status: 404, headers: PRIVATE });
  const view = await withReviewDb((sql) => readRepresentation(sql, customerId));
  const file = view === null || view === undefined ? null : storedFileOf(view, kind, id);
  if (file === null) return new Response(null, { status: 404, headers: PRIVATE });
  const stream = await openRepresentationFile(webS3(), config.bucket, file.key, file.versionId);
  if (stream === null) return new Response(null, { status: 404, headers: PRIVATE });
  return new Response(stream, {
    status: 200,
    headers: { ...PRIVATE, "content-type": file.contentType, "content-disposition": "inline", "x-content-type-options": "nosniff" },
  });
}
