import type { ReactNode } from "react";
import { ButtonLink, ListPanel, Notice, PageTitle, StatusPill, type PillTone } from "ui";
import type { FindingsBoard } from "../../../findings-data";
import type { PublishState } from "../../../publish";
import type { RecoveredAmount } from "../../../recovered-view";
import type { ExportView } from "../../../report/export";
import type { WaitingItem } from "../../../waiting-invoices";
import { ReadFailureDetail } from "../reads/read-failure";
import { ClosurePanel } from "../reads/closure-panel";
import { NOT_AUDITED, REPLACED, RESOLVE_LINK } from "../reads/read-text";
import type { ClosedFile } from "../../../file-closure";
import { FindingsTable } from "./findings-table";
import { ReportFlow } from "./report-flow";
import { RerunForm } from "./rerun-form";
import styles from "./customer-page.module.css";

/** Recovered's note when the customer has no settings yet. */
export const RECOVERED_NO_SETTINGS = "No settings yet, so nothing is counted";

export type CustomerViewProps = {
  customer: { id: string; displayName: string; configId: string };
  /** "Fee 25% · authorization valid to … · settings v1 · checks ran …", or empty. */
  meta: readonly string[];
  hasSettings: boolean;
  checksFailed: string | null;
  board: FindingsBoard | null;
  recovered: readonly RecoveredAmount[];
  waiting: readonly WaitingItem[];
  exported: ExportView;
  publication: PublishState;
  duplicate: { number: string; settingsVersion: number } | null;
  /** A sample audit prospect. */
  sample?: boolean;
  /** Files staff closed as replaced or not audited. They no longer wait; each can be undone here. */
  closedFiles?: readonly ClosedFile[];
  /** The trips table, the upload form and the refused uploads, drawn by the page. */
  trips: ReactNode;
  upload: ReactNode;
  refusals: ReactNode;
  today?: string;
};

const TONE: Record<WaitingItem["status"], PillTone> = {
  Uploading: "neutral",
  "Being read": "neutral",
  "Could not be read": "bad",
  "Needs manual entry": "warn",
  "Waiting for review": "warn",
};

/** The staff customer page, drawn as I03 in the INTERNAL theme. */
export function CustomerView(props: CustomerViewProps) {
  const { customer, meta, hasSettings, checksFailed, board, recovered, waiting, exported, publication, duplicate, sample } = props;
  return (
    <div className={styles.page}>
      <div className={styles.crumb}>
        <a href="/customers">Customers</a> / {customer.displayName}
      </div>
      <PageTitle
        title={customer.displayName}
        meta={meta.length === 0 ? customer.configId : meta.join(" · ")}
        actions={
          <>
            <RerunForm customerId={customer.id} />
            <ButtonLink variant="secondary" href={`/customers/${customer.id}/settings`}>
              Settings
            </ButtonLink>
            <ButtonLink variant="secondary" href={`/customers/${customer.id}/contracts`}>
              Contracts
            </ButtonLink>
            <ButtonLink variant="secondary" href={`/customers/${customer.id}/dispute-contacts`}>
              Dispute contacts
            </ButtonLink>
            <ButtonLink variant="secondary" href={`/customers/${customer.id}/dispute-drafts`}>
              Dispute drafts
            </ButtonLink>
            <ButtonLink variant="secondary" href={`/customers/${customer.id}/representation`}>
              Authorization
            </ButtonLink>
            <ButtonLink variant="secondary" href="#upload">
              Upload invoices
            </ButtonLink>
            <ButtonLink variant="primary" href="#reports">
              Export report
            </ButtonLink>
          </>
        }
      />
      {hasSettings ? null : (
        <Notice tone="warn" className={styles.spaced} title="This customer has no settings yet.">
          Checks, money and reports wait for them. <a href={`/customers/${customer.id}/settings`}>Add settings</a>
        </Notice>
      )}
      {checksFailed === null ? null : (
        <Notice tone="error" role="status" className={styles.spaced} title="Checks failed — run again.">
          {checksFailed}
        </Notice>
      )}
      {waiting.length === 0 ? null : <WaitingList items={waiting} />}
      {props.closedFiles === undefined || props.closedFiles.length === 0 ? null : <ClosedFilesList items={props.closedFiles} />}
      {board === null ? (
        <p className={styles.empty}>No invoices yet.</p>
      ) : (
        <FindingsTable
          customerId={customer.id}
          board={board}
          recovered={recovered}
          recoveredMissing={hasSettings ? undefined : RECOVERED_NO_SETTINGS}
          {...(props.today === undefined ? {} : { today: props.today })}
        />
      )}
      <div className={styles.lower}>
        <ReportFlow customerId={customer.id} exported={exported} publication={publication} duplicate={duplicate} sample={sample === true} />
        <ListPanel title="Container trips" aria-label="Container trips" className={styles.tablePanel}>
          {props.trips}
        </ListPanel>
        <ListPanel id="upload" title="Upload invoices" aria-label="Upload invoices">
          <div className={styles.panelBody}>{props.upload}</div>
        </ListPanel>
        <ListPanel title="Refused uploads" aria-label="Refused uploads">
          {props.refusals}
        </ListPanel>
      </div>
    </div>
  );
}

/** Invoices not approved yet, each with why it waits. The export waits for all of them. */
function WaitingList({ items }: { items: readonly WaitingItem[] }) {
  return (
    <ListPanel title="Waiting invoices" side={`${items.length} waiting`} aria-label="Waiting invoices" className={styles.spaced}>
      <p className={styles.panelNote}>Reports can be built once each of these is read and approved.</p>
      <ul className={styles.rows}>
        {items.map((item) => (
          <li key={item.key} className={styles.row}>
            <div className={styles.rowMain}>
              {item.href === null ? (
                <span className={styles.mono}>{item.label}</span>
              ) : (
                <a className={styles.mono} href={item.href}>
                  {item.label}
                </a>
              )}
              <span className={styles.sub}>{item.sub}</span>
              {item.failure === undefined ? null : <ReadFailureDetail failure={item.failure} />}
              {item.resolveHref === undefined ? null : (
                <span className={styles.sub}>
                  <a href={item.resolveHref}>{RESOLVE_LINK}</a>
                </span>
              )}
            </div>
            <StatusPill tone={TONE[item.status]}>{item.status}</StatusPill>
          </li>
        ))}
      </ul>
    </ListPanel>
  );
}

/** Files staff closed. Not waiting: a replaced file is left out of the report, a not-audited one is listed in it. */
function ClosedFilesList({ items }: { items: readonly ClosedFile[] }) {
  return (
    <ListPanel title="Set aside or replaced files" side={`${items.length} closed`} aria-label="Set aside or replaced files" className={styles.spaced}>
      <p className={styles.panelNote}>These files no longer block reports. Undo returns a file to where it was.</p>
      <ul className={styles.rows}>
        {items.map((item) => (
          <li key={item.documentId} className={styles.row}>
            <div className={styles.rowMain}>
              <a className={styles.mono} href={`/reads/${item.documentId}`}>
                {item.fileName ?? "Name not recorded"}
              </a>
              <ClosurePanel closure={item.closure} />
            </div>
            <StatusPill tone="neutral">{item.closure.outcome === "replaced" ? REPLACED : NOT_AUDITED}</StatusPill>
          </li>
        ))}
      </ul>
    </ListPanel>
  );
}
