import { readCorrespondenceFile } from "../../../../../dispute-correspondence";
import { openRepresentationFile } from "../../../../../dispute-representation-s3";
import { uploadConfig, webS3 } from "../../../../../intake/aws";
import { withReviewDb } from "../../../../../review-data";
import { isSessionRequired, requireSession } from "../../../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRIVATE = { "cache-control": "private, no-store" };

/** Downloads a recorded carrier email at the version its row pins. Staff only, always as a file: never shown inline. */
export async function GET(_request: Request, context: { params: Promise<{ customerId: string; id: string }> }): Promise<Response> {
  try {
    await requireSession({ path: "/api/dispute-correspondence/file", kind: "route" });
  } catch (error) {
    if (isSessionRequired(error)) return new Response(null, { status: 401, headers: PRIVATE });
    throw error;
  }
  const { customerId, id } = await context.params;
  const config = uploadConfig();
  if (config === null) return new Response(null, { status: 404, headers: PRIVATE });
  const file = (await withReviewDb((sql) => readCorrespondenceFile(sql, customerId, id))) ?? null;
  const stream = file === null ? null : await openRepresentationFile(webS3(), config.bucket, file.key, file.versionId);
  if (file === null || stream === null) return new Response(null, { status: 404, headers: PRIVATE });
  return new Response(stream, {
    status: 200,
    headers: {
      ...PRIVATE,
      "content-type": file.contentType,
      "content-disposition": `attachment; filename="correspondence-${id.toLowerCase()}.eml"`,
      "x-content-type-options": "nosniff",
    },
  });
}
