import { ComingSoon, Eye, Hero, SitePage, scope } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

const steps = [
  { title: "Send us your D&D invoices", body: "Upload PDFs. We take invoices back to June 16, 2022." },
  { title: "We check every line", body: "Each value is read and confirmed by a person, then tested against the 20 items federal rules require, your free time, the math and duplicates." },
  { title: "You approve the disputes", body: "You see every finding, the calculation and the page it’s on. Nothing is sent without your yes." },
  { title: "We dispute and you get paid", body: "We send disputes to the carrier and, where needed, file a charge complaint with the FMC. You pay 25% of what comes back. Nothing if nothing does." },
];

/** Eleven days on the drawn timeline: 3 free, 2 billed inside free time, 6 charged. */
const days = ["free", "free", "free", "redBar", "redBar", "charged", "charged", "charged", "charged", "charged", "charged"] as const;

export default function HowItWorks() {
  return (
    <SitePage path="/how-it-works">
      <Hero dark eyebrow="How it works" title="Four steps. You make one decision." lede="Most importers never check their demurrage and detention invoices line by line. We do it for you." />
      <ol className={`${s.sec} ${s.white} ${s.four}`}>
        {steps.map((step, index) => (
          <li key={step.title} className={s.ruled} style={{ listStyle: "none" }}>
            <span className={s.stepNum} aria-hidden="true">{`0${index + 1}`}</span>
            <h2 className={s.stepTitle}>{step.title}</h2>
            <p className={s.ink2}>{step.body}</p>
            {index === 0 ? (
              <p className={s.soonLine} {...scope("forwardingInbox")}>Forward them by email <ComingSoon feature="forwardingInbox" /></p>
            ) : null}
          </li>
        ))}
      </ol>
      <section className={`${s.sec} ${s.split}`}>
        <div>
          <Eye>A real finding</Eye>
          <h2 className={s.h2} style={{ marginTop: 14 }}>Two days billed inside free time. $500 back.</h2>
          <p className={s.ink2} style={{ marginTop: 14 }}>Free time ran Feb 10–14. The carrier started charging Feb 13. Every report shows the days, the rates and the invoice page.</p>
        </div>
        <figure className={s.card} style={{ padding: 24, margin: 0 }}>
          <div className={s.bars} role="img" aria-label="Timeline: three free days, two days billed inside free time, six charged days.">
            {days.map((kind, index) => <span key={index} className={s[kind]} />)}
          </div>
          <p className={`${s.mono} ${s.calc}`}>
            Billed ........ $1,600.00<br />Owed .......... $1,100.00<br /><span className={s.money}>Overcharge .... $500.00</span>
          </p>
        </figure>
      </section>
    </SitePage>
  );
}
