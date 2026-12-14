import type { ReactNode } from "react";
import type { DotTone } from "./status-dot";
import styles from "./styles";

export type TimelineItem = {
  key: string;
  /** Already formatted, for example "Feb 13" or "Feb 15–17". */
  when: string;
  title: ReactNode;
  /** Where the date comes from, in the muted face. */
  source?: ReactNode;
  tone?: DotTone;
};

const toneClass: Record<DotTone, string> = {
  good: styles.dotGood ?? "",
  warn: styles.dotWarn ?? "",
  bad: styles.dotBad ?? "",
  info: styles.dotInfo ?? "",
  neutral: styles.dotNeutral ?? "",
};

/** A dated list, drawn as "What happened" on P04: the date, a dot, a title and its source. */
export function Timeline({ label, items }: { label: string; items: readonly TimelineItem[] }) {
  return (
    <ol className={styles.timeline} aria-label={label}>
      {items.map((item) => (
        <li key={item.key} className={styles.timelineItem}>
          <span className={styles.timelineWhen}>{item.when}</span>
          <i className={`${styles.timelineDot} ${toneClass[item.tone ?? "info"]}`} aria-hidden="true" />
          <div className={styles.timelineBody}>
            <div className={styles.timelineTitle}>{item.title}</div>
            {item.source === undefined ? null : <div className={styles.timelineSource}>{item.source}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}
