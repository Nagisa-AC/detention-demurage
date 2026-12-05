import { describe, expect, it } from "vitest";
import { resolvePortalCustomer, type PortalAccount, type PortalUploadRefusal, type PortalUploads } from "portal";
import { UPLOAD_MAX_BYTES, type PortalUploadStore } from "portal/upload-store";
import { cleanName, confirmUpload, removeUpload, signUploads, type UploadDeps } from "./uploads";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const UPLOAD = "33333333-3333-4333-8333-333333333333";
const PDF = new TextEncoder().encode("%PDF-");

async function accountFor(customerId: string): Promise<PortalAccount> {
  const account = await resolvePortalCustomer("token", { verify: async () => ({ sub: "sub", email: null }), lookup: async () => customerId });
  if (account === null) throw new Error("no account");
  return account;
}

type Recorded = { signed: string[]; heads: string[]; reads: string[]; confirmed: unknown[]; rejected: PortalUploadRefusal[]; removed: string[] };

function world(options: {
  account?: () => Promise<PortalAccount | null>;
  accepts?: boolean;
  size?: number | null;
  bytes?: Uint8Array | null;
  store?: boolean;
  remove?: (uploadId: string) => Promise<"removed" | "started">;
}): { deps: UploadDeps; seen: Recorded } {
  const seen: Recorded = { signed: [], heads: [], reads: [], confirmed: [], rejected: [], removed: [] };
  const store: PortalUploadStore = {
    sign: async (key) => {
      seen.signed.push(key);
      return { url: "https://bucket.s3.us-east-2.amazonaws.com/", fields: { key } };
    },
    head: async (key) => {
      seen.heads.push(key);
      return options.size === undefined ? { size: 1000 } : options.size === null ? null : { size: options.size };
    },
    firstBytes: async (key) => {
      seen.reads.push(key);
      return options.bytes === undefined ? PDF : options.bytes;
    },
  };
  const uploads: PortalUploads = {
    accepts: async () => options.accepts ?? true,
    confirm: async (input) => {
      seen.confirmed.push(input);
    },
    reject: async (reason) => {
      seen.rejected.push(reason);
    },
    remove: async (uploadId) => {
      seen.removed.push(uploadId);
      return options.remove === undefined ? "removed" : options.remove(uploadId);
    },
    list: async () => [],
  };
  return {
    seen,
    deps: {
      account: options.account ?? (() => accountFor(A)),
      store: () => (options.store === false ? null : store),
      uploads: async (_account, run) => run(uploads),
      newId: () => UPLOAD,
    },
  };
}

function post(body: unknown): Request {
  return new Request("http://portal.test/api/uploads", { method: "POST", body: JSON.stringify(body) });
}

const onePdf = { files: [{ name: "SL-88407.pdf", size: 1000, type: "application/pdf" }] };

describe("signing uploads", () => {
  it("signs a key under the signed-in customer only, whatever the browser sends", async () => {
    const { deps, seen } = world({});
    const response = await signUploads(
      post({ customerId: B, key: `uploads/${B}/x.pdf`, files: [{ name: "../../SL-88407.pdf", size: 1000, type: "application/pdf", customerId: B }] }),
      deps,
    );
    expect(response.status).toBe(200);
    expect(seen.signed).toEqual([`uploads/${A}/${UPLOAD}.pdf`]);
    const body = (await response.json()) as { files: { name: string; ok: boolean; uploadId: string }[] };
    expect(body.files).toMatchObject([{ name: "SL-88407.pdf", ok: true, uploadId: UPLOAD }]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("refuses non-PDFs and oversized files by name, and more than 20 files at once", async () => {
    const { deps, seen } = world({});
    const response = await signUploads(
      post({
        files: [
          { name: "photo.png", size: 1000, type: "image/png" },
          { name: "renamed.pdf", size: 1000, type: "text/plain" },
          { name: "big.pdf", size: UPLOAD_MAX_BYTES + 1, type: "application/pdf" },
          { name: "empty.pdf", size: 0, type: "application/pdf" },
        ],
      }),
      deps,
    );
    const body = (await response.json()) as { files: { ok: boolean; message?: string }[] };
    expect(body.files.map((file) => file.message)).toEqual([
      "Only PDF files can be uploaded.",
      "Only PDF files can be uploaded.",
      "This file is over 25 MB.",
      "This file is empty.",
    ]);
    expect(seen.signed).toEqual([]);
    const many = await signUploads(post({ files: Array.from({ length: 21 }, (_, i) => ({ name: `${i}.pdf`, size: 10, type: "" })) }), deps);
    expect(many.status).toBe(400);
    expect(await many.json()).toEqual({ error: "Upload up to 20 files at a time." });
    expect(seen.signed).toEqual([]);
  });

  it("signs nothing when real documents are off", async () => {
    const { deps, seen } = world({ accepts: false });
    const response = await signUploads(post(onePdf), deps);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Uploads are not turned on for your account yet." });
    expect(seen.signed).toEqual([]);
  });

  it("answers 401 and signs nothing when signed out or the customer lookup fails", async () => {
    for (const account of [async () => null, async () => Promise.reject(new Error("db down"))]) {
      const { deps, seen } = world({ account });
      const response = await signUploads(post(onePdf), deps);
      expect(response.status).toBe(401);
      expect(seen.signed).toEqual([]);
    }
  });
});

describe("confirming uploads", () => {
  const confirmBody = { uploadId: UPLOAD, fileName: "SL-88407.pdf" };

  it("checks the customer's own key, then queues it with the size S3 reports", async () => {
    const { deps, seen } = world({ size: 1234 });
    const response = await confirmUpload(post({ ...confirmBody, customerId: B }), deps);
    expect(response.status).toBe(200);
    expect(seen.heads).toEqual([`uploads/${A}/${UPLOAD}.pdf`]);
    expect(seen.reads).toEqual([`uploads/${A}/${UPLOAD}.pdf`]);
    expect(seen.confirmed).toEqual([{ uploadId: UPLOAD, byteSize: 1234, fileName: "SL-88407.pdf" }]);
  });

  it("refuses a missing file, an oversized file, a tiny file, a non-PDF and a fake PDF, and records each", async () => {
    const cases: { options: Parameters<typeof world>[0]; reason: PortalUploadRefusal; message: string }[] = [
      { options: { size: null }, reason: "missing", message: "This file did not arrive. Try again." },
      { options: { size: UPLOAD_MAX_BYTES + 1 }, reason: "too_large", message: "This file is over 25 MB." },
      { options: { size: 3 }, reason: "malformed", message: "This file is not a readable PDF." },
      { options: { bytes: new TextEncoder().encode("\u0089PNG\r") }, reason: "malformed", message: "This file is not a readable PDF." },
      { options: { bytes: new TextEncoder().encode("%PDX-") }, reason: "malformed", message: "This file is not a readable PDF." },
    ];
    for (const item of cases) {
      const { deps, seen } = world(item.options);
      const response = await confirmUpload(post(confirmBody), deps);
      expect(response.status, item.reason).toBe(422);
      expect(await response.json()).toEqual({ error: item.message });
      expect(seen.rejected).toEqual([item.reason]);
      expect(seen.confirmed).toEqual([]);
    }
  });

  it("lets a real S3 error fail the request, without recording a refusal or an upload", async () => {
    const { deps, seen } = world({});
    const failing = deps.store();
    if (failing === null) throw new Error("no store");
    const broken: UploadDeps = {
      ...deps,
      store: () => ({ ...failing, head: async () => Promise.reject(new Error("InvalidAccessKeyId")) }),
    };
    await expect(confirmUpload(post(confirmBody), broken)).rejects.toThrow("InvalidAccessKeyId");
    expect(seen.rejected).toEqual([]);
    expect(seen.confirmed).toEqual([]);
  });

  it("refuses when real documents are off, before touching S3", async () => {
    const { deps, seen } = world({ accepts: false });
    const response = await confirmUpload(post(confirmBody), deps);
    expect(response.status).toBe(403);
    expect(seen.heads).toEqual([]);
    expect(seen.rejected).toEqual(["not_synthetic"]);
    expect(seen.confirmed).toEqual([]);
  });

  it("refuses an id that is not a server upload id, and a signed-out request", async () => {
    for (const uploadId of ["../x", `${A}/${UPLOAD}`, "not-a-uuid", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"]) {
      const { deps, seen } = world({});
      expect((await confirmUpload(post({ uploadId, fileName: "a.pdf" }), deps)).status, uploadId).toBe(400);
      expect(seen.heads).toEqual([]);
    }
    const { deps, seen } = world({ account: async () => null });
    expect((await confirmUpload(post(confirmBody), deps)).status).toBe(401);
    expect(seen.heads).toEqual([]);
  });

  it("keeps only a plain file name", () => {
    expect(cleanName("C:\\Users\\dana\\SL-88407.pdf")).toBe("SL-88407.pdf");
    expect(cleanName("a\u0000b.pdf")).toBe("ab.pdf");
    expect(cleanName("   ")).toBeNull();
    expect(cleanName("x".repeat(300) + ".pdf")?.length).toBe(200);
  });
});

describe("removing uploads", () => {
  it("removes the signed-in customer's upload through the database function, and touches no S3", async () => {
    const { deps, seen } = world({});
    const response = await removeUpload(post({ uploadId: UPLOAD, customerId: B }), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "Removed" });
    expect(seen.removed).toEqual([UPLOAD]);
    expect([...seen.signed, ...seen.heads, ...seen.reads]).toEqual([]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("refuses once the worker has started, with the plain email-us sentence", async () => {
    const { deps } = world({ remove: async () => "started" });
    const response = await removeUpload(post({ uploadId: UPLOAD }), deps);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "We've started reading this file, so it can't be removed here. Email us and we'll remove it.",
    });
  });

  it("answers not found for another customer's upload, without saying whose it is", async () => {
    const denied = Object.assign(new Error("The upload was not found."), { code: "42501" });
    const { deps } = world({ remove: async () => Promise.reject(denied) });
    const response = await removeUpload(post({ uploadId: UPLOAD }), deps);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "We couldn't find that upload. Refresh the page." });
  });

  it("refuses a bad id and a signed-out request before calling the database", async () => {
    for (const uploadId of ["../x", "not-a-uuid", 7, null]) {
      const { deps, seen } = world({});
      expect((await removeUpload(post({ uploadId }), deps)).status, String(uploadId)).toBe(400);
      expect(seen.removed).toEqual([]);
    }
    const { deps, seen } = world({ account: async () => null });
    expect((await removeUpload(post({ uploadId: UPLOAD }), deps)).status).toBe(401);
    expect(seen.removed).toEqual([]);
  });
});
