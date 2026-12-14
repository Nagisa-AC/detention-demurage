import { CarrierLabel, Notice, PageTitle, StatusPill, Table, carrierText, type Column } from "ui";
import type { CarrierContacts, ContactHistoryRow, ContactRow, ContactsView } from "../../../dispute-contacts";
import { formatSavedAt } from "../../../settings";
import { ContactForm, RetireForm } from "./dispute-contacts-forms";
import styles from "./dispute-contacts.module.css";

/** Carrier invoices are the only ones Tidemark writes a dispute email for, so only carriers are listed. */
const CARRIER_KINDS: Readonly<Record<string, string>> = { ocean_carrier: "Ocean carrier", nvocc: "NVOCC" };

const STATE_LABEL: Record<ContactHistoryRow["state"], string> = { current: "Current", replaced: "Replaced", retired: "Retired" };

const historyColumns: readonly Column<ContactHistoryRow>[] = [
  { key: "contact", header: "Contact", cell: (row) => <span className={styles.wrap}>{destination(row)}</span> },
  { key: "scope", header: "Applies to", cell: (row) => scopeText(row) },
  { key: "source", header: "Source", cell: (row) => <span className={styles.wrap}>{row.sourceRef}</span> },
  {
    key: "state",
    header: "Status",
    cell: (row) => (
      <>
        <StatusPill tone={row.state === "current" ? "good" : "neutral"}>{STATE_LABEL[row.state]}</StatusPill>
        {row.retireReason === null ? null : <span className={styles.reason}> {row.retireReason}</span>}
      </>
    ),
  },
  { key: "by", header: "Recorded", cell: (row) => `${row.verifiedBy} · ${formatSavedAt(row.verifiedAt)}` },
];

/**
 * Staff directory of where a carrier takes disputes, per customer and carrier. D1a only records it: a draft uses a
 * directory contact only when the invoice itself gives no reviewed dispute email, and never a limited one.
 */
export function DisputeContactsView({ view, names }: { view: ContactsView; names: Readonly<Record<string, string | null>> }) {
  const carriers = view.carriers.filter((carrier) => CARRIER_KINDS[carrier.kind] !== undefined);
  const crumb = (
    <>
      <a href="/customers">Customers</a> · <a href={`/customers/${view.customerId}`}>{view.customerName}</a> · Dispute contacts
    </>
  );
  return (
    <>
      <PageTitle eyebrow={crumb} className={styles.title} title="Dispute contacts" meta="Where each carrier takes disputes for this customer" />
      <Notice tone="info" className={styles.intro} title="A reviewed dispute email printed on the invoice is used first.">
        A contact here is used only when the invoice gives none, and only when exactly one contact covers all of the carrier's invoices. Nothing is
        sent from this page.
      </Notice>
      {carriers.length === 0 ? (
        <Notice tone="info" title="This customer has no carriers yet.">
          Carriers come from the customer's settings. <a href={`/customers/${view.customerId}/settings`}>Open settings</a>
        </Notice>
      ) : (
        carriers.map((carrier) => <Carrier key={carrier.billerId} customerId={view.customerId} carrier={carrier} name={names[carrier.partyId] ?? null} />)
      )}
    </>
  );
}

function Carrier({ customerId, carrier, name }: { customerId: string; carrier: CarrierContacts; name: string | null }) {
  const everywhere = carrier.current.filter((row) => row.scope === "all_invoices");
  return (
    <section className={styles.carrier} aria-label={carrierText(carrier.partyId, name)}>
      <div className={styles.head}>
        <h2>
          <CarrierLabel id={carrier.partyId} name={name} />
        </h2>
        <span>{CARRIER_KINDS[carrier.kind]}</span>
      </div>
      {everywhere.length > 1 ? (
        <p className={styles.warn}>
          {everywhere.length} contacts cover all of this carrier's invoices. Tidemark will not choose between them. Retire the ones that are wrong.
        </p>
      ) : null}
      {carrier.current.length === 0 ? (
        <p className={styles.empty}>No contact yet. A draft for this carrier shows the recipient as not known.</p>
      ) : (
        <ul className={styles.rows}>
          {carrier.current.map((row) => (
            <li key={row.id} className={styles.row}>
              <div className={styles.rowMain}>
                <p className={styles.dest}>{destination(row)}</p>
                <p className={styles.meta}>
                  {row.channel === "email" ? "Email" : "Carrier portal"} · {scopeText(row)}
                </p>
                <p className={styles.meta}>
                  Source: <span className={styles.wrap}>{row.sourceRef}</span>
                </p>
                <p className={styles.meta}>
                  Recorded by {row.verifiedBy} · {formatSavedAt(row.verifiedAt)}
                </p>
              </div>
              <div className={styles.rowActions}>
                <details className={styles.more}>
                  <summary>Replace</summary>
                  <ContactForm customerId={customerId} billerId={carrier.billerId} replaces={row} />
                </details>
                <details className={styles.more}>
                  <summary>Retire</summary>
                  <RetireForm customerId={customerId} contactId={row.id} />
                </details>
              </div>
            </li>
          ))}
        </ul>
      )}
      <details className={styles.add} open={carrier.current.length === 0}>
        <summary>Add a contact</summary>
        <ContactForm customerId={customerId} billerId={carrier.billerId} />
      </details>
      {carrier.history.length === 0 ? null : (
        <details className={styles.history}>
          <summary>History ({carrier.history.length})</summary>
          <Table label={`Contact history for ${carrierText(carrier.partyId, name)}`} stack columns={historyColumns} rows={carrier.history} rowKey={(row) => row.id} empty="No history yet." />
        </details>
      )}
    </section>
  );
}

function destination(row: ContactRow): string {
  return row.email ?? row.portalUrl ?? "";
}

function scopeText(row: ContactRow): string {
  return row.scope === "all_invoices" ? "All invoices" : `Only: ${row.scopeNote ?? ""}`;
}
