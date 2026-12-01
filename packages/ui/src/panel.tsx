import type { ReactNode } from "react";
import styles from "./styles";

export function Panel({ title, side, children }: { title: string; side?: string; children: ReactNode }) {
  return (
    <section className={styles.panel}>
      <div className={styles.panelHead}>
        <h2>{title}</h2>
        {side === undefined ? null : <span className={styles.panelSide}>{side}</span>}
      </div>
      <div className={styles.panelBody}>{children}</div>
    </section>
  );
}
