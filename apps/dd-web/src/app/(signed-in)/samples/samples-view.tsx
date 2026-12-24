import type { ReactNode } from "react";
import { Notice, PageTitle, Panel, SegmentLinks, StatusPill, Table, type Column, type PillTone } from "ui";
import { formatSavedAt } from "../../../settings";
import {
  ageLabel,
  DETAILS_DELETED,
  HISTORY_LABELS,
  purgeOverdue,
  STAGE_LABELS,
  type SampleDetail,
  type SampleRow,
  type SampleStage,
} from "../../../samples";
import { SampleConversionPanel } from "./sample-conversion";
import { SampleDecisionForm } from "./sample-decision-form";
import { SampleReportPanel } from "./sample-report-share";
import { COULD_NOT_BE_READ, NOT_AUDITED, REPLACED } from "../reads/read-text";
import { ReadFailureDetail } from "../reads/read-failure";
import { ClosurePanel } from "../reads/closure-panel";
import styles from "./samples.module.css";

const TONES: Record<SampleStage, PillTone> = {
  waiting: "warn",
  processing: "good",
  declined: "neutral",
  expired: "neutral",
  rejected: "bad",
};

const NOTIFY: Record<string, string> = {
  none: "Not sent",
  pending: "Not sent yet",
  sending: "Sending",
  sent: "Sent",
  failed: "Failed",
};

/** Open by default: waiting and processing. "All" adds declined, expired and requests with no usable files. */
export function SamplesView({
  rows,
  all,
  purgeDeadline,
  now = new Date(),
}: {
  rows: readonly SampleRow[];
  all: boolean;
  purgeDeadline: string | null;
  now?: Date;
}) {
  const shown = all ? rows : rows.filter((row) => row.stage === "waiting" || row.stage === "processing");
  const waiting = rows.filter((row) => row.stage === "waiting").length;
  const columns: Column<SampleRow>[] = [
    {
      key: "company",
      header: "Company",
      cell: (row) => (
        <>
          <a href={`/samples/${row.id}`}>{row.company ?? DETAILS_DELETED}</a>
          <span className={styles.sub}>
            {row.contactName === null ? DETAILS_DELETED : `${row.contactName} · ${row.email ?? ""}`}
          </span>
        </>
      ),
    },
    { key: "received", header: "Received (ET)", cell: (row) => formatSavedAt(row.receivedAt) },
    {
      key: "files",
      header: "Files",
      kind: "numeric",
      cell: (row) => (row.filesRejected === 0 ? `${row.filesPassed}` : `${row.filesPassed} · ${row.filesRejected} refused`),
    },
    { key: "notify", header: "Team email", cell: (row) => NOTIFY[row.notifyStatus] ?? row.notifyStatus },
    { key: "status", header: "Status", cell: (row) => <StatusPill tone={TONES[row.stage]}>{STAGE_LABELS[row.stage]}</StatusPill> },
    { key: "age", header: "Age", cell: (row) => (row.stage === "waiting" ? ageLabel(row.receivedAt, now) : "") },
  ];
  return (
    <>
      <PageTitle
        eyebrow="Sample audits"
        title="Sample audits"
        meta={waiting === 1 ? "1 request waiting" : `${waiting} requests waiting`}
      />
      <p className={styles.lead}>
        Requests from the public sample audit form. Decide within 3 business days (Monday to Friday, Eastern time).
        Prospects are never listed with customers.{" "}
        {purgeDeadline === null
          ? "No sample data is waiting to be deleted."
          : purgeOverdue(purgeDeadline, now)
            ? null
            : `Next sample deletion: ${formatSavedAt(purgeDeadline)}.`}
      </p>
      {purgeDeadline !== null && purgeOverdue(purgeDeadline, now) ? (
        <Notice tone="error" title="Sample deletion is overdue">
          Sample data due for deletion on {formatSavedAt(purgeDeadline)} is still stored. The worker deletes it every
          hour, so it may be stopped. Run <code>pnpm dd samples purge</code> or restart the worker.
        </Notice>
      ) : null}
      <div className={styles.filters}>
        <SegmentLinks
          label="Show"
          links={[
            { href: "/samples", label: "Open", current: !all },
            { href: "/samples?show=all", label: "All", current: all },
          ]}
        />
      </div>
      <Table
        label="Sample audit requests"
        columns={columns}
        rows={shown}
        rowKey={(row) => row.id}
        empty={all ? "No requests yet." : "No open requests."}
        stack
      />
    </>
  );
}

export function SampleDetailView({ detail, now = new Date() }: { detail: SampleDetail; now?: Date }) {
  const facts: [string, ReactNode][] = [
    ["Contact", detail.contactName === null ? DETAILS_DELETED : `${detail.contactName} · ${detail.email ?? ""}`],
    ["Received", `${formatSavedAt(detail.receivedAt)}`],
    ["Statement", detail.statementVersion],
    ["Team email", NOTIFY[detail.notifyStatus] ?? detail.notifyStatus],
  ];
  if (detail.stage === "waiting") facts.push(["Age", ageLabel(detail.receivedAt, now)]);
  if (detail.deadlines !== null) {
    facts.push(["Process by", `${formatSavedAt(detail.deadlines.processBy)}`]);
    // A schedule until the purge records that it deleted the files and the data read from them.
    if (detail.filesDeletedAt === null) facts.push(["Scheduled deletion", `${formatSavedAt(detail.deadlines.expiresAt)}`]);
  }
  if (detail.filesDeletedAt !== null) facts.push(["Files and data deleted", `${formatSavedAt(detail.filesDeletedAt)}`]);
  if (detail.detailsDeletedAt !== null) facts.push(["Details deleted", `${formatSavedAt(detail.detailsDeletedAt)}`]);
  // A conversion that is open or done freezes the prospect; a cancelled or failed one does not.
  const converting = detail.conversions.some((item) => item.state === "queued" || item.state === "copying" || item.state === "done");
  const convertBy = new Date(new Date(detail.receivedAt).getTime() + 26 * 86_400_000);
  const canConvert = detail.stage === "processing" && detail.customerId !== null && !converting && convertBy.getTime() > now.getTime();
  const canProcess =
    detail.filesPassed > 0 && detail.deadlines !== null && new Date(detail.deadlines.processBy).getTime() > now.getTime();
  return (
    <>
      <p className={styles.crumb}>
        <a href="/samples">Sample audits</a> / {detail.company ?? DETAILS_DELETED}
      </p>
      <PageTitle eyebrow="Sample audit" title={detail.company ?? DETAILS_DELETED} meta={STAGE_LABELS[detail.stage]} />
      <div className={styles.grid}>
        <div className={styles.stack}>
          <Panel title="Request">
            <dl className={styles.facts}>
              {facts.map(([label, value]) => (
                <div key={label} style={{ display: "contents" }}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </Panel>
          <Panel title="Files" side={`${detail.filesPassed} passed`}>
            <ul className={styles.list}>
              {detail.files.map((file) => (
                <li key={file.id}>
                  {file.position}. {file.fileName ?? DETAILS_DELETED}
                  {file.status?.kind === "failed" && detail.filesDeletedAt === null && detail.stage !== "expired" ? (
                    <>
                      {" "}
                      <StatusPill tone="bad">{COULD_NOT_BE_READ}</StatusPill>
                      <ReadFailureDetail failure={file.status.failure} open={detail.stage === "processing"} />
                    </>
                  ) : file.status?.kind === "closed" && detail.filesDeletedAt === null && detail.stage !== "expired" ? (
                    <>
                      {" "}
                      <StatusPill tone="neutral">{file.status.closure.outcome === "replaced" ? REPLACED : NOT_AUDITED}</StatusPill>
                      <ClosurePanel closure={file.status.closure} open={detail.stage === "processing"} />
                    </>
                  ) : (
                    <span className={styles.sub}>{fileStatus(file, detail.stage, detail.filesDeletedAt !== null)}</span>
                  )}
                </li>
              ))}
            </ul>
          </Panel>
          <Panel title="Related requests" side={matchCount(detail)}>
            <Matches detail={detail} />
          </Panel>
        </div>
        <div className={styles.stack}>
          <Panel title="Decision">
            {detail.decision === null ? (
              detail.stage === "waiting" && detail.filesDeletedAt !== null ? (
                <p className={styles.note}>Its files were deleted after 30 days. It can no longer be decided.</p>
              ) : detail.stage === "waiting" ? (
                <>
                  {canProcess ? null : (
                    <p className={styles.warn}>
                      {detail.filesPassed === 0
                        ? "No file passed the upload check, so there is nothing to process."
                        : "This request is past day 10. Its files are too close to deletion to process."}
                    </p>
                  )}
                  <SampleDecisionForm submissionId={detail.id} canProcess={canProcess} seen={detail.matches.seen} />
                </>
              ) : (
                <p className={styles.note}>No usable files. Nothing to decide.</p>
              )
            ) : (
              <>
                <p className={styles.note}>
                  {detail.decision.decision === "accepted" ? "Accepted for processing" : `Declined: ${reasonLabel(detail.decision.reason)}`} by{" "}
                  {detail.decision.by}, {formatSavedAt(detail.decision.at)}.
                </p>
                {detail.decision.note !== null ? (
                  <p className={styles.note}>Note: {detail.decision.note}</p>
                ) : detail.decision.noteDeleted ? (
                  <p className={styles.note}>Note: deleted after 30 days.</p>
                ) : null}
                {detail.customerId === null ? (
                  detail.stage === "expired" ? <p className={styles.note}>Expired. Its files and the data read from them were deleted.</p> : null
                ) : detail.stage === "expired" ? (
                  <p className={styles.note}>Expired. Its invoices and findings are no longer shown.</p>
                ) : (
                  <p className={styles.note}>
                    <a href={`/customers/${detail.customerId}`}>Open the prospect</a> to review its invoices.
                  </p>
                )}
              </>
            )}
          </Panel>
          {detail.customerId === null || detail.stage !== "processing" || (!canConvert && detail.conversions.length === 0) ? null : (
            <Panel title="Customer" side={converting ? STATE_SIDE[detail.conversions[0]?.state ?? "queued"] : `Until ${formatSavedAt(convertBy.toISOString())}`}>
              <SampleConversionPanel
                submissionId={detail.id}
                company={detail.company ?? ""}
                canStart={canConvert}
                conversions={detail.conversions}
              />
            </Panel>
          )}
          {detail.report === null || detail.customerId === null || detail.email === null || detail.stage !== "processing" || converting ? null : (
            <Panel title="Sample report" side={detail.report.latest === null ? "Not built" : detail.report.latest.number}>
              <SampleReportPanel
                submissionId={detail.id}
                customerId={detail.customerId}
                email={detail.email}
                exportBy={detail.deadlines?.exportBy ?? null}
                share={detail.report}
              />
            </Panel>
          )}
        </div>
      </div>
    </>
  );
}

const STATE_SIDE: Record<SampleDetail["conversions"][number]["state"], string> = {
  queued: "Queued",
  copying: "Copying files",
  done: "Customer",
  failed: "Failed",
  cancelled: "Cancelled",
};

function Matches({ detail }: { detail: SampleDetail }) {
  const { matches } = detail;
  const lines: ReactNode[] = [];
  for (const item of matches.submissions) {
    lines.push(
      <li key={item.id}>
        <a href={`/samples/${item.id}`}>{item.company ?? DETAILS_DELETED}</a> ({item.email ?? DETAILS_DELETED}), {HISTORY_LABELS[item.history] ?? item.history}
        <span className={styles.sub}>
          Same {item.by.map((by) => (by === "company" ? "company name" : "email domain")).join(" and ")} · sent{" "}
          {formatSavedAt(item.receivedAt ?? item.createdAt)}
        </span>
      </li>,
    );
  }
  for (const item of matches.customers) {
    lines.push(
      <li key={item.id}>
        Customer <a href={`/customers/${item.id}`}>{item.name}</a>
        <span className={styles.sub}>Same {item.by.map((by) => (by === "company" ? "company name" : "email domain")).join(" and ")}</span>
      </li>,
    );
  }
  return (
    <>
      {matches.personalEmail ? (
        <p className={styles.warn}>Sent from a personal email address, so the email domain was not compared.</p>
      ) : null}
      {lines.length === 0 ? <p className={styles.note}>No related request or customer matches.</p> : <ul className={styles.list}>{lines}</ul>}
    </>
  );
}

function matchCount(detail: SampleDetail): string {
  const count = detail.matches.submissions.length + detail.matches.customers.length;
  return count === 1 ? "1 match" : `${count} matches`;
}

function reasonLabel(reason: string | null): string {
  if (reason === "repeat") return "repeat request";
  if (reason === "not_a_fit") return "not a fit";
  return "other";
}

const REFUSALS: Record<string, string> = {
  missing: "file not found",
  too_large: "too large",
  malformed: "not a PDF",
  encrypted: "password protected",
  checksum: "file changed",
  failed: "could not be read",
};

function fileStatus(file: SampleDetail["files"][number], stage: SampleDetail["stage"], deleted: boolean): string {
  if (file.check === "rejected") return `Refused at upload: ${REFUSALS[file.checkReason ?? ""] ?? "refused"}`;
  if (deleted) return "Deleted";
  if (file.read === null) return "Passed the upload check";
  // An expired sample's queued file is never read now (the worker and the database both refuse it).
  if (file.read === "queued") return stage === "expired" ? "Not read: the sample expired" : "Waiting to be read";
  if (file.read === "accepted") {
    // Nothing read from an expired sample's files is shown, so the read's outcome is not loaded either.
    if (stage === "expired") return "Not shown: the sample expired";
    if (file.status === undefined) return "Read into review";
    if (file.status.kind === "closed") return file.status.closure.outcome === "replaced" ? REPLACED : NOT_AUDITED;
    return file.status.kind === "manual" ? "Needs manual entry" : "Being read";
  }
  return `Not read: ${REFUSALS[file.readReason ?? ""] ?? "refused"}`;
}
