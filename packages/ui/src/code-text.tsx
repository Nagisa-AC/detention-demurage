import styles from "./styles";

export function CodeText({ children }: { children: string }) {
  return <code className={styles.code}>{children}</code>;
}
