import type { ReactNode } from "react";
import styles from "./styles";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "destructive";

const variantClass: Record<ButtonVariant, string> = {
  primary: styles.buttonPrimary ?? "",
  secondary: styles.buttonSecondary ?? "",
  quiet: styles.buttonQuiet ?? "",
  destructive: styles.buttonDestructive ?? "",
};

export function Button({
  variant,
  children,
  disabled = false,
  type = "button",
}: {
  variant: ButtonVariant;
  children: ReactNode;
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  return (
    <button type={type} className={`${styles.button} ${variantClass[variant]}`} disabled={disabled}>
      {children}
    </button>
  );
}
