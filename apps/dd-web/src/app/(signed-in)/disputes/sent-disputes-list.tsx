"use client";

import { useState } from "react";
import { formatDeadlineDay } from "portal/dispute-deadline";
import { Button, ListPanel, SearchInput, StatusPill, type PillTone } from "ui";
import { CORRESPONDENCE_KINDS } from "../../../correspondence-kinds";
import type { SentDispute, SentDisputes, SentStatus } from "../../../sent-disputes";
import { useKeptForm } from "../kept-form";
import styles from "./disputes.module.css";
import { searchSentDisputes } from "./sent-disputes-action";

const STATUSES: Readonly<Record<SentStatus, { label: string; tone: PillTone }>> = {
  sending: { label: "Being sent", tone: "neutral" },
  uncertain: { label: "Uncertain", tone: "warn" },
  sent: { label: "Sent", tone: "good" },
  bounced: { label: "Bounced", tone: "bad" },
  withdrawn: { label: "Withdrawn", tone: "neutral" },
};

/** Every sent dispute, newest first, with one search box. With customerId, that customer's only. */
export function SentDisputesList({ initial, customerId }: { initial: SentDisputes; customerId?: string }) {
  const [state, form, pending] = useKeptForm(searchSentDisputes, null);
  const [search, setSearch] = useState("");
  const failed = state !== null && "message" in state ? state.message : null;
  const found = state !== null && "result" in state ? state.result : initial;
  const empty = state === null ? "No dispute has been sent yet." : "No sent dispute matches this search.";
  return (
    <ListPanel title="Sent disputes" side={failed === null ? String(found.total) : undefined}>
      <form {...form} className={styles.search} role="search">
        {customerId === undefined ? null : <input type="hidden" name="customerId" value={customerId} />}
        <SearchInput
          label="Search sent disputes"
          name="search"
          className={styles.searchBox}
          value={search}
          maxLength={400}
          autoComplete="off"
          placeholder="Reference, invoice, name or address"
          onChange={(event) => setSearch(event.target.value)}
        />
        <Button variant="secondary" type="submit" disabled={pending}>
          Search
        </Button>
        {state === null ? null : (
          <Button variant="secondary" type="submit" name="clear" value="1" disabled={pending} onClick={() => setSearch("")}>
            Show all
          </Button>
        )}
      </form>
      <div role="status">
        {failed !== null ? <p className={styles.empty}>{failed}</p> : null}
        {failed === null && found.total === 0 ? <p className={styles.empty}>{empty}</p> : null}
        {failed === null && found.total > found.rows.length ? (
          <p className={styles.empty}>
            Showing {found.rows.length} of {found.total}. Search to find older ones.
          </p>
        ) : null}
      </div>
      {failed !== null || found.rows.length === 0 ? null : (
        <ul className={styles.rows}>
          {found.rows.map((row) => (
            <SentRow key={row.id} row={row} named={customerId === undefined} />
          ))}
        </ul>
      )}
    </ListPanel>
  );
}

function SentRow({ row, named }: { row: SentDispute; named: boolean }) {
  const status = STATUSES[row.status];
  return (
    <li>
      <p className={styles.head}>
        <a href={`/customers/${row.customerId}/dispute-drafts/${row.invoiceId}`}>
          {named ? `${row.customer} · ` : ""}Invoice {row.invoiceNumber}
        </a>
        <span className={styles.mute}>{row.carrier}</span>
        <StatusPill tone={status.tone}>{status.label}</StatusPill>
        {row.late ? <StatusPill tone="warn">Late request</StatusPill> : null}
      </p>
      <p>
        {row.reference}, to {row.recipientEmail}. First send {formatDeadlineDay(row.sentOn)}.
      </p>
      <p className={styles.mute}>
        {row.latest === null ? "No reply recorded." : `Latest email back: ${CORRESPONDENCE_KINDS[row.latest.kind]}, ${formatDeadlineDay(row.latest.receivedOn)}.${notAnAnswer(row.latest.kind)}`}
      </p>
    </li>
  );
}

/** Mail servers write these, not the carrier's staff. */
function notAnAnswer(kind: string): string {
  return kind === "bounce" || kind === "auto_reply" || kind === "delivery_delay" ? " Not an answer from the carrier." : "";
}
