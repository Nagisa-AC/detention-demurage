import { randomUUID } from "node:crypto";
import { CopyObjectCommand, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import {
  confirmEvidence,
  evidenceIncomingKey,
  evidenceObjectKey,
  isEvidenceKey,
  issueEvidence,
  matchesDeclaredType,
  type EvidenceDb,
  type EvidenceHead,
  type EvidenceObjects,
  type EvidenceTx,
} from "./evidence";
import { s3EvidenceStore } from "./evidence-s3";
import { checksumBase64, MAX_PDF_BYTES } from "./intake/limits";
import { logEvidenceChecksum, setLog } from "./log";

const CUSTOMER_A = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_B = "22222222-2222-4222-8222-222222222222";
const TRIP = "33333333-3333-4333-8333-333333333333";
const UPLOAD = "44444444-4444-4444-8444-444444444444";
const SHA = "ab".repeat(32);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("evidence files", () => {
  it("rejects a file declared PDF that is not one, and writes no row", async () => {
    const world = fakeWorld(CUSTOMER_A);
    const objects = fakeObjects({ prefix: PNG });
    const result = await confirm(world, objects, { contentType: "application/pdf" });
    expect(result).toEqual({ kind: "rejected", reason: "type" });
    expect(world.rows).toEqual([]);
    expect(objects.copied).toEqual([]);
  });

  it("rejects a file over 20 MB with no evidence row", async () => {
    const world = fakeWorld(CUSTOMER_A);
    const objects = fakeObjects({ prefix: PDF });
    const result = await confirm(world, objects, { byteSize: MAX_PDF_BYTES + 1 });
    expect(result).toEqual({ kind: "rejected", reason: "size" });
    expect(world.rows).toEqual([]);
    expect(objects.heads).toEqual([]);
  });

  it("fails a confirm that names another customer", async () => {
    const world = fakeWorld(CUSTOMER_A);
    const objects = fakeObjects({ prefix: PDF });
    const result = await confirm(world, objects, { customerId: CUSTOMER_B });
    expect(result).toEqual({ kind: "rejected", reason: "wrong_customer" });
    expect(objects.heads).toEqual([]);
    expect(world.rows).toEqual([]);
  });

  it("builds the incoming key and the evidence key from the trip's customer", async () => {
    const signed: string[] = [];
    const world = fakeWorld(CUSTOMER_A);
    const issued = await issueEvidence({
      tripId: TRIP,
      customerId: CUSTOMER_A,
      sha256: SHA,
      byteSize: PDF.byteLength,
      contentType: "application/pdf",
      actor: "Ada",
      db: world.db,
      uploadId: UPLOAD,
      sign: async (request) => {
        signed.push(request.key);
        return "https://signed.example/put";
      },
    });
    expect(issued.kind).toBe("url");
    expect(signed).toEqual([evidenceIncomingKey(CUSTOMER_A, UPLOAD)]);
    expect(evidenceObjectKey(CUSTOMER_A, SHA, "application/pdf")).toBe(`evidence/${CUSTOMER_A}/${SHA}.pdf`);
    expect(evidenceObjectKey(CUSTOMER_B, SHA, "image/jpeg")).toBe(`evidence/${CUSTOMER_B}/${SHA}.jpg`);
    expect(isEvidenceKey(CUSTOMER_B, `evidence/${CUSTOMER_A}/${SHA}.pdf`)).toBe(false);
  });

  it("reuses the row when the same bytes are confirmed again", async () => {
    const world = fakeWorld(CUSTOMER_A);
    const objects = fakeObjects({ prefix: PDF, rememberCopy: true });
    const first = await confirm(world, objects, {});
    const second = await confirm(world, objects, {});
    expect(first.kind).toBe("stored");
    expect(second).toMatchObject({ kind: "stored", duplicate: true });
    expect(world.rows).toHaveLength(1);
    if (first.kind === "stored" && second.kind === "stored") expect(second.evidenceId).toBe(first.evidenceId);
  });

  it("refuses different bytes at an existing evidence key", async () => {
    const lines: string[] = [];
    setLog((line) => lines.push(line));
    const world = fakeWorld(CUSTOMER_A);
    const objects = fakeObjects({
      prefix: PDF,
      copy: "precondition",
      destChecksum: checksumBase64("cd".repeat(32)),
    });
    const result = await confirm(world, objects, {});
    expect(result).toEqual({ kind: "rejected", reason: "checksum_mismatch" });
    expect(world.rows).toEqual([]);
    expect(lines.join("\n")).toContain(CUSTOMER_A);
    expect(lines.join("\n")).toContain(UPLOAD);
    expect(lines.join("\n")).not.toContain(SHA);
    logEvidenceChecksum(CUSTOMER_A, UPLOAD);
  });

  it("does not copy a source whose ETag changed after the HEAD", async () => {
    const world = fakeWorld(CUSTOMER_A);
    const objects = fakeObjects({ prefix: null });
    const result = await confirm(world, objects, {});
    expect(result).toEqual({ kind: "rejected", reason: "source_changed" });
    expect(objects.copied).toEqual([]);
    expect(world.rows).toEqual([]);
  });

  it("treats a 412 with no destination as a changed source", async () => {
    const world = fakeWorld(CUSTOMER_A);
    const objects = fakeObjects({ prefix: PDF, copy: "precondition", dest: null });
    const result = await confirm(world, objects, {});
    expect(result).toEqual({ kind: "rejected", reason: "source_changed" });
    expect(world.rows).toEqual([]);
  });

  it("recovers a copied object whose insert failed", async () => {
    const world = fakeWorld(CUSTOMER_A);
    world.failInsert = true;
    const objects = fakeObjects({ prefix: PDF, rememberCopy: true });
    await expect(confirm(world, objects, {})).rejects.toThrow(/insert failed/);
    expect(world.rows).toEqual([]);
    const second = await confirm(world, objects, {});
    expect(second.kind).toBe("stored");
    expect(world.rows).toHaveLength(1);
  });

  it("sends IfMatch on the read and IfNoneMatch on the copy", async () => {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        if (command instanceof HeadObjectCommand) {
          return { ETag: '"etag"', ContentLength: 8, ChecksumSHA256: checksumBase64(SHA) };
        }
        if (command instanceof GetObjectCommand) {
          return { Body: { transformToByteArray: async () => PDF } };
        }
        if (command instanceof CopyObjectCommand) return {};
        throw new Error(`unexpected ${command.constructor.name}`);
      },
    };
    const store = s3EvidenceStore(client as never, "bucket");
    await store.head("incoming/x");
    await store.readPrefix("incoming/x", '"etag"', 8);
    await store.copyIfAbsent("incoming/x", `evidence/${CUSTOMER_A}/${SHA}.pdf`, '"etag"');
    const copy = sent.find((item) => item.name === "CopyObjectCommand");
    const read = sent.find((item) => item.name === "GetObjectCommand");
    expect(copy?.input.IfNoneMatch).toBe("*");
    expect(copy?.input.ChecksumAlgorithm).toBe("SHA256");
    expect(copy?.input.CopySourceIfMatch).toBe('"etag"');
    expect(read?.input.IfMatch).toBe('"etag"');
    expect(read?.input.Range).toBe("bytes=0-7");
  });
});

describe("declared file types", () => {
  it("matches the PDF, PNG, and JPEG prefixes", () => {
    expect(matchesDeclaredType(PDF, "application/pdf")).toBe(true);
    expect(matchesDeclaredType(PNG, "image/png")).toBe(true);
    expect(matchesDeclaredType(new Uint8Array([0xff, 0xd8, 0xff, 0x00]), "image/jpeg")).toBe(true);
    expect(matchesDeclaredType(PNG, "application/pdf")).toBe(false);
  });
});

function confirm(
  world: ReturnType<typeof fakeWorld>,
  objects: ReturnType<typeof fakeObjects>,
  over: Partial<{ customerId: string; byteSize: number; contentType: string }>,
) {
  return confirmEvidence({
    tripId: TRIP,
    customerId: over.customerId ?? CUSTOMER_A,
    uploadId: UPLOAD,
    sha256: SHA,
    byteSize: over.byteSize ?? PDF.byteLength,
    contentType: over.contentType ?? "application/pdf",
    capturedOn: "2026-03-01",
    source: "gate_receipt",
    actor: "Ada",
    objects,
    db: world.db,
  });
}

function fakeWorld(customerId: string) {
  const rows: { id: string; customerId: string; sha256: string }[] = [];
  const world = {
    failInsert: false,
    rows,
    db: null as unknown as EvidenceDb,
  };
  world.db = {
    async customerOfTrip() {
      return customerId;
    },
    async findFile(id, sha256) {
      return rows.find((row) => row.customerId === id && row.sha256 === sha256) ?? null;
    },
    async transaction(run) {
      const tx: EvidenceTx = {
        async insertFile(row) {
          if (world.failInsert) {
            world.failInsert = false;
            throw new Error("insert failed");
          }
          const existing = rows.find((item) => item.customerId === row.customerId && item.sha256 === row.sha256);
          if (existing !== undefined) return null;
          const id = randomUUID();
          rows.push({ id, customerId: row.customerId, sha256: row.sha256 });
          return id;
        },
        async findFile(id, sha256) {
          return rows.find((row) => row.customerId === id && row.sha256 === sha256) ?? null;
        },
        async link() {
          return true;
        },
        async audit() {},
      };
      return run(tx);
    },
  };
  return world;
}

function fakeObjects(input: {
  prefix: Uint8Array | null;
  rememberCopy?: boolean;
  copy?: "copied" | "precondition";
  dest?: EvidenceHead | null;
  destChecksum?: string;
}): EvidenceObjects & { heads: string[]; copied: string[] } {
  const heads: string[] = [];
  const copied: string[] = [];
  let dest: EvidenceHead | null = input.dest === undefined ? null : input.dest;
  const checksum = checksumBase64(SHA);
  return {
    heads,
    copied,
    async head(key) {
      heads.push(key);
      if (key.startsWith("evidence/") && input.destChecksum !== undefined) {
        return { etag: '"dest"', contentLength: PDF.byteLength, checksumSha256Base64: input.destChecksum };
      }
      if (key.startsWith("evidence/")) return dest;
      return { etag: '"src"', contentLength: PDF.byteLength, checksumSha256Base64: checksum };
    },
    async readPrefix() {
      return input.prefix;
    },
    async copyIfAbsent(_source, destKey) {
      copied.push(destKey);
      if (input.copy === "precondition") return "precondition";
      if (input.rememberCopy && dest !== null) return "precondition";
      if (input.rememberCopy) {
        dest = { etag: '"dest"', contentLength: PDF.byteLength, checksumSha256Base64: checksum };
        return "copied";
      }
      return "copied";
    },
  };
}
