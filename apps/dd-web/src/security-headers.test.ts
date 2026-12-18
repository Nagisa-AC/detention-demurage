import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_EXPORT,
  PHASE_INFO,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
  PHASE_TEST,
} from "next/constants";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig, { securityHeaders, uploadOrigin } from "../next.config";

/** Every phase except `next dev`. A Vercel production or preview build runs PHASE_PRODUCTION_BUILD. */
const NOT_DEV = [PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER, PHASE_EXPORT, PHASE_TEST, PHASE_INFO, "phase-unknown"];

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

async function builtHeaders(phase: string = PHASE_PRODUCTION_BUILD): Promise<{ source: string; headers: { key: string; value: string }[] }[]> {
  const config = nextConfig(phase);
  if (config.headers === undefined) throw new Error("next.config has no headers()");
  return config.headers();
}

function cspOf(headers: { key: string; value: string }[]): string {
  return headers.find((header) => header.key === "Content-Security-Policy")?.value ?? "";
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dd-web security headers", () => {
  it("sends every header, with the exact value, on every path, in every phase but next dev", async () => {
    vi.stubEnv("DD_BUCKET", "dd-recovery-us-east-2");
    for (const phase of NOT_DEV) {
      const rules = await builtHeaders(phase);
      expect(rules).toHaveLength(1);
      expect(rules[0]?.source).toBe("/:path*");
      const sent = Object.fromEntries((rules[0]?.headers ?? []).map((header) => [header.key, header.value]));
      expect(sent).toEqual(expected("connect-src 'self' https://dd-recovery-us-east-2.s3.us-east-2.amazonaws.com"));
    }
  });

  it("never allows 'unsafe-eval' outside next dev, even when NODE_ENV says development", async () => {
    vi.stubEnv("DD_BUCKET", "dd-recovery-us-east-2");
    for (const nodeEnv of ["production", "development", "test"]) {
      vi.stubEnv("NODE_ENV", nodeEnv);
      for (const phase of NOT_DEV) {
        const csp = cspOf((await builtHeaders(phase))[0]?.headers ?? []);
        expect(csp).not.toContain("unsafe-eval");
        expect(csp).toContain("script-src 'self' 'unsafe-inline';");
      }
    }
  });

  it("adds 'unsafe-eval' to script-src under next dev only, and changes nothing else", async () => {
    vi.stubEnv("DD_BUCKET", "dd-recovery-us-east-2");
    const rules = await builtHeaders(PHASE_DEVELOPMENT_SERVER);
    const sent = Object.fromEntries((rules[0]?.headers ?? []).map((header) => [header.key, header.value]));
    const want = expected("connect-src 'self' https://dd-recovery-us-east-2.s3.us-east-2.amazonaws.com");
    want["Content-Security-Policy"] = (want["Content-Security-Policy"] ?? "").replace(
      "script-src 'self' 'unsafe-inline';",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval';",
    );
    expect(sent).toEqual(want);
    expect(securityHeaders("dd-recovery-us-east-2")).toEqual(securityHeaders("dd-recovery-us-east-2", { dev: false }));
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
