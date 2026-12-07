import { Button, ButtonLink, CarrierLabel, Notice, PageTitle, SegmentLinks, StatusPill, Table, carrierText, type Column } from "ui";
import { SOURCE_KINDS, effectiveText, termRows, versionOf, windowText, type ContractSummary, type TermRow } from "../../../contract-terms";
import styles from "./contract-terms.module.css";

const columns: readonly Column<TermRow>[] = [
  { key: "term", header: "Term", cell: (row) => row.term },
  {
    key: "value",
    header: "Value",
    cell: (row) => (
      <>
        <span className={styles.value}>{row.value}</span> <span className={styles.unit}>{row.unit}</span>
      </>
    ),
  },
  { key: "source", header: "Source", kind: "code", cell: (row) => row.source },
  {
    key: "status",
    header: "Status",
    cell: (row) =>
      row.status === "confirmed" ? (
        <StatusPill tone="good">Confirmed</StatusPill>
      ) : (
        <StatusPill tone="warn">Not confirmed · needs second look</StatusPill>
      ),
  },
];

/** I18 in the INTERNAL theme: one contract version's stored terms. Every non-superseded version is selectable. */
export function ContractTermsView({
  customer,
  contracts,
  selected,
  selectedVersion = null,
  names,
}: {
  customer: { id: string; displayName: string };
  contracts: readonly ContractSummary[];
  selected: string | null;
  /** The version number from the URL. Null, or a number that is not one of the contract's non-superseded versions, shows the highest. */
  selectedVersion?: number | null;
  /** Carrier display names from the latest settings, by party id. */
  names: Readonly<Record<string, string | null>>;
}) {
  const contract = contracts.find((item) => item.contractId === selected) ?? contracts[0] ?? null;
  const settings = `/customers/${customer.id}/settings`;
  const crumb = (
    <>
      <a href="/customers">Customers</a> · <a href={`/customers/${customer.id}`}>{customer.displayName}</a> · Contracts
    </>
  );
  if (contract === null) {
    return (
      <>
        <PageTitle eyebrow={crumb} title="Contract terms" className={styles.title} />
        <Notice tone="info" title="No contract terms are stored for this customer yet." action={<ButtonLink variant="secondary" href={settings}>Open settings</ButtonLink>}>
          Terms are added in settings. Each save that changes them becomes a new version.
        </Notice>
      </>
    );
  }
  const shown = versionOf(contract, selectedVersion);
  const highest = contract.versions[0] ?? shown;
  const rows = termRows(shown);
  const unconfirmed = rows.filter((row) => row.status !== "confirmed").length;
  const base = `/customers/${customer.id}/contracts?contract=${contract.contractId}`;
  const name = names[contract.partyId] ?? null;
  return (
    <>
      <PageTitle
        eyebrow={crumb}
        className={styles.title}
        title={`Contract terms · ${contract.reference}`}
        meta={`${carrierText(contract.partyId, name)} ${SOURCE_KINDS[contract.sourceKind]} · version ${shown.version} · ${effectiveText(shown)}`}
        actions={
          <>
            <ButtonLink variant="secondary" href={settings}>
              Add amendment
            </ButtonLink>
            <Button variant="primary" disabled aria-describedby="save-note">
              Save version {highest.version + 1}
            </Button>
          </>
        }
      />
      <p id="save-note" className={styles.saveNote}>
        Terms are changed in settings for now. Saving there records the next version.
      </p>
      {contracts.length > 1 ? (
        <div className={styles.picker}>
          <SegmentLinks
            label="Contract"
            links={contracts.map((item) => ({
              href: `/customers/${customer.id}/contracts?contract=${item.contractId}`,
              label: item.reference,
              current: item.contractId === contract.contractId,
            }))}
          />
        </div>
      ) : null}
      {contract.versions.length > 1 ? (
        <div className={styles.versions}>
          <SegmentLinks
            label="Version"
            links={contract.versions.map((version) => ({
              href: `${base}&version=${version.version}`,
              label: `Version ${version.version} · ${windowText(version)}`,
              current: version.version === shown.version,
            }))}
          />
        </div>
      ) : null}
      <div className={styles.grid}>
        <section className={styles.paper} aria-label="Contract page">
          <p className={styles.paperHead}>
            <strong>{SOURCE_KINDS[contract.sourceKind].toUpperCase()} {contract.reference}</strong>
          </p>
          <p className={styles.paperNote}>
            The contract file is not stored yet, so its pages cannot be shown here. Each term names its section and page.
          </p>
          <div className={styles.paperLines} aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
        </section>
        <section className={styles.terms} aria-label="Stored terms for this version">
          <div className={styles.termsHead}>
            <h2>Stored terms for this version</h2>
            <span>
              Version {shown.version} · {windowText(shown)}
            </span>
          </div>
          {unconfirmed > 0 ? (
            <p className={styles.unconfirmed}>
              {unconfirmed === 1 ? "1 term is" : `${unconfirmed} terms are`} not confirmed. A term that needs a second look is stored as read and is not
              accepted.
            </p>
          ) : null}
          <Table label="Contract terms" stack columns={columns} rows={rows} rowKey={(row) => row.key} empty="This version has no stored terms." />
          <p className={styles.termsFoot}>
            Applies to: <CarrierLabel id={contract.partyId} name={name} />. Each term names its section and page. Old versions are kept so past reports can be rebuilt exactly.
            {contract.versionCount > 1 ? ` ${contract.versionCount} versions stored.` : ""}
          </p>
        </section>
      </div>
    </>
  );
}
