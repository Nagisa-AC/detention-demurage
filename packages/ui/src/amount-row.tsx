import type { ReactNode } from "react";
import styles from "./styles";

/**
 * One row of a list with an amount on the right, drawn as "Findings on this invoice" on P06:
 * a title, a muted line under it, and the amount in the serif face. `children` sit under the muted line.
 */
export function AmountRow({
  title,
  sub,
  amount,
  amountNote,
  children,
}: {
  title: ReactNode;
  sub?: ReactNode;
  /** Already formatted, for example "$500.00". */
  amount?: string | null;
  /** Shown in place of the amount, in the body face, when there is no amount to show. */
  amountNote?: string | null;
  children?: ReactNode;
}) {
  return (
    <div className={styles.amountRow}>
      <div className={styles.amountRowMain}>
        <div className={styles.amountRowTitle}>{title}</div>
        {sub === undefined || sub === null ? null : <div className={styles.amountRowSub}>{sub}</div>}
        {children}
      </div>
      {amount !== undefined && amount !== null ? (
        <span className={styles.amountRowAmount}>{amount}</span>
      ) : amountNote !== undefined && amountNote !== null ? (
        <span className={styles.amountRowNote}>{amountNote}</span>
      ) : null}
    </div>
  );
}
