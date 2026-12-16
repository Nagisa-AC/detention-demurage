import { siteConfig } from "../config";
import { ComingSoon, Eye, Pill, SitePage, scope } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/**
 * Protect is not built (`features.protect`): the whole page is one Coming soon block, and both early-access
 * buttons open BOOK_CALL_URL. Every number is sample data for one container, SLLU0000112 at Port Newark.
 */
const alerts = [
  { kind: "red", icon: "!", title: "Free time ends Friday", body: "SLLU0000112 has no pickup booked. Demurrage starts Saturday at $250/day.", when: "Wed Feb 12 · 9:02 AM" },
  { kind: "amber", icon: "◆", title: "Evidence saved", body: "Port Newark shows no open appointments Feb 13–14. Screenshot and timestamp stored.", when: "Thu Feb 13 · 2:15 PM" },
  { kind: "teal", icon: "✓", title: "Picked up in free time", body: "Empty return due Feb 19. We’ll remind you the day before.", when: "Fri Feb 14 · 8:32 AM" },
] as const;

/** Dot and label color by step type: navy, red (alert), amber (evidence), teal (returned). */
const timeline = [
  { date: "Feb 10", label: "Available", kind: "navy", body: "Ready at Port Newark. Free time starts." },
  { date: "Feb 12", label: "Alert", kind: "red", body: "Free time ends Friday." },
  { date: "Feb 13", label: "Evidence", kind: "amber", body: "Terminal record saved." },
  { date: "Feb 14", label: "Picked up", kind: "navy", body: "Inside free time." },
  { date: "Feb 18", label: "Alert", kind: "red", body: "Empty due back tomorrow." },
  { date: "Feb 19", label: "Returned", kind: "teal", body: "Empty back on time." },
] as const;

const tone = { navy: s.toneNavy, red: s.toneRed, amber: s.toneAmber, teal: s.toneTeal };

const included = [
  { title: "Free-time alerts", body: "A heads-up before free time and empty returns run out, while there is still time to act." },
  { title: "Evidence on file", body: "Terminal records saved as delays happen, ready if a charge needs disputing." },
  { title: "Cost forecast", body: "What each active container will cost if it stays another day." },
  { title: "Monthly report", body: "Your D&D costs by carrier and terminal, and what was avoided." },
];

export default function Protect() {
  const { bookCallUrl } = siteConfig();
  return (
    <SitePage path="/protect">
      <div {...scope("protect")}>
        <section className={`${s.pHero} ${s.heroDark}`}>
          <div>
            <p className={s.pEyebrow}><span className={`${s.eye} ${s.eye_fog}`}>Protect</span><ComingSoon feature="protect" onNavy /></p>
            <h1 className={s.heroTitle}>The cheapest charge is the one you never get.</h1>
            <p className={s.heroLede}>Alerts before free time runs out, and evidence saved as it happens. For importers who want fewer charges, not just refunds.</p>
            <dl className={s.pStats}>
              <div><dt className={s.pStatNum}>$0</dt><dd>billed on this container</dd></div>
              <div><dt className={s.pStatNum}>$1,000</dt><dd>a 4-day delay would have cost</dd></div>
            </dl>
            <div className={s.pCta}><Pill href={bookCallUrl} tone="teal" size="lg">Get early access</Pill></div>
          </div>
          <figure className={s.pAlerts}>
            <ol aria-label="Sample alerts for SLLU0000112">
              {alerts.map((alert) => (
                <li key={alert.title} className={s.pAlert}>
                  <span className={`${s.pIcon} ${tone[alert.kind]}`} aria-hidden="true">{alert.icon}</span>
                  <div>
                    <p className={s.pAlertHead}><b>{alert.title}</b><span>{alert.when}</span></p>
                    <p className={s.pAlertBody}>{alert.body}</p>
                  </div>
                </li>
              ))}
            </ol>
            <figcaption className={s.pNote}>Illustrative · sample data</figcaption>
          </figure>
        </section>
        <section className={`${s.sec} ${s.white}`} aria-labelledby="ten-days">
          <Eye>One container · SLLU0000112 · Port Newark</Eye>
          <h2 id="ten-days" className={`${s.h2} ${s.mt12}`}>Ten days. Two alerts. $0 billed.</h2>
          <ol className={s.pTimeline}>
            {timeline.map((step) => (
              <li key={`${step.date}-${step.label}`} className={tone[step.kind]}>
                <span className={s.pDot} aria-hidden="true" />
                <p className={s.pDate}>{step.date}</p>
                <p className={s.pLabel}>{step.label}</p>
                <p className={s.ink2}>{step.body}</p>
              </li>
            ))}
          </ol>
          <p className={`${s.sub} ${s.mt20}`}>Illustrative · sample data</p>
        </section>
        <section className={s.sec} aria-labelledby="included">
          <h2 id="included" className={s.h2}>What’s included</h2>
          <div className={`${s.four} ${s.mt28}`}>
            {included.map((item) => (
              <div key={item.title} className={s.ruled}>
                <h3 className={s.stepTitle}>{item.title}</h3>
                <p className={s.ink2}>{item.body}</p>
              </div>
            ))}
          </div>
        </section>
        <section className={`${s.sec} ${s.pStrip}`} aria-labelledby="protect-pricing">
          <div>
            <p className={s.pEyebrow}><span className={`${s.eye} ${s.eye_fog}`}>Pricing</span><ComingSoon feature="protect" onNavy /></p>
            <h2 id="protect-pricing" className={s.pStripTitle}>Monthly, plus a lower recovery fee.</h2>
            <p className={s.pStripNote}>Everything in Recover is included. Pricing is set per customer by container volume.</p>
          </div>
          <Pill href={bookCallUrl} tone="teal" size="lg">Join the early access list</Pill>
        </section>
      </div>
    </SitePage>
  );
}
