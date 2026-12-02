import type { HTMLAttributes, ReactNode } from "react";
import { Eyebrow } from "./eyebrow";
import styles from "./styles";

export type PageTitleProps = Omit<HTMLAttributes<HTMLDivElement>, "title" | "children"> & {
  eyebrow?: ReactNode;
  title: ReactNode;
  /** A short line beside the title, such as "Fee 25% · checks ran 2 min ago". */
  meta?: ReactNode;
  /** Buttons or links on the right. They wrap below the title on a narrow screen. */
  actions?: ReactNode;
};

export function PageTitle({ eyebrow, title, meta, actions, className, ...rest }: PageTitleProps) {
  return (
    <div {...rest} className={[styles.pageTitle, className].filter(Boolean).join(" ")}>
      <div className={styles.pageTitleText}>
        {eyebrow === undefined ? null : <Eyebrow>{eyebrow}</Eyebrow>}
        <div className={styles.pageTitleLine}>
          <h1 className={styles.pageTitleHeading}>{title}</h1>
          {meta === undefined ? null : <span className={styles.pageTitleMeta}>{meta}</span>}
        </div>
      </div>
      {actions === undefined ? null : <div className={styles.pageTitleActions}>{actions}</div>}
    </div>
  );
}
