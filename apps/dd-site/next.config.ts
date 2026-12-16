import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants.js";
import { assertReleasable, readConfig } from "./src/config";
import { robotsTxt, siteHeaders, sitemapXml } from "./src/seo";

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
    // The About photo: AVIF or WebP, about 1600px wide at most, smaller for phones.
    images: { formats: ["image/avif", "image/webp"], deviceSizes: [480, 828, 1200, 1600], imageSizes: [320, 640] },
    async headers() {
      return [{ source: "/:path*", headers: siteHeaders(site.production) }];
    },
  };
}
