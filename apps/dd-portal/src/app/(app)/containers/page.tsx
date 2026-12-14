import { requireAccount } from "../../../auth/session";
import { ContainerListView, isContainerFilter } from "../../../containers-view";
import { loadContainerList } from "../../../model";
import { PageError } from "../../../views";

export default async function ContainersPage({ searchParams }: { searchParams: Promise<{ q?: string; show?: string }> }) {
  const account = await requireAccount();
  const params = await searchParams;
  const search = (params.q ?? "").slice(0, 100);
  const filter = isContainerFilter(params.show) ? params.show : null;
  try {
    const { list, rows } = await loadContainerList(account, search);
    return <ContainerListView list={list} rows={rows} search={search} filter={filter} />;
  } catch {
    return <PageError />;
  }
}
