import { json, readBody } from "../../../../../../../intake/http";
import { isUuid } from "../../../../../../../intake/limits";
import { withReviewDb } from "../../../../../../../review-data";
import { recordReviewTime } from "../../../../../../../review-time";
import { isSessionRequired, requireSession } from "../../../../../../../session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * One review-timer heartbeat: { visit, seq, seconds }. A retry sends the same seq and gets the stored answer. The reviewer comes from the session only.
 * The customer comes from the path, and record_review_time refuses an invoice of any other customer.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ customerId: string; invoiceId: string }> },
): Promise<Response> {
  let sub: string | null;
  let name: string;
  try {
    const session = await requireSession({ path: "/api/review/time", kind: "route" });
    sub = session.sub;
    name = session.name;
  } catch (error) {
    if (isSessionRequired(error)) return new Response(null, { status: 401, headers: { "cache-control": "no-store" } });
    throw error;
  }
  if (sub === null) return json(401, { error: "Sign in again to review invoices." });
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
    return json(415, { error: "The request is not valid." });
  }
  const { customerId, invoiceId } = await context.params;
  const body = await readBody(request);
  const beat = body.ok ? readBeat(body.value) : null;
  if (beat === null || !isUuid(customerId) || !isUuid(invoiceId)) return json(400, { error: "The request is not valid." });
  const result = await withReviewDb((sql) =>
    recordReviewTime(sql, { customerId, invoiceId, reviewer: { sub, name }, visitId: beat.visit, seq: beat.seq, seconds: beat.seconds }),
  );
  if (result === null) return json(503, { error: "The database is not configured." });
  if (!result.ok) return json(result.message === "That invoice was not found." ? 404 : 422, { error: result.message });
  return json(200, { stored: result.stored });
}

function readBeat(value: unknown): { visit: string; seq: number; seconds: number } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { visit, seq, seconds } = value as Record<string, unknown>;
  if (typeof visit !== "string" || !isUuid(visit)) return null;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || seq > 2_147_483_647) return null;
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 60) return null;
  return { visit, seq, seconds };
}
