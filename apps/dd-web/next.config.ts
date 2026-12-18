import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

/**
 * Staff uploads (invoice PDFs and trip evidence) PUT straight from the browser to a presigned S3 URL,
 * so the bucket's origin is the one extra connect-src. The SDK signs a virtual-hosted URL only for a
 * name without dots. A dotted name would sign the shared regional host, so it gets no origin and
 * uploads fail closed.
 */
export function uploadOrigin(bucket: string | undefined): string | null {
  if (bucket === undefined || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) return null;
  return `https://${bucket}.s3.us-east-2.amazonaws.com`;
}

/**
 * Read at build time: next build bakes these headers into the deployment.
 * dev is true only under `next dev`, whose React and webpack runtime need eval. Builds never set it.
 */
export function securityHeaders(bucket: string | undefined, options: { dev: boolean } = { dev: false }): { key: string; value: string }[] {
  const bucketOrigin = uploadOrigin(bucket);
  return [
    {
      key: "Content-Security-Policy",
      value: [
        "default-src 'self'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        options.dev ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'" : "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        bucketOrigin === null ? "connect-src 'self'" : `connect-src 'self' ${bucketOrigin}`,
      ].join("; "),
    },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "same-origin" },
    { key: "X-Robots-Tag", value: "noindex, nofollow" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
    { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  ];
}

function config(dev: boolean): NextConfig {
  return {
    transpilePackages: ["dd-core", "ui"],
    // dd-core imports its TypeScript sources with .js specifiers. Turbopack does
    // not rewrite those, so dev and build run with --webpack, which honors this.
    experimental: {
      extensionAlias: {
        ".js": [".ts", ".tsx", ".js", ".jsx"],
      },
    },
    serverExternalPackages: ["pdfjs-dist"],
    outputFileTracingIncludes: {
      "/api/pdf-worker": [
        "./node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
        "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
      ],
    },
    poweredByHeader: false,
    async headers() {
      return [{ source: "/:path*", headers: securityHeaders(process.env.DD_BUCKET, { dev }) }];
    },
  };
}

/** Keyed on Next's phase, not NODE_ENV: only the dev server gets 'unsafe-eval'. */
export default function nextConfig(phase: string): NextConfig {
  return config(phase === PHASE_DEVELOPMENT_SERVER);
}
