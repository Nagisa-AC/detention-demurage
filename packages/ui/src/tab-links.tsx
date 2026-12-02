import type { AnchorHTMLAttributes } from "react";
import styles from "./styles";

export type TabLink = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "children"> & {
  href: string;
  label: string;
  current?: boolean;
  count?: number;
};

/** Tabs that move between pages. Plain links in a nav, with aria-current on the current page. Not ARIA tabs. */
export function TabLinks({ label, links }: { label: string; links: readonly TabLink[] }) {
  return (
    <nav className={styles.tabLinks} aria-label={label}>
      {links.map(({ label: text, current = false, count, className, ...link }) => (
        <a
          key={link.href}
          {...link}
          className={[styles.tabLink, className].filter(Boolean).join(" ")}
          aria-current={current ? "page" : undefined}
        >
          {text}
          {count === undefined ? null : <span className={styles.tabLinkCount}>{count}</span>}
        </a>
      ))}
    </nav>
  );
}
