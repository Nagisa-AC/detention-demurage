import { features } from "../../features";
import { siteConfig } from "../config";
import { SitePage, sampleAuditLink, scope } from "../chrome";
import { Chart } from "../home/Chart";
import { cx, Finish, Kicker, Ledger, Pill, SoonLabel } from "../inner/parts";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

/**
 * The offer. The upload itself is a page on the customer portal (PORTAL_URL + /sample-audit): once
 * `features.sampleAudit` is on, the one button here goes there and every Coming soon label goes away. Until
 * then the button is the early-access link. Nothing is uploaded to this site.
 */
export default function SampleAudit() {
  const { on } = features.sampleAudit;
  return (
    <SitePage path="/sample-audit" className={s.tm}>
      <section className={s.ink} {...scope("sampleAudit")}>
        <Chart />
        <div className={cx(s.wrap, s.split)}>
          <div>
            <Kicker><SoonLabel feature="sampleAudit">Free sample audit</SoonLabel></Kicker>
            <h1>Start with a few invoices.</h1>
            <p>{on ? "Send us" : "When the sample audit opens, send us"} 5–10 demurrage and detention invoices. A person reviews every one.</p>
          </div>
          <div className={cx(s.paper, s.samplepaper)}>
            <div className={s.letterhead}><strong>Sample audit</strong>{on ? null : <span data-coming-soon="">Coming soon</span>}</div>
            <Ledger rows={[
              ["What to send", "PDFs, any carrier. Fewer than five is fine."],
              ["Results", "In 3 business days, once we have enough documents to review."],
              ["Cost", "One complimentary sample audit per company, covering up to 10 invoices."],
            ]} />
          </div>
        </div>
      </section>
      <Finish>
        <h2>No commitment.</h2>
        <p>We may decline repeat requests. We delete sample audit files after 30 days unless you become a customer.</p>
        <div className={s.sublinks}><a className={s.uline} href="/sample-result">See an example result.</a><a className={s.uline} href="/invoice-handling">How we handle your invoices</a></div>
        {on ? <Pill href={sampleAuditLink()}>Send your invoices</Pill> : <Pill href={siteConfig().bookCallUrl}>Get early access</Pill>}
      </Finish>
    </SitePage>
  );
}
