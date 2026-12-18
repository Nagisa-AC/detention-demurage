import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig, { securityHeaders, uploadOrigin } from "../next.config";

const BASE_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
];

function expected(connectSrc: string): Record<string, string> {
  return {
    "Content-Security-Policy": [...BASE_CSP, connectSrc].join("; "),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Robots-Tag": "noindex, nofollow",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  };
}

async function builtHeaders(): Promise<{ source: string; headers: { key: string; value: string }[] }[]> {
  if (nextConfig.headers === undefined) throw new Error("next.config has no headers()");
  return nextConfig.headers();
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dd-web security headers", () => {
  it("sends every header, with the exact value, on every path", async () => {
    vi.stubEnv("DD_BUCKET", "dd-recovery-us-east-2");
    const rules = await builtHeaders();
    expect(rules).toHaveLength(1);
    expect(rules[0]?.source).toBe("/:path*");
    const sent = Object.fromEntries((rules[0]?.headers ?? []).map((header) => [header.key, header.value]));
    expect(sent).toEqual(expected("connect-src 'self' https://dd-recovery-us-east-2.s3.us-east-2.amazonaws.com"));
  });

  it("allows only 'self' for connect-src when the bucket is missing or not a plain name", () => {
    for (const bucket of [undefined, "", "Upper-Case", "dd.recovery.example", "a", "x".repeat(64), "-dash", "dash-", "evil.com/x"]) {
      expect(uploadOrigin(bucket)).toBeNull();
      const sent = Object.fromEntries(securityHeaders(bucket).map((header) => [header.key, header.value]));
      expect(sent).toEqual(expected("connect-src 'self'"));
    }
  });

  it("never allows a wildcard, an http: source or 'unsafe-eval'", () => {
    for (const bucket of [undefined, "dd-recovery-us-east-2"]) {
      const csp = securityHeaders(bucket).find((header) => header.key === "Content-Security-Policy")?.value ?? "";
      expect(csp).not.toContain("*");
      expect(csp).not.toMatch(/(^|\s)http:/);
      expect(csp).not.toContain("http://");
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).not.toContain("'wasm-unsafe-eval'");
      for (const source of csp.split(/[;\s]+/)) {
        if (source.startsWith("https:")) expect(source).toMatch(/^https:\/\/[a-z0-9-]+\.s3\.us-east-2\.amazonaws\.com$/);
      }
    }
  });
});
