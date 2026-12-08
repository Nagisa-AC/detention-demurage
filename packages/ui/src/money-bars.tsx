import type { ReactNode } from "react";
import styles from "./styles";

export type MoneyBarTone = "ink" | "warn" | "good";

export type MoneyBar = {
  label: ReactNode;
  /** Already formatted, for example "$2,400". Null shows `note` instead, and no bar. */
  amount: string | null;
  /** Shown in place of the amount, in the body face: "Coming soon", "Amount being confirmed". */
  note?: ReactNode;
  /** The bar's length, 0 to 100, against the largest amount beside it. Null draws the empty track only. */
  share: number | null;
  tone: MoneyBarTone;
  /** False leaves out the track, for a row that has no amount yet, such as a placeholder. Default true. */
  track?: boolean;
  /** A short line under the row, such as what a total leaves out. */
  caption?: ReactNode;
};

const fillClass: Record<MoneyBarTone, string> = {
  ink: styles.moneyBarInk ?? "",
  warn: styles.moneyBarWarn ?? "",
  good: styles.moneyBarGood ?? "",
};

/**
 * "Where the money is" on P01: a label, a bar on a track, and the amount in the serif face. The bars are
 * decoration only; each amount or note is the text a reader and a screen reader use. `title` names the
 * group, for example a currency when there is more than one.
 */
export function MoneyBars({ title, bars }: { title?: ReactNode; bars: readonly MoneyBar[] }) {
  return (
    <div className={styles.moneyBars}>
      {title === undefined ? null : <p className={styles.moneyBarsTitle}>{title}</p>}
      <dl className={styles.moneyBarList}>
        {bars.map((bar, index) => (
          <div key={index} className={styles.moneyBarRow}>
            <dt className={styles.moneyBarLabel}>{bar.label}</dt>
            {bar.track === false ? (
              <dd className={styles.moneyBarSpacer} aria-hidden="true" />
            ) : (
              <dd className={styles.moneyBarTrack} aria-hidden="true">
                {bar.share === null || bar.amount === null ? null : (
                  <span className={`${styles.moneyBarFill} ${fillClass[bar.tone]}`} style={{ width: `${clamp(bar.share)}%` }} />
                )}
              </dd>
            )}
            <dd className={bar.amount === null ? styles.moneyBarNote : `${styles.moneyBarAmount} ${fillClass[bar.tone]}`}>
              {bar.amount ?? bar.note ?? "—"}
            </dd>
            {bar.caption === undefined || bar.caption === null ? null : <dd className={styles.moneyBarCaption}>{bar.caption}</dd>}
          </div>
        ))}
      </dl>
    </div>
  );
}

function clamp(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return value > 100 ? 100 : value;
}
