import type { Metadata } from "next";
import { Logo, site, themeCss, themes } from "ui";
import { sampleIntakeOpen, sampleLinks } from "../../sample-audit";
import { SampleContact } from "../../sample-contact";
import { SampleForm } from "../../sample-form";
import "./sample-audit.css";
import { SAMPLE_HEADLINE, SAMPLE_REFUSED, SAMPLE_SUB } from "../../sample-text";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Free sample audit · Tidemark" };

/** Light only, like the public site: the kit's light theme and the site colors, whatever the portal theme cookie says. */
const siteVars = (Object.keys(site) as (keyof typeof site)[])
  .map((key) => `--site-${key.replace(/[A-Z0-9]/g, (letter) => `-${letter.toLowerCase()}`)}:${site[key]}`)
  .join(";");
const pageStyles = `${themeCss(".sample-page", themes.portal)}.sample-page{${siteVars}}`;

/**
 * The public sample audit page. No session: the middleware lets /sample-audit through without reading a
 * cookie, and nothing here looks one up. It shows the form only while intake is switched on.
 */
export default function SampleAuditPage() {
  const open = sampleIntakeOpen(process.env);
  const links = sampleLinks(process.env);
  return (
    <div className="sample-page">
      <style dangerouslySetInnerHTML={{ __html: pageStyles }} />
      <header className="sample-header">
        {links.site === null ? (
          <Logo variant="on-dark" />
        ) : (
          <a className="sample-home" href={links.site} aria-label="Tidemark home">
            <Logo variant="on-dark" />
          </a>
        )}
      </header>
      <main>
        <section className="sample-hero">
          <p className="sample-eye">Free sample audit</p>
          <h1 className="sample-title">{SAMPLE_HEADLINE}</h1>
          <p className="sample-sub">{SAMPLE_SUB}</p>
        </section>
        {open ? (
          <SampleForm links={links} />
        ) : (
          <div className="sample-card" role="status">
            <p className="sample-done-text">{SAMPLE_REFUSED.unavailable}</p>
            <SampleContact links={links} />
          </div>
        )}
      </main>
    </div>
  );
}
