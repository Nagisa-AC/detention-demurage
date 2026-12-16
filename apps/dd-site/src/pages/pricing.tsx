import type { ReactNode } from "react";
import { Chip } from "ui";
import { siteConfig } from "../config";
import { ComingSoon, Eye, Pill, SitePage, sampleAuditLink, scope } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

const recover = [
  "Audit of D&D invoices back to June 2022",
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

function Check({ children }: { children: ReactNode }) {
  return <><span className={s.check} aria-hidden="true">✓</span><span>{children}</span></>;
}

/** The example box at the foot of each plan. Every one is sample data and says so. */
function Example({ dark, children }: { dark?: boolean; children: ReactNode }) {
  return (
    <div className={`${s.exampleBox} ${dark ? s.exampleDark : ""}`}>
      <p className={s.exampleTag}>Illustrative · sample data</p>
      {children}
    </div>
  );
}

export default function Pricing() {
  return (
    <SitePage path="/pricing">
      <div className={`${s.wrap} ${s.w1150}`}>
        <div className={s.center}>
          <Eye>Pricing</Eye>
          <h1 className={`${s.pageTitle} ${s.t52} ${s.mt10}`}>You only pay from money we save you.</h1>
          <p className={`${s.ink2} ${s.lede16}`}>No setup fee. No contract minimum. Cancel any time.</p>
        </div>
        <div className={s.plans}>
          <section className={s.plan} aria-labelledby="plan-recover">
            <h2 id="plan-recover" className={s.planName}>Recover</h2>
            <p className={s.price}><span className={s.priceBig}>25%</span> <span className={s.planMute}>of what we recover or stop</span></p>
            <p className={s.planNote}>For importers who want their money back and every new bill checked.</p>
            <div className={s.planRule} />
            <ul className={s.list}>
              {recover.map((item) => <li key={item}><Check>{item}</Check></li>)}
              <li {...scope("checkBeforePay")}>
                <Check>Every new invoice checked before you pay it <ComingSoon feature="checkBeforePay" /></Check>
              </li>
            </ul>
            <p className={s.planSmall}>If a carrier requires payment to release a container, you pay and we dispute it after.</p>
            <Example>
              <div className={s.exampleSplit}>
                <div>
                  <p className={s.exampleBig}>$6,200</p>
                  <p className={s.exampleText}>found in 40 invoices from 2023–2026</p>
                </div>
                <div className={s.exampleSide} {...scope("checkBeforePay")}>
                  <p className={s.exampleHead}>Check before pay <ComingSoon feature="checkBeforePay" /></p>
                  <p className={s.exampleText}>A <s>$1,600</s> bill. You pay $1,100, we dispute $500.</p>
                </div>
              </div>
            </Example>
            <div className={s.planCta}><Pill href={sampleAuditLink()} tone="navy" size="block">Get a free sample audit</Pill></div>
          </section>
          <section className={`${s.plan} ${s.planDark}`} aria-labelledby="plan-protect" {...scope("protect")}>
            <p className={s.planTags}><Chip tone="premium">For ongoing protection</Chip><ComingSoon feature="protect" onNavy /></p>
            <h2 id="plan-protect" className={s.planName}>Protect</h2>
            <p className={s.price}><span className={s.priceBig}>Monthly</span> <span className={s.planMute}>+ a lower recovery fee</span></p>
            <p className={s.planNote}>Everything in Recover, plus fewer charges in the first place.</p>
            <div className={s.planRule} />
            <ul className={s.list}>
              {protect.map((item) => <li key={item}><Check>{item}</Check></li>)}
            </ul>
            <Example dark>
              <p className={s.exampleBig}>$0 billed</p>
              <p className={s.exampleText}>2 alerts, 1 saved terminal record. Picked up and returned on time.</p>
              <p className={s.exampleLink}><a href="/protect">See how Protect works →</a></p>
            </Example>
            <div className={s.planCta}><Pill href={siteConfig().bookCallUrl} tone="teal" size="block">Join the early access list</Pill></div>
          </section>
        </div>
      </div>
    </SitePage>
  );
}
