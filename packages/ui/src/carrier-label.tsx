import styles from "./styles";

/**
 * A carrier as staff see it: the name first, with the id as secondary text. With no name,
 * the id is the only line, in monospace.
 */
export function CarrierLabel({ id, name }: { id: string; name?: string | null }) {
  const shown = name?.trim() ?? "";
  if (shown === "" || shown === id) {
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
