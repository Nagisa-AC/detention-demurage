import type { LinkComponent, LinkComponentProps } from "./link";
import styles from "./styles";

export type SegmentLink = Omit<LinkComponentProps, "children"> & {
  label: string;
  current?: boolean;
};

/**
 * Filters drawn as the segmented group on P05, built from links so they work without JavaScript.
 * The current one has aria-current="page". Use `Segmented` instead inside a form.
 */
export function SegmentLinks({
  label,
  links,
  linkComponent,
}: {
  label: string;
  links: readonly SegmentLink[];
  /** Renders each link instead of a plain <a>, for example next/link. */
  linkComponent?: LinkComponent;
}) {
  const Link = linkComponent ?? "a";
  return (
    <nav className={styles.segmentLinks} aria-label={label}>
      {links.map(({ label: text, current = false, className, ...link }) => (
        <Link
          key={link.href}
          {...link}
          className={[styles.segmentLink, className].filter(Boolean).join(" ")}
          aria-current={current ? "page" : undefined}
        >
          {text}
        </Link>
      ))}
    </nav>
  );
}
