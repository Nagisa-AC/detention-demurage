import type { ReactNode } from "react";
import { Header, internalDark, themeCss, themes } from "ui";
import type { Session } from "../../../session";
import type { ThemeName } from "../../../theme";
import { ThemeToggle } from "../../../theme-toggle";
import { signOut } from "../sign-out";
import styles from "./review.module.css";

/**
 * The INTERNAL theme for the review pages only. Light is `themes.internal`; dark swaps the same
 * variables when the toggle sets data-theme, with no reload. Other staff pages keep the old shell
 * until the staff reskin, part 1.
 */
const themeStyles =
  themeCss(".tm-staff", themes.internal) + themeCss("html[data-theme=dark] .tm-staff", internalDark);

/** The kit header and page frame for the review queue and the review screen. The caller has called requireSession. */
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
    <div className={`tm-staff ${styles.frame}`}>
      <style>{themeStyles}</style>
      <Header
        links={[
          { href: "/customers", label: "Customers" },
          { href: "/review", label: "Review queue", current: true, ...(waiting === null ? {} : { count: waiting }) },
          { href: "/cases", label: "Cases" },
        ]}
        userName={`${session.name} · MFA on`}
        signOutAction={signOut}
        extra={
          <>
            <a className={styles.headerLink} href="/firm">
              Firm
            </a>
            <ThemeToggle theme={theme} />
          </>
        }
      />
      <main className={styles.page}>{children}</main>
    </div>
  );
}
