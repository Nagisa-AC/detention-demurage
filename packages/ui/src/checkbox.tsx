import type { InputHTMLAttributes, ReactNode } from "react";
import styles from "./styles";

export type CheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "children"> & {
  children: ReactNode;
};

/**
 * A checkbox with its label, drawn with a visible check mark when checked. Native props pass
 * through to the input. Added for the review screen; `Field` kind "checkbox" is unchanged.
 */
export function Checkbox({ children, className, ...rest }: CheckboxProps) {
  return (
    <label className={[styles.checkbox, className].filter(Boolean).join(" ")}>
      <input {...rest} type="checkbox" className={styles.checkboxInput} />
      <span className={styles.checkboxBox} aria-hidden="true">
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
        </svg>
      </span>
      <span>{children}</span>
    </label>
  );
}
