import { requireAccount } from "../../../auth/session";
import { ContainerList } from "../../../container-list";
import { loadContainerList } from "../../../model";
import { LoadError } from "../../../state-views";

export default async function ContainersPage() {
  const account = await requireAccount();
  try {
    const list = await loadContainerList(account);
    return <ContainerList cards={list.cards} unplaced={list.unplaced} invoices={list.invoices} />;
  } catch {
    return <LoadError retry="/containers" />;
  }
}
