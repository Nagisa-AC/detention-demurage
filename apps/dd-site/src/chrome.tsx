import Head from "next/head";
import type { ReactNode } from "react";
import { Eyebrow, Logo } from "ui";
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

const footerLinks: { href: RoutePath; label: string }[] = [
  { href: "/how-it-works", label: "How it works" },
  { href: "/what-we-audit", label: "What we audit" },
  { href: "/the-rules", label: "The rules" },
  { href: "/pricing", label: "Pricing" },
  { href: "/privacy", label: "Privacy" },
];

/** One public page: head tags, the navy header, the page, and the footer. */
export function SitePage({ path, children }: { path: RoutePath; children: ReactNode }) {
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
      <a className={s.skip} href="#main">Skip to content</a>
      <SiteHeader current={path} />
      <main id="main">{children}</main>
      <SiteFooter />
    </>
  );
}

function SiteHeader({ current }: { current: RoutePath }) {
  const { portalUrl } = siteConfig();
  const links = nav.map((item) => (
    <a key={item.href} href={item.href} aria-current={item.href === current ? "page" : undefined} {...(item.feature ? scope(item.feature) : {})}>
      {item.label}
      {item.feature ? <ComingSoon feature={item.feature} onNavy small /> : null}
    </a>
  ));
  return (
    <header className={s.header}>
      <a href="/" className={s.home} aria-label="Tidemark home">
        <Logo variant="on-dark" />
      </a>
      <nav className={s.nav} aria-label="Main">
        {links}
      </nav>
      <a className={s.signIn} href={portalUrl}>Sign in</a>
      <a className={s.headerCta} href={sampleAuditHref(portalUrl)}>Free sample audit</a>
      <details className={s.menu}>
        <summary>Menu</summary>
        <nav aria-label="Main, small screens">
          {links}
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

/** Pill links drawn on the site. `teal` is the drawn primary call to action. */
export function Pill({ href, tone, size = "md", children }: { href: string; tone: "teal" | "navy" | "outline" | "ghost"; size?: "md" | "tall" | "lg" | "block"; children: ReactNode }) {
  return <a href={href} className={`${s.pill} ${s[tone]} ${s[size]}`}>{children}</a>;
}

/** Small caps above a heading. Teal uses the kit's Eyebrow; mute and fog are the drawn grays. */
export function Eye({ tone = "mute", children }: { tone?: "mute" | "teal" | "fog"; children: ReactNode }) {
  if (tone === "teal") return <Eyebrow>{children}</Eyebrow>;
  return <p className={`${s.eye} ${s[`eye_${tone}`]}`}>{children}</p>;
}

/** Page hero used by the inner pages: an eyebrow, an h1 and a lede, on navy or cream. */
export function Hero({ eyebrow, title, lede, dark }: { eyebrow: string; title: string; lede: string; dark: boolean }) {
  return (
    <section className={`${s.hero} ${dark ? s.heroDark : s.heroLight}`}>
      <Eye tone={dark ? "fog" : "mute"}>{eyebrow}</Eye>
      <h1 className={s.heroTitle}>{title}</h1>
      <p className={s.heroLede}>{lede}</p>
    </section>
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
