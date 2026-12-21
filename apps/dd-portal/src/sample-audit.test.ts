import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import type { SampleDb } from "portal/sample-db";
import type { SampleStore } from "portal/sample-store";
import { site } from "ui";
import { isApiPath, isPublicPath, unsignedRedirect } from "./auth/gate";
import { ID_COOKIE, REFRESH_COOKIE } from "./auth/cookies";
import { clientAddress, dailyLimit, finalizeSample, hashToken, ipHash, openSample, sampleIntakeOpen, sampleLinks, signSample, type SampleDeps } from "./sample-audit";
import { FINALIZE_WAITS_MS } from "./sample-send";
import { addSamplePicks, sendLabel } from "./sample-pick";
import { SAMPLE_LIMITS_HINT, SAMPLE_REASSURANCE, SAMPLE_REFUSED, SAMPLE_RETENTION, SAMPLE_STATEMENT, SAMPLE_STILL_CHECKING } from "./sample-text";

const refresh = vi.hoisted(() => vi.fn(async () => null));
vi.mock("./auth/cognito", () => ({ refreshTokens: refresh }));
const { middleware } = await import("./middleware");

const SALT = "0123456789abcdef0123456789abcdef";
const SUB = "11111111-1111-4111-8111-111111111111";
const FILE = "33333333-3333-4333-8333-333333333333";
const TOKEN = "A".repeat(43);

describe("the public paths", () => {
  it("opens exactly /sample-audit, /api/sample-audit and /api/sample-audit/*", () => {
    for (const open of ["/sample-audit", "/api/sample-audit", "/api/sample-audit/sign", "/api/sample-audit/finalize"]) expect(isPublicPath(open), open).toBe(true);
    for (const closed of [
      "/sample-audit-x",
      "/sample-auditx",
      "/sample-audit/",
      "/sample-audit/x",
      "/Sample-Audit",
      "/api/sample-auditx",
      "/api/sample-audit-x/sign",
      "/api/sample-audits",
      "/api/uploads",
      "/api/reports/1",
      "/x/api/sample-audit/sign",
      "/",
      "/upload",
    ]) {
      expect(isPublicPath(closed), closed).toBe(false);
    }
  });

  it("lets a public request through without reading, refreshing or clearing a session cookie", async () => {
    for (const path of ["/sample-audit", "/api/sample-audit", "/api/sample-audit/sign", "/api/sample-audit/finalize"]) {
      refresh.mockClear();
      const request = new NextRequest(`http://portal.test${path}`, { method: path.startsWith("/api") ? "POST" : "GET" });
      request.cookies.set(ID_COOKIE, "not-a-valid-token");
      request.cookies.set(REFRESH_COOKIE, "a-refresh-token");
      const response = await middleware(request);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("x-middleware-next"), path).toBe("1");
      expect(response.headers.get("location"), path).toBeNull();
      expect(response.headers.get("set-cookie"), path).toBeNull();
      expect(refresh, path).not.toHaveBeenCalled();
    }
  });

  it("still asks for a session one character away", async () => {
    for (const page of ["/sample-audit-x", "/sample-auditx", "/sample-audit/x"]) {
      expect(unsignedRedirect(page, false), page).toBe("/sign-in");
      const response = await middleware(new NextRequest(`http://portal.test${page}`));
      expect(response.status, page).toBe(307);
      expect(response.headers.get("location"), page).toBe("http://portal.test/sign-in");
    }
    for (const api of ["/api/sample-auditx", "/api/sample-audit-x/sign", "/api/sample-audits/sign"]) {
      expect(isApiPath(api)).toBe(true);
      const response = await middleware(new NextRequest(`http://portal.test${api}`, { method: "POST" }));
      expect(response.status, api).toBe(401);
    }
  });
});

describe("the client address", () => {
  const headers = (values: Record<string, string>) => new Headers(values);

  it("comes from x-vercel-forwarded-for on Vercel, and never from x-forwarded-for or x-real-ip", () => {
    const vercel = { VERCEL: "1" };
    expect(clientAddress(headers({ "x-vercel-forwarded-for": "203.0.113.7", "x-forwarded-for": "10.0.0.1", "x-real-ip": "10.0.0.2" }), vercel)).toBe("203.0.113.7");
    expect(clientAddress(headers({ "x-vercel-forwarded-for": "203.0.113.7, 70.1.1.1" }), vercel)).toBe("203.0.113.7");
    expect(clientAddress(headers({ "x-vercel-forwarded-for": "2001:DB8::1" }), vercel)).toBe("2001:db8::1");
    // Only the spoofable headers: no address, so the route refuses.
    expect(clientAddress(headers({ "x-forwarded-for": "10.0.0.1", "x-real-ip": "10.0.0.2", forwarded: "for=10.0.0.3" }), vercel)).toBeNull();
    expect(clientAddress(headers({ "x-vercel-forwarded-for": "not an address" }), vercel)).toBeNull();
    expect(clientAddress(headers({}), vercel)).toBeNull();
  });

  it("is refused off Vercel, except on a development server", () => {
    const spoof = headers({ "x-vercel-forwarded-for": "203.0.113.7", "x-forwarded-for": "10.0.0.1" });
    expect(clientAddress(spoof, { NODE_ENV: "production" })).toBeNull();
    expect(clientAddress(spoof, {})).toBeNull();
    expect(clientAddress(spoof, { NODE_ENV: "development" })).toBe("127.0.0.1");
  });

  it("is stored as an HMAC with the salt, and not at all without one", () => {
    const hashed = ipHash("203.0.113.7", { SAMPLE_AUDIT_IP_SALT: SALT });
    expect(hashed).toMatch(/^[0-9a-f]{64}$/);
    expect(hashed).not.toBe(ipHash("203.0.113.7", { SAMPLE_AUDIT_IP_SALT: `${SALT}x` }));
    expect(hashed).not.toBe(ipHash("203.0.113.8", { SAMPLE_AUDIT_IP_SALT: SALT }));
    expect(ipHash("203.0.113.7", {})).toBeNull();
    expect(ipHash("203.0.113.7", { SAMPLE_AUDIT_IP_SALT: "" })).toBeNull();
    expect(ipHash("203.0.113.7", { SAMPLE_AUDIT_IP_SALT: "short" })).toBeNull();
  });
});

describe("the switches", () => {
  it("takes submissions only when switched on, and never in production with placeholder wording", () => {
    expect(SAMPLE_STATEMENT.final).toBe(true);
    expect(sampleIntakeOpen({})).toBe(false);
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "true" })).toBe(false);
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "on" })).toBe(true);
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "on", VERCEL_ENV: "preview" })).toBe(true);
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "on", VERCEL_ENV: "production" })).toBe(false);
    // Round 1: production also needs SITE_URL, because the privacy policy link beside the checkbox is built from it.
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "on", VERCEL_ENV: "production" }, true)).toBe(false);
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "on", VERCEL_ENV: "production", SITE_URL: "https://www.tidemark.test" }, true)).toBe(true);
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "on", VERCEL_ENV: "production", SITE_URL: "https://www.tidemark.test" }, false)).toBe(false);
    // With the final statement as the default, production opens once SITE_URL is set.
    expect(sampleIntakeOpen({ SAMPLE_AUDIT_INTAKE: "on", VERCEL_ENV: "production", SITE_URL: "https://www.tidemark.test" })).toBe(true);
  });

  it("uses the final confidentiality statement", () => {
    expect(SAMPLE_STATEMENT.version).toBe("final-2026-12-18");
    expect(SAMPLE_STATEMENT.text).toBe(
      "I'm authorized to share these invoices. Tidemark may use them only to prepare my sample audit, and deletes them after 30 days unless we become a customer.",
    );
  });

  it("builds the page's links only from a plain https URL and a plain address", () => {
    expect(sampleLinks({})).toEqual({ site: null, privacy: null, handling: null, book: null, email: null });
    expect(sampleLinks({ SITE_URL: "https://www.tidemark.test", BOOK_CALL_URL: "https://cal.test/tidemark/intro", SAMPLE_AUDIT_FROM: "audits@tidemarkaudit.com" })).toEqual({
      site: "https://www.tidemark.test/",
      privacy: "https://www.tidemark.test/privacy",
      handling: "https://www.tidemark.test/invoice-handling",
      book: "https://cal.test/tidemark/intro",
      email: "audits@tidemarkaudit.com",
    });
    for (const bad of ["javascript:alert(1)", "http://www.tidemark.test", "//evil.test", "www.tidemark.test", "https://user:pw@evil.test", ""]) {
      expect(sampleLinks({ SITE_URL: bad, BOOK_CALL_URL: bad }), bad).toMatchObject({ site: null, privacy: null, handling: null, book: null });
    }
    // A reserved placeholder address (.test, .example, example.com) is never shown as the contact address.
    for (const bad of ["Audits <audits@tidemark.test>", "audits@tidemark.test, x@evil.test", "audits", "audits@tidemark.test", "disputes@tidemark.example", "ops@example.com"]) expect(sampleLinks({ SAMPLE_AUDIT_FROM: bad }).email, bad).toBeNull();
  });

  it("reads the global daily limit, falling back to 30", () => {
    expect(dailyLimit({})).toBe(30);
    expect(dailyLimit({ SAMPLE_AUDIT_DAILY_LIMIT: "75" })).toBe(75);
    for (const bad of ["0", "-1", "1001", "ten", "1e3", ""]) expect(dailyLimit({ SAMPLE_AUDIT_DAILY_LIMIT: bad }), bad).toBe(30);
  });
});

describe("the routes, before the database", () => {
  const never = (): never => {
    throw new Error("the database must not be reached");
  };
  const store: SampleStore = { sign: never, head: never, firstBytes: never, keep: never };
  function deps(env: Record<string, string> = {}, db: Partial<SampleDb> = {}): SampleDeps & { opened: unknown[] } {
    const opened: unknown[] = [];
    return {
      opened,
      env: { VERCEL: "1", SAMPLE_AUDIT_INTAKE: "on", SAMPLE_AUDIT_IP_SALT: SALT, ...env },
      db: (run) =>
        run(
          new Proxy(db as SampleDb, {
            get: (target, name: string) => {
              if (name === "open" && target.open === undefined) {
                return async (input: unknown) => {
                  opened.push(input);
                  return { outcome: "opened", submissionId: SUB, files: [{ id: FILE, name: "a.pdf", size: 100 }] };
                };
              }
              return (target as unknown as Record<string, unknown>)[name] ?? never;
            },
          }),
        ),
      store: () => store,
      mailer: () => null,
      log: () => undefined,
      newToken: () => TOKEN,
    };
  }
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    new Request(`https://portal.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vercel-forwarded-for": "203.0.113.7", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const form = (overrides: Record<string, unknown> = {}) => ({
    email: "dana@harborhome.com",
    name: "Dana Reyes",
    company: "Harbor Home Goods",
    statement: SAMPLE_STATEMENT.version,
    website: "",
    files: [{ name: "a.pdf", size: 100, type: "application/pdf" }],
    ...overrides,
  });
  const errorOf = async (response: Response) => ((await response.json()) as { error?: string }).error;

  it("answers 503 at every route while intake is off, without reading the request", async () => {
    for (const env of [{ SAMPLE_AUDIT_INTAKE: "" }, { VERCEL_ENV: "production" }]) {
      const d = deps(env);
      for (const run of [openSample, signSample, finalizeSample]) {
        const response = await run(post("/api/sample-audit", form()), d);
        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      }
      expect(d.opened).toHaveLength(0);
    }
  });

  it("opens with a token whose sha256 is all the database gets", async () => {
    const d = deps();
    const response = await openSample(post("/api/sample-audit", form({ email: " Dana@HarborHome.com " })), d);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ submissionId: SUB, token: TOKEN, files: [{ id: FILE, name: "a.pdf" }] });
    const input = d.opened[0] as { tokenHash: Buffer; email: string; ipHash: string; statementVersion: string; dailyLimit: number; files: unknown[] };
    expect(input.tokenHash.equals(hashToken(TOKEN))).toBe(true);
    expect(JSON.stringify(input)).not.toContain(TOKEN);
    expect(JSON.stringify(input)).not.toContain("203.0.113.7");
    expect(input).toMatchObject({ email: "dana@harborhome.com", ipHash: ipHash("203.0.113.7", { SAMPLE_AUDIT_IP_SALT: SALT }), statementVersion: SAMPLE_STATEMENT.version, dailyLimit: 30 });
    expect(input.files).toEqual([{ name: "a.pdf", size: 100 }]);
  });

  it("fails closed without a salt, without a trusted address, and without S3", async () => {
    const cases: [SampleDeps & { opened: unknown[] }, Record<string, string>][] = [
      [deps({ SAMPLE_AUDIT_IP_SALT: "" }), {}],
      [deps({ VERCEL: "" }), {}],
      [deps(), { "x-vercel-forwarded-for": "" }],
      [{ ...deps(), store: () => null }, {}],
    ];
    for (const [d, headers] of cases) {
      const response = await openSample(post("/api/sample-audit", form(), { "x-forwarded-for": "10.0.0.1", ...headers }), d);
      expect(response.status).toBe(503);
      expect(await errorOf(response)).toBe(SAMPLE_REFUSED.unavailable);
      expect(d.opened).toHaveLength(0);
    }
  });

  it("refuses bad forms before the database", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ email: "" }, SAMPLE_REFUSED.fields],
      [{ name: "   " }, SAMPLE_REFUSED.fields],
      [{ company: "x".repeat(151) }, SAMPLE_REFUSED.fields],
      [{ name: "x".repeat(101) }, SAMPLE_REFUSED.fields],
      [{ email: `${"x".repeat(250)}@b.co` }, SAMPLE_REFUSED.fields],
      [{ email: "dana" }, SAMPLE_REFUSED.email],
      [{ email: "dana@harborhome.com, other@x.co" }, SAMPLE_REFUSED.email],
      [{ statement: undefined }, SAMPLE_REFUSED.statement],
      [{ statement: "some-other-version" }, SAMPLE_REFUSED.statement],
      [{ statement: true }, SAMPLE_REFUSED.statement],
      [{ files: [] }, SAMPLE_REFUSED.noFiles],
      [{ files: "a.pdf" }, SAMPLE_REFUSED.noFiles],
      [{ files: Array.from({ length: 11 }, (_, i) => ({ name: `${i}.pdf`, size: 100, type: "" })) }, SAMPLE_REFUSED.tooMany],
      [{ files: [{ name: "a.exe", size: 100, type: "" }] }, SAMPLE_REFUSED.badFile],
      [{ files: [{ name: "a.pdf", size: 25 * 1024 * 1024 + 1, type: "" }] }, SAMPLE_REFUSED.badFile],
      [{ files: [{ name: "a.pdf", size: 1, type: "" }] }, SAMPLE_REFUSED.badFile],
      [{ files: Array.from({ length: 5 }, (_, i) => ({ name: `${i}.pdf`, size: 25 * 1024 * 1024, type: "" })) }, SAMPLE_REFUSED.tooBig],
    ];
    for (const [overrides, message] of cases) {
      const d = deps();
      const response = await openSample(post("/api/sample-audit", form(overrides)), d);
      expect(response.status, message).toBe(400);
      expect(await errorOf(response)).toBe(message);
      expect(d.opened).toHaveLength(0);
    }
  });

  it("refuses a body over 16 KB, whatever Content-Length says", async () => {
    const big = JSON.stringify(form({ company: "x".repeat(20_000) }));
    for (const headers of [{}, { "content-length": "10" }]) {
      const d = deps();
      const request = new Request("https://portal.test/api/sample-audit", {
        method: "POST",
        headers: { "x-vercel-forwarded-for": "203.0.113.7", ...headers },
        body: new Blob([big]).stream(),
        duplex: "half",
      } as RequestInit);
      const response = await openSample(request, d);
      expect(response.status).toBe(400);
      expect(d.opened).toHaveLength(0);
    }
    expect((await openSample(post("/api/sample-audit", "{not json"), deps())).status).toBe(400);
    expect((await signSample(post("/api/sample-audit/sign", "x".repeat(17_000)), deps())).status).toBe(400);
  });

  it("answers a filled honeypot like a success and touches nothing", async () => {
    const d = deps();
    const response = await openSample(post("/api/sample-audit", form({ website: "https://spam.example", email: "" })), d);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { submissionId: string; token: string; files: { id: string; name: string }[] };
    expect(body.token).toBe(TOKEN);
    expect(body.files.map((file) => file.name)).toEqual(["a.pdf"]);
    expect(d.opened).toHaveLength(0);
  });

  it("says only that there were too many requests, whichever limit was hit", async () => {
    for (const outcome of ["limited_ip", "limited_email", "limited_global"] as const) {
      const response = await openSample(post("/api/sample-audit", form()), deps({}, { open: async () => ({ outcome }) }));
      expect(response.status).toBe(429);
      expect(await errorOf(response)).toBe(SAMPLE_REFUSED.limited);
    }
  });

  it("needs a well-formed id, token and file id to sign or finalize", async () => {
    const d = deps();
    for (const body of [
      {},
      { submissionId: SUB, fileId: FILE },
      { submissionId: SUB, token: "short", fileId: FILE },
      { submissionId: "../x", token: TOKEN, fileId: FILE },
      { submissionId: SUB, token: TOKEN, fileId: "../../documents/x" },
      { submissionId: SUB, token: TOKEN },
      { submissionId: SUB, token: [TOKEN], fileId: FILE },
    ]) {
      expect((await signSample(post("/api/sample-audit/sign", body), d)).status).toBe(400);
    }
    for (const body of [{}, { submissionId: SUB }, { token: TOKEN }, { submissionId: SUB, token: `${TOKEN}=` }]) {
      expect((await finalizeSample(post("/api/sample-audit/finalize", body), d)).status).toBe(400);
    }
  });

  it("signs the incoming key for that submission and file, capped at the declared size", async () => {
    const signed: [string, number][] = [];
    const d = {
      ...deps({}, { sign: async () => ({ outcome: "ok", declaredSize: 4321 }) }),
      store: () => ({ ...store, sign: async (key: string, max: number) => (signed.push([key, max]), { url: "https://bucket.test/", fields: {} }) }),
    };
    const response = await signSample(post("/api/sample-audit/sign", { submissionId: SUB, token: TOKEN, fileId: FILE }), d);
    expect(response.status).toBe(200);
    expect(signed).toEqual([[`samples/incoming/${SUB}/${FILE}.pdf`, 4321]]);
    const refusals = { unknown: 404, closed: 409, limit: 429 } as const;
    for (const [outcome, status] of Object.entries(refusals)) {
      const refused = await signSample(
        post("/api/sample-audit/sign", { submissionId: SUB, token: TOKEN, fileId: FILE }),
        deps({}, { sign: async () => ({ outcome: outcome as keyof typeof refusals }) }),
      );
      expect(refused.status).toBe(status);
    }
  });
});

describe("the file list", () => {
  it("takes up to 10 PDFs and 100 MB, and lists the rest as not included", () => {
    const mb = 1024 * 1024;
    const picks = addSamplePicks([], [
      ...Array.from({ length: 10 }, (_, i) => ({ name: `inv-${i}.pdf`, size: mb, type: "application/pdf" })),
      { name: "eleventh.pdf", size: mb, type: "application/pdf" },
      { name: "notes.docx", size: mb, type: "" },
    ], (i) => `k${i}`);
    expect(picks.filter((row) => row.problem === null)).toHaveLength(10);
    expect(picks[10]?.problem).toBe(SAMPLE_REFUSED.tooMany);
    expect(picks[11]?.problem).toBe("Only PDF files can be uploaded.");
    const heavy = addSamplePicks([], Array.from({ length: 5 }, (_, i) => ({ name: `big-${i}.pdf`, size: 24 * mb, type: "" })), (i) => `k${i}`);
    expect(heavy.map((row) => row.problem)).toEqual([null, null, null, null, SAMPLE_REFUSED.tooBig]);
    expect(sendLabel(0)).toBe("Send invoices for review");
    expect(sendLabel(1)).toBe("Send 1 invoice for review");
    expect(sendLabel(6)).toBe("Send 6 invoices for review");
  });
});

describe("the page's words", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const form = readFileSync(path.join(here, "sample-form.tsx"), "utf8");
  const page = readFileSync(path.join(here, "app/sample-audit/page.tsx"), "utf8");

  it("shows both size limits, the reassurance line, the privacy and invoice handling links and the contact fallback", () => {
    expect(SAMPLE_LIMITS_HINT).toContain("25 MB each");
    expect(SAMPLE_LIMITS_HINT).toContain("100 MB together");
    expect(form).toContain("hint={SAMPLE_LIMITS_HINT}");
    expect(SAMPLE_REASSURANCE).toBe("No charge and no commitment. We never contact a carrier without your written authorization.");
    expect(form).toContain("{SAMPLE_REASSURANCE}");
    expect(form).toContain("href={links.privacy}");
    expect(form).toContain("href={links.handling}");
    expect(form).toContain("problem.contact ? <SampleContact links={links} />");
    expect(page).toContain("<SampleContact links={links} />");
    expect(page).toContain('href={links.site} aria-label="Tidemark home"');
    expect(SAMPLE_REFUSED.limited).toContain("email us");
    expect(SAMPLE_REFUSED.limited).toContain("in the last 24 hours");
    expect(SAMPLE_REFUSED.limited).not.toMatch(/today|tomorrow/i);
    expect(SAMPLE_REFUSED.unavailable).toContain("email us");
  });

  it("says files go after 30 days and never promises an earlier or exact time", () => {
    expect(SAMPLE_RETENTION).toContain("after 30 days");
    for (const text of [form, page, readFileSync(path.join(here, "sample-text.ts"), "utf8").replace(/\/\*[^]*?\*\//g, "")]) {
      expect(text).not.toMatch(/keep these files 30 days|within 30 days|exactly 30|31 days/i);
    }
  });

  it("keeps the submission in memory only, and asks for longer than the 2-minute stale lease", () => {
    expect(FINALIZE_WAITS_MS.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(120_000);
    expect(SAMPLE_STILL_CHECKING).toContain("two minutes");
    expect(SAMPLE_REFUSED.resume).toContain("Wait two minutes");
    const send = readFileSync(path.join(here, "sample-send.ts"), "utf8");
    for (const text of [form, send]) expect(text).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB|location\.|history\./);
  });
});

describe("the page's colors", () => {
  it("come only from the public site tokens in the kit", () => {
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "app/sample-audit/sample-audit.css"), "utf8");
    const known = new Set(Object.keys(site).map((key) => `--site-${key.replace(/[A-Z0-9]/g, (letter) => `-${letter.toLowerCase()}`)}`));
    known.add("--tm-font-serif");
    const used = [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1] ?? "");
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !known.has(name))).toEqual([]);
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b|\b(rgba?|hsla?)\(/);
  });
});
