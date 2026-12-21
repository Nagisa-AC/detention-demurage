import type { ReactNode } from "react";
import { Header, type HeaderLink } from "ui";
import { signOut } from "./app/(signed-in)/sign-out";
import type { Session } from "./session";
import { staffThemeCss } from "./staff-theme";
import type { ThemeName } from "./theme";
import { ThemeToggle } from "./theme-toggle";
import styles from "./staff-frame.module.css";

export type StaffTab = "customers" | "review" | "containers" | "disputes" | "samples";

/** Only pages that exist. There is no Money page yet, so there is no Money link. */
const TABS: readonly { id: StaffTab; href: string; label: string }[] = [
  { id: "customers", href: "/customers", label: "Customers" },
  { id: "review", href: "/review", label: "Review queue" },
  { id: "containers", href: "/containers", label: "Containers" },
  { id: "disputes", href: "/disputes", label: "Disputes" },
  { id: "samples", href: "/samples", label: "Sample audits" },
];

export function staffLinks(active: StaffTab, waiting: number | null): HeaderLink[] {
  return TABS.map((tab) => ({
    href: tab.href,
    // aria-current is also passed here so it renders right after href, as the old shell did.
    ...(tab.id === active ? { "aria-current": "page" as const, current: true } : {}),
    label: tab.label,
    ...(tab.id === "review" && waiting !== null ? { count: waiting } : {}),
  }));
}

/**
 * The kit header and page frame for every signed-in staff page. The caller has called requireSession.
 * `padded` false leaves the page's own spacing alone, for pages not yet reskinned.
 */
export function StaffFrame({
  session,
  active,
  theme,
  waiting,
  padded = true,
  className,
  mainClassName,
  children,
}: {
  session: Session;
  active: StaffTab;
  theme: ThemeName;
  waiting: number | null;
  padded?: boolean;
  className?: string | undefined;
  mainClassName?: string | undefined;
  children?: ReactNode;
}) {
  const main = [padded ? styles.page : undefined, mainClassName].filter(Boolean).join(" ");
  return (
    <div className={["tm-staff", styles.frame, className].filter(Boolean).join(" ")}>
      <style>{staffThemeCss}</style>
      <Header
        menu
        links={staffLinks(active, waiting)}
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
      <main className={main === "" ? undefined : main}>{children}</main>
    </div>
  );
}
