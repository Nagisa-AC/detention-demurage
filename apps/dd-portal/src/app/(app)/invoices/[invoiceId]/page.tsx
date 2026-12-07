import { redirect } from "next/navigation";
import { requireAccount } from "../../../../auth/session";
import { loadInvoice } from "../../../../model";
import { InvoiceDetailView, MissingInvoice, PageError } from "../../../../views";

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
    return <PageError />;
  }
  if (found === null) return <MissingInvoice />;
  // An older link by invoice number. redirect() throws, so it stays outside the try.
  if (found.kind === "redirect") redirect(found.to);
  return <InvoiceDetailView detail={found.detail} />;
}
