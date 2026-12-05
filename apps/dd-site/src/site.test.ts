import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { features, legalPages, type Feature } from "../features";
import { monthCells, shortDate } from "./calendar";
import { assertReleasable, releaseProblems, staffHosts } from "./config";
import { robotsTxt, routes, siteHeaders, sitemapXml } from "./seo";

// next/head renders nothing outside Next. Render its tags inline so the tests can read them.
vi.mock("next/head", () => ({ default: ({ children }: { children: ReactNode }) => createElement("head-tags", null, children) }));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const portalUrl = "https://portal.example.com";
const bookCallUrl = "mailto:hello@example.com";
const env = { PORTAL_URL: portalUrl, BOOK_CALL_URL: bookCallUrl };
const production = { ...env, VERCEL_ENV: "production", SITE_URL: "https://tidemark.example" };
const pageFiles: Record<string, string> = {
  "/": "index", "/how-it-works": "how-it-works", "/what-we-audit": "what-we-audit", "/the-rules": "the-rules",
  "/pricing": "pricing", "/sample-audit": "sample-audit", "/sample-result": "sample-result", "/about": "about",
  "/book-a-call": "book-a-call", "/privacy": "privacy",
};
const html = new Map<string, string>();

beforeAll(async () => {
  vi.stubEnv("PORTAL_URL", portalUrl);
  vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
  vi.stubEnv("VERCEL_ENV", "preview");
  for (const route of routes) {
    const page = (await import(`./pages/${pageFiles[route.path]}.tsx`)) as { default: () => ReactNode; config: unknown };
    expect(page.config, route.path).toEqual({ unstable_runtimeJS: false });
    html.set(route.path, renderToStaticMarkup(createElement(page.default)));
  }
  vi.unstubAllEnvs();
});

function attributes(markup: string, name: "href" | "action" | "src"): string[] {
  return [...markup.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))].map((match) => match[1] ?? "");
}

describe("pages", () => {
  it("renders every page with one h1, its title, description and canonical URL", () => {
    expect(Object.keys(pageFiles).sort()).toEqual(routes.map((route) => route.path).sort());
    for (const route of routes) {
      const markup = html.get(route.path) ?? "";
      expect(markup.match(/<h1[\s>]/g), route.path).toHaveLength(1);
      expect(markup).toContain(`<title>${route.title.replaceAll("&", "&amp;")}</title>`);
      expect(markup).toContain(`<meta name="description" content="${route.description}"/>`);
      expect(markup).toContain(`<link rel="canonical" href="http://localhost:3000${route.path}"/>`);
      expect(markup).toContain('property="og:image" content="http://localhost:3000/og.png"');
      expect(markup).toContain("Not a law firm. Reports are not legal advice.");
    }
  });

  it("gives every image alt text", () => {
    for (const [route, markup] of html) {
      for (const tag of markup.match(/<img[^>]*>/g) ?? []) expect(tag, route).toMatch(/alt="[^"]+"/);
    }
  });

  it("carries Organization data on the home page", () => {
    expect(html.get("/")).toContain('"@type":"Organization"');
  });
});

describe("links", () => {
  const publicFiles = readdirSync(path.join(root, "public")).map((file) => `/${file}`);
  const paths = new Set<string>([...routes.map((route) => route.path), ...publicFiles]);

  it("resolves every internal link and form action", () => {
    const broken: string[] = [];
    for (const [route, markup] of html) {
      for (const target of [...attributes(markup, "href"), ...attributes(markup, "action"), ...attributes(markup, "src")]) {
        if (target === "#main") continue;
        if (target.startsWith("http") || target.startsWith("mailto:")) continue;
        // next/image serves public files through the optimizer: /_next/image?url=%2Ffile.jpg&w=...
        const file = target.startsWith("/_next/image?") ? decodeURIComponent(new URLSearchParams(target.split("?")[1]?.replaceAll("&amp;", "&")).get("url") ?? "") : target;
        if (!paths.has(file.split("#")[0] ?? "")) broken.push(`${route} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("links outside the site only to the portal sign-in and the booking link", () => {
    const external = new Set<string>();
    for (const markup of html.values()) {
      for (const target of attributes(markup, "href")) {
        if (/^(https?:|mailto:)/.test(target) && !target.startsWith("http://localhost:3000")) external.add(target);
      }
    }
    expect([...external].sort()).toEqual([bookCallUrl, portalUrl].sort());
  });

  it("never points at the staff app", () => {
    for (const [route, markup] of html) {
      for (const host of staffHosts) expect(markup, route).not.toContain(host);
      expect(markup, route).not.toMatch(/dd-web|staff/i);
    }
    expect(releaseProblems({ ...env, PORTAL_URL: `https://${staffHosts[0]}` })).toContain(`https://${staffHosts[0]} is the staff app.`);
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    expect(Object.keys(manifest.dependencies).sort()).toEqual(["next", "react", "react-dom", "ui"]);
  });
});

describe("release guard", () => {
  afterEach(() => {
    for (const entry of Object.values(features) as Feature[]) entry.on = false;
    for (const page of Object.values(legalPages)) page.reviewed = false;
  });

  it("fails a production build while a placeholder or an unreviewed page remains", () => {
    expect(() => assertReleasable(production)).toThrow(/Production build refused/);
    const problems = releaseProblems(production);
    for (const id of Object.keys(features)) expect(problems.join("\n")).toContain(`Placeholder: ${id} `);
    expect(problems.join("\n")).toContain('privacy (/privacy) is "Draft, pending attorney review"');
    expect(problems.join("\n")).toContain('theRules (/the-rules) is "Draft, pending attorney review"');
  });

  it("fails production for one remaining placeholder", () => {
    for (const entry of Object.values(features) as Feature[]) entry.on = true;
    for (const page of Object.values(legalPages)) page.reviewed = true;
    expect(() => assertReleasable(production)).not.toThrow();
    features.protect.on = false;
    expect(releaseProblems(production)).toEqual(["Placeholder: protect (Protect) is still off in features.ts."]);
  });

  it("passes a preview build with placeholders", () => {
    expect(() => assertReleasable({ ...env, VERCEL_ENV: "preview" })).not.toThrow();
    expect(() => assertReleasable(env)).not.toThrow();
  });

  it("runs from next.config.ts during a build", async () => {
    const { default: siteConfig } = await import("../next.config");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("SITE_URL", production.SITE_URL);
    vi.stubEnv("PORTAL_URL", portalUrl);
    vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
    expect(() => siteConfig("phase-production-build")).toThrow(/Production build refused/);
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(() => siteConfig("phase-development-server")).not.toThrow();
    vi.unstubAllEnvs();
  });
});

describe("indexing", () => {
  it("sends noindex on every preview response and page, and only production is indexable", async () => {
    expect(siteHeaders(false)).toContainEqual({ key: "X-Robots-Tag", value: "noindex, nofollow" });
    expect(siteHeaders(true).some((header) => header.key === "X-Robots-Tag")).toBe(false);
    for (const [route, markup] of html) expect(markup, route).toContain('<meta name="robots" content="noindex, nofollow"/>');
    const { default: siteConfig } = await import("../next.config");
    vi.stubEnv("VERCEL_ENV", "preview");
    const headers = await siteConfig("phase-development-server").headers?.();
    vi.unstubAllEnvs();
    expect(headers).toEqual([{ source: "/:path*", headers: siteHeaders(false) }]);
  });

  it("closes robots.txt on previews and lists the sitemap in production", () => {
    expect(robotsTxt(false, "https://x.example")).toBe("User-agent: *\nDisallow: /\n");
    expect(robotsTxt(true, "https://x.example")).toContain("Sitemap: https://x.example/sitemap.xml");
    const sitemap = sitemapXml("https://x.example");
    expect(sitemap).toContain("<loc>https://x.example/</loc>");
    expect(sitemap).toContain("<loc>https://x.example/pricing</loc>");
    expect(sitemap).not.toContain("sample-result");
  });
});

describe("book a call calendar", () => {
  it("lays out December 2026 from real dates, Monday first", () => {
    const cells = monthCells(2026, 11);
    expect(cells[0]).toBeNull();
    expect(cells[1]).toEqual({ day: 1, weekend: false });
    expect(cells.filter((cell) => cell?.weekend).map((cell) => cell?.day)).toEqual([5, 6, 12, 13, 19, 20, 26, 27]);
    expect(cells.filter(Boolean)).toHaveLength(31);
    expect(shortDate(2026, 11, 3)).toBe("Thu Dec 3");
    expect(html.get("/book-a-call")).toContain("Confirm Thu Dec 3, 11:00 AM ET");
  });
});

describe("colors", () => {
  it("keeps hex and rgb values out of the site; they come from packages/ui tokens", () => {
    const offenders: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory)) {
        const full = path.join(directory, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(tsx|css)$/.test(entry) && /#[0-9A-Fa-f]{3,8}\b|\brgba?\(/.test(readFileSync(full, "utf8"))) offenders.push(entry);
      }
    };
    walk(path.join(root, "src"));
    expect(offenders).toEqual([]);
  });
});
