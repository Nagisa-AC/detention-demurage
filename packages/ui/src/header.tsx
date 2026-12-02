import type { AnchorHTMLAttributes, HTMLAttributes, ReactNode } from "react";
import { Logo } from "./logo";
import styles from "./styles";

export type HeaderLink = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "children"> & {
  href: string;
  label: string;
  current?: boolean;
  count?: number;
  badge?: ReactNode;
};

export type HeaderProps = Omit<HTMLAttributes<HTMLElement>, "children"> & {
  /** Small label after the wordmark, such as STAFF. */
  label?: string;
  links: readonly HeaderLink[];
  /** The signed-in name. */
  userName: string;
  /** Where Sign out posts: a route or a server action. */
  signOutAction: string | ((formData: FormData) => void | Promise<void>);
  /** Extra items before the name, such as an upload link. */
  extra?: ReactNode;
};

/** The navy bar: logo, nav links with the current page marked, and the user area. */
export function Header({ label, links, userName, signOutAction, extra, className, ...rest }: HeaderProps) {
  return (
    <header {...rest} className={[styles.header, className].filter(Boolean).join(" ")}>
      {label === undefined ? <Logo variant="on-dark" /> : <Logo variant="on-dark" label={label} />}
      <nav className={styles.headerNav} aria-label="Main">
        {links.map(({ label: text, current = false, count, badge, className: linkClass, ...link }) => (
          <a
            key={link.href}
            {...link}
            className={[styles.headerLink, linkClass].filter(Boolean).join(" ")}
            aria-current={current ? "page" : undefined}
          >
            {text}
            {count === undefined ? null : <span className={styles.navCount}>{count}</span>}
            {badge}
          </a>
        ))}
      </nav>
      <div className={styles.headerUser}>
        {extra}
        <span className={styles.headerName}>{userName}</span>
        <form className={styles.headerForm} action={signOutAction}>
          <button className={styles.headerSignOut} type="submit">
            Sign out
          </button>
        </form>
      </div>
    </header>
  );
}
