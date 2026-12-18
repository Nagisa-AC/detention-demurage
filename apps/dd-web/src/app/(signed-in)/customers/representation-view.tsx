import { CarrierLabel, Notice, PageTitle, StatusPill, Table, carrierText, type Column, type PillTone } from "ui";
import type {
  ApproverRow,
  AuthorizationRow,
  AuthorizationState,
  RepresentationEvidenceRow,
  RepresentationRow,
  RepresentationView,
} from "../../../dispute-representation";
import { formatSavedAt } from "../../../settings";
import { AddApproverForm, AuthorizationUploadForm, EvidenceUploadForm, LegalNameForm, ReasonForm, RepresentationForm } from "./representation-forms";
import styles from "./dispute-contacts.module.css";

const STATE: Record<AuthorizationState, { label: string; tone: PillTone }> = {
  current: { label: "In force", tone: "good" },
  none: { label: "None on file", tone: "warn" },
  not_yet_valid: { label: "Not yet in force", tone: "warn" },
  expired: { label: "Expired", tone: "bad" },
  revoked: { label: "Revoked", tone: "bad" },
  superseded: { label: "Replaced", tone: "neutral" },
  legal_name_changed: { label: "Signed under an earlier legal name", tone: "bad" },
};

const CHANNEL: Record<string, string> = { email: "Email", carrier_portal: "Carrier portal" };
const REQUIREMENT: Record<string, string> = {
  general_confirmation: "General confirmation is enough",
  customer_registration: "Needs a registration for this customer",
};
const SCOPE: Record<string, string> = { general: "General", customer_specific: "This customer only" };

/**
 * Staff page for who Tidemark represents and on what authority (D3a-1). Nothing is sent from here; the send
 * checks in a later release read these records.
 */
export function RepresentationPage({ view, names }: { view: RepresentationView; names: Readonly<Record<string, string | null>> }) {
  const legal = view.legalNames.find((row) => row.id === view.legalNameId) ?? null;
  const latest = view.authorizations.find((row) => row.id === view.authorization.authorization_id) ?? null;
  const state = STATE[view.authorization.state];
  const crumb = (
    <>
      <a href="/customers">Customers</a> · <a href={`/customers/${view.customerId}`}>{view.customerName}</a> · Authorization
    </>
  );
  const carrierLabel = (partyId: string) => carrierText(partyId, names[partyId] ?? null);
  const evidenceLabel = (row: RepresentationEvidenceRow) => `${row.carrier_label} · ${SCOPE[row.scope] ?? row.scope} · received ${row.received_on}`;
  const evidenceOptions = view.evidence.map((row) => ({ id: row.id, label: evidenceLabel(row), carrierLabel: row.carrier_label }));

  return (
    <>
      <PageTitle eyebrow={crumb} className={styles.title} title="Authorization and representation" meta="Who Tidemark writes for, and on what authority" />
      <Notice tone="info" className={styles.intro} title="Nothing is sent from this page.">
        A dispute email can be sent only under a signed authorization that is in force, signed under the customer's current verified legal
        name, and only to a carrier that has accepted Tidemark as representative on that channel.
      </Notice>

      <section className={styles.carrier} aria-label="Legal name">
        <div className={styles.head}>
          <h2>Legal name</h2>
          <span>{legal === null ? "Not verified" : `Verified by ${legal.verified_by_name} · ${formatSavedAt(legal.verified_at)}`}</span>
        </div>
        {legal === null ? (
          <p className={styles.empty}>No verified legal name. Drafts use the display name until one is recorded, and nothing can be sent.</p>
        ) : (
          <div className={styles.row}>
            <p className={styles.dest}>{legal.legal_name}</p>
            {legal.aliases.length === 0 ? null : <p className={styles.meta}>Also billed as: {legal.aliases.join(", ")}</p>}
            <p className={styles.meta}>
              Checked: <span className={styles.wrap}>{legal.source}</span>
            </p>
          </div>
        )}
        <details className={styles.add} open={legal === null}>
          <summary>{legal === null ? "Record the legal name" : "Record a new legal name"}</summary>
          <LegalNameForm customerId={view.customerId} current={legal === null ? null : { id: legal.id, legalName: legal.legal_name, aliases: legal.aliases }} />
        </details>
        {view.legalNames.length < 2 ? null : (
          <details className={styles.history}>
            <summary>History ({view.legalNames.length})</summary>
            <ul className={styles.plain}>
              {view.legalNames.map((row) => (
                <li key={row.id} className={styles.meta}>
                  {row.legal_name} · {row.verified_by_name} · {formatSavedAt(row.verified_at)}
                  {row.id === view.legalNameId ? " · Current" : ""}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      <section className={styles.carrier} aria-label="Authorization">
        <div className={styles.head}>
          <h2>Signed authorization</h2>
          <StatusPill tone={state.tone}>{state.label}</StatusPill>
        </div>
        {latest === null ? (
          <p className={styles.empty}>No authorization on file.</p>
        ) : (
          <div className={styles.row}>
            <AuthorizationSummary customerId={view.customerId} row={latest} carrierLabel={carrierLabel} />
            {view.authorization.state === "legal_name_changed" ? (
              <p className={styles.warn}>The legal name changed after this was signed. Record a new authorization signed under the current name.</p>
            ) : null}
            {latest.revoked_at === null ? (
              <details className={styles.rowPanel}>
                <summary>Revoke</summary>
                <ReasonForm kind="revoke" customerId={view.customerId} id={latest.id} label="Revoke authorization" />
              </details>
            ) : null}
          </div>
        )}
        <details className={styles.add} open={latest === null && legal !== null}>
          <summary>{latest === null ? "Upload the signed authorization" : "Upload a new authorization"}</summary>
          {legal === null ? (
            <p className={styles.note}>Record the verified legal name first. The authorization is signed under it.</p>
          ) : view.carriers.length === 0 ? (
            <p className={styles.note}>This customer has no ocean carriers or NVOCCs yet. Carriers come from the customer's settings.</p>
          ) : (
            <AuthorizationUploadForm
              customerId={view.customerId}
              legalNameId={legal.id}
              replaces={latest?.id ?? null}
              carriers={view.carriers.map((carrier) => ({ partyId: carrier.partyId, label: carrierLabel(carrier.partyId) }))}
            />
          )}
        </details>
        {view.authorizations.length < 2 ? null : (
          <details className={styles.history}>
            <summary>History ({view.authorizations.length})</summary>
            <ul className={styles.plain}>
              {view.authorizations.map((row) => (
                <li key={row.id} className={styles.meta}>
                  {row.valid_from} to {row.valid_until} · {STATE[row.state].label} · recorded by {row.recorded_by_name}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      <section className={styles.carrier} aria-label="Approvers">
        <div className={styles.head}>
          <h2>Approvers</h2>
          <span>Portal users who may approve dispute emails</span>
        </div>
        <ApproverList customerId={view.customerId} approvers={view.approvers.filter((row) => row.named)} users={view.portalUsers} />
        {latest === null || latest.revoked_at !== null ? (
          <p className={styles.empty}>Approvers are added under an authorization that is in force.</p>
        ) : (
          <details className={styles.add}>
            <summary>Add an approver</summary>
            {view.portalUsers.length === 0 ? (
              <p className={styles.note}>This customer has no portal users yet.</p>
            ) : (
              <AddApproverForm customerId={view.customerId} authorizationId={latest.id} users={view.portalUsers} />
            )}
          </details>
        )}
      </section>

      <section className={styles.carrier} aria-label="Carrier confirmations">
        <div className={styles.head}>
          <h2>Carrier confirmations</h2>
          <span>Stored files where a carrier accepts Tidemark as representative</span>
        </div>
        {view.evidence.length === 0 ? (
          <p className={styles.empty}>No confirmation stored yet.</p>
        ) : (
          <Table label="Carrier confirmations" stack columns={evidenceColumns(view.customerId)} rows={view.evidence} rowKey={(row) => row.id} empty="None yet." />
        )}
        <details className={styles.add} open={view.evidence.length === 0}>
          <summary>Upload a confirmation</summary>
          <EvidenceUploadForm customerId={view.customerId} />
        </details>
      </section>

      {view.carriers.map((carrier) => (
        <section key={carrier.billerId} className={styles.carrier} aria-label={`Representation with ${carrierLabel(carrier.partyId)}`}>
          <div className={styles.head}>
            <h2>
              <CarrierLabel id={carrier.partyId} name={names[carrier.partyId] ?? null} />
            </h2>
            <span>Representation</span>
          </div>
          {(["email", "carrier_portal"] as const).map((channel) => {
            const current = view.representations.find((row) => row.biller_id === carrier.billerId && row.channel === channel && row.current) ?? null;
            return (
              <ChannelRecord
                key={channel}
                customerId={view.customerId}
                billerId={carrier.billerId}
                billerLabel={carrierLabel(carrier.partyId)}
                channel={channel}
                current={current}
                evidence={view.evidence}
                evidenceOptions={evidenceOptions}
              />
            );
          })}
        </section>
      ))}
    </>
  );
}

function AuthorizationSummary({ customerId, row, carrierLabel }: { customerId: string; row: AuthorizationRow; carrierLabel: (partyId: string) => string }) {
  return (
    <>
      <p className={styles.dest}>
        {row.valid_from} to {row.valid_until}
      </p>
      <p className={styles.meta}>
        Signed {row.signed_on} by {row.signer_name}, {row.signer_title}
      </p>
      <p className={styles.meta}>Covers: {row.covers.map(carrierLabel).join(", ")}</p>
      <p className={styles.meta}>
        <a href={`/api/representation-files/${customerId}/authorization/${row.id}`}>Open the signed PDF</a> · SHA-256 {row.document_sha256.slice(0, 12)}…
      </p>
      <p className={styles.meta}>
        Recorded by {row.recorded_by_name} · {formatSavedAt(row.recorded_at)}
      </p>
      {row.revoked_at === null ? null : (
        <p className={styles.meta}>
          Revoked by {row.revoked_by_name} · {formatSavedAt(row.revoked_at)} · {row.revoked_reason}
        </p>
      )}
    </>
  );
}

/** Why a named approver may not act: the latest authorization's state. */
const NOT_ACTIVE: Record<string, string> = {
  none: "No authorization on file.",
  revoked: "The authorization was revoked.",
  expired: "The authorization has expired.",
  not_yet_valid: "The authorization is not in force yet.",
  legal_name_changed: "The authorization was signed under an earlier legal name. A new one is needed.",
  superseded: "The authorization was replaced.",
};

function ApproverList({ customerId, approvers, users }: { customerId: string; approvers: ApproverRow[]; users: readonly { id: string; email: string }[] }) {
  if (approvers.length === 0) return <p className={styles.empty}>No approvers under the latest authorization.</p>;
  return (
    <ul className={styles.rows}>
      {approvers.map((row) => (
        <li key={row.id} className={styles.row}>
          <p className={styles.dest}>
            {users.find((user) => user.id === row.portal_user_id)?.email ?? "Unknown portal user"}{" "}
            {row.active ? <StatusPill tone="good">Active</StatusPill> : <StatusPill tone="warn">Named, not active</StatusPill>}
          </p>
          {row.active ? null : <p className={styles.meta}>{NOT_ACTIVE[row.inactive_reason ?? ""] ?? "The authorization is not in force."}</p>}
          <p className={styles.meta}>
            Added by {row.added_by_name} · {formatSavedAt(row.added_at)}
          </p>
          <details className={styles.rowPanel}>
            <summary>Remove</summary>
            <ReasonForm kind="remove_approver" customerId={customerId} id={row.id} label="Remove approver" />
          </details>
        </li>
      ))}
    </ul>
  );
}

function ChannelRecord({
  customerId,
  billerId,
  billerLabel,
  channel,
  current,
  evidence,
  evidenceOptions,
}: {
  customerId: string;
  billerId: string;
  billerLabel: string;
  channel: "email" | "carrier_portal";
  current: RepresentationRow | null;
  evidence: readonly RepresentationEvidenceRow[];
  evidenceOptions: readonly { id: string; label: string; carrierLabel: string }[];
}) {
  const used = current === null ? undefined : evidence.find((row) => row.id === current.evidence_id);
  return (
    <div className={styles.row}>
      <p className={styles.dest}>
        {CHANNEL[channel]}:{" "}
        {current === null ? "Not recorded" : current.retired ? "Retired" : "Accepted"}
      </p>
      {current === null ? null : (
        <>
          <p className={styles.meta}>
            {REQUIREMENT[current.requirement]} · accepted {current.accepted_on}
            {used === undefined ? "" : ` · ${used.carrier_label} (${SCOPE[used.scope]})`}
          </p>
          <p className={styles.meta}>
            Confirmed from this carrier by {current.evidence_confirmed_by_name} · {formatSavedAt(current.evidence_confirmed_at)}
          </p>
          {current.retired ? <p className={styles.meta}>Retired: {current.retire_reason}</p> : null}
        </>
      )}
      {current !== null && !current.retired ? (
        <details className={styles.rowPanel}>
          <summary>Retire</summary>
          <ReasonForm kind="retire_representation" customerId={customerId} id={current.id} label="Retire record" />
        </details>
      ) : null}
      <details className={styles.rowPanel}>
        <summary>{current === null ? "Record" : "Record again"}</summary>
        {evidenceOptions.length === 0 ? (
          <p className={styles.note}>Upload the carrier's confirmation first.</p>
        ) : (
          <RepresentationForm
            customerId={customerId}
            billerId={billerId}
            billerLabel={billerLabel}
            channel={channel}
            evidence={evidenceOptions}
            {...(current === null ? {} : { replaces: current.id })}
          />
        )}
      </details>
    </div>
  );
}

function evidenceColumns(customerId: string): readonly Column<RepresentationEvidenceRow>[] {
  return [
    { key: "carrier", header: "Carrier", cell: (row) => <span className={styles.wrap}>{row.carrier_label}</span> },
    { key: "scope", header: "Applies to", cell: (row) => SCOPE[row.scope] ?? row.scope },
    { key: "received", header: "Received", cell: (row) => row.received_on },
    {
      key: "file",
      header: "File",
      cell: (row) => <a href={`/api/representation-files/${customerId}/evidence/${row.id}`}>Open</a>,
    },
    { key: "by", header: "Recorded", cell: (row) => `${row.recorded_by_name} · ${formatSavedAt(row.recorded_at)}` },
  ];
}
