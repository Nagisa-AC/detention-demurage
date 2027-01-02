import { NextRequest } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { resolvePortalCustomer, type PortalAccount, type PortalCustomer } from "portal";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Two customers, each with its own verified sign-in. */
const PEOPLE = {
  "token-a": { sub: "sub-a", email: "dana@harbor.example", customerId: "0b6a6c1e-6f43-4c1a-9a51-2d7e3c9b4a11", name: "Harbor Home Goods" },
  "token-b": { sub: "sub-b", email: "lee@bayside.example", customerId: "9c2d4e7f-1a3b-4c5d-8e6f-7a8b9c0d1e22", name: "Bayside Imports" },
} as const;

const jar = new Map<string, string>();
const seen: string[] = [];

class Redirected extends Error {
  constructor(readonly to: string) {
    super(`redirect ${to}`);
  }
}

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined) }),
}));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Redirected(to);
  },
  usePathname: () => "/account",
}));

vi.mock("portal", async (actual) => {
  const real = await actual<typeof import("portal")>();
  return {
    ...real,
    // The real resolver, with a fake verifier: an unknown token is not signed in.
    resolvePortalRequest: async (token: string | null): Promise<PortalAccount | null> => {
      const person = token === null ? undefined : PEOPLE[token as keyof typeof PEOPLE];
      if (person === undefined) return null;
      return real.resolvePortalCustomer(token, { verify: async () => ({ sub: person.sub, email: person.email }), lookup: async () => person.customerId });
    },
    // portal_profile answers for the customer set on the transaction, and nothing else.
    withPortalQuery: async (customer: PortalCustomer, run: (views: { profile(): Promise<{ display_name: string } | null> }) => Promise<unknown>) => {
      seen.push(customer.customerId);
      const person = Object.values(PEOPLE).find((item) => item.customerId === customer.customerId);
      return run({ profile: async () => (person === undefined ? null : { display_name: person.name }) });
    },
  };
});

const { ID_COOKIE } = await import("./auth/cookies");
const { default: AccountPage } = await import("./app/(app)/account/page");
const { COMING_SOON, loadAccount } = await import("./account");
const { AccountView } = await import("./account-view");
const { middleware } = await import("./middleware");
const { navLinks, Shell } = await import("./shell");

async function pageAs(token: string | null): Promise<string> {
  jar.clear();
  if (token !== null) jar.set(ID_COOKIE, token);
  return renderToStaticMarkup(await AccountPage());
}

beforeEach(() => {
  seen.length = 0;
});

describe("portal Account page", () => {
  it("shows the signed-in user's email, company, theme setting and sign out", async () => {
    const html = await pageAs("token-a");
    expect(html).toContain("Harbor Home Goods");
    expect(html).toContain("dana@harbor.example");
    expect(html).toContain('aria-label="Theme"');
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="light"/);
    expect(html).toContain(">Sign out</button>");
    expect(seen).toEqual([PEOPLE["token-a"].customerId]);
  });

  it("never shows another customer's details", async () => {
    const a = await pageAs("token-a");
    const b = await pageAs("token-b");
    expect(a).not.toContain("Bayside Imports");
    expect(a).not.toContain("lee@bayside.example");
    expect(b).toContain("Bayside Imports");
    expect(b).toContain("lee@bayside.example");
    expect(b).not.toContain("Harbor Home Goods");
    expect(b).not.toContain("dana@harbor.example");
    expect(seen).toEqual([PEOPLE["token-a"].customerId, PEOPLE["token-b"].customerId]);
  });

  it("sends a signed-out request to sign-in, and an unknown session to sign-out", async () => {
    const response = await middleware(new NextRequest("http://portal.test/account"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://portal.test/sign-in");
    await expect(pageAs(null)).rejects.toMatchObject({ to: "/sign-out" });
    await expect(pageAs("token-unknown")).rejects.toMatchObject({ to: "/sign-out" });
    expect(seen).toEqual([]);
  });

  it("marks every setting we don't have yet as Coming soon, with no button", () => {
    const html = renderToStaticMarkup(AccountView({ model: { email: "dana@harbor.example", company: "Harbor Home Goods" }, theme: "dark", signOutAction: "/sign-out" }));
    expect(COMING_SOON.map((item) => item.label)).toEqual([
      "People",
      "Companies",
      "Letter of authorization",
      "Email forwarding",
      "Accounting",
      "Plan and billing",
      "Security",
      "Notifications",
    ]);
    expect(html.match(/>Coming soon</g)).toHaveLength(COMING_SOON.length);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="dark"/);
  });

  it("says when the email or company name is not on file", async () => {
    const account = await resolvePortalCustomer("t", { verify: async () => ({ sub: "s", email: null }), lookup: async () => PEOPLE["token-a"].customerId });
    const blank = async (_customer: PortalCustomer, run: (views: { profile(): Promise<{ display_name: string }> }) => Promise<unknown>) =>
      run({ profile: async () => ({ display_name: " " }) });
    const model = await loadAccount(account!, blank as never);
    expect(model).toEqual({ email: null, company: null });
    const html = renderToStaticMarkup(AccountView({ model, theme: "light", signOutAction: "/sign-out" }));
    expect(html).toContain("Your account");
    expect(html).toContain("Email not on file");
    expect(html).toContain("Name not on file");
  });

  it("puts Account in the user area of the header, outside the main nav", () => {
    expect(navLinks("/account").map((link) => link.label)).not.toContain("Account");
    expect(navLinks("/account").some((link) => link.current)).toBe(false);
    const html = renderToStaticMarkup(createElement(Shell, { company: "Harbor Home Goods", children: null }));
    expect(html).toMatch(/<a class="w-profile" aria-label="Account" aria-current="page" href="\/account">|<a[^>]*class="w-profile"[^>]*aria-current="page"[^>]*>/);
    expect(html.indexOf('aria-label="Account"')).toBeGreaterThan(html.indexOf('aria-label="Workspace"'));
  });
});
