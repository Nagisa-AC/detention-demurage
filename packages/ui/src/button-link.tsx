import type { ButtonVariant } from "./button";
import type { LinkComponent, LinkComponentProps } from "./link";
import styles from "./styles";

const variantClass: Record<ButtonVariant, string> = {
  primary: styles.buttonPrimary ?? "",
  secondary: styles.buttonSecondary ?? "",
  quiet: styles.buttonQuiet ?? "",
  destructive: styles.buttonDestructive ?? "",
};

export type ButtonLinkProps = LinkComponentProps & {
  variant: ButtonVariant;
  /** Renders the link instead of a plain <a>, for example next/link. Leave it out for downloads. */
  linkComponent?: LinkComponent;
};

/** A link that looks like a Button, for navigation and downloads. A passed className is added after the kit's classes. */
export function ButtonLink({ variant, linkComponent, className, ...rest }: ButtonLinkProps) {
  const Link = linkComponent ?? "a";
  const classes = [styles.button, styles.buttonLink, variantClass[variant], className].filter(Boolean).join(" ");
  return <Link {...rest} className={classes} />;
}
