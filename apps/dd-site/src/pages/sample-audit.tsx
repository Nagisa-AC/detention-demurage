import { StatusPill } from "ui";
import { featureHref } from "../../features";
import { Eye, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/** The drawn files. The upload is a placeholder: see `features.sampleAudit`. */
const files = ["SL-88213.pdf", "SL-88240.pdf", "CB-55102.pdf", "NB-30911.pdf", "SL-88301.pdf", "SL-88377.pdf"];

export default function SampleAudit() {
  return (
    <SitePage path="/sample-audit">
      <section className={s.saHero}>
        <Eye tone="fog">Free sample audit</Eye>
        <h1 className={`${s.pageTitle} ${s.t56}`} style={{ marginTop: 14 }}>Send us 5–10 invoices. We’ll show you what you overpaid.</h1>
        <p style={{ color: "var(--site-on-navy)", fontSize: 18, marginTop: 14 }}>A person reviews every one. Results in 3 business days.</p>
      </section>
      <form className={s.formCard} action={featureHref("sampleAudit")} method="get" aria-label="Free sample audit">
        <div className={s.drop}>
          <h2 className={s.serif} style={{ fontSize: 22, fontWeight: 400 }}>Drop demurrage and detention invoices here</h2>
          <p className={s.sub} style={{ marginTop: 6 }}>
            PDFs, any carrier · or <input id="invoices" type="file" accept="application/pdf" multiple className={s.skip} /><label htmlFor="invoices" className={s.choose}>choose files</label>
          </p>
        </div>
        <ul className={s.files} aria-label="Files">
          {files.map((file) => (
            <li key={file}><span>PDF</span><span>{file}</span><StatusPill tone="good">Ready</StatusPill></li>
          ))}
        </ul>
        <div className={s.fields}>
          <div>
            <label className={s.label} htmlFor="email">Work email</label>
            <input className={s.input} id="email" type="email" autoComplete="email" placeholder="dana@harborhome.com" />
          </div>
          <div>
            <label className={s.label} htmlFor="company">Company</label>
            <input className={s.input} id="company" autoComplete="organization" placeholder="Harbor Home Goods" />
          </div>
        </div>
        <div className={s.formFoot}>
          <p className={s.sub}>We keep these files 30 days unless you become a customer.</p>
          <button type="submit" className={`${s.pill} ${s.navy}`}>Send 6 invoices for review</button>
        </div>
      </form>
    </SitePage>
  );
}
