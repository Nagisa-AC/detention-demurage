import { randomUUID } from "node:crypto";
import { withPortalUploads, type PortalAccount, type PortalUploadRefusal, type PortalUploadRemoval, type PortalUploads } from "portal";
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_FILES,
  UPLOAD_MIN_BYTES,
  isUploadId,
  uploadKey,
  type PortalUploadStore,
  type SignedUploadPost,
} from "portal/upload-store";
import { fileProblem, type FileMeta } from "./upload-batch";
import { REFUSED, refusalMessage } from "./upload-messages";

const PRIVATE = { "cache-control": "private, no-store" };

export type UploadDeps = {
  account(): Promise<PortalAccount | null>;
  store(): PortalUploadStore | null;
  uploads?: <T>(account: PortalAccount, run: (uploads: PortalUploads) => Promise<T>) => Promise<T>;
  newId?: () => string;
};

export type SignedFile =
  | { name: string; ok: true; uploadId: string; post: SignedUploadPost }
  | { name: string; ok: false; message: string };

/**
 * POST /api/uploads with { files: [{ name, size }] }. Signs one S3 POST per acceptable file.
 * The key is built here from the signed-in customer and a new server id. Nothing from the browser goes into it.
 * Signed out, or a customer that cannot be resolved, gets 401 and nothing is signed.
 */
export async function signUploads(request: Request, deps: UploadDeps): Promise<Response> {
  const account = await safeAccount(deps);
  if (account === null) return reply(401, null);
  const files = readFiles(await readJson(request));
  if (files === null) return reply(400, { error: REFUSED.invalid });
  if (files.length > UPLOAD_MAX_FILES) return reply(400, { error: REFUSED.tooMany });
  const store = deps.store();
  if (store === null) return reply(503, { error: REFUSED.unavailable });
  const run = deps.uploads ?? withPortalUploads;
  if (!(await run(account, (uploads) => uploads.accepts()))) return reply(403, { error: REFUSED.off });
  const signed: SignedFile[] = [];
  for (const file of files) {
    const problem = fileProblem(file);
    if (problem !== null) {
      signed.push({ name: file.name, ok: false, message: problem });
      continue;
    }
    const uploadId = (deps.newId ?? randomUUID)();
    const post = await store.sign(uploadKey(account.customer.customerId, uploadId));
    signed.push({ name: file.name, ok: true, uploadId, post });
  }
  return reply(200, { files: signed });
}

/**
 * POST /api/uploads/confirm with { uploadId, fileName }. Checks the object the browser says it posted:
 * it exists under this customer's prefix, its size is in range, and it starts with %PDF-.
 * Only then is the upload recorded and queued, through portal_confirm_upload.
 */
export async function confirmUpload(request: Request, deps: UploadDeps): Promise<Response> {
  const account = await safeAccount(deps);
  if (account === null) return reply(401, null);
  const body = await readJson(request);
  const uploadId = field(body, "uploadId");
  const fileName = cleanName(field(body, "fileName"));
  if (!isUploadId(uploadId) || fileName === null) return reply(400, { error: REFUSED.invalid });
  const store = deps.store();
  if (store === null) return reply(503, { error: REFUSED.unavailable });
  const run = deps.uploads ?? withPortalUploads;
  return run(account, async (uploads) => {
    if (!(await uploads.accepts())) return refuse(uploads, "not_synthetic", 403);
    const key = uploadKey(account.customer.customerId, uploadId);
    const head = await store.head(key);
    if (head === null) return refuse(uploads, "missing", 422);
    if (head.size > UPLOAD_MAX_BYTES) return refuse(uploads, "too_large", 422);
    if (head.size < UPLOAD_MIN_BYTES) return refuse(uploads, "malformed", 422);
    const first = await store.firstBytes(key);
    if (first === null) return refuse(uploads, "missing", 422);
    if (!startsWithPdf(first)) return refuse(uploads, "malformed", 422);
    await uploads.confirm({ uploadId, byteSize: head.size, fileName });
    return reply(200, { status: "Received" });
  });
}

/**
 * POST /api/uploads/remove with { uploadId }. Removes an upload the worker has not claimed, through
 * portal_remove_upload, which checks the customer again from the sub. Nothing is deleted from S3:
 * the portal key cannot delete, and the 7-day uploads/ lifecycle removes the object.
 */
export async function removeUpload(request: Request, deps: Pick<UploadDeps, "account" | "uploads">): Promise<Response> {
  const account = await safeAccount(deps);
  if (account === null) return reply(401, null);
  const uploadId = field(await readJson(request), "uploadId");
  if (!isUploadId(uploadId)) return reply(400, { error: REFUSED.invalid });
  const run = deps.uploads ?? withPortalUploads;
  let outcome: PortalUploadRemoval;
  try {
    outcome = await run(account, (uploads) => uploads.remove(uploadId));
  } catch (error) {
    if (sqlState(error) === "42501") return reply(404, { error: REFUSED.notFound });
    throw error;
  }
  if (outcome === "started") return reply(409, { error: REFUSED.started });
  return reply(200, { status: "Removed" });
}

function sqlState(error: unknown): string | null {
  const code = field(error, "code");
  return typeof code === "string" ? code : null;
}

export function startsWithPdf(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  return String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-";
}

/** A file name to show back to the customer. Path parts and control characters are dropped. */
export function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const base = value.split(/[\\/]/).pop() ?? "";
  const name = Array.from(base)
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join("")
    .trim()
    .slice(0, 200);
  return name === "" ? null : name;
}

function readFiles(body: unknown): FileMeta[] | null {
  const list = typeof body === "object" && body !== null ? (body as { files?: unknown }).files : undefined;
  if (!Array.isArray(list) || list.length === 0) return null;
  const files: FileMeta[] = [];
  for (const item of list) {
    const name = cleanName(field(item, "name"));
    const size = field(item, "size");
    const type = field(item, "type") ?? "";
    if (name === null || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof type !== "string") return null;
    files.push({ name, size, type });
  }
  return files;
}

async function refuse(uploads: PortalUploads, reason: PortalUploadRefusal, status: number): Promise<Response> {
  await uploads.reject(reason);
  return reply(status, { error: refusalMessage(reason) });
}

async function safeAccount(deps: Pick<UploadDeps, "account">): Promise<PortalAccount | null> {
  try {
    return await deps.account();
  } catch {
    return null;
  }
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function reply(status: number, body: unknown): Response {
  if (body === null) return new Response(null, { status, headers: PRIVATE });
  return Response.json(body, { status, headers: PRIVATE });
}
