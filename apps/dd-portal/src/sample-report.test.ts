import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import type { SampleReportDb, SampleReportOpened, SampleReportStore } from "portal/sample-report";
import { isPublicPath } from "./auth/gate";
import { ID_COOKIE, REFRESH_COOKIE } from "./auth/cookies";
import { openSampleReport, SAMPLE_REPORT_LIMITED, SAMPLE_REPORT_REFUSED, SAMPLE_REPORT_UNAVAILABLE, type SampleReportDeps } from "./sample-report";

const refresh = vi.hoisted(() => vi.fn(async () => null));
vi.mock("./auth/cognito", () => ({ refreshTokens: refresh }));
const { middleware } = await import("./middleware");

const SALT = "0123456789abcdef0123456789abcdef";
const TOKEN = "Zx9_-".repeat(8) + "abc";
const KEY = "samples/reports/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.pdf";
const ENV = { VERCEL: "1", SAMPLE_AUDIT_IP_SALT: SALT };

function harness(opened: SampleReportOpened, options: { env?: Record<string, string | undefined>; file?: Uint8Array | null; store?: boolean } = {}) {
  const calls: { tokenHash: Buffer; ipHash: string }[] = [];
  const reads: string[] = [];
  const logs: string[] = [];
  const db: SampleReportDb = {
    async open(tokenHash, ipHash) {
      calls.push({ tokenHash, ipHash });
      return opened;
    },
  };
  const store: SampleReportStore = {
    async get(key) {
      reads.push(key);
      const file = options.file === undefined ? new Uint8Array([0x25, 0x50, 0x44, 0x46]) : options.file;
      return file === null ? null : new Response(Buffer.from(file)).body;
    },
  };
  const deps: SampleReportDeps = {
    env: options.env ?? ENV,
    db: async (run) => run(db),
    store: () => (options.store === false ? null : store),
    log: (line) => logs.push(line),
  };
  return { deps, calls, reads, logs };
}

function post(body: unknown, headers: Record<string, string> = { "x-vercel-forwarded-for": "203.0.113.9" }): Request {
  return new Request("https://portal.test/api/sample-report", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const OPENED: SampleReportOpened = { outcome: "opened", key: KEY, company: "Acme Imports, Inc.", reportNumber: "TMR-2026-001" };

describe("the private sample report route", () => {
  it("opens exactly /sample-report and /api/sample-report without a session, and nothing one character away", async () => {
    expect(isPublicPath("/sample-report")).toBe(true);
    expect(isPublicPath("/api/sample-report")).toBe(true);
    for (const closed of ["/sample-report/", "/sample-report/x", "/sample-reports", "/api/sample-report/x", "/api/sample-reports", "/Sample-Report"]) {
      expect(isPublicPath(closed), closed).toBe(false);
    }
    for (const page of ["/sample-report", "/api/sample-report"]) {
      refresh.mockClear();
      const request = new NextRequest(`http://portal.test${page}`, { method: page.startsWith("/api") ? "POST" : "GET" });
      request.cookies.set(ID_COOKIE, "not-a-valid-token");
      request.cookies.set(REFRESH_COOKIE, "a-refresh-token");
      const response = await middleware(request);
      expect(response.headers.get("x-middleware-next"), page).toBe("1");
      expect(response.headers.get("set-cookie"), page).toBeNull();
      expect(refresh, page).not.toHaveBeenCalled();
    }
    const near = await middleware(new NextRequest("http://portal.test/api/sample-report/x", { method: "POST" }));
    expect(near.status).toBe(401);
  });

  it("streams the one PDF the database named, with no-store, noindex and no-referrer, and sends only the token's hash", async () => {
    const { deps, calls, reads } = harness(OPENED);
    const response = await openSampleReport(post({ token: TOKEN }), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="TMR-2026-001.pdf"');
    expect(decodeURIComponent(response.headers.get("x-report-company") ?? "")).toBe("Acme Imports, Inc.");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tokenHash).toEqual(createHash("sha256").update(TOKEN).digest());
    expect(calls[0]?.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]?.ipHash).not.toContain("203.0.113.9");
    expect(reads).toEqual([KEY]);
  });

  it("never writes the token, the address or the key to a log", async () => {
    const spies = [vi.spyOn(console, "info"), vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    try {
      const lines: string[] = [];
      for (const opened of [OPENED, { outcome: "refused" } as const, { outcome: "limited" } as const]) {
        const { deps } = harness(opened);
        delete deps.log;
        await openSampleReport(post({ token: TOKEN }), deps);
        const { deps: logged, logs } = harness(opened);
        await openSampleReport(post({ token: TOKEN }), logged);
        lines.push(...logs);
      }
      const printed = spies.flatMap((spy) => spy.mock.calls.flat().map(String));
      expect(printed.sort()).toEqual(["sample report: limited", "sample report: opened", "sample report: refused"]);
      expect(lines.sort()).toEqual(["sample report: limited", "sample report: opened", "sample report: refused"]);
      for (const line of [...printed, ...lines]) {
        expect(line).not.toContain(TOKEN);
        expect(line).not.toContain("203.0.113.9");
        expect(line).not.toContain("samples/");
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("answers every refusal the same way, and a missing file like a refusal", async () => {
    const refused = harness({ outcome: "refused" });
    const one = await openSampleReport(post({ token: TOKEN }), refused.deps);
    expect(one.status).toBe(404);
    expect(await one.json()).toEqual({ error: SAMPLE_REPORT_REFUSED });
    expect(one.headers.get("cache-control")).toBe("private, no-store");
    expect(refused.reads).toEqual([]);
    const missing = harness(OPENED, { file: null });
    const two = await openSampleReport(post({ token: TOKEN }), missing.deps);
    expect(two.status).toBe(404);
    expect(await two.json()).toEqual({ error: SAMPLE_REPORT_REFUSED });
    const limited = await openSampleReport(post({ token: TOKEN }), harness({ outcome: "limited" }).deps);
    expect(limited.status).toBe(429);
    // No refusal names the company, the report or an amount, in its body or its headers.
    for (const answer of [refused, missing, harness({ outcome: "limited" })]) {
      const response = await openSampleReport(post({ token: TOKEN }), answer.deps);
      const all = `${JSON.stringify([...response.headers])} ${await response.text()}`;
      for (const secret of ["Acme", "TMR-", "$", "x-report-company", "content-disposition"]) expect(all).not.toContain(secret);
    }
    expect(await limited.json()).toEqual({ error: SAMPLE_REPORT_LIMITED });
  });

  it("refuses a malformed body or token before the database, and fails closed without the salt, an address or a bucket", async () => {
    for (const body of ["", "{", "[]", JSON.stringify({ token: "short" }), JSON.stringify({ token: `${TOKEN}x` }), JSON.stringify({ token: 7 }), "x".repeat(300)]) {
      const { deps, calls } = harness(OPENED);
      const response = await openSampleReport(post(body), deps);
      expect(response.status, body).toBe(404);
      expect(calls, body).toEqual([]);
    }
    for (const [env, headers, store] of [
      [{ VERCEL: "1" }, undefined, true],
      [{ VERCEL: "1", SAMPLE_AUDIT_IP_SALT: "short" }, undefined, true],
      [ENV, {}, true],
      [ENV, undefined, false],
    ] as const) {
      const { deps, calls } = harness(OPENED, { env, store });
      const response = await openSampleReport(post({ token: TOKEN }, headers), deps);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: SAMPLE_REPORT_UNAVAILABLE });
      expect(calls).toEqual([]);
    }
  });

  it("the page keeps the token in the fragment, posts it without credentials, and sets no-store, no-referrer and noindex", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const view = readFileSync(path.join(here, "sample-report-view.tsx"), "utf8");
    expect(view).toContain("window.location.hash");
    expect(view).toContain('credentials: "omit"');
    expect(view).toContain('referrerPolicy: "no-referrer"');
    expect(view).not.toMatch(/searchParams|location\.search/);
    const config = readFileSync(path.join(here, "../next.config.ts"), "utf8");
    const block = config.slice(config.indexOf('source: "/sample-report"'));
    expect(block).toContain('{ key: "Cache-Control", value: "private, no-store" }');
    expect(block).toContain('{ key: "Referrer-Policy", value: "no-referrer" }');
    expect(block).toContain('{ key: "X-Robots-Tag", value: "noindex, nofollow" }');
  });
});
