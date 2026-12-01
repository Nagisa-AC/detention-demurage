import type { ReactNode } from "react";
import styles from "./styles";

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className={styles.card}>
      {title === undefined ? null : <div className={styles.cardTitle}>{title}</div>}
      <div className={styles.cardBody}>{children}</div>
    </section>
  );
}
