import { legalPages } from "../../features";
import { Hero, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/** Shown under the hero. Review status and date: see `legalPages.privacy` in features.ts. */
export const reviewStatus = legalPages.privacy.status;

export default function Privacy() {
  return (
    <SitePage path="/privacy">
      <Hero dark={false} eyebrow="Privacy" title="How we handle what you send us." lede="What this site collects, and what we do with the invoices you send." />
      <section className={`${s.sec} ${s.white}`}>
        <div className={s.prose}>
          <p className={s.sub}>{reviewStatus}</p>
          <p>This site sets no cookies and runs no analytics or advertising scripts.</p>
          <p>If you send us invoices for a free sample audit, we use them only to prepare your sample audit. We delete sample audit files, and the data we read from them, after about 30 days unless you become a customer. To recognize repeat requests, we keep your company name, contact name, email address and file names for 12 months.</p>
          <p>We never sell your information or your invoices.</p>
          <p className={s.links}>Read <a href="/invoice-handling">how we handle your invoices</a>.</p>
          <p>Questions about privacy: use the contact link on Book a call.</p>
        </div>
      </section>
    </SitePage>
  );
}
