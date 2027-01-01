import Head from "next/head";
import type { ReactNode } from "react";
import { Logo } from "ui";
import { features, sampleAuditHref, type FeatureId } from "../features";
import { siteConfig } from "./config";
import { organizationJsonLd, routeFor, type RoutePath } from "./seo";
import s from "./site.module.css";

const nav: { href: RoutePath; label: string; feature?: FeatureId }[] = [
  { href: "/how-it-works", label: "How it works" },
  { href: "/what-we-audit", label: "What we audit" },
  { href: "/the-rules", label: "The rules" },
  { href: "/pricing", label: "Pricing" },
  { href: "/protect", label: "Protect", feature: "protect" },
  { href: "/about", label: "About" },
];

/** The Menu button lists every page, at every screen size. Page not found is not a page to visit, so it is not here. */
const menuLinks: typeof nav = [
  ...nav,
  { href: "/", label: "Home" },
  { href: "/sample-result", label: "Sample result" },
  { href: "/sample-audit", label: "Free sample audit" },
  { href: "/book-a-call", label: "Book a call" },
  { href: "/invoice-handling", label: "How we handle your invoices" },
  { href: "/privacy", label: "Privacy" },
];

const footerLinks: { href: RoutePath; label: string }[] = [
  { href: "/how-it-works", label: "How it works" },
  { href: "/what-we-audit", label: "What we audit" },
  { href: "/the-rules", label: "The rules" },
  { href: "/pricing", label: "Pricing" },
  { href: "/privacy", label: "Privacy" },
];

/** One public page: head tags, the navy header, the page, and the footer. `className` styles the page's <main>. */
export function SitePage({ path, className, children }: { path: RoutePath; className?: string | undefined; children: ReactNode }) {
  const route = routeFor(path);
  const config = siteConfig();
  const url = `${config.siteUrl}${path === "/" ? "/" : path}`;
  return (
    <>
      <Head>
        <title>{route.title}</title>
        <meta name="description" content={route.description} />
        <link rel="canonical" href={url} />
        <meta name="robots" content={config.production ? "index, follow" : "noindex, nofollow"} />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="Tidemark" />
        <meta property="og:title" content={route.title} />
        <meta property="og:description" content={route.description} />
        <meta property="og:url" content={url} />
        <meta property="og:image" content={`${config.siteUrl}/og.png`} />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:image:alt" content="Tidemark. Pay what you owe. Not a dollar more." />
        <meta name="twitter:card" content="summary_large_image" />
        {path === "/" ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: organizationJsonLd(config.siteUrl) }} /> : null}
      </Head>
      <Frame current={path} className={className}>{children}</Frame>
    </>
  );
}

/** Page not found: the same header and footer, never indexed, and with no address of its own. */
export function NotFoundPage({ className, children }: { className?: string | undefined; children: ReactNode }) {
  return (
    <>
      <Head><title>Page not found · Tidemark</title><meta name="robots" content="noindex" /></Head>
      <Frame current={null} className={className}>{children}</Frame>
    </>
  );
}

function Frame({ current, className, children }: { current: RoutePath | null; className?: string | undefined; children: ReactNode }) {
  return (
    <>
      <a className={s.skip} href="#main">Skip to content</a>
      <SiteHeader current={current} />
      <main id="main" className={className}>{children}</main>
      <SiteFooter />
    </>
  );
}

function SiteHeader({ current }: { current: RoutePath | null }) {
  const { portalUrl } = siteConfig();
  const link = (item: (typeof nav)[number]) => (
    <a key={item.href} href={item.href === "/sample-audit" ? sampleAuditHref(portalUrl) : item.href} aria-current={item.href === current ? "page" : undefined} {...(item.feature ? scope(item.feature) : {})}>
      {item.label}
      {item.feature ? <ComingSoon feature={item.feature} onNavy small /> : null}
    </a>
  );
  return (
    <header className={s.header}>
      <a href="/" className={s.home} aria-label="Tidemark home">
        <Logo variant="on-dark" />
      </a>
      <nav className={s.nav} aria-label="Main">
        {nav.map(link)}
      </nav>
      <a className={s.signIn} href={portalUrl}>Sign in</a>
      <a className={s.headerCta} href={sampleAuditHref(portalUrl)}>Free sample audit</a>
      {/* Opens and closes without script. public/menu.js adds Escape, clicking outside and moving focus away. */}
      <details className={s.menu} data-menu="">
        <summary>Menu</summary>
        <nav aria-label="All pages">
          {menuLinks.map(link)}
          <a href={portalUrl}>Sign in</a>
        </nav>
      </details>
    </header>
  );
}

function SiteFooter() {
  return (
    <footer className={s.footer}>
      <Logo variant="on-dark" />
      <span>New Haven, CT</span>
      <nav aria-label="Footer" className={s.footerNav}>
        {footerLinks.map((item) => (
          <a key={item.label} href={item.href}>{item.label}</a>
        ))}
      </nav>
      <span className={s.disclaimer}>Not a law firm. Reports are not legal advice.</span>
    </footer>
  );
}

/** Where a "Free sample audit" button goes: the portal's upload page once the feature is on. */
export function sampleAuditLink(): string {
  return sampleAuditHref(siteConfig().portalUrl);
}

/**
 * Marks a block that describes one feature. While the feature is off, the block must hold its
 * ComingSoon badge and no buy or sign-up action, or a production build fails (src/release.ts).
 */
export function scope(feature: FeatureId): { "data-feature": FeatureId } {
  return { "data-feature": feature };
}

/** "Coming soon", while the feature is off in features.ts. Amber on light backgrounds, translucent on navy. */
export function ComingSoon({ feature, onNavy = false, small = false }: { feature: FeatureId; onNavy?: boolean; small?: boolean }) {
  if (features[feature].on) return null;
  return <span className={[s.soon, onNavy ? s.soonNavy : s.soonLight, small ? s.soonSmall : null].filter(Boolean).join(" ")} data-coming-soon="">Coming soon</span>;
}
