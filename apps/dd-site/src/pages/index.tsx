import Head from "next/head";
import { useRef } from "react";
import { home } from "ui";
import { SitePage, sampleAuditLink } from "../chrome";
import { Hero } from "../home/Hero";
import { Icon, type IconName } from "../home/icons";
import { SamplePortal, type PortalHandle } from "../home/Portal";
import { PriceSlider } from "../home/PriceSlider";
import { Services } from "../home/Services";
import { largeScreen, media, smallScreen } from "../home/use-hero-video";
import { Walkthrough } from "../home/Walkthrough";
import s from "../home/home.module.css";

// The only page on the site that runs script in the browser: the sample portal, the walkthrough, the
// slider and the video need it. Everything a visitor first sees is in the HTML before any script runs.

/** The home page's colors, from packages/ui tokens, as CSS variables. Only this page carries them. */
const homeVars = `:root{${(Object.keys(home) as (keyof typeof home)[])
  .map((key) => `--home-${key.replace(/[A-Z0-9]/g, (letter) => `-${letter.toLowerCase()}`)}:${home[key]}`)
  .join(";")}}`;

const principles: { icon: IconName; title: string; body: string }[] = [
  { icon: "FileSearch", title: "Trace every finding.", body: "See which invoice line we questioned, the record we used and how we calculated the difference." },
  { icon: "Users", title: "Get a human review.", body: "A person checks each invoice. If a record is missing, we tell you what we still need to verify the charge." },
  { icon: "ShieldCheck", title: "Keep control.", body: "You approve each dispute in the portal. If anything changes, we ask again. Refunds and credits go directly to you." },
];

export default function Home() {
  const sampleAudit = sampleAuditLink();
  const portal = useRef<PortalHandle | null>(null);
  return (
    <SitePage path="/">
      <Head>
        {/* The ship still, fetched early: the small file on phones, the large one elsewhere. The CSS picks the same way. */}
        <link rel="preload" as="image" href={`${media}/underway-small.webp`} media={smallScreen} fetchPriority="high" />
        <link rel="preload" as="image" href={`${media}/underway.webp`} media={largeScreen} fetchPriority="high" />
      </Head>
      <style dangerouslySetInnerHTML={{ __html: homeVars }} />
      <div className={s.home}>
        <Hero sampleAuditHref={sampleAudit} portalAnchor="#portal" />
        <SamplePortal sampleAuditHref={sampleAudit} handle={portal} />
        <Walkthrough onReadDispute={() => portal.current?.dispatch({ type: "readDispute" })} />
        <Services />
        <section className={s.evidence} aria-labelledby="evidenceTitle">
          <div className={s.inner}>
            <div className={s.kicker}>Your records, your decisions</div>
            <h2 id="evidenceTitle">You can check our work.</h2>
            <div className={s.principles}>
              {principles.map((item) => (
                <div key={item.title}><span><Icon name={item.icon} size={22} /></span><h3>{item.title}</h3><p>{item.body}</p></div>
              ))}
            </div>
          </div>
        </section>
        <PriceSlider />
        <section className={s.closing} aria-labelledby="closingTitle">
          <div className={s.inner}>
            <div className={s.kicker}>Free sample audit</div>
            <h2 id="closingTitle">Start with a few invoices.</h2>
            <p>Send us 5–10 invoices. We’ll check each one and share the results within three business days.</p>
            <div className={s.ctaRow}>
              <a href={sampleAudit} className={`${s.pill} ${s.lg} ${s.teal}`}>Get a free sample audit</a>
              <a href="/sample-result" className={`${s.pill} ${s.lg}`}>See an example result</a>
            </div>
          </div>
        </section>
      </div>
    </SitePage>
  );
}
