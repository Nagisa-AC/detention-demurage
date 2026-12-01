import styles from "./styles";

export function Money({
  amount,
  currency,
  size,
  tone = "default",
}: {
  amount: string;
  currency?: string;
  size: "body" | "headline";
  tone?: "default" | "good" | "bad";
}) {
  const toneClass = tone === "good" ? styles.moneyGood : tone === "bad" ? styles.moneyBad : "";
  const sizeClass = size === "headline" ? styles.moneyHeadline : styles.moneyBody;
  return (
    <span className={`${sizeClass} ${toneClass}`}>
      {amount}
      {currency === undefined ? null : <small className={styles.currency}>{currency}</small>}
    </span>
  );
}
