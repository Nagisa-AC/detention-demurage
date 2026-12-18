import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jar = new Map<string, string>();
const requestHeaders = new Headers();

class Redirected extends Error {
  constructor(readonly to: string) {
    super(`redirect ${to}`);
  }
}

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    set: (name: string, value: string) => {
      jar.set(name, value);
    },
  }),
  headers: async () => requestHeaders,
}));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Redirected(to);
  },
}));

vi.mock("portal", async (actual) => ({
  ...(await actual<typeof import("portal")>()),
  resolvePortalRequest: async (token: string | null) =>
    token === "id" ? { sub: "sub-a", email: "dana@harbor.example", customerId: "0b6a6c1e-6f43-4c1a-9a51-2d7e3c9b4a11" } : null,
}));

const { setAuthFetch } = await import("../../auth/cognito");
const { CHALLENGE_COOKIE, EMAIL_COOKIE, OFFER_PASSKEY_COOKIE } = await import("../../auth/cookies");
const { submitCode } = await import("./actions");

const OLD = "dd-portal-phi.vercel.app";
const NEW = "portal.tidemarkaudit.com";
const TOKENS = { AuthenticationResult: { IdToken: "id", AccessToken: "access", RefreshToken: "refresh", ExpiresIn: 3600 } };

/** The email code is accepted; ListWebAuthnCredentials answers with `passkeys` (or fails when it is null). */
function cognito(passkeys: Record<string, unknown> | null): string[] {
  const actions: string[] = [];
  setAuthFetch(async (_input, init) => {
    const action = new Headers(init?.headers).get("x-amz-target")?.split(".")[1] ?? "";
    actions.push(action);
    if (action === "RespondToAuthChallenge") return new Response(JSON.stringify(TOKENS), { status: 200 });
    if (action === "ListWebAuthnCredentials" && passkeys !== null) return new Response(JSON.stringify(passkeys), { status: 200 });
    return new Response("no", { status: 400 });
  });
  return actions;
}

async function signInWithCode(host: string | null): Promise<string> {
  jar.clear();
  jar.set(EMAIL_COOKIE, "dana@harbor.example");
  jar.set(CHALLENGE_COOKIE, "session");
  if (host === null) requestHeaders.delete("host");
  else requestHeaders.set("host", host);
  const form = new FormData();
  form.set("code", "12345678");
  try {
    await submitCode(form);
  } catch (error) {
    if (error instanceof Redirected) return error.to;
    throw error;
  }
  throw new Error("submitCode did not redirect");
}

beforeEach(() => {
  process.env.PORTAL_COGNITO_CLIENT_ID = "portal-client";
  process.env.PORTAL_COGNITO_REGION = "us-east-2";
});

afterEach(() => {
  setAuthFetch(globalThis.fetch.bind(globalThis));
  delete process.env.PORTAL_COGNITO_CLIENT_ID;
  delete process.env.PORTAL_COGNITO_REGION;
});

describe("email-code sign-in offers a passkey for this address", () => {
  it("sends a person whose only passkey is for the old address to passkey setup", async () => {
    const actions = cognito({ Credentials: [{ CredentialId: "c", RelyingPartyId: OLD }] });
    expect(await signInWithCode(NEW)).toBe("/passkey");
    expect(jar.get(OFFER_PASSKEY_COOKIE)).toBe("1");
    expect(actions).toEqual(["RespondToAuthChallenge", "ListWebAuthnCredentials"]);
  });

  it("goes straight in with a passkey for this address", async () => {
    cognito({ Credentials: [{ CredentialId: "c", RelyingPartyId: NEW }] });
    expect(await signInWithCode(NEW)).toBe("/");
    expect(jar.has(OFFER_PASSKEY_COOKIE)).toBe(false);
  });

  it("goes straight in with both an old and a current passkey", async () => {
    cognito({ Credentials: [{ CredentialId: "a", RelyingPartyId: OLD }, { CredentialId: "b", RelyingPartyId: NEW }] });
    expect(await signInWithCode(NEW)).toBe("/");
    expect(jar.has(OFFER_PASSKEY_COOKIE)).toBe(false);
  });

  it("reads the address from the request host, ignoring case and port", async () => {
    cognito({ Credentials: [{ CredentialId: "c", RelyingPartyId: NEW }] });
    expect(await signInWithCode("Portal.TidemarkAudit.com:443")).toBe("/");
    cognito({ Credentials: [{ CredentialId: "c", RelyingPartyId: NEW }] });
    expect(await signInWithCode(OLD)).toBe("/passkey");
  });

  it("offers passkey setup, as before, when the check fails, the answer is malformed or there is no host", async () => {
    cognito(null);
    expect(await signInWithCode(NEW)).toBe("/passkey");
    expect(jar.get(OFFER_PASSKEY_COOKIE)).toBe("1");
    cognito({ Credentials: "not a list" });
    expect(await signInWithCode(NEW)).toBe("/passkey");
    expect(jar.get(OFFER_PASSKEY_COOKIE)).toBe("1");
    cognito({ Credentials: [{ CredentialId: "c", RelyingPartyId: NEW }] });
    expect(await signInWithCode(null)).toBe("/passkey");
    expect(jar.get(OFFER_PASSKEY_COOKIE)).toBe("1");
  });
});
