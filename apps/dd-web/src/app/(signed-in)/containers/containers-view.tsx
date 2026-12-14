import { ButtonLink, Notice, PageTitle, StatusPill, Table, type Column } from "ui";
import { CONTAINER_STATUS, haveText, type ContainerRow } from "../../../containers-data";
import styles from "./containers.module.css";

/** I15 in the INTERNAL theme. */
export function ContainersView({ rows }: { rows: readonly ContainerRow[] }) {
  const columns: readonly Column<ContainerRow>[] = [
    {
      key: "customer",
      header: "Customer",
      cell: (row) => <a href={`/customers/${row.customerId}`}>{row.customerName}</a>,
    },
    { key: "container", header: "Container", kind: "code", cell: (row) => row.container },
    { key: "have", header: "What we have", cell: (row) => haveText(row) },
    {
      key: "status",
      header: "Status",
      cell: (row) => <StatusPill tone={CONTAINER_STATUS[row.status].tone}>{CONTAINER_STATUS[row.status].label}</StatusPill>,
    },
    {
      key: "action",
      header: "",
      cell: (row) =>
        row.tripId === null ? (
          <ButtonLink variant="secondary" href={row.resolveHref ?? "/containers"} className={styles.action}>
            {row.status === "needs_look" ? "Resolve" : "Open"}
          </ButtonLink>
        ) : (
          <ButtonLink variant="secondary" href={`/customers/${row.customerId}/trips/${row.tripId}`} className={styles.action}>
            {row.status === "matched" ? "Open" : "Review"}
          </ButtonLink>
        ),
    },
  ];
  const tripNow = rows.filter((row) => row.status === "no_trip" && row.tripNowExists);
  return (
    <>
      <PageTitle eyebrow="Containers · Matching" title="Link every invoice to the right container" />
      {tripNow.length > 0 ? (
        <section aria-labelledby="trip-now-heading" className={styles.section}>
          <h2 id="trip-now-heading" className={styles.heading}>
            Decided no trip, but a trip now exists
          </h2>
          <Notice tone="warn" className={styles.notice}>
            Staff decided these lines belong to no trip. A trip for the same container was added since. Nothing changes
            on its own: open each one and keep the decision or link the line.
          </Notice>
          <div className={styles.card}>
            <Table label="Decided no trip, but a trip now exists" stack columns={columns} rows={tripNow} rowKey={(row) => row.key} empty="" />
          </div>
        </section>
      ) : null}
      <div className={styles.card}>
        <Table
          label="Containers"
          stack
          columns={columns}
          rows={rows}
          rowKey={(row) => row.key}
          empty="No containers yet. They appear once an approved invoice names one."
        />
      </div>
    </>
  );
}
