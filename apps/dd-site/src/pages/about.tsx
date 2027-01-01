import Image from "next/image";
import { siteConfig } from "../config";
import { SitePage } from "../chrome";
import { cx, Kicker, Pill } from "../inner/parts";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

/** The team's address, as the owner gave it. */
const teamEmail = "audits@tidemarkaudit.com";

export default function About() {
  return (
    <SitePage path="/about" className={s.tm}>
      <section className={cx(s.ink, s.aboutlead)}>
        <div className={s.wrap}>
          <Kicker>About</Kicker>
          <h1>International shipping is complicated. Paying the right amount shouldn’t be.</h1>
          <p>Tidemark is an independent company that audits container shipping charges for importers. We don’t work for carriers, terminals or forwarders.</p>
        </div>
      </section>
      <div className={cx(s.wrap, s.aboutbody)}>
        {/* On phones the box is 260px tall and narrower than the photo at that height, so `sizes` starts with the drawn width (434px). */}
        <Image src="/about-ship.jpg" alt="A container ship loaded with containers at sea." width={1747} height={1047} loading="eager" sizes="(max-width: 476px) 434px, (max-width: 760px) calc(100vw - 42px), (max-width: 1232px) calc(100vw - 76px), 1140px" />
        <section className={cx(s.split, s.block)}>
          <h2>Why we started</h2>
          <p>In 2022, Congress changed how carriers must bill container charges. Importers can challenge bills that break the rules. We started Tidemark to check those charges against the rules and your contract.</p>
        </section>
        <section className={cx(s.team, s.block)} aria-labelledby="team">
          <h2 id="team">Who builds Tidemark</h2>
          <p>Tidemark is built by a small team with backgrounds in engineering and law. Our engineering experience spans backend systems and security at Microsoft, Meta and Squarespace. Our legal background includes practice at Cleary Gottlieb. Together, we build an audit process grounded in federal billing rules, shipping contracts and documented evidence.</p>
          <p>Tidemark is not a law firm and does not give legal advice.</p>
          <p><a href={`mailto:${teamEmail}`}>{teamEmail}</a> <Pill href={siteConfig().bookCallUrl}>Book a 20-minute call</Pill></p>
        </section>
      </div>
    </SitePage>
  );
}
