import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { features, legalPages, sampleAuditHref, type Feature } from "../features";
import { assertReleasable, releaseProblems, staffHosts } from "./config";
import { availabilityProblems, blindSpots } from "./release";
import { mediaHeaders, robotsTxt, routes, siteHeaders, sitemapXml } from "./seo";

// next/head renders nothing outside Next. Render its tags inline so the tests can read them.
vi.mock("next/head", () => ({ default: ({ children }: { children: ReactNode }) => createElement("head-tags", null, children) }));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const portalUrl = "https://portal.example.com";
const bookCallUrl = "mailto:hello@example.com";
const env = { PORTAL_URL: portalUrl, BOOK_CALL_URL: bookCallUrl };
const production = { ...env, VERCEL_ENV: "production", SITE_URL: "https://tidemark.example" };
const pageFiles: Record<string, string> = {
  "/": "index", "/how-it-works": "how-it-works", "/what-we-audit": "what-we-audit", "/the-rules": "the-rules",
  "/pricing": "pricing", "/protect": "protect", "/sample-audit": "sample-audit", "/sample-result": "sample-result", "/about": "about",
  "/book-a-call": "book-a-call", "/privacy": "privacy", "/invoice-handling": "invoice-handling",
};
const html = new Map<string, string>();
// The pages that run script in the browser. Every other page ships only public/menu.js.
const scripted = ["/", "/how-it-works", "/pricing", "/protect", "/sample-result"];
// These tests start with the sample audit off, whatever features.ts ships, and the "on" tests turn it on. So
// turning it on in features.ts needs no change here.
(features.sampleAudit as Feature).on = false;
// Tests switch features on and off; each puts them back afterwards.
const shipped = Object.fromEntries(Object.entries(features).map(([id, entry]: [string, Feature]) => [id, entry.on]));
const restoreFeatures = () => {
  for (const [id, entry] of Object.entries(features) as [string, Feature][]) entry.on = shipped[id] ?? false;
};

beforeAll(async () => {
  vi.stubEnv("PORTAL_URL", portalUrl);
  vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
  vi.stubEnv("VERCEL_ENV", "preview");
  for (const route of routes) {
    const page = (await import(`./pages/${pageFiles[route.path]}.tsx`)) as { default: () => ReactNode; config?: unknown };
    expect(page.config, route.path).toEqual(scripted.includes(route.path) ? undefined : { unstable_runtimeJS: false });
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

// The team's address, as the owner gave it. About and How it works (email us the invoice) link to it.
const teamEmail = "mailto:audits@tidemarkaudit.com";

describe("trust sections", () => {
  const text = (markup: string) => markup.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "’");

  it("adds Who builds Tidemark below Why we started on About, with no names or profile links", () => {
    const about = /<main[\s\S]*<\/main>/.exec(html.get("/about") ?? "")?.[0] ?? "";
    expect(about.indexOf("Why we started")).toBeGreaterThan(-1);
    expect(about.indexOf("Who builds Tidemark")).toBeGreaterThan(about.indexOf("Why we started"));
    const team = text(about.slice(about.indexOf("Who builds Tidemark")));
    expect(team).toContain(
      "Tidemark is built by a small team with backgrounds in engineering and law. Our engineering experience spans backend systems and security at Microsoft, Meta and Squarespace. Our legal background includes practice at Cleary Gottlieb. Together, we build an audit process grounded in federal billing rules, shipping contracts and documented evidence.",
    );
    expect(team).toContain("Tidemark is not a law firm and does not give legal advice.");
    expect(team).toContain("audits@tidemarkaudit.com Book a 20-minute call");
    expect(about).toMatch(new RegExp(`<a class="[^"]*" href="${bookCallUrl}">Book a 20-minute call</a>`));
    expect(about).not.toMatch(/linkedin/i);
    expect(about.match(/<img[\s>]/g)).toHaveLength(1); // the ship photo only
  });

  it("links How we handle your invoices from /sample-audit and /privacy", () => {
    for (const route of ["/sample-audit", "/privacy"]) expect(attributes(html.get(route) ?? "", "href"), route).toContain("/invoice-handling");
  });

  it("uses the privacy page's deletion wording word for word", () => {
    const deletion =
      "We delete sample audit files, and the data we read from them, after 30 days unless you become a customer. That includes sample invoices you emailed us. To recognize repeat requests, we keep your company name, contact name, email address and file names for 12 months.";
    expect(text(html.get("/privacy") ?? "")).toContain(deletion);
    expect(text(html.get("/invoice-handling") ?? "")).toContain(deletion);
  });

  it("names who we share invoices with, and keeps the mailbox sentence", () => {
    const page = text(html.get("/invoice-handling") ?? "");
    expect(page).toContain(
      "We never sell your invoices. We share them with the carrier when we dispute a charge for a customer, and with the Federal Maritime Commission (FMC) when we file a complaint for a customer. We also use providers that run Tidemark for us: Amazon Web Services stores the files, Neon hosts our database, Vercel runs our websites, Google hosts our email, and Anthropic’s AI model reads the invoice pages.",
    );
    expect(page).toContain("If you email us an invoice, it also stays in our Google mailbox.");
  });

  it("uses curly apostrophes in everything a visitor can read", () => {
    // React writes a straight apostrophe in text as &#x27;. Attributes (alt text, labels, descriptions) count too.
    for (const [route, markup] of html) {
      expect(markup.replace(/<(style|script)[\s\S]*?<\/\1>/g, ""), route).not.toMatch(/&#x27;|&apos;|&#39;/);
      for (const value of markup.match(/\s(?:alt|aria-label|title|content|placeholder)="[^"]*"/g) ?? []) expect(value, route).not.toContain("'");
    }
    for (const route of routes) expect(`${route.title} ${route.description}`).not.toContain("'");
  });

  it("makes no certification or bank-grade claims", () => {
    expect(text(html.get("/invoice-handling") ?? "")).not.toMatch(/bank-grade|certif|SOC ?2|ISO ?27001|HIPAA|GDPR/i);
  });

  it("links See an example result from the home page and /sample-audit", () => {
    // The home page's link is a button in the closing section, so it has no full stop.
    expect(html.get("/")).toMatch(/<a href="\/sample-result" class="[^"]*">See an example result<\/a>/);
    expect(html.get("/sample-audit")).toMatch(/<a class="[^"]*" href="\/sample-result">See an example result\.<\/a>/);
  });
});

describe("links", () => {
  // Every file under public/, folders included: the home page's media sits in public/home/v7.
  const walkPublic = (folder: string): string[] => readdirSync(path.join(root, "public", folder)).flatMap((file) => (statSync(path.join(root, "public", folder, file)).isDirectory() ? walkPublic(`${folder}/${file}`) : [`${folder}/${file}`]));
  const publicFiles = walkPublic("");
  const paths = new Set<string>([...routes.map((route) => route.path), ...publicFiles]);

  it("resolves every internal link and form action", () => {
    const broken: string[] = [];
    for (const [route, markup] of html) {
      for (const target of [...attributes(markup, "href"), ...attributes(markup, "action"), ...attributes(markup, "src")]) {
        // A link within the page must point at an id that page has.
        if (target.startsWith("#")) {
          if (!markup.includes(` id="${target.slice(1)}"`)) broken.push(`${route} -> ${target}`);
          continue;
        }
        if (target.startsWith("http") || target.startsWith("mailto:")) continue;
        // next/image serves public files through the optimizer: /_next/image?url=%2Ffile.jpg&w=...
        const file = target.startsWith("/_next/image?") ? decodeURIComponent(new URLSearchParams(target.split("?")[1]?.replaceAll("&amp;", "&")).get("url") ?? "") : target;
        if (!paths.has(file.split("#")[0] ?? "")) broken.push(`${route} -> ${target}`);
        // A link to a part of another page must point at an id that page has.
        const [page, id] = file.split("#");
        if (id && !html.get(page ?? "")?.includes(` id="${id}"`)) broken.push(`${route} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("links outside the site only to the portal sign-in, the booking link and the team address", () => {
    const external = new Set<string>();
    for (const [route, markup] of html) {
      for (const target of attributes(markup, "href")) {
        if (/^(https?:|mailto:)/.test(target) && !target.startsWith("http://localhost:3000")) external.add(target);
        if (target === teamEmail) expect(["/about", "/how-it-works"]).toContain(route);
      }
    }
    expect([...external].sort()).toEqual([bookCallUrl, portalUrl, teamEmail].sort());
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
  // Both pages ship reviewed. Each test starts with them unreviewed so the guard stays tested.
  beforeEach(() => {
    for (const page of Object.values(legalPages)) page.reviewed = false;
  });
  afterEach(() => {
    restoreFeatures();
    for (const page of Object.values(legalPages)) page.reviewed = true;
  });

  it("fails a production build while a legal page is unreviewed, and only for that", () => {
    expect(() => assertReleasable(production)).toThrow(/Production build refused/);
    expect(releaseProblems(production)).toEqual([
      'privacy (/privacy) is "Last updated December 2026".',
      'theRules (/the-rules) is "Last updated December 2026".',
    ]);
    legalPages.privacy.reviewed = true;
    expect(releaseProblems(production)).toEqual(['theRules (/the-rules) is "Last updated December 2026".']);
    legalPages.theRules.reviewed = true;
    expect(() => assertReleasable(production)).not.toThrow();
  });

  it("no longer refuses production because a feature is off", () => {
    for (const page of Object.values(legalPages)) page.reviewed = true;
    expect(Object.values(features).some((entry: Feature) => !entry.on)).toBe(true);
    expect(() => assertReleasable(production)).not.toThrow();
  });

  it("passes a preview build with unreviewed pages", () => {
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

  it("runs the built-page check after next build", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts.build).toBe("next build --webpack && node check-release.mjs");
  });
});

describe("features that are off", () => {
  const pages = () => [...html].map(([route, markup]) => ({ route, html: markup }));
  const check = (markup: string) => availabilityProblems([{ route: "/x", html: `<html><head><title>Protect</title></head><body>${markup}</body></html>` }], features, bookCallUrl);
  const badge = '<span data-coming-soon="">Coming soon</span>';

  afterEach(() => {
    restoreFeatures();
  });

  it("finds nothing on the site: the sample audit is off and shown as Coming soon", () => {
    expect(features.sampleAudit.on).toBe(false);
    expect(availabilityProblems(pages(), features, bookCallUrl)).toEqual([]);
  });

  it("shows the sample audit offer with a badge, no form, and no link to the portal while it is off", () => {
    const page = html.get("/sample-audit") ?? "";
    expect(page).toContain("When the sample audit opens, send us 5–10 demurrage and detention invoices. A person reviews every one.");
    expect(page).toMatch(new RegExp(`<a class="[^"]*" href="${bookCallUrl}">Get early access</a>`));
    expect(page).not.toContain("Send your invoices");
    expect(page).toMatch(/data-feature="sampleAudit"[^>]*>[\s\S]*?data-coming-soon/);
    expect(page).not.toMatch(/<form|<input|<button/);
    expect(page).toContain(`href="${bookCallUrl}"`);
    const all = [...html.values()].join("");
    expect(attributes(all, "href")).not.toContain(`${portalUrl}/sample-audit`);
    // /sample-result was the upload placeholder before E2. It is now an illustrative example, linked only as one.
    const named = [...all.matchAll(/<a [^>]*href="\/sample-result(?:#[\w-]+)?"[^>]*>([^<]*)<\/a>/g)].map((match) => match[1] ?? "");
    expect(new Set(named)).toEqual(new Set(["Sample result", "See an example result", "See an example result.", "See the sample result", "Open the sample result"]));
    expect(attributes(all, "action")).toEqual([]);
    // Every Free sample audit button stays on this site's page.
    expect(html.get("/")).toMatch(/<a href="\/sample-audit" class="[^"]*">Get a free sample audit<\/a>/);
    expect(html.get("/pricing")).toMatch(/<a class="[^"]*" href="\/sample-audit">Get a free sample audit<\/a>/);
    expect(html.get("/about")).toMatch(/<a class="[^"]*" href="\/sample-audit">Free sample audit<\/a>/);
  });

  it("sends every sample audit button to the portal page once the feature is on", async () => {
    (features.sampleAudit as Feature).on = true;
    vi.stubEnv("PORTAL_URL", `${portalUrl}/`);
    vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
    const render = async (file: string) => renderToStaticMarkup(createElement(((await import(`./pages/${file}.tsx`)) as { default: () => ReactNode }).default));
    const [home, pricing, sample] = [await render("index"), await render("pricing"), await render("sample-audit")];
    vi.unstubAllEnvs();
    const target = `${portalUrl}/sample-audit`;
    expect(sampleAuditHref(`${portalUrl}/`)).toBe(target);
    expect(attributes(home, "href").filter((href) => href === target)).toHaveLength(4);
    expect(attributes(pricing, "href").filter((href) => href === target)).toHaveLength(3);
    expect(attributes(sample, "href").filter((href) => href === target)).toHaveLength(3);
    for (const page of [home, pricing, sample]) expect(attributes(page, "href")).not.toContain("/sample-audit");
    expect(sample).not.toMatch(/data-feature="sampleAudit"[^>]*>(?:(?!<\/main>)[\s\S])*data-coming-soon/);
    expect(sample).not.toMatch(/<form|<input|<button/);
    expect(sample).toContain("Send us 5–10 demurrage and detention invoices. A person reviews every one.");
    expect(sample).toMatch(new RegExp(`<a class="[^"]*" href="${target}">Send your invoices</a>`));
    expect(sample).not.toMatch(/Get early access|When the sample audit opens/);
    // Nothing on the page itself is still coming soon. The header's Protect link is.
    expect(/<main[\s\S]*<\/main>/.exec(sample)?.[0]).not.toMatch(/coming soon/i);
    expect(availabilityProblems([{ route: "/sample-audit", html: sample }, { route: "/", html: home }], features, bookCallUrl)).toEqual([]);
  });

  it("needs no other change to turn the sample audit on: every page still passes the release check", async () => {
    (features.sampleAudit as Feature).on = true;
    vi.stubEnv("PORTAL_URL", portalUrl);
    vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
    const on: { route: string; html: string }[] = [];
    for (const route of routes) {
      const page = (await import(`./pages/${pageFiles[route.path]}.tsx`)) as { default: () => ReactNode };
      on.push({ route: route.path, html: renderToStaticMarkup(createElement(page.default)) });
    }
    vi.unstubAllEnvs();
    expect(availabilityProblems(on, features, bookCallUrl)).toEqual([]);
    for (const page of on) expect(attributes(page.html, "href"), page.route).not.toContain("/sample-audit");
  });

  it("shows every unbuilt feature with a badge somewhere", () => {
    const all = [...html.values()].join("");
    const off = (Object.entries(features) as [string, Feature][]).filter(([, entry]) => !entry.on).map(([id]) => id);
    expect(off).toEqual(["sampleAudit", "protect"]);
    for (const id of off) expect(all).toMatch(new RegExp(`data-feature="${id}"[^>]*>[\\s\\S]*?data-coming-soon`));
  });

  it("passes a badged block with a read-more link and an early-access link", () => {
    expect(check(`<div data-feature="protect"><h2>Protect ${badge}</h2><a href="/protect">More</a><a href="${bookCallUrl}">Get early access</a></div>`)).toEqual([]);
  });

  it("fails a block without its badge", () => {
    expect(check('<div data-feature="protect"><h2>Protect</h2></div>')).toContain("/x: protect is shown without a Coming soon badge.");
  });

  it("fails a buy or sign-up action inside a badged block", () => {
    (features.checkBeforePay as Feature).on = false;
    expect(check(`<div data-feature="protect">${badge}<a href="${portalUrl}">Sign up</a></div>`)).toEqual([`/x: protect links to ${portalUrl}, so it looks available.`]);
    expect(check(`<div data-feature="checkBeforePay">${badge}<a href="/sample-audit">Start</a></div>`)).toEqual(["/x: checkBeforePay links to /sample-audit, so it looks available."]);
    expect(check(`<div data-feature="protect">${badge}<form action="/buy"><button>Buy</button></form></div>`)).toEqual(["/x: protect has a form or button, so it looks available."]);
  });

  it("fails a feature named outside a badged block, but not in the page title", () => {
    (features.checkBeforePay as Feature).on = false;
    (features.forwardingInbox as Feature).on = false;
    expect(check(`<div data-feature="protect">${badge} Protect</div><p>Try Protect today.</p>`)).toEqual(['/x: "Protect" (protect) appears without a Coming soon badge.']);
    expect(check("<p>Every new invoice checked before you pay it</p>")).toEqual(['/x: "checked before you pay" (checkBeforePay) appears without a Coming soon badge.']);
    expect(check("<p>Forward them by email</p>")).toEqual(['/x: "Forward them by email" (forwardingInbox) appears without a Coming soon badge.']);
    // A block without its badge does not hide the name.
    expect(check('<li data-feature="checkBeforePay">Check before pay</li>')).toContain('/x: "Check before pay" (checkBeforePay) appears without a Coming soon badge.');
  });

  it("fails a link or form to an off feature's placeholder", () => {
    // No shipped feature has a placeholder page any more (the sample audit's was /sample-result until E2), so give one for the test.
    const entry = features.sampleAudit as Feature;
    const shippedPlaceholder = entry.placeholder;
    entry.placeholder = "/sample-result";
    try {
      expect(check('<form action="/sample-result"></form>')).toEqual(["/x: a link or form goes to sampleAudit's placeholder /sample-result, so it looks available."]);
      entry.on = true;
      expect(check('<form action="/sample-result"></form>')).toEqual([]);
    } finally {
      entry.placeholder = shippedPlaceholder;
    }
  });

  it("fails a block for a feature that is not listed", () => {
    expect(check(`<div data-feature="nope">${badge}</div>`)).toEqual(['/x: data-feature="nope" is not in features.ts.']);
  });

  it("drops the badges, and the check, once a feature is on", async () => {
    (features.protect as Feature).on = true;
    const { default: Pricing } = (await import("./pages/pricing")) as { default: () => ReactNode };
    vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
    const markup = renderToStaticMarkup(createElement(Pricing));
    vi.unstubAllEnvs();
    expect(markup).not.toContain("data-coming-soon");
    expect(availabilityProblems([{ route: "/pricing", html: markup }], features, bookCallUrl)).toEqual([]);
  });
});

describe("cropped photos", () => {
  // Each photo fills a box of another shape (object-fit: cover), so it is drawn wider than the box whenever the
  // box is the squarer one. `sizes` must name that drawn width, or the browser loads a file too small and stretches it.
  const drawn = (box: { width: number; height: number }, photo: { width: number; height: number }) => Math.max(box.width, (box.height * photo.width) / photo.height);
  const sizesOf = (file: string) => /sizes="([^"]+)"/.exec(readFileSync(path.join(root, "src", file), "utf8"))?.[1] ?? "";
  /** The width a browser takes from `sizes` at a viewport width. Handles max-width queries, px, vw and calc(100vw - Npx). */
  const chosen = (sizes: string, viewport: number) => {
    for (const part of sizes.split(",").map((item) => item.trim())) {
      const query = /^\(max-width: (\d+)px\) (.+)$/.exec(part);
      if (query && viewport > Number(query[1])) continue;
      const value = query ? (query[2] ?? "") : part;
      const minus = /^calc\(100vw - (\d+)px\)$/.exec(value);
      return minus ? viewport - Number(minus[1]) : value === "100vw" ? viewport : Number(value.replace("px", ""));
    }
    throw new Error(`No size for ${viewport}`);
  };

  it("asks for the home port photo at the width it is drawn, on every screen", () => {
    const sizes = sizesOf("home/Services.tsx");
    // The box, measured in the browser: beside the text from 861px, above it below that.
    const boxes = [[320, 288, 262], [390, 348, 320], [430, 388, 340], [680, 638, 340], [760, 718, 340], [761, 685, 320], [860, 784, 320], [861, 395, 530], [1024, 477, 530], [1440, 555, 530], [2560, 555, 530]] as const;
    for (const [viewport, width, height] of boxes) expect(chosen(sizes, viewport), `${viewport}px`).toBeGreaterThanOrEqual(Math.floor(drawn({ width, height }, { width: 1774, height: 887 })));
  });

  it("asks for the About photo at the width it is drawn, on every screen", () => {
    const sizes = sizesOf("pages/about.tsx");
    const boxes = [[320, 288, 260], [390, 348, 260], [476, 434, 260], [760, 718, 296], [768, 692, 300], [1024, 948, 399], [1440, 1140, 510]] as const;
    for (const [viewport, width, height] of boxes) expect(chosen(sizes, viewport), `${viewport}px`).toBeGreaterThanOrEqual(Math.floor(drawn({ width, height }, { width: 1747, height: 1047 })));
  });

  it("can serve both photos at their full width for high-resolution screens", async () => {
    const { default: siteConfig } = await import("../next.config");
    vi.stubEnv("PORTAL_URL", portalUrl);
    vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
    const sizes = siteConfig("phase-production-server").images?.deviceSizes ?? [];
    vi.unstubAllEnvs();
    expect(Math.max(...sizes)).toBeGreaterThanOrEqual(1774);
  });
});

describe("services that can be switched off", () => {
  const render = async () => {
    vi.stubEnv("PORTAL_URL", portalUrl);
    vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
    const pages: { route: string; html: string }[] = [];
    for (const route of routes) {
      const page = (await import(`./pages/${pageFiles[route.path]}.tsx`)) as { default: () => ReactNode };
      pages.push({ route: route.path, html: renderToStaticMarkup(createElement(page.default)) });
    }
    vi.unstubAllEnvs();
    return pages;
  };
  const text = (pages: { route: string; html: string }[], route: string) => (/<main[\s\S]*<\/main>/.exec(pages.find((page) => page.route === route)?.html ?? "")?.[0] ?? "").replace(/<[^>]+>/g, "");
  const sharing = "We share them with the carrier when we dispute a charge for a customer, and with the Federal Maritime Commission (FMC) when we file a complaint for a customer.";

  afterEach(() => {
    restoreFeatures();
  });

  it("ships both on, with the approved wording, and the check would catch each if it were switched off", async () => {
    expect([features.forwardingInbox.on, features.fmcComplaints.on]).toEqual([true, true]);
    const pages = await render();
    expect(text(pages, "/how-it-works")).toContain("Upload the PDF in your portal, or email it to audits@tidemarkaudit.com. Add these if you have them.");
    expect(text(pages, "/how-it-works")).toContain("We show you the carrier’s answer and your options. Where needed, we file a charge complaint with the Federal Maritime Commission (FMC).");
    expect(text(pages, "/pricing")).toContain("FMC complaints when a carrier refuses");
    expect(text(pages, "/pricing")).toContain("We send the disputes you approve and follow up with the carrier. We file FMC complaints when a carrier refuses.");
    expect(availabilityProblems(pages, features, bookCallUrl)).toEqual([]);
    expect(blindSpots(pages, features, bookCallUrl)).toEqual([]);
    // The same pages with a switch off fail, naming the claim.
    (features.forwardingInbox as Feature).on = false;
    expect(availabilityProblems(pages, features, bookCallUrl)).toEqual([
      '/how-it-works: "email it to audits@" (forwardingInbox) appears without a Coming soon badge.',
      '/how-it-works: "email it to" (forwardingInbox) appears without a Coming soon badge.',
    ]);
    (features.forwardingInbox as Feature).on = true;
    (features.fmcComplaints as Feature).on = false;
    expect(availabilityProblems(pages, features, bookCallUrl)).toEqual([
      '/how-it-works: "file a charge complaint" (fmcComplaints) appears without a Coming soon badge.',
      '/how-it-works: "complaint with the Federal Maritime Commission" (fmcComplaints) appears without a Coming soon badge.',
      '/pricing: "FMC complaints" (fmcComplaints) appears without a Coming soon badge.',
      '/pricing: "file FMC complaints" (fmcComplaints) appears without a Coming soon badge.',
    ]);
  });

  it("does not invite emailed invoices while the forwarding inbox is off", async () => {
    (features.forwardingInbox as Feature).on = false;
    const pages = await render();
    expect(text(pages, "/how-it-works")).toContain("Upload the PDF in your portal. Add these if you have them.");
    expect(pages.find((page) => page.route === "/how-it-works")?.html).not.toMatch(/mailto:|audits@/);
    expect(text(pages, "/how-it-works")).toContain("Where needed, we file a charge complaint");
    // What happens to an invoice someone did email is a fact, not an invitation. So is the team's address on About.
    expect(text(pages, "/invoice-handling")).toContain("If you email us an invoice, it also stays in our Google mailbox.");
    expect(text(pages, "/about")).toContain("audits@tidemarkaudit.com");
    expect(availabilityProblems(pages, features, bookCallUrl)).toEqual([]);
  });

  it("says nowhere that we file FMC complaints while that is off, and keeps the legal facts and the sharing sentence", async () => {
    (features.fmcComplaints as Feature).on = false;
    const pages = await render();
    expect(text(pages, "/how-it-works")).toMatch(/The carrier says no\.We show you the carrier’s answer and your options\.(?! Where)/);
    expect(text(pages, "/pricing")).toContain("Disputes sent and followed up for youReport for every finding");
    expect(text(pages, "/pricing")).toMatch(/We send the disputes you approve and follow up with the carrier\.(?! We file)/);
    for (const page of pages) {
      if (page.route === "/the-rules" || page.route === "/invoice-handling") continue;
      expect(text(pages, page.route), page.route).not.toMatch(/FMC|Federal Maritime|complaint/i);
    }
    expect(text(pages, "/the-rules")).toContain("Charge complaints against carriers have no time limit for charges on or after June 16, 2022, though the FMC can decline.");
    expect(text(pages, "/invoice-handling")).toContain(sharing);
    expect(text(pages, "/how-it-works")).toContain("or email it to audits@tidemarkaudit.com.");
    expect(availabilityProblems(pages, features, bookCallUrl)).toEqual([]);
  });

  it("passes with both off, and allows the sharing sentence only as written and only on its page", async () => {
    (features.forwardingInbox as Feature).on = false;
    (features.fmcComplaints as Feature).on = false;
    expect(availabilityProblems(await render(), features, bookCallUrl)).toEqual([]);
    const body = (words: string) => `<html><head><title>x</title></head><body><p>${words}</p></body></html>`;
    const check = (route: string, words: string) => availabilityProblems([{ route, html: body(words) }], features, bookCallUrl);
    expect(check("/invoice-handling", sharing)).toEqual([]);
    expect(check("/pricing", sharing)).not.toEqual([]);
    expect(check("/invoice-handling", `${sharing} We file complaints for you.`)).toEqual(['/invoice-handling: "file complaints" (fmcComplaints) appears without a Coming soon badge.']);
    for (const claim of ["We’ll file a complaint with the FMC.", "FMC complaint included.", "Filing a charge complaint is free.", "We take complaints to the Federal Maritime Commission."]) expect(check("/x", claim), claim).not.toEqual([]);
    for (const invite of ["Email your invoices to us.", "Send them to audits@tidemarkaudit.com.", "Just email us your PDFs.", "Forward invoices by email."]) expect(check("/x", invite), invite).not.toEqual([]);
    for (const fine of ["If you email us an invoice, it also stays in our Google mailbox.", "That includes sample invoices you emailed us.", "An email before time runs out.", "Charge complaints against carriers have no time limit, though the FMC can decline."]) expect(check("/x", fine), fine).toEqual([]);
  });
});

describe("badge and sample data", () => {
  it("says Coming soon and never a date", () => {
    for (const [route, markup] of html) {
      for (const tag of markup.match(/<span[^>]*data-coming-soon[^>]*>[^<]*<\/span>/g) ?? []) expect(tag, route).toMatch(/>Coming soon<\/span>$/);
    }
    expect([...html.values()].join("")).not.toMatch(/Coming later|launches later/);
  });

  it("puts Protect in the nav with a badge and links the home Protect column to /protect", () => {
    for (const markup of html.values()) expect(markup).toMatch(/<a href="\/protect"[^>]*data-feature="protect"[^>]*>Protect<span[^>]*data-coming-soon/);
    expect(html.get("/")).toMatch(/<a class="[^"]*" href="\/protect">Learn about Protect<\/a>/);
    expect(html.get("/pricing")).toMatch(/<a href="\/protect" class="[^"]*">See how Protect works<\/a>/);
  });

  it("labels every example as illustrative", () => {
    expect(html.get("/pricing")?.match(/Illustrative · sample data/g)).toHaveLength(2);
    expect(html.get("/protect")?.match(/Illustrative · sample data/g)).toHaveLength(2);
    expect(html.get("/protect")).toContain("TSTU3001009");
    expect(html.get("/sample-result")).toContain("Illustrative example");
  });

  it("offers the sample audit as 5–10 invoices in 3 business days", () => {
    const all = [...html.values()].join("");
    expect(all).not.toMatch(/ten invoices/i);
    expect(html.get("/")).toContain("Send us 5–10 invoices.");
    expect(html.get("/")).toContain("We’ll check each one and share the results within three business days.");
    expect(html.get("/sample-audit")).toContain("send us 5–10 demurrage and detention invoices.");
    expect(html.get("/sample-audit")).toContain("In 3 business days, once we have enough documents to review.");
  });

  it("books calls through BOOK_CALL_URL only, with no fake time slots", () => {
    const page = html.get("/book-a-call") ?? "";
    expect(page).not.toMatch(/AM ET|Pick a time/);
    expect(attributes(page, "href")).toContain(bookCallUrl);
    expect(html.get("/protect")?.split(`href="${bookCallUrl}"`)).toHaveLength(3);
  });

  it("shows Check before pay as live, and emailing invoices as a manual service", () => {
    expect(features.checkBeforePay.on).toBe(true);
    for (const route of ["/", "/pricing", "/how-it-works"]) {
      const markup = html.get(route) ?? "";
      const badges = [...markup.matchAll(/data-feature="(\w+)"[^>]*>(?:(?!data-feature=)[\s\S])*?data-coming-soon/g)].map((match) => match[1]);
      expect(badges, route).not.toContain("checkBeforePay");
    }
    expect(html.get("/")).toContain("Upload a new invoice. Within two business days, we’ll show your accounts payable team which charges look right and which ones to question.");
    // Staff handle emailed invoices by hand, so the line has no badge and nothing says it is automatic.
    expect(html.get("/")).not.toMatch(/forward/i);
    expect(features.forwardingInbox.on).toBe(true);
    expect(html.get("/how-it-works")).toContain('or email it to <a href="mailto:audits@tidemarkaudit.com">audits@tidemarkaudit.com</a>.');
    for (const [route, markup] of html) expect(markup, route).not.toMatch(/automatic/i);
    expect(html.get("/pricing")).toContain("A $1,500 bill. You pay $500, we dispute $1,000.");
    expect(html.get("/pricing")).toContain("If a carrier requires payment to release a container, you pay and we dispute it after.");
    expect(html.get("/pricing")).toContain("For importers who want their money back and every new bill checked.");
    expect(html.get("/pricing")?.match(/data-coming-soon/g)).toHaveLength(3); // Protect: the nav, the Menu and the card
  });

  it("calls the footer link Pricing", () => {
    expect(html.get("/")).not.toContain(">Plans<");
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
    // The local dev server alone allows 'unsafe-eval', which `next dev` needs to run the home page's script.
    expect(headers).toEqual([{ source: "/:path*", headers: siteHeaders(false, true) }, { source: "/home/v7/:file*", headers: mediaHeaders }]);
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("PORTAL_URL", portalUrl);
    vi.stubEnv("BOOK_CALL_URL", bookCallUrl);
    const built = await siteConfig("phase-production-server").headers?.();
    vi.unstubAllEnvs();
    expect(built?.[0]).toEqual({ source: "/:path*", headers: siteHeaders(false) });
    const policy = "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'";
    for (const production of [true, false]) expect(siteHeaders(production).find((header) => header.key === "Content-Security-Policy")?.value).toBe(policy);
    expect(siteHeaders(false, true).find((header) => header.key === "Content-Security-Policy")?.value).toBe(policy.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'"));
    expect(mediaHeaders).toEqual([{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }]);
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
