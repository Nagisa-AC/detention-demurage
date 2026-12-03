import type { ReactNode } from "react";
import type { Session } from "../../../session";
import { StaffFrame as Frame } from "../../../staff-frame";
import type { ThemeName } from "../../../theme";
import styles from "./review.module.css";

/** The staff frame for the review queue and the review screen, with the review page styles. The caller has called requireSession. */
export function StaffFrame({
  session,
  theme,
  waiting,
  children,
}: {
  session: Session;
  theme: ThemeName;
  waiting: number | null;
  children: ReactNode;
}) {
  return (
    <Frame session={session} active="review" theme={theme} waiting={waiting} padded={false} className={styles.frame} mainClassName={styles.page}>
      {children}
    </Frame>
  );
}
