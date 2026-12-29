import { legalPages } from "../features";

type Env = Record<string, string | undefined>;

/** Hosts of the staff app. The public site must never link to them. */
export const staffHosts = ["detention-demurage.vercel.app"];

export type SiteConfig = {
  production: boolean;
  siteUrl: string;
  portalUrl: string;
  bookCallUrl: string;
};

/** Only a Vercel production deployment is indexable. Every other build is a preview. */
export function isProduction(env: Env): boolean {
  return env.VERCEL_ENV === "production";
}

export function readConfig(env: Env): SiteConfig {
  const production = isProduction(env);
  const fallback = env.VERCEL_URL ? `https://${env.VERCEL_URL}` : "http://localhost:3000";
  return {
    production,
    siteUrl: (env.SITE_URL || (production ? "" : fallback)).replace(/\/$/, ""),
    portalUrl: env.PORTAL_URL ?? "",
    bookCallUrl: env.BOOK_CALL_URL ?? "",
  };
}

/**
 * Why this build may not ship. Unreviewed legal pages only block production. Features that are off are
 * checked on the built pages after `next build` (check-release.mjs): they must carry a Coming soon badge.
 */
export function releaseProblems(env: Env): string[] {
  const config = readConfig(env);
  const problems: string[] = [];
  if (!/^https?:\/\//.test(config.portalUrl)) problems.push("PORTAL_URL must be an http(s) URL.");
  if (!/^(https:\/\/|mailto:)/.test(config.bookCallUrl)) problems.push("BOOK_CALL_URL must be an https or mailto: link.");
  for (const url of [config.portalUrl, config.bookCallUrl, config.siteUrl]) {
    if (staffHosts.some((host) => url.includes(host))) problems.push(`${url} is the staff app.`);
  }
  if (!config.production) return problems;
  if (!/^https:\/\//.test(config.siteUrl)) problems.push("SITE_URL must be the https canonical URL.");
  for (const [id, page] of Object.entries(legalPages)) {
    if (!page.reviewed) problems.push(`${id} (${page.path}) is "${page.status}".`);
  }
  return problems;
}

/** Throws when the build may not ship. next.config.ts calls it, so `next build` fails. */
export function assertReleasable(env: Env): void {
  const problems = releaseProblems(env);
  if (problems.length > 0) {
    const kind = isProduction(env) ? "Production build refused" : "Build refused";
    throw new Error(`${kind}:\n- ${problems.join("\n- ")}`);
  }
}

/** The config for the page being rendered. Pages render at build time, so this reads the build environment. */
export function siteConfig(): SiteConfig {
  // Each variable is named in full: next.config.ts gives these four to the browser build (`env`), so the
  // home page, which runs script, renders the same links there as in the built HTML.
  return readConfig({ VERCEL_ENV: process.env.VERCEL_ENV, SITE_URL: process.env.SITE_URL, PORTAL_URL: process.env.PORTAL_URL, BOOK_CALL_URL: process.env.BOOK_CALL_URL, VERCEL_URL: process.env.VERCEL_URL });
}
