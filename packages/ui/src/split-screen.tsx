import type { ReactNode } from "react";
import { Logo } from "./logo";
import styles from "./styles";

/**
 * The sign-in layout, drawn as portal-signin and O02: a navy side with the logo and a Fraunces line,
 * and the form on the other side. On a narrow screen the navy side becomes a band above the form.
 */
export function SplitScreen({
  headline,
  aside,
  foot,
  children,
}: {
  /** The large line on the navy side. */
  headline?: ReactNode;
  /** Smaller text under the headline. */
  aside?: ReactNode;
  /** A line at the bottom of the navy side. */
  foot?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={styles.split}>
      <div className={styles.splitSide}>
        <Logo variant="on-dark" />
        <div className={styles.splitText}>
          {headline === undefined ? null : <p className={styles.splitHeadline}>{headline}</p>}
          {aside === undefined ? null : <div className={styles.splitAside}>{aside}</div>}
        </div>
        {foot === undefined ? null : <div className={styles.splitFoot}>{foot}</div>}
      </div>
      <main className={styles.splitMain}>
        <div className={styles.splitBody}>{children}</div>
      </main>
    </div>
  );
}
