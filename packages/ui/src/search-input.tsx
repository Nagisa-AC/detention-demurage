import { useId, type InputHTMLAttributes } from "react";
import styles from "./styles";

export type SearchInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "children"> & {
  /** Read by screen readers. Not shown: the placeholder and the search mark say what the box is for. */
  label: string;
  name: string;
};

/**
 * A compact search box, drawn as the search at the top right of P05. Put it in a GET form; Enter submits.
 * Native props pass through to the input.
 */
export function SearchInput({ label, className, id, ...rest }: SearchInputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  return (
    <span className={[styles.search, className].filter(Boolean).join(" ")}>
      <label className={styles.srOnly} htmlFor={inputId}>
        {label}
      </label>
      <span className={styles.searchMark} aria-hidden="true">
        ⌕
      </span>
      <input {...rest} id={inputId} type="search" className={styles.searchInput} />
    </span>
  );
}
