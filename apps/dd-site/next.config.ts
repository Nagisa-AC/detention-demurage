import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants.js";
import { assertReleasable, readConfig } from "./src/config";
import { homeMedia, mediaHeaders, robotsTxt, siteHeaders, sitemapXml } from "./src/seo";

const here = path.dirname(fileURLToPath(import.meta.url));

export default function siteConfig(phase: string): NextConfig {
  const site = readConfig(process.env);
  if (phase === PHASE_PRODUCTION_BUILD) {
    // The release guard: a production build fails while a legal page is unreviewed. Off features are
    // checked on the built pages by check-release.mjs, which `pnpm build` runs after `next build`.
    assertReleasable(process.env);
    writeFileSync(path.join(here, "public/robots.txt"), robotsTxt(site.production, site.siteUrl));
    writeFileSync(path.join(here, "public/sitemap.xml"), sitemapXml(site.siteUrl));
  }
  return {
    agentRules: false,
    transpilePackages: ["ui"],
    poweredByHeader: false,
    // The About and home port photos: AVIF or WebP, smaller for phones. 1920 serves each at its full size (about 1750px wide).
    images: { formats: ["image/avif", "image/webp"], deviceSizes: [480, 828, 1200, 1600, 1920], imageSizes: [320, 640] },
    // Some pages run script in the browser. They read these there through siteConfig(), so they are the
    // same values the built HTML used. All four are public: they are the links the pages already show.
    env: { VERCEL_ENV: process.env.VERCEL_ENV ?? "", SITE_URL: site.siteUrl, PORTAL_URL: site.portalUrl, BOOK_CALL_URL: site.bookCallUrl },
    async headers() {
      return [
        { source: "/:path*", headers: siteHeaders(site.production, phase === PHASE_DEVELOPMENT_SERVER) },
        { source: `${homeMedia}/:file*`, headers: mediaHeaders },
      ];
    },
  };
}
