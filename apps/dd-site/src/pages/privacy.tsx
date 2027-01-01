import { legalPages } from "../../features";
import { SitePage } from "../chrome";
import { cx, Intro } from "../inner/parts";
import { deletionPolicy } from "../inner/deletion";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

/** Shown under the opening. Review status and date: see `legalPages.privacy` in features.ts. */
export const reviewStatus = legalPages.privacy.status;

export default function Privacy() {
  return (
    <SitePage path="/privacy" className={cx(s.tm, s.privacy)}>
      <Intro kicker="Privacy" title="How we handle what you send us.">What this site collects, and what we do with the invoices you send.</Intro>
      <div className={cx(s.wrap, s.policy)}>
        <section>
          <div>
            <p>{reviewStatus}</p>
            <p>This site sets no cookies and runs no analytics or advertising scripts.</p>
            <p>If you send us invoices for a free sample audit, we use them only to prepare your sample audit. {deletionPolicy}</p>
            <p>We never sell your information or your invoices.</p>
            <p>Read <a href="/invoice-handling">how we handle your invoices</a>.</p>
            <p>Questions about privacy: use the contact link on <a href="/book-a-call">Book a call</a>.</p>
          </div>
        </section>
      </div>
    </SitePage>
  );
}
