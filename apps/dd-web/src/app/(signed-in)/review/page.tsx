import { readQueue, withReviewDb } from "../../../review-data";
import { formatAmount } from "../../../review-format";
import { readReviewTimes } from "../../../review-time";
import { isSameEtDay, listInvoices } from "../../../screen-data";
import { requireSession } from "../../../session";
import { formatSavedAt } from "../../../settings";
import { shellFrame } from "../../../shell-frame";
import { StaffFrame } from "./staff-frame";
import { QueueView, type ApprovedRow, type AsideRow, type FailedRow, type ManualRow, type QueueRow } from "./queue-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function ReviewPage() {
  const session = await requireSession({ path: "/review" });
  const frame = await shellFrame();
  const queue: Awaited<ReturnType<typeof readQueue>> = (await withReviewDb(readQueue)) ?? {
    invoices: [],
    manual: [],
    failed: [],
    mismatches: [],
    rereadNotes: {},
    aside: [],
    closed: [],
    resume: {},
  };
  const invoices = (await listInvoices()) ?? [];
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const waiting: QueueRow[] = queue.invoices.map((invoice) => {
    const stored = byId.get(invoice.id);
    return {
      id: invoice.id,
      customer: invoice.customer,
      invoiceNumber: invoice.invoiceNumber,
      billingParty: invoice.billingParty,
      pageCount: invoice.pageCount,
      total: stored?.total == null ? null : `${formatAmount(stored.total)} ${stored.currency}`,
      openCount: invoice.openCount,
      received: formatSavedAt(invoice.createdAt),
      note: invoice.note,
      ...(queue.resume[invoice.id] === undefined ? {} : { resumeHref: `/review/manual/${queue.resume[invoice.id]}` }),
    };
  });
  const manual: ManualRow[] = queue.manual.map((document) => ({
    id: document.id,
    customer: document.customer,
    received: formatSavedAt(document.receivedAt),
    ...(document.enterable === true ? { href: `/review/manual/${document.id}` } : {}),
    ...(document.pageCount === undefined ? {} : { pageCount: document.pageCount }),
    ...(document.fileName === undefined ? {} : { fileName: document.fileName }),
  }));
  const failed: FailedRow[] = queue.failed.map((document) => ({
    id: document.id,
    customer: document.customer,
    received: formatSavedAt(document.receivedAt),
    fileName: document.fileName ?? "Name not recorded",
    failure: document.failure,
  }));
  const approvedToday = invoices.filter((invoice) => invoice.approved && invoice.approvedAt !== null && isSameEtDay(invoice.approvedAt));
  const reviewTimes = (await withReviewDb((sql) => readReviewTimes(sql, approvedToday.map((invoice) => invoice.id)))) ?? new Map<string, number>();
  const approved: ApprovedRow[] = approvedToday
    .map((invoice) => ({
      id: invoice.id,
      customer: invoice.customer,
      invoiceNumber: invoice.number,
      billingParty: invoice.billingParty,
      pageCount: invoice.pageCount,
      total: invoice.total === null ? null : `${formatAmount(invoice.total)} ${invoice.currency}`,
      received: formatSavedAt(invoice.receivedAt),
      note: queue.rereadNotes[invoice.id] ?? null,
      reviewSeconds: reviewTimes.get(invoice.id) ?? null,
    }));
  const aside: AsideRow[] = [
    ...queue.aside.map(
      (invoice): AsideRow => ({
        id: invoice.id,
        customer: invoice.customer,
        invoiceNumber: invoice.invoiceNumber,
        billingParty: invoice.billingParty,
        pageCount: invoice.pageCount,
        received: formatSavedAt(invoice.createdAt),
        kind: invoice.kind,
        reason: invoice.reason,
      }),
    ),
    ...queue.closed.map(
      (file): AsideRow => ({
        id: file.documentId,
        customer: file.customer,
        fileName: file.fileName ?? "Name not recorded",
        received: formatSavedAt(file.receivedAt),
        kind: "file",
        closure: file.closure,
      }),
    ),
  ];
  return (
    <StaffFrame session={session} theme={frame.theme} waiting={frame.waiting}>
      <QueueView waiting={waiting} manual={manual} failed={failed} approved={approved} aside={aside} />
    </StaffFrame>
  );
}
