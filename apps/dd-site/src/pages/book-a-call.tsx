import { siteConfig } from "../config";
import { Eye, Pill, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

const covers = ["Which carriers bill you D&D", "Roughly how much you paid last year", "Whether you have your contract or rate sheet"];

export default function BookACall() {
  return (
    <SitePage path="/book-a-call">
      <div className={`${s.wrap} ${s.w720}`}>
        <Eye>Book a call</Eye>
        <h1 className={`${s.pageTitle} ${s.t48} ${s.mt12}`}>20 minutes. Bring one invoice.</h1>
        <p className={`${s.ink2} ${s.lede16}`}>We’ll check it live, explain what we find, and tell you whether your backlog is worth auditing. No commitment.</p>
        <section className={`${s.card} ${s.bookCard}`} aria-labelledby="covers">
          <h2 id="covers" className={s.bookHead}>What the call covers</h2>
          <ul className={s.list}>
            {covers.map((item) => (
              <li key={item}><span className={s.check} aria-hidden="true">✓</span>{item}</li>
            ))}
          </ul>
          <div className={s.mt20}><Pill href={siteConfig().bookCallUrl} tone="navy" size="tall">Book a 20-minute call</Pill></div>
        </section>
      </div>
    </SitePage>
  );
}
