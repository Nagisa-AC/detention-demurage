import styles from "./styles";

/**
 * A carrier as staff see it: the name first, with the id as secondary text. With no name,
 * the id is the only line, in monospace.
 */
export function CarrierLabel({ id, name }: { id: string; name?: string | null | undefined }) {
  const shown = shownName(id, name);
  if (shown === null) {
    return (
      <span className={styles.carrierLabel}>
        <span className={styles.carrierId}>{id}</span>
      </span>
    );
  }
  return (
    <span className={styles.carrierLabel}>
      <span className={styles.carrierName}>{shown}</span>
      <span className={styles.carrierSub}>{id}</span>
    </span>
  );
}

/**
 * The same carrier as one line of plain text, for places that cannot hold markup, such as a select option:
 * "Sample Line Logistics · sample_line", or the id alone when there is no name.
 */
export function carrierText(id: string, name?: string | null): string {
  const shown = shownName(id, name);
  return shown === null ? id : `${shown} · ${id}`;
}

function shownName(id: string, name: string | null | undefined): string | null {
  const shown = name?.trim() ?? "";
  return shown === "" || shown === id ? null : shown;
}
