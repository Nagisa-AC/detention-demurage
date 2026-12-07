import type { ReactNode } from "react";
import styles from "./styles";

export type Fact = { label: string; value: ReactNode };

/** Label and value rows, drawn as "Read from this invoice" on P06: the label muted on the left, the value on the right. */
export function FactList({ label, facts }: { label: string; facts: readonly Fact[] }) {
  return (
    <table className={styles.factList} aria-label={label}>
      <tbody>
        {facts.map((fact) => (
          <tr key={fact.label}>
            <th scope="row">{fact.label}</th>
            <td>{fact.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
