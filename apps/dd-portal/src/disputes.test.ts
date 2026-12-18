import { createHash } from "node:crypto";
import type { PortalAccount } from "portal";
import type { DisputeObject } from "portal/dispute-store";
import { beforeEach, describe, expect, it, vi } from "vitest";

const attachment = vi.fn();
const database = { down: false };
vi.mock("portal", () => ({
  withPortalDisputes: async (_account: unknown, run: (d: { attachment: typeof attachment }) => Promise<unknown>) => {
    if (database.down) throw new Error("db down");
    return run({ attachment });
  },
}));

const { previewAttachment } = await import("./disputes");

const PKG = "11111111-1111-4111-8111-111111111111";
const ATT = "22222222-2222-4222-8222-222222222222";
const BYTES = new TextEncoder().encode("%PDF-1.7 test");
const SHA = createHash("sha256").update(BYTES).digest("hex");
const ACCOUNT = { sub: "sub-1", email: null, customer: { customerId: PKG } } as unknown as PortalAccount;
const COPY = { key: `disputes/packages/${PKG}/${PKG}/invoice-${SHA}.pdf`, versionId: "v-3", sha256: SHA, bytes: BYTES.length, filename: "Invoice SL-1.pdf" };

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function deps(object: DisputeObject | null, log = vi.fn()) {
  const getVersion = vi.fn(async () => object);
  return { getVersion, log, deps: { account: async () => ACCOUNT, store: () => ({ getVersion }), log } };
}

describe("dispute attachment preview", () => {
  beforeEach(() => attachment.mockReset());

  it("answers 401 signed out, before reading anything", async () => {
    const d = deps(null);
    const response = await previewAttachment(PKG, ATT, { ...d.deps, account: async () => null });
    expect(response.status).toBe(401);
    expect(attachment).not.toHaveBeenCalled();
  });

  it("answers the same 404 for a package that is not yours and one that does not exist", async () => {
    attachment.mockResolvedValue(null);
    const d = deps({ body: stream(BYTES), contentLength: BYTES.length });
    const notYours = await previewAttachment(PKG, ATT, d.deps);
    const missing = await previewAttachment("33333333-3333-4333-8333-333333333333", ATT, d.deps);
    for (const response of [notYours, missing]) {
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toBe("");
    }
    expect(d.getVersion).not.toHaveBeenCalled();
  });

  it("streams the pinned version inline as a PDF, never the latest", async () => {
    attachment.mockResolvedValue(COPY);
    const d = deps({ body: stream(BYTES), contentLength: BYTES.length });
    const response = await previewAttachment(PKG, ATT, d.deps);
    expect(d.getVersion).toHaveBeenCalledWith(COPY.key, "v-3");
    expect(attachment).toHaveBeenCalledWith(PKG, ATT);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "cache-control": "private, no-store",
      "content-type": "application/pdf",
      "content-disposition": 'inline; filename="Invoice SL-1.pdf"',
      "x-content-type-options": "nosniff",
      "content-length": String(BYTES.length),
    });
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES);
    expect(d.log).not.toHaveBeenCalled();
  });

  it("refuses a size mismatch and logs a hash mismatch by ids only", async () => {
    attachment.mockResolvedValue(COPY);
    const short = deps({ body: stream(BYTES), contentLength: BYTES.length - 1 });
    expect((await previewAttachment(PKG, ATT, short.deps)).status).toBe(404);
    attachment.mockResolvedValue({ ...COPY, sha256: "0".repeat(64), filename: "bad\"name.pdf" });
    const wrong = deps({ body: stream(BYTES), contentLength: BYTES.length });
    const response = await previewAttachment(PKG, ATT, wrong.deps);
    expect(response.headers.get("content-disposition")).toBe('inline; filename="attachment.pdf"');
    await response.arrayBuffer();
    expect(wrong.log).toHaveBeenCalledWith(`dispute attachment hash mismatch: package ${PKG} attachment ${ATT}`);
  });

  it("answers 404 when the version is gone and 500 when the read fails", async () => {
    attachment.mockResolvedValue(COPY);
    expect((await previewAttachment(PKG, ATT, deps(null).deps)).status).toBe(404);
    const failing = { account: async () => ACCOUNT, store: () => ({ getVersion: async () => Promise.reject(new Error("s3 down")) }) };
    expect((await previewAttachment(PKG, ATT, failing)).status).toBe(500);
    database.down = true;
    try {
      expect((await previewAttachment(PKG, ATT, deps(null).deps)).status).toBe(500);
    } finally {
      database.down = false;
    }
  });
});
