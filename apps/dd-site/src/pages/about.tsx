import Image from "next/image";
import { Hero, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/** Contact links in the team section, as the owner gave them. */
const teamEmail = "audits@tidemarkaudit.com";
const teamCallUrl = "https://calendly.com/tidemark/intro";

const stats = [
  { value: "20", label: "items checked on every invoice" },
  { value: "100%", label: "of values confirmed by a person" },
  { value: "0%", label: "fee unless money comes back" },
];

export default function About() {
  return (
    <SitePage path="/about">
      <Hero dark eyebrow="About" title="International shipping is complicated. Paying the right amount shouldn’t be." lede="Tidemark is an independent New York company that audits container shipping charges for importers. We don’t work for carriers, terminals or forwarders." />
      <section className={`${s.sec} ${s.white} ${s.about}`}>
        <div className={s.photo}>
          <Image src="/about-ship.jpg" alt="A container ship loaded with containers at sea." fill sizes="(max-width: 760px) calc(100vw - 40px), 640px" />
        </div>
        <div>
          <h2 className={s.h2}>Why we started</h2>
          <p className={s.story}>In 2022 Congress changed the rules: carriers now have to bill container charges by strict rules, and importers can challenge charges that break them. Almost nobody checks. Tidemark reads every invoice, tests it against the rules and your contract, and recovers what you never owed.</p>
          <dl className={s.stats} style={{ marginTop: 40, gap: 24 }}>
            {stats.map((stat) => (
              <div key={stat.label} className={s.stat}>
                <dt className={s.statNum} style={{ fontSize: 40 }}>{stat.value}</dt>
                <dd className={s.statLabel} style={{ margin: 0, fontSize: 14 }}>{stat.label}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>
      <section className={`${s.sec} ${s.white}`} aria-labelledby="team">
        <div className={s.team}>
          <h2 id="team" className={s.h2}>Who builds Tidemark</h2>
          <p className={s.story}>Tidemark is built by a small team with backgrounds in software engineering and law. Our engineering experience spans backend systems and security at Squarespace, Microsoft and Meta. Our legal background includes practice at Cleary Gottlieb. Together, we build an audit process grounded in federal billing rules, shipping contracts and documented evidence.</p>
          <p className={s.story}>Tidemark is not a law firm and does not give legal advice.</p>
          <p className={`${s.story} ${s.links}`}>
            <a href={`mailto:${teamEmail}`}>{teamEmail}</a> · <a href={teamCallUrl}>Book a 20-minute call</a>
          </p>
        </div>
      </section>
    </SitePage>
  );
}
