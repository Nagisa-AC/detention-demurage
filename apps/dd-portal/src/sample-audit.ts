import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { SampleDb, SampleEmailKind, SampleKey, SampleResult } from "portal/sample-db";
import {
  SAMPLE_BODY_MAX_BYTES,
  SAMPLE_COMPANY_MAX,
  SAMPLE_EMAIL_MAX,
  SAMPLE_MAX_BYTES,
  SAMPLE_MAX_FILES,
  SAMPLE_MAX_TOTAL_BYTES,
  SAMPLE_MIN_BYTES,
  SAMPLE_NAME_MAX,
} from "portal/sample-limits";
import { isPlaceholderAddress } from "dd-core/placeholder-address";
import { confirmationMessage, isAddress, notificationMessage, type SampleMailer } from "portal/sample-mail";
import { isSampleId, sampleIncomingKey, sampleKeptKey, type SampleStore } from "portal/sample-store";
import { fileProblem } from "./upload-batch";
import { cleanName, startsWithPdf } from "./uploads";
import { SAMPLE_REFUSED, SAMPLE_STATEMENT, SAMPLE_TRAP_FIELD, sampleFileMessage } from "./sample-text";

const PRIVATE = { "cache-control": "private, no-store" };
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

type Env = Record<string, string | undefined>;

export type SampleDeps = {
  env: Env;
  db: <T>(run: (db: SampleDb) => Promise<T>) => Promise<T>;
  store(): SampleStore | null;
  mailer(): SampleMailer | null;
  /** Where failures are noted. It gets a fixed sentence and the submission id, never a token or contact details. */
  log?: (message: string) => void;
  newToken?: () => string;
};

/**
 * True when this deployment takes sample audits: the switch is on, and a production deployment also needs
 * the final confidentiality wording and SITE_URL, because the privacy policy link beside the checkbox is
 * built from it. Off, the page says so and every route answers 503 before reading anything.
 */
export function sampleIntakeOpen(env: Env, statementFinal: boolean = SAMPLE_STATEMENT.final): boolean {
  if (env.SAMPLE_AUDIT_INTAKE !== "on") return false;
  if (env.VERCEL_ENV === "production" && (!statementFinal || sampleLinks(env).privacy === null)) return false;
  return true;
}

/**
 * The client address, from a header the client cannot set.
 * On Vercel that is x-vercel-forwarded-for: Vercel writes it itself, overwrites anything the client sent, and
 * it stays right even when another proxy in front rewrites x-forwarded-for
 * (https://vercel.com/docs/headers/request-headers). x-forwarded-for from the request is never read.
 * Off Vercel there is no such header: a development server uses one fixed address, anything else gets null.
 */
export function clientAddress(headers: Headers, env: Env): string | null {
  if (env.VERCEL === "1") {
    const first = (headers.get("x-vercel-forwarded-for") ?? "").split(",")[0]?.trim() ?? "";
    return /^[0-9a-fA-F:.]{3,45}$/.test(first) ? first.toLowerCase() : null;
  }
  return env.NODE_ENV === "development" ? "127.0.0.1" : null;
}

export type SampleLinks = { site: string | null; privacy: string | null; handling: string | null; book: string | null; email: string | null };

/**
 * Where the public page points: the marketing site (SITE_URL), its privacy policy and invoice handling pages, the booking link
 * (BOOK_CALL_URL) and the audits address (SAMPLE_AUDIT_FROM). Each is null unless it is a plain https URL
 * or a plain, real address, so nothing odd from the environment becomes a link. The sign-in page's "Contact us" uses the address too.
 */
export function sampleLinks(env: Env): SampleLinks {
  const site = httpsUrl(env.SITE_URL);
  return {
    site,
    privacy: site === null ? null : new URL("/privacy", site).toString(),
    handling: site === null ? null : new URL("/invoice-handling", site).toString(),
    book: httpsUrl(env.BOOK_CALL_URL),
    // A reserved placeholder address (an .example or .test domain) is never shown as a contact address.
    email: isAddress(env.SAMPLE_AUDIT_FROM) && !isPlaceholderAddress(env.SAMPLE_AUDIT_FROM) ? env.SAMPLE_AUDIT_FROM : null,
  };
}

function httpsUrl(value: string | undefined): string | null {
  if (value === undefined || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && url.username === "" && url.password === "" ? url.toString() : null;
}

/** HMAC-SHA256 of the address with the secret salt. Null without a salt of at least 32 characters: fail closed. */
export function ipHash(address: string, env: Env): string | null {
  const salt = env.SAMPLE_AUDIT_IP_SALT;
  if (salt === undefined || salt.length < 32) return null;
  return createHmac("sha256", salt).update(address).digest("hex");
}

/** SAMPLE_AUDIT_DAILY_LIMIT: all submissions in a rolling 24 hours. 30 unless set to a whole number from 1 to 1000. */
export function dailyLimit(env: Env): number {
  const raw = env.SAMPLE_AUDIT_DAILY_LIMIT;
  if (raw !== undefined && /^[0-9]{1,4}$/.test(raw)) {
    const value = Number(raw);
    if (value >= 1 && value <= 1000) return value;
  }
  return 30;
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * POST /api/sample-audit with { email, name, company, statement, files: [{ name, size, type }], website }.
 * Opens a submission and returns its id, its token and the server's file ids. Nothing is signed yet.
 * The token is returned once and only its sha256 is stored. Rate limits are checked inside portal_sample_open.
 */
export async function openSample(request: Request, deps: SampleDeps): Promise<Response> {
  if (!sampleIntakeOpen(deps.env)) return reply(503, { error: SAMPLE_REFUSED.unavailable });
  const body = await readBody(request);
  if (body === null) return reply(400, { error: SAMPLE_REFUSED.invalid });
  const files = readFiles(field(body, "files"));
  if (files === null) return reply(400, { error: SAMPLE_REFUSED.noFiles });
  if (files.length > SAMPLE_MAX_FILES) return reply(400, { error: SAMPLE_REFUSED.tooMany });

  const newToken = deps.newToken ?? (() => randomBytes(32).toString("base64url"));
  const trap = field(body, SAMPLE_TRAP_FIELD);
  if (typeof trap === "string" && trap.trim() !== "") {
    // A bot filled the hidden field. Answer like a success, with ids that match nothing. No row, no S3, no email.
    return reply(200, { submissionId: randomUUID(), token: newToken(), files: files.map((file) => ({ id: randomUUID(), name: file.name })) });
  }

  const email = text(field(body, "email"), SAMPLE_EMAIL_MAX)?.toLowerCase() ?? null;
  const name = text(field(body, "name"), SAMPLE_NAME_MAX);
  const company = text(field(body, "company"), SAMPLE_COMPANY_MAX);
  if (email === null || name === null || company === null) return reply(400, { error: SAMPLE_REFUSED.fields });
  if (!isAddress(email)) return reply(400, { error: SAMPLE_REFUSED.email });
  if (field(body, "statement") !== SAMPLE_STATEMENT.version) return reply(400, { error: SAMPLE_REFUSED.statement });
  if (files.some((file) => fileProblem(file) !== null)) return reply(400, { error: SAMPLE_REFUSED.badFile });
  if (files.reduce((sum, file) => sum + file.size, 0) > SAMPLE_MAX_TOTAL_BYTES) return reply(400, { error: SAMPLE_REFUSED.tooBig });

  const address = clientAddress(request.headers, deps.env);
  const hashed = address === null ? null : ipHash(address, deps.env);
  if (hashed === null || deps.store() === null) return reply(503, { error: SAMPLE_REFUSED.unavailable });

  const token = newToken();
  const opened = await deps.db((db) =>
    db.open({
      tokenHash: hashToken(token),
      email,
      name,
      company,
      ipHash: hashed,
      statementVersion: SAMPLE_STATEMENT.version,
      files: files.map((file) => ({ name: file.name, size: file.size })),
      dailyLimit: dailyLimit(deps.env),
    }),
  );
  if (opened.outcome !== "opened") return reply(429, { error: SAMPLE_REFUSED.limited });
  return reply(200, { submissionId: opened.submissionId, token, files: opened.files.map((file) => ({ id: file.id, name: file.name })) });
}

/**
 * POST /api/sample-audit/sign with { submissionId, token, fileId }. Signs one S3 POST for one file, just
 * before the browser sends it. The database counts the signature first (at most 3 per file) and refuses
 * once finalization has started. The key is built here from database ids, and the POST is capped at the
 * size declared for that file.
 */
export async function signSample(request: Request, deps: SampleDeps): Promise<Response> {
  if (!sampleIntakeOpen(deps.env)) return reply(503, { error: SAMPLE_REFUSED.unavailable });
  const body = await readBody(request);
  const key = readKey(body);
  const fileId = field(body, "fileId");
  if (key === null || !isSampleId(fileId)) return reply(400, { error: SAMPLE_REFUSED.invalid });
  const store = deps.store();
  if (store === null) return reply(503, { error: SAMPLE_REFUSED.unavailable });
  const signed = await deps.db((db) => db.sign(key, fileId));
  if (signed.outcome !== "ok") {
    if (signed.outcome === "closed") return reply(409, { error: SAMPLE_REFUSED.closed });
    if (signed.outcome === "limit") return reply(429, { error: SAMPLE_REFUSED.signLimit });
    return reply(404, { error: SAMPLE_REFUSED.notFound });
  }
  const post = await store.sign(sampleIncomingKey(key.submissionId, fileId), Math.min(signed.declaredSize, SAMPLE_MAX_BYTES));
  return reply(200, { post });
}

/**
 * POST /api/sample-audit/finalize with { submissionId, token }. Checks every file and ends the submission.
 *
 * One caller holds the finalize lease. For each file without a result it reads the current version at the
 * incoming key, checks that version's size and first five bytes, copies that exact version to samples/kept/
 * and records both version ids. A file that is missing, too big or not a PDF is rejected. An S3 failure of
 * any other kind is not a verdict: the lease is released and the answer is 503, so the browser tries again
 * and only the files still without a result are checked. That includes every 403: S3 answers a missing key
 * with 404 here, so a 403 means a policy or credential problem and never "the file did not arrive".
 * Each copy goes to its own new key under samples/kept/ and is refused if the key exists, so a request that
 * lost its lease cannot change the copy a row names. Its copy is left unnamed and expires with the prefix.
 *
 * What the token does, by state (id and token must both match, or 404):
 *   open, under 1 hour old   sign 200            finalize checks the files
 *   open, over 1 hour old    sign 409 closed     finalize 410
 *   finalizing               sign 409 closed     finalize 409 busy (retry: true) while another request holds
 *                                                a lease under 2 minutes old, otherwise it takes over
 *   received or rejected     sign 409 closed     finalize 200 with the stored result, nothing checked again
 *   24 hours after opening   sign 409 closed     finalize 410. The token does nothing more.
 * Calling again after the end returns the stored result. Each email is claimed in the database first, so it
 * is sent at most once however many calls arrive.
 */
export async function finalizeSample(request: Request, deps: SampleDeps): Promise<Response> {
  if (!sampleIntakeOpen(deps.env)) return reply(503, { error: SAMPLE_REFUSED.unavailable });
  const key = readKey(await readBody(request));
  if (key === null) return reply(400, { error: SAMPLE_REFUSED.invalid });
  const store = deps.store();
  if (store === null) return reply(503, { error: SAMPLE_REFUSED.unavailable });
  const log = deps.log ?? ((message: string) => console.error(message));

  return deps.db(async (db) => {
    const claim = await db.claimFinalize(key);
    if (claim.outcome === "unknown") return reply(404, { error: SAMPLE_REFUSED.notFound });
    if (claim.outcome === "expired") return reply(410, { error: SAMPLE_REFUSED.expired });
    if (claim.outcome === "busy") return reply(409, { error: SAMPLE_REFUSED.busy, retry: true });
    if (claim.outcome === "claimed") {
      try {
        for (const file of await db.uncheckedFiles(key, claim.lease)) {
          const check = await checkFile(store, key.submissionId, file);
          if (!(await db.recordFile(key, claim.lease, file.fileId, check))) {
            // The lease went to another request, which carries on from here.
            return reply(409, { error: SAMPLE_REFUSED.busy, retry: true });
          }
        }
      } catch {
        log(`Sample audit ${key.submissionId}: a file check could not finish. Nothing was recorded for it.`);
        await db.releaseFinalize(key, claim.lease).catch(() => undefined);
        return reply(503, { error: SAMPLE_REFUSED.retry, retry: true });
      }
      const status = await db.finish(key, claim.lease, deps.env.SAMPLE_AUDIT_CONFIRM_EMAILS === "on");
      if (status === null) return reply(409, { error: SAMPLE_REFUSED.busy, retry: true });
    }
    const result = await db.result(key);
    if (result === null) return reply(404, { error: SAMPLE_REFUSED.notFound });
    if (result.status === "received") {
      await sendEmail(db, key, "notify", deps, log);
      await sendEmail(db, key, "confirm", deps, log);
    }
    return reply(200, publicResult(result));
  });
}

async function checkFile(store: SampleStore, submissionId: string, file: { fileId: string; declaredSize: number }) {
  const from = sampleIncomingKey(submissionId, file.fileId);
  const object = await store.head(from);
  if (object === null) return { passed: false, reason: "missing", byteSize: null, incomingVersion: null } as const;
  const seen = { byteSize: clampSize(object.size), incomingVersion: object.versionId };
  if (object.size > file.declaredSize || object.size > SAMPLE_MAX_BYTES) return { passed: false, reason: "too_large", ...seen } as const;
  if (object.size < SAMPLE_MIN_BYTES) return { passed: false, reason: "malformed", ...seen } as const;
  const first = await store.firstBytes(from, object.versionId);
  if (first === null) return { passed: false, reason: "missing", ...seen } as const;
  if (!startsWithPdf(first)) return { passed: false, reason: "malformed", ...seen } as const;
  const keptAttempt = randomUUID();
  const kept = await store.keep(from, object, sampleKeptKey(submissionId, file.fileId, keptAttempt));
  return { passed: true, byteSize: object.size, incomingVersion: object.versionId, keptVersion: kept.versionId, keptAttempt } as const;
}

function clampSize(size: number): number {
  return Math.min(size, 2_147_483_647);
}

/**
 * Sends one of the two emails if it is waiting. The claim comes first, so a second request sends nothing.
 * A failure never fails the submission: it is recorded as failed and noted in the log by submission id.
 * Staff find failed notifications with `pnpm dd samples`.
 */
async function sendEmail(db: SampleDb, key: SampleKey, kind: SampleEmailKind, deps: SampleDeps, log: (message: string) => void): Promise<void> {
  try {
    if (kind === "confirm" && deps.env.SAMPLE_AUDIT_CONFIRM_EMAILS !== "on") return;
    const details = await db.claimEmail(key, kind);
    if (details === null) return;
    let sent = false;
    try {
      const mailer = deps.mailer();
      const notify = deps.env.SAMPLE_AUDIT_NOTIFY;
      if (mailer === null || (kind === "notify" && !isAddress(notify))) {
        log(`Sample audit ${key.submissionId}: the ${kind} email is not configured.`);
      } else {
        await mailer(kind === "notify" ? notificationMessage(details, notify as string) : confirmationMessage(details));
        sent = true;
      }
    } catch {
      log(`Sample audit ${key.submissionId}: the ${kind} email was not sent.`);
    }
    await db.recordEmail(key, kind, sent);
  } catch {
    log(`Sample audit ${key.submissionId}: the ${kind} email status could not be recorded.`);
  }
}

function publicResult(result: SampleResult) {
  return {
    status: result.status,
    files: result.files.map((file) => ({
      id: file.id,
      name: file.name,
      accepted: file.state === "passed",
      message: file.state === "rejected" ? sampleFileMessage(file.reason) : null,
    })),
  };
}

function readKey(body: unknown): SampleKey | null {
  const submissionId = field(body, "submissionId");
  const token = field(body, "token");
  if (!isSampleId(submissionId) || typeof token !== "string" || !TOKEN.test(token)) return null;
  return { submissionId, tokenHash: hashToken(token) };
}

function readFiles(list: unknown): { name: string; size: number; type: string }[] | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const files: { name: string; size: number; type: string }[] = [];
  for (const item of list.slice(0, SAMPLE_MAX_FILES + 1)) {
    const name = cleanName(field(item, "name"));
    const size = field(item, "size");
    const type = field(item, "type") ?? "";
    if (name === null || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof type !== "string") return null;
    files.push({ name, size, type });
  }
  return files;
}

/** A trimmed single-line value of 1 to `max` characters, or null. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const clean = Array.from(value)
    .map((char) => ((char.codePointAt(0) ?? 0) < 0x20 || char === "\u007f" ? " " : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return clean === "" || clean.length > max ? null : clean;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}

/** The JSON body, or null when it is missing, not JSON, or over 16 KB. The size is counted as it is read. */
async function readBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > SAMPLE_BODY_MAX_BYTES) return null;
  if (request.body === null) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > SAMPLE_BODY_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function reply(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: PRIVATE });
}
