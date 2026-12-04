import { features } from "../../features";
import { Hero, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

const stats = [
  { value: "20", label: "items checked on every invoice" },
  { value: "100%", label: "of values confirmed by a person" },
  { value: "0%", label: "fee unless money comes back" },
];

export default function About() {
  const photo = features.founderPhoto;
  return (
    <SitePage path="/about">
      <Hero dark eyebrow="About" title="International shipping is complicated. Paying the right amount shouldn’t be." lede="Tidemark is an independent New York company that audits container shipping charges for importers. We don’t work for carriers, terminals or forwarders." />
      <section className={`${s.sec} ${s.white} ${s.about}`}>
        {photo.on && photo.live ? (
          <img src={photo.live} alt="Tidemark's founder at Port Newark at dawn" className={s.photo} style={{ objectFit: "cover", width: "100%" }} />
        ) : (
          <div className={s.photo} role="img" aria-label="Founder photo, Port Newark at dawn (placeholder)">Founder photo · Port Newark at dawn</div>
        )}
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
    </SitePage>
  );
}
