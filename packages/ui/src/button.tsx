import type { ButtonHTMLAttributes } from "react";
import styles from "./styles";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "destructive";

const variantClass: Record<ButtonVariant, string> = {
  primary: styles.buttonPrimary ?? "",
  secondary: styles.buttonSecondary ?? "",
  quiet: styles.buttonQuiet ?? "",
  destructive: styles.buttonDestructive ?? "",
};

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant: ButtonVariant;
};

/** A native button. Every native prop passes through. A passed className is added after the kit's classes. */
export function Button({ variant, className, type = "button", ...rest }: ButtonProps) {
  const classes = [styles.button, variantClass[variant], className].filter(Boolean).join(" ");
  return <button {...rest} type={type} className={classes} />;
}
