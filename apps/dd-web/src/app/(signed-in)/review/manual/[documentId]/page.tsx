import { notFound } from "next/navigation";
import { readManualFile, readManualInvoice, type ManualInvoice } from "../../../../../manual-entry";
import { readBillingChoice, readInvoice, withReviewDb } from "../../../../../review-data";
import { requireSession } from "../../../../../session";
import { shellFrame } from "../../../../../shell-frame";
import { StaffFrame } from "../../staff-frame";
import { ExpiredSample, expiredSample } from "../../../expired-sample";
import { readFileStatuses, type ReadStatus } from "../../../../../read-status";
import { ManualClosed } from "../manual-closed";
import { ManualEntryForm, ManualStart, type CarrierChoice, type StartSource } from "../manual-entry-view";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Loaded =
  | { kind: "start"; source: StartSource }
  | { kind: "entry"; invoice: ManualInvoice; carrier: CarrierChoice }
  | { kind: "closed"; fileName: string | null; status: ReadStatus | null };

/**
 * Manual entry for one stored file (I08). Before entry starts it offers the header form. After that it
 * always opens the same manual invoice, after a refresh or a new sign-in. It never creates a second one.
 */
export default async function ManualEntryPage({
  params,
  searchParams,
}: {
  params: Promise<{ documentId: string }>;
  searchParams: Promise<{ page?: string | string[] }>;
}) {
  const session = await requireSession({ path: "/review/manual" });
  const frame = await shellFrame();
  const { documentId } = await params;
  if (await expiredSample({ documentId })) return <ExpiredSample session={session} frame={frame} />;
  // The page to open on, after the header form moves to the entry form. Anything else opens page 1.
  const asked = (await searchParams).page;
  const initialPage = typeof asked === "string" && /^[1-9][0-9]{0,3}$/.test(asked) ? Number(asked) : 1;
  const loaded = await withReviewDb(async (sql): Promise<Loaded | null> => {
    const file = await readManualFile(sql, documentId);
    if (file === null) return null;
    if (file.kind === "not_eligible") {
      const statuses = await readFileStatuses(sql, { documentId });
      return { kind: "closed", fileName: file.fileName, status: statuses.get(documentId.toLowerCase()) ?? null };
    }
    if (file.kind === "eligible") {
      const { source } = file;
      return {
        kind: "start",
        source: {
          documentId: source.documentId,
          customerId: source.customerId,
          customer: source.customer,
          fileName: source.fileName,
          runId: source.runId,
          stamp: source.stamp,
          pageCount: source.pages.length,
        },
      };
    }
    const invoice = await readManualInvoice(sql, file.invoiceId);
    const stored = await readInvoice(sql, file.invoiceId);
    if (invoice === null || stored === null) return null;
    const billing = await readBillingChoice(sql, stored);
    return {
      kind: "entry",
      invoice,
      carrier: { options: billing.options.map((option) => ({ id: option.id, label: option.name ?? option.label })), chosenPartyId: billing.chosenPartyId },
    };
  });
  if (loaded === null) notFound();
  return (
    <StaffFrame session={session} theme={frame.theme} waiting={frame.waiting}>
      {loaded.kind === "start" ? <ManualStart source={loaded.source} initialPage={initialPage} /> : null}
      {loaded.kind === "entry" ? <ManualEntryForm invoice={loaded.invoice} carrier={loaded.carrier} initialPage={initialPage} /> : null}
      {loaded.kind === "closed" ? <ManualClosed fileName={loaded.fileName} status={loaded.status} /> : null}
    </StaffFrame>
  );
}
