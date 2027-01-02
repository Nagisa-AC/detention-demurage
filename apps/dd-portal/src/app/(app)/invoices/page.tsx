import { requireAccount } from "../../../auth/session";
import { InvoiceList } from "../../../invoice-list";
import { loadInvoiceList } from "../../../model";
import { LoadError } from "../../../state-views";

export default async function InvoicesPage() {
  const account = await requireAccount();
  try {
    return <InvoiceList rows={await loadInvoiceList(account)} />;
  } catch {
    return <LoadError retry="/invoices" />;
  }
}
