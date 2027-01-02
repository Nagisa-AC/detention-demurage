import { redirect } from "next/navigation";
import { requireAccount } from "../../../../auth/session";
import { InvoiceDetailView } from "../../../../invoice-view";
import { invoiceHref, loadInvoice } from "../../../../model";
import { LoadError, MissingRecord } from "../../../../state-views";

export default async function InvoicePage({
  params,
}: {
  params: Promise<{ invoiceId: string }>;
}) {
  const account = await requireAccount();
  const invoiceId = decodeURIComponent((await params).invoiceId);
  let found: Awaited<ReturnType<typeof loadInvoice>>;
  try {
    found = await loadInvoice(account, invoiceId);
  } catch {
    return <LoadError retry={invoiceHref(invoiceId)} />;
  }
  if (found === null) return <MissingRecord />;
  // An older link by invoice number. redirect() throws, so it stays outside the try.
  if (found.kind === "redirect") redirect(found.to);
  return <InvoiceDetailView detail={found.detail} />;
}
