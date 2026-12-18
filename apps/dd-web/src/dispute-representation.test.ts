import { describe, expect, it } from "vitest";
import {
  authorizationFieldsProblem,
  representationFileKey,
  storeRepresentationFile,
  storedFileOf,
  type FileHead,
  type RepresentationObjects,
  type RepresentationView,
} from "./dispute-representation";
import { checksumBase64 } from "./intake/limits";

const CUSTOMER = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const UPLOAD = "aaaaaaaa-2222-4333-8444-555555555555";
const SHA = "ab".repeat(32);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

function objects(options: { incoming?: Partial<FileHead> | null; dest?: Partial<FileHead> | null; copy?: "copied" | "precondition"; versionId?: string | null; prefix?: Uint8Array } = {}) {
  const calls: string[] = [];
  const head = (base: Partial<FileHead>): FileHead => ({ etag: '"e1"', contentLength: 1200, checksumSha256Base64: checksumBase64(SHA), versionId: null, ...base });
  const store: RepresentationObjects = {
    async head(key) {
      calls.push(`head ${key}`);
      if (key.startsWith("incoming/")) return options.incoming === null ? null : head(options.incoming ?? {});
      return options.dest === null || options.dest === undefined ? null : head(options.dest);
    },
    async readPrefix(key) {
      calls.push(`prefix ${key}`);
      return options.prefix ?? PDF;
    },
    async copyIfAbsent(source, dest, etag) {
      calls.push(`copy ${source} -> ${dest} if ${etag}`);
      return (options.copy ?? "copied") === "copied" ? { kind: "copied", versionId: options.versionId === undefined ? "ver-1" : options.versionId } : { kind: "precondition" };
    },
  };
  return { store, calls };
}

const input = (store: RepresentationObjects, purpose: "authorization" | "carrier_evidence" = "authorization", contentType = "application/pdf") => ({
  purpose,
  customerId: CUSTOMER,
  uploadId: UPLOAD,
  sha256: SHA,
  byteSize: 1200,
  contentType,
  objects: store,
});

describe("representation files", () => {
  it("builds the final key on the server only: authorizations under the customer, confirmations by hash", () => {
    expect(representationFileKey("authorization", CUSTOMER, SHA, "application/pdf")).toBe(`authorizations/${CUSTOMER}/${SHA}.pdf`);
    expect(representationFileKey("authorization", CUSTOMER, SHA, "image/png")).toBeNull();
    expect(representationFileKey("carrier_evidence", CUSTOMER, SHA, "image/jpeg")).toBe(`disputes/representation/${SHA}.jpg`);
    expect(representationFileKey("carrier_evidence", CUSTOMER, "nothex", "application/pdf")).toBeNull();
  });

  it("checks the incoming object, copies it with If-None-Match, and pins the version S3 gives back", async () => {
    const { store, calls } = objects();
    expect(await storeRepresentationFile(input(store))).toEqual({
      kind: "stored",
      file: { key: `authorizations/${CUSTOMER}/${SHA}.pdf`, versionId: "ver-1", sha256: SHA, byteSize: 1200, contentType: "application/pdf" },
    });
    expect(calls).toEqual([
      `head incoming/${CUSTOMER}/${UPLOAD}`,
      `prefix incoming/${CUSTOMER}/${UPLOAD}`,
      `copy incoming/${CUSTOMER}/${UPLOAD} -> authorizations/${CUSTOMER}/${SHA}.pdf if "e1"`,
    ]);
  });

  it("pins the version already stored when the same bytes were uploaded before", async () => {
    const { store } = objects({ copy: "precondition", dest: { versionId: "ver-old" } });
    expect(await storeRepresentationFile(input(store))).toMatchObject({ kind: "stored", file: { versionId: "ver-old" } });
    const mismatch = objects({ copy: "precondition", dest: { versionId: "ver-old", checksumSha256Base64: checksumBase64("cd".repeat(32)) } });
    expect(await storeRepresentationFile(input(mismatch.store))).toEqual({ kind: "rejected", reason: "checksum_mismatch" });
  });

  it("refuses a size or checksum that differs, a file that is not what it says, and a copy with no version", async () => {
    expect(await storeRepresentationFile(input(objects({ incoming: { contentLength: 1199 } }).store))).toEqual({ kind: "rejected", reason: "checksum" });
    expect(await storeRepresentationFile(input(objects({ incoming: { checksumSha256Base64: "x" } }).store))).toEqual({ kind: "rejected", reason: "checksum" });
    expect(await storeRepresentationFile(input(objects({ incoming: null }).store))).toEqual({ kind: "rejected", reason: "missing" });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(await storeRepresentationFile(input(objects({ prefix: png }).store))).toEqual({ kind: "rejected", reason: "type" });
    expect(await storeRepresentationFile(input(objects().store, "authorization", "image/png"))).toEqual({ kind: "rejected", reason: "type" });
    expect(await storeRepresentationFile(input(objects({ prefix: png }).store, "carrier_evidence", "image/png"))).toMatchObject({ kind: "stored" });
    for (const versionId of [null, "", "null"]) {
      expect(await storeRepresentationFile(input(objects({ versionId }).store))).toEqual({ kind: "rejected", reason: "no_version" });
    }
  });

  it("checks the authorization's fields before anything is copied", () => {
    const fields = { replaces: null, legalNameId: CUSTOMER, signedOn: "2026-01-02", validFrom: "2026-01-05", validUntil: "2026-12-31", covers: ["sample_line"], signerName: "Grace Hopper", signerTitle: "Controller" };
    expect(authorizationFieldsProblem(fields)).toBeNull();
    expect(authorizationFieldsProblem({ ...fields, legalNameId: null })).toBe("Record the verified legal name first.");
    expect(authorizationFieldsProblem({ ...fields, covers: [] })).toBe("Choose at least one carrier the authorization covers.");
    expect(authorizationFieldsProblem({ ...fields, validUntil: "2026-01-01" })).toMatch(/must end on or after/);
  });

  it("streams a file only through the row the customer's page lists", () => {
    const view = {
      customerId: CUSTOMER,
      authorizations: [{ id: "a1", document_key: `authorizations/${CUSTOMER}/${SHA}.pdf`, document_version_id: "v1" }],
      evidence: [{ id: "e1", file_key: `disputes/representation/${SHA}.png`, file_version_id: "v2", content_type: "image/png" }],
    } as unknown as RepresentationView;
    expect(storedFileOf(view, "authorization", "a1")).toEqual({ key: `authorizations/${CUSTOMER}/${SHA}.pdf`, versionId: "v1", contentType: "application/pdf" });
    expect(storedFileOf(view, "evidence", "e1")).toEqual({ key: `disputes/representation/${SHA}.png`, versionId: "v2", contentType: "image/png" });
    expect(storedFileOf(view, "evidence", "a1")).toBeNull();
    expect(storedFileOf(view, "documents", "a1")).toBeNull();
    const elsewhere = { ...view, authorizations: [{ id: "a1", document_key: `authorizations/${OTHER}/${SHA}.pdf`, document_version_id: "v1" }] } as unknown as RepresentationView;
    expect(storedFileOf(elsewhere, "authorization", "a1")).toBeNull();
  });
});
