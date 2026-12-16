"use client";

import { useState, type ReactNode } from "react";
import { Button, CarrierLabel, ListPanel, PageTitle, StatusPill } from "ui";
import type { CustomerConfig } from "dd-core";
import type { CarrierCard, SettingsCards } from "../../../settings-cards";
import type { TermDraft } from "../../../settings-draft";
import { RealDocumentsForm } from "./real-documents-form";
import styles from "./customers.module.css";
import { SettingsForm } from "./settings-form";

export function SettingsView({
  cards,
  terms = [],
  configId,
  config,
  editable,
  canRecordAuthorization = false,
}: {
  cards: SettingsCards;
  terms?: TermDraft[];
  configId: string;
  config: CustomerConfig | null;
  editable: boolean;
  /** A customer converted from a sample audit may record its signed authorization. A prospect never may. */
  canRecordAuthorization?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState(false);
  return (
    <>
      <p className={styles.crumb}>
        <a href="/customers">Customers</a> / <a href={`/customers/${cards.customerId}`}>{cards.displayName}</a> / Settings
      </p>
      <PageTitle
        title="Settings"
        meta={cards.headline}
        actions={
          <>
            <Button variant="secondary" aria-expanded={history} onClick={() => setHistory((open) => !open)}>
              Version history
            </Button>
            <Button variant="primary" aria-expanded={editing} onClick={() => setEditing((open) => !open)}>
              Edit settings
            </Button>
          </>
        }
      />
      {history ? (
        <ListPanel title="Version history" className={styles.spaced}>
          {cards.history.length === 0 ? <p className={styles.empty}>No versions yet.</p> : null}
          {cards.history.length === 0 ? null : (
            <ul className={styles.history}>
              {cards.history.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </ListPanel>
      ) : null}
      <div className={styles.grid}>
        <div className={styles.stack}>
          <ListPanel title="Engagement">
            {cards.unreadable !== null ? <p className={styles.empty}>{cards.unreadable}</p> : null}
            {cards.engagement === null && cards.unreadable === null ? <p className={styles.empty}>No settings yet.</p> : null}
            {cards.engagement === null ? null : (
              <dl className={styles.kv}>
                {cards.engagement.map((fact) => (
                  <Fact key={fact.label} label={fact.label} value={fact.value} />
                ))}
              </dl>
            )}
          </ListPanel>
          <ListPanel
            title="Carriers"
            side={`${cards.carriers.length} ${cards.carriers.length === 1 ? "carrier" : "carriers"}`}
          >
            {cards.carriers.length === 0 ? <p className={styles.empty}>No carriers yet.</p> : null}
            {cards.carriers.map((carrier) => (
              <div key={`${carrier.pursue ? "pursue" : "skip"}-${carrier.id}`} className={styles.row}>
                <div className={styles.rowMain}>
                  <CarrierLabel id={carrier.id} name={carrier.name} />
                  <span className={styles.sub}>{carrierSub(carrier)}</span>
                </div>
                <StatusPill tone={carrier.pursue ? "good" : "neutral"}>{carrier.mark}</StatusPill>
              </div>
            ))}
          </ListPanel>
        </div>
        <div className={styles.stack}>
          <ListPanel
            title="Contract terms"
            side={`${cards.terms.length} ${cards.terms.length === 1 ? "term" : "terms"}`}
          >
            {cards.terms.length === 0 ? <p className={styles.empty}>No contract terms.</p> : null}
            {cards.terms.map((term) => (
              <dl key={term.title} className={styles.kv}>
                {term.facts.map((fact) => (
                  <Fact
                    key={`${term.title}-${fact.label}`}
                    label={fact.label}
                    value={fact.label === "Carrier" ? <CarrierLabel id={fact.value} name={term.carrierName} /> : fact.value}
                    mono={fact.label === "Contract"}
                  />
                ))}
              </dl>
            ))}
          </ListPanel>
          <ListPanel title="Real documents" side={cards.acceptsReal ? "On" : "Off"}>
            <div className={styles.panelBody}>
              {cards.canToggleReal ? (
                <RealDocumentsForm customerId={cards.customerId} accepts={cards.acceptsReal} />
              ) : (
                <p className={styles.help}>Save settings before accepting real documents.</p>
              )}
            </div>
          </ListPanel>
        </div>
      </div>
      {editing ? (
        <ListPanel title="Edit settings" side="Saving creates a new version. The current version is kept." className={styles.editor}>
          <div className={styles.panelBody}>
            {editable ? (
              <SettingsForm
                customerId={cards.customerId}
                configId={configId}
                displayName={cards.displayName}
                config={config}
                terms={terms}
                canRecordAuthorization={canRecordAuthorization}
              />
            ) : (
              <p className={styles.help}>This version cannot be edited because it could not be read.</p>
            )}
          </div>
        </ListPanel>
      ) : null}
    </>
  );
}

/** "Ocean carrier · 8 invoices". A carrier with no stored name says so. */
function carrierSub(carrier: CarrierCard): string {
  return [
    carrier.name === null ? "Name not set" : null,
    carrier.kind,
    carrier.invoices === null ? null : `${carrier.invoices} ${carrier.invoices === 1 ? "invoice" : "invoices"}`,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

function Fact({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={mono ? styles.mono : undefined}>{value}</dd>
    </>
  );
}
