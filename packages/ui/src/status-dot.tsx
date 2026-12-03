import type { ReactNode } from "react";
import styles from "./styles";

export type DotTone = "good" | "warn" | "bad" | "info" | "neutral";

const toneClass: Record<DotTone, string> = {
  good: styles.dotGood ?? "",
  warn: styles.dotWarn ?? "",
  bad: styles.dotBad ?? "",
  info: styles.dotInfo ?? "",
  neutral: styles.dotNeutral ?? "",
};

/** A small colored dot and a label, drawn as the status column on P05. The label carries the meaning. */
export function StatusDot({ tone, children }: { tone: DotTone; children: ReactNode }) {
  return (
    <span className={styles.statusDot}>
      <i className={`${styles.dot} ${toneClass[tone]}`} aria-hidden="true" />
      {children}
    </span>
  );
}
