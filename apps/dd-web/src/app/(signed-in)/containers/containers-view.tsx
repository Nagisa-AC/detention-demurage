import { Button, ButtonLink, Notice, PageTitle, StatusPill, Table, type Column } from "ui";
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
          <Button variant="secondary" disabled aria-describedby="resolve-note" className={styles.action}>
            Resolve
          </Button>
        ) : (
          <ButtonLink variant="secondary" href={`/customers/${row.customerId}/trips/${row.tripId}`} className={styles.action}>
            {row.status === "matched" ? "Open" : "Review"}
          </ButtonLink>
        ),
    },
  ];
  return (
    <>
      <PageTitle eyebrow="Containers · Matching" title="Link every invoice to the right container" />
      {rows.some((row) => row.tripId === null) ? (
        <Notice tone="info" id="resolve-note" className={styles.notice} title="Linking by hand is not built yet.">
          Lines that need a look stay here until the checks can link them to one trip.
        </Notice>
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
