import { afterEach, describe, expect, it } from "vitest";
import { hasPasskey, setAuthFetch, startEmailCode, submitEmailCode } from "./cognito";

afterEach(() => {
  setAuthFetch(globalThis.fetch.bind(globalThis));
  delete process.env.PORTAL_COGNITO_CLIENT_ID;
  delete process.env.PORTAL_COGNITO_REGION;
});

describe("portal cognito", () => {
  it("asks for an email code without an AWS signature and hides a missing account", async () => {
    process.env.PORTAL_COGNITO_CLIENT_ID = "portal-client";
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    const calls: { url: string; headers: Headers; body: string }[] = [];
    setAuthFetch(async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), headers, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ __type: "UserNotFoundException", message: "User does not exist." }), { status: 400 });
    });
    expect(await startEmailCode("person@example.com")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.get("authorization")).toBeNull();
    expect(calls[0]?.headers.get("x-amz-target")).toBe("AWSCognitoIdentityProviderService.InitiateAuth");
    const body = JSON.parse(calls[0]?.body ?? "{}") as { AuthFlow?: string; AuthParameters?: { PREFERRED_CHALLENGE?: string } };
    expect(body.AuthFlow).toBe("USER_AUTH");
    expect(body.AuthParameters?.PREFERRED_CHALLENGE).toBe("EMAIL_OTP");
  });

  it("returns tokens from a code and nothing when the code is refused", async () => {
    process.env.PORTAL_COGNITO_CLIENT_ID = "portal-client";
    setAuthFetch(async () => new Response(JSON.stringify({
      AuthenticationResult: { IdToken: "id", AccessToken: "access", RefreshToken: "refresh", ExpiresIn: 3600 },
    }), { status: 200 }));
    expect(await submitEmailCode("person@example.com", "session", "12345678")).toEqual({
      idToken: "id",
      accessToken: "access",
      refreshToken: "refresh",
      expiresIn: 3600,
    });
    setAuthFetch(async () => new Response("no", { status: 400 }));
    expect(await submitEmailCode("person@example.com", "session", "00000000")).toBeNull();
  });

  it("accepts an 8-digit email code and refuses a 6-digit one", async () => {
    process.env.PORTAL_COGNITO_CLIENT_ID = "portal-client";
    const sent: string[] = [];
    setAuthFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { ChallengeResponses?: { EMAIL_OTP_CODE?: string } };
      sent.push(body.ChallengeResponses?.EMAIL_OTP_CODE ?? "");
      return new Response(JSON.stringify({
        AuthenticationResult: { IdToken: "id", AccessToken: "access", RefreshToken: "refresh", ExpiresIn: 3600 },
      }), { status: 200 });
    });
    expect(await submitEmailCode("person@example.com", "session", "123456")).toBeNull();
    expect(await submitEmailCode("person@example.com", "session", "87654321")).toMatchObject({ idToken: "id" });
    expect(sent).toEqual(["87654321"]);
  });
});

const OLD = "dd-portal-phi.vercel.app";
const NEW = "portal.tidemarkaudit.com";

function credential(relyingPartyId: unknown): Record<string, unknown> {
  return { CredentialId: "c", FriendlyCredentialName: "laptop", CreatedAt: 1, AuthenticatorTransports: ["internal"], RelyingPartyId: relyingPartyId };
}

/** Answers ListWebAuthnCredentials from a list of pages, and records each request body. */
function passkeyPages(pages: Record<string, unknown>[]): Record<string, unknown>[] {
  const sent: Record<string, unknown>[] = [];
  setAuthFetch(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    sent.push(body);
    const page = pages[sent.length - 1];
    return page === undefined ? new Response("no", { status: 400 }) : new Response(JSON.stringify(page), { status: 200 });
  });
  return sent;
}

describe("portal hasPasskey", () => {
  it("does not count a passkey saved under the old address", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    const sent = passkeyPages([{ Credentials: [credential(OLD)] }]);
    expect(await hasPasskey("access", NEW)).toBe(false);
    expect(sent).toEqual([{ AccessToken: "access", MaxResults: 20 }]);
  });

  it("counts a passkey saved under the current address, alone or next to an old one", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    passkeyPages([{ Credentials: [credential(NEW)] }]);
    expect(await hasPasskey("access", NEW)).toBe(true);
    passkeyPages([{ Credentials: [credential(OLD), credential(NEW)] }]);
    expect(await hasPasskey("access", NEW)).toBe(true);
    passkeyPages([{ Credentials: [credential(NEW), credential(OLD)] }]);
    expect(await hasPasskey("access", NEW)).toBe(true);
  });

  it("is false when the list is empty", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    passkeyPages([{ Credentials: [] }]);
    expect(await hasPasskey("access", NEW)).toBe(false);
  });

  it("compares the host without case or port", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    for (const host of ["Portal.TidemarkAudit.com", "portal.tidemarkaudit.com:443", "PORTAL.TIDEMARKAUDIT.COM:3000"]) {
      passkeyPages([{ Credentials: [credential(NEW)] }]);
      expect(await hasPasskey("access", host)).toBe(true);
    }
    passkeyPages([{ Credentials: [credential("Portal.TidemarkAudit.COM")] }]);
    expect(await hasPasskey("access", NEW)).toBe(true);
    passkeyPages([{ Credentials: [credential("localhost")] }]);
    expect(await hasPasskey("access", "localhost:3000")).toBe(true);
    // A host that only shares a suffix or prefix is a different relying party.
    passkeyPages([{ Credentials: [credential("tidemarkaudit.com"), credential("portal.tidemarkaudit.com.evil.example")] }]);
    expect(await hasPasskey("access", NEW)).toBe(false);
  });

  it("does not count a credential with a missing or non-string relying party", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    passkeyPages([{ Credentials: [credential(undefined), credential(null), credential(42), credential(""), { CredentialId: "c" }, null, "x"] }]);
    expect(await hasPasskey("access", NEW)).toBe(false);
  });

  it("finds a usable passkey on the second page", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    const first = Array.from({ length: 20 }, () => credential(OLD));
    const sent = passkeyPages([
      { Credentials: first, NextToken: "page-2" },
      { Credentials: [credential(OLD), credential(NEW)] },
    ]);
    expect(await hasPasskey("access", NEW)).toBe(true);
    expect(sent).toEqual([
      { AccessToken: "access", MaxResults: 20 },
      { AccessToken: "access", MaxResults: 20, NextToken: "page-2" },
    ]);
  });

  it("is false only after the last page", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    const sent = passkeyPages([
      { Credentials: [credential(OLD)], NextToken: "page-2" },
      { Credentials: [credential(OLD)], NextToken: "page-3" },
      { Credentials: [] },
    ]);
    expect(await hasPasskey("access", NEW)).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it("is null when the call fails or the answer is malformed", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    setAuthFetch(async () => new Response("no", { status: 400 }));
    expect(await hasPasskey("access", NEW)).toBeNull();
    setAuthFetch(async () => {
      throw new Error("network");
    });
    expect(await hasPasskey("access", NEW)).toBeNull();
    setAuthFetch(async () => new Response("not json", { status: 200 }));
    expect(await hasPasskey("access", NEW)).toBeNull();
    for (const page of [{}, { Credentials: "x" }, { Credentials: null }, { Credentials: [credential(OLD)], NextToken: "" }, { Credentials: [credential(OLD)], NextToken: 7 }]) {
      passkeyPages([page]);
      expect(await hasPasskey("access", NEW)).toBeNull();
    }
    // A failed second page is a failed check, not "no passkey".
    passkeyPages([{ Credentials: [credential(OLD)], NextToken: "page-2" }]);
    expect(await hasPasskey("access", NEW)).toBeNull();
  });

  it("is null without a host, and never calls Cognito", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    for (const host of [null, "", "  ", ":443"]) {
      const sent = passkeyPages([{ Credentials: [credential(NEW)] }]);
      expect(await hasPasskey("access", host)).toBeNull();
      expect(sent).toHaveLength(0);
    }
  });

  it("stops at the page limit instead of following tokens forever", async () => {
    process.env.PORTAL_COGNITO_REGION = "us-east-2";
    let calls = 0;
    setAuthFetch(async () => {
      calls += 1;
      return new Response(JSON.stringify({ Credentials: [credential(OLD)], NextToken: "again" }), { status: 200 });
    });
    expect(await hasPasskey("access", NEW)).toBeNull();
    expect(calls).toBe(50);
  });
});
