import type { ReactNode } from "react";
import { Logo } from "ui";
import { siteConfig } from "../config";
import { ComingSoon, scope, SitePage } from "../chrome";
import { cx, Kicker, Pill } from "../inner/parts";
import t from "../inner/inner.module.css";
import { Trip } from "../protect/Trip";
import s from "../protect/protect.module.css";

/**
 * Protect is not built (`features.protect`): the whole page is one Coming soon block, and both early-access
 * buttons open BOOK_CALL_URL. Every number is sample data for container TSTU3001009 at Port Newark. Runs script
 * in the browser only to move the trip illustration; the container rows are native <details>.
 */
const alerts = [
  { icon: <path d="M12 5v9m0 4v.3" strokeWidth="2.5" />, title: "Free time ends Monday", when: "Sat Dec 5, 9:02 AM", body: "TSTU3001009 has no pickup booked. Demurrage starts Tuesday at $250/day." },
  { icon: <path d="M5 4h10l4 4v12H5zM14 4v5h5M9 12h5m-5 4h4" />, title: "Evidence saved", when: "Sun Dec 6, 2:15 PM", body: "The terminal’s pickup status is saved with the time." },
  { icon: <path d="m5 12 4.4 4.5L19 7" />, title: "Picked up in free time", when: "Mon Dec 7, 8:32 AM", body: "Empty return due Dec 12. We’ll remind you the day before." },
];

const days = [
  { date: "Dec 3", label: "Available", body: "Ready at Port Newark. Free time starts." },
  { date: "Dec 5", label: "Alert", body: "Free time ends Monday." },
  { date: "Dec 6", label: "Evidence", body: "Terminal record saved." },
  { date: "Dec 7", label: "Picked up", body: "Inside free time." },
  { date: "Dec 11", label: "Alert", body: "Empty due back tomorrow." },
  { date: "Dec 12", label: "Returned", body: "Empty back on time." },
];

const observations = [
  { date: "At port", title: "Terminal hold reported", body: "Pickup is on hold. The terminal notice is saved." },
  { date: "Dec 3", title: "Hold cleared", body: "The terminal reports that the container is ready. Free time starts." },
  { date: "Dec 5", title: "Email alert", body: "No pickup is booked. Free time ends Dec 7." },
];

type Container = { id: string; carrier: string; status: string; tone?: "ready" | "running"; dates: string; tomorrow: string; more: ReactNode };

const containers: Container[] = [
  {
    id: "TSTU3001009", carrier: "Norhaven Line", status: "Free time", tone: "ready", dates: "Dec 3–7", tomorrow: "$0",
    more: (
      <>
        <ol className={s.observations}>{observations.map((item) => <li key={item.title}><span>{item.date}</span><div><b>{item.title}</b><span>{item.body}</span></div></li>)}</ol>
        <div className={s.when}><span>After Dec 7</span><b>$250 a day</b></div>
      </>
    ),
  },
  { id: "NBYU2209416", carrier: "Cobalt Line", status: "Charges running", tone: "running", dates: "Since Dec 1", tomorrow: "$400", more: "At $400 a day, another billed day would add $400." },
  { id: "MERU3301827", carrier: "Ashford Line", status: "Charges ended", dates: "Dec 2–4", tomorrow: "—", more: "3 days × $300 = $900." },
  { id: "ORCU1273612", carrier: "Stonebridge Line", status: "Charges ended", dates: "Nov 26–Dec 1", tomorrow: "—", more: "6 days × $380 = $2,280. The invoice lists Nov 30 as the last free day." },
  { id: "EWLU1426023", carrier: "Ashford Line", status: "Charges ended", dates: "Nov 25–26", tomorrow: "—", more: "2 days × $320 = $640." },
  { id: "CBLU4410027", carrier: "Cobalt Line", status: "Charges ended", dates: "Oct 29–Nov 1", tomorrow: "—", more: "4 days × $150 = $600." },
];

const included = [
  { title: "Live tracking", body: "Follow every container from the ship to the empty return." },
  { title: "Free-time alerts", body: "A heads-up before free time and empty returns run out, while there is still time to act." },
  { title: "Evidence on file", body: "Terminal records saved as delays happen, ready if a charge needs disputing." },
  { title: "Cost forecast", body: "What each active container will cost if it stays another day." },
  { title: "Monthly report", body: "Your D&D costs by carrier and terminal, and what was avoided." },
];

const block = cx(t.wrap, s.wrap, t.block, s.block);

export default function Protect() {
  const { bookCallUrl } = siteConfig();
  return (
    <SitePage path="/protect" className={cx(t.tm, s.protect)}>
      <div {...scope("protect")}>
        <section className={s.guardIntro} aria-labelledby="protect-title">
          <div className={block}>
            <div>
              <div className={s.guardKicker}><Kicker className={s.kicker}>Protect</Kicker><ComingSoon feature="protect" onNavy /></div>
              <h1 id="protect-title">The cheapest charge is the one you never get.</h1>
              <p>Alerts before free time runs out, and evidence saved as it happens. For importers who want fewer charges, not just refunds.</p>
              <dl className={s.tripTotals}>
                <div><dt>$0</dt><dd>billed on this container</dd></div>
                <div><dt>$1,000</dt><dd>a 4-day delay would have cost</dd></div>
              </dl>
              <Pill href={bookCallUrl}>Get early access</Pill>
            </div>
            <figure className={s.signalStack}>
              <ol aria-label="Example alerts for TSTU3001009">
                {alerts.map((alert) => (
                  <li key={alert.title}>
                    <span className={s.signal}><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">{alert.icon}</svg></span>
                    <div><div className={s.messageLine}><strong>{alert.title}</strong><span>{alert.when}</span></div><p>{alert.body}</p></div>
                  </li>
                ))}
              </ol>
              <figcaption>Illustrative · sample data</figcaption>
            </figure>
          </div>
        </section>
        <section className={s.tripDays} aria-labelledby="ten-days">
          <div className={block}>
            <Kicker className={s.kicker}>One container · TSTU3001009 · Port Newark</Kicker>
            <h2 id="ten-days">Ten days. Two alerts. $0 billed.</h2>
            <ol>{days.map((day) => <li key={day.date}><span>{day.date}</span><strong>{day.label}</strong><p>{day.body}</p></li>)}</ol>
            <small>Illustrative · sample data</small>
          </div>
        </section>
        <section className={s.portView}>
          <div className={block}>
            <div className={s.consoleIntro}>
              <div><Kicker className={s.kicker}>Live tracking · Example</Kicker><h2>Which containers need you?</h2></div>
              <p>Updates will come in as carriers and terminals report them. Open a row to see holds, when they clear and what another day could cost.</p>
            </div>
            <div className={s.portConsole}>
              <div className={s.consoleBar}><span className={s.portMark}><Logo variant="on-dark" /></span><span>Protect</span><span>Harbor Home Goods</span></div>
              <div className={s.consoleTitle}><h3>All containers</h3><span>Dec 5 · Example</span></div>
              <div className={s.containerHead} aria-hidden="true"><span>Container</span><span>Status</span><span>Free time or charges</span><span>Cost tomorrow</span></div>
              {containers.map((item, index) => (
                <details key={item.id} className={s.containerRecord} open={index === 0}>
                  <summary>
                    <span><b>{item.id}</b><small>{item.carrier}</small></span>
                    <span className={cx(s.availability, item.tone && s[item.tone])}>{item.status}</span>
                    <span><i className={s.fieldname}>Dates </i>{item.dates}</span>
                    <span><i className={s.fieldname}>Cost tomorrow </i>{item.tomorrow}</span>
                  </summary>
                  <div className={s.recordMore}>{item.more}</div>
                </details>
              ))}
            </div>
          </div>
        </section>
        <Trip />
        <section className={s.tripIncludes} aria-labelledby="included">
          <div className={block}>
            <h2 id="included">What’s included</h2>
            <ul>{included.map((item) => <li key={item.title}><h3>{item.title}</h3><p>{item.body}</p></li>)}</ul>
          </div>
        </section>
        <section className={s.guardPrice} aria-labelledby="protect-pricing">
          <div className={block}>
            <div>
              <div className={s.guardKicker}><Kicker className={s.kicker}>Pricing</Kicker><ComingSoon feature="protect" onNavy /></div>
              <h2 id="protect-pricing">Monthly, plus a lower recovery fee.</h2>
              <p>Everything in Recover is included. Pricing is set per customer by container volume.</p>
            </div>
            <Pill href={bookCallUrl}>Join the early access list</Pill>
          </div>
        </section>
      </div>
    </SitePage>
  );
}
