import type { ReactNode } from "react";
import styles from "./styles";

export type ChipTone = "count" | "premium" | "tag" | "carrier" | "terminal" | "trucker";

const toneClass: Record<ChipTone, string> = {
  count: styles.chipCount ?? "",
  premium: styles.chipPremium ?? "",
  tag: styles.chipTag ?? "",
  carrier: styles.chipCarrier ?? "",
  terminal: styles.chipTerminal ?? "",
  trucker: styles.chipTrucker ?? "",
};

export function Chip({ tone, children }: { tone: ChipTone; children: ReactNode }) {
  return <span className={`${styles.chip} ${toneClass[tone]}`}>{children}</span>;
}
