import { Button, Notice, PageTitle, StatusPill, Table, type Column, type PillTone } from "ui";
import type { HeldAmount } from "../../../amount-holds";
import { candidateLimits } from "../../../contact-routing";
import { DISPUTE_BATCH, type DraftState } from "../../../dispute-drafts";
import type { SentDisputes } from "../../../sent-disputes";
import { formatSavedAt } from "../../../settings";
import { SentDisputesList } from "../disputes/sent-disputes-list";
import { generateDraftsNow } from "./dispute-drafts-actions";
import styles from "./dispute-contacts.module.css";

export type DraftRow = {
  invoiceId: string;
  invoiceNumber: string;
  tone: PillTone;
  label: string;
  note: string;
  /** The button's words, or null when there is nothing staff can do from here. */
  action: string | null;
  /** Counts toward "need attention". A draft a newer version wrote is listed but needs nothing from staff. */
  attention: boolean;
};

export const FAILURES: Readonly<Record<string, string>> = {
  facts_unavailable: "A fact for the email could not be confirmed from the reviewed invoice.",
  unknown_rule_version: "A finding came from a version of a check the email wording does not cover yet.",
  inputs_changed: "The invoice or its findings changed while the draft was being written.",
  store_refused: "The draft was refused when it was saved.",
  generation_error: "The draft could not be written.",
};

const WAITING: Readonly<Record<string, string>> = {
  no_checks: "The checks have not been run yet.",
  checks_failed: "The latest checks failed. Run the checks again.",
  checks_not_money_v1: "The latest checks can't be used. Run the checks again.",
  checks_stale: "Something was reviewed after the latest checks. Run the checks again and publish them.",
  checks_not_published: "The latest checks are not published yet.",
};

/**
 * What staff see for one invoice, or null when the invoice needs no row: its draft is ready, or it has no
 * draft and nothing eligible. A failed attempt always shows as failed, even when an older draft is stored.
 */
export function draftRow(state: DraftState): DraftRow | null {
  const base = { invoiceId: state.invoiceId, invoiceNumber: state.invoiceNumber, attention: true };
  const kept = state.versionId === null ? "" : " The earlier draft is kept and is out of date.";
  if (state.failure !== null) {
    const why = FAILURES[state.failure.reason] ?? FAILURES.generation_error ?? "";
    const said = state.failure.detail === null || state.failure.detail === why ? "" : state.failure.detail.trim();
    const detail = said === "" ? "" : ` ${said}${/[.!?]$/.test(said) ? "" : "."}`;
    return { ...base, tone: "bad", label: "Generation failed", note: `${why}${detail} Tried ${formatSavedAt(state.failure.at)}.${kept}`, action: "Try again" };
  }
  if (state.newerTemplate && state.state !== "none") {
    return { ...base, attention: false, tone: "neutral", label: "Written by a newer version", note: "A newer version of Tidemark wrote this draft. This version leaves it as it is.", action: null };
  }
  if (state.state === "available") return null;
  if (state.held !== null) {
    const kept = state.versionId === null ? "" : " The earlier draft can't be used.";
    return { ...base, tone: "warn", label: "Amount held", note: `${heldText(state.held)}${kept}`, action: null };
  }
  const waiting = state.reason === null ? undefined : WAITING[state.reason];
  if (waiting !== undefined) {
    if (state.state === "none" && state.versionId === null) return { ...base, tone: "neutral", label: "Waiting for checks", note: waiting, action: null };
    return { ...base, tone: "neutral", label: "Waiting for checks", note: `${waiting}${kept}`, action: null };
  }
  if (state.state === "awaiting") return { ...base, tone: "warn", label: "No draft yet", note: "The draft has not been written.", action: "Generate now" };
  if (state.state === "stale") {
    const note = state.reason === "template_changed" ? "The email wording was updated." : "The invoice, its findings or the contact changed.";
    return { ...base, tone: "warn", label: "Out of date", note: `${note} The draft needs to be written again.`, action: "Generate now" };
  }
  if (state.state === "none" && state.versionId !== null && state.work) {
    return { ...base, tone: "warn", label: "Out of date", note: "No finding on this invoice can be disputed now. The stored draft needs to be withdrawn.", action: "Update now" };
  }
  return null;
}

/** Why the amount is held, and the deadline that runs meanwhile. */
export function heldText(held: HeldAmount): string {
  return `No amount can be requested yet. ${[...held.reasons, held.deadline].join(" ")}`;
}

export type DraftSections = {
  /** The main table: drafts that are missing, out of date, failed or written by a newer version. */
  shown: DraftRow[];
  /** Current drafts with a recipient. */
  ready: DraftState[];
  /** Current drafts whose recipient a person must confirm. */
  confirm: DraftState[];
  /** Current drafts with no contact on file that fits. */
  missing: DraftState[];
  /** Rows of the main table that need something from staff. */
  attention: number;
};

/**
 * Splits the list into the page's tables. The header counts are these tables' lengths, so a count can never
 * say more than its table shows. A draft is current only when it is available, has no failed attempt and was
 * written by this build's template; a draft a newer version wrote is listed once, in the main table, and is
 * never counted as ready or as waiting for a recipient.
 */
export function draftSections(rows: readonly DraftState[]): DraftSections {
  const shown = rows.map(draftRow).filter((row): row is DraftRow => row !== null);
  const current = rows.filter((row) => row.state === "available" && row.failure === null && !row.newerTemplate);
  return {
    shown,
    ready: current.filter((row) => row.recipient === null),
    confirm: current.filter((row) => row.recipient?.kind === "confirm"),
    missing: current.filter((row) => row.recipient?.kind === "missing"),
    attention: shown.filter((row) => row.attention).length,
  };
}

/**
 * Dispute drafts that are missing, out of date or failed, per customer. Drafts are written automatically after
 * a publish, a finding step and a contact change; this list is where staff see what did not get written and
 * ask again. Each invoice links to its read-only Dispute email preview. A sent dispute has no draft row, so the
 * customer's sent disputes are listed last, once there is one.
 */
export function DisputeDraftsView({ customerId, customerName, rows, sent }: { customerId: string; customerName: string; rows: readonly DraftState[]; sent: SentDisputes }) {
  // A current draft's email text is ready either way. It counts as ready only when it also has a recipient.
  const { shown, ready: readyRows, confirm, missing, attention } = draftSections(rows);
  const ready = readyRows.length;
  const unresolved = confirm.length + missing.length;
  const work = rows.filter((row) => row.work).length;
  const columns: readonly Column<DraftRow>[] = [
    {
      key: "invoice",
      header: "Invoice",
      cell: (row) => (
        <a className={styles.wrap} href={`/customers/${customerId}/dispute-drafts/${row.invoiceId}`} aria-label={`Dispute email for invoice ${row.invoiceNumber}`}>
          {row.invoiceNumber}
        </a>
      ),
    },
    { key: "status", header: "Draft", stackLead: true, cell: (row) => <StatusPill tone={row.tone}>{row.label}</StatusPill> },
    { key: "note", header: "Why", cell: (row) => <span className={styles.wrap}>{row.note}</span> },
    {
      key: "action",
      header: "Action",
      cell: (row) =>
        row.action === null ? (
          "None"
        ) : (
          <form action={generateDraftsNow}>
            <input type="hidden" name="customerId" value={customerId} />
            <input type="hidden" name="invoiceId" value={row.invoiceId} />
            <Button variant="secondary" type="submit" aria-label={`${row.action}: invoice ${row.invoiceNumber}`}>
              {row.action}
            </Button>
          </form>
        ),
    },
  ];
  // Ready means ready to go somewhere: current, with a recipient. A current draft with no recipient is listed
  // only under "Recipient to confirm" or "Missing recipient". draftSections keeps each table and its count together.
  const readyColumns: readonly Column<DraftState>[] = [
    {
      key: "invoice",
      header: "Invoice",
      cell: (row) => (
        <a className={styles.wrap} href={`/customers/${customerId}/dispute-drafts/${row.invoiceId}`} aria-label={`Dispute email for invoice ${row.invoiceNumber}`}>
          {row.invoiceNumber}
        </a>
      ),
    },
    { key: "status", header: "Draft", stackLead: true, cell: () => <StatusPill tone="good">Draft ready</StatusPill> },
  ];
  const confirmColumns: readonly Column<DraftState>[] = [
    {
      key: "invoice",
      header: "Invoice",
      cell: (row) => (
        <a className={styles.wrap} href={`/customers/${customerId}/dispute-drafts/${row.invoiceId}`} aria-label={`Dispute email for invoice ${row.invoiceNumber}`}>
          {row.invoiceNumber}
        </a>
      ),
    },
    { key: "status", header: "Draft", stackLead: true, cell: () => <StatusPill tone="warn">Email ready</StatusPill> },
    { key: "why", header: "Why", cell: (row) => <span className={styles.wrap}>{row.recipient?.why}</span> },
    {
      key: "candidates",
      header: "Contacts on file",
      cell: (row) =>
        row.recipient === null || row.recipient.candidates.length === 0 ? (
          "None"
        ) : (
          <ul className={styles.plain}>
            {row.recipient.candidates.map((item) => (
              <li key={`${item.channel}-${item.destination}-${item.chargeType}-${item.office ?? ""}-${item.scope}`} className={styles.wrap}>
                {item.destination} · {candidateLimits(item)}
                {item.scope === "limited" ? ` · Other limit: ${item.scopeNote ?? ""}` : ""}
              </li>
            ))}
          </ul>
        ),
    },
  ];
  const crumb = (
    <>
      <a href="/customers">Customers</a> · <a href={`/customers/${customerId}`}>{customerName}</a> · Dispute drafts
    </>
  );
  return (
    <>
      <PageTitle
        eyebrow={crumb}
        className={styles.title}
        title="Dispute drafts"
        meta={`${ready} ${ready === 1 ? "draft is" : "drafts are"} ready${unresolved === 0 ? "" : ` · ${unresolved} with no recipient yet`} · ${attention} ${attention === 1 ? "needs" : "need"} attention`}
        actions={
          work === 0 ? null : (
            <form action={generateDraftsNow}>
              <input type="hidden" name="customerId" value={customerId} />
              <Button variant="primary" type="submit">
                Generate missing drafts
              </Button>
            </form>
          )
        }
      />
      <Notice tone="info" className={styles.intro} title="Drafts are written automatically. Nothing is sent from this page.">
        A draft is written after results are published, after a finding is validated or approved, and after a dispute contact changes. Invoices
        whose draft is missing, out of date or failed are listed here.
        {work > DISPUTE_BATCH ? ` Generate missing drafts writes ${DISPUTE_BATCH} at a time.` : ""}
      </Notice>
      <Table
        stack="beside"
        label="Drafts that are missing, out of date or failed"
        columns={columns}
        rows={shown}
        rowKey={(row) => row.invoiceId}
        empty="Every draft is up to date."
      />
      {confirm.length === 0 ? null : (
        <>
          <h2 className={styles.sub}>Recipient to confirm</h2>
          <p className={styles.note}>
            The email is written, and more than one recipient could be right. Tidemark does not guess. Confirming a recipient comes with sending,
            which is not built yet.
          </p>
          <Table stack="beside" label="Drafts whose recipient a person must confirm" columns={confirmColumns} rows={confirm} rowKey={(row) => row.invoiceId} empty="None." />
        </>
      )}
      {missing.length === 0 ? null : (
        <>
          <h2 className={styles.sub}>Missing recipient</h2>
          <p className={styles.note}>
            The email is written, and no contact on file fits the invoice. <a href={`/customers/${customerId}/dispute-contacts`}>Add a dispute contact</a>.
          </p>
          <Table stack="beside" label="Drafts with no recipient on file" columns={confirmColumns} rows={missing} rowKey={(row) => row.invoiceId} empty="None." />
        </>
      )}
      {readyRows.length === 0 ? null : (
        <>
          <h2 className={styles.sub}>Ready drafts</h2>
          <Table stack="beside" label="Drafts that are ready" columns={readyColumns} rows={readyRows} rowKey={(row) => row.invoiceId} empty="No draft is ready." />
        </>
      )}
      {sent.total === 0 ? null : (
        <div className={styles.sent}>
          <SentDisputesList initial={sent} customerId={customerId} />
        </div>
      )}
    </>
  );
}
