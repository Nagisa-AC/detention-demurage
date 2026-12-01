import type { ReactNode } from "react";
import styles from "./styles";

export type PillTone = "good" | "warn" | "bad" | "neutral";

const toneClass: Record<PillTone, string> = {
  good: styles.pillGood ?? "",
  warn: styles.pillWarn ?? "",
  bad: styles.pillBad ?? "",
  neutral: styles.pillNeutral ?? "",
};

export function StatusPill({ tone, children }: { tone: PillTone; children: ReactNode }) {
  return <span className={`${styles.pill} ${toneClass[tone]}`}>{children}</span>;
}
