import type { FeatureId } from "../../features";
import { ComingSoon, Eye, Pill, SitePage, sampleAuditLink, scope } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

const columns: { eyebrow: string; title: string; body: string; feature?: FeatureId; more?: string; forwarding?: boolean }[] = [
  { eyebrow: "After it’s paid", title: "Recover", body: "We audit your invoices back to June 2022 and dispute every overcharge. You keep 75% of what comes back." },
  { eyebrow: "When the bill arrives", title: "Check before pay", body: "Upload new invoices before accounts payable pays them. Within 2 business days we tell you what to pay and dispute the rest.", feature: "checkBeforePay", forwarding: true },
  { eyebrow: "Before the charge", title: "Protect", body: "Alerts before free time runs out, and evidence saved as it happens. For customers who want fewer charges, not just refunds.", feature: "protect", more: "/protect" },
];

const stats = [
  { value: "20", label: "items every D&D invoice must show" },
  { value: "2022", label: "how far back we reach" },
  { value: "0%", label: "fee unless money comes back" },
];

export default function Home() {
  return (
    <SitePage path="/">
      <section className={s.homeHero}>
        <Eye tone="fog">Independent audit of container shipping charges</Eye>
        <h1 className={s.homeTitle}>Pay what you owe.<br />Not a dollar more.</h1>
        <p className={s.homeLede}>We check every demurrage and detention invoice against federal billing rules and your contract, recover what you were overbilled back to 2022, then check new bills before you pay them.</p>
        <div className={s.ctaRow}>
          <Pill href={sampleAuditLink()} tone="teal" size="lg">Get a free sample audit</Pill>
          <Pill href="/how-it-works" tone="outline" size="lg">How it works</Pill>
        </div>
        <p className={s.homeNote}>No upfront fees. Pay only from money we recover or stop.</p>
      </section>
      <figure className={s.shot} style={{ marginBottom: 0 }}>
        <img
          src="/container-record.jpg"
          width={1700}
          height={1060}
          alt="A container record in Tidemark: billed $3,580, should be $2,630, may not owe $950, with a timeline of what happened and every charge from the carrier, terminal and trucker."
        />
      </figure>
      <div className={s.shotCaption}><Eye>One container · every charge · checked</Eye></div>
      <section className={`${s.sec} ${s.white} ${s.three}`} aria-label="Recover, check before pay, protect">
        {columns.map((column) => (
          <div key={column.title} className={s.ruled} {...(column.feature ? scope(column.feature) : {})}>
            <Eye tone="teal">{column.eyebrow}</Eye>
            <h2 className={s.colTitle}>
              {column.more ? <a href={column.more} className={s.titleLink}>{column.title}</a> : column.title}
              {column.feature ? <ComingSoon feature={column.feature} /> : null}
            </h2>
            <p className={s.ink2}>{column.body}</p>
            {column.forwarding ? (
              <p className={s.soonLine} {...scope("forwardingInbox")}>Forward them by email <ComingSoon feature="forwardingInbox" /></p>
            ) : null}
            {column.more ? <p className={s.more}><a href={column.more}>See how {column.title} works →</a></p> : null}
          </div>
        ))}
      </section>
      <section className={`${s.sec} ${s.proof}`}>
        <div>
          <Eye>Proof, not promises</Eye>
          <h2 className={s.h2} style={{ marginTop: 12 }}>Every finding cites the rule it breaks and the page it’s on.</h2>
        </div>
        <dl className={s.stats}>
          {stats.map((stat) => (
            <div key={stat.value} className={s.stat}>
              <dt className={s.statNum}>{stat.value}</dt>
              <dd className={s.statLabel} style={{ margin: 0 }}>{stat.label}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className={`${s.sec} ${s.band}`}>
        <h2 className={s.bandTitle}>Send us 5–10 invoices. We’ll show you what you overpaid.</h2>
        <p className={s.bandNote}>A person reviews every one. Results in 3 business days.</p>
        <div style={{ marginTop: 22 }}>
          <Pill href={sampleAuditLink()} tone="teal" size="lg">Get a free sample audit</Pill>
        </div>
        <p className={s.bandLink}><a href="/sample-result">See an example result.</a></p>
      </section>
    </SitePage>
  );
}
