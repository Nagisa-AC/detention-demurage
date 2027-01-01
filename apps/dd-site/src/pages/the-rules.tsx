import { legalPages } from "../../features";
import { SitePage } from "../chrome";
import { cx, Intro } from "../inner/parts";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

/** Legal-sounding page. Review status and date: see `legalPages.theRules` in features.ts. */
export const reviewStatus = legalPages.theRules.status;

const rules = [
  { title: "Required information", body: "From May 28, 2024, carrier and terminal invoices must show 20 items, including free-time dates, rates, the rule it bills under and two certifications. Carrier invoices from June 2022 to May 2024 must show 13. A missing item can mean the charge need not be paid.", cite: "46 U.S.C. 41104(d)(2); 46 CFR 541.6" },
  { title: "On-time billing", body: "From May 28, 2024, carriers and terminals must bill within 30 days of the last charge. A late invoice need not be paid.", cite: "46 CFR 541.7" },
  { title: "Free time", body: "Charges can’t start until free time ends, counted from when the container was actually available.", cite: "46 CFR 545.5; your contract" },
  { title: "Reasonable charges", body: "Charges must work as an incentive to move cargo. Billing for days you couldn’t act is unreasonable.", cite: "46 U.S.C. 41102(c); 46 CFR 545.5" },
  { title: "Math and duplicates", body: "Days × rate must equal the line, lines must equal the total, and no day may be billed twice.", cite: "Your contract; the carrier’s schedule" },
  { title: "Time limits", body: "Charge complaints against carriers have no time limit for charges on or after June 16, 2022, though the FMC can decline. Damage claims have 3 years.", cite: "46 U.S.C. 41310; 46 CFR 502.62" },
];

export default function TheRules() {
  return (
    <SitePage path="/the-rules" className={s.tm}>
      <Intro kicker="The rules" title="What every demurrage and detention invoice must get right.">Since the Ocean Shipping Reform Act of 2022, carriers have to prove their charges are correct. Here’s what we check.</Intro>
      <div className={cx(s.wrap, s.policy)}>
        <section>
          {rules.map((rule) => <article key={rule.title}><h2>{rule.title}</h2><p>{rule.body}</p><p>{rule.cite}</p></article>)}
        </section>
      </div>
    </SitePage>
  );
}
