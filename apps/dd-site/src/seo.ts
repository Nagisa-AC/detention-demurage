export type Route = { path: string; title: string; description: string; sitemap: boolean };

/** Every page on the site. Titles and descriptions come from each page's drawn copy. */
export const routes = [
  { path: "/", title: "Tidemark · Pay what you owe. Not a dollar more.", description: "Independent audit of demurrage and detention invoices against federal billing rules and your contract. No upfront fees.", sitemap: true },
  { path: "/how-it-works", title: "How it works · Tidemark", description: "Four steps. You make one decision. We check every demurrage and detention invoice line by line.", sitemap: true },
  { path: "/what-we-audit", title: "What we audit · Tidemark", description: "Every charge a container picks up between the ship and your warehouse, starting with demurrage and detention.", sitemap: true },
  { path: "/the-rules", title: "The rules · Tidemark", description: "What every demurrage and detention invoice must get right under the Ocean Shipping Reform Act of 2022.", sitemap: true },
  { path: "/pricing", title: "Pricing · Tidemark", description: "You only pay from money we save you. No setup fee, no contract minimum, cancel any time.", sitemap: true },
  { path: "/protect", title: "Protect · Tidemark", description: "The cheapest charge is the one you never get. Alerts before free time runs out and evidence saved as it happens. Coming soon.", sitemap: true },
  { path: "/sample-audit", title: "Free sample audit · Tidemark", description: "Send us 5 to 10 invoices. A person reviews every one. Results in 3 business days.", sitemap: true },
  { path: "/sample-result", title: "Sample audit result · Tidemark", description: "An example sample audit: what a set of six invoices may not owe, and why.", sitemap: false },
  { path: "/about", title: "About · Tidemark", description: "Tidemark is an independent company that audits container shipping charges for importers.", sitemap: true },
  { path: "/book-a-call", title: "Book a call · Tidemark", description: "20 minutes. Bring one invoice. We check it live and tell you whether your backlog is worth auditing.", sitemap: true },
  { path: "/privacy", title: "Privacy · Tidemark", description: "How Tidemark handles the files and details you send us.", sitemap: true },
  { path: "/invoice-handling", title: "How we handle your invoices · Tidemark", description: "What Tidemark does with the invoices you send: how we use them, who sees them, where they are stored and when we delete them.", sitemap: true },
] as const satisfies readonly Route[];

export type RoutePath = (typeof routes)[number]["path"];

export function routeFor(path: RoutePath): Route {
  const route = routes.find((item) => item.path === path);
  if (!route) throw new Error(`Unknown route ${path}`);
  return route;
}

/** Production lets crawlers in. Every preview is closed. */
export function robotsTxt(production: boolean, siteUrl: string): string {
  return production ? `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n` : "User-agent: *\nDisallow: /\n";
}

export function sitemapXml(siteUrl: string): string {
  const urls = routes
    .filter((route) => route.sitemap)
    .map((route) => `  <url><loc>${siteUrl}${route.path === "/" ? "/" : route.path}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function organizationJsonLd(siteUrl: string): string {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "Tidemark",
    url: `${siteUrl}/`,
    logo: `${siteUrl}/og.png`,
    description: "Independent audit of container shipping charges for U.S. importers.",
    address: { "@type": "PostalAddress", addressLocality: "New Haven", addressRegion: "CT", addressCountry: "US" },
  });
}

/** The home page's video and images. The folder name is the design version, so a changed file gets a new folder. */
export const homeMedia = "/home/v7";

/** Browsers may keep the home page's media for a year. See `homeMedia`. */
export const mediaHeaders = [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }];

/**
 * Response headers. Previews always carry noindex.
 * `devServer` is true only under `next dev`, which evaluates code as strings for source maps. The home
 * page runs script, so the local dev server alone allows 'unsafe-eval'. No build that ships carries it.
 */
export function siteHeaders(production: boolean, devServer = false): { key: string; value: string }[] {
  const headers = [
    { key: "Content-Security-Policy", value: `default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; script-src 'self'${devServer ? " 'unsafe-eval'" : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'` },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  ];
  return production ? headers : [...headers, { key: "X-Robots-Tag", value: "noindex, nofollow" }];
}
