import type { Metadata } from "next";
import { Logo, site, themeCss, themes } from "ui";
import { SampleReportView } from "../../sample-report-view";
import "../sample-audit/sample-audit.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Your sample audit report · Tidemark",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Light only, like the sample audit form: the kit's light theme and the site colors. */
const siteVars = (Object.keys(site) as (keyof typeof site)[])
  .map((key) => `--site-${key.replace(/[A-Z0-9]/g, (letter) => `-${letter.toLowerCase()}`)}:${site[key]}`)
  .join(";");
const pageStyles = `${themeCss(".sample-page", themes.portal)}.sample-page{${siteVars}}`;

/**
 * The private sample report link. No session: the middleware lets exactly /sample-report through without reading a
 * cookie. The token is in the URL fragment, which the browser never sends; the view posts it to /api/sample-report.
 * The page shows the company name and that one report, nothing else.
 */
export default function SampleReportPage() {
  return (
    <div className="sample-page">
      <style dangerouslySetInnerHTML={{ __html: pageStyles }} />
      <header className="sample-header">
        <Logo variant="on-dark" />
      </header>
      <main>
        <section className="sample-hero">
          <p className="sample-eye">Free sample audit</p>
          <h1 className="sample-title">Your sample audit report</h1>
        </section>
        <SampleReportView />
      </main>
    </div>
  );
}
