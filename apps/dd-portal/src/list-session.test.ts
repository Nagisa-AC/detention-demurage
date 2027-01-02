import { NextRequest } from "next/server";
import { isPortalCustomer, resolvePortalCustomer, type PortalAccount } from "portal";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Saved list filters are tied to the signed-in session (PR 158, second review). This file covers the
// server's half: the cookie's life, and the one-way value the browser is given. The browser's half is in
// workspace-behavior.test.ts.

const jar = new Map<string, { value: string; maxAge: number }>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) && jar.get(name)?.value !== "" ? { value: jar.get(name)?.value } : undefined),
    set: (name: string, value: string, options: { maxAge: number }) => void jar.set(name, { value, maxAge: options.maxAge }),
  }),
}));
const verified = new Map<string, string>();
vi.mock("portal/verify", () => ({ verifyPortalIdToken: async (token: string) => (verified.has(token) ? { sub: verified.get(token), email: null } : null) }));
const refreshTokens = vi.fn();
vi.mock("./auth/cognito", () => ({ refreshTokens, revokeRefreshToken: vi.fn() }));

const { ACCESS_COOKIE, ID_COOKIE, LIST_COOKIE, REFRESH_COOKIE } = await import("./auth/cookies");
const { clearSession, writeSession } = await import("./auth/session");
const { listSessionOf } = await import("./list-session");
const { middleware } = await import("./middleware");

const tokens = (name: string) => ({ idToken: `id-${name}`, accessToken: `access-${name}`, refreshToken: `refresh-${name}`, expiresIn: 3600 });

async function account(sub: string, customerId: string): Promise<PortalAccount> {
  const found = await resolvePortalCustomer("token", { verify: async () => ({ sub, email: `${sub}@harbor.example` }), lookup: async () => customerId });
  if (found === null || !isPortalCustomer(found.customer)) throw new Error("no account");
  return found;
}
const A = "0b6a6c1e-6f43-4c1a-9a51-2d7e3c9b4a11";
const B = "9c2d4e7f-1a3b-4c5d-8e6f-7a8b9c0d1e22";

function request(path: string, cookies: Record<string, string>): NextRequest {
  const made = new NextRequest(`http://portal.test${path}`);
  for (const [name, value] of Object.entries(cookies)) made.cookies.set(name, value);
  return made;
}

beforeEach(() => {
  jar.clear();
  verified.clear();
  refreshTokens.mockReset();
});

describe("the list session cookie", () => {
  it("is new and random at every sign-in, and is cleared at sign-out", async () => {
    await writeSession(tokens("a"));
    const first = jar.get(LIST_COOKIE);
    expect(first?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first?.maxAge).toBe(60 * 60 * 24 * 30);
    await writeSession(tokens("a"));
    // The same person signing in again is a new session too.
    expect(jar.get(LIST_COOKIE)?.value).not.toBe(first?.value);
    // It is not made from anything about the person.
    for (const part of ["id-a", "access-a", "refresh-a"]) expect(jar.get(LIST_COOKIE)?.value).not.toContain(part);
    await clearSession();
    expect(jar.get(LIST_COOKIE)).toEqual({ value: "", maxAge: 0 });
  });

  it("is cleared with the rest when a session has expired and cannot be refreshed", async () => {
    refreshTokens.mockResolvedValue(null);
    for (const path of ["/invoices", "/api/uploads"]) {
      const response = await middleware(request(path, { [ID_COOKIE]: "expired", [REFRESH_COOKIE]: "dead", [LIST_COOKIE]: "a".repeat(43) }));
      const cleared = response.cookies.get(LIST_COOKIE);
      expect(cleared?.value, path).toBe("");
      expect(cleared?.maxAge, path).toBe(0);
    }
  });

  it("keeps its value through an ordinary token refresh", async () => {
    refreshTokens.mockResolvedValue(tokens("fresh"));
    const response = await middleware(request("/invoices", { [ID_COOKIE]: "expired", [REFRESH_COOKIE]: "alive", [LIST_COOKIE]: "a".repeat(43) }));
    expect(response.status).toBe(307);
    expect(response.cookies.get(ID_COOKIE)?.value).toBe("id-fresh");
    expect(response.cookies.get(ACCESS_COOKIE)?.value).toBe("access-fresh");
    expect(response.cookies.get(LIST_COOKIE)?.value).toBe("a".repeat(43));
  });

  it("is given to a signed-in session that has none, and left alone when there is one", async () => {
    verified.set("good", "sub-a");
    const without = await middleware(request("/invoices", { [ID_COOKIE]: "good" }));
    expect(without.cookies.get(LIST_COOKIE)?.value).toMatch(/^[0-9a-f]{64}$/);
    const again = await middleware(request("/invoices", { [ID_COOKIE]: "good" }));
    expect(again.cookies.get(LIST_COOKIE)?.value).not.toBe(without.cookies.get(LIST_COOKIE)?.value);
    const kept = await middleware(request("/invoices", { [ID_COOKIE]: "good", [LIST_COOKIE]: "a".repeat(43) }));
    expect(kept.cookies.get(LIST_COOKIE)).toBeUndefined();
  });
});

describe("the value the browser ties saved filters to", () => {
  it("is the same for the same session and account, and changes with either", async () => {
    const a = await account("sub-a", A);
    const b = await account("sub-b", B);
    const cookie = "c".repeat(43);
    const value = listSessionOf(cookie, a);
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // A token refresh changes the tokens, not the cookie or the account.
    expect(listSessionOf(cookie, await account("sub-a", A))).toBe(value);
    // A new sign-in: another cookie.
    expect(listSessionOf("d".repeat(43), a)).not.toBe(value);
    // Another account under a cookie that was never cleared.
    expect(listSessionOf(cookie, b)).not.toBe(value);
    // One user moved to another customer.
    expect(listSessionOf(cookie, await account("sub-a", B))).not.toBe(value);
  });

  it("holds no email, sub, customer id or cookie, and is nothing without a cookie", async () => {
    const a = await account("sub-a", A);
    const cookie = "c".repeat(43);
    const value = listSessionOf(cookie, a) ?? "";
    for (const secret of ["sub-a", A, A.replaceAll("-", ""), "harbor", cookie, Buffer.from("sub-a").toString("base64url"), Buffer.from(A).toString("base64url")]) {
      expect(value, secret).not.toContain(secret);
    }
    expect(listSessionOf(null, a)).toBeNull();
    expect(listSessionOf("", a)).toBeNull();
    expect(listSessionOf("short", a)).toBeNull();
  });
});
