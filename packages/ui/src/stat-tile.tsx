import type { HTMLAttributes, ReactNode } from "react";
import styles from "./styles";

/** A row of stat tiles. Tiles wrap onto more rows on a narrow screen. */
export function StatTiles({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div {...rest} className={[styles.statTiles, className].filter(Boolean).join(" ")} />;
}

export type StatTileProps = Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  label: ReactNode;
  /** The number, in Fraunces. Pass a Money for amounts. */
  value: ReactNode;
  sub?: ReactNode;
};

export function StatTile({ label, value, sub, className, ...rest }: StatTileProps) {
  return (
    <div {...rest} className={[styles.statTile, className].filter(Boolean).join(" ")}>
      <p className={styles.statLabel}>{label}</p>
      <p className={styles.statValue}>{value}</p>
      {sub === undefined ? null : <p className={styles.statSub}>{sub}</p>}
    </div>
  );
}
