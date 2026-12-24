import { notFound } from "next/navigation";
import { Notice, PageTitle, StatusPill } from "ui";
import { readCloseView } from "../../../../file-closure";
import { withReviewDb } from "../../../../review-data";
import { requireSession } from "../../../../session";
import { formatSavedAt } from "../../../../settings";
import { shellFrame } from "../../../../shell-frame";
import { StaffFrame } from "../../../../staff-frame";
import { ExpiredSample, expiredSample } from "../../expired-sample";
import { CloseForms } from "../close-form";
import { ClosurePanel } from "../closure-panel";
import { ReadFailureDetail } from "../read-failure";
import { COULD_NOT_BE_READ, NOT_AUDITED, REPLACED } from "../read-text";
import styles from "../close-file.module.css";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Replace or close one stored file that will not read. Shows where the file stands, then the two decisions, or the
 * decision already made with Undo. A file with an invoice, or one still being read, cannot be closed here.
 */
export default async function CloseFilePage({ params }: { params: Promise<{ documentId: string }> }) {
  const session = await requireSession({ path: "/reads/close" });
  const frame = await shellFrame();
  const { documentId } = await params;
  if (await expiredSample({ documentId })) return <ExpiredSample session={session} frame={frame} />;
  const view = await withReviewDb((sql) => readCloseView(sql, documentId));
  if (view === null || view === undefined) notFound();
  const name = view.fileName ?? "Name not recorded";
  const status = view.status;
  const back = view.prospect ? <a href="/customers">Back to customers</a> : <a href={`/customers/${view.customerId}`}>Back to {view.customer}</a>;
  return (
    <StaffFrame session={session} active="customers" theme={frame.theme} waiting={frame.waiting}>
      <div className={styles.page}>
        <PageTitle eyebrow={view.customer} title={name} meta={`Received ${formatSavedAt(view.receivedAt)}`} />
        {status === null ? (
          <Notice tone="info" title="This file has an invoice.">
            It cannot be closed here. Review the invoice, or set it aside from its review screen. {back}
          </Notice>
        ) : status.kind === "closed" ? (
          <Notice tone="info" title={status.closure.outcome === "replaced" ? REPLACED : NOT_AUDITED}>
            <ClosurePanel closure={status.closure} />
            {back}
          </Notice>
        ) : status.kind === "reading" ? (
          <Notice tone="info" title="This file is still being read.">
            Wait for the read to finish. {back}
          </Notice>
        ) : (
          <>
            <div className={styles.file}>
              <StatusPill tone={status.kind === "failed" ? "bad" : "warn"}>{status.kind === "failed" ? COULD_NOT_BE_READ : "Needs manual entry"}</StatusPill>
              {status.kind === "failed" ? (
                <ReadFailureDetail failure={status.failure} open={false} />
              ) : (
                <p>
                  A page has no text layer, so this scan waits for <a href={`/review/manual/${view.documentId}`}>manual entry</a>. Close it only
                  if it cannot be typed or other files cover it.
                </p>
              )}
            </div>
            <CloseForms customerId={view.customerId} documentId={view.documentId} prospect={view.prospect} candidates={view.candidates} />
            <p className={styles.file}>{back}</p>
          </>
        )}
      </div>
    </StaffFrame>
  );
}
