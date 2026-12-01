import type { CSSProperties } from "react";
import { brand } from "./tokens";
import styles from "./styles";

type LogoVariant = "on-dark" | "on-light";

export function Logo({
  variant,
  wordmark = true,
  label,
}: {
  variant: LogoVariant;
  wordmark?: boolean;
  label?: string;
}) {
  const onDark = variant === "on-dark";
  const style = {
    color: onDark ? "var(--tm-accent-ink)" : "var(--tm-ink)",
    "--tm-mark-circle": onDark ? brand.cream : brand.navy,
    "--tm-mark-wave": onDark ? brand.navy : brand.cream,
    "--tm-mark-wave-2": onDark ? brand.teal : brand.cream,
    "--tm-mark-mast": onDark ? brand.navy : brand.cream,
  } as CSSProperties;
  return (
    <span className={styles.logo} style={style}>
      <svg className={styles.mark} viewBox="0 0 46 46" aria-hidden={wordmark ? true : undefined} role={wordmark ? undefined : "img"} aria-label={wordmark ? undefined : "Tidemark"}>
        <circle cx="23" cy="23" r="22" fill="var(--tm-mark-circle)" />
        <path d="M8 26c5-4 10 4 15 0s10 4 15 0" stroke="var(--tm-mark-wave)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        <path d="M8 32c5-4 10 4 15 0s10 4 15 0" stroke="var(--tm-mark-wave-2)" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        <path d="M23 9v12" stroke="var(--tm-mark-mast)" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
      {wordmark ? <span className={styles.wordmark}>Tidemark</span> : null}
      {label === undefined ? null : <span className={styles.logoLabel}>{label}</span>}
    </span>
  );
}
