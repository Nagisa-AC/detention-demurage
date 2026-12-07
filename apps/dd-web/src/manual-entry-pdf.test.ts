import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET } from "./app/api/review/[customerId]/documents/[documentId]/pdf/route";
import { findStoredDocumentKey, setPdfSource, type PdfSource } from "./review-pdf";
import { setLog } from "./log";
import { encodeSession, setCookieReader } from "./session";
import type { ReviewSql } from "./review-data";

const SECRET = "test-session-secret";
const CUSTOMER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const DOCUMENT = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const KEY = `documents/${CUSTOMER}/abcd.pdf`;

let logs: string[];

beforeEach(() => {
  logs = [];
  process.env.DD_SESSION_SECRET = SECRET;
  setLog((line) => {
    logs.push(line);
  });
  setCookieReader(async () => undefined);
  setPdfSource(null);
});

afterEach(() => {
  delete process.env.DD_SESSION_SECRET;
  setPdfSource(null);
});

describe("manual entry document pdf route", () => {
  it("rejects a request with no session before it looks up the file", async () => {
    const source = recordingSource(KEY);
    setPdfSource(source);
    const response = await get(CUSTOMER, DOCUMENT);
    expect(response.status).toBe(401);
    expect(source.lookups).toEqual([]);
    expect(source.opened).toEqual([]);
    expect(logs).toEqual(["path /api/review/document-pdf session no"]);
  });

  it("refuses another customer's file and a key outside the customer's documents", async () => {
    setCookieReader(async () => cookie());
    const source = recordingSource(KEY);
    setPdfSource(source);
    expect((await get(OTHER, DOCUMENT)).status).toBe(404);
    const outside = recordingSource(`incoming/${CUSTOMER}/upload.pdf`);
    setPdfSource(outside);
    expect((await get(CUSTOMER, DOCUMENT)).status).toBe(404);
    expect(source.opened).toEqual([]);
    expect(outside.opened).toEqual([]);
    expect((await get(CUSTOMER, "not-a-uuid")).status).toBe(404);
  });

  it("streams the stored file for its own customer, looked up by document id only", async () => {
    setCookieReader(async () => cookie());
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const source = recordingSource(KEY, bytes);
    setPdfSource(source);
    const response = await get(CUSTOMER, DOCUMENT);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(source.lookups).toEqual([{ customerId: CUSTOMER, documentId: DOCUMENT }]);
    expect(source.opened).toEqual([KEY]);
  });

  it("looks the key up by document and customer together", async () => {
    const calls: unknown[][] = [];
    const sql: ReviewSql = {
      async query<T extends Record<string, unknown>>(_text: string, values?: readonly unknown[]) {
        calls.push([...(values ?? [])]);
        return { rows: (values?.[1] === CUSTOMER ? [{ storage_key: KEY }] : []) as unknown as T[] };
      },
    };
    expect(await findStoredDocumentKey(sql, CUSTOMER, DOCUMENT)).toBe(KEY);
    expect(await findStoredDocumentKey(sql, OTHER, DOCUMENT)).toBeNull();
    expect(calls).toEqual([
      [DOCUMENT, CUSTOMER],
      [DOCUMENT, OTHER],
    ]);
  });
});

function get(customerId: string, documentId: string): Promise<Response> {
  return GET(new Request("http://localhost/pdf"), { params: Promise.resolve({ customerId, documentId }) });
}

function cookie(): string {
  return encodeSession({ name: "Ada", sub: "sub-reviewer", exp: Math.floor(Date.now() / 1000) + 3600, mfa: true }, SECRET);
}

function recordingSource(storedKey: string, bytes = new Uint8Array([1])): PdfSource & {
  lookups: { customerId: string; documentId: string }[];
  opened: string[];
} {
  const lookups: { customerId: string; documentId: string }[] = [];
  const opened: string[] = [];
  return {
    lookups,
    opened,
    async findKey() {
      throw new Error("The invoice lookup is not used here.");
    },
    async findDocumentKey(customerId, documentId) {
      lookups.push({ customerId, documentId });
      if (customerId !== CUSTOMER || documentId !== DOCUMENT) return null;
      return storedKey;
    },
    async open(key) {
      opened.push(key);
      return new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
  };
}
