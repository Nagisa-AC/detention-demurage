import { useRef, useState, type CSSProperties } from "react";
import { Chart } from "./Chart";
import s from "./home.module.css";

/** Tidemark's fee, as a whole percent of what is recovered or stopped. */
export const feePercent = 25;
const start = 1000;
const most = 10000;

/** Dollars and cents from whole cents, with no float anywhere: "$1,000" or "$12.50". */
export function usdFromCents(cents: number): string {
  const dollars = Math.trunc(cents / 100).toLocaleString("en-US");
  const rest = cents % 100;
  return rest ? `$${dollars}.${String(rest).padStart(2, "0")}` : `$${dollars}`;
}

/** The fee and what the customer keeps, in whole cents, for a whole-dollar amount. */
export function split(amount: number): { keep: number; fee: number } {
  const fee = amount * feePercent; // dollars × 100 cents × percent ÷ 100
  return { fee, keep: amount * 100 - fee };
}

/**
 * The home page's pricing band. `onPricing` is the /pricing page's version: a shorter heading and no links.
 * There, `ready` is false until script runs, and the controls that need it stay hidden.
 */
export function PriceSlider({ onPricing }: { onPricing?: { ready: boolean; className: string } } = {}) {
  const range = useRef<HTMLInputElement | null>(null);
  const [amount, setAmount] = useState(start);
  const { keep, fee } = split(amount);
  const gross = usdFromCents(amount * 100);
  const reset = () => {
    setAmount(start);
    if (onPricing) range.current?.focus();
  };
  return (
    <section className={onPricing ? [s.pricing, s.home, s.onPricing, onPricing.ready ? null : s.still, onPricing.className].filter(Boolean).join(" ") : s.pricing} id="pricing" aria-labelledby="priceTitle">
      <Chart />
      <div className={`${s.inner} ${s.priceGrid}`}>
        {onPricing ? (
          <div>
            <div className={s.kicker}>Pricing</div>
            <h2 id="priceTitle">{feePercent}% of what we recover or stop.</h2>
          </div>
        ) : (
          <div>
            <div className={s.kicker}>Pricing</div>
            <h2 id="priceTitle">You keep {100 - feePercent}% of what we recover or stop.</h2>
            <p>Our fee is {feePercent}% of what we recover or stop. You pay only for a refund, a final and unconditional credit you can use, or a reduction or waiver of an unpaid charge.</p>
            <a className={s.inlineLink} href="/pricing">How recovery fees work</a>
          </div>
        )}
        <div className={s.calculator}>
          <div className={s.amountLine}><label htmlFor="estimate">Recovered or stopped</label><output id="gross" htmlFor="estimate">{gross}</output></div>
          <input
            aria-describedby="instructions" ref={range} id="estimate" type="range" min={0} max={most} step={50} value={amount}
            aria-valuetext={`${gross} recovered or stopped`} style={{ "--percent": `${(amount / most) * 100}%` } as CSSProperties}
            onChange={(event) => setAmount(Number(event.target.value))}
          />
          <div className={s.limits}><span>$0</span><span>{usdFromCents(most * 100)}</span></div>
          <div className={s.moneySplit} aria-live="polite">
            <div><span>You keep</span><output htmlFor="estimate" id="keep">{usdFromCents(keep)}</output></div>
            <div><span>Tidemark’s fee</span><output htmlFor="estimate" id="fee">{usdFromCents(fee)}</output></div>
          </div>
          <div className={s.calcFoot}><span id="instructions">Move the slider to try a different amount.</span><button type="button" className={s.inlineLink} onClick={reset}>Reset</button></div>
        </div>
      </div>
    </section>
  );
}
