import type { NextConfig } from "next";

/** The browser posts uploads straight to the bucket, so the bucket's origin is the one extra connect-src. */
function uploadOrigin(bucket: string | undefined): string | null {
  if (bucket === undefined || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return null;
  return `https://${bucket}.s3.us-east-2.amazonaws.com`;
}

const bucketOrigin = uploadOrigin(process.env.PORTAL_REPORT_BUCKET);

const securityHeaders = [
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
  {
    key: "Permissions-Policy",
    value: "publickey-credentials-get=(self), publickey-credentials-create=(self), camera=(), microphone=(), geolocation=()",
  },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  agentRules: false,
  transpilePackages: ["portal", "ui", "dd-core"],
  // dd-core (money-v1's counted(), run on the server for the Overview) imports its TypeScript sources with
  // .js specifiers. Webpack honors this alias; dev and build already run with --webpack.
  experimental: {
    extensionAlias: {
      ".js": [".ts", ".tsx", ".js", ".jsx"],
    },
  },
  serverExternalPackages: ["pg", "pdfjs-dist"],
  // The report viewer's pdfjs worker, served by /api/pdf-worker.
  outputFileTracingIncludes: {
    "/api/pdf-worker": [
      "./node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
      "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs",
    ],
  },
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // The private sample report page: never cached, never indexed, never sent as a Referer. Later entries win.
      {
        source: "/sample-report",
        headers: [
          { key: "Cache-Control", value: "private, no-store" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
};

export default nextConfig;
