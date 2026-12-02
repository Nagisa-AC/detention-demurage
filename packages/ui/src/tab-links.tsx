import type { LinkComponent, LinkComponentProps } from "./link";
import styles from "./styles";

export type TabLink = Omit<LinkComponentProps, "children"> & {
  label: string;
  current?: boolean;
  count?: number;
};

/** Tabs that move between pages. Plain links in a nav, with aria-current on the current page. Not ARIA tabs. */
export function TabLinks({
  label,
  links,
  linkComponent,
}: {
  label: string;
  links: readonly TabLink[];
  /** Renders each link instead of a plain <a>, for example next/link. */
  linkComponent?: LinkComponent;
}) {
  const Link = linkComponent ?? "a";
  return (
    <nav className={styles.tabLinks} aria-label={label}>
      {links.map(({ label: text, current = false, count, className, ...link }) => (
        <Link
          key={link.href}
          {...link}
          className={[styles.tabLink, className].filter(Boolean).join(" ")}
          aria-current={current ? "page" : undefined}
        >
          {text}
          {count === undefined ? null : <span className={styles.tabLinkCount}>{count}</span>}
        </Link>
      ))}
    </nav>
  );
}
