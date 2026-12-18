import type { NextConfig } from "next";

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

/** Read at build time: next build bakes these headers into the deployment. */
export function securityHeaders(bucket: string | undefined): { key: string; value: string }[] {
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
        "script-src 'self' 'unsafe-inline'",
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

const nextConfig: NextConfig = {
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
    return [{ source: "/:path*", headers: securityHeaders(process.env.DD_BUCKET) }];
  },
};

export default nextConfig;
