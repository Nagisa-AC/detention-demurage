import type { HTMLAttributes, ReactNode } from "react";
import { HeaderMenu } from "./header-menu";
import type { LinkComponent, LinkComponentProps } from "./link";
import { Logo } from "./logo";
import styles from "./styles";

export type HeaderLink = Omit<LinkComponentProps, "children"> & {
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
  /** Renders each nav link instead of a plain <a>, for example next/link. */
  linkComponent?: LinkComponent;
  /** Below 760px, fold the nav and the user area behind a Menu button so the bar stays one line. */
  menu?: boolean;
  /** With `menu`: the Menu button's text instead of "Menu", such as the current page. */
  menuLabel?: ReactNode;
  /** With `menu`: kept in the bar beside the Menu button below 760px, such as an upload link. Not shown from 761px. */
  pinned?: ReactNode;
};

/** The navy bar: logo, nav links with the current page marked, and the user area. */
export function Header({ label, links, userName, signOutAction, extra, linkComponent, menu = false, menuLabel, pinned, className, ...rest }: HeaderProps) {
  const Link = linkComponent ?? "a";
  const items = (
    <>
      <nav className={styles.headerNav} aria-label="Main">
        {links.map(({ label: text, current = false, count, badge, className: linkClass, ...link }) => (
          <Link
            key={link.href}
            {...link}
            className={[styles.headerLink, linkClass].filter(Boolean).join(" ")}
            aria-current={current ? "page" : undefined}
          >
            {text}
            {count === undefined ? null : <span className={styles.navCount}>{count}</span>}
            {badge}
          </Link>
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
    </>
  );
  return (
    <header {...rest} className={[styles.header, menu ? styles.headerFolds : undefined, className].filter(Boolean).join(" ")}>
      {label === undefined ? <Logo variant="on-dark" /> : <Logo variant="on-dark" label={label} />}
      {menu && pinned !== undefined ? <div className={styles.headerPinned}>{pinned}</div> : null}
      {menu ? <HeaderMenu label={menuLabel}>{items}</HeaderMenu> : items}
    </header>
  );
}
