import { useEffect, useRef, useState } from "react";
import { Chart } from "./Chart";
import { Icon } from "./icons";
import { invoice, usd } from "./sample-data";
import s from "./home.module.css";

// Every figure in this section comes from the sample invoice NH-1202, the same record the portal shows.
const bill = invoice("NH-1202");
const days = (issue: "free" | "duplicate") => bill.lines.filter((line) => line.issue === issue).length;
const freeAmount = days("free") * bill.rate;
const repeatAmount = days("duplicate") * bill.rate;
const wrong = bill.flagged ?? 0;
const right = bill.checked ?? 0;

const steps = [
  { name: "Free time", amount: freeAmount, title: "Two days were still free.", text: `NH-1202 says free time started Dec 3 and ended Dec 7. Billing started Dec 6. That puts two free days on the bill at ${usd(bill.rate)} each.` },
  { name: "Billed twice", amount: repeatAmount, title: "Two days were billed twice.", text: `NH-1201 already billed Dec 10 and 11. Norhaven Line billed the same two days again on NH-1202, adding another ${usd(repeatAmount)}.` },
  { name: "Review", amount: wrong, title: "You decide what to dispute.", text: `Only Dec 8 and 9 remain on NH-1202. That brings the bill from ${usd(bill.billed)} to ${usd(right)}. You review both findings and approve one dispute for the ${usd(wrong)} difference.` },
] as const;

const wideScreen = "(min-width: 861px) and (min-height: 640px)";

/**
 * "Where did the $1,000 come from?" Three steps beside one card. Any step can be chosen with its button or
 * the arrows. On a wide, tall screen the card also follows the scroll, unless the visitor asks for less motion.
 */
export function Walkthrough({ onReadDispute }: { onReadDispute: () => void }) {
  const [current, setCurrent] = useState(0);
  const [inView, setInView] = useState(false);
  const layout = useRef<HTMLDivElement>(null);
  const deck = useRef<HTMLDivElement>(null);
  const amount = useRef<HTMLElement>(null);
  const stories = useRef<(HTMLButtonElement | null)[]>([]);
  const reading = useRef(false); // true after the visitor picks a step by hand, until the section leaves the screen
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      amount.current?.animate?.([{ transform: "translateY(5px)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 350 });
    }
  }, [current]);

  useEffect(() => {
    const wide = matchMedia(wideScreen);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let queued = false;
    const sync = () => {
      queued = false;
      const box = layout.current?.getBoundingClientRect();
      if (!box) return;
      if (box.top > innerHeight || box.bottom < 0) {
        reading.current = false;
        return;
      }
      if (reading.current || !wide.matches || reduced.matches) return;
      const tops = stories.current.map((story) => story?.getBoundingClientRect().top ?? Infinity);
      const line = innerHeight * 0.52;
      setCurrent((tops[2] ?? Infinity) <= line ? 2 : (tops[1] ?? Infinity) <= line ? 1 : 0);
    };
    const onScroll = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(sync);
    };
    const observer = "IntersectionObserver" in window && deck.current
      ? new IntersectionObserver(([entry]) => setInView(entry?.isIntersecting ?? false), { threshold: 0.35 })
      : null;
    if (deck.current) observer?.observe(deck.current);
    addEventListener("scroll", onScroll, { passive: true });
    addEventListener("resize", onScroll, { passive: true });
    onScroll();
    return () => {
      observer?.disconnect();
      removeEventListener("scroll", onScroll);
      removeEventListener("resize", onScroll);
    };
  }, []);

  const choose = (index: number, fromStory: boolean) => {
    const next = (index + steps.length) % steps.length;
    reading.current = true;
    setCurrent(next);
    const wide = matchMedia(wideScreen).matches;
    const story = stories.current[next];
    const box = story?.getBoundingClientRect();
    if (wide && box && (box.top < 0 || box.bottom > innerHeight)) story?.scrollIntoView({ block: "center" });
    if (fromStory && !wide && (deck.current?.getBoundingClientRect().bottom ?? 0) > innerHeight) deck.current?.scrollIntoView({ block: "nearest" });
  };

  return (
    <section className={s.walk} id="walkthrough" aria-labelledby="walkHeading">
      <div className={s.inner}>
        <div className={s.walkHead}>
          <div className={s.kicker}>Inside a sample audit</div>
          <h2 id="walkHeading">Where did the <em>{usd(wrong)}</em> come from?</h2>
          <p>Two Norhaven Line invoices cover the same container, TSTU3001009. Four of the six days on NH-1202 look wrong.</p>
        </div>
        <div className={s.walkLayout} ref={layout}>
          <div className={s.storyList}>
            {steps.map((step, index) => (
              <button key={step.name} type="button" className={s.story} aria-pressed={current === index} ref={(element) => { stories.current[index] = element; }} onClick={() => choose(index, true)}>
                <span className={s.storyName}>{step.title}</span>
                <span className={s.storyText}>{step.text}</span>
              </button>
            ))}
          </div>
          <div className={[s.deck, inView ? s.inView : null].filter(Boolean).join(" ")} data-scene={current} ref={deck}>
            <Chart />
            <div className={s.deckHead}><span><Icon name="Container" size={22} /></span>TSTU3001009 <span>December</span></div>
            <div className={s.deckBody} aria-live="polite">
              <section className={s.artFrame} hidden={current !== 0}>
                <span className={s.tiny}>Norhaven Line · NH-1202</span>
                <h3>Charged during free time</h3>
                <div className={s.days} role="img" aria-label="Free time ran from Dec 3 through Dec 7. Billing starts Dec 6.">
                  <div className={s.freeBand}>Free time</div>
                  {[3, 4, 5, 6, 7, 8, 9, 10, 11].map((day) => <span key={day} className={day === 6 || day === 7 ? s.over : undefined}>{day}</span>)}
                  <div className={s.paidBand}>Billed Dec 6–11</div>
                </div>
                <div className={s.ledger}><div>Free days billed<strong>Dec 6 &amp; 7</strong></div><div>{days("free")} × {usd(bill.rate)}<strong>{usd(freeAmount)}</strong></div></div>
              </section>
              <section className={s.artFrame} hidden={current !== 1}>
                <span className={s.tiny}>Norhaven Line · Dec 10–11</span>
                <h3>Same container, same dates</h3>
                <div className={s.paperRow}><span><Icon name="FileCheck2" size={22} /></span><div>NH-1201<small>Original charge · Dec 10–11</small></div><b>{usd(invoice("NH-1201").billed)}</b></div>
                <div className={`${s.paperRow} ${s.duplicate}`}><span><Icon name="Files" size={22} /></span><div>NH-1202<small>Repeated charge · Dec 10–11</small></div><b>{usd(repeatAmount)}</b></div>
                <div className={s.ledger}><div>Billed twice<strong>{usd(invoice("NH-1201").billed + repeatAmount)}</strong></div><div>Counted once<strong>{usd(invoice("NH-1201").billed)}</strong></div></div>
              </section>
              <section className={s.artFrame} hidden={current !== 2}>
                <span className={s.tiny}>Norhaven Line · NH-1202</span>
                <h3>One dispute, four days</h3>
                <div className={s.paperRow}><span><Icon name="CalendarDays" size={22} /></span><div>Free time<small>Dec 6–7 · {days("free")} × {usd(bill.rate)}</small></div><b>{usd(freeAmount)}</b></div>
                <div className={s.paperRow}><span><Icon name="Files" size={22} /></span><div>Already billed on NH-1201<small>Dec 10–11 · {days("duplicate")} × {usd(bill.rate)}</small></div><b>{usd(repeatAmount)}</b></div>
                <button className={`${s.inlineLink} ${s.reviewDemo}`} type="button" onClick={onReadDispute}>Read the sample dispute</button>
              </section>
            </div>
            <div className={s.deckTotal}><span>Potential overcharge</span><strong ref={amount}>{usd(steps[current]?.amount ?? 0)}</strong></div>
            <div className={s.deckNav}>
              <button type="button" aria-label="Previous audit step" onClick={() => choose(current - 1, false)}><Icon name="ChevronLeft" size={22} /></button>
              <span aria-live="polite">{steps[current]?.name} · {current + 1} of {steps.length}</span>
              <button type="button" aria-label="Next audit step" onClick={() => choose(current + 1, false)}><Icon name="ChevronRight" size={22} /></button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
