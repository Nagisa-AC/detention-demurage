import { siteConfig } from "../config";
import { SitePage } from "../chrome";
import { cx, Kicker, Pill } from "../inner/parts";
import s from "../inner/inner.module.css";

export const config = { unstable_runtimeJS: false };

const covers = ["Which carriers bill you for demurrage and detention", "Roughly how much you paid last year", "Whether you have your contract or rate sheet"];

export default function BookACall() {
  return (
    <SitePage path="/book-a-call" className={cx(s.tm, s.bookACall)}>
      <section className={cx(s.ink, s.call)}>
        <div className={cx(s.wrap, s.split)}>
          <div>
            <Kicker>Book a call</Kicker>
            <h1>20 minutes.<br />Bring one invoice.</h1>
            <p>We’ll check it live, explain what we find, and tell you whether your backlog is worth auditing. No commitment.</p>
          </div>
          <div className={cx(s.paper, s.agenda)}>
            <h2>What the call covers</h2>
            <ul>{covers.map((item) => <li key={item}>{item}</li>)}</ul>
            <Pill href={siteConfig().bookCallUrl}>Book a 20-minute call</Pill>
          </div>
        </div>
      </section>
    </SitePage>
  );
}
