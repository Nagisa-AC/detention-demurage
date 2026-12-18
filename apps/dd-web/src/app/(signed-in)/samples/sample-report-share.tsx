"use client";

import { useId, useState } from "react";
import { Button, Notice } from "ui";
import type { SampleReportLinkRow, SampleReportShare } from "../../../samples";
import { useKeptForm } from "../kept-form";
import { createReportLink, markReportLinkSent, revokeReportLink, type LinkFormState, type SampleFormState } from "./sample-actions";
import styles from "./samples.module.css";

const initialLink: LinkFormState = { message: "", ok: false, url: null };
const initial: SampleFormState = { message: "", ok: false };
const done = (state: { ok: boolean }) => state.ok;

/**
 * The prospect's report and its private link. Staff make a link, copy it, send it from their own mailbox to the
 * requester, and mark it sent. Revoke stops it at once. Tidemark sends no email.
 */
export function SampleReportPanel({
  submissionId,
  customerId,
  email,
  exportBy,
  share,
}: {
  submissionId: string;
  customerId: string;
  email: string;
  exportBy: string | null;
  share: SampleReportShare;
}) {
  const [made, makeForm, making] = useKeptForm(createReportLink, initialLink, done);
  const base = useId();
  const latest = share.latest;
  return (
    <div className={styles.share}>
      {latest === null ? (
        <p className={styles.note}>
          No report yet. <a href={`/customers/${customerId}#reports`}>Build it on the prospect page</a>
          {exportBy === null ? "." : ` by ${formatAt(exportBy)}.`}
        </p>
      ) : (
        <p className={styles.note}>
          Report <span className={styles.mono}>{latest.number}</span>, built {formatAt(latest.createdAt)}.{" "}
          <a href={`/api/reports/${customerId}/${latest.id}?format=pdf`}>PDF</a>
        </p>
      )}
      {latest === null ? null : (
        <form className={styles.form} {...makeForm}>
          <input type="hidden" name="submissionId" value={submissionId} />
          <input type="hidden" name="recipient" value={email} />
          <label className={styles.check} htmlFor={`${base}-confirm`}>
            <input id={`${base}-confirm`} type="checkbox" name="confirm" value="yes" required />
            <span>
              I will send this only to <strong>{email}</strong>.
            </span>
          </label>
          <p className={styles.note}>
            A new link replaces the one before it. It opens the latest report until it expires or is revoked.
          </p>
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={making}>
              Make link
            </Button>
          </div>
          {made.message === "" ? null : <Notice tone={made.ok ? "success" : "error"} role="status" title={made.message} />}
        </form>
      )}
      {made.url === null ? null : <CopyLink url={made.url} />}
      {share.links.length === 0 ? null : (
        <ul className={styles.list}>
          {share.links.map((link) => (
            <LinkRow key={link.id} link={link} submissionId={submissionId} email={email} />
          ))}
        </ul>
      )}
    </div>
  );
}

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const id = useId();
  return (
    <div className={styles.copy}>
      <label className={styles.label} htmlFor={id}>
        Private link
      </label>
      <input id={id} className={styles.linkInput} readOnly value={url} onFocus={(event) => event.currentTarget.select()} />
      <div className={styles.actions}>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            void navigator.clipboard.writeText(url).then(() => setCopied(true));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className={styles.note}>Send it from your own mailbox. Then mark it sent below.</p>
    </div>
  );
}

function LinkRow({ link, submissionId, email }: { link: SampleReportLinkRow; submissionId: string; email: string }) {
  const [sent, sentForm, sending] = useKeptForm(markReportLinkSent, initial, done);
  const [revoked, revokeForm, revoking] = useKeptForm(revokeReportLink, initial, done);
  const message = sent.message !== "" ? sent : revoked;
  return (
    <li>
      Link to <span className={styles.mono}>{link.reportNumber}</span>, made by {link.createdBy} {formatAt(link.createdAt)}
      <span className={styles.sub}>{linkState(link)}</span>
      <span className={styles.sub}>
        {link.sentAt === null ? "Not marked sent" : `Marked sent to ${email} by ${link.sentBy ?? ""}, ${formatAt(link.sentAt)}`}
      </span>
      <span className={styles.sub}>
        {link.opens === 0
          ? "Not opened yet"
          : `Opened ${link.opens === 1 ? "once" : `${link.opens} times`}, first on ${formatAt(link.firstOpen ?? link.createdAt)}`}
        . Opening does not show that the report was read.
      </span>
      {link.live ? (
        <span className={styles.actions}>
          {link.sentAt === null ? (
            <form {...sentForm}>
              <input type="hidden" name="submissionId" value={submissionId} />
              <input type="hidden" name="linkId" value={link.id} />
              <Button type="submit" variant="secondary" disabled={sending || revoking}>
                Mark sent
              </Button>
            </form>
          ) : null}
          <form {...revokeForm}>
            <input type="hidden" name="submissionId" value={submissionId} />
            <input type="hidden" name="linkId" value={link.id} />
            <Button type="submit" variant="quiet" disabled={sending || revoking}>
              Revoke
            </Button>
          </form>
        </span>
      ) : null}
      {message.message === "" ? null : <Notice tone={message.ok ? "success" : "error"} role="status" title={message.message} />}
    </li>
  );
}

function linkState(link: SampleReportLinkRow): string {
  if (link.revokedAt !== null) {
    return link.revokeReason === "replaced"
      ? `Replaced by a newer link ${formatAt(link.revokedAt)}`
      : `Revoked by ${link.revokedBy ?? ""}, ${formatAt(link.revokedAt)}`;
  }
  if (!link.live) return `Expired ${formatAt(link.expiresAt)}`;
  return `Opens until ${formatAt(link.expiresAt)}`;
}

/** The same format as formatSavedAt (settings.ts), which this client file cannot import. */
function formatAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
  return `${formatted} ET`;
}
