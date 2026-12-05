import { features, legalPages, type Feature } from "../features";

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

/** Why this build may not ship. Placeholders and unreviewed pages only block production. */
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
  for (const [id, entry] of Object.entries(features) as [string, Feature][]) {
    if (!entry.on) problems.push(`Placeholder: ${id} (${entry.feature}) is still off in features.ts.`);
  }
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
  return readConfig(process.env);
}
