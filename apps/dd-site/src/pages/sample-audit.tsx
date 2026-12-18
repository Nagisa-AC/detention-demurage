import { features } from "../../features";
import { siteConfig } from "../config";
import { ComingSoon, Eye, Pill, SitePage, sampleAuditLink, scope } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/**
 * The offer. The upload itself is a page on the customer portal (PORTAL_URL + /sample-audit): once
 * `features.sampleAudit` is on, the one button here goes there. Until then this page shows the offer with
 * a Coming soon badge and the early-access link. Nothing is uploaded to this site.
 */
export default function SampleAudit() {
  const on = features.sampleAudit.on;
  return (
    <SitePage path="/sample-audit">
      <section className={s.saHero}>
        <Eye tone="fog">Free sample audit</Eye>
        <h1 className={`${s.pageTitle} ${s.t56}`} style={{ marginTop: 14 }}>Send us 5–10 invoices. We’ll show you what you overpaid.</h1>
        <p style={{ color: "var(--site-on-navy)", fontSize: 18, marginTop: 14 }}>A person reviews every one. Results in 3 business days.</p>
      </section>
      <div className={s.formCard} {...scope("sampleAudit")}>
        <h2 className={s.serif} style={{ fontSize: 22, fontWeight: 400 }}>
          Send demurrage and detention invoices<ComingSoon feature="sampleAudit" />
        </h2>
        <p className={s.ink2} style={{ marginTop: 8 }}>PDFs, any carrier. Fewer than five is fine. The 3 business days start when we have enough documents to review.</p>
        <p className={s.sub} style={{ marginTop: 8 }}>One complimentary sample audit per company, covering up to 10 invoices. No commitment. We may decline repeat requests.</p>
        <div className={s.formFoot}>
          <p className={s.sub}>We delete sample audit files after about 30 days unless you become a customer.</p>
          {on ? (
            <Pill href={sampleAuditLink()} tone="navy" size="tall">Send your invoices</Pill>
          ) : (
            <Pill href={siteConfig().bookCallUrl} tone="navy" size="tall">Get early access</Pill>
          )}
        </div>
      </div>
      <p className={`${s.ink2} ${s.links} ${s.saLinks}`}>
        <a href="/sample-result">See an example result.</a> · <a href="/invoice-handling">How we handle your invoices</a>
      </p>
    </SitePage>
  );
}
