import { monthCells, monthTitle, shortDate } from "../calendar";
import { siteConfig } from "../config";
import { Eye, Pill, SitePage } from "../chrome";
import s from "../site.module.css";

export const config = { unstable_runtimeJS: false };

/**
 * The in-page booking calendar is a placeholder (`features.bookingCalendar`): the month is generated from
 * real dates, but the days and times are not interactive. Confirm opens BOOK_CALL_URL.
 */
const weekdays = ["M", "T", "W", "T", "F", "S", "S"];
const [year, month, selected] = [2026, 11, 3];
const cells = monthCells(year, month);
const selectedLabel = shortDate(year, month, selected);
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
          <h2 id="pick" className={s.serif} style={{ fontSize: 20, fontWeight: 400, marginBottom: 12 }}>Pick a time · {monthTitle(year, month)}</h2>
          <div className={s.cal} aria-hidden="true">
            {weekdays.map((day, index) => <span key={index} className={s.calHead}>{day}</span>)}
            {cells.map((cell, index) =>
              cell === null ? <span key={`pad-${index}`} /> : (
                <span key={cell.day} className={cell.day === selected ? s.daySel : cell.weekend ? s.day0 : undefined}>{cell.day}</span>
              ),
            )}
          </div>
          <p className={s.label} style={{ marginTop: 20 }}>{selectedLabel}</p>
          <div className={s.times} aria-hidden="true">
            {times.map((time) => (
              <span key={time} className={`${s.pill} ${time === "11:00 AM" ? s.timeSel : s.ghost}`}>{time}</span>
            ))}
          </div>
          <div style={{ marginTop: 20 }}>
            <Pill href={siteConfig().bookCallUrl} tone="navy" size="block">Confirm {selectedLabel}, 11:00 AM ET</Pill>
          </div>
        </section>
      </div>
    </SitePage>
  );
}
