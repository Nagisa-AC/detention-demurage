import type { ReactNode } from "react";
import styles from "./styles";

/** A card with a header row (filters, a title) above a `Table`, drawn as on P05. The table's own frame is dropped inside it. */
export function TableCard({ head, children }: { head: ReactNode; children: ReactNode }) {
  return (
    <section className={styles.tableCard}>
      <div className={styles.tableCardHead}>{head}</div>
      {children}
    </section>
  );
}
