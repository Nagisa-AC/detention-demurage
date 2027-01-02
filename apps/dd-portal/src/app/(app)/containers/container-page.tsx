import { requireAccount } from "../../../auth/session";
import { ContainerRecordView, type ContainerSection } from "../../../containers-view";
import { containerHref, loadContainer } from "../../../model";
import { LoadError, MissingRecord } from "../../../state-views";

/** A container's Record, Invoices or Findings view. Each has its own address, so Back and a shared link work. */
export async function ContainerPage({ param, section }: { param: string; section: ContainerSection }) {
  const account = await requireAccount();
  const container = decodeURIComponent(param).slice(0, 40);
  let page: Awaited<ReturnType<typeof loadContainer>>;
  try {
    page = await loadContainer(account, container);
  } catch {
    return <LoadError retry={containerHref(container, section === "record" ? undefined : section)} />;
  }
  return page === null ? <MissingRecord /> : <ContainerRecordView page={page} section={section} />;
}
