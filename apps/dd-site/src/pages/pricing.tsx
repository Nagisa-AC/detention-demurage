import { features, type FeatureId } from "../../features";
import { siteConfig } from "../config";
import { ComingSoon, SitePage, sampleAuditLink, scope } from "../chrome";
import { PriceSlider } from "../home/PriceSlider";
import { cx, Finish, Kicker, Pill, useEnhanced } from "../inner/parts";
import s from "../inner/inner.module.css";

// Runs script in the browser for the slider. Without it, the slider and Reset are hidden and the example stays.

/** What Recover includes. A line with a `feature` shows only while that service is on. */
const recover: (string | { text: string; feature: FeatureId })[] = [
  "Audit of D&D invoices back to June 2022",
  "Disputes sent and followed up for you",
  { text: "FMC complaints when a carrier refuses", feature: "fmcComplaints" },
  "Report for every finding: the math, the rule, the page",
];

const protect = [
  "Live tracking for every container",
  "Alerts before free time and empty returns run out",
  "Cost forecast for every active container",
  "Evidence saved while delays happen",
  "Monthly cost report and vendor scorecard",
  "A named reviewer for your account",
];

const questions = [
  { ask: "What if I have to pay to get my container?", answer: "If a carrier requires payment to release a container, you pay and we dispute it after." },
  { ask: "Who gets the refund or credit?", answer: "Refunds and credits go directly to you." },
  { ask: "What does Recover include?", answer: "We check past invoices back to June 2022 and new invoices before you pay. We show you the math, the rule and the invoice page. We send the disputes you approve and follow up with the carrier.", ifWeFileComplaints: " We file FMC complaints when a carrier refuses." },
  { ask: "Do I pay if the carrier says no?", answer: "No. If the charge stands, there’s no fee." },
];

export default function Pricing() {
  const enhanced = useEnhanced();
  return (
    <SitePage path="/pricing" className={cx(s.tm, s.pricingPage)}>
      <div className={cx(s.wrap, s.priceLead)}>
        <Kicker>Pricing</Kicker>
        <h1>You only pay from money we save you.</h1>
        <p>No setup fee. No contract minimum. Cancel any time.</p>
      </div>
      <div className={cx(s.wrap, s.planPair)}>
        <section className={cx(s.offer, s.recoverOffer)} aria-labelledby="plan-recover">
          <div className={s.offerTop}><h2 id="plan-recover">Recover</h2></div>
          <p className={s.rate}><strong>25%</strong> of what we recover or stop</p>
          <p className={s.planNote}>For importers who want their money back and every new bill checked.</p>
          <div className={s.planList}>
            <ul role="list">
              {recover.map((item) => (typeof item === "string" ? <li key={item}>{item}</li> : features[item.feature].on ? <li key={item.text}>{item.text}</li> : null))}
              <li {...scope("checkBeforePay")}>Every new invoice checked before you pay it<ComingSoon feature="checkBeforePay" /></li>
            </ul>
            <p>If a carrier requires payment to release a container, you pay and we dispute it after.</p>
          </div>
          <div className={s.planExample}>
            <span>Illustrative · sample data</span>
            <div className={s.exampleLine}>
              <p><strong>$4,100</strong> found in 8 invoices</p>
              <div {...scope("checkBeforePay")}><b>Check before pay<ComingSoon feature="checkBeforePay" /></b><p>A $1,500 bill. You pay $500, we dispute $1,000.</p></div>
            </div>
          </div>
          <Pill href={sampleAuditLink()}>Get a free sample audit</Pill>
        </section>
        <section className={cx(s.offer, s.protectOffer)} aria-labelledby="plan-protect" {...scope("protect")}>
          <div className={s.offerTop}><h2 id="plan-protect">Protect</h2><ComingSoon feature="protect" onNavy /></div>
          <p className={s.rate}><strong>Monthly</strong> + a lower recovery fee</p>
          <p className={s.planNote}>Everything in Recover, plus tools to help you act before a charge starts.</p>
          <div className={s.planList}><ul role="list">{protect.map((item) => <li key={item}>{item}</li>)}</ul></div>
          <div className={s.planExample}>
            <span>Illustrative · sample data</span>
            <div className={s.exampleLine}>
              <p><strong>$0 billed</strong> Picked up and returned on time.</p>
              <div><p>2 alerts, 1 saved terminal record.</p><a href="/protect" className={s.uline}>See how Protect works</a></div>
            </div>
          </div>
          <Pill href={siteConfig().bookCallUrl}>Join the early access list</Pill>
        </section>
      </div>
      <PriceSlider onPricing={{ ready: enhanced, className: s.ink ?? "" }} />
      <section className={cx(s.wrap, s.block, s.split, s.terms)}>
        <div>
          <Kicker>Recover</Kicker>
          <h2>When do I pay?</h2>
          <p>You pay only for a refund, a final and unconditional credit you can use, or a reduction or waiver of an unpaid charge.</p>
          <p>If we recover or stop nothing, you pay nothing.</p>
        </div>
        <div className={s.faq}>
          {questions.map((item) => <details key={item.ask}><summary>{item.ask}</summary><p>{item.answer}{"ifWeFileComplaints" in item && features.fmcComplaints.on ? item.ifWeFileComplaints : null}</p></details>)}
        </div>
      </section>
      <Finish>
        <h2>Try the numbers on an invoice.</h2>
        <p>See the charges we’d question and how we got each amount.</p>
        <Pill href="/sample-result">See the sample result</Pill>
      </Finish>
    </SitePage>
  );
}
