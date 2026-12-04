import { siteConfig } from "../config";
import { Eye, Pill, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/**
 * The drawn time picker is a placeholder (`features.timePicker`): the days and times are shown as drawn
 * and are not interactive. Confirm opens BOOK_CALL_URL.
 */
const weekdays = ["M", "T", "W", "T", "F", "S", "S"];
const days = Array.from({ length: 28 }, (_, index) => index + 1);
const times = ["9:30 AM", "11:00 AM", "1:30 PM", "3:00 PM", "4:30 PM"];

export default function BookACall() {
  return (
    <SitePage path="/book-a-call">
      <div className={`${s.wrap} ${s.book}`} style={{ maxWidth: 1100 }}>
        <div>
          <Eye>Book a call</Eye>
          <h1 className={`${s.pageTitle} ${s.t48}`} style={{ marginTop: 12 }}>20 minutes. Bring one invoice.</h1>
          <p className={s.ink2} style={{ fontSize: 16, marginTop: 16 }}>We’ll check it live, explain what we find, and tell you whether your backlog is worth auditing. No commitment.</p>
          <ul className={s.list} style={{ marginTop: 28 }}>
            {["Which carriers bill you D&D", "Roughly how much you paid last year", "Whether you have your contract or rate sheet"].map((item) => (
              <li key={item} style={{ padding: "8px 0" }}><span className={s.check} aria-hidden="true">✓</span>{item}</li>
            ))}
          </ul>
        </div>
        <section className={s.card} style={{ padding: 26 }} aria-labelledby="pick">
          <h2 id="pick" className={s.serif} style={{ fontSize: 20, fontWeight: 400, marginBottom: 12 }}>Pick a time · December 2026</h2>
          <div className={s.cal} aria-hidden="true">
            {weekdays.map((day, index) => <span key={index} className={s.calHead}>{day}</span>)}
            {days.map((day) => (
              <span key={day} className={day === 3 ? s.daySel : day % 7 === 6 || day % 7 === 0 ? s.day0 : undefined}>{day}</span>
            ))}
          </div>
          <p className={s.label} style={{ marginTop: 20 }}>Wed Dec 3</p>
          <div className={s.times} aria-hidden="true">
            {times.map((time) => (
              <span key={time} className={`${s.pill} ${time === "11:00 AM" ? s.timeSel : s.ghost}`}>{time}</span>
            ))}
          </div>
          <div style={{ marginTop: 20 }}>
            <Pill href={siteConfig().bookCallUrl} tone="navy" size="block">Confirm Wed Dec 3, 11:00 AM ET</Pill>
          </div>
        </section>
      </div>
    </SitePage>
  );
}
