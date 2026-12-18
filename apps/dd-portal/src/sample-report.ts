import type { SampleReportDb, SampleReportStore } from "portal/sample-report";
import { clientAddress, hashToken, ipHash } from "./sample-audit";

type Env = Record<string, string | undefined>;

/** The one answer for every refused link, whatever the reason: unknown, revoked, replaced, expired or converted. */
export const SAMPLE_REPORT_REFUSED = "This link has expired or was replaced. Ask us for a new one.";
export const SAMPLE_REPORT_LIMITED = "Too many tries. Wait an hour and try again.";
export const SAMPLE_REPORT_UNAVAILABLE = "The report cannot be opened right now. Try again later.";

/** Never cached, never indexed, never sent as a Referer. */
export const SAMPLE_REPORT_HEADERS = {
  "cache-control": "private, no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
} as const;

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** {"token":"<43 characters>"} and a little room. Anything bigger is refused before it is read. */
const BODY_MAX_BYTES = 256;

export type SampleReportDeps = {
  env: Env;
  db: <T>(run: (db: SampleReportDb) => Promise<T>) => Promise<T>;
  store(): SampleReportStore | null;
  /** One outcome word per request. Never the token, the body, the address or the key. */
  log?: (message: string) => void;
};

/**
 * POST /api/sample-report with { token }. The token travels in the URL fragment, which browsers never send, and
 * the page posts it here in the body. Only its sha256 reaches the database. The PDF is streamed through this route,
 * never a presigned URL, so nothing outlives a revoke. No cookie or session is read.
 */
export async function openSampleReport(request: Request, deps: SampleReportDeps): Promise<Response> {
  const log = deps.log ?? ((message: string) => console.info(message));
  const token = await readToken(request);
  if (token === null) {
    log("sample report: refused");
    return refuse(404, SAMPLE_REPORT_REFUSED);
  }
  const address = clientAddress(request.headers, deps.env);
  const hashed = address === null ? null : ipHash(address, deps.env);
  const store = deps.store();
  if (hashed === null || store === null) {
    // No salt, no trusted address or no bucket: fail closed, before the database is asked.
    log("sample report: unavailable");
    return refuse(503, SAMPLE_REPORT_UNAVAILABLE);
  }
  const opened = await deps.db((db) => db.open(hashToken(token), hashed));
  if (opened.outcome === "limited") {
    log("sample report: limited");
    return refuse(429, SAMPLE_REPORT_LIMITED);
  }
  if (opened.outcome !== "opened") {
    log("sample report: refused");
    return refuse(404, SAMPLE_REPORT_REFUSED);
  }
  const body = await store.get(opened.key);
  if (body === null) {
    // The file is gone (lifecycle) although the link is live: the same answer as any refusal.
    log("sample report: missing");
    return refuse(404, SAMPLE_REPORT_REFUSED);
  }
  log("sample report: opened");
  return new Response(body, {
    status: 200,
    headers: {
      ...SAMPLE_REPORT_HEADERS,
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="${opened.reportNumber}.pdf"`,
      "x-content-type-options": "nosniff",
      "x-report-company": encodeURIComponent(opened.company),
    },
  });
}

async function readToken(request: Request): Promise<string | null> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(length) || length > BODY_MAX_BYTES) return null;
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (text.length > BODY_MAX_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || !("token" in parsed)) return null;
    const token = (parsed as { token: unknown }).token;
    return typeof token === "string" && TOKEN.test(token) ? token : null;
  } catch {
    return null;
  }
}

function refuse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { ...SAMPLE_REPORT_HEADERS, "content-type": "application/json; charset=utf-8" },
  });
}
