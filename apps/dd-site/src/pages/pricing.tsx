import { Chip } from "ui";
import { Eye, Pill, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

const recover = [
  "Audit of D&D invoices back to June 2022",
  "Every new invoice checked before you pay it",
  "Disputes sent and followed up for you",
  "FMC complaints when a carrier refuses",
  "Report for every finding: the math, the rule, the page",
];

const protect = [
  "Alerts before free time and empty returns run out",
  "Cost forecast for every active container",
  "Evidence saved while delays happen",
  "Monthly cost report and vendor scorecard",
  "A named reviewer for your account",
];

function Checks({ items }: { items: string[] }) {
  return (
    <ul className={s.list}>
      {items.map((item) => (
        <li key={item}><span className={s.check} aria-hidden="true">✓</span><span>{item}</span></li>
      ))}
    </ul>
  );
}

export default function Pricing() {
  return (
    <SitePage path="/pricing">
      <div className={s.wrap} style={{ maxWidth: 1150 }}>
        <div className={s.center}>
          <Eye>Pricing</Eye>
          <h1 className={`${s.pageTitle} ${s.t52}`} style={{ marginTop: 10 }}>You only pay from money we save you.</h1>
          <p className={s.ink2} style={{ fontSize: 16, marginTop: 10 }}>No setup fee. No contract minimum. Cancel any time.</p>
        </div>
        <div className={s.plans}>
          <section className={s.plan} aria-labelledby="plan-recover">
            <h2 id="plan-recover" className={s.planName}>Recover</h2>
            <p className={s.price}><span className={s.priceBig}>25%</span> <span className={s.planMute}>of what we recover or stop</span></p>
            <p className={s.planNote}>For importers who want their money back and every new bill checked.</p>
            <div className={s.planRule} />
            <Checks items={recover} />
            <div className={s.planCta}><Pill href="/sample-audit" tone="navy" size="block">Get a free sample audit</Pill></div>
          </section>
          <section className={`${s.plan} ${s.planDark}`} aria-labelledby="plan-protect">
            <span style={{ display: "inline-block", marginBottom: 12 }}><Chip tone="premium">For ongoing protection</Chip></span>
            <h2 id="plan-protect" className={s.planName}>Protect</h2>
            <p className={s.price}><span className={s.priceBig}>Monthly</span> <span className={s.planMute}>+ a lower recovery fee</span></p>
            <p className={s.planNote}>Coming later. Everything in Recover, plus fewer charges in the first place.</p>
            <div className={s.planRule} />
            <Checks items={protect} />
            <div className={s.planCta}><Pill href="/book-a-call" tone="teal" size="block">Talk to us</Pill></div>
          </section>
        </div>
        <div className={`${s.card} ${s.example}`}>
          <h2 className={s.serif} style={{ fontSize: 20, fontWeight: 400 }}>An example</h2>
          <p>We find $1,900 you were overbilled. The carrier agrees. You keep <b>$1,425</b>, we earn $475. If the carrier refuses, you pay nothing.</p>
        </div>
        <p className={s.sub} style={{ textAlign: "center", marginTop: 14 }}>Protect launches later. Its pricing will be set per customer by container volume.</p>
      </div>
    </SitePage>
  );
}
