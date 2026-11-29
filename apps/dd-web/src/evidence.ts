import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { EVIDENCE_SOURCES, type EvidenceSource } from "./events";
import { logEvidenceChecksum } from "./log";
import { checksumBase64, isSha256, isUuid, MAX_PDF_BYTES } from "./intake/limits";

export const EVIDENCE_TYPES = ["application/pdf", "image/png", "image/jpeg"] as const;
export type EvidenceContentType = (typeof EVIDENCE_TYPES)[number];

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
export const EVIDENCE_PREFIX_BYTES = 8;

export type EvidenceHead = {
  etag: string;
  contentLength: number;
  checksumSha256Base64: string | null;
};

export type EvidenceObjects = {
  head(key: string): Promise<EvidenceHead | null>;
  readPrefix(key: string, etag: string, length: number): Promise<Uint8Array | null>;
  copyIfAbsent(sourceKey: string, destKey: string, sourceEtag: string): Promise<"copied" | "precondition">;
};

export type EvidenceTx = {
  insertFile(row: {
    customerId: string;
    sha256: string;
    byteSize: number;
    storageKey: string;
    contentType: string;
    capturedOn: string;
    source: string;
    actor: string;
  }): Promise<string | null>;
  findFile(customerId: string, sha256: string): Promise<{ id: string } | null>;
  link(customerId: string, evidenceId: string, tripId: string): Promise<boolean>;
  audit(customerId: string, actor: string, action: string, payload: Record<string, string>): Promise<void>;
};

export type EvidenceDb = {
  customerOfTrip(tripId: string): Promise<string | null>;
  findFile(customerId: string, sha256: string): Promise<{ id: string } | null>;
  transaction<T>(run: (tx: EvidenceTx) => Promise<T>): Promise<T>;
};

export type EvidenceIssueResult =
  | { kind: "rejected"; reason: EvidenceRejectReason }
  | { kind: "duplicate"; evidenceId: string }
  | { kind: "url"; uploadId: string; url: string };

export type EvidenceRejectReason =
  | "missing_trip"
  | "wrong_customer"
  | "type"
  | "size"
  | "missing"
  | "checksum"
  | "source_changed"
  | "checksum_mismatch";

export type EvidenceConfirmResult =
  | { kind: "stored"; evidenceId: string; duplicate: boolean }
  | { kind: "rejected"; reason: EvidenceRejectReason };

export function evidenceExtension(contentType: string): "pdf" | "png" | "jpg" | null {
  if (contentType === "application/pdf") return "pdf";
  if (contentType === "image/png") return "png";
  if (contentType === "image/jpeg") return "jpg";
  return null;
}

/** The server builds this. A client-supplied key is never used. */
export function evidenceObjectKey(customerId: string, sha256: string, contentType: string): string | null {
  const ext = evidenceExtension(contentType);
  if (ext === null || !isUuid(customerId) || !isSha256(sha256)) return null;
  return `evidence/${customerId.toLowerCase()}/${sha256}.${ext}`;
}

export function evidenceIncomingKey(customerId: string, uploadId: string): string | null {
  if (!isUuid(customerId) || !isUuid(uploadId)) return null;
  return `incoming/${customerId.toLowerCase()}/${uploadId}`;
}

export function isEvidenceKey(customerId: string, key: string): boolean {
  const prefix = `evidence/${customerId.toLowerCase()}/`;
  return key.startsWith(prefix) && !key.includes("..") && key.length > prefix.length;
}

export function matchesDeclaredType(bytes: Uint8Array, contentType: string): boolean {
  if (contentType === "application/pdf") return startsWith(bytes, PDF);
  if (contentType === "image/png") return startsWith(bytes, PNG);
  if (contentType === "image/jpeg") return startsWith(bytes, JPEG);
  return false;
}

export async function issueEvidence(input: {
  tripId: string;
  customerId: string;
  sha256: string;
  byteSize: number;
  contentType: string;
  actor: string;
  db: EvidenceDb;
  sign: (request: { key: string; contentType: string; contentLength: number; checksumBase64: string }) => Promise<string>;
  uploadId?: string;
}): Promise<EvidenceIssueResult> {
  const customerId = await input.db.customerOfTrip(input.tripId);
  if (customerId === null) return { kind: "rejected", reason: "missing_trip" };
  if (input.customerId.toLowerCase() !== customerId.toLowerCase()) return { kind: "rejected", reason: "wrong_customer" };
  if (!EVIDENCE_TYPES.includes(input.contentType as EvidenceContentType)) return { kind: "rejected", reason: "type" };
  if (!isSha256(input.sha256) || !Number.isSafeInteger(input.byteSize) || input.byteSize < 1) {
    return { kind: "rejected", reason: "checksum" };
  }
  if (input.byteSize > MAX_PDF_BYTES) return { kind: "rejected", reason: "size" };
  const existing = await input.db.findFile(customerId, input.sha256);
  if (existing !== null) {
    await input.db.transaction(async (tx) => {
      const linked = await tx.link(customerId, existing.id, input.tripId);
      if (linked) await tx.audit(customerId, input.actor, "evidence_linked", { evidence_id: existing.id, trip_id: input.tripId });
    });
    return { kind: "duplicate", evidenceId: existing.id };
  }
  const uploadId = input.uploadId ?? randomUUID();
  const key = evidenceIncomingKey(customerId, uploadId);
  if (key === null) return { kind: "rejected", reason: "missing_trip" };
  const url = await input.sign({
    key,
    contentType: input.contentType,
    contentLength: input.byteSize,
    checksumBase64: checksumBase64(input.sha256),
  });
  return { kind: "url", uploadId, url };
}

export async function confirmEvidence(input: {
  tripId: string;
  customerId: string;
  uploadId: string;
  sha256: string;
  byteSize: number;
  contentType: string;
  capturedOn: string;
  source: string;
  actor: string;
  objects: EvidenceObjects;
  db: EvidenceDb;
}): Promise<EvidenceConfirmResult> {
  const customerId = await input.db.customerOfTrip(input.tripId);
  if (customerId === null) return { kind: "rejected", reason: "missing_trip" };
  if (input.customerId.toLowerCase() !== customerId.toLowerCase()) return { kind: "rejected", reason: "wrong_customer" };
  if (!EVIDENCE_SOURCES.includes(input.source as EvidenceSource) || !/^\d{4}-\d{2}-\d{2}$/.test(input.capturedOn)) {
    return { kind: "rejected", reason: "type" };
  }
  const incoming = evidenceIncomingKey(customerId, input.uploadId);
  const dest = evidenceObjectKey(customerId, input.sha256, input.contentType);
  if (incoming === null || dest === null || !isSha256(input.sha256)) return { kind: "rejected", reason: "type" };
  if (!EVIDENCE_TYPES.includes(input.contentType as EvidenceContentType)) return { kind: "rejected", reason: "type" };
  if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 1) return { kind: "rejected", reason: "checksum" };
  if (input.byteSize > MAX_PDF_BYTES) return { kind: "rejected", reason: "size" };

  const head = await input.objects.head(incoming);
  if (head === null) return { kind: "rejected", reason: "missing" };
  if (head.etag === "") return { kind: "rejected", reason: "checksum" };
  if (head.contentLength !== input.byteSize || head.checksumSha256Base64 !== checksumBase64(input.sha256)) {
    return { kind: "rejected", reason: "checksum" };
  }
  if (head.contentLength > MAX_PDF_BYTES) return { kind: "rejected", reason: "size" };
  const validatedEtag = head.etag;

  const prefix = await input.objects.readPrefix(incoming, validatedEtag, EVIDENCE_PREFIX_BYTES);
  if (prefix === null) return { kind: "rejected", reason: "source_changed" };
  if (!matchesDeclaredType(prefix, input.contentType)) return { kind: "rejected", reason: "type" };

  const copied = await input.objects.copyIfAbsent(incoming, dest, validatedEtag);
  if (copied === "precondition") {
    const existing = await input.objects.head(dest);
    if (existing === null) return { kind: "rejected", reason: "source_changed" };
    if (existing.checksumSha256Base64 !== checksumBase64(input.sha256)) {
      logEvidenceChecksum(customerId, input.uploadId);
      return { kind: "rejected", reason: "checksum_mismatch" };
    }
  }

  return input.db.transaction(async (tx) => {
    const inserted = await tx.insertFile({
      customerId,
      sha256: input.sha256,
      byteSize: input.byteSize,
      storageKey: dest,
      contentType: input.contentType,
      capturedOn: input.capturedOn,
      source: input.source,
      actor: input.actor,
    });
    const found = inserted === null ? await tx.findFile(customerId, input.sha256) : { id: inserted };
    if (found === null) throw new Error("The evidence was not stored.");
    if (inserted !== null) {
      await tx.audit(customerId, input.actor, "evidence_recorded", { evidence_id: found.id });
    }
    const linked = await tx.link(customerId, found.id, input.tripId);
    if (linked) {
      await tx.audit(customerId, input.actor, "evidence_linked", { evidence_id: found.id, trip_id: input.tripId });
    }
    return { kind: "stored" as const, evidenceId: found.id, duplicate: inserted === null };
  });
}

export function pgEvidenceDb(client: Client): EvidenceDb {
  return {
    async customerOfTrip(tripId) {
      const result = await client.query<{ customer_id: string }>(
        `SELECT customer_id FROM "ContainerTrip" WHERE id = $1`,
        [tripId],
      );
      return result.rows[0]?.customer_id ?? null;
    },
    findFile(customerId, sha256) {
      return pgEvidenceTx(client).findFile(customerId, sha256);
    },
    async transaction(run) {
      await client.query("BEGIN");
      try {
        const value = await run(pgEvidenceTx(client));
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
  };
}

function pgEvidenceTx(client: Client): EvidenceTx {
  return {
    async insertFile(row) {
      const result = await client.query<{ id: string }>(
        `INSERT INTO "Evidence" (
           customer_id, sha256, byte_size, storage_key, content_type, captured_at, source, entered_by
         ) VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8)
         ON CONFLICT (customer_id, sha256) DO NOTHING
         RETURNING id`,
        [row.customerId, row.sha256, row.byteSize, row.storageKey, row.contentType, row.capturedOn, row.source, row.actor],
      );
      return result.rows[0]?.id ?? null;
    },
    async findFile(customerId, sha256) {
      const result = await client.query<{ id: string }>(
        `SELECT id FROM "Evidence" WHERE customer_id = $1 AND sha256 = $2`,
        [customerId, sha256],
      );
      return result.rows[0] ?? null;
    },
    async link(customerId, evidenceId, tripId) {
      const result = await client.query<{ id: string }>(
        `INSERT INTO "EvidenceTrip" (customer_id, evidence_id, trip_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (evidence_id, trip_id, customer_id) DO NOTHING
         RETURNING id`,
        [customerId, evidenceId, tripId],
      );
      return result.rows[0] !== undefined;
    },
    async audit(customerId, actor, action, payload) {
      await client.query(
        `INSERT INTO "AuditEvent" (customer_id, actor, action, payload)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [customerId, actor, action, JSON.stringify(payload)],
      );
    },
  };
}

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  return magic.every((byte, index) => bytes[index] === byte);
}
