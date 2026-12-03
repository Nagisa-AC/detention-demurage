import type { HTMLAttributes, ReactNode } from "react";
import styles from "./styles";

export type ListPanelProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  title: ReactNode;
  /** A short count or summary on the right of the heading. */
  side?: ReactNode;
};

/**
 * A panel whose body is a list of rows the caller draws edge to edge, drawn as the I06 side
 * panels: a panel-2 heading row and a light shadow. Native section props (id, aria-label) pass through.
 */
export function ListPanel({ title, side, children, className, ...rest }: ListPanelProps) {
  return (
    <section {...rest} className={[styles.listPanel, className].filter(Boolean).join(" ")}>
      <div className={styles.listPanelHead}>
        <h2>{title}</h2>
        {side === undefined ? null : <span className={styles.panelSide}>{side}</span>}
      </div>
      {children}
    </section>
  );
}
