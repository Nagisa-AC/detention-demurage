import { requireAccount } from "../../../auth/session";
import { isBillerFilter, isStatusFilter, loadInvoiceList } from "../../../model";
import { InvoiceListView, PageError } from "../../../views";

export default async function InvoicesPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; status?: string; from?: string }>;
}) {
  const account = await requireAccount();
  const params = await searchParams;
  const filters = {
    search: params.q ?? "",
    status: isStatusFilter(params.status) ? params.status : null,
    biller: isBillerFilter(params.from) ? params.from : null,
  };
  try {
    const list = await loadInvoiceList(account, filters.search, filters.status, filters.biller);
    return <InvoiceListView rows={list.rows} total={list.total} filters={filters} />;
  } catch {
    return <PageError />;
  }
}
