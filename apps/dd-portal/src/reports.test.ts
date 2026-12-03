import { describe, expect, it } from "vitest";
import { resolvePortalCustomer, type PortalAccount, type PortalCustomer } from "portal";
import { downloadReport, isCustomerReportKey, type ReportFormat } from "./reports";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const EXPORT = "33333333-3333-4333-8333-333333333333";

async function accountFor(customerId: string): Promise<PortalAccount> {
  const account = await resolvePortalCustomer("token", { verify: async () => ({ sub: "sub", email: null }), lookup: async () => customerId });
  if (account === null) throw new Error("no account");
  return account;
}

const store = () => ({ get: async () => streamOf(1, 1) });

/** A stream of `chunks` chunks of `size` bytes, made only as the reader pulls. `pulled` counts chunks made so far. */
function lazyStream(chunks: number, size: number): { stream: ReadableStream<Uint8Array>; pulled(): number } {
  let made = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (made === chunks) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(size).fill(made % 251);
        made += 1;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulled: () => made };
}

function streamOf(chunks: number, size: number): ReadableStream<Uint8Array> {
  return lazyStream(chunks, size).stream;
}

describe("report download route", () => {
  it("sends PDF and CSV through the same check with the signed-in customer", async () => {
    const account = await accountFor(A);
    const calls: { customer: PortalCustomer; number: string; format: ReportFormat }[] = [];
    const deps = {
      account: async () => account,
      store,
      open: async (customer: PortalCustomer, number: string, format: ReportFormat) => {
        calls.push({ customer, number, format });
        return { body: streamOf(1, 2), filename: `${number}.${format}`, contentType: format === "pdf" ? "application/pdf" : "text/csv; charset=utf-8" };
      },
    };
    const pdf = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=pdf", "TMR-2026-001", deps);
    const csv = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=csv&customer=" + B, "TMR-2026-001", deps);
    expect(calls.map((call) => [call.customer.customerId, call.number, call.format])).toEqual([
      [A, "TMR-2026-001", "pdf"],
      [A, "TMR-2026-001", "csv"],
    ]);
    for (const [response, type, ext] of [
      [pdf, "application/pdf", "pdf"],
      [csv, "text/csv; charset=utf-8", "csv"],
    ] as const) {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-disposition")).toBe(`attachment; filename="TMR-2026-001.${ext}"`);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  it("answers 401 signed out and 404 for an unknown format, a missing store or a report the check refuses", async () => {
    const account = await accountFor(A);
    let opened = 0;
    const open = async () => {
      opened += 1;
      return null;
    };
    const signedOut = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=pdf", "TMR-2026-001", {
      account: async () => null,
      store,
      open,
    });
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("cache-control")).toBe("private, no-store");
    for (const format of ["", "xlsx", "PDF"]) {
      const response = await downloadReport(`http://portal.test/api/reports/TMR-2026-001?format=${format}`, "TMR-2026-001", {
        account: async () => account,
        store,
        open,
      });
      expect(response.status, format).toBe(404);
    }
    const noStore = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=pdf", "TMR-2026-001", {
      account: async () => account,
      store: () => null,
      open,
    });
    expect(noStore.status).toBe(404);
    expect(opened).toBe(0);
    const refused = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=csv", "TMR-2026-001", {
      account: async () => account,
      store,
      open,
    });
    expect(refused.status).toBe(404);
    expect(opened).toBe(1);
  });

  it("streams a body over 5 MB through the route in full without buffering it first", async () => {
    const account = await accountFor(A);
    const chunk = 64 * 1024;
    const chunks = 96; // 6 MiB
    const source = lazyStream(chunks, chunk);
    const response = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=pdf", "TMR-2026-001", {
      account: async () => account,
      store,
      open: async () => ({ body: source.stream, filename: "TMR-2026-001.pdf", contentType: "application/pdf" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="TMR-2026-001.pdf"');
    // The route returned before reading the file: at most one chunk has been made.
    expect(source.pulled()).toBeLessThanOrEqual(1);
    const reader = response.body!.getReader();
    let total = 0;
    let index = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let offset = 0; offset < value.length; offset += 4096) {
        expect(value[offset]).toBe(Math.floor((total + offset) / chunk) % 251);
      }
      total += value.length;
      index += 1;
    }
    expect(total).toBe(chunks * chunk);
    expect(total).toBeGreaterThan(5 * 1024 * 1024);
    expect(source.pulled()).toBe(chunks);
    expect(index).toBeGreaterThan(1);
  });

  it("serves the viewer's PDF inline through the same check, streamed and private", async () => {
    const account = await accountFor(A);
    const calls: [string, string, ReportFormat][] = [];
    const source = lazyStream(96, 64 * 1024);
    const response = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=pdf&view=1&customer=" + B, "TMR-2026-001", {
      account: async () => account,
      store,
      open: async (customer, number, format) => {
        calls.push([customer.customerId, number, format]);
        return { body: source.stream, filename: `${number}.pdf`, contentType: "application/pdf" };
      },
    });
    expect(calls).toEqual([[A, "TMR-2026-001", "pdf"]]);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="TMR-2026-001.pdf"');
    expect(response.headers.get("location")).toBeNull();
    // Streamed: nothing beyond the first chunk was read before the route answered.
    expect(source.pulled()).toBeLessThanOrEqual(1);
    expect((await response.arrayBuffer()).byteLength).toBe(96 * 64 * 1024);
    expect(source.pulled()).toBe(96);
  });

  it("answers the view variant 401 signed out and 404 when the check refuses, the same as download", async () => {
    const account = await accountFor(A);
    let opened = 0;
    const refuse = async () => {
      opened += 1;
      return null;
    };
    const signedOut = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=pdf&view=1", "TMR-2026-001", {
      account: async () => null,
      store,
      open: refuse,
    });
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("cache-control")).toBe("private, no-store");
    const refused = await downloadReport("http://portal.test/api/reports/TMR-2026-002?format=pdf&view=1", "TMR-2026-002", {
      account: async () => account,
      store,
      open: refuse,
    });
    const download = await downloadReport("http://portal.test/api/reports/TMR-2026-002?format=pdf", "TMR-2026-002", {
      account: async () => account,
      store,
      open: refuse,
    });
    expect([refused.status, download.status]).toEqual([404, 404]);
    expect(await refused.text()).toBe(await download.text());
    expect(refused.headers.get("cache-control")).toBe("private, no-store");
    expect(opened).toBe(2);
    // Only the PDF can be viewed inline, and only with view=1.
    for (const query of ["format=csv&view=1", "format=pdf&view=0", "format=pdf&view=true", "format=pdf&view="]) {
      const response = await downloadReport(`http://portal.test/api/reports/TMR-2026-001?${query}`, "TMR-2026-001", {
        account: async () => account,
        store,
        open: async () => ({ body: streamOf(1, 1), filename: "x", contentType: "application/pdf" }),
      });
      expect(response.status, query).toBe(404);
    }
  });

  it("answers 500 without details when storage fails", async () => {
    const account = await accountFor(A);
    const response = await downloadReport("http://portal.test/api/reports/TMR-2026-001?format=pdf", "TMR-2026-001", {
      account: async () => account,
      store,
      open: async () => {
        throw new Error("reports/secret-key AccessDenied");
      },
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("reads only this customer's worker key for the asked format", () => {
    expect(isCustomerReportKey(A, `reports/${A}/${EXPORT}.pdf`, "pdf")).toBe(true);
    expect(isCustomerReportKey(A, `reports/${A}/${EXPORT}.csv`, "csv")).toBe(true);
    expect(isCustomerReportKey(A, `reports/${A}/${EXPORT}.csv`, "pdf")).toBe(false);
    expect(isCustomerReportKey(A, `reports/${B}/${EXPORT}.pdf`, "pdf")).toBe(false);
    expect(isCustomerReportKey(A, `reports/${A}/../${B}/${EXPORT}.pdf`, "pdf")).toBe(false);
    expect(isCustomerReportKey(A, `documents/${A}/${EXPORT}.pdf`, "pdf")).toBe(false);
    expect(isCustomerReportKey(A, `reports/${A}/${EXPORT}.pdf.exe`, "pdf")).toBe(false);
    expect(isCustomerReportKey(A, "reports/a.pdf", "pdf")).toBe(false);
  });
});
